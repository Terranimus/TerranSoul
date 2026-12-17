// verify-delegated.ts: verify a Terranimus delegated-agent token at a resource server (copied from AI.Template
// .claude/skills/act-on-behalf; do not edit a copy, change AI.Template and sync). Design: Identity
// docs/design/delegated-agent.md sections 6 and 9 (RFC 8693 act, RFC 9449 DPoP, RFC 9728 discovery).
//
// No dependencies: WebCrypto + fetch only, so it runs unchanged in a Cloudflare Worker, Node 20+ and Deno.
// Erasable TypeScript only (no enum, no parameter properties), so Node 23.6+ runs the file directly.
//
//   const verifier = createDelegatedVerifier({ audience: 'https://meet.terranimus.com/api' })
//   const r = await verifier.verify({ authorization: req.headers.get('authorization'), dpop: req.headers.get('dpop'),
//                                     method: req.method, url: req.url })
//   if (!r.ok) return Response.json({ error: r.error, error_description: r.reason }, { status: r.status })
//   await audit({ ...r.audit, action: 'doc.update' })   // actor = the person, via_agent = the agent, grant_id
//
// What it checks, in order, failing closed at each step:
//   1. "Authorization: DPoP <jwt>" (Bearer only when requireDpop is false); JWS header alg ES256, typ at+jwt, a kid.
//   2. Signature against Identity's JWKS (cached; refetched once, at most every 60 s, for an unknown kid).
//   3. iss is Identity; aud is (or contains) this resource; exp in the future; iat not in the future; life at most 300 s.
//   4. act.sub starts with "agent:"; no nested act (a chain is refused); sub present; tn_dlg.id and tn_dlg.exp present.
//   5. Grant liveness: tn_dlg.exp not passed, and the grant id is not on Identity's revocation feed. The feed is read
//      at most every feedRefreshSec; when it cannot be read and the last good read is older than maxFeedStaleSec, the
//      token is refused (503, temporarily_unavailable) rather than honoured blind.
//   6. DPoP proof (RFC 9449): typ dpop+jwt, ES256, public P-256 jwk whose RFC 7638 thumbprint equals cnf.jkt; htm and
//      htu match this request; iat fresh; ath is the token's SHA-256; jti not seen before (in this isolate, and in the
//      shared claimProofJti store when given: pass one for routes that write, since isolates do not share memory).
//   A DPoP-bound token sent as Bearer is refused, and so is a token whose sub is an agent.
// The route's own permission check still runs after this, as the person (sub), never as the agent.

export interface DelegatedVerifierOptions {
  /** The resource URI the token must name in aud, e.g. "https://meet.terranimus.com/api". */
  audience: string
  issuer?: string
  jwksUri?: string
  revocationFeedUri?: string
  fetch?: typeof fetch
  /** Milliseconds since the epoch; tests pass a fixed clock. */
  now?: () => number
  clockSkewSec?: number
  feedRefreshSec?: number
  maxFeedStaleSec?: number
  /**
   * The longest one Identity read (JWKS, or a whole revocation feed read) may take, and the longest a call waits on a
   * read another call started (default 3000 ms). A read older than this is treated as lost and the next call starts its
   * own: on Workers a pending promise belongs to the request that made it and may never settle once that request ends.
   */
  fetchTimeoutMs?: number
  requireDpop?: boolean
  /**
   * Shared DPoP replay guard. Without it a proof's jti is remembered only in this isolate, so on Workers or several
   * instances a captured request can be replayed to another one within the proof's freshness window. Routes that write
   * should pass a store backed by KV or a Durable Object: resolve true the first time a jti is seen, false after.
   */
  claimProofJti?: (jti: string, expiresAtMs: number) => Promise<boolean>
}

export interface DelegatedRequest {
  authorization: string | null | undefined
  dpop?: string | null
  method: string
  url: string
}

export interface DelegationAudit {
  /** The person the agent acts for: the authority on the audit row. */
  actor_sub: string
  /** The agent, as "agent:<id>". Store it in the row's via_agent column. */
  via_agent: string
  grant_id: string
  grant_class: string
  org: string | null
  client_id: string | null
  jti: string | null
}

export type DelegatedResult =
  | { ok: true; claims: Record<string, any>; audit: DelegationAudit; scopes: string[] }
  | { ok: false; status: 401 | 403 | 503; error: string; reason: string }

export const IDENTITY_ISSUER = 'https://identity.terranimus.com'
const MAX_TOKEN_LIFE_SEC = 300
const KEEP_REVOKED_SEC = 900

const enc = new TextEncoder()

/** p, or a rejection after ms. The timer is the caller's own, so the wait ends even when p belongs to a request that has gone. */
function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' timed out')), ms) })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

