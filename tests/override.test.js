import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createCapture } from '../lib/capture.js'
import { renderProposals } from '../lib/inject.js'
import { apply } from '../index.js'

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-override-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const SIG = 'bash:{"command":"*"}'
function seedVerified(store, sig = SIG) {
  return store.upsert({
    kind: 'workflow', title: '发布前 pack dry-run', body: '先核对清单与体积',
    keywords: ['pack'], scope: 'global', confidence: 'verified', toolSignature: sig,
    evidence: [
      { origin: 'session', sessionId: 's1', seq: 1, quote: '成功A', valid: true },
      { origin: 'session', sessionId: 's2', seq: 2, quote: '成功B', valid: true },
    ],
  }).entry
}
const exec = (sid, name = 'bash', args = { command: 'pnpm pack --dry-run' }) => ({
  name, arguments: args, agent: { id: sid }, callId: 'c', toolStep: {},
})
const ok = (text = '修正后清单通过') => ({ isError: false, value: text, content: [{ type: 'text', text }] })
const fail = (text = '规则改了，禁止直接 pack') => ({ isError: true, error: { message: text }, content: [] })

function makeCtx(overrides = {}) {
  const tools = new Map()
  const contexts = []
  const listeners = new Map()
  const services = {
    systemPrompt: { section: () => () => {}, context: (c) => { contexts.push(c); return () => {} } },
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    workingDirectory: { defaultDirectory: '/tmp', get: () => '/tmp' },
    ...(overrides.services || {}),
  }
  const ctx = {
    get: (name) => services[name],
    systemPrompt: services.systemPrompt,
    tools: services.tools,
    effect: (fn) => fn(),
    on: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
  }
  return { ctx, tools, contexts, listeners, services }
}

test('failure then two consecutive successes produce an awaiting_owner proposal without changing old entry', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    let cur = store.get(seed.id)
    assert.equal(cur.review?.state, 'pending_review')
    assert.equal(cur.confidence, 'verified')
    assert.equal(cur.title, '发布前 pack dry-run')
    capture.onToolResult(exec('s3'), ok())
    assert.equal(store.get(seed.id).overrideProposal, undefined)
    capture.onToolResult(exec('s3'), ok('第二次成功'))
    cur = store.get(seed.id)
    assert.equal(cur.review?.state, 'awaiting_owner')
    assert.equal(cur.overrideProposal?.state, 'awaiting_owner')
    assert.match(cur.overrideProposal.proposedBody, /规则变更候选/)
    assert.match(cur.overrideProposal.proposedBody, /规则改了/)
    assert.equal(cur.confidence, 'verified', 'old entry must stay verified until owner confirms')
    assert.equal(cur.body, '先核对清单与体积')
  } finally { t.cleanup() }
})

test('single success after failure does not generate a proposal', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    capture.onToolResult(exec('s3'), ok())
    assert.equal(store.get(seed.id).overrideProposal, undefined)
    assert.equal(store.get(seed.id).review?.successStreak, 1)
  } finally { t.cleanup() }
})

test('another failure resets the success streak', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail('第一次失败'))
    capture.onToolResult(exec('s3'), ok())
    capture.onToolResult(exec('s3'), fail('再次失败'))
    assert.equal(store.get(seed.id).review?.successStreak, 0)
    assert.match(store.get(seed.id).review?.failedQuote, /再次失败/)
    capture.onToolResult(exec('s3'), ok())
    assert.equal(store.get(seed.id).overrideProposal, undefined)
    assert.equal(store.get(seed.id).review?.successStreak, 1)
  } finally { t.cleanup() }
})

test('unrelated tool success does not advance the streak', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    capture.onToolResult(exec('s3', 'read', { file_path: 'a.md' }), ok('无关成功'))
    capture.onToolResult(exec('s3'), ok())
    assert.equal(store.get(seed.id).overrideProposal, undefined)
  } finally { t.cleanup() }
})

test('pending_review expires after 24h without succeeding', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    const cur = store.get(seed.id)
    cur.review.updatedAt = Date.now() - 25 * 3600 * 1000
    capture.pendingProposals('/tmp')
    assert.equal(store.get(seed.id).review, undefined)
  } finally { t.cleanup() }
})

test('renderProposals includes id, old/new body and confirmation hint within token budget', () => {
  const proposals = [{
    id: 'p1', title: '发布前 pack dry-run', oldBody: '先核对清单与体积',
    proposedBody: '先核对清单与体积【规则变更候选】失败后连续成功 2 次',
  }]
  const { text, tokens } = renderProposals(proposals, 200)
  assert.match(text, /p1/)
  assert.match(text, /先核对清单与体积/)
  assert.match(text, /规则变更候选/)
  assert.match(text, /确认覆盖/)
  assert.ok(tokens <= 200)
  assert.equal(renderProposals([], 200).text, '')
})

test('memory_confirm_override accept replaces old entry, records history and persists', async () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    capture.onToolResult(exec('s3'), ok())
    capture.onToolResult(exec('s3'), ok())
    store.save()
    const { ctx, tools, contexts } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [] })
    const proposals = capture.pendingProposals('/tmp')
    assert.equal(proposals.length, 1)
    const injected = contexts[0].text({ session: { snapshotEvents: () => [] } })
    assert.match(injected, /确认覆盖/)
    const proposalId = store.get(seed.id).overrideProposal.id
    const res = await tools.get('memory_confirm_override').execute({ proposalId, action: 'accept' })
    assert.equal(res.ok, true)
    const after = createStore(t.dir).load().find(e => e.id === seed.id)
    assert.match(after.body, /规则变更候选/)
    assert.equal(after.overrideProposal, undefined)
    assert.ok(Array.isArray(after.history) && after.history.length >= 1)
    assert.equal(after.history[0].body, '先核对清单与体积')
  } finally { t.cleanup() }
})

test('memory_confirm_override reject keeps old entry and clears proposal', async () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const seed = seedVerified(store)
    capture.onToolResult(exec('s3'), fail())
    capture.onToolResult(exec('s3'), ok())
    capture.onToolResult(exec('s3'), ok())
    store.save()
    const c = makeCtx()
    apply(c.ctx, { memoryDir: t.dir, githubRepos: [] })
    const proposalId = store.get(seed.id).overrideProposal.id
    const res = await c.tools.get('memory_confirm_override').execute({ proposalId, action: 'reject' })
    assert.equal(res.ok, true)
    const after = createStore(t.dir).load().find(e => e.id === seed.id)
    assert.equal(after.body, '先核对清单与体积')
    assert.equal(after.confidence, 'verified')
    assert.equal(after.overrideProposal, undefined)
  } finally { t.cleanup() }
})
