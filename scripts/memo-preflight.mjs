#!/usr/bin/env node
/**
 * memo-preflight.mjs: Memo is mandatory for development (rules/memo-mandatory-for-development.md; the owner, 21 Nov 2026:
 * "please update AI.Template and all apps that memo must be connected mandatory for development only, not optional").
 *
 * LOCAL MACHINES ONLY BLOCK (the owner, 22 Nov 2026: "change all LLM agent must connect with memo rule to only local machine
 * requiring this, not cloud agents"). A cloud agent (CLAUDE_CODE_REMOTE=true, or CI set, e.g. GitHub Actions) is never
 * stopped: it tries Memo once (no sign-in), prints one note ("cloud agent: Memo optional; continuing ...") and exits 0.
 *
 * DEVELOPMENT ONLY. It runs from this repository's .claude/settings.json hooks and its .mcp.json entry `memo-required`,
 * that is, in Claude Code and other dev agent sessions, cloud routines and scheduled dev tasks. No product code imports
 * it, no build ships it, and a product never needs Memo at runtime.
 *
 *   node scripts/memo-preflight.mjs start    SessionStart hook: check Memo; not connected: sign in automatically; still
 *                                            not connected: stop the session with the reason (never carry on without Memo)
 *   node scripts/memo-preflight.mjs prompt   UserPromptSubmit hook: a fresh good check passes at once; otherwise check
 *                                            again (with the automatic sign-in) and block the prompt while Memo is missing
 *   node scripts/memo-preflight.mjs check    the same check for a person or a script: exit 0 connected, 3 not connected
 *   node scripts/memo-preflight.mjs mcp      the stdio MCP server `memo-required` named in .mcp.json (tool memo_preflight)
 *
 * The check calls Memo's brain_health over https://memo.terranimus.com/mcp with the first credential that works:
 *   1. TERRANIMUS_MEMO_DEV_TOKEN: a scoped, short-lived `dev-agent` key issued through the vault (headless and cloud runs)
 *   2. the same key pulled by vault-sync into .vault/memo-dev.env (MEMO_DEV_AGENT_TOKEN=...) or ~/.terranimus/memo-dev-agent.json
 *   3. this computer's own Memo sign-in, through the installed connector (~/.terranimus/bin/memo-mcp.mjs headers)
 *   4. in a Claude cloud session (CLAUDE_CODE_REMOTE=true): no header, so the environment's network secret for Memo applies
 * A short outage (no answer, 429, 502 to 504) is retried with backoff before it counts. No credential, or one Memo refuses:
 * the automatic sign-in runs (headless: `vault-sync pull --action memo-dev`; at a desktop: the connector's browserless `authorize` (an Authenticator card to the person; no browser),
 * then a wait for it to finish), and the check runs again. Nothing here prints a token.
 *
 * FAIL OPEN (the owner, 23 Nov 2026, Memo 755209: "Make sure this error won't block everyone on coding. Like all hook must be
 * silently errors without blocking and tell agent fixing this in the background"). The hooks never block a prompt or stop a
 * session: a missing Memo, a missing connector or a crash of this script ends in exit 0 plus additionalContext that tells the
 * agent what is missing and how to fix it in the background (rules/hooks-fail-open.md). Only `check` exits 3.
 * Hook runs are short (MEMO_PREFLIGHT_HOOK_DEADLINE_MS, 45 s) and a recent failure is reported again without a new check.
 *
 * Testing: TERRANIMUS_MEMO_ORIGIN (https, or http on localhost), TERRANIMUS_HOME, TERRANIMUS_MEMO_CONNECTOR (a connector
 * path), MEMO_PREFLIGHT_RETRY_MS ("1000,3000,8000"), MEMO_PREFLIGHT_SIGNIN_WAIT_MS, TERRANIMUS_HEADLESS=1|0.
 * No dependencies; Node 18 or later.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const RULE = 'rules/memo-mandatory-for-development.md'
const ORIGIN = (process.env.TERRANIMUS_MEMO_ORIGIN || 'https://memo.terranimus.com').replace(/\/+$/, '')
const AUTHORIZE_RETRY_MS = 30 * 60_000
// A Deny is final for that request (rules/agents-never-ask-a-person-to-run-a-command.md, rule 2): no new card for 24
// hours from the Deny (the connector records kind 'denied'), except by an explicit `authorize --again`.
const DENY_HOLD_MS = 24 * 3600_000
const HOME_DIR = () => process.env.TERRANIMUS_HOME || join(homedir(), '.terranimus')
// One state file per repository: a good check in one repository never lets prompts through in another.
const STATE = () => join(HOME_DIR(), `memo-preflight-${createHash('sha256').update(process.cwd()).digest('hex').slice(0, 16)}.json`)
// One overall deadline, below the hook timeout (300 s in .claude/settings.json), so the script itself always answers
// with a block instead of being killed (a killed hook counts as a non-blocking error and would let the work through).
const DEADLINE_MS = () => Number(process.env.MEMO_PREFLIGHT_DEADLINE_MS ?? 240_000)
// Hooks (start, prompt) get a short deadline and a short sign-in wait: they never hold up the person's work.
const HOOK_DEADLINE_MS = () => Number(process.env.MEMO_PREFLIGHT_HOOK_DEADLINE_MS ?? 45_000)
const HOOK_SIGNIN_WAIT_MS = 10_000
// A failed check is not repeated on every prompt; its guidance is repeated from the state file instead.
const RECHECK_FAILED_MS = 10 * 60_000
let hookRun = false
let deadlineAt = Infinity
const timeLeft = () => deadlineAt - Date.now()
const FRESH_MS = 30 * 60_000
const CALL_TIMEOUT_MS = 15_000
const RETRY_MS = () => (process.env.MEMO_PREFLIGHT_RETRY_MS ?? '1000,3000,8000').split(',').filter(Boolean).map(Number)
const SIGNIN_WAIT_MS = () => {
  const n = Number(process.env.MEMO_PREFLIGHT_SIGNIN_WAIT_MS ?? 180_000)
  return hookRun ? Math.min(n, HOOK_SIGNIN_WAIT_MS) : n
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const originOk = () => /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(ORIGIN)

export function headless(env = process.env) {
  if (env.TERRANIMUS_HEADLESS === '1') return true
  if (env.TERRANIMUS_HEADLESS === '0') return false
  if (env.CLAUDE_CODE_REMOTE === 'true' || env.CI) return true
  return process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME
}

/** A cloud agent: Claude cloud session or CI. Memo is optional there and the preflight never blocks it. */
export function cloudAgent(env = process.env) {
  return env.CLAUDE_CODE_REMOTE === 'true' || Boolean(env.CI)
}

