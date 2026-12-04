import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { ingestCapture } from "../src/analysis/ingest.js";
import { estimateCost } from "../src/core.js";
import { parseResponseUsage } from "../src/lhar.js";
import type { CaptureData } from "../src/proxy/capture.js";
import { Store } from "../src/server/store.js";

// Feed actual addon output into ingestion, stubbing only mitmproxy and delivery.
const CAPTURE_SCRIPT = String.raw`
import contextlib
import io
import json
import sys
from unittest.mock import patch

sys.path.insert(0, "test")
from test_mitm_agy import REQUEST, RESPONSE, make_flow, mitm_addon

options = json.loads(sys.argv[1])
flow = make_flow(options["host"], options["path"])
if options.get("omitUserAgent"):
    del flow.request.headers["user-agent"]
request = REQUEST.copy()
response = RESPONSE
if options["urlOnly"]:
    del request["model"]
if not options["wrapped"]:
    request = request["request"]
    response = response["response"]
request_text = json.dumps(request)
response_text = json.dumps(response)
if options["streaming"]:
    response_text = f"data: {response_text}\n\n"
    flow.response.headers["content-type"] = "text/event-stream"
flow.request.raw_content = request_text.encode()
flow.request.get_text = lambda: request_text
flow.response.raw_content = response_text.encode()
flow.response.get_text = lambda: response_text
with (
    patch.object(mitm_addon, "CONTEXT_LENS_SOURCE", options["source"]),
    patch.object(mitm_addon, "CONTEXT_LENS_SESSION_ID", "offline-agy-session"),
    patch.object(mitm_addon, "_post_capture") as post_capture,
    contextlib.redirect_stdout(io.StringIO()),
):
    mitm_addon.response(flow)
post_capture.assert_called_once()
print(post_capture.call_args.args[0].decode())
`;

const exchanges = [
  {
    name: "cloudcode wrapped JSON",
    host: "cloudcode-pa.googleapis.com",
    path: "/v1internal:generateContent",
    wrapped: true,
    urlOnly: false,
    streaming: false,
    source: "agy",
    expectedSource: "agy",
  },
  {
    name: "cloudcode legacy source fallback without user-agent",
    host: "cloudcode-pa.googleapis.com",
    path: "/v1internal:generateContent",
    wrapped: true,
    urlOnly: false,
    streaming: false,
    source: null,
    omitUserAgent: true,
    expectedSource: "gemini",
  },
  {
    name: "cloudcode user-agent detection over provider fallback",
    host: "cloudcode-pa.googleapis.com",
    path: "/v1internal:streamGenerateContent?alt=sse",
    wrapped: true,
    urlOnly: false,
    streaming: true,
    source: null,
    expectedSource: "antigravity",
  },
  {
    name: "enterprise wrapped SSE with URL-only model",
    host: "businessaicode.eu.rep.googleapis.com",
    path: "/v1main/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    wrapped: true,
    urlOnly: true,
    streaming: true,
    source: "agy",
    expectedSource: "agy",
  },
  {
    name: "AI Code experience SSE with user-agent source detection",
    host: "aicode.googleapis.com",
    path: "/v1main/experiences/default:streamGenerateContent?alt=sse",
    wrapped: true,
    urlOnly: false,
    streaming: true,
    source: null,
    expectedSource: "antigravity",
  },
  {
    name: "direct Gemini JSON with URL-only model",
    host: "generativelanguage.googleapis.com",
    path: "/v1beta/models/gemini-2.5-pro:generateContent",
    wrapped: false,
    urlOnly: true,
    streaming: false,
    source: "agy",
    expectedSource: "agy",
  },
  {
    name: "Vertex model JSON with URL-only model",
    host: "aiplatform.us.rep.googleapis.com",
    path: "/v1/projects/offline/locations/us/publishers/google/models/gemini-2.5-pro:generateContent",
    wrapped: false,
    urlOnly: true,
    streaming: false,
    source: "agy",
    expectedSource: "agy",
  },
  {
    name: "custom gateway prefix with URL-only model",
    host: "gateway.example.com",
    path: "/gateway/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    wrapped: false,
    urlOnly: true,
    streaming: true,
    source: "agy",
    expectedSource: "agy",
  },
];

describe("Antigravity addon capture ingestion", () => {
  let store: Store;
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "agy-ingest-test-"));
    store = new Store({
      dataDir: join(directory, "data"),
      stateFile: join(directory, "data", "state.jsonl"),
      maxSessions: 10,
      maxCompactMessages: 60,
    });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  for (const exchange of exchanges) {
    it(`ingests ${exchange.name} with tools and cached usage`, (t) => {
      let capture: CaptureData | undefined;
      for (const python of ["python3", "python"]) {
        const result = spawnSync(
          python,
          ["-c", CAPTURE_SCRIPT, JSON.stringify(exchange)],
          { cwd: process.cwd(), encoding: "utf8", timeout: 10000 },
        );
        if (
          result.error &&
          "code" in result.error &&
          result.error.code === "ENOENT"
        ) {
          continue;
        }
        const diagnostics = [
          result.error?.message,
          result.stdout,
          result.stderr,
        ].join("\n");
        assert.ok(!result.error, diagnostics);
        assert.equal(result.status, 0, diagnostics);
        capture = JSON.parse(result.stdout) as CaptureData;
        break;
      }
      if (!capture) {
        t.skip("Python is not installed");
        return;
      }

      assert.equal(capture.apiFormat, "gemini");
      ingestCapture(store, capture);
      const entries = store.getCapturedRequests();
      assert.equal(entries.length, 1);
      const entry = entries[0];
      assert.equal(entry.source, exchange.expectedSource);
      assert.equal(entry.contextInfo.provider, "gemini");
      assert.equal(entry.contextInfo.apiFormat, "gemini");
      assert.equal(entry.contextInfo.model, "gemini-2.5-pro");
      assert.equal(entry.contextInfo.totalTokens, 100);
      const detail = store.getEntryDetail(entry.id);
      assert.ok(detail);
      assert.deepEqual(detail.systemPrompts, [
        { content: "You are a coding assistant." },
      ]);
      assert.equal(detail.messages.length, 3);
      assert.equal(detail.messages[1].role, "assistant");
      assert.match(detail.messages[1].content, /read_file/);
      assert.match(detail.messages[2].content, /hello/);
      assert.equal(detail.tools.length, 1);
      const tool = detail.tools[0];
      assert.ok("name" in tool);
      assert.equal(tool.name, "read_file");

      const usage = parseResponseUsage(entry.response);
      assert.equal(usage.inputTokens, 40);
      assert.equal(usage.cacheReadTokens, 60);
      assert.equal(usage.outputTokens, 12);
      assert.equal(usage.thinkingTokens, 5);
      assert.equal(usage.billedOutputTokens, 17);
      // The shared catalog leaves redirected Gemini model IDs unpriced.
      assert.equal(
        entry.costUsd,
        estimateCost("gemini-2.5-pro", 40, 17, 60, 0),
      );
      assert.equal(entry.targetUrl, `https://${exchange.host}${exchange.path}`);
      assert.equal(entry.requestBytes, capture.requestBytes);
      assert.equal(entry.responseBytes, capture.responseBytes);
      assert.ok(entry.conversationId);
    });
  }
});
