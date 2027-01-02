<p align="center">
  <img src="docs/assets/brand/openchat-mark-512.png" width="128" height="128" alt="The OpenChat icon, a blue cube with two eyes">
</p>

<h1 align="center">OpenChat</h1>

<p align="center">
  <strong>Your chat. Your cloud.</strong><br>
  Open-source customer chat that runs entirely in your own Cloudflare account.
</p>

<p align="center">
  <a href="https://openchat.run">Website</a> ·
  <a href="https://demo.openchat.run">Live demo</a> ·
  <a href="docs/operations/self-hosting.md">Self-host</a> ·
  <a href="#why-cloudflare">Why Cloudflare</a> ·
  <a href="#how-it-compares">Compare</a> ·
  <a href="docs/guide/README.md">User guide</a> ·
  <a href="docs/known-issues.md">Known issues</a>
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/OpenChatRun/OpenChat"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a><br>
  <sub>No terminal needed. You need Workers Paid (from US$5 a month) and R2 turned on first: <a href="docs/operations/one-click-deploy.md">the steps</a>.</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.25-0a57f5" alt="Version 1.25">
  <img src="https://img.shields.io/badge/server-AGPL--3.0-15296e" alt="Server licence: AGPL-3.0-or-later">
  <img src="https://img.shields.io/badge/widget%20%26%20app-Apache--2.0-15296e" alt="Widget and app licence: Apache-2.0">
  <img src="https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-18a0fb" alt="Runs on Cloudflare Workers">
  <img src="https://img.shields.io/badge/apps-iPhone%20%26%20Android-0a57f5" alt="Apps: iPhone and Android">
</p>

<p align="center">
  <img src="docs/assets/screenshots/inbox.png" width="72%" alt="The team inbox: the menu with Dashboard, Inbox, Assistant, Automations, Contacts and Analytics, the inbox folders, the list of conversations, a conversation the AI assistant passed to the team, and the visitor's details">
  &nbsp;
  <img src="docs/assets/screenshots/widget.png" width="24%" alt="The website widget, open, with a visitor's questions, the AI assistant's answer, and the team's reply">
</p>

A chat button for your website, a team inbox on the web, iPhone and Android that also takes WhatsApp, Facebook Messenger, Instagram and Telegram messages and email to your support address, and follow-up emails to visitors who go quiet. Each company runs its own installation, so its conversations stay in its own account.

