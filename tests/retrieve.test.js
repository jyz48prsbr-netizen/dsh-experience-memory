import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildIndex, retrieve } from '../lib/retrieve.js'

const entry = (overrides = {}) => ({
  id: 'e1',
  kind: 'workflow',
  title: '发布前执行 pack dry-run',
  body: '核对清单与体积后再推送两个渠道',
  keywords: ['pack', '发布'],
  scope: 'global',
  confidence: 'probable',
  status: 'active',
  evidence: [],
  updatedAt: Date.now(),
  ...overrides,
})

test('retrieve ranks verified above probable for the same query', () => {
  const idx = buildIndex([
    entry({ id: 'low', confidence: 'probable', title: '发布前校验清单' }),
    entry({ id: 'high', confidence: 'verified', title: '发布前校验清单', body: '核对清单与体积后再推送两个渠道，已多次成功' }),
  ])
  const got = retrieve(idx, '发布前校验清单', { topK: 5 })
  assert.equal(got[0].id, 'high')
})

test('retrieve never returns disputed entries', () => {
  const idx = buildIndex([entry({ id: 'bad', confidence: 'disputed', title: '发布前校验清单' })])
  assert.equal(retrieve(idx, '发布前校验清单', { topK: 5 }).length, 0)
})

test('project entries match only within their own git root', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'exp-scope-'))
  try {
    const repoA = path.join(base, 'repoA')
    const repoB = path.join(base, 'repoB')
    mkdirSync(path.join(repoA, 'sub', 'deep'), { recursive: true })
    mkdirSync(repoB, { recursive: true })
    execFileSync('git', ['init', '-q', repoA])
    execFileSync('git', ['init', '-q', repoB])
    const idx = buildIndex([
      entry({ id: 'projA', scope: `project:${repoA}`, title: '发布前校验清单' }),
    ])
    assert.equal(retrieve(idx, '发布前校验清单', { cwd: path.join(repoA, 'sub', 'deep') }).length, 1)
    assert.equal(retrieve(idx, '发布前校验清单', { cwd: repoB }).length, 0)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('minConfidence is a soft preference that relaxes to tentative when no stronger hits', () => {
  const idx = buildIndex([entry({ id: 'tent', confidence: 'tentative', title: '发布前校验清单' })])
  const got = retrieve(idx, '发布前校验清单', { topK: 5, minConfidence: 'probable' })
  assert.equal(got.length, 1)
  assert.equal(got[0].confidence, 'tentative')
})

test('empty query returns no entries', () => {
  const idx = buildIndex([entry()])
  assert.equal(retrieve(idx, '   ', { topK: 5 }).length, 0)
})
