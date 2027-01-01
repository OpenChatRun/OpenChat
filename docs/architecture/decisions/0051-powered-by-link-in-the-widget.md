# ADR-0051: A "Powered by OpenChat" link in the widget

**Status:** Accepted, 2027-01-01, by the owner. Step 1 is built: migration 0074, API minor 50. The two points at the
end are still open, and only step 3 waits for them.

## Context

OpenChat has no way of being found through the websites that use it. Every widget in this market carries a small
credit line that links to its maker, and for most of them it is the largest single source of new sign-ups: a visitor
who likes the chat on someone's site is one click from getting their own.

The widget today shows nothing of the kind. [REQUIREMENTS.md](../../../REQUIREMENTS.md) asks only for "configurable
branding", which the colour, the title and the launcher already give.

The code is open, so a self-hoster can always take a credit line out. The decision is therefore about the default and
about who is offered a switch, not about forcing anything.

## Decision

The widget shows one line, **Powered by OpenChat**, at the bottom of its window. It is on unless the website turns it
off, and an installation can take the choice either way.

### 1. What the visitor sees

A single line of small, muted text under the composer, and under the Help tab's list: "Powered by **OpenChat**". The
word OpenChat is a link. Nothing else: no logo, no animation, and it never covers or delays the composer. It is not
shown on the closed launcher or in a greeting bubble.

The link is `https://www.openchat.run/?utm_source=widget`, opened in a new tab with `rel="noopener"` and
`referrerpolicy="origin"`. openchat.run therefore learns the host of the site the visitor came from, and only when the
visitor clicks. Nothing is loaded from openchat.run to draw the line: it is text in the widget's own bundle, so a
widget that shows it makes no request it did not make before. No website ID, workspace ID or visitor ID is in the
address.

"Powered by" is translated into the widget's languages ([widget](../widget.md#languages)); "OpenChat" is not. In Arabic
and Hebrew the line follows the widget's direction ([ADR-0035](0035-right-to-left-languages.md)).

### 2. A setting per website

`hideCredit` in a website's settings, a boolean, absent by default. The dashboard's widget settings get a switch,
**Show "Powered by OpenChat"**, on by default, with the preview showing the line. Changing it needs the right that the
widget's other settings need, and is audited with them.

### 3. The server decides, the widget obeys

The bootstrap gains `credit: true` when the line is to be shown, and leaves it out otherwise. The widget shows the line
only when it reads `credit: true`, so a widget bundle cached from before this change, or a server from before it, shows
nothing, and the two can be deployed in either order.

The server's answer comes from three things, the first that applies:

| | Credit |
|---|---|
| The installation set `WIDGET_CREDIT=off` | Never shown, and the dashboard's switch is hidden |
| The installation requires it for this workspace (section 4) | Shown, whatever the website says |
| Otherwise | Shown unless the website has `hideCredit` |

`WIDGET_CREDIT` is an installation variable like `VISITOR_LIST`: unset means on. An agency that runs OpenChat for its
customers under its own name sets it to `off` once.

### 4. An installation can require it for a workspace

OpenChat Cloud offers the switch on its paid plans only. The open-source server knows nothing of plans, so it takes
one fact from the installation: a nullable column `workspaces.credit_required`, 0 or NULL for no and 1 for yes, which
nothing in the open-source code writes. The bootstrap reads it with the website, in the same cached query.

The dashboard learns who decides from `widgetCredit` in listWebsites and listAdminWebsites: `optional`, `required` or
`off`.

When it is 1, the dashboard shows the switch on and disabled, with one line that the installation requires the credit.
Saving `hideCredit` is still accepted and kept, so a workspace that later stops being required gets its earlier
choice back without anyone setting it again.

Cloud sets the column from the organisation's plan, in its own repository: 1 for a workspace of a free organisation,
0 when a paid plan starts, 1 again when it ends. That change, its wording on the plan page, and the date it starts for
existing free workspaces are Cloud's to decide and are not part of this ADR.

### 5. What a self-hoster is told

The [self-hosting guide](../../operations/self-hosting.md) says in plain words that the line is on by default, what it
links to, that clicking it tells openchat.run the site's host, and the two ways to turn it off: the switch per
website, or `WIDGET_CREDIT=off` for the whole installation. The release notes of the version that adds it say the same
at the top, since an upgrade makes the line appear on sites that did not have it.

## Alternatives considered

- **Off by default for self-hosted installations.** Kinder to existing installations, and worth almost nothing: the
  line is only useful if it is there without anyone deciding to add it. A visible switch and an upgrade note are the
  fair price.
- **No installation variable, only the per-website switch.** An agency with fifty websites would set fifty switches,
  and would patch the source instead.
- **The widget decides from the website's settings alone.** Then Cloud could not require it without a second widget
  build, and an old cached bundle would behave differently from a new one.
- **A logo or a "Get your own chat" button.** More clicks, and it makes the customer's site look like ours. The line
  has to be something a business is content to leave on.
- **Counting views of the line.** That would mean a request to openchat.run from every widget on every site, which is
  tracking of other people's visitors. Clicks, seen only as arrivals on openchat.run, are enough.

## Consequences

- Every installation that upgrades shows the line until someone turns it off. Some self-hosters will object; the
  switch and the variable are the answer, and both are in the upgrade note.
- The widget's bundle grows by the line's text in each language and a few style rules.
- The widget's appearance changes on sites whose owners tested it as it was: the window is one line taller inside, and
  the message list is one line shorter.
- One additive migration (a nullable column), one optional website setting, one optional bootstrap field: an API minor
  version, with no change for existing clients. The iPhone and Android apps are not affected.
- openchat.run's privacy notice should say that it sees the referring site of a visitor who arrives from a widget,
  as it does for any link.

## Steps

1. Server and widget: the migration, `WIDGET_CREDIT`, `hideCredit`, `credit` in the bootstrap, the line in the widget
   in every language, tests, the widget and self-hosting documents.
2. Dashboard: the switch and the preview, in every language, and the disabled state of section 4.
3. Cloud, in its own repository: the column set from the plan, the plan page's wording, the privacy notice.

## Open for the owner

- Whether existing free Cloud workspaces get the line at once or from a date announced to them first.
- Whether Pro as well as Business may hide it, or Business only.
