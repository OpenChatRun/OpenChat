# Abuse limits

These limits stop a stranger on the internet from filling the database that all of an installation's tenants share. Some also cap what the [AI assistant](../architecture/decisions/0022-ai-assistant.md) costs in Workers AI. Anyone can reach the widget API without an account, so limits are the main defence.

## What you can change

Fourteen settings apply to every website on an installation. The defaults suit most installations.

| Setting | Default | Allowed | `oc deploy` flag | Worker variable |
|---|---|---|---|---|
| Visitor messages per website, per day | 20,000 | 1 to 10,000,000 | `--messages-per-website-per-day` | `LIMIT_MESSAGES_PER_WEBSITE_PER_DAY` |
| Visitor messages per address, per minute | 60 | 1 to 100,000 | `--messages-per-ip-per-minute` | `LIMIT_MESSAGES_PER_IP_PER_MINUTE` |
| Longest visitor message, in characters | 4,000 | 1 to 16,000 | `--message-max-chars` | `LIMIT_MESSAGE_MAX_CHARS` |
| How much of an IPv6 address counts as one address | /64 | /32 to /128 | `--ipv6-prefix` | `LIMIT_IPV6_PREFIX` |
| AI assistant answers per workspace, per day (UTC), test questions included | 500 | 1 to 1,000,000 | `--assistant-answers-per-workspace-per-day` | `LIMIT_ASSISTANT_ANSWERS_PER_WORKSPACE_PER_DAY` |
| Pages the AI assistant reads from one website address | 50 | 1 to 500 | `--assistant-pages-per-source` | `LIMIT_ASSISTANT_PAGES_PER_SOURCE` |
| Draft with AI runs one workspace starts in a day (UTC) | 5 | 1 to 1,000 | `--help-draft-runs-per-workspace-per-day` | `LIMIT_HELP_DRAFT_RUNS_PER_WORKSPACE_PER_DAY` |
| Tabs one address puts on a website's Visitors page, per minute: one each page view ([ADR-0032](../architecture/decisions/0032-greetings-and-visitors-on-the-site.md) part 2). A tab past it is simply not listed | 120 | 1 to 100,000 | `--site-visitors-per-ip-per-minute` | `LIMIT_SITE_VISITORS_PER_IP_PER_MINUTE` |
| WhatsApp message templates members of one workspace send in a day ([ADR-0034](../architecture/decisions/0034-whatsapp-templates.md)). Meta charges for each. Past it, 429 `whatsapp_template_limit`. A member can also send at most 30 a minute, which cannot be changed | 500 | 1 to 100,000 | `--whatsapp-templates-per-workspace-per-day` | `LIMIT_WHATSAPP_TEMPLATES_PER_WORKSPACE_PER_DAY` |
| Characters one workspace has translated in a day (UTC), once per language ([ADR-0024](../architecture/decisions/0024-automatic-translation.md)) | 200,000 | 1 to 100,000,000 | `--translation-chars-per-workspace-per-day` | `LIMIT_TRANSLATION_CHARS_PER_WORKSPACE_PER_DAY` |
| One widget visitor's messages the AI assistant may answer, per day. Past it, the assistant hands the visitor's messages to the team | 20 | 1 to 1,000,000 | `--assistant-messages-per-visitor-per-day` | `LIMIT_ASSISTANT_MESSAGES_PER_VISITOR_PER_DAY` |
| The same, for all widget visitors on one address together | 50 | 1 to 1,000,000 | `--assistant-messages-per-ip-per-day` | `LIMIT_ASSISTANT_MESSAGES_PER_IP_PER_DAY` |
| Characters of one widget visitor's messages translated by themselves, per day. Past it, their messages are not translated by themselves; a member can still use Translate | 20,000 | 1 to 100,000,000 | `--translation-chars-per-visitor-per-day` | `LIMIT_TRANSLATION_CHARS_PER_VISITOR_PER_DAY` |
| The same, for all widget visitors on one address together | 50,000 | 1 to 100,000,000 | `--translation-chars-per-ip-per-day` | `LIMIT_TRANSLATION_CHARS_PER_IP_PER_DAY` |

## How to change a setting

Pass the flag to `oc deploy`:

```sh
pnpm oc deploy --env acme --owner-email you@example.com --messages-per-website-per-day 50000
```

- The value is saved in `.openchat/<env>/state.json`, so later deploys keep it. Pass `default` to go back to the default.
- A value outside the allowed range stops the deploy with an error.
- A change applies from the first request after the deploy. It does not restart a count, so raising the daily limit lets a stopped website carry on straight away.
- Do not change these variables in the Cloudflare dashboard, because the next `oc deploy` overwrites them. If a variable holds an unusable value anyway, the Worker uses the default, so a typing mistake cannot turn a limit off.
- For local development, set the variable in `services/api/.dev.vars`.

