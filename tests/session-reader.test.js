import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readSessionLog } from '../lib/session-reader.js'

const line = (seq, type, text) => JSON.stringify({
  type, seq, time: 1000 + seq,
  data: type === 'user/message'
    ? { content: [{ type: 'text', text }] }
    : { name: 'bash', arguments: '{"command":"echo ok"}', isError: false, message: { content: [{ type: 'text', text }] } },
})

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'exp-reader-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('readSessionLog decodes multiple zstd frames', () => {
  const t = tempDir()
  try {
    const sdir = path.join(t.dir, 'session-abc123')
    mkdirSync(sdir)
    const file = path.join(sdir, 'session.v4.jsonl.zstd')
    const buf = Buffer.concat([
      zstdCompressSync(Buffer.from(line(1, 'user/message', 'hello') + '\n')),
      zstdCompressSync(Buffer.from(line(2, 'tool/result', 'ok') + '\n')),
    ])
    writeFileSync(file, buf)
    const parsed = readSessionLog(file)
    assert.equal(parsed.sessionId, 'abc123')
    assert.deepEqual(parsed.events.map(e => e.seq), [1, 2])
    assert.equal(parsed.events[0].type, 'user/message')
    assert.equal(parsed.skippedFrames, 0)
  } finally { t.cleanup() }
})

test('readSessionLog skips a corrupted trailing frame without throwing', () => {
  const t = tempDir()
  try {
    const sdir = path.join(t.dir, 'session-def456')
    mkdirSync(sdir)
    const file = path.join(sdir, 'session.v4.jsonl.zstd')
    const buf = Buffer.concat([
      zstdCompressSync(Buffer.from(line(1, 'user/message', 'still ok') + '\n')),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]),
    ])
    writeFileSync(file, buf)
    const parsed = readSessionLog(file)
    assert.equal(parsed.events.length, 1)
    assert.equal(parsed.events[0].seq, 1)
    assert.ok(parsed.skippedFrames >= 1)
  } finally { t.cleanup() }
})

test('readSessionLog supports plaintext jsonl', () => {
  const t = tempDir()
  try {
    const file = path.join(t.dir, 'session.v4.jsonl')
    writeFileSync(file, line(1, 'user/message', 'plain') + '\n' + line(2, 'tool/result', 'done') + '\n')
    const parsed = readSessionLog(file)
    assert.equal(parsed.events.length, 2)
    assert.equal(parsed.events[1].seq, 2)
  } finally { t.cleanup() }
})

test('readSessionLog returns empty result for missing file', () => {
  const parsed = readSessionLog('/tmp/does-not-exist-exp-mem-xyz/session.v4.jsonl.zstd')
  assert.equal(parsed.events.length, 0)
})
