import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { prescreen, runInit } from '../lib/init.js'

function tempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-init-'))
  return { dir, store: createStore(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const ev = (seq, type, data, sessionId = 's1') => ({ seq, type, time: seq * 100, data, sessionId })

function workflowEvents(sessionId = 's1') {
  return [
    ev(1, 'user/message', { content: [{ type: 'text', text: '发布插件' }] }, sessionId),
    ev(2, 'tool/call', { name: 'bash', arguments: '{"command":"pnpm pack --dry-run"}' }, sessionId),
    ev(3, 'tool/result', { isError: false, message: { content: [{ type: 'text', text: '清单通过' }] } }, sessionId),
    ev(4, 'tool/call', { name: 'bash', arguments: '{"command":"pnpm pack --dry-run"}' }, sessionId),
    ev(5, 'tool/result', { isError: false, message: { content: [{ type: 'text', text: '清单通过' }] } }, sessionId),
  ]
}

function fakeLlm(calls) {
  return {
    stream() {
      calls.push(1)
      return (async function* () {
        yield {
          type: 'text-delta',
          text: JSON.stringify([{
            kind: 'workflow',
            title: '发布前执行 pack dry-run',
            body: '先核对清单与体积再推送。',
            keywords: ['pack', '发布'],
            scope: 'global',
            confidence: 'probable',
            evidence: [{ origin: 'session', sessionId: 's1', seq: 3, quote: '清单通过', valid: true }],
          }]),
        }
      })()
    },
  }
}

test('prescreen produces workflow, lesson and convention candidates without an LLM', () => {
  const events = [
    ...workflowEvents('s1'),
    ev(6, 'tool/result', { isError: true, error: { code: 'EACCES' }, message: { content: [{ type: 'text', text: '失败：权限不足' }] } }, 's2'),
    ev(7, 'tool/call', { name: 'bash', arguments: '{"command":"chmod +x"}' }, 's2'),
    ev(8, 'tool/result', { isError: false, message: { content: [{ type: 'text', text: '修正后成功' }] } }, 's2'),
    ev(9, 'user/message', { content: [{ type: 'text', text: '规则：发布前必须 pack --dry-run，禁止跳步' }] }, 's3'),
  ]
  const { candidates, cursor } = prescreen(events, { sessionId: 's1' })
  assert.ok(candidates.some(c => c.kind === 'workflow'), 'workflow candidate missing')
  assert.ok(candidates.some(c => c.kind === 'lesson'), 'lesson candidate missing')
  assert.ok(candidates.some(c => c.kind === 'convention'), 'convention candidate missing')
  assert.equal(cursor, 9)
})

test('runInit stops at total token budget, saves cursor and does not call LLM', async () => {
  const t = tempStore()
  try {
    const calls = []
    const res = await runInit({
      store: t.store,
      llm: fakeLlm(calls),
      config: { sessionsDir: path.join(t.dir, 'no-sessions'), workspaceRoot: path.join(t.dir, 'no-repo'), initBatchTokens: 100, initTotalTokenBudget: 10 },
      events: workflowEvents('s1'),
    })
    assert.equal(res.complete, false)
    assert.equal(calls.length, 0)
    assert.equal(res.totalTokens, 0)
    assert.ok(t.store.getCursor())
  } finally { t.cleanup() }
})

test('runInit compresses a batch via LLM and writes entries with evidence', async () => {
  const t = tempStore()
  try {
    const calls = []
    const res = await runInit({
      store: t.store,
      llm: fakeLlm(calls),
      config: { sessionsDir: path.join(t.dir, 'no-sessions'), workspaceRoot: path.join(t.dir, 'no-repo'), initBatchTokens: 4000, initTotalTokenBudget: 60000 },
      events: workflowEvents('s1'),
    })
    assert.equal(res.complete, true)
    assert.ok(calls.length >= 1)
    assert.ok(t.store.list().length >= 1)
    assert.equal(t.store.list()[0].evidence[0].sessionId, 's1')
  } finally { t.cleanup() }
})
