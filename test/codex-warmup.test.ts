import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isWarmupRequest, parseContextInfo } from "../src/core.js";
import { createApiApp } from "../src/server/api.js";
import { Store } from "../src/server/store.js";
import type { ConversationGroup } from "../src/types.js";

const warmupBody = { model: "gpt-4o", generate: false, input: [] };
const taskInput = [{ role: "user", content: "Read the task input" }];

describe("Codex prewarms", () => {
  let dir: string;
  let store: Store;

  function openStore(): Store {
    return new Store({
      dataDir: dir,
      stateFile: path.join(dir, "state.jsonl"),
      maxSessions: 10,
      maxCompactMessages: 2,
      privacy: "full",
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "context-lens-warmup-test-"));
    store = openStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function addRequest(body: Record<string, unknown>, status = 200) {
    return store.storeRequest(
      parseContextInfo("chatgpt", body, "responses"),
      { usage: { input_tokens: 0, output_tokens: 0 } },
      "codex",
      body,
      { httpStatus: status },
      {},
      "codex-task-session",
    );
  }

  async function getConversation(
    id: string | null,
  ): Promise<ConversationGroup> {
    assert.ok(id);
    const response = await createApiApp(store).request(
      `/api/conversations/${id}`,
    );
    assert.equal(response.status, 200);
    return response.json();
  }

  function removeWarmupMetadata(): void {
    const stateFile = path.join(dir, "state.jsonl");
    const lines = readFileSync(stateFile, "utf8").trim().split("\n");
    const legacy = lines.map((line) => {
      const record = JSON.parse(line);
      delete record.data.isWarmup;
      return JSON.stringify(record);
    });
    writeFileSync(stateFile, `${legacy.join("\n")}\n`);
  }

  it("recognizes prewarms in legacy state using retained request evidence", async () => {
    const warmup = addRequest(warmupBody);
    const task = addRequest({ model: "gpt-4o", input: taskInput });
    removeWarmupMetadata();
    store = openStore();
    store.loadState();

    const conversation = await getConversation(task.conversationId);
    assert.deepEqual(
      conversation.entries.map((entry) => entry.id),
      [task.id],
    );
    assert.equal(
      store.getCapturedRequests().find((entry) => entry.id === warmup.id)
        ?.isWarmup,
      true,
    );
  });

  it("keeps empty legacy calls visible without retained prewarm evidence", async () => {
    const unknown = addRequest(warmupBody);
    removeWarmupMetadata();
    rmSync(path.join(dir, "details", `${unknown.id}.json`));
    store = openStore();
    store.loadState();

    const conversation = await getConversation(unknown.conversationId);
    assert.equal(conversation.entries[0].id, unknown.id);
    assert.equal(conversation.entries[0].isWarmup, undefined);
  });

  it("keeps prewarm evidence but excludes it from turns, agents and summaries after reload", async () => {
    const warmup = addRequest(warmupBody);
    const task = addRequest({ model: "gpt-4o", input: taskInput });
    assert.equal(warmup.isWarmup, true);
    assert.equal(warmup.rawBody, undefined);
    assert.equal(store.getCapturedRequests().length, 2);

    for (const phase of ["fresh", "reloaded"]) {
      if (phase === "reloaded") {
        store = openStore();
        store.loadState();
      }
      const conversation = await getConversation(task.conversationId);
      assert.deepEqual(
        conversation.entries.map((entry) => entry.id),
        [task.id],
      );
      assert.equal(conversation.agents.length, 1);
      const response = await createApiApp(store).request(
        "/api/requests?summary=true",
      );
      const summary = await response.json();
      assert.equal(summary.conversations[0].entryCount, 1);
      assert.deepEqual(summary.conversations[0].tokenHistory, [
        task.contextInfo.totalTokens,
      ]);
      assert.equal(
        store.getCapturedRequests().find((entry) => entry.id === warmup.id)
          ?.isWarmup,
        true,
      );

      const exported = await createApiApp(store).request(
        "/api/export/lhar.json?privacy=full",
      );
      const archive = await exported.json();
      assert.equal(archive.lhar.entries.length, 2);
      assert.equal(archive.lhar.entries[0].raw.request_body.generate, false);
    }
  });

  it("does not create a visible conversation from a prewarm alone", async () => {
    addRequest(warmupBody);
    const response = await createApiApp(store).request("/api/requests");
    const data = await response.json();
    assert.deepEqual(data.conversations, []);
    assert.deepEqual(data.ungrouped, []);
  });

  for (const [name, body] of [
    ["nonempty generate:false input", { ...warmupBody, input: taskInput }],
    ["empty generate:true input", { ...warmupBody, generate: true }],
    ["empty input without generate", { model: "gpt-4o", input: [] }],
    ["missing input", { model: "gpt-4o", generate: false }],
    ["string input", { ...warmupBody, input: "" }],
    ["nonboolean generate", { ...warmupBody, generate: "false" }],
  ] as const) {
    it(`retains genuine or unknown calls with ${name}, even failed and zero-usage`, async () => {
      const task = addRequest(body, 500);
      assert.equal(task.isWarmup, false);
      const conversation = await getConversation(task.conversationId);
      assert.equal(conversation.entries[0].id, task.id);
      assert.equal(conversation.entries[0].httpStatus, 500);
      assert.equal(conversation.entries[0].contextInfo.totalTokens, 0);
      removeWarmupMetadata();
      store = openStore();
      store.loadState();
      const restored = await getConversation(task.conversationId);
      assert.equal(restored.entries[0].id, task.id);
      assert.notEqual(restored.entries[0].isWarmup, true);
    });
  }

  it("does not interpret other API formats as Responses prewarms", () => {
    for (const format of [
      "anthropic-messages",
      "chat-completions",
      "gemini",
      "unknown",
    ]) {
      const context = parseContextInfo("openai", warmupBody, format);
      assert.equal(isWarmupRequest(context, warmupBody), false);
    }
    const context = parseContextInfo("chatgpt", warmupBody, "chatgpt-backend");
    assert.equal(isWarmupRequest(context, warmupBody), true);
    assert.equal(isWarmupRequest(context, undefined), false);
  });
});
