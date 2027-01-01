# Administration

For installation admins. The first admin is the person `oc deploy` set up. Admin pages are in the dashboard under **Settings**, in the **Administration** group: **Accounts**, **Workspaces**, **Failed jobs** and **Audit log**.

Being an admin lets you change settings, not read conversations. To read a workspace's conversations, add yourself to it on the Accounts page, which the audit log records.

## People

**Accounts** is every account on the installation, across all workspaces, and only installation admins see it. **Team**, in the **Workspace** group, is the people in that workspace with their roles, and every member sees it. You add someone under Accounts, then give them a role in a workspace; they then appear under that workspace's Team.

**Add someone.** Enter their name and email, then **Add**. OpenChat emails them how to sign in: with a code by email, or with a password they choose from a link that lasts seven days. Then add them to a workspace, as an agent or a supervisor. Without a workspace they can sign in but see nothing.

**On OpenChat Cloud, adding someone invites them.** They are listed under **Invited** until they accept, by choosing a password from the link in their email, which lasts seven days. Choose their workspaces and roles while they are invited: they join them when they accept. **Send again** sends a new link, up to three times; **Withdraw** stops the link working. An invitation that is not accepted ends after seven days. Cloud never says whether an address already has an account somewhere else: only the person invited is told.

This needs email. Without it, run `pnpm oc recover --env <name> --email <address>` on the computer you deploy from, which prints a reset link to pass on yourself.

**Find someone.** Search by part of a name or email, and use **All**, **Admins** and **Deactivated** to narrow the list. You come first. Click a person to see their workspaces and what you can change. A long list shows 100 at a time, with **Load more** below.

Making someone an admin, and removing your own admin role, ask you to confirm.

For each person you can:

