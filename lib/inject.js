const PREFIX = '以下是与当前任务相关的既往经验（按需检索）：\n'
const PROPOSAL_PREFIX = '【待主人确认的覆盖提案】\n'

export function estimateTokens(text) {
  const s = String(text ?? '')
  const cjk = (s.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length
  return Math.max(1, cjk + Math.ceil((s.length - cjk) / 4))
}

export function sessionQuery(session) {
  if (!session) return ''
  try {
    const events = session.snapshotEvents?.() || []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e?.type !== 'user/message') continue
      const c = e.data?.content
      const text = Array.isArray(c) ? c.map(b => b?.text || '').join(' ') : (typeof c === 'string' ? c : '')
      if (text.trim()) return text.trim().slice(-4000)
    }
  } catch {}
  return ''
}

export function memorySectionText() {
  return '长期经验记忆已启用。记忆仅经检索后按需注入；新增、更新、核验与初始化请使用 memory_add、memory_update、memory_verify、memory_dedupe、memory_status、memory_init 工具。标注「待核实」的条目尚未验证，不得当作已验证结论；标注「来源已删，待核实」的条目原证据已失效。'
}

export function memorySection() {
  return { name: 'experience-memory', order: 900, text: memorySectionText() }
}

export function buildInjection(entries, maxTokens = 800) {
  if (maxTokens <= 0) return { messages: [], tokens: 0, injectedIds: [] }
  const items = []
  let tokens = estimateTokens(PREFIX)
  for (const e of entries || []) {
    if (!e || e.confidence === 'disputed') continue
    const tag = e.confidence === 'verified' ? '已验证' : e.confidence === 'tentative' ? '待核实' : '有证据'
    const note = e.note ? `（${e.note}）` : ''
    const src = e.evidence?.[0]
      ? `来源 ${e.evidence[0].origin}${e.evidence[0].sessionId ? ':' + e.evidence[0].sessionId : ''}`
      : '来源未标注'
    let line = `[记忆 ${e.id} | ${tag}] ${e.title}：${e.body}${note}（${src}）`
    const cost = estimateTokens(line)
    if (tokens + cost > maxTokens) {
      if (!items.length) {
        while (line.length > 1 && estimateTokens(PREFIX + line) > maxTokens) line = line.slice(0, -1)
        items.push({ id: e.id, line })
        tokens = estimateTokens(PREFIX + line)
      }
      break
    }
    items.push({ id: e.id, line })
    tokens += cost
  }
  if (!items.length) return { messages: [], tokens: 0, injectedIds: [] }
  let content = PREFIX + items.map(i => i.line).join('\n')
  while (content.length > 1 && estimateTokens(content) > maxTokens) content = content.slice(0, -1)
  return { messages: [{ role: 'developer', content }], tokens: estimateTokens(content), injectedIds: items.map(i => i.id) }
}

export function preStepWithMemory(decision, entries, maxTokens = 800) {
  const { messages } = buildInjection(entries, maxTokens)
  if (!messages.length) return decision
  return { ...decision, messages: [...messages, ...(decision.messages || [])] }
}

export function renderProposals(proposals, maxTokens = 200) {
  if (!proposals?.length || maxTokens <= 0) return { text: '', tokens: 0 }
  const lines = []
  let tokens = estimateTokens(PROPOSAL_PREFIX)
  for (const p of proposals) {
    const line = `- 提案 ${p.id}｜旧：${p.oldTitle}：${p.oldBody}｜建议：${p.proposedBody}｜请主人确认后回复「确认覆盖 ${p.id}」或调用 memory_confirm_override。`
    const cost = estimateTokens(line)
    if (tokens + cost > maxTokens) break
    lines.push(line)
    tokens += cost
  }
  if (!lines.length) return { text: '', tokens: 0 }
  let text = PROPOSAL_PREFIX + lines.join('\n')
  while (text.length > 1 && estimateTokens(text) > maxTokens) text = text.slice(0, -1)
  return { text, tokens: estimateTokens(text) }
}
