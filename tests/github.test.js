import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readKeychainToken, readGitHubRecords, reposFromLocalGit } from '../lib/github.js'

test('readKeychainToken reads token without printing it', () => {
  const calls = []
  const token = readKeychainToken({
    execImpl: (cmd, args) => { calls.push([cmd, args]); return 'ghp_secret_token_123\n' },
  })
  assert.equal(token, 'ghp_secret_token_123')
  assert.equal(calls[0][0], 'security')
  assert.ok(calls[0][1].includes('find-generic-password'))
})

test('readGitHubRecords turns commits and issues into redacted candidates', async () => {
  const seen = []
  const fetchImpl = async (url, opts) => {
    seen.push({ url, auth: opts.headers.Authorization })
    if (url.includes('/commits')) {
      return { ok: true, json: async () => [{ sha: 'abc123', commit: { message: 'fix: token ghp_secret_token_123 后修正发布流程' } }] }
    }
    if (url.includes('/issues')) {
      return { ok: true, json: async () => [{ number: 7, title: '决策：改用按需检索', body: '避免全量注入' }] }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const records = await readGitHubRecords({ repos: ['owner/repo'], token: 'ghp_my_token', maxPerRepo: 5, fetchImpl })
  assert.ok(records.length >= 2)
  assert.ok(records.every(r => r.evidence?.[0]?.origin === 'github'))
  assert.ok(records.every(r => !JSON.stringify(r).includes('ghp_secret_token_123')), 'token in candidate must be redacted')
  assert.ok(seen.every(s => s.auth === 'Bearer ghp_my_token'))
})

test('readGitHubRecords returns empty on auth failure without throwing', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) })
  const records = await readGitHubRecords({ repos: ['owner/repo'], token: 'bad', fetchImpl })
  assert.deepEqual(records, [])
})

test('reposFromLocalGit infers owner/repo from local git remote', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'exp-gh-'))
  try {
    execFileSync('git', ['init', '-q', base])
    execFileSync('git', ['-C', base, 'remote', 'add', 'origin', 'https://github.com/jyz48prsbr-netizen/dsh-experience-memory.git'])
    const repos = reposFromLocalGit(base)
    assert.deepEqual(repos, ['jyz48prsbr-netizen/dsh-experience-memory'])
  } finally { rmSync(base, { recursive: true, force: true }) }
})
