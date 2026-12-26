import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8')
const json = (p) => JSON.parse(read(p))

test('package name is the unoccupied dsh-experience-memory-plugin', () => {
  assert.equal(json('package.json').name, 'dsh-experience-memory-plugin')
})

test('engines.dsh covers 0.4.0-alpha.1', () => {
  const range = json('package.json').engines?.dsh || ''
  assert.match(range, /0\.4\.0-alpha\.1/)
})

test('exports and files include locale, index, lib and release docs', () => {
  const pkg = json('package.json')
  for (const key of ['./index.js', './lib/*.js', './locale/*.json', './package.json']) {
    assert.ok(pkg.exports?.[key], `missing export ${key}`)
  }
  assert.ok(pkg.files?.includes('locale') || pkg.files?.includes('locale/*.json'), 'missing locale in files')
  for (const f of ['CHANGELOG.md', 'README.md']) {
    assert.ok(pkg.files?.includes(f), `missing files entry ${f}`)
  }
})

test('patch insert name matches package name', () => {
  const patch = read('cordis.patch.yml')
  const name = json('package.json').name
  assert.match(patch, new RegExp(`^\\s*name:\\s*['"]?${name.replaceAll('.', '\\.')}['"]?\\s*$`, 'm'))
})

test('zh and en locale meta have title and description', () => {
  for (const loc of ['zh', 'en']) {
    const meta = json(`locale/${loc}.json`).meta
    assert.ok(meta?.title?.length > 0, `${loc} title missing`)
    assert.ok(meta?.description?.length > 0, `${loc} description missing`)
  }
  assert.ok(json('package.json').description?.length > 0, 'package description missing')
})
