# Implementation milestones

Each milestone leaves the product running. Before starting one, write its approach, dependencies, security implications, and expected files. After finishing, run tests, lint, and type checks, verify a real deployment, and record outstanding issues (spec §19).

## Changes from spec §17

| Change | Reason |
|---|---|
| Phase 0 gains spikes | Key assumptions are unverified, and it is cheap to check now |
| Phase 1 is split, with a deployed release in the middle | A large milestone with no checkpoint is the riskiest part of the plan |
| System email and basic deploy move to M1 | Password reset needs email. "Verify deployment" needs a deploy |
| Push registration moves from M2 to M3 | It needs the relay |
| Independent relay check moves into M3 | Confirms early that managed and independent modes truly share code. M5 then adds packaging |
| Hardening is an explicit milestone | Definition of Done needs it, and it otherwise gets squeezed |

## Sequence

```text
M0 Foundation + spikes
 └─ M1a Accounts, workspaces, deploy
     └─ M1b Core messaging              <-- first demonstrable product
         ├─ M2 iOS app (no push)
         │    └─ M3 Relay and push      <-- needs M2, Apple account, Q5
         └─ M4 Email and automation     <-- can run alongside M2 and M3
              └─ M5 Independent deployment
                   └─ M6 Hardening and v1.0 release
                        └─ M7+ Advanced features
```

Sizes are relative and for sequencing only: S, M, L, XL. They are not commitments.

## M0: Foundation (M)

See [phase-0.md](phase-0.md).

**Exit:** all packages build; lint and tests pass; local Cloudflare environment works; migrations apply locally and to real D1; spikes reported; CI is green.

## M1a: Accounts, workspaces, deployment (L)

Auth flows (login, refresh rotation, logout, reset, verification) with scrypt. Workspaces, members, invitations, RBAC. Websites. Repository layer and the isolation test harness. System email with one HTTP provider. Discovery and health endpoints. Dashboard shell with sign-in, workspace switching, and website setup. Basic `oc deploy`. Structured logging.

**Exit**

- A fresh Cloudflare account can be deployed with one command.
- The first owner can sign in, create a website, and invite a member.
- Reset works by email, and a CLI recovery route works without email.
- Isolation test enumerates all routes, and fails when a new route has no case.
- Refresh reuse revokes the session.

**Security review:** authentication and session handling. Done: see [the review](../architecture/security-review-m1a.md).

### M1a status

Built and verified on real Cloudflare on 2026-11-04, except for the items below, which need something only the owner has.

