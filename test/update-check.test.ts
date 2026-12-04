import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { checkForUpdate } from "../src/cli/update-check.js";
import { createApiApp } from "../src/server/api.js";
import { Store } from "../src/server/store.js";
import { getUpdateInfo } from "../src/update-check.js";
import { VERSION } from "../src/version.generated.js";

function isolate(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "context-lens-update-test-"));
  const oldHome = process.env.HOME;
  const oldOptOut = process.env.CONTEXT_LENS_NO_UPDATE_CHECK;
  process.env.HOME = home;
  delete process.env.CONTEXT_LENS_NO_UPDATE_CHECK;
  t.after(() => {
    process.env.HOME = oldHome;
    if (oldOptOut === undefined) {
      delete process.env.CONTEXT_LENS_NO_UPDATE_CHECK;
    } else {
      process.env.CONTEXT_LENS_NO_UPDATE_CHECK = oldOptOut;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const cachePath = join(home, ".context-lens", "update-check.json");
  mkdirSync(join(home, ".context-lens"));
  return { home, cachePath };
}

/** Fake only the registry transport; use real isolated files for the shared cache. */
function registry(
  t: TestContext,
  respond: (
    response: PassThrough & { statusCode: number },
    request: EventEmitter,
  ) => void,
  statusCode = 200,
) {
  return t.mock.method(https, "get", ((url, options, callback) => {
    assert.equal(url, "https://registry.npmjs.org/context-lens/latest");
    assert.equal(options.timeout, 1500);
    assert.ok(options.signal instanceof AbortSignal);
    const response = Object.assign(new PassThrough(), { statusCode });
    const request = Object.assign(new EventEmitter(), {
      destroy() {
        response.destroy();
        return request;
      },
    });
    queueMicrotask(() => {
      callback(response as unknown as IncomingMessage);
      respond(response, request);
    });
    return request as unknown as ClientRequest;
  }) as (
    url: string,
    options: https.RequestOptions,
    callback: (res: IncomingMessage) => void,
  ) => ClientRequest);
}

describe("shared update checks", () => {
  it("reuses the existing daily CLI cache for the API without network access", async (t) => {
    const { home, cachePath } = isolate(t);
    writeFileSync(
      cachePath,
      JSON.stringify({ checkedAt: Date.now(), latestVersion: "99.0.0" }),
    );
    const transport = registry(t, () => {
      assert.fail("fresh cache must not use the registry");
    });
    const store = new Store({
      dataDir: join(home, "data"),
      stateFile: join(home, "data", "state.jsonl"),
      maxSessions: 10,
      maxCompactMessages: 2,
      privacy: "standard",
    });
    const response = await createApiApp(store).request("/api/version");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), {
      currentVersion: VERSION,
      latestVersion: "99.0.0",
      updateAvailable: true,
    });
    assert.equal(transport.mock.callCount(), 0);
  });

  it("deduplicates concurrent checks, persists the result, and preserves the CLI notice", async (t) => {
    const { cachePath } = isolate(t);
    const transport = registry(t, (res) => {
      res.end(JSON.stringify({ version: "1.10.0" }));
    });
    const output = t.mock.method(console, "error", () => {});
    checkForUpdate("1.9.0");
    const [older, current, ahead] = await Promise.all([
      getUpdateInfo("1.9.0"),
      getUpdateInfo("1.10.0"),
      getUpdateInfo("2.0.0"),
    ]);
    await setImmediate();
    assert.equal(older.updateAvailable, true);
    assert.equal(current.updateAvailable, false);
    assert.equal(ahead.updateAvailable, false);
    assert.equal(transport.mock.callCount(), 1);
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    assert.equal(cached.latestVersion, "1.10.0");
    assert.ok(Number.isFinite(cached.checkedAt));
    assert.match(
      output.mock.calls.map((call) => call.arguments[0]).join("\n"),
      /1\.9\.0 -> 1\.10\.0/,
    );
    await getUpdateInfo("1.9.0");
    assert.equal(transport.mock.callCount(), 1);
  });

  it("refreshes the in-memory result only after a full day", async (t) => {
    isolate(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const transport = registry(t, (res) => {
      res.end('{"version":"2.0.0"}');
    });
    await getUpdateInfo("1.0.0");
    now += 86400000 - 1;
    await getUpdateInfo("1.0.0");
    assert.equal(transport.mock.callCount(), 1);
    now++;
    await getUpdateInfo("1.0.0");
    assert.equal(transport.mock.callCount(), 2);
  });

  it("keeps working silently when the cache cannot be written", async (t) => {
    const { home } = isolate(t);
    rmSync(join(home, ".context-lens"), { recursive: true });
    writeFileSync(join(home, ".context-lens"), "not a directory");
    const transport = registry(t, (res) => {
      res.end('{"version":"2.0.0"}');
    });
    const output = t.mock.method(console, "error", () => {});
    assert.equal((await getUpdateInfo("1.0.0")).updateAvailable, true);
    assert.equal((await getUpdateInfo("1.0.0")).updateAvailable, true);
    assert.equal(transport.mock.callCount(), 1);
    assert.equal(output.mock.callCount(), 0);
  });

  for (const [label, raw] of [
    [
      "expired",
      JSON.stringify({
        checkedAt: Date.now() - 86400000,
        latestVersion: "1.0.0",
      }),
    ],
    [
      "future-dated",
      JSON.stringify({
        checkedAt: Date.now() + 86400000,
        latestVersion: "1.0.0",
      }),
    ],
    ["malformed", "{"],
    [
      "invalid version",
      JSON.stringify({ checkedAt: Date.now(), latestVersion: "<script>" }),
    ],
    ["oversized", "x".repeat(4097)],
  ]) {
    it(`refreshes a ${label} cache`, async (t) => {
      const { cachePath } = isolate(t);
      writeFileSync(cachePath, raw);
      const transport = registry(t, (res) => {
        res.end('{"version":"2.0.0"}');
      });
      assert.equal((await getUpdateInfo("1.0.0")).latestVersion, "2.0.0");
      assert.equal(transport.mock.callCount(), 1);
    });
  }

  it("honors the environment opt-out even with a cached update", async (t) => {
    const { cachePath } = isolate(t);
    writeFileSync(
      cachePath,
      JSON.stringify({ checkedAt: Date.now(), latestVersion: "99.0.0" }),
    );
    process.env.CONTEXT_LENS_NO_UPDATE_CHECK = "1";
    const transport = registry(t, () => {});
    const output = t.mock.method(console, "error", () => {});
    assert.deepEqual(await getUpdateInfo("1.0.0"), {
      currentVersion: "1.0.0",
      latestVersion: null,
      updateAvailable: false,
    });
    checkForUpdate("1.0.0");
    await setImmediate();
    assert.equal(transport.mock.callCount(), 0);
    assert.equal(output.mock.callCount(), 0);
  });

  for (const failure of [
    "http",
    "json",
    "version",
    "prerelease",
    "oversized",
    "network",
    "timeout",
    "aborted",
  ]) {
    it(`silently caches a failed ${failure} attempt for a day`, async (t) => {
      const { cachePath } = isolate(t);
      const output = t.mock.method(console, "error", () => {});
      let statusCode = 200;
      if (failure === "http") {
        statusCode = 302;
      }
      const transport = registry(
        t,
        (res, req) => {
          switch (failure) {
            case "http":
              res.end();
              break;
            case "json":
              res.end("not json");
              break;
            case "version":
              res.end('{"version":"1.0.0\\nspoofed notice"}');
              break;
            case "prerelease":
              res.end('{"version":"2.0.0-beta.1"}');
              break;
            case "oversized":
              res.end("x".repeat(65537));
              break;
            case "network":
              req.emit("error", new Error("offline"));
              break;
            case "timeout":
              req.emit("timeout");
              break;
            case "aborted":
              res.destroy();
              break;
          }
        },
        statusCode,
      );
      assert.deepEqual(await getUpdateInfo("1.0.0"), {
        currentVersion: "1.0.0",
        latestVersion: null,
        updateAvailable: false,
      });
      await getUpdateInfo("1.0.0");
      assert.equal(transport.mock.callCount(), 1);
      assert.equal(
        JSON.parse(readFileSync(cachePath, "utf8")).latestVersion,
        null,
      );
      assert.equal(output.mock.callCount(), 0);
    });
  }
});
