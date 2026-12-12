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
import { spendVaultApproval, ApprovalRefused } from '../../scripts/lib/vault-approval.mjs'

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
