# ADR-0043: Help with writing replies

**Status:** Accepted, 2026-12-22, by the owner, from a clickable mockup: AI already set up for the assistant is used,
it counts towards the workspace's daily limit, the button is hidden where there is no AI, and it only ever suggests.

## Context

Members write replies by hand or from saved replies. Other inboxes offer to correct or reword a draft. OpenChat already
runs text models on Workers AI for the assistant ([ADR-0022](0022-ai-assistant.md)) and for translating replies
([ADR-0024](0024-automatic-translation.md)), with a daily limit per workspace.

## Decision

`POST /workspaces/{id}/rewrite` takes a draft of up to 4,000 characters and one of four styles: correct spelling and
grammar, shorter, friendlier, more formal. It returns other words for it.

- **It suggests.** The dashboard shows the suggestion beside the draft, with **Use this** and **Keep mine**. Nothing is
  sent to the visitor by it, and the draft does not change until the member says so.
- **Nothing is kept.** The draft and the suggestion are not stored or logged. The model sees the draft and nothing else:
  not the conversation, the contact, or the workspace's sources.
- **The styles are fixed.** No free-form instruction, so this is not a general chatbot paid for by the installation, and
  the prompt can say plainly what to keep: facts, names, numbers, links and the language of the draft.
- **One answer each.** A suggestion is counted against the assistant's daily limit before the model is called, in the
  same `assistant_usage` row. A busy team can therefore use up answers the assistant would have given visitors, who
  are then handed to the team, as at any time the limit is reached.
- **Where it shows.** Only with Workers AI. `available` in the translation settings, which every member can read, says so.

## Consequences

- The person writing stays responsible for what is sent, and the dashboard says that AI can make mistakes.
- The phone app has no button for it yet.
- A model may still change a fact while rewording. The suggestion is shown before it is used for that reason.