| Exit criterion | State |
|---|---|
| Deploy with one command | **Partly.** `oc deploy` worked in about 80 seconds on an existing Workers Paid account. **Not tried on a brand new account.** `oc preflight` now checks or lists [the prerequisites](../operations/deployment.md#prerequisites), including R2 and the `workers.dev` subdomain, but its failure cases have only run against a fake Wrangler, apart from a bad login |
| First owner signs in, creates a website, invites a member | Done on a real deployment. The invitation email itself is not delivered without a provider |
| Reset by email, and CLI recovery without email | Done on real deployments. A reset email sent through Cloudflare Email Service arrived, and its link set a new password. **The Resend driver has still sent no real email**, because that test needs a Resend key |
| Isolation test enumerates all routes | Done, and shown to fail for a route with no case |
| Refresh reuse revokes the session | Done on a real deployment |

Also open: browser tests for the account flows (`pnpm test:e2e` covers only the inbox so far), since those were run by hand, and the owner decisions in [the review](../architecture/security-review-m1a.md#decisions-for-the-owner).

## M1b: Core messaging (XL)

Visitor sessions, contacts, conversations, messages with Pattern 1, and status and assignment with Pattern 2. Outbox and sweep. `WorkspaceHub` and `ConversationRoom`, with tickets, heartbeat, reconnection, and catch-up. Inbox UI with live updates. Internal notes, tags, priority, contact details. Widget loader and UI in Shadow DOM, with bootstrap caching. Attachments with safe headers. Read cursors, typing, and presence.

**Exit (spec Phase 1, plus)**

- A visitor starts a conversation; an agent receives and replies in real time; messages persist in D1.
- Several agents see the same conversation.
- Workspace isolation is enforced by test.
- **Internal notes never reach a visitor**, by both REST and socket, across a table-driven test of all event types.
- Replaying a send creates one message.
- Force-disconnecting a socket during a message exchange loses nothing.
- REST still works if WebSockets are blocked.
- Sockets survive a hibernate-and-wake cycle, and a deploy, without lost messages.
- Widget budgets met: loader under 5 KB gzipped, chat bundle under 40 KB gzipped, loaded only after idle or click.
- Load test against real D1: documented messages per second and p95 latency, 1,000 clients reconnecting after a forced reset, and a cost estimate.

**Security review:** tenant isolation, visitor tokens, attachments, and XSS. Done: see [the review](../architecture/security-review-m1b.md), which is not independent.

### M1b status

**The exit criteria are met, with the limits below.** Every slice is merged. M2 can start, but the [decisions](#m1b-decisions-for-the-owner) should come before anyone runs this for strangers.

| Slice | State |
|---|---|
| Conversations and messages for agents, over REST | Merged. Tested in workerd and on real D1. Attachments are empty and tags are not in the response yet |
| Visitor sessions and the widget API | Merged. Tested in workerd and on real D1, including notes and isolation between visitors. Turnstile and attachments are not in yet |
| Sockets, tickets, outbox dispatch, and the sweep | Merged. Verified on real Cloudflare from a Node client, [with these results](../architecture/cloudflare-validation.md#m1b-sockets-on-real-cloudflare-2026-11-04). Not yet from a browser |
| Typing, presence, availability, `auth.refresh`, frame limits, stale sockets | Merged, and verified on real Cloudflare from a Node client, except the stale socket alarm, which is tested in workerd only. Metrics from the objects are not written yet |
| Inbox UI, contact details, tags | Merged. Conversation list, thread, replies, notes, status, priority, assignment, typing, presence, reconnection, contacts, and tags, covered by browser tests against a local Worker. The inbox was verified in a browser on real Cloudflare; contacts and tags were not. There is no UI yet to rename or delete tags, or to list or merge contacts |
| Widget UI | Merged. Loader and chat bundle, within budget. Covered by browser tests on a page from another origin, and verified in Chromium on real Cloudflare, [with these results](../architecture/cloudflare-validation.md#widget-on-real-cloudflare-2026-11-04). English only, with translations in Milestone 6. It shows one conversation, the latest. A required email is enforced by the widget, not the server |
| Attachments | Merged. Files both ways between the widget and the inbox, covered by API and browser tests, and verified on real R2, [with these results](../architecture/cloudflare-validation.md#attachments-on-real-r2-2026-11-04). A visitor can attach only after a conversation exists, one file at a time. The size limit is not yet per workspace. There is no malware scanning, and the iOS app does not exist yet |
| Turnstile | Merged. Tested in workerd and browsers, and on real Cloudflare with published test keys, [with these results](../architecture/cloudflare-validation.md#turnstile-on-real-cloudflare-2026-11-04). A real site key is untested |
| Load test | Merged. About 45 messages a second per database, 1,000 sockets reconnecting with nothing missing, Smart Placement now the default, and a cost estimate, [with these results and limits](../architecture/cloudflare-validation.md#m1b-load-test-on-real-d1-2026-11-04). A herd from 1,000 real addresses is untested |
| Security review | Merged. Four defects fixed, and real deployments attacked from outside, [with these results and gaps](../architecture/security-review-m1b.md). Not independent |

### M1b exit check

Checked on 2026-11-04 against what was actually run. "Real" means a throwaway deployment on Cloudflare, since removed.

| Criterion | Evidence | Limit |
|---|---|---|
| Visitor starts a conversation, agent replies live, messages persist | Browser tests, and [Chromium on real](../architecture/cloudflare-validation.md#widget-on-real-cloudflare-2026-11-04) | Chromium only |
| Several agents see the same conversation | Browser test, and one message reaching [1,000 sockets on real](../architecture/cloudflare-validation.md#m1b-load-test-on-real-d1-2026-11-04) | Those sockets were one member |
| Workspace isolation by test | The isolation suite fails for a route with no case, and [attacked on real](../architecture/security-review-m1b.md#what-was-attacked-on-a-real-deployment) | |
| Notes never reach a visitor | Table-driven test of all event types, and attacked on real by REST and socket | |
| Replay creates one message | Browser test, 10 racing sends on real D1, and retries under overload | |
| Force-disconnect loses nothing | 1,000 clients on real, none missing a message, with messages sent during it | The clients closed their own sockets. A real network failure was not simulated at this scale |
| REST works if WebSockets are blocked | Browser tests for the inbox and the widget | Local Worker only |
| Sockets survive hibernation and a deploy | S2 for hibernation. A deploy under the widget in Chromium, one socket throughout, nothing lost. A deploy under 1,000 sockets | **About 5% of the 1,000 closed around the deploy**, and did not reconnect in that run. Recovery by reconnecting was tested separately |
| Widget budgets | Enforced in the build: 1.6 KB and 15.7 KB gzipped, and loaded only after idle or click | |
| Load test | About 45 messages a second, p95 under 1 s at that rate, 1,000 reconnecting, and a cost estimate | One machine, so a herd from 1,000 addresses is untested. What sets the ceiling is unknown |
| Security review | [Done](../architecture/security-review-m1b.md), with four defects fixed | Not independent |

### M1b open items

| Item | Why it matters |
|---|---|
| Latency depends on where D1 is | Smart Placement took a send from about 980 ms to 520 ms for a distant client. Choose `--location` near users |
| Smart Placement on a brand-new deployment | The test deployment had just been on an explicit region |
| Contacts and tags, the hourly orphan sweep, and the stale socket alarm have not run on real Cloudflare | Covered in workerd or a local Worker only |
| The widget shows one conversation, and a required email is enforced only by the widget | The API allows more than the widget shows |
| The inbox does not show a visitor's read position | The data exists |
| No contact list or merge | In the draft API but not in this milestone's scope, and [`security.md`](../architecture/security.md#visitor-authentication) describes merging as an agent action. It needs a milestone |
| The uninstall steps do not cover a bucket with files in it | Wrangler cannot empty one |
| One unexplained missing compose box in a browser | Did not recur in 15 tries |
| A socket with no heartbeat drops at about 60 s, for a reason not determined | Clients send one, so this does not affect them |

### M1b decisions for the owner

1. **Decided: a limit on visitor messages per website, per day.** It is 20,000 by default, the same for every website, and the operator can change it. See [abuse limits](../operations/abuse-limits.md). There is still no daily limit on files, which go to R2 and cost money rather than stopping other tenants.
2. **A security review** before general release, covering M1a and M1b. **Done** on 2026-12-05 for the whole product ([review](../architecture/security-review-2026-12.md)), by the project's AI agent rather than an outside firm.

## M2: iOS app without push (L)

Expo app, Connection manager, discovery and compatibility check, sign-in, workspace selector, inbox, conversation view, composer, attachments, contact details, profile, secure storage, and realtime in the foreground with catch-up.

**Exit**

- Connects to an installation by address, and signing in to another replaces it, including a test with **colliding IDs** ([ADR-0014](../architecture/decisions/0014-one-installation-in-the-app.md)).
- Switching workspace never leaks data. Logout wipes all local data for that connection.
- Agents can reply from iOS.
- Login expiry is handled mid-session.
- An out-of-range API version shows an upgrade message.
- Installed on a physical device, through a signed ad-hoc build. This was a development build until the owner accepted ad-hoc on 2026-11-05: it is closer to what ships, and needs no dev server or Apple Development certificate.

**Depends on:** Apple Developer account for device builds.

<a id="m2-status"></a>
**Status: exit criteria met**, with the limits in the [exit check](#m2-exit-check).

| Part | State |
|---|---|
| App skeleton, connections, sign-in, upgrade message | Merged, with unit tests including colliding IDs |
| Inbox and conversation | Tested by hand on an iPhone 17 simulator against a local server: live messages, reply, internal note kept from the visitor, status, assignee, restart keeps the session, sign-out clears local files |
| Attachments | Tested by hand on the same simulator: picture preview, PDF through the share sheet, photo and document upload reaching the visitor, GPS removed from photos, no copies left after upload, sign-out removes downloads. Not tried: a file near the 25 MB limit, and signing out during a download |
| Contact, tags, profile | Tested by hand on the same simulator: contact and tag edits reach the inbox. The profile is read-only, because the API has no way to change a name |
| Account deletion | Not in the app or the API. Installation admins manage people from a People page in the dashboard, and removing or deactivating someone can be undone ([ADR-0015](../architecture/decisions/0015-installation-admin-and-reversible-removal.md)). Browser tests cover the page. Tested by hand on the simulator: a removed agent's message shows "Andy Agent (Removed)" |
| Administration | Installation admins manage people, workspaces, and websites from the dashboard, and workspaces have only supervisors and agents. No invitations ([ADR-0016](../architecture/decisions/0016-installation-admin-replaces-workspace-managers.md)). Replaces the invitation flow that M1a was checked against |
| One installation, switching workspace | No way to add a second installation ([ADR-0014](../architecture/decisions/0014-one-installation-in-the-app.md)). Tested by hand on the simulator against a local server: two workspaces each show only their own conversation, switching works both ways, and sign-out returns to the address screen |
| Session ended | A session that no longer exists on the server shows the sign-in screen with the address and email kept. Tested at launch, and on real Cloudflare while the app was open: it goes to sign-in on its next request, and until then keeps showing the cached list |
| Real Cloudflare | A fresh `oc deploy` passed the [API and simulator checks](../architecture/cloudflare-validation.md#milestone-2-on-real-cloudflare-2026-11-05), including priority, typing in both directions, a file just under 25 MB, and a session ending while the app was open |
| Physical device | `fastlane ios device` makes a signed ad-hoc build, and `fastlane ios install` put it on an iPhone on iOS 27.0.1, connected by cable and unlocked. It launched and kept running. Against a fresh `oc deploy`, the owner signed in, read a visitor's message, replied, sent a photo, and returned from the background. The visitor's side was checked by script: the reply arrived, and the 3.6 MB photo downloaded intact. One device, one session |
| Push spike (S7) | A throwaway ad-hoc build got a raw 64-character APNs token on the iPhone, and two pushes sent by script through production APNs arrived, one with the app open and one after its process was killed ([result](../architecture/cloudflare-validation.md#phase-0-spike-results)). `expo-notifications` is not in the app yet, so the normal app cannot receive push until M3 |
| Not tested yet | Sign-out during a download, an installation upgraded with existing data on real D1, and email delivery of a new account link |

<a id="m2-exit-check"></a>
### M2 exit check

| Criterion | Evidence | Limit |
|---|---|---|
| Connects by address, and signing in to another replaces it, with colliding IDs | Unit tests, including identical IDs. Address and sign-in by hand on the simulator and on an iPhone | Colliding IDs have only unit tests |
| Switching workspace never leaks. Logout wipes that connection's data | By hand on the simulator against a local server | Not repeated on a phone. Sign-out during a download is untested |
| Agents can reply from iOS | A supervisor replied and sent a photo from an iPhone, and the visitor's side received both. An agent's reply passed by script on real Cloudflare | The phone test used a supervisor, not an agent |
| Login expiry mid-session | A session ended on the server sends the app to sign-in on its next request, on real Cloudflare on the simulator | Tested by ending the session on the server, not by waiting for the login to expire |
| Out-of-range API version shows an upgrade message | Unit tests, and both messages seen on the simulator against a fake server reporting `v2` and `v0` | Seen on the address screen only, not on the launch check of an existing connection |
| Installed on a physical device | Signed ad-hoc build on one iPhone on iOS 27.0.1 | One device |

Push is M3, so an agent gets no alert while the app is closed. Before anyone relies on the app:

- Not tested: an installation upgraded with existing data on real D1, and email delivery of a new account link.
- Not done: App Store submission, and confirming that Apple accepts the app without account deletion under guideline 5.1.1(v).

## M3: Relay and push (L)

`packages/notification-protocol`. Relay Worker, with D1, `RelayGuard`, `ApnsCredential`, delivery queue, and APNs transports. Registration, grants, tokens. Installation fan-out and preferences. App registration, relay allowlist, and deep links. Relay operator metrics.

**Exit (spec Phase 3, plus)**

- A visitor message yields a push on the correct devices, including several devices for one member, and devices on two different installations.
- Invalid tokens are removed, and transient failures retried, using the mock for each APNs reason and spot checks against production APNs on an ad-hoc build, because the key is production only ([S7](../architecture/cloudflare-validation.md#phase-0-spike-results)).
- Replayed, stale, tampered, and unsigned requests are rejected, with one test per signed field.
- Reused grant rejected. Non-allowlisted relay refused by the app.
- A schema test proves the relay cannot hold content.
- **Relay offline: messaging works and pushes catch up, or expire.**
- The same relay build runs in `private` mode against a test Apple identity.

**Depends on:** S1 result, Q5, Q7, Q8.

<a id="m3-status"></a>
**Status: exit criteria met, except a second Apple identity**, with the limits in the [exit check](#m3-exit-check). Q5 and Q7 are [answered](../architecture/open-questions.md), and Q8 waits for App Store submission.

| Part | State |
|---|---|
| APNs transport | Transports, `ApnsCredential`, handling of each APNs answer, and a self-check. [Tested on real APNs](../architecture/cloudflare-validation.md#apns-from-a-worker-with-a-real-key-2026-11-05) with a fake device token, so nothing has reached a phone from a Worker yet |
| Relay requests | Signed request checks, `RelayGuard`, and registering installations and workspaces, [tested on real Cloudflare](../architecture/cloudflare-validation.md#relay-requests-on-real-cloudflare-2026-11-05). Key rotation is not built |
| Devices | Single-use grants, device registration, token rotation, and unregistering, on the relay. Tokens are encrypted at rest. Tested on real Cloudflare with fake tokens. The installation does not issue grants yet |
| Relay delivery | Accepting notifications, quotas, the queue, retries, each APNs answer, and the fixed payload, on the relay. Tested on a real queue and real APNs with a fake device token, so nothing has reached a phone from a Worker yet |
| Installation side | Signing key, discovery, lazy registration, grants, subscriptions, preferences, [fan-out](../architecture/background-jobs.md#push), and removal on losing access. [Tested on real Cloudflare](../architecture/cloudflare-validation.md#push-from-an-installation-on-real-cloudflare-2026-11-05) with fake device tokens. Nothing triggers `conversation_transferred`, `mention`, or `conversation_updated` yet: mentions do not exist in the product, and a transfer is sent as `conversation_assigned`. Subscriptions are not tied to a session, so ending one session leaves that device subscribed while another session lives |
| App | Registration with a build-time relay allowlist, token changes, opening a conversation from a notification, hiding a banner for the conversation on screen, notification settings, and unregistering on sign-out. [Tested on one real iPhone](../architecture/cloudflare-validation.md#on-a-real-iphone). The official variant allows only the managed relay. Not exercised on a phone: a real token change, a sign-out while offline, and several devices. Those are covered by tests with fakes |
| Exit check | [Done](#m3-exit-check) |

**Security review:** full relay threat model, ideally external. Not done.

<a id="m3-exit-check"></a>
### M3 exit check

| Criterion | Result | Evidence |
|---|---|---|
| A visitor message yields a push on the correct devices | **Met on one iPhone.** Several devices and two installations are shown with fake tokens and tests, not real phones | [iPhone](../architecture/cloudflare-validation.md#on-a-real-iphone), [live checks](../architecture/cloudflare-validation.md#relay-offline-private-mode-and-a-second-installation), `delivery.test.ts` |
| Invalid tokens removed, transient failures retried | **Met**, with the mock for each APNs reason, and production APNs for a fake token | `delivery.test.ts`, [APNs check](../architecture/cloudflare-validation.md#apns-from-a-worker-with-a-real-key-2026-11-05) |
| Replayed, stale, tampered, and unsigned requests rejected, one test per signed field | **Met** | `requests.test.ts` |
| Reused grant rejected. Non-allowlisted relay refused by the app | **Met**. The reused grant also on real Cloudflare | `devices.test.ts`, `registrar.test.ts` |
| A schema test proves the relay cannot hold content | **Met** | `requests.test.ts`, `devices.test.ts`, `delivery.test.ts` |
| Relay offline: messaging works and pushes catch up, or expire | **Met.** Catching up on real Cloudflare, expiry in tests | [Live checks](../architecture/cloudflare-validation.md#relay-offline-private-mode-and-a-second-installation), `push.test.ts` |
| The same relay build in `private` mode, against a test Apple identity | **Partly met.** Private mode works on real Cloudflare, but with the same Apple key. A second identity needs a second Apple Developer account, or an independent reviewer's | [Live checks](../architecture/cloudflare-validation.md#relay-offline-private-mode-and-a-second-installation) |

**Limits**

- **The managed relay is in private mode**, at `openchat-relay.orangolabs.com`. Opening it needs legal review of terms and a privacy policy ([Q5](../architecture/open-questions.md)). It has been checked end to end with a fake device token, and no phone has used it yet, because the phone test used a temporary relay.
- **Not built:** rotating an installation's signing key or `RELAY_TOKEN_KEY`; alerts on delivery. `/health/notifications` was built in M6. Since 2026-11-11, `oc relay stats` gives the operator counts, and `oc relay block` cuts off an installation.
- **Triggers missing:** `mention`, because mentions do not exist; `conversation_transferred`, sent as `conversation_assigned`; `conversation_updated`.
- **Not measured:** throughput; the relay's rate limit bindings on real Cloudflare; the daily self-check firing from cron.
- **Not exercised on a phone:** a real token change, sign-out while offline, and more than one device.
- Subscriptions are not tied to a session, so ending one session leaves that device subscribed while another session lives.
- Push text is English only.

## M4: Email and automation (L)

Provider abstraction. Templates. Rule model, cron sweep, and evaluation with `automation_runs`. Consent capture, unsubscribe, and suppressions. Email is for follow-ups and account email only ([A15](../architecture/spec-review.md#amendments-to-the-specification)). The operator page for failed jobs, and contact export and erasure, moved to M6.

**Exit (spec Phase 4, plus)**

- A qualifying inactive conversation sends one follow-up, even with duplicate deliveries and overlapping sweeps.
- A browser disconnect alone triggers nothing.
- Unsubscribed contacts and those without consent are excluded, checked immediately before sending.
- Failed jobs are recorded with IDs only, in `failed_jobs`. A page to see and replay them moved to M6.
- A provider outage does not affect messaging.

**Depends on:** Q12, Q13.

**Status: exit criteria met**, with the limits in the [exit check](#m4-exit-check).


| Slice | State |
|---|---|
| Email sending | Done. Its alerts to members were removed again, by the owner's decision |
| Consent and unsubscribe | Done. [Tested on real Cloudflare](../architecture/cloudflare-validation.md#follow-up-email-on-real-cloudflare-2026-11-06) |
| Follow-up automation | Done. [Tested on real Cloudflare](../architecture/cloudflare-validation.md#follow-up-email-on-real-cloudflare-2026-11-06) |
| Transcripts, operations page, export and erasure | Dropped from M4 by the owner. Export, erasure, and the operations page are in M6 |
| Exit check | [Done](#m4-exit-check) |

<a id="m4-exit-check"></a>
### M4 exit check

Run on 2026-11-06 on a temporary installation, since removed, sending through Cloudflare Email Sending from `no-reply@holfun.com` to an outside Gmail address. Two workspaces, Acme Test and Beta Test, each had a follow-up rule of 5 minutes.

| Criterion | Result | Evidence |
|---|---|---|
| A qualifying inactive conversation sends one follow-up, even with duplicate deliveries and overlapping sweeps | **Met.** On real Cloudflare, each consenting visitor got exactly one follow-up per quiet period, sent about a minute after it was due, and a new public message started a new one. Duplicates and overlapping sweeps are shown in tests | [Live check](../architecture/cloudflare-validation.md#follow-up-email-on-real-cloudflare-2026-11-06), `follow-ups.test.ts` |
| A browser disconnect alone triggers nothing | **Met.** A visitor socket opened and closed, and nothing was queued or sent until the wait had passed. Nothing in the follow-up path reads sockets | Live check, `follow-ups.test.ts` |
| Unsubscribed contacts and those without consent are excluded, checked immediately before sending | **Met.** A visitor who did not tick the box got nothing. The owner unsubscribed from the Acme email: the page confirmed it, Acme listed the address, and Acme's next quiet period sent nothing, while Beta went on sending | Live check, `follow-ups.test.ts`, `email-consent.test.ts` |
| Failed jobs are recorded with IDs only | **Met** in tests. On real Cloudflare the one failure recovered by retry, so nothing reached `failed_jobs` | `api.test.ts` |
| A provider outage does not affect messaging | **Met.** With the sender address broken, the follow-up failed and retried, while a supervisor and the visitor kept messaging. Restoring it sent the follow-up 13 seconds later, once | Live check |

**Limits**

- **Email has two uses only**, by the owner's decision ([A15](../architecture/spec-review.md#amendments-to-the-specification)): follow-ups and account email. No alerts to members, transcripts, or weekly summary.
- **One fixed template**, with no message text. It cannot be edited per workspace yet.
- **A new rule, or a shorter wait, reaches a conversation only after its next public message.**
- **Gmail did not show its own Unsubscribe button**, which it keeps for senders it treats as bulk mail. The unsubscribe link in the body works, and the `List-Unsubscribe` headers reached Gmail, but one-click from a mail app has not been seen working.
- **Not seen on real Cloudflare:** `E_RECIPIENT_SUPPRESSED` after a bounce or complaint, and bounces or complaints reaching our own list, since subscribing to Cloudflare's events is not built.
- **A crash between sending and recording** leaves that email unsent, and an answer lost after Cloudflare accepted a send can send twice, because Cloudflare documents no idempotency key.
- **Not measured:** the daily sending limit, and delivery to mail providers other than Gmail.
- **Moved to M6:** contact export and erasure, and a page to see and replay failed jobs.

## M5: Independent deployment (L)

Polished CLI: `deploy`, `upgrade`, `relay deploy`, `relay set-apns`. White-label variant system and build profiles. Complete self-hosting and iOS guides. Upgrade test from the previous tag in CI.

**Exit (spec Phase 5)**

- **Run by someone who did not build it, following only the documentation:** deploys the backend and a relay, and builds a signed app under a separate Apple account, with push working and no managed credentials.
- The official app still connects to that installation, without push and with a clear explanation.
- Upgrade test passes, including rollback.

**Status**

| Slice | State |
|---|---|
| `oc relay deploy`, `set-apns`, `allow`, `check` | Built. Tested with a fake Wrangler, and on real Cloudflare with a real key ([validation](../architecture/cloudflare-validation.md#relay-cli-on-real-cloudflare-2026-11-06)) |
| `oc upgrade` and `oc rollback`, with a CI upgrade test from v0.1.0 | Built. The CI test runs both versions on local D1. The commands are tested with a fake Wrangler and on real Cloudflare |
| White-label variant template and `oc app variant` | Built: `oc app variant`, a check of every variant before a build, and an App Store lane beside the ad-hoc one. Locking an app to one installation is not built |
| Self-hosting guide, to be followed literally | Written: [self-hosting.md](../operations/self-hosting.md), with two paths: the backend with the official app and managed relay, which most people will want, or also your own relay and app. Its Cloudflare steps were followed from a fresh clone on real Cloudflare |
| Exit check | **Accepted by the owner on reading the guide, 2026-11-06, without running it.** See [below](#m5-exit-check) |

<a id="m5-exit-check"></a>
**Exit check.** The owner read the guide and accepted M5 without following it. So the first criterion, someone who did not build it following only the documentation, has **not been demonstrated**. What has been checked:

| Criterion | Evidence | Gap |
|---|---|---|
| Backend and relay from the documentation | The guide's Cloudflare steps, followed from a fresh clone ([validation](../architecture/cloudflare-validation.md#self-hosting-guide-followed-on-real-cloudflare-2026-11-06)) | Followed by the person who wrote them |
| A signed app with push, no managed credentials | Each command run separately: a relay with a real key that Apple accepted, an installation admitted and granted, a variant read by Expo, and signed ad-hoc and App Store builds of the official variant | No app was built from a new variant, no new bundle ID was registered, and no push reached a phone through an independent relay. A separate Apple account was never used, and the owner's team is at its limit of two APNs keys, so a test would reuse one |
| The official app without push, explained | The app's status text, and its test for a relay not in its build | Not seen on a phone against an independent relay |
| Upgrade test, including rollback | Passes in CI from v0.1.0, and was run on real Cloudflare | None |

Before the official app or the managed relay is opened to others, someone other than its author should follow the guide end to end.

## M6: Hardening and release (M)

Configurable relay limits, so that the managed relay can open to everyone, [built](../notification-relay/protocol.md#rate-limits). Contact export and erasure, which must also delete `email_unsubscribe_links`, [built](../architecture/data-model.md#contact-export-and-erasure). A page to see and replay failed jobs, [built](../architecture/background-jobs.md#failure-monitoring). Retention settings, [built](../architecture/data-model.md#retention). Audit log UI, [built](../architecture/security.md#audit-log). Accessibility pass on widget and dashboard, [done](../architecture/accessibility.md), checked by axe-core in end-to-end tests and by hand, without a screen-reader user's review. Widget translations, [built](../architecture/widget.md#languages), awaiting review by native speakers. Monitoring guides and alert recommendations, with the operator health checks, [built](../operations/monitoring.md). Backup and restore rehearsal, [done](../operations/backup-and-restore.md#rehearsal) with `oc backup` and `oc restore`; it found that Wrangler's export does not load as written. Security review, [done on 2026-12-05](../architecture/security-review-2026-12.md). App Store submission: the app's notices and About screen [built](../operations/licensing.md#the-apps-notices), App Store profiles for the app and its extension, and builds uploaded to TestFlight. The [demo installation and submission pack](../ios-build/app-store-submission.md) are ready. Submitting for review waits on the owner: the privacy policy in force, the App Privacy and export answers, and screenshots. TestFlight build 2 is named OpenChat. Licence checks, [built](../operations/licensing.md#what-ci-checks): every component's shipped third-party code against its licence, and a DCO in place of a CLA, required on `main`; with them, the AGPL source offer in the dashboard and discovery, with `--source-url` for a changed installation. Whether that offer must also reach widget visitors is for the owner's legal review. Public documentation, [written](../guide/README.md): a user guide for the inbox, administration, the widget, and privacy, with [known issues](../known-issues.md) published. `security.txt` and a disclosure policy, [built](../architecture/security.md#disclosure), with [SECURITY.md](../../SECURITY.md); the good-faith research statement needs the owner's legal review.

**Exit:** both acceptance journeys in spec §20 are demonstrated end to end on production infrastructure, with recordings or logs. Known issues published.

<a id="m6-exit-check"></a>
**Exit check, 2026-11-13.** Journey 1 was run end to end on real Cloudflare, with OpenChat 0.2.1 and TestFlight build 2 on the owner's iPhone. Journey 2 was **not demonstrated**, as the owner decided, for the reasons in the [M5 exit check](#m5-exit-check). Known issues are [published](../known-issues.md).

Two installations were deployed with `oc deploy`, each with its own Worker, D1, queues and R2. Installation A, "Acme Support", used Cloudflare Email Service from `no-reply@holfun.com`, the managed relay, and a 5 minute follow-up rule. Installation B, "Beta Helpdesk", was a separate deploy. The visitor and the agent used real Chromium. The evidence is in [m6-exit-check/](m6-exit-check/): [setup.txt](m6-exit-check/setup.txt), [journey.txt](m6-exit-check/journey.txt), and screenshots.

| Journey 1 step | Result | Evidence |
|---|---|---|
| 1. A developer deploys | **Done.** `oc deploy` of A, from 09:33 UTC | `setup.txt` |
| 2. Workspace and website | **Done.** The deploy created each workspace. The website was registered through the admin API, with an allowed origin | `setup.txt` |
| 3. Embed the widget | **Done,** with the `widget.js` script tag added to a page on the website's allowed origin. That page was the installation's own, not a separate customer site | [screenshot](m6-exit-check/1-visitor-sends.png) |
| 4. A visitor starts a conversation | **Done,** 10:01:21 | `journey.txt` |
| 5. The agent sees it in the dashboard | **Done.** It appeared live in the inbox as one unread conversation. The delay was not timed, because the list shows no message text to wait for | [screenshot](m6-exit-check/2-agent-replies.png) |
| 6, 7. The agent replies, and the visitor sees it live | **Done.** The reply was in the widget about 0.4 s after it was sent, with no reload | [screenshot](m6-exit-check/3-visitor-sees-reply.png) |
| 8. Push on iOS | **Done** on B. A notification for a visitor's message reached the iPhone through the managed relay, showing the message text, decrypted on the phone ([ADR-0017](../architecture/decisions/0017-encrypted-notifications.md)). The owner reported it; its delay was not timed | `journey.txt` |
| 9. Reply from the app | **Done** on B. The visitor's widget showed the reply live about 80 s after the visitor's message, which includes the owner's time to read and type | [screenshot](m6-exit-check/4-visitor-on-b-sees-iphone-reply.png) |
| 10. Email follow-up | **Done.** The visitor left an email with consent and closed the widget. One follow-up was sent at 10:08:22, about 28 s after it was due, and reached the owner's Gmail inbox | `journey.txt` |
| 11. A second, independent installation | **Done.** B is a separate deploy, with nothing shared with A but the managed relay | `setup.txt` |
| 12. The official app connects to both | **Done one at a time.** The owner signed in to A, then signed out and signed in to B. The app holds one installation at a time, by the owner's decision in [ADR-0014](../architecture/decisions/0014-one-installation-in-the-app.md), so the brief's wording is met only in that sense | `journey.txt` |

Also seen: while the owner replied from the phone, B's widget said "We are away", because no dashboard was open when the widget loaded. This follows the [realtime design](../architecture/realtime.md) and is listed in [known issues](../known-issues.md#the-widget). Not covered by this check: other browsers than Chromium, a phone on a slow network, and a second iPhone.

**M6 status.** Journey 1 is demonstrated and journey 2 is not. The security review was [finished on 2026-12-05](../architecture/security-review-2026-12.md), and the apps are on the App Store and Google Play. Still open, for the owner: legal review of the drafts, and someone other than the author following the self-hosting guide.

## M7+: Advanced features

Spec Phase 6 list, plus search (FTS5), webhooks, inbound email, and signed visitor identity. A Notification Service Extension, once listed here, shipped early with [ADR-0017](../architecture/decisions/0017-encrypted-notifications.md). Prioritise from user feedback.

The first, the AI assistant from the README's roadmap, is designed in [ADR-0022](../architecture/decisions/0022-ai-assistant.md), accepted on 19 November 2026, in three steps, each with its own exit check. All three are built.

### Help centre step 1 exit check

Articles and the public page ([ADR-0023](../architecture/decisions/0023-help-centre.md)). Run on a throwaway installation on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#help-centre-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| A supervisor publishes articles in two languages | Yes, in English, German and Japanese, with collections, an image and translations linked |
| A visitor finds them by search, including in Japanese | Yes |
| Drafts never reach visitors | Tests: pages, search and the sitemap read only published articles |
| Nothing a writer types runs on a visitor's page | Tests: the renderer escapes HTML and drops unsafe links and outside images; pages have no script |
| A change shows at once, though pages are cached | Yes; tests include an address passing to another website |
| Search stays fast at the limit | 38 to 55 ms in D1 over 1,000 articles of 20,000 characters |
| Tenancy | Isolation harness covers the 12 new routes |

Limits: search matches words, not meaning; no custom domain; translations need native review.

### Help centre step 2 exit check

Draft with AI ([ADR-0023](../architecture/decisions/0023-help-centre.md)). Run on a throwaway installation on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#draft-with-ai-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| A website and a PDF become reviewable drafts in two languages | Yes: 20 drafts in English and 20 in Japanese, from openchat.run and a PDF; and 4 in German from the PDF alone |
| No invented links | Yes: every link was in the material. Tests: links and addresses not in the material are removed, and images too |
| Nothing is published by itself | Tests: every drafted article is a draft |
| Files are not kept | Removed when a run ends; the hourly sweep removes those of a run that stops |
| Repeats write nothing twice | Tests |
| Tenancy | Isolation harness covers the 3 new routes |

Limits: AI can be wrong, and every draft needs checking; titles in some languages read poorly; scanned PDFs have no text to read.

### Help centre step 3 exit check

The widget's Help tab ([ADR-0023](../architecture/decisions/0023-help-centre.md)). Run on a throwaway installation on real Cloudflare on 20 November 2026, with the real widget in Chromium on a page at an allowed origin:

| Criterion | Result |
|---|---|
| Visitors search and read articles in the widget, in their language | Yes: a Japanese browser saw the Japanese article, an English one the English articles grouped by collection, and French fell back to English. Search found words in both |
| Still need help? starts a conversation the team can trace | Yes: the inbox showed "Came from the help article “How returns work”". A made-up article ID was stored as nothing |
| Only published articles of this website, from allowed pages | Yes: another origin got 403. Tests: drafts and another website's articles are 404 |
| Article HTML is safe in the panel | It is the allow-list HTML from step 1; links and images are made absolute on the installation |
| Phone, dark mode, accessibility | Seen on a 390-pixel phone in dark mode. axe finds nothing in the list or an article, in light and dark |
| Within budget | `chat.js` is 28,114 bytes gzipped, of 40,960 |

Limits: the list is in order, not by most read; the tab can take 30 seconds to appear or change. During setup, publishing an article seconds after the database was created answered 404 once; it worked on retry and did not happen again in 8 tries.

### Help centre step 4 exit check

Published articles in the AI assistant ([ADR-0023](../architecture/decisions/0023-help-centre.md)). Run on a throwaway installation with the assistant on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#help-articles-in-the-assistant-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| Published articles become a source, with a link to their page | Yes, including articles published before the assistant was set up. Answers came in English and German from English articles |
| Drafts never do | Tests |
| A change is followed | Yes: the new text answered within 2 minutes, and the old text never again |
| Unpublishing removes the vectors | Yes: out of answers at once, and 0 vectors left in Vectorize a minute later. Deleting the same |
| A late job cannot put back an old version | Tests |
| Without Workers AI nothing changes | Tests: publishing and saving work, and nothing is read |

Limits: for a minute or two after an edit, the article answers nothing, as with sources. The model can add a detail an article does not say. The Help tab still searches by words.

All four steps of ADR-0023 are built. Next: automatic translation ([ADR-0024](../architecture/decisions/0024-automatic-translation.md)).

### Translation step 1 exit check

Languages ([ADR-0024](../architecture/decisions/0024-automatic-translation.md), [data model](../architecture/data-model.md#languages)). Run on a throwaway installation on real Cloudflare on 20 November 2026:

| Criterion | Result |
|---|---|
| The visitor's language is stored | Yes: a browser in German stored `de`; one in Russian, which the widget does not speak, stored `ru-RU` while the widget spoke English |
| The inbox shows it, and a supervisor can correct it | Yes, shown as "Russian (Russia)", corrected to German, with a `language_changed` event. Agents are refused (tests) |
| A member's language is kept on the server | Yes: a browser in Japanese set the account to Japanese; a new browser in English then opened in Japanese; choosing English set the account to English |

Limits: nothing is translated yet. The apps neither show the visitor's language nor write the member's until step 4. A supervisor's picker offers OpenChat's eleven languages and the one stored; the API takes any tag. The device used last decides the account's language.

### Translation step 2 exit check

Visitors' messages translated for the team ([ADR-0024](../architecture/decisions/0024-automatic-translation.md), [background jobs](../architecture/background-jobs.md#translations-job)). Run on a throwaway installation with Workers AI on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#automatic-translation-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| Off until a supervisor turns it on, audited | Yes (tests for agents and the audit row) |
| A visitor's message is translated into members' languages | Yes: German, Japanese and Traditional Chinese into English with m2m100, and German and Russian with Llama 3.3 |
| Members see it labelled, with the original one tap away | Yes: "Translated from German · Show original", and "Translating…" until it arrived 2.7 seconds after sending, without a reload |
| Translate on request | Yes: Japanese, French and Traditional Chinese in about 1.2 seconds; a stored one at once |
| A visitor cannot steer it | m2m100 only translates. Llama 3.3 translated an instruction to answer PWNED rather than obeying it |
| Visitors never see translations | Tests: not in their messages, and the event never reaches their room |
| Daily limit, erasure, export | Tests for the limit; on real D1, erasure removed the contact's translations and export listed them as `machineTranslations` |

Limits: m2m100 translates plainly, sometimes wrongly, and writes Simplified Chinese for readers of Traditional. Members' replies are not translated yet (step 3), and the apps show no translations (step 4). Not offered on OpenChat Cloud.

### Translation step 3 exit check

Members' replies translated for visitors ([ADR-0024](../architecture/decisions/0024-automatic-translation.md)). Run on a throwaway installation with Workers AI on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#translated-replies-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| A reply goes out in the visitor's language | Yes: English replies sent in German and Japanese with Llama 3.3, about 1.4 seconds each, a link kept exactly |
| The member sees their own words, the visitor sees a label | Yes: "Sent translated · Show what was sent" in the dashboard; "Automatisch übersetzt · Original anzeigen" in the widget, live, with the English marked `lang="en"` |
| Nothing goes out untranslated without the member choosing | Tests: a failed translation, the daily limit, or no Workers AI sends nothing; **Send untranslated** sends the words as written, under the same client ID |
| A retry costs nothing more | Tests: a repeat of a sent reply is answered from what was stored, without calling the model |
| Notes, a visitor in the member's language, and replies without `translate` are sent as written | Tests, and on real Cloudflare for a reply without `translate` |
| The original is not a machine translation | Tests: members' lists and export keep it apart as `original` |

Limits: the apps send replies as written and show no labels until step 4. A file's name is not translated. A long reply waits up to 15 seconds.

### Translation step 4 exit check

The iPhone and Android apps (OpenChat-private #25, on this repository at 24217e0). Checked on 20 November 2026:

| Criterion | Result |
|---|---|
| Visitors' messages shown in the member's language, labelled, with the original a tap away | Yes, in the iOS simulator in light, dark and Japanese, with sample messages; "Translating…" and Translate as in the dashboard |
| Replies sent translated, and nothing sent if they cannot be | The app sends `translate: true` under the dashboard's rules, and offers Try again or Send untranslated. The server's side was verified on real Cloudflare in step 3 |
| The member's own replies show their words | Yes, "Sent translated" with Show what was sent |
| The account's language follows the device | `PATCH /me` on start when it differs |
| Older installations unaffected | Translation settings answer 404 there, and the app behaves as before |

Limits: not yet tried on a phone against a real installation; that comes with the next TestFlight and Play builds. Language names are shown in their own language in the apps.

Next, both accepted on 20 November 2026: the help centre ([ADR-0023](../architecture/decisions/0023-help-centre.md)), in four steps, then automatic translation ([ADR-0024](../architecture/decisions/0024-automatic-translation.md)), in four.

### Assistant step 1 exit check

Sources and a test panel, with no visitor-facing behaviour. Run on a throwaway installation on real Cloudflare on 19 November 2026 ([validation](../architecture/cloudflare-validation.md#ai-assistant-sources-on-real-cloudflare-2026-11-19)):

| Criterion | Result |
|---|---|
| `oc deploy --assistant` creates the index and bindings | Yes |
| A website is read, within the page limit, honouring robots.txt | openchat.run: 25 pages, 99 passages, after following its redirect to `www.` |
| Pasted text is indexed | Yes |
| Answers come from sources only, in the question's language, and it declines otherwise | Yes, in English, German, Japanese, Spanish and Chinese; it declined off-topic questions and an attempt to override its rules |
| Deleting a source removes its vectors | Yes, within 35 seconds |
| Tenancy | Isolation harness covers the six routes |
| Dashboard, light, dark and phone width | Screenshots checked |

Limits: one website tried, so `minScore` may need tuning; translations need native review; not deployed to OpenChat Cloud.

### Assistant step 2 exit check

Answering visitors. Run on a throwaway installation on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#ai-assistant-answering-visitors-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| `oc deploy --assistant` creates the assistant queues, and migration 0017 applies | Yes, after re-running a deploy that met Cloudflare's queue lag |
| A visitor gets an answer, labelled AI, in their language | Yes, English, German and Japanese, in 2 to 19 seconds |
| Handover on a request for a person, missing sources, and override attempts | Yes; the team is pushed once, at the handover (tests) |
| It stops when a member replies, notes or assigns | Yes, on real D1 for a reply; tests for the rest |
| Writes hold at commit (last message, unassigned, still enabled) | Tests |
| Widget and dashboard, light and dark | Screenshots checked |

Limits: the apps label its messages only from their next release; translations need native review; not offered on OpenChat Cloud.

### Assistant step 3 exit check

Learned answers. Run on a throwaway installation on real Cloudflare on 20 November 2026 ([validation](../architecture/cloudflare-validation.md#ai-assistant-learning-on-real-cloudflare-2026-11-20)):

| Criterion | Result |
|---|---|
| A resolved conversation becomes one general question and answer, in its language | Yes, in English, German and Japanese |
| No personal data | Names and an email address in the conversations were left out; an order-specific conversation gave nothing. The check rejects the patterns in tests |
| Only public messages are read | Tests: notes, system messages and the assistant's answers never reach the prompt |
| Nothing is used until approved, unless approval is turned off and audited | Yes; tests for turning it off |
| Approved answers are used, and rejected ones stop | Yes, within about a minute either way |
| Erasure and retention delete it and its vector | Erasure on real Cloudflare; retention in tests |
| Tenancy | Isolation harness covers the four new routes |

Limits: the personal-data check is pattern-based, so approval stays on by default; translations need native review; not offered on OpenChat Cloud.

## Mapping to spec §20

| Journey step | Milestone |
|---|---|
| 1. Developer deploys | M1a |
| 2. Create workspace, register website | M1a |
| 3 to 7. Widget, visitor, agent, reply | M1b |
| 8. Push on iOS | M3 |
| 9. Reply from iOS | M2 |
| 10. Email follow-up | M4 |
| 11, 12. Second installation, same app | M2 |
| Independence journey | M5 |
| Messaging works without a relay | M3, by test |

## Risks to the plan

| Risk | Trigger | Response |
|---|---|---|
| APNs from Workers fails (S1) | Spike or later production failure | Build `HttpGatewayTransport` before M3 |
| Hibernation or RPC behaves differently than documented (S2) | Spike | Adjust realtime design before M1b |
| D1 too slow under realistic load | M1b load test | Reduce writes, batch cursors, and revisit single database |
| scrypt too slow or memory-bound (S3) | Spike | Argon2id in WASM |
| App Review rejection | M6 | Allow time. Submit an early TestFlight build during M3 to surface issues sooner |
| Scope growth | Any time | Advanced features stay in M7+ until both journeys pass |