export const cloudNote = (state) => `cloud agent: Memo optional; continuing (${state.memo ? `Memo answered: ${state.source}` : 'Memo did not answer'})`

const connectorPath = () => {
  if (process.env.TERRANIMUS_MEMO_CONNECTOR) return process.env.TERRANIMUS_MEMO_CONNECTOR
  const installed = join(HOME_DIR(), 'bin', 'memo-mcp.mjs')
  if (existsSync(installed)) return installed
  const local = join(process.cwd(), 'scripts', 'memo-mcp.mjs')
  return existsSync(local) ? local : null
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** True when the repository's .gitignore ignores .vault/ (a token file must never be committable). No git spawn. */
function vaultIgnored(cwd) {
  try {
    return readFileSync(join(cwd, '.gitignore'), 'utf8').split(/\r?\n/).some((l) => /^\/?\.vault\/?(\*\*?)?$/.test(l.trim()))
  } catch {
    return false
  }
}

function devTokenFromFiles(cwd = process.cwd()) {
  try {
    if (!vaultIgnored(cwd)) throw new Error('.vault/ is not in .gitignore: the token file is not used')
    const line = readFileSync(join(cwd, '.vault', 'memo-dev.env'), 'utf8').split(/\r?\n/).find((l) => l.startsWith('MEMO_DEV_AGENT_TOKEN='))
    const value = line && line.slice('MEMO_DEV_AGENT_TOKEN='.length).trim().replace(/^"(.*)"$/, '$1')
    if (value) return value
  } catch {}
  const file = readJson(join(HOME_DIR(), 'memo-dev-agent.json'))
  if (file && typeof file.token === 'string' && (!file.expiresAt || Number(file.expiresAt) > Date.now())) return file.token
  return null
}

function computerToken() {
  const connector = connectorPath()
  if (!connector) return null
  const run = spawnSync(process.execPath, [connector, 'headers'], { encoding: 'utf8', timeout: Math.max(1_000, Math.min(12_000, timeLeft())), windowsHide: true })
  try {
    const auth = JSON.parse(run.stdout || 'null')
    const m = auth && /^Bearer (\S+)$/.exec(auth.Authorization || '')
    return m ? m[1] : null
  } catch {
    return null
  }
}

/** The credentials to try, in order: [{source, token}] (token null means "no header": the cloud network secret). */
export function credentials() {
  const list = []
  if (process.env.TERRANIMUS_MEMO_DEV_TOKEN) list.push({ source: 'dev-agent key (environment)', token: process.env.TERRANIMUS_MEMO_DEV_TOKEN })
  const file = devTokenFromFiles()
  if (file) list.push({ source: 'dev-agent key (vault pull)', token: file })
  const computer = computerToken()
  if (computer) list.push({ source: "this computer's Memo sign-in", token: computer })
  if (process.env.CLAUDE_CODE_REMOTE === 'true') list.push({ source: 'cloud environment network secret', token: null })
  return list
}

/** One brain_health call: {ok, status, workspace} or {ok:false, transient, detail}. */
async function healthOnce(token) {
  try {
    const res = await fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_health', arguments: {} } }),
      signal: AbortSignal.timeout(Math.max(1_000, Math.min(CALL_TIMEOUT_MS, timeLeft()))),
    })
    let body = null
    try {
      body = await res.json()
    } catch {}
    if (res.ok && body && body.result && !body.result.isError) {
      let workspace = null
      try {
        const text = (body.result.content || []).find((c) => c && c.type === 'text')
        workspace = text ? JSON.parse(text.text).workspace?.name || null : null
      } catch {}
      return { ok: true, status: res.status, workspace }
    }
    const transient = res.status === 429 || (res.status >= 502 && res.status <= 504)
    return { ok: false, transient, status: res.status, detail: `Memo answered HTTP ${res.status}` }
  } catch (error) {
    const why = error?.cause?.code || (error?.name === 'TimeoutError' ? 'no answer in time' : error?.message || String(error))
    return { ok: false, transient: true, detail: `Memo is unreachable (${why})` }
  }
}

