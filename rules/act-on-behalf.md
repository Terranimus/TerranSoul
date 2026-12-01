# Any LLM agent can ask to act for the owner; every app accepts it (the owner, 1 Dec 2026)

**Symptom:** an agent working for the owner stops because an app has no way to let it act for him, or the agent signs in as
a shared account, or an app accepts a delegated token without checking that the grant is still live.

The owner, verbatim: "i said that you can act on my behalf. modify all apps of terranimus AI friendly so any LLM agent can ask
to act for my behalf" and "write this rule so you never forgot" (Memo 1750014094).

## The rule

1. **Agents ask through Identity.** Any LLM agent (Claude, Codex, Grok, Cursor, TerranSoul) that must act for the owner or another
   person asks Identity for a delegation grant (CIBA ask, policy or card, RFC 8693 exchange, DPoP-bound 300 s token). It never
   borrows a person's password, shares a sign-in code or holds a standing role. How: the `act-on-behalf` skill.
2. **Do not ask the owner first.** The owner's standing policy approves read (R) and everyday (W1) grants at once in every company
   he belongs to. Ask, act, report what the product answered. W2, W3 and exact actions raise one Authenticator card, which is his to
   tap; the agent never approves its own card.
3. **Every app with an API accepts delegated tokens** through the shared verifier `verify-delegated.ts` from the `act-on-behalf`
   skill, copied unchanged: JWKS signature, `iss`, `aud` = the app's resource, `exp` (at most 300 s), `act.sub` an agent and no
   chain, grant liveness (`tn_dlg` not expired and not on Identity's revocation feed; an unreadable feed refuses), and the DPoP proof.
   No hand-written token check.
4. **The person is the authority, the agent is on the row.** The route runs as `sub` with its own permission and company checks;
   every audit row carries `via_agent` and `grant_id`. A person sees "AI agent acting for <name>".
5. **AI-friendly discovery.** Each app publishes `/.well-known/oauth-protected-resource` (RFC 9728) and an "Act for a person"
   section in `/llms.txt`, and its MCP tools accept the delegated principal.
6. **An app that refuses a valid grant is a bug** to fix in the app (`rules/agents-act-on-owners-behalf.md`), through a reviewed
   pull request, deployed to test then production.

## Limits that stay

The never list, the card for W2, W3 and exact actions, a person's own `never` policy, and the guardrails of
`rules/agents-act-on-owners-behalf.md` (no payments, no deletes of real data, no secrets sent out, no new factors or devices, no
unknown agents). The kill switch is Identity's `DELEGATION_ENABLED`; the owner revokes any grant, or all of them, from his account page.

## References

Identity `docs/design/delegated-agent.md` (lanes 1 to 5 as built, 1 Dec 2026); Memo 1750014094; Memo Platform procedures
`platform:proc:identity-delegation-request`, `-delegated-token-exchange`, `-revoke`, `-policy-seed`.
Related: `rules/agent-acts-on-owners-behalf.md`, `rules/ai-friendly.md`, `rules/ai-native-ecosystem.md`.
