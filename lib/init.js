import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { scrubQuote, similarity } from './text.js'
import { readSessionLog } from './session-reader.js'
import { readKeychainToken, readGitHubRecords, reposFromLocalGit } from './github.js'
import { gitRootOf } from './retrieve.js'

const RULE_PATTERN = /(规则|约定|必须|不要|禁止|切记|原则|决策|原因是|因为|底层原理|注意|坑)/i
const KIND_BY_WORD = [
  [/(决策|原因是|因为|取舍|选择)/, 'decision'],
  [/(原理|机制|底层)/, 'principle'],
  [/(规则|约定|必须|禁止|不要|切记)/, 'convention'],
]

function textOf(data) {
  if (!data) return ''
  if (typeof data === 'string') return data
  const content = data.content || data.message?.content
  if (Array.isArray(content)) return content.map(c => (typeof c === 'string' ? c : c?.text || '')).join(' ').trim()
  return String(data.text || data.output || '').trim()
}

export function signatureOf(data) {
  const name = data?.name || ''
  let raw = data?.arguments
  if (raw && typeof raw === 'object') {
    try { raw = JSON.stringify(raw) } catch { raw = '' }
  }
  let args = ''
  try {
    const parsed = JSON.parse(raw || '{}')
    const normalized = {}
    for (const k of Object.keys(parsed).sort()) normalized[k] = typeof parsed[k] === 'string' ? '*' : parsed[k]
    args = JSON.stringify(normalized)
  } catch {
    args = String(raw || '')
  }
  return name ? `${name}:${args}` : ''
}

function makeCandidate(kind, title, body, evidence, score, extra = {}) {
  return {
    kind, title, body, score,
    keywords: extra.keywords || [],
    scope: extra.scope || 'global',
    confidence: 'probable',
    evidence: evidence.map(e => ({ ...e, quote: scrubQuote(e.quote || ''), valid: true })),
    toolSignature: extra.toolSignature || null,
    sessionId: extra.sessionId || evidence[0]?.sessionId || null,
  }
}

function mergeCandidates(candidates) {
  const out = []
  for (const c of candidates) {
    const dup = out.find(x => x.kind === c.kind && similarity(x.title + x.body, c.title + c.body) >= 0.85)
    if (dup) {
      const seen = new Set(dup.evidence.map(e => `${e.sessionId}|${e.seq}|${e.quote}`))
      for (const e of c.evidence) {
        const key = `${e.sessionId}|${e.seq}|${e.quote}`
        if (!seen.has(key)) { dup.evidence.push(e); seen.add(key) }
      }
      dup.score += c.score
    } else out.push(c)
  }
  return out
}

export function prescreen(events, opts = {}) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const bySig = new Map()
  const candidates = []
  let cursor = 0
  const scopeOf = (e) => (e.cwd ? `project:${gitRootOf(e.cwd)}` : (opts.scope || 'global'))

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]
    if (typeof e.seq === 'number') cursor = Math.max(cursor, e.seq)
    const sid = e.sessionId || opts.sessionId || 'unknown'
    const ev = (quote) => ({ origin: 'session', sessionId: sid, seq: e.seq, quote, observedAt: e.time || 0, valid: true })

    if (e.type === 'tool/call') {
      const sig = signatureOf(e.data)
      if (sig) {
        if (!bySig.has(sig)) bySig.set(sig, [])
        bySig.get(sig).push({ seq: e.seq, sessionId: sid, time: e.time || 0 })
      }
    }

    if (e.type === 'tool/result') {
      const txt = textOf(e.data)
      const failed = e.data?.isError === true || Boolean(e.data?.error)
      if (failed) {
        const following = sorted.slice(i + 1, i + 4)
        const fixed = following.find(n => n.type === 'tool/result' && n.data?.isError !== true && !n.data?.error)
        if (fixed) {
          candidates.push(makeCandidate(
            'lesson',
            `规避失败：${txt.slice(0, 40) || '工具调用失败'}`,
            `失败后修正并成功：${txt} → ${textOf(fixed.data)}`,
            [ev(txt), { origin: 'session', sessionId: fixed.sessionId || sid, seq: fixed.seq, quote: textOf(fixed.data), observedAt: fixed.time || 0, valid: true }],
            3,
            { sessionId: sid, scope: scopeOf(e) },
          ))
        }
      }
    }

    if (e.type === 'user/message') {
      const txt = textOf(e.data).slice(0, 250)
      if (txt && RULE_PATTERN.test(txt)) {
        const kind = (KIND_BY_WORD.find(([re]) => re.test(txt)) || [null, 'convention'])[1]
        candidates.push(makeCandidate(
          kind,
          txt.slice(0, 60),
          txt,
          [ev(txt)],
          2,
          { sessionId: sid, scope: scopeOf(e) },
        ))
      }
    }
  }

  for (const [sig, calls] of bySig) {
    if (calls.length < 2) continue
    const sessions = new Set(calls.map(c => c.sessionId))
    const first = calls[0]
    candidates.push(makeCandidate(
      'workflow',
      `复用流程：${sig.slice(0, 60)}`,
      `在 ${calls.length} 次调用中成功复用（${sessions.size} 个会话）：${sig}`,
      calls.slice(0, 4).map(c => ({ origin: 'session', sessionId: c.sessionId, seq: c.seq, quote: sig, observedAt: c.time, valid: true })),
      calls.length + sessions.size,
      { toolSignature: sig, sessionId: first.sessionId, scope: opts.scope || 'global' },
    ))
  }

  return { candidates: mergeCandidates(candidates), cursor }
}

function listSessionFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const walk = (d) => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else if (/\.jsonl(?:\.zstd)?$/.test(e.name) && !e.name.endsWith('.lock')) out.push(f)
    }
  }
  walk(dir)
  return out
}

function readLocalGitRecords(root) {
  if (!existsSync(root)) return []
  const candidates = []
  const dirs = []
  const walk = (d, depth) => {
    if (depth > 2 || dirs.length >= 20) return
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    if (entries.some(e => e.name === '.git')) { dirs.push(d); return }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(path.join(d, e.name), depth + 1)
  }
  walk(root, 0)
  for (const repo of dirs) {
    try {
      const out = execFileSync('git', ['-C', repo, 'log', '--pretty=format:%H|%s', '-n', '30'], { encoding: 'utf8', timeout: 5000 })
      for (const line of out.split('\n')) {
        const [commit, msg] = line.split('|')
        if (!commit || !msg) continue
        if (!/(fix|feat|decision|refactor|chore|规则|约定|决策)/i.test(msg)) continue
        candidates.push(makeCandidate(
          /(fix|修复|坑)/i.test(msg) ? 'lesson' : 'decision',
          msg.slice(0, 60),
          `本机 git 记录（${path.basename(repo)}）：${msg}`,
          [{ origin: 'git', commit, quote: msg, observedAt: 0, valid: true }],
          1,
          { scope: 'global' },
        ))
      }
    } catch {}
  }
  return candidates
}

function readLocalTextCandidates(root) {
  const files = ['README.md', 'CHANGELOG.md', 'docs/DETAIL.md']
  const rulesDir = path.join(homedir(), '.dsh', 'my-rules')
  if (existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir)) if (f.endsWith('.md')) files.push(path.join(rulesDir, f))
  }
  const out = []
  for (const rel of files) {
    const f = path.isAbsolute(rel) ? rel : path.join(root, rel)
    if (!existsSync(f)) continue
    try {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        const s = line.trim().replace(/^[-*>#\s]+/, '')
        if (s.length < 12 || s.length > 200 || !RULE_PATTERN.test(s)) continue
        out.push(makeCandidate('convention', s.slice(0, 60), s,
          [{ origin: 'local', quote: s, observedAt: 0, valid: true }], 1))
      }
    } catch {}
  }
  return out.slice(0, 40)
}

function writeMemorySummary(store, dir) {
  const entries = store.list()
  const lines = ['# 长期经验记忆摘要', '', `共 ${entries.length} 条（自动生成）`, '']
  for (const e of entries) lines.push(`- [${e.confidence}] ${e.title}：${e.body}`)
  writeFileSync(path.join(dir, 'MEMORY.md'), lines.join('\n') + '\n', 'utf8')
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text).length / 2))
}