/** brain_health with backoff on a short outage. */
export async function health(token) {
  const delays = RETRY_MS()
  let last
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    last = await healthOnce(token)
    if (last.ok || !last.transient || attempt === delays.length || timeLeft() < delays[attempt] + 2_000) return last
    await sleep(delays[attempt])
  }
  return last
}

async function tryAll(tried) {
  let lastFailure = null
  for (const cred of credentials()) {
    const r = await health(cred.token)
    if (r.ok) return { ok: true, source: cred.source, workspace: r.workspace }
    tried.push(`${cred.source}: ${r.detail}`)
    lastFailure = r
    if (r.transient) break // Memo itself is down: another credential will not help
  }
  return { ok: false, unreachable: Boolean(lastFailure && lastFailure.transient) }
}

/** The automatic sign-in. Returns a line for the report. */
async function autoSignIn(tried) {
  if (headless()) {
    const manifest = readJson(join(process.cwd(), 'vault-sync.json'))
    const client = join(process.cwd(), 'scripts', 'vault-sync.mjs')
    if (existsSync(client) && manifest && JSON.stringify(manifest).includes('memo-dev')) {
      const run = spawnSync(process.execPath, [client, 'pull', '--action', 'memo-dev'], { encoding: 'utf8', timeout: Math.max(1_000, Math.min(180_000, timeLeft() - 30_000)), windowsHide: true })
      tried.push(`vault-sync pull --action memo-dev: exit ${run.status}`)
    } else {
      tried.push('headless: no TERRANIMUS_MEMO_DEV_TOKEN, and this repository has no vault-sync action memo-dev to pull one')
    }
    return
  }
  const connector = connectorPath()
  if (!connector) {
    tried.push('no Memo connector on this computer (run node scripts/setup-machine.mjs in AI.Template)')
    return
  }
  // A computer that holds a sign-in may only need a renewal (headers exits 1 while it runs): give it a few seconds
  // before starting a new authorization.
  if (existsSync(join(HOME_DIR(), 'memo-mcp.json'))) {
    for (let i = 0; i < 4 && timeLeft() > 40_000; i++) {
      await sleep(2_000)
      if (computerToken()) {
        tried.push("this computer's sign-in renewed")
        return
      }
    }
  }
  // A denied authorization is not started again for 24 hours; an expired or failed one for 30 minutes (each start sends
  // a new card). An explicit `authorize --again` overrides both.
  const failed = readJson(join(HOME_DIR(), 'memo-mcp.login-failed.json'))
  if (failed && failed.kind === 'denied' && Date.now() - Number(failed.at) < DENY_HOLD_MS) {
    tried.push(`the person denied the Memo authorization, so nothing more is sent to them today (no new card until ${new Date(Number(failed.at) + DENY_HOLD_MS).toISOString()})`)
    return 'denied'
  }
  if (failed && Date.now() - Number(failed.at) < AUTHORIZE_RETRY_MS) {
    tried.push(`the last Memo authorization did not finish (${failed.reason}); not starting another for 30 minutes (run authorize --again to retry now)`)
    return
  }
  // Browserless (OAuth device grant): Memo pushes an Authenticator card to the person; nothing opens, nothing blocks.
  const started = spawnSync(process.execPath, [connector, 'spawn-authorize'], { timeout: 15_000, windowsHide: true, stdio: 'ignore' })
  if (started.status !== 0) {
    tried.push('the installed Memo connector is older than `authorize` (run node scripts/setup-machine.mjs in AI.Template)')
    return
  }
  tried.push("started this computer's Memo authorization in the background (an Authenticator card goes to the person)")
  const until = Math.min(Date.now() + SIGNIN_WAIT_MS(), deadlineAt - (hookRun ? 5_000 : 30_000))
  while (Date.now() < until) {
    if (computerToken()) return
    await sleep(2_000)
  }
  tried.push(`the authorization was not approved within ${Math.round(SIGNIN_WAIT_MS() / 1000)} s (it keeps waiting in the background for up to 20 minutes)`)
}

