import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const diagnosticsUrl = new URL(
  "../src/service-diagnostics.js",
  import.meta.url,
);
const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const cleanups = new WeakMap<
  NodeJS.ProcessEnv,
  Array<() => void | Promise<void>>
>();

function isolated(t: TestContext): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), "context-lens-service-logs-"));
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    try {
      for (const dispose of cleanup.reverse()) {
        await dispose();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CONTEXT_LENS_CAPTURE_DIR: join(home, "captures"),
    CONTEXT_LENS_DATA_DIR: join(home, "data"),
    CONTEXT_LENS_BIND_HOST: "127.0.0.1",
    CONTEXT_LENS_PROXY_PORT: "0",
    CONTEXT_LENS_ANALYSIS_PORT: "0",
    CONTEXT_LENS_PROXY_PLUGINS: "",
    CONTEXT_LENS_REDACT: "",
    CONTEXT_LENS_INGEST_URL: "",
    CONTEXT_LENS_ANALYSIS_URL: "",
    CONTEXT_LENS_NO_UPDATE_CHECK: "1",
    NODE_OPTIONS: "",
  };
  cleanups.set(env, cleanup);
  return env;
}

function logPath(env: NodeJS.ProcessEnv, name: string): string {
  return join(env.HOME as string, ".context-lens", "logs", `${name}.log`);
}

function probe(env: NodeJS.ProcessEnv, body: string, install = true) {
  let setup = "await import('node:util');";
  if (install) {
    setup = `const { installServiceDiagnostics } = await import(${JSON.stringify(diagnosticsUrl.href)}); installServiceDiagnostics('proxy');`;
  }
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", `${setup}\n${body}`],
    { env, encoding: "utf8", timeout: 10000 },
  );
  assert.ifError(result.error);
  return result;
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) {
      return;
    }
    await delay(25);
  }
  assert.fail("Timed out waiting for isolated service");
}

function contains(path: string, text: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8").includes(text);
}

function startService(service: string, env: NodeJS.ProcessEnv) {
  const path = fileURLToPath(
    new URL(`../src/${service}/server.js`, import.meta.url),
  );
  const child = spawn(process.execPath, [path], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exit = once(child, "exit");
  cleanups.get(env)?.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exit;
    }
  });
  return { child, exit, stdout: () => stdout, stderr: () => stderr };
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return address.port;
}

