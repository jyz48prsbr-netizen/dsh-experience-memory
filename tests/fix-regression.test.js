import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply, inject } from '../index.js'
import { createStore } from '../lib/store.js'
import { createCapture } from '../lib/capture.js'
import { scrubQuote, scrubEntry } from '../lib/text.js'
import { estimateTokens } from '../lib/inject.js'
import { runInit } from '../lib/init.js'

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-fix-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function makeCtx(overrides = {}) {
  const tools = new Map()
  const sections = []
  const contexts = []
  const listeners = new Map()
  const disposers = []
  const services = {
    systemPrompt: {
      section: (s) => { sections.push(s); return () => {} },
      context: (c) => { contexts.push(c); return () => {} },
    },
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    workingDirectory: { defaultDirectory: '/tmp', get: () => '/tmp' },
    ...(overrides.services || {}),
  }
  const ctx = {
    get: (name, optional) => services[name] ?? (optional ? undefined : undefined),
    systemPrompt: services.systemPrompt,
    tools: services.tools,
    effect: (fn) => { disposers.push(fn()); return () => disposers.forEach(d => d && d()) },
    on: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    ...overrides,
  }
  return { ctx, tools, sections, contexts, listeners, services }
}

test('Critical 1: declares service dependencies and injects via systemPrompt.context, not developer messages', () => {
  const t = tempDir()
  try {
    assert.ok(inject.includes('systemPrompt'))
    assert.ok(inject.includes('tools'))
    const { ctx, contexts, listeners } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [] })
    assert.equal(contexts.length, 1)
    assert.equal(typeof contexts[0].text, 'function')
    assert.equal((listeners.get('agent/pre-step') || []).length, 0, 'must not inject developer messages into pre-step')
  } finally { t.cleanup() }
})

test('Critical 2: memory_add and memory_update persist to disk', async () => {
  const t = tempDir()
  try {
    const { ctx, tools } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [] })
    const added = await tools.get('memory_add').execute({ title: '发布前校验清单', body: '先 pack --dry-run' }, { agent: { id: 's1' } })
    assert.equal(added.action, 'created')
    assert.ok(existsSync(path.join(t.dir, 'memories.jsonl')), 'memories.jsonl must exist')
    const updated = await tools.get('memory_update').execute({ id: added.id, title: '全新标题', body: '全新正文', note: '已更新' })
    assert.equal(updated.ok, true)
    const onDisk = readFileSync(path.join(t.dir, 'memories.jsonl'), 'utf8')
    assert.match(onDisk, /全新标题/)
    assert.match(onDisk, /全新正文/)
    assert.match(onDisk, /已更新/)
    const reloaded = createStore(t.dir)
    reloaded.load()
    assert.equal(reloaded.get(added.id).title, '全新标题')
  } finally { t.cleanup() }
})

test('Critical 3: partial init does not advance cursor past unprocessed events', async () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const events = [
      { seq: 1, type: 'tool/call', data: { name: 'bash', arguments: '{"command":"echo 1"}' }, sessionId: 's1', time: 1 },
      { seq: 2, type: 'tool/result', data: { isError: false }, sessionId: 's1', time: 2 },
      { seq: 3, type: 'tool/call', data: { name: 'bash', arguments: '{"command":"echo 2"}' }, sessionId: 's1', time: 3 },
      { seq: 4, type: 'tool/result', data: { isError: false }, sessionId: 's1', time: 4 },
    ]
    const res = await runInit({
      store,
      llm: { stream: () => { throw new Error('llm failed') } },
      config: { sessionsDir: path.join(t.dir, 'no'), workspaceRoot: path.join(t.dir, 'no2'), githubRepos: [] },
      events,
    })
    assert.equal(res.complete, false)
    assert.equal(store.getCursor()['s1'] || 0, 0, 'cursor must not advance when no batch succeeded')
  } finally { t.cleanup() }
})

test('Critical 4: capture correlates failure to success with real ToolStep shape (no turn/step)', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const capture = createCapture({ store, config: {} })
    const exec = (sid, callId) => ({ name: 'bash', arguments: { command: 'publish' }, agent: { id: sid }, callId, toolStep: {} })
    capture.onToolResult(exec('s1', 'c1'), { isError: true, error: { message: '权限不足' }, content: [] })
    capture.onToolResult(exec('s1', 'c2'), { isError: false, value: '修正后成功', content: [{ type: 'text', text: '修正后成功' }] })
    const lessons = store.list({ kind: 'lesson' })
    assert.ok(lessons.length >= 1, 'lesson should be captured with real ToolStep shape')
    assert.equal(lessons[0].confidence, 'probable')
  } finally { t.cleanup() }
})

