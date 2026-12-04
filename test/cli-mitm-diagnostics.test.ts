import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { MitmDiagnostics } from "../src/cli/mitm-diagnostics.js";

const WARNING =
  "Warning: mitmproxy diagnostics unavailable; capture will continue.\n";
const moduleUrl = new URL("../src/cli/mitm-diagnostics.js", import.meta.url)
  .href;

function temporaryDirectory(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "context-lens-mitm-diagnostics-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/** Exercise real failures and capture their real stderr without mocking the logger. */
function runChild(directory: string, body: string, extraArgs: string[] = []) {
  const result = spawnSync(
    process.execPath,
    [
      ...extraArgs,
      "--input-type=module",
      "--eval",
      `import { MitmDiagnostics } from ${JSON.stringify(moduleUrl)};
       import * as fs from 'node:fs';
       import { setImmediate } from 'node:timers/promises';
       const directory = process.argv[1];
       ${body}`,
      directory,
    ],
    { encoding: "utf8", timeout: 20000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function expectFailure(directory: string): void {
  const result = runChild(
    directory,
    `
    const diagnostics = new MitmDiagnostics(8080, { directory });
    for (let i = 0; i < 1000; i++) {
      diagnostics.write('stderr', Buffer.from('test-private-output\\n'));
    }
    await diagnostics.close();
    diagnostics.write('stdout', Buffer.alloc(1024 * 1024));
    await diagnostics.close();
  `,
  );
  assert.equal(result.stderr, WARNING);
  assert.equal(result.stdout, "");
}

describe("mitmproxy diagnostics", () => {
  it("rejects nonnumeric, fractional and out-of-range ports before filesystem access", (t) => {
    const directory = join(temporaryDirectory(t), "logs");
    for (const port of [
      -1,
      65536,
      1.5,
      Number.NaN,
      Infinity,
      "8080",
      "../log",
    ]) {
      assert.throws(
        () => new MitmDiagnostics(port as number, { directory }),
        RangeError,
      );
    }
    for (const maxBytes of [0, 127, 1.5, Infinity]) {
      assert.throws(
        () => new MitmDiagnostics(8080, { directory, maxBytes }),
        RangeError,
      );
    }
    assert.equal(existsSync(directory), false);
  });

  it("defaults to a stable filename beneath the user's home", (t) => {
    const home = temporaryDirectory(t);
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { MitmDiagnostics } from ${JSON.stringify(moduleUrl)};
         const diagnostics = new MitmDiagnostics(65535);
         console.log(diagnostics.path);
         await diagnostics.close();`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout.trim(),
      join(home, ".context-lens", "logs", "mitmproxy-65535.log"),
    );
    assert.equal(result.stderr, "");
  });

  it("keeps automatic listener logs separate between wrapper processes", async (t) => {
    const directory = temporaryDirectory(t);
    const diagnostics = new MitmDiagnostics(0, { directory });
    assert.equal(
      diagnostics.path,
      join(directory, `mitmproxy-auto-${process.pid}.log`),
    );
    await diagnostics.close();
  });

  it("flushes timestamped stream lines, UTF-8 and partial lines with private permissions", async (t) => {
    const directory = join(temporaryDirectory(t), "logs");
    const diagnostics = new MitmDiagnostics(8080, { directory });
    const before = Date.now();
    diagnostics.write("stdout", Buffer.from("started\r\n\npart"));
    const unicode = Buffer.from("café\n");
    diagnostics.write("stderr", unicode.subarray(0, 4));
    diagnostics.write("stderr", unicode.subarray(4));
    diagnostics.write("stdout", Buffer.from("ial"));
    const closing = diagnostics.close();
    assert.equal(diagnostics.close(), closing);
    diagnostics.write("stderr", Buffer.from("ignored\n"));
    await closing;
    const after = Date.now();
    const lines = readFileSync(diagnostics.path, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 4);
    for (const line of lines) {
      assert.match(
        line,
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[(stdout|stderr)\] /,
      );
      const timestamp = Date.parse(line.slice(0, 24));
      assert.ok(timestamp >= before && timestamp <= after);
    }
    assert.match(lines[0], /\[stdout\] started ?$/);
    assert.match(lines[1], /\[stdout\] $/);
    assert.match(lines[2], /\[stderr\] café$/);
    assert.match(lines[3], /\[stdout\] partial$/);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(diagnostics.path).mode & 0o777, 0o600);
  });

  it("appends across instances and restricts permissions of existing logs and backups", async (t) => {
    const directory = temporaryDirectory(t);
    for (const suffix of ["", ".1", ".2"]) {
      const path = join(directory, `mitmproxy-8080.log${suffix}`);
      writeFileSync(path, "previous\n");
      chmodSync(path, 0o644);
    }
    for (const text of ["first", "second"]) {
      const diagnostics = new MitmDiagnostics(8080, { directory });
      diagnostics.write("stdout", Buffer.from(`${text}\n`));
      await diagnostics.close();
    }
    const path = join(directory, "mitmproxy-8080.log");
    assert.match(readFileSync(path, "utf8"), /^previous\n.*first\n.*second\n$/);
    for (const suffix of ["", ".1", ".2"]) {
      assert.equal(statSync(`${path}${suffix}`).mode & 0o777, 0o600);
    }
  });

  it("rotates to exactly two bounded backups across restarts", async (t) => {
    const directory = temporaryDirectory(t);
    for (let i = 0; i < 12; i++) {
      const diagnostics = new MitmDiagnostics(8080, {
        directory,
        maxBytes: 128,
      });
      diagnostics.write(
        "stderr",
        Buffer.from(`generation-${i} ${"x".repeat(40)}\n`),
      );
      await diagnostics.close();
    }
    assert.deepEqual(readdirSync(directory).sort(), [
      "mitmproxy-8080.log",
      "mitmproxy-8080.log.1",
      "mitmproxy-8080.log.2",
    ]);
    for (const [suffix, generation] of [
      ["", 11],
      [".1", 10],
      [".2", 9],
    ]) {
      const path = join(directory, `mitmproxy-8080.log${suffix}`);
      assert.ok(statSync(path).size <= 128);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.match(
        readFileSync(path, "utf8"),
        new RegExp(`generation-${generation} `),
      );
    }
  });

  it("bounds oversized files left by an earlier instance before writing", async (t) => {
    const directory = temporaryDirectory(t);
    for (const suffix of ["", ".1", ".2"]) {
      writeFileSync(
        join(directory, `mitmproxy-8080.log${suffix}`),
        Buffer.alloc(2048, "x"),
      );
    }
    const diagnostics = new MitmDiagnostics(8080, { directory, maxBytes: 128 });
    diagnostics.write("stdout", Buffer.from("recovered\n"));
    await diagnostics.close();
    for (const name of readdirSync(directory)) {
      assert.ok(statSync(join(directory, name)).size <= 128);
    }
    assert.match(readFileSync(diagnostics.path, "utf8"), /recovered/);
  });

  it("redacts URL credentials, queries, sensitive headers and tokens split at every byte", async (t) => {
    const directory = temporaryDirectory(t);
    const diagnostics = new MitmDiagnostics(8080, { directory });
    const input = [
      "connect https://test-user:test-password@example.test/path?access_token=test-query-value&ok=1",
      "Authorization: Bearer test-auth-value",
      "Proxy-Authorization: Basic test-basic-value",
      "X-Api-Key: test-api-value",
      "Cookie: session=test-cookie-value",
      "Set-Cookie: session=test-set-cookie-value; secure",
      "{'access_token': 'test-object-value'}",
      "failed token=test-token-value",
      "Bearer test-bare-value",
      "\u001b[31mX-Auth-Token: test-color-value\u001b[0m",
      "request /path?key=test-relative-value&ok=1",
      "request /path?%74%6f%6b%65%6e=test-encoded-value",
      "unlabelled sk-test-provider-credential-value",
      "unlabelled ghp_testprovidercredentialvalue",
      "unlabelled eyJ0ZXN0.testpayload.testsignature",
      "normal TLS handshake failed",
    ].join("\n");
    for (const byte of Buffer.from(input)) {
      diagnostics.write("stderr", Buffer.from([byte]));
    }
    await diagnostics.close();
    const log = readFileSync(diagnostics.path, "utf8");
    assert.match(
      log,
      /https:\/\/\[REDACTED\]@example\.test\/path\?\[REDACTED\]/,
    );
    assert.match(log, /normal TLS handshake failed/);
    for (const sensitive of [
      "test-user",
      "test-password",
      "test-query-value",
      "test-auth-value",
      "test-basic-value",
      "test-api-value",
      "test-cookie-value",
      "test-set-cookie-value",
      "test-object-value",
      "test-token-value",
      "test-bare-value",
      "test-color-value",
      "test-relative-value",
      "test-encoded-value",
      "sk-test-provider-credential-value",
      "ghp_testprovidercredentialvalue",
      "eyJ0ZXN0.testpayload.testsignature",
    ]) {
      assert.ok(!log.includes(sensitive), sensitive);
    }
  });

  it("drops whole oversized lines, including their partial prefix, and resumes at a newline", async (t) => {
    const directory = temporaryDirectory(t);
    const diagnostics = new MitmDiagnostics(8080, { directory });
    const first = Buffer.from("private-prefix Authorization: test-split-");
    diagnostics.write("stdout", first);
    diagnostics.write("stdout", Buffer.alloc(32 * 1024 * 1024, "x"));
    diagnostics.write("stderr", Buffer.alloc(32 * 1024 * 1024, "y"));
    diagnostics.write("stdout", Buffer.from("value\nnormal again\n"));
    await diagnostics.close();
    const log = readFileSync(diagnostics.path, "utf8");
    assert.equal(log.match(/diagnostic line dropped: too long/g)?.length, 2);
    assert.match(log, /\[stdout\] normal again/);
    assert.ok(!log.includes("private-prefix"));
    assert.ok(!log.includes("test-split"));
    assert.ok(!log.includes("value"));
    assert.ok(Buffer.byteLength(log) < 1024);
  });

  it("bounds records even when UTF-8 replacement expands invalid input", async (t) => {
    const directory = temporaryDirectory(t);
    const diagnostics = new MitmDiagnostics(8080, { directory, maxBytes: 128 });
    diagnostics.write(
      "stdout",
      Buffer.concat([Buffer.alloc(64, 0xff), Buffer.from("\n")]),
    );
    await diagnostics.close();
    assert.ok(statSync(diagnostics.path).size <= 128);
    assert.match(
      readFileSync(diagnostics.path, "utf8"),
      /diagnostic line dropped: too long/,
    );
  });

  it("bounds a synchronous flood under a small heap and records dropped output", (t) => {
    const directory = temporaryDirectory(t);
    const result = runChild(
      directory,
      `
      const diagnostics = new MitmDiagnostics(8080, { directory });
      diagnostics.write('stdout', Buffer.alloc(32 * 1024 * 1024, 'x'));
      diagnostics.write('stdout', Buffer.from('\\n'));
      const line = Buffer.from('repeated diagnostic output\\n');
      for (let i = 0; i < 100000; i++) {
        diagnostics.write('stderr', line);
      }
      await diagnostics.close();
    `,
      ["--max-old-space-size=32"],
    );
    assert.equal(result.stderr, "");
    const log = readFileSync(join(directory, "mitmproxy-8080.log"), "utf8");
    assert.match(log, /diagnostic line dropped: too long/);
    assert.match(log, /diagnostic output dropped: queue full/);
    assert.ok(Buffer.byteLength(log) <= 256 * 1024 + 128);
    assert.equal(readdirSync(directory).length, 1);
  });

  it("reports a directory failure only once without exposing filesystem exception text", (t) => {
    const root = temporaryDirectory(t);
    const directory = join(root, "test-private-path");
    writeFileSync(directory, "not a directory");
    expectFailure(directory);
    assert.equal(readFileSync(directory, "utf8"), "not a directory");
  });

  it("rejects symlinks at the current and backup paths without touching their targets", (t) => {
    const root = temporaryDirectory(t);
    const target = join(root, "target");
    writeFileSync(target, "untouched", { mode: 0o644 });
    for (const suffix of ["", ".1", ".2"]) {
      const directory = join(root, `logs${suffix}`);
      mkdirSync(directory);
      const path = join(directory, `mitmproxy-8080.log${suffix}`);
      symlinkSync(target, path);
      expectFailure(directory);
      assert.ok(lstatSync(path).isSymbolicLink());
      assert.equal(readFileSync(target, "utf8"), "untouched");
      assert.equal(statSync(target).mode & 0o777, 0o644);
    }
  });

  it("rejects symlinked log directories without changing their targets", (t) => {
    const root = temporaryDirectory(t);
    const target = join(root, "target");
    mkdirSync(target);
    const link = join(root, "link");
    symlinkSync(target, link);
    expectFailure(link);
    assert.deepEqual(readdirSync(target), []);
  });

  it("supports symlinked ancestors used by HOME and system temporary directories", async (t) => {
    const root = temporaryDirectory(t);
    const target = join(root, "actual-home");
    mkdirSync(target);
    const originalMode = statSync(target).mode;
    const link = join(root, "home-alias");
    symlinkSync(target, link);
    const directory = join(link, ".context-lens", "logs");
    const diagnostics = new MitmDiagnostics(8080, { directory });
    diagnostics.write("stderr", Buffer.from("diagnostic through home alias\n"));
    await diagnostics.close();
    assert.match(
      readFileSync(diagnostics.path, "utf8"),
      /diagnostic through home alias/,
    );
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(diagnostics.path).mode & 0o777, 0o600);
    assert.equal(statSync(target).mode, originalMode);
  });

  it("does not block on FIFO log files", (t) => {
    const directory = temporaryDirectory(t);
    const path = join(directory, "mitmproxy-8080.log");
    const fifo = spawnSync("mkfifo", [path], { encoding: "utf8" });
    assert.ifError(fifo.error);
    assert.equal(fifo.status, 0, fifo.stderr);
    expectFailure(directory);
    assert.ok(lstatSync(path).isFIFO());
  });

  it("rejects hard links and non-regular current logs", (t) => {
    const root = temporaryDirectory(t);
    const target = join(root, "target");
    writeFileSync(target, "untouched", { mode: 0o644 });
    const directory = join(root, "logs");
    mkdirSync(directory);
    const path = join(directory, "mitmproxy-8080.log");
    linkSync(target, path);
    expectFailure(directory);
    assert.equal(readFileSync(target, "utf8"), "untouched");
    assert.equal(statSync(target).mode & 0o777, 0o644);
    rmSync(path);
    mkdirSync(path);
    expectFailure(directory);
    assert.ok(statSync(path).isDirectory());
  });

  it("degrades safely if rotation fails after successful writes", (t) => {
    const directory = temporaryDirectory(t);
    const result = runChild(
      directory,
      `
      const diagnostics = new MitmDiagnostics(8080, { directory, maxBytes: 128 });
      diagnostics.write('stdout', Buffer.from('ready\\n'));
      while (true) {
        try {
          if (fs.readFileSync(diagnostics.path, 'utf8').includes('ready')) {
            break;
          }
        } catch {}
        await setImmediate();
      }
      fs.writeFileSync(diagnostics.path + '.1', 'backup');
      fs.mkdirSync(diagnostics.path + '.2');
      const line = Buffer.from('runtime diagnostic ' + 'x'.repeat(40) + '\\n');
      for (let i = 0; i < 1000; i++) {
        diagnostics.write('stderr', line);
      }
      await diagnostics.close();
      await diagnostics.close();
    `,
    );
    assert.equal(result.stderr, WARNING);
    assert.match(
      readFileSync(join(directory, "mitmproxy-8080.log"), "utf8"),
      /ready/,
    );
    assert.equal(
      readFileSync(join(directory, "mitmproxy-8080.log.1"), "utf8"),
      "backup",
    );
  });
});
