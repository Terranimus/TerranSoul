// The two deliberate exceptions of the Terminal-Bench MCP auth proxy (2.1 and 3.0) take a vault approval, not a typed "1".
//
//   TB_PROXY_ALLOW_WRITES               lifts the read-only gate: the bench run may write to the brain it is measured against.
//   TB_PROXY_ALLOW_PRODUCTION_UPSTREAM  lets the proxy front the PRODUCTION brain port instead of the isolated bench brain.
//
// Why (12-13 Dec 2026, Memo 1800078745; rules/cloudflare-cost-guard.md rule 1): a guard that accepts any string lets an agent
// approve itself by exporting the variable in its own shell. Each variable now holds only a vault approval id. The shared helper
// scripts/lib/vault-approval.mjs (a byte-equal copy of AI.Template's) refuses anything else without asking the vault, reads the
// card back (approved, decided by a person, not expired, kind equal to the exception), and spends it once. A second run on the
// same id is refused: one tap allows one proxy start.
//
// Raise the card with the vault sign-in you will run the proxy with (only the sign-in that raised a card can read or spend it):
//   node scripts/vault-sync.mjs service-card --service terransoul --kind terransoul.tb_proxy_allow_writes --target "bench brain" ...
// then start the proxy with TB_PROXY_ALLOW_WRITES=<card id>.
import fs from 'node:fs'
import net from 'node:net'
import dns from 'node:dns'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { spendVaultApproval, assertApprovalId, ApprovalRefused } from '../../scripts/lib/vault-approval.mjs'

/** The vault client the helper reads the person's sign-in with. The public TerranSoul repo does not ship it. */
export const VAULT_SYNC_PATH = fileURLToPath(new URL('../../scripts/vault-sync.mjs', import.meta.url))

export const PROXY_APPROVAL_SERVICE = 'terransoul'

/** One card kind per variable, so a card for one exception never opens the other. */
export const PROXY_APPROVAL_KINDS = Object.freeze({
  TB_PROXY_ALLOW_WRITES: 'terransoul.tb_proxy_allow_writes',
  TB_PROXY_ALLOW_PRODUCTION_UPSTREAM: 'terransoul.tb_proxy_production_upstream',
})

/** True when the variable is set at all: any value asks for the exception, and only a vault card grants it. */
export function proxyApprovalRequested(envName, env = process.env) {
  const v = env[envName]
  return typeof v === 'string' && v.trim() !== ''
}

/**
 * The no-network half, for the start of the proxy: null when the variable is unset or looks like a card id this checkout can
 * read back, else the refusal message. A typed value ("1", a Memo id, free text) is refused here, before any work.
 * vaultSyncExists is for tests only.
 */
export function proxyApprovalPrecheck(envName, { env = process.env, vaultSyncExists = () => fs.existsSync(VAULT_SYNC_PATH) } = {}) {
  const kind = PROXY_APPROVAL_KINDS[envName]
  if (!kind) throw new Error(`no approval kind for ${envName}`)
  if (!proxyApprovalRequested(envName, env)) return null
  try {
    assertApprovalId(env[envName], { envName, service: PROXY_APPROVAL_SERVICE, kind })
  } catch (e) {
    return e.message
  }
  if (!vaultSyncExists()) {
    return `${envName} is set, but this checkout has no scripts/vault-sync.mjs (the vault client is not in the public TerranSoul repo), so no approval can be read back here and the exception stays off. Run the proxy from the private TerranSoulApp checkout, or unset ${envName}. Nothing ran.`
  }
  return null
}

/** For the proxies: exits 2 with the refusal when proxyApprovalPrecheck refuses; asks nothing of the vault. */
export function proxyApprovalPrecheckOrExit(envName, opts = {}) {
  const why = proxyApprovalPrecheck(envName, opts)
  if (why) {
    console.error(`[tb-proxy] REFUSING: ${why}`)
    process.exit(2)
  }
}

/**
 * Checks and spends the vault approval named by envName.
 * Resolves {set: false} when the variable is unset (the guard stays on), {set: true, ok: true, card} when a person approved this
 * exception (the card is now spent), or {set: true, ok: false, message} when it is refused (nothing may run).
 * spend is for tests only.
 */
export async function proxyApproval(envName, { env = process.env, spend = spendVaultApproval } = {}) {
  const kind = PROXY_APPROVAL_KINDS[envName]
  if (!kind) throw new Error(`no approval kind for ${envName}`)
  if (!proxyApprovalRequested(envName, env)) return { set: false, ok: false }
  try {
    const card = await spend({ id: env[envName], envName, service: PROXY_APPROVAL_SERVICE, kind, env })
    return { set: true, ok: true, card }
  } catch (e) {
    const message = e instanceof ApprovalRefused ? e.message : `${envName}: the approval could not be checked (${e && e.message}). Nothing ran.`
    return { set: true, ok: false, message }
  }
}

