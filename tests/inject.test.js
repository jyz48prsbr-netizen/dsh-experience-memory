import test from 'node:test'
import assert from 'node:assert/strict'
import { buildInjection, memorySection, memorySectionText, preStepWithMemory, estimateTokens } from '../lib/inject.js'

const entry = (overrides = {}) => ({
  id: 'e1',
  kind: 'workflow',
  title: '发布前执行 pack dry-run',
  body: '先核对清单与体积',
  confidence: 'probable',
  evidence: [{ origin: 'session', sessionId: 's1', seq: 3, quote: '清单通过' }],
  ...overrides,
})

test('memorySectionText is constant across calls and within 120 tokens', () => {
  const a = memorySectionText()
  const b = memorySectionText()
  assert.equal(a, b)
  assert.ok(estimateTokens(a) <= 120, `section tokens ${estimateTokens(a)} > 120`)
  assert.equal(memorySection().text, a)
})

test('buildInjection respects maxTokens and never exceeds it', () => {
  const entries = Array.from({ length: 20 }, (_, i) => entry({
    id: `e${i}`,
    title: `经验条目 ${i} `.repeat(20),
    body: '详细说明'.repeat(60),
  }))
  const { messages, tokens } = buildInjection(entries, 150)
  assert.ok(tokens <= 150, `tokens ${tokens} > 150`)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, 'developer')
})

test('tentative entries are explicitly labelled 待核实', () => {
  const { messages } = buildInjection([entry({ confidence: 'tentative' })], 800)
  assert.match(messages[0].content, /待核实/)
})

test('disputed entries are never injected', () => {
  const { messages } = buildInjection([entry({ confidence: 'disputed' })], 800)
  assert.equal(messages.length, 0)
})

test('preStepWithMemory keeps original user messages untouched and prepends injection', () => {
  const user = [{ role: 'user', content: [{ type: 'text', text: '帮我发布插件' }] }]
  const decision = { messages: user, startsRequestSeries: true }
  const next = preStepWithMemory(decision, [entry()], 800)
  assert.notEqual(next, decision)
  assert.equal(next.startsRequestSeries, true)
  assert.equal(next.messages.length, 2)
  assert.equal(next.messages[1], user[0])
  assert.equal(next.messages[0].role, 'developer')
})
