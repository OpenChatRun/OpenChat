# ADR-0036: Telegram as a channel

**Status:** Accepted, 2026-12-15, by the owner, with the recommended answer to each [open
question](#open-questions): a bot only, with Telegram Business later; an edit shown as a line that keeps the original;
included in Cloud's free plan.

## Context

The README's roadmap lists Telegram as the one channel still missing, and its "Choose something else" paragraph sends
people who need Telegram to a competitor. The owner chose it as the next feature on 15 December 2026.

WhatsApp ([ADR-0026](0026-whatsapp-channel.md)), Messenger ([ADR-0027](0027-messenger-channel.md)) and Instagram
([ADR-0028](0028-instagram-channel.md)) already make a website's inbox take messages from other apps. Telegram follows
the same shape, but its **Bot API** is simpler than Meta's in almost every way. What it imposes, as read from Telegram's
documentation in December 2026:

- **A bot and its token.** A business creates a bot by talking to @BotFather in Telegram, and gets a token such as
  `123456789:AA…`. The token is the only credential: whoever holds it controls the bot. There is no app, no business
  verification and no review.
- **One webhook per bot.** `setWebhook` takes an HTTPS address and a `secret_token` of 1 to 256 characters, which
  Telegram sends back on every request in `X-Telegram-Bot-Api-Secret-Token`. The body is not signed; the secret is the
  check. Setting a webhook replaces any webhook the bot had, and turns off `getUpdates` polling.
  `allowed_updates` chooses which kinds of update are sent. Telegram retries a request that does not get a 2xx, and
  keeps undelivered updates for 24 hours.
- **Customers write first.** A bot cannot message someone who has not started it. A customer opens `t.me/<bot>` and taps
  **Start**, which sends `/start`, optionally with a payload from a deep link.
- **No reply window.** Once started, a bot may answer at any time, until the customer blocks it: sending then fails
  with 403 `Forbidden: bot was blocked by the user`, and a `my_chat_member` update says the customer left.
- **Customers are user IDs.** In a private chat the chat ID equals the user's ID, which is the same for every bot. Each
  update carries the sender's first name, optional last name, optional `@username` and usually their app's
  `language_code`. No email and no phone number, unless the customer chooses to share their contact.
- **Messages.** Text up to 4,096 characters. Photos (in several sizes), documents, audio, voice notes, videos, round
  video notes, stickers, animations, locations, venues, contacts, polls and dice. A file is fetched with `getFile`, which
  returns a path on `api.telegram.org/file/bot<token>/…`: the token is in the address, so it is never logged. A bot can
  download files up to 20 MB, and send files up to 50 MB.
- **Edits, reactions, no receipts.** A customer can edit a message (`edited_message`) and react to one
  (`message_reaction`, only when asked for in `allowed_updates`). In a private chat a bot is not told when the customer
  deletes a message, and never gets delivered or read receipts.
- **No echoes.** A bot is driven only through its API; nobody types into a bot from Telegram's own apps. So, unlike
  Messenger and Instagram, there is no other inbox whose replies must be shown.
- **Groups.** A bot can be added to groups and channels unless @BotFather's `/setjoingroups` turns that off.
- **Limits.** About one message a second to the same chat, with short bursts allowed, and about 30 a second across all
  chats. Past them Telegram answers 429 with `retry_after`.
- **Free.** Telegram charges nothing for bot messages. Its Bot Platform terms ask a bot's operator for a privacy policy;
  without one, Telegram's standard bot privacy policy applies.
- **Telegram Business.** A person with Telegram Premium can connect a bot to their own account, so the bot answers chats
  sent to that person (`business_connection` and `business_message` updates). That answers customers who write to a
  person rather than to a bot, but it needs a paid subscription and its updates differ. It is left for later.

**Step 1 note, 15 December 2026.** Built as decided, with these details the Decision did not settle. The shared code
that puts a customer's message into a conversation moved out of Messenger's into `channel-inbound`, which Telegram
uses too. Start is a visitor message with empty content and `telegram.started`, and its link's payload is kept on that
message as `telegram.start`, rather than on the conversation. A block or unblock is a system message with
`telegram.event`. The `@username` is kept on the identity and is in the contact's export; the dashboard does not show
it yet. `routing_rules` was rebuilt in migration 0055 so that its CHECK takes `telegram`. The connection's view reads
`getWebhookInfo` each time, so the admin sees whether Telegram is delivering. Until step 2 the composer takes notes
only on a Telegram conversation, and the assistant does not answer there.

**Step 1 tested on real Cloudflare, 16 December 2026**, with a real bot and the owner's Telegram account: connecting,
Start, text, a photo, a video, a location, an edit, a reaction, and a block then unblock all arrived as described in
[Cloudflare validation](../cloudflare-validation.md#telegram-on-real-cloudflare-2026-12-16).

**Step 2 note, 16 December 2026.** Built as decided. A failed reply keeps Telegram's code and its description, in
English, which the dashboard shows; a block, a revoked token (401), a turned-off bot and Telegram being unreachable are
in the dashboard's language. A customer marked blocked fails a reply without a request to Telegram, and a conversation
carries `telegramBlocked` so the composer closes. Telegram's 429 waits its `retry_after` in the queue. The assistant
leaves Start and reactions alone. Files go as a photo when JPEG or PNG up to 10 MB, otherwise as a document; a link in
a reply gets no preview. API minor 28; migration 0056 adds `telegram_sent`.

**Step 2 tested on real Cloudflare, 16 December 2026**, with the same bot: replies with splitting and files, a block,
Telegram's own 403, and Try again after the customer restarted the bot, as in
[Cloudflare validation](../cloudflare-validation.md#telegram-replies-on-real-cloudflare-2026-12-16).

## Decision

Telegram is a channel of a **website**, as WhatsApp, Messenger and Instagram are: one bot connected to one website, by
whoever may connect Messenger. Its conversations get that website's AI assistant, translation, saved replies, teams
and opening hours. What is not said otherwise works as ADR-0026 and ADR-0027 describe.

### Connecting

On the website's new **Telegram** tab, they paste the bot token. OpenChat:

1. checks it with `getMe`, and shows the bot's name and `@username`;
2. reads `getWebhookInfo`, and if the bot already sends its updates somewhere else, says so and asks before replacing
   it, since a bot has only one webhook;
3. makes a random secret, and calls `setWebhook` with the connection's own address, the secret, and
   `allowed_updates` = `message`, `edited_message`, `message_reaction`, `my_chat_member`.

There is nothing to paste into Telegram, unlike Meta. The token and the secret are sealed with `DATA_ENCRYPTION_KEY`,
as Meta's keys are. A bot token can belong to one connection only, across the installation. Turning the connection off
or deleting it calls `deleteWebhook`, so Telegram stops sending. The tab shows the bot's link, `t.me/<username>`, to put
on the website or in emails, and the guide says how to set a privacy policy and turn off groups in @BotFather.

### Receiving

- Each connection has its own webhook, `/api/v1/telegram/webhook/{connectionId}`: the secret header compared in
  constant time, 404 for an unknown or disabled connection, and 200 only after the update is written. Telegram's
  `update_id` together with the connection is the idempotency key.
- Only private chats are read. Updates from groups, supergroups and channels are acknowledged and dropped, and
  counted in the logs.
- A customer is a contact found through a new table of Telegram identities: connection and user ID, unique per
  connection. The name comes from the update itself, so no background job is needed; a later change of name is not
  followed. `@username` is kept on the identity and shown on the contact. A customer who shares their contact gives a
  phone number, kept on the contact like a WhatsApp number, but contacts are not merged automatically.
- The customer's `language_code` sets the conversation's visitor language, so translation works from the first
  message.
- Messages go to the newest open or pending conversation of that contact on that connection, as for the other
  channels. The first `/start` opens the conversation and is shown as a short line, "Started the bot", rather than as
  text; its deep-link payload is kept on the conversation, so a business can tell where the customer came from.
- Text, photos (the largest size), documents, audio, voice notes, videos, video notes, animations and stickers are
  kept; files are fetched into R2 by a background job, as Meta's are. A file over 20 MB, which a bot cannot download,
  and locations, venues, contacts' cards, polls and dice become a short line saying what was sent and that it can be
  seen in Telegram.
- An edit adds a line with the new text, "Edited a message: …", and keeps the original, as Instagram's unsend does. A
  reaction is shown as Messenger's are, as a line with the emoji.
- When the customer blocks the bot, a line says so; when they start it again, another says that.

### Replying

A reply is committed to D1, then a `telegram.send` job sends it with `sendMessage`, as plain text with no
`parse_mode`, so nothing a member types can be read as formatting. A longer reply is split at 4,096 characters, as
WhatsApp's are. A file is sent with `sendPhoto` or `sendDocument` from R2. A reply is **Sent** once Telegram accepts
it; there is no Delivered or Read. A 429 is retried after `retry_after`; a 403 marks the reply failed with "The customer
has blocked the bot", and other failures show Telegram's reason with Try again, as on the other channels. Internal notes
never leave OpenChat.

There is no window, so the composer never closes on Telegram, except while the customer has blocked the bot.

The assistant answers on Telegram as it does on the web, and does not answer `/start` alone, edits or reactions.

### Data

- `telegram_connections`: website, bot ID (unique across the installation), bot username and name, sealed token,
  sealed webhook secret with their key version, whether it is on.
- `telegram_identities`: contact, connection, user ID, username, whether the customer has blocked the bot; cascading
  with the contact, so erasure, export and retention reach it.
- `telegram_sent`: Telegram message ID, message, part, status and error, as `messenger_sent`.
- `conversations.channel_kind = 'telegram'`, the column ADR-0027 added for this purpose. The contract's channel enum
  gains `telegram`.

All migrations are expand only. One API minor version covers the channel and the connection routes.

### Cost and responsibility

Telegram is included in Cloud's free plan, within its existing limits; a new Telegram conversation counts towards the
monthly allowance as a Messenger one does, which on Cloud needs its own allowance migration, as Instagram's did. The
business is in its own agreement with Telegram. The privacy documents must say that a business that connects Telegram
receives and sends messages through Telegram: the owner checks that wording before Cloud turns Telegram on.

## Steps

1. **Connecting and receiving.** Connections, the Telegram tab, the webhook, identities, contacts, conversations,
   files into R2, the channel's mark in the dashboard's inbox and filters, export, erasure and retention, and the guide's
   setup page. Replies are refused with 409 `telegram_replies_unavailable` and the assistant does not answer, until
   step 2, so nothing is stored as sent that never left.
2. **Replying.** The send job, failures with Try again, splitting, files, blocked bots, the assistant and translation.
3. **The apps**, in the private repository: Telegram's mark and the blocked state. They need a new store build.

Each step is tested on real Cloudflare with a real bot and a real Telegram account before it is called done. A bot
costs nothing and takes a minute to make, so no step waits on anyone outside the project.

## Open questions

The owner chose the first answer to each on 15 December 2026.

1. **Bot only, or Telegram Business as well?** Recommended: bot only now. Business, where a bot answers a person's own
   chats, needs Telegram Premium and different updates, and can be added later on the same tables.
2. **Edits.** Recommended: show the new text as a line and keep the original. The alternative is to replace the
   message's text, which hides what the team first read.
3. **Cloud's free plan.** Recommended: included, as Messenger and Instagram are.

## Consequences

- Setting up Telegram takes a business a few minutes, with nothing to verify, so it may be the easiest channel to
  start with. The guide can say so.
- With no receipts, a Telegram reply never shows Delivered or Read. This is listed in known issues.
- A bot can belong to one webhook only. A business that already runs its bot elsewhere must give it up, or make a new
  bot for OpenChat.
- The token alone controls the bot, so a leaked token lets someone read and send as the business until it is revoked
  in @BotFather. It is sealed at rest, never logged, and never returned by the API once saved.
- OpenChat cannot delete messages from a customer's Telegram. Erasure removes them from OpenChat only.
- Most of the Meta channels' code is shared: the outbound job, statuses, Try again and file fetching. What is
  Meta-specific stays in `packages/core/src/meta.ts`.
