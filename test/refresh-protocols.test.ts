import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { sumCosts } from "../src/core/cost.js";
import { estimateCost, parseContextInfo } from "../src/core.js";
import { parseResponseUsage } from "../src/lhar.js";
import {
  createPpqPricingLookup,
  estimatePpqCost,
} from "../src/server/ppq-pricing.js";
import { projectEntry } from "../src/server/projection.js";
import { Store } from "../src/server/store.js";
import type { ResponseData } from "../src/types.js";

// Contracts checked against official sources, not captured operator traffic:
// https://developers.openai.com/api/docs/guides/prompt-caching
// https://developers.openai.com/api/reference/resources/responses
// https://platform.claude.com/docs/en/build-with-claude/streaming
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
// https://aistudio.google.com/api-reference/generate-content
// https://aistudio.google.com/docs/long-decode?generate-content=true
// https://ppq.ai/llms.txt
function stream(events: unknown[]): ResponseData {
  return {
    streaming: true,
    chunks: events
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
  };
}

function temporaryStore() {
  const dir = mkdtempSync(join(tmpdir(), "lens-refresh-"));
  const options = {
    dataDir: dir,
    stateFile: join(dir, "state.jsonl"),
    maxSessions: 10,
    maxCompactMessages: 2,
    privacy: "full" as const,
  };
  return { dir, options, store: new Store(options) };
}

it("counts structured image outputs and classifies Gemini thought tokens", () => {
  const context = parseContextInfo(
    "openai",
    {
      model: "gpt-4o",
      input: [
        {
          type: "function_call_output",
          call_id: "call-1",
          output: [
            {
              type: "input_image",
              image_url: `data:image/png;base64,${"A".repeat(100_000)}`,
            },
          ],
        },
      ],
    },
    "responses",
  );
  assert.ok(
    context.messages[0].tokens >= 1600 && context.messages[0].tokens < 10_000,
  );
  const gemini = parseContextInfo(
    "gemini",
    {
      model: "gemini-2.5-pro",
      contents: [
        { role: "model", parts: [{ text: "Visible thought", thought: true }] },
      ],
    },
    "gemini",
  );
  assert.equal(gemini.messages[0].contentBlocks?.[0].type, "thinking");
});

