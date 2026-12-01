# ADR-0027: Facebook Messenger as a third channel

**Status:** Accepted, 2026-12-01, by the owner. The owner chose: a business connects by pasting its own Meta keys first,
with "Continue with Facebook" on Cloud later; replies typed in Meta's own inbox are shown in the conversation; the first
version replies within the 24-hour window only; Messenger is included in Cloud's free plan.

## Context

[ADR-0026](0026-whatsapp-channel.md) made WhatsApp a channel of a website and said a later channel on the same Meta
platform, such as Messenger or Instagram, could follow the same shape. The owner asked for Messenger next.

Messenger uses Meta's **Messenger Platform**: a Meta app, a Facebook Page linked to it, webhooks for what customers
send, and the Send API for replies. What it imposes, as read from Meta's documentation in December 2026:

- **A Page, a Meta app, and a Page access token.** The token comes from someone who can moderate the Page. A system
  user in the business portfolio can be given a token that does not expire, as for WhatsApp.
- **Webhooks, as for WhatsApp.** One HTTPS address per Meta app, proved with `hub.verify_token`, each request signed
  with the app secret in `X-Hub-Signature-256`. The Page must also be subscribed to the app, with
  `POST /{page-id}/subscribed_apps`, for the fields `messages`, `message_deliveries`, `message_reads` and
  `message_echoes`.
- **Who can write to the Page.** Meta's pages disagree. The overview says App Review is "not required if you only send
  and receive messages for your own Facebook Page". The webhooks page says that with Standard Access an app hears only
  from people who have a role on the app, and needs Advanced Access, which needs App Review and business verification,
  to hear from customers. Since January 2026 Meta also warns that apps without business verification may lose
  `pages_messaging`. This decides how hard setup is for a business, so step 1 tests it with a real Page and a person
  with no role on the app before anything else is built.
- **The 24-hour window.** A Page may reply freely for 24 hours after the customer's last message. Afterwards it may
  send only a tagged message. The `HUMAN_AGENT` tag lets a person reply for 7 days, but Meta must approve the app for
  it, and it is not available with Standard Access or in development mode. The tags for account, event and purchase
  updates were withdrawn in 2026.
- **Messenger itself is free.** Meta does not charge for messages within the window.
- **Customers are page-scoped IDs (PSIDs).** Each Page sees a different ID for the same person. The User Profile API
  gives the first and last name, and a profile picture link, for a PSID that has written to the Page.
- **Attachments come as links.** An image or file arrives as a URL on Meta's CDN. Meta does not say how long the link
  lasts, so it is fetched at once, as WhatsApp media is.
- **Echoes.** A reply typed in Meta Business Suite or the Page's own inbox comes back as a `message_echoes` webhook.

