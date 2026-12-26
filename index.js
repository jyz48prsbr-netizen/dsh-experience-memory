import { homedir } from 'node:os'
import path from 'node:path'
import { createStore } from './lib/store.js'
import { buildIndex, retrieve } from './lib/retrieve.js'
import { buildInjection, memorySection, preStepWithMemory } from './lib/inject.js'
import { runInit } from './lib/init.js'
import { createCapture } from './lib/capture.js'

export const name = 'experience-memory'
export const inject = []

const jsonOutput = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

function tool(name, description, parameters, execute) {
  return { name, description, parameters, output: jsonOutput, execute: async (args, exec) => execute(args || {}, exec) }
}

function extractQuery(messages) {
  const out = []
  for (const m of messages || []) {
    if (m?.role !== 'user') continue
    const c = m.content
    if (typeof c === 'string') out.push(c)
    else if (Array.isArray(c)) for (const b of c) if (b?.type === 'text' && typeof b.text === 'string') out.push(b.text)
  }
  return out.join(' ').slice(-4000)
}

export function apply(ctx, config = {}) {
  const dir = config.memoryDir || path.join(homedir(), '.dsh', 'storages', 'experience-memory')
  const store = createStore(dir)
  store.load()
  const settings = {
    topK: config.topK ?? 5,
    maxInjectTokens: config.maxInjectTokens ?? 800,
    minConfidence: config.minConfidence ?? 'probable',
    initBatchTokens: config.initBatchTokens ?? 4000,
    initTotalTokenBudget: config.initTotalTokenBudget ?? 60000,
    autoCapture: config.autoCapture !== false,
    githubRepos: config.githubRepos,
    githubMaxPerRepo: config.githubMaxPerRepo ?? 20,
    githubAccount: config.githubAccount,
  }
  let index = buildIndex(store.list())
  const refresh = () => { index = buildIndex(store.list()) }
  const llm = () => ctx.get('llm', false)
  const modelSelection = () => ctx.get('agentDefaultModel', false)?.currentSelection?.() || {}
  const cwd = () => ctx.get('workingDirectory', false)?.defaultDirectory || process.cwd()

  const tools = [
    tool('memory_search', '按关键词检索长期经验记忆，不加载全库。', {
      type: 'object', properties: { query: { type: 'string' }, topK: { type: 'number' } }, required: ['query'],
    }, ({ query, topK }) => retrieve(index, String(query || ''), {
      topK: Number(topK) || settings.topK,
      minConfidence: settings.minConfidence,
      cwd: cwd(),
    }).map(e => ({ id: e.id, kind: e.kind, title: e.title, body: e.body, confidence: e.confidence, note: e.note }))),

    tool('memory_add', '新增一条经验记忆；只有跨会话独立证据或主人确认才能成为 verified。', {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['workflow', 'lesson', 'convention', 'decision', 'principle'] },
        title: { type: 'string' }, body: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string' }, confidence: { type: 'string', enum: ['probable', 'tentative'] },
      },
      required: ['title', 'body'],
    }, ({ kind, title, body, keywords, scope, confidence }, exec) => {
      const sid = exec?.agent?.id || 'unknown'
      const res = store.upsert({
        kind: kind || 'workflow', title, body, keywords: keywords || [],
        scope: scope || 'global', confidence: confidence || 'probable',
        evidence: [{ origin: 'tool', sessionId: sid, seq: exec?.toolStep?.turn || 0, quote: String(title).slice(0, 120), valid: true }],
      })
      refresh()
      return { action: res.action, id: res.entry?.id, confidence: res.entry?.confidence }
    }),

    tool('memory_update', '更新已有记忆的标题、正文、关键词或备注；不可将条目升为 verified。', {
      type: 'object',
      properties: {
        id: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
        confidence: { type: 'string', enum: ['probable', 'tentative', 'disputed'] },
      },
      required: ['id'],
    }, ({ id, title, body, keywords, note, confidence }) => {
      const cur = store.get(id)
      if (!cur) return { ok: false, reason: 'not_found' }
      const next = { ...cur, title: title ?? cur.title, body: body ?? cur.body }
      if (keywords) next.keywords = keywords
      if (note !== undefined) next.note = note
      if (confidence) next.confidence = confidence
      const res = store.upsert(next)
      refresh()
      return { ok: true, action: res.action, confidence: res.entry?.confidence }
    }),

    tool('memory_verify', '核验入口：禁止 Agent 自确认 verified；仅接受跨会话独立证据或主人确认。', {
      type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'],
    }, ({ id }) => {
      const cur = store.get(id)
      if (!cur) return { ok: false, reason: 'not_found' }
      const res = store.upsert(cur, { confirmedBy: 'agent' })
      return { ok: false, reason: res.reason, currentConfidence: cur.confidence }
    }),

    tool('memory_dedupe', '扫描并合并重复记忆条目。', { type: 'object', properties: {} }, () => {
      const before = store.list().length
      const all = store.list()
      for (const e of all) store.upsert(e)
      store.save()
      refresh()
      return { before, after: store.list().length }
    }),

    tool('memory_status', '查看长期记忆库统计与初始化游标状态。', { type: 'object', properties: {} }, () => store.stats()),

    tool('memory_init', '按预算分批初始化历史会话与本机 GitHub 记录（会调用模型，产生 token 费用）。', {
      type: 'object',
      properties: {
        initBatchTokens: { type: 'number' },
        initTotalTokenBudget: { type: 'number' },
      },
    }, async ({ initBatchTokens, initTotalTokenBudget }) => {
      const res = await runInit({
        store,
        llm: llm(),
        config: {
          ...settings,
          initBatchTokens: Number(initBatchTokens) || settings.initBatchTokens,
          initTotalTokenBudget: Number(initTotalTokenBudget) || settings.initTotalTokenBudget,
          modelSelection: modelSelection(),
        },
      })
      refresh()
      return res
    }),
  ]

  ctx.effect(() => {
    const sp = ctx.get('systemPrompt', false)
    const dSection = sp ? sp.section(memorySection()) : () => {}
    const toolkit = ctx.get('tools', false)
    const dTools = toolkit ? tools.map(t => toolkit.register(t)) : []
    const capture = createCapture({ store, config: settings })

    const dPreStep = ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (config.enabled === false) return decision
      const query = extractQuery(payload?.messages)
      if (!query) return decision
      const hits = retrieve(index, query, {
        cwd: cwd(),
        topK: settings.topK,
        minConfidence: settings.minConfidence,
      })
      return preStepWithMemory(decision, hits, settings.maxInjectTokens)
    })

    const dResult = settings.autoCapture
      ? ctx.on('tools/result', (exec, result) => { capture.onToolResult(exec, result); refresh() })
      : () => {}
    const dDelete = ctx.on('workspace/session-deleted', (request) => { capture.onSessionDeleted(request); refresh() })

    return () => {
      dSection()
      for (const d of dTools) d()
      dPreStep()
      dResult()
      dDelete()
    }
  })
}
