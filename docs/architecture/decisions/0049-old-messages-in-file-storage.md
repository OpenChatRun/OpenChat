# ADR-0049: Old conversations' messages move to file storage

**Status:** Accepted, 2026-12-30. The owner chose the version in which a conversation stays visible, over the one in
the [data model](../data-model.md#reaching-the-10-gb-limit) until now, which exported old conversations and deleted
them.

## Context

A D1 database holds at most 10 GB, and when it is full, writes stop for everyone. Messages are most of it: about 1 KB
each, plus their text ([abuse limits](../../operations/abuse-limits.md#why-these-defaults)). The only relief today is
[retention](../data-model.md#retention), which deletes closed conversations for good. A team that wants its history
has nothing.

R2 has no such limit, costs far less per gigabyte, and already holds every conversation's files.

Deleting rows does give the space back. Measured on real D1 on 2026-12-30: 200,000 messages took 144.8 MB, and
straight after deleting 150,000 of them the database reported 36.5 MB
([Cloudflare validation](../cloudflare-validation.md#deleted-rows-give-their-space-back-2026-12-30)).

## Decision

A workspace can have the messages of its closed conversations moved from D1 to a file in R2 once they are old enough.
The conversation itself stays in D1, so it is still listed, counted and opened as before. Opening it reads the file.

The interface calls this **storage**: "messages in storage". Not "archive", which is already a conversation status.

### 1. A setting per workspace, off by default

`workspaces.storage_days`, from 30 days to ten years, or NULL for never. An installation admin sets it beside
retention, through the same route: `storageDays` is a new optional field of
`PUT /api/v1/admin/workspaces/{id}/retention`. A change is audited as `workspace.storage_changed`.

With retention also set, retention still deletes the conversation, and its file, when its own time comes.

### 2. What moves, and what stays

An hourly sweep, after retention's, takes conversations that are resolved or archived, are not spam, and whose last
message is older than the setting. Open and pending conversations are never touched.

| Stays in D1 | Why |
|---|---|
| The conversation row, its contact, tags, events, read positions, rating, team and assignee | So the inbox, the contact page, filters and search by name or email work as before |
| A message with files | The file's row points at its message, and a visitor's right to download a file is read from that message. Few messages have files |
| A WhatsApp template message | Analytics counts these by the day they were sent, whatever the conversation ([ADR-0034](0034-whatsapp-templates.md)) |

Every other message moves, internal notes included, with its translations. What goes with a message and is not kept:
the record of what was sent to WhatsApp, Messenger, Instagram and Telegram for it, so a delivery report that arrives
after the move changes nothing, and a supervisor's dismissal of a question the assistant could not answer.

### 3. The file

One R2 object per run and conversation, in the installation's own bucket, under the conversation's existing prefix:
`w/<workspace>/c/<conversation>/messages.<first seq>-<last seq>.json.gz`. Erasing a contact and retention already
delete everything under that prefix, so they delete these files with no change.

It is gzipped JSON: a format version, and the message rows as they were, with their translations. Names are not in
it. They are looked up when it is read, as they are for a message in D1, so a renamed or removed colleague shows the
same in both.

A run moves at most 1,000 messages of one conversation, the oldest first, so no file is large. A longer conversation
takes several hours and several files.

### 4. A row that says what is in storage

`conversation_storage`, one row per conversation with stored messages, going with its conversation by cascade:

| Column | Holds |
|---|---|
| `through_seq` | The highest sequence number moved |
| `parts_json` | The files, in order: key, first and last `seq`, first and last `public_seq`, how many messages |
| `messages`, `public_messages` | How many moved, and how many of those a visitor could see |
| `last_message_json` | The inbox's preview line, when the conversation's last message moved |
| `opening` | The visitor's first words, for the contact page |
| `first_reply_at`, `assistant`, `greeting_id`, `member_replies_json` | What Analytics reads from messages, for the ones that moved |
| `stored_at` | When the last run moved something |

A query that asks something of all of a conversation's messages reads the messages still in D1 and this row together.
The two never hold the same message, so counts add and earliest times are the smaller of the two.

### 5. Moving, safely

For each conversation the sweep:

1. Reads the conversation, its storage row, and up to 1,000 of the messages that may move.
2. Writes the file, and reads its size back from R2.
3. Commits one batch. It records the part and the summaries, and deletes exactly the messages that were read, by ID.

Every statement of the batch holds only if, at commit, the conversation is still closed, its last message is still
older than the setting, the setting is unchanged, and the storage row is as it was read. A new message, a reopening
or a second sweep in between makes the batch do nothing. The file written is then left: its name is fixed by the
sequence numbers, so the next run for the same messages writes over it.

The file is written before anything is deleted, and nothing is deleted without the row that names the file in the
same batch. A failure at any point leaves the messages in D1, in a file as well, or in the file only. Never in
neither.

A message whose row changes between the read and the batch would lose that change. Only delivery reports and
translations change a message after it is sent, and the conversation has been quiet for at least 30 days.

### 6. Reading

`GET …/conversations/{id}/messages`, for members, and the widget's list, for visitors, answer as before. With the
conversation's messages they also read its storage row, in the same batch. If the page asked for reaches into what is
stored, they fetch the part or parts that cover it, and merge by sequence number with the rows from D1. The reply has
the same shape, so the dashboard, the widget, the phone apps already installed, API keys and AI tools need no change
to show a stored conversation.

- **Internal notes never reach visitors.** The file holds notes. Visitors' code reads it through a function that
  yields public messages only, in the visitor's own numbering, and a test holds that.
- **A new message needs nothing restored.** Sequence numbers come from the conversation row, which stays. A
  customer who writes again, or a member who replies, adds message N+1 to D1, and the view is the file and then D1.
  When the conversation is closed and old again, the sweep moves the newer messages to a second file.
- **Contact export** includes stored messages.

### 7. What a stored message can no longer do

- **Search by words in a message** does not find it. Search by the contact's name or email still finds the
  conversation.
- **Translate** and **send again** are refused for it, with 409 `message_in_storage`.
- **The assistant** does not learn from it again, and it leaves the list of questions the assistant could not answer.
- **An email reply** in a reopened conversation does not quote it.

The dashboard says, above the oldest stored message, that older messages are in storage, and the guide lists the
above.

### 8. Backup and restore

`oc backup` covers D1. Stored messages are in R2, as files are. A restore to a time before a run brings those
messages back into D1, and leaves the run's file unused until the conversation is deleted. R2 is not backed up by
OpenChat; the [backup guide](../../operations/backup-and-restore.md) says so for files, and will for these.

## Steps

1. **Read.** The table, the file format, and reading for members, visitors and contact export. Nothing writes a file
   yet, except tests.
2. **Move.** The setting in the API, the sweep, the summaries (preview, contact page, Analytics, a visitor's first
   message, "Seen"), refusing translate and send-again. Tried on real Cloudflare.
3. **Show.** The setting and the note in the dashboard, the guide, operations documents, known issues, and a release.

OpenChat Cloud turns it on separately, in its own repository, once closing an organisation is checked against these
files.

## Consequences

- An installation near its limit has a step that keeps its history. Retention remains the step that does not.
- How much it frees depends on how long conversations are. The conversation row stays, with its events and tags, so
  a workspace of two-message chats frees less than one of long ones. Step 2 measures both on real D1.
- Opening an old conversation costs one or more R2 reads, and unpacking a file of up to 1,000 messages in the Worker.
  Step 1 measures it.
- Every new query over a conversation's messages has to consider the storage row. That is a rule to remember, and
  the data model says so.
- Messages with files, and template messages, stay in D1 for as long as the conversation does.

## Alternatives considered

- **Export and delete**, the earlier plan. Simpler, but the conversation leaves the app, which is what retention
  already does.
- **A second D1 database for message text.** Keeps search. It only doubles the limit, and `batch()` cannot span two
  databases, which the write patterns depend on.
- **Moving the conversation row too, and keeping an index in R2.** Frees more, but the inbox, Analytics and the
  contact page would each need a second source.
- **Restoring messages to D1 when a conversation is reopened.** Not needed, since new messages continue the numbering,
  and it would add a wait before a customer's message could be stored.
- **Dropping the file's link to its message, so messages with files could move.** It needs the `attachments` table
  rebuilt and a second way to check a visitor's right to a file, for a small share of messages.
