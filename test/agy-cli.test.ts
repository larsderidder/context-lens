import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { prepareChildLaunch } from "../src/cli/child-launch.js";
import {
  getMitmConfig,
  getToolConfig,
  toMitmToolConfig,
} from "../src/cli-utils.js";
import type { CaptureData } from "../src/proxy/capture.js";

for (const endpoint of [undefined, "https://gateway.invalid/gemini"]) {
  it(`captures real agy over TLS with a local mock (${endpoint ?? "Google endpoint"})`, {
    skip: !process.env.CONTEXT_LENS_TEST_AGY_BINARY,
    timeout: 60000,
  }, async () => {
    const agyBinary = process.env.CONTEXT_LENS_TEST_AGY_BINARY;
    assert.ok(agyBinary);
    const root = process.cwd();
    const home = mkdtempSync(join(tmpdir(), "context-lens-agy-test-"));
    const captures: CaptureData[] = [];
    const ingest = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      captures.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200).end("ok");
    });
    ingest.listen(0, "127.0.0.1");
    await once(ingest, "listening");
    const ingestAddress = ingest.address();
    assert.ok(ingestAddress && typeof ingestAddress === "object");

    const portReservation = createServer();
    portReservation.listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const proxyAddress = portReservation.address();
    assert.ok(proxyAddress && typeof proxyAddress === "object");
    await new Promise<void>((done) => {
      portReservation.close(() => {
        done();
      });
    });
    const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
    const mitm = spawn(
      process.env.CONTEXT_LENS_TEST_MITMDUMP ?? "mitmdump",
      [
        "--listen-host",
        "127.0.0.1",
        "--listen-port",
        String(proxyAddress.port),
        "--set",
        `confdir=${join(home, "mitmproxy")}`,
        // Prevent even a preliminary upstream connection before the mock responds.
        "--set",
        "connection_strategy=lazy",
        "-s",
        resolve(root, "test/helpers/agy-mock-api.py"),
        "-s",
        resolve(root, "mitm_addon.py"),
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CONTEXT_LENS_SOURCE: "agy",
          CONTEXT_LENS_SESSION_ID: "offline-agy",
          CONTEXT_LENS_INGEST_URL: `http://127.0.0.1:${ingestAddress.port}/api/ingest`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const mitmClosed = once(mitm, "close");
    let diagnostics = "";
    mitm.stdout.on("data", (data) => {
      diagnostics += data;
    });
    mitm.stderr.on("data", (data) => {
      diagnostics += data;
    });

    try {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        assert.equal(mitm.exitCode, null, diagnostics);
        ready = await new Promise<boolean>((done) => {
          const socket = createConnection(proxyAddress.port, "127.0.0.1");
          socket.once("connect", () => {
            socket.destroy();
            done(true);
          });
          socket.once("error", () => {
            done(false);
          });
        });
        if (ready) {
          break;
        }
        await delay(100);
      }
      assert.ok(ready, diagnostics);

      const config = getMitmConfig({
        CONTEXT_LENS_MITM_PORT: String(proxyAddress.port),
      });
      config.proxyUrl = proxyUrl;
      const plan = prepareChildLaunch({
        commandName: "agy",
        commandArguments: [
          "--settings",
          '{"modelProvider":"gemini"}',
          "--model",
          "gemini-4-neon-low",
          "--print",
          "Return the response text.",
          "--print-timeout",
          "15s",
        ],
        toolConfig: toMitmToolConfig(getToolConfig("agy"), config),
        useMitm: false,
        sessionTag: "offline-agy",
        certPath: join(home, "mitmproxy/mitmproxy-ca-cert.pem"),
        proxyUrl: "http://localhost:4040",
        baseEnv: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          GEMINI_API_KEY: "offline-placeholder",
          GOOGLE_GEMINI_BASE_URL: endpoint,
          // If uppercase is not replaced, Go would bypass the mock proxy.
          HTTPS_PROXY: "http://127.0.0.1:1",
          HTTP_PROXY: proxyUrl,
          http_proxy: proxyUrl,
          ALL_PROXY: proxyUrl,
          NO_COLOR: "1",
        },
      });
      assert.deepEqual(plan.warnings, []);
      const agy = spawn(agyBinary, plan.spawnArgs, {
        cwd: home,
        env: plan.env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 25000,
      });
      let output = "";
      agy.stdout.on("data", (data) => {
        output += data;
      });
      agy.stderr.on("data", (data) => {
        output += data;
      });
      const [exitCode] = await once(agy, "close");
      assert.equal(exitCode, 0, `${output}\n${diagnostics}`);
      assert.match(output, /AGY_OFFLINE_OK/);
      assert.equal(captures.length, 1, diagnostics);
      assert.equal(captures[0].source, "agy");
      assert.equal(captures[0].sessionId, "offline-agy");
      assert.equal(captures[0].provider, "gemini");
      assert.equal(captures[0].apiFormat, "gemini");
      const target = new URL(captures[0].targetUrl);
      assert.equal(
        target.origin,
        new URL(endpoint ?? "https://generativelanguage.googleapis.com").origin,
      );
      if (endpoint) {
        assert.ok(captures[0].targetUrl.startsWith(`${endpoint}/`));
      }
      assert.match(
        captures[0].path,
        /models\/gemini-4-neon[^/:]*:streamGenerateContent/,
      );
      assert.equal(captures[0].responseIsStreaming, true);
      assert.match(captures[0].responseBody, /AGY_OFFLINE_OK/);
      assert.equal(captures[0].requestHeaders.authorization, undefined);
      assert.equal(captures[0].requestHeaders["x-goog-api-key"], undefined);
    } finally {
      mitm.kill("SIGTERM");
      await mitmClosed;
      await new Promise<void>((done) => {
        ingest.close(() => {
          done();
        });
      });
      rmSync(home, { recursive: true, force: true });
    }
  });
}
