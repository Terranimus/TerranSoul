// The customer pages under docs/ are copies: docs/SOURCE.json names each file with its SHA-256 (LF line endings).
// Fails when a page is edited here instead of at its source, or when agent files come back into this public repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('every customer page is the recorded copy', () => {
  const { appCommit, files } = JSON.parse(readFileSync(join(ROOT, 'docs/SOURCE.json'), 'utf8'))
  assert.match(appCommit, /^[0-9a-f]{40}$/)
  assert.ok(files['index.html'] && files['install/index.html'])
  for (const [name, expected] of Object.entries(files)) {
    const text = readFileSync(join(ROOT, 'docs', name), 'utf8').replace(/\r\n/g, '\n')
    assert.equal(createHash('sha256').update(text).digest('hex'), expected, name)
  }
})

test('no agent files, rules or internal checks', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }).split('\n')
  assert.deepEqual(tracked.filter((f) => /^(\.claude\/|\.cursor\/|\.github\/copilot-instructions\.md$|\.mcp\.json$|\.cursorrules$|rules\/|(CLAUDE|AGENTS)\.md$|scripts\/(memo-preflight|check-))/.test(f)), [])
})
