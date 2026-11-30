# ADR-0026: WhatsApp as a second channel

**Status:** Accepted, 2026-11-30, by the owner. The owner chose: a business connects WhatsApp by pasting its own Meta keys
first, with a "Connect with Facebook" button later on Cloud; the first version replies within WhatsApp's 24-hour
window only, and template messages come later; WhatsApp is included in Cloud's free plan.

## Context

OpenChat talks to customers through one channel: the website widget, with email follow-ups when the visitor has
left. The owner asked for WhatsApp, the first step towards an omnichannel inbox: one inbox for every place customers
write from.

The only official way for a business to send and receive WhatsApp messages from its own software is Meta's
WhatsApp Business Platform, through the **Cloud API**, which Meta hosts. Tools that drive WhatsApp Web or the phone
app instead break Meta's terms and get numbers banned, so they are not considered.

What the Cloud API imposes, as of November 2026:

- **A business account and a number of its own.** The business needs a Meta business portfolio, a WhatsApp Business
  Account, and a phone number registered to the Cloud API. Meta verifies the business.
- **Webhooks.** Meta sends incoming messages and delivery statuses to one HTTPS address per Meta app. It signs each
  request with the app secret (`X-Hub-Signature-256`, HMAC-SHA256 of the body), proves the address with a
  `hub.verify_token` challenge, and retries a request that is not answered with 200.
- **The 24-hour window.** A business may send any message only within 24 hours of the customer's last message to
  it. Outside that window it may send only a template approved by Meta in advance.
- **Meta bills the business.** Since 1 October 2026, service messages (replies within the window) are charged per
  message by the recipient's market, after 1,000 free a month for each business number. Templates are charged too.
  The bill goes to the account that sent them.
- **Customers may hide their number.** Since April 2026 webhooks carry a business-scoped user ID (BSUID), such as
  `US.13491208655302741918`. A customer who has set a WhatsApp username is identified by it alone, without a phone
  number, unless they have written from or been written to on that number in the last 30 days. A business can write
  to a BSUID. A change of number gives the customer a new BSUID, reported in a `system` message.
- **Media expires.** An incoming image or file comes as a media ID, and the link to fetch it lasts 5 minutes.
- **AI.** Meta charges "AI Providers", who offer general-purpose assistants, differently since 16 February 2026.
  A business whose own assistant answers questions about its own products, as OpenChat's does
  ([ADR-0022](0022-ai-assistant.md)), is not one as we read the terms. That is our reading, not Meta's word.

Connecting a number can be done in two ways. A business can create a Meta app, a permanent access token for a
system user, and copy the IDs into OpenChat. Or a platform that Meta has approved as a **Tech Provider** offers
"Connect with Facebook" (Embedded Signup), which does the same in a pop-up. The second needs Orango Labs to pass
Meta's business verification and app review, and can work only on Cloud, since a self-hosted installation is not
the Tech Provider.

## Decision

WhatsApp is a channel of a **website**. Whoever manages websites connects one WhatsApp Business number to one
website: an installation admin ([ADR-0016](0016-installation-admin-replaces-workspace-managers.md)), or on Cloud the
organisation's admin. Its conversations belong to that website. They then get that website's AI assistant, translation, saved replies and
opening hours without new settings. The inbox shows every conversation in one list, each marked with its channel.

### Connecting

1. **Keys first.** On the website's new WhatsApp tab, they paste the phone number ID, the WhatsApp Business
   Account ID, a permanent access token, and the Meta app's secret. OpenChat checks them by reading the number's
   name from the Graph API, then shows the webhook address and a verify token to paste into the Meta app. The guide
   walks through Meta's side step by step. This works on every installation, Cloud included, and needs nothing from
   Meta for us.
2. **"Connect with Facebook" later, on Cloud only,** once Orango Labs is a Tech Provider. It fills in the same fields,
   so nothing else changes. It is a separate decision when it comes.

