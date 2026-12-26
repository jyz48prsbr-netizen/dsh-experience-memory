export function normalizeText(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, '').replace(/[^\p{L}\p{N}]/gu, '')
}

export function scrubText(s) {
  let out = String(s ?? '').replace(/\s+/g, ' ').trim()
  out = out
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_PAT]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\bcookie\s*[:=]\s*[^\s;]+/gi, 'cookie=[REDACTED]')
    .replace(/\bsid\s*[:=]\s*[^\s;]+/gi, 'sid=[REDACTED]')
  return out
}

export function scrubQuote(s) {
  let out = scrubText(s)
  if (out.length > 120) out = out.slice(0, 117) + '…'
  return out
}

export function scrubEntry(entry) {
  const e = { ...entry }
  if (e.title !== undefined) e.title = scrubText(e.title)
  if (e.body !== undefined) e.body = scrubText(e.body)
  if (e.note !== undefined) e.note = scrubText(e.note)
  if (Array.isArray(e.keywords)) e.keywords = e.keywords.map(k => scrubText(k))
  if (Array.isArray(e.evidence)) e.evidence = e.evidence.map(ev => ({ ...ev, quote: scrubQuote(ev.quote || '') }))
  return e
}

function grams(s) {
  const set = new Set()
  if (!s) return set
  if (s.length < 3) { set.add(s); return set }
  for (let i = 0; i <= s.length - 3; i++) set.add(s.slice(i, i + 3))
  return set
}

export function similarity(a, b) {
  const x = normalizeText(a)
  const y = normalizeText(b)
  if (x === y) return x.length ? 1 : 0
  const A = grams(x)
  const B = grams(y)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return inter / (A.size + B.size - inter)
}
