import { signatureOf } from './init.js'
import { scrubQuote } from './text.js'

export function createCapture({ store, config = {} }) {
  const failures = new Map()

  function onToolResult(exec, result) {
    if (!exec || !result || config.enabled === false) return { matched: false, action: 'ignored' }
    const sig = signatureOf({ name: exec.name, arguments: exec.arguments })
    const sessionId = exec.agent?.id || 'unknown'
    const turn = exec.toolStep?.turn || 0
    const step = exec.toolStep?.step || 0
    const failed = result.isError === true || Boolean(result.error)
    const text = result.error?.message
      || (Array.isArray(result.content) ? result.content.map(c => c?.text || '').join(' ').trim() : '')
      || (typeof result.value === 'string' ? result.value : '')
    const quote = scrubQuote(text)

    if (failed) {
      failures.set(sessionId, { sig, turn, step, quote, time: Date.now() })
      return { matched: false, action: 'failure_recorded' }
    }

    const existing = store.list().find(e =>
      e.status === 'active' && e.confidence !== 'disputed' && e.toolSignature && e.toolSignature === sig)
    let action = 'ignored'
    if (existing) {
      const r = store.upsert({
        ...existing,
        evidence: [{ origin: 'tool', sessionId, seq: turn * 1000 + step, quote, observedAt: Date.now(), valid: true }],
      })
      action = r.action
      store.save()
    }

    const prevFail = failures.get(sessionId)
    if (prevFail && (prevFail.turn !== turn || prevFail.step !== step)) {
      store.upsert({
        kind: 'lesson',
        title: `规避失败：${prevFail.quote.slice(0, 40) || '工具调用失败'}`,
        body: `失败「${prevFail.quote}」后经修正成功：${sig} → ${quote}`,
        keywords: [exec.name || 'tool'],
        scope: 'global',
        confidence: 'probable',
        toolSignature: null,
        evidence: [
          { origin: 'tool', sessionId, seq: prevFail.turn * 1000 + prevFail.step, quote: prevFail.quote, observedAt: prevFail.time, valid: true },
          { origin: 'tool', sessionId, seq: turn * 1000 + step, quote, observedAt: Date.now(), valid: true },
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
