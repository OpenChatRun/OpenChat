# ADR-0033: Webhooks and API keys

**Status:** Accepted, 2026-12-11 (owner: "accept"), with the defaults it names. Step 1 differs in one point, noted there.

## Context

The comparison with Tidio and Chatwoot (2026-12-08) put this after teams and greetings. Every product OpenChat is
compared with lets a business connect its own systems. **Webhooks** tell another system when something happens, such
as a new conversation for a CRM or a Slack channel, or a message for a ticketing tool. An **API key** lets a script
or a service such as Zapier or Make read and act without a person signing in. The original brief asks for webhook
delivery through Queues (REQUIREMENTS.md §5.4), and the milestones list webhooks for a later phase.

What OpenChat has today:

- **A documented HTTP API.** Every route the dashboard and the apps use is in `generated/openapi.json`, under
  `/api/v1/workspaces/{workspaceId}/...`, with tenancy enforced in the repositories. A caller needs a signed-in
  person's access token, which lasts 15 minutes and is renewed with a refresh token tied to a device. That suits an
  app, not a script.
- **The outbox.** Every change that matters writes an `outbox` row in the same D1 batch: `conversation.created`,
  `conversation.updated` and `message.created` among them. Dispatch publishes each row to the Durable Objects and
  queues jobs, straight away and again from the cron sweep if that fails ([background jobs](../background-jobs.md)).
  Delivery is at least once.
- **Queues with retries and a dead-letter queue,** and `failed_jobs` on the dashboard's Failed jobs page.
- **Roles.** A workspace has supervisors and agents. Capabilities are data in `packages/auth/src/rbac.ts`.

## Decision

### 1. API keys

A member can make **API keys** for themselves, in an **API keys** section of Settings, each for the workspace they
are in.

- **A key acts as the member who made it, with their role,** on that workspace's routes only:
  `/api/v1/workspaces/{workspaceId}/...` for the workspace it was made for. It is refused everywhere else: sign-in,
  `/me`, other workspaces, and everything for installation admins. A reply sent with a key comes from that member,
  as one sent from the dashboard. The audit log records each key made and revoked. *As built (step 1):* an action
  taken with a key is recorded as the member's, as one from the dashboard; the request log has the key's ID.
- **Read only, or read and write,** chosen when it is made. A read-only key is refused on anything but `GET`.
- **Format and storage.** `ock_` and 32 random bytes in base64url. It is shown once. The installation keeps only its
  SHA-256 hash, the first 8 characters to recognise it, a name, the scope, when it was made, and when it was last
  used (to the hour, to spare writes). It never expires unless revoked, and an optional expiry date can be set.
- **It stops working** when it is revoked, or as soon as its member is suspended or removed from the workspace,
  because membership is read on every request, as it is for a person's token.
- **Limits.** 10 keys a member. 120 requests a minute a key, and the existing per-workspace limits still apply.
- Supervisors see every key in the workspace, with who made it and when it was last used, and can revoke any of them.
  Nobody can see a key again after it is made.

A key belongs to a person rather than to the workspace, so that every action has someone behind it, and so that the
existing roles and tenancy checks cover it unchanged. A key for a workspace as a whole, acting as a named bot, can
come later on the same storage.

### 2. Webhooks

A supervisor adds **webhook endpoints** to a workspace, on a new **Webhooks** tab of the workspace's settings: an
HTTPS address, the events it wants, and optionally the websites it is for. Up to 10 endpoints a workspace.

**Events,** from the outbox topics that already exist. A change that writes no outbox row yet, such as tags or a rating, gets one in the same batch:

| Event | When |
|---|---|
| `conversation.created` | A conversation starts, on any channel. |
| `conversation.updated` | Its status, assignee, team, priority, tags or rating change. |
| `message.created` | A visitor, a member or the AI assistant sends a public message. Internal notes only if the endpoint ticks **Include internal notes**. |

A **test event**, `ping`, can be sent from the tab at any time.

**The request.** A `POST` with a JSON body:
`{ "id": "<event ID>", "type": "message.created", "createdAt": "...", "workspaceId": "...", "data": { "conversation": {...}, "message": {...} } }`.
The conversation and message are in the same shape as the API returns them, so the API's documentation describes
them. The body is built when the event is delivered, from what D1 holds then. A conversation erased before delivery
is not sent. The event ID is the outbox row's, so a receiver can drop repeats. Events can arrive out of order:
`conversation.version` and the message's `seq` say which is newer.

