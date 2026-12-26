import { randomUUID } from 'node:crypto'
import { signatureOf } from './init.js'
import { scrubQuote } from './text.js'
import { mineScope } from './retrieve.js'

const REVIEW_TTL_MS = 24 * 3600 * 1000

export function createCapture({ store, config = {} }) {
  const failures = new Map()
  let lastSeq = Date.now()
  const nextSeq = () => { lastSeq = Math.max(Date.now(), lastSeq + 1); return lastSeq }

  function pruneExpiredReviews() {
    let changed = false
    const now = Date.now()
    for (const e of store.list()) {
      if (e.review?.state === 'pending_review' && now - (e.review.updatedAt || 0) > REVIEW_TTL_MS) {
        delete e.review
        changed = true
      }
    }
    if (changed) store.save()
  }

  function findWorkflowTarget(sig) {
    return store.list()
      .filter(e => e.status === 'active' && e.kind === 'workflow' && e.toolSignature === sig
        && (e.confidence === 'verified' || e.confidence === 'probable'))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null
  }

  function onToolResult(exec, result) {
    if (!exec || !result || config.enabled === false) return { matched: false, action: 'ignored' }
    pruneExpiredReviews()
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
      const target = findWorkflowTarget(sig)
      if (target) {
        target.review = {
          state: 'pending_review',
          sig,
          failedAt: seq,
          failedQuote: quote,
          sessionId,
          failureCount: (target.review?.failureCount || 0) + 1,
          successStreak: 0,
          updatedAt: seq,
        }
        store.save()
        return { matched: true, action: 'review_pending' }
      }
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
    }

    // 覆盖提案状态机：同签名待复核期间连续成功 2 次才生成提案，不自动覆盖旧条目
    const reviewTarget = store.list().find(e => e.review?.state === 'pending_review' && e.review.sig === sig)
    if (reviewTarget) {
      reviewTarget.review.successStreak = (reviewTarget.review.successStreak || 0) + 1
      reviewTarget.review.updatedAt = seq
      if (reviewTarget.review.successStreak >= 2) {
        const failedQuote = reviewTarget.review.failedQuote || '流程失败'
        reviewTarget.overrideProposal = {
          id: `op-${seq}-${randomUUID().slice(0, 6)}`,
          targetId: reviewTarget.id,
          oldTitle: reviewTarget.title,
          oldBody: reviewTarget.body,
          proposedTitle: reviewTarget.title,
          proposedBody: `${reviewTarget.body}【规则变更候选】失败「${failedQuote}」后，同签名连续成功 2 次：${quote}；旧流程可能已失效，请主人确认覆盖。`,
          evidence: [
            { origin: 'tool', sessionId: reviewTarget.review.sessionId, seq: reviewTarget.review.failedAt, quote: failedQuote, observedAt: reviewTarget.review.failedAt, valid: true },
            { origin: 'tool', sessionId, seq, quote, observedAt: seq, valid: true },
          ],
          createdAt: seq,
          state: 'awaiting_owner',
        }
        reviewTarget.review.state = 'awaiting_owner'
        action = 'override_proposed'
      }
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
      if (action === 'ignored') action = 'lesson_captured'
    }
    failures.delete(sessionId)
    store.save()
    return { matched: Boolean(existing), action }
  }

  function onSessionDeleted(request) {
    pruneExpiredReviews()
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

  function pendingProposals(cwd) {
    pruneExpiredReviews()
    return store.list()
      .filter(e => e.overrideProposal?.state === 'awaiting_owner' && mineScope(e, cwd))
      .map(e => ({ ...e.overrideProposal, title: e.title, scope: e.scope }))
  }

  return { onToolResult, onSessionDeleted, pendingProposals }
}