The access token and the app secret are stored with the `DATA_ENCRYPTION_KEY` scheme the
[security document](../security.md#secrets) already describes for workspace credentials: AES-GCM, bound to the
workspace and the channel as associated data, with a key version on each row. That scheme was planned but never
built, so this ADR builds it. They are never returned by the API, never logged, and are replaced, not shown, when
edited. A number can be connected to one website of one installation at a time.

The Graph API version is fixed in one constant, moved forward by a deliberate change, because Meta retires a version
two years after its release.

### Receiving

Each connection has its own webhook address, `/api/v1/whatsapp/webhook/{connectionId}`, since each business brings
its own Meta app and so its own app secret. The webhook:

- answers Meta's `hub.challenge` only when the verify token matches, compared in constant time;
- rejects a request whose `X-Hub-Signature-256` does not match the body, before it parses any JSON, and returns 404
  for a connection that does not exist or is turned off;
- writes each message to D1 in one batch, and answers 200 only after that. The WhatsApp message ID is the message's
  idempotency key, so Meta's retries write nothing twice ([rule 7](../../../AGENTS.md#rules-that-are-easy-to-break));
- leaves anything slow to a background job: fetching media into R2 as an attachment within its 5 minutes, push
  notifications, the assistant, translation.

A customer is a **contact** found through a new table of WhatsApp identities: connection, BSUID, and phone number
when Meta gives one. A first message makes a contact with the WhatsApp profile name and, if known, the phone number.
A WhatsApp contact is never merged automatically with a website contact who typed the same number into the widget,
since that number was never proven. A member can merge them by hand, as today. A change of number updates the
identity from the `system` message.

A message goes to the contact's newest open or pending conversation on that connection, or starts a new one if there
is none. A resolved conversation is not reopened.

Text, images, documents, audio, video and stickers are kept: media as attachments, with their caption as text.
Anything else, such as a location, a contact card, or a reaction, becomes a short line saying what was sent and that
it can be seen only in WhatsApp. Nothing is lost silently.

### Replying

A member replies as on the website. The reply is committed to D1 first, then a `whatsapp.send` job sends it to the
Cloud API, addressed to the phone number if there is one, or else the BSUID. Meta's status webhooks then mark it sent,
delivered, read, or failed, with Meta's reason. A failed reply says so in the inbox, with Try again. Internal notes
never leave OpenChat, as for the widget ([rule 4](../../../AGENTS.md#rules-that-are-easy-to-break)).

When the window has closed, which is 24 hours after the customer's last message on that connection, the composer
says so and does not send. Template messages, which would open a conversation outside the window, are a later step
and a separate decision. Email follow-ups do not apply to WhatsApp conversations: the customer gets the reply on
WhatsApp.

The AI assistant answers WhatsApp customers as it does visitors, when it is on for the website, and its messages are
marked as the assistant's in the inbox as they are now. Meta's rule that a customer must be able to reach a person is
met by the assistant's existing handover. Translation works as for the widget. Ratings, the help tab, the visitor's
page and attributes are widget-only.

### Data

- A new table `whatsapp_connections`: the website, the IDs, the encrypted token and secret with their key version, the
  verify token, encrypted too so that it can be shown again, the number's display name, and whether it is on.
- A new table `whatsapp_identities`, cascading with the contact, so erasure, export and retention reach it.
- `conversations.channel`, `web` or `whatsapp`, defaulting to `web`, with its CHECK in the migration, as for other
  added columns.
- Delivery status in the metadata of the message. No new column.

All migrations are expand only.

### What it costs and who is responsible

The business pays Meta for its messages, on its own account. OpenChat neither charges for nor marks up WhatsApp
messages. WhatsApp is included in Cloud's free plan, within its existing limits: a new WhatsApp conversation counts
towards the monthly allowance as a new widget conversation does, which needs a change to Cloud in step 2.

For personal data, the business chooses to use WhatsApp and is in a contract with Meta for it. OpenChat processes
the messages as it processes the widget's. Meta is not a subprocessor of Orango Labs for Cloud, since we do not send
data to Meta of our own accord, but the privacy documents must say that a business that connects WhatsApp sends its
replies through Meta. The owner should check that wording before Cloud turns WhatsApp on.

## Steps

1. **Connecting.** `DATA_ENCRYPTION_KEY` and the encryption helper, `whatsapp_connections`, the WhatsApp tab with
   its check, the webhook's verification and signature check, and the guide's setup pages.
2. **Receiving.** Identities, contacts and conversations from incoming messages, media into R2, the channel shown in
   the inbox and the conversation, and export, erasure and retention reaching the new rows.
3. **Replying.** The send job, delivery statuses, failures with Try again, the 24-hour window in the composer, and
   the assistant and translation on WhatsApp.
4. **The apps,** in the private repository: the channel mark and the closed window. They need a new store build.

Each step is tested on real Cloudflare with a real WhatsApp test number before it is called done. Meta gives every
developer app a free test number.

## Consequences

- OpenChat gains its first external dependency beyond APNs, FCM and email providers. The technology baseline and the
  list of external services are updated in step 1.
- The inbox is no longer only for website visitors. Code that assumed every conversation has a browser visitor,
  such as the widget's socket, ratings and the visitor's page, is checked and kept to `channel = 'web'`.
- Setting up WhatsApp by keys takes a business about half an hour in Meta's dashboard. The button on Cloud will make
  it a minute, but needs Meta's approval first.
- Without templates, a business cannot write first or after 24 hours. That is the main limit of the first version,
  and is listed in known issues.
- OpenChat cannot delete messages from a customer's WhatsApp. Erasure removes them from OpenChat only, and the
  guide says so.
- A later channel, such as Instagram or Messenger, which use the same Meta platform and webhooks, can follow the same
  shape: a connection belongs to a website, an identity maps a customer to a contact, and `conversations.channel`
  gains a value.
- A new API minor version, for `channel` on conversations and the connection routes.
