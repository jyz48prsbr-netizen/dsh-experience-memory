import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decodeZstdFrames(buf) {
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) {
      starts.push(i)
    }
  }
  if (!starts.length) return { text: '', skippedFrames: 0 }
  let text = ''
  let skippedFrames = 0
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k]
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length
    try {
      text += zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
    } catch {
      skippedFrames++
    }
  }
  return { text, skippedFrames }
}

export function readSessionLog(filePath) {
  const dir = path.basename(path.dirname(filePath))
  const sessionId = dir.startsWith('session-') ? dir.slice('session-'.length) : dir
  if (!existsSync(filePath)) return { sessionId, events: [], skippedFrames: 0 }
  const buf = readFileSync(filePath)
  let text = ''
  let skippedFrames = 0
  if (buf.length >= 4 && buf.subarray(0, 4).equals(MAGIC)) {
    ({ text, skippedFrames } = decodeZstdFrames(buf))
  } else {
    text = buf.toString('utf8')
  }
  const events = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const obj = JSON.parse(s)
      if (obj && typeof obj.seq === 'number' && typeof obj.type === 'string') {
        events.push({ seq: obj.seq, type: obj.type, time: obj.time || 0, data: obj.data || {}, sessionId })
      }
    } catch {}
  }
  return { sessionId, events, skippedFrames }
}
