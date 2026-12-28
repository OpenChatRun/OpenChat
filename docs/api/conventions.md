# API conventions

Applies to the installation's REST and WebSocket APIs. The relay has [its own contract](../notification-relay/protocol.md).

## Source of truth

Per [ADR-0007](../architecture/decisions/0007-contract-source-of-truth.md):

```text
packages/api-contracts  (Zod schemas and route definitions, plus WebSocket frame schemas)
        |
        +--> server: @hono/zod-openapi validates requests and responses
        +--> clients: types through z.infer, used by packages/api-client
        +--> generated/openapi.json: committed. CI fails if it differs from a fresh generation.
```

[`openapi.draft.yaml`](openapi.draft.yaml) and [`realtime-protocol.draft.ts`](realtime-protocol.draft.ts) were the agreed design for the MVP. **The generated document is now the source of truth for everything it contains.** The draft stays only as the design for what is not built: push grants and subscriptions, notification preferences, and unsubscribe, for later milestones, and merging contacts, which no milestone has yet. The contact list is built, as `GET /workspaces/{id}/contacts`. Its `/api/v1/realtime/tickets` was replaced by one route for agents and one for visitors. Delete the draft when these are built.

**WebSockets and OpenAPI.** OpenAPI has no first-class way to describe WebSocket frames. So the upgrade route is an ordinary path, and frame schemas are published under `components/schemas` from the same Zod source, which gives third parties one document and one set of types. AsyncAPI can be generated later if demand appears.

## URLs and versioning