Workspace owners cannot change these settings, and they are not in any API. One tenant raising its own limit could fill the database for everyone else.

## What people see

| Limit reached | API response | What the widget says |
|---|---|---|
| Longest message | 400 `message_too_long` | The text box stops accepting text at the limit, which it gets from the widget bootstrap response |
| Messages per address, or any other speed limit | 429 `rate_limited`, with `Retry-After` | "That was a lot of messages. Please wait a moment and try again." |
| Messages per website, per day | 429 `daily_limit_reached`, with `Retry-After` | "This chat cannot take more messages today. Please try again later." |

Agents are never counted and can keep replying. Other websites are not affected.

**A visitor's share of the AI.** Past the AI assistant or translation share of a visitor or of their address, the visitor sees nothing different: the message is sent and reaches the team. The assistant hands the conversation over instead of answering, and the message is not translated by itself; a member can still use Translate, which counts against the workspace's day only. Without the shares, one visitor could use up the workspace's assistant answers or translation for the day, for every other visitor. The shares are counted per message sent, before the assistant decides whether to answer, so a visitor's greetings and thanks count too; nothing about them is stored in the database.

## How the limits are counted

**The day** is 24 hours from the website's first counted message, not a calendar day. `Retry-After` gives the seconds left.

**Refused messages.** A message that a speed limit refuses does not count toward the day. Once the daily limit is reached, further attempts are refused until the 24 hours end.

**Addresses.** Every limit by address uses the same rule, including login, password reset, and new visitor sessions. A lint rule rejects a limit by address that does not.

- An IPv4 address is counted as it is.
- An IPv6 address is cut to its first 64 bits, because one home or mobile connection usually holds a whole /64, which is billions of addresses. Counting each one separately would limit nothing.
- Different ways of writing an address count as the same address, and an IPv4 address written as IPv6 counts as that IPv4 address.

Some providers give a customer a /56 or /48. Lower the prefix to count those as one, but remember that everyone in that range then shares one limit.

## Why these defaults

