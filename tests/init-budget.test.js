import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { prescreen, runInit } from '../lib/init.js'

const est = (s) => {
  const t = String(s)
  const c = (t.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length
  return Math.max(1, c + Math.ceil((t.length - c) / 4))
}

function fakeLlm(calls) {
  return {
    stream() {
      calls.push(1)
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify([{
          kind: 'convention', title: '规则：发布前校验', body: '先核对清单',
          keywords: ['规则'], scope: 'global', confidence: 'probable',
          evidence: [{ origin: 'session', sessionId: 's1', seq: 1, quote: '规则', valid: true }],
        }]) }
      })()
    },
  }
}

test('prescreen caps oversized user message candidates', () => {
  const huge = '规则：必须使用校验流程。' + '补充说明'.repeat(3000)
  const { candidates } = prescreen([{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: huge }] }, sessionId: 's1', time: 1 }])
  assert.ok(candidates.length >= 1)
  assert.ok(est(JSON.stringify(candidates[0])) <= 500, `candidate too large: ${est(JSON.stringify(candidates[0]))}`)
})

test('runInit skips an oversized candidate instead of stalling, and completes remaining batches', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-budget-'))
  try {
    const store = createStore(dir)
    const calls = []
    const huge = '决策：' + '很长的背景说明'.repeat(2000)
    const events = [
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: huge }] }, sessionId: 's1', time: 1 },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '规则：发布前必须校验清单' }] }, sessionId: 's2', time: 2 },
    ]
    const res = await runInit({
      store,
      llm: fakeLlm(calls),
      config: {
        sessionsDir: path.join(dir, 'no'),
        workspaceRoot: path.join(dir, 'no2'),
        githubRepos: [],
        initBatchTokens: 500,
        initTotalTokenBudget: 60000,
      },
      events,
    })
    assert.equal(res.complete, true, `unexpected reason: ${res.reason}`)
    assert.ok(calls.length >= 1, 'should still compress smaller candidates')
    assert.equal(store.getMeta().initComplete, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
