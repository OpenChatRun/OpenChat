# Security review: the whole product (before 1.0)

Done on 2026-12-05, before release 1.0.0. It covered all the code: this repository, the private repository (OpenChat Cloud, the notification relay, the phone app and the Shopify app) and the website. It looked at application security and infrastructure, and attacked the live Cloud installation, relay and website from outside, without signing in.

It was done by the project's AI agent: seven reviewers each took one area, then the main findings were checked again by hand. **It is not an independent review.** The same agent has written much of the code, so finding nothing in an area is weaker evidence than it sounds. The earlier reviews, [M1a](security-review-m1a.md) and [M1b](security-review-m1b.md), were the same kind.

## Result

One high and six medium findings, plus one bug. All of them are fixed and deployed to OpenChat Cloud. Fixes in the private repository are described here only as far as they affect this one.

## Fixed

| Severity | Finding | Fix |
|---|---|---|
| High | **A Shopify shop could be linked to any Cloud organisation** with only that organisation's public website key (private repository) | A shop is linked only once the website's allowed origins already include the shop |
| Medium | **The Google sign-in cookie could be planted** from a sibling host, with a return address of the attacker's choosing, which could have sent a phone app's sign-in code to them | The cookie is `__Host-oc_google`, and the return address is checked again when Google sends the browser back |
| Medium | **Plain HTTP was answered.** Over HTTP the dashboard offered an `http://` widget snippet, and realtime fell back to `ws://` | The Worker answers plain HTTP with a 308 to HTTPS, except on the developer's own machine. The snippet and the socket always use HTTPS and WSS. Operators should also turn on Cloudflare's **Always Use HTTPS** ([deployment](../operations/deployment.md)) |
| Medium | **A visitor's typed email address could be emailed a lot.** The address is never proven, and the assistant's answers, which a visitor may steer, go into reply emails ([ADR-0029](decisions/0029-email-replies.md)) | Daily caps for an address and for a workspace, counting reply emails and follow-ups together. Every email says "Didn't start this chat?", with a link that reports it and stops the emails ([abuse limits](../operations/abuse-limits.md)) |
| Medium | **A stranger could use up an installation's relay requests**, which stopped its pushes | The relay checks the stored key before it counts a request ([relay protocol](../notification-relay/protocol.md#rate-limits)) |
| Medium | **One party could use up the relay's daily new installations**, with many hostnames or one IPv6 block | Limits count an IPv6 /64 as one address, and new installations are also capped for each registrable domain |
| Medium | **Cloud's service account** had an address at a host that could one day receive mail (private repository). Not exploitable today | It now has an address that can never receive mail |
| Low (bug) | **The widget's CORS preflight left out PUT**, so ratings and the current page failed on customers' websites | PUT is allowed |

Also fixed, all low:

- **A removed member could still open a socket** for up to 15 minutes with a ticket from before. The workspace now remembers the removal, and a connection checks membership again.
- **Sign-in codes had no daily limit** for an account. There are now 15 tries a day, and an unknown account takes the same work as a real one, so timing does not tell them apart.
- **Help centre addresses were first come, first served** for names such as `billing`. Installations can reserve names (`RESERVED_HELP_ADDRESSES`), and a short list is always reserved.
- **The phone app opened the server's source link without checking it was HTTPS** (private repository).
- **The relay stored refused devices.**

## Still open

None of these was found to be exploitable now. They are listed for later hardening.

- **Continue with Google** matches the account by email address only. An old Google account on a reused address that is not Gmail or Google Workspace could sign in.
- **Learned answers that are approved automatically** can be steered by a visitor. They hold text only, as links and personal data are removed.
- **Sessions** have no absolute lifetime, signing out does not close open sockets, and a visitor's refresh token does not expire.
- **Fetching:** media from Messenger and WhatsApp, and the crawler, follow redirects without checking the new host again, and some bodies are read whole before their size is checked.
- **Other:** the `oc_refresh` cookie has no `__Host-` prefix. Turnstile does not check the hostname. Reply-address tokens do not expire. The console email provider is not refused outside development. Backups are not encrypted. CI actions are not pinned to commits.

## Checked and sound

- **Tenancy.** Every route binds its IDs to the workspace in SQL. No SQL injection was found, and internal notes never reach visitors.
- **Script injection.** The dashboard shows visitor data as text only. Attachments are served safely. The help centre runs no script and renders from an allow-list.
- **Tokens and passwords.** EdDSA tokens are separated by audience, passwords use scrypt, and refresh tokens rotate with reuse detection.
- **Setup and limits.** Setup is safe against a race, and rate limits use only `cf-connecting-ip`.
- **Integrations.** Meta, Stripe and Shopify signatures are checked on the raw body in constant time. The assistant's vector index is separated by workspace.
- **Relay.** The encryption of notifications is sound, and no push can cross to another tenant.
- **Phone app.** Tokens are kept in the Keychain or Keystore, and the app uses HTTPS only.
- **Secrets and dependencies.** No secrets were found anywhere in git history. Known advisories affect only development and build tools.
- **From outside.** Security headers, TLS and DMARC on the live hosts are as intended.