test('Critical 6: all free-text fields are scrubbed, including GitHub PAT, AWS key, JWT and PEM', () => {
  const raw = 'sk-abcdef1234567890 ghp_1234567890abcdefgh github_pat_11ABCDEFGHIJKLMNOPQRSTUVWXYZ AKIA1234567890ABCDEF password=mysecret eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123 -----BEGIN RSA PRIVATE KEY-----'
  const out = scrubEntry({ title: raw, body: raw, note: raw, keywords: [raw], evidence: [{ quote: raw }] })
  const all = JSON.stringify(out)
  for (const secret of ['sk-abcdef1234567890', 'ghp_1234567890abcdefgh', 'github_pat_11ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'AKIA1234567890ABCDEF', 'mysecret', 'eyJhbGciOiJIUzI1NiJ9', 'BEGIN RSA PRIVATE KEY']) {
    assert.doesNotMatch(all, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `leaked ${secret}`)
  }
  assert.ok(out.evidence[0].quote.length <= 120)
  assert.equal(scrubQuote(raw).length <= 120, true)
})

test('Important 12: corrupt store line is skipped and backed up without crashing activation', () => {
  const t = tempDir()
  try {
    writeFileSync(path.join(t.dir, 'memories.jsonl'), '{bad json\n' + JSON.stringify({ id: 'ok', title: '有效条目', body: '内容', confidence: 'probable', status: 'active', evidence: [] }) + '\n')
    const store = createStore(t.dir)
    store.load()
    assert.equal(store.list().length, 1)
    assert.ok(readdirHasBackup(t.dir))
  } finally { t.cleanup() }
})

function readdirHasBackup(dir) {
  return readdirSync(dir).some(f => f.includes('corrupt'))
}

test('Important 15: CJK-aware token estimate is conservative', () => {
  assert.ok(estimateTokens('中文中文中文中文') >= 8, '8 CJK chars should estimate >= 8 tokens')
})

test('Important 18: enabled:false disables autoCapture', () => {
  const t = tempDir()
  try {
    const { ctx, listeners } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [], enabled: false })
    assert.equal((listeners.get('tools/result') || []).length, 0)
  } finally { t.cleanup() }
})

test('Important 10: automatic contradiction detection writes disputed without overwriting verified', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const verified = store.upsert({
      kind: 'convention', title: '发布前执行 pack dry-run', body: '先核对清单与体积再推送',
      confidence: 'verified',
      evidence: [
        { origin: 'session', sessionId: 's1', seq: 1, quote: 'a', valid: true },
        { origin: 'session', sessionId: 's2', seq: 2, quote: 'b', valid: true },
      ],
    }).entry
    const conflict = store.upsert({
      kind: 'convention', title: '发布前执行 pack dry-run', body: '不要核对清单与体积，直接推送',
      confidence: 'probable',
      evidence: [{ origin: 'session', sessionId: 's3', seq: 3, quote: 'c', valid: true }],
    })
    assert.equal(conflict.action, 'disputed')
    assert.equal(store.get(verified.id).confidence, 'verified')
  } finally { t.cleanup() }
})

test('Important 13: ownerConfirmedIds config reaches verified without Agent self-confirmation', () => {
  const t = tempDir()
  try {
    const seed = createStore(t.dir)
    const e = seed.upsert({
      kind: 'workflow', title: '主人确认过的流程', body: '仅主人可确认',
      confidence: 'probable',
      evidence: [{ origin: 'session', sessionId: 's1', seq: 1, quote: 'a', valid: true }],
    }).entry
    seed.save()
    const { ctx } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [], ownerConfirmedIds: [e.id] })
    assert.equal(createStore(t.dir).load().find(x => x.id === e.id).confidence, 'verified')
  } finally { t.cleanup() }
})

test('Important 16: init writes MEMORY.md and records completion state', async () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    const res = await runInit({
      store,
      llm: { stream: () => (async function* () { yield { type: 'text-delta', text: '[]' } })() },
      config: { sessionsDir: path.join(t.dir, 'no'), workspaceRoot: path.join(t.dir, 'no2'), githubRepos: [] },
      events: [{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '规则：必须校验清单' }] }, sessionId: 's1', time: 1 }],
    })
    assert.equal(res.complete, true)
    assert.ok(existsSync(path.join(t.dir, 'MEMORY.md')))
    assert.equal(store.getMeta().initComplete, true)
  } finally { t.cleanup() }
})
