# ADR-0034: WhatsApp message templates

**Status:** Accepted, 2026-12-11 (owner: "ok"), with the defaults it names.

## Context

[ADR-0026](0026-whatsapp-channel.md) connected WhatsApp and left templates for later: "Without templates, a business
cannot write first or after 24 hours. That is the main limit of the first version." It is on the README's roadmap,
and Tidio, Intercom and Crisp all send templates. For a shop it is the difference between answering a question the
same day and answering it at all: a customer who wrote on Friday evening cannot be answered on Monday morning.

What Meta imposes, as read on 2026-12-11 (check again when building; Meta changes these often):

- **Outside the 24-hour window, only a template.** A template is a message the business wrote and Meta approved in
  advance, with numbered or named variables (`{{1}}`, `{{order}}`). It is made in WhatsApp Manager, or through the
  Graph API on the WhatsApp Business Account (`/{waba-id}/message_templates`), and each language is approved
  separately.
- **Three categories, each priced.** *Marketing*, *utility* (about something the customer did, such as an order or a
  question they asked) and *authentication* (one-time codes). Since 1 July 2025 every delivered template is charged
  by category and the customer's country, to the business's own Meta account. Meta may move a template to another
  category when it reviews it.
- **Marketing has extra limits.** Marketing templates to US (+1) numbers have been paused since 1 April 2025, with no
  end announced. Meta also caps how many marketing messages one person receives from all businesses.
- **Consent.** WhatsApp's Business Policy requires the customer's opt-in before a business writes to them first.
  A customer who wrote to the business and is answered about their own question is the clearest case; a promotion is
  not.
- **Customers without a number.** Sending to a business-scoped user ID (BSUID) is supported from July 2026, for every
  template except authentication ones.
- **Testing.** Every Meta developer app has a free test number, with an approved `hello_world` template, that can send
  to up to five numbers the developer verifies.

What OpenChat has: a connection per website with the WABA ID and a token sealed with `DATA_ENCRYPTION_KEY`; a
`whatsapp.send` job with Meta's statuses and Try again; a composer that says the window has closed and does not send;
WhatsApp identities that map a customer to a contact.

## Decision

### 1. Templates come from Meta

OpenChat **reads** the connection's approved templates from the Graph API. They are made and edited in WhatsApp
Manager, where Meta's review, examples and category rules already are. OpenChat does not create, edit or delete
templates. *(Default. The alternative, an editor in OpenChat that submits to Meta, is a later step if asked for.)*

A new table `whatsapp_templates` keeps a copy per connection: name, language, category, status, and the components as
Meta gives them. It is refreshed when the picker opens and the copy is older than 5 minutes, and by a **Refresh**
button. Only `APPROVED` templates are offered. Sending checks the copy, and Meta refuses a template that has since
been paused or removed; the message then fails with Meta's reason, as a reply does.

A template OpenChat can fill in has variables only in its **text header and body**, and buttons that need no value
(quick replies, a fixed link, a phone number). Others, such as a media header, a link with a variable or a carousel,
are listed as **not supported yet** with the reason, so nobody wonders where they went.

### 2. Which templates are offered

**Utility templates only.** *(Default.)* Marketing and authentication templates are listed as not offered here.

- Utility is what an inbox needs: "We have an answer to your question", "Your order has shipped".
- Marketing needs a consent OpenChat does not record, is blocked for US numbers, and is closer to a campaign tool,
  which OpenChat is not.
- Authentication codes come from a business's own sign-in system, not from a person in an inbox.

