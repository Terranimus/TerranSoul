// node --test .claude/skills/act-on-behalf/verify-delegated.test.mjs   (Node 23.6+ runs the .ts directly)
// Fails before this change: the module does not exist. Each case below also fails if its check is removed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDelegatedVerifier, jwkThumbprint, bytesToB64url } from './verify-delegated.ts'

const ISS = 'https://identity.terranimus.com'
const AUD = 'https://app.example/api'
const T0 = 1_800_000_000_000
const enc = new TextEncoder()
const b64 = (o) => bytesToB64url(enc.encode(JSON.stringify(o)))

async function es256Key() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey)
  return { kp, pub: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y } }
}
async function sign(key, header, payload) {
  const input = b64(header) + '.' + b64(payload)
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.kp.privateKey, enc.encode(input))
  return input + '.' + bytesToB64url(sig)
}

async function setup({ feed = [], feedDown = false, clock = { t: T0 }, endlessFeed = false, opts = {} } = {}) {
  const idKey = await es256Key()
  const session = await es256Key()
  const jkt = await jwkThumbprint(session.pub)
  const calls = { jwks: 0, feed: 0 }
  const fetchFn = async (url) => {
    if (url === ISS + '/jwks') { calls.jwks++; return Response.json({ keys: [{ ...idKey.pub, kid: 'k1', alg: 'ES256', use: 'sig' }] }) }
    if (url.startsWith(ISS + '/api/v1/delegations/revocations')) {
      calls.feed++
      if (feedDown) return new Response('down', { status: 502 })
      const has = new URL(url).searchParams.get('cursor')
      if (endlessFeed) { const n = Number(has ?? 0) + 1; return Response.json({ revocations: [{ grant_id: 'g' + n, revoked_at: new Date(clock.t).toISOString() }], next_cursor: String(n) }) }
      return Response.json({ revocations: has ? [] : feed, next_cursor: 'c1' })
    }
    return new Response('nf', { status: 404 })
  }
  const now = () => clock.t
  const v = createDelegatedVerifier({ audience: AUD, fetch: fetchFn, now, ...opts })
  const s = Math.floor(T0 / 1000)
  const claims = (over = {}) => ({ iss: ISS, aud: AUD, sub: 'user-1', iat: s, exp: s + 300, jti: 'tok-1', client_id: 'agent-client',
    act: { sub: 'agent:claude-debug' }, tn_dlg: { id: 'grant-1', class: 'R', basis: 'member', exp: s + 3600 }, tn_org: { id: 'org-1' },
    scope: 'identity:read', cnf: { jkt }, ...over })
  const token = (over, header = {}) => sign(idKey, { alg: 'ES256', typ: 'at+jwt', kid: 'k1', ...header }, claims(over))
  const proof = async (tok, over = {}, key = session) => {
    const ath = bytesToB64url(await crypto.subtle.digest('SHA-256', enc.encode(tok)))
    return sign(key, { typ: 'dpop+jwt', alg: 'ES256', jwk: key.pub }, { htm: 'GET', htu: AUD + '/docs', iat: s, jti: crypto.randomUUID(), ath, ...over })
  }
  const req = async (tok, p) => ({ authorization: 'DPoP ' + tok, dpop: p ?? (await proof(tok)), method: 'GET', url: AUD + '/docs?x=1' })
  return { v, token, proof, req, calls, clock, idKey, other: await es256Key() }
}

test('a good delegated token passes and yields the audit fields (actor, via_agent, grant)', async () => {
  const { v, token, req } = await setup()
  const t = await token()
  const r = await v.verify(await req(t))
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.audit, { actor_sub: 'user-1', via_agent: 'agent:claude-debug', grant_id: 'grant-1', grant_class: 'R', org: 'org-1', client_id: 'agent-client', jti: 'tok-1' })
  assert.deepEqual(r.scopes, ['identity:read'])
})

test('wrong audience, wrong issuer, expired and over-long tokens are refused', async () => {
  const { v, token, req } = await setup()
  const s = Math.floor(T0 / 1000)
  for (const [over, why] of [[{ aud: 'https://other/api' }, 'wrong audience'], [{ iss: 'https://evil' }, 'wrong issuer'], [{ exp: s - 120, iat: s - 400 }, 'expired'], [{ exp: s + 900 }, 'token lives too long']]) {
    const t = await token(over)
    const r = await v.verify(await req(t))
    assert.equal(r.ok, false); assert.equal(r.reason, why)
  }
})

test('a token signed by another key, or without an agent actor, or with a chain, is refused', async () => {
  const { v, token, req, other } = await setup()
  const t = await token()
  const forged = t.split('.').slice(0, 2).join('.') + '.' + (await sign(other, { a: 1 }, { b: 1 })).split('.')[2]
  assert.equal((await v.verify(await req(forged))).reason, 'bad signature')
  assert.equal((await v.verify(await req(await token({ act: { sub: 'user-2' } })))).reason, 'not a delegated agent token')
  assert.equal((await v.verify(await req(await token({ act: { sub: 'agent:a', act: { sub: 'agent:b' } } })))).reason, 'delegation chains are refused')
  assert.equal((await v.verify(await req(await token({ tn_dlg: undefined })))).reason, 'no grant')
})

