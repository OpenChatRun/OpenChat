# ADR-0031: Teams, routing rules and automatic assignment

**Status:** Accepted, 2026-12-09, by the owner, with the defaults it names: teams do not hide conversations, a
supervisor manages teams, automatic assignment is off until a team turns it on, it picks the available member with
the fewest open conversations, a member can take at most 10 open conversations from it, and conversations that
waited while nobody was available are shared out when someone becomes available.

## Context

A comparison with Tidio and Chatwoot (2026-12-08) found routing the largest gap. Both let a business put people in
teams, send each conversation to the right team, and hand it to one person without anyone choosing. The README's
roadmap already lists it: "teams, and rules that assign new conversations automatically, such as by website,
language or turn".

What OpenChat has today:

- A workspace's members have a role (`owner`, `admin`, `supervisor`, `agent`) and an **Away** switch
  (`workspace_members.away`).
- A conversation has one `assigned_member_id` or none. An agent can take an unassigned conversation and give up their
  own; a supervisor and above can assign anyone ([`canAssignConversation`](../../../packages/auth/src/rbac.ts)).
  The inbox filters by assignee: mine, unassigned, anyone.
- A push for a new message goes to the assignee only, or to everyone when there is none
  ([fanout](../../../services/api/src/push/fanout.ts)). A team of ten is woken ten times by every new chat.
- Conversations are created in four places, the widget, WhatsApp, Messenger and Instagram, and email, each writing a
  `conversation.created` event in the same batch.
- The workspace's `WorkspaceHub` Durable Object knows which members have a socket open now, and the widget already
  counts members who are connected and not away to say whether anyone is there.
- The AI assistant may answer first. Until it hands over (`assistant_state = 'handed_over'`), nobody needs to be
  assigned.

## Decision

### Teams

A **team** is a named group of a workspace's members, such as "Sales" or "Support (Spanish)". A member can be in
any number of teams, and a workspace can have up to 50 teams.

- Supervisors, admins and owners create, rename and delete teams and choose their members, on a new **Teams** tab of
  the workspace's settings. Agents see the teams and who is in them.
- A conversation has **one team or none**, in a new `conversations.team_id`. Anyone who can assign the conversation
  can change its team, and the change shows in the conversation as assignment does.
- **Teams do not hide conversations.** Every member still sees every conversation of the workspace, as today. The
  inbox gains a **Team** filter, and **My teams** next to Mine and Unassigned. Hiding conversations from members
  outside a team is a separate decision, since it changes search, contacts and analytics too.
- Deleting a team leaves its conversations with no team. It does not change who they are assigned to.

### Routing rules

A workspace has an ordered list of **routing rules**, at most 50. Each says "when a conversation starts and it
matches, put it in this team". A rule matches on any of:

- the **website**,
- the **channel** (web, WhatsApp, Messenger, Instagram, email),
- the visitor's **language**, from `conversations.visitor_language` (ADR-0024), when it is known at the start.

A rule with no condition matches everything, so it can be the last, a default team. The first rule that matches
wins. With no match, the conversation has no team, as today. Rules apply once, when the conversation starts. They
are not applied again when it reopens, or when the visitor's language becomes known later.

Supervisors and above edit the rules, on the same Teams tab.

### Automatic assignment

Each team has an **Assign automatically** switch, off when the team is made. When it is on, a conversation of that
team that needs a person and has none is given to one of the team's members:

- **When it needs a person:** when it starts, unless the assistant is answering it, and when the assistant hands it
  over. A conversation that already has an assignee is never reassigned, including when it reopens.
- **Who can get it:** members of the team who are active, not **Away**, and **connected**: the dashboard or the app
  is open, so `WorkspaceHub` has a socket for them. A member who only has the app in their pocket is not connected,
  and gets the push for an unassigned conversation as today.
- **Which one:** the one with the fewest open and pending conversations assigned to them. On a tie, the one who was
  given a conversation least recently, so a quiet team takes turns.
- **A limit:** at most **10** open and pending conversations per member, which a supervisor can change per team
  (1 to 100). A member at the limit is skipped.
