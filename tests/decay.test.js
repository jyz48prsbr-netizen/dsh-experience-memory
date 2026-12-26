import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { importanceOf, retentionOf, shouldArchive } from '../lib/decay.js'
import { createStore } from '../lib/store.js'
import { buildIndex, retrieve } from '../lib/retrieve.js'
import { buildInjection } from '../lib/inject.js'
import { apply } from '../index.js'

const CONFIG = { decayEnabled: true, decayHalfLifeDays: 7, decayMinAgeDays: 3, decayGraceDays: 3, decayArchiveThreshold: 0.2 }
const DAY = 86400000

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-decay-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
function entry(overrides = {}) {
  return {
    id: 'e1', kind: 'workflow', title: '发布前校验清单', body: '先 pack --dry-run',
    keywords: ['pack'], scope: 'global', confidence: 'probable', status: 'active',
    evidence: [], createdAt: 0, updatedAt: 0, ...overrides,
  }
}
function makeCtx(overrides = {}) {
  const tools = new Map()
  const contexts = []
  const services = {
    systemPrompt: { section: () => () => {}, context: (c) => { contexts.push(c); return () => {} } },
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) } },
    workingDirectory: { defaultDirectory: '/tmp', get: () => '/tmp' },
    ...(overrides.services || {}),
  }
  const ctx = {
    get: (name) => services[name], systemPrompt: services.systemPrompt, tools: services.tools,
    effect: (fn) => fn(), on: () => () => {},
    ...overrides,
  }
  return { ctx, tools, contexts, services }
}

test('importanceOf uses dynamic priority and respects importanceOverride', () => {
  assert.equal(importanceOf(entry({ confidence: 'disputed' })), 0)
  assert.equal(importanceOf(entry({ confidence: 'tentative' })), 0.1)
  assert.equal(importanceOf(entry({ kind: 'workflow', confidence: 'probable' })), 0.15)
  assert.equal(importanceOf(entry({ kind: 'lesson', confidence: 'probable' })), 0.5)
  assert.equal(importanceOf(entry({ kind: 'convention', confidence: 'probable' })), 0.95)
  assert.equal(importanceOf(entry({ kind: 'workflow', confidence: 'verified' })), 0.95)
  assert.equal(importanceOf(entry({ importanceOverride: 0.77 })), 0.77)
})

test('retentionOf shields important memories from decay', () => {
  const now = 30 * DAY
  const conv = retentionOf(entry({ kind: 'convention', lastAccessedAt: 0 }), now, CONFIG)
  const flow = retentionOf(entry({ kind: 'workflow', lastAccessedAt: 0 }), now, CONFIG)
  assert.ok(conv > 0.6, `convention retention ${conv} too low`)
  assert.ok(flow < 0.2, `workflow retention ${flow} too high`)
})

test('shouldArchive protects verified, grace-period and young entries', () => {
  const now = 20 * DAY
  assert.equal(shouldArchive(entry({ confidence: 'verified', lastAccessedAt: 0 }), now, CONFIG), false)
  assert.equal(shouldArchive(entry({ lastAccessedAt: 0 }), 2 * DAY, CONFIG), false, 'grace period')
  assert.equal(shouldArchive(entry({ lastAccessedAt: 18 * DAY }), now, CONFIG), false, 'young entry')
  assert.equal(shouldArchive(entry({ lastAccessedAt: 0 }), now, CONFIG), true)
})

test('store.applyDecay archives to archive.jsonl and restore brings entry back', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    store.upsert(entry({ id: 'old', lastAccessedAt: 0 }))
    store.upsert(entry({ id: 'fresh', title: '新约定', kind: 'convention', lastAccessedAt: 18 * DAY }))
    store.get('old').lastAccessedAt = 0
    store.get('fresh').lastAccessedAt = 18 * DAY
    store.save()
    const res = store.applyDecay({ ...CONFIG, now: 20 * DAY, sweepIntervalHours: 0 })
    assert.equal(res.archived, 1)
    assert.equal(store.list().length, 1)
    assert.ok(existsSync(path.join(t.dir, 'archive.jsonl')))
    assert.equal(store.archiveList().length, 1)
    const restored = store.restore('old')
    assert.equal(restored.status, 'active')
    assert.equal(store.list().length, 2)
    assert.equal(store.archiveList().length, 0)
  } finally { t.cleanup() }
})

test('legacy entries without lastAccessedAt are backfilled and get 3-day grace', () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    store.upsert(entry({ id: 'legacy', lastAccessedAt: undefined, createdAt: 0, updatedAt: 0 }))
    delete store.get('legacy').lastAccessedAt
    store.get('legacy').updatedAt = 0
    store.get('legacy').createdAt = 0
    store.save()
    const res = store.applyDecay({ ...CONFIG, now: 2 * DAY, sweepIntervalHours: 0 })
    assert.equal(res.archived, 0)
    assert.equal(store.get('legacy').lastAccessedAt, 0)
  } finally { t.cleanup() }
})

test('retrieve ranks higher retention above same-relevance lower retention', () => {
  const now = 20 * DAY
  const idx = buildIndex([
    entry({ id: 'faded', lastAccessedAt: 0 }),
    entry({ id: 'fresh', lastAccessedAt: 19 * DAY }),
  ])
  const got = retrieve(idx, '发布前校验清单', { now, decay: CONFIG })
  assert.equal(got[0].id, 'fresh')
  const plain = retrieve(idx, '发布前校验清单', { now, decay: { ...CONFIG, decayEnabled: false } })
  assert.equal(plain.length, 2)
})

test('buildInjection returns injectedIds of actually injected entries', () => {
  const { injectedIds } = buildInjection([entry({ id: 'a' }), entry({ id: 'b' })], 800)
  assert.deepEqual(injectedIds, ['a', 'b'])
  const tight = buildInjection([entry({ id: 'a' }), entry({ id: 'b', body: '长'.repeat(500) })], 60)
  assert.ok(!tight.injectedIds.includes('b'))
})

test('memory_restore tool restores archived entry and memory_status reports decay stats', async () => {
  const t = tempDir()
  try {
    const store = createStore(t.dir)
    store.upsert(entry({ id: 'old', lastAccessedAt: 0 }))
    store.get('old').lastAccessedAt = 0
    store.save()
    store.applyDecay({ ...CONFIG, now: 20 * DAY, sweepIntervalHours: 0 })
    const { ctx, tools } = makeCtx()
    apply(ctx, { memoryDir: t.dir, githubRepos: [], decayEnabled: true, decayHalfLifeDays: 7, decayMinAgeDays: 3, decayGraceDays: 3, decayArchiveThreshold: 0.2 })
    const status = await tools.get('memory_status').execute({})
    assert.equal(status.archiveCount, 1)
    const res = await tools.get('memory_restore').execute({ id: 'old' })
    assert.equal(res.ok, true)
    assert.equal(createStore(t.dir).load().find(e => e.id === 'old').status, 'active')
  } finally { t.cleanup() }
})