test('grant liveness: a grant on the revocation feed is refused at once', async () => {
  const { v, token, req, calls } = await setup({ feed: [{ grant_id: 'grant-1', revoked_at: new Date(T0).toISOString() }] })
  const r = await v.verify(await req(await token()))
  assert.equal(r.ok, false); assert.equal(r.reason, 'grant revoked')
  assert.ok(calls.feed >= 1)
  assert.equal(v.isRevoked('grant-1'), true)
})

test('grant liveness fails closed: no readable feed means 503, never a blind accept', async () => {
  const { v, token, req } = await setup({ feedDown: true })
  const r = await v.verify(await req(await token()))
  assert.equal(r.ok, false); assert.equal(r.status, 503); assert.equal(r.reason, 'revocation feed unreachable')
})

test('a cold start: a call that arrives while the first feed read is under way waits for it, one read in all', async () => {
  const { token, req, idKey } = await setup()
  let release
  let started
  const held = new Promise((resolve) => { release = resolve })
  const reading = new Promise((resolve) => { started = resolve })
  let feeds = 0
  const v = createDelegatedVerifier({ audience: AUD, now: () => T0, fetch: async (u) => {
    if (u.endsWith('/jwks')) return Response.json({ keys: [{ ...idKey.pub, kid: 'k1' }] })
    feeds++
    started()
    await held
    return Response.json({ revocations: [{ grant_id: 'grant-2', revoked_at: new Date(T0).toISOString() }], next_cursor: null })
  } })
  const first = v.verify(await req(await token()))
  await reading
  const second = v.verify(await req(await token({ jti: 'tok-2' })))
  const revoked = v.verify(await req(await token({ jti: 'tok-3', tn_dlg: { id: 'grant-2', class: 'R', basis: 'member', exp: Math.floor(T0 / 1000) + 3600 } })))
  setTimeout(release, 50)
  for (const r of await Promise.all([first, second])) assert.equal(r.ok, true, JSON.stringify(r))
  // and the one that waited still reads the list it waited for
  assert.equal((await revoked).reason, 'grant revoked')
  assert.equal(feeds, 1)
})

test('a feed read that never settles: calls during it answer 503 within the limit, and a later call recovers', async () => {
  const { token, req, idKey } = await setup()
  const clock = { t: T0 }
  let feeds = 0
  const v = createDelegatedVerifier({ audience: AUD, now: () => clock.t, fetchTimeoutMs: 150, fetch: async (u) => {
    if (u.endsWith('/jwks')) return Response.json({ keys: [{ ...idKey.pub, kid: 'k1' }] })
    if (++feeds === 1) return new Promise(() => {}) // the owner went away: this read never settles, and ignores abort
    return Response.json({ revocations: [], next_cursor: null })
  } })
  const t0 = Date.now()
  const [a, b] = await Promise.all([v.verify(await req(await token())), v.verify(await req(await token({ jti: 'tok-2' })))])
  assert.ok(Date.now() - t0 < 1000, 'answered within the limit, took ' + (Date.now() - t0) + ' ms')
  for (const r of [a, b]) { assert.equal(r.status, 503); assert.equal(r.reason, 'revocation feed unreachable') }
  assert.equal(feeds, 1)
  clock.t += 1_000
  const c = await v.verify(await req(await token({ jti: 'tok-3' })))
  assert.equal(c.ok, true, JSON.stringify(c))
  assert.equal(feeds, 2)
})

test('a slow read that was replaced writes nothing: finishing late, it cannot mark a partial list fresh', async () => {
  const { token, req, idKey } = await setup()
  const clock = { t: T0 }
  let feeds = 0
  let aDone
  const aFinished = new Promise((r) => { aDone = r })
  const v = createDelegatedVerifier({ audience: AUD, now: () => clock.t, fetchTimeoutMs: 150, fetch: async (u) => {
    if (u.endsWith('/jwks')) return Response.json({ keys: [{ ...idKey.pub, kid: 'k1' }] })
    const n = ++feeds
    // Read A: two pages, each within the limit but not the whole read. Its last page brings nothing new.
    if (n === 1) { await new Promise((r) => setTimeout(r, 120)); return Response.json({ revocations: [{ grant_id: 'g-old', revoked_at: new Date(T0).toISOString() }], next_cursor: 'c1' }) }
    if (n === 2) { await new Promise((r) => setTimeout(r, 120)); setTimeout(aDone, 0); return Response.json({ revocations: [], next_cursor: 'c1' }) }
    return new Promise(() => {}) // read B, which replaced A, has not answered (grant-1 is revoked on a page nobody read)
  } })
  const call = async () => v.verify(await req(await token({ jti: crypto.randomUUID() })))
  assert.equal((await call()).status, 503) // the whole of A outlives the wait
  clock.t += 1_000 // A is now lost; this call starts B
  assert.equal((await call()).status, 503)
  await aFinished
  const r = await call()
  assert.notEqual(r.ok, true, 'a replaced read marked a partial list fresh: ' + JSON.stringify(r))
  assert.equal(r.status, 503)
  assert.equal(feeds, 3)
})

