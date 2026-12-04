import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  computeAgentKey,
  extractConversationLabel,
  parseContextInfo,
} from "../src/core.js";
import { Store } from "../src/server/store.js";
import type { ResponseData } from "../src/types.js";

const taskBody = {
  model: "gpt-4o",
  input: [{ role: "user", content: "Read the task input" }],
};
const taskResponse = {
  id: "resp-task",
  output: [
    {
      type: "custom_tool_call",
      name: "exec",
      call_id: "call-exec",
      input: "read task input",
    },
  ],
};
const resultBody = {
  model: "gpt-4o",
  previous_response_id: "resp-task",
  input: [
    {
      type: "custom_tool_call_output",
      call_id: "call-exec",
      output: "Task result",
    },
  ],
};

describe("Responses agent continuity", () => {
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
    dir = mkdtempSync(path.join(tmpdir(), "context-lens-response-agent-"));
    store = openStore();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function addRequest(
    body: Record<string, unknown>,
    response: ResponseData,
    sessionId: string | null = "task-session",
  ) {
    return store.storeRequest(
      parseContextInfo("chatgpt", body, "responses"),
      response,
      "codex",
      body,
      { httpStatus: 200 },
      {},
      sessionId,
    );
  }

  function writeLegacyState(): void {
    const stateFile = path.join(dir, "state.jsonl");
    const lines = readFileSync(stateFile, "utf8").trim().split("\n");
    const legacy = lines.map((line) => {
      const record = JSON.parse(line);
      if (record.type === "entry") {
        delete record.data.responseId;
        delete record.data.previousResponseId;
        record.data.agentKey = computeAgentKey(record.data.contextInfo);
        record.data.agentLabel = extractConversationLabel(
          record.data.contextInfo,
        );
      }
      return JSON.stringify(record);
    });
    writeFileSync(stateFile, `${legacy.join("\n")}\n`);
  }

  for (const streaming of [false, true]) {
    it(`preserves linked tool-call/result agent identity, streaming=${streaming}`, () => {
      let response: ResponseData = taskResponse;
      if (streaming) {
        response = {
          streaming: true,
          chunks: `data: ${JSON.stringify({ type: "response.completed", response: taskResponse })}\n\n`,
        };
      }
      const task = addRequest(taskBody, response);
      const result = addRequest(resultBody, { id: "resp-result" });
      assert.notEqual(
        computeAgentKey(parseContextInfo("chatgpt", resultBody, "responses")),
        task.agentKey,
      );
      assert.equal(result.agentKey, task.agentKey);
      assert.equal(result.agentLabel, task.agentLabel);
      assert.equal(task.rawBody, undefined);

      for (const legacy of [false, true]) {
        if (legacy) {
          writeLegacyState();
        }
        store = openStore();
        store.loadState();
        const entries = store.getCapturedRequests();
        const restoredTask = entries.find((entry) => entry.id === task.id);
        const restoredResult = entries.find((entry) => entry.id === result.id);
        assert.ok(restoredTask);
        assert.ok(restoredResult);
        assert.equal(restoredTask.responseId, "resp-task");
        assert.equal(restoredResult.previousResponseId, "resp-task");
        assert.equal(restoredResult.agentKey, restoredTask.agentKey);
        assert.equal(restoredResult.agentLabel, restoredTask.agentLabel);
      }
      // A new delta after restart also resolves the restored response identity.
      const continued = addRequest(
        { ...resultBody, previous_response_id: "resp-result" },
        { id: "resp-continued" },
        null,
      );
      assert.equal(continued.conversationId, task.conversationId);
      assert.equal(continued.agentKey, task.agentKey);
    });
  }

  it("keeps unlinked subagents separate despite sharing source and conversation", () => {
    const task = addRequest(taskBody, taskResponse);
    const subagent = addRequest(
      {
        ...taskBody,
        input: [{ role: "user", content: "Inspect another file" }],
      },
      { id: "resp-subagent" },
    );
    const result = addRequest(resultBody, { id: "resp-result" });
    assert.equal(subagent.conversationId, task.conversationId);
    assert.notEqual(subagent.agentKey, task.agentKey);
    assert.equal(result.agentKey, task.agentKey);
    const subagentResult = addRequest(
      { ...resultBody, previous_response_id: "resp-subagent" },
      { id: "resp-subagent-result" },
    );
    assert.equal(subagentResult.agentKey, subagent.agentKey);
    writeLegacyState();
    store = openStore();
    store.loadState();
    const entries = new Map(
      store.getCapturedRequests().map((entry) => [entry.id, entry]),
    );
    assert.equal(
      entries.get(result.id)?.agentKey,
      entries.get(task.id)?.agentKey,
    );
    assert.equal(
      entries.get(subagentResult.id)?.agentKey,
      entries.get(subagent.id)?.agentKey,
    );
    assert.notEqual(
      entries.get(subagent.id)?.agentKey,
      entries.get(task.id)?.agentKey,
    );
  });

  it("does not inherit an unknown response or another conversation's response", () => {
    const task = addRequest(taskBody, taskResponse);
    const unknown = addRequest(
      { ...resultBody, previous_response_id: "resp-missing" },
      { id: "resp-unknown" },
    );
    const otherConversation = addRequest(
      resultBody,
      { id: "resp-other" },
      "other-session",
    );
    assert.notEqual(unknown.agentKey, task.agentKey);
    assert.notEqual(otherConversation.agentKey, task.agentKey);
  });

  it("does not guess between ambiguous response identities", () => {
    const task = addRequest(taskBody, taskResponse);
    const duplicate = addRequest(
      { ...taskBody, input: [{ role: "user", content: "Independent task" }] },
      taskResponse,
    );
    const result = addRequest(resultBody, { id: "resp-result" });
    assert.notEqual(result.agentKey, task.agentKey);
    assert.notEqual(result.agentKey, duplicate.agentKey);
  });

  it("does not inherit agent identity from a prewarm", () => {
    const warmup = addRequest(
      { model: "gpt-4o", generate: false, input: [] },
      { id: "resp-warmup" },
    );
    const task = addRequest(
      { ...taskBody, previous_response_id: "resp-warmup" },
      taskResponse,
    );
    assert.equal(warmup.isWarmup, true);
    assert.notEqual(task.agentKey, warmup.agentKey);
  });

  it("restores a linked sequence in parent order when timestamps tie", () => {
    const task = addRequest(taskBody, taskResponse);
    let previousResponseId = taskResponse.id;
    for (let index = 0; index < 8; index++) {
      const responseId = `resp-chain-${index}`;
      addRequest(
        { ...resultBody, previous_response_id: previousResponseId },
        { id: responseId },
      );
      previousResponseId = responseId;
    }
    writeLegacyState();
    const stateFile = path.join(dir, "state.jsonl");
    const lines = readFileSync(stateFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const record = JSON.parse(line);
        if (record.type === "entry") {
          record.data.timestamp = task.timestamp;
        }
        return JSON.stringify(record);
      });
    writeFileSync(stateFile, `${lines.join("\n")}\n`);
    store = openStore();
    store.loadState();
    const entries = store.getCapturedRequests();
    assert.equal(entries.length, 9);
    assert.ok(entries.every((entry) => entry.agentKey === task.agentKey));
  });

  it("keeps legacy content-derived identity when request link evidence is missing", () => {
    addRequest(taskBody, taskResponse);
    const result = addRequest(resultBody, { id: "resp-result" });
    writeLegacyState();
    rmSync(path.join(dir, "details", `${result.id}.json`));
    store = openStore();
    store.loadState();
    const restored = store
      .getCapturedRequests()
      .find((entry) => entry.id === result.id);
    assert.ok(restored);
    assert.equal(restored.previousResponseId, undefined);
    assert.equal(
      restored.agentKey,
      computeAgentKey(parseContextInfo("chatgpt", resultBody, "responses")),
    );
  });
});
