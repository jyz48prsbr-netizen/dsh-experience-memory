import { existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { scrubQuote } from './text.js'

const SERVICE = 'GitHub - https://api.github.com'
const ACCOUNT = 'jyz48prsbr-netizen'

export function readKeychainToken({
  service = SERVICE,
  account = ACCOUNT,
  execImpl = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }),
} = {}) {
  try {
    const args = ['find-generic-password', '-s', service, '-w']
    if (account) args.push('-a', account)
    return String(execImpl('security', args) || '').trim()
  } catch {
    return ''
  }
}

export function reposFromLocalGit(root) {
  if (!existsSync(root)) return []
  const repos = []
  const seen = new Set()
  const walk = (d, depth) => {
    if (depth > 2) return
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    if (entries.some(e => e.name === '.git')) {
      try {
        const url = execFileSync('git', ['-C', d, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5000 }).trim()
        const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url)
        if (m && !seen.has(m[1])) { seen.add(m[1]); repos.push(m[1]) }
      } catch {}
      return
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(path.join(d, e.name), depth + 1)
    }
  }
  walk(root, 0)
  return repos
}

export async function readGitHubRecords({ repos = [], token = '', maxPerRepo = 20, fetchImpl = fetch } = {}) {
  if (!token || !repos.length) return []
  const out = []
  for (const repo of repos) {
    for (const [kind, endpoint] of [['commits', `/commits?per_page=${maxPerRepo}`], ['issues', `/issues?state=all&per_page=${maxPerRepo}`]]) {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}${endpoint}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'dsh-experience-memory-plugin',
          },
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) continue
        const arr = await res.json()
        if (!Array.isArray(arr)) continue
        for (const item of arr) {
          if (kind === 'commits') {
            const msg = String(item?.commit?.message || '')
            if (!msg || /^Merge /i.test(msg)) continue
            const first = msg.split('\n')[0]
            out.push({
              kind: /(fix|失败|坑|修复)/i.test(msg) ? 'lesson' : 'decision',
              title: scrubQuote(first.slice(0, 60)),
              body: `GitHub 提交 ${repo}@${String(item.sha || '').slice(0, 8)}：${scrubQuote(first)}`,
              keywords: ['github', repo.split('/')[1]],
              scope: 'global',
              confidence: 'probable',
              score: 1,
              evidence: [{
                origin: 'github',
                commit: item.sha,
                quote: scrubQuote(msg),
                observedAt: Date.parse(item.commit?.author?.date || '') || 0,
                valid: true,
              }],
              sessionId: null,
            })
          } else {
            if (item?.pull_request) continue
            const title = String(item?.title || '')
            if (!title) continue
            out.push({
              kind: /(决策|为什么|原因|决定)/i.test(title) ? 'decision' : 'convention',
              title: scrubQuote(title.slice(0, 60)),
              body: `GitHub Issue #${item.number}（${repo}）：${scrubQuote(title)}${item.body ? ' — ' + scrubQuote(String(item.body)) : ''}`,
              keywords: ['github', `issue#${item.number}`],
              scope: 'global',
              confidence: 'probable',
              score: 1,
              evidence: [{
                origin: 'github',
                issue: item.number,
                quote: scrubQuote(title),
                observedAt: Date.parse(item.created_at || '') || 0,
                valid: true,
              }],
              sessionId: null,
            })
          }
        }
      } catch {}
    }
  }
  return out
}
