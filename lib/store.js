import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import path from 'node:path'
import { normalizeText, scrubQuote, similarity } from './text.js'

const DEDUPE_THRESHOLD = 0.85

export function createStore(dir) {
  let entries = []
  let cursor = {}
  let loaded = false

  function load() {
    mkdirSync(dir, { recursive: true })
    const mpath = path.join(dir, 'memories.jsonl')
    const ipath = path.join(dir, 'index.json')
    entries = existsSync(mpath)
      ? readFileSync(mpath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      : []
    cursor = existsSync(ipath) ? (JSON.parse(readFileSync(ipath, 'utf8')).cursor || {}) : {}
    loaded = true
    return entries
  }

  function save() {
    mkdirSync(dir, { recursive: true })
    const mpath = path.join(dir, 'memories.jsonl')
    const ipath = path.join(dir, 'index.json')
    const tmpM = mpath + '.tmp'
    const tmpI = ipath + '.tmp'
    writeFileSync(tmpM, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), 'utf8')
    writeFileSync(tmpI, JSON.stringify({ version: 1, cursor, updatedAt: Date.now(), count: entries.length }, null, 2), 'utf8')
    renameSync(tmpM, mpath)
    renameSync(tmpI, ipath)
  }

  function sanitizeEvidence(list) {
    return (list || []).map(ev => ({
      ...ev,
      quote: scrubQuote(ev.quote || ''),
      valid: ev.valid !== false,
    }))
  }

  function validSessions(e) {
    return new Set(e.evidence.filter(x => x.valid).map(x => x.sessionId).filter(Boolean))
  }

  function makeEntry(input) {
    const now = Date.now()
    return {
      id: input.id || `${now}-${randomUUID().slice(0, 8)}`,
      kind: input.kind || 'workflow',
      title: String(input.title || '').trim(),
      body: String(input.body || '').trim(),
      keywords: Array.isArray(input.keywords) ? input.keywords.map(String) : [],
      scope: input.scope || 'global',
      confidence: input.confidence || 'probable',
      verifiedCount: validSessions({ evidence: sanitizeEvidence(input.evidence) }).size,
      status: input.status || 'active',
      dedupeKey: input.dedupeKey || normalizeText(input.title || ''),
      toolSignature: input.toolSignature || null,
      evidence: sanitizeEvidence(input.evidence),
      note: input.note || '',
      createdAt: input.createdAt || now,
      updatedAt: now,
      lastVerifiedAt: input.lastVerifiedAt || now,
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

  function upsert(input, opts = {}) {
    if (!loaded) load()
    const confirmedBy = opts.confirmedBy || input.confirmedBy || null
    if (confirmedBy === 'agent') {
      return { action: 'rejected', entry: null, reason: 'agent cannot self-confirm verified' }
    }
    const candidate = makeEntry(input)
    if (confirmedBy === 'owner') candidate.confidence = 'verified'

    if (candidate.contradicts || (input.contradicts && confirmedBy !== 'owner')) {
      candidate.confidence = 'disputed'
      candidate.note = candidate.note || '与既有结论冲突，待复核'
      entries.push(candidate)
      return { action: 'disputed', entry: candidate }
    }

    if (candidate.confidence === 'verified' && validSessions(candidate).size < 2 && confirmedBy !== 'owner') {
      candidate.confidence = 'probable'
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

  function stats() {
    if (!loaded) load()
    const byConfidence = {}
    for (const e of entries) byConfidence[e.confidence] = (byConfidence[e.confidence] || 0) + 1
    return { total: entries.length, byConfidence, cursorKeys: Object.keys(cursor).length }
  }

  return { load, save, upsert, get, list, invalidateSources, setCursor, getCursor, stats }
}
