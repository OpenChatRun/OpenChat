# ADR-0032: Greetings, and visitors on the site now

**Status:** Part 1, greetings, accepted 2026-12-09 by the owner ("part 1 first"), with the defaults it names: up to 10
greetings a website, matched by page path and seconds on the page, shown only to visitors with no open conversation,
nothing stored until the visitor answers. Part 2, visitors on the site, accepted 2026-12-10 by the owner ("process
next"), as written here; OpenChat Cloud keeps it off (`VISITOR_LIST=off`) until its privacy notice and DPA describe it.
Part 3, writing to a visitor, accepted 2026-12-10 by the owner ("go ahead"), as written here. As built: the member's
words go to the tab with a token signed by the installation, which the widget sends back with the visitor's answer, so
nothing is stored before it and the words cannot be forged; a visitor who already has a conversation is answered in it,
so the Visitors page offers **Write** only for the others; a widget too old to show the message is reported as such;
and a member can write to 30 visitors a minute.

## Context

The comparison with Tidio and Chatwoot (2026-12-08) put this next, after teams ([ADR-0031](0031-teams-and-automatic-assignment.md)).
Tidio shows a business who is on its website right now, which page they are reading and for how long, and lets
the team greet them before they write. It also lets a website open a chat by itself: "Need help choosing a size?"
after twenty seconds on a product page. These are the features Tidio sells first, and the reason many small shops use
it.

What OpenChat has today:

- **A page view makes nothing.** Until a visitor writes, the widget loads a bootstrap cached for 30 seconds and the
  chat bundle, and stops there: no session, no visitor row, no contact and no socket. The website guide and
  [widget.md](../widget.md) say so, and the privacy documents of OpenChat Cloud rely on it.
- **A conversation's page.** Once a visitor has a conversation, the widget reports the page they are on, without its
  query or fragment, and the team sees it ([data model](../data-model.md), `VISITOR_PAGE=off` turns it off).
- **Who is online.** A conversation's `ConversationRoom` tells the workspace's `WorkspaceHub` when its visitor
  connects and leaves. The inbox and the apps show when such a visitor is online.
- **Consent mode.** With `data-consent="pending"`, the widget keeps everything in `sessionStorage` until the page calls
  `grantConsent()`.
- **The widget is small.** About 2 KB to load; the chat bundle comes when the page is idle. CI enforces both sizes.

So OpenChat knows nothing about visitors who have not written, on purpose. Both features change that in different
amounts, so this record treats them separately: a greeting needs the server to know nothing more, and a list of
visitors needs it to know about every visitor.

## Decision

### 1. Greetings

Whoever edits a website's settings, an installation admin (on OpenChat Cloud, the organisation's admin), writes its
**greetings** there, as Tidio's "Show a greeting". A greeting
is a short message, up to 300 characters, shown in a bubble above the chat button when its conditions hold:

- **Where:** every page, or pages whose path starts with, or is, a given path (`/products/`, `/pricing`). The path is
  compared without query or fragment, as the visitor's page is.
- **When:** after a number of seconds on the page, 0 to 600, 10 by default.
- **Who:** only visitors with no open conversation. Optionally only when someone is online, using the bootstrap's
  existing availability.
- **How often:** once per visitor for each greeting, until it changes; at most one greeting per page view.

Up to 10 greetings per website. The widget shows the first, in the website's order, that matches the page and can
show: not seen yet, and not "only when online" while nobody is. So specific pages go before "every page". Greetings
are off until someone adds one.

**Nothing leaves the browser until the visitor answers.** The rules come in the bootstrap, which is already cached
for 30 seconds; the widget decides when to show one, and remembers it was shown in the same storage it uses now
(`sessionStorage` while consent is pending). A visitor who ignores it, or closes it, makes no session and no rows,
as today. When the visitor answers, the conversation starts with the greeting as its first message, from the website,
marked **Greeting** for the team, so the team sees what the visitor answered. The greeting's ID is kept on that
message, so analytics can count conversations each greeting started. How often a greeting was **shown** is not
counted, because counting would make every page view write something.

A greeting is written in one language. The widget shows it whatever the visitor's language; a website that needs
several adds a greeting per path for each language section of its site (`/de/`), or leaves it out.

### 2. Visitors on the site now

