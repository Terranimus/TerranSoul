// The Terminal-Bench proxy exceptions take a vault approval, never a typed value (rules/cloudflare-cost-guard.md rule 1).
//
// FAILS pre-change: both proxies read TB_PROXY_ALLOW_WRITES === '1' and TB_PROXY_ALLOW_PRODUCTION_UPSTREAM === '1', so an agent
// that exported either in its own shell lifted the guard: the spawned proxies below started listening (writes ALL ALLOWED, or
// fronting the production port) instead of exiting 2 with "takes only a vault approval id", and benchmark/lib/tb-proxy-approval.mjs
// did not exist.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { proxyApproval, proxyApprovalPrecheck, proxyApprovalRequested, PROXY_APPROVAL_KINDS, VAULT_SYNC_PATH, isLocalAddress, isLocalHost } from './tb-proxy-approval.mjs'
import { ApprovalRefused } from '../../scripts/lib/vault-approval.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROXIES = {
  '3.0': path.join(HERE, '..', 'terminal-bench-3.0', 'mcp-auth-proxy.mjs'),
  '2.1': path.join(HERE, '..', 'terminal-bench-2.1', 'mcp-auth-proxy.mjs'),
}
const ID = '01JZ7Q4K2M3N5P6R8S9T0V1W2X'
const TYPED = ['1', 'yes', 'owner-approved:memo-1800063897', 'memo-1800063897']

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

/** Starts a proxy with a stub token and the given env; resolves its exit code and output (killed after ms if it keeps running). */
async function runProxy(which, extra, ms = 8000, script = PROXIES[which]) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('TB_') || k.startsWith('TERRANSOUL_MCP_')) delete env[k]
  Object.assign(env, { TB_PROXY_PORT: String(await freePort()), TERRANSOUL_MCP_TOKEN: 'stub-token', ...extra })
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  let killed = false
  const timer = setTimeout(() => { killed = true; child.kill() }, ms)
  const code = await new Promise((resolve) => child.on('exit', (c) => resolve(c)))
  clearTimeout(timer)
  return { code: killed ? 'still running' : code, out }
}

for (const which of Object.keys(PROXIES)) {
  test(`${which} proxy: a typed TB_PROXY_ALLOW_WRITES is refused, the gate stays on`, async () => {
    for (const typed of ['1', 'owner-approved:memo-1800063897']) {
      const r = await runProxy(which, { TB_PROXY_UPSTREAM_PORT: String(await freePort()), TB_PROXY_ALLOW_WRITES: typed })
      assert.equal(r.code, 2, r.out)
      assert.match(r.out, /TB_PROXY_ALLOW_WRITES takes only a vault approval id/)
      assert.match(r.out, /raise a card: node scripts\/vault-sync\.mjs service-card --service terransoul --kind terransoul\.tb_proxy_allow_writes/)
      assert.doesNotMatch(r.out, /write purity gate is OFF|ALL ALLOWED/)
    }
  })

  test(`${which} proxy: a typed TB_PROXY_ALLOW_PRODUCTION_UPSTREAM does not front the production brain`, async () => {
    const r = await runProxy(which, { TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: '1' })
    assert.equal(r.code, 2, r.out)
    assert.match(r.out, /TB_PROXY_ALLOW_PRODUCTION_UPSTREAM takes only a vault approval id/)
    assert.match(r.out, /--kind terransoul\.tb_proxy_production_upstream/)
  })

  test(`${which} proxy: writes with TB_SUBMITTABLE=1 are refused before the vault is asked, whatever the value`, async () => {
    const r = await runProxy(which, { TB_PROXY_UPSTREAM_PORT: String(await freePort()), TB_PROXY_ALLOW_WRITES: ID, TB_SUBMITTABLE: '1' })
    assert.equal(r.code, 2, r.out)
    assert.match(r.out, /REFUSING: TB_PROXY_ALLOW_WRITES with TB_SUBMITTABLE=1/)
    assert.doesNotMatch(r.out, /vault/)
  })
}

