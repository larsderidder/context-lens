import assert from "node:assert/strict";
import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { MitmReadiness } from "../src/cli/mitm-readiness.js";

const ready = { version: 1, pid: process.pid, host: "127.0.0.1", port: 23456 };

describe("mitmproxy readiness handshake", () => {
  it("isolates launches, ignores unfinished records, and removes handshake files", (t) => {
    const first = new MitmReadiness();
    const second = new MitmReadiness();
    t.after(() => first.close());
    t.after(() => second.close());
    assert.notEqual(first.directory, second.directory);
    if (process.platform !== "win32") {
      assert.equal(lstatSync(first.directory).mode & 0o777, 0o700);
    }
    writeFileSync(`${first.path}.tmp`, '{"version":');
    assert.equal(first.readPort(process.pid, 0), undefined);
    writeFileSync(first.path, JSON.stringify(ready));
    assert.equal(first.readPort(process.pid, 0), ready.port);
    assert.equal(first.readPort(process.pid, ready.port), ready.port);
    assert.equal(second.readPort(process.pid, 0), undefined);
    first.close();
    assert.equal(existsSync(first.directory), false);
  });

  it("rejects malformed, oversized, foreign, or incompatible startup records", (t) => {
    const handshake = new MitmReadiness();
    t.after(() => handshake.close());
    const invalid = [
      "{",
      " ".repeat(1025),
      "null",
      "[]",
      "{}",
      JSON.stringify({ ...ready, version: 2 }),
      JSON.stringify({ ...ready, pid: process.pid + 1 }),
      JSON.stringify({ ...ready, host: "0.0.0.0" }),
      JSON.stringify({ ...ready, port: "23456" }),
      JSON.stringify({ ...ready, port: 0 }),
      JSON.stringify({ ...ready, port: -1 }),
      JSON.stringify({ ...ready, port: 65536 }),
      JSON.stringify({ ...ready, port: 1.5 }),
    ];
    for (const payload of invalid) {
      writeFileSync(handshake.path, payload);
      assert.throws(() => handshake.readPort(process.pid, 0), Error, payload);
    }
    writeFileSync(handshake.path, JSON.stringify(ready));
    assert.throws(() => handshake.readPort(process.pid, ready.port + 1));
    assert.throws(() => handshake.readPort(undefined, 0));
  });
});
