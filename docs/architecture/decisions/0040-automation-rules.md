# ADR-0040: Automation rules

**Status:** Accepted, 2026-12-18, by the owner, with the recommended answer to each [open question](#open-questions):
rules may send messages to customers, with the limits below; routing rules stay on the Teams tab; supervisors and
above edit rules; automation on every Cloud plan, with the 50-rule limit.

## Context

The original brief lists automation rules (REQUIREMENTS.md, "Automation Rules", with an `automation_rules` table of
trigger, conditions and actions). Only one kind exists today: the **follow-up email** rules on a workspace's Email tab
(`trigger_type = 'conversation_inactive'`, one action, send the follow-up email), swept by cron through
`conversations.next_automation_at` and recorded once per quiet period in `automation_runs`. [Routing
rules](0031-teams-and-automatic-assignment.md) put a new conversation in a team by website, channel and language, and
nothing more.

Tidio, Intercom, Crisp and Chatwoot all let a business write its own "when this happens, if this is true, do that"
rules. The cases small teams ask for most:

- Tag a conversation when the customer writes "refund", "invoice" or "cancel", and put it in the Billing team.
- Answer a customer who writes outside opening hours with a set message.
- Remind the customer after a few hours with no answer from them, then resolve the conversation after a few days.
- Add an internal note for the team when a customer with a given attribute (for example `plan = Pro`) starts a chat.

## Decision

### Rules

A workspace has a list of **automation rules**, at most 50, edited by supervisors and above. Each rule has a name, an
on/off switch, one **trigger**, any number of **conditions** (all must hold), and one to five **actions** run in
order. Rules are evaluated in the order of the list; every rule that matches runs, not only the first.

**Triggers**

- **A conversation starts** (after routing has chosen its team).
- **The customer sends a message** (any message after the first, or the first too: a rule says which).
- **The conversation is quiet**: no message from anyone for a set time, from 5 minutes to 30 days.
- **Waiting for the customer**: the last message is the team's, and the customer has not answered for a set time.

The two time triggers use the existing `next_automation_at` sweep, and run once per quiet period, as follow-up emails
do.

**Conditions**

- website, channel, the visitor's language, the team;
- the conversation's status, and whether it is assigned;
- tags it has, or has not;
- the message **contains** any of some words (case-insensitive, whole words), for the message trigger only;
- inside or outside the website's **opening hours**;
- a **contact attribute** equals a value ([`OpenChatConfig.attributes`](../../guide/widget.md#telling-your-team-who-the-visitor-is)).

**Actions**

- put it in a **team**, or **assign** it to a member, or to the team's automatic assignment;
- **add** or **remove** a tag;
- **send a message** to the customer, from a [saved reply](../../guide/inbox.md) or written in the rule, as the
  workspace (sender `system`, shown with the workspace's name); on WhatsApp, Messenger, Instagram and Telegram the
  channel's own rules apply (WhatsApp's 24 hours, a blocked bot), and a refusal is recorded, not retried;
- add an **internal note**;
- set the status: **pending** or **resolved**;
- send the **follow-up email** (today's only action, kept as one of them).

### Safety

- **No chains.** What a rule does never triggers another rule: messages and changes made by rules are marked as from
  automation, and triggers ignore them. This rules out loops.
- **Once per event.** Each run is recorded in `automation_runs` with the rule, the conversation and the event (the
  message's seq, or the quiet period), unique, so a retried job does nothing twice (rule 7 of AGENTS.md).
- **Limits.** At most 3 messages sent by rules to one conversation a day. A rule that sends messages cannot use the
  "customer sends a message" trigger without a "contains" condition or an opening-hours condition, so a rule cannot
  answer every message.
- **Recorded.** A conversation's timeline says which rule did what ("Rule *Refunds* added the tag *billing*"). The
  rule's page shows its last 50 runs, with any refusal.
- Rules run in the background (`automation.run` jobs on the jobs queue, after commit), never inside the request that
  wrote the message.

### Where

A new **Automations** item in the sidebar, for supervisors, with the list, an editor in plain sentences ("When *a
customer sends a message*, if *it contains refund, invoice*, then *add tag billing* and *put it in team Billing*"),
and each rule's runs. The follow-up email rules move there from the Email tab, which points to the new page for a
while, as Settings did for webhooks. Routing rules stay on the Teams tab: they decide a conversation's team before
anything else, and are simpler.

### API

`GET/POST /api/v1/workspaces/{id}/automation-rules`, `PATCH/DELETE …/{ruleId}`, `PUT …/order`, and `GET …/{ruleId}/runs`.
API keys can read rules, not change them. Conditions and actions are closed schemas, validated on save; unknown kinds
are refused, so an old dashboard never writes a rule a newer server would misread. The existing follow-up rules are
read as rules of the new shape, with no migration of their data.

## Steps

1. **Rules and the first triggers.** The engine, **conversation starts** and **customer sends a message**, every
   condition, and the actions tag, team, assign, note and status. The Automations page. Migration for the order, the
   per-run event key and the sender mark.
2. **Messages and time.** The **send a message** action with its limits, the two time triggers, and the follow-up
   email rules moved onto the page.
3. **Docs and polish.** The guide, known issues, a few ready-made rules to start from ("Outside opening hours", "Tag
   billing questions", "Resolve after 7 days quiet").

The phone apps need no change: they show the timeline lines and tags as they already do.

**Step 1, as built.** The engine is the `automation.run` job ([background jobs](../background-jobs.md#automation-rules)); the rules API is `/api/v1/workspaces/{id}/automation-rules`, API minor 33, which also added `GET …/conversations/{id}/events` for the timeline. Where it departs from the decision above:

- **Notes are a member's.** `messages` allows an internal note only from a member (`messages_note_sender_ck`), and changing that would rebuild the table. A rule's note is written in the name of the member who last saved the rule (`automation_rules.edited_by_member_id`), with `automation` in its metadata naming the rule, and the dashboard shows it as the rule's. If that member is no longer active, the note is not written, and the run records `no_author`.
- **The sender mark** is metadata, not a column: `system` events carry `automationRuleId` and `ruleName`, outbox rows `automationRuleId`, notes `automation`. No trigger reads them, because only a new conversation and a customer's own message start rules.
- **The per-run event key** needed no migration: `automation_runs.trigger_key` already existed, and is `start` or `message:<seq>`. Migration 0062 adds `automation_rules.position`, `edited_by_member_id` and an index for a rule's runs.
- **"Assign to the team's automatic assignment"** uses ADR-0031's choice, so it needs the team to assign automatically and someone connected and free; otherwise the run records `not_assigned` and the conversation waits as any other would.
- **Rules for a conversation the assistant may answer** record `assistant_answering` and do nothing, as the consequences say.
- **The 50-rule limit** counts only the new rules; follow-up email rules keep their own limit of 10, which before counted every row of the table.

**Step 2, as built.** API minor 34, no migration. `conversation_quiet` and `waiting_for_customer` take `afterMinutes` (5 to 43,200); `send_message` takes `content` or `savedReplyId`; `send_follow_up_email` goes with `conversation_quiet` only; `POST …/follow-up-rules/{id}/move` moves an older rule. The engine is described in [background jobs](../background-jobs.md#automation-rules). Where it departs from the decision above:

- **The sender** is `system`, with no member: `messages_sender_ck` allows it, and greetings (ADR-0032) already write public `system` messages. The widget shows it as from the website, as a greeting, not with the workspace's name; the dashboard shows the rule's name. A rule's messages are sent on every channel as a member's reply is, but are not [reply emails](0029-email-replies.md).
- **A quiet period** is named by the last public message that no rule sent, and timed from the last public message, a rule's included, and from no earlier than when the rule was last saved. So a rule's own message never starts a new period, a rule that waits runs once per period, and a new rule does not fire at once on every old conversation. "No message from anyone" therefore means no message from anyone but a rule. Saving or switching on such a rule schedules the workspace's open and pending conversations (up to 10,000).
- **`waiting_for_customer`** counts a greeting's and a rule's messages as the team's, as well as members' and the assistant's.
- **Time rules do not wait for the AI assistant**: there is no answer coming in a quiet conversation, so `assistant_answering` is only for the event triggers.
- **The follow-up email is for website conversations.** Elsewhere the run records `not_web`, as it does `no_consent` and `email_off`.
- **Older follow-up rules are moved one at a time**, by a supervisor choosing **Move to Automations** on the Email tab, rather than read as rules of the new shape: moving rewrites the row in place, keeping its ID, so its earlier runs still count. Until moved, they run as before, and the follow-up routes are marked deprecated in OpenAPI.
- **The client message ID** of a rule's message is `automation:<rule>:<event>:<index>`, the same for every attempt of a run (a run is unique on rule, conversation and event), rather than the run row's ID, which a repeated job's insert does not return.
- **The daily limit** is 3 messages from rules in a rolling 24 hours, counted in the `INSERT`.

**Step 3, as built.** No API change. The ready-made rules are in the dashboard only (`STARTERS` in `apps/dashboard/src/pages/automations-page.tsx`): each opens the editor filled in, and nothing is saved until Save. Where it departs from the decision above:

- **"Outside opening hours"** starts on **conversation starts**, not on every customer message, so it answers once per conversation and needs no words condition. Like any rule for a new conversation, it is skipped on a website whose AI assistant is on.
- **"Resolve after 7 days quiet"** became **"Resolve after 7 days without an answer"**, on `waiting_for_customer`, so that a conversation whose customer is waiting for the team is never resolved by it.
- **"Tag billing questions"** names a tag, **Billing**, in the dashboard's language; if the workspace has none, Save makes it before saving the rule. Its words are in the dashboard's language too.

## Open questions

1. **Sending messages.** Rules may send messages to customers (recommended, with the limits above), or only change
   things inside OpenChat (tags, team, assignment, notes, status). The second is safer, but loses the
   opening-hours answer and the reminder, two of the four most asked-for cases.
2. **Routing rules.** Keep them on the Teams tab (recommended), or fold them into automation rules as "when a
   conversation starts, put it in a team". Folding removes a page but makes the simple case harder to find.
3. **Who edits.** Supervisors and above (recommended), as routing, or admins only.
4. **Cloud plans.** Automation on every plan with the 50-rule limit (recommended), or a smaller limit, such as 3
   rules, on the free plan.

## Consequences

- One engine replaces the special case for follow-up emails; the follow-up sweep becomes the time trigger.
- A new job type and timeline events; the data model and background jobs documents gain sections.
- Customers can receive messages no person wrote. The privacy guide and Cloud's privacy notice already cover messages
  sent on the business's behalf; the guide says rule messages are the business's, as replies are.
- Rules cannot see what the AI assistant does, and do not run on conversations the assistant is still answering; a
  later ADR can add that.