test('proxyApproval: unset is no exception; a typed value is refused without spending; a card is spent with its own kind', async () => {
  const calls = []
  const spend = async (a) => { calls.push(a); return { decided_by: 'owner', decided_via: 'authenticator', used_at: 'now' } }
  assert.deepEqual(await proxyApproval('TB_PROXY_ALLOW_WRITES', { env: {}, spend }), { set: false, ok: false })
  assert.deepEqual(await proxyApproval('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: '  ' }, spend }), { set: false, ok: false })
  assert.equal(calls.length, 0)

  for (const typed of TYPED) {
    const a = await proxyApproval('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: typed } })
    assert.equal(a.set, true)
    assert.equal(a.ok, false)
    assert.match(a.message, /takes only a vault approval id/)
  }

  const ok = await proxyApproval('TB_PROXY_ALLOW_PRODUCTION_UPSTREAM', { env: { TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: ID }, spend })
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, ID)
  assert.equal(calls[0].service, 'terransoul')
  assert.equal(calls[0].kind, PROXY_APPROVAL_KINDS.TB_PROXY_ALLOW_PRODUCTION_UPSTREAM)
  assert.notEqual(PROXY_APPROVAL_KINDS.TB_PROXY_ALLOW_PRODUCTION_UPSTREAM, PROXY_APPROVAL_KINDS.TB_PROXY_ALLOW_WRITES)
})

test('proxyApproval: a vault refusal (or a crash while checking) is a refusal, never a pass', async () => {
  const refused = await proxyApproval('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: ID }, spend: async () => { throw new ApprovalRefused('the approval was already used') } })
  assert.deepEqual([refused.ok, refused.message], [false, 'the approval was already used'])
  const crashed = await proxyApproval('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: ID }, spend: async () => { throw new Error('boom') } })
  assert.equal(crashed.ok, false)
  assert.match(crashed.message, /could not be checked \(boom\)\. Nothing ran/)
  assert.equal(proxyApprovalRequested('TB_PROXY_ALLOW_WRITES', { TB_PROXY_ALLOW_WRITES: '0' }), true)
})

// ── A real card, read back and spent through a stand-in vault client, in a scratch copy of the proxies ──────────────────────
//
// The public repo has no scripts/vault-sync.mjs, so these copy the proxies, the two libs and a stub vault-sync.mjs into a temp
// tree. A preloaded fetch stub answers the pinned vault origin itself and writes every request to a marker file, so a test can see whether a
// card was read or spent. FAILS on the first version of this change: it spent TB_PROXY_ALLOW_PRODUCTION_UPSTREAM at the top of
// the proxy, so the refused runs below left "POST .../use" in the marker.
const PROD_ID = '01JZ7Q4K2M3N5P6R8S9T0V1W2X'
const WRITES_ID = '01M85WS0JVZ5DVPH1RQG2V2FRG'
const FETCH_STUB = `import fs from 'node:fs'
const cards = JSON.parse(process.env.STUB_CARDS || '{}')
globalThis.fetch = async (url, init) => {
  fs.appendFileSync(process.env.STUB_VAULT_MARKER, init.method + ' ' + url + '\\n')
  const id = String(url).split('/service/')[1].split('/')[0]
  const now = Date.now()
  const card = { id, status: 'approved', kind: cards[id], service: 'terransoul', decided_by: 'owner', decided_via: 'authenticator',
    decided_at: new Date(now - 60e3).toISOString(), expires_at: new Date(now + 30 * 60e3).toISOString(), used_at: null }
  const body = init.method === 'POST' ? { ...card, used_at: new Date(now).toISOString() } : card
  return { status: cards[id] ? 200 : 404, json: async () => body }
}
`
const STUB = `export async function ensureFresh() {}
export function readToken() { return { access_token: 'stub' } }
`

function scratchTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-proxy-approval-'))
  const repo = path.join(HERE, '..', '..')
  const files = ['benchmark/lib/tb-proxy-approval.mjs', 'scripts/lib/vault-approval.mjs', 'benchmark/terminal-bench-3.0/mcp-auth-proxy.mjs',
    'benchmark/terminal-bench-2.1/mcp-auth-proxy.mjs', 'benchmark/terminal-bench-2.1/verify-verdict-line.mjs', 'benchmark/terminal-bench-2.1/withhold-tagged-rows.mjs']
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.copyFileSync(path.join(repo, f), path.join(root, f))
  }
  fs.writeFileSync(path.join(root, 'scripts', 'vault-sync.mjs'), STUB)
  // Loaded before the proxy (--import), so the helper's default fetch is the stand-in and the real vault is never asked.
  fs.writeFileSync(path.join(root, 'fetch-stub.mjs'), FETCH_STUB)
  return root
}

const tree = scratchTree()
test.after(() => fs.rmSync(tree, { recursive: true, force: true }))

async function runStubbed(which, extra, ms = 8000) {
  const marker = path.join(tree, `marker-${Math.random().toString(36).slice(2)}.txt`)
  const env = {
    STUB_VAULT_MARKER: marker,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(tree, 'fetch-stub.mjs')).href}`,
    STUB_CARDS: JSON.stringify({ [PROD_ID]: PROXY_APPROVAL_KINDS.TB_PROXY_ALLOW_PRODUCTION_UPSTREAM, [WRITES_ID]: PROXY_APPROVAL_KINDS.TB_PROXY_ALLOW_WRITES }),
    ...extra,
  }
  const r = await runProxy(which, env, ms, path.join(tree, 'benchmark', which === '3.0' ? 'terminal-bench-3.0' : 'terminal-bench-2.1', 'mcp-auth-proxy.mjs'))
  const asked = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''
  return { ...r, asked }
}

for (const which of Object.keys(PROXIES)) {
  test(`${which} proxy: a refused run never spends a card (typed writes value, writes with TB_SUBMITTABLE=1)`, async () => {
    const typed = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: PROD_ID, TB_PROXY_ALLOW_WRITES: '1' })
    assert.equal(typed.code, 2, typed.out)
    assert.match(typed.out, /TB_PROXY_ALLOW_WRITES takes only a vault approval id/)
    assert.equal(typed.asked, '', 'the vault was asked on a refused run')
    const submittable = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: PROD_ID, TB_PROXY_ALLOW_WRITES: WRITES_ID, TB_SUBMITTABLE: '1' })
    assert.equal(submittable.code, 2, submittable.out)
    assert.match(submittable.out, /REFUSING: TB_PROXY_ALLOW_WRITES with TB_SUBMITTABLE=1/)
    assert.equal(submittable.asked, '')
  })

  test(`${which} proxy: an approved card is read, spent once, and only then opens its exception`, async () => {
    const prod = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: PROD_ID })
    assert.equal(prod.code, 'still running', prod.out)
    assert.match(prod.out, /TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: approved by owner via authenticator/)
    // Read and checked first (a pure GET), then read again and spent.
    assert.deepEqual(prod.asked.trim().split('\n'), [
      `GET https://vault.terranimus.com/api/cli/approvals/service/${PROD_ID}`,
      `GET https://vault.terranimus.com/api/cli/approvals/service/${PROD_ID}`,
      `POST https://vault.terranimus.com/api/cli/approvals/service/${PROD_ID}/use`,
    ])
    const writes = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: String(await freePort()), TB_PROXY_ALLOW_WRITES: WRITES_ID })
    assert.equal(writes.code, 'still running', writes.out)
    assert.match(writes.out, /write purity gate is OFF/)
    assert.deepEqual(writes.asked.trim().split('\n').map((l) => l.split(' ')[0]), ['GET', 'GET', 'POST'])
    // A card for the other exception does not open this one.
    const wrongKind = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: String(await freePort()), TB_PROXY_ALLOW_WRITES: PROD_ID })
    assert.equal(wrongKind.code, 2, wrongKind.out)
    assert.match(wrongKind.out, /not "terransoul\.tb_proxy_allow_writes"/)
    assert.doesNotMatch(wrongKind.out, /write purity gate is OFF/)
  })

  test(`${which} proxy: one bad card spends neither; a busy port spends nothing`, async () => {
    // A good production card with a writes card of the wrong kind: both are read, neither is spent.
    const mixed = await runStubbed(which, { TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: PROD_ID, TB_PROXY_ALLOW_WRITES: PROD_ID })
    assert.equal(mixed.code, 2, mixed.out)
    assert.match(mixed.out, /No approval was spent/)
    assert.doesNotMatch(mixed.asked, /POST/)
    // A stale proxy already holds the port: refused before the vault is asked.
    const busy = net.createServer()
    await new Promise((r) => busy.listen(0, '0.0.0.0', r))
    try {
      const r = await runStubbed(which, { TB_PROXY_PORT: String(busy.address().port), TB_PROXY_UPSTREAM_PORT: '7423', TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: PROD_ID })
      assert.equal(r.code, 2, r.out)
      assert.match(r.out, /cannot listen on .*no approval was spent/)
      assert.equal(r.asked, '')
    } finally {
      busy.close()
    }
  })

  test(`${which} proxy: the production port is guarded under any loopback name and a moved TB_PRODUCTION_BRAIN_PORT`, async () => {
    for (const extra of [{ TB_PROXY_UPSTREAM_HOST: '127.0.0.2' }, { TB_PROXY_UPSTREAM_HOST: '[::1]' }, { TB_PROXY_UPSTREAM_HOST: 'localhost.' }, { TB_PROXY_UPSTREAM_HOST: '0.0.0.0' }, { TB_PROXY_UPSTREAM_HOST: '0:0:0:0:0:ffff:7f00:1' }, { TB_PROXY_UPSTREAM_HOST: os.hostname() }, { TB_PRODUCTION_BRAIN_PORT: '1' }]) {
      const r = await runProxy(which, { TB_PROXY_UPSTREAM_PORT: '7423', ...extra })
      assert.equal(r.code, 2, JSON.stringify(extra) + r.out)
      assert.match(r.out, /REFUSING: upstream is the PRODUCTION brain/)
    }
  })
}

