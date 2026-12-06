# ADR-0030: Email to a support address as a fifth channel

**Status:** Accepted, 2026-12-05, by the owner, with the defaults it names: Cc'd people get nothing, members cannot
start an email conversation, replies come from OpenChat's address, and it works on any installation that receives
through Cloudflare, Cloud included. Whether Cloud's free plan includes it is decided with step 4. Before it was written, the owner chose: a company **forwards** its support address
(such as `support@acme.com`) to an address OpenChat gives the website, rather than pointing its domain's mail at
OpenChat; team replies go **from the workspace's name at the system address**, with a Reply-To that brings answers
back, not from the company's own address; email from a new sender is **filtered**, with a **Spam** view a member can
move a conversation out of; and team replies **quote the customer's earlier message**, as an email thread does, where
the sender is proven.

## Context

[ADR-0029](0029-email-replies.md) made email a way to go on with a conversation that started in the widget: reply
emails out, answers back in through a token address. It cannot start a conversation. A customer who writes to a
company's support address today reaches a mailbox OpenChat never sees, and the team works in two inboxes.

The owner asked for the second half of what other inboxes offer: email sent to the support address becomes a
conversation, and the team answers it from OpenChat by email.

Most of the parts exist and were [seen on real Cloudflare](../cloudflare-validation.md#receiving-email-in-a-worker-2026-12-04)
for ADR-0029: a Worker `email` handler, subaddressing, `postal-mime`, cutting the quote beneath an answer, dropping
automatic email, storing in R2 and finishing in a job, reply emails threaded by `In-Reply-To` and `References`, and
the per-email `reply+<token>` address.

What is new, and what the platform says about it:

- **Forwarding changes who sent it.** A forwarded email reaches Cloudflare from the company's mail host, not the
  customer's. SPF then checks the host, so it fails or names the host, and only **DKIM** still speaks for the
  customer's domain, if the forwarder did not change the signed parts. Gmail and Microsoft 365 keep the message as
  it was and add ARC headers. Some hosts add a footer and break DKIM.
- **Cloudflare refuses some forwarded email itself.** Email whose `From` domain has a `reject` DMARC policy and fails
  it is refused before the Worker ([seen 2026-12-04](../cloudflare-validation.md#receiving-email-in-a-worker-2026-12-04)).
  A forwarder that breaks DKIM therefore loses that customer's email, and the bounce goes to the forwarder. Whether
  Cloudflare uses ARC to let it through is not documented.
- **Gmail asks to confirm a forwarding address.** It sends a link to the new address, from
  `forwarding-noreply@google.com`, and forwards nothing until it is used. Microsoft 365 and most hosts ask nothing.
  *Seen 2026-12-06:* the email has a link and no code, and Gmail sends it only when the address is saved with
  forwarding on ([validation](../cloudflare-validation.md#forwarded-email-from-gmail-2026-12-06)).
- **The headers keep the original.** A forwarded email keeps its `From`, `To`, `Subject`, `Message-ID` and
  `References`. `message.to` in the handler is OpenChat's address, and the support address is in the `To` or `Cc`
  header. Gmail also adds `X-Forwarded-For`, which names the forwarding mailbox.
- **Catch-all addresses work only on a domain's apex.** One rule with subaddressing on serves any number of
  `name+code@` addresses, as `reply+` does.

## Decision

Email becomes a **channel of a website**, as Messenger is. A website's new **Email** tab gives it an address to
forward to, and conversations that arrive there get the website's assistant, translation, saved replies, opening
hours and analytics. Its conversations have `channel_kind = 'email'`, with `channel` left `'web'`, in the column
[ADR-0027](0027-messenger-channel.md) made for channels `channel`'s CHECK cannot take.

### The address

Each website that turns email on gets **one forwarding address**, `inbox+<code>@<inbox domain>`. The code is 20
random bytes in lower-case base32 (32 characters), stored as it is, since the dashboard shows it and it proves
nothing more than a support address does. It names no workspace. **New address** makes another and stops the old
one, for when spam finds it.

The tab shows the address with a copy button, and short steps for Gmail and Google Workspace, Microsoft 365 and
Outlook, and "any other host". It also asks for the **support address** the company forwards from. That address is
used for three things: it is shown to members, it is named in reply emails ("You wrote to support@acme.com"), and an
email whose `To` or `Cc` names it is taken as sent to the company rather than to one person who forwarded it by hand.
It is not verified and is not used as a sender. *As built (step 2):* it is shown to the admin and nothing else. Every
email to a website's address goes to that website, so whether `To` names the support address decides nothing, and
naming it in reply emails comes with step 3.

- **Gmail's confirmation.** An email from `forwarding-noreply@google.com` to a website's address does not become a
  conversation. The tab shows its confirmation link for 24 hours, so the owner can confirm the forward
  without access to an inbox they cannot see. The Gmail steps say to save the address with forwarding on, which is
  what sends the email, then to confirm, then to turn forwarding of all mail off if only a filter should forward.
- **The last email.** The tab shows when the last email arrived, so a forward can be checked by sending one.

An installation receives at `INBOX_EMAIL_ADDRESS`, such as `inbox@mail.company.com`, set by a new `oc deploy` option
beside ADR-0029's `--reply-email`, which adds one more Email Routing rule in the same way. Without it, the tab says
the installation does not receive email. **OpenChat Cloud** receives at `inbox@openchat.run`, where subaddressing is
already on.

### Receiving

The existing `email` handler tells the two addresses apart by their local part, and does what ADR-0029's does: an
unknown code is refused with `setReject`, as is an email over 10 MiB; automatic email (out-of-office, bounces, lists,
`mailer-daemon`) is dropped without an answer; email from the installation's own sending address is dropped, so that
OpenChat never writes to itself; and anything else is stored in R2 and queued as an `email.channel` job, before the
handler returns.

The job reads the email with `postal-mime` and decides where it goes:

1. **An answer to an existing conversation.** If its `In-Reply-To` or `References` names the `Message-ID` of an email
   OpenChat sent for one of this website's email conversations, or one this website received, it is added to that
   conversation. So is an email to a `reply+<token>` address, as now. A customer who answers our email by writing to
   `support@acme.com` instead of the Reply-To lands in the same thread.
2. **Otherwise, a new conversation.** The customer is the `From` header's address. A contact with that email address
   in the workspace is reused; otherwise a contact is made with the address and the `From` name. The subject becomes
   the conversation's subject, shown in the inbox above the preview. *As built (step 2):* a contact with that
   address is **not** reused. A widget visitor can type any address, so joining their contact would let them see in
   the widget what the address's owner emails. An email sender gets a contact of their own, whose ID comes from the
   address, and is never joined to a widget contact. An answer in a thread is written as the conversation's contact,
   with a different sender's address shown, as in ADR-0029.

The message is written as ADR-0029 writes an answer: the text above the quoted part, attachments under the widget's
limits, five at most, the count of those not kept, a message ID from the email's `Message-ID` so that a redelivered
email writes nothing twice ([rule 7](../../../AGENTS.md#rules-that-are-easy-to-break)), and the stored email deleted
last. The first email of a conversation keeps its whole text, quote included, since what it quotes was never in
OpenChat. Cc'd addresses are recorded on the message and shown, but get nothing from OpenChat (see below).

### Spam

Anyone can email a support address, and the sender in `From` is not proof. The job reads the first
`Authentication-Results` header, the one Cloudflare adds, and calls an email **proven** when DKIM passes for the
`From` header's domain or one it aligns with, or DMARC passes. SPF alone is not enough, since forwarding breaks it.

- **A proven email** goes to the inbox as any conversation does.
- **An unproven email** that starts a conversation goes to **Spam**: a conversation with `spam_at` set. Spam
  conversations are left out of the inbox, counts, push notifications, the assistant, translation and analytics.
  The dashboard's inbox gets a **Spam** view, where a member opens one and chooses **Not spam**, which clears
  `spam_at`, sends the push and lets the assistant answer if it is on. **Mark as spam** does the reverse on any email
  conversation. Spam conversations are deleted after 30 days, by the retention job.
- **An unproven answer** to a conversation that is not spam is added, and marked **sender not proven** in the
  inbox, as ADR-0029's answers from a different address are marked.
- A contact whose earlier email a member marked **Not spam** is trusted: their later unproven emails go to the
  inbox, still marked.

`spam_at` is a new nullable column, not a status, since `conversations.status` has a CHECK that cannot change without
rebuilding the table ([rule 8](../../../AGENTS.md#rules-that-are-easy-to-break)). The phone apps do not show spam.

*As built (step 2):* each customer message records `proven` in its metadata, and the inbox marks those that are not
**Sender not proven**. *As built (step 3):* as above, except that **Not spam** sends no push and does not wake the
assistant, since the member who chose it is reading the conversation, and that the phone apps' sync leaves spam out
rather than telling them a conversation became spam. Spam senders' contacts are left off the Contacts page, and go
with their last spam conversation unless something else holds them.

Limits, so that a flood does not fill the inbox: a sender address at most 20 new conversations an hour, and a
website at most 500 emails a day, beyond which email is refused with `setReject` and the owners get one email saying
so. Both are counted before the job, by the limiter the handler already uses. *As built (step 2):* a sender gets 30 emails an hour,
counting answers, not 20 new conversations, since the handler cannot tell them apart before the job reads the email;
the owners' email about the daily limit was added on 6 December 2026, after step 4: the workspace's active supervisors get it, once a day, from the handler's second limiter key `email-channel-notice:<address>`, through the job `email.channel_limit`.

### Replying

A member replies in the inbox as in any conversation. Every **public** message from a member or the assistant in an
email conversation is sent by email **at once**, one email per message, after the commit, by a job through
`deliverOnce` keyed by the message ([rule 4](../../../AGENTS.md#rules-that-are-easy-to-break): internal notes never
go). There is no wait and no read cursor: the customer has no widget to read it in.

The email:

- is from `"<website or workspace name>" <system address>`, with Reply-To `reply+<token>@<reply domain>`, a token of
  its own as in ADR-0029, so that an answer comes back even where `References` are lost;
- keeps the customer's subject with `Re:`, and names the conversation's earlier emails, both received and sent, in
  `In-Reply-To` and `References`, so that the customer's mail app keeps one thread;
- **quotes the customer's last message beneath the reply**, headed "On <date>, <name> wrote:", when that message was
  proven or came from a trusted contact. An unproven message is never quoted, for the reason ADR-0029 gives: the
  address was never proven, and a quote would let anyone send words of their choice to it from our domain;
- shows the member's name, or marks the assistant's reply as the assistant's, and the translation if the reply was
  translated ([ADR-0024](0024-automatic-translation.md));
- **attaches the reply's files**, up to 10 MiB in all. A reply whose files are larger is refused in the composer
  before it is sent, with the limit, since the customer has no other way to get them. `EmailMessage` gains an
  `attachments` field, which the Cloudflare and Resend drivers both send;
- goes only to the contact's address. Cc'd people are not copied in this version, since adding them would let a
  sender make OpenChat write to addresses of their choice. A member can see who was Cc'd and add them by hand later,
  in a later decision;
- has no unsubscribe link, since it answers an email the customer sent, and `X-Auto-Response-Suppress`, as ADR-0029's
  emails have. An address on the workspace's list not to email gets nothing, and the member sees **Not sent**.

*As built (step 3):* the Reply-To is the website's own address, `inbox+<code>@…`, not a `reply+<token>` address. An
answer then comes back through the same handler and checks as any email to the support address, proven or not, and
finds the conversation by the `Message-ID` OpenChat's email had, which Cloudflare's sending gives back; the token
path is ADR-0029's, for website chats only. A customer whose mail app drops `In-Reply-To` and `References` starts a
new conversation instead. While email is turned off for the website, replies still go, with no Reply-To. The email is
from the workspace's name, quotes as above in the conversation's language, and signs the reply with the member's name
only where the website shows names.

A message that could not be sent shows **Not sent** with **Try again**, as WhatsApp messages do. Replying is open as
long as the conversation exists: email has no window.

Members cannot start an email conversation in this version. That needs an address to send to that no customer gave,
and is a later decision.

The website reply emails of ADR-0029 do not apply to email conversations, which get the reply itself instead, and
follow-ups are skipped for them.

### Providers

As ADR-0029: receiving needs Cloudflare Email Routing. An installation on Resend can send email replies but not
receive, so the Email tab says the channel is not available there. Resend receiving stays a separate decision.

### Data and privacy

- New, every migration additive: `website_email_channels` (workspace, website, code, support address, created,
  last received, Gmail confirmation code and link, and when they arrived); `email_message_ids` (workspace,
  conversation, `Message-ID`, sent or received), which threading reads; `conversations.spam_at` and
  `conversations.subject`; a message's metadata for its email, Cc'd addresses and whether its sender was proven;
  `contacts.email_trusted_at`.
- Erasure and retention reach all of these through their conversation or contact.
- **New people's data arrives.** Until now the people in OpenChat had opened a website's widget, or written on a Meta
  channel. Now anyone who writes to a company's support address is in it, with the whole email, including what they
  quoted and who they Cc'd. Cloudflare Email Routing handles the email on its way in. The
  [privacy guide](../../guide/privacy.md) changes, and Cloud's privacy notice and data processing agreement need a new
  version before the channel is on there.
- No full message, address or code is logged ([rule 11](../../../AGENTS.md#rules-that-are-easy-to-break)).

### Steps

1. **Check forwarding on real Cloudflare first.** Forward to a test address from Gmail, Google Workspace and
   Microsoft 365, from senders with `reject`, `quarantine` and no DMARC policy, and record what reaches the handler and
   what `Authentication-Results` says. If Cloudflare refuses forwarded email from a common host, this step stops and
   the ADR is amended before more is built. *Done 2026-12-06 for Gmail only*
   ([validation](../cloudflare-validation.md#forwarded-email-from-gmail-2026-12-06)): an email from a `reject`
   domain, forwarded by Gmail, reached the Worker with DKIM, DMARC and ARC passing. Google Workspace and Microsoft 365
   were not tested, for want of a mailbox, and the guide says so.
2. **Receiving.** The Email tab, the address, the handler's second address, the job, threading, Gmail's confirmation,
   `oc deploy --inbox-email`, the guide.
3. **Spam and replies.** The proven check, the Spam view, trust, limits, replies by email with quotes and
   attachments, **Not sent** and **Try again**. *Built 2026-12-06*; the owners' email at the daily limit followed the same day.
4. **Cloud and the apps.** The inbox address and the new legal versions on Cloud, the **Email** label, subject and
   **sender not proven** mark in the phone apps.

## Consequences

- A company runs its support address and its chat in one inbox, without moving its mail.
- Forwarding has a weak point that OpenChat does not control: a forwarder that breaks DKIM makes good email look
  unproven, and for senders with a `reject` policy makes Cloudflare refuse it. Step 1 measures this; the guide must
  say which hosts are known to work.
- Spam reaches the database, though not the inbox. The 30-day deletion and the limits bound how much.
- Replies come from OpenChat's domain, not the company's. Customers see "Acme Support" with an address at
  `openchat.run` or the installation's domain. Sending as the company's own address needs its domain verified for
  sending, and is a later decision.
- More email is sent, one per reply. Cloud's plans may need an email allowance, as noted in ADR-0029.
- Email's quoted text, signatures and HTML make messages that read worse than chat. The rules for cutting quotes
  will sometimes be wrong, and keep more when unsure.
