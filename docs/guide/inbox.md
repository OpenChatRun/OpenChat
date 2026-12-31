# The inbox

For agents and supervisors. The inbox is the same on the web dashboard and in the iPhone app, though the app has fewer settings.

In the dashboard, the navy rail on the left holds the pages you use every day: **Dashboard**, **Inbox**, **Assistant**, **Automations** (supervisors only), **Contacts** and **Analytics**, with **Help centre** and **Settings** at the bottom. A number on **Inbox** counts the open conversations with messages you have not read; the browser tab's title shows it too. For supervisors, a number on **Assistant** counts the questions the AI assistant could not answer. Your initials at the bottom open your **Profile**, where you sign out; the dot on them is green, or grey while you are away.

Everything you set up once is under **Settings**, in one menu: **You** (your profile and notifications), **Channels** (websites, and each messaging channel), **Workspace** (the team, response times, reply emails and integrations) and, for installation admins, **Administration**. You see only what you may open. On a phone, choose **Settings menu** at the top of the page.

The inbox has four columns: the folders, the list of conversations in the open folder, the open conversation, and the visitor's contact details and tags. In a narrower window the folders are behind the button above the list, which names the open one.

**Search or go to**, at the top of every page, finds a person, a conversation, a page or a setting, and does things to the open conversation: resolve it, assign it to you, or add an internal note. Press **⌘K** on a Mac or **Ctrl+K** elsewhere, type, choose with the arrow keys, and press **Enter**.

## Signing in

Open your installation's address, such as `https://chat.company.com`, type your email address and choose **Email me a code**. A 6-digit code arrives by email. It works once, for 10 minutes; type it and choose **Sign in**. **Send a new code** sends another, and only the newest one works.

Where your administrator has turned it on, **Continue with Google** signs you in if your account's email is your Google address, and that address is a Gmail or Google Workspace one. It does not create an account. Google cannot vouch for other addresses, so for those, sign in with a code or a password.

If your company signs people in through its own provider, there is a button such as **Continue with Acme**. It opens your company's sign-in, and brings you back signed in. It may be the only way in. When your company removes your access there, OpenChat signs you out within about an hour.

If you have a password, choose **Use a password instead**. An installation that cannot send email shows only the password form; there, your first password comes from the link in your account email, which lasts seven days. Forgot your password? Choose **Forgot your password?** and enter your address. If the account exists, a link arrives by email. Using it signs you out everywhere else.

You stay signed in while you keep using OpenChat, for up to 90 days on the dashboard and a year in the app. Then you are asked to sign in again.

## The dashboard and your settings

