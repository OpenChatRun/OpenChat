# ADR-0044: Mentions in internal notes

**Status:** Accepted, 2026-12-22, by the owner, from a clickable mockup: mentions start in the dashboard, and phone
notifications for them come with the next version of the app.

## Context

An internal note reaches only the person who has the conversation. To ask anyone else, a member had to assign it to them
or write to them somewhere else.

## Decision

A note can name members and teams: `sendMessage` takes `mentions`, with member IDs and team IDs, on an internal note only.

- **The server decides who is told.** It keeps the active members among those named, and the active members of the named
  teams, without the writer. An ID that is not of the workspace is left out, not refused: a colleague may have left
  while the note was written.
- **It is stored on the note**, in `metadata_json.mentions`: `memberIds`, `teamIds`, and `notified`, everyone told. A team
  is resolved when the note is written, so joining it later tells nobody of old notes. There is no migration.
- **The words stay words.** The note's text holds `@Andy Agent` as typed. The dashboard finds the names in it, the longest
  first, both to fill `mentions` and to mark them. A member renamed since is no longer marked, but was told.
- **It is an alert, not an assignment.** Whoever is named hears the sound and gets the browser's notification, whoever has
  the conversation, and also while the assistant answers or the conversation is spam. Nothing about the conversation changes.
- **Visitors never see it.** Notes are not in a visitor's reads or events, and the visitor's message is copied field by
  field, without `mentions`.

## Consequences

- A member whose dashboard is closed is not alerted later. The note makes the conversation unread for them, as any does.
- The relay protocol and phone push are unchanged until the app's next version.
- Two members with the same name are both told, since the words cannot tell them apart.
