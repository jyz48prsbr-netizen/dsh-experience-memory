import { homedir } from 'node:os'
import path from 'node:path'
import { createStore } from './lib/store.js'
import { buildIndex, retrieve } from './lib/retrieve.js'
import { buildInjection, memorySection, sessionQuery } from './lib/inject.js'
import { runInit } from './lib/init.js'
import { createCapture } from './lib/capture.js'

export const name = 'experience-memory'
export const inject = ['systemPrompt', 'tools']

const jsonOutput = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

function tool(name, description, parameters, execute) {
  return { name, description, parameters, output: jsonOutput, execute: async (args, exec) => execute(args || {}, exec) }
}

export function apply(ctx, config = {}) {
  const dir = config.memoryDir || path.join(homedir(), '.dsh', 'storages', 'experience-memory')
  const store = createStore(dir)
  store.load()
  const settings = {
    enabled: config.enabled !== false,
    topK: config.topK ?? 5,
    maxInjectTokens: config.maxInjectTokens ?? 800,
    minConfidence: config.minConfidence ?? 'probable',
    initBatchTokens: config.initBatchTokens ?? 4000,
    initTotalTokenBudget: config.initTotalTokenBudget ?? 60000,
    autoCapture: config.autoCapture !== false,
    githubRepos: config.githubRepos,
    githubMaxPerRepo: config.githubMaxPerRepo ?? 20,
    githubAccount: config.githubAccount,
    ownerConfirmedIds: Array.isArray(config.ownerConfirmedIds) ? config.ownerConfirmedIds : [],
  }
  if (settings.ownerConfirmedIds.length) {
    let changed = false
    for (const id of settings.ownerConfirmedIds) {
      const cur = store.get(id)
      if (cur && cur.confidence !== 'verified') { store.upsert(cur, { confirmedBy: 'owner' }); changed = true }
    }
    if (changed) store.save()
  }
  let index = buildIndex(store.list())
  const refresh = () => { index = buildIndex(store.list()) }
  const llm = () => ctx.get('llm', false)
  const modelSelection = () => ctx.get('agentDefaultModel', false)?.currentSelection?.() || {}
  const cwdOf = (session) => {
    const wd = ctx.get('workingDirectory', false)
    const state = session ? wd?.get?.(session) : undefined
    return state?.cwd || state?.path || wd?.defaultDirectory || process.cwd()
  }

  const recallText = (assembleContext) => {
    if (!settings.enabled) return ''
    const session = assembleContext?.session
    const query = sessionQuery(session)
    if (!query) return ''
    const hits = retrieve(index, query, {
      cwd: cwdOf(session),
      topK: settings.topK,
      minConfidence: settings.minConfidence,
    })
    return buildInjection(hits, settings.maxInjectTokens).messages[0]?.content || ''
  }

  const tools = [
    tool('memory_search', '按关键词检索长期经验记忆，不加载全库。', {
      type: 'object', properties: { query: { type: 'string' }, topK: { type: 'number' } }, required: ['query'],
    }, ({ query, topK }) => retrieve(index, String(query || ''), {
      topK: Number(topK) || settings.topK,
      minConfidence: settings.minConfidence,
      cwd: cwdOf(),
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
        evidence: [{ origin: 'tool', sessionId: sid, seq: exec?.toolStep?.turn || Date.now(), quote: String(title).slice(0, 120), valid: true }],
      })
      store.save()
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
      const patch = {}
      if (title !== undefined) patch.title = title
      if (body !== undefined) patch.body = body
      if (keywords !== undefined) patch.keywords = keywords
      if (note !== undefined) patch.note = note
      if (confidence !== undefined) patch.confidence = confidence
      const res = store.update(id, patch)
      store.save()
      refresh()
      return { ok: true, action: res.action, confidence: res.entry?.confidence }
    }),

    tool('memory_verify', '核验入口：禁止 Agent 自确认 verified；仅接受跨会话独立证据或主人通过 ownerConfirmedIds 配置确认。', {
      type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'],
    }, ({ id }) => {
      const cur = store.get(id)
      if (!cur) return { ok: false, reason: 'not_found' }
      const res = store.upsert(cur, { confirmedBy: 'agent' })
      return { ok: false, reason: res.reason, currentConfidence: cur.confidence, hint: '由主人在插件配置 ownerConfirmedIds 中列出该 id 即可确认' }
    }),

    tool('memory_dedupe', '扫描并合并重复记忆条目。', { type: 'object', properties: {} }, () => {
      const before = store.list().length
      for (const e of store.list()) store.upsert(e)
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
    const dSection = ctx.systemPrompt.section(memorySection())
    const dContext = ctx.systemPrompt.context({
      name: 'experience-memory-recall',
      order: 950,
      text: recallText,
    })
    const dTools = tools.map(t => ctx.tools.register(t))
    const capture = createCapture({ store, config: settings })

    const dResult = settings.autoCapture && settings.enabled
      ? ctx.on('tools/result', (exec, result) => {
        const r = capture.onToolResult(exec, result)
        if (r.action !== 'ignored') refresh()
      })
      : () => {}
    const dDelete = ctx.on('workspace/session-deleted', (request) => {
      if (capture.onSessionDeleted(request) > 0) refresh()
    })

    return () => {
      dSection()
      dContext()
      for (const d of dTools) d()
      dResult()
      dDelete()
    }
  })
}