- **When nobody can get it:** it stays unassigned in the team, and everyone is pushed as today. When a member of the
  team becomes available (connects, or turns Away off), the waiting conversations of their teams are shared out,
  oldest first, until each available member reaches the limit.

The choice runs in the workspace's `WorkspaceHub`, which already knows who is connected and handles one request at a
time, so two conversations arriving together do not both go to the member who had the fewest. It writes
`assigned_member_id` only where it is still empty, so a person who took the conversation by hand in the meantime
wins.

The assignment is recorded as an assignment by **OpenChat**, not by a member, in the conversation's history and the
audit log, and the assignee gets the `conversation_assigned` push.

**The new-conversation push waits for the choice.** For a conversation in a team with automatic assignment, the
`new_conversation` push is sent after the choice: to the assignee if there is one, to everyone otherwise. Otherwise
the whole team would be woken a moment before one of them is picked.

### API and data

- Migration: `teams` (id, workspace, name, auto-assign switch, limit), `team_members`, `routing_rules` (position,
  website, channel, language, team), `conversations.team_id`, and `workspace_members.last_auto_assigned_at`. Indexes
  for the conversation list by team, and for counting a member's open conversations.
- Routes under `/api/v1/workspaces/{id}/teams` and `/routing-rules`. Conversations carry `teamId`, the list accepts
  `team` (an id, or `mine` for the member's teams) and a conversation update accepts `teamId`.
- API minor 16. Older apps ignore `teamId` and keep working.
- Analytics gains a team filter, counting conversations by the team they have now.
- Deleting a member removes them from their teams. Exports of a workspace include its teams and rules.

### What it does not do

- No skills, priorities or weights between members, no assignment by load across teams, and no reassigning a
  conversation whose assignee goes away. Chatwoot's paid plan has some of these, and they can come later.
- No routing on what the visitor wrote, the page they are on, or their attributes. A later rule type could add them.
- No response-time targets (SLA). That is its own decision, and would build on teams.

### Steps

1. **Teams.** The tables, the Teams tab, a conversation's team set by hand, the Team and My teams filters in the
   dashboard. Real-Cloudflare check of the migration. *Built 2026-12-09*: migration 0048, API minor 16. A suspended
   member may stay in a team; only a removed one may not.
2. **Routing rules.** The rule list and its editor, applied in the four places a conversation starts. *Built
   2026-12-09*: migration 0049, API minor 17. The list is read and replaced whole. The rule is applied in the batch
   that creates the conversation, guarded by the `conversation.created` outbox row that batch wrote, so a retry or a
   later message never routes it again.
3. **Automatic assignment.** The switch and limit, the choice in `WorkspaceHub`, sharing out waiting conversations,
   the delayed new-conversation push, the history and audit entries, analytics by team. Tested on real Cloudflare with
   two members connected and one away. *Built 2026-12-09*: migration 0050, API minor 18. Two changes from the
   wording above. `WorkspaceHub` says who is connected, and the choice and the write are one D1 statement, which D1
   runs one at a time with every other write; that gives the same guarantee without the hub holding business state.
   And the audit log records turning automatic assignment on or off and changing the limit, not each assignment,
   which is in the conversation's history, as assignments by members are.
4. **Cloud and the apps.** Cloud updated with the migration, the conversation's team shown in the phone apps and a
   team filter there; a new store build only if the owner asks. *Built 2026-12-09*: Cloud took each step's migration
   as it merged (0048 to 0050). The app has a My teams chip, the team in a conversation's header, and Team… in its
   menu, from API minor 16; it does not edit teams or rules, or filter by other teams. No store build was made.

## Consequences

- A business with several people can send each chat to the right people and stop waking everyone for every chat.
- Fewer pushes: once assignment is on, one person is notified instead of the whole team.
- "Connected" depends on an open dashboard or app. A member who closes the tab without turning on Away stops getting
  new conversations, which is wanted; a member who leaves a tab open and walks away keeps getting them until they set
  Away. The guide must say so.
- The member with the fewest conversations gets the next one, so a member who resolves quickly gets more. That is
  usually wanted, and the limit stops anyone being flooded.
- One more thing a supervisor sets up. With no teams and no rules, OpenChat behaves exactly as it does today.
