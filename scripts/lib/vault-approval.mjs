// vault-approval: the one way a script accepts a person's approval for a risky step (rules/cloudflare-cost-guard.md rule 1).
//
//   import { spendVaultApproval } from './lib/vault-approval.mjs';
//   await spendVaultApproval({ id: env.SOME_ALLOW_VAR, envName: 'SOME_ALLOW_VAR', service: 'billing', kind: 'billing.synthetic-backfill', target: 'production' });
//
// Why (12-13 Dec 2026, Memo 1800078745): a guard that accepted any typed string ("1", "owner-approved:memo-...") let an agent
// approve itself by exporting the variable in its own shell. The variable now holds only a vault approval id. This helper:
//   1. refuses anything that is not a vault approval id (26 Crockford characters), without asking the vault;
//   2. reads the card back from the vault (GET /api/cli/approvals/service/:id, a pure read since vault #336) and requires:
//      status approved (not inside its undo window), decided by a PERSON's tap (decided_via authenticator; never a standing
//      rule, the Trusted PC, or the web inbox, where a requester can approve its own card), decided_at present and not in the future, not expired, not used yet, and kind (plus service and
//      target, when the caller names them) equal to the step about to run;
//   3. spends it once (POST /api/cli/approvals/service/:id/use). The vault lets only the credential that raised the card read or
//      spend it, and a second use is refused, so one tap allows one run.
// The vault origin is pinned to vault.terranimus.com; a stand-in server named by an environment variable is never asked.
// Canonical copy: AI.Template scripts/lib/vault-approval.mjs (synced to every repo; the offsite-backup skill carries a byte-equal
// copy in assets/lib). Zero dependencies besides scripts/vault-sync.mjs for the person's own sign-in.
// Known limit (vault side): a card the owner's own sign-in raises on the Trusted PC, or one a standing rule covers, is approved at
// once with decided_via "standing_rule" and is refused here. Raise it where no rule decides it, or have the vault pin the kind with
// standing: false (vault src/approvals/serviceKinds.js).

export const VAULT_ORIGIN = 'https://vault.terranimus.com';
export const APPROVAL_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * How a person decides a card (vault src/approvals/service.js decisionMethod). Only a tap on the Authenticator counts: "standing_rule"
 * is no person, and "inbox" is any signed-in web session, which the requester itself (an owner, or an agent driving the owner's
 * signed-in browser) may use to approve its own non-critical card (eligibility, 13 Dec 2026 review of AI.Template #280).
 */
export const PERSON_METHODS = Object.freeze(['authenticator']);

export class ApprovalRefused extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ApprovalRefused';
    this.details = details;
  }
}

/** The command a person or agent runs to raise the card this step needs. */
export function raiseCardHint({ envName, service, kind, target }) {
  const s = service || '<app>';
  const k = kind || '<kind>';
  const t = target || '<what changes>';
  return `raise a card: node scripts/vault-sync.mjs service-card --service ${s} --kind ${k} --target "${t}" --title "<step>" --change "<what will change>" --reason "<why>"; a person approves it with a tap on the Authenticator; then set ${envName}=<card id> (one run per approval)`;
}

const clean = (v) => String(v == null ? '' : v).replace(/[^\x20-\x7e]/g, '').slice(0, 200);

/** The person's own vault sign-in, renewed first the way vault-sync's own commands do (ensureFresh), for the pinned origin only. */
async function defaultToken(env, vaultUrl, { importVaultSync = () => import(new URL('../vault-sync.mjs', import.meta.url).href) } = {}) {
  let vs;
  try {
    vs = await importVaultSync();
  } catch {
    throw new ApprovalRefused('cannot read your vault sign-in: scripts/vault-sync.mjs is missing next to scripts/lib');
  }
  try { await vs.ensureFresh({ env, vaultUrl }); } catch { /* a failed renewal leaves the stored sign-in; the vault answers 401 if it is no good */ }
  const tok = vs.readToken(env);
  if (!tok || typeof tok.access_token !== 'string' || (tok.vault_url && tok.vault_url !== vaultUrl)) throw new ApprovalRefused('not signed in to the vault: run node scripts/vault-sync.mjs login');
  return tok.access_token;
}
export const _defaultTokenForTests = defaultToken;

/** The no-network half: throws ApprovalRefused unless id looks like a vault approval id. Call it before any work starts. */
export function assertApprovalId(id, { envName = 'the approval variable', kind, service, target } = {}) {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!APPROVAL_ID.test(raw)) {
    // Never echo the value: it may be anything an agent typed.
    throw new ApprovalRefused(`${envName} takes only a vault approval id, and this is not one. A typed "1", "yes", a Memo id or "owner-approved:..." is refused: agents never approve their own step. To go ahead, ${raiseCardHint({ envName, service, kind, target })}.`, { reason: 'not_an_approval_id' });
  }
  return raw;
}