/** The whole preflight: {ok, source, workspace} or {ok:false, message}. Writes the state file the prompt hook reads. */
export async function preflight() {
  if (process.env.MEMO_PREFLIGHT_TEST_CRASH === '1') throw new Error('simulated crash') // tests only: the hooks fail open
  deadlineAt = Date.now() + (hookRun ? HOOK_DEADLINE_MS() : DEADLINE_MS())
  const tried = []
  let denied = false
  if (!originOk()) tried.push('TERRANIMUS_MEMO_ORIGIN must be https (or http on localhost)')
  let r = originOk() ? await tryAll(tried) : { ok: false, unreachable: true }
  if (cloudAgent()) {
    // Cloud agents: Memo when reachable, never a block, never a sign-in. Nothing is written to the state file.
    return { ok: true, cloud: true, memo: Boolean(r.ok), source: r.source || null, workspace: r.workspace || null }
  }
  if (!r.ok && !r.unreachable && timeLeft() > (hookRun ? 10_000 : 30_000)) {
    denied = (await autoSignIn(tried)) === 'denied'
    if (timeLeft() > 5_000) r = await tryAll(tried)
    else tried.push('the preflight ran out of time')
  }
  const at = Date.now()
  const state = r.ok ? { ok: true, at, source: r.source, workspace: r.workspace || null } : { ok: false, at, message: blockMessage(tried, r.unreachable, denied) }
  try {
    mkdirSync(HOME_DIR(), { recursive: true })
    writeFileSync(STATE(), `${JSON.stringify({ ...state, cwd: process.cwd() })}\n`, { mode: 0o600 })
  } catch {}
  return state
}

/** What a desktop agent does when Memo is not connected: start the browserless authorization, ask only for the tap. */
const INSTALLED_CONNECTOR = () => join(HOME_DIR(), 'bin', 'memo-mcp.mjs').replace(/\\/g, '/')
export const AUTHORIZE_FIX =
  `Fix it in the background: run node "${INSTALLED_CONNECTOR()}" authorize --no-open (in the background; it never blocks) ` +
  'or call the memo-signin MCP tool memo_sign_in, and ask the person only to approve the Authenticator card Memo sends to ' +
  'their phone (or to open the link it prints). If the connector is missing or older, first run node scripts/setup-machine.mjs ' +
  'in AI.Template (a clone of Terranimus/AI.Template).'

export function blockMessage(tried, unreachable, denied = false) {
  const fix = denied
    ? 'The person said no: do not start another authorization or ask them again today; keep working without Memo.'
    : unreachable
    ? 'Memo did not answer after retries: check https://memo.terranimus.com/health/ready and the network (in a cloud environment, allow memo.terranimus.com); a later prompt checks again.'
    : headless()
      ? 'Give this run a dev-agent key: set the cloud environment network secret for memo.terranimus.com, or add the memo-dev action to vault-sync.json and approve the record in the vault.'
      : AUTHORIZE_FIX
  return [
    `Memo is not connected (${RULE}). This does not block you: keep working on the request and fix this in the background.`,
    ...tried.map((t) => `- ${t}`),
    fix,
    'Until Memo is back, record lessons locally in docs/memo-lessons/<name>.md (symptom first, no personal data); node scripts/memo-learn.mjs --apply sends them once Memo answers.',
  ].join('\n')
}

/** The guidance for a crash of this script itself: fail open, say what broke. */
export function crashMessage(error) {
  return `The Memo preflight hook failed (${error?.message || error}); it does not block you: keep working. Fix it in the background: run node scripts/memo-preflight.mjs check to see the error, and node scripts/setup-machine.mjs in AI.Template if a file or the connector is missing (${RULE}).`
}

