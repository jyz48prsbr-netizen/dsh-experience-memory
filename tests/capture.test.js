import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createCapture } from '../lib/capture.js'

function tempCapture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-capture-'))
  const store = createStore(dir)
  return { store, capture: createCapture({ store, config: {} }), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const exec = (name, args, sessionId, turn = 1) => ({
  name,
  arguments: args,
  agent: { id: sessionId },
  callId: 'c1',
  toolStep: { turn, step: 1 },
})
const ok = (text = '清单通过') => ({ isError: false, value: text, content: [{ type: 'text', text }] })
const fail = (text = '权限不足') => ({ isError: true, error: { message: text }, content: [{ type: 'text', text }] })

function seed(store, sessionId = 's0') {
  return store.upsert({
    kind: 'workflow',
    title: '发布前执行 pack dry-run',
    body: '先核对清单与体积',
    keywords: ['pack'],
    scope: 'global',
    confidence: 'probable',
    toolSignature: 'bash:{"command":"*"}',
    evidence: [{ origin: 'session', sessionId, seq: 1, quote: '清单通过', valid: true }],
  }).entry
}

test('toolSignature match accumulates evidence and promotes only on a second session', () => {
  const t = tempCapture()
  try {
    const seeded = seed(t.store)
    assert.equal(seeded.confidence, 'probable')
    t.capture.onToolResult(exec('bash', { command: 'pnpm pack --dry-run' }, 's0', 2), ok())
    assert.equal(t.store.get(seeded.id).confidence, 'probable', 'same session must not promote')
    t.capture.onToolResult(exec('bash', { command: 'pnpm pack --dry-run' }, 's1', 1), ok())
    const updated = t.store.get(seeded.id)
    assert.equal(updated.confidence, 'verified')
    assert.equal(updated.verifiedCount, 2)
  } finally { t.cleanup() }
})

test('failure followed by correction and success produces a probable lesson without LLM', () => {
  const t = tempCapture()
  try {
    t.capture.onToolResult(exec('bash', { command: 'publish' }, 's2', 1), fail('权限不足'))
    t.capture.onToolResult(exec('bash', { command: 'chmod +x' }, 's2', 2), ok('修正后成功'))
    const lessons = t.store.list({ kind: 'lesson' })
    assert.ok(lessons.length >= 1)
    assert.equal(lessons[0].confidence, 'probable')
    assert.notEqual(lessons[0].confidence, 'verified')
  } finally { t.cleanup() }
})

test('onSessionDeleted downgrades only entries whose evidence all became invalid', () => {
  const t = tempCapture()
  try {
    const onlyS1 = t.store.upsert({
      kind: 'convention', title: '只在 s1 出现的约定', body: '记录一条约定',
      confidence: 'verified',
      evidence: [
        { origin: 'session', sessionId: 's1', seq: 1, quote: 'a', valid: true },
        { origin: 'session', sessionId: 's2', seq: 2, quote: 'b', valid: true },
      ],
    }).entry
    const shared = t.store.upsert({
      kind: 'convention', title: '跨 sessions 的约定', body: '另一条约定',
      confidence: 'verified',
      evidence: [
        { origin: 'session', sessionId: 's1', seq: 3, quote: 'c', valid: true },
        { origin: 'session', sessionId: 's3', seq: 4, quote: 'd', valid: true },
      ],
    }).entry
    const affected = t.capture.onSessionDeleted({ sessionIds: ['s1'] })
    assert.equal(affected, 2)
    assert.equal(t.store.get(shared.id).confidence, 'verified', 'still has s3 evidence')
    assert.equal(t.store.get(onlyS1.id).confidence, 'verified', 'still has s2 evidence')
    t.capture.onSessionDeleted({ sessionIds: ['s2'] })
    assert.equal(t.store.get(onlyS1.id).confidence, 'tentative')
    assert.match(t.store.get(onlyS1.id).note, /来源已删，待核实/)
  } finally { t.cleanup() }
})

test('capture never accepts agent self-confirmation', () => {
  const t = tempCapture()
  try {
    const seeded = seed(t.store)
    const res = t.store.upsert({ ...t.store.get(seeded.id), confidence: 'verified' }, { confirmedBy: 'agent' })
    assert.equal(res.action, 'rejected')
    assert.equal(t.store.get(seeded.id).confidence, 'probable')
  } finally { t.cleanup() }
})