describe("backend service diagnostics", { timeout: 20000 }, () => {
  it("preserves stderr bytes, callbacks, warnings and explicit exit status while flushing a redacted partial line", (t) => {
    const env = isolated(t);
    const result = probe(
      env,
      `
      console.log('stdout stays out of the error log');
      console.warn('warning https://test-user:test-password@example.test/path?key=test-query');
      process.emitWarning('runtime warning');
      await new Promise(resolve => process.stderr.write(Buffer.from('raw café\\n'), resolve));
      process.stderr.write('Authorization: Bearer test-', 'utf8');
      process.stderr.write(new Uint8Array(Buffer.from('credential')));
      process.exit(7);
    `,
    );
    assert.equal(result.status, 7);
    assert.match(result.stderr, /test-user:test-password/);
    assert.match(result.stderr, /runtime warning/);
    assert.match(result.stderr, /raw café\n/);
    assert.match(result.stderr, /Authorization: Bearer test-credential$/);
    const log = readFileSync(logPath(env, "proxy-0"), "utf8");
    assert.match(
      log,
      /warning https:\/\/\[REDACTED\]@example.test\/path\?\[REDACTED\]/,
    );
    assert.match(log, /runtime warning/);
    assert.match(log, /raw café/);
    assert.match(log, /Authorization=\[REDACTED\]/);
    assert.doesNotMatch(
      log,
      /test-password|test-query|test-credential|stdout stays/,
    );
  });

  for (const body of [
    "setImmediate(() => { throw new Error('fatal token=test-fatal'); });",
    "Promise.reject(new Error('fatal token=test-fatal'));",
  ]) {
    it(`observes fatal termination without handling it: ${body.split("(")[0]}`, (t) => {
      const env = isolated(t);
      const original = probe(env, body, false);
      const logged = probe(env, body);
      assert.equal(logged.status, original.status);
      assert.equal(logged.status, 1);
      assert.equal(logged.signal, original.signal);
      assert.equal(logged.stderr, original.stderr);
      const log = readFileSync(logPath(env, "proxy-0"), "utf8");
      assert.match(log, /Error: fatal token=\[REDACTED\]/);
      assert.doesNotMatch(log, /test-fatal/);
    });
  }

  it("retains fatal startup failures from both direct entrypoints and the foreground CLI", (t) => {
    for (const service of ["proxy", "analysis"]) {
      const env = isolated(t);
      env[`CONTEXT_LENS_${service.toUpperCase()}_PORT`] = "-1";
      const path = fileURLToPath(
        new URL(`../src/${service}/server.js`, import.meta.url),
      );
      const result = spawnSync(process.execPath, [path], {
        env,
        encoding: "utf8",
        timeout: 10000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /ERR_SOCKET_BAD_PORT|Invalid port/);
      assert.match(
        readFileSync(logPath(env, `${service}-invalid`), "utf8"),
        /ERR_SOCKET_BAD_PORT|Invalid port/,
      );
    }
    const env = isolated(t);
    env.CONTEXT_LENS_PROXY_PORT = "-1";
    const cli = spawnSync(
      process.execPath,
      [cliPath, "--no-ui", "--no-update-check"],
      { env, encoding: "utf8", timeout: 10000 },
    );
    assert.ifError(cli.error);
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /Fatal:/);
    assert.match(readFileSync(logPath(env, "proxy-invalid"), "utf8"), /Fatal:/);
  });

  it("keeps redacted logs in both detached services after the real CLI launcher exits", async (t) => {
    const env = isolated(t);
    const proxyPort = await unusedPort();
    const analysisPort = await unusedPort();
    env.CONTEXT_LENS_PROXY_PORT = String(proxyPort);
    env.CONTEXT_LENS_ANALYSIS_PORT = String(analysisPort);
    const home = env.HOME as string;
    const trigger = join(home, "trigger");
    const plugin = join(home, "diagnostic-plugin.mjs");
    writeFileSync(
      plugin,
      `
      import { existsSync } from 'node:fs';
      export default () => {
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(trigger)})) {
            console.warn('after-launcher warning token=test-detached-token');
            console.error('after-launcher error https://test-user:test-pass@example.test/?key=test-detached-query');
            clearInterval(timer);
          }
        }, 25);
        return { name: 'isolated-diagnostics-test' };
      };
    `,
    );
    env.CONTEXT_LENS_PROXY_PLUGINS = plugin;
    const launcher = spawnSync(
      process.execPath,
      [cliPath, "background", "start", "--no-update-check"],
      { env, encoding: "utf8", timeout: 10000 },
    );
    const statePath = join(home, ".context-lens", "background.json");
    assert.ok(existsSync(statePath), launcher.stderr);
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      proxyPid: number;
      analysisPid: number;
    };
    cleanups.get(env)?.push(async () => {
      for (const pid of [state.proxyPid, state.analysisPid]) {
        assert.ok(Number.isSafeInteger(pid) && pid > 1);
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            throw error;
          }
        }
      }
      await delay(750);
    });
    assert.ifError(launcher.error);
    assert.equal(launcher.status, 0, launcher.stderr);
    await waitFor(() => existsSync(env.CONTEXT_LENS_CAPTURE_DIR as string));
    // These errors are triggered only after spawnSync has observed launcher exit.
    writeFileSync(trigger, "go");
    writeFileSync(
      join(env.CONTEXT_LENS_CAPTURE_DIR as string, "after-launcher.json"),
      "not JSON",
    );
    const proxyLog = logPath(env, `proxy-${proxyPort}`);
    const analysisLog = logPath(env, `analysis-${analysisPort}`);
    await waitFor(() => contains(proxyLog, "after-launcher error"));
    await waitFor(() =>
      contains(analysisLog, "Capture read error (after-launcher.json)"),
    );
    const log = readFileSync(proxyLog, "utf8");
    assert.match(log, /after-launcher warning token=\[REDACTED\]/);
    assert.doesNotMatch(
      log,
      /test-detached-token|test-detached-query|test-pass|test-user/,
    );
    assert.equal(statSync(proxyLog).mode & 0o777, 0o600);
    assert.equal(
      statSync(join(home, ".context-lens", "logs")).mode & 0o777,
      0o700,
    );
  });

  it("keeps proxying and ingesting when the log directory is unusable", async (t) => {
    const env = isolated(t);
    const directory = join(env.HOME as string, ".context-lens");
    mkdirSync(directory);
    writeFileSync(join(directory, "logs"), "not a directory");
    const upstream = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: "assistant", content: "synthetic response" } },
          ],
        }),
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    cleanups.get(env)?.push(() => {
      upstream.close();
    });
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    env.UPSTREAM_OPENAI_URL = `http://127.0.0.1:${address.port}`;
    const proxy = startService("proxy", env);
    const analysis = startService("analysis", env);
    await waitFor(
      () =>
        /running on http:/.test(proxy.stdout()) &&
        /running on http:/.test(analysis.stdout()),
    );
    const proxyUrl = proxy.stdout().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    const analysisUrl = analysis
      .stdout()
      .match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(proxyUrl && analysisUrl);
    const response = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "synthetic-test",
        messages: [{ role: "user", content: "synthetic" }],
      }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /synthetic response/);
    const ingest = await fetch(`${analysisUrl}/api/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "anthropic",
        apiFormat: "anthropic-messages",
        source: "diagnostics-test",
        body: {
          model: "synthetic-test",
          messages: [{ role: "user", content: "synthetic" }],
        },
      }),
    });
    assert.equal(ingest.status, 200);
    await ingest.text();
    assert.equal(
      proxy.stderr().match(/proxy diagnostics unavailable/g)?.length,
      1,
    );
    assert.equal(
      analysis.stderr().match(/analysis diagnostics unavailable/g)?.length,
      1,
    );
    for (const service of [proxy, analysis]) {
      service.child.kill("SIGTERM");
      assert.deepEqual(await service.exit, [0, null]);
    }
    assert.equal(
      readFileSync(join(directory, "logs"), "utf8"),
      "not a directory",
    );
  });
});
