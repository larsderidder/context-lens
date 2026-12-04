import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

for (const mode of [
  "flood",
  "fail",
  "runtime",
  "upstream-failure",
  "auto",
  "auto-real",
  "auto-quiet-real",
  "occupied",
  "collision",
  "wrong-pid",
  "timeout",
]) {
  it(`handles MITM ${mode} output without blocking or flooding the terminal`, {
    skip: process.platform === "win32",
    timeout: 25000,
  }, async (t) => {
    if (
      (mode === "upstream-failure" || mode.endsWith("-real")) &&
      spawnSync("mitmdump", ["--version"]).error
    ) {
      t.skip("mitmproxy is not installed");
      return;
    }
    const home = mkdtempSync(join(tmpdir(), "lens-mitm-output-"));
    const pidPath = join(home, "mitm.pid");
    const servers = [
      net.createServer((socket) => socket.end()),
      net.createServer((socket) => socket.end()),
      net.createServer((socket) => socket.end()),
      net.createServer((socket) => socket.end()),
    ];
    t.after(async () => {
      if (existsSync(pidPath)) {
        try {
          process.kill(Number(readFileSync(pidPath, "utf8")), "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            throw error;
          }
        }
      }
      for (const server of servers) {
        if (server.listening) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
      rmSync(home, { recursive: true, force: true });
    });
    for (const server of servers) {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
    }
    const ports = servers.map(
      (server) => (server.address() as AddressInfo).port,
    );
    if (mode !== "occupied") {
      await new Promise<void>((resolve) => servers[2].close(() => resolve()));
    }
    await new Promise<void>((resolve) => servers[3].close(() => resolve()));
    const bin = join(home, "bin");
    mkdirSync(bin);
    mkdirSync(join(home, ".context-lens"));
    if (mode !== "upstream-failure" && !mode.endsWith("-real")) {
      copyFileSync(
        join(process.cwd(), "test/helpers/mitm-output-stub.mjs"),
        join(bin, "mitmdump"),
      );
      chmodSync(join(bin, "mitmdump"), 0o755);
    } else {
      const addonPath = fileURLToPath(
        new URL("../mitm_addon.py", import.meta.url),
      );
      copyFileSync(join(process.cwd(), "mitm_addon.py"), addonPath);
      t.after(() => rmSync(addonPath, { force: true }));
    }
    let extraArgs = "";
    if (mode === "auto-quiet-real") {
      extraArgs = '\nextra_args = ["--quiet"]';
    }
    writeFileSync(
      join(home, ".context-lens/config.toml"),
      `[proxy]\nport = ${ports[0]}\n[ui]\nport = ${ports[1]}\n[mitm]\nport = ${ports[2]}\n${extraArgs}\n`,
    );
    const env: NodeJS.ProcessEnv = {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      MITM_OUTPUT_MODE: mode,
      MITM_OUTPUT_PID: pidPath,
    };
    if (mode.startsWith("auto")) {
      env.CONTEXT_LENS_MITM_PORT = "auto";
    }
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "--no-update-check",
        "--no-open",
        "--mitm",
        "--",
        process.execPath,
        fileURLToPath(
          new URL("../../test/helpers/mitm-runtime-child.mjs", import.meta.url),
        ),
        String(ports[2]),
        mode,
        String(ports[3]),
      ],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    let deadline = 10000;
    if (mode === "timeout") {
      deadline = 20000;
    }
    const code = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`CLI stalled while handling MITM output: ${output}`));
      }, deadline);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("close", (status) => {
        clearTimeout(timeout);
        resolve(status);
      });
    });
    if (
      ["fail", "occupied", "collision", "wrong-pid", "timeout"].includes(mode)
    ) {
      assert.equal(code, 1, output);
      assert.doesNotMatch(output, /CHILD_STARTED/);
      if (mode === "occupied") {
        assert.match(output, /already in use/);
      } else if (mode === "wrong-pid") {
        assert.match(output, /Invalid mitmproxy readiness message/);
      } else if (mode === "timeout") {
        assert.match(output, /did not confirm startup within 15 seconds/);
      } else {
        assert.match(output, /fixture binding failure/);
      }
    } else {
      assert.equal(code, 17, output);
      assert.match(output, /CHILD_STARTED/);
    }
    if (mode === "runtime") {
      const logPath = join(
        home,
        ".context-lens",
        "logs",
        `mitmproxy-${ports[2]}.log`,
      );
      const diagnostics = readFileSync(logPath, "utf8");
      assert.match(diagnostics, /fixture upstream connection failed/);
      assert.match(diagnostics, /fixture runtime stderr/);
      assert.match(diagnostics, /mitmproxy exited/);

      assert.doesNotMatch(
        output,
        /fixture upstream connection failed|fixture runtime stderr/,
      );
    }
    if (mode === "upstream-failure") {
      const diagnostics = readFileSync(
        join(home, ".context-lens", "logs", `mitmproxy-${ports[2]}.log`),
        "utf8",
      );
      assert.match(diagnostics, /error establishing server connection/);
      assert.doesNotMatch(output, /error establishing server connection/);
    }
    assert.ok(output.length < 20000, "MITM diagnostics must remain bounded");
    assert.deepEqual(
      readdirSync(home).filter((name) => name.startsWith("context-lens-mitm-")),
      [],
      "startup handshake directories must be removed after success or failure",
    );
  });
}