| Surface | Prefix | Auth |
|---|---|---|
| Agent API | `/api/v1/...`, workspace resources under `/api/v1/workspaces/{workspaceId}/...` | Bearer token |
| Widget API | `/api/v1/widget/...` | Visitor token |
| Realtime | `/api/v1/realtime/connect` takes a ticket. Tickets come from `/api/v1/workspaces/{workspaceId}/realtime/tickets` or `/api/v1/widget/conversations/{conversationId}/realtime/tickets`, so that each audience keeps its own authentication and CORS | Ticket |
| Discovery | `/.well-known/openchat.json` | None |
| Security contact | `/.well-known/security.txt`, plain text, once the operator sets a contact. Otherwise 404. See [security](../architecture/security.md#disclosure) | None |
| Health | `/health` (public, status only), `/health/*` (operator token) | |

The major version goes in the path. Additive changes require no version change, so **clients must ignore unknown fields and unknown enum values**, since an old app can talk to a new installation and vice versa.

### Discovery and compatibility

Installations upgrade on their own schedule, and the official app must cope with all of them.

```json
{
  "installationId": "inst_01JC...",
  "name": "Company A Support",
  "api": { "versions": ["v1"], "minor": 4 },
  "realtime": { "protocolVersions": [1] },
  "relay": { "id": "managed", "url": "https://relay.example.org", "bundleIds": ["org.example.app"], "publicKeys": [{ "id": "k1", "alg": "Ed25519", "key": "..." }] },
  "auth": { "signup": "invite_only", "methods": { "password": true, "emailCode": true, "google": false } },
  "software": { "name": "OpenChat", "version": "0.3.0", "license": "AGPL-3.0-or-later", "source": "https://github.com/OpenChatRun/OpenChat/tree/v0.3.0" }
}
```

The app reads this before showing a login form, and uses it to decide compatibility. It also gates features using `api.minor`, which rises when the API gains something a client cannot detect from an answer, such as a new query parameter that an older installation would ignore. Minor 1 added `q` on the conversation list, and `lastMessage` and `visitorReadSeq` on a conversation. Minor 2 added `away` on a member, with `PATCH /workspaces/{id}/members/me`, and `GET /workspaces/{id}/inbox-summary`. Minor 3 added saved replies, under `/workspaces/{id}/saved-replies`. Minor 4 added `auth.methods`, saying which ways to sign in an installation offers, and sign-in codes, with `POST /auth/code/request` and `POST /auth/code/verify`, and Continue with Google, from `GET /auth/google/start`, with `POST /auth/google/exchange` for the phone app ([ADR-0025](../architecture/decisions/0025-email-codes-and-google-sign-in.md)). Since the release after 0.3.0, without a new minor, a contact has `attributes`, and `PATCH /workspaces/{id}/contacts/{contactId}` no longer takes `email`: a request that names it is refused with 400, in every version, because a contact's address is the visitor's to give. Apps before that change offer the field, and show the refusal. Minor 39 added `overdue`, `spam` and `teams` to the inbox summary. Minor 40 added `GET /workspaces/{id}/setup-progress`, `POST /workspaces/{id}/rewrite` ([ADR-0043](../architecture/decisions/0043-help-with-writing-replies.md)), `GET …/contacts/{id}/conversations`, and `notes` and `repliesByEmail` on a contact read by its ID; `notes` can be changed. Analytics gained `hours` and `previous`. An internal note can carry `mentions` ([ADR-0044](../architecture/decisions/0044-mentions-in-internal-notes.md)). `PUT …/contacts/{id}/block` blocks and unblocks a person ([ADR-0045](../architecture/decisions/0045-blocking-a-person.md)), with `blockedAt` on a contact and `blocked` in the list. Minor 41 sends a note's mentions to phones too, as the `mention` event of the notification preferences ([ADR-0046](../architecture/decisions/0046-mention-notifications.md)). Minor 42 added `website` on the conversation list, and `websites` to the inbox summary. Minor 43 added `phone` to a visitor's own profile, `PATCH /widget/me`. Minor 44 added the MCP server at `/mcp` ([below](#ai-tools-mcp)), with `mcp` on the API key list and `connection` on each key. `software` names the release and where its source is, which the AGPL asks an installation to offer its users; see [licensing](../operations/licensing.md#the-source-offer).

### AI tools (MCP)

`POST /mcp` is a Model Context Protocol server ([ADR-0047](../architecture/decisions/0047-mcp-server.md)): JSON-RPC over
Streamable HTTP, with no session and no event stream, in protocol versions 2026-07-28, 2025-11-25, 2025-06-18 and 2025-03-26. It is
outside the `/api/v1` version. A client finds the OAuth endpoints from the `401` answer's `WWW-Authenticate` header and the
metadata under `/.well-known/`. It takes a connection's access token or an API key. Connections are listed and revoked with
the API key routes, where `connection` is not null. From API minor 44. `MCP=off` turns it off.

### API keys

A script or service can call the routes under `/api/v1/workspaces/{workspaceId}/` with an API key in place of an
access token: `Authorization: Bearer ock_...` ([ADR-0033](../architecture/decisions/0033-webhooks-and-api-keys.md)).
A member makes it in Settings for the workspace they are in, and it acts as them, with their role. A `read` key gets
403 `api_key_read_only` on anything but GET; any key gets 403 `api_key_not_allowed` outside its workspace's routes
or on `/api-keys`, and 404 on another workspace. It also gets 403 `api_key_not_allowed` when it adds a webhook, changes
one or rolls its secret, so that no webhook it set up outlives it; it may list, delete and test them. It gets the same answer when it registers a phone for push, which would outlive it too.
A password reset revokes every key of the account. A realtime ticket
asked for with a key authorises its socket for 2 minutes, not 15, and the client renews it as usual, so a revoked
key's sockets end within 2 minutes. A key that is unknown, revoked, expired or whose member has left
gets 401. Past 120 requests a minute it gets 429. A signed-in person gets it past 300 in 10 seconds, and either past 60 a minute of one
kind of heavy read: conversation search, contact search, analytics, or contact export.

## Requests and responses

- JSON with `camelCase` fields. Timestamps are RFC 3339 UTC. IDs are opaque strings.
- `X-Request-ID` is accepted, or generated, and is always returned.
- Bodies are validated strictly at the boundary. Size limits are per route.

### Errors

RFC 9457 problem details with a stable machine-readable `code`:

```json
{
  "type": "urn:openchat:error:version_conflict",
  "title": "Conversation was changed by someone else",
  "status": 409,
  "code": "version_conflict",
  "requestId": "req_01JC...",
  "details": { "currentVersion": 7 }
}
```

| Status | Used for |
|---|---|
| 400 | Malformed or failed validation, with `details.fields` |
| 401 | Missing or invalid token |
| 403 | Authenticated workspace member lacking permission |
| 404 | Not found, **including resources in another workspace** |
| 409 | Version conflict, or state conflict |
| 411, 413, 415 | Attachment with no declared length, too large, or a disallowed type. 413 also for any other body over 1 MB |
| 429 | Rate limited, with `Retry-After` |
| 503 | D1 overloaded or dependency unavailable, with `Retry-After` |

A 404 means "not found" only when it is `application/problem+json`. Cloudflare occasionally answers with its own HTML 404 before a request reaches the Worker ([S4](../architecture/cloudflare-validation.md#found-while-deploying)), so clients retry any other 404.

### Pagination

Keyset only. Requests take `limit` (default 25, max 100) and `cursor`. Responses return `{ "data": [...], "nextCursor": "..." | null }`. Cursors are opaque, include a version, and are bound to the filters used.

An inbox listing takes one `status`, defaulting to `open`, because the inbox indexes start with it. Listing every status at once would need a sort over the whole workspace.

### Idempotency and concurrency

| Operation | Mechanism |
|---|---|
| Send a message | Required `clientMessageId`. A replay returns the original with 200 rather than 201. |
| Updating a conversation | Required `expectedVersion`; 409 on mismatch. Clients refetch, and retry if the action still makes sense. |
| Other creates | Natural unique keys where possible, otherwise an optional `Idempotency-Key` added when a client needs it. |

Optimistic UI is used only for sending messages, which are reconciled by `clientMessageId`. Assignment and status changes wait for the server (spec §10).

## Message status

| Status | Definition | Source |
|---|---|---|
| `accepted` | Committed to D1 | The 201 response |
| `delivered` | The other party's client acknowledged at least this `seq` | `delivered_seq` cursors |
| `read` | The other party displayed at least this `seq` while in focus | `read_seq` cursors |
| `failed` | **Client-side only**: the send never committed, and retries are exhausted | Local state |

For multi-agent conversations, "the other party" for a visitor's message means any member. Status is derived, and never stored per message.

Cursors are in the reader's own sequence space: `seq` for members and `publicSeq` for visitors. A member's read position is converted to `publicSeq` on the server before a visitor sees it, because the raw value would reveal how many internal notes exist.

## Message shape

Extends spec §7 with `seq`, `publicSeq`, `clientMessageId`, and `visibility`.

```json
{
  "id": "msg_01JC...",
  "conversationId": "conv_01JC...",
  "seq": 42,
  "publicSeq": 40,
  "clientMessageId": "c1f6c9a8",
  "sender": { "type": "visitor", "id": "vis_01JC..." },
  "type": "text",
  "visibility": "public",
  "content": "Hello, I need some help",
  "attachments": [],
  "createdAt": "2026-11-03T10:00:00.000Z",
  "metadata": {}
}
```

Internal notes (`type: internal_note`) are `visibility: internal`, and the database rejects any other combination. Widget schemas omit the `visibility` field entirely, expose `publicSeq` as `seq` so that gaps cannot reveal notes, and the widget's sender object omits member identifiers unless the workspace chooses to show agent names.

## WebSocket conventions

- Frames are JSON text, except for the literal `ping` and `pong` heartbeat strings.
- Envelope: `{ "v": 1, "type": "...", ... }`. Clients ignore unknown types.
- **Sockets never carry message sends.** REST is the only write path for messages.
- The server may send any event more than once. Clients merge by ID and by `seq` or `version`.

| Close code | Meaning | Client action |
|---|---|---|
| 1000 | Normal | Reconnect only if still needed |
| 1009 | Frame too large | Client bug; log it |
| 1011, 1012 | Server error or restart | Reconnect with jitter |
| 4400 | Invalid frame | Log; reconnect with jitter |
| 4401 | Auth expired | Get a new ticket, reconnect |
| 4403 | Access revoked | Do not reconnect until access is re-verified through REST |
| 4409 | Protocol version unsupported | Prompt to update |
| 4429 | Rate limited | Reconnect after at least 30 seconds |

## Documentation

The generated OpenAPI document is served at `/api/v1/openapi.json`, with a reference UI at `/api/v1/docs` that an operator can disable. Spec rule 11, that all public APIs have OpenAPI documentation, is enforced because routes are defined with the schema.
