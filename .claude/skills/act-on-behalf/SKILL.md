---
name: act-on-behalf
description: "Lets any LLM agent act for a Terranimus person through Identity's delegated-agent grants (CIBA ask, RFC 8693 token with act, RFC 9396 authorization_details, RFC 9728 discovery, DPoP), and gives every resource server one shared verifier (verify-delegated.ts: JWKS, iss/aud/exp, act agent, tn_dlg grant liveness from the revocation feed, DPoP, audit fields with via_agent). Use when an agent needs to do something in a Terranimus app for the owner or another person, when building or reviewing an app route that should accept an agent acting for a person, or when a product refuses an agent that should be allowed. NOT for an agent signing in as the AI test account (identity-ai-login) and NOT a way around the never list, the W2/W3 card or a person's never policy."
---

# act-on-behalf

The owner, 1 Dec 2026, verbatim: "i said that you can act on my behalf. modify all apps of terranimus AI friendly so any LLM agent can ask
to act for my behalf" (Memo 1750014094). Rule: [rules/act-on-behalf.md](../../../rules/act-on-behalf.md) where this repo has it.
Contract: Identity `docs/design/delegated-agent.md` (sections 6, 9 and the "As built" lanes).

## The agent side: ask, then act

Read `https://identity.terranimus.com/.well-known/oauth-protected-resource/api` first: it names the ask, poll and feed URLs.

1. **Ask (CIBA, poll mode).** `POST /agent-session/v1/delegations/bc-authorize` with the agent's ES256 assertion (key from the
   vault, never typed) and `{ login_hint, client_id, org, authorization_details: [{ type: "terranimus_delegation", class,
   permissions | actions }], purpose, minutes, session_jkt }`. `session_jkt` is the RFC 7638 thumbprint of a fresh P-256 key
   this process made and never writes down. The owner's standing policy approves R and W1 at once (`approval: "policy"`);
   W2, W3 and exact actions raise one Authenticator card, which is the owner's to tap, never the agent's.
2. **Poll.** `POST /agent-session/v1/delegations/token` every `interval` seconds until it returns the subject token once.
3. **Exchange (RFC 8693).** `POST /token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, the subject token
   (`urn:terranimus:params:oauth:token-type:delegation`), an `actor_token` assertion and the resource. You get a 300 s
   `at+jwt` with `sub` the person, `act.sub` `agent:<id>`, `tn_dlg`, `scope` and `cnf.jkt`.
4. **Call.** `Authorization: DPoP <token>` plus a fresh `DPoP` proof per request (htm, htu, iat, jti, ath). Exchange again
   when it expires; ask again when the grant ends. Return the grant early when the task is done.

Identity's `scripts/agent-session.mjs` does steps 1 to 3 for a registered agent. Report what the product answered; never
claim an action it did not confirm.

## The resource side: verify every call

Copy `verify-delegated.ts` (this folder) into the app unchanged, at `src/lib/verify-delegated.ts` or the app's own lib path,
and note the AI.Template commit it came from. It has no dependencies and runs in a Worker, Node 20+ and Deno.

```ts
import { createDelegatedVerifier } from './lib/verify-delegated'
const delegated = createDelegatedVerifier({ audience: 'https://<app>.terranimus.com/api' }) // module scope: caches JWKS and feed
const r = await delegated.verify({ authorization: req.headers.get('authorization'), dpop: req.headers.get('dpop'), method: req.method, url: req.url })
if (!r.ok) return Response.json({ error: r.error, error_description: r.reason }, { status: r.status })
// then: run the route as r.audit.actor_sub with the route's own permission and company checks, and write
// { ...r.audit, action } to the audit log: via_agent and grant_id on every row.
```

For routes that write, pass `claimProofJti` (a KV or Durable Object store that answers true only the first time it sees a DPoP
`jti`): isolates do not share memory, so without it a captured request could be replayed to another isolate for about a minute.

What the app must still do itself: map `sub` to its own user exactly as its sign-in does (never create one); check the
person's own permission and company on every call; map `scope` to what the route allows; refuse every write in an R grant;
show "AI agent acting for <person>" where a person sees the session; log method, path, grant and agent, never bodies.
Publish `/.well-known/oauth-protected-resource` (RFC 9728) for the app's API and an "Act for a person" section in
`/llms.txt`, and ask Identity to register the app's resource for delegated tokens.

Tests: `node --test --test-timeout=120000 --test-force-exit .claude/skills/act-on-behalf/verify-delegated.test.mjs` (Node 23.6+).

## Limits that stay

- The never list (deciding approvals, changing delegations, the person's factors, platform roles, owner transfer, anything
  that returns a secret) is refused at the ask and at the exchange.
- W2, W3 and exact actions need a fresh card each time; a policy never approves them.
- A `never` policy row the person writes wins over the standing allow.
- No payments, no deletes of real data, no secrets sent out, no new sign-in factors or devices (`rules/agents-act-on-owners-behalf.md`).
- Revocation reaches Identity at once and other apps within the verifier's feed refresh (15 s by default); an unreadable feed
  refuses (503) after 60 s instead of trusting a token blind.
