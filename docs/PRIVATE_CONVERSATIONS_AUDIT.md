# Private conversations — review and pre-production readiness

Review scope: the private-conversation flow on branch `ai-work/comic-messenger`, covering creation, username invitations, share links, acceptance, message history, revocation, WebSocket authentication and reconnection.

This is a code review and preparation checklist. It does **not** authorize or perform a production deployment or a public launch.

## Current implementation

### Creation
- `POST /api/private/conversations` verifies a Firebase ID token before creating a conversation.
- The Durable Object creates the conversation row and creator membership in one SQLite transaction.
- Automated coverage exists for unauthenticated/invalid tokens and creator membership.

### Username invitation
- The inviter must be an active member; the invitee is resolved from the public username directory.
- Self-invites and already-member invites are rejected; duplicate pending invitations are constrained by a partial unique index.
- The inbox is recipient-scoped and lists pending invitations only.
- The UserDirectory atomically changes a pending invitation to the first submitted decision before any membership grant.
- Acceptance then joins the conversation. If the cross-DO join fails, retrying the same accepted decision retries the idempotent membership join; a conflicting decline/accept request receives HTTP 409.
- A recipient-scoped invitation lookup allows a retry to finish even though accepted invitations no longer appear in the pending inbox.

### Share link
- Tokens are generated from 32 random bytes; only a SHA-256 token hash is stored.
- Links expire after seven days and are single-claim. The same Firebase UID can retry a claim; another UID is rejected.
- Only the creator can revoke an unclaimed link.
- The claim record and membership insertion live in separate Durable Objects. The same-UID retry path makes a failed join recoverable.

### Messages and history
- WebSocket authentication verifies Firebase ID tokens and requires active membership.
- Messages are persisted in the conversation Durable Object's SQLite storage and broadcast only to authenticated active members.
- Message IDs provide idempotency for duplicate sends.
- History is paginated (50 by default, capped at 100).
- **Confirmed product rule:** a person joining a private conversation must not see messages sent before their arrival. The implementation enforces this with the member's `joined_seq`: history queries only return messages whose sequence is at or after that value. This rule is intentional and must be preserved in future changes, tests, exports and any mobile client.
- The conversation creator is the first member and therefore sees the conversation from its beginning. A later member starts at their own join boundary.

### Reconnection
- The client reconnects after retryable socket closures, with delays capped at five seconds.
- Offline/online events are handled.
- Every successful re-authentication requests history again, allowing missed messages to be reconciled without exposing messages before the member's join boundary.
- The UI closes the session and cancels reconnect work when the conversation dialog closes.

## Findings to resolve before a production candidate

### P1 — Invitation acceptance/decline race
**Code change implemented:** `worker/userDirectory.ts` now performs a conditional pending-to-decision update transactionally. The first decision wins. `worker/index.ts` records that decision before attempting membership insertion. Repeating the same decision is idempotent and retries the membership join; attempting the opposite decision returns HTTP 409. This avoids granting membership when decline wins and makes a transient cross-DO join failure recoverable.

A concurrency regression test has been added for simultaneous accept/decline requests and same-decision/opposite-decision retries. **Execution of the new test and full checks is still pending.**

### P1 — No durable way to rediscover conversations
There is no user-facing endpoint/UI to list conversations for the signed-in user. After closing the dialog or reloading, a member may have no route back to a conversation unless they still have an invitation/share link or retained UI state.

**Required change:** add a member-scoped conversation list (with safe metadata and last activity) and a way to reopen a conversation after reload. Define whether conversations can be left, archived, or deleted before designing the list.

### P1 — Share-link revocation is not recoverable after reload
The UI stores the newly created share URL only in the current page's input. The backend supports creator-only revocation, but there is no endpoint/UI to list active links created by the current user. After reload, the creator cannot retrieve and revoke that link from the product UI.

**Required change:** add a creator-scoped active-link management view, returning only safe metadata (never the raw token); alternatively, make revocation possible through a separate link-management secret. Prefer creator-scoped management.

### P2 — Cross-Durable-Object workflows need explicit recovery tests
Share-link claim is intentionally split across the UserDirectory and conversation Durable Objects. The implementation is retryable for the same UID, but tests should simulate the membership-join failure after the token is claimed, then verify the same UID can retry successfully and another UID cannot claim it.

The username invitation acceptance path needs the same failure-injection coverage after its decision transition is redesigned.

### P2 — Message delivery UX after transient failure
Pending messages are held in browser memory. A failed send is displayed, but there is no retry action; a full page reload loses the pending draft/message state. Server-side duplicate IDs help once a resend occurs, but the client does not currently offer a resend workflow.

**Required change:** add an explicit retry action and decide whether pending outgoing messages should survive a reload (for example, local persistence with a carefully scoped retention policy).

### P2 — Profile 404 is an expected first-use state, but deserves explicit UX
`GET /api/profile` returns 404 with `Profile not found` for a signed-in account that has not chosen a public username. The current UI handles this exact response and displays the registration form. The 404 seen in the browser console for a new account is therefore not, by itself, a conversation failure. Consider returning a normal `{ profile: null }` response to avoid using 404 for this expected state.

### P2 — History retention and deletion policy
The visibility boundary is now confirmed: late joiners cannot read earlier messages. Message retention/expiry and conversation deletion are not surfaced in this flow. Define and communicate those separate lifecycle rules, without weakening the confirmed per-member history boundary.

## Pre-production checklist (not public launch)

- [x] Implement single-winner invitation decisions and add a concurrency regression test (test execution pending).
- [ ] Add a durable conversation list/re-entry flow.
- [ ] Add persistent share-link management and revocation after reload.
- [ ] Add cross-DO failure-injection tests for invitation and share-link acceptance.
- [ ] Add browser tests for sign-in return, invitation landing, acceptance, opening, send/receive, refresh, reconnect, and revoked/expired links.
- [x] Confirm history visibility: new members cannot see messages sent before they joined.
- [ ] Define retention/deletion behavior while preserving the confirmed history visibility rule.
- [ ] Add rate limits and abuse controls for authenticated private-conversation APIs; set usage alerts.
- [ ] Review Firebase authorized domains and ensure staging and production origins are deliberately separated.
- [ ] Verify production Durable Object and KV bindings are separate from staging; never deploy staging configuration to the production Worker.
- [ ] Confirm production domain/routes, secrets, build variables, backups/restore expectations, observability and incident response.
- [ ] Review terms, privacy text, support contact and data-retention disclosures for the actual operator.
- [ ] Run `npm run check`, `npm test`, `npm run test:browser` (once browser coverage is in place), and a staging end-to-end pass.
- [ ] Obtain an explicit owner decision before any production deployment. A production candidate remains private/pre-release until a separate explicit public-launch decision.

## Environment boundary

- `wrangler.staging.jsonc` uses the staging Worker name and a staging KV namespace; staging Durable Objects are isolated by their Worker binding namespace.
- `wrangler.jsonc` is the production configuration and uses a different KV namespace.
- Do not merge/deploy or change production routing as part of this review. Staging remains the test environment.
