// Tests for scripts/memo-preflight.mjs (rules/memo-mandatory-for-development.md): the hook blocks when Memo is
// unreachable, signs in automatically when it can, and passes when Memo is connected. A fake Memo on localhost only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./memo-preflight.mjs', import.meta.url))
const GOOD = 'good-token'
let server
let origin
let calls = []

before(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      calls.push({ auth: req.headers.authorization || null, body })
      if (req.headers.authorization !== `Bearer ${GOOD}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        return res.end('{"error":"unauthorized"}')
      }
      const id = JSON.parse(body).id
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ workspace: { name: 'Terranimus' } }) }] } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

function fakeConnector(dir, { signedIn, signInWorks }) {
  // headers prints the token once the "sign-in" file exists; spawn-authorize creates it (a sign-in that works).
  const flag = join(dir, 'signed-in')
  if (signedIn) writeFileSync(flag, '1')
  const file = join(dir, 'connector.mjs')
  writeFileSync(
    file,
    `import { existsSync, writeFileSync } from 'node:fs'
const cmd = process.argv[2]
if (cmd === 'headers') { if (existsSync(${JSON.stringify(flag)})) process.stdout.write(JSON.stringify({ Authorization: 'Bearer ${GOOD}' })); else process.exitCode = 1 }
else if (cmd === 'spawn-authorize') { ${signInWorks ? `writeFileSync(${JSON.stringify(flag)}, '1')` : ''} }
`,
  )
  return file
}

function run(mode, env, input = '{}') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, mode], { env: { PATH: process.env.PATH, ...env }, cwd: env.CWD || tmpdir() })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('close', (code) => resolve({ code, stdout, stderr, json: (() => { try { return JSON.parse(stdout.trim().split('\n').pop()) } catch { return null } })() }))
    child.stdin.end(input)
  })
}

function assertOpen(r, event = 'SessionStart') {
  assert.equal(r.code, 0, 'a hook never blocks: exit 0')
  assert.ok(r.json, `hook output is JSON: ${r.stdout}`)
  assert.notEqual(r.json.continue, false, 'never continue:false')
  assert.equal(r.json.hookSpecificOutput.hookEventName, event)
  assert.match(r.json.hookSpecificOutput.additionalContext, /does not block you/)
}

const baseEnv = (home, extra = {}) => ({ TERRANIMUS_HOME: home, TERRANIMUS_MEMO_ORIGIN: origin, MEMO_PREFLIGHT_RETRY_MS: '10,10', MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '3000', TERRANIMUS_HEADLESS: '0', ...extra })

test('passes when Memo is connected (SessionStart gives context, no stop)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: true }) })
  const r = await run('start', env)
  assert.equal(r.code, 0)
  assert.notEqual(r.json.continue, false)
  assert.match(r.json.hookSpecificOutput.additionalContext, /Memo is connected .*workspace Terranimus/)
  const p = await run('prompt', env)
  assert.equal(p.stdout.trim(), '', 'a fresh good check lets the prompt through silently')
  assert.equal((await run('check', env)).code, 0)
  rmSync(home, { recursive: true, force: true })
})

test('fails open when Memo is unreachable, after retrying: exit 0 with guidance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_ORIGIN: 'http://127.0.0.1:9', TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: true }) })
  const r = await run('start', env)
  assertOpen(r)
  assert.match(r.json.hookSpecificOutput.additionalContext, /^Memo is not connected .*does not block you/)
  assert.match(r.json.hookSpecificOutput.additionalContext, /unreachable/)
  assert.match(r.json.hookSpecificOutput.additionalContext, /keep working/)
  const p = await run('prompt', env)
  assertOpen(p, 'UserPromptSubmit')
  assert.match(p.json.hookSpecificOutput.additionalContext, /^Memo is not connected/)
  assert.equal((await run('check', env)).code, 3)
  rmSync(home, { recursive: true, force: true })
})

test('signs in automatically when it can, then passes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: true }) })
  const r = await run('start', env)
  assert.notEqual(r.json.continue, false, r.stdout)
  assert.match(r.json.hookSpecificOutput.additionalContext, /this computer's Memo sign-in/)
  rmSync(home, { recursive: true, force: true })
})

test('fails open when the automatic sign-in does not finish', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: false }), MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '500' })
  const r = await run('start', env)
  assertOpen(r)
  assert.match(r.json.hookSpecificOutput.additionalContext, /started this computer's Memo authorization in the background/)
  assert.match(r.json.hookSpecificOutput.additionalContext, /ask the person only to approve the Authenticator card/)
  rmSync(home, { recursive: true, force: true })
})

test('a declined or failed authorization is not started again (no new card) for 30 minutes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  writeFileSync(join(home, 'memo-mcp.login-failed.json'), JSON.stringify({ at: Date.now(), reason: 'the person declined the authorization' }))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: true }), MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '500' })
  const r = await run('start', env)
  assertOpen(r)
  const text = r.json.hookSpecificOutput.additionalContext
  assert.match(text, /not starting another for 30 minutes/)
  assert.match(text, /authorize --no-open/)
  assert.doesNotMatch(text, /started this computer's Memo authorization/)
  rmSync(home, { recursive: true, force: true })
})

test('a Deny is final for the day: no new card for 24 hours, and no one is asked to run anything', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  writeFileSync(join(home, 'memo-mcp.login-failed.json'), JSON.stringify({ at: Date.now() - 3 * 3600_000, reason: 'the person declined the authorization', kind: 'denied' }))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: true }), MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '500' })
  const r = await run('start', env)
  assertOpen(r)
  const text = r.json.hookSpecificOutput.additionalContext
  assert.match(text, /the person denied the Memo authorization, so nothing more is sent to them today/)
  assert.match(text, /do not start another authorization or ask them again today/)
  assert.doesNotMatch(text, /authorize --no-open/)
  assert.doesNotMatch(text, /started this computer's Memo authorization/)
  rmSync(home, { recursive: true, force: true })
})

test('headless: a dev-agent key in the environment passes; a refused key blocks with the vault fix', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const ok = await run('check', baseEnv(home, { TERRANIMUS_HEADLESS: '1', TERRANIMUS_MEMO_DEV_TOKEN: GOOD, TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assert.equal(ok.code, 0)
  assert.match(ok.stdout, /dev-agent key \(environment\)/)
  const bad = await run('start', baseEnv(home, { TERRANIMUS_HEADLESS: '1', TERRANIMUS_MEMO_DEV_TOKEN: 'revoked', TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assertOpen(bad)
  assert.match(bad.json.hookSpecificOutput.additionalContext, /HTTP 401/)
  assert.match(bad.json.hookSpecificOutput.additionalContext, /memo-dev/)
  rmSync(home, { recursive: true, force: true })
})

test('headless: a key pulled by vault-sync into .vault/memo-dev.env is used', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const repo = mkdtempSync(join(tmpdir(), 'mp-repo-'))
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(repo, '.vault'))
  writeFileSync(join(repo, '.vault', 'memo-dev.env'), `MEMO_DEV_AGENT_TOKEN=${GOOD}\n`)
  const refused = await run('check', baseEnv(home, { TERRANIMUS_HEADLESS: '1', CWD: repo, TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assert.equal(refused.code, 3, 'a token file that git would commit is not used')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.vault/\n')
  const r = await run('check', baseEnv(home, { TERRANIMUS_HEADLESS: '1', CWD: repo, TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assert.equal(r.code, 0)
  assert.match(r.stdout, /vault pull/)
  rmSync(home, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
})

test('the memo-required MCP server answers initialize, tools/list and memo_preflight', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: true }) })
  const child = spawn(process.execPath, [SCRIPT, 'mcp'], { env: { PATH: process.env.PATH, ...env } })
  const lines = []
  child.stdout.on('data', (c) => lines.push(...String(c).trim().split('\n')))
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`)
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memo_preflight', arguments: {} } })
  const deadline = Date.now() + 10_000
  while (lines.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  child.kill()
  const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]))
  assert.match(byId[1].result.instructions, /mandatory for development/)
  assert.equal(byId[2].result.tools[0].name, 'memo_preflight')
  assert.match(byId[3].result.content[0].text, /Memo is connected/)
  rmSync(home, { recursive: true, force: true })
})