*Alternative for the owner:* also offer marketing templates, with a tick each time ("This customer agreed to hear
from us on WhatsApp"), recorded in the audit log.

### 3. Where a member sends one

- **In a conversation whose window has closed.** Where the composer now says the window has closed, it offers
  **Send a template**: pick one, fill its variables, see the message as the customer will, send. The contact's name
  is offered for a variable but never filled in on its own.
- **To a WhatsApp contact with no open conversation.** The contact's page gets **Message on WhatsApp**, which starts a
  new conversation with a template, assigned to the member who sent it. It is offered only for a contact with a
  WhatsApp identity on a connection that is on: OpenChat never writes to a number typed in by hand, so it never
  writes to someone who has not written to the business first. *(Default.)*

The template goes in as the member's message, with the filled-in text as its content and the template's name,
language and category in its metadata, so the inbox, the apps, search, export and webhooks see an ordinary message
marked as a template. The `whatsapp.send` job sends it with `type: template`. Statuses, failure and Try again work as
for a reply. A template does not open the window: the customer's answer does, and then the member replies as usual.

The AI assistant never sends a template. Internal notes never go out, as always.

### 4. Who may, and how many

- **Any member who can reply** may send a template, as they may reply. *(Default. Alternative: supervisors only.)*
- **Limits, because each template costs the business money:** 30 a minute per member, and a daily allowance per
  workspace, 500 by default, set like the other [abuse limits](../../operations/abuse-limits.md)
  (`--whatsapp-templates-per-workspace-per-day`). An API key counts as its member.
- A new **WhatsApp templates sent** line in Analytics, by category, so a business can match it to Meta's bill.

### 5. Data and API

- Migration: `whatsapp_templates` (expand only). Template messages need no new column.
- `GET /workspaces/{id}/websites/{websiteId}/whatsapp/templates`, with `refresh=true`.
- `POST /workspaces/{id}/conversations/{conversationId}/whatsapp/template` and
  `POST /workspaces/{id}/contacts/{contactId}/whatsapp/template`, each with `templateId` and `variables`. The second
  answers with the new conversation.
- API minor version bump.

### 6. Cloud and privacy

On OpenChat Cloud a conversation started with a template counts towards the plan's conversations, as any other
does. The privacy documents already say that a business that connects WhatsApp sends its messages through Meta.
Writing first to a customer who wrote before is the business's choice under its own contract with Meta, and the
guide says that opt-in is the business's responsibility. The owner should check whether the terms or DPA need a line
before Cloud turns this on.

### What it does not do

- No broadcasts, campaigns, lists or scheduled sends. One template, to one person, by one member.
- No template editor, and no media headers, in the first version.
- Messenger and Instagram have their own rule for writing after 24 hours (message tags, such as `HUMAN_AGENT` for
  7 days). That is a separate decision.

## Steps

1. **Read and show.** `whatsapp_templates`, reading from the Graph API, the picker with preview in the dashboard,
   the unsupported reasons, and the guide page on making a template in WhatsApp Manager.
2. **Send.** In a closed conversation, and to a contact from their page; the send job's template path; limits;
   Analytics; webhooks and search see it as a message.
3. **The apps,** in the private repository: Send a template in a closed conversation, and the template mark. Needs a
   store build.

**Step 2 as built.** Sending takes `templateId` with `header` and `body` values by variable name, rather than one
`variables` object, since a header and a body can both have a `{{1}}`. A template sent in a resolved conversation opens
it again, so that the customer's answer comes back to it. In the dashboard a contact is always reached through one of
their conversations, where **Templates** sends in that conversation, so the contact route has no button there: it serves
the API and the apps. A contact who wrote on several connected numbers is written to through the newest one. The
Analytics line counts templates sent in the period whichever conversation they went in, not failed ones.

Each step is tested on real Cloudflare with Meta's test number and its `hello_world` template, sent to a verified
phone, before it is called done.

## Consequences

- A business can answer a customer the next day, and follow up on their own question, which is what most support
  inboxes need from WhatsApp.
- A member can now spend the business's money with Meta. The daily allowance, the per-member limit, the audit log and
  the Analytics line keep that visible and bounded.
- Templates are made in WhatsApp Manager, a second place to go. The guide walks through it; an editor in OpenChat can
  follow if businesses ask for it.
- Marketing stays out unless the owner chooses otherwise, which keeps OpenChat an inbox and not a campaign tool.
- `known-issues.md` loses "cannot write first or after 24 hours" and gains the template limits above.
