# ADR-0041: Response-time targets

**Status:** Accepted, 2026-12-18, by the owner, with the recommended answer to each [open question](#open-questions):
clocks count in the website's opening hours when it has them, and all hours when it does not; no push of its own when
a target is missed; supervisors and above edit targets; targets on every Cloud plan.

## Context

A team that promises "we answer within an hour" has no way to see, in OpenChat, which conversations are about to break
that promise. Analytics shows the median time to a first reply over a period ([analytics](../../guide/admin.md)), after
the fact. The inbox sorts by last message, and nothing marks a conversation whose customer has waited too long.

Chatwoot (SLA policies), Intercom (SLAs), Zendesk and Help Scout all let a business set reply and resolution targets,
show what is due, and act when a target is missed. The compare pages on openchat.run list SLA policies as something
OpenChat lacks.

What exists to build on:

- `conversations` keeps `last_visitor_message_at`, `last_agent_message_at` and `last_message_at`, and the status.
- A website has [opening hours](../../guide/admin.md) (a time zone and one period per weekday); every conversation has
  a website, whatever its channel.
- [Teams](0031-teams-and-automatic-assignment.md) and [automation rules](0040-automation-rules.md), whose time triggers
  are swept by cron through `next_automation_at`.
- [Webhooks](0033-webhooks-and-api-keys.md), with a closed list of events.

## Decision

### Targets

A workspace has a list of **response-time targets**, at most 20, edited by supervisors and above. Each has a name, an
on/off switch, conditions on which conversations it covers, and up to three times:

- **First reply**: from the customer's first message to the team's first public reply.
- **Next reply**: from a customer's message that follows a team reply, to the team's next public reply.
- **Resolution**: from the start of the conversation to its being resolved. Time spent **pending** does not count.

Each time is from 1 minute to 30 days. A target may set any one, two or all three.

**Conditions**, all of which must hold: website, channel, team, priority. With none, a target covers every
conversation.

**Which target applies.** The first target in the list, top to bottom, whose conditions hold. It is chosen when the
conversation starts, and chosen again when its team, priority or website changes; a clock already running keeps
running from when it started, against the new target's time. A conversation with no matching target has no clock.

**What counts as a reply.** A public message from a member. A note does not count, nor a greeting, nor a rule's
message, nor the AI assistant's answer: a customer the assistant is answering is waiting for no one, so the reply
clocks are paused while the assistant is answering and start when it hands over. Email replies, and replies from the
phone apps and Slack, count as a member's.

**The clock.** Times count only inside the website's **opening hours** when it has them, and all hours when it does not
(see [open question 1](#open-questions)). A target of 1 hour, for a message at 16:30 on a website open 09:00 to 17:00,
is due at 09:30 the next open day.

### Missed and met

Each running clock has a **due time**. A clock is **met** when the reply or resolution comes before it, **missed** when
the due time passes first. A missed clock stays missed: a late reply stops the clock but does not unmiss it. Each
clock's outcome is recorded once, with the target, the kind (first reply, next reply, resolution), the due time and
when it ended, in a new `sla_events` table.

A resolved conversation that is reopened by the customer starts a next-reply clock, and its resolution clock starts
again from the reopening.

### Where it shows

- **Inbox.** A conversation with a running clock shows **Reply due in 12 min** or **Overdue by 20 min** (or
  **Resolve due …**), in amber in the last 25 % of the time and red when missed. The inbox gains a sort, **Due
  soonest**, and a filter, **Overdue**.
- **Conversation.** The header shows the target and each clock; the timeline gains "First reply target missed" and
  "met" lines.
- **Analytics.** For the period: how many clocks of each kind were met and missed, as a percentage, by target and by
  team.
- **Targets page.** On the **Teams** page, a new **Targets** tab, beside routing rules: the list, an editor in plain
  sentences ("For conversations *in team Billing*, first reply within *1 hour*, next reply within *4 hours*, resolve
  within *2 days*"), and ↑ ↓ to order.

### Acting on a miss

- **Automation rules** gain a trigger: **a response-time target is missed**, with the kind as a condition, and an
  optional **warning** time before the miss ("15 minutes before the first reply is due"). Rules can then reassign,
  raise the priority, tag or add a note. This uses the same engine and limits as [ADR-0040](0040-automation-rules.md):
  once per clock, no chains.
- **Webhooks** gain the event `conversation.target_missed`, with the conversation, target and kind, no message
  content.
- **Push.** See [open question 2](#open-questions).

### Data and jobs

- New tables `sla_policies` (conditions and times as validated JSON, position, switch) and `sla_events`.
- New columns on `conversations`: `sla_policy_id`, and for each clock its start, its paused time and its due time;
  `next_sla_at`, the earliest due or warning time, with an index, swept by the cron every minute as
  `next_automation_at` is. Expand only: no column is dropped or rebuilt.
- Due times are worked out in the Worker after each message, status change or assistant hand-over, written in the same
  `batch()` as the change, guarded by `last_mutation_id` (rule 2 of AGENTS.md). Opening hours are read from the
  website when the due time is worked out; changing a website's hours moves clocks from their next recalculation, not
  at once.
- The sweep marks missed clocks, writes `sla_events`, and queues the automation and webhook jobs, each idempotent on
  the clock (rule 7).

### API

`GET/POST /api/v1/workspaces/{id}/sla-policies`, `PATCH/DELETE …/{policyId}`, `PUT …/order`. Conversations gain
`responseTargets`: the target's ID and name and each running clock's kind, due time and state. `GET …/conversations`
accepts `sort=due` and `overdue=true`. API keys read, but do not change, targets.

## Steps

1. **Targets and the clock.** Migration, the targets API and Targets tab, due times for first and next reply and
   resolution with opening hours, the inbox marks, sort and filter, the conversation header and timeline.
2. **Acting and measuring.** The automation trigger with its warning, the webhook event, and the Analytics figures.
3. **Apps and docs.** The phone apps show the due marks and **Due soonest** (in the next store build); the guide and
   known issues.

### Step 3 as built

The phone apps (in the private repository, [ADR-0019](0019-app-and-relay-leave-open-source.md)) show on each row the
clock due soonest, as "Due in 12 min" or "Overdue by 20 min", outlined in amber in the last quarter of its time and red
once missed, counting down every half minute. **Due soonest** and **Overdue** are chips beside the assignee filters,
shown once a conversation in the list has a clock and only on an installation at API minor 35 or later. Those two lists
are read again each minute rather than kept by live events, which order by the newest message. The apps do not show
the target's name or each clock in the conversation, and do not edit targets. No API change.

## Open questions

1. **Which hours count.** The website's opening hours when it has them, and all hours when it does not
   (recommended), or always all hours. Counting all hours is simpler, but makes a night or a weekend miss every target
   for a business that is closed then.
2. **Push when a target is missed.** No push of its own (recommended): the inbox, automation rules and webhooks show
   and act on it, and the relay protocol stays as it is ([ADR-0017](0017-encrypted-notifications.md): notification
   kinds are closed, and a new one needs a relay release and an app build). Or push the assignee, or the team when no
   one has it, at the miss.
3. **Who edits.** Supervisors and above (recommended), as routing and automation rules, or admins only.
4. **Cloud plans.** Targets on every plan (recommended), as automation rules, or on Business only.

## Consequences

- Two new tables, new columns and a new cron work-list; the data model and background jobs documents gain sections.
- Every message and status change does a little more work to update due times; no extra query, as the target and the
  website's hours are read with the conversation.
- Times kept are timestamps already implied by the messages, so no new personal data, and no change to the privacy
  notice or the DPA.
- Business hours per team, holidays, and targets that differ by day are left out; a later ADR can add them.
- The assistant's answers do not count as replies, so a workspace that wants them to must wait for a later change.
