const PREFIX = '以下是与当前任务相关的既往经验（按需检索）：\n'

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 2))
}

export function memorySectionText() {
  return '长期经验记忆已启用。记忆仅经检索后按需注入；新增、更新、核验与初始化请使用 memory_add、memory_update、memory_verify、memory_dedupe、memory_status、memory_init 工具。标注「待核实」的条目尚未验证，不得当作已验证结论；标注「来源已删，待核实」的条目原证据已失效。'
}

export function memorySection() {
  return { name: 'experience-memory', order: 900, text: memorySectionText() }
}

export function buildInjection(entries, maxTokens = 800) {
  const lines = []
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
      if (!lines.length) {
        line = line.slice(0, Math.max(1, (maxTokens - estimateTokens(PREFIX)) * 2))
        lines.push(line)
        tokens += estimateTokens(line)
      }
      break
    }
    lines.push(line)
    tokens += cost
  }
  if (!lines.length) return { messages: [], tokens: 0 }
  let content = PREFIX + lines.join('\n')
  if (estimateTokens(content) > maxTokens) content = content.slice(0, Math.max(1, (maxTokens - 1) * 2))
  return { messages: [{ role: 'developer', content }], tokens: estimateTokens(content) }
}

export function preStepWithMemory(decision, entries, maxTokens = 800) {
  const { messages } = buildInjection(entries, maxTokens)
  if (!messages.length) return decision
  return { ...decision, messages: [...messages, ...(decision.messages || [])] }
}