A D1 database holds at most 10 GB, and when it is full, writes stop for every tenant. The [load test](../architecture/cloudflare-validation.md#m1b-load-test-on-real-d1-2026-11-04) measured about 1 KB of database per message, even for very short ones. A message's text is stored on top of that.

| One website at 20,000 messages a day | Size per message | Per day | Days to fill 10 GB |
|---|---|---|---|
| Short messages | About 1 KB | About 20 MB | About 500 |
| 4,000 characters of English text | About 5 KB | About 100 MB | About 100 |
| 4,000 characters of Chinese or Japanese text, the worst case | About 13 KB | About 260 MB | About 38 |

These sizes are estimates built from that measurement. The worst-case row has not been measured on its own.

## What a reached limit costs

The daily limit protects the database by stopping that website's chat, which means an attacker can stop a website's chat on purpose:

- From one address, at 60 messages a minute, a website's 20,000 messages last about 5.5 hours.
- From ten or more addresses, at the limit of 600 a minute per website, they last about 33 minutes.

The chat then refuses visitors for the rest of the 24 hours. Raising the limit is the way to bring it back.

**Noticing it:** the first message refused in a website's day emails each active supervisor of its workspace, once. The email says when visitors can write again, and what to do. It goes out from the system address, so an installation that sends no email tells nobody. The dashboard does not show that the limit was reached.

The Worker also writes a `website_daily_limit_reached` warning to its logs, with the workspace and website IDs, each time it refuses a message. That is how whoever runs the installation sees it:

```sh
pnpm oc render --env acme --service api
pnpm --filter @openchat/api exec wrangler tail oc-acme --format json -c ../../.openchat/acme/api.wrangler.jsonc
```

## Requests before the database

A flood does not need to store anything to do harm: each request can cost a read on the database that every tenant shares. These limits, in `services/api/src/request-limits.ts`, are checked before that read. Past one, the answer is 429 `rate_limited`, with `Retry-After` in seconds, and the Worker logs `request_limit_reached` with the limit's name. They count over 10 seconds, so a burst is cut short and a refused client is soon let back in.

| Limit | Value | Applies to |
|---|---|---|
| `open` | 100 every 10 seconds per address | What anyone can ask without signing in, and no other limit covers: discovery, renewing a session, finishing Google sign-in in the app, and the widget's settings when they are not in the cache |
| `key` | 500 every 10 seconds per address | Requests with an API key or an AI tool's token, counted before it is looked up. High, because services such as Zapier call for many customers from few addresses. Each real key also has its own 120 a minute |
| `person` | 300 every 10 seconds per person | Everything a signed-in person asks for, on all their devices. An API key's requests are not in it. High, because opening a dashboard page takes 20 to 30 requests, a busy inbox refreshes as messages arrive, and people keep several tabs open |
| Heavy reads | 60 a minute per person, for each kind | Conversation search, contact search, analytics, and contact export, each counted by itself. A person's API keys count with them |

The `AuthGuard` Durable Object keeps the counts, as for login. To keep that cheap, each running copy of the Worker takes 2 to 5 requests' worth at a time and hands them out from memory, and remembers a refusal until it ends. So a burst spread over many copies can be refused somewhat early. If a count cannot be made, the request goes through, unless the key's own flood is the reason.

**Request bodies** can be 1 MB at most: past it, 413 `too_large`. Files have their own limits.

## What these limits do not cover

- **A very large attack from many addresses.** Cloudflare's own protection stands in front of the Worker. An operator can add [rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/) or turn on Under Attack mode, which refuse requests before the Worker runs and is billed.
- **Webhooks from Meta, Telegram and Slack.** They arrive from few shared addresses, so a limit per address would refuse real ones. Each costs at most one indexed read before its signature or secret is checked, and nothing is stored if that fails.

- **Files.** They go to R2, not the database, and have their own limits of 20 uploads an hour per visitor and 500 per website. At those limits a website could store about 12 GB an hour. That is a cost to the operator, not an outage for other tenants, and there is no daily limit on it yet.
- **Other visitor writes**, such as profile changes and read positions. These have a speed limit of 1,200 a minute per website, but no daily limit.
- **Several websites.** Each website has its own 20,000 a day. An attack on many websites at once uses the database faster, and a workspace owner can create more websites.
- **Agent messages**, which need an account.

## Limits set in code

These are not settings. They are in `LIMITS` in `packages/core/src/auth-flows.ts`.

| Limit | Value |
|---|---|
| Login attempts per account | 10 per 15 minutes |
| Login attempts per address | 50 per 15 minutes |
| Password reset requests per email | 3 per hour |
| Sign-in code tries per account | 15 a day, counting only tries at a live code |
| Password reset requests per address | 20 per hour |
| Token confirmations per address | 20 per 15 minutes |
| New accounts per installation admin | 30 per hour |
| New visitor sessions per address | 30 per hour |
| New visitor sessions per website | 3,000 per hour |
| Messages per visitor | 20 per minute |
| Messages per website | 600 per minute |
| Requests per visitor | 120 per minute |
| Other visitor writes per website | 1,200 per minute |
| Uploads per visitor | 20 per hour |
| Uploads per website | 500 per hour |

The Visitors page ([ADR-0032](../architecture/decisions/0032-greetings-and-visitors-on-the-site.md) part 2) has two more, in `SITE_VISITOR_LIMITS` in `packages/api-contracts/src/routes.ts`. A tab past either is simply not listed; the widget works as before.

| Limit | Value |
|---|---|
| Tabs listed at once, per website | 5,000 |
| Tabs listed at once from one address (an IPv6 /64 counts as one), per website | 50 |

A website's page changes reach the members watching its visitors at most 50 every 10 seconds, however many tabs
send them (`HUB_UPDATES_PER_WINDOW` in `packages/realtime/src/site-visitors.ts`). Past that they are dropped until the
window ends; the page reads the whole list again every minute.

Webhooks have one more: a test event and **Send again** together go at most 10 times a minute for one webhook
(`SENDS_PER_MINUTE` in `services/api/src/routes/webhooks.ts`), with 429 past it.

The second stops one script from holding open every socket a website has, which would hide its real visitors. A load test from one machine therefore lists at most 50 tabs.

A member's message written to a visitor on the site (part 3) comes with a token that can start a conversation at most 3 times in its hour, so that a retry still works but the token cannot be passed around.

Emails to visitors have limits of their own, in `services/api/src/email/replies.ts`. A visitor's address is typed into the widget and never proven, so without them anyone could make a workspace email any address. Reply emails and follow-ups count together, over the last 24 hours:

| Limit | Value |
|---|---|
| Reply emails per conversation | 20 a day |
| Emails to one address, per workspace | 50 a day |
| Emails to visitors, per workspace | 2,000 a day |

An email over a limit is not sent, and the Worker logs `reply_email_limit_reached` or `follow_up_limit_reached`.

## How far this has been tested

Everything above has automated tests. On a real Cloudflare deployment on 2026-11-05 we checked the message length, the limit per address over IPv4, the daily limit, changing settings by redeploying, the widget's message, and the log line. See the [results](../architecture/cloudflare-validation.md#abuse-limits-on-real-cloudflare-2026-11-05).

**IPv6 grouping has not been tested on real Cloudflare**, because the network it was tested from has no IPv6. Its tests send the `cf-connecting-ip` header directly.
