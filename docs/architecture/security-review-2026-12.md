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

- ~~**Continue with Google** matches the account by email address only. An old Google account on a reused address that is not Gmail or Google Workspace could sign in.~~ Closed 2026-12-17: Google sign-in is refused, as `google_unproven_address`, unless the address is Gmail or its domain is the token's Google Workspace domain (`hd`).
- ~~**Learned answers that are approved automatically** can be steered by a visitor. They hold text only, as links and personal data are removed.~~ Closed 2026-12-24: one is approved automatically only when the team's own words bear it out, checked first without a model and then by a model that does not see the visitor's messages. Anything else waits for a supervisor.
- **Sessions** ~~have no absolute lifetime~~ (closed 2026-12-17: a session ends 90 days after sign-in on the dashboard and 365 days in the app, however often it is refreshed), and ~~a visitor's refresh token does not expire~~ (closed 2026-12-17: it stops working after 180 days unused, and the visitor comes back as a new one). ~~Signing out does not close open sockets.~~ Closed 2026-12-16: see the second pass.
- **Fetching:** media from Messenger and WhatsApp, and the crawler, ~~follow redirects without checking the new host again~~ (closed 2026-12-17: redirects are followed one at a time and each new address is checked before it is asked, against Meta's or Telegram's hosts for media and the site itself for the page reader; a WhatsApp token goes to the first host only), and ~~some bodies are read whole before their size is checked~~ (closed 2026-12-17: see the second pass).
- **Other:** ~~the `oc_refresh` cookie has no `__Host-` prefix~~ (closed 2026-12-17: it is `__Host-oc_refresh`, and the old cookie is still read once, so nobody is signed out). ~~Turnstile does not check the hostname~~ (closed 2026-12-17: a token counts only when solved on the page's own host). ~~Reply-address tokens do not expire~~ (closed 2026-12-17: they stop taking answers 90 days after their email, and housekeeping deletes them). ~~The console email provider is not refused outside development~~ (closed 2026-12-17: it works only with `ENVIRONMENT=development`, and anywhere else counts as no provider). Backups are not encrypted. CI actions are not pinned to commits.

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

## Second pass, 2026-12-08

A second review, by the same agent and with the same caveat, three days later. It covered [email to a support address](decisions/0030-email-channel.md), which shipped after the first, and took a fresh, attacker's look at sign-in, authorization, what visitors reach, the private repository and the live hosts. It found no critical or high issue outside email.

### Fixed

| Severity | Finding | Fix |
|---|---|---|
| High | **An email sent again with the same `Message-ID` replaced the first one's files** in R2, because a file's ID came from the `Message-ID` and files were stored before the job saw the message was already there. A customer could swap an attachment after an agent had checked it, and anyone Cc'd could do it to someone else's conversation | An email whose message is already in the conversation stores nothing, and a file's ID includes a hash of its bytes. The same holds for answers to reply emails |
| Medium | **Someone else in the thread could put words under the customer's name.** Anyone who knew a `Message-ID` in the thread could answer from a domain of their own that passes DKIM, and the next reply quoted it to the customer as theirs. The assistant also answered it | A reply quotes only a message that was proven and came from the contact's own address |
| Medium | **A trusted address could be forged.** After **Not spam**, a forged email from that address was quoted to the real customer and answered by the assistant | Trust moves email out of Spam and nothing more. The assistant answers only proven email from the contact |
| Medium | **Forged senders could shut a website's email for a day.** The 500-a-day limit counted email before its sender was proven, and the sender limit was keyed on a `From` the attacker writes | Unproven email has an allowance of its own (100 a day), and a proven domain is limited to 100 a day, shared mail services excepted. The handler reads Cloudflare's own `Authentication-Results` header from the raw email, since `Headers.get` joins a sender's own after it |
| Medium | **One email could use up the job's CPU.** Reducing HTML to text took time growing with the square of its length on unclosed tags: 1.3 s for 240 KB | One pass over at most 512 KiB |

### Still open

- ~~**The public help centre** reads D1 before its per-address limit, and a cached article still writes a view, so a script can make D1 work without limit.~~ Closed 2026-12-16: every request, cached pages, 304s, unknown websites and images included, counts against the 300 a minute per address before D1 is read, and a reader is counted once an hour per article, on the page and in the widget.
- **Signing in to the phone app with Google** takes the PKCE challenge from the start link, so a link someone else wrote, opened on a phone where another app claims the app's scheme, can give that app the session. Claimed HTTPS return addresses, or a challenge the app registers first, would close it.
- ~~**Signing out** does not close the session's open sockets (already listed above).~~ Closed 2026-12-16: signing out closes the sockets that session opened, through the outbox, and a ticket from the ended session is refused. The person's other devices stay connected.
- ~~**Fifteen wrong sign-in codes** turn off code sign-in for an address for a day, even when no code was asked for.~~ Closed 2026-12-16: only a try at a live code counts towards the day, and past the limit a try is answered as a wrong code. Using up the day now needs codes sent to the owner's address.
- ~~**One visitor** can use up a workspace's daily assistant and translation allowance.~~ Closed 2026-12-17: a widget visitor, and an address, each have a daily share of assistant answers (20 and 50 messages) and of automatic translation (20,000 and 50,000 characters). Past a share the message still reaches the team, but the assistant hands over and it is not translated by itself. Someone with many addresses can still use up the day; the workspace's limit is still what bounds the cost.
- ~~**With auto-approval on,** a visitor message laid out as a team line can become a learned answer.~~ Closed 2026-12-17: the transcript puts each message on one line in a tag by who wrote it, with line breaks and tags taken out of the text, and a visitor message that looks like a speaker's line keeps the result waiting for a supervisor. A model can still be talked round in other ways, which is why approval is on by default.
- ~~**Fetching** (as above): the crawler and Meta media read some bodies whole before checking their size.~~ Closed 2026-12-17: the crawler and WhatsApp, Messenger, Instagram and Telegram media read a body as a stream and stop once it passes its limit (2 MB a page, 25 MB a file), whatever length the server declared.
- ~~**Gmail's forwarding confirmation** shown on the Email tab can be any Gmail account's, not only the support address's.~~ Closed 2026-12-17: it is shown only when its subject names the website's support address, and not at all without one.
- **Private repository:** a Shopify development store's test subscription may count as a paid plan, which matters once Shopify billing is on; Cloud's free conversation limit is counted after the request; and CI hands the preview deploy's Cloudflare token to `pnpm install`.

## Third pass, 2026-12-11

A third review, by the same agent and with the same caveat. It covered what shipped after the second: [teams and automatic assignment](decisions/0031-teams-and-automatic-assignment.md), [greetings and visitors on the site](decisions/0032-greetings-and-visitors-on-the-site.md), and [API keys and webhooks](decisions/0033-webhooks-and-api-keys.md), with a fresh look at sign-in, authorization and the private repository. `pnpm audit --prod` found nothing.

### Fixed

| Severity | Finding | Fix |
|---|---|---|
| High | **An API key could make, list and revoke API keys** by spelling the path `api%2Dkeys`. The check read the raw path, and the router matches the decoded one. A leaked key could make keys that never expire and outlive its revoking | The check reads the decoded path, and the API keys routes refuse a key themselves |
| Medium | **One address could fill a website's Visitors page.** New sockets were limited a minute, but not how many stayed open, so in about 40 minutes a script could hold all 5,000, hiding real visitors and loading the workspace's hub | 50 open tabs a website from one address, an IPv6 /64 counting as one |
| Low | **A member's message to a visitor could be used again** for an hour, from any number of new visitors, to start conversations in the member's name | A token starts a conversation at most 3 times |

### Still open

- ~~**A supervisor's API key can add a webhook**~~ that keeps sending after the key is revoked. Closed 2026-12-12: a key gets 403 `api_key_not_allowed` adding, changing or rolling the secret of a webhook.
- ~~**A socket opened with an API key** lives up to 15 minutes after the key is revoked.~~ Closed 2026-12-12: such a socket is authorised 2 minutes at a time.
- ~~**Sending a test event or a delivery again** has no rate limit.~~ Closed 2026-12-12: 10 a minute per webhook.
- ~~**The webhook check against the installation's own host** knows only its public address.~~ Closed 2026-12-12: it also refuses the host the request came in on, such as the `workers.dev` address. A custom domain never used to reach the dashboard is still not known.
- ~~**A page change from a tab** reaches the workspace's hub at once.~~ Closed 2026-12-12: at most 50 page changes every 10 seconds per website reach the hub; the rest are dropped, and the list is read again every minute.
- **A member's message to a visitor** still goes in if the member was removed within the token's hour.
- **Private repository:** an organisation's admin adding a person learns whether the address has an account anywhere on Cloud, which sign-up hides. Hiding it needs invitations in place of making the account at once, since an account is in one organisation; an admin can try 30 addresses an hour. ~~Shopify's privacy webhooks trust the shop named in an unsigned header.~~ Closed 2026-12-12: they act only when the signed body names the same shop. The second pass's item about CI handing a token to `pnpm install` no longer applies: that workflow is gone.
