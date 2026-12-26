export function normalizeText(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, '').replace(/[^\p{L}\p{N}]/gu, '')
}

export function scrubQuote(s) {
  let out = String(s ?? '').replace(/\s+/g, ' ').trim()
  out = out
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\bcookie\s*[:=]\s*[^\s;]+/gi, 'cookie=[REDACTED]')
    .replace(/\bsid\s*[:=]\s*[^\s;]+/gi, 'sid=[REDACTED]')
  if (out.length > 120) out = out.slice(0, 117) + '…'
  return out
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
