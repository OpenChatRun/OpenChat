# ADR-0039: Slack, both ways, and an Integrations page

**Status:** Accepted, 2026-12-17, by the owner, with the recommended answer to each [open question](#open-questions):
one Slack app per installation; a channel per website; thread replies reach the customer and `note:` makes a note;
Slack on every Cloud plan. The owner chose Slack as the next feature, and asked for an Integrations item in the sidebar.

## Context

The README's roadmap lists ready-made integrations, Slack first. Today a workspace can already send new conversations
and messages to Slack through a [webhook](0033-webhooks-and-api-keys.md) and a tool such as Zapier, but only one way,
and only after building it themselves. Small teams live in Slack: they want to see a new chat there, and answer it
without opening the dashboard. Tidio, Intercom, Crisp and Chatwoot all offer this.

Webhooks and API keys sit at the bottom of a member's own Settings page, although they belong to the workspace. A
supervisor looking for "connect OpenChat to something" does not look there.

## Decision

### An Integrations page

A new item in the sidebar, **Integrations**, for every member. It holds:

- **Slack**: connect, choose channels, disconnect (step 2).
- **Webhooks** and **API keys**, moved from Settings unchanged. Settings keeps a line pointing to the new page for a
  while, so nobody thinks they are gone.
- A line for Zapier and Make that links to the [webhooks guide](../../guide/webhooks.md), until those get cards of
  their own.

Agents see only their own API keys there, as in Settings today, since an API key is a member's own. Slack and webhooks
are for supervisors.

### Connecting Slack

Slack needs an app, with a client ID, client secret and signing secret, and one public address for its events. As with
Google sign-in ([ADR-0025](0025-email-codes-and-google-sign-in.md)), **the app belongs to the installation**:

- On **OpenChat Cloud** there is one app, OpenChat's, set up once by the operator.
- On **a self-hosted installation**, the operator creates the app once from a manifest OpenChat gives them (Slack's
  "Create from manifest" fills in every address and permission), then gives `oc deploy` its three values. Without them
  the Slack card says the installation has not set Slack up, and links to the guide.

A supervisor then clicks **Add to Slack**, approves it in Slack, and comes back to choose **a channel for each website**.
Conversations of a website with no channel are not posted. The bot token is sealed with `DATA_ENCRYPTION_KEY`, as the
WhatsApp and Telegram credentials are. One OpenChat workspace connects to one Slack workspace.

Permissions asked: post messages, read the messages of threads the bot started in channels it was added to, list
channels, and read users' email addresses (to know which member wrote). Nothing else: the bot never reads a channel's
other messages.

### What OpenChat posts

- **A new conversation** becomes a message in the website's channel: the customer's name, the channel it came in by
  (website, WhatsApp, email, …), their first message, and **Open in OpenChat**. Buttons: **Assign to me** and
  **Resolve**.
- **Everything after it goes in that message's thread**: the customer's messages, the team's and the AI assistant's
  replies wherever they were written, and changes of assignment and status, each as one short line. Internal notes go
  to the thread too, marked as notes, because the thread is the team's own space.
- **Files** appear as their names with a link to the conversation in the dashboard. They are not uploaded to Slack.

Posting is a background job per conversation, in order, so a burst of messages arrives in Slack in the order it
happened, and retries do not post twice.

### Answering from Slack

A reply in a conversation's thread **is sent to the customer**, as the OpenChat member whose account has the same email
address as the Slack user, on whatever channel the conversation is on (the website widget, WhatsApp, email, …), with
the same rules as a reply from the dashboard (WhatsApp's 24 hours, Telegram's block, and so on). A reply that begins
with `note:` becomes an internal note instead.

A Slack user with no member account in that workspace, or one whose account is disabled, is not let through: the bot
answers only them, in Slack, that they need an OpenChat account with the same email address. A reply that OpenChat
could not send gets a short answer in the thread saying why.

The buttons act as the member who pressed them, with the same rule. Every action from Slack is in the audit log as from
Slack.

### Data

- `slack_connections`: the workspace, Slack's team ID and name, the sealed bot token, who connected it and when.
- `slack_channels`: a website's channel.
- `slack_threads`: a conversation's channel and thread, so later messages find their thread and Slack replies find their
  conversation.
- Slack's event IDs are kept a day, so an event Slack sends twice is acted on once.

Every request from Slack is checked with the signing secret and refused if it is more than five minutes old. Removing
the connection, in OpenChat or by uninstalling the app in Slack, deletes the token and these rows; messages already in
Slack stay there, as Slack's.

### Privacy

With Slack connected, the customer's messages, name and email address are copied into the workspace's own Slack, on the
business's instruction. Slack is then a place the business chose to keep them, like a webhook's receiver, not a
processor OpenChat chose. Erasing a contact in OpenChat cannot erase what is already in Slack; the privacy guide says
so. OpenChat Cloud's privacy notice and DPA will need a line about it, written by the owner.

## Steps

1. **The Integrations page.** Webhooks and API keys move there; Settings points to it. Dashboard only, no server change.
2. **Connect and post.** The installation's Slack app settings in `oc deploy`, Add to Slack, a channel per website,
   new conversations and their threads posted. One way only. Migration for the three tables.
3. **Answer from Slack.** Events from Slack: replies and notes from threads, the two buttons, uninstalling. Docs, the
   manifest, known issues, and the privacy guide.

The phone apps need no change.

**Step 2, as built.** The operator's three values are `--slack-client-id` with `SLACK_CLIENT_SECRET` and
`SLACK_SIGNING_SECRET` from the environment, as Google's secret is, and `pnpm oc slack-manifest` prints the app, so the
manifest arrived with step 2 rather than step 3. Add to Slack's state is used once and must match a cookie in the
browser that started it. Public channels only: OpenChat joins the one chosen. Posting is the `slack.sync` job, which
holds a lease per conversation and keeps how far it got, so messages arrive in order and once. Assignment and status
changes are not posted yet, and the conversation's message has no buttons until step 3 can act on them. Add to Slack
under way is kept in a fourth table, `slack_oauth_states` ([data model](../data-model.md)); Slack's event IDs come with
step 3.

**Step 3, as built.** Slack's events and button presses come to `/api/v1/slack/events` and `/api/v1/slack/interactions`,
checked with the signing secret and refused after five minutes. The request keeps the event's key in `slack_events`
(migration 0061, a day) and queues a `slack.event` job, which asks Slack for the person's email address and acts as the
member through the dashboard's own code. A reply from Slack is an ordinary message whose client message ID is
`slack:<event_id>`, which also keeps the posting job from posting it back. Assignment and status changes are posted as
lines in the thread, read from `conversation_events`. A reply OpenChat refuses is explained in the thread; someone with no
account, or a press with nothing to do, hears so ephemerally. Files added in Slack are not sent, and Slack's mentions
become `@someone`. Removal, by `app_uninstalled` or `tokens_revoked` for bot tokens, disconnects every workspace
connected to that Slack team, with an audit row by the system. **Open in OpenChat** carries `?workspace=`, so it opens
the conversation's own workspace. The buttons do not change the conversation's message: the line in the thread says
what happened.

## Open questions

1. **Whose app.** One app per installation, set by its operator, with a manifest to make it (recommended), or a Slack
   app per workspace, whose token and signing secret a supervisor pastes in, as with Telegram. The second needs no
   operator, but every Cloud customer would have to create a Slack app themselves.
2. **Channels.** One per website (recommended), one per team, or one for the whole workspace.
3. **Notes.** Thread replies go to the customer and `note:` makes a note (recommended), or the reverse: thread replies
   are notes, and only `reply:` reaches the customer. The second is safer against an answer meant for colleagues
   reaching a customer, but slower for the everyday case.
4. **Cloud plans.** Slack on every plan, the free one included (recommended), or on paid plans only.

## Consequences

- Teams can work a conversation end to end from Slack, and the dashboard stays the place for settings, contacts and
  history.
- The installation takes on a second outside service that can write into conversations. Its requests are signed, and
  a person can only act as the member with the same email address.
- Copies of conversations live in Slack, outside OpenChat's retention and erasure.
- Self-hosters who want Slack create one Slack app, once.