test('a token never reaches stdout, stderr or the state file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: true }) })
  const outs = [await run('start', env), await run('check', env)]
  for (const r of outs) assert.ok(!(r.stdout + r.stderr).includes(GOOD))
  const { readdirSync, readFileSync } = await import('node:fs')
  for (const f of readdirSync(home).filter((n) => n.startsWith('memo-preflight-'))) assert.ok(!readFileSync(join(home, f), 'utf8').includes(GOOD))
  const bad = await run('start', baseEnv(home, { TERRANIMUS_HEADLESS: '1', TERRANIMUS_MEMO_DEV_TOKEN: 'secret-revoked-xyz', TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assert.ok(!(bad.stdout + bad.stderr).includes('secret-revoked-xyz'))
  rmSync(home, { recursive: true, force: true })
})

test('an invalid origin fails open with guidance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_ORIGIN: 'http://memo.example.com' })
  const r = await run('start', env)
  assert.equal(r.code, 0)
  assertOpen(r)
  assertOpen(await run('prompt', env), 'UserPromptSubmit')
  rmSync(home, { recursive: true, force: true })
})

test('the hook deadline ends a sign-in wait well before the hook timeout', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: false }), MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '600000', MEMO_PREFLIGHT_HOOK_DEADLINE_MS: '15000' })
  const t = Date.now()
  const r = await run('start', env)
  assert.ok(Date.now() - t < 20_000, `took ${Date.now() - t} ms`)
  assertOpen(r)
  rmSync(home, { recursive: true, force: true })
})