**Dashboard**, opened with the OpenChat mark, shows what is in the inbox now: open conversations, those with messages you have not read, those assigned to you, unassigned and pending ones. Choose a number to open the inbox on those conversations; **With unread messages** opens all the open ones, where unread ones are in bold. A supervisor also sees the last 7 days from [Analytics](#analytics). Your **Away** switch is there too.

An administrator of a new installation or workspace sees **Get OpenChat ready** at the top: add the chat to your website, choose its colour and welcome message, send a test message, invite the team, set opening hours and, if you like, connect another channel. Each step opens the setting it is about, and ticks itself once it is done: the first one when the chat first loads on your website. A number on **Dashboard** counts the steps left. The list goes away once all but the channel are done. **Hide** puts it away in this browser, and your **Profile** brings it back.

**Settings**, opened with your initials, holds your profile, the dashboard's theme (light, dark, or as your device) and language, your **Away** switch, [notifications](#notifications-in-the-browser), and **Email me a link** to choose a new password. An installation admin changes your name and email address. Signing in still opens the inbox.

**API keys**, under **Settings**, **Integrations**, let a script or a service such as Zapier or Make use the [OpenChat API](../../packages/api-contracts/generated/openapi.json) in your workspace as you, with your role. Give the key a name, choose **Read only** or **Read and write**, and choose **Make a key**. Copy it then: it is never shown again. Send it as `Authorization: Bearer ock_...` to the routes under `/api/v1/workspaces/<workspace ID>/`. A key stops working when you revoke it, when you reset or change your password, or when you are removed from the workspace or suspended. You can have 10 at a time. A supervisor can tick **Show everyone's keys** to see every member's, with when each was last used, and revoke any of them. Keep keys secret: anyone with one can do what it allows, as you. Whoever runs the installation can turn API keys off with the Worker variable `API_KEYS` set to `off`; the section then disappears and every key is refused.

**Webhooks**, also on **Integrations**, for supervisors, send the workspace's conversations and messages to another system as they happen. See [webhooks and API keys](webhooks.md).

**AI tools**, also on **Integrations**, lets Claude, ChatGPT and other AI tools read, and if you allow it answer, conversations as you. See [AI tools](ai-tools.md).

### Notifications in the browser

While the dashboard is open, on any of its pages, it tells you of a new message you are not looking at: with a sound, and, when you are in another tab or window, with a notification from your browser showing who wrote and the start of the message. Choose the notification to open the conversation. You hear of a visitor's message when the conversation is yours or nobody's, though not while the AI assistant is answering, until it hands over; of a colleague's reply or note in a conversation that is yours; and of any note that mentions you or your team. Being assigned a conversation is not announced here, only on the phone.

The browser asks for permission first: choose **Turn on** in the inbox, or tick **Show browser notifications** in Settings, where the sound has its own switch and **Try it** tests both. The choices are kept in that browser. Chrome on Android does not allow these notifications; use the app there.

## Finding conversations

Choose a folder to see its conversations, newest activity first. The number beside a folder is how many it holds. The inbox starts on **All open**.

| Folder | Holds |
|---|---|
| **Assigned to you** | Open conversations you have |
| **Unassigned** | Open conversations nobody has |
| **Overdue** | Open conversations past a [response time](admin.md#response-time-targets). Shown once a supervisor has set one |
| **All open** | Everything waiting for the team. New conversations start here |
| A team's name | That team's open conversations, once the workspace has [teams](#teams). **My teams** joins the ones you are in, when you are in several |
| A website's name | That website's open conversations, on every channel, once the workspace has two websites |
| **Pending** | Waiting for the visitor, or for something outside the chat |
| **Resolved** | Finished |
| **Archived** | Put away |
| **Spam** | Email whose sender could not be proven |

**Resolved** and **Archived** have no number, because they only grow.

A message from the visitor puts a conversation back to **open**, whatever its status, so that someone sees it.

Under each conversation in the list is who has it and its team, such as "You · Support" or "Unassigned · Sales". High and urgent conversations are marked. In a workspace with two websites or more, each conversation also shows the name of the website it belongs to, in the list and at the top when it is open. That includes WhatsApp, Messenger, Instagram, Telegram and email, which are each connected to a website.

Once a supervisor has set [response-time targets](admin.md#response-time-targets), a conversation with a clock running shows when its next reply, or its resolution, is due: grey while there is time, amber in the last quarter of it, and red once overdue. The **Overdue** folder holds only those past due, and **Order**, above the list, offers **Due soonest**, with the clock due first at the top. The phone app shows the same marks, and **Due soonest** and **Overdue** beside the other filters, from its next store version. Beside an open conversation, **Response times** shows each clock, and which targets were met or missed. A reply from you starts the next clock; notes, the AI assistant, greetings and rules' messages do not count as replies.

Each conversation shows when its newest message was written, and the start of it under the contact's name, marked when the message is an internal note or from the AI assistant.

To find a conversation, type in the box above the list: part of the contact's name or email address, or words that were written in it, in a message or an internal note. A search looks in every status and at everyone's conversations, and shows each one's status. When a message matched, the list shows the newest one that did, with the words marked. The words must appear together, exactly as typed, though capitals do not matter. Clear the box, or choose a folder, to return to the list.

New messages appear as they arrive. If live updates are blocked, for example by a company network, the dashboard says so and checks every 30 seconds instead. Sending still works.

If you belong to more than one workspace, choose it at the top right of the page. Each workspace's conversations stay in that workspace. A number on the chooser counts the conversations with messages you have not read in your other workspaces, and the list shows how many are in each. It is counted again every minute. Sounds and browser notifications are only for the workspace on screen.

## Answering

Open a conversation to see its messages, and the visitor's contact card beside them.

- **Reply** goes to the visitor. **Enter** sends, and **Shift+Enter** starts a new line.
- **Internal note** is seen only by your team. It never reaches the visitor, in the widget or in an email. Type **@** in it, or choose **Mention**, to name a colleague or a whole team: they are told at once, whoever has the conversation, and the note shows who was. A mention does not assign the conversation.
- **Attach a file** to send up to 25 MB: images (PNG, JPEG, GIF, WebP), PDF, ZIP, Word, Excel, PowerPoint, plain text or CSV. Other types, including HTML and SVG, are refused.

- **Emoji** puts one in where the cursor is.

On a chat from your website, a line under the reply box says how your reply will arrive when the visitor has left: by email, if your workspace [emails replies](admin.md#replies-by-email) and they gave an address, or when they next open the chat.

**Improve with AI.** Where the installation has AI, this offers other words for what you wrote: spelling and grammar corrected, shorter, friendlier or more formal. It suggests, and **Use this** puts the suggestion in the box; **Keep mine** leaves your own words. Nothing is sent until you send it. Read it first, because AI can make mistakes. The AI sees only your draft, and each suggestion counts as one of the workspace's AI answers for the day.

**Saved replies.** For answers you give often, choose **Saved replies** under the reply box, or type `/` in an empty box. Search by title or text, and click one, or press **Enter** for the first, to put it in the box. You can still edit it before sending. A supervisor adds, edits and deletes saved replies in the same place; a workspace can hold 200.

If your workspace translates visitors' messages, a message in another language shows its translation into your dashboard language, labelled **Translated from …**, with **Show original**. A new message shows **Translating…** for a second or two. If there is no translation, choose **Translate**.

Your replies to that visitor are then translated into their language before they are sent, as the line above the reply box says. You see your own words, labelled **Sent translated**, with **Show what was sent**; the visitor sees the translation, labelled **Translated automatically**, and can see your words. If it cannot be translated, nothing is sent: choose **Try again**, or **Send untranslated** to send your words as you wrote them. Internal notes are never translated. The iPhone and Android apps do the same, in your phone's language.

Under the visitor's name is the **visitor's language**, as their widget or browser gave it. A supervisor can correct it there. The dashboard keeps the language you choose for it in your account too, so a new device starts in it.

**Resolve**, at the top of the conversation, finishes it in one click, and **Reopen** takes it back. You can also change its **status**, its **priority** (low, normal, high or urgent) and who it is **assigned** to. An agent can assign conversations to themselves, and reassign only their own. A supervisor can assign anyone's. Once the workspace has [teams](#teams), **Conversation team** is there too.

If someone else changes a conversation at the same moment as you, your change is refused with "This conversation just changed". Check what changed, and try again.

**Away.** Under **Settings**, **Team**, or on your **Profile**, tick **Away** beside your own name when you have the dashboard open but cannot answer. While you are away you do not make the widget tell visitors the team is online; within half a minute it follows the change. Notifications still reach you. Untick it when you are back. If the website has [opening hours](admin.md), the widget says the team is away outside them whether you are away or not.

Whether the visitor is online now is shown on the conversation, with the page of your website they are viewing, or last viewed. It follows them within about 20 seconds. The address is shown without anything after `?` or `#`. The visitor sees when the team is typing a reply, never a note.

### Teams

A team is a named group of the workspace's members, such as Sales or Support. Under **Settings**, **Team**, the **Teams** tab lists them with who is in each. A supervisor adds a team with **New team**, and can rename it, change its members or delete it. A member can be in several teams, and a workspace can have 50.

At the top of a conversation, **Conversation team** puts it in a team, or in none. A supervisor can change any conversation's team; an agent can change it while the conversation is assigned to them or to nobody. Each team is a folder in the inbox.

Teams sort and filter; they hide nothing. Every member still sees every conversation in the workspace. Deleting a team leaves its conversations as they are, with no team, and does not change who they are assigned to. In the phone app, a member of a team has a **My teams** filter, a conversation's header names its team, and **Team…** in its menu changes it; teams themselves are set up in the dashboard.

**Assign automatically**, in a team's settings, gives each of the team's conversations that needs a person to one of its members, so nobody has to pick it up by hand. It goes to a member who has the dashboard or the app open and is not **Away**, the one with the fewest open and pending conversations; on a tie, the one who was given a conversation longest ago, so a quiet team takes turns. A member at the team's limit, 10 unless a supervisor changes it, is skipped. It happens when a conversation starts, unless the AI assistant is answering it, and when the assistant hands over. When nobody can take it, the conversation waits in the team, unassigned, and everyone is told about it as before; it is given out as soon as a member of the team opens the dashboard or the app, turns Away off, or has room again by resolving a conversation or passing it to someone else; and when a supervisor turns the team on, raises its limit or adds members. A conversation you set down by assigning it to nobody is not handed straight back to you; it waits for the next of these. A conversation someone already has is never moved. The member it goes to is told, and nobody else is. The conversation's history shows it was assigned by OpenChat, and turning it on or off, or changing the limit, is in the audit log. Turn on **Away** when you step away from an open dashboard, or conversations keep coming to you ([known issues](../known-issues.md#the-inbox-and-dashboard)).

**Routing rules**, under the teams on the same tab, put each new conversation in a team. A rule names a **website**, a **channel** (website chat, WhatsApp, Messenger, Instagram or email) and a **visitor's language**, each of which can be **Any**, and the team it goes to. When a conversation starts, the first rule it matches decides its team, so put the narrowest rules first, and a rule with every choice on **Any** last, as a default. A conversation that matches none starts with no team. A language rule matches the language's regional forms too, so English matches a visitor in British English. Rules apply once, when a conversation starts, and do not move conversations that already exist. Every member sees the rules; a supervisor adds, orders and removes them, then chooses **Save rules**. Deleting a team or a website deletes its rules.

### WhatsApp

If an admin has [connected a WhatsApp number](admin.md#connecting-whatsapp) to a website, customers who write to it appear in the inbox like visitors, marked **WhatsApp**, under their WhatsApp name and number. A new message goes to their open conversation, or starts a new one once the last is resolved.

- **Files.** Photos, PDFs, Office files, voice notes, audio and video arrive with their caption, the file a few seconds later. A file OpenChat does not keep, such as a Word `.doc` or one over 25 MB, is shown as a line saying so: open WhatsApp to see it. So are things OpenChat cannot show, such as an order. A place someone shares comes with a map link, and a contact card as text.
- **Replying.** As on the website. Under the composer, OpenChat says until when your reply reaches them: WhatsApp allows replies only within 24 hours of the customer's last message. After that, until they write again, you can send only a **template**, a message Meta approved for writing after 24 hours, from **Templates** under the composer ([message templates](admin.md#message-templates)), or write internal notes. Internal notes never go to WhatsApp.
- **Delivery.** Under each reply: **Sending…**, then **Sent**, **Delivered** and **Read** as WhatsApp reports them. A reply that did not arrive says why, such as the 24 hours having passed or the customer being unable to receive it, with **Try again**. A long reply goes as several WhatsApp messages, and each file as one more.
- **The assistant** answers on WhatsApp as on the website, when it is on. To translate, a supervisor sets the customer's language on the conversation, since WhatsApp does not say it.
- **Erasing** a contact removes their messages from OpenChat only. What they sent stays in their WhatsApp.

When you resolve a conversation, the widget asks the visitor to rate it good or bad, unless the website has that turned off. Their answer, and a comment if they left one, shows under their name, within about 20 seconds while they are online. A visitor's rating does not reopen the conversation or notify anyone.

### Messenger

If an admin has [connected a Facebook Page](admin.md#connecting-messenger) to a website, people who message the Page appear in the inbox marked **Messenger**, under their Messenger name. Replying, delivery, Try again and the assistant work as on [WhatsApp](#whatsapp), with Messenger's own 24 hours: under the composer, OpenChat says until when your reply reaches them. A long reply goes as several Messenger messages of 2,000 characters at most.

- **Replies from Meta's inbox.** A reply someone typed in Meta Business Suite or the Page's inbox is shown as **Sent from Messenger**, so you see the whole conversation. If it carried a file, a line says so: open Messenger to see it.
- **Reactions** show as the emoji, marked as a reaction. The assistant does not answer them.
- **Erasing** a contact removes their messages from OpenChat only.

### Instagram

If an admin has [turned on Instagram](admin.md#connecting-instagram) for a website's Page, direct messages to its Instagram account appear in the inbox marked **Instagram**, under the customer's Instagram name, or their @username if they have none. Photos, videos and files arrive as on Messenger. Replying, Try again and the assistant work as on [Messenger](#messenger), with the same 24 hours, with two differences: a long reply goes as several messages of 1,000 bytes at most, which is fewer characters in scripts such as Chinese or Japanese, and Instagram says when a reply was **Read** but not when it was delivered.

- **Replies from the Instagram app** or Meta Business Suite are shown as **Sent from Instagram**.
- **What only Instagram sends** shows as a line saying what it was: a reply to your story or a mention in theirs, with Meta's link to the story, a shared post with its link, a view-once photo or video, which you can see only in Instagram, and a message the customer unsent. OpenChat keeps the unsent message's text.
- **GIFs and stickers** a customer sends never reach OpenChat: Meta does not pass them on.

## Contacts and tags

The contact card shows what the visitor told you: a name, and an email address if the website asked for one. **The address is not verified.** Anyone can type any address, so do not share account details because of it. You can correct the name, or add a phone number, and **Save contact**. The address is the visitor's own to give, in the widget, where they also choose whether to allow follow-up emails, so nobody on the team can change it.

**From your website** appears on the card when the website's page told OpenChat something about the visitor, such as a customer number or a plan ([the website widget](widget.md#telling-your-team-who-the-visitor-is)). You cannot edit it, and it is not verified either: it comes from the visitor's browser.

**Notes about this person**, under the card, are for your team only: what they prefer, or what went wrong last time. Everyone in the workspace can read and change them. When two people save at the same moment, the last one stays. **Past conversations** lists the same person's other conversations, up to the 20 newest; click one to open it.

Tags help find and group conversations. Type a tag to add it to the conversation, or choose one the workspace already uses.

**The Contacts page.** **Contacts**, in the rail, lists everyone who has written to the workspace, the most recently active first, with their email address if they gave one, how many conversations they have, and when the latest one last changed. Search by name, email address or phone number. Choose someone to open their latest conversation, with their contact card beside it. A visitor who opened the widget and never wrote is not listed.

**Visitors on your site now.** When a website of the workspace shows its visitors ([admin guide](admin.md#visitors-on-the-site)), **Contacts** has a tab, **On your site now**, that lists who has it open now, the most recent page first: the page, how long they have been on the site, how many pages they have seen, their country, language, phone or computer, and the site they came from. Someone who has written before is named, and their row opens their conversation; tabs of the same person are shown together. A row fades as **Left** for a few seconds after they close the page, in case they were only moving to another.

**Writing to a visitor.** **Write** on a row of someone who has not written opens a box for your message, up to 1,000 characters. It appears in the chat on their page, above the chat button, with your name if the website shows its team's names. Nothing is stored unless they answer: then the conversation starts with your message, followed by theirs, and is assigned to you if nobody has it. If they leave first they never see it, and the page says **This visitor has left**. A visitor whose page has an older version of the chat cannot be written to until they open another page. Each member can write to 30 visitors a minute.

**Merging contacts.** One customer can be several contacts: one for each browser they chat from, and one for each of WhatsApp, Messenger, Instagram, Telegram and email. A supervisor can join them. On the contact card, choose **Merge with…**, find the other contact by name, email or phone, and choose it. The search finds contacts who have written, by their name, email or phone; to merge a visitor who gave none of these, open their conversation and search for the other contact from there. The confirmation shows which contact is kept, with **Keep the other one** to swap. Merging moves the other contact's conversations, browsers and channel links to the kept contact, adds its tags, and fills in a name, email or phone the kept contact lacks. If both chatted on your website, each browser then sees the other's chats there. It cannot be undone, so first make sure they are the same person: anyone can type any name, email or phone number in the chat, and a matching one proves nothing. OpenChat refuses two contacts with different email addresses, which are probably two people, and two who write from the same channel, such as two WhatsApp numbers, since replies could reach the wrong one.

**Possible duplicates.** Supervisors see a **Possible duplicates** list at the top of the Contacts page when two contacts share an email address or a phone number (spaces, dashes, brackets and a leading + do not matter). Each pair shows which contact would be kept, with **Merge**, which asks once more, and **Not a duplicate**, which removes the pair from the list for good. A pair OpenChat would refuse shows the reason, without **Merge**. Nothing is ever merged automatically.

**Block this person**, under the contact card, stops their new messages reaching your team, on every channel, and the assistant, rules and flows no longer write to them. They are not told: in the chat on your website their message looks sent. What they write meanwhile is not kept, so it does not come back when you choose **Unblock**. Any team member can block and unblock, and the audit log says who did. On your website a person is their browser, so someone who uses another one is new to OpenChat.

An installation admin who is a member of the workspace also sees **Export data** and **Erase contact** on the card. See [privacy and data](privacy.md#a-persons-request-about-their-data).

## Flows in a conversation

A flow's messages show on the team's side of the conversation, labelled with the flow's name, and a question shows the
buttons the customer was offered. The customer's taps are their messages. What the flow did, such as adding a tag, is
under **Done by rules**. The phone app shows them the same way, from its next store version. Writing to the customer
yourself stops the flow, and the conversation is yours as any other.
See [flows](admin.md#flows).

## Analytics

For supervisors. **Analytics**, in the rail, shows what happened to the conversations started in the last 7, 30 or 90 days, where a day is a day on your own clock:

| Number | Means |
|---|---|
| Conversations | Conversations started in the period |
| Answered by the team | Those a person has answered. The AI assistant's answers and internal notes do not count |
| Median first reply | From the start of a conversation to a person's first answer: half were answered sooner, half later. A dash when none was answered |
| Resolved | Those that are resolved or archived now |
| Rated good by visitors | Of those a visitor rated, the share rated good, with the counts. Shown only when there are ratings |
| AI assistant answered | Those the assistant wrote in, and how many of them no person has answered. Shown only when there are any |

Below is a bar for each day's new conversations. Point at a bar, or move to it with the keyboard, for its day and count, or choose **Show as a table**. **Replies by member** lists each member's public replies in these conversations, and in how many conversations they replied.

**Compare with the period before** adds what each number was in as many days just before, up to the same time of day, and how much it moved. Conversations from longer ago have had more time to be answered and resolved.

**Busiest hours** shows when conversations start, by weekday and hour on your own clock. Point at an hour for its count.

**Download as a spreadsheet** saves these numbers, each day's conversations and the replies by member as a CSV file, which Excel, Numbers and Google Sheets open. It holds your colleagues' names and nothing about visitors.

Every number is about the conversations started in the period, so a reply today in last month's conversation counts under 30 days and not under 7.

Once the workspace has [response-time targets](admin.md#response-time-targets), **Response-time targets** shows how many of these conversations' clocks were met and missed, and the share met in time: by kind (first reply, next reply, resolve), by target when there are several, and by team. A clock still running and not yet due is not counted.

## On iPhone and Android

The official OpenChat iPhone app does the same work: the inbox, replies and notes, files and photos, status and assignment, the contact card and tags. From version 1.3.0 it also shows [WhatsApp](#whatsapp) as the dashboard does: the mark, each reply's delivery with Try again, and the 24-hour window above the message box. Version 1.4.0, in review with Apple and Google since 4 December 2026, does the same for [Messenger](#messenger) and [Instagram](#instagram), and shows replies sent from Meta's own apps.

Get it from the [App Store](https://apps.apple.com/app/id6833420293). There is an [Android app](https://play.google.com/store/apps/details?id=com.orangolabs.openchat) too, which works the same way.

1. Open the app, and under **Connect to your team** enter your installation's address. Your administrator can give it to you. It must be `https://`.
2. Sign in as you do on the dashboard: with a code sent to your email, with **Continue with Google**, or under **Use a password instead**. The app offers only the ways your installation has set up. Versions before 1.2.0 sign in with a password only. If Continue with Google does not work, update the app. Where your company signs people in through its own provider, there is a button such as **Continue with Acme**, from version 1.15.0 of the app. If the app says that OpenChat needs an update first, use the dashboard in your phone's browser until your administrator has updated it.

Photos have their location and other details removed before they are sent. Documents are sent as they are.

**Several workspaces.** Choose the workspace under **Settings**. A number on the Settings tab counts the conversations with messages you have not read in your other workspaces, and the list shows how many are in each. Versions of the app up to 1.12.3 do not show it.

**About and licences**, under Settings, shows the app's version, the open-source licences it includes, and where to get the source of the app and of your installation.

**Notifications.** Under **Settings**, choose which to receive: **New conversations**, **New messages**, only those **Assigned to you**, or **Mentions** of you in a colleague's note, for each workspace. Versions of the app before the Mentions switch announce mentions too, and cannot turn them off. They need your installation to be connected to a notification relay, and iOS to allow notifications for the app. Notifications are end-to-end encrypted to your phone: the relay that carries them cannot read them. If push is not available, the app says why, and messages still arrive while it is open.

Signing out of the app removes that installation's data from the phone.
