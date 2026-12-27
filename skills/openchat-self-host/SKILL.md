---
name: openchat-self-host
description: Install, update or check a self-hosted OpenChat in the person's own Cloudflare account. Use when someone asks to deploy, self-host, upgrade or troubleshoot an OpenChat installation.
---

# Self-host OpenChat

Read and follow the maintained instructions rather than working from memory:

https://github.com/OpenChatRun/OpenChat/blob/main/docs/operations/agent-setup.md

In short, and not in place of that page:

- It runs on Cloudflare Workers, D1, Durable Objects, Queues and R2, and needs the Workers Paid plan, from $5 a month. Say so before you start.
- The person signs in to Cloudflare themselves. Never ask for, print or store their password or API token.
- Name what will be created or changed, and wait for a yes, before a command that changes their account.
- Never delete a database, bucket or Worker to fix a problem. Back up before an update.
