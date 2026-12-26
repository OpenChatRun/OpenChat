# ADR-0045: Blocking a person

**Status:** Accepted, 2026-12-22, by the owner, from a clickable mockup: blocking is quiet, any member can block and
unblock, it covers every channel, and it is in the audit log.

## Context

A person who abuses a chat could write for as long as they liked. The team could resolve the conversation, which their
next message opens again. Spam ([ADR-0030](0030-email-channel.md)) is a mark on one email conversation, not on a person.

## Decision

`contacts.blocked_at` (migration 0068) says that a member blocked the contact. `PUT …/contacts/{id}/block` sets and clears it.

- **Their messages are dropped, not hidden.** The one statement that inserts messages refuses a customer's message to a
  conversation whose contact is blocked, and a new conversation is not made for them. It is decided in SQL, so a message
  that arrives as they are blocked cannot slip in. Unblocking brings nothing back.
- **On every channel.** The website, WhatsApp, Messenger, Instagram, Telegram, email to a support address, and answers to
  reply emails all write through that statement.
- **They are not told.** The widget is answered as if the message arrived. It shows there until the page is loaded again.
  Meta and Telegram are told that their webhook was received, and an email is accepted.
- **Nothing automatic writes to them.** The assistant, a rule and a flow are refused by the same statement. A member can.
  A flow that was running or waiting ends (`ended`, outcome `blocked`), and none starts.
- **Other words are dropped too:** a name, an email address and attributes given in the widget, a rating with its
  comment, and the page they are on.
- **Any member may,** as any may resolve a conversation, since it can be undone. `contact.blocked` and
  `contact.unblocked` in the audit log say who did it, in the same batch.
- **Merging** ([ADR-0037](0037-merging-contacts.md)) two contacts keeps the block if either had it.

## Consequences

- On a website, a person is their browser. Someone who clears it, or uses another, comes back as a new contact. The
  limits per address still hold them. On the other channels a person is their account, number or address.
- Erasing a contact, or its removal by retention, removes the block with it.
- What was dropped cannot be read by anyone, so a block made by mistake loses messages.
- While they type in an open chat, the team may still see that they do.
- An export says that they were blocked only when it includes the team's notes. Someone who asks for their data can be
  given either.