test('this checkout has no vault client, so a card-shaped value is refused up front, not silently ignored', async (t) => {
  if (fs.existsSync(VAULT_SYNC_PATH)) return t.skip('scripts/vault-sync.mjs is present here')
  assert.match(proxyApprovalPrecheck('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: ID } }), /no scripts\/vault-sync\.mjs/)
  assert.equal(proxyApprovalPrecheck('TB_PROXY_ALLOW_WRITES', { env: { TB_PROXY_ALLOW_WRITES: ID }, vaultSyncExists: () => true }), null)
  assert.equal(proxyApprovalPrecheck('TB_PROXY_ALLOW_WRITES', { env: {} }), null)
})

test('isLocalAddress / isLocalHost: every name for this machine, resolved; a failed lookup fails closed', async () => {
  for (const a of ['127.0.0.1', '127.9.8.7', '0.0.0.0', '::1', '[::1]', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '[0:0:0:0:0:FFFF:7F00:1]', '::127.0.0.1', '::ffff:0:127.0.0.1', '0:0:0:0:0:0:0:0']) assert.ok(isLocalAddress(a), a)
  for (const a of ['10.0.0.1', '192.168.1.5', '::2', '2001:db8::1', '::ffff:10.0.0.1', 'example.com']) assert.ok(!isLocalAddress(a), a)
  const lookup = (map) => async (h) => { if (!(h in map)) throw new Error('ENOTFOUND'); return map[h].map((address) => ({ address })) }
  assert.equal(await isLocalHost('127.1', { lookup: lookup({ '127.1': ['127.0.0.1'] }) }), true)
  assert.equal(await isLocalHost('alias', { lookup: lookup({ alias: ['10.0.0.9', '::1'] }) }), true)
  assert.equal(await isLocalHost('remote', { lookup: lookup({ remote: ['10.0.0.9'] }) }), false)
  assert.equal(await isLocalHost('nowhere', { lookup: lookup({}) }), true)
  assert.equal(await isLocalHost('localhost.', { lookup: lookup({}) }), true)
  // This machine's own LAN address, written or behind its host name, is this machine too.
  const own = () => new Set(['192.168.1.20'])
  assert.equal(await isLocalHost('192.168.1.20', { lookup: lookup({ '192.168.1.20': ['192.168.1.20'] }), own }), true)
  assert.equal(await isLocalHost('::ffff:192.168.1.20', { lookup: lookup({ '::ffff:192.168.1.20': ['::ffff:192.168.1.20'] }), own }), true)
  assert.equal(await isLocalHost('::ffff:c0a8:114', { lookup: lookup({ '::ffff:c0a8:114': ['::ffff:c0a8:114'] }), own }), true)
  const own6 = () => new Set(['2001:db8::5'])
  assert.equal(await isLocalHost('2001:db8:0:0:0:0:0:5', { lookup: lookup({ '2001:db8:0:0:0:0:0:5': ['2001:db8:0:0:0:0:0:5'] }), own: own6 }), true)
  assert.equal(await isLocalHost('192.168.1.21', { lookup: lookup({ '192.168.1.21': ['192.168.1.21'] }), own }), false)
  assert.equal(await isLocalHost('my-pc', { lookup: lookup({ 'my-pc': ['192.168.1.20'] }), own }), true)
  assert.equal(await isLocalHost('remote', { lookup: lookup({ remote: ['10.0.0.9'] }), own }), false)
})
