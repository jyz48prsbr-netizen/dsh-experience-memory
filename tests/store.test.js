import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { normalizeText, scrubQuote, similarity } from '../lib/text.js'
import { createStore } from '../lib/store.js'

function tempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-mem-'))
  return { dir, store: createStore(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function entry(overrides = {}) {
  return {
    kind: 'workflow',
    title: '发布插件前先执行 pack dry-run',
    body: '先检查清单与体积，再推送 GitHub 与 npm，避免漏文件。',
    keywords: ['pack', '发布'],
    scope: 'global',
    confidence: 'probable',
    evidence: [{ origin: 'session', sessionId: 's1', seq: 10, quote: 'pack dry-run 核对通过', observedAt: 1, valid: true }],
    ...overrides,
  }
}

test('scrubQuote redacts secrets and caps quote length at 120', () => {
  const raw = 'token sk-abcdef1234567890 Bearer eyJhbGciOiJIUzI1NiJ9 password=supersecret cookie: sid=xyz ' + 'x'.repeat(200)
  const out = scrubQuote(raw)
  assert.ok(out.length <= 120, `length ${out.length} > 120`)
  assert.doesNotMatch(out, /sk-abcdef1234567890/)
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9/)
  assert.doesNotMatch(out, /supersecret/)
  assert.doesNotMatch(out, /sid=xyz/)
})

test('normalizeText and similarity compute character 3-gram Jaccard', () => {
  assert.equal(similarity('发布前先 pack 校验', '发布前先pack校验'), 1)
  assert.ok(similarity('发布前先 pack 校验', '发布前先 pack 检查') < 0.85)
  assert.equal(normalizeText('  A  B！ '), 'ab')
})

test('similar entry merges evidence instead of creating a duplicate', () => {
  const t = tempStore()
  try {
    const first = t.store.upsert(entry())
    assert.equal(first.action, 'created')
    const second = t.store.upsert(entry({
      evidence: [{ origin: 'session', sessionId: 's2', seq: 20, quote: '第二次成功', observedAt: 2, valid: true }],
    }))
    assert.equal(second.action, 'merged')
    assert.equal(t.store.list().length, 1)
    assert.equal(t.store.get(first.entry.id).evidence.length, 2)
    assert.equal(t.store.get(first.entry.id).confidence, 'verified')
  } finally { t.cleanup() }
})

test('agent cannot self-confirm a verified entry', () => {
  const t = tempStore()
  try {
    const r = t.store.upsert(entry({ confidence: 'probable' }), { confirmedBy: 'agent' })
    assert.equal(r.action, 'rejected')
    assert.equal(t.store.list().length, 0)
  } finally { t.cleanup() }
})

test('owner confirmation promotes to verified', () => {
  const t = tempStore()
  try {
    const r = t.store.upsert(entry({ confidence: 'probable' }), { confirmedBy: 'owner' })
    assert.equal(r.entry.confidence, 'verified')
  } finally { t.cleanup() }
})

test('two successes in the same session do not qualify as independent verified evidence', () => {
  const t = tempStore()
  try {
    const first = t.store.upsert(entry({ evidence: [{ origin: 'session', sessionId: 's1', seq: 10, quote: 'a', observedAt: 1, valid: true }] }))
    const second = t.store.upsert(entry({ evidence: [{ origin: 'session', sessionId: 's1', seq: 11, quote: 'b', observedAt: 2, valid: true }] }))
    assert.equal(second.action, 'merged')
    assert.equal(t.store.get(first.entry.id).confidence, 'probable')
  } finally { t.cleanup() }
})

test('deleting sole source session downgrades entry to tentative with annotation and keeps it', () => {
  const t = tempStore()
  try {
    const created = t.store.upsert(entry({ confidence: 'verified', evidence: [
      { origin: 'session', sessionId: 's1', seq: 10, quote: 'a', observedAt: 1, valid: true },
      { origin: 'session', sessionId: 's2', seq: 11, quote: 'b', observedAt: 2, valid: true },
    ] }))
    t.store.invalidateSources(['s1', 's2'])
    const e = t.store.get(created.entry.id)
    assert.ok(e, 'entry must not be deleted')
    assert.equal(e.confidence, 'tentative')
    assert.match(e.note || '', /来源已删，待核实/)
    assert.equal(e.evidence.every(x => x.valid === false), true)
  } finally { t.cleanup() }
})

test('contradicting an existing verified entry creates disputed without overwriting', () => {
  const t = tempStore()
  try {
    const first = t.store.upsert(entry({ confidence: 'verified', evidence: [
      { origin: 'session', sessionId: 's1', seq: 10, quote: 'a', observedAt: 1, valid: true },
      { origin: 'session', sessionId: 's2', seq: 11, quote: 'b', observedAt: 2, valid: true },
    ] }))
    const conflict = t.store.upsert(entry({
      title: '完全不同的另一条结论',
      body: '与既有已验证结论相反：不要做 pack dry-run。',
      keywords: ['反例'],
      contradicts: first.entry.id,
      confidence: 'probable',
    }))
    assert.equal(conflict.action, 'disputed')
    assert.equal(conflict.entry.confidence, 'disputed')
    assert.equal(t.store.get(first.entry.id).confidence, 'verified')
  } finally { t.cleanup() }
})

test('save writes atomic JSONL and index.json with version and cursor', () => {
  const t = tempStore()
  try {
    t.store.upsert(entry())
    t.store.setCursor({ 's1': 10 })
    t.store.save()
    assert.ok(existsSync(path.join(t.dir, 'memories.jsonl')))
    const idx = JSON.parse(readFileSync(path.join(t.dir, 'index.json'), 'utf8'))
    assert.equal(idx.version, 1)
    assert.equal(idx.cursor['s1'], 10)
    const reloaded = createStore(t.dir)
    reloaded.load()
    assert.equal(reloaded.list().length, 1)
  } finally { t.cleanup() }
})