async function compressBatch(llm, batch, config) {
  const sel = config.modelSelection || {}
  const system = 'You compress observed agent experience into structured memory entries. Return ONLY a JSON array of objects with keys: kind (workflow|lesson|convention|decision|principle), title, body, keywords (string[]), scope, confidence (probable|tentative), evidence (array of {origin, sessionId, seq, quote, valid}). Keep each body under 200 characters, never invent facts, preserve source evidence.'
  const stream = llm.stream({
    provider: sel.provider,
    model: sel.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(batch) }] }],
  })
  let text = ''
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

export async function runInit({ store, llm, config = {}, events = null, onProgress } = {}) {
  const sessionsDir = config.sessionsDir || path.join(homedir(), '.dsh', 'sessions')
  const workspaceRoot = config.workspaceRoot || process.cwd()
  const batchTokens = config.initBatchTokens ?? 4000
  const totalBudget = config.initTotalTokenBudget ?? 60000
  const cursor = store.getCursor()
  let allEvents = events
  if (!allEvents) {
    allEvents = []
    for (const file of listSessionFiles(sessionsDir)) {
      const parsed = readSessionLog(file)
      const last = cursor[parsed.sessionId] || 0
      for (const e of parsed.events) if (e.seq > last) allEvents.push(e)
    }
  }

  const prescreened = prescreen(allEvents)
  const githubRepos = config.githubRepos || reposFromLocalGit(workspaceRoot)
  const githubRecords = await readGitHubRecords({
    repos: githubRepos,
    token: readKeychainToken({ account: config.githubAccount }),
    maxPerRepo: config.githubMaxPerRepo ?? 20,
  })
  const externalRecords = githubRecords.length
    ? githubRecords
    : [...readLocalGitRecords(workspaceRoot), ...readLocalTextCandidates(workspaceRoot)]
  const candidates = [...externalRecords, ...prescreened.candidates]
    .sort((a, b) => b.score - a.score)

  let written = 0
  let skipped = 0
  let totalTokens = 0
  let complete = true
  let reason = ''
  let idx = 0

  while (idx < candidates.length) {
    const remaining = totalBudget - totalTokens
    if (remaining <= 0) { complete = false; reason = 'budget_exhausted'; break }
    const batch = []
    let used = 0
    while (idx < candidates.length) {
      const cost = estimateTokens(JSON.stringify(candidates[idx]))
      if (batch.length && used + cost > Math.min(batchTokens, remaining)) break
      if (!batch.length && cost > Math.min(batchTokens, remaining)) {
        if (remaining < batchTokens) { complete = false; reason = 'budget_exhausted'; break }
        idx++; skipped++; continue
      }
      batch.push(candidates[idx])
      used += cost
      idx++
    }
    if (!batch.length) break
    if (!llm || typeof llm.stream !== 'function') {
      complete = false
      reason = 'llm_unavailable'
      break
    }
    let compressed
    try {
      compressed = await compressBatch(llm, batch, config)
    } catch (error) {
      complete = false
      reason = 'batch_error'
      store.setMeta({ initComplete: false, initReason: reason, initAt: Date.now() })
      store.save()
      return { written, skipped, totalTokens, complete, reason, error: String(error?.message || error) }
    }
    totalTokens += used
    for (let i = 0; i < compressed.length; i++) {
      const item = compressed[i]
      const evidence = Array.isArray(item?.evidence) && item.evidence.length ? item.evidence : (batch[0]?.evidence || [])
      const res = store.upsert({ ...item, evidence })
      if (res.action === 'rejected') skipped++
      else written++
    }
    // 仅推进本批已成功写入候选涉及的事件游标，未处理事件保留给下次续跑
    for (const c of batch) {
      for (const ev of c.evidence || []) {
        if (ev.sessionId && typeof ev.seq === 'number') {
          cursor[ev.sessionId] = Math.max(cursor[ev.sessionId] || 0, ev.seq)
        }
      }
    }
    store.setCursor(cursor)
    store.setMeta({ initComplete: complete, initReason: reason, initAt: Date.now() })
    store.save()
    writeMemorySummary(store, store.dir)
    if (onProgress) onProgress({ written, totalTokens, complete })
  }

  store.setCursor(cursor)
  store.setMeta({ initComplete: complete, initReason: reason, initAt: Date.now() })
  store.save()
  return { written, skipped, totalTokens, complete, reason }
}