**Signing.** Each endpoint has a secret, `ocw_` and 32 random bytes, shown once and kept encrypted with the
installation's data key. Each request carries `OpenChat-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`,
in the form Stripe uses, so most receivers know how to check it. Rolling the secret keeps the old one signing too
(a second `v1`) for 24 hours. The guide gives the check in a few lines of JavaScript and Python, and says to refuse
a timestamp more than five minutes old.

**Delivery.**

- A new job, `webhook.deliver`, on the `oc-jobs` queue, one for each endpoint and event, keyed by both, so a repeat
  is dropped. Dispatch queues it from the outbox row, beside the push and email jobs it already queues.
- A response from 200 to 299 within 10 seconds is a success. Redirects are not followed.
- Otherwise it is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours: seven attempts
  over about 21 hours. The job queues its next attempt itself, with a delay, so it does not depend on the queue's own
  retry count. Delays longer than a queue allows are to be checked against Cloudflare's documentation and recorded in
  [Cloudflare validation](../cloudflare-validation.md) before this is built.
- **An endpoint that only fails for 3 days is turned off,** and the workspace's supervisors are emailed. Turning it on
  again starts with new events only.
- **The tab shows the last 100 attempts** for 7 days: when, which event, the status code or error, and how long it
  took. Not the bodies, so that message content is not stored a second time. **Send again** rebuilds an event from D1
  and delivers it now.

**Addresses.** HTTPS only, on port 443, with a host name, not an IP address. `localhost`, `.local`, `.internal` and
the installation's own host are refused, so that an endpoint cannot be used to call the installation from inside.
A Worker cannot reach a private network, so that is the whole check.

*As built (step 2, 2026-12-11):* the controls are a **Webhooks** section in Settings, shown to supervisors, beside
API keys, rather than a tab. A rating, which wrote no outbox row, now writes one with the topic `conversation.rated`,
which only webhooks read, sent as `conversation.updated`. `createdAt` is when the event was queued for delivery. The
conversation leaves out `lastReadSeq`, which is a member's. Webhooks are also off without `DATA_ENCRYPTION_KEY`.

### 3. Switches and privacy

- `API_KEYS=off` and `WEBHOOKS=off` turn either off for the whole installation. Both are on by default for a
  self-hosted installation.
- Webhooks send conversations to a system the business chooses. The business is the controller of that, as of its
  chat. The guide says so, and says to mention it in its privacy notice when the system is another company's.
- **OpenChat Cloud** keeps webhooks off (`WEBHOOKS=off`) until its DPA says that the processor sends conversation data
  to the destinations the controller configures, on the controller's instructions. API keys need no new legal text:
  they act as a member, who can already read everything they read.

### What it does not do

- No OAuth apps or app marketplace, and no Zapier or Make app of OpenChat's own. Both can call the API with a key,
  and take webhooks through their own "catch hook" step.
- No new routes. A key reaches what the dashboard reaches. A route to start a conversation from outside, as for a
  contact form, is a separate decision.
- No webhooks for the installation as a whole, or for people, workspaces and websites changing.
- No inbound webhooks: a system that wants to post into a conversation uses the API.

### Steps

1. **API keys.** Table `api_keys` (migration), key checking in the auth middleware beside the access token, scope and
   route checks, last-used, limits, the Settings tab, the supervisors' list, audit, guide, OpenAPI security scheme.
2. **Webhooks.** Tables `webhook_endpoints` and `webhook_attempts` (migration), capability `webhook.manage`
   (supervisors), the routes, the address check, signing and the secret, `webhook.deliver` with its delays, the
   turn-off after 3 days and its email, the attempts list and Send again, the Webhooks tab, guide, checked on real
   Cloudflare against a receiver that fails on purpose.
3. **Cloud.** The DPA describes webhooks before Cloud turns them on. Then the Cloud deploy. The phone apps change
   nothing.

## Consequences

- Businesses can connect OpenChat to their CRM, Slack, ticketing tool or spreadsheet without waiting for a built-in
  integration, which is the usual reason a team leaves a smaller product.
- A key is a long-lived secret that acts as a person. It is shown once, stored hashed, limited, revocable by its
  owner and by supervisors, and dies with the membership. The security guide gets a section on keys.
- Webhook delivery adds one queue job and one outbound request for each endpoint and event. On Workers Paid that is
  well within the included requests for most workspaces; a workspace with 10 endpoints each wanting every message
  multiplies its message traffic by 10, which the 10-endpoint limit bounds.
- One more thing a receiver must check: the signature. The guide shows how.
