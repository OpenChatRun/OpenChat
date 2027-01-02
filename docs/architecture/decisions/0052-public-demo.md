# ADR-0052: A public demo that runs in the visitor's browser

**Status:** Accepted, 2027-01-02, by the owner. Steps 1 and 2 are built, in `apps/demo`; it is not online yet.

## Context

Nobody can see OpenChat's team inbox without signing up or deploying it. The people most likely to run it themselves
want to try it first, and Show HN's guidelines ask for exactly that, "ideally without barriers such as signups or
emails".

Two things come close. The website's home page has a "Try the live chat demo", but it is a drawing of the product with
three conversations. The website also runs the real widget, but that reaches our own team, and shows only the
customer's side.

## Decision

The **real dashboard**, built from this repository, runs at `demo.openchat.run` on made-up data, entirely in the
visitor's browser. There is no sign-in, no server behind it and no database. Nothing a person types leaves their
browser, and reloading the page starts again.

### 1. How it works

The dashboard reaches the network in three places: the API client and the session, both made in `app-context.ts`, and
the WebSocket opened for the inbox and for the visitors page. A demo build replaces those with a stand-in that keeps
the data in memory. Every page, style and translation is the product's own.

The stand-in is a separate entry point, so none of it is in the dashboard that installations get. CI checks that.

### 2. What works in it

| | In the demo |
|---|---|
| Inbox: open, reply, note, assign, tag, resolve, search | Works, in memory. Some customers answer, from a script |
| Contacts, saved replies, teams, help centre, automations, flows, analytics | Opens with sample data |
| Saving outside the inbox | Refused, with "This is a demo, so this is not saved" |
| AI assistant and translation | Prepared examples, labelled as such. No model is called |
| API keys, webhooks, Slack, email settings, response times | Opens with sample data |
| Connecting a channel, people, installation settings | Hidden, as they are for anyone who is not an admin |

A bar at the top says "Demo with made-up data. Nothing you type is sent anywhere", with links to deploy OpenChat and to
start on Cloud.

### 3. The data

One invented shop, about 25 conversations across the website, WhatsApp, Messenger, Instagram, Telegram and email, with
times set relative to today so that it never looks abandoned. Names are made up, addresses end in `.example`, and
phone numbers come from ranges reserved for fiction. Nothing is copied from a real workspace. The data is in English;
the dashboard around it is in all thirteen languages.

### 4. Keeping it true

A demo that drifts from the product is worse than none. The sample data and every answer of the stand-in are checked
in CI against the same schemas the server uses, so changing the API without changing the demo fails the build. One
browser test opens each page, sends a reply, and fails on any request to another address.

### 5. Hosting

Static files on a Cloudflare Worker of its own, deployed by hand like the website. It shares no origin, cookie or
binding with Cloud. Search engines are asked not to index it, so that it does not compete with the website.

It loads no analytics, so the bar's promise is true without exceptions. Visits that go on to the website or to Cloud
can be counted there, from a `utm_source=demo` on the bar's links.

## What was considered

- **A real installation with a shared, read-only account.** It would show the true server, but there is no read-only
  role, and the API has about 150 operations that are not reads, each of which would have to be refused correctly.
  Everyone would share one inbox, so without writing it is a slideshow, and with writing strangers read each other's
  text. It also has to be reset, watched and paid for.
- **A new installation or workspace per visitor.** The truest, and the most work: creation, limits and clean-up of
  thousands of short-lived workspaces, and a way into Cloud without an email address.
- **Extending the home page's simulation.** It would be a second inbox to keep looking like the first.
- **A video.** Worth having, but it is not something people can try.

## Consequences

- The demo does not show server speed, real delivery or the deploy. Its bar says it is a demo, and links to the deploy
  guide.
- Each new dashboard page needs sample data. A browser test opens every page and fails on one that shows an error.
- The stand-in is new code to maintain, in exchange for no server, no personal data and nothing to abuse.

## Steps

1. The demo build, the sample data, the inbox and contacts, the bar, and the CI checks.
2. The remaining pages, then `demo.openchat.run`, with a link from the website and the README.
3. Later, if people use it: the real widget beside the inbox, so that one person can play both sides.

Show HN waits for step 2.
