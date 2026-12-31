# Queues, outbox, and cron

## Delivery model

Queues are at-least-once, with no ordering assumption. There is no atomic "commit to D1 and send to a queue", so:

```text
D1 batch: domain write + outbox row       (atomic)
          |
          v  waitUntil, fast path, usually under a second
   publish to Durable Objects + queue.sendBatch + mark outbox dispatched
          |
          |  if the isolate dies, or the queue send fails
          v
   cron every minute: rows undispatched for over 60 s  ->  same dispatch
          |
          v
   Queue consumer: idempotent, explicit ack or retry
          |
          v  after max_retries
   DLQ consumer: writes failed_jobs, emits metric, acks
```

Duplicates are possible at every arrow, and consumers must tolerate them. Sockets dedupe by message ID, and the relay and email layers by dedupe key.

With a relay configured, dispatch also queues the [push jobs](#push). Without one, it only publishes to Durable Objects. The fast path finds rows by the ID of what was just written, so replaying a send also finishes a dispatch that died.

## Queues

Three queues plus DLQs, not one per job type. Few queues keep self-hosted setup simple, and job types share retry behaviour within each group.

| Queue | Job types | `max_batch_size` | `max_batch_timeout` | `max_retries` | `max_concurrency` |
|---|---|---|---|---|---|
| `oc-notifications` | `notification.fanout`, `notification.dispatch`, `notification.unregister` | 25 | 1 s | 8 | 20 |
| `oc-email` | `email.follow_up`, `email.reply_check`, `email.website_limit`, `auth.password_reset_email`, `auth.password_changed_email`, `auth.new_account_email` | 10 | 5 s | 8 | 5 |
| `oc-jobs` | `flow.run`, `email.inbound`, `email.channel`, `email.channel_limit`, `whatsapp.media`, `whatsapp.send`, `messenger.media`, `messenger.profile`, `messenger.send`, `telegram.media`, `telegram.send`, `attachment.process`, `assistant.index_source`, `help.draft`, `help.draft_article`, `help.index_article`, `automation.evaluate`, `webhook.deliver`, `slack.sync`, `slack.event`, `auth.sso_check`, `workspace.purge`, `analytics.rollup` | 10 | 5 s | 5 | 10 |
| `*-dlq` | All of the above | 25 | 30 s | 3 | 1 |

Email jobs hold IDs only and read the address when sending. System email (`auth.password_reset_email`, `auth.new_account_email`) has no delivery row, because the token is created at send time. Each attempt has a new token and so a new provider idempotency key. `auth.password_changed_email` carries no token, so its key is the job's. A crash after sending can deliver two emails, and failures of any kind retry and then dead-letter.

**Single sign-on** ([ADR-0050](decisions/0050-single-sign-on.md)). Each minute the cron queues `auth.sso_check` for up to 100 people whose hour is up. The job takes the check in D1 before it asks the provider, so a repeated job, or two at once, uses a refresh token once. What the provider answers is written only while the check is still that job's, so a sign-in meanwhile wins. A provider that does not answer is not a failed job: the row says since when, and the next try is five minutes later.

These values are starting points to be tuned from Milestone 3 and 4 measurements. `max_retries` is set explicitly everywhere, because the default is 3 and messages are **deleted** if retries run out without a DLQ. CI validates that every consumer has a DLQ configured.

Retention is set to the 14-day maximum on Workers Paid.

## Job envelope

Defined in `packages/shared`, under 128 KB, and carrying IDs rather than content.

```typescript
interface JobEnvelope<T = unknown> {
  v: 1;
  type: string;
  id: string;                 // job ID
  idempotencyKey: string;     // stable across retries and re-dispatches
  workspaceId: string | null;
  occurredAt: string;
  notAfter?: string;          // drop the job if processed later than this
  payload: T;                 // IDs only, never message content or email addresses
}
```

Consumers read current state from D1 at processing time. So a job for a since-resolved conversation can correctly do nothing.

## Consumer rules

```typescript
async queue(batch, env, ctx) {
  for (const msg of batch.messages) {
    try {
      await handle(msg.body);
      msg.ack();
    } catch (err) {
      if (isPermanent(err)) { await recordFailure(msg, err); msg.ack(); continue; }
      msg.retry({ delaySeconds: backoff(msg.attempts) });
    }
  }
}
// backoff: min(3600, 5 * 2^attempts) seconds, with +/- 20% jitter
```

1. **Acknowledge per message.** Otherwise one bad message causes a retry of the whole batch.
2. **Classify errors.** A permanent failure such as validation or a 4xx does not retry. Transient ones do.
3. **Check `notAfter`.** A push about a message from four hours ago is noise, so it is dropped.
4. **Protect the database.** A D1 overload error is a retry with delay, not an immediate failure.

## Idempotency

Exactly-once is impossible for external effects, so each consumer aims for the narrowest possible duplicate window.

| Job | Mechanism | Remaining duplicate risk |
|---|---|---|
| `notification.dispatch` | Relay dedupes on `notificationId` for 72 hours | None within the window |
| `notification.unregister` | Removing nothing still succeeds at the relay | None |
| `email.follow_up` | Unique `email_deliveries (workspace_id, dedupe_key)`: claim, send, mark sent. A row marked `failed` can be claimed again by a retry | Two. A crash between send and mark leaves the row `claimed`, and nothing sends again, because a missed email is better than a duplicate. An answer lost after Cloudflare accepted the send marks it `failed`, and the retry sends twice, because Cloudflare documents no idempotency key |
| `email.reply_check` | The same claim in `email_deliveries`, keyed by the conversation and the last reply the email carries. `conversations.reply_emailed_seq` then moves forward and never back | As `email.follow_up` |
| `email.website_limit` | The same claim, keyed by the website, the end of its day and the person. A limiter key that ends with the website's day keeps it to one job a day | As `email.follow_up` |
| `email.inbound` | Unique `messages (workspace_id, conversation_id, client_message_id)`, from the reply token and the email's `Message-ID`. Attachment IDs are made from the same, so a repeat overwrites the same objects | None |
| `email.channel` | The same, from the website's address and the email's `Message-ID`. A new conversation's ID comes from the same, so a repeat finds it | None |
| `automation.evaluate` | Unique `automation_runs (workspace_id, rule_id, conversation_id, trigger_key)`. A repeat queues `email.follow_up` again, in case a crash came before it, and the claim there keeps it to one | None for the decision |
| `whatsapp.media` | The file's attachment ID and storage key come from the message, and only a message whose file is still `pending` takes it. A second run finds it attached and stops | None |
| `messenger.media` | As `whatsapp.media`, under `messenger.media` in the message's metadata | None |
| `messenger.profile` | Only a contact with no name is named, so a second run, or a name a member gave since, changes nothing | One request to Meta |
| `messenger.send` | As `whatsapp.send`, with `messenger_sent` rows | As `whatsapp.send` |
| `telegram.send` | As `whatsapp.send`, with `telegram_sent` rows | As `whatsapp.send` |
| `telegram.media` | As `whatsapp.media`, under `telegram.media` in the message's metadata | Two requests to Telegram |
| `whatsapp.send` | Only a message whose delivery is `sending` is sent, and each part Meta takes is a `whatsapp_sent` row, which a retry skips | One part, if the job stops between Meta's answer and the row: Meta's API has no idempotency key |
| Internal state | SQL conditions per the [write patterns](data-model.md#write-patterns), or `job_receipts` | None |

<a id="push"></a>
## Push

```text
outbox row -> dispatch -> notification.fanout -> notification.dispatch -> relay
                          (reads D1, decides)    (up to 50 people each)
```

A job lives for one hour, by `notAfter`. Each step may run twice, because `notificationId` is a hash of the event, its type, and the member, so the relay drops a repeat. Fan-out reads what is true when it runs, and carries IDs only.

| Event | Who gets a push | Type |
|---|---|---|
| A visitor's message | Whoever has the conversation, or every member if nobody does. Nobody while the AI assistant answers the conversation | `new_conversation` for the first message, otherwise `new_message` |
| The AI assistant handing over | Whoever has the conversation, or every member if nobody does, with the visitor's message it could not answer | `new_conversation` |
| A member's reply or internal note | Whoever has the conversation, unless they wrote it. Nobody, if nobody has it | `new_message` |
| An internal note that mentions people | Everyone it mentions, whoever has the conversation, and in spam too ([ADR-0046](decisions/0046-mention-notifications.md)). They get no `new_message` for the same note | `mention` |
| An assignment | The person assigned, unless they did it themselves or it has changed since. An automatic assignment as a conversation starts or is handed over sends none: the `new_conversation` push after it already goes to that person alone ([ADR-0031](decisions/0031-teams-and-automatic-assignment.md)) | `conversation_assigned` |
| A system message, or any other change | Nobody | |

Recipients are active members, with an active account and a device, who have not turned that event off. A member with no preference row gets everything. The text is generic, and composed by the relay.

**Registration is lazy.** The first grant registers the installation and workspace with the relay, and a sending job repeats whichever part is missing or out of date. So a rename reaches the notification title with the next push. A `401` or `403` from the relay on sending forgets the registration, so that the retry registers again, in case the relay lost its data.

**Losing access.** `member.access_changed` queues `notification.unregister`. If the member is no longer active, or has no live session, the job deletes their rows and tells the relay to remove them by recipient. Removing one device goes through an outbox row, `push.subscription_removed`, because the row with the handle is deleted in the same commit.

A relay that is down delays pushes and refuses new grants with `503`. Messaging does not call the relay at any point. A `429` retries after the relay's `Retry-After`, a request the relay calls malformed is recorded in `failed_jobs`, and anything else retries with backoff.

## Cron

One schedule, `* * * * *`, with a dispatcher inside. Each sweep is bounded and must finish within the 30-second CPU limit.

| Sweep | Frequency | Query | Action |
|---|---|---|---|
| Outbox | Every minute | `dispatched_at IS NULL AND created_at < now - 60 s LIMIT 200` | Re-dispatch. If `attempts` exceeds 20, raise an alert |
| Automation | Every minute | `next_automation_at <= now LIMIT 200` | Enqueue `automation.evaluate`; clear or advance the column |
| Reply emails | Every minute | `next_reply_email_at <= now LIMIT 200` | Enqueue `email.reply_check`; clear the column |
| Attachment orphans | Hourly | Unattached and older than 24 h, `LIMIT 200` | Delete from R2, then the row |
| Outbox purge | Hourly | Dispatched more than 14 days ago, in chunks | Delete |
| Retention | Hourly | Expired sessions and tokens, old receipts and failed jobs, and anonymous visitors, then each workspace's setting, in chunks | Delete. See [retention](data-model.md#retention) |
| Storage | Hourly, after retention | One `storage.sweep` job per workspace with the setting. Each moves the messages of 50 old, closed conversations to files in R2, and queues the next round while there is more, up to 40 an hour | Write the file, then one guarded batch. See [messages in file storage](data-model.md#messages-in-file-storage) |
| Draft with AI runs | Hourly | Runs not finished and not moved for an hour, 200 at a time | Mark failed with `timed_out`, delete `help-draft/<runId>/` in R2 |
| Assistant pages | Hourly | Page sources read more than a week ago, 20 at a time | Bump the generation and queue `assistant.index_source`, guarded by the generation read |
| Heartbeat | Every minute | | Record the time for `/health/queues` |

Sweeps from overlapping cron runs are harmless, because each action is idempotent. Sweep writes use small chunks, because D1 is shared with live traffic.

The heartbeat is sent first. If the queue refuses it, the log says `cron_heartbeat_failed` and the sweeps still run. An error in a sweep fails the cron run.

## The AI assistant's jobs

`assistant.index_source` ([ADR-0022](decisions/0022-ai-assistant.md)) reads one source at one generation: it fetches the pages, splits the text, embeds it with Workers AI, writes vectors to Vectorize, and then ends in one guarded batch (see [data model](data-model.md#the-ai-assistant)). Its idempotency key is `assistant.index_source:<sourceId>:<generation>`, and vector IDs carry the generation, so a retry overwrites what it wrote before. A page that cannot be read marks the source `failed` with a reason, and is not retried; a platform error is.

Two outbox topics: `assistant.source_changed` queues the job, and `assistant.vectors_removed` deletes vectors, 1,000 per call. Both are dispatched straight after the request or job that wrote them, and by the sweep if that fails.

`assistant.reply` (step 2) runs on its own queue, `oc-<name>-assistant`, one message per batch and 3 retries, so a slow model does not hold up push or email. Dispatch of `message.created` queues it for every visitor message on an installation with the queue, with the idempotency key `assistant.reply:<messageId>`; the job decides when it runs. It skips unless the website's assistant is enabled, the message is still the conversation's last, nobody has the conversation, and the state is NULL or `answering`. Otherwise it shows the assistant as typing, then answers or hands over: on a request for a person, an attempt to give it instructions, after 5 answers, at the daily limit, when the sources do not answer, or when the model fails. The write is guarded as the [data model](data-model.md#the-ai-assistant) describes, and its `message.created` is dispatched straight away.

A visitor message's push is held back while the assistant answers the conversation, and sent with the handover instead. If the job dead-letters, or a supervisor turns the assistant off between the two, nobody gets a push for that message. The conversation is still in the inbox, unassigned, with **AI answering** on it.

`assistant.learn` (step 3) runs on the jobs queue, so that it never delays an answer to a visitor. Dispatch of `conversation.updated` queues it when the conversation is resolved, its website learns, and there is something new: no learned answer, or one still `pending` or `discarded` from fewer messages. The key is `assistant.learn:<conversationId>:<lastMessageSeq>`. The job reads the visitor's and members' public text messages, at most 30, asks the model for a question and answer, checks the result for personal data, and saves it guarded as the [data model](data-model.md#the-ai-assistant) describes. A model failure is retried. Two jobs for the same conversation at once can both ask the model; only one is saved.

`assistant.index_learned` embeds an approved learned answer and writes its vector, queued by the outbox topic `assistant.learned_changed` with the generation. It is safe to repeat, as source indexing is.

## Help articles in the assistant

Published help articles are a source for the assistant ([ADR-0023](decisions/0023-help-centre.md), step 4).
- **Queuing.** The outbox topic `help.assistant_sync`, with the website in its payload, is written in the same batch as:
  - publishing an article;
  - changing a published one;
  - saving the assistant's settings, which brings in articles published before the assistant was set up.

  It is written only for a website with assistant settings.
- **The sync.** Dispatch looks for published articles whose `indexed_version` is not their `version`, at most 1,000, and queues one `help.index_article` for each, with the key `help.index_article:<articleId>:<version>`. Without Workers AI and Vectorize it does nothing.
- **`help.index_article`** chunks and embeds the article and writes its vectors. Then, guarded on the article still being published at that version, it removes the previous version's vectors through `assistant.vectors_removed` and swaps the chunks. Otherwise it deletes the vectors it wrote. It is safe to repeat, as source indexing is.
- **Unpublishing or deleting** writes `assistant.vectors_removed` for the version in use, in the same batch.

## Draft with AI's jobs

Draft with AI ([ADR-0023](decisions/0023-help-centre.md), step 2) starts from the outbox topic `help.draft_started`, written in the batch that starts a run. Dispatch queues `help.draft` with the key `help.draft:<runId>`.

- **`help.draft`** reads the run's files, converting PDF, Word, OpenDocument and HTML with Workers AI's `toMarkdown`, then its links, then the website, with the assistant's page reader, up to 200,000 characters in all. It asks the text model for an outline and makes the collections the outline names, then saves the material to R2 and the outline in the run. Last, it sends one `help.draft_article` for each article, with the key `help.draft_article:<runId>:<index>`.
  - A repeat after the outline is saved sends the same articles again.
  - A repeat before then reads everything again.
  - With nothing read, or no outline the model gives twice, the run fails, and its files are removed.
- **`help.draft_article`** writes one article from the material its outline item names.
  - An article already written is skipped: `(draft_run_id, draft_index)` is unique.
  - The model is asked once. An article it cannot write, or that the website has no room for, is counted in `failed_json`, once only, so no job retries forever.
  - The job that brings written plus failed to the outline's count ends the run and removes its files.

The hourly sweep fails any run that has not moved for an hour, including one left taking files, and removes its files.

## Translation's job

Automatic translation ([ADR-0024](decisions/0024-automatic-translation.md), step 2). Dispatch of `message.created` queues **`translation.visitor_message`** on the assistant's queue for every visitor text message, with the key `translation.visitor_message:<messageId>`, while the installation has Workers AI and that queue. The job decides from what is true when it runs:

- Nothing is done unless the workspace has translation on, the message is a visitor's public text, and the conversation has a visitor language.
- It translates into the languages the workspace's active members read, most readers first, at most 3, leaving out the visitor's own and any already stored.
- The characters (length × languages) are counted against the day's limit before the model is called. Past the limit, nothing is translated and nothing counted.
- A model that fails costs that language only, and is not retried: members can ask with **Translate**. A D1 failure is retried, and the repeat skips what is stored.
- Afterwards the workspace hub gets `message.translated`, with IDs and languages only. Members read the translations through REST.

A member's reply (step 3) is not a job: the send request translates it before committing, so that the visitor gets one message, already translated, and the member learns at once if it could not be.

## WhatsApp's files

A WhatsApp message with a file ([ADR-0026](decisions/0026-whatsapp-channel.md), step 2) is stored by the webhook at once, with its caption, and with Meta's media ID under `whatsapp.media` in its metadata, status `pending`. The webhook then queues **`whatsapp.media`** on `oc-jobs` with the message ID only, never content, under the key `whatsapp.media:<messageId>`. A repeat of the webhook queues it again, which does nothing if the file is already there.

The job asks the Graph API for the file's link, which lasts five minutes, and downloads it at once with the business's token, from Meta's hosts only. A file that OpenChat stores, within 25 MB, whose first bytes match its type, goes to R2 under the conversation and onto the message, which becomes an image or a file message. Voice notes, audio and video are kept as well as the widget's types, and are only ever downloaded. Anything else marks the file `failed`, and the inbox says it can be seen in WhatsApp. Meta being unreachable is retried by the queue; when it gives up, the dead-letter consumer marks the file `failed` too. Afterwards the workspace hub gets `message.updated`, with IDs only.

## Messenger's files and names

A Messenger message ([ADR-0027](decisions/0027-messenger-channel.md), step 2) carries its file as a link on Meta's CDN, signed by Meta. The webhook stores the message at once, with the link under `messenger.media` in its metadata, status `pending`, one message per file, and queues **`messenger.media`** with the message ID only. The job downloads the link with no token, from Meta's hosts only (`fbcdn.net`, `fbsbx.com`, `facebook.com`, `cdninstagram.com`), and keeps the file or marks it `failed` as for WhatsApp; the link itself never leaves the server. A customer's first message also queues **`messenger.profile`** with the identity's ID, which asks the Graph API for their first and last name with the Page token and names the contact if it has no name yet. Meta refusing is not retried. Instagram direct messages ([ADR-0028](decisions/0028-instagram-channel.md)) use the same two jobs: files come from Instagram's CDN too (`cdninstagram.com`), and the profile asks for `name` and `username`, naming the contact with the name, else `@username`. An Instagram reply goes by `messenger.send` too, to the customer's Instagram-scoped ID with the Page's token, in parts of at most 1,000 bytes of UTF-8. Instagram sends reads, each naming one message, which mark everything sent before the read's time as read, and no deliveries.

## Telegram's files

A Telegram message ([ADR-0036](decisions/0036-telegram-channel.md)) carries its file as a file ID, with its type and size. The webhook stores the message at once, with them under `telegram.media` in its metadata, status `pending`, and queues **`telegram.media`** with the message ID only. The job asks the Bot API's `getFile` for the file's path and downloads it from `api.telegram.org` with the bot's token, which is in the address and so never logged. Telegram's file server answers every file as `application/octet-stream`, so the type kept is the one the update gave, and the file is kept only if its first bytes match it, within 25 MB. A file over 20 MB, which Telegram does not let a bot download, is a line saying so and queues nothing. Telegram refusing `getFile`, or the bot no longer being connected, marks the file `failed` at once; Telegram being unreachable is retried, and the dead-letter consumer marks it `failed` when the queue gives up.

## WhatsApp replies

A public message in a WhatsApp conversation by a member or the AI assistant (step 3) is committed with `whatsapp.delivery = 'sending'` in its metadata, set in the insert itself. Dispatching its `message.created` queues **`whatsapp.send`** with the message ID, under `whatsapp.send:<messageId>:first`. The job checks the connection and Meta's 24-hour window again, then sends the text, in pieces of 4,096 characters, then each file, uploaded to Meta first, to the customer's phone number, or their business-scoped user ID when Meta gave no number. Each part Meta takes becomes a `whatsapp_sent` row with its WhatsApp message ID. Meta's status webhooks move each row forward only (sent, delivered, read; failed from any but read), and the message's delivery is the least advanced of its parts, or `failed` with the first failure's reason.

Meta refusing a part, other than throttling and its own trouble, fails it at once with Meta's error code, and the parts after it are not sent. Busy or unreachable is retried by the queue, and when the queue gives up, the dead-letter consumer fails the message as `unavailable`. **Try again** (`…/messages/{id}/whatsapp-retry`) forgets the failed parts and writes an outbox row, `whatsapp.send_requested`, in the same batch; its dispatch queues a new job keyed by that row. Each change publishes `message.updated` to the workspace hub, IDs only.

## Messenger replies

Replies on Messenger ([ADR-0027](decisions/0027-messenger-channel.md), step 3) work as WhatsApp's, through the same `channel-outbound` code: `messenger.delivery = 'sending'` in the insert, **`messenger.send`** queued from dispatch under `messenger.send:<messageId>:first`, a `messenger_sent` row per part Meta takes, `…/messages/{id}/messenger-retry` with an outbox row `messenger.send_requested`, and the dead-letter consumer failing what was left as `unavailable`. The job sends to the customer's page-scoped ID with the Send API, `messaging_type: RESPONSE`, text in pieces of 2,000 characters, then each file uploaded with the message. Meta's code 10 with subcode 2018278 is the closed window. Throttling and Meta's own trouble (codes 1, 2, 4, 17, 32, 341, 613, 1200, and HTTP 429 or 5xx) are retried.

Each part carries `metadata` of `openchat:<messageId>`, which Meta returns in the part's echo, so that the echo of OpenChat's own reply is not stored again; an echo without it is also looked up in `messenger_sent`. Any other echo, a reply typed in Meta's inbox, is stored in the customer's newest Messenger conversation as a system message with `messenger.echo`, keyed by its `mid`. It neither reopens the conversation nor starts one. Messenger's deliveries carry message IDs and a watermark, and reads a watermark only: every part sent to that customer at or before it moves forward, at most 50 replies per webhook.

Replies on Telegram ([ADR-0036](decisions/0036-telegram-channel.md), step 2) work the same way, through `channel-outbound`: `telegram.delivery = 'sending'` in the insert, **`telegram.send`** queued from dispatch under `telegram.send:<messageId>:first`, a `telegram_sent` row per part Telegram takes, keyed `<bot ID>:<chat ID>:<message ID>`, `…/messages/{id}/telegram-retry` with an outbox row `telegram.send_requested`, and the dead-letter consumer failing what was left as `unavailable`. The job sends with the bot's token: the text with `sendMessage`, with no `parse_mode` and no link preview, in pieces of 4,096 characters, then each file uploaded with `sendPhoto` (JPEG or PNG up to 10 MB) or `sendDocument`. A customer marked as having blocked the bot fails the reply as `blocked` without asking Telegram, as does Telegram's 403 that says so. Telegram's 429 is retried after its `retry_after`, which the queue consumer uses in place of its backoff; no answer, or a 5xx, is retried as usual. Any other refusal fails the part with Telegram's code and description, which says what was wrong and holds nothing of the customer's. There are no receipts, so a reply settles at `sent`.

## A refused WhatsApp conversation

An installation can refuse a new WhatsApp conversation: OpenChat Cloud's free allowance does, with a trigger that ignores the insert. The message is dropped, and the webhook still answers 200, so Meta does not send it again. If the Worker variable `WHATSAPP_REFUSED_REPLY` is set, the customer is sent that text, after the webhook has answered (`waitUntil`, not a queue, so that no envelope holds their number). It goes at most once a day for each customer and number: a `job_receipts` row claims it first, keyed by a SHA-256 hash of the number, the customer and the day, so no phone number is kept. A failure is logged as `whatsapp_refused_reply_failed` and not retried. Unset, as it is by default, the customer is not told.

## What email is for

By the owner's decision ([amendment A15](spec-review.md#amendments-to-the-specification)), email has two uses: follow-ups to visitors who have gone quiet, and account email such as password resets. Members hear about conversations through push, not email. Supervisors also get a rare notice that something stopped: a webhook turned off, or a website's email address or [chat](../operations/abuse-limits.md#what-a-reached-limit-costs) at its daily limit. Job types from before, `email.alert` and `email.send`, are acknowledged and dropped, in case a Worker from before a deploy queues one.

## Consent and unsubscribe

Follow-ups need both consent and an address not on the list. [Follow-up automation](#why-follow-ups-are-database-driven) checks both just before sending.

- **Consent** comes from an unticked box in the widget, stored with its time and source. It belongs to one address, so a different address, set by the visitor or by a member, clears it.
- **An unsubscribe link** is a random token, new for each email, and only its hash is stored, in `email_unsubscribe_links`. It holds no personal data, needs no sign-in, and outlives any signing key. Opening it changes nothing, because mail scanners open links. Confirming it on the page, or one click in a mail app (RFC 8058), lists the address and clears its consent, in that workspace only.
- **The list** is `email_suppressions`. Supervisors can see it, add to it, and remove what was added by hand. An address that unsubscribed stays, and ticking the box again does not lift it, because an address typed into the widget is unverified.
- **Bounces and complaints** are kept by Cloudflare in a list of its own, and a send to such an address fails with `E_RECIPIENT_SUPPRESSED`. That is recorded as `suppressed` and not retried. The `bounce` and `complaint` reasons in our list are unused for now, because subscribing to Cloudflare's events is not built.

## Why follow-ups are database-driven

Queue delays cap at 24 hours and cannot be cancelled. A Durable Object alarm per conversation would mean a wake per conversation. Instead:

1. Each public message sets `next_automation_at` to `now + the workspace's shortest wait` when the workspace has an enabled rule that looks at quiet conversations: an older follow-up rule, for website conversations, or an automation rule with a time trigger ([ADR-0040](decisions/0040-automation-rules.md) step 2), on every channel. Otherwise it becomes NULL. An internal note changes nothing, because the visitor never saw it. Saving or switching on a time rule also sets it, to at most `now + its wait`, on the workspace's open and pending conversations (the first 10,000), so they are looked at without waiting for their next message.
2. The sweep finds due conversations through a partial index, at a cost proportional to the work. It queues `automation.evaluate` when the installation sends email, or the workspace has a time rule.
3. `automation.evaluate` reads fresh state, evaluates rules, and claims `automation_runs` using `last_public_seq` as the `trigger_key`. So one quiet period produces at most one follow-up per rule, even with duplicates, and a new public message resets it. A rule with a longer wait sets the column again, for later.
4. It enqueues `email.follow_up`, which re-checks the rule, the conversation, the address, consent, and suppression immediately before sending.
5. The same job runs the workspace's time rules first: see [automation rules](#automation-rules).

Nothing here knows about browsers or sockets, so a disconnect alone triggers nothing.

## Replies by email

[ADR-0029](decisions/0029-email-replies.md), step 1. The same pattern, with its own column:

1. A public message from a member or the assistant, in a website conversation of a workspace with the switch on, sets `next_reply_email_at` to a minute from now, unless an earlier time is already there. A visitor's message and an internal note set nothing.
2. The sweep queues `email.reply_check` on `oc-email` and clears the column.
3. The job reads fresh state. It stops if the workspace turned the switch off, the conversation is archived or not a website one, the contact has no address, or the address is on the suppression list. It then takes the public messages from members and the assistant after both the visitor's read cursor and `reply_emailed_seq`, the newest 20. None means the visitor has read them, and it stops.
4. **Timing.** If the oldest of them is older than the workspace's wait, it sends. Otherwise, if the newest is under a minute old, it sets the column for when that minute ends, so that quick replies share an email. Otherwise it asks the `ConversationRoom` for `connectionCount()`: with no socket it sends, and with one, or when the room cannot be asked, it sets the column for the end of the wait.
5. It sends through the claim in `email_deliveries`, naming the conversation's earlier reply emails in `In-Reply-To` and `References` when the provider's message IDs are `Message-ID`s, then raises `reply_emailed_seq`. A conversation gets at most 20 reply emails in a day, an address 50 and a workspace 2,000, counted from that table; follow-ups count towards the address and workspace limits too and check them before sending.

Here a socket does count, but only towards when. Whether an email is sent at all is decided by the read cursor, which is in D1. `email.follow_up` skips a conversation whose `reply_emailed_seq` has reached its last public message.

### Answers by email

Step 2, on an installation with `REPLY_EMAIL_ADDRESS`. Sending makes a token for each reply email, stores its hash in `conversation_reply_addresses`, and sets Reply-To to `reply+<token>@…`. A token stops taking answers 90 days after it was made (`HOUSEKEEPING.replyAddressDays`), and housekeeping deletes it then.

1. The Worker's `email` handler finds the token in the address the email was sent to, and its conversation. It refuses with `setReject` an unknown address, an email over 10 MiB, and a token's 31st email in an hour. It drops automatic email without an answer.
2. It writes the raw email to R2 under `email-in/` and queues `email.inbound` on `oc-jobs`, with the key and the token's hash. It returns only after both, so that a failure of either is a temporary failure to the sending server, which tries again.
3. The job parses the email with `postal-mime`, stores its attachments under IDs made from the token, the email's `Message-ID` and each one's place, and writes the visitor's message in one batch, with a client message ID made from the token and the `Message-ID`. A redelivered email and a retried job therefore find the message and write nothing ([rule 7](../../AGENTS.md#rules-that-are-easy-to-break)).
4. It dispatches the conversation's outbox, as a webhook does, so the inbox, push, the assistant and translation follow as for any visitor message. Then it deletes the stored email. A job that keeps failing leaves the email for a replay from the failed-jobs page, until the lifecycle rule removes it after 7 days. A replay after that finds nothing and does nothing.

### Email to a support address

[ADR-0030](decisions/0030-email-channel.md) step 2, on an installation with `INBOX_EMAIL_ADDRESS`. A website's address is `inbox+<code>@…`, and the same `email` handler takes it: an address that starts with the inbox's name goes to `handleChannelEmail`.

1. It finds the website by the code. It refuses with `setReject` an unknown, replaced, removed or turned-off address, an email over 10 MiB, one whose `From` header does not name one address without doubt (the job could only drop it, unknown to its sender), a website's 501st proven email or 101st unproven email in a day, a proven domain's 101st in a day (shared mail services such as Gmail excepted) and a sender's 31st in an hour. Whether the sender is proven is read here from the first `Authentication-Results` header of the raw email. It drops automatic email, and email from the installation's own sending and reply addresses, without an answer, except Gmail's forwarding confirmation.
2. It writes the raw email to R2 under `email-in/` and queues `email.channel` on `oc-jobs`, with the key and the address's row ID, before returning. Past the website's 500 emails a day it refuses instead, and the first refusal of the day also queues `email.channel_limit`, keyed by the address and the day, which emails each of the workspace's active supervisors once, keyed by the address, the day and the person.
3. The job parses the email. Gmail's confirmation, when Cloudflare proved it came from Google and its subject names the website's support address, only stores its link on the website's address. Anything else: the job looks up the `Message-ID`s in `In-Reply-To` and `References` in `email_message_ids` for an email conversation on the website, and writes the message there as its contact's, or starts a conversation with the sender's own contact. An email whose message is already in the conversation stores nothing, so it cannot replace the first one's files. Message, files, the conversation, its `conversation.created` outbox row and the email's own `Message-ID` go in one batch, with IDs made from the address and the `Message-ID`.
4. It dispatches the outbox at once and deletes the stored email, as for answers by email.

A new conversation from an unproven sender whose contact a member has not trusted is written with `spam_at` set, in the same statement. Dispatch then publishes its messages to sockets as usual, but queues no push, no assistant reply and no translation for a spam conversation. The hourly retention sweep deletes spam 30 days after it arrived and its last message, in every workspace, with the sender's contact when it has no other conversation, browser or merge.

**Replies** (step 3). A public message by a member or the assistant in an email conversation is committed with `email.delivery = 'sending'`. Dispatch queues `email.channel_reply` on the email queue, keyed by the message and `first`; **Try again** writes an `email.send_requested` outbox row, whose ID is the next round's key. The job reads the reply, its files from R2 and the conversation's earlier `Message-ID`s, and sends one email through `deliverOnce` keyed `email-channel:<message>:<round>`: Reply-To the website's address, `In-Reply-To` and `References` the newest ten. It settles the message as `sent`, keeping the `Message-ID` the provider gave, whole in the metadata and hashed in `email_message_ids`, or as `failed` with a reason: suppressed, no address, files over 10 MiB, or unavailable. A job the queue gives up on is settled `failed` from the dead-letter queue. Members with the conversation open hear `message.updated`.

Rule edits take effect at the next evaluation. A new rule, or a threshold that shrinks, reaches a conversation only after its next public message or its next scheduled check. That is acceptable, and the rule editor says so.

Follow-ups use one fixed template, in `packages/core/src/email-templates.ts`, with no message text. Its link goes to the website's first allowed origin.

## Webhooks

[ADR-0033](decisions/0033-webhooks-and-api-keys.md) step 2. Dispatching `conversation.created`, `conversation.updated`,
`message.created` and `conversation.rated` (written by a visitor's rating, read only here) finds the workspace's
endpoints that want the event, for the conversation's website and, for a note, only those that include notes, and
sends one `webhook.deliver` job each on `oc-jobs`, keyed by endpoint, outbox row and attempt. Nothing is queued for
spam, or with `WEBHOOKS=off` or no `DATA_ENCRYPTION_KEY`.

The job drops itself if the endpoint was removed or turned off, then claims its key in `job_receipts`, so a row
dispatched twice sends once. It builds the body from D1 then (nothing if what it is about was erased), signs it, and
sends it with a 10-second timeout and `redirect: 'manual'`. If D1 or the data key fails before the request, the claim
is given back and the job throws, so the queue's retry does it. The receiver's answer never throws: the attempt is
recorded, and on failure the job queues attempt n+1 itself with `delaySeconds` of 60, 300, 1,800, 7,200, 21,600 and
43,200, within the 24-hour limit of a queue's delay. The seventh failure is the last. The attempt that turns an endpoint
off queues `webhook.disabled_email` on `oc-email`, which emails the workspace's active supervisors once. A test event
and **Send again** are one attempt, keyed afresh each time, and not retried.

## Slack

[ADR-0039](decisions/0039-slack-integration.md) steps 2 and 3. Dispatching `conversation.created` and `message.created`
(notes included) queues one `slack.sync` job on `oc-jobs`, keyed by the outbox row, when the workspace has a Slack
connection, the conversation's website has a channel, and it is not spam. `conversation.updated` queues one too, but
only for a conversation already in Slack: a change is a line in its thread, never a reason to start one. Nothing is queued without `SLACK_CLIENT_ID`,
`SLACK_CLIENT_SECRET` and `DATA_ENCRYPTION_KEY`.

The job does not post one message: it brings the conversation's thread up to date. It inserts the `slack_threads` row if
there is none, then takes its lease with one `UPDATE ... SET lease_until = now + 60 s WHERE lease_until IS NULL OR
lease_until < now RETURNING`, so only one job posts a conversation at a time. Without the lease it throws `SlackBusy`,
and the queue tries it again after 5 seconds. With it, it reads the messages after `posted_seq` in `seq` order (system
messages left out), posts the conversation's own message first if there is no `thread_ts` yet, with the customer's
first message in it, then each later one in the thread, and moves `posted_seq` after each post. A job run twice, or
two jobs for the same rows, therefore post each message once; a post that succeeds just before the Worker dies can be
posted again, once. It also reads the assignment and status changes (`conversation_events` of type `assigned` and
`status_changed`) after `events_at`/`events_id`, and posts each as one short line, merged with the messages by time, and
moves that cursor after each. A message written in Slack (its client message ID starts `slack:`) is passed over: it
is in the thread already. At most 30 messages and 30 changes a run; a full page of either stops the other at its last
and queues the next run. The lease is let go at the end, or lapses.

Slack's 429 throws `SlackBusy` with its `Retry-After`. `token_revoked`, `account_inactive`, `invalid_auth` and similar
delete the connection, its channels and threads, and stop. `not_in_channel`, `channel_not_found`, `is_archived` and
`restricted_action` stop quietly, with a log event that names only the error; the next message tries again. Any other
refusal of one thread message passes over that message, so one Slack will never take does not block the thread.
Text is escaped (`&`, `<`, `>`) so that a customer cannot mention `@channel` or hide a link, and clipped at 3,000
characters. Files go as their names, linked to the conversation in the dashboard.

**From Slack** (step 3). `/api/v1/slack/events` and `/api/v1/slack/interactions` check Slack's signature, then answer
within Slack's three seconds: a reply in a thread OpenChat started (found by channel and `thread_ts`), a button press,
or the app's removal is kept in `slack_events` by its key (`event:<event_id>`, or `action:<team>:<trigger_id>` for a
press) with `INSERT ... ON CONFLICT DO NOTHING`, and only a new key queues one `slack.event` job. If the queue refuses,
the key is deleted, so Slack's next try is taken. The job asks Slack for the person's email address (`users.info`),
finds the active member with it, and acts through the dashboard's own code: `sendMessage` with the client message ID
`slack:<event_id>`, so a repeat stores nothing twice, or `updateConversation` with the version just read, read again
once on a conflict. It dispatches the outbox rows at once. A refusal from OpenChat, such as WhatsApp's 24 hours, is
posted in the thread; someone with no account, or a press with nothing to do, gets an ephemeral message. Slack's 429
throws `SlackBusy`; a token gone deletes the connection. Removal (`app_uninstalled`, or `tokens_revoked` with bot
tokens) deletes every connection to that Slack team, each with an audit row by the system. A failed `slack.event`
is kept in `failed_jobs` without its `text`. Housekeeping deletes `slack_events` rows after a day.

## Automation rules

[ADR-0040](decisions/0040-automation-rules.md) step 1. Dispatching `conversation.created`, after automatic assignment has had its turn, and `message.created` for a message the customer sent (not a reaction, an unsent message or Telegram's Start), queues one `automation.run` job on `oc-jobs`, keyed `automation.run:<trigger>:<conversation or message ID>`, when the workspace has an enabled rule for that trigger. Nothing is queued for spam. Routing has already set the team: it runs in the batch that creates the conversation.

The job reads the enabled rules for its trigger in `position` order, and for each one reads the conversation again, so a later rule sees what an earlier one changed. When the conditions hold it claims the run: an `INSERT ... ON CONFLICT ... RETURNING` into `automation_runs` on (workspace, rule, conversation, trigger key), where the key is `start` or `message:<seq>`. A run already finished is passed over, so a job delivered twice does nothing twice. A run left `running` by a job that died is done again: every action is safe to repeat (a change already made changes nothing, a tag already there is kept, and a note has the client message ID `automation:<rule>:<key>:<index>`). A conversation the AI assistant may still answer is recorded as `assistant_answering` and left alone. Each action writes through the repository with its own guards, and the run records `done` or the first refusal (`gone`, `not_assigned`, `no_author`); the other actions still run. At the end the job dispatches the conversation's outbox rows and the notes' at once, and a conversation resolved by a rule frees its member's place for automatic assignment.

**No chains.** Only a conversation starting, a customer's message and time passing start rules. What a rule does is a change by `system`, a member's note, or a `system` message to the customer, and none writes a `conversation.created` row or a customer's message, so no rule's work reaches an event trigger; nor does a rule's message start a quiet period (below).

**Messages to the customer** (step 2). `send_message` reads a saved reply's words at run time (deleted: `no_saved_reply`), then checks what the channel would refuse a member's reply for, as `sendMessage` does: WhatsApp's, Messenger's and Instagram's 24 hours, a Telegram bot the customer blocked. A refusal is the run's outcome, and nothing is retried. The message is written through `messageStatements` as `sender_type = 'system'`, type `text`, with `automation` in its metadata, and the client message ID `automation:<rule>:<key>:<index>`, so a repeated run writes nothing twice. Its `INSERT` counts the conversation's messages from rules in the last 24 hours and inserts only below 3, so two runs at once cannot both pass (`limit_reached`). On WhatsApp, Messenger, Instagram, Telegram and email the message gets `delivery: 'sending'`, as a member's reply does, and dispatch queues the channel's send job, which checks the window again. A rule's message is not a reply email ([ADR-0029](decisions/0029-email-replies.md)): those carry members' and the assistant's replies only.

**Time triggers** (step 2). `automation.evaluate`, from the sweep above, calls `runTimeRules` for the conversation, open or pending only. Its quiet period is named by the `public_seq` of its last public message that is not a notice and that no rule sent, which is the run's `trigger_key`; its time is the last public message's, a rule's included. A rule is due at `max(that time, when the rule was last saved) + its wait`, so a new rule does not fire at once on every old conversation. `waiting_for_customer` also needs the last public message to be the team's: a member, the assistant, a greeting or a rule. Rules not yet due set `next_automation_at` again for the soonest. Due rules run as above, without the check for the AI assistant: a quiet conversation has no answer coming. A rule's own message moves the clock, but starts no new quiet period, so it runs once.

**The follow-up email** (step 2) is `send_follow_up_email`, for `conversation_quiet` rules only. For a website conversation whose contact gave an address and consent, and an installation that sends email, it queues `email.follow_up` with `quiet: true`, keyed by the rule, the conversation and the quiet period; otherwise the run records `not_web`, `no_consent` or `email_off`. The job checks the rule, consent, suppression, the daily limits and that the quiet period is the same, as for older rules, and sends with the same dedupe key. An older follow-up rule moved to the Automations page (`POST …/follow-up-rules/{id}/move`) keeps its ID, and its quiet periods are keyed as before, so none is followed up twice.

## Response-time targets

[ADR-0041](decisions/0041-response-time-targets.md) step 1. Dispatching a public `message.created`, or `conversation.created` or `conversation.updated` (spam too, so that marking spam stops the clocks), queues one `targets.update` job on `oc-jobs`, keyed `targets.update:<outbox row ID>`, when the workspace has a target. The job reads the conversation, its website's opening hours and three facts from its messages (the first public customer message after the team's last public reply, the assistant's last hand-over, and the first member reply since the stored reply clock began), works out its clocks again in `computeClocks` (`packages/core/src/targets.ts`), and writes them with compare-and-set on the version and every clock column it read. A change meanwhile makes it write nothing: that change queued its own job. Clocks are worked out from what is stored, not moved step by step, so a job that runs twice or late comes to the same answer; only pauses for pending are carried from one run to the next.

A reply is a public message from a member: not a note, the assistant, a greeting or a rule's message. Reply clocks wait while the assistant is answering, and start at its hand-over. A clock starts no earlier than its target was added. Times are minutes of open time in the website's opening hours, or all hours without them (`addOpenMinutes` in `packages/shared/src/opening-hours.ts`).

The minute's sweep looks at up to 100 conversations whose `next_target_at` has come, the next due time still ahead, and does the same: that is how a miss is noticed with no message to start it. One it could not write is looked at a minute later. Saving, deleting or reordering a target sets `next_target_at` to now for up to 10,000 of the workspace's open and pending conversations, which the sweep then works through, 100 a minute. Each outcome is written once, under an ID made from its clock. When the clocks change, the job tells the team's clients through the workspace hub (`conversation.targets`), a hint: the conversation's REST read carries the same clocks.

**Acting on a miss** (step 2). Each look also reads the workspace's enabled `target_missed` automation rules. A rule is due for a running clock at its due time less the rule's `warningMinutes`, if its `target_kind` condition takes that kind, and never for a moment before the rule was last saved. `next_target_at` is the sooner of the next due time and the next rule's time, so the sweep wakes for warnings. Due rules run through the automation engine as the time triggers do (open and pending only, no wait for the AI assistant), keyed `target:<kind>:<start>`, so each rule acts once per clock however often the clock is looked at. A miss whose `response_target_events` row was inserted by this look (the batch's own change count says so) queues `webhook.deliver` for each endpoint that wants `conversation.target_missed`, with the outcome's ID as the event ID; a miss offered again by a later look inserts nothing and queues nothing. The body is read from the outcome row and the conversation, without `lastMessage`.

## Failure monitoring

- The DLQ consumer writes to `failed_jobs`, because a DLQ message only lasts as long as retention. Records hold IDs only.
- The dashboard's **Failed jobs** page, for installation admins, lists failures newest first: the job type, workspace, attempts, and when. It never shows the envelope. Built in M6.
- **Replay** marks the record replayed, then sends the stored envelope, unchanged and with the same idempotency key, to the queue it came from: a `-dlq` name maps back to its original. A send that fails clears the mark, so it can be tried again. A record replays once; a job that fails again is recorded anew. Refused with `409 not_replayable` when the envelope is malformed, is past its `notAfter`, which the consumer would drop anyway, or names a queue this Worker has no binding for.
- **Dismiss** deletes the record. Replay and dismiss each write an audit row with no workspace, written first in the same batch, as for other installation-admin actions.
- Metrics to Analytics Engine: processed, retried, and failed by job type; queue-to-completion latency; outbox age.
- `/health/queues` reports the age of the last cron heartbeat to come back through the jobs queue, the oldest undispatched outbox row, and unreviewed `failed_jobs` ([monitoring](../operations/monitoring.md)). Actual queue depth is on Cloudflare's dashboard and GraphQL API, since the binding does not expose it.

## Limits to respect

| Limit | Handling |
|---|---|
| `sendBatch`: 100 messages or 256 KB | Chunk in the `JobQueue` adapter |
| 5,000 messages/s per queue; `Too Many Requests` beyond | Treated as a failed dispatch; the outbox sweep recovers it |
| 6 simultaneous connections per invocation | Relay and email fan-out use a concurrency of 6 |
| Multi-tenant fairness | No per-tenant queues. Limit each workspace at the source. Revisit if one tenant's backlog affects others |

## Chatbot flows

[ADR-0042](decisions/0042-chatbot-flows.md) step 1. A rule's **Start a flow** inserts the run (`flow_runs_start_uq` on `rule:<rule>:<event>`, so a repeat starts nothing) and moves it through steps that need no answer: messages, checks, actions and hand-overs. Each message's client ID is `flow:<run>:<step>:<attempt>`, so a retry adds none, and each move is a compare-and-set on the run's state, step and attempts. A question sets the run to `waiting` with `due_at` 30 minutes ahead, or 24 hours on email (step 3).

Dispatching a visitor's public `message.created` in a conversation with a waiting or running run queues `flow.run` (`{ messageId }`, keyed `flow.run:<message>`) on `oc-jobs` instead of the AI assistant and the rules for customer messages. The job matches the first customer message after the question to a button, or checks it as a detail, and carries on. A message that arrives while the run is still `running` is taken when it reaches its question. The minute's sweep, after the targets sweep, looks at up to 100 active runs past `due_at`: a `waiting` one becomes `timed_out` and is handed to the team; a `running` one, stalled for 2 minutes, is carried on. A hand-over writes the conversation's change and an outbox `conversation.updated` row in one batch.

Step 3: on WhatsApp, Messenger, Instagram, Telegram and email, a flow's messages are system messages marked `sending` for the channel, as a rule's are, and go by the channel's own send job. That job reads `metadata.flow.choices` with the message and shows a question's buttons the channel's way (`flow-channels.ts` in core). The answer is the customer's message, matched by its words or number, so the inbound side is unchanged. On email the first non-empty line counts too. A rule's **Start a flow** is refused, as its **Send a message** is, when the channel would refuse the message now (`whatsapp_window_closed` and the like).