describe("refreshed provider usage contracts", () => {
  it("partitions inclusive Responses reads/writes without adding lifetime splits twice", async () => {
    const response = {
      model: "gpt-6.1-sol",
      usage: {
        input_tokens: 1000,
        input_tokens_details: {
          cached_tokens: 200,
          cache_write_tokens: 300,
          cache_write_tokens_details: {
            ttl_30m_tokens: 200,
            ttl_12h_tokens: 100,
          },
        },
        output_tokens: 40,
        output_tokens_details: { reasoning_tokens: 10 },
      },
    };
    for (const data of [
      response,
      stream([
        { type: "response.created", response: { usage: { input_tokens: 10 } } },
        { type: "response.completed", response },
        {
          type: "response.in_progress",
          response: { usage: { input_tokens: 9999 } },
        },
      ]),
    ]) {
      const { dir, options, store } = temporaryStore();
      try {
        const usage = parseResponseUsage(data);
        assert.equal(usage.inputTokens, 500);
        assert.equal(usage.cacheReadTokens, 200);
        assert.equal(usage.cacheWriteTokens, 300);
        assert.equal(usage.cacheWrite30mTokens, 200);
        assert.equal(usage.cacheWrite12hTokens, 100);
        assert.equal(usage.outputTokens, 40);
        const body = { model: "gpt-6-luna", input: "Synthetic prompt" };
        const entry = store.storeRequest(
          parseContextInfo("openai", body, "responses"),
          data,
          "fixture",
          body,
        );
        assert.equal(entry.contextInfo.totalTokens, 1000);
        assert.equal(entry.contextInfo.model, "gpt-6-luna");
        assert.equal(
          projectEntry(entry, entry.contextInfo).responseModel,
          "gpt-6.1-sol",
        );
        // Installed core exposes no lifetime-aware pricing API. Unknown is honest.
        assert.equal(entry.costUsd, null);
        const record = await store.getExportRecord(entry, "full");
        assert.equal(record.gen_ai.usage.input_tokens, 500);
        assert.equal(record.usage_ext.cache_write_tokens, 300);
        assert.equal(record.usage_ext.cost_usd, null);
        const restored = new Store(options);
        restored.loadState();
        const [loaded] = restored.getCapturedRequests();
        assert.equal(loaded.costUsd, null);
        assert.equal(loaded.contextInfo.totalTokens, 1000);
        assert.equal(
          parseResponseUsage(loaded.response).cacheWrite12hTokens,
          100,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("keeps missing lifetime details distinct from explicit zero and accepts terminal zeroes", () => {
    assert.equal(
      parseResponseUsage({ usage: {} }).cacheWrite12hTokens,
      undefined,
    );
    const usage = parseResponseUsage(
      stream([
        {
          response: {
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              input_tokens_details: {
                cached_tokens: 20,
                cache_write_tokens: 30,
              },
            },
          },
        },
        {
          type: "response.completed",
          response: {
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              input_tokens_details: {
                cached_tokens: 0,
                cache_write_tokens: 0,
                cache_write_tokens_details: { ttl_12h_tokens: 0 },
              },
            },
          },
        },
      ]),
    );
    assert.equal(usage.hasInputTokens, true);
    assert.equal(usage.inputTokens, 0);
    assert.equal(usage.outputTokens, 0);
    assert.equal(usage.cacheWriteTokens, 0);
    assert.equal(usage.cacheWrite12hTokens, 0);
  });

  it("applies cumulative Anthropic deltas to input as well as output and retains mixed TTLs", () => {
    const usage = parseResponseUsage(
      stream([
        {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 500,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 300,
              cache_creation: {
                ephemeral_5m_input_tokens: 200,
                ephemeral_1h_input_tokens: 100,
              },
            },
          },
        },
        {
          type: "message_delta",
          usage: { input_tokens: 600, output_tokens: 20 },
        },
        { type: "message_delta", usage: { output_tokens: 40 } },
      ]),
    );
    assert.equal(usage.inputTokens, 600);
    assert.equal(usage.outputTokens, 40);
    assert.equal(usage.cacheWriteTokens, 300);
    assert.equal(usage.cacheWrite5mTokens, 200);
    assert.equal(usage.cacheWrite1hTokens, 100);
  });

  it("keeps Gemini context separate from tool-use billing and bills thoughts exactly once", async () => {
    const data = stream([
      {
        usageMetadata: {
          promptTokenCount: 1000,
          initialPromptTokenCount: 1000,
          cachedContentTokenCount: 200,
          toolUsePromptTokenCount: 50,
          candidatesTokenCount: 20,
          thoughtsTokenCount: 30,
        },
      },
      {
        usageMetadata: {
          promptTokenCount: 7000,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 60,
          totalTokenCount: 7150,
        },
      },
      { usageMetadata: {} },
    ]);
    const usage = parseResponseUsage(data);
    assert.equal(usage.inputTokens, 6850);
    assert.equal(usage.contextInputTokens, 1000);
    assert.equal(usage.outputTokens, 40);
    assert.equal(usage.billedOutputTokens, 100);
    const fallback = parseResponseUsage({
      usageMetadata: {
        promptTokenCount: 1000,
        toolUsePromptTokenCount: 50,
        thoughtsTokenCount: 60,
        totalTokenCount: 1150,
      },
    });
    assert.equal(fallback.outputTokens, 40);
    const merged = parseResponseUsage({
      usageMetadata: {
        promptTokenCount: 7000,
        initialPromptTokenCount: 1000,
        candidatesTokenCount: 40,
        thoughtsTokenCount: 60,
      },
    });
    assert.equal(merged.contextInputTokens, 1000);
    assert.equal(merged.inputTokens, 7000);
    const { dir, options, store } = temporaryStore();
    try {
      const body = {
        model: "gemini-2.0-flash",
        contents: [{ role: "user", parts: [{ text: "Synthetic prompt" }] }],
      };
      const entry = store.storeRequest(
        parseContextInfo("gemini", body, "gemini"),
        data,
        "fixture",
        body,
      );
      const expectedCost = estimateCost(body.model, 6850, 100, 200);
      assert.equal(entry.contextInfo.totalTokens, 1000);
      assert.equal(entry.costUsd, expectedCost);
      const restored = new Store(options);
      restored.loadState();
      const [loaded] = restored.getCapturedRequests();
      assert.equal(loaded.contextInfo.totalTokens, 1000);
      assert.equal(loaded.costUsd, expectedCost);
      assert.equal(parseResponseUsage(loaded.response).billedOutputTokens, 100);
      assert.equal(
        (await restored.getExportRecord(loaded, "standard")).usage_ext.cost_usd,
        expectedCost,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const testCase of [
    {
      name: "uses a Gemini initial prompt supplied without other input counters",
      snapshots: [
        { promptTokenCount: 7000 },
        { initialPromptTokenCount: 1000 },
      ],
      context: 1000,
      input: 7000,
    },
    {
      name: "retains an explicit zero Gemini initial prompt after a correction",
      snapshots: [
        { promptTokenCount: 7000, initialPromptTokenCount: 1000 },
        { initialPromptTokenCount: 0 },
        { promptTokenCount: 8000 },
      ],
      context: 0,
      input: 8000,
    },
    {
      name: "updates Gemini context from prompt snapshots when no initial count is supplied",
      snapshots: [{ promptTokenCount: 1000 }, { promptTokenCount: 7000 }],
      context: 7000,
      input: 7000,
    },
    {
      name: "ignores invalid Gemini initial counts without losing an earlier valid count",
      snapshots: [
        { promptTokenCount: 7000, initialPromptTokenCount: 1000 },
        { promptTokenCount: 8000, initialPromptTokenCount: -1 },
      ],
      context: 1000,
      input: 8000,
    },
  ]) {
    it(testCase.name, () => {
      for (const data of [
        stream(testCase.snapshots.map((usageMetadata) => ({ usageMetadata }))),
        stream(
          testCase.snapshots.map((usageMetadata) => ({
            response: { usageMetadata },
          })),
        ),
      ]) {
        const usage = parseResponseUsage(data);
        assert.equal(usage.contextInputTokens, testCase.context);
        assert.equal(usage.inputTokens, testCase.input);
      }
    });
  }
});

describe("PPQ public pricing contract", () => {
  it("resolves aliases, validates denomination, and applies cache rates including explicit zero", async () => {
    const pricing = {
      type: "per_token",
      currency: "USD",
      input_per_1M_tokens: 2,
      output_per_1M_tokens: 8,
      cache_read_per_1M_tokens: 0,
      cache_write_per_1M_tokens: 3,
    } as const;
    const lookup = createPpqPricingLookup(async () =>
      Response.json({
        data: [
          { id: "vendor/model", aliases: ["short-model"], pricing },
          { id: "wrong-currency", pricing: { ...pricing, currency: "EUR" } },
          { id: "wrong-unit", pricing: { ...pricing, type: "per_image" } },
        ],
      }),
    );
    assert.deepEqual(await lookup("short-model"), pricing);
    assert.equal(await lookup("wrong-currency"), null);
    assert.equal(await lookup("wrong-unit"), null);
    assert.equal(estimatePpqCost(pricing, 1000, 250, 2000, 1000), 0.007);
    assert.equal(
      estimatePpqCost(
        {
          ...pricing,
          cache_read_per_1M_tokens: null,
          cache_write_per_1M_tokens: null,
        },
        1000,
        250,
        2000,
        1000,
      ),
      0.01,
    );
    assert.equal(sumCosts([0.007, null]), null);
  });

  it("uses the served model alias and fresh/cache partitions through persistence", async () => {
    const { dir, options } = temporaryStore();
    const pricing = {
      input_per_1M_tokens: 2,
      output_per_1M_tokens: 8,
      cache_read_per_1M_tokens: 0.5,
      cache_write_per_1M_tokens: 3,
    };
    const store = new Store({
      ...options,
      ppqPricingLookup: async (model) => {
        assert.equal(model, "served-model");
        return pricing;
      },
    });
    try {
      const body = { model: "requested-model", input: "Synthetic prompt" };
      const entry = store.storeRequest(
        parseContextInfo("openai", body, "responses"),
        {
          model: "served-model",
          usage: {
            input_tokens: 1000,
            input_tokens_details: {
              cached_tokens: 200,
              cache_write_tokens: 300,
            },
            output_tokens: 250,
          },
        },
        "fixture",
        body,
        { targetUrl: "https://api.ppq.ai/v1/responses" },
      );
      await setImmediate();
      assert.equal(entry.costUsd, estimatePpqCost(pricing, 500, 250, 200, 300));
      const restored = new Store(options);
      restored.loadState();
      assert.equal(restored.getCapturedRequests()[0].costUsd, entry.costUsd);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("keeps distinct reasoning/image pricing unknown through PPQ persistence", async () => {
  for (const extra of [
    { reasoning_per_1M_tokens: 16 },
    { image_input_per_1M_tokens: 4 },
  ]) {
    const pricing = {
      input_per_1M_tokens: 2,
      output_per_1M_tokens: 8,
      ...extra,
    };
    assert.equal(estimatePpqCost(pricing, 1000, 250), null);
    const { dir, options } = temporaryStore();
    const store = new Store({
      ...options,
      ppqPricingLookup: async () => pricing,
    });
    try {
      const body = { model: "gpt-4o", input: "Synthetic prompt" };
      const entry = store.storeRequest(
        parseContextInfo("openai", body, "responses"),
        {
          usage: {
            input_tokens: 1000,
            output_tokens: 250,
            output_tokens_details: { reasoning_tokens: 50 },
          },
        },
        "fixture",
        body,
        { targetUrl: "https://api.ppq.ai/v1/responses" },
      );
      await setImmediate();
      assert.equal(entry.costUsd, null);
      assert.equal(
        (await store.getExportRecord(entry, "standard")).usage_ext.cost_usd,
        null,
      );
      const restored = new Store(options);
      restored.loadState();
      assert.equal(restored.getCapturedRequests()[0].costUsd, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