/** For the proxies: resolves true when approved, false when unset, and exits 2 with the refusal when refused. */
export async function proxyApprovalOrExit(envName, opts = {}) {
  const a = await proxyApproval(envName, opts)
  if (a.set && !a.ok) {
    console.error(`[tb-proxy] REFUSING: ${a.message}`)
    process.exit(2)
  }
  if (a.ok) {
    console.error(`[tb-proxy] ${envName}: approved by ${a.card.decided_by || 'a person'} via ${a.card.decided_via}, spent at ${a.card.used_at} (one run)`)
  }
  return a.ok
}

/**
 * One spelling per address: brackets and zone dropped, IPv6 in its short standard form, and an IPv4-mapped address (any
 * spelling: ::ffff:127.0.0.1, ::ffff:7f00:1, 0:0:0:0:0:ffff:7f00:1) as plain IPv4. Anything else comes back lower-cased.
 */
export function canonicalAddress(a) {
  let s = String(a).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  if (!net.isIPv6(s)) return s
  try {
    s = new URL(`http://[${s}]/`).hostname.slice(1, -1)
  } catch {
    return s
  }
  const m = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (m) {
    const hi = parseInt(m[1], 16)
    const lo = parseInt(m[2], 16)
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
  }
  return s
}

/** An address that reaches this machine: 127.0.0.0/8, ::1, an IPv4-mapped or -compatible loopback, or 0.0.0.0 / ::. */
export function isLocalAddress(a) {
  const s = canonicalAddress(a)
  if (net.isIPv4(s)) return s.startsWith('127.') || s === '0.0.0.0'
  if (!net.isIPv6(s)) return false
  // ::, ::1, the deprecated IPv4-compatible ::127.x.y.z and the SIIT ::ffff:0:127.x.y.z forms.
  return s === '::' || s === '::1' || /^::(ffff:0:)?7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(s)
}

/** Every address this machine's own network interfaces carry (its LAN IPs too). */
function ownAddresses() {
  const out = new Set()
  let ifaces = {}
  try {
    ifaces = os.networkInterfaces()
  } catch {
    // Some sandboxes refuse this call. Loopback names are still caught by isLocalAddress; a normal bench run must still start.
  }
  for (const list of Object.values(ifaces)) for (const i of list || []) out.add(canonicalAddress(i.address))
  return out
}

/**
 * True when the upstream host is this machine: a loopback or unspecified address, or one of this machine's own interface
 * addresses (its LAN IP), checked as written and then resolved (every address the resolver gives, so "localhost.", "127.1", the
 * machine's own host name or a hosts-file alias count too). A failed lookup counts as this machine: the guard fails closed.
 * lookup and own are for tests only.
 */
export async function isLocalHost(host, { lookup = dns.promises.lookup, own = ownAddresses } = {}) {
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '')
  const mine = own()
  const local = (a) => isLocalAddress(a) || mine.has(canonicalAddress(a))
  if (h === 'localhost' || h === 'localhost.' || local(h)) return true
  try {
    const addrs = await lookup(h, { all: true, verbatim: true })
    return addrs.length === 0 || addrs.some((x) => local(x.address))
  } catch {
    return true
  }
}

/** Checks a card with every vault test (a pure GET read) but answers /use itself, so nothing is spent. */
function checkOnly(args) {
  const realFetch = globalThis.fetch
  const fetchImpl = async (url, init) =>
    init && init.method === 'POST'
      ? { status: 200, json: async () => ({ status: 'approved', used_at: '(checked, not spent)' }) }
      : realFetch(url, init)
  return spendVaultApproval({ ...args, fetchImpl })
}

/** Exits 2 when something already listens on the port, so a stale proxy never costs a person's tap. */
export async function listenPortFreeOrExit(port, host = '0.0.0.0') {
  const err = await new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', resolve)
    s.listen(port, host, () => s.close(() => resolve(null)))
  })
  if (err) {
    console.error(`[tb-proxy] REFUSING: cannot listen on ${host}:${port} (${err.code || err.message}); no approval was spent. Stop the old proxy first.`)
    process.exit(2)
  }
}

/**
 * For the proxies, at the very end: every named card is first checked (read only), and only when all of them pass is each spent.
 * A card that fails stops the run before any card is used. Resolves the names that were approved and spent.
 * spend and check are for tests only.
 */
export async function spendProxyApprovalsOrExit(envNames, { env = process.env, spend = spendVaultApproval, check = checkOnly } = {}) {
  for (const envName of envNames) {
    const a = await proxyApproval(envName, { env, spend: check })
    if (a.set && !a.ok) {
      console.error(`[tb-proxy] REFUSING: ${a.message}${envNames.length > 1 ? ' No approval was spent.' : ''}`)
      process.exit(2)
    }
  }
  const approved = []
  for (const envName of envNames) if (await proxyApprovalOrExit(envName, { env, spend })) approved.push(envName)
  return approved
}
