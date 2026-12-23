# ADR-0046: Phone notifications for mentions

**Status:** Accepted, 2026-12-23. The owner chose on 2026-12-22 that phones follow the dashboard in announcing mentions.
It completes [ADR-0044](0044-mentions-in-internal-notes.md), whose consequences said that push was unchanged for now.

## Decision

The push fan-out sends `mention` to everyone in the note's `mentions.notified`.

- **The relay does not change.** `mention` has been in its protocol from the start, and every released app has a phrase
  for it in case it cannot decrypt. So the apps already installed announce mentions as soon as the server is updated.
- **It says who and what:** the writer's name and "Mentioned you:" with the start of the note, encrypted to the phone as
  every notification is ([ADR-0017](0017-encrypted-notifications.md)).
- **One push for a note.** Whoever is mentioned and also has the conversation gets the mention only. If they turned
  mentions off, they get the note as a new message, as before.
- **In spam too,** where nothing else is announced: a colleague asked for them by name.
- **It can be turned off** for each workspace with the preference `mention`, which has existed as long as the others. It
  is on for everyone who has not turned it off.

## Consequences

- An app without the Mentions switch, which comes with the next version, cannot turn them off.
- A mention of someone who was suspended since the note was written sends them nothing.
