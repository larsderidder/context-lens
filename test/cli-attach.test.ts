import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCliArgs } from "../src/cli-utils.js";

it("parses --attach before a tool and preserves tool options", () => {
  const parsed = parseCliArgs([
    "--attach",
    "--mitm",
    "pi",
    "--session",
    "fixture.jsonl",
  ]);
  assert.equal(parsed.attach, true);
  assert.equal(parsed.useMitm, true);
  assert.deepEqual(parsed.commandArguments, ["--session", "fixture.jsonl"]);
  assert.equal(parseCliArgs(["pi", "--attach"]).attach, false);
  for (const args of [[], ["--mitm"], ["background", "start"], ["stop"]]) {
    assert.match(
      parseCliArgs(["--attach", ...args]).error ?? "",
      /requires a tool/,
    );
  }
});

for (const running of ["neither", "proxy", "analysis", "both"]) {
  it(`attach with ${running} running never starts missing servers`, async () => {
    const home = mkdtempSync(join(tmpdir(), "lens-attach-"));
    const servers = [
      net.createServer((socket) => socket.end()),
      net.createServer((socket) => socket.end()),
    ];
    try {
      for (const server of servers) {
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
      }
      const proxyPort = (servers[0].address() as AddressInfo).port;
      const analysisPort = (servers[1].address() as AddressInfo).port;
      if (running === "neither" || running === "analysis") {
        await new Promise<void>((resolve) => servers[0].close(() => resolve()));
      }
      if (running === "neither" || running === "proxy") {
        await new Promise<void>((resolve) => servers[1].close(() => resolve()));
      }
      mkdirSync(join(home, ".context-lens"));
      writeFileSync(
        join(home, ".context-lens", "config.toml"),
        `[proxy]\nport = ${proxyPort}\n[ui]\nport = ${analysisPort}\n`,
      );
      const captureFlags: string[] = [];
      if (running !== "both") {
        captureFlags.push("--mitm");
      }
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../src/cli.js", import.meta.url)),
          "--no-update-check",
          "--attach",
          "--no-open",
          ...captureFlags,
          "--",
          process.execPath,
          "-e",
          'console.log("RESULT " + JSON.stringify({url: process.env.ANTHROPIC_BASE_URL, active: process.env.CONTEXT_LENS_ACTIVE})); process.exit(17)',
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            TMPDIR: home,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`CLI did not exit: ${output}`));
        }, 10000);
        child.on("error", reject);
        child.on("exit", (status) => {
          clearTimeout(timeout);
          resolve(status);
        });
      });
      assert.equal(code, 17, output);
      const result = output
        .split("\n")
        .find((line) => line.startsWith("RESULT "));
      assert.ok(result, output);
      const env = JSON.parse(result.slice(7));
      if (running === "both") {
        assert.match(env.url, new RegExp(`:${proxyPort}/`));
        assert.match(output, /already running, attaching/);
      } else {
        assert.deepEqual(env, {});
      }
      assert.doesNotMatch(output, /Starting Context Lens|Starting mitmproxy/);
      for (const server of servers) {
        if (server.listening) {
          assert.ok(server.address(), "shared listener must remain running");
        }
      }
    } finally {
      for (const server of servers) {
        if (server.listening) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
}
