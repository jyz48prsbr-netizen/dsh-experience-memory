import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { normalizeText, scrubEntry, similarity } from './text.js'

const DEDUPE_THRESHOLD = 0.85
const CONFLICT_THRESHOLD = 0.45
const NEGATION = /(不要|禁止|不应|不可|不能|避免|失败|错误|切勿|别再)/

export function createStore(dir) {
  let entries = []
  let cursor = {}
  let meta = {}
  let loaded = false

  function load() {
    mkdirSync(dir, { recursive: true })
    const mpath = path.join(dir, 'memories.jsonl')
    const ipath = path.join(dir, 'index.json')
    entries = []
    if (existsSync(mpath)) {
      const lines = readFileSync(mpath, 'utf8').split('\n')
      const bad = []
      for (const line of lines) {
        const s = line.trim()
        if (!s) continue
        try {
          const obj = JSON.parse(s)
          if (obj && typeof obj === 'object' && obj.id) entries.push(obj)
          else bad.push(s)
        } catch { bad.push(s) }
      }
      if (bad.length) {
        const backup = `${mpath}.corrupt-${Date.now()}`
        copyFileSync(mpath, backup)
        writeFileSync(mpath, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), 'utf8')
      }
    }
    if (existsSync(ipath)) {
      try {
        const idx = JSON.parse(readFileSync(ipath, 'utf8'))
        cursor = idx.cursor || {}
        meta = idx.meta || {}
      } catch { cursor = {}; meta = {} }
    }
    loaded = true
    return entries
  }

  function save() {
    mkdirSync(dir, { recursive: true })
    const suffix = `${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
    const mpath = path.join(dir, 'memories.jsonl')
    const ipath = path.join(dir, 'index.json')
    const tmpM = `${mpath}.${suffix}`
    const tmpI = `${ipath}.${suffix}`
    writeFileSync(tmpM, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), 'utf8')
    writeFileSync(tmpI, JSON.stringify({ version: 1, cursor, meta, updatedAt: Date.now(), count: entries.length }, null, 2), 'utf8')
    renameSync(tmpM, mpath)
    renameSync(tmpI, ipath)
  }

  function sanitizeEvidence(list) {
    return (list || []).map(ev => ({
      ...ev,
      quote: String(ev.quote || '').trim().slice(0, 120),
      valid: ev.valid !== false,
    }))
  }

  function validSessions(e) {
    return new Set((e.evidence || []).filter(x => x.valid).map(x => x.sessionId).filter(Boolean))
  }

  function makeEntry(input) {
    const now = Date.now()
    const clean = scrubEntry(input)
    return {
      id: clean.id || `${now}-${randomUUID().slice(0, 8)}`,
      kind: clean.kind || 'workflow',
      title: String(clean.title || '').trim(),
      body: String(clean.body || '').trim(),
      keywords: Array.isArray(clean.keywords) ? clean.keywords.map(String) : [],
      scope: clean.scope || 'global',
      confidence: clean.confidence || 'probable',
      verifiedCount: validSessions({ evidence: sanitizeEvidence(clean.evidence) }).size,
      status: clean.status || 'active',
      dedupeKey: normalizeText(clean.title || ''),
      toolSignature: clean.toolSignature || null,
      evidence: sanitizeEvidence(clean.evidence),
      note: clean.note || '',
      createdAt: clean.createdAt || now,
      updatedAt: now,
      lastVerifiedAt: clean.lastVerifiedAt || now,
    }
  }

  function findDuplicate(candidate) {
    const cText = normalizeText(candidate.title + candidate.body)
    for (const e of entries) {
      if (e.status !== 'active' || e.confidence === 'disputed' || candidate.confidence === 'disputed') continue
      if (e.dedupeKey && e.dedupeKey === candidate.dedupeKey) return e
      if (similarity(cText, normalizeText(e.title + e.body)) >= DEDUPE_THRESHOLD) return e
    }
    return null
  }

  function detectConflict(candidate) {
    if (candidate.confidence === 'disputed') return false
    const cText = normalizeText(candidate.title + candidate.body)
    const cNeg = NEGATION.test(candidate.title + candidate.body)
    for (const e of entries) {
      if (e.status !== 'active' || e.confidence !== 'verified') continue
      const eText = normalizeText(e.title + e.body)
      const eNeg = NEGATION.test(e.title + e.body)
      if (cNeg !== eNeg && similarity(cText, eText) >= CONFLICT_THRESHOLD) return true
    }
    return false
  }

  function upsert(input, opts = {}) {
    if (!loaded) load()
    const confirmedBy = opts.confirmedBy || input.confirmedBy || null
    if (confirmedBy === 'agent') {
      return { action: 'rejected', entry: null, reason: 'agent cannot self-confirm verified' }
    }
    const candidate = makeEntry(input)
    if (confirmedBy === 'owner') candidate.confidence = 'verified'

    // 已存在的同一 id：原地更新字段（memory_update 路径），不误入去重合并
    if (candidate.id) {
      const existing = entries.find(e => e.id === candidate.id)
      if (existing) {
        for (const k of ['kind', 'title', 'body', 'keywords', 'scope', 'note', 'status']) {
          if (input[k] !== undefined) existing[k] = candidate[k]
        }
        existing.dedupeKey = normalizeText(existing.title || '')
        if (input.confidence && confirmedBy !== 'owner') {
          existing.confidence = candidate.confidence === 'verified' ? existing.confidence : candidate.confidence
        }
        if (confirmedBy === 'owner') existing.confidence = 'verified'
        if (Array.isArray(input.evidence) && input.evidence.length) {
          const seen = new Set(existing.evidence.map(x => `${x.origin}|${x.sessionId}|${x.seq}|${x.quote}`))
          for (const ev of candidate.evidence) {
            const key = `${ev.origin}|${ev.sessionId}|${ev.seq}|${ev.quote}`
            if (!seen.has(key)) { existing.evidence.push(ev); seen.add(key) }
          }
          existing.verifiedCount = validSessions(existing).size
          if (confirmedBy === 'owner' || existing.verifiedCount >= 2) {
            existing.confidence = 'verified'
            existing.lastVerifiedAt = Date.now()
          }
        }
        existing.updatedAt = Date.now()
        return { action: 'updated', entry: existing }
      }
    }

    if (candidate.contradicts || (input.contradicts && confirmedBy !== 'owner')) {
      candidate.confidence = 'disputed'
      candidate.note = candidate.note || '与既有结论冲突，待复核'
      entries.push(candidate)
      return { action: 'disputed', entry: candidate }
    }

    if (candidate.confidence === 'verified' && validSessions(candidate).size < 2 && confirmedBy !== 'owner') {
      candidate.confidence = 'probable'
    }

    if (detectConflict(candidate)) {
      candidate.confidence = 'disputed'
      candidate.note = '与既有已验证结论冲突，待复核'
      entries.push(candidate)
      return { action: 'disputed', entry: candidate }
    }

    const dup = findDuplicate(candidate)
    if (dup) {
      const seen = new Set(dup.evidence.map(x => `${x.origin}|${x.sessionId}|${x.seq}|${x.quote}`))
      for (const ev of candidate.evidence) {
        const key = `${ev.origin}|${ev.sessionId}|${ev.seq}|${ev.quote}`
        if (!seen.has(key)) { dup.evidence.push(ev); seen.add(key) }
      }
      if (!dup.toolSignature && candidate.toolSignature) dup.toolSignature = candidate.toolSignature
      dup.keywords = [...new Set([...dup.keywords, ...candidate.keywords])]
      dup.updatedAt = Date.now()
      dup.verifiedCount = validSessions(dup).size
      if (confirmedBy === 'owner' || dup.verifiedCount >= 2) {
        dup.confidence = 'verified'
        dup.lastVerifiedAt = Date.now()
      }
      return { action: 'merged', entry: dup }
    }

    entries.push(candidate)
    return { action: 'created', entry: candidate }
  }

  function update(id, patch) {
    return upsert({ ...(get(id) || {}), ...patch, id })
  }

  function get(id) {
    if (!loaded) load()
    return entries.find(e => e.id === id) || null
  }

  function list(filter = {}) {
    if (!loaded) load()
    return entries.filter(e => Object.entries(filter).every(([k, v]) => e[k] === v))
  }

  function invalidateSources(sessionIds) {
    if (!loaded) load()
    const gone = new Set(sessionIds)
    let affected = 0
    for (const e of entries) {
      let changed = false
      for (const ev of e.evidence) {
        if (gone.has(ev.sessionId) && ev.valid !== false) { ev.valid = false; changed = true }
      }
      if (changed) {
        affected++
        e.updatedAt = Date.now()
        e.verifiedCount = validSessions(e).size
        if (e.verifiedCount === 0 && (e.confidence === 'verified' || e.confidence === 'probable')) {
          e.confidence = 'tentative'
          e.note = '来源已删，待核实'
        }
      }
    }
    return affected
  }

  function setCursor(next) {
    if (!loaded) load()
    cursor = { ...cursor, ...next }
  }

  function getCursor() {
    if (!loaded) load()
    return { ...cursor }
  }

  function setMeta(next) {
    if (!loaded) load()
    meta = { ...meta, ...next }
  }

  function getMeta() {
    if (!loaded) load()
    return { ...meta }
  }

  function stats() {
    if (!loaded) load()
    const byConfidence = {}
    for (const e of entries) byConfidence[e.confidence] = (byConfidence[e.confidence] || 0) + 1
    return { total: entries.length, byConfidence, cursorKeys: Object.keys(cursor).length, ...meta }
  }

  return { dir, load, save, upsert, update, get, list, invalidateSources, setCursor, getCursor, setMeta, getMeta, stats }
}
