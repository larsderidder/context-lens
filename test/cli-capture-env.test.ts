import assert from "node:assert/strict";
import { it } from "node:test";

import {
  restoreCaptureEnv,
  snapshotCaptureEnv,
} from "../src/cli/capture-env.js";
import { prepareChildLaunch } from "../src/cli/child-launch.js";
import { toMitmToolConfig } from "../src/cli-utils.js";

it("restores existing routing and removes only capture overrides", () => {
  const original = {
    PATH: "/bin",
    PI_CODING_AGENT_DIR: "/custom/pi",
    https_proxy: "http://localhost:3128",
    HTTPS_PROXY: "http://localhost:3129",
    NODE_EXTRA_CA_CERTS: "/custom/ca.pem",
    NODE_USE_ENV_PROXY: "0",
  };
  const launch = prepareChildLaunch({
    commandName: "pi",
    commandArguments: [],
    toolConfig: toMitmToolConfig(
      { childEnv: {}, extraArgs: [], serverEnv: {}, needsMitm: false },
      {
        port: 8080,
        proxyUrl: "http://localhost:8080",
        extraArgs: [],
        addonPath: "/addon.py",
        lensSource: "pi",
        lensSessionId: "random",
      },
    ),
    useMitm: true,
    sessionTag: "fixture",
    baseEnv: original,
    proxyUrl: "http://localhost:4040",
    certPath: "/capture/ca.pem",
    certExists: () => true,
  });
  assert.equal(launch.env.https_proxy, "http://localhost:8080");
  assert.equal(launch.env.HTTPS_PROXY, "http://localhost:8080");
  assert.deepEqual(restoreCaptureEnv(launch.env), original);
});

it("restores the agent directory after reverse-proxy capture", () => {
  const launch = prepareChildLaunch({
    commandName: "pi",
    commandArguments: [],
    toolConfig: {
      childEnv: { PI_CODING_AGENT_DIR: "/temporary-prefix" },
      extraArgs: [],
      serverEnv: {},
      needsMitm: false,
    },
    useMitm: false,
    sessionTag: "fixture",
    baseEnv: {},
    proxyUrl: "http://localhost:4040",
    preparePiAgentDir: () => "/temporary-capture-config",
  });
  assert.equal(launch.env.PI_CODING_AGENT_DIR, "/temporary-capture-config");
  assert.deepEqual(restoreCaptureEnv(launch.env), {});
});

it("does not snapshot unrelated environment variables", () => {
  const snapshot = snapshotCaptureEnv({ UNRELATED: "do-not-copy" });
  assert.ok(!snapshot.includes("do-not-copy"));
  const env = { CONTEXT_LENS_ORIGINAL_ENV: snapshot, UNRELATED: "keep" };
  assert.deepEqual(restoreCaptureEnv(env), { UNRELATED: "keep" });
});

it("rejects missing or malformed originals without guessing at routing", () => {
  for (const value of [
    undefined,
    "invalid",
    "null",
    "[]",
    "{}",
    '{"https_proxy":42}',
  ]) {
    assert.throws(
      () => restoreCaptureEnv({ CONTEXT_LENS_ORIGINAL_ENV: value }),
      /original|Original/,
    );
  }
});
