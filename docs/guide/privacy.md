# Privacy and data

For whoever answers for personal data at a company running OpenChat. Your company is the controller of what visitors tell you. OpenChat is software you run, not a service that receives your data. This page says what it keeps, where, and for how long, and how to answer a person's request. It is not legal advice.

## Where data is

Everything is in your company's own Cloudflare account: conversations and contacts in a D1 database, files in an R2 bucket. The OpenChat project never receives any of it. Where Cloudflare keeps it depends on the location chosen at deployment; see [Cloudflare's documentation](https://developers.cloudflare.com/d1/configuration/data-location/).

These leave your account:

| To | What | When |
|---|---|---|
| Your email provider (Cloudflare Email Sending, or Resend) | A visitor's address and a fixed follow-up text. With [replies by email](admin.md#replies-by-email) on, as it is unless a supervisor turns it off, also your team's and the AI assistant's replies that the visitor has not read, and the names of files sent with them. Never internal notes or what the visitor wrote. Colleagues' addresses for account emails | Follow-up emails, replies by email, new account emails, sign-in codes and password links. With a reply address, Cloudflare Email Routing also carries visitors' answers by email in, and with [email to your support address](admin.md#email-to-your-support-address), the emails your customers send it, and sends your replies to them, with their files |
| Google | Nothing from OpenChat. A colleague who chooses Continue with Google signs in at Google, which then learns they use this installation | Only if an administrator set up Google sign-in |
| Your company's identity provider, such as Okta or Microsoft Entra | When a colleague signs in with it, and about once an hour that OpenChat still has them signed in. Nothing about conversations or visitors | Only if whoever runs the installation set up [single sign-on](../operations/single-sign-on.md) |
| A notification relay, and Apple | The installation's address and workspace names, an ID for each phone, and encrypted notifications that the relay cannot read | Only if push is set up. The relay forwards each one to Apple for that phone |

The project runs one relay, for the official app. Its [privacy policy](../legal/privacy-policy.md) and [terms](../legal/relay-terms.md) are run by Orango Labs Ltd. Your company can run its own relay instead.

## What is stored

| About | What |
|---|---|
| Visitors | What they write and send, a name, email address and phone number if they or [your website](widget.md#signed-in-visitors) give them, whether they allowed follow-up emails, what your website's page chooses to say about them, such as a customer number ([attributes](widget.md#telling-your-team-who-the-visitor-is)), tags your team adds and notes it writes about them, an ID for each browser they used, their rating of a resolved conversation and the comment they left with it, if any, and the page of your site they are on now, without its query or fragment ([the website widget](widget.md#privacy-on-your-site)). Not their IP address, which is used for rate limits and not stored |
| Colleagues | Name, email, a password hash, roles, and sessions. Their messages and notes, with their name |
| Everyone | An audit log of admin actions, which names colleagues but never visitors |
| Help centre | Articles and images your team writes, which are public once published. Nothing about the visitors who read them: no cookies, and searches are not stored. Each article has a count of how often it was opened and of the answers to "Was this helpful?", with nothing about who read or answered. Files given to Draft with AI are sent to Cloudflare Workers AI in your company's account, and deleted when the draft finishes or within an hour of it stopping |
| Learned answers | If the AI assistant learns from conversations: one general question and answer for each resolved conversation, without personal details, linked to the conversation and deleted with it. An answer a supervisor writes for a question the assistant could not answer is kept the same way. The list of those questions is read from the conversations themselves, so it keeps no second copy of a visitor's message |

Logs hold IDs and error codes, never message content, passwords or tokens.

In a visitor's browser, the widget keeps a session in local storage, or only for the tab with `data-consent="pending"`, with the [greetings](admin.md#greetings) it has shown; see [the website widget](widget.md#privacy-on-your-site). On a website that shows its visitors, it also keeps the current visit's start, page count, last page and referring site in session storage.

## Visitors on the site

A website with **Show visitors on the site** ([admin guide](admin.md#visitors-on-the-site)) lets your team see people who have not contacted you: the page they are on, how long they have been on the site and how many pages they have seen, the referring site's name, their country, their browser's language and whether they are on a phone. This is held only in memory, in one Cloudflare Durable Object for the website, while their page is open, and nothing is written anywhere. The country comes from Cloudflare; the IP address is not kept, even in memory. Before consent with `data-consent="pending"`, and in browsers that send Global Privacy Control, the widget does not connect at all. It is off unless you turn it on, and your privacy notice should describe it if you do. A member's message written to such a visitor goes only to their open page, and is stored only if they answer, as the start of their conversation.

## How long data is kept

By default, until someone deletes it. Each workspace can set **Keep closed conversations**; see [administration](admin.md#retention). A workspace can also [move the messages of old closed conversations to file storage](admin.md#storage): that deletes nothing, and the stored messages are deleted with their conversation, by retention or when the contact is erased, and are in a contact's export. Every installation also deletes, by itself:

| What | After |
|---|---|
| Visitors who opened the widget but never wrote | 30 days |
| Expired sign-in sessions and links | Once expired |
| Files uploaded but never sent | 24 hours |
| Failed background jobs | 90 days |
| Reply email addresses (hashes) | 90 days after their email |

Deleted data stays in the database's Time Travel history for 30 days, and in any backup your operator made; see [backup and restore](../operations/backup-and-restore.md#what-a-restore-does-not-put-back).

## A person's request about their data

An installation admin who is a member of the workspace sees, on the visitor's contact card in the inbox:

- **Export data** downloads everything the workspace holds about them, as JSON: their details, conversations and messages, and the names and sizes of their files. Colleagues are shown only as "a colleague". Internal notes are left out, unless you tick **Export with notes**, because the export usually goes to the person it is about. If other contacts were [merged into this one](inbox.md#contacts-and-tags), their details as they were when merged are included, and their conversations are listed with this contact's.
- **Erase contact** deletes them, their conversations, messages and files, and their follow-up records, at once. It cannot be undone. Contacts merged into this one are erased with it; a contact that was merged into another cannot be erased alone, so erase the one it was merged into. If their address is on the list of addresses not to email, it stays there, so that they get no more email. The audit log records that an erasure happened, by ID only.

A person may have written from several browsers, or to several workspaces, each of which is a separate contact. Search each one.

## Replies by email

A reply a website visitor has not read is emailed to the address they gave, without a tick box: it is the answer to their own question, and the widget says under its email field that this happens. The owner of OpenChat has not had this wording checked by a lawyer for your country, so check it against your own rules, and turn the switch off under **Settings**, **Reply emails** if you would rather ask first. The address is the one the visitor typed and is not proven, which is why the email holds only your side of the conversation. Each email has an unsubscribe link, which stops these and follow-ups for that workspace.

On an installation that [receives answers by email](admin.md#answers-by-email), the visitor's answer comes in through Cloudflare Email Routing. The whole email is stored in the installation's own R2 bucket until it has been read into the conversation, normally seconds, and at most 7 days if that keeps failing. What is kept afterwards is the message, its attachments, and, when the answer came from another address than the contact's, that address. Each reply email is answered at an address of its own, of which only a hash is stored. It stops taking answers 90 days after its email was sent, and is deleted then, or sooner with the conversation.

## Email to your support address

When a website takes [email forwarded from your support address](admin.md#email-to-your-support-address), everyone who writes to that address is in OpenChat, not only people who used your website: their address, the name their mail app gives, the subject, what they wrote, including what they quoted in a first email, up to five attachments, and the addresses they copied in. Cloudflare Email Routing carries the email in, and the whole email waits in the installation's own R2 bucket until it has been read into the conversation, normally seconds, and at most 7 days if that keeps failing. Each sender is a contact, erased and exported as any other. Your team's and the assistant's replies, with their files, go to the customer by email through your email provider, and quote the customer's last message only when its sender was proven. Spam, email whose sender was not proven, is deleted after 30 days whatever your retention setting, with its sender's contact when nothing else holds it. For OpenChat Cloud, the privacy notice and data processing agreement are updated before this is turned on there.

## Messages from automation rules

A message an [automation rule](admin.md#sending-the-customer-a-message) sends is your business's, as your team's replies are: your supervisors wrote it, and it reaches the customer from your website, on the channel they used, with the same rules. It goes through the same services as a reply, and is kept, exported and erased with the conversation. Rules send at most 3 messages to a conversation in 24 hours. Mention in your privacy notice that customers may get automatic messages, if you use them.

## Follow-up emails

Sent only to visitors who gave an address and ticked the box to allow it, which is never ticked for them, whether the rule is an automation rule or an older one from the Reply emails page. Each email has an unsubscribe link, which works at once and for that workspace. Cloudflare Email Sending also refuses addresses that bounced or complained; OpenChat does not yet receive those reports itself.

## AI tools

A member can connect an AI tool, such as Claude or ChatGPT, to a workspace ([AI tools](ai-tools.md)). What it reads as that
member, including internal notes and contacts' names and addresses, goes to the company behind the tool, under the member's
or your company's agreement with it. OpenChat stores the tool's name, the address it returns to and when it was last used,
and hashes of its tokens. Erasing a contact in OpenChat does not erase what a tool already read. `MCP=off` turns this off.

## Webhooks

A webhook sends conversations, contacts' names and addresses, and messages to an address a supervisor chose, as they
happen ([webhooks](webhooks.md)). Internal notes go only if the webhook includes them. OpenChat keeps no copy of what
it sent: its list of attempts holds when, which event, and the answer, for 7 days. Once delivered, the data is in the
other system, and erasing a contact in OpenChat does not erase it there.

## Slack

With Slack connected ([admin guide](admin.md#slack)), a supervisor's chosen channel receives each new conversation of
that website: the customer's name, their messages, the team's replies and internal notes, and the names of files, as
they happen. Those copies are in the business's own Slack workspace, kept by Slack under the business's agreement with
Slack. OpenChat keeps only the channel and where each conversation's thread is. Deleting a conversation or erasing a
contact in OpenChat does not remove what is already in Slack; delete it there too. Say in your privacy notice that
conversations can be shared with your team's Slack.

Replies written in a thread come back into OpenChat as the member's own replies and notes. To know which member wrote
one, OpenChat asks Slack for the writer's email address each time and compares it with members' addresses; it does not
keep it. It reads only replies in the threads it started, never the rest of a channel. Slack's event IDs are kept a day,
so that an event Slack sends twice is acted on once.

## Your privacy notice

Tell visitors, in your website's privacy notice, that the chat is run by your company, what it keeps, for how long, and who to ask about it. If push is used, mention the relay. If the AI assistant answers visitors, say that an AI may answer, using Cloudflare Workers AI in your company's account. If a website shows its visitors, say that your team can see who is on the site and what is listed. The [legal drafts](../legal/README.md) for the project's own relay may help, but are not in force.
