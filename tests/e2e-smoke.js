import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { readSessionLog } from '../lib/session-reader.js'
import { prescreen } from '../lib/init.js'
import { createStore } from '../lib/store.js'
import { createCapture } from '../lib/capture.js'
import { buildIndex, retrieve } from '../lib/retrieve.js'
import { buildInjection } from '../lib/inject.js'

function listLogs(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else if (/\.jsonl(?:\.zstd)?$/.test(e.name)) out.push(f)
    }
  }
  walk(dir)
  return out
}

const t0 = Date.now()
const files = listLogs(path.join(homedir(), '.dsh', 'sessions'))
let totalEvents = 0
let allCandidates = []
let skippedFrames = 0
let parseErrors = 0
for (const file of files) {
  try {
    const parsed = readSessionLog(file)
    totalEvents += parsed.events.length
    skippedFrames += parsed.skippedFrames
    const { candidates } = prescreen(parsed.events, { sessionId: parsed.sessionId })
    allCandidates.push(...candidates)
  } catch (error) {
    parseErrors++
    console.error('parse error:', file, error.message)
  }
}
console.log('=== Local prescreen (read-only, no LLM, no profile writes) ===')
console.log(JSON.stringify({
  files: files.length,
  totalEvents,
  candidates: allCandidates.length,
  byKind: allCandidates.reduce((m, c) => { m[c.kind] = (m[c.kind] || 0) + 1; return m }, {}),
  skippedFrames,
  parseErrors,
  elapsedMs: Date.now() - t0,
}, null, 2))
console.log('sample titles:', allCandidates.slice(0, 5).map(c => c.title))

const dir = mkdtempSync(path.join(tmpdir(), 'exp-e2e-'))
try {
  const store = createStore(dir)
  const capture = createCapture({ store, config: {} })
  // 模拟初始化产出的一条 probable 条目，带 toolSignature 与初始会话证据
  store.upsert({
    kind: 'workflow',
    title: '发布前执行 pack dry-run',
    body: '先核对清单与体积再推送两渠道',
    keywords: ['pack', '发布'],
    scope: 'global',
    confidence: 'probable',
    toolSignature: 'bash:{"command":"*"}',
    evidence: [{ origin: 'session', sessionId: 's0', seq: 1, quote: '清单通过', valid: true }],
  })
  const exec = (sid, turn) => ({
    name: 'bash',
    arguments: { command: 'pnpm pack --dry-run' },
    agent: { id: sid },
    callId: 'c1',
    toolStep: { turn, step: 1 },
  })
  const ok = { isError: false, value: '清单通过', content: [{ type: 'text', text: '清单通过' }] }
  capture.onToolResult(exec('s1', 1), ok)
  capture.onToolResult(exec('s2', 1), ok)
  const before = store.list()
  const beforeSnapshot = before.map(e => ({ confidence: e.confidence, verifiedCount: e.verifiedCount }))
  const injBefore = buildInjection(before, 100)
  console.log('=== Confidence & deletion regression ===')
  console.log('before delete:', beforeSnapshot)
  console.log('injection before:', injBefore.messages[0]?.content?.slice(0, 160))
  capture.onSessionDeleted({ sessionIds: ['s0', 's1', 's2'] })
  const after = store.list()
  const injAfter = buildInjection(after, 100)
  const idx = buildIndex(after)
  const hits = retrieve(idx, 'pack dry-run', { topK: 5 })
  console.log('after delete:', after.map(e => ({ confidence: e.confidence, note: e.note, kept: true })))
  console.log('injection after:', injAfter.messages[0]?.content?.slice(0, 160))
  console.log('tokens within budget:', injBefore.tokens <= 100 && injAfter.tokens <= 100)
  console.log('retrieved after delete:', hits.length)
  if (beforeSnapshot.length !== 1 || beforeSnapshot[0].confidence !== 'verified') throw new Error('cross-session verified failed')
  if (after.length !== 1 || after[0].confidence !== 'tentative' || !/来源已删，待核实/.test(after[0].note)) throw new Error('delete downgrade failed')
  if (!/待核实/.test(injAfter.messages[0].content)) throw new Error('tentative label missing')
  if (injBefore.tokens > 100 || injAfter.tokens > 100) throw new Error('token budget exceeded')
  console.log('SMOKE_OK')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