export function okText(state) {
  if (state.cloud) return cloudNote(state)
  return `Memo is connected (${state.source}${state.workspace ? `, workspace ${state.workspace}` : ''}). Memo is mandatory for development (${RULE}): brain_search before you design, set up or debug; save lessons as you go.`
}

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('')
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => (data += chunk))
    process.stdin.on('end', () => resolve(data))
    setTimeout(() => resolve(data), 2_000).unref()
  })
}

async function onStart() {
  await readStdin()
  if (cloudAgent()) {
    let state
    try {
      state = await preflight()
    } catch {
      state = { cloud: true, memo: false }
    }
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: cloudNote(state) } })}
`)
    return 0
  }
  const state = await preflight()
  // Never { continue: false }: a missing Memo is guidance for the agent, not a stop (rules/hooks-fail-open.md).
  const out = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: state.ok ? okText(state) : state.message } }
  process.stdout.write(`${JSON.stringify(out)}\n`)
  return 0
}

async function onPrompt() {
  await readStdin()
  if (cloudAgent()) return 0 // the SessionStart note already said whether Memo answered; never block a cloud prompt
  const prev = readJson(STATE())
  if (prev && prev.ok && Date.now() - Number(prev.at) < FRESH_MS) return 0
  // A recent failure: repeat its guidance at once instead of checking (and starting an authorization) on every prompt.
  // A sign-in finished in the background since then (a token is there now): check again at once.
  const recentFailure = prev && !prev.ok && prev.message && Date.now() - Number(prev.at) < RECHECK_FAILED_MS && !process.env.TERRANIMUS_MEMO_DEV_TOKEN && !computerToken()
  const state = recentFailure ? prev : await preflight()
  // Never exit 2: the prompt always goes through; a missing Memo becomes context for the agent (rules/hooks-fail-open.md).
  if (!state.ok) promptContext(state.message)
  return 0
}

function promptContext(text) {
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } })}\n`)
}

async function onCheck() {
  if (cloudAgent()) {
    let state
    try {
      state = await preflight()
    } catch {
      state = { cloud: true, memo: false }
    }
    console.log(cloudNote(state))
    return 0
  }
  const state = await preflight()
  console.log(state.ok ? okText(state) : state.message)
  return state.ok ? 0 : 3
}

const INSTRUCTIONS =
  `Memo, the Terranimus company memory, is mandatory for development in this repository (${RULE}). ` +
  'Call memo_preflight before any work. If it reports that Memo is not connected, keep working and fix it in the background: ' +
  `run node "${INSTALLED_CONNECTOR()}" authorize --no-open in the background` + ' (or call memo_sign_in) and ask the person only to approve the Authenticator card, and record lessons in docs/memo-lessons until Memo is back.'

function serveMcp() {
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
  const rl = createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    let m
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.id === undefined) return // notifications
    if (m.method === 'initialize') {
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'memo-required', version: '1.0.0' }, instructions: INSTRUCTIONS } })
    } else if (m.method === 'ping') {
      send({ jsonrpc: '2.0', id: m.id, result: {} })
    } else if (m.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'memo_preflight', description: 'Checks that Memo is connected and signed in (it is mandatory for development) and signs in automatically when it can.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { title: 'Memo preflight', readOnlyHint: true } }] } })
    } else if (m.method === 'tools/call' && m.params?.name === 'memo_preflight') {
      const state = await preflight()
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: state.ok ? okText(state) : state.message }], ...(state.ok ? {} : { isError: true }) } })
    } else {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } })
    }
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:path')).resolve(process.argv[1])) {
  const mode = process.argv[2]
  const run = { start: onStart, prompt: onPrompt, check: onCheck }[mode]
  if (mode === 'mcp') serveMcp()
  else if (!run) {
    console.error('usage: node scripts/memo-preflight.mjs start | prompt | check | mcp')
    process.exitCode = 2
  } else {
    if (mode !== 'check') hookRun = true
    run().then(
      (code) => (process.exitCode = code),
      (error) => {
        if (cloudAgent()) {
          console.log(cloudNote({ memo: false }))
          process.exitCode = 0
          return
        }
        // A fault in the preflight itself fails open for the hooks: guidance, exit 0. Only `check` reports a failure.
        const message = crashMessage(error)
        if (mode === 'check') {
          console.error(message)
          process.exitCode = 3
          return
        }
        const event = mode === 'start' ? 'SessionStart' : 'UserPromptSubmit'
        process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: message } })}\n`)
        process.exitCode = 0
      },
    )
  }
}