async function call(fetchImpl, url, method, token) {
  let res;
  try {
    res = await fetchImpl(url, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) });
  } catch (e) {
    throw new ApprovalRefused(`the vault did not answer (${clean(e && e.message)}): nothing ran`);
  }
  let json = {};
  try { json = await res.json(); } catch { json = {}; }
  return { status: res.status, json: json && typeof json === 'object' ? json : {} };
}

/**
 * Checks and spends one vault approval. Resolves the vault's decision after /use; throws ApprovalRefused otherwise (nothing ran).
 * fetchImpl, getToken, vaultUrl and now are for tests, in code only.
 */
export async function spendVaultApproval({ id, envName = 'the approval variable', kind, service, target, env = process.env, fetchImpl = globalThis.fetch, getToken, vaultUrl = VAULT_ORIGIN, now = Date.now } = {}) {
  if (!kind) throw new ApprovalRefused('spendVaultApproval needs the kind of step it allows');
  const hint = raiseCardHint({ envName, service, kind, target });
  const raw = assertApprovalId(id, { envName, kind, service, target });
  const token = getToken ? await getToken(env) : await defaultToken(env, String(vaultUrl).replace(/\/+$/, ''));
  const base = `${String(vaultUrl).replace(/\/+$/, '')}/api/cli/approvals/service/${raw}`;
  const refuse = (why, extra = {}) => new ApprovalRefused(`${envName}=${raw} refused: ${why}. Nothing ran. To go ahead, ${hint}.`, { id: raw, ...extra });

  const read = await call(fetchImpl, base, 'GET', token);
  if (read.status === 404) throw refuse('no such approval that your vault sign-in raised (only the sign-in that raised a card can use it)', { reason: 'not_found' });
  if (read.status === 401) throw refuse('your vault sign-in is not valid (run node scripts/vault-sync.mjs login)', { reason: 'not_signed_in' });
  if (read.status !== 200) throw refuse(`the vault answered HTTP ${read.status}${read.json.error ? ` (${clean(read.json.error)})` : ''}`, { reason: 'vault_error' });
  const c = read.json;
  const t = now();
  if (c.id && c.id !== raw) throw refuse('the vault answered for another card', { reason: 'id_mismatch' });
  if (c.cooling_down) throw refuse(`the undo window is still open until ${clean(c.cooldown_until)}`, { reason: 'cooling_down' });
  if (c.status !== 'approved') throw refuse(`the card is ${clean(c.status || 'unknown')}, not approved`, { reason: 'not_approved', status: c.status });
  if (c.used_at) throw refuse(`the approval was already used at ${clean(c.used_at)}; one approval allows one run`, { reason: 'already_used' });
  if (c.via === 'standing_rule' || c.standing_rule_id || !PERSON_METHODS.includes(c.decided_via) || !c.decided_by) {
    // On the owner's Trusted PC a card raised with the owner's own sign-in is approved at once by the rule: that is not a tap.
    throw refuse(`a person did not decide it (decided via ${clean(c.decided_via || c.via || 'nothing')}); only a person's tap on the Authenticator counts; a card the Trusted PC or a standing rule approved at once, or one approved in the web inbox (where the requester can approve its own card), does not`, { reason: 'not_a_person' });
  }
  const decided = Date.parse(c.decided_at);
  if (!Number.isFinite(decided) || decided > t + 60e3) throw refuse('the card has no valid decision time', { reason: 'bad_decided_at' });
  const expires = Date.parse(c.expires_at);
  if (!Number.isFinite(expires) || expires <= t) throw refuse(c.expires_at ? `the approval expired at ${clean(c.expires_at)}` : 'the card has no expiry', { reason: 'expired' });
  if (c.kind !== kind) throw refuse(`the card is for "${clean(c.kind)}", not "${kind}"`, { reason: 'kind_mismatch' });
  if (service && c.service !== service) throw refuse(`the card is for the service "${clean(c.service)}", not "${service}"`, { reason: 'service_mismatch' });
  if (target && c.target !== target) throw refuse(`the card is for the target "${clean(c.target)}", not "${target}"`, { reason: 'target_mismatch' });

  const used = await call(fetchImpl, `${base}/use`, 'POST', token);
  if (used.status !== 200 || used.json.status !== 'approved' || !used.json.used_at) {
    throw refuse(`the vault would not spend it (${clean(used.json.message || used.json.error || `HTTP ${used.status}`)})`, { reason: 'use_refused' });
  }
  return used.json;
}
