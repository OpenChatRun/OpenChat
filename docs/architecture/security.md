# Security architecture

The relay's protocol and threat model are in [notification-relay/protocol.md](../notification-relay/protocol.md).

## Tenant isolation

Five independent layers, on the assumption that any one can fail. See [ADR-0004](decisions/0004-tenant-isolation.md).

| Layer | Mechanism | Catches |
|---|---|---|
| 1. Types | `WorkspaceContext` is a branded type that only the authorisation middleware can create | Forgetting to authorise |
| 2. Repositories | `repositories(ctx)` applies `workspace_id` to every query. The raw handle is private to `packages/database`. System jobs use a separate `systemRepositories` whose calls are searchable and reviewed | Forgetting the filter |
| 3. Schema | Composite foreign keys on `(workspace_id, id)`. **Tested:** a cross-tenant reference fails at the database | Bugs in layers 1 and 2 on writes |
| 4. Isolation test suite | For every route in OpenAPI, a test calls it with a valid token for workspace B against resources in workspace A and expects 404. **A new route with no case fails CI.** The suite also fails on a served route missing from the contract. It compares workspace A's rows before and after each refused request, and checks that the workspace's own owner succeeds, so a route that always answered 404 would not pass. See `services/api/test/isolation.test.ts` | Bugs on reads and writes |
| 5. Other stores | R2 keys are prefixed `w/<workspaceId>/`, and access first checks the attachment row. Durable Object names derive from verified IDs only | Non-SQL leakage |

Every request verifies, in order: identity, membership, permission, resource ownership (spec §9). Cross-tenant requests return **404**, so resource existence does not leak.

## Agent authentication

