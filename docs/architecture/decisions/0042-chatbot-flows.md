# ADR-0042: Chatbot flows

**Status:** Accepted, 2026-12-18, by the owner, with the recommended answer to each [open question](#open-questions):
an outline editor with **Try it**; a **Flows** tab on the Automations page; a flow goes first and the AI assistant
answers only after a hand-over to it; an unanswered question ends the flow after 30 minutes and the conversation stays
with the team; flows on every OpenChat Cloud plan.

## Context

The comparison with Tidio (2026-12-18) found that OpenChat's [automation rules](0040-automation-rules.md) match the
back-office half of what Tidio does with its **Flows** (routing, tagging, reminders, short automatic answers) and add
things Tidio lacks (time triggers on every channel, [response-time targets](0041-response-time-targets.md), a record
of what each rule did). The half OpenChat lacks is the visitor-facing chatbot: a conversation of several steps, with
buttons the visitor taps, questions whose answers are checked and kept, and branches on those answers. Tidio sells
this first: "Sales, Support or Track my order?", "Leave your email and we will get back to you", "Need help choosing
a size?".

The owner asked for flows, built so that they fit what OpenChat already has rather than beside it. What there is:

- **Automation rules** (ADR-0040): When / If / Then, one step, run once per event, in a list. Triggers: a conversation
  starts, the customer writes, it goes quiet, the customer has not answered, a response-time target is missed.
  Conditions and actions are closed schemas, and the engine's writes are guarded and safe to repeat. No rule starts
  another. A rule's message to the customer is a `system` message marked as the rule's, at most 3 in 24 hours.
- **Greetings** ([ADR-0032](0032-greetings-and-visitors-on-the-site.md)): a website's messages shown in the widget by page path
  and seconds on the page, to visitors with no open conversation. Nothing is stored until the visitor answers; then the
  greeting becomes the conversation's first message.
- **The AI assistant** ([ADR-0022](0022-ai-assistant.md)): answers first when on, and hands over to the team.
  Automation rules and response-time clocks wait while it may answer.
- **Opening hours, teams, saved replies, contacts with attributes, the widget's optional email.**
- **The widget** is small (about 2 KB to load; the chat bundle when idle), and can render only text and files.

Two separate engines, one for rules and one for flows, would give supervisors two places that each half-do the same
thing, and two sets of conditions and actions to learn. This record makes flows a second kind of automation, sharing
the rules' vocabulary and engine.

## Decision

### One Automations page, two kinds

The **Automations** page gains tabs: **Rules**, as now, and **Flows**.

- A **rule** works behind the scenes: one step, when something happens.
- A **flow** talks with the customer: several steps, waiting for their answers.

They share everything they can:

| Shared | How |
|---|---|
| Conditions | A flow's **Check** step uses the rules' conditions (website, channel, language, team, status, tag, opening hours, attribute, words), plus the customer's answers in this flow |
| Actions | A flow's **Do** step uses the rules' actions (team, assign, assign automatically, tag, note, status), with the same guarded writes |
| Starting | A rule's new action **Start a flow** is how a flow starts inside a conversation, on any rule trigger: "When a conversation starts, if outside opening hours, start *Leave your details*" |
| Record | A conversation's **Done by automation** (today **Done by rules**) lists what rules and flows did; each flow has **Runs**, as each rule does |
| Safety | No chains: nothing a flow does starts a rule, except that a flow's **Hand over** lets the conversation continue as any other would |

So a flow has no triggers of its own inside a conversation: rules decide *when*, flows decide *what to say*. The only
flow entry points that are not rules are the two before a conversation exists (below), because rules act only on
conversations.

### Steps

A flow is a list of steps; a question's answers each lead to their own steps, nested under it.

| Step | What it does |
|---|---|
| **Message** | Sends text, or a saved reply's words |
| **Question** | Sends text with 2 to 10 buttons. Each button has its own steps. **Anything else** (the customer types instead) has its own steps too; with none, the question is asked once more, then the flow hands over |
| **Ask for details** | Asks for an email, phone number, name, or a contact attribute, checks the answer (an email must look like one), asks again once if it does not, and saves it to the contact. An email asked this way may also ask for consent to follow-up email, with the widget's existing words |
| **Check** | Goes one way if conditions hold, another if not |
| **Do** | One to five rule actions |
| **Hand over** | Ends the flow: **to the team** (the conversation goes on in the inbox, and response-time clocks start), **to the AI assistant** (if it is on for the website), or **resolve** |

A flow that reaches the end of a branch with no **Hand over** hands over to the team. At most 50 steps a flow, nested
at most 6 deep, and 50 flows a workspace. A flow has no loops: a step cannot lead back to an earlier one.

### Running

- **One flow at a time** in a conversation. **Start a flow** while one runs records `flow_running` on the rule's run.
- **The flow goes first.** While a flow runs, the AI assistant does not answer, rules for the customer's messages do
  not run on its answers, and response-time clocks wait, as they wait for the assistant now. **Hand over** lets each
  take its turn again.
- **A member who writes takes over**: the flow ends, as the assistant stops when a member steps in.
- **An unanswered question** ends the flow after a time (see [open question 4](#open-questions)).
- **Answers are messages.** A tap sends the button's words as the customer's message, marked with the flow, the step
  and the choice, so the transcript reads naturally in the inbox, the apps, email and webhooks. The flow's own
  messages are `system` messages marked as the flow's, as rules' messages are. They do not count towards the rules'
  3 messages in 24 hours; a flow is limited by its steps instead.
- **Editing a flow does not change runs under way.** Each save is a new version; a run finishes on the version it
  started with.

### Before the conversation: greetings and the welcome

Two entry points start a flow in the widget before anything is stored, keeping ADR-0032's promise:

- **A greeting can start a flow.** Its message is the flow's first step, shown with the first question's buttons, by
  the greeting's page and delay. Nothing is stored until the visitor taps or writes; then the conversation starts with
  the greeting, the answer, and the flow running. This is Tidio's "visitor on the pricing page for 20 seconds".
- **A website's welcome flow** starts when a visitor with no open conversation opens the chat: "Hi! What can we help
  with?" with buttons, instead of an empty chat. Also stored only on the first tap or message.

The widget gets the first step with the greetings, in the bootstrap it already loads, so nothing more is fetched before
the visitor chooses.

### Channels

Step 1 is the website widget, whose buttons are chips under the message. Other channels follow (step 3), each with
what it offers: WhatsApp reply buttons (up to 3) or a list (up to 10), inside its 24 hours; Messenger and Instagram
quick replies; Telegram buttons under the message; email, numbered choices the customer can answer by number. Until a
channel has its step, **Start a flow** there records `channel_unsupported` and does nothing.

### The editor

An outline: each step a row, a question's buttons indented under it with their own steps, each row collapsible, moved
with ↑ and ↓ (see [open question 1](#open-questions)). Beside it, **Try it**: the flow as a visitor sees it, in a
widget-shaped panel, without writing anything, as the AI assistant's test panel works. Ready-made flows open the editor
filled in, as ready-made rules do: **Welcome with choices** (Sales, Support, Something else), **Leave your details
outside opening hours**, **Help choosing on the pricing page**.

### Data

- `flows` (name, switch, the version in use), `flow_versions` (the steps as validated JSON, who saved it, when;
  never changed after saving), `flow_runs` (the conversation, the flow and its version, the step it waits at, its
  state: `waiting`, `handed_over`, `ended`, `taken_over`, `timed_out`, `failed`; when it started and when it times
  out). A partial unique index allows one waiting run per conversation, and `flow_runs_timeout_idx` serves the minute's
  sweep.
- An answer moves the run from the step it waits at to the next with compare-and-set on the step, so an answer sent
  twice, or two answers at once, move it once (AGENTS.md rules 2 and 7). Each step's writes use the rules' guarded
  repository functions.
- Messages keep the flow in `metadata_json`: `flow` on the flow's own, `flowAnswer` on the customer's answers.
- Expand only: new tables and nullable columns.

### API, webhooks, apps

- `…/flows` (list, create, change, delete, reorder, publish), `…/flows/{id}/runs`. Conversations gain `flow`: the
  running flow's name and state, or null. API keys read flows but do not change them.
- The widget's bootstrap carries the greetings' and welcome flow's first steps; the widget sends an answer as a message
  with its choice. Older widgets show a flow's messages as text and the customer answers by typing, which goes to
  **Anything else**.
- Webhooks: `message.created` already carries the messages; no new event in step 1.
- The phone apps show a flow's messages and answers as text, labelled as the flow's, from what they already render. No
  new app build is needed for step 1.

## Steps

1. **Flows in a conversation.** Migration, the Flows tab with the outline editor and **Try it**, the steps, **Start a
   flow** for rules, buttons in the widget, runs and **Done by automation**, the assistant, rules and clocks waiting
   while a flow runs, time-outs.
2. **Before the conversation.** Greetings that start a flow, the welcome flow, ready-made flows, and per-flow analytics:
   how many started, reached each step, chose each button, and were handed over or left.
3. **Other channels and the apps.** WhatsApp, Messenger, Instagram and Telegram buttons, email numbered choices, the
   apps' labels for answers, and the `flow.completed` webhook if wanted.

### Step 1 as built

Built in the change that accepted this ADR. Where it differs from the design above, or settles what it left open:

- **Branches rejoin.** A question's or check's branches are steps under it; when a branch ends, the flow carries on with
  the step after the question or check. A flow that runs out of steps hands over to the team. A **Hand over** step ends
  the flow, so nothing may follow it in its branch.
- **Saving publishes.** There is no draft: each save of the steps is a new, unchangeable version, and a run keeps the
  version it started with. **Try it** in the editor runs the unsaved steps in the browser, sending nothing.
- **Runs** are `running` (moving through steps that need no answer), `waiting` (for an answer), then one of
  `handed_over`, `ended` (resolved), `taken_over`, `timed_out` or `failed`. A run stalled in `running` for 2 minutes, as
  when its Worker stopped, is carried on by the sweep. One conversation starts at most 5 flows in 24 hours.
- **No `flow` field on conversations yet.** Members see the flow's messages, labelled with its name, and its actions
  under **Done by rules**, as a rule's; the conversation's REST read does not say a flow is running.
- **Ask for details** checks the answer's shape and asks once more, then saves it to the contact. An email address
  given in a flow does not ask for email consent, and clears consent when it replaces a different address. A page's
  `setAttributes` may later overwrite an attribute the flow saved.
- **Question limits:** 2 to 10 buttons of up to 40 characters; a flow has up to 50 steps, 6 deep; a workspace has up to
  50 flows. API keys read flows and runs, and are refused writes.

1. **The editor.** Recommended: an outline with collapsible branches and **Try it**, built from the dashboard's own
   parts, accessible by keyboard and usable on a small screen. The alternative, a drag-and-drop canvas of boxes and
   arrows like Tidio's, looks more familiar to Tidio users but needs a diagram library (a stack addition, by its own
   ADR) and is harder to use by keyboard. A read-only drawing of the outline could be added later.
2. **Where flows live.** Recommended: a **Flows** tab on the Automations page, beside **Rules**. The alternative is a
   page of its own in the sidebar.
3. **Flows and the AI assistant.** Recommended: a flow goes first, and the assistant answers only after a **Hand over
   to the AI assistant**, or when no flow runs. The alternative, the assistant first, would let it answer typed
   questions in the middle of a flow, but the two would talk over each other.
4. **An unanswered question.** Recommended: after 30 minutes the flow ends as `timed_out`, and the conversation stays
   with the team as any other, its clocks starting then. Alternatives: a time chosen per question, or ending without
   handing over.
5. **OpenChat Cloud plans.** Recommended: flows on every plan, as rules are. The alternative is a limit on the free
   plan, such as 3 flows.

### Step 2 as built

- **Openings.** A greeting's `flowId` and a website's `welcomeFlowId` name a flow; the bootstrap carries each one's
  opening, its leading messages and first question, and the server stores the opening, from the flow as it is, in the
  batch with the visitor's first message. An opening with no question starts the run at the step after its messages.
  Only supervisors choose them, on the Websites page.
- **Numbers** come from a new table, `flow_run_steps` (migration 0065), written as runs reach steps, and a new route,
  `getFlowStats` (API minor 38): runs started in 7, 30 or 90 days, how they ended, and each step's reach and buttons.
- **Ready-made flows**: Welcome with choices, Leave your details outside opening hours, and Help choosing a plan.
- **Not done:** asking for follow-up consent with an email address, and the conversation's `flow` field.

### Step 3 as built

- **Channels.** A flow runs in WhatsApp, Messenger, Instagram, Telegram and email conversations. Its messages are sent
  by each channel's send job as a reply is; the job reads the question's choices from the message and shows them as
  WhatsApp reply buttons (up to 3, titles up to 20 characters) or a list (up to 10, rows up to 24), Messenger and
  Instagram quick replies (titles up to 20), a one-time Telegram keyboard, or numbered lines, with how to answer in
  the customer's language, when none fits and on email.
- **Answers** are the customer's words, matched as typed answers are; channels' reply IDs are not read. On email the
  first line counts too, and a question waits 24 hours instead of 30 minutes. From 1.19.3, only an email proven to be
  the customer's answers, and an email address asked for does not replace the one their emails come from.
- **Windows.** **Start a flow** is refused when the channel would refuse the flow's message, as **Send a message** is.
- **Not done:** the phone apps' labels for answers, which need an app build, and a `flow.completed` webhook.

## Consequences

- One vocabulary of conditions and actions for both kinds; a supervisor who knows rules can read a flow.
- Rules gain a reason to exist for flows (**Start a flow**), and flows need no trigger system of their own inside a
  conversation.
- Greetings become the way to start a conversation from a page, with or without a flow, and still store nothing until
  the visitor answers.
- The widget's chat bundle grows by the buttons and the answer handling; the 2 KB loader does not.
- A conversation now has three things that may answer before a person: a flow, then the assistant, then the team. The
  order is fixed, and each hands over explicitly.
- Collected details are contact details OpenChat already stores and describes; OpenChat Cloud's privacy notice should
  be checked for "details you give in a chat flow" before step 1 is on for Cloud.
