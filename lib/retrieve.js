import { existsSync } from 'node:fs'
import path from 'node:path'
import { retentionOf } from './decay.js'

export function tokenize(s) {
  const text = String(s ?? '').toLowerCase()
  const tokens = []
  for (const m of text.matchAll(/[a-z0-9_]+/g)) tokens.push(m[0])
  const zh = text.replace(/[^\p{Script=Han}]/gu, '')
  for (let i = 0; i < zh.length; i++) {
    tokens.push(zh[i])
    if (i + 1 < zh.length) tokens.push(zh.slice(i, i + 2))
  }
  return tokens
}

export function gitRootOf(cwd) {
  if (!cwd) return null
  let dir = path.resolve(cwd)
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dir
}

export function mineScope(entry, cwd) {
  const scope = entry.scope || 'global'
  if (scope === 'global') return true
  if (!scope.startsWith('project:')) return false
  if (!cwd) return false
  const root = path.resolve(scope.slice('project:'.length))
  const currentRoot = gitRootOf(cwd)
  const resolvedCwd = path.resolve(cwd)
  return currentRoot === root || resolvedCwd === root || resolvedCwd.startsWith(root + path.sep)
}

export function buildIndex(entries) {
  const docs = (entries || []).map(e => {
    const tokens = tokenize([e.title, e.body, ...(e.keywords || [])].join(' '))
    const tf = new Map()
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
    return { entry: e, tf, len: tokens.length || 1 }
  })
  const df = new Map()
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1)
  return {
    docs, df, N: docs.length,
    avgdl: docs.length ? docs.reduce((s, d) => s + d.len, 0) / docs.length : 1,
  }
}

const CONF_WEIGHT = { verified: 1.35, probable: 1, tentative: 0.6 }
const CONF_RANK = { verified: 3, probable: 2, tentative: 1, disputed: 0 }

export function retrieve(index, query, opts = {}) {
  const qTokens = [...new Set(tokenize(query))]
  if (!qTokens.length || !index?.docs?.length) return []
  const { topK = 5, minConfidence = 'probable', cwd, now = Date.now(), decay } = opts
  const k1 = 1.5
  const b = 0.75
  const scored = []
  for (const d of index.docs) {
    const e = d.entry
    if (e.status && e.status !== 'active') continue
    if (e.confidence === 'disputed') continue
    if (!mineScope(e, cwd)) continue
    let bm25 = 0
    for (const t of qTokens) {
      const f = d.tf.get(t) || 0
      if (!f) continue
      const df = index.df.get(t) || 0
      const idf = Math.log(1 + (index.N - df + 0.5) / (df + 0.5))
      bm25 += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / index.avgdl))
    }
    if (bm25 <= 0) continue
    const ageDays = Math.max(0, (now - (e.updatedAt || now)) / 86400000)
    const recency = 1 + 0.05 * Math.exp(-ageDays / 30)
    const decayFactor = decay && decay.decayEnabled !== false ? (0.2 + 0.8 * retentionOf(e, now, decay)) : 1
    scored.push({ entry: e, score: bm25 * (CONF_WEIGHT[e.confidence] ?? 0.6) * recency * decayFactor })
  }
  scored.sort((a, b) => b.score - a.score || (CONF_RANK[b.entry.confidence] ?? 0) - (CONF_RANK[a.entry.confidence] ?? 0))
  const threshold = CONF_RANK[minConfidence] ?? 2
  const strong = scored.filter(x => (CONF_RANK[x.entry.confidence] ?? 0) >= threshold)
  const weak = scored.filter(x => (CONF_RANK[x.entry.confidence] ?? 0) < threshold)
  return [...strong, ...weak].slice(0, topK).map(x => x.entry)
}