test('a JWKS fetch that never settles: the call answers 503 within the limit, and a later call recovers', async () => {
  const { token, req, idKey } = await setup()
  const clock = { t: T0 }
  let jwks = 0
  const v = createDelegatedVerifier({ audience: AUD, now: () => clock.t, fetchTimeoutMs: 150, fetch: async (u) => {
    if (u.endsWith('/jwks')) return ++jwks === 1 ? new Promise(() => {}) : Response.json({ keys: [{ ...idKey.pub, kid: 'k1' }] })
    return Response.json({ revocations: [], next_cursor: null })
  } })
  const t0 = Date.now()
  const [a, b] = await Promise.all([v.verify(await req(await token())), v.verify(await req(await token({ jti: 'tok-2' })))])
  assert.ok(Date.now() - t0 < 1000)
  for (const r of [a, b]) { assert.equal(r.status, 503); assert.equal(r.reason, 'jwks unreachable') }
  clock.t += 11_000
  const c = await v.verify(await req(await token({ jti: 'tok-3' })))
  assert.equal(c.ok, true, JSON.stringify(c))
  assert.equal(jwks, 2)
})

test('the feed is read at most once per refresh window', async () => {
  const { v, token, req, calls, clock } = await setup()
  const t = await token()
  await v.verify(await req(t)); const n = calls.feed
  clock.t += 5_000
  await v.verify(await req(t))
  assert.equal(calls.feed, n)
  assert.equal(calls.jwks, 1)
})

test('DPoP: missing proof, wrong key, wrong method, wrong ath and a replayed proof are refused; Bearer is refused', async () => {
  const { v, token, proof, req, other } = await setup()
  const t = await token()
  assert.equal((await v.verify({ authorization: 'DPoP ' + t, method: 'GET', url: AUD + '/docs' })).reason, 'no DPoP proof')
  assert.equal((await v.verify(await req(t, await proof(t, {}, other)))).reason, 'proof key is not the bound key')
  assert.equal((await v.verify(await req(t, await proof(t, { htm: 'POST' })))).reason, 'htm mismatch')
  assert.equal((await v.verify(await req(t, await proof(t, { htu: 'https://app.example/other' })))).reason, 'htu mismatch')
  assert.equal((await v.verify(await req(t, await proof(t, { ath: 'x' })))).reason, 'ath mismatch')
  const p = await proof(t)
  assert.equal((await v.verify(await req(t, p))).ok, true)
  assert.equal((await v.verify(await req(t, p))).reason, 'proof replayed')
  assert.equal((await v.verify({ authorization: 'Bearer ' + t, method: 'GET', url: AUD })).reason, 'a DPoP-bound token must use the DPoP scheme')
})

test('a feed read that hits the page cap is not fresh: the verifier refuses instead of trusting a partial list', async () => {
  const { v, token, req, calls } = await setup({ endlessFeed: true })
  const r = await v.verify(await req(await token()))
  assert.equal(r.ok, false); assert.equal(r.status, 503)
  assert.equal(calls.feed, 200)
})

test('a subject that is an agent is refused; a bound token sent as Bearer is refused even with requireDpop off', async () => {
  const { v, token, req } = await setup()
  assert.equal((await v.verify(await req(await token({ sub: 'agent:x' })))).reason, 'the subject must be a person')
  const loose = (await setup({ opts: { requireDpop: false } }))
  const t = await loose.token()
  assert.equal((await loose.v.verify({ authorization: 'Bearer ' + t, dpop: await loose.proof(t), method: 'GET', url: AUD + '/docs' })).reason, 'a DPoP-bound token must use the DPoP scheme')
})

test('an unknown kid right after a JWKS load answers 503 (retry), then the refetch finds the rotated key', async () => {
  const { v, token, req, calls, clock } = await setup()
  assert.equal((await v.verify(await req(await token()))).ok, true)
  const r = await v.verify(await req(await token({}, { kid: 'k2' })))
  assert.equal(r.status, 503); assert.equal(r.reason, 'unknown signing key, retry shortly')
  clock.t += 11_000
  const r2 = await v.verify(await req(await token({}, { kid: 'k2' })))
  assert.equal(r2.reason, 'bad signature')
  assert.equal(calls.jwks, 2)
})

test('the shared replay store is consulted: a jti another isolate already claimed is refused', async () => {
  const claimed = new Set()
  const opts = { claimProofJti: async (jti) => (claimed.has(jti) ? false : (claimed.add(jti), true)) }
  const a = await setup({ opts })
  const t = await a.token()
  const p = await a.proof(t)
  assert.equal((await a.v.verify(await a.req(t, p))).ok, true)
  const b = createDelegatedVerifier({ audience: AUD, now: () => T0, fetch: async (u) => u.endsWith('/jwks') ? Response.json({ keys: [{ ...a.idKey.pub, kid: 'k1' }] }) : Response.json({ revocations: [], next_cursor: null }), ...opts })
  assert.equal((await b.verify(await a.req(t, p))).reason, 'proof replayed')
})