test('a Claude cloud session tries the network secret (no header) and a good check in one repository does not pass another', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  calls = []
  const cloud = await run('check', baseEnv(home, { CLAUDE_CODE_REMOTE: 'true', TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') }))
  assert.equal(cloud.code, 0, 'a cloud agent is never blocked')
  assert.match(cloud.stdout, /cloud agent: Memo optional; continuing \(Memo did not answer\)/)
  assert.ok(calls.some((c) => c.auth === null), 'one call went out with no Authorization header')
  const repoA = mkdtempSync(join(tmpdir(), 'mp-a-'))
  const repoB = mkdtempSync(join(tmpdir(), 'mp-b-'))
  const ok = baseEnv(home, { CWD: repoA, TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: true }) })
  assert.equal((await run('prompt', ok)).code, 0)
  const other = baseEnv(home, { CWD: repoB, TERRANIMUS_MEMO_ORIGIN: 'http://127.0.0.1:9', TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') })
  assertOpen(await run('prompt', other), 'UserPromptSubmit')
  for (const d of [home, repoA, repoB]) rmSync(d, { recursive: true, force: true })
})

test('cloud agents (CLAUDE_CODE_REMOTE or CI) are never blocked: 401 and ENOTFOUND both exit 0 with one note', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const none = join(home, 'none.mjs')
  for (const extra of [{ CLAUDE_CODE_REMOTE: 'true' }, { CI: 'true' }]) {
    for (const o of [origin, 'https://memo.invalid']) {
      const env = baseEnv(home, { ...extra, TERRANIMUS_MEMO_ORIGIN: o, TERRANIMUS_MEMO_DEV_TOKEN: 'revoked', TERRANIMUS_MEMO_CONNECTOR: none })
      const s = await run('start', env)
      assert.equal(s.code, 0)
      assert.notEqual(s.json.continue, false)
      assert.match(s.json.hookSpecificOutput.additionalContext, /^cloud agent: Memo optional; continuing \(Memo did not answer\)$/)
      assert.doesNotMatch(s.stdout + s.stderr, /revoked/)
      const p = await run('prompt', env)
      assert.equal(p.code, 0)
      assert.equal(p.stderr, '')
      const c = await run('check', env)
      assert.equal(c.code, 0)
    }
  }
  const good = await run('check', baseEnv(home, { CI: 'true', TERRANIMUS_MEMO_DEV_TOKEN: GOOD, TERRANIMUS_MEMO_CONNECTOR: none }))
  assert.equal(good.code, 0)
  assert.match(good.stdout, /cloud agent: Memo optional; continuing \(Memo answered: dev-agent key \(environment\)\)/)
  assert.doesNotMatch(good.stdout, new RegExp(GOOD))
  rmSync(home, { recursive: true, force: true })
})

test('a local headless agent without a key is told the fix, not blocked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_HEADLESS: '1', TERRANIMUS_MEMO_CONNECTOR: join(home, 'none.mjs') })
  const s = await run('start', env)
  assertOpen(s)
  assert.match(s.json.hookSpecificOutput.additionalContext, /^Memo is not connected .*does not block you/)
  assertOpen(await run('prompt', env), 'UserPromptSubmit')
  assert.equal((await run('check', env)).code, 3)
  rmSync(home, { recursive: true, force: true })
})