A website can turn on **Show visitors on the site**, off by default. The dashboard then has a **Visitors** page:
everyone who has the site open now, with the page they are on, how long they have been on the site, how many pages
they have seen, where they came from (the referring site's host only), their country, their browser's language,
whether they are on a phone, and their name and conversation if they have one. It changes live.

How it works:

- **A Durable Object per website, `SiteVisitors`,** holds the list in memory and nowhere else. The widget of a website
  with the switch on opens a hibernating WebSocket to it after 3 seconds on a page, and sends the page on each
  navigation. Each socket's attachment holds that tab's details; a socket that closes takes its row with it. **Nothing
  about a visitor without a conversation is written to D1 or anywhere else,** and the list is gone when the last
  visitor leaves.
- **The country comes from Cloudflare** (`request.cf.country`). The IP address is not kept, even in memory.
- **Tabs, not people.** A visitor who has not written has no identity, so two tabs are two rows unless the browser
  already holds a visitor ID from an earlier conversation, in which case they are grouped and show the contact.
- **Members watch it through the `WorkspaceHub`,** which asks the website's `SiteVisitors` for a snapshot when the page
  opens and forwards changes while anyone has the page open. The object pushes changes only while someone watches.
- **Limits.** The page shows at most 500 visitors per website, most recent first, with the total. The object refuses
  sockets past 5,000 per website: the widget works as now without one. Both are well below the documented 32,768
  hibernated sockets per object.
- **Consent and privacy signals.** In consent mode the widget opens no socket before `grantConsent()`. A browser that
  sends Global Privacy Control (`navigator.globalPrivacyControl`) opens none at all. `VISITOR_PAGE=off` turns this
  off for the whole installation, as it does the page of a conversation.
- **Cost.** Each page view of a website with the switch on adds one WebSocket connection and a message per
  navigation; a hibernated socket costs nothing while it waits. On Workers Paid, a million page views a month adds
  about one to two million Durable Object requests, around $0.15 to $0.30 beyond the included million. This is why
  the switch is off by default.

### 3. Write to a visitor

From the **Visitors** page, a member can **Write to** a visitor who has the site open. The message goes through that
visitor's `SiteVisitors` socket and opens the widget's bubble, like a greeting but from the member, with their name
and picture. As with greetings, nothing is stored until the visitor answers; the conversation then starts with the
member's message, assigned to that member. A visitor who leaves first never sees it, and the member is told the
visitor has gone. Members and supervisors can write; the right is the existing `conversation.reply`.

### What it does not do

- No list of past visitors, no visitor history and no page-view analytics. OpenChat is not a web analytics tool, and a
  history would mean storing what every visitor did.
- No targeting by country, referrer, time on site or number of visits in greetings in this step; only page and time
  on the page. They can come later on the same rules.
- The phone apps do not show the Visitors page or write to visitors, nor do they show greetings, which are a widget
  feature; a conversation started by a greeting appears in the apps like any other.
- No greetings on WhatsApp, Messenger, Instagram or email, where the business may not message first.

### Steps

1. **Greetings.** Settings and validation (`settings.greetings` on a website, no migration), bootstrap, widget bubble
   inside the size budget, the first message marked as a greeting, dashboard editor, analytics count, guide.
2. **Visitors on the site.** `SiteVisitors` Durable Object (a new class, so a Durable Object migration in the Worker's
   configuration), widget socket, hub snapshot and forwarding, the dashboard's Visitors page, the switch, guide,
   checked on real Cloudflare with a few hundred sockets.
3. **Write to a visitor.** Sending through the socket, the bubble, starting the conversation on the answer.
4. **Cloud and the apps.** OpenChat Cloud's privacy notice and DPA describe the visitor list before it is turned on
   for Cloud websites; then the Cloud deploy. For step 1 the apps only need to show an answered greeting on the team's
   side, labelled as one, where older versions show it as if the visitor wrote it; a store build when the owner
   chooses. Another only if the owner wants the Visitors page in the apps later.

## Consequences

- Greetings bring Tidio's most used automation without changing what a page view costs or stores.
- The visitor list is the first feature that processes data about people who have not contacted the business. It is
  off by default, holds nothing after the visitor leaves, honours consent mode and Global Privacy Control, and still
  needs OpenChat Cloud's legal documents updated before Cloud can offer it. Self-hosters decide for their own sites,
  and the guide must say what is shown and that their own privacy notice should mention it.
- One more Durable Object class to keep tolerant of version skew: its RPC methods are additive, like the others.
- A greeting shown to a visitor is not counted, so a business cannot see a greeting's reach, only the conversations it
  started.
