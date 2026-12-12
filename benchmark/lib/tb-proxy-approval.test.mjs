// The Terminal-Bench proxy exceptions take a vault approval, never a typed value (rules/cloudflare-cost-guard.md rule 1).
//
// FAILS pre-change: both proxies read TB_PROXY_ALLOW_WRITES === '1' and TB_PROXY_ALLOW_PRODUCTION_UPSTREAM === '1', so an agent
// that exported either in its own shell lifted the guard: the spawned proxies below started listening (writes ALL ALLOWED, or
// fronting the production port) instead of exiting 2 with "takes only a vault approval id", and benchmark/lib/tb-proxy-approval.mjs
// did not exist.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { proxyApproval, proxyApprovalRequested, PROXY_APPROVAL_KINDS } from './tb-proxy-approval.mjs'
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
async function runProxy(which, extra, ms = 8000) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('TB_') || k.startsWith('TERRANSOUL_MCP_')) delete env[k]
  Object.assign(env, { TB_PROXY_PORT: String(await freePort()), TERRANSOUL_MCP_TOKEN: 'stub-token', ...extra })
  const child = spawn(process.execPath, [PROXIES[which]], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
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
