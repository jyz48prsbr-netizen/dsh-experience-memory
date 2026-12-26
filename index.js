import { homedir } from 'node:os'
import path from 'node:path'
import { createStore } from './lib/store.js'
import { buildIndex, retrieve } from './lib/retrieve.js'
import { buildInjection, memorySection, renderProposals, sessionQuery } from './lib/inject.js'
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
    decayEnabled: config.decayEnabled !== false,
    decayHalfLifeDays: config.decayHalfLifeDays ?? 7,
    decayMinAgeDays: config.decayMinAgeDays ?? 3,
    decayGraceDays: config.decayGraceDays ?? 3,
    decayArchiveThreshold: config.decayArchiveThreshold ?? 0.2,
    decayRejuvenationSaveHours: config.decayRejuvenationSaveHours ?? 6,
    decaySweepIntervalHours: config.decaySweepIntervalHours ?? 24,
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
  store.applyDecay(settings)
  const capture = createCapture({ store, config: settings })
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
    const cwd = cwdOf(session)
    const proposalBudget = Math.min(200, settings.maxInjectTokens)
    const { text: proposalText, tokens: proposalTokens } = renderProposals(capture.pendingProposals(cwd), proposalBudget)
    const query = sessionQuery(session)
    let recall = ''
    if (query) {
      const hits = retrieve(index, query, {
        cwd,
        topK: settings.topK,
        minConfidence: settings.minConfidence,
        decay: settings,
      })
      const injected = buildInjection(hits, Math.max(0, settings.maxInjectTokens - proposalTokens))
      recall = injected.messages[0]?.content || ''
      store.touchAccessed(injected.injectedIds, Date.now(), settings)
    }
    return [proposalText, recall].filter(Boolean).join('\n\n')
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
        importanceOverride: { type: 'number' },
        confidence: { type: 'string', enum: ['probable', 'tentative', 'disputed'] },
      },
      required: ['id'],
    }, ({ id, title, body, keywords, note, confidence, importanceOverride }) => {
      const cur = store.get(id)
      if (!cur) return { ok: false, reason: 'not_found' }
      const patch = {}
      if (title !== undefined) patch.title = title
      if (body !== undefined) patch.body = body
      if (keywords !== undefined) patch.keywords = keywords
      if (note !== undefined) patch.note = note
      if (confidence !== undefined) patch.confidence = confidence
      if (importanceOverride !== undefined) patch.importanceOverride = importanceOverride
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

    tool('memory_confirm_override', '仅在主人明确同意后调用：按提案 id 接受或拒绝覆盖既有记忆。', {
      type: 'object',
      properties: { proposalId: { type: 'string' }, action: { type: 'string', enum: ['accept', 'reject'] } },
      required: ['proposalId', 'action'],
    }, ({ proposalId, action }) => {
      const target = store.list().find(e => e.overrideProposal?.id === proposalId && e.overrideProposal.state === 'awaiting_owner')
      if (!target) return { ok: false, reason: 'proposal_not_found' }
      const proposal = target.overrideProposal
      if (action === 'accept') {
        target.history = [...(target.history || []), {
          title: target.title, body: target.body, confidence: target.confidence,
          updatedAt: target.updatedAt, reason: '覆盖提案确认',
        }]
        const seen = new Set(target.evidence.map(x => `${x.origin}|${x.sessionId}|${x.seq}|${x.quote}`))
        for (const ev of proposal.evidence || []) {
          const key = `${ev.origin}|${ev.sessionId}|${ev.seq}|${ev.quote}`
          if (!seen.has(key)) { target.evidence.push(ev); seen.add(key) }
        }
        target.title = proposal.proposedTitle || target.title
        target.body = proposal.proposedBody || target.body
        target.dedupeKey = target.title
        const sessions = new Set(target.evidence.filter(x => x.valid).map(x => x.sessionId).filter(Boolean))
        target.verifiedCount = sessions.size
        target.confidence = sessions.size >= 2 ? 'verified' : 'probable'
        target.updatedAt = Date.now()
      }
      delete target.review
      delete target.overrideProposal
      store.save()
      refresh()
      return { ok: true, action, id: target.id }
    }),

    tool('memory_dedupe', '扫描并合并重复记忆条目。', { type: 'object', properties: {} }, () => {
      const before = store.list().length
      for (const e of store.list()) store.upsert(e)
      store.save()
      refresh()
      return { before, after: store.list().length }
    }),

    tool('memory_status', '查看长期记忆库统计、淡忘与归档状态。', { type: 'object', properties: {} }, () => {
      const decay = store.applyDecay(settings)
      return { ...store.stats(), lastDecay: decay }
    }),

    tool('memory_restore', '从归档中恢复一条记忆为活跃状态并回春。', {
      type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
    }, ({ id }) => {
      const restored = store.restore(id)
      if (!restored) return { ok: false, reason: 'not_found' }
      refresh()
      return { ok: true, id: restored.id }
    }),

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
