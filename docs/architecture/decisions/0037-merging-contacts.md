# ADR-0037: Merging contacts

**Status:** Accepted, 2026-12-16, by the owner, with the recommended answer to each [open
question](#open-questions): no undo; a merge refused when both contacts have an identity on the same channel;
supervisors only.

**Step 1 note, 16 December 2026.** Built as decided, with these details the Decision did not settle or changed. No
socket event announces a merge: moved conversations get a new `version`, and members' clients show the kept contact
once they read them again, as for a contact's corrected name; a new kind of hub frame would need every app version to
accept it. The confirmation shows each contact's conversation count rather than conversations by channel, which the
list of contacts does not carry. A merged contact is also refused for export (409 `contact_merged`), as for erasure. A
member's search in Merge with… uses the Contacts page's search, which now also matches phone numbers, and so finds only
contacts who have written. An installation admin's erasure of a merged contact, for a request that reaches the
installation, erases the contact it was merged into. The owner check of a customer's message, as well as each insert
of a conversation, follows the pointer, so a webhook that read its contact just before a merge still files its
message under the kept contact. No migration was needed: the existing index on a contact's conversations serves the
widget's filter. API minor 29.

**Step 2 note, 16 December 2026.** Built as decided, with one change to phone numbers. The list is `GET …/contact-duplicates` (a path of its own, since
`/contacts/{contactId}` would take `duplicates` as an ID) and Not a duplicate `POST …/contacts/{id}/not-duplicate`,
API minor 30, migration 0057. Phone numbers are compared with spaces, dashes, brackets, dots and a plus removed and at
least seven characters left, rather than put in a single form with a leading +: a number with and without its country
code is not paired, which needs knowing the country. The API names the contact a merge would keep (more conversations,
then seen first), and the dashboard asks once more before merging.

## Context

The original brief asks to "allow agents to merge duplicate contacts with appropriate permission checks"
([REQUIREMENTS.md](../../../REQUIREMENTS.md#contact-management)). The schema has had `contacts.merged_into_contact_id`
since the first migration, and `contact.merge` is a supervisors' permission in `packages/auth`, but nothing uses either.
[Known issues](../../known-issues.md) says contacts cannot be merged by hand.

Duplicates are now common. Each channel makes a contact of its own: a browser (`visitors`), a WhatsApp number, a
Messenger or Instagram account, a Telegram user and an email address. One customer who chats on the website and later
writes on WhatsApp and by email is three contacts, with three histories. The owner chose merging as the next feature on
16 December 2026: by hand first, then a list of possible duplicates.

What the code does today, which merging must respect:

- **The widget lists every conversation of its contact** (`visitor-repository.ts`, `conversations.list`), with no
  filter on channel or website, and can post into any of them. Today a widget contact has only its own website's chats,
  so this is harmless. After a merge it would show the browser the customer's WhatsApp, Messenger and email threads,
  and those of other websites.
- **Replies pick the contact's newest identity, not the conversation's.** The WhatsApp, Messenger, Instagram and
  Telegram send jobs read the recipient as the contact's most recently updated identity on that channel, without
  checking the connection. Today a contact has at most one identity per channel, so this is exact. A contact with two
  would get replies at whichever wrote last, possibly through another website's connection.
- **An email contact's ID comes from its address** (`email|workspace|address`), so each new email finds it by ID. If
  that row disappeared, the next email would make a new duplicate.
- **An email conversation replies to the contact's `email`.** If a merge changed that address, replies to an existing
  email thread would go to another address.
- **Email contacts are never joined to widget contacts automatically**, because a visitor can type anyone's address
  (`email-channel.ts`). A merge by a member is the one way to join them, and must not undo that protection.

## Decision

A supervisor merges one contact, the **duplicate**, into another, the **kept** contact. The duplicate's conversations
and its ways of reaching the customer move to the kept contact, and the duplicate stays behind as a pointer. A merge is
one D1 batch, guarded by an audit row ([Pattern 2a](../data-model.md#pattern-2a-the-audit-row-as-the-guard)).
There is no undo.

### What moves

In one batch, after the audit row `contact.merged` (both IDs, and counts):

- **Conversations** of the duplicate get the kept contact's ID. Their messages, files, events and tags come with them,
  since those hang off the conversation.
- **Browsers** (`visitors`), **WhatsApp, Messenger/Instagram and Telegram identities** move to the kept contact.
- **Tags**: the kept contact gets the union of both sets.
- **Name, email and phone**: the kept contact's value wins; an empty one is filled from the duplicate. When the email
  is filled from the duplicate, its follow-up consent and Not spam mark come with it, since both belong to the address.
- **Custom attributes**: the kept contact's keys win; keys it lacks are added from the duplicate.
- **First seen** becomes the earlier of the two, **last seen** the later.
- **The duplicate** keeps its own fields as they were, gets `merged_into_contact_id` = the kept contact, and leaves every
  list. A contact that earlier contacts were merged into passes them on: their pointers are moved to the kept contact
  in the same batch, so a pointer never leads to another pointer.

### When a merge is refused

The batch's statements depend on SQL conditions, so the checks hold at commit, not just when the page was read. A merge
is refused with 409 and a reason the dashboard shows:

- `contact_merge_same`: both are the same contact.
- `contact_merged`: either one has already been merged into another.
- `contact_merge_email_conflict`: both have an email and they differ. Two addresses are usually two people, and an
  email thread must keep replying to the address it came from. A member who is sure can clear one contact's email
  first, if that contact has no email conversations.
- `contact_merge_channel_conflict`: both have an identity on the same channel (two WhatsApp numbers, two Telegram
  users, and so on). Replies pick the contact's identity, not the conversation's, so the reply could go to the wrong
  one. Lifting this needs each conversation to record its identity, which is a later change.

The other way round, the 404 rules hold: a contact of another workspace is 404, as everywhere.

### Following the pointer

- **Email**: when an address writes again, the contact found by its ID is followed to the kept contact
  (`COALESCE(merged_into_contact_id, id)`), so the new thread joins the merged history instead of making a duplicate.
- **Identity channels** need nothing: the identity itself was moved.
- **The widget** needs nothing: its browser was moved.
- **The dashboard and the API**: `GET …/contacts/{id}` for a merged contact answers 200 with `mergedIntoContactId`, and
  the dashboard opens the kept contact. Lists, search, the Contacts page and analytics leave merged contacts out.

### What the widget shows

From step 1, the widget lists and opens **only website conversations of its own website** (`channel = 'web'`,
`channel_kind IS NULL`, the visitor's website), whatever the contact holds. Merging a web visitor with their WhatsApp
contact never shows WhatsApp in the browser, and an email thread is never shown to someone who only typed its address.

Two browsers merged together see each other's website chats on that website. That is the point of merging them (the
same person on a phone and a laptop), and the confirmation says so.

### Data protection

- **Export** of the kept contact includes, under `mergedFrom`, each duplicate's own fields as they were when merged.
- **Erasure** of the kept contact deletes its duplicates' rows in the same batch, where it now sets their pointers to
  NULL. Erasing a merged contact directly is refused with 409 `contact_merged`: erase the kept contact instead.
- **Retention** treats a kept contact and its duplicates as one: it removes them together, when the kept contact is due.
- Names, emails and phone numbers never go in the audit row or the logs; IDs and counts only.

### Events

A merge commits, then the outbox sends one `contact.merged` event with both IDs. The workspace's sockets refresh their
lists. Webhooks gain an optional event, `contact.merged`, with both IDs; a webhook made before keeps its chosen events
and does not receive it. No `conversation.updated` is sent per moved conversation, which could be thousands. One API
minor version covers the route, the refusal codes, `mergedIntoContactId` and the webhook event.

### The dashboard

On a contact's page, supervisors get **Merge with…**, which searches contacts by name, email or phone. The confirmation
shows both side by side: which is kept, what moves (conversations by channel, browsers, identities), and which values
win. The kept contact is the one whose page it was opened from, with a switch to swap. Agents see no button.

The phone apps get nothing new. A moved conversation shows the kept contact's name when it is next read, so no store
build is needed.

### Possible duplicates (step 2)

A **Possible duplicates** list on the Contacts page, for supervisors: contacts that share an email, or a phone number
once both are put in the same form (digits, with a leading +), read with the existing indexes plus one for phone. Each
pair has **Merge** and **Not a duplicate**; the latter is kept in a small table so the pair does not come back. Pairs
that would be refused (conflicting channels) are listed with the reason, without the button. Nothing is ever merged
automatically.

## Steps

1. **Merging by hand.** The widget filter, the merge batch and its refusals, following the pointer for email, export,
   erasure, retention, the event and webhook, the dashboard's Merge with…, the guide and known issues. Migration: an
   index on `conversations` for the widget's filter, if the existing one does not serve it.
2. **Possible duplicates.** The phone form, its index, the list, and the Not a duplicate table.

Each step is tested on real Cloudflare: for step 1, a website visitor, a Telegram customer and an email sender who are
the same person, merged into one, then each writing again; and the widget checked to show only its website's chats.

## Open questions

The owner chose the first answer to each on 16 December 2026.

1. **Undo.** Recommended: no undo, with a clear confirmation and the audit row. An undo would have to remember which
   conversation, browser and identity came from where, and what each field was, and would still be wrong for any
   conversation that grew in between.
2. **Conflicting channels.** Recommended: refuse, as above, until conversations record their identity. The alternative
   is to build that first, which touches every channel's send job.
3. **Who may merge.** Recommended: supervisors, as `packages/auth` already says. Agents can only ask a supervisor.

## Consequences

- A customer's history across channels can be read in one place, and the AI assistant, translation and analytics see
  one person.
- A wrong merge cannot be undone. Its harm is limited: the widget shows a browser only website chats, and the two
  conflicts that could misdirect a reply are refused.
- The widget stops showing a contact's conversations from other websites and channels. None exist today, so nobody
  loses anything.
- Merged contacts stay in D1 as pointers, so the contacts table keeps growing by one row per merge. They are erased and
  retained with their kept contact.
