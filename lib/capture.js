import { signatureOf } from './init.js'
import { scrubQuote } from './text.js'

export function createCapture({ store, config = {} }) {
  const failures = new Map()
  let lastSeq = Date.now()
  const nextSeq = () => { lastSeq = Math.max(Date.now(), lastSeq + 1); return lastSeq }

  function onToolResult(exec, result) {
    if (!exec || !result || config.enabled === false) return { matched: false, action: 'ignored' }
    const sig = signatureOf({ name: exec.name, arguments: exec.arguments })
    const sessionId = exec.agent?.id || 'unknown'
    const failed = result.isError === true || Boolean(result.error)
    const text = result.error?.message
      || (Array.isArray(result.content) ? result.content.map(c => c?.text || '').join(' ').trim() : '')
      || (typeof result.value === 'string' ? result.value : '')
    const quote = scrubQuote(text)
    const seq = nextSeq()

    if (failed) {
      if (sessionId !== 'unknown') failures.set(sessionId, { sig, toolName: exec.name || '', quote, time: seq })
      return { matched: false, action: 'failure_recorded' }
    }

    if (sessionId === 'unknown') return { matched: false, action: 'ignored' }

    const existing = store.list().find(e =>
      e.status === 'active' && e.confidence !== 'disputed' && e.toolSignature && e.toolSignature === sig)
    let action = 'ignored'
    if (existing) {
      const r = store.upsert({
        ...existing,
        evidence: [{ origin: 'tool', sessionId, seq, quote, observedAt: seq, valid: true }],
      })
      action = r.action
      store.save()
    }

    const prevFail = failures.get(sessionId)
    if (prevFail && (prevFail.sig === sig || (prevFail.toolName && prevFail.toolName === exec.name))) {
      store.upsert({
        kind: 'lesson',
        title: `规避失败：${prevFail.quote.slice(0, 40) || '工具调用失败'}`,
        body: `失败「${prevFail.quote}」后经修正成功：${sig} → ${quote}`,
        keywords: [exec.name || 'tool'],
        scope: 'global',
        confidence: 'probable',
        toolSignature: null,
        evidence: [
          { origin: 'tool', sessionId, seq: prevFail.time, quote: prevFail.quote, observedAt: prevFail.time, valid: true },
          { origin: 'tool', sessionId, seq, quote, observedAt: seq, valid: true },
        ],
      })
      store.save()
      action = 'lesson_captured'
    }
    failures.delete(sessionId)
    return { matched: Boolean(existing), action }
  }

  function onSessionDeleted(request) {
    const ids = [
      ...(request?.sessionIds || []),
      ...(request?.ids || []),
      ...(request?.sessions || []).map(s => (typeof s === 'string' ? s : s?.id)),
    ].filter(Boolean)
    if (!ids.length) return 0
    const affected = store.invalidateSources(ids)
    store.save()
    return affected
  }

  return { onToolResult, onSessionDeleted }
}
