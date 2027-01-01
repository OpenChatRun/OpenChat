# Data model and D1 design

The schema is [`packages/database/src/schema/index.ts`](../../packages/database/src/schema/index.ts), and the generated migrations sit beside it. The tests under [Verification](#verification) run in workerd against those migrations, and spike S4 repeated the key ones on real D1 ([results](cloudflare-validation.md#phase-0-spike-results)).

## Principles

- **D1 is the source of truth.** Durable Objects, queues, and the relay hold nothing that cannot be rebuilt.
- **One database per installation for the MVP.** Static bindings make per-tenant databases awkward, and the 1,000 queries/s ballpark is enough for early installations.
- **Tenant boundaries are enforced by the schema**, not just by application code.

## Identifiers and time

| Item | Decision | Reason |
|---|---|---|
| IDs | `<prefix>_<26 chars>`: Crockford base32 of a UUIDv7, for example `conv_01JCQ...` | Time-sorted primary keys keep B-tree writes local. The prefix makes logs readable and catches mistakes. Generated in `packages/shared`, because `randomUUIDv7` is unavailable in Workers. |
| Tenant identifier in a record | `workspace_id` on every workspace-owned table | Spec requirement |
| Timestamps | INTEGER milliseconds UTC in the database, RFC 3339 in the API | Compact and sortable |
| Clock for cursors | Columns used as sync cursors take their time from the database in SQL | Worker clocks at different edge locations can disagree, and a cursor based on them can skip rows. Sync also overlaps its cursor by 5 seconds. Confirm SQL function support on D1 in S4. |

## Schema notes

Beyond the spec's entities, the schema adds what stated requirements need:

| Addition | Requirement it serves |
|---|---|
| `installation` | Which relay has accepted it, and which one an admin disconnected from (`relay_disconnected_id`, which turns push off while that relay is configured), public URL. `signup_policy` is no longer read ([ADR-0016](decisions/0016-installation-admin-replaces-workspace-managers.md)) |
| `auth_sessions`, `auth_tokens`, `login_codes`, `google_app_codes` | Sessions, refresh tokens, reset, verification, one sign-in code per user, and phone apps' one-time codes after Google ([ADR-0025](decisions/0025-email-codes-and-google-sign-in.md)). `invitations` is unused, and stays until a later migration removes it |
| `sso_identities` | A person's account at the installation's identity provider: its issuer and `sub`, unique together, the sealed refresh token, when to ask next, since when it has not answered, and when it refused them. `auth_sessions.method` is `sso` for sessions made that way, and NULL for others ([ADR-0050](decisions/0050-single-sign-on.md)). Kept until an admin removes the link, or the person moves to another provider |
| `visitors` | Multiple devices per contact; contact merge |
| `messages.seq`, `public_seq`, `visibility`, `client_message_id` | Ordering, note isolation, idempotency |
| `conversation_read_cursors` | Delivered and read status without one row per message and reader |
| `conversations.version`, `last_mutation_id` | Optimistic concurrency without interactive transactions |
| `auth_tokens.consumed_by` | The same guard for one-time tokens: later statements in a reset batch apply only to the attempt that spent the token |
| `conversations.next_automation_at` | Inactivity detection without table scans |
| `conversations.next_reply_email_at`, `reply_emailed_seq` | Replies by email ([ADR-0029](decisions/0029-email-replies.md)): when to look at a website conversation's unread replies next, with a partial index as above, and the `public_seq` the last reply email reached, which only rises. `workspaces.reply_email_enabled`, on by default, and `reply_email_wait_minutes`, 5 by default, are the supervisor's settings, audited as `email.reply_settings_changed`. `email_deliveries (workspace_id, created_at)` is indexed for the daily limits. Migration 0044, which also sets `reply_emailed_seq` to each conversation's `last_public_seq`, so nothing written before it is emailed |
| `website_email_channels` | A website's address for email forwarded from its support address ([ADR-0030](decisions/0030-email-channel.md)): the code in `inbox+<code>@…`, kept as it is, since it is shown and proves no more than a support address does; the support address, shown only; when an email last arrived; and the link in Gmail's latest forwarding confirmation. One per website, deleted with it |
| `email_message_ids` | The SHA-256 of each `Message-ID` an email conversation has received or sent, so that an answer naming one joins it. Deleted with its conversation. An email conversation has `channel_kind = 'email'` and its `subject`; its customer is a contact of their own, whose ID comes from the address, never a widget contact with the same typed address. Its messages have `email` in their metadata: `proven` and the whole `messageId`, which replies name in `References` and the API never shows, and `cc`, `from` and `filesNotKept` when there are any; a reply's has `delivery` and, when it failed, `error`. `conversations.spam_at` marks spam, and `contacts.email_trusted_at` a sender a member marked Not spam (step 3) |
| `conversation_reply_addresses` | Answers by email ([ADR-0029](decisions/0029-email-replies.md) step 2): the hash of the token in each reply email's Reply-To, with its conversation, which it is deleted with. A message that came by email has `email` in its metadata: empty, or `from` when the sender was not the contact, and `filesNotKept` |
| `tags`, `conversation_tags`, `contact_tags` | Tagging |
| `contact_not_duplicates` | Pairs of contacts a supervisor said are not one person ([ADR-0037](decisions/0037-merging-contacts.md)) |
| `push_subscriptions` | Replaces `Devices`. Holds handles, never APNs tokens, and `preview_key`, the phone's public key that each notification is encrypted to ([ADR-0017](decisions/0017-encrypted-notifications.md)). Migration `0010` deleted rows without one. Migration `0011` dropped `workspaces.relay_display_name`, because the relay holds no workspace names |
| `email_suppressions`, `email_deliveries` | Suppression and duplicate prevention |
| `email_unsubscribe_links` | One row per link sent, with a hash of its token. [Contact erasure](#contact-export-and-erasure) removes a contact's links |
| `contacts.follow_up_consent_*` | Consent evidence |
| `contacts.attributes_json` | What the website's page said about the visitor: the API's `attributes`, a flat JSON object. Written only by `PATCH /api/v1/widget/me`, which replaces it whole, and read on the contact. See [widget](widget.md#attributes) |
| `conversations.next_target_at` | The response-time sweep (ADR-0041), with a partial index, as for `next_automation_at` |
| `flow_runs` | One `running` or `waiting` run per conversation (partial unique `flow_runs_active_uq`), and one run per conversation and start key (`flow_runs_start_uq`), so a rule's job run twice starts one. A run moves only by compare-and-set on `(state, step_id, attempts)` |
| `response_target_events` | Each response-time clock's outcome once: its ID is `rte_<conversation>_<kind>_<start>`, so a job run twice writes it once |
| `automation_runs` | At most one run per rule and event: a follow-up email per quiet period, or an automation rule per conversation start (`start`), customer message (`message:<seq>`) or quiet period (the `public_seq` of the last public message no rule sent, as a bare number, as follow-up rules have it). `outcome` is `running` while its actions are under way, then `done` or a short refusal code. `automation_runs_rule_recent_idx` (migration 0062) lists a rule's latest runs |
| `outbox`, `job_receipts`, `failed_jobs` | Reliable dispatch, consumer idempotency, durable failure records |
| `audit_log` | §18 |
| `whatsapp_connections` | A WhatsApp Business number connected to a website, one per website, and a number on one website only ([ADR-0026](decisions/0026-whatsapp-channel.md)). The access token, the app secret and the webhook's verify token are sealed with `DATA_ENCRYPTION_KEY` and share `key_version`. Changed only by an installation admin, each change audited as `whatsapp.connected`, `whatsapp.updated` or `whatsapp.disconnected` in [Pattern 2a](#pattern-2a-the-audit-row-as-the-guard). Goes with its website. Migration 0036 |
| `messenger_connections` | A Facebook Page connected to a website for Messenger, one per website, and a Page on one website only ([ADR-0027](decisions/0027-messenger-channel.md)). As `whatsapp_connections`: the Page access token, the app secret and the verify token sealed with one `key_version`, changes by an installation admin audited as `messenger.connected`, `messenger.updated` or `messenger.disconnected`, and gone with its website. Migration 0039. Migration 0042 adds the Instagram account linked to the Page ([ADR-0028](decisions/0028-instagram-channel.md)): `instagram_account_id` (unique across the installation, kept when Instagram is turned off), `instagram_username` and `instagram_enabled` |
| `messenger_identities` | A Messenger customer of one connected Page: Meta's page-scoped ID (`psid`), unique per Page in a workspace ([ADR-0027](decisions/0027-messenger-channel.md)). Keyed by the Page's ID, not the connection, and made with its contact on the first message, with IDs derived from who the customer is, as for WhatsApp. The contact's name comes afterwards from Meta, by a job, and only fills an empty name. Goes with its contact. Migration 0040. Migration 0043 adds `channel`: `instagram` for a customer of the Instagram account linked to a Page ([ADR-0028](decisions/0028-instagram-channel.md)), whose account ID is in `page_id` and Instagram-scoped ID in `psid`, `messenger` otherwise, checked in code. The two kinds of ID never collide, so the unique key is unchanged |
| `telegram_connections` | A Telegram bot connected to a website, one per website, and a bot on one website only (`bot_id` unique) ([ADR-0036](decisions/0036-telegram-channel.md)). The bot's token and the webhook's secret sealed with one `key_version`, the bot's username and name as Telegram last gave them, changes by an installation admin audited as `telegram.connected`, `telegram.updated` or `telegram.disconnected`. Gone with its website. Migration 0055 |
| `telegram_identities` | A Telegram customer of one bot: their user ID, unique per bot in a workspace, their `@username` as their last message gave it, and whether they have blocked the bot. Keyed by the bot's ID, not the connection, and made with its contact, named from the update, on the first message, with IDs derived from who the customer is. Goes with its contact. Migration 0055 |
| `whatsapp_templates` | A copy of a connection's message templates as Meta lists them ([ADR-0034](decisions/0034-whatsapp-templates.md)): name, language, Meta's category and status, `parameter_format` and the components as Meta gave them, at most 250. Replaced in one batch when a member reads the list and the connection's `templates_synced_at` is more than 5 minutes old, or on **Refresh** (6 a minute per website); a template keeps its ID while its name and language stay. A change of the connection's business account clears both. Holds nothing about a customer. Goes with its connection. Migration 0053. A template a member sends is an ordinary member message: its filled-in text is the content, and `metadata_json.whatsapp.template` holds the template's ID, name, language, category, `parameterFormat` and the values given, which the send job reads; Analytics counts them through the partial index `messages_whatsapp_template_idx` (migration 0054) |
| `whatsapp_identities` | A WhatsApp customer on one connected number: Meta's business-scoped user ID, their phone number (`wa_id`), or both, each unique per number in a workspace ([ADR-0026](decisions/0026-whatsapp-channel.md)). Keyed by Meta's ID for the number, not the connection, so connecting a number again finds the same contacts. A first message makes the identity and its contact together, with IDs derived from who the customer is, so two first messages at once agree on one. Goes with its contact. Migration 0037 |
| `conversations.channel` | `web` or `whatsapp`, defaulting to `web`, with its CHECK written by hand in migration 0037. A WhatsApp message goes to the customer's newest open or pending WhatsApp conversation on that website, or a new one whose ID comes from the conversation before it, so two messages at once agree. Its WhatsApp message ID is its `client_message_id`. Older follow-up rules never schedule `next_automation_at` for WhatsApp; automation rules with a time trigger do. A file still to fetch, or something OpenChat cannot show, is under `whatsapp` in `messages.metadata_json`, and so is a reply's `delivery` and its `error`. Meta's 24-hour window runs from the latest `last_visitor_message_at` of the customer's WhatsApp conversations on the website |
| `conversations.channel_kind` | `messenger` for a Messenger conversation, null otherwise ([ADR-0027](decisions/0027-messenger-channel.md), migration 0040); also `instagram`, `email` and `telegram` ([ADR-0036](decisions/0036-telegram-channel.md)), whose messages use the same shared `channel-inbound` code and carry `telegram` in `messages.metadata_json`. `channel`'s CHECK cannot take a new value without rebuilding the table, so a Messenger conversation keeps `channel = 'web'` and the API's channel is `COALESCE(channel_kind, channel)`. Anything that asks whether a conversation is on the widget must read that, never `channel` alone: `pnpm check:channel` fails on SQL that compares `channel` with `'web'`. Messenger messages follow WhatsApp's: newest open or pending Messenger conversation, Meta's message ID (`mid`) as `client_message_id`, and `messenger` in `messages.metadata_json` for a file still to fetch or something OpenChat cannot show |
| `whatsapp_sent` | Each part of a reply that went to WhatsApp, keyed by Meta's message ID, with Meta's status and, when it failed, `meta:<code>` or OpenChat's own reason under a made-up ID. Meta's error text is not kept. Goes with its message. Migration 0038 |
| `messenger_sent` | The same for Messenger ([ADR-0027](decisions/0027-messenger-channel.md) step 3), keyed by Meta's message ID (`mid`). Both tables are written by the shared `channel-outbound` code. Migration 0041 |
| `telegram_sent` | The same for Telegram ([ADR-0036](decisions/0036-telegram-channel.md) step 2), keyed `<bot ID>:<chat ID>:<message ID>`, since Telegram numbers messages per chat. A part is `sent` or `failed`: Telegram has no receipts. Migration 0056 |

### Tables without `workspace_id`

`installation`, `users`, `auth_sessions`, `auth_tokens`, `login_codes`, `google_app_codes`, `sso_identities`, `workspaces`, `job_receipts`, `failed_jobs`. This list is the allowlist for the CI check that every other table has the column. `outbox`, `audit_log`, and others do carry it.

Users are global to an installation, because one person can be a member of several workspaces.

Neither users nor members are deleted, because messages find their author through them. `users.disabled_at` marks a deactivated account and `workspace_members.removed_at` a removed member, whose `status` is also `suspended` so that every access check refuses them. Both can be undone ([ADR-0015](decisions/0015-installation-admin-and-reversible-removal.md)).

## Write patterns

D1 has no interactive transactions. A `batch()` commits atomically, but JavaScript cannot act between its statements. Therefore **all conditions must be expressed in SQL**, and a statement must be able to tell whether an earlier one in the batch took effect.

### Pattern 1: idempotent message insert

```sql
-- batch([...]) with $mid a freshly generated message ID
INSERT INTO messages (id, workspace_id, conversation_id, seq, public_seq, client_message_id, visibility, ...)
  SELECT $mid, c.workspace_id, c.id, c.last_message_seq + 1,
         CASE WHEN $vis = 'public' THEN c.last_public_seq + 1 END, $clientId, $vis, ...
  FROM conversations c WHERE c.workspace_id = $w AND c.id = $c
  ON CONFLICT (workspace_id, conversation_id, client_message_id) DO NOTHING;

UPDATE conversations
   SET last_message_seq = last_message_seq + 1,
       last_public_seq = last_public_seq + CASE WHEN $vis = 'public' THEN 1 ELSE 0 END,
       last_message_at = $now, version = version + 1, updated_at = $now
 WHERE workspace_id = $w AND id = $c
   AND EXISTS (SELECT 1 FROM messages m WHERE m.id = $mid);

INSERT INTO outbox (id, workspace_id, topic, aggregate_id, payload_json, created_at)
  SELECT $oid, m.workspace_id, 'message.created', m.id, $payload, $now
  FROM messages m WHERE m.id = $mid;
```

- The freshly generated `$mid` exists only if the insert took effect, which guards the two later statements.
- A replay of the same `clientMessageId` changes nothing. `meta.changes = 0` on the first statement tells the handler to read and return the original message with 200, not 201.
- A wrong workspace or conversation also changes nothing, so the handler returns 404.
- Because D1 executes one batch at a time, `seq` cannot collide. The unique index is a second safeguard.
- **Two sequences.** Agents use `seq`, covering everything. Visitors see `public_seq` under the name `seq`. Internal notes do not consume it, because gaps would let a visitor count private notes and would break gap detection in the widget.

A visitor's first message also creates the conversation, in the same batch. The conversation's ID is derived from the visitor and the `clientMessageId`, so a retry reaches the same row and becomes a replay. Those IDs are not time-sorted, which matters less here than a retry never creating a second conversation.

### Pattern 2: compare-and-set with a follow-up statement

```sql
UPDATE conversations
   SET assigned_member_id = $m, version = version + 1, last_mutation_id = $mutation, updated_at = $now
 WHERE workspace_id = $w AND id = $c AND version = $expected;

INSERT INTO conversation_events (id, workspace_id, conversation_id, event_type, ...)
  SELECT $eid, workspace_id, id, 'assigned', ...
  FROM conversations WHERE workspace_id = $w AND id = $c AND last_mutation_id = $mutation;
```

If the update changed no rows, the API returns 409 with the current version.

> **Do not guard follow-up statements with `version = $expected + 1`.** A prototype did this and failed: when a concurrent writer has already advanced the version, the stale request's update correctly does nothing, but its follow-up still matches and writes a false audit event. `last_mutation_id` is unique to the request, so it can only match the request's own update. `changes()` might also work, but its behaviour across D1 batch statements is not documented, so it is not used.

### Pattern 2a: the audit row as the guard

For a table with no `last_mutation_id`, such as `workspace_members`, the first statement inserts an audit row with `INSERT ... SELECT ... WHERE <the rule>`, using a fresh ID. Later statements check that this row exists. The action and its audit record therefore cannot disagree, and a refused action leaves no trace. `consumed_by` on `auth_tokens` does the same job for one-time tokens.

### Pattern 3: reads that inform a write

Authorisation reads happen before the batch, and that is acceptable because the batch re-checks tenancy in its own SQL. A membership revoked in the gap between the two allows at most one further write. Where that matters, such as last-owner protection, the rule goes in the statement's `WHERE` clause.

## Contact export and erasure

For a person's request to see, or delete, what a workspace holds about them. Both need an installation admin who is an active member of the workspace ([ADR-0016](decisions/0016-installation-admin-replaces-workspace-managers.md): managing does not include reading). Any other member gets 403, and anyone else 404.

**Export** (`GET …/contacts/{id}/export`) reads in one batch, so it is one consistent view: the contact, including its attributes and follow-up consent; their tags; their browsers (`visitors`); how WhatsApp knows them (`whatsapp_identities`); how Messenger and Instagram know them (`messenger_identities`); how Telegram knows them (`telegram_identities`); their conversations, each with its channel, with every message; each file's name, type, and size, not its content; and the email suppression for their address. A message says only whether a visitor, a colleague, or the system wrote it, never which colleague. Internal notes are left out unless `include=notes`, because the export is usually handed to the person it is about. Reading changes nothing and is not audited.

**A blocked contact** (`contacts.blocked_at`, migration 0068, [ADR-0045](decisions/0045-blocking-a-person.md)) gets nothing in: `messageStatements` refuses their messages, and the assistant's, a rule's and a flow's to them, and the statements that make a conversation for a customer refuse it.

**The team's notes** about a contact (`contacts.notes`, migration 0067) are for members only. Only reading or changing one contact returns them: the contact list, webhooks and the visitor's side never do, and the export has them only with `include=notes`, like internal notes. Merging keeps both contacts' notes, one under the other. Erasure removes them with the contact.

**Erasure** (`DELETE …/contacts/{id}`) is one batch in [Pattern 2a](#pattern-2a-the-audit-row-as-the-guard). The audit row `contact.erased` holds IDs only. Every statement after it depends on that row:

| Removed | How |
|---|---|
| The contact, their browsers, WhatsApp identities, conversations, messages, read positions, events, contact and conversation tags, and automation runs | Deleting the contact, by cascade. Messages stay in the customer's WhatsApp, which OpenChat cannot reach |
| File rows | Deleted first, because a file also refers to its message, without a cascade |
| Files in R2 | An outbox row, `contact.erased`, lists the conversation IDs. Dispatch deletes everything under `w/<workspace>/c/<conversation>/`, including files never sent, and the sweep retries until it is done |
| `email_unsubscribe_links` | By the contact's address, both as read before the batch and as stored at commit |
| `email_deliveries` | By the hash of the address, as the delivery log stores it |
| `failed_jobs` | Rows whose envelope names one of the conversations |
| Contacts merged into this one ([ADR-0037](decisions/0037-merging-contacts.md)) | Deleted, since they hold their own fields as they were when merged. Erasing a merged contact itself is refused with 409 `contact_merged`: erase the contact it was merged into |

**Erasure by whoever runs the installation.** `eraseContactAsInstallationAdmin` in `@openchat/core` runs the same batch for an installation admin who is not a member of the workspace, with the same audit row. Given a contact that was merged into another, it erases that other, which holds their data now. It has no route, and reads nothing back: it is for an operator's own code answering a request that reaches the operator and not the workspace, such as one a shop platform passes on. It is the one thing an installation admin can do to a contact without a membership; reading still needs one ([ADR-0015](decisions/0015-installation-admin-and-reversible-removal.md)).

**Kept, on purpose:** the `email_suppressions` row, so that an address that opted out stays out if it comes back as a new contact. The outbox rows of earlier events, which hold IDs only, and are purged on their usual schedule.

**Not reached:** a push job already queued holds a notification's text for at most an hour, when it expires. The relay holds nothing about contacts. Copies in D1 Time Travel last 30 days. Erasure does not close a visitor's open socket. Nothing more is published to it, because the conversation is gone, and it cannot get a new ticket, because the visitor's token is gone too.

## Merging contacts

[ADR-0037](decisions/0037-merging-contacts.md). A supervisor merges a **duplicate** into a **kept** contact with `POST …/contacts/{kept}/merge` and `{ "contactId": duplicate }`, in `packages/database/src/contact-merge.ts`. It is one batch in [Pattern 2a](#pattern-2a-the-audit-row-as-the-guard): the audit row `contact.merged` (IDs and a count of conversations) goes in only if, at commit, both contacts are in the workspace, differ, are not merged already, do not have two different emails, and do not both have a WhatsApp, Telegram, Messenger or Instagram identity on the same channel. Every later statement depends on that row:

| What | How |
|---|---|
| Conversations | Move to the kept contact, with `version` and `updated_at` moved so members' clients read them again |
| `visitors`, `whatsapp_identities`, `messenger_identities`, `telegram_identities` | Move to the kept contact |
| `contact_tags` | The kept contact gets the union |
| Name, email, phone | The kept contact's wins; an empty one is filled. An email taken from the duplicate brings its follow-up consent and `email_trusted_at` |
| Attributes | `json_patch`: the kept contact's keys win |
| First and last seen | The earlier and the later |
| Contacts merged into the duplicate before | Point at the kept contact, so a pointer never leads to another |
| The duplicate | Keeps its own fields, gets `merged_into_contact_id`, and leaves every list |
| `outbox` | `contact.merged`, for the `contact.merged` webhook |

A refused merge reads the two rows afterwards only to name the reason (409 `contact_merge_same`, `contact_merged`, `contact_merge_email_conflict` or `contact_merge_channel_conflict`).

**Following the pointer.** Every insert of a conversation, and the owner check of a customer's message, use `liveContactSql`, which reads `COALESCE(merged_into_contact_id, id)`. A webhook or widget request that read its contact just before a merge committed therefore files under the kept contact. An email contact's ID comes from its address, so `emailCustomer` returns the kept contact once its address's contact was merged.

**What a browser sees.** The widget's queries take only conversations whose `COALESCE(channel_kind, channel)` is `'web'`, on the visitor's own website, so a merged contact's other channels and websites never reach a browser.

**Possible duplicates** (step 2). `GET …/contact-duplicates` pairs contacts that are not merged, have a conversation not marked spam, and share an email (the column compares without case) or a phone number of at least seven characters once spaces, dashes, brackets, dots and a plus are removed. That form is an expression index, `contacts_phone_key_idx`, written by hand in migration 0057 because drizzle-kit splits it at its commas; `possibleDuplicates` repeats the expression exactly so that SQLite uses it, and puts `+` on the IDs it compares so that each side is found through the email or phone index rather than a walk over larger IDs. A pair sharing both is listed once, by email. Each pair carries the refusal a merge would meet (a phone pair may have two emails), and the API names the contact a merge keeps: more conversations, then seen first. At most 50, most recently seen first. **Not a duplicate** inserts a row in `contact_not_duplicates` (smaller ID first, a CHECK says so) behind a `contact.not_duplicate` audit row, once; both foreign keys cascade, so erasure and retention remove it with either contact. It does not stop a merge by hand, and is not in a contact's export: it is a supervisor's note about two contacts, not something the customer gave.

## The AI assistant

[ADR-0022](decisions/0022-ai-assistant.md), steps 1 to 3. Five tables, each with `workspace_id`, reached only through `assistantRepository`:

| Table | Holds |
|---|---|
| `assistant_settings` | One row per website: the name visitors will see, a model, or NULL for the installation's default, `enabled`, whether it answers visitors, `learn`, whether it learns from resolved conversations, and the team's own words, both nullable (migration 0032): `instructions`, its tone, and `handover_message` |
| `assistant_sources` | What the assistant answers from: a web page (`kind='page'`, with `url`) or pasted text (`kind='text'`, with `content`). `status` is `pending`, `indexing`, `ready` or `failed`, with `error_code`. `generation` goes up each time the source changes or is read again; `indexed_generation` is the one the chunks are from |
| `assistant_chunks` | Passages of a source, about 1,200 characters each. The ID is `<sourceId>.<generation>.<n>`, and is also the vector's ID in Vectorize |
| `assistant_usage` | Per workspace and UTC day: answers, pages read, and passages written. Answers are counted with `INSERT … ON CONFLICT DO UPDATE … WHERE answers < limit RETURNING`, so the daily limit holds without a read first |

**Generations guard the writes.** Indexing runs in a queue job, outside any transaction. Each statement that ends it (deleting old chunks, inserting new ones, marking the source ready) has `WHERE generation = ?` for the generation the job read. A job for a source that has since changed, or been deleted, writes nothing, and removes the vectors it wrote.

**Vectors live outside D1.** Vectorize has one namespace per workspace, and a metadata index on `websiteId`, so a query sees only one website. Removing a source, or replacing a generation, writes an outbox row, `assistant.vectors_removed`, listing the vector IDs, in the same batch as the D1 change. Dispatch deletes them, and the sweep retries until it is done. On real Vectorize, deletes and upserts took 30 to 60 seconds to show in queries ([validation](cloudflare-validation.md#ai-assistant-sources-on-real-cloudflare-2026-11-19)).

**Answering visitors (step 2).** Two columns, added by migration 0017 with hand-written CHECKs:

- A website's greeting that a visitor answered ([ADR-0032](decisions/0032-greetings-and-visitors-on-the-site.md)) is a public system text message, inserted in the visitor's batch before their message, with `metadata_json.greeting.id` naming the greeting in the website's settings and `client_message_id` `greeting:<the visitor's message's client ID>`. Its insert in sendVisitorMessage carries `AND c.status NOT IN ('open', 'pending')`, so it goes only into a resolved conversation. Analytics reads it as the conversation's message 1. No column or migration: greetings themselves live in `websites.settings_json`.
- An internal note that mentions someone ([ADR-0044](decisions/0044-mentions-in-internal-notes.md)) has `metadata_json.mentions`: `memberIds`, `teamIds`, and `notified`, the members told, as they were when it was written. No migration.
- `messages.assistant_id` names the `assistant_settings` row that wrote a message. Such a message has `sender_type = 'system'` (`messages_assistant_ck`), visibility `public`, `metadata_json.assistant` of `answer` or `handover`, and for a handover `metadata_json.reason`: `asked`, `no_sources`, `unsure`, `turns`, `limit` or `error`. A handover whose content is the team's own `handover_message` also has `metadata_json.custom` true, which reaches the visitor as `assistant.custom`: the widget then shows the content, where it otherwise shows its own words in the visitor's language. Its sender name is the assistant's current name.
- `conversations.assistant_state`: NULL (never answered), `answering`, `handed_over` or `stopped` (`conversations_assistant_state_ck`).

| From | To | When |
|---|---|---|
| NULL or `answering` | `answering` | The assistant answers |
| NULL or `answering` | `handed_over` | The assistant hands over |
| NULL or `answering` | `stopped` | A member replies, writes a note, or the conversation is assigned to someone |

`handed_over` and `stopped` are final. An assistant message is a Pattern 1 insert, with `client_message_id = 'assistant:<visitorMessageId>'`, so a retried job writes it once. Its `INSERT … SELECT` also requires, at commit, that the visitor's message is still the conversation's last, that nobody has the conversation, that the state is NULL or `answering`, and that the website's assistant is still enabled. If anything changed while the model was thinking, nothing is written.

**Learned answers (step 3).** `assistant_learned` holds one row per conversation (`assistant_learned_conversation_uq`): a `question` and `answer` the model wrote from it, never its messages, with a `status`: `pending`, `approved`, `rejected`, or `discarded` when nothing could be learned, with `discard_reason`. `learned_seq` is the conversation's last message when it was read, so it is read again only after new messages, and never over a supervisor's decision. Only `approved` rows are used. `workspaces.assistant_auto_approve` saves new ones as approved; a change is audited as `assistant.auto_approve_changed`.

**Unanswered questions** are not stored: they are read from the assistant's handover messages, which already carry `assistant_id`, the reason in `metadata_json` (`no_sources` or `unsure` are the ones listed), and the visitor's message they answered in `client_message_id` (`assistant:<message id>`). The partial index `messages_assistant_idx` on `(workspace_id, created_at)`, over the assistant's messages only, serves the list. `assistant_question_reviews` holds a supervisor's decision about one, `answered` or `dismissed`, keyed by the handover message and deleted with it, so erasure and retention need nothing more. An answer is written as the conversation's `assistant_learned` row, approved, in one batch with the review and the outbox row that indexes it, and only if the conversation has no learned answer that was not discarded (409 `learned_exists` otherwise). The learning job never writes over an approved row, so resolving the conversation later leaves the supervisor's answer alone.

A learned answer is a one-passage source: its vector's ID is `<id>.<indexed_generation>.0`, so `assistant.vectors_removed` deletes it as it deletes a source's. Approving, editing or rejecting bumps `generation`, clears `indexed_generation`, and writes the outbox rows to remove the old vector and, if approved, index the new one, in one batch. Retrieval reads it only while it is approved and at the indexed generation, so a stale vector finds nothing.

Its foreign key to the conversation cascades. Erasure and the retention sweep add, in their batches and before the conversations go, one `assistant.vectors_removed` row for each learned answer with a vector; the row ID is fixed by the answer and generation, so a repeat writes nothing.

**Erasure.** Assistant messages are messages: contact export includes them, and erasure deletes them with the conversation. Learned answers go with their conversation, as above. They hold no personal data by design, so contact export leaves them out. Sources are the company's own pages and texts, not visitor data, so contact export and erasure do not touch them. Websites and workspaces cannot be deleted yet. When they can, their vectors must be removed by ID from `assistant_chunks` first, because Vectorize cannot delete a namespace.

## The help centre

[ADR-0023](decisions/0023-help-centre.md), step 1. Three tables, each with `workspace_id`, reached by members only through `helpRepository`, and by visitors only through `publicHelpRepository`, which reads `published` articles of the website a slug names:

| Table | What it holds |
|---|---|
| `help_collections` | Groups of articles in one language, with a slug unique per website and language |
| `help_articles` | `body_markdown` as written; `body_html`, rendered from it on save from an allow-list, which is all a visitor is sent; `search_title` and `search_text`, normalised for search; `status` `draft` or `published`, with `published_at` set only when published (`help_articles_published_ck`); `version`, for compare-and-set edits; and `translation_group_id`, shared by the same article in other languages |
| `help_assets` | Images, PNG, JPEG, GIF or WebP, whose files are in the attachments bucket at `help/<id>` |

`websites.widget_seen_at` (migration 0066) is when one of the website's own pages first loaded the widget, for the setup checklist. It is written once, by the widget's bootstrap, and says nothing about who loaded it.

`websites` gains `help_slug` (the public address, unique where set), `help_version` and `help_noindex`. Every change a visitor could see bumps `help_version` in the same batch as the change, and public pages are cached under the website's ID and that version, so nothing stale is served. Versions only grow, and the key carries the website because an address can pass to another website.

**Search** reads no FTS5 table, because `wrangler d1 export` refuses databases with virtual tables. `search_text` is the title, U+0001, the summary, U+0002, and the body as plain text, each lower-cased with accents folded from Latin, Greek and Cyrillic letters. A query becomes words, or overlapping pairs of characters in Chinese, Japanese and Korean, at most 12; every one must appear (`instr`), and results rank by matches in the title, then the summary, then the body. It scans one website's published articles in one language, so a website has at most 1,000 articles of 20,000 characters.

**Inbox search** has no FTS5 table either, and no column of its own. `GET /conversations?q=` reads the workspace's conversations, sorts them newest first, as it did when it looked at contacts only, and keeps one if the contact's name or email contains the words, or if any of its messages does: `instr(lower(content), q)` over that conversation's rows of `messages_seq_uq`, stopping at the first. For the rows of the page only, a second subquery finds the newest matching message and cuts 140 characters around the words, returned as `searchMatch`. `lower()` changes A to Z only, so a position in it is a position in the text. The cost is the messages read before the page fills: all of a workspace's messages for words nobody wrote.

A collection is deleted in one batch that first takes its articles out of it: a composite foreign key cannot `SET NULL`. Websites cascade to all three tables. An image's row is deleted before its file, so a failure leaves a file that nothing points to, never a broken row.

**The widget's Help tab** (step 3) adds `conversations.help_article_id`, nullable and without a foreign key, so that deleting an article does not touch conversations: the inbox then says the article was deleted. It is set only on insert, from a subquery that finds a published article of the conversation's website, so a visitor cannot attach another website's ID. Migration 0021 only adds the column.

**Views and "Was this helpful?"** (migration 0033): `help_article_stats` has one row per article, with `views`, `helpful` and `not_helpful`, made by the first count and deleted by cascade with the article. A view is counted once an hour per address and article (`HELP_VIEW_ONCE`, through the rate limiter, which stores the address hashed, not D1). Each count is one statement, `INSERT … SELECT … ON CONFLICT DO UPDATE`, whose `SELECT` requires a published article of the website, so nothing is read first. The counts are apart from `help_articles` so that a view never rewrites an article's text or touches its `version`.

**The assistant** (step 4) reads published articles as learned answers are read, without an `assistant_sources` row:
- **`help_article_chunks`** holds an article's text in pieces, deleted by cascade with the article.
- **`help_articles` gains** `indexed_version` and `indexed_chunks`, which name its vectors `<article>.<version>.<n>`, so that `assistant.vectors_removed` deletes them as it does a source's.
- **Retrieval** joins the chunks only while the article is published, and builds the link to its page when it reads them, from the website's current help address, so that a new address is never stale. With no address, the chunk has no link.
- **Migration 0022** only adds the table and the columns.

**Draft with AI** (step 2) adds `help_draft_runs`: one per run.
- **What it keeps:** the language, an optional collection, whether to read the website, the links, and the names and sizes of the files. The files themselves are never in it.
- **`status`:** `uploading` (taking files), `queued`, `reading`, `writing`, `done` or `failed`, with an `error_code` when it failed.
- **Outline and counts:** the outline as JSON, `planned`, and `failed_json`, the outline positions that could not be written.

While a run is open, its files and material are in the attachments bucket under `help-draft/<runId>/`. They are deleted when the run ends, or by the hourly sweep. Starting a run writes the `help.draft_started` outbox row in the same batch.

Articles gain four columns:
- `draft_run_id` and `draft_index`, unique together where set, so that a repeated job writes nothing twice;
- `ai_drafted`, which any change to the title, summary or body clears;
- `ai_sources_json`, the pages and files the article came from.

Runs have no foreign key from articles, and a collection a run names is checked when each article is written.

**Limits.** Runs go through one guarded insert. It requires the website to exist and to have no open run, and the workspace to have started fewer runs today (UTC) than `LIMIT_HELP_DRAFT_RUNS_PER_WORKSPACE_PER_DAY`, 5 by default. The ADR said drafting would be counted with the assistant's answers. It has a limit of its own instead, so that drafting never uses up the answers visitors get.

**Audit.** `help.address_changed` (with `from` and `to`), `help.article_published`, `help.article_unpublished` and `help.article_deleted` (with the title and language). Writing and editing are not audited: they change nothing visitors see until publishing does.

**Privacy.** Articles and images are the company's content, not visitor data. Contact export, erasure and retention do not touch them.

## Languages

Automatic translation ([ADR-0024](decisions/0024-automatic-translation.md)) needs to know who reads what. Step 1 stores it; nothing is translated yet.

- **Analytics** store nothing. `GET …/analytics` counts from `conversations` and `messages` on each request: the conversations a workspace started in the period, found through `conversations_created_idx` (migration 0029), and for each its first public message from a member, looked up by conversation. At most 10,000 conversations are read.
- **`teams`** and **`team_members`** ([ADR-0031](decisions/0031-teams-and-automatic-assignment.md)): a workspace's teams, each a name, unique in the workspace whatever its case, and the members in it. At most 50 teams, checked in the `INSERT` itself. Every member reads them; `team.manage`, for supervisors, writes them. A removed member is taken out of their teams in the batch that removes them, since the member row stays. A suspended member stays in their teams. `conversations.team_id` is a conversation's team, or null. It has no foreign key, because adding one would rebuild the table: setting it checks in SQL that the team is the workspace's, and deleting a team clears it in the same batch, as a new version of each conversation. `conversations_team_idx` is partial, so conversations with no team are not in it.
- **Automatic assignment** ([ADR-0031](decisions/0031-teams-and-automatic-assignment.md) step 3): `teams.auto_assign` and `teams.assign_limit` (1 to 100, checked by the API: a `CHECK` would need the table rebuilt, and on D1 a rebuild deletes the team's members and rules by cascade, since D1 ignores `PRAGMA foreign_keys`), and `workspace_members.last_auto_assigned_at`. `auto-assign.ts` chooses and writes in one `UPDATE`, from the members `WorkspaceHub` says are connected: the team's active members who are not Away and are below the limit, the fewest open and pending conversations first (counted with `conversations_assignee_idx`), then the least recently given one. D1 runs writes one at a time, so two conversations arriving together are counted one after the other. The `UPDATE` applies only where nobody has the conversation, it is open, and the assistant is not answering it, and marks it with `last_mutation_id`, which guards the history row (actor `system`, `automatic: true`), the member's `last_auto_assigned_at` and a `conversation.updated` outbox row whose payload's `automatic` says why: `start`, `handover` or `waiting`.
- **`api_keys`** ([ADR-0033](decisions/0033-webhooks-and-api-keys.md) step 1): a member's keys for one workspace. `key_hash` (SHA-256, unique) is what a request is looked up by; the key itself is never stored. A foreign key on `(workspace_id, member_id)` deletes a member's keys with them; a suspended member's keys stay but are refused, because the lookup joins an active membership and an enabled user. Revoking sets `revoked_at`. The limit of 10 live keys is counted in the `INSERT ... SELECT ... WHERE`, and the audit row is written by a second statement that reads the inserted row, so a refused key leaves none. From [ADR-0047](decisions/0047-mcp-server.md), a row with `client_hash` set is an AI tool's connection rather than a key: `key_hash` is then its current access token, with `access_expires_at`, `client_host` (where the tool returns to), `refresh_hash`, `refresh_family_hash`, `previous_refresh_hash`, `previous_key_hash` and `refreshed_at` for the refresh token and spotting its reuse. The API key lookup leaves these rows out.
- **`webhook_endpoints`** and **`webhook_attempts`** ([ADR-0033](decisions/0033-webhooks-and-api-keys.md) step 2): a workspace's webhook addresses, at most 10, counted in the `INSERT`; `events_json` and `website_ids_json` (null for every website) are matched with `json_each` when an outbox row is dispatched. The signing secret is sealed with `DATA_ENCRYPTION_KEY` for the context `webhook:<workspace>:<endpoint>`; after a roll, the old one stays sealed beside it until `previous_secret_until`. `failing_since` is the first failure since the last success; the attempt that finds it 3 days old turns the endpoint off, by an `UPDATE` guarded by that condition, and its audit row is written before it on the same condition. Attempts hold no body: the event's ID, type, what it is about (to send it again), the attempt number, the status code or error, and the time taken. Each attempt deletes the endpoint's attempts past 100 or 7 days; both tables are deleted with the endpoint (composite foreign key) and the workspace.
- **Slack** ([ADR-0039](decisions/0039-slack-integration.md) steps 2 and 3, migrations 0059, 0060, which indexes `slack_oauth_states.workspace_id`, and 0061). **`slack_connections`**: one row per workspace, its key, with Slack's team ID and name, the bot's user ID, the bot token sealed with `DATA_ENCRYPTION_KEY` for the context `slack\n<workspace>\n<team>\ntoken`, and who connected it. Connecting again replaces it; if the team changes, the old team's channels and threads are deleted in the same batch. **`slack_channels`**: the channel each website is posted to, keyed by workspace and website and deleted with the website (composite foreign key); a website with no row is not posted. Setting one is an `INSERT ... SELECT ... WHERE` that needs the website and a connection. **`slack_threads`**: a conversation's channel, its message's `thread_ts` (null until posted), `posted_seq`, the last message posted, and `lease_until`, which one `slack.sync` job takes with a guarded `UPDATE ... RETURNING` ([background jobs](background-jobs.md#slack)); deleted with the conversation. **`slack_threads.events_at` and `events_id`** (step 3): the last assignment or status change posted, as a cursor over `conversation_events`; a reply in Slack finds its row by `(channel_id, thread_ts)`, indexed, and `slack_connections` is indexed by `team_id` for Slack's events. **`slack_events`** (step 3, migration 0061): the key of each event or button press Slack sent, with when, so that one sent again is acted on once; housekeeping deletes rows after a day. A reply or note written in Slack is an ordinary message whose `client_message_id` is `slack:<event_id>`. **`slack_oauth_states`**: an Add to Slack under way, as the SHA-256 of its state, the workspace and the person, for 10 minutes; the callback deletes it with `DELETE ... RETURNING`, so it is used once, and housekeeping deletes those past `expires_at`. Disconnecting deletes the connection, channels and threads in one batch with its audit row.
- **Automation rules** ([ADR-0040](decisions/0040-automation-rules.md) step 1, migration 0062) share `automation_rules` with follow-up email rules. Follow-up rules keep `trigger_type = 'conversation_inactive'` and are read and written only by the follow-up repository, whose limit of 10 counts only them. Automation rules have `trigger_type` `conversation_started` or `customer_message`; at most 50, counted in the `INSERT`, which also gives the rule `position` = the largest + 1. `conditions_json` is `{ "includeFirstMessage", "all": [...] }` and `actions_json` the list of actions, both closed schemas from `@openchat/api-contracts`, checked on save and again when read: a rule this version cannot read is listed but never runs. Reordering is one `UPDATE` that sets every `position` from a JSON list, guarded in the same statement by the list naming each rule once. `edited_by_member_id` is whoever last saved the rule, in whose name its notes are written, with no foreign key. What a rule does is written as a member's change would be, with compare-and-set on `last_mutation_id`, but its `conversation_events` row has actor `system` and `automationRuleId` and `ruleName` in its metadata, and its outbox row `automationRuleId`; a note has `automation` in its `metadata_json`, and is a member's note, as `messages_note_sender_ck` requires. `GET …/conversations/{id}/events` reads the events (`conversation_events_conversation_idx`).
- **Response-time targets** ([ADR-0041](decisions/0041-response-time-targets.md) step 1, migration 0063). `response_targets` holds a workspace's targets, at most 20, counted in the `INSERT`, with `position`, `conditions_json` (a closed schema from `@openchat/api-contracts`: website, channel, team, priority) and the three times in minutes, each nullable. The conversation's clocks are columns added with `ALTER TABLE`, written only by the targets job and the sweep and never with `version`, so no member's change is refused because a clock moved: `target_id`, the reply clock (`target_reply_kind`, `_started_at`, `_due_at`), the resolution clock (`target_resolve_started_at`, `_paused_at` while pending, `_paused_minutes` of open time paused so far, `_due_at`), `target_resolved_at` (when it was last resolved, so a reopening starts a new clock), `target_due_at` (the soonest running due time, for Due soonest and Overdue, with `conversations_target_due_idx`) and `next_target_at` (the sweep's work-list). The kind has no CHECK, as `channel_kind` has none. `response_target_events` records each clock's outcome, `met` or `missed`, with the target's name and no foreign key to it, so a deleted target's record stays; a miss is written when due passes and gets `ended_at` when the reply or resolution comes. Each outcome also writes a `conversation_events` row, `target_met` or `target_missed`, actor `system`, whose ID is the outcome's.
- **Chatbot flows** ([ADR-0042](decisions/0042-chatbot-flows.md) step 1, migration 0064). `flows` holds a workspace's flows, at most 50, counted in the `INSERT`, with `version_id` naming its current `flow_versions` row. Each save of the steps inserts a new `flow_versions` row whose `steps_json` (a closed schema from `@openchat/api-contracts`) is never changed. `flow_runs` records each run with the version it started with, its `state` (CHECK), the step it is at, `attempts` at that step, `waiting_seq` (the question's message `seq`, so only a later customer message answers it) and `due_at` (30 minutes for an answer, 2 minutes for a stall), read by the sweep through the partial `flow_runs_timeout_idx`. A flow's message is a `system` message with `metadata_json.flow` (`flowId`, `flowName`, `stepId`, `choices`, `runId`), inserted only while its run is `running`, checked in the insert. A member's public message sets the conversation's active run to `taken_over` in the same batch, and the assistant's insert requires that no run is active. Deleting a flow deletes its versions and runs by cascade, and deleting a conversation its runs.
- **Flow numbers** ([ADR-0042](decisions/0042-chatbot-flows.md) step 2, migration 0065). `flow_run_steps` records each step a run reached, once (primary key run and step), and the button chosen at a question (`choice_id`, `other` for words that matched none), for a flow's **Numbers**. It is written as a run reaches a step and never read to decide what a run does, so a write lost to a crash only undercounts. Its rows go with their run, by cascade. A flow's opening, for a greeting or the welcome flow, is stored with the visitor's first message: see [widget](widget.md#flows).
- **Step 2** ([ADR-0040](decisions/0040-automation-rules.md), no migration) adds the triggers `conversation_quiet` and `waiting_for_customer`, whose wait is `conditions_json.inactiveMinutes`, as follow-up rules keep theirs, and the actions `send_message` and `send_follow_up_email`. A rule's message to the customer is a public `messages` row with `sender_type = 'system'`, `sender_id` NULL and `automation` in `metadata_json`; members' reads return it as `automation`, and visitors' as `greeting: true`, from the website. Its insert counts the conversation's rule messages of the last 24 hours in the same statement. Moving a follow-up rule rewrites its row in place: `trigger_type` becomes `conversation_quiet`, with a `channel` condition for `web`, the action `send_follow_up_email`, and the next `position`.
- **`routing_rules`** ([ADR-0031](decisions/0031-teams-and-automatic-assignment.md) step 2): a workspace's rules, in `position` order, at most 50, each a website, channel and language, any of them null for any, and a team. The list is replaced whole in one batch. Foreign keys on `(workspace_id, team_id)` and `(workspace_id, website_id)` keep a rule in its workspace, and delete it with its team or website. The batch that creates a conversation ends with one `UPDATE` (`internal/routing.ts`) that sets `team_id` from the first rule it matches, guarded by the `conversation.created` outbox row the same batch wrote, so it runs once per conversation. The callers that read whether a conversation was created read that outbox row, now the second-to-last result.
- **`saved_replies`**: a workspace's saved replies, each a title, unique in the workspace whatever its case, and the text it puts in the reply box. At most 200, checked in the `INSERT` itself. Every member reads them; `savedReply.manage`, for supervisors, writes them. Nothing about a visitor is in them unless a member types it.
- **`conversations.visitor_rating`**, **`visitor_rating_comment`** and **`visitor_rated_at`** (migration 0030): what the visitor said of the conversation, `good` or `bad`, with a comment of at most 500 characters. One statement checks that the conversation is the visitor's, that it is resolved, and that its website has not set `askForRating` to false; otherwise the answer is 409 `rating_not_open`. It replaces any earlier rating, and leaves `version` and `updated_at` alone, like a page view, so no client has to merge it. It goes with the conversation in an export, erasure and retention.
- **`conversations.visitor_page_url`** and **`visitor_page_at`**: the page the visitor's widget last reported, as origin and path, with no query or fragment, at most 500 characters. One statement checks that the conversation is the visitor's and that the page's origin is one the website allows. It replaces the last page, and leaves `version` and `updated_at` alone, so a page view is not a change that clients sync. The Worker variable `VISITOR_PAGE=off` makes the route keep nothing and the bootstrap tell widgets not to send.
- **Visitors on the site** ([ADR-0032](decisions/0032-greetings-and-visitors-on-the-site.md) part 2) have no table. The list lives in each website's `SiteVisitors` Durable Object, as socket attachments, and only a website's `settings_json.showVisitors` is in D1. A member's message to one of them (part 3) is stored only when the visitor answers: as a member message with client ID `invite:<token ID>`, so it goes in once, and `metadata_json.invite.id`, followed by the visitor's message; the conversation is assigned to that member if nobody has it and they are still active, with an `assigned` event.
- **`conversations.visitor_language`**, a BCP 47 tag in its usual spelling (`pt-BR`, `zh-Hant`). The widget sends it with the first message and with every later one, and the message's own conversation update keeps it with `COALESCE(visitor_language, ?)`, so the first one sent stays. Conversations from before it was recorded get it from the visitor's next message. A tag that is not well formed is dropped, never refused, so a message is never lost over its language. A supervisor's correction, through the conversation update, is recorded as a `language_changed` event.
- **`users.language`**, one of OpenChat's thirteen languages. It belongs to the person, not the membership: someone reads the same language in every workspace. `PATCH /api/v1/me` writes it.

The ADR has the widget send the language when it creates a session as well. A session has nowhere to keep it, so the widget sends it with messages instead, which also fills in conversations that began before.

Migration 0023 only adds the two columns.

**Translations** (step 2) are in `message_translations`, one row per message and language, keyed `(workspace_id, message_id, language)`, with the model that wrote it. Its foreign key to `messages` cascades, so erasure and retention delete translations with their messages; nothing else needs to know about them. A translation is inserted from a `SELECT` on its message, so one for a message deleted meanwhile is never stored, and the first one stored for a language is kept (`ON CONFLICT DO NOTHING`). Members' message lists carry them; visitors' never do. Contact export includes them as `machineTranslations`.

**A member's reply sent translated** (step 3) stores what the visitor received as `messages.content`, the member's own words as a `message_translations` row in their language (model `original`), and that language in `messages.original_language`. Both are written in the message's batch, the row only if the message was inserted, so a replay adds nothing. Member and visitor queries read the original beside the message; it is not listed among the machine translations. Migration 0025 adds the column.

The workspace's choice is `workspaces.translation_enabled` and `translation_model` (NULL for the default, `m2m100`). Characters translated are counted in `assistant_usage.translated_chars`, taken before the model is called by an upsert that refuses to pass the day's limit. Migration 0024 adds the table and the columns.

## Retention

Each workspace has `retention_days`, set by an installation admin under **Workspaces** (`PUT /api/v1/admin/workspaces/{id}/retention`), from 30 days to ten years. NULL, the default, keeps everything. A change is audited as `workspace.retention_changed`, with the old and new values.

An hourly sweep, in `services/api/src/retention.ts`, then deletes for each workspace with a setting:

| Removed | When |
|---|---|
| Conversations, with their messages, events, tags, read positions, automation runs, files, and `failed_jobs` naming them | Resolved or archived, and the last message is older than the setting. Open and pending conversations are kept, however old |
| Contacts, with their browsers and tags | No conversations left, and not seen within the setting |
| `email_unsubscribe_links` | Created before the cutoff, for an address no contact in the workspace still has |
| `email_deliveries` | Created before the cutoff |

Conversations go as erasure does them: one batch writes an outbox row, `conversations.expired`, whose ID list fixes which conversations go, an audit row with the count, and the deletions. Dispatch then deletes their files from R2. A conversation that gets a new message before the batch no longer qualifies and stays. Every statement repeats the check that the setting is still what the sweep read. Contacts that go are counted in a `contacts.expired` audit row. Contacts merged into them ([ADR-0037](decisions/0037-merging-contacts.md)) go with them, first; a merged contact is never removed on its own, however old, so that its address keeps leading to the kept contact.

**Kept, on purpose:** `email_suppressions`, as for erasure, and the audit log, which holds IDs only.

Whatever the setting, every installation also deletes, hourly:

| Removed | When |
|---|---|
| `auth_sessions`, `auth_tokens`, `login_codes`, `google_app_codes` | Expired |
| `job_receipts` | Claimed more than 14 days ago, past the longest a queue keeps a message |
| `failed_jobs` | Failed more than 90 days ago |
| Contacts with no address and no conversations, with their browsers | Not seen for 30 days: visitors who opened the widget but never wrote |

**Rate.** Each run takes at most 500 conversations from each of 200 workspaces, in chunks of 50, and 500 rows of each other kind, so turning retention on for a large backlog takes hours, not one long write that holds up live traffic. D1 Time Travel keeps copies for 30 days.

## The widget's credit line

`workspaces.credit_required` ([ADR-0051](decisions/0051-powered-by-link-in-the-widget.md), migration 0074): 1 when the installation requires "Powered by OpenChat" on the workspace's websites, NULL or 0 when each website decides with `hideCredit` in its settings. No code in this repository writes it. The widget's bootstrap reads it with the website, in the query whose answer is cached for 30 seconds, so a change shows within that time.

## Messages in file storage

[ADR-0049](decisions/0049-old-messages-in-file-storage.md): the messages of old, closed conversations move to files in R2, and the conversation stays. All three steps are built: reading, the sweep that moves them, and the setting and note in the dashboard.

**The setting.** `workspaces.storage_days`, 30 days to ten years, NULL for never. An installation admin sets it as `storageDays` through `PUT /api/v1/admin/workspaces/{id}/retention`; left out of the request, it stays as it is. A change is audited as `workspace.storage_changed`, with the old and new values. A server that does not offer it, such as one with its own route for this setting that has not taken up storage, leaves `storageDays` out of its answer, and the dashboard then shows no setting.

**What is kept in D1.** `conversation_storage` has one row per conversation with stored messages, going with its conversation by cascade.

| Column | Holds |
|---|---|
| `through_seq` | The highest sequence number the sweep had looked at when it last moved something |
| `parts_json` | The files in order, each with its key, its first and last `seq` and `public_seq`, and how many messages it holds |
| `messages`, `public_messages` | How many moved, and how many of those a visitor could see |
| `last_message_json` | The inbox's preview line, when the conversation's last message is in a file. NULL when that message is in D1 |
| `opening` | The visitor's first words, for the contact page |
| `first_reply_at`, `assistant`, `greeting_id`, `member_replies_json` | What Analytics reads from messages, for the ones that moved |

`conversations.stored_seq` is how far the sweep has looked in a conversation: every message up to it is in a file, or stays in D1 for good. `conversations_storage_idx` is a partial index over closed conversations whose `last_message_seq` is past it, so the sweep's question costs nothing for conversations that are open, or all in storage. Migration 0071 adds the table, and 0072 the setting, the column and the index.

**A file** is `w/<workspace>/c/<conversation>/messages.<first seq>-<last seq>.json.gz`, under the prefix that erasure and retention already delete. It is gzipped JSON, written and read in `packages/database/src/message-storage.ts`: a format version, the workspace and conversation, and the message rows as they were, each with its `message_translations` rows. Names are not in it. A file holds at most 1,000 messages and about a million characters, so a long conversation has several.

**The sweep** is `services/api/src/storage.ts`. The hour's cron queues one `storage.sweep` job for each workspace with the setting, after retention. A job takes 50 conversations that are resolved or archived, not spam, and quiet for the workspace's days, the longest quiet first, works on five at a time, and for each:

1. Reads the next messages past `stored_seq`, up to one file's worth, with the conversation's place and its storage row.
2. Leaves behind messages with files and WhatsApp template messages. A file's row points at its message, and Analytics counts templates by the day sent.
3. Writes the others to their file, and reads its size back from R2.
4. Commits one batch: the storage row as it is to be, the moved messages deleted by ID, and `stored_seq` moved on.

Every statement of the batch holds only if the conversation is still closed, still quiet for long enough, not spam, and has the `stored_seq` and `last_message_seq` that were read, and the workspace's setting is the one read. The conversation's mark is moved last, since the other statements test it. A batch that does nothing leaves the messages in D1, and the job then deletes the file it wrote, unless the storage row names it. A failure at any point leaves a message in D1, in both, or in its file. Never in neither.

While a job gets somewhere and a full list remains, it queues the next round, up to 40 an hour: 2,000 conversations an hour for a workspace. A run is audited as `conversations.stored`, with counts. [Measured on real Cloudflare](cloudflare-validation.md#moving-messages-to-file-storage-on-real-cloudflare-2026-12-30): a job takes about 20 seconds, a 20-message conversation gives back about 94% of its messages' space, and a two-message one about 60%.

What goes with a deleted message by cascade, and is not kept: what was sent to WhatsApp, Messenger, Instagram and Telegram for it, and a dismissal of a question the assistant could not answer.

**Reading.** `repositories().messages.list` and `visitorRepositories().messages.list` read the page from `messages` and the storage row in one batch. If the page reaches into what is stored, they fetch the files that cover it, look the authors' names up in one query, turn each stored message into the row the SQL would have given, and merge by sequence number. A page that D1 fills with newer messages, or that starts after `through_seq`, reads no file. Tests compare every kind of message, the inbox line, the contact page and Analytics before and after a move.

- **A file is checked against the conversation asked for.** The key names the workspace and conversation, and so does the file. One that names another is refused.
- **A missing or unreadable file fails the request.** It is not shown as a conversation with fewer messages.
- **Visitors get public messages only.** The file holds internal notes. The visitor's reader takes public messages by `public_seq`, and its storage row is read only for a conversation that is the visitor's own, on their website.
- **Contact export** reads every file of the contact's conversations.
- **A new message needs nothing restored.** Sequence numbers come from the conversation row. When the conversation is closed and old again, the sweep writes a second file.
- **A stored message says so.** In the members' list it carries `inStorage: true`. The dashboard puts a line under the newest one and offers neither Translate nor Try again on it. Visitors are not told.
- **A stored message cannot be translated or sent again.** It is not in D1 to be found by ID, and the answer is 409 `message_in_storage` in a conversation that has stored messages. Search by words in a message does not find it.

**The rule for new queries:** one that asks something of all of a conversation's messages must also read `conversation_storage`. The two never hold the same message, so counts add, and an earliest time is the smaller of the two. Those that do so today: the inbox's preview, the contact page's opening line, Analytics, whether a customer's message is the conversation's first (automation rules), a response-time target's last reply, and the visitor's "Seen".

## Concurrency and capacity rules

| Rule | Reason |
|---|---|
| Hot path is one batch per message | Round trips cost more than statements |
| Target under 5 ms per query, alert above 20 ms at p95 | One query at a time means slow queries delay every tenant |
| Keyset pagination only, no `OFFSET` | `OFFSET` scans |
| No unbounded `UPDATE` or `DELETE`; chunk with `WHERE id IN (SELECT id ... LIMIT 500)` and continue in a queue job | Long statements block everything. This includes **workspace deletion**: cascades over a large tenant must be chunked, even though the schema supports a single cascade |
| At most 100 bound parameters; chunk `IN` lists | Limit |
| Message content capped at 16 KB, JSON columns at 16 KB | Well under the 2 MB row limit |
| Retry only on transient errors, and only for idempotent statements, at most twice with jitter | Retrying under overload makes it worse. Surface 503 with `Retry-After` |
| `next_automation_at`, `outbox` scans use partial indexes | Keeps sweeps cheap as tables grow |
| Every foreign key has an index that starts with its columns, checked by `pnpm check:migrations` | SQLite looks up child rows on every parent delete and cascade. Without the index, each deleted conversation, tag or website scans the whole child table |

### Read replication

Off for the MVP. Queries go through a `DatabaseProvider` so that `withSession()` and bookmarks can be added later. When enabled, read-your-writes requires a bookmark to travel with the client, which the API could return in a header.

### Reaching the 10 GB limit

1. `/health/database` reports the size to operators, and warns at 70% ([monitoring](../operations/monitoring.md)).
2. A workspace can set [retention](#retention), which deletes closed conversations once they are old enough. To keep them, the messages of old closed conversations [move to files in R2](#messages-in-file-storage) and the conversations stay ([ADR-0049](decisions/0049-old-messages-in-file-storage.md)).
3. Move message bodies to a second D1 database if necessary. The repository layer hides this, though `batch()` cannot span two databases, so that move needs a redesign of Pattern 1. Treat it as a major change, not a tuning step.

## Migration strategy

**Pipeline**

1. Edit the Drizzle schema in `packages/database/src/schema`.
2. `pnpm db:generate` writes SQL to `packages/database/migrations`. Reviewed and committed like code. CI fails if the schema and migrations disagree.
3. Apply with `wrangler d1 migrations apply`, set up with `migrations_dir`. Drizzle's flat output needs no `migrations_pattern`.

S8 confirmed this pipeline on local and real D1. Drizzle expresses partial indexes, descending index columns (through `sql` fragments), and `COLLATE NOCASE` (through a custom type), so no hand-written migrations are needed so far. It cannot express `WITHOUT ROWID`, so the tables that used it in the draft are ordinary rowid tables. That costs a little space and lookup speed on small association tables and changes no behaviour. If it ever matters, a custom migration can rebuild those tables.

**Compatibility rules**

A migration and a Worker deploy are not atomic, and rollback restores code but not schema. So every migration must work with both the previous and next Worker versions:

| Change | How |
|---|---|
| Add column | Nullable or with a default. Backfill through a job. Then begin using it. |
| Remove column | Stop reading, deploy; stop writing, deploy; drop in a later release. |
| Rename | Add new, write both, backfill, switch reads, drop old. Never rename directly. |
| Table rebuild | Avoid. If unavoidable, use `PRAGMA defer_foreign_keys = on`, and never `PRAGMA foreign_keys = off`, since D1 does not allow changing it. Beware that `DROP TABLE` runs an implicit delete with cascades; test on a copy. |
| Large backfill | A chunked queue job, never a migration, because a query is limited to 30 seconds and blocks other work. |

**Self-hosted upgrades.** Customers may skip versions, so migrations always run in order and contract steps are never squashed into the expand release. The compatibility window is documented per release.

**Safety.** The deploy CLI records `wrangler d1 time-travel info` output before applying migrations, and prints the restore command. Restores discard messages written since that point, so they are a last resort. Prefer forward fixes. `oc backup` and `oc restore` are in [backup and restore](../operations/backup-and-restore.md).

**Failure behaviour.** Cloudflare's documentation does not state whether a failed migration file rolls back, so S4 tests this. Until confirmed, migrations are single-purpose and small.

## Verification

Run on Node's SQLite with `PRAGMA foreign_keys = ON` on 2026-11-03. These establish that the SQL is correct. They do not show D1 behaviour or performance.

| Scenario | Result |
|---|---|
| Send two messages | `seq` 1 and 2, conversation counter 2, two outbox rows |
| Public, internal note, public | `seq` 1, 2, 3 and `public_seq` 1, NULL, 2, with no gap visible to the visitor |
| Replay a `clientMessageId` | Zero changes in all three statements |
| Send with the wrong workspace | Zero changes in all three statements |
| Reference another tenant's parent (messages, contacts) | Blocked by the foreign key |
| Internal note marked public; public message marked internal; visitor-authored note | Blocked by `CHECK` |
| Stale compare-and-set | Zero rows updated, and no event written |
| Delete a conversation; delete a workspace | Cascades complete and leave other tenants intact |
| Inbox, assignee, history, public history, sync, automation, and outbox query plans | Index search, no temp B-tree, no scan |
| All 29 tables | Every table outside the allowlist has `workspace_id` |

In addition, `toVisitorEvent` from the [draft contract](../api/realtime-protocol.draft.ts) was run directly. Notes and assignment changes map to nothing, and output contains no member IDs, metadata, or `visibility`. Sequence and read positions use `public_seq` values only.