- **Website widget.** About 2 KB to load, in thirteen languages including Arabic and Hebrew, with optional consent mode and Cloudflare Turnstile.
- **Greetings and visitors on the site.** Show a greeting on chosen pages after a few seconds, and, if you turn it on, see who has your website open now and write to them first. Nothing is stored about a visitor until they answer ([ADR-0032](docs/architecture/decisions/0032-greetings-and-visitors-on-the-site.md)).
- **Team inbox.** In the same thirteen languages. Live replies, internal notes, files, statuses, priorities, assignment, teams with routing rules and automatic assignment, and tags, across several workspaces.
- **WhatsApp, Facebook Messenger and Instagram.** Connect a website's WhatsApp Business number or Facebook Page, and customers' messages arrive in the same inbox as website chats, with the same assignment, notes and tags. Replies show when they were delivered and read, and the AI assistant can answer there too. After WhatsApp's 24 hours, the team can still write with a template Meta approved ([guide](docs/guide/admin.md#message-templates)). Instagram customers get through once the business's Meta app has passed Meta's App Review ([known issues](docs/known-issues.md#instagram)).
- **Telegram.** Connect a Telegram bot to a website by pasting its token, and people who write to it reach the same inbox, where the team and the AI assistant reply ([guide](docs/guide/admin.md#connecting-telegram)). Telegram tells a bot nothing about delivery or reading, so a reply shows Sent at most.
- **Email to a support address.** Forward your support address to the address OpenChat gives a website, and each email becomes a conversation; your team's replies go back by email, with the customer's last message quoted. Email whose sender was not proven waits in a Spam view ([ADR-0030](docs/architecture/decisions/0030-email-channel.md)).
- **The OpenChat app** for [iPhone](https://apps.apple.com/app/id6833420293) and [Android](https://play.google.com/store/apps/details?id=com.orangolabs.openchat), with notifications end-to-end encrypted to each phone, so the relay that carries them cannot read them. The app and the relay are not open source, but your installation works with them.
- **Replies by email.** A reply a website visitor has not read is emailed to them, so leaving the page does not lose the answer, and with a reply address set up they can answer from their mail app, back into the same conversation. A supervisor can turn it off.
- **Follow-up emails**, only with the visitor's consent, with an unsubscribe link.
- **An AI assistant that answers first**, if you turn it on. It answers visitors from your website's pages and texts you give it, and from answers it learns from your team's resolved conversations once a supervisor approves them. It hands over to a person when it cannot answer, or the visitor asks for one, and every answer is labelled AI. It runs on Workers AI in your own Cloudflare account.
- **A help centre**: articles your visitors read and search on a public page and in the widget, with views and "Was this helpful?" counts. The AI assistant answers from them too.
- **Automatic translation**, if you turn it on. Visitors write in their language and your team in theirs, with the original one tap away. It runs on Workers AI too.
- **Automation rules and chatbot flows.** Rules read as sentences (when, if, then) to route, tag, answer outside opening hours or nudge a quiet conversation, with response-time targets. A flow chats with the customer first, with buttons and questions, in the website chat, WhatsApp, Messenger, Instagram, Telegram or email, from a rule, a greeting or the moment the chat opens, then hands over to your team or the AI assistant ([guide](docs/guide/admin.md#flows)).
- **Saved replies, opening hours, chat ratings, contacts, search and analytics.**
- **One customer, one contact.** Merge the contacts a customer made on your website, WhatsApp, Messenger, Instagram, Telegram and email, by hand or from a list of possible duplicates that share an email or phone number. Nothing is merged automatically.
- **AI tools.** Ask Claude, ChatGPT, Cursor and others about your conversations, or have them draft and send replies, through a built-in MCP server you sign in to ([guide](docs/guide/ai-tools.md)).
- **Webhooks and API keys.** Send new conversations and messages to your CRM, Slack or a spreadsheet as they happen, signed so the receiver can check them, and let scripts and services such as Zapier use the API with a key ([guide](docs/guide/webhooks.md)).
- **Sign in** with a code sent by email, with Google, with your company's own provider (OpenID Connect, such as Okta, Microsoft Entra or Keycloak), or with a password.
- **For operators:** one-command deploy and upgrade with rollback, backups, health checks, retention, old messages moved to file storage, data export and erasure, and an audit log.

**Status: 1.0.** Tested on real Cloudflare, and reviewed for security before release ([review](docs/architecture/security-review-2026-12.md)), though not by an outside firm. Read the [known issues](docs/known-issues.md) before relying on it.

## Start

| You want to | Read |
|---|---|
| Try it in your own Cloudflare account, without a terminal | [Deploy with one click](docs/operations/one-click-deploy.md) |
| Run it for your company | [Self-hosting guide](docs/operations/self-hosting.md) |
| Have an AI agent install it for you | [Set up with an AI agent](docs/operations/agent-setup.md) |
| Use it: answer chats, administer it, add the widget | [User guide](docs/guide/README.md) |
| Know what is not done yet | [Known issues](docs/known-issues.md) |
| Understand how it works, or contribute | [Documentation index](docs/README.md), [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) |
| Use the icon, or match the colours | [Design system](docs/architecture/design-system.md) |
| Report a vulnerability | [SECURITY.md](SECURITY.md), privately |

## Why Cloudflare

OpenChat is built for Cloudflare only. It does not run on your own server or on another cloud. That is a deliberate trade, and this is what it buys:

- **No servers to look after.** An installation is one Worker with a D1 database, an R2 bucket for files, Durable Objects for live connections and Queues for background jobs. There is no operating system to patch, no database server to tune and no Redis to keep alive.
- **A small bill that follows use.** The supported minimum is the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/), US$5 a month when this was written, which includes a large allowance. Beyond it you pay Cloudflare for what you use. There is no fee per seat, per conversation or per website.
- **Quiet visitors cost almost nothing.** Durable Objects hibernate while a WebSocket stays open, so visitors with the widget open and nothing to say do not keep a server busy. The widget opens no connection at all until a conversation exists, unless the website shows its visitors, whose sockets hibernate too.
- **One account holds everything.** Conversations, files, email, and the AI assistant on Workers AI all run in the same Cloudflare account. Turning on the assistant or translation adds no second vendor that sees your visitors' messages.
- **Fast for visitors everywhere.** The widget and the API are served from Cloudflare's network, near each visitor. The database lives in one location, which you choose when you deploy.
- **Deploys are one command.** `pnpm oc deploy` creates every resource, and an upgrade can be rolled back. There is also a [deploy button](docs/operations/one-click-deploy.md) that needs no terminal.

What it costs you: you depend on one provider, a D1 database holds at most 10 GB, and the free Workers plan is not enough. The limits we checked are in [Cloudflare validation](docs/architecture/cloudflare-validation.md).

Orango Labs, which makes OpenChat, is part of the Cloudflare for Startups program. OpenChat is not endorsed by Cloudflare.

## How it compares

A summary, checked in November 2026 and updated for OpenChat 1.7 on 13 December 2026. Prices and plans change, so check each product's own pages.

| | OpenChat | [Chatwoot](https://www.chatwoot.com), self-hosted | [Tidio](https://www.tidio.com) | [Intercom](https://www.intercom.com) | [Crisp](https://crisp.chat) |
|---|:---:|:---:|:---:|:---:|:---:|
| **Open source** | ✅ | ✅ | ❌ | ❌ | ❌ |
| **Conversations kept in your own account** | ✅ | ✅ | ❌ | ❌ | ❌ |
| **No servers to run** | ✅ | ❌ | ✅ | ✅ | ✅ |
| **No fee per seat** | ✅ | ✅ | ✅ | ❌ | ✅ |
| **AI that answers first** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Website chat** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **WhatsApp, Messenger and Instagram** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Email to a support address** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Teams and automatic assignment** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Greetings on chosen pages** | ✅ | ✅ | ✅ | ✅ | ✅ |

OpenChat's apps and relay are not open source. Chatwoot's AI is in its paid Enterprise edition. OpenChat reached 1.0 in December 2026, while the others have been in use for years.

**Choose OpenChat** if you want your conversations in an account you own, a bill that does not grow with your team, and nothing to maintain.

**Choose something else** if you must run on your own servers or another cloud (Chatwoot does), or if you need a vendor with a long track record or security certifications.

## Roadmap

**Planned.** These have no dates yet, and each gets a design before it is built.

- **More languages**, such as Persian and Urdu. Arabic and Hebrew, right to left, are already there.
- **Ready-made integrations**, such as Slack, Zapier and Make. Other tools can already hear about new conversations and messages through [webhooks](docs/guide/webhooks.md) and use the API with an API key.

Ideas and requests are welcome in [issues](https://github.com/OpenChatRun/OpenChat/issues).

## Licence

The server, dashboard and CLI are under AGPL-3.0-or-later. The widget and the client libraries are under Apache-2.0. The iPhone and Android apps and the notification relay are not open source ([ADR-0019](docs/architecture/decisions/0019-app-and-relay-leave-open-source.md)); this repository has the server's side of push. See [LICENSING.md](LICENSING.md) for which part is under which, and [how the licences are kept](docs/operations/licensing.md). The original brief is in [REQUIREMENTS.md](REQUIREMENTS.md).
