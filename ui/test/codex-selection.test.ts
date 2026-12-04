import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchConversation } from '@/api'
import type { ConversationGroup } from '@/api-types'
import { useSessionStore } from '@/stores/session'
import { classifyEntries } from '@/utils/messages'
import { computeAgentKey, extractConversationLabel, parseContextInfo } from '../../src/core'
import { createApiApp } from '../../src/server/api'
import { Store } from '../../src/server/store'

vi.mock('@/api', () => ({ fetchConversation: vi.fn() }))

describe('Codex default selection', () => {
  let dir: string | undefined

  afterEach(() => {
    vi.clearAllMocks()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps linked task calls in one main sequence and opens the latest retained context', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'context-lens-codex-selection-'))
    const options = {
      dataDir: dir,
      stateFile: path.join(dir, 'state.jsonl'),
      maxSessions: 10,
      maxCompactMessages: 60,
      privacy: 'full' as const,
    }
    let backend = new Store(options)

    function addRequest(
      body: Record<string, unknown>,
      inputTokens: number,
      response: Record<string, unknown>,
    ) {
      return backend.storeRequest(
        parseContextInfo('chatgpt', body, 'responses'),
        { ...response, usage: { input_tokens: inputTokens, output_tokens: 0 } },
        'codex',
        body,
        { httpStatus: 200 },
        {},
        'codex-selection-session',
      )
    }

    const warmup = addRequest({ model: 'gpt-4o', generate: false, input: [] }, 2, { id: 'resp-warmup' })
    const task = addRequest({
      model: 'gpt-4o',
      input: [{ role: 'user', content: 'Read the task input' }],
    }, 16975, {
      id: 'resp-task',
      output: [{ type: 'custom_tool_call', name: 'exec', call_id: 'exec-1', input: 'read task input' }],
    })
    const toolResult = addRequest({
      model: 'gpt-4o',
      previous_response_id: 'resp-task',
      input: [{ type: 'custom_tool_call_output', call_id: 'exec-1', output: 'Task result' }],
    }, 17063, { id: 'resp-result' })
    expect(toolResult.agentKey).toBe(task.agentKey)
    const legacy = readFileSync(options.stateFile, 'utf8').trim().split('\n').map((line) => {
      const record = JSON.parse(line)
      delete record.data.isWarmup
      delete record.data.responseId
      delete record.data.previousResponseId
      if (record.type === 'entry') {
        // Recreate the old content-derived keys, before response links were stored.
        record.data.agentKey = computeAgentKey(record.data.contextInfo)
        record.data.agentLabel = extractConversationLabel(record.data.contextInfo)
      }
      return JSON.stringify(record)
    })
    writeFileSync(options.stateFile, `${legacy.join('\n')}\n`)
    backend = new Store(options)
    backend.loadState()

    const response = await createApiApp(backend).request(`/api/conversations/${task.conversationId}`)
    const conversation: ConversationGroup = await response.json()
    expect(conversation.entries.map((entry) => entry.id)).not.toContain(warmup.id)
    expect(conversation.entries).toHaveLength(2)
    vi.mocked(fetchConversation).mockResolvedValue(conversation)
    setActivePinia(createPinia())
    const store = useSessionStore()
    await store.selectSession(conversation.id)

    expect(store.selectionMode).toBe('live')
    expect(store.messagesMode).toBe('main')
    expect(store.selectedEntry?.id).toBe(toolResult.id)
    expect(store.selectedEntry?.contextInfo.messages[0].content).toBe('Task result')
    expect(store.selectedEntry?.contextInfo.totalTokens).toBe(17063)
    const mainEntries = classifyEntries([...conversation.entries].reverse()).filter((item) => item.isMain)
    expect(mainEntries.map((item) => item.entry.id)).toEqual([task.id, toolResult.id])
    expect(conversation.agents).toHaveLength(1)
  })
})