**Step 1 finding, 1 December 2026.** Tested with a real Page (OpenChat's own) and the business's own Meta app,
published but with no App Review and an unverified business portfolio: a message from a person with no role on the app
reached the webhook. So connecting by keys needs no App Review for a business's own Page; the app must be published,
which needs only a privacy policy URL. While the app is unpublished, only people with a role on it get through. The Page
token also needs `pages_read_engagement`, without which Meta does not let it read its own Page.

**Step 2 note, 1 December 2026.** Until step 3, a member's reply on a Messenger conversation is refused with 409
`messenger_replies_unavailable` and the composer takes notes only, and the assistant does not answer there: either would
otherwise be stored as if sent, and never reach the customer. Both lift in step 3. Step 2 also subscribes the Page to
`messaging_postbacks` and `message_reactions`, which it reads; Meta sends neither without them.

**Step 3 note, 1 December 2026.** Replies are sent as decided. Two details the Decision did not settle: each part
carries Meta's `metadata` field naming the OpenChat message, which Meta returns on the echo, so OpenChat's own replies
are told from those typed in Meta's inbox even before their message ID is recorded; and an echo is stored only in an
existing conversation, as a system message, without reopening it. Echoed files are a line saying so, not fetched. An
echo does not stop the assistant, since Meta's automatic replies arrive the same way. Reactions do not start the
assistant. Tested the same day on real Cloudflare with the real Page: a text reply and a reply with a picture reached
a phone, each became Delivered then Read, and a reply typed in Meta Business Suite was shown as sent from Messenger
while OpenChat's own replies were not shown twice. The test found that Meta's read names the read message's own time
at Meta, earlier than Meta's answer to the send, so each part's time is now taken before the request.

## Decision

Messenger is a channel of a **website**, exactly as WhatsApp is: one Facebook Page connected to one website, by whoever
manages websites. Its conversations get that website's AI assistant, translation, saved replies and opening hours.
Everything below that is not said otherwise works as ADR-0026 describes.

### Connecting

On the website's new **Messenger** tab, they paste the Page ID, a Page access token, and the Meta app's secret.
OpenChat checks them by reading the Page's name, subscribes the Page to the app's webhook fields itself, and shows the
webhook address and a verify token to paste into the Meta app. The token and secret are sealed with
`DATA_ENCRYPTION_KEY`, as WhatsApp's are. The guide walks through Meta's side, including App Review if step 1 shows it
is needed.

This works on every installation, Cloud included. A single Orango Labs app with "Continue with Facebook" on Cloud,
which needs Orango Labs' own business verification and App Review, can come later and fill the same fields. It is a
separate decision when it comes.

### Receiving

- Each connection has its own webhook, `/api/v1/messenger/webhook/{connectionId}`, with the same checks as WhatsApp's:
  verify token in constant time, signature before parsing, 404 for an unknown or disabled connection, 200 only after
  the batch is written, the Messenger message ID (`mid`) as idempotency key.
- A customer is a contact found through a new table of Messenger identities: connection, Page ID and PSID. The first
  message makes a contact named from the User Profile API, fetched in a background job so the webhook stays fast.
  Messenger gives no email or phone, so nothing is merged automatically.
- Messages go to the newest open or pending conversation of that contact on that connection, as for WhatsApp.
- Text, images, files, audio, video and stickers are kept; attachments are fetched into R2 by a background job.
  Anything else, such as a location, a reaction or a button the customer tapped, becomes a short line saying what was
  sent and that it can be seen only in Messenger.

**Echoes**, the replies someone types in Meta's own inbox, are shown in the conversation as a reply marked "Sent from
Messenger", with no member as author, so the team sees the whole conversation. An echo of a reply OpenChat itself sent
is recognised by its message ID in `messenger_sent` and ignored.

### Replying

A reply is committed to D1, then a `messenger.send` job sends it with the Send API to the PSID, with
`messaging_type: RESPONSE`. Delivery and read webhooks mark it delivered and read; a failure shows Meta's reason with
Try again, as for WhatsApp. Internal notes never leave OpenChat.

When 24 hours have passed since the customer's last message, the composer says the window has closed and does not
send. The 7-day `HUMAN_AGENT` tag needs each business's Meta app approved for it, so it may become an option a
business turns on after Meta approves it, in a later step and a separate decision.

### Data

- `messenger_connections`: website, Page ID (unique across the installation), Page name, sealed token, app secret and
  verify token with their key version, whether it is on.
- `messenger_identities`: contact, connection, PSID, unique per Page, cascading with the contact so erasure, export
  and retention reach it.
- `messenger_sent`: Messenger message ID, message, part, status and error, as `whatsapp_sent`.
- **The channel of a conversation.** `conversations.channel` has a CHECK that allows only `web` and `whatsapp`, and
  SQLite cannot change a CHECK without rebuilding the table. Rebuilding `conversations` is what the
  [data model](../data-model.md) says to avoid, since `DROP TABLE` cascades to every message. So a migration adds a
  second column, `conversations.channel_kind`, with no CHECK in SQL, and the code validates it: `messenger` for
  Messenger conversations, and null otherwise. The API's `channel` is `channel_kind` when it is set, else `channel`. A
  Messenger conversation keeps the default `channel = 'web'` in SQL, so in step 2, before any Messenger conversation
  can exist, every check that keeps widget-only features to the web is changed to read the combined channel, and a
  test fails if code compares the raw `channel` column. Instagram, if it comes, uses the same column.

All migrations are expand only.

### Cost and responsibility

Messenger is included in Cloud's free plan, within its existing limits; a new Messenger conversation counts towards the
monthly allowance as a WhatsApp one does. The business is in its own contract with Meta. The privacy documents must
say that a business that connects Messenger sends its replies through Meta, as they now say for WhatsApp: the owner
checks that wording before Cloud turns Messenger on.

## Steps

1. **Connecting, and the access question.** `messenger_connections`, the Messenger tab with its check and the Page
   subscription, the webhook's verification and signature check, and the guide's setup page. Then a real test: a
   person with no role on the Meta app writes to a real Page, and we record whether the webhook hears it without App
   Review. The guide and this ADR are updated with the answer.
2. **Receiving.** Identities, contacts with names, conversations with `channel_kind`, attachments into R2, the channel
   shown in the inbox, and export, erasure and retention reaching the new rows.
3. **Replying.** The send job, statuses, failures with Try again, the 24-hour window, echoes as chosen, the assistant
   and translation.
4. **The apps**, in the private repository: the Messenger mark and the closed window. They need a new store build.

Each step is tested on real Cloudflare with a real Page before it is called done.

## Consequences

- Most of WhatsApp's code (sealing, signed webhooks, identities, send jobs, statuses, the window) is shared by moving
  it behind a small channel interface in step 1, not copied.
- If Meta does require App Review for each business's own app, setting up Messenger by keys becomes a matter of days,
  not half an hour, and "Continue with Facebook" on Cloud becomes the practical way for most businesses.
- Without `HUMAN_AGENT`, a business cannot answer on Messenger more than 24 hours after the customer last wrote. This
  is listed in known issues.
- OpenChat cannot delete messages from a customer's Messenger. Erasure removes them from OpenChat only.
- A new API minor version, for `messenger` as a channel and the connection routes.
