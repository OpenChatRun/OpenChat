# Webhooks and API keys

OpenChat can tell another system when something happens in a workspace, and another system can read and act in
it. Both were decided in [ADR-0033](../architecture/decisions/0033-webhooks-and-api-keys.md).

- **Webhooks** send a request to an address of your choosing when a conversation starts or changes, or a message is
  written. Use them to put new conversations in a CRM, post them to a Slack channel, or add rows to a spreadsheet.
  A supervisor sets them up, signed in: an API key cannot add or change one.
- **API keys** let a script, or a service such as Zapier or Make, use the [OpenChat API](../api/conventions.md) as
  you. Anyone can make their own; see [the inbox guide](inbox.md). Resetting your password revokes your keys, so make
  new ones afterwards.

## Adding a webhook

Under **Settings**, **Integrations**, **Webhooks** (supervisors only), choose **Add a webhook** and give:

- **Address.** HTTPS, on the usual port, with a host name, such as `https://hooks.example.com/openchat`. Addresses
  on your own network, IP addresses and the installation's own addresses (its public one, and the one the dashboard
  was opened on, such as its `workers.dev` address) are refused.
- **Events.** Any of **New conversation** (`conversation.created`), **Conversation changed**
  (`conversation.updated`: its status, assignee, team, priority or tags changed, or the visitor rated it),
  **New message** (`message.created`: from a visitor, a member or the AI assistant) and **Contacts merged**
  (`contact.merged`: a supervisor [merged two contacts](inbox.md#contacts-and-tags)) and **Response-time target
  missed** (`conversation.target_missed`: a [response-time target](admin.md#response-time-targets) was missed). A
  webhook made before an event existed does not receive it until you tick it.
- **Include internal notes.** Off by default, so that notes stay inside OpenChat. On, `message.created` is also
  sent for notes, with `"visibility": "internal"`.
- **Websites.** All of them, or the ones you tick.

The **signing secret**, starting `ocw_`, is shown once. Copy it into the system that receives the requests.

A workspace can have 10 webhooks. Conversations in the Spam view send none.

## What is sent

Each event is a `POST` with a JSON body:

```json
{
  "id": "obx_01JF...",
  "type": "message.created",
  "createdAt": "2026-12-11T09:30:00.000Z",
  "workspaceId": "work_01J...",
  "data": {
    "conversation": { "id": "conv_01J...", "status": "open", "contactName": "Ana", "...": "..." },
    "message": { "id": "msg_01J...", "content": "Where is my order?", "visibility": "public", "...": "..." }
  }
}
```

For `contact.merged`, `data` is `{ "contact": {...}, "mergedContactIds": ["cont_..."] }`: the kept contact, and every contact
ever merged into it. Their conversations now belong to the kept contact; no `conversation.updated` is sent for each. A
webhook limited to some websites gets it when the kept contact has a conversation on one of them.

For `conversation.target_missed`, `data` is `{ "conversation": {...}, "target": { "targetId", "targetName", "kind",
"startedAt", "dueAt" } }`, where `kind` is `first_reply`, `next_reply` or `resolution`. Its `id` names the clock, so
each miss is sent once. It carries nothing anyone wrote: the conversation's `lastMessage` is left out.

`conversation` and `message` have the shapes the API returns, described in its
[OpenAPI document](../../packages/api-contracts/generated/openapi.json). They are read when the request is sent, so a
conversation changed twice in a second may be sent twice in its latest state. Unless the webhook includes internal notes,
`conversation.lastMessage` is `null` when the newest message is a note. Something erased before it is sent is
not sent.

The headers say what it is:

| Header | Holds |
|---|---|
| `OpenChat-Event` | The event type, or `ping` for a test event |
| `OpenChat-Delivery` | The event's ID, the same as `id` in the body |
| `OpenChat-Signature` | `t=<seconds since 1970>,v1=<signature>` |

**Events can come twice, and out of order.** Keep the `id`s you have handled and ignore a repeat. To know which of two
states of a conversation is newer, compare `conversation.version`; for messages, `message.seq`.

## Checking the signature

The signature is the hex HMAC-SHA256, with your secret, of the `t` value, a full stop and the body exactly as it
arrived. Check it before trusting a request, and refuse one whose `t` is more than five minutes old. For 24 hours
after **New secret**, there are two `v1` values: one for each secret. Accept the request if either matches.

JavaScript (Node.js):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function isFromOpenChat(rawBody, header, secret) {
  const parts = header.split(',');
  const t = parts.find((p) => p.startsWith('t='))?.slice(2);
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return parts
    .filter((p) => p.startsWith('v1='))
    .some((p) => {
      const given = Buffer.from(p.slice(3), 'hex');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}
```

Python:

```python
import hashlib, hmac, time

def is_from_openchat(raw_body: bytes, header: str, secret: str) -> bool:
    parts = header.split(",")
    t = next((p[2:] for p in parts if p.startswith("t=")), None)
    if t is None or abs(time.time() - int(t)) > 300:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(p[3:], expected) for p in parts if p.startswith("v1="))
```

Use the body as bytes, before any JSON parsing: parsing and writing it again changes it.

## When the receiver fails

Answer with any 2xx status within 10 seconds. Anything else is a failure: another status, no answer, a connection
that fails, or a redirect, which is not followed. OpenChat tries again after 1 minute, 5 minutes, 30 minutes, 2 hours,
6 hours and 12 hours: seven attempts over about 21 hours.

A webhook that has only failed for 3 days is **turned off**, and the workspace's supervisors are emailed. Events from
then on are not sent to it. When you turn it on again, under **Edit**, it starts with new events.

**Recent attempts** lists the last 100 of the last 7 days: when, which event, the status code or what went wrong, and
how long it took. The bodies are not kept. **Send again** sends that event once more, as it is now. **Send a test
event** sends a `ping` with empty `data`. The two together go at most 10 times a minute for one webhook.

## Privacy

A webhook sends conversations, contact names and email addresses, and messages to the system you choose. Your
company decides that, as it decides to use OpenChat. If the system is another company's, such as a CRM service,
name it in your privacy notice and check your agreement with that company. See [privacy and data](privacy.md).

Whoever runs the installation can turn webhooks off for everyone with the Worker variable `WEBHOOKS` set to `off`. They
also need `DATA_ENCRYPTION_KEY`, which keeps the signing secrets.