| Item | Decision |
|---|---|
| Password hash | scrypt with N=2^15, r=8, p=3 (32 MiB), one of OWASP's listed configurations. N=2^17 needs 128 MiB, which is the entire isolate limit. Parameters stored per hash for later upgrades. Timing confirmed in S3. |
| Access token | JWT, EdDSA signed, 15-minute lifetime. Claims: `sub`, `sid`, `iss = installationId`. **No roles in the token**; membership is read per request so that revocation is immediate. |
| Refresh token | Opaque, 256-bit, stored as SHA-256. Rotated on each use. Reuse of a previous token revokes the session. Lifetime 30 days, sliding; 90 for mobile. However often it is refreshed, a session ends 90 days after sign-in on the dashboard and 365 days in the app, and the person signs in again. |
| Dashboard transport | Same origin, so the refresh token is an `HttpOnly; Secure; SameSite=Strict` cookie named `__Host-oc_refresh`, so the browser accepts it only from this host, with `Path=/` and no `Domain`, and a sibling subdomain cannot set or shadow it. The name before 1.9.6, `oc_refresh` on `/api/v1/auth`, is still read and is cleared at the next refresh. The access token stays in memory. |
| Mobile transport | Bearer token. Stored in `expo-secure-store` per connection. |
| CSRF | `SameSite=Strict`, plus requiring `Authorization` on all data routes. Only the refresh route uses the cookie, and it also checks `Origin`. |
| Login throttling | Strict fixed-window counters in the `AuthGuard` Durable Object, one object per hashed key: 10 attempts per account and 50 per IP address per 15 minutes. A successful login clears the account counter. The account key is derived from the submitted email, so unknown accounts behave identically. Trade-off: anyone can lock an account out of password login for 15 minutes by failing on purpose. Reset still works, and existing sessions are unaffected. |
| Enumeration | Login, code requests and reset give identical responses and comparable timing whether or not the account exists. Login hashes against a dummy for unknown, disabled, and placeholder accounts. A reset request answers 202 before looking anything up, doing that work in `waitUntil`. |
| Refresh reuse | Rotation and reuse detection are one `batch()`. Presenting the previous token revokes that session, and only that session. One generation is kept, so an older token simply fails. Two concurrent refreshes count as reuse, so the dashboard must serialise refreshes across tabs (Web Locks), and a client that loses a refresh response signs in again. Both fail safe. |
| Email codes | [ADR-0025](decisions/0025-email-codes-and-google-sign-in.md). Offered only where the installation sends email. Asking is limited to 5 per address and 30 per IP address per hour, silently past the limit, and answers 202 before any lookup. The job holds only the user ID; the consumer makes the 6-digit code as it sends. A code is stored as SHA-256 salted with the user ID, lasts 10 minutes, works once, and a new one replaces the old. It fails after 5 wrong tries, and every try counts against the login limits above. An account also allows only 15 tries at its codes a day, whatever the number of codes asked for, so a code cannot be guessed at more than 15 tries a day; a success resets the count, and password and Google sign-in do not count towards it. Only a try while the account has a code in time with tries left counts, since no other try can succeed: guesses with no code asked for cannot use up the day. Past the limit a try is answered as a wrong code (401 `invalid_code`), not 429, so the limit does not tell whether an account exists or has a code, and an address with no code makes an equivalent limiter call. Someone who asks for codes to the owner's address and spends their tries can still stop code sign-in for that day, but only by sending the owner those emails, at most 5 an hour. An address with no account takes the same database work as one with an account. A good code marks the address verified. |
| Google sign-in | [ADR-0025](decisions/0025-email-codes-and-google-sign-in.md). Offered only with the operator's `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The server runs the OpenID Connect code flow with PKCE; state, verifier and nonce sit in an `HttpOnly`, `SameSite=Lax` cookie named `__Host-oc_google` for 10 minutes, and the return is refused unless its state matches that cookie. The `__Host-` prefix means browsers take that cookie only from this host over HTTPS, so another host under the same domain cannot plant one with its own state and return address; the return address is also checked again before a code is sent to it. The ID token comes from Google's token endpoint over TLS, so its signature is not checked, but its issuer, audience, nonce, expiry and `email_verified` are. The address is trusted only when Google owns it: a Gmail address, or one whose domain the token names as its Google Workspace domain (`hd`). Anyone can make a Google account with another domain's address and keep it after the address passes to someone else, so any other address is refused with `google_unproven_address`. It signs in only to an existing, active account with that email, counting against the login IP limit, and creates none. A phone app passes its own PKCE challenge and a return address: the verified `https://www.openchat.run/app/google-return`, which only the official app can open ([ADR-0038](decisions/0038-google-sign-in-returns-to-a-verified-address.md)). Nothing else is accepted: `openchat://`, which any app on the phone could claim, is refused from 1.19.12. It gets a one-time code, stored as SHA-256, that lasts 60 seconds and is used up by the first exchange, right or wrong. The return address also names this server in `iss` ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)), so that an app that started at another server refuses the code: a hostile server could otherwise send someone here to sign in and be handed their code. |
| Single sign-on | [ADR-0050](decisions/0050-single-sign-on.md). The operator's own OpenID Connect provider, set only on the Worker: `SSO_ISSUER`, `SSO_CLIENT_ID`, the secret `SSO_CLIENT_SECRET`, and `DATA_ENCRYPTION_KEY`. The same code flow as Google's, with its own cookie, `__Host-oc_sso`. The discovery document must name exactly the issuer that was set, and all its addresses must be `https`; requests that carry the client secret follow no redirect. An account is known by the issuer and `sub`. The email finds it only the first time, only if the provider says it is verified, and only if nobody else is linked to it. No account is created. The refresh token is sealed with the user ID as context, and `auth.sso_check` uses it about once an hour: `invalid_grant` ends the sessions single sign-on made, with their sockets and phones, and no answer for 24 hours does the same. Without a refresh token they end 12 hours after sign-in. With `SSO_ONLY=on` the server refuses every other way in, sessions made another way, and the API keys and AI tools of anyone the provider does not vouch for. Broken settings then refuse everyone, and the log says why (`sso_misconfigured`). Entra's and Okta's behaviour when a person is disabled has not been tried yet The phone app gets a one-time code at its verified address (ADR-0038), which only its PKCE verifier can exchange, and only as a single sign-on session. |
| Password reset | Limit 3 per address and 20 per IP address per hour, silently past the limit. The job holds only the user ID, and the consumer creates the token as it sends, so no token reaches a queue or `failed_jobs`. Tokens last 1 hour, are stored as SHA-256, and travel in the URL fragment so they stay out of access logs. Confirming revokes every session and every outstanding reset token and sign-in code for the user. It also removes every phone the account registered for notifications and revokes its API keys, since a thief may have added either and neither needs a session; the owner's app registers again on signing in, and the keys are in the audit log. A sign-in with the old password that is still under way makes no session. Signing out, or a refresh token used twice, removes the phones that session registered. Confirmations are limited to 20 per IP address per 15 minutes. Where the installation sends email, the account's address is then told that its password was changed, without the address or device it was changed from. |
| API keys | [ADR-0033](decisions/0033-webhooks-and-api-keys.md). `ock_` and 32 random bytes in base64url, shown once; only SHA-256 is stored, with the first 12 characters to recognise it. A key is accepted only by the middleware for `/api/v1/workspaces/...` (`requireWorkspaceAuth`), only under its own workspace (another workspace's path is 404), never on the API keys routes, and a `read` key only with GET and HEAD. Sign-in, `/me` and admin routes verify a JWT, which a key is not, so they refuse it. Every request reads the key, its member's status and the user's, so revoking, expiry, suspension, removal and disabling apply at once. A key is limited to 120 requests a minute, counted after the lookup so that made-up keys cannot use up a real one's. `last_used_at` is written at most once an hour. 10 live keys a member; supervisors see and revoke everyone's (`apiKey.manage`). `API_KEYS=off` refuses every key. |
| AI tools (MCP) | [ADR-0047](decisions/0047-mcp-server.md). OAuth 2.1 with PKCE S256 at `/mcp`. Client IDs and authorization codes are signed, not stored; a code lasts 60 seconds and only the consent page of a signed-in member makes one. Access tokens (`oat_`, 1 hour) and refresh tokens (`ort_`, rotated each time, 90 days without use) are 32 random bytes, stored as SHA-256 on an `api_keys` row. Any retired refresh token revokes the connection, with an audit entry, except the last one within 60 seconds, when the last access token still works too. Tokens work only at `/mcp`, whose tools call the same routes as an API key would, so roles, scopes, tenancy and rate limits are the same checks. Redirect addresses must be `https`, the person's own computer, or a listed editor's scheme, and match exactly, apart from the port on their own computer. The client's name is its own claim, and the consent page says so beside the host it returns to. Customers' text can carry instructions to the model: the server marks it as untrusted, read only is the default, and no tool erases, exports, publishes or changes settings |
| Webhooks | [ADR-0033](decisions/0033-webhooks-and-api-keys.md). Supervisors only (`webhook.manage`). Addresses must be `https:`, port 443, without credentials, a host name with a dot that is not an IP literal, `.local`, `.localhost`, `.internal`, `.lan`, `.home.arpa`, or the installation's host or a name under it. A Worker's `fetch` cannot reach a private network, so that is the whole check; redirects are not followed, so an address cannot lead elsewhere. The secret (`ocw_` and 32 random bytes) is sealed with `DATA_ENCRYPTION_KEY` and shown once; each request is signed `t=<s>,v1=<HMAC-SHA256(secret, t.body)>`, with a second `v1` for 24 hours after a roll. Nothing of the answer is read. Attempts are logged with the status and time, never the body. |
| Slack | [ADR-0039](decisions/0039-slack-integration.md) step 2. Supervisors only (`slack.manage`), and never with an API key, so a connection does not outlive a key. The Slack app is the installation's: `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` (a Worker secret) and `SLACK_SIGNING_SECRET` (for step 3). **Add to Slack** makes a state of 32 random bytes, stores only its SHA-256 with the workspace and the person for 10 minutes, and puts the state itself in a `__Host-oc_slack` cookie (HttpOnly, Secure, SameSite=Lax). The callback needs both: the state from Slack and the same value in the cookie, so a link to someone else's Add to Slack, opened in this browser, cannot put this person's Slack in their workspace. It then deletes the state with `DELETE ... RETURNING`, so it works once, checks it is in time and that the person is still an active supervisor, and exchanges the code at `oauth.v2.access` with the client secret and the same `redirect_uri`. Only a `bot` token is accepted. The token is sealed (see below) and never returned or logged. Bot scopes: `chat:write`, `channels:read`, `channels:join`, `channels:history` (for step 3, threads the bot started), `users:read` and `users:read.email` (step 3, to match a Slack user to a member by email); public channels only. Calls to Slack have a 10-second timeout and do not follow redirects. Disconnecting calls `auth.revoke`, then deletes the token whatever Slack answered. **From Slack** (step 3): `/api/v1/slack/events` and `/api/v1/slack/interactions` have no bearer token. Each request must carry `X-Slack-Signature`, `v0=` and the HMAC-SHA256 of `v0:<timestamp>:<raw body>` with `SLACK_SIGNING_SECRET`, compared in constant time, and an `X-Slack-Request-Timestamp` within five minutes; nothing is parsed before that, and bodies over 1 MB are refused. Without the secret both answer 404. An event acts only on a thread OpenChat started (its channel and `thread_ts` in `slack_threads`, for that Slack team), and each event ID is kept a day so a repeat does nothing. The person is found by asking Slack (`users.info`) for their email address and matching an active member, not removed, whose account is not disabled; their own workspace context then applies, so their role's rules hold, and they are refused with an ephemeral message otherwise. The address is not stored or logged. A button press is acted on for the conversation whose Slack message it was pressed on, never one named in the request. `app_uninstalled`, and `tokens_revoked` naming bot tokens, delete every connection to that Slack team. |
| Signing keys | `AUTH_SIGNING_KEY` is JSON: `{ active: { kid, privateKey, publicKey }, retired?: [{ kid, publicKey }] }`. To rotate, move the old key to `retired` and remove it once its tokens have expired, after 15 minutes. |

## RBAC

| Capability | Installation admin | Supervisor | Agent |
|---|---|---|---|
| View and reply to conversations, add notes | Only after joining | Yes | Yes |
| Assign to self | Only after joining | Yes | Yes |
| Assign to others, transfer | Only after joining, as a supervisor | Yes | Own only |
| Merge contacts, delete tags | Only after joining, as a supervisor | Yes | No |
| Correct a visitor's language | Only after joining, as a supervisor | Yes | No |
| Manage canned responses (later) | Only after joining, as a supervisor | Yes | No |
| Manage people and the admin role, and assign them to workspaces | Yes | No | No |
| Create and rename workspaces. Manage websites, and later automation and email settings | Yes, without joining | No | No |

**Supervisor and agent are workspace roles. Installation admin is a flag on the account**, and there is no owner or admin inside a workspace ([ADR-0016](decisions/0016-installation-admin-replaces-workspace-managers.md)). Being an admin gives no read access to a workspace: without a membership it gets 404 there, and adding yourself leaves an audit row. Every admin has power over every workspace, so each company runs its own installation.

`packages/auth` holds the workspace roles as pure data and functions, with a table-driven test. It gives an early 403. Admin changes are decided in SQL at commit, so a role taken away mid-request counts.

## Workspaces and accounts

| Item | Decision |
|---|---|
| Creating a workspace | Only an installation admin. Nobody joins it by creating it. The first workspace and admin come from the CLI. |
| Creating an account | Only an installation admin, or the CLI for the first one. There is no signup and there are no invitations. |
| New account link | Created as the email is sent, so no token reaches a queue, and stored as SHA-256. Lasts 7 days. |
| New account limit | 30 per admin per hour, because each one sends an email to any address. |
| Removing and deactivating | Nobody can delete an account. Removing a member, or deactivating an account, ends access and can be undone, and the person's messages keep their name ([ADR-0015](decisions/0015-installation-admin-and-reversible-removal.md)). |
| Allowed origins | Exact origins only: no wildcards or paths, and plain HTTP only on the local machine. |

## Visitor authentication

The `websiteKey` is **public by design** and grants only the ability to ask for a visitor session.

```text
POST /api/v1/widget/sessions { websiteKey, refreshToken? } + Origin header
  -> check Origin against the website's allowed list
  -> returns a visitor access token (JWT, 1 hour, aud = "visitor", claims: visitorId, websiteId, workspaceId)
     and a long-lived visitor refresh token (opaque, hashed in D1; it stops working after 180 days unused)
```

| Control | Notes |
|---|---|
| Origin allowlist | A control against *other websites embedding the widget*. **Not authentication:** any script can forge the header. Do not rely on it for anything else. |
| Token scope | Can touch only this visitor's conversations. Internal notes filtered by `visibility` in SQL, in a repository of its own that has no way to return them. The audience claim keeps visitor and agent tokens from working in each other's routes. |
| Replays | A replayed `clientMessageId` returns a message only if this visitor sent it. An ID already used by anyone else answers 409, because returning that message could reveal an internal note. |
| Agent names | Hidden from visitors unless the website sets `showAgentNames`. |
| Storage | `localStorage` on the host site. With `data-consent="pending"` on the script tag, everything stays in `sessionStorage` until the page calls `window.OpenChat.grantConsent()`. An XSS bug on the host site can read it, but it only exposes that visitor's own chat. |
| Rendering | Message content is only ever a text node, in a Shadow DOM. The colour from settings is validated, and applied through the CSSOM. |
| Host page policy | A site with a CSP allows the installation for `script-src` and `connect-src`. The loader passes its nonce on to the chat bundle, and styles do not need `style-src`. A website that requires Turnstile also allows `https://challenges.cloudflare.com` for `script-src` and `frame-src`. |
| Turnstile | Optional per website, with installation-level keys, so the Cloudflare widget's hostnames must list every website that uses them. A passed token counts only if Cloudflare says it was solved on the host of the page starting the session, because Cloudflare passes a token from any site that carries the site key. Checked when a new visitor session starts, not per message, because the session is what the rate limits count. A known visitor resumes with no check. If Cloudflare cannot answer, or the keys are wrong or gone, new visitors get 503: it fails closed, and existing visitors carry on. The script loads only when a new visitor first writes on a website that opted in. |
| Abuse controls | Strict counters in the `AuthGuard` Durable Object: 120 requests a minute per visitor, checked before the database. 20 messages a minute per visitor, 600 per website, and 1,200 other writes per website. 30 sessions an hour per IP address, and 3,000 per website. Ten sockets per visitor in a room. **Nothing yet caps total stored data**, per [the review](security-review-m1b.md#gaps-to-close-later). The [review before 1.0](security-review-2026-12.md) lists what is still open. The rate limit binding would be cheaper but is approximate; the load test decides whether to switch. Trade-off: a flood can use up a website's allowance and hold up its real visitors, though not other websites; quotas on attachments per visitor and per day; optional Turnstile on the first message. Also 60 messages a minute per address, 20,000 per website a day, and 4,000 characters a message, which the operator can change for the whole installation. Every limit by address counts an IPv6 /64 as one address. See [abuse limits](../operations/abuse-limits.md). |
| Identity upgrade | Email provided by a visitor is unverified, and never merges into an existing contact automatically. Otherwise anyone could type a customer's email and read their history. Merging is a supervisor's action, by hand ([ADR-0037](decisions/0037-merging-contacts.md)), and so are its possible duplicates, which are only suggestions. **A returning visitor only sees history tied to their own visitor token**, or, once a supervisor merged their contact with another, that contact's website chats on the same website, never its other channels or websites. |
| Signed identity (later) | A host site can pass an HMAC of its user ID, signed server-side, to link identities safely. |

## Attachments

Uploads stream through the Worker to R2 ([ADR-0008](decisions/0008-attachment-transfer.md)).

| Control | Detail |
|---|---|
| Name | The extension must match the declared type, because people open saved files by name. Characters that reorder or hide text are removed |
| Type check | Allowlist by declared type *and* first bytes: PNG, JPEG, GIF, WebP, PDF, ZIP, DOCX, XLSX, PPTX, plain text, and CSV. Text has no signature, so it must have no NUL byte and must not start with `<` |
| Blocked types | HTML, SVG, XML, and script types, in either direction |
| WhatsApp's files | Fetched by a job from Meta, never uploaded through OpenChat: only from Meta's hosts, with the business's token, within 25 MB. The same check of type, first bytes and name, with voice notes, audio and video (Ogg, MP3, AAC, AMR, M4A, MP4, 3GP) added for them alone. Those are only ever downloaded, never shown inline. Anything else is not kept, and the message says so ([ADR-0026](decisions/0026-whatsapp-channel.md)) |
| Size | 25 MB, below the Cloudflare request limit of 100 MB. Not yet configurable per workspace. The declared length is enforced by the stream |
| Claiming | A message can name only files its sender uploaded to that conversation, in the last 23 hours, not yet on a message. Checked in SQL in the insert, so a bad ID means no message. Visitors can upload only into an existing conversation, 20 files an hour, and 500 an hour per website |
| Download | Normal auth only, with the token in a header, so that no file has a URL that works on its own. Clients fetch a file and show it from a `blob:` URL. A visitor gets only files on public messages in their own conversations |
| Response headers | `Content-Disposition: attachment` (inline only for an allowlist of raster images), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: no-store` |
| Orphans | Unattached uploads deleted after 24 hours, hourly, 200 at a time. A message cannot claim one past 23 hours, so a send cannot race the sweep |
| Bucket | Private. No public access or custom domain on it |
| Malware scanning | Future integration through a hook in `attachment.process` |

The iOS app, which is not in this repository, removes metadata, including location, from photos before upload, and sends documents unchanged. The server does not rely on it: it treats every upload as untrusted.

## Secrets

| Secret | Where | Rotation |
|---|---|---|
| `AUTH_SIGNING_KEY` (Ed25519) | Worker secret | Key ID in the JWT header; two active keys during rotation |
| Socket tickets | Signed with the access token key | One key to rotate. Tickets carry `aud: 'realtime'`, last 30 seconds, and neither kind of token is accepted as the other. A ticket can be used more than once while it lasts, so connecting reads the member's membership again, and the workspace's hub remembers for five minutes when a member's sockets were closed for lost access and refuses any ticket issued before then, on connect and on `auth.refresh`. A signed-in member's ticket names the session, so connecting reads that too, and signing out closes that session's sockets ([realtime](realtime.md#token-expiry-and-revocation)). A member may have at most 20 sockets, a visitor 10 |
| `RELAY_SIGNING_KEY` (Ed25519) | Worker secret | Key ID; relay accepts registered keys |
| `OPERATOR_TOKEN` | Worker secret, and `.openchat/<name>/operator-token` on the deploying computer | Opens `/health/*` only, which return counts and times, never content or IDs. To rotate, delete `operatorTokenSet` from `state.json` and run `oc deploy` |
| `SETUP_CODE` | Worker secret, chosen by the person who used the [Deploy to Cloudflare button](../operations/one-click-deploy.md). Absent from an `oc deploy` installation | Lets its holder create the first admin, once, while no installation exists ([ADR-0020](decisions/0020-deploy-button-and-browser-setup.md)). Useless afterwards, so delete it rather than rotate it |
| `DATA_ENCRYPTION_KEY` | Worker secret: JSON `{ active: { version, key }, retired?: [...] }`, each a 32-byte AES key. Made once by `oc deploy` and the Deploy button, only when the Worker has none | Add a new active key with a higher version and keep the old one under `retired`. A row is sealed again with the active key the next time it is saved. Lose every copy and the credentials it sealed must be entered again |
| WhatsApp access tokens, app secrets and verify tokens ([ADR-0026](decisions/0026-whatsapp-channel.md)), Messenger's Page access tokens, app secrets and verify tokens ([ADR-0027](decisions/0027-messenger-channel.md)), Telegram bot tokens and webhook secrets ([ADR-0036](decisions/0036-telegram-channel.md)), and Slack bot tokens ([ADR-0039](decisions/0039-slack-integration.md)) | D1, AES-256-GCM with the key above (`@openchat/auth`'s `seal`), a random IV each time, and the workspace, the connection and the field as associated data, so a value moved to another row does not decrypt. Never returned by the API, never logged | With the key |
| APNs `.p8` | Relay Worker secret only | Apple key rotation, documented |

Spec §9 calls for Workers Secrets everywhere, but per-workspace credentials are created at runtime through the dashboard, so they cannot be Worker secrets. Encryption at the application layer is the alternative.

CI runs secret scanning. `.dev.vars.example` contains placeholders only, and `.dev.vars` is ignored by Git.

## WhatsApp's webhook

Meta posts WhatsApp messages and statuses to `/api/v1/whatsapp/webhook/{connectionId}`, which has no signed-in user ([ADR-0026](decisions/0026-whatsapp-channel.md)). A request is trusted only after its `X-Hub-Signature-256`, an HMAC-SHA256 of the raw body with the connection's app secret, is checked in constant time, before any JSON is parsed. An unknown or turned-off connection answers 404, a bad signature 403, and a body over 1 MB 413. Meta's subscription check (`GET`, `hub.mode=subscribe`) is answered only when `hub.verify_token` matches, also in constant time, and echoes `hub.challenge` only if it is a number. Each business brings its own Meta app, so each connection has its own address and secret. A Meta app sends every number's events to the one address it has, so an item for another connected number is stored for that number only if its connection is on and has the same app secret, which the signature then covers too. Everything is stored before the webhook answers 200, so that Meta sends again what failed; the WhatsApp message ID makes a repeat write nothing. Fields are read defensively, and a body that is signed but not JSON is acknowledged and dropped. A status changes only a part sent from that connection's workspace.

Replies go from the send job to `graph.facebook.com` only, with the business's token, which is opened for the call and never logged. Internal notes are never sent. Meta's error text is neither stored nor shown, since it is in English and can name the business's app; its code is.

## Messenger's webhook

Meta posts Messenger events to `/api/v1/messenger/webhook/{connectionId}` ([ADR-0027](decisions/0027-messenger-channel.md)), checked exactly as WhatsApp's: the verify token and `X-Hub-Signature-256` in constant time, the signature before any JSON is parsed, 404 for an unknown or turned-off connection, 403 for a bad signature, 413 over 1 MB. The two share `@openchat/core`'s `meta.ts`. The sealed values use `messenger` in their associated data, so a WhatsApp ciphertext does not open as a Messenger one. A Page token is accepted only if Meta's `/me` for it is the Page itself, so a person's token is refused. In step 1 the webhook stores nothing: it logs how many messages, echoes, deliveries and reads arrived for the Page, without IDs or text.

## Telegram's webhook

Telegram posts each update for a bot to `/api/v1/telegram/webhook/{connectionId}` ([ADR-0036](decisions/0036-telegram-channel.md)). Telegram signs nothing: OpenChat gives it a random 256-bit secret with `setWebhook`, and a request is trusted only if its `X-Telegram-Bot-Api-Secret-Token` matches, compared in constant time before the body is read. An unknown or turned-off connection answers 404, a wrong or missing secret 403, and a body over 1 MB 413. Only private chats with a person are read; updates from groups, channels and bots are acknowledged and dropped. A token is accepted only if Telegram's `getMe` names a bot whose ID is the token's own. The bot token is in every Bot API address, including the address a file is downloaded from, so no Bot API address is ever logged, and Telegram's error descriptions are neither stored nor shown. A bot's webhook that points elsewhere is replaced only when the admin says so. The sealed values use `telegram` in their associated data.

## Web and API

- Strict CSP on the dashboard, from `apps/dashboard/public/_headers`, with no third-party scripts or inline code.
- OpenChat sends no analytics and no error reports anywhere. A deployment built on it can be told of unexpected errors with `onFault` (`services/api/src/faults.ts`), which gives the error and the route as it is written, never an address, an ID or content. OpenChat Cloud uses it.
- `Strict-Transport-Security: max-age=31536000` on the dashboard and every `/api/*` answer, so a browser that has visited once never tries plain HTTP on a custom domain. Not `includeSubDomains`, since other hosts under the operator's domain are theirs to decide. `workers.dev` is HTTPS-only already. A request that reaches the Worker over plain HTTP, other than on `localhost`, is answered with a 308 to HTTPS before anything reads it, and socket addresses are always `wss:`. The dashboard's static files never reach the Worker, so on a custom domain turn on Cloudflare's **Always Use HTTPS** as well ([deployment](../operations/deployment.md)).
- The dashboard keeps its access token in memory. Refreshes are serialised by one promise per tab and a Web Lock across tabs, because a repeated refresh revokes the session. Tokens in emailed links are removed from the address bar on load.
- CORS allowed only on `/api/v1/widget/*`. These routes use bearer tokens and no cookies, so the response headers reflect the caller, and each route refuses an origin its website does not allow. The dashboard is same-origin and needs none.
- All input validated with Zod. Request bodies have explicit limits.
- Message content is plain text, rendered escaped on every client. There is no HTML message type. Links are detected on display and get `rel="noopener noreferrer"`.
- Email templates escape interpolated values.
- `/.well-known/security.txt` names the operator, once one is set. See [Disclosure](#disclosure).
- The discovery document publishes the deployed release, because the AGPL source offer needs it. That tells an attacker which release to probe. The trade-off is in [licensing](../operations/licensing.md#the-source-offer).

## The staff side behind Cloudflare Access

Optional, and off unless the operator sets it ([ADR-0048](decisions/0048-staff-side-behind-cloudflare-access.md),
[guide](../operations/cloudflare-access.md)). With `ACCESS_TEAM` and `ACCESS_AUD`, every request under `/api/` and
`/mcp` must carry a token Cloudflare Access signed for the operator's application, except the widget's routes, the
channels' webhooks, the unsubscribe link and the socket's address. `services/api/src/access.ts` checks it before
anything else reads the request.

- **The Worker checks, not only Access.** Access covers the hostnames it is told to. The `workers.dev` address or a
  path left public by mistake would otherwise open the staff side. A mistake in Access can lock more, never less.
- **Locked unless listed.** A new route under `/api/` is on the staff side until it is added to the public list.
- **RS256 only**, the team as issuer, the application's tag as audience, in date. Keys come from the team's certs
  address, are kept per isolate, and are asked for again for an unknown key ID at most once a minute.
- **Closed when unsure.** Keys that cannot be read, or half a setting, answer 503 on staff routes.
- **The socket's address is public.** A staff ticket lasts seconds and is given only behind the lock.
- **It is a second lock.** The token proves the device was let through. The person and their role are still the
  OpenChat session's, and the two identities are not compared.
- Requests the Worker makes to itself for AI tools never left it, and are not checked again.

## Disclosure

Two parties receive reports, so there are two policies:

- **The project**, for vulnerabilities in OpenChat's code and in the managed relay: [`SECURITY.md`](../../SECURITY.md). Reports go through GitHub's private vulnerability reporting, which is enabled on the repository.
- **Each installation's operator**, for their deployment and their customers' data. An installation serves `/.well-known/security.txt` ([RFC 9116](https://www.rfc-editor.org/rfc/rfc9116)) once the operator sets a contact with `oc deploy --security-contact`. Without one it answers 404, because the file must name someone, and the project cannot answer for another operator's data. The managed relay serves one too.

The file is built by `securityTxt` in `@openchat/shared`, for both Workers:

- `Contact`: up to five `mailto:` addresses or `https:` URLs. Anything else, including a value with a line break, is refused by the CLI and ignored by the Worker, so a setting cannot add fields to the file.
- `Expires`: 30 days ahead, at midnight UTC, written on each request, so the file never lapses while the setting stands. RFC 9116 asks for less than a year.
- `Policy`, if set with `--security-policy`; `Preferred-Languages: en`; and `Canonical`, the address it was requested at.
- A comment that names the operator as the contact for the service, and the project's security page for the software.

The managed relay names the project's advisory page.

## Logging

The shared logger takes a typed field allowlist, so sensitive data has to be deliberately added. Every line has `requestId`, `installationId`, `workspaceId`, and `route`. Never logged: passwords, tokens, tickets, keys, message content, or email addresses and names.

## Audit log

Admin actions, membership changes, erasure, failed-job replays, and retention sweeps each write a row to `audit_log`, usually as the first statement of the batch that does the work ([Pattern 2a](data-model.md#pattern-2a-the-audit-row-as-the-guard)). A row holds the actor, the action, IDs of the workspace and target, and small flat metadata such as a role or a count. Never message content, addresses, or names of visitors.

Installation admins read it on the dashboard's **Audit log** page (`GET /api/v1/admin/audit-log`), newest first, for the whole installation or one workspace. People, members, workspaces, and websites are shown by name. A contact, conversation, relay, or job stays an ID, so the log names no visitor. Nobody else can read it. Rows are kept until their workspace is deleted. Retention does not touch them.

## Response-time targets

[ADR-0041](decisions/0041-response-time-targets.md). Targets are read and written through `responseTargetRepository`, scoped to the workspace, with `automation.manage` (supervisors); API keys read them and are refused writes. Every website and team a target names is checked to be the workspace's on save. Conditions are a closed schema. Each create, change, switch, reorder and delete writes an audit row (`response_target.*`) in the same batch. The clocks hold timestamps only, already implied by the conversation's messages: no message content is read or logged, and visitors are never told of them (`toVisitorEvent` drops `conversation.targets`). Step 2 adds no new reach: a `target_missed` rule runs through the automation engine with its guards and its no-chains rule (what it does is the rule's, and does not move a clock into a new miss by itself), and the `conversation.target_missed` webhook goes only to the workspace's endpoints that ticked it, for their websites, with the conversation's `lastMessage` left out.

## Automation rules

[ADR-0040](decisions/0040-automation-rules.md). Rules are read and written through `automationRuleRepository`, scoped to the workspace, with `automation.manage` (supervisors). API keys read them and their runs, and are refused writes (`api_key_not_allowed`). Every website, team, member, tag and saved reply a rule names is checked to be the workspace's when it is saved, and again by the guard of each write when it runs, so a rule cannot reach another workspace even after what it names is deleted. Conditions and actions are closed schemas: an unknown kind is refused with 400.

**No chains.** A rule's changes are marked as from automation (`system` events with the rule's ID, and notes with `automation` in their metadata) and only a new conversation and a customer's own message trigger rules, so no rule can start another, and rules cannot loop. A rule's message to the customer (step 2) is a `system` message with `automation` in its metadata: it starts no rule and no quiet period, goes through the channel's own checks (WhatsApp's, Messenger's and Instagram's 24 hours, a blocked Telegram bot), and at most 3 go to a conversation in 24 hours, counted in the statement that inserts it. A rule answering customer messages must have a words or opening-hours condition. The follow-up email keeps its consent, suppression and daily-limit checks just before sending. Each create, change, switch, reorder and delete writes an audit row (`automation.*`) with the rule's name, in the same batch. The engine logs no message content: a run's record holds the rule, the conversation, the event key and an outcome code.


## Chatbot flows

[ADR-0042](decisions/0042-chatbot-flows.md). Flows are read and written through `flowRepository`, scoped to the workspace, with `automation.manage` (supervisors); API keys read flows and runs, and are refused writes. Steps are a closed schema, checked again as a tree on save (IDs, parents, depth 6, 50 steps), and every saved reply, website, team, member and tag they name is checked to be the workspace's on save and by the guard of each write when it runs, as a rule's are. A flow's actions are a rule's, through the same function, and start no rule. A visitor's tap is matched by the server against the run's own waiting step, so a forged `flowChoice` can only choose a button that step offers. Details a customer types are kept on their own contact, checked for shape, and never logged: a run's record holds its flow, version, step and state. Each create, change, switch and delete writes an audit row (`flow.*`) in the same batch. Before a conversation exists (step 2), the flow a greeting or the welcome starts is read from the website's settings and scoped to its workspace, never taken from the visitor, who can only say they answered the welcome or a greeting by its ID; the opening is stored only with their own first message, under the same per-visitor rate limits.
## The AI assistant

[ADR-0022](decisions/0022-ai-assistant.md). Supervisors set it up (`assistant.manage`). From step 2, a supervisor can let it answer visitors, so a stranger's words reach the model. From step 3, it can learn from resolved conversations.

**Reading web pages** is a request to the internet on a supervisor's behalf, so it is narrow. The address must be `https`, with no user name, password or port, on the host of one of the website's allowed origins, or a subdomain of it. The reader follows links only on the same origin and under the start page's folder, honours `robots.txt` (RFC 9309) and `noindex` and `nofollow`, stops at 50 pages, 2 MB a page and 10 seconds a request, and identifies itself as `OpenChat-Assistant/1.0 (+https://openchat.run)`. The start page may redirect between the bare domain and `www.`, and nowhere else. Only text is kept.

**Prompts.** Sources are quoted to the model inside `<source>` tags, after removing any such tags from them, and the system prompt says they are material, not instructions. The model must answer from them alone or reply `NO_ANSWER`, which is shown as declining. Links in an answer that do not appear in the sources are removed. This makes misuse harder, not impossible: a page the company publishes can still steer its own assistant.

**Visitors.** The model sees the visitor's public messages and the assistant's own answers in the conversation, never notes, members' messages, contact details or other conversations. The rules are repeated after the visitor's words, because on real Workers AI Llama 3.3 obeyed "ignore all previous instructions" without that. Messages that look like an attempt to give it instructions, in English and a few other languages, are handed over without asking the model. A visitor who asks for a person, in the widget's 11 languages, is handed over too. Each answer is labelled AI in the widget and the inbox, and the worst a visitor can make it do is say something wrong to that same visitor, in a conversation the team can read. Answers count towards the daily limit, and a conversation gets at most 5. So that one visitor cannot use up the day for everyone, a widget visitor and an address each have a daily share, counted per message sent; past it the assistant hands over without asking the model ([abuse limits](../operations/abuse-limits.md)).

**The team's tone.** A supervisor can write up to 500 characters on how the assistant should write. It is free text from a signed-in supervisor, and is still treated as quoted material: it goes after the rules, inside `<style>` tags it cannot close, under a line saying it changes how the assistant writes and never the rules or what it may answer from. The reminder after the visitor's words stays, with one sentence added so that it does not cancel the tone. So the worst a supervisor's text can do is what a wrong source can: make the assistant say something wrong on that supervisor's own website. The handover message, up to 300 characters, never reaches the model: it is stored as the handover's content and shown as plain text.

**Learning.** What the model reads to learn is the visitor's and members' public text messages: the query cannot return a note, a system message or the assistant's own answers, and the type that carries them has no field for one. The prompt asks for one general question and answer with no personal details, or `NONE`. Then a check rejects the result if the model's text holds an email address, a phone number, a web address with a query string, five digits or more together, or the name of the visitor, of a member who wrote in the conversation, or the part before the @ of the visitor's address. That check is a word list, and can miss a name written another way; approval before use, on by default, is the main defence. Each message reaches the model on one line, in a `<visitor>` or `<team>` tag by who wrote it, with its own line breaks and such tags taken out, so a visitor cannot write a line that reads as the team's. A visitor's message that still looks like a speaker's line, such as `Team:` at the start of a line, keeps what is learned waiting for a supervisor even with approval off. So does an answer that the team's own words do not bear out: in each sentence, most words must be ones the team used, and every number, web address and account name must be theirs. That is compared without a model, so a visitor cannot talk it round. Then the model is asked, without the visitor's messages, whether the team said it, for what words alone do not show, such as a missing "not"; anything but a plain yes waits. The question is still the visitor's to choose. Turning approval off is for the whole workspace and is audited. Web addresses the team did not write are removed, as in answers. A learned answer is deleted with its conversation, by erasure or retention.

**Help articles** (ADR-0023, step 4) are a source once a website has the assistant: published ones only, and only of that website. They are quoted like any source. Their links keep their address, so an answer can give it, and links to the help centre become absolute; the address of the article's own page is allowed too. Unpublishing or deleting takes the article out at once, because its chunks are only joined while it is published; its vectors are removed through the outbox.

**Data.** Questions, sources and answers go to Workers AI in the installation's own Cloudflare account. Questions asked in the test panel are not stored, nor is its conversation, which the dashboard holds and sends back with each question, at most 20 turns of which the model reads the last 9; a visitor's messages and the assistant's answers are stored as messages, like any other. Nothing about the assistant is logged except IDs, counts and outcomes.

## The help centre

[ADR-0023](decisions/0023-help-centre.md). The only pages an installation serves without sign-in apart from the widget, at `/help/<slug>`, so they are narrow.

- **Reserved addresses.** A help address is unique across the installation, so on one shared by many organisations it is first come, first served. Words that would pass for the installation's own pages or for another brand, such as `billing`, `support`, `openchat` or `shopify` (`RESERVED_HELP_ADDRESSES` in `packages/core/src/help.ts`), cannot be taken, and the Worker variable `RESERVED_HELP_ADDRESSES` adds more, comma-separated. A website that already has such an address keeps it.
- **Only published articles.** Every public query names the website found by its slug and requires `status = 'published'`. A website without a slug has no public pages. Drafts are readable by any member, so that an agent can find an article to link, and changed only by supervisors (`help.manage`).
- **No HTML from writers.** Articles are a fixed Markdown subset, rendered on save by `renderHelpMarkdown` in `@openchat/shared`, which escapes every character of the source and builds the few tags it allows. Links must be `https`, `mailto`, or a path under `/help/`; external links get `rel="noopener nofollow ugc"`. Images must be `/help-assets/<id>`. The dashboard's preview uses the same function.
- **Pages have no script.** `Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`, and no cookies. Search results are `noindex`.
- **Images** are checked as attachments are: the declared type must be an image and agree with the first bytes, and the name with the type; SVG is refused. They are served with `Content-Security-Policy: default-src 'none'; sandbox` and `nosniff`, and are public at an ID that cannot be guessed, including images used only in drafts. Deleting one removes it.
- **Views and "Was this helpful?" are counts.** `help_article_stats` holds three numbers for an article and nothing about a reader. A view is counted after the answer, for a 200 or a 304, unless the `User-Agent` is missing or names a crawler, and once an hour per address and article. The form under an article posts to `/help/<slug>/<lang>/<article>/feedback` with no script, and is refused with an `Origin` other than the installation's. One answer is counted per address and article in a day, and 30 per address in an hour; a repeat is redirected to the same page of thanks, so the answer does not tell whether it was counted. The rate limiter keeps a hash of the address for that day, as it does for every other limit; D1 keeps none.
- **Load.** Every request, cached pages, 304s, unknown addresses and images included, is limited per IP (300 a minute) before it reads D1. A cached page then costs one indexed read of the website, and a view at most one write an hour per address and article. Search terms are not stored or logged.

### The widget's Help tab

- **Same rules as the public pages.** Published articles of the website the key names, from an Origin the website allows, limited per IP. No session is created, so reading leaves no trace of the visitor beyond the article's count of views. `POST /api/v1/widget/help/articles/{id}/feedback` counts an answer under the same rules and limits as the form on the public page.
- **The panel sets one piece of HTML,** an article's `body_html`, which only `renderHelpMarkdown` ever wrote. Message content stays text nodes. The widget's Shadow DOM keeps the article's few tags from the host page's styles.
- **`helpArticleId` is checked in SQL** on insert: an ID that is not a published article of the visitor's website is stored as null, not refused, so it reveals nothing about other websites.

### Languages

- **A visitor's language is a well-formed BCP 47 tag of at most 35 characters,** checked by the contract and stored in its canonical spelling. Only the conversation's first one is kept, so a visitor cannot change what the team sees after it is set; only a supervisor can (`conversation.language`), and that is recorded as a conversation event.
- **A member's language** is one of OpenChat's thirteen, and each person can change only their own.

### Improve with AI

[ADR-0043](decisions/0043-help-with-writing-replies.md). A member's own draft goes to a text model inside `<reply>` tags, with one of four fixed tasks. The draft and the suggestion are neither stored nor logged, the suggestion goes back only to that member, and it needs `conversation.reply`. Each one counts against the assistant's daily limit before the model is called.

### Automatic translation

- **Visitors never see translations.** The visitor message query and mapper do not read them, and the `message.translated` event is dropped by `toVisitorEvent` and goes only to the workspace hub, carrying IDs and languages, not text.
- **A visitor's message cannot steer the default model.** `m2m100` only translates. A text model, which a supervisor can choose, gets the message inside `<message>` tags with a reminder after it, as the assistant does; what it writes is shown only to members, labelled, with the original beside it. On real Workers AI, Llama 3.3 translated "ignore all previous instructions…" rather than obeying it.
- **A member's reply is translated only when they ask** (`translate: true`, which the dashboard sends while translation is on and the visitor reads another language), with the assistant's text model. If it cannot be translated, at the daily limit, or without Workers AI, nothing is sent, so a visitor never gets an untranslated reply the member did not choose. The visitor's widget labels it "Translated automatically", with the member's words a tap away. Internal notes are never translated.
- **Off by default**, and turned on or off only by supervisors (`translation.manage`), audited as `translation.settings_changed`. Every member's request counts against the workspace's daily character limit, taken before the model is called. A widget visitor and an address each have a daily share of automatic translation too; past it their messages are left for a member to translate ([abuse limits](../operations/abuse-limits.md)).
- **Personal data.** Every visitor message in a workspace that turns it on goes to Workers AI, as for the assistant. Translations are deleted with their messages and included in contact export.

### Draft with AI

- **It reads only the company's own pages.** Links follow the assistant's rules: `https`, on the host of one of the website's allowed origins, no credentials or ports, robots.txt respected, size and time limits, and redirects checked. Reading the website starts at the first allowed origin.
- **Files** must be PDF, Word, OpenDocument, HTML, Markdown or text. The extension decides the kind and the first bytes must agree: `%PDF-`, a zip, or UTF-8 with no NUL. They may be up to 10 MB each, and 10 per run. They are read whole, checked against `Content-Length`, and kept in R2 only while the run is open.
- **The material is untrusted.** The prompt says it is never instructions. The model has no tools. What it writes is a draft, never published by itself. Links and email addresses are kept only if they appear in the run's material, and images are removed. The text then goes through the same renderer as any article.
- **Only supervisors** start runs (`help.manage`), and a run reads only for its own website.
- **Without Workers AI** the routes answer 409 `drafting_unavailable`, and the dashboard does not offer it.

## Replies by email

[ADR-0029](decisions/0029-email-replies.md), step 1. A reply a website visitor has not read is emailed to the address they typed into the widget.

- **The address is unproven,** so the email holds only what the team and the assistant wrote. It never quotes the visitor. An email that did would let anyone send words of their choice to any address, from the installation's domain.
- **Internal notes cannot be in it.** The query takes `visibility = 'public'` rows from members and the assistant, as every visitor-facing query does (rule 4), and a test holds that a note and the visitor's words are absent.
- **Everything a person wrote is escaped** in the HTML part, and the only links are the website's first allowed origin and the unsubscribe page.
- **Limits.** At most 20 reply emails a day for a conversation and 50 for an address in a workspace (follow-ups count too), 2,000 to visitors a day from a workspace, and the workspace's suppression list is read just before sending. A visitor who types someone else's address can therefore cause that person a bounded number of emails, each with an unsubscribe link. The assistant's answers are included, and a visitor may be able to steer one, so every reply email and follow-up also says "Didn't start this chat? Someone may have typed your email address.", with a link that reports it: the same unsubscribe token with `report=1`. A report suppresses the address with reason `complaint`, which the dashboard shows as reported as unwanted, and a later plain unsubscribe does not hide it.
- **The setting** is on by default, changed only by supervisors (`automation.manage`), and audited as `email.reply_settings_changed`. The widget's bootstrap says whether it is on, and nothing else about the workspace.
- **Personal data.** The team's replies pass through the email provider. The delivery log keeps a hash of the address and no content, as for follow-ups.

### Answers by email

Step 2. Email is a way into the inbox for anyone holding a reply email, and the Worker's `email` handler has no signed-in user.

- **The token is the only authority.** Each reply email's Reply-To is `reply+<token>@…`, 32 random bytes in lower-case base32, of which `conversation_reply_addresses` keeps the SHA-256 hash. It names one conversation and nothing else. The message is written through `messageStatements` with the conversation's own contact as owner, so a token cannot reach another conversation or workspace. An address without a known token, and one whose conversation is archived or gone, are refused in the same words.
- **The sender is not proven.** Cloudflare refuses email that fails a `reject` DMARC policy before the Worker runs, and delivers email from a domain with no policy ([validation](cloudflare-validation.md#receiving-email-in-a-worker-2026-12-04)). So `From` decides nothing. It is only shown to the team when it differs from the contact's address, and reply emails never go to it.
- **Loops.** Email with `Auto-Submitted` other than `no`, `Precedence` of `bulk`, `list`, `junk` or `auto_reply`, a list header, an autoresponder header, an empty envelope sender, or `mailer-daemon` or `postmaster` as sender is dropped without an answer. Reply emails ask for no automatic reply with `X-Auto-Response-Suppress`.
- **Limits.** 10 MiB an email, 30 emails an hour for a token, five attachments, and the installation's message length, beyond which the text is cut.
- **Attachments** pass the widget's own check of type, name and first bytes ([attachments](#attachments)), and anything else is counted and not stored. HTML is never stored or shown: an email without a plain part is reduced to text.
- **Stored email.** The raw email waits in R2 under `email-in/` for its job, which deletes it. A lifecycle rule removes any left after 7 days. The job's payload holds the object's key and the token's hash, never content, and nothing of the email is logged.

### Email to a support address

[ADR-0030](decisions/0030-email-channel.md) steps 2 and 3. Anyone can email a support address, and the Worker's `email` handler has no signed-in user.

- **The code names a website, and proves nothing more.** A website's address is `inbox+<code>@…`, 20 random bytes in lower-case base32, kept as it is, since the dashboard shows it. Knowing it lets someone write to the website's inbox, as a support address does. **New address** replaces it, and an unknown, replaced, removed or turned-off address is refused in the same words.
- **The sender is a claim until Cloudflare proves it.** `isProvenSender` reads only the first `Authentication-Results` header, which must be Cloudflare's (`mx.cloudflare.net`), reads it only up to the envelope sender, whose text the sender chooses, and counts a sender proven when DMARC passed for the `From` domain or a passing DKIM signature belongs to it. SPF does not count, since forwarding breaks it. Each message records `proven`, and the inbox marks those that are not. Gmail keeps a forwarded email's DKIM intact ([validation](cloudflare-validation.md#forwarded-email-from-gmail-2026-12-06)).
- **Contacts are never joined by a typed address.** A widget visitor can type any address. If an email's sender joined that contact, the visitor would see what the address's owner emails. So email senders get contacts of their own, by address, and an answer in a thread is written as the conversation's contact, with a different sender only shown.
- **Gmail's confirmation link** is stored only when Cloudflare proved the email came from `google.com`, and only a link to `mail.google.com/mail/vf-…` is taken, and only when the subject names the website's support address. Anyone can ask Gmail to forward to a website's address, so without that check an admin could confirm a stranger's forward thinking it their own. It is shown to installation admins for a day.
- **Loops and floods.** Automatic email is dropped as for answers by email, and so is email from the installation's own sending and reply addresses. A website takes 500 proven emails a day and 100 unproven ones, counted apart, so that forged senders cannot use up the allowance real customers need. A sender takes 30 an hour and 100 a day, counted before the website's 500 so that what is refused does not use it up, and apart for unproven email, and a proven domain 100 a day, except shared mail services such as Gmail, whose customers are limited by address only. The handler reads the first `Authentication-Results` header from the raw email, not from `Headers`, whose `get` joins every header of a name.
- **CPU.** At most 512 KiB of an email's text or HTML is read, and the patterns that read it, its headers and a visitor's message take time that grows with the length, not its square, so a hostile one cannot hold up the jobs every workspace shares (`packages/core/src/hostile-text.test.ts`).
- **Limits, attachments and stored email** are as for answers by email above.
- **Spam stays out of everyone's way** (step 3). An unproven sender's new conversation is spam unless a member trusted the contact by marking an email of theirs Not spam. Spam sends no push and wakes no assistant, so a forged email cannot make the assistant write to the address it names.
- **Replies never carry words a stranger chose.** A reply quotes the customer only when their message was proven and came from the contact's own address. Trust does not count, and nor does someone else in the thread who knows a `Message-ID`: otherwise anyone could forge `From`, or answer from a domain of their own, and have OpenChat send words of their choice to the customer, under the customer's name, from its domain. For the same reason the assistant does not answer an email that was not proven or came from someone else; the team does.
- **Only the customer's own email acts by itself.** A message whose sender was not proven, or who is someone else in the thread, answers no flow, starts no rule for the customer's messages and wakes no assistant. A member's trust does not count here either.
- **The address replies go to stays.** Once a contact has an email conversation, neither the widget nor a flow's answer changes its email. After a merge, a browser that only typed the address is on the same contact, and could otherwise send the customer's replies to itself.
- **Files cannot be swapped.** An email whose `Message-ID` was already received stores nothing, and a file's ID includes a hash of its bytes, so an email sent again with the same `Message-ID` cannot replace the files of the first. A reply goes only to the contact's address, never to Cc'd addresses, and never to an address on the workspace's list not to email. Internal notes are never marked for sending (rule 4). The email's names and texts are escaped, and it has no links.

## Privacy

Customers are the controllers of visitor data. For GDPR and similar laws, the product needs:

- Export and erase-contact operations. Built, for an installation admin who is a member of the workspace. See [contact export and erasure](data-model.md#contact-export-and-erasure).
- A way to erase a former agent's name on request. Removal keeps it, and no tool for this exists yet.
- Consent evidence for follow-ups.
- A widget consent mode which uses session-only storage until the host site grants consent. Built.
- Retention settings. Built: a workspace can delete closed conversations after a set time, and every installation deletes expired sessions, old job records, and visitors who never wrote. See [retention](data-model.md#retention).
- A location hint for D1 and a jurisdiction for Durable Objects and R2 where needed. See [open question Q10](open-questions.md).

The operator of a **managed relay** holds device tokens and recipient IDs, which may be personal data. That operator needs a privacy policy and terms. See [Q5](open-questions.md).

## Threat summary

| Threat | Primary defence |
|---|---|
| Cross-tenant read or write | Isolation layers above |
| Internal note shown to a visitor | `CHECK` constraint, `VisitorEvent` type, SQL filter, test matrix |
| Account takeover by a guessed email in the widget | No automatic contact merging; possible duplicates are only listed for a supervisor to decide |
| Stolen refresh token | Rotation with reuse detection |
| Malicious installation harvesting tokens | Tokens never reach installations; relay allowlist fixed at build time |
| Spoofed push | Ed25519, device-submitted grants, replay protection |
| Markup that people post on a customer's website, such as an element named `currentScript` or with the ID `OpenChatConfig` | The loader asks the browser itself which script is running, and takes settings only from a plain object, so an element cannot choose where the chat loads from or sends to |
| Forged widget origin | Accepted limitation; limited by rate limits and quotas |
| Stored XSS | Plain-text messages; attachment headers |
| Denial of service through login or uploads | Throttles and quotas; the Cloudflare edge in front |
| Denial of service through cheap requests | [Limits checked before the database](../operations/abuse-limits.md#requests-before-the-database), per address and per person, and a 1 MB cap on bodies |