| Action | What it does |
|---|---|
| **Add to workspace**, and change the role | Agent or supervisor, for each workspace. See [roles](README.md#how-it-fits-together) |
| **Remove** from a workspace | Ends their access there. Their messages keep their name, and the API keys they made are revoked. Undo by adding them again; anything that used a key needs a new one |
| **Make admin**, **Remove admin role** | Gives or takes the admin role. Be sparing: every admin has power over every workspace |
| **Deactivate account** | Signs them out everywhere and stops them signing in. Their messages stay, with their name, and the API keys they made are revoked. **Reactivate account** undoes it, except for the keys |
| **Remove single sign-on link** | Shown for someone who signed in through your company's own provider. Ends those sessions, and lets whoever has their address there next sign in to this account. Use it when a person's account at the provider was made again. See [single sign-on](../operations/single-sign-on.md) |

Nobody can delete an account. That keeps the history of who said what. A former colleague's name cannot be erased yet; see [known issues](../known-issues.md).

## Workspaces

Choose a workspace under **Workspace to manage**. Creating one with **Create workspace** does not add you to it. **General** holds its name and how long it keeps conversations, and **Websites** its websites. Push notifications, for the whole installation, are at the foot of the page.

### Websites

Each website has its own chat button. Websites are on a workspace's **Websites** tab here, and, for a workspace you belong to, under **Settings**, **Websites**, where members who are not admins can copy the code and nothing more. **Add website** with a name and its **allowed origins**: the exact addresses of the sites it may appear on, one per line, such as `https://www.company.com`. No paths and no wildcards. The widget refuses to load anywhere else.

Choose **Settings** beside a website to open it. **Install** has the code to paste into the site, with **Copy code**; **Appearance** the colour, welcome message and language, beside a sketch of the widget; **Chat** what it asks of visitors; **Greetings** (see below); **Opening hours**; **WhatsApp** the website's WhatsApp number, saved on its own (see below); and **Details** the name and allowed origins. **Save changes** saves every other tab at once. See [the website widget](widget.md) for installing, and for these settings:

| Setting | Choices |
|---|---|
| Welcome message | Up to 500 characters, shown as written, in any language |
| Welcome flow | None by default. A [flow](#flows) that greets a visitor with no conversation in progress when they open the chat, in place of the welcome message. Shown to supervisors, who can list flows |
| Colour | The chat button, the panel's header, and the visitor's messages. Without one, OpenChat's blue, `#0a57f5` |
| Ask for an email | **Never**, **Offer it, after the first message**, or **Before the first message**. A new website starts on **Before the first message** |
| Widget language | **Automatic**, or one of thirteen languages, including Arabic and Hebrew, which read right to left |
| Show "Powered by OpenChat" | On by default. A small line at the bottom of the chat window, with a link to openchat.run. Shown ticked and greyed out when whoever runs the installation requires it for the workspace, and not shown at all when they turned it off for everyone with the Worker variable `WIDGET_CREDIT` set to `off` |
| Show agents' names to visitors | Off by default, so visitors see "Support", in their language |
| Ask visitors to rate a resolved conversation | On by default. The widget asks for a thumbs up or down, and a comment if they wish |
| Opening hours | Off by default. A time zone, and for each day of the week either closed or one period, such as 09:00 to 17:00. See below |
| Check that new visitors are people | Cloudflare Turnstile, when a new visitor first writes. Needs keys set at deploy time |

The widget picks up a change within a minute.

**If a chat stops for the day.** A website takes a limited number of visitor messages in a day, 20,000 unless whoever runs the installation changed it, so that a flood cannot fill the database. At the limit, visitors are asked to try again later, and the workspace's supervisors get one email saying until when. Your team can still reply, and other websites and channels are not affected. See [abuse limits](../operations/abuse-limits.md).

**Opening hours.** Without them, the widget says "We are online" whenever a member who is not away has the dashboard or the app open. With them, it does so only inside the hours. Outside them it says the team is away, whoever is connected, and when it is back: "We are back at 9:00 AM" today, or "We are back Monday at 9:00 AM", on the visitor's own clock and in the widget's language. Visitors can still write, messages and notifications arrive as always, and the AI assistant still answers if it is on. To stay open until midnight, set the closing time to 00:00. Each day has one period, and a period cannot run past midnight.

### Greetings

A greeting is a message from the website that appears above the chat button once a visitor has been on a page for a while, such as "Questions about our plans? We're here" on your pricing page. Add up to 10 on a website's **Greetings** tab. For each, choose:

- **Message**: up to 300 characters, shown as written. Greetings are not translated, so write them in your site's language.
- **Show on**: **Every page**, **Pages whose path starts with** a path such as `/pricing`, or **One page**. Paths are compared without the query or fragment.
- **After (seconds)**: 0 to 600. 10 by default.
- **Only while someone is online**, if you would rather not invite a chat nobody can answer now.
- **Then start a flow**, if you like: the [flow's](#flows) first messages and question show after the greeting, and run once the visitor answers.

The widget shows the first greeting in the list that fits the page and the visitor has not seen, at most one a page, and none to a visitor already talking to your team. Use **Move up** and **Move down** to put more specific greetings first. Each visitor sees each greeting once; change its words and they see it again.

Nothing is stored about a greeting a visitor ignores. If they answer, the conversation starts with the greeting, marked **Greeting** in the inbox, and arrives as a new conversation as usual. Under **Analytics**, supervisors see how many conversations each greeting started, and how many of those the team answered.

### Visitors on the site

On a website's **Chat** tab, **Show visitors on the site** puts everyone who has the website open now under **Contacts**, **On your site now**, for every member of the workspace: the page they are on, how long they have been on the site, how many pages they have seen, the site they came from (its name only), their country, their browser's language, whether they are on a phone, and their name and conversation if they have written before. It changes as they move around, and they leave the list a few seconds after closing the page. Members can also write to a visitor from there, which opens the chat on their page ([inbox guide](inbox.md)). It is off until you turn it on.

- **Nothing is stored.** The list is held in memory by one Cloudflare Durable Object for the website, and is gone when the last visitor leaves. No row, log or history is kept about anyone who has not written, and the IP address is not kept. Their browser keeps the visit's start, page count and referring site in session storage, which ends with the tab.
- **Not listed:** visitors on a page with `data-consent="pending"` until it calls `grantConsent()`, browsers that send Global Privacy Control, and anyone past the first 5,000 open tabs. The page shows the 500 most recent, with the total.
- **Your privacy notice** should say that the team can see who is on the site and these details, as it covers the chat itself. See [privacy and data](privacy.md#visitors-on-the-site).
- **Cost.** Each page view opens a connection to Cloudflare, about one to two million Durable Object requests a month for a million page views, beyond what the chat uses. On Workers Paid that is roughly US$0.15 to US$0.30 past the included million.

Whoever runs the installation can turn it off for every website with the Worker variable `VISITOR_LIST` set to `off`, or with `VISITOR_PAGE=off`, which also stops reporting a conversation's page. That page then says so.

### Connecting WhatsApp

> **New.** OpenChat cannot yet write to a customer first, or more than 24 hours after their last message, which needs Meta's template messages ([ADR-0026](../architecture/decisions/0026-whatsapp-channel.md)).

A website can have one WhatsApp Business number. Customers who write to it reach the inbox as that website's conversations, marked **WhatsApp** ([the inbox guide](inbox.md#whatsapp)). Members reply as on the website, and the website's assistant answers when it is on. OpenChat uses Meta's official WhatsApp Cloud API with the business's own Meta account, so Meta bills the business for its messages directly: since October 2026, replies are charged per message after 1,000 free a month for each number. OpenChat adds nothing.

The installation must have a `DATA_ENCRYPTION_KEY`, which `pnpm oc deploy` and the Deploy to Cloudflare button create. The tab says so if it is missing.

In Meta's dashboard, about half an hour the first time:

1. In [Meta for Developers](https://developers.facebook.com/apps), create an app of the **Business** type, connected to your business portfolio, and add the **WhatsApp** product. Meta gives a free test number to try it with.
2. Under **WhatsApp**, **API Setup**, note the **Phone number ID** and the **WhatsApp Business Account ID**. To use your own number, add and verify it there.
3. In [Business settings](https://business.facebook.com/settings), under **Users**, **System users**, add a system user, give it the app and the WhatsApp account, and **Generate new token** for the app, with the permissions `whatsapp_business_messaging` and `whatsapp_business_management`, set never to expire. A token from the API Setup page lasts 24 hours, so do not use it.
4. Under the app's **App settings**, **Basic**, show and copy the **App secret**.

In OpenChat, open the website's **WhatsApp** tab, paste the four values and choose **Connect**. OpenChat checks them with Meta, which must answer, and keeps nothing if Meta refuses them. It subscribes the app to the WhatsApp account's webhooks too. The access token and the app secret are stored encrypted and never shown again: leave their fields empty to keep them, or paste a new one to replace it.

Then tell Meta where to send messages. The tab shows a **Callback URL** and a **Verify token**. In the Meta app, under **WhatsApp**, **Configuration**, choose **Edit** beside the webhook, paste both, choose **Verify and save**, and **Subscribe** to the `messages` field.

A number can be connected to one website at a time. **Receive messages from this number** turns it off without forgetting the keys. **Disconnect** deletes the keys. Each change is in the audit log.

#### Message templates

After 24 hours, WhatsApp lets a business write to a customer only with a **template**: a message Meta approved in advance ([ADR-0034](../architecture/decisions/0034-whatsapp-templates.md)). Templates are made in Meta's [WhatsApp Manager](https://business.facebook.com/wa/manage/message-templates/), not in OpenChat, and each language is approved separately, usually within minutes.

1. In WhatsApp Manager, under **Message templates**, choose **Create template**, and the category **Utility**: a message about something the customer asked or did, such as "We have an answer to your question". OpenChat offers only utility templates.
2. Write the text. A variable, such as `{{1}}` or `{{name}}`, is filled in by the member who sends it. Put variables only in a text header and the body. Buttons can be quick replies, a fixed link or a phone number.
3. Submit it. Once Meta approves it, it appears in OpenChat within five minutes, or at once with **Refresh**.

In a WhatsApp conversation whose 24 hours have passed, **Templates** under the composer lists the website's templates, with a box for each variable and the message as the customer will see it. Templates OpenChat cannot send are listed apart, each with the reason, such as a header with a photo, or a marketing template. Fill in every variable, check the preview, and **Send template**: it goes in as your message, marked **Template**, with Sent, Delivered and Read as for a reply, and the conversation opens again if it was resolved. When the customer answers, the 24 hours start again and you reply as usual. The contact's name is offered for a variable, but never filled in on its own.

Meta charges the business for each template it delivers, by category and country. Analytics shows how many were sent in the period, to compare with Meta's bill. Each member can send 30 a minute, and a workspace 500 a day unless the installation changes it ([abuse limits](../operations/abuse-limits.md)). Only write to customers who expect to hear from you on WhatsApp: that is the business's responsibility under its contract with Meta.

Through the API, `POST /workspaces/{id}/contacts/{contactId}/whatsapp/template` writes first to a contact who wrote on WhatsApp before, in a new conversation assigned to the sender. OpenChat never writes to a number typed in.

### Connecting Messenger

A website can have one Facebook Page. People who message the Page on Messenger reach the inbox as that website's conversations, with its assistant, translation and opening hours, and the team replies to them there for 24 hours after their last message ([ADR-0027](../architecture/decisions/0027-messenger-channel.md)). Replies typed in Meta Business Suite show in the conversation too. Messenger is free: Meta does not charge for replies.

As for WhatsApp, the installation needs a `DATA_ENCRYPTION_KEY`.

In Meta's dashboard:

1. In [Meta for Developers](https://developers.facebook.com/apps), create an app of the **Business** type, connected to the business portfolio that owns the Page, and add the **Messenger** use case. An app made for WhatsApp can be used too.
2. In [Business settings](https://business.facebook.com/settings), under **Users**, **System users**, give a system user the app and the Page, with at least **Messages and calls** and **Community activity**, and **Generate new token** for the app with `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement` and `pages_show_list`, set never to expire. Without `pages_read_engagement`, Meta does not let the token read its own Page, and OpenChat cannot check it. Then get the **Page** token from it: open [Graph API Explorer](https://developers.facebook.com/tools/explorer), paste the system user's token, and request `me/accounts`: the `access_token` beside your Page is the Page access token, and `id` is the **Page ID**. A user's own token will not do; OpenChat checks that the token belongs to the Page.
3. Under the app's **App settings**, **Basic**, show and copy the **App secret**.

In OpenChat, open the website's **Messenger** tab, paste the Page ID, the Page access token and the app secret, and choose **Connect**. OpenChat checks them with Meta and keeps nothing if Meta refuses them. It also subscribes the Page to the app's webhook fields itself (`messages`, `message_deliveries`, `message_reads`, `message_echoes`, `messaging_postbacks` and `message_reactions`). The token and the app secret are stored encrypted and never shown again.

Then tell Meta where to send messages. The tab shows a **Callback URL** and a **Verify token**. In the Meta app, under **Messenger**, **Settings** (or **Webhooks**), add the callback URL with the verify token and choose **Verify and save**. Then subscribe the app to the same fields: `messages`, `messaging_postbacks`, `message_reactions`, `message_echoes`, `message_deliveries` and `message_reads`.

**Publish the Meta app.** While it is unpublished, Meta sends only messages from people with a role on the app. Under **App settings**, **Basic**, add a **Privacy policy URL**, then choose **Publish**. No App Review is needed for your own Page: on 1 December 2026, a message from someone with no role on a published app, with no review, reached OpenChat.

Each new customer becomes a contact, named from their Messenger profile when Meta allows it. Messenger does not share their email or phone, so a contact from Messenger is never joined to one from the widget or WhatsApp.

A Page can be connected to one website at a time. **Receive messages from this Page** turns it off without forgetting the keys. **Disconnect** unsubscribes the Page from the app, if Meta allows it, and deletes the keys. Each change is in the audit log.

### Connecting Instagram

Direct messages to an Instagram account can reach the same website's inbox, through the Facebook Page the account is linked to ([ADR-0028](../architecture/decisions/0028-instagram-channel.md)). Connect Messenger first, as above: Instagram uses the Page's token and app.

Replies from OpenChat use the Page's token, so it needs no more permissions than receiving does.

1. The Instagram account must be a **professional** account (business or creator) linked to the Page. In the Instagram app, under **Settings and activity**, **Account type and tools**, **Messaging tools**, **Message controls**, turn on **Allow access to messages** (as of December 2026; Meta moves it from time to time). It is only in the phone app.
2. In [Business settings](https://business.facebook.com/settings), give the system user the Instagram account as well as the Page, and **Generate new token** again with `instagram_basic` and `instagram_manage_messages` added to the Messenger permissions (Meta adds `business_management` with them). Get the Page access token from it as before, and paste it on the website's **Messenger & Instagram** tab, replacing the old one.
3. Choose **Turn on Instagram**. OpenChat asks Meta for the account linked to the Page and checks that the token can read its messages. If Meta names no account, or refuses, it says which, and nothing changes.
4. In the Meta app, under **Instagram**, **Webhooks** (in some dashboards, **Messenger**, **Instagram settings**), add the same callback URL and verify token as for Messenger, and subscribe to `messages`, `messaging_seen`, `message_reactions`, `messaging_postbacks` and `messaging_referral`.

**App Review is needed before customers get through.** Unlike Messenger, Meta sends Instagram messages from people with no role on the app only once the app has Advanced Access to `instagram_manage_messages`, granted through App Review, which needs your business to be verified ([test of 2 December 2026](../architecture/decisions/0028-instagram-channel.md)). Until then, only messages from people with a role on the app, such as its admins and testers, arrive. In the Meta app, open **App Review**, **Permissions and features**, and request Advanced Access to `instagram_manage_messages` (Meta also asks for `business_management`). Meta asks, for each permission, how the app uses it and for a screencast of a message arriving in OpenChat and a reply reaching Instagram, then about how your business handles data and how a reviewer can test it. Meta says most reviews take up to 20 days.

An Instagram account can be connected to one website at a time. **Turn off Instagram** stops its messages without forgetting the account. Messenger cannot be turned off while Instagram is on.

### Connecting Telegram

A website can have one Telegram bot. People who write to the bot reach the inbox as that website's conversations, marked **Telegram**, with its translation, teams and opening hours ([ADR-0036](../architecture/decisions/0036-telegram-channel.md)). Telegram needs no business verification or review, so this takes a few minutes.

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and choose a name and a username ending in `bot`. BotFather answers with a token such as `123456789:AA…`. Keep it secret: whoever has it controls the bot.
2. Still in BotFather, send `/setjoingroups` and choose **Disable**, so nobody adds the bot to a group. OpenChat reads only one-to-one chats. You can also give the bot a description, a picture and a privacy policy (`/setdescription`, `/setuserpic`, `/setprivacypolicy`); without a privacy policy of your own, Telegram's standard one for bots applies.
3. In OpenChat, open the website's **Telegram** tab, paste the token, and choose **Connect**. OpenChat checks it with Telegram and points the bot's webhook at your installation. There is nothing to paste back into Telegram.

A bot sends its messages to one place only. If yours already sends them somewhere else, such as another tool, OpenChat says so and connects only when you choose **Connect anyway**; the other place then stops receiving them. To keep both, make a new bot for OpenChat.

The tab shows the bot's link, `https://t.me/<username>`, to put on your website or in emails, and says whether Telegram is delivering the bot's messages. A link with `?start=` and a word of your own, such as `https://t.me/shop_help_bot?start=pricing`, tells you where a customer came from: the conversation shows it when they tap **Start**.

Each customer becomes a contact named as on Telegram. Telegram does not share their email or phone number, unless they send you their own contact card, whose number then goes on the contact. Their app's language sets the conversation's language for [translation](#automatic-translation). An edit they make shows as a new line with the new text, and the original stays. Locations, polls, animated stickers and other things OpenChat cannot show are a line saying so, to be seen in Telegram. A file is kept up to 20 MB, which is all a bot may download.

Replies go to the customer in Telegram, as plain text, so nothing typed is read as formatting; a long one is split at Telegram's 4,096 characters, and files go after it, a JPEG or PNG photo as a photo and anything else as a file. The website's [AI assistant](#the-ai-assistant) answers there too, and replies can be [translated](#automatic-translation). Telegram has no 24-hour window: the team can reply at any time, unless the customer has blocked the bot. Then the conversation says so, only internal notes can be added, and replies are taken again once they start the bot. Telegram tells a bot nothing about delivery or reading, so a reply shows **Sent** at most. One that failed says why, Telegram's own words if Telegram refused it, with **Try again**.

Turning **Receive messages from this bot** off removes the webhook, and Telegram keeps the customers' messages for up to 24 hours, delivering them when it is turned on again. **Disconnect** deletes the token. If you think someone else has the token, send `/revoke` to BotFather and paste the new token into the tab.

### Email to your support address

A website can take the email your customers send to your support address, such as `support@company.com`. Each email becomes a conversation in the inbox, marked **Email**, with its subject, and gets the website's assistant, translation and opening hours. Your replies go to the customer by email. You keep your mail host: you forward the support address to an address OpenChat gives the website.

An installation admin turns it on in the website's **Email** tab, which shows the address to forward to, `inbox+…@`. On your own installation it needs Cloudflare Email Sending and one more option at deploy, in the same way as [answers by email](#answers-by-email):

```sh
pnpm oc deploy --env production --cloudflare-email --email-from no-reply@mail.company.com --inbox-email inbox@mail.company.com
```

The deploy adds one Email Routing rule for that address, and **Subaddressing** must be on for its domain. The name before the `@` can be at most 31 characters. `--inbox-email none` turns it off again. OpenChat Cloud's address is on `openchat.run`.

- **Forwarding from Gmail or Google Workspace.** In Gmail's **Settings**, **Forwarding and POP/IMAP**, enter the address, choose to forward a copy, and save. Gmail emails a confirmation link to the address, and the **Email** tab shows it for a day, if the support address you entered is the Gmail address you forward from: open it while signed in to that Gmail account. A confirmation for any other Gmail account is not shown, because anyone can ask Gmail to forward to your address. Gmail may show that it is forwarding all mail before you confirm. To forward only some mail, turn forwarding of all mail off after confirming and use a filter with **Forward it to**. Seen working with a personal Gmail account. Google Workspace has not been tried.
- **Forwarding from Microsoft 365 or Outlook.** In **Settings**, **Mail**, **Forwarding**, enter the address. Microsoft 365 blocks forwarding outside the organisation unless an administrator allows it. Not yet tried.
- **Checking it.** The tab shows when the last email arrived. Send one to your support address.
- **Threads.** An email that answers one already in a conversation, by its `In-Reply-To` or `References`, joins that conversation and opens it again, without what the mail app quoted. A new email from the same person starts a new conversation. A first email keeps its whole text, since what it quotes was never in OpenChat.
- **Who sent it.** Each sender gets a contact of their own, by address, and replies always go to that address: nothing typed in the chat, or given to a flow, changes it, even after a merge. It is never joined to a contact made by a widget visitor who typed the same address, because nothing proved that address. Messages show who was copied (Cc). Copied people get nothing from OpenChat.
- **Unproven senders and Spam.** An email's `From` can be forged. When the sender's mail server did not prove it, by DKIM or DMARC, the message says **Sender not proven**, and a new conversation from that sender goes to **Spam**, a folder in the inbox with a count of its own. Spam is left out of every other count, notifications, the assistant, translation and Analytics, and is deleted after 30 days. **Not spam** moves it to the inbox and trusts the sender: their later email goes to the inbox, still marked. **Mark as spam** does the reverse, on any email conversation. Email forwarded by Gmail keeps its proof.
- **Replies.** Each reply, and each answer by the assistant, is emailed to the customer at once, from your workspace's name at the installation's sending address, with `Re:` and the subject, in the same thread in their mail app. Their answer comes back to the website's address and joins the conversation. The email shows the writer's name if the website shows names, and quotes the customer's last message only when its sender was proven and is the customer, not someone else in the thread. The assistant, flows and rules for the customer's messages act only on such messages too; the team answers the rest. Files go as attachments, at most 10 MB together; the composer refuses more. Internal notes never go. A reply that could not be sent says **Not sent** and why, with **Try again**. An address on **Addresses not to email** gets nothing. Copied people (Cc) get nothing either.
- **What is not taken.** Automatic email, such as out-of-office replies and mailing lists. Email from the installation's own addresses. Email over 10 MiB. More than 500 proven emails a day to one website, or 100 whose sender was not proven, counted apart. More than 30 an hour or 100 a day from one sender, or 100 a day from one company's domain (not from shared services such as Gmail or Outlook.com). What is refused for its sender does not count towards the website's 500. When a website reaches the 500, its workspace's supervisors get one email saying so, and email is taken again the next day. Email to an address that was replaced or removed.
- **New address.** If spam finds the address, **New address** makes another, and the old one stops at once. Change your forward to the new one. **Turn off email** stops it for good. The conversations it brought stay either way.

### Retention

**Keep closed conversations** decides how long resolved and archived conversations stay: **Forever**, the default, or 30 days to two years after their last message. Once one is older, it is deleted with its messages and files, within the hour, and cannot be recovered from OpenChat. Contacts left with no conversations go too. Open and pending conversations are never deleted this way. Each run is in the audit log.

Shortening it asks you to confirm, because older conversations start going within the hour. See [privacy and data](privacy.md#how-long-data-is-kept).

### Storage

**Move the messages of closed conversations to storage** keeps the database small without deleting anything: **Never**, the default, or 30 days to two years after a conversation's last message. Once a resolved or archived conversation is older, its messages move out of the database into file storage, within a few hours. The conversation stays in the inbox, and opens and reads as before, with a line under the stored messages saying that they are in storage.

A stored message can no longer be:

- **translated**, or **sent again** after a failed delivery;
- **found by search** on its words. Search by the contact's name or email still finds the conversation;
- **learned from** by the assistant, or quoted in an email reply.

Messages with files, and WhatsApp template messages, stay in the database. When someone writes in a stored conversation again, the new messages are in the database as usual, and nothing is moved back. Setting it to **Never** stops further moves; what has moved stays in storage. Each run is in the audit log.

It suits an installation with a long history that is nearing the database's size limit. Conversations with many messages give back most of their space, and those with one or two give back a little over half. To delete old conversations instead, use [retention](#retention): a conversation deleted by retention, or with its contact, loses its stored messages too.

### Push notifications

Shows whether the installation is connected to a notification relay, and how many phones have registered. **Disconnect and erase** turns push off for everyone, and asks the relay to erase what it holds about the installation: its address, its workspace names, and an ID for each phone. **Reconnect** turns it back on.

## Slack

A supervisor can post a workspace's conversations to its team's Slack ([ADR-0039](../architecture/decisions/0039-slack-integration.md)). It is under **Integrations**. The installation's operator must first create its Slack app and give it to `oc deploy` ([deployment](../operations/deployment.md)); until then the Slack card says it is not set up.

1. Choose **Add to Slack**. Slack asks which Slack workspace, and shows what OpenChat may do: post, see and join public channels, read the threads it starts, and see people's names and email addresses. Choose **Allow**. You come back to Integrations. A Slack workspace connects to one OpenChat workspace; adding again replaces the connection.
2. For each website, choose a public channel, or **Not posted**. OpenChat joins the channel itself.

From then on each new conversation of that website appears in its channel: who it is with, where it came in (the website, WhatsApp, email, …), the customer's first message, the buttons **Assign to me** and **Resolve**, and **Open in OpenChat**, which opens it in the right workspace. Everything after it goes in that message's thread, in order: the customer's messages, the team's and the AI assistant's replies, internal notes, marked as notes, and a short line for each change of assignee or status. Files show as their names, linked to the conversation; they are not uploaded to Slack. Spam is not posted.

**Answering from Slack.** Reply in the conversation's thread and the reply goes to the customer, on whatever channel the conversation is on, as if you had written it in OpenChat: the same rules apply, such as WhatsApp's 24 hours. Start the reply with `note:` and it becomes an internal note instead. The buttons work the same way: **Assign to me** gives you the conversation, **Resolve** resolves it, with your role's rules.

OpenChat knows who you are by email: the email address of your Slack account must be the one of an active member of this OpenChat workspace. You must also belong to the connected Slack workspace, with your address confirmed there: people of another company, in a channel you share with them, cannot answer from Slack. If it is not, nothing is sent and Slack tells you so, where only you see it. If a reply cannot be sent, for example because WhatsApp's 24 hours are over, OpenChat says why in the thread. Files added in Slack are not sent; attach them in OpenChat. Only replies in threads OpenChat started are read: the rest of the channel is not. Edits and deletions in Slack change nothing in OpenChat. Every reply, note and button press from Slack is in the [audit log](#audit-log) as yours, from Slack.

**Disconnect** stops posting, revokes OpenChat's access in Slack and forgets its channels. Messages already in Slack stay there, as Slack's; see the [privacy guide](privacy.md#slack). If someone removes the OpenChat app in Slack, Slack tells OpenChat, which disconnects and says so in the audit log. Connecting, disconnecting and channel changes are in the audit log too.

## Replies by email

A visitor who closes your website does not see your reply until they come back. So a reply they have not read is emailed to them, if they gave an email address. This is on for every workspace. A supervisor turns it off, or changes the wait, under **Settings**, **Reply emails**, **Replies by email**.

- **When.** A visitor who has left the chat gets the email a minute or two after the reply. One who still has the chat open in a browser, with the reply unread, gets it after the wait you set, 5 minutes unless you change it. A visitor who has read the reply gets no email.
- **What is in it.** The unread replies from your team and from the AI assistant, each under its writer's name, or your workspace's name if the website does not show names. Replies sent close together go in one email. Files are listed by name and are not attached. It never has an internal note, and never what the visitor wrote, because their address was typed in and not proven.
- **Who gets it.** Website visitors who gave an email address, whether or not they ticked the follow-up box. The widget tells them so under its email field. WhatsApp, Messenger and Instagram customers get their replies there, not by email.
- **Stopping.** Every email has an unsubscribe link. An address on **Addresses not to email** gets none. A conversation gets at most 20 of these emails a day.
- **Answering.** The visitor answers by going back to the chat on your website, or, on an installation [set up to receive email](#answers-by-email), by replying to the email.

### Answers by email

When the installation has a reply address, a visitor can answer a reply email from their mail app, and the answer appears in the same conversation as a message from them, marked **Sent by email**. OpenChat Cloud has one. On your own installation it needs Cloudflare Email Sending and one more option at deploy:

```sh
pnpm oc deploy --env production --cloudflare-email --email-from no-reply@mail.company.com --reply-email reply@mail.company.com
```

The deploy adds one Email Routing rule that sends that address to the installation's Worker, and touches no other rule. Then, once, in the Cloudflare dashboard, under **Email Routing** for the domain, **Settings**, turn on **Subaddressing**: each email is answered at an address of its own, `reply+…@`, and without subaddressing Cloudflare refuses them all. The name before the `@` can be at most 11 characters. `--reply-email none` turns it off again.

- **What arrives.** The text the visitor wrote, without what their mail app quoted beneath it. When it is not certain where the quote starts, more is kept, not less. Up to five attachments of the kinds the widget takes; the message says how many others were not kept.
- **A resolved conversation opens again,** your team is notified, and the AI assistant answers if it is answering that conversation, as for a message written on the website. Your reply then goes back by email after the wait.
- **From another address.** People answer from a different address than the one they typed, and forward email to colleagues. The answer is accepted from whoever holds the email, and when the sender's address is not the contact's, the message shows it. That address is what the email claimed, not proof of who wrote it. Reply emails still go only to the contact's own address.
- **What is not taken.** Automatic email, such as an out-of-office reply. Email over 10 MiB. More than 30 emails an hour to one reply address. Answers to a conversation that has been deleted. Answers to a reply email sent more than 90 days earlier: each reply email has its own address, which stops working then, so the customer writes in again.
- **Without a reply address,** as on an installation that sends with Resend, reply emails still go out and say that answers to them are not read.

When a reply has gone by email, the follow-up email for that same reply is not sent.

## Response-time targets

A supervisor sets how quickly the team promises to answer, under **Settings**, **Response times** ([ADR-0041](../architecture/decisions/0041-response-time-targets.md)). A target has up to three times, each from 1 minute to 30 days, or none:

- **First reply**: from the customer's first message to the team's first reply.
- **Next reply**: from a customer's message that follows the team's reply, to the team's next reply.
- **Resolve**: from the conversation starting, or being reopened, to it being resolved. Time while it is **pending** does not count.

A reply is a public message from a person in your team. Internal notes, the AI assistant, greetings and rules' messages are not; while the assistant is answering, the reply clock waits, and starts when it hands over. Times count only within the website's opening hours, when it has them, and all hours otherwise.

A target covers every conversation, or only some: tick websites, channels, teams and priorities. Ticked boxes in one group mean any of them, and every group ticked must match. A conversation takes the first target in the list that covers it, so put narrow targets (urgent, say) above broad ones, with ↑ and ↓. Switch a target off without deleting it. A workspace has up to 20 targets. When a conversation's team or priority changes, it may take another target, and its clocks are worked out again from its messages.

Each clock is met or missed once, and the conversation shows which (see [the inbox](inbox.md#finding-conversations)). Changes to targets are in the audit log. API keys can read targets but not change them.

To act on a miss, write an [automation rule](#automations) **When a response-time target is missed**: for example, assign it to a lead, add the tag **Late**, or add a note. Give it a **warning** to act that long before the clock is due instead ("15 minutes before the first reply is due"), and a **Response time** condition to act on some kinds of clock only. A rule acts once for each clock, on open and pending conversations, and never for a clock due before the rule was saved. A [webhook](webhooks.md) can also be told of each miss, and [Analytics](inbox.md#analytics) counts them.

## Automations

A supervisor finds **Automations** in the sidebar ([ADR-0040](../architecture/decisions/0040-automation-rules.md)). An automation rule reads as a sentence: **When** something happens, **if** some conditions hold, **then** do one to five things, in order.

- **When**: a conversation starts (after the routing rules on the Teams tab have chosen its team), or the customer sends a message. A rule for messages leaves out the message that started the conversation unless you tick **The message that starts the conversation counts too**. Or after a while: **the conversation goes quiet**, when nobody has written for a set time, or **the customer has not answered**, when the last message was your team's (a person, the AI assistant, a greeting or a rule's message) and the customer has not answered for a set time. The time is from 5 minutes to 30 days. Or **a response-time target is missed**, or is about to be (see [response-time targets](#response-time-targets)).
- **If**, all of: the website, the channel, the visitor's language, the team, the status, whether someone has it, whether it has or lacks a tag, whether the message contains any of some words (whole words, any case; for messages only), inside or outside the website's opening hours, and a contact attribute equal to a value (from [`OpenChatConfig.attributes`](widget.md#telling-your-team-who-the-visitor-is)). With no conditions, a rule always matches.
- **Then**: put it in a team, assign it to a member, assign it automatically (to someone free in its team, when the team assigns automatically), add or remove a tag, add an internal note, set it to pending or resolved, send the customer a message, or, when it goes quiet, send the follow-up email.

Every rule that matches runs, top to bottom, so a later rule sees what an earlier one changed. Move a rule with ↑ and ↓, and switch it off without deleting it. A workspace has up to 50 rules. Each rule runs once for each event, and **Runs** shows its last 50 with how each went: done, partly done (something it names was deleted, nobody was free, or whoever last saved it has left, so its note was not written), or skipped because the AI assistant was still answering. Rules do nothing to a conversation the assistant is answering, nor to spam.

What a rule does never starts another rule. The conversation shows what rules did under **Done by rules**, and a rule's note says which rule wrote it; it is in the name of the supervisor who last saved the rule, because a note is always a member's. Rules run a moment after the event, in the background. Changes to rules are in the audit log, and API keys can read rules but not change them.

### Ready-made rules

Below **New rule**, three ready-made rules open the editor already filled in, in the dashboard's language. Nothing is saved until you read it, change what you like and choose **Save**.

- **Outside opening hours**: when a conversation starts outside the website's opening hours (on the **Websites** page, see above), send the customer "Thanks for your message. We are closed now, and will answer as soon as we are back." A website with no opening hours is always open, so the rule does nothing there. It answers once, when the conversation starts, not every message.
- **Tag billing questions**: when the customer sends a message, the first included, and it contains refund, invoice, billing, payment, receipt or charge, add the tag **Billing**. If the workspace has no tag of that name, choosing **Save** makes it.
- **Resolve after 7 days without an answer**: when your team wrote last and the customer has not answered for 7 days, set the conversation to Resolved.

### Sending the customer a message

A rule's message is written in the rule, or is one of your [saved replies](inbox.md), whose words are read when the rule runs: change the saved reply, and the rule says the new words. The customer gets it from your website, on the conversation's own channel, as a reply would go; your team sees it marked with the rule's name. The channel's own rules still apply: WhatsApp, Messenger and Instagram take messages only within 24 hours of the customer's last one, and a customer who blocked your Telegram bot gets nothing. Then nothing is sent, and **Runs** says why. A rule whose saved reply was deleted sends nothing either.

Two limits keep rules from talking too much:

- **At most 3 messages from rules in one conversation in any 24 hours.** A fourth is not sent, and its run says so.
- **A rule that answers the customer's messages needs a "Message contains" or an "Opening hours" condition**, so that it cannot answer every message. For example: when the customer sends a message, if it is outside opening hours, send "We are closed now, and will answer in the morning."

### Rules that wait

A rule for a quiet conversation, or one waiting for the customer, runs once each time the conversation goes quiet, and again only after someone writes. A rule's own message does not count as someone writing, so a reminder is sent once, not every few hours. Only open and pending conversations count; resolved ones are left alone. A new or changed rule waits its full time from when you save it, so it does not fire at once on every old conversation. "Message contains" cannot be used with these, as there is no new message to look at.

### The follow-up email

The follow-up email is an action of rules that wait for a quiet conversation: **When** the conversation goes quiet, **then** send the follow-up email. It keeps its own rules: it goes only to website visitors who gave an email address and ticked the box to allow it, never to an address on the list of addresses not to email, with a fixed text, no message content and a link to unsubscribe. Runs say when it was not sent because there was no address or no agreement, the conversation is not from your website, or the installation does not send email.

Follow-up rules made on the Reply emails page before still work there. Choose **Move to Automations** there to bring one here, with its name, time and switch; it is not sent twice for a quiet period it already followed up.

### Flows

A flow is a short scripted chat with the customer in your website chat, on the **Flows** tab of **Automations**
([ADR-0042](../architecture/decisions/0042-chatbot-flows.md)). A flow is a list of steps, written as an outline:

- **Message**: words, or one of your saved replies.
- **Question with buttons**: 2 to 10 buttons. The customer taps one, or types its words or its number. Each button,
  and **When they write something else**, may have steps of its own, indented under it. With no steps for something
  else, the question is asked once more, and then the team takes over.
- **Ask for details**: an email address, phone number, name or contact attribute, kept on the contact. An answer that
  does not look right is asked for once more.
- **Check**: conditions, as a rule's, with steps for **If it holds** and **If not**.
- **Do**: one to five of a rule's actions, such as a tag or a team.
- **Hand over**: to the team, to the AI assistant, or resolve the conversation. It ends the flow.

After a button's or check's steps, the flow carries on with the step after the question. At the end of its steps, a
flow hands over to the team. **Try it** shows the flow as a visitor would see it, sending and saving nothing. Saving
puts the new steps to use at once; a flow already running in a conversation keeps the steps it started with.

A flow starts in one of three ways:

- **A rule's Start a flow**, such as "When a conversation starts, if the website is Shop, start the flow Welcome", in
  the website chat, WhatsApp, Messenger, Instagram, Telegram and email. A rule cannot start one where the channel would
  refuse its messages, as on WhatsApp 24 hours after the customer last wrote; its run says why.
- **A greeting's Then start a flow**, on the website's **Greetings** tab.
- **A website's welcome flow**, on its **Appearance** tab, for a visitor who opens the chat with no conversation in
  progress.

For a greeting or the welcome, the widget shows the flow's first messages, and its first question with its buttons if it
starts with one, before the visitor writes anything. Nothing is stored until they tap a button or write; then the
conversation starts with the greeting, the flow's opening and their answer, and the flow carries on from there. A flow
that is off, or deleted, starts nothing, and the widget shows the greeting or the welcome message alone. One flow runs
in a conversation at a time, and at most 5 start in one conversation in 24 hours.

Below **New flow** are six ready-made flows, in the dashboard's language:

- **Leave a message**: outside opening hours, asks for an email address and what it is about.
- **Send to the right team**: offers Sales or Support and puts the conversation in the team of that name. If your teams
  have other names, choose one before saving. Without teams it only answers.
- **Common questions**: buttons for delivery, returns and payment. Write your own answers in it.
- **Before you buy**: asks what they need and their budget, then hands over to Sales.
- **Where is my order?**: asks for the order number, then hands over.
- **Book a call**: asks for a good time and a phone number, then hands over. It books nothing in a calendar.

Each opens the editor filled in and switched off. Nothing is saved until you choose **Save**, and it starts only once you
switch it on. The answers are kept on the contact, under **From your website**.

Each channel shows a question's buttons its own way:

| Channel | Buttons |
|---|---|
| Website chat | Buttons under the question |
| WhatsApp | Up to 3 reply buttons, or a list of up to 10, when the labels fit (20 and 24 characters) |
| Messenger, Instagram | Quick replies, when every label is 20 characters or fewer |
| Telegram | A keyboard under the question, gone once one is tapped |
| Email | Numbered choices |

Where buttons do not fit, the choices are numbered under the question, with "Reply with a number, or the words." in the
customer's language. A customer can always answer with a button's words or its number. On email, the first line of the
answer counts, so a signature under it does no harm.

While a flow runs, the AI assistant and rules for the customer's messages wait, and response-time clocks for a reply
start at the hand-over. A team member who writes to the customer takes over, and the flow stops. A customer who does not
answer a question for 30 minutes, or a day on email, is handed to the team. **Runs** shows each flow's last 50 runs and how they ended.
**Numbers** shows, for runs started in the last 7, 30 or 90 days, how they ended, how many reached each step, and how
many chose each button or wrote something else. Changes to flows are in the audit log.

## Follow-up emails

Follow-up emails are now [automation rules](#the-follow-up-email): **When** the conversation goes quiet, **then** send the follow-up email. The **Reply emails** page points there. Follow-up rules made on that page before still run, and are listed there with a switch, **Move to Automations** and **Delete**; new ones are made on the Automations page. Older follow-up rules send one email when an open website conversation has had no messages for a set time. Either way, it goes only to visitors who gave an email address and ticked the box to allow it, with a fixed text, no message content, and a link to unsubscribe.

**Addresses not to email** lists who will get no more follow-ups or replies by email, and why: unsubscribed, bounced, reported as unwanted, or added by hand. Every email to a visitor ends with "Didn't start this chat?" and a link to report it, because the address in the chat is whatever the visitor typed. Someone who reports an email is listed as reported as unwanted, as is anyone whose mail provider says they marked it as spam. You can add an address, and remove those added by hand.

Email has to be set up when OpenChat is deployed; see the [self-hosting guide](../operations/self-hosting.md#optional-email).

## The AI assistant

If your installation was deployed with it, a supervisor finds **Assistant** in the dashboard. The page has five tabs: **Overview**, **Knowledge**, **Try it**, **Settings** and **Translation**.

- **Overview**: whether it answers visitors, with **Turn on** and **Turn off**, how many sources, help articles and learned answers it has, and, for the last 30 days across the workspace, how many conversations it answered and how many of those no person answered.

- **Settings**: the name visitors will see, **How it should write**, the **Handover message**, and **Learn from resolved conversations**. The model is chosen by whoever runs the installation, not in the dashboard.
  - **How it should write** is a few lines about its tone, up to 500 characters, such as "Be formal. Say 'we'." It changes how the assistant writes, never what it answers from: it still answers only from your knowledge, and still passes a visitor to your team when it cannot.
  - **Handover message** is what a visitor reads when the assistant passes them to your team, up to 300 characters. Left empty, visitors read the standard message in their own language. A message of your own is shown as you wrote it, to every visitor, and is not translated.
- A message that is only a greeting or a thank-you, such as "Hello" or "Thanks!", gets a short fixed reply in the visitor's language ("Hi! How can I help you today?") instead of a handover. It uses no AI, does not count towards the daily limit, and the assistant goes on answering. A greeting with a question, such as "Hi, where is my order?", is answered as a question.
- **Knowledge**, under **Sources**: what it answers from, with your help centre's articles and approved learned answers, and nothing else. Add a page of your website, and it reads that page and the pages it links to under the same address, up to 50, and reads them again every week. Or paste a text, such as opening hours or a returns policy. The page's address must be on one of the website's allowed addresses. A page that cannot be read says why: for example, the site's `robots.txt` does not allow it, or a Shopify store still has a password, which shows only its password page. A site that is busy or does not answer is asked twice more, a few seconds apart, before the page says it could not be reached. A source that could not be read says what to check, with **Read again** and **Add another page**, and while none of the assistant's sources could be read, its overview says so: it then passes every visitor to your team.
- **Help centre**: published articles of your help centre are a source too, as soon as you save the settings, with a link to the article. Drafts never are. Unpublishing or deleting an article takes it out at once; a change is read again within a minute or two.
- **Try it**: a conversation with the assistant, as a visitor would have it. Write a question, and then follow-up questions. Under each answer, **From these sources** shows the passages it came from. Where it would pass a visitor to your team, you see the handover message and the reason, and the conversation ends there, as the assistant's part does for a visitor: choose **Start again**. No visitor sees any of it, nothing is saved, and each question counts towards the daily limit.

With **Answer visitors** on, it answers new messages in conversations nobody on your team has:

- Every answer is labelled AI, for the visitor and in the inbox, with the name you chose. The inbox marks those conversations **AI answering**.
- It passes the conversation to your team when the visitor asks for a person, when the sources do not answer, when it is unsure, after 5 answers, at the daily limit, or if the model fails. The visitor is told someone will reply, and your team gets a push notification then, not for each message before.
- It stops for good in a conversation once someone replies, writes a note, or assigns it.

With **Learn from resolved conversations** on, each conversation your team resolves is read once: the visitor's messages and your team's replies, never notes. The assistant writes one general question and answer from it, without names, email addresses, phone numbers or order numbers, and drops it if any are left. It writes nothing when the answer was only about that visitor, such as their order.

What it learns is listed under **Learned answers**. Nothing is used until a supervisor approves it: change the words first if you need to, then **Approve**. **Reject** stops one being used; **Delete** removes it. Reopening a conversation, adding to it and resolving it again lets it learn again, unless you have already approved or rejected what it learned. Once you trust what it learns, **Use learned answers without approval** skips the review for every website in the workspace, except for an answer that is not plainly what your team wrote, which still waits under **To review**; the change is recorded in the audit log. Erasing a contact, or retention deleting a conversation, deletes what was learned from it.

**Unanswered questions**, on the **Knowledge** tab, lists what the assistant passed to your team because it had no answer: the visitor's message, the day, and whether it had nothing to answer from or was not sure. It is the quickest way to see what your sources are missing. **Add an answer** to write one: reword the question so that it is general and names nobody, write the answer, and **Save answer**. It is saved under **Learned answers**, already approved, and the assistant uses it within a minute or two. **Open conversation** shows where it was asked, and **Dismiss** takes a question off the list. The number on the **Knowledge** tab counts these and the learned answers waiting for review. A conversation has one learned answer, so if it already has one you are told to change that one instead. A question goes when its conversation does, by erasing the contact or by retention.

The assistant can be wrong, even with good sources. Try the questions your customers ask most before you rely on it. A change to a page shows within a few minutes of reading it again.

## The help centre

**Help centre**, in the side rail, holds articles your visitors can read and search, one help centre for each website. Every member can read it, drafts included, so that they can find an article to send; supervisors change it.

The page has four tabs: **Articles**, **Collections**, **Images** and **Settings**. Until the help centre has a public address, a line at the top says it is off.

1. On **Settings**, under **Public address**, choose an address, such as `shop`. Your help centre is then at `https://<your installation>/help/shop`. Until you choose one, nothing is public. **Turn off** takes it down; changing it breaks links to the old address.
2. Choose a **Language** at the top, and on **Collections** add collections, the sections of your help centre in that language, if you want them.
3. Under **Articles**, give a title and choose **New article**. Write it with the preview beside it. The buttons above the text add a heading, bold, italic, a bulleted or numbered list, a quote, a link or code to what you have selected, and take it away again; **Ctrl+B**, **Ctrl+I** and **Ctrl+K** (⌘ on a Mac) do bold, italic and a link. What they write is Markdown, which you can also type: `#` for a heading, `**bold**`, `_italic_`, `-` or `1.` for lists, `[text](https://…)` for a link, `>` for a quote. HTML is not allowed. Upload images under **Images**, and **Insert** one where the cursor is.
4. **Save** keeps a draft. **Publish** makes it public at once; **Back to draft** takes it down. Publishing, taking down and deleting are recorded in the audit log.
5. **Translate into** makes a copy in another language for you to translate. Visitors are offered the other languages of an article, and a visitor who opens your help centre's address is taken to their browser's language, if you have articles in it, or else English.

To find an article, type words of its title in **Search articles** above the list, or choose **Published** or **Draft** beside it. The list shows one language at a time, chosen at the top of the page.

**Views and "Was this helpful?".** Under each published article, on the help centre and in the widget, readers are asked whether it was helpful, with **Yes** and **No**. The list shows how often each article was opened and how many readers found it helpful, and **Order** puts the most viewed, or the least helpful, first. These are counts and nothing else:

- A view is counted each time an article is opened, so it is not a number of people. Search engines and other known crawlers are left out.
- One answer is counted for each reader and article in a day. A second answer is thanked and not counted.
- Nothing about the reader is kept with either. The counts stay through edits, and go when the article is deleted.

**Draft with AI**, if your installation has Workers AI, writes drafts for you. Tick **Read the website**, add links to pages on your website, or choose files: PDF, Word, OpenDocument, HTML, Markdown or text. Then choose **Draft articles**. It writes in the language chosen at the top of the page, whatever the language of the material. It plans up to 20 articles and writes them one by one; they appear as drafts marked **Drafted by AI**, with the pages and files each came from. Check every fact before you publish: the label goes once you change the words. Only your own website's pages can be read, files are deleted when it finishes, and a workspace can start 5 runs a day. Upload your company's own material only, never customer data.

**In the widget.** Once a website has a published article, its chat widget gains a **Help** tab, where visitors search and read articles in their language without leaving the page. **Still need help?** takes them to the chat, and the conversation shows which article they came from.

Visitors search titles, summaries and text. Search ignores capitals and accents, and finds Chinese, Japanese and Korean words without spaces. **Ask search engines not to list it** adds `noindex` and removes the sitemap. A website can have 1,000 articles.

## Automatic translation

If your installation has Workers AI, a supervisor can turn on **Automatic translation**, on the **Translation** tab of the **Assistant** page. Each visitor's message is then translated into the language each team member uses the dashboard in, and shown with **Translated from …** and **Show original**. A member whose language was not covered can choose **Translate**. Replies written in the dashboard are translated into the visitor's language with the assistant's text model, Llama 3.3 unless your installation chose another, and labelled for the visitor. Internal notes are never translated.

Every visitor message in the workspace is then sent to Workers AI, so check that your privacy notice covers it. The model is chosen by whoever runs the installation, not in the dashboard. **M2M100**, the default, only translates, so a visitor cannot steer it. Turning translation on or off is recorded in the audit log. A workspace can translate 200,000 characters a day by default; after that, members see the originals until the next day (UTC).

## Failed jobs

Background work, such as sending a push notification or an email, is retried several times. If it still fails, it is listed here, by kind, with the time and the number of attempts. Fix the cause, for example the email settings, and then **Replay**, or **Dismiss** a job you no longer need. Work a job already finished is not repeated. Some jobs cannot be replayed, because the time they had to run by has passed. Failed jobs are kept for 90 days.

## Audit log

What admins did, and what the system did on their behalf: people and roles, workspaces and websites, someone adding themselves to a workspace, contacts exported or erased, API keys made and revoked, replays and retention runs. Newest first, for **Everything** or one workspace. It names your colleagues, but never a visitor, and never holds message content. Only admins can read it. Retention does not delete it.

## Keeping the installation healthy

Upgrades, backups, health checks and alerts are run from the computer you deploy from, by whoever operates the installation. See:

- [Monitoring](../operations/monitoring.md): `pnpm oc health`, and what to alert on.
- [Backup and restore](../operations/backup-and-restore.md): `pnpm oc backup` and `pnpm oc restore`.
- [Upgrades](../operations/self-hosting.md#7-keep-it-up-to-date): `pnpm oc upgrade`, and `pnpm oc rollback`.

When a newer release of OpenChat exists, installation admins see a line at the top of the dashboard with a link to what is new. Dismiss it to hide it until the release after. Whoever operates the installation can [turn it off](../operations/deployment.md#the-notice-of-a-newer-release).
