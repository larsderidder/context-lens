import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { prepareChildLaunch } from "../src/cli/child-launch.js";
import {
  getMitmConfig,
  getToolConfig,
  toMitmToolConfig,
} from "../src/cli-utils.js";
import type { ToolConfig } from "../src/types.js";

const reverseProxyTool: ToolConfig = {
  childEnv: {
    ANTHROPIC_BASE_URL: "http://localhost:4040/custom",
  },
  extraArgs: ["--verbose"],
  serverEnv: {},
  needsMitm: false,
};

const mitmTool: ToolConfig = {
  childEnv: {
    SSL_CERT_FILE: "[CA_CERT_PATH]",
  },
  extraArgs: [],
  serverEnv: {},
  needsMitm: true,
};

describe("child launch planning", () => {
  it("injects session tags into reverse proxy env vars", () => {
    const plan = prepareChildLaunch({
      commandName: "custom",
      commandArguments: ["hello"],
      toolConfig: reverseProxyTool,
      useMitm: false,
      sessionTag: "deadbeef",
      baseEnv: {},
      proxyUrl: "http://localhost:4040",
      cwd: "/repo",
      nodeExecPath: "/usr/bin/node",
      certPath: "/cert.pem",
      certExists: () => false,
      fileExists: () => false,
    });

    assert.deepEqual(plan.spawnArgs, ["--verbose", "hello"]);
    assert.equal(
      plan.env.ANTHROPIC_BASE_URL,
      "http://localhost:4040/custom/deadbeef",
    );
    assert.equal(plan.sessionTag, "deadbeef");
  });

  it("fills mitm CA placeholders when the certificate exists", () => {
    const plan = prepareChildLaunch({
      commandName: "codex",
      commandArguments: [],
      toolConfig: mitmTool,
      useMitm: true,
      sessionTag: "deadbeef",
      baseEnv: {},
      proxyUrl: "http://localhost:4040",
      cwd: "/repo",
      nodeExecPath: "/usr/bin/node",
      certPath: "/cert.pem",
      certExists: () => true,
      fileExists: () => false,
      platform: "darwin",
    });

    assert.equal(plan.env.SSL_CERT_FILE, "/cert.pem");
    assert.equal(plan.mitmCertWarningPath, "/cert.pem");
    assert.deepEqual(plan.warnings, []);
  });

  it("routes Go agy through the selected proxy even with an inherited HTTPS_PROXY", () => {
    const baseEnv = {
      HTTPS_PROXY: "http://upstream.invalid:3128",
      https_proxy: "http://another.invalid:3128",
      SSL_CERT_FILE: "/original-ca.pem",
      NO_PROXY: "localhost,.internal",
      no_proxy: "127.0.0.1",
    };
    const plan = prepareChildLaunch({
      commandName: "agy",
      commandArguments: ["--continue", "--effort", "high"],
      toolConfig: toMitmToolConfig(
        getToolConfig("agy"),
        getMitmConfig({ CONTEXT_LENS_MITM_PORT: "24083" }),
      ),
      useMitm: false,
      sessionTag: "agy-session",
      baseEnv,
      proxyUrl: "http://localhost:4040",
      certPath: "/capture-ca.pem",
      certExists: () => true,
    });

    assert.equal(plan.spawnCommand, "agy");
    assert.deepEqual(plan.spawnArgs, ["--continue", "--effort", "high"]);
    assert.equal(plan.env.HTTPS_PROXY, "http://localhost:24083");
    assert.equal(plan.env.https_proxy, "http://localhost:24083");
    assert.equal(plan.env.SSL_CERT_FILE, "/capture-ca.pem");
    assert.equal(plan.env.GOOGLE_GEMINI_BASE_URL, undefined);
    assert.equal(plan.env.CODE_ASSIST_ENDPOINT, undefined);
    assert.equal(plan.env.AGY_PROXY_STRICT_SSL, undefined);
    assert.equal(plan.env.NO_PROXY, baseEnv.NO_PROXY);
    assert.equal(plan.env.no_proxy, baseEnv.no_proxy);
    assert.equal(baseEnv.HTTPS_PROXY, "http://upstream.invalid:3128");
    assert.deepEqual(plan.warnings, []);
  });

  it("checks macOS system certificate trust for agy", () => {
    const plan = prepareChildLaunch({
      commandName: "agy",
      commandArguments: [],
      toolConfig: toMitmToolConfig(getToolConfig("agy"), getMitmConfig({})),
      useMitm: false,
      sessionTag: "agy-macos",
      baseEnv: {},
      proxyUrl: "http://localhost:4040",
      certPath: "/capture-ca.pem",
      certExists: () => true,
      platform: "darwin",
    });
    assert.equal(plan.mitmCertWarningPath, "/capture-ca.pem");
  });

  it("uses the local Bryti dist CLI in dev mode", () => {
    const brytiTool: ToolConfig = {
      childEnv: { BRYTI_DATA_DIR: "/tmp/context-lens-bryti-" },
      extraArgs: [],
      serverEnv: {},
      needsMitm: false,
    };
    const plan = prepareChildLaunch({
      commandName: "bryti",
      commandArguments: ["serve"],
      toolConfig: brytiTool,
      useMitm: false,
      sessionTag: "deadbeef",
      baseEnv: {},
      proxyUrl: "http://localhost:4040",
      cwd: "/repo",
      nodeExecPath: "/usr/bin/node",
      certPath: "/cert.pem",
      certExists: () => false,
      fileExists: (candidate) =>
        candidate === path.join("/repo", "dist", "cli.js"),
      prepareBrytiDataDir: () => "/tmp/bryti-prepared",
    });

    assert.equal(plan.spawnCommand, "/usr/bin/node");
    assert.deepEqual(plan.spawnArgs, [
      path.join("/repo", "dist", "cli.js"),
      "serve",
    ]);
    assert.equal(plan.env.BRYTI_DATA_DIR, "/tmp/bryti-prepared");
    assert.equal(plan.brytiDataDirToCleanup, "/tmp/bryti-prepared");
  });

  it("marks wrapped Pi processes to prevent nested extension restarts", () => {
    const plan = prepareChildLaunch({
      commandName: "pi",
      commandArguments: ["--session", "/tmp/session.jsonl"],
      toolConfig: mitmTool,
      useMitm: true,
      sessionTag: "deadbeef",
      baseEnv: {},
      proxyUrl: "http://localhost:4040",
      certExists: () => true,
    });
    assert.equal(plan.env.CONTEXT_LENS_ACTIVE, "1");
    assert.equal(plan.piAgentDirToCleanup, undefined);
    assert.deepEqual(plan.spawnArgs, ["--session", "/tmp/session.jsonl"]);
  });
});
