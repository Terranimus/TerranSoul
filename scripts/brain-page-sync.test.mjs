// BRAIN-PAGE-MIRROR: docs/brain-architecture here is the public copy of TerranSoulApp's docs/brain-architecture.
// The page is checked against the code in TerranSoulApp (scripts/verify/brain-architecture-claims.nodetest.mjs); this
// repository has no code, so the copy here must stay byte-identical to a recorded TerranSoulApp commit, except for the
// one "maintained in step with" paragraph that names the other repository.
//
// docs/brain-architecture/SOURCE.json records that commit and the SHA-256 of every file (index.html normalised: line
// endings to LF and the provenance paragraph blanked). The test fails when:
//   - a page file is edited here without the same change coming from TerranSoulApp (hash no longer matches), or
//   - SOURCE.json is moved to a new TerranSoulApp commit without copying the files, or
//   - the page contradicts itself: two different model-backend counts, a backend list whose length differs from its
//     count, or a "Schema N" changelog entry newer than the schema version the page states.
// With TERRANSOULAPP_DIR set to a TerranSoulApp checkout, the files there must hash the same too (skipped otherwise).
//
// Why it fails on the pre-change tree: SOURCE.json did not exist, and the 24 Nov copy (9 backends, schema 77, 55
// unlisted tools) hashes differently from TerranSoulApp 7cad8358d (12 backends, schema 85, 54 unlisted tools).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const DIR = fileURLToPath(new URL('../docs/brain-architecture/', import.meta.url))
const SOURCE_PATH = join(DIR, 'SOURCE.json')
const PROVENANCE = /<p class="ba-def">This page is maintained in step with [\s\S]*?<\/p>/

export function normalise(name, bytes) {
  if (name !== 'index.html') return bytes
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n')
  assert.match(text, PROVENANCE, `${name}: the "maintained in step with" paragraph is missing`)
  return Buffer.from(text.replace(PROVENANCE, '<p class="ba-def"></p>'), 'utf8')
}

export function sha256(name, bytes) {
  return createHash('sha256').update(normalise(name, bytes)).digest('hex')
}

function readSource() {
  assert.ok(existsSync(SOURCE_PATH), 'docs/brain-architecture/SOURCE.json is missing')
  const source = JSON.parse(readFileSync(SOURCE_PATH, 'utf8'))
  assert.match(source.appCommit ?? '', /^[0-9a-f]{40}$/, 'SOURCE.json appCommit must be a full commit id')
  assert.ok(source.files && Object.keys(source.files).length > 0, 'SOURCE.json lists no files')
  return source
}

test('every brain-architecture file matches the recorded TerranSoulApp commit', () => {
  const source = readSource()
  for (const [name, expected] of Object.entries(source.files)) {
    const path = join(DIR, name)
    assert.ok(existsSync(path), `${name} is listed in SOURCE.json but missing here`)
    assert.equal(sha256(name, readFileSync(path)), expected,
      `${name} differs from TerranSoulApp ${source.appCommit.slice(0, 9)}: copy it from there and update SOURCE.json`)
  }
})

test('the TerranSoulApp checkout in TERRANSOULAPP_DIR has the same files', (t) => {
  const appDir = process.env.TERRANSOULAPP_DIR
  if (!appDir) {
    t.skip('TERRANSOULAPP_DIR not set')
    return
  }
  const source = readSource()
  for (const [name, expected] of Object.entries(source.files)) {
    const path = join(appDir, 'docs', 'brain-architecture', name)
    assert.equal(sha256(name, readFileSync(path)), expected, `${name} in ${appDir} differs from SOURCE.json`)
  }
})

test('the page does not contradict itself on backends and schema version', () => {
  const html = readFileSync(join(DIR, 'index.html'), 'utf8')

  const counts = [...html.matchAll(/\b(\d+) (?:provider )?backends\b/g)].map((m) => Number(m[1]))
  assert.ok(counts.length >= 3, `expected at least 3 backend counts, found ${counts.length}`)
  assert.equal(new Set(counts).size, 1, `backend counts disagree: ${counts.join(', ')}`)

  const lists = [
    ...html.matchAll(/\b(\d+) backends: ([^<]+?)\.(?= )/g), // "12 backends: free API, ... and Terranimus Grid. "
    ...html.matchAll(/\b(\d+) backends \(([^)]+)\)/g), // "12 backends (free API, ..., Terranimus Grid)"
  ]
  assert.ok(lists.length >= 2, 'expected the backend lists in the model-core text and the region card')
  for (const [, n, list] of lists) {
    const names = list.split(/, | and /).map((s) => s.trim()).filter(Boolean)
    assert.equal(names.length, Number(n), `"${n} backends" lists ${names.length}: ${names.join(' | ')}`)
  }

  const stated = html.match(/desktop schema is at version (\d+)/g).map((s) => Number(s.match(/\d+/)[0]))
  const current = stated[0]
  const changelog = [...html.matchAll(/<strong>Schema (\d+),/g)].map((m) => Number(m[1]))
  for (const n of changelog) assert.ok(n <= current, `changelog has schema ${n}, page states ${current}`)
})