test('no Memo connector on this computer (the colleague case): every hook exits 0 with the self-heal steps', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const cwd = mkdtempSync(join(tmpdir(), 'mp-repo-'))
  const env = baseEnv(home, { CWD: cwd, TERRANIMUS_MEMO_CONNECTOR: '' , HOME: home, USERPROFILE: home })
  const s = await run('start', env)
  assertOpen(s)
  const text = s.json.hookSpecificOutput.additionalContext
  assert.match(text, /no Memo connector on this computer/)
  assert.match(text, /setup-machine\.mjs/)
  assert.match(text, /memo_sign_in/)
  assert.match(text, /ask the person only to approve the Authenticator card/)
  assert.match(text, /memo-mcp\.mjs" authorize --no-open/)
  assert.doesNotMatch(text, /\bSTOP\b|do no work/)
  assert.match(text, /docs\/memo-lessons/)
  const t = Date.now()
  const p = await run('prompt', env)
  assertOpen(p, 'UserPromptSubmit')
  assert.ok(Date.now() - t < 5_000, 'a recent failure is repeated at once, not re-checked on every prompt')
  assert.equal((await run('check', env)).code, 3, 'check (for a person or a script) still reports the failure')
  for (const d of [home, cwd]) rmSync(d, { recursive: true, force: true })
})

test('a cached failure is dropped as soon as the background sign-in has finished', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { TERRANIMUS_MEMO_CONNECTOR: fakeConnector(home, { signedIn: false, signInWorks: false }), MEMO_PREFLIGHT_SIGNIN_WAIT_MS: '300' })
  assertOpen(await run('start', env))
  writeFileSync(join(home, 'signed-in'), '1')
  const p = await run('prompt', env)
  assert.equal(p.code, 0)
  assert.equal(p.stdout.trim(), '', 'Memo is connected now: no stale guidance')
  rmSync(home, { recursive: true, force: true })
})

test('a crash of the preflight itself fails open with guidance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mp-'))
  const env = baseEnv(home, { MEMO_PREFLIGHT_TEST_CRASH: '1' })
  assertOpen(await run('start', env))
  const p = await run('prompt', env)
  assertOpen(p, 'UserPromptSubmit')
  assert.match(p.json.hookSpecificOutput.additionalContext, /preflight hook failed \(simulated crash\)/)
  assert.equal((await run('check', env)).code, 3)
  rmSync(home, { recursive: true, force: true })
})