export function b64urlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url')
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

export function bytesToB64url(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i])
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

interface Jws { header: Record<string, any>; payload: Record<string, any>; signingInput: Uint8Array; signature: Uint8Array }

function parseJws(token: string): Jws | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])))
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])))
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    return { header, payload, signingInput: enc.encode(parts[0] + '.' + parts[1]), signature: b64urlToBytes(parts[2]) }
  } catch {
    return null
  }
}

async function verifyEs256(jwk: Record<string, any>, jws: Jws): Promise<boolean> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || jwk.d !== undefined) return false
  if (jws.signature.length !== 64) return false
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, jws.signature, jws.signingInput)
  } catch {
    return false
  }
}

/** RFC 7638 thumbprint of a P-256 public key: base64url(SHA-256({"crv","kty","x","y"})). */
export async function jwkThumbprint(jwk: Record<string, any>): Promise<string> {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  return bytesToB64url(await crypto.subtle.digest('SHA-256', enc.encode(canonical)))
}

function htuOf(url: string): string {
  const u = new URL(url)
  return u.origin + u.pathname
}

export function createDelegatedVerifier(opts: DelegatedVerifierOptions) {
  if (!opts || typeof opts.audience !== 'string' || opts.audience === '') throw new Error('createDelegatedVerifier: audience is required')
  const issuer = opts.issuer ?? IDENTITY_ISSUER
  const jwksUri = opts.jwksUri ?? issuer + '/jwks'
  const feedUri = opts.revocationFeedUri ?? issuer + '/api/v1/delegations/revocations'
  const doFetch = opts.fetch ?? ((input: any, init?: any) => fetch(input, init))
  const now = opts.now ?? (() => Date.now())
  const skew = opts.clockSkewSec ?? 60
  const feedRefresh = opts.feedRefreshSec ?? 15
  const maxStale = opts.maxFeedStaleSec ?? 60
  const requireDpop = opts.requireDpop ?? true
  const fetchTimeout = opts.fetchTimeoutMs ?? 3000
  const getJson = async (url: string, what: string): Promise<any> => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), fetchTimeout)
    try {
      const res = await bounded(Promise.resolve(doFetch(url, { headers: { accept: 'application/json' }, signal: ac.signal })), fetchTimeout, what)
      if (!res.ok) throw new Error(what + ' ' + res.status)
      return await bounded(res.json(), fetchTimeout, what)
    } finally {
      clearTimeout(timer)
    }
  }

  let keys: Record<string, any>[] = []
  let keysAt = -Infinity
  let keysInFlight: Promise<void> | null = null
  let keysStartedAt = -Infinity
  const revoked = new Map<string, number>() // grant id -> revoked_at ms
  let cursor: string | null = null
  let feedOkAt = -Infinity
  let feedTriedAt = -Infinity
  let feedInFlight: Promise<void> | null = null
  let feedStartedAt = -Infinity
  let feedGen = 0 // the current read; a read that has been replaced writes nothing more
  const seenProofs = new Map<string, number>() // DPoP jti -> expiry ms

  /**
   * One JWKS fetch at a time, at most one every 10 s; throws when the keys cannot be had (the caller answers 503).
   * A call waits on a fetch another call started for at most fetchTimeoutMs, and one older than that is replaced.
   */
  async function loadKeys(): Promise<void> {
    let running = keysInFlight
    if (running && now() - keysStartedAt >= fetchTimeout) running = keysInFlight = null
    if (!running) {
      if (now() - keysAt < 10_000) {
        if (keys.length === 0) throw new Error('jwks unavailable')
        return
      }
      keysAt = keysStartedAt = now()
      const p: Promise<void> = (async () => {
        const body = (await getJson(jwksUri, 'jwks')) as { keys?: Record<string, any>[] }
        if (Array.isArray(body.keys) && body.keys.length > 0) keys = body.keys
        if (keys.length === 0) throw new Error('jwks empty')
      })().finally(() => { if (keysInFlight === p) keysInFlight = null })
      keysInFlight = running = p
    }
    return bounded(running, fetchTimeout, 'jwks')
  }

  /** The key for kid; "retry" when the kid is unknown but a refetch is throttled (a rotation may be under way). */
  async function keyFor(kid: string): Promise<Record<string, any> | null | 'retry'> {
    if (keys.length === 0) await loadKeys()
    let k = keys.find((x) => x.kid === kid)
    if (!k) {
      if (now() - keysAt < 10_000 && !(keysInFlight && now() - keysStartedAt < fetchTimeout)) return 'retry'
      await loadKeys()
      k = keys.find((x) => x.kid === kid)
    }
    return k ?? null
  }

  async function readFeed(): Promise<void> {
    const gen = ++feedGen
    feedTriedAt = now()
    let complete = false
    for (let page = 0; page < 200; page++) {
      const u = new URL(feedUri)
      if (cursor) u.searchParams.set('cursor', cursor)
      const raw = await getJson(u.toString(), 'revocation feed')
      // Replaced while it waited (treated as lost): it must not move the cursor, nor count a page another read already
      // stored as "nothing new" and mark a partial list fresh.
      if (gen !== feedGen) throw new Error('revocation feed read replaced')
      const body = raw as { revocations?: { grant_id: string; revoked_at: string }[]; next_cursor?: string | null }
      let fresh = 0
      for (const r of body.revocations ?? []) {
        if (typeof r.grant_id !== 'string') continue
        if (!revoked.has(r.grant_id)) fresh++
        revoked.set(r.grant_id, Date.parse(r.revoked_at) || now())
      }
      const next = body.next_cursor ?? null
      const moved = next !== null && next !== cursor
      if (moved) cursor = next
      // The end: no cursor, the same cursor back, or a page with nothing new (only the 10 s overlap re-read).
      if (!moved || fresh === 0) { complete = true; break }
    }
    // A capped read keeps its progress but does not count as fresh: the next read continues from the cursor.
    if (complete && gen === feedGen) feedOkAt = now()
    const cutoff = now() - KEEP_REVOKED_SEC * 1000
    for (const [id, at] of revoked) if (at < cutoff) revoked.delete(id)
  }

  /** Bring the revocation set up to date; false when it is too stale to trust. */
  async function feedFresh(): Promise<boolean> {
    if (now() - feedOkAt >= feedRefresh * 1000) {
      // A read under way is waited for (a call in the first second of a cold start used to get a 503 while the first read
      // ran), but for at most fetchTimeoutMs, and a read older than that is treated as lost: on Workers it may belong to a
      // request that has ended, and then it never settles. Only finished results (revoked, cursor, feedOkAt) are shared.
      let running = feedInFlight
      if (running && now() - feedStartedAt >= fetchTimeout) running = feedInFlight = null
      if (!running && now() - feedTriedAt >= 1000) {
        feedStartedAt = now()
        const p: Promise<void> = bounded(readFeed(), fetchTimeout, 'revocation feed').catch(() => undefined).finally(() => { if (feedInFlight === p) feedInFlight = null })
        feedInFlight = running = p
      }
      if (running) await bounded(running, fetchTimeout, 'revocation feed').catch(() => undefined)
    }
    return now() - feedOkAt < maxStale * 1000
  }

  const fail = (status: 401 | 403 | 503, error: string, reason: string): DelegatedResult => ({ ok: false, status, error, reason })

  async function verify(req: DelegatedRequest): Promise<DelegatedResult> {
    const m = /^(DPoP|Bearer) ([A-Za-z0-9_.-]+)$/.exec(String(req.authorization ?? '').trim())
    if (!m) return fail(401, 'invalid_token', 'no delegated token')
    if (requireDpop && m[1] !== 'DPoP') return fail(401, 'invalid_token', 'a DPoP-bound token must use the DPoP scheme')
    const token = m[2]
    const jws = parseJws(token)
    if (!jws) return fail(401, 'invalid_token', 'malformed token')
    const h = jws.header
    if (h.alg !== 'ES256' || h.typ !== 'at+jwt' || typeof h.kid !== 'string') return fail(401, 'invalid_token', 'unexpected token header')
    let jwk: Record<string, any> | null | 'retry'
    try {
      jwk = await keyFor(h.kid)
    } catch {
      return fail(503, 'temporarily_unavailable', 'jwks unreachable')
    }
    if (jwk === 'retry') return fail(503, 'temporarily_unavailable', 'unknown signing key, retry shortly')
    if (!jwk || !(await verifyEs256(jwk, jws))) return fail(401, 'invalid_token', 'bad signature')

    const c = jws.payload
    const t = Math.floor(now() / 1000)
    if (c.iss !== issuer) return fail(401, 'invalid_token', 'wrong issuer')
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud]
    if (!aud.includes(opts.audience)) return fail(401, 'invalid_token', 'wrong audience')
    if (typeof c.exp !== 'number' || c.exp + skew <= t) return fail(401, 'invalid_token', 'expired')
    if (typeof c.iat !== 'number' || c.iat - skew > t) return fail(401, 'invalid_token', 'issued in the future')
    if (c.exp - c.iat > MAX_TOKEN_LIFE_SEC) return fail(401, 'invalid_token', 'token lives too long')
    if (typeof c.sub !== 'string' || c.sub === '') return fail(401, 'invalid_token', 'no subject')
    const act = c.act
    if (!act || typeof act !== 'object' || typeof act.sub !== 'string' || !act.sub.startsWith('agent:')) return fail(401, 'invalid_token', 'not a delegated agent token')
    if (act.act !== undefined) return fail(401, 'invalid_token', 'delegation chains are refused')
    if (c.sub.startsWith('agent:') || c.sub === act.sub) return fail(401, 'invalid_token', 'the subject must be a person')
    const dlg = c.tn_dlg
    if (!dlg || typeof dlg !== 'object' || typeof dlg.id !== 'string' || typeof dlg.exp !== 'number') return fail(401, 'invalid_token', 'no grant')
    if (dlg.exp + skew <= t) return fail(401, 'invalid_token', 'grant expired')

    if (!(await feedFresh())) return fail(503, 'temporarily_unavailable', 'revocation feed unreachable')
    if (revoked.has(dlg.id)) return fail(401, 'invalid_token', 'grant revoked')

    const jkt = c.cnf && typeof c.cnf.jkt === 'string' ? c.cnf.jkt : null
    if (jkt && m[1] !== 'DPoP') return fail(401, 'invalid_token', 'a DPoP-bound token must use the DPoP scheme')
    if (requireDpop || jkt) {
      if (!jkt) return fail(401, 'invalid_token', 'token is not DPoP bound')
      const proof = req.dpop ? parseJws(req.dpop) : null
      if (!proof) return fail(401, 'invalid_dpop_proof', 'no DPoP proof')
      const ph = proof.header
      const pc = proof.payload
      if (ph.typ !== 'dpop+jwt' || ph.alg !== 'ES256' || !ph.jwk || typeof ph.jwk !== 'object') return fail(401, 'invalid_dpop_proof', 'unexpected proof header')
      if (!(await verifyEs256(ph.jwk, proof))) return fail(401, 'invalid_dpop_proof', 'bad proof signature')
      if ((await jwkThumbprint(ph.jwk)) !== jkt) return fail(401, 'invalid_dpop_proof', 'proof key is not the bound key')
      if (typeof pc.htm !== 'string' || pc.htm.toUpperCase() !== req.method.toUpperCase()) return fail(401, 'invalid_dpop_proof', 'htm mismatch')
      let htuOk = false
      try { htuOk = typeof pc.htu === 'string' && htuOf(pc.htu) === htuOf(req.url) } catch { htuOk = false }
      if (!htuOk) return fail(401, 'invalid_dpop_proof', 'htu mismatch')
      if (typeof pc.iat !== 'number' || Math.abs(pc.iat - t) > skew) return fail(401, 'invalid_dpop_proof', 'stale proof')
      const ath = bytesToB64url(await crypto.subtle.digest('SHA-256', enc.encode(token)))
      if (pc.ath !== ath) return fail(401, 'invalid_dpop_proof', 'ath mismatch')
      if (typeof pc.jti !== 'string' || pc.jti === '') return fail(401, 'invalid_dpop_proof', 'no proof jti')
      const until = now() + 2 * skew * 1000
      for (const [k, exp] of seenProofs) if (exp <= now()) seenProofs.delete(k)
      if (seenProofs.has(pc.jti)) return fail(401, 'invalid_dpop_proof', 'proof replayed')
      if (opts.claimProofJti) {
        let first = false
        try { first = await opts.claimProofJti(pc.jti, until) } catch { return fail(503, 'temporarily_unavailable', 'replay store unreachable') }
        if (!first) return fail(401, 'invalid_dpop_proof', 'proof replayed')
      }
      seenProofs.set(pc.jti, until)
    }

    const scopes = typeof c.scope === 'string' ? c.scope.split(' ').filter(Boolean) : []
    const org = c.tn_org && typeof c.tn_org === 'object' ? String(c.tn_org.id ?? c.tn_org.slug ?? '') || null : typeof c.tn_org === 'string' ? c.tn_org : null
    return {
      ok: true,
      claims: c,
      scopes,
      audit: {
        actor_sub: c.sub,
        via_agent: act.sub,
        grant_id: dlg.id,
        grant_class: String(dlg.class ?? ''),
        org,
        client_id: typeof c.client_id === 'string' ? c.client_id : null,
        jti: typeof c.jti === 'string' ? c.jti : null,
      },
    }
  }

  return {
    verify,
    /** Force a feed read now (for example on a schedule); resolves false when the feed could not be read. */
    async refreshRevocations(): Promise<boolean> {
      try { await readFeed(); return true } catch { return false }
    },
    isRevoked: (grantId: string) => revoked.has(grantId),
  }
}
