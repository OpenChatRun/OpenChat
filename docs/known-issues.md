# Known issues

What does not work yet, what has not been tested, and what still needs a decision, as of 31 December 2026: release 1.23.0. Each item links to where it is recorded in more detail.

To report a new problem, [open an issue](https://github.com/OpenChatRun/OpenChat/issues/new). For a vulnerability, follow [SECURITY.md](../SECURITY.md) instead.

## Before you rely on it

- **The security reviews were not independent.** A review of the whole product was finished on 5 December 2026, before 1.0, and everything it found was fixed ([review](architecture/security-review-2026-12.md), with smaller items [still open](architecture/security-review-2026-12.md#still-open)). Like the earlier ones ([M1a](architecture/security-review-m1a.md), [M1b](architecture/security-review-m1b.md)), it was done by the project's AI agent, not an outside firm.
- **The self-hosting guide has been followed only by its author.** Its Cloudflare steps were run from a fresh clone on real Cloudflare, but nobody else has followed it end to end ([M5 exit check](plan/milestones.md#m5-exit-check)).
- **The legal texts were written without a lawyer.** Orango Labs Ltd adopted them as version 1 on 2026-11-17, and version 2 is in force from 20 November 2026 ([legal](legal/README.md)).

## The iPhone app and push

- **The app and the relay are not open source** ([ADR-0019](architecture/decisions/0019-app-and-relay-leave-open-source.md)). A self-hoster uses the official app with the project's relay, and can no longer build a branded app or run their own relay from this repository.
- **The project's relay is open to any installation that proves control of its domain**, within [limits](notification-relay/protocol.md#rate-limits). Using it means accepting its [terms](legal/relay-terms.md).
- **Tested on one iPhone.** Several devices, a token change, and signing out while offline were not tried on real phones ([M2](plan/milestones.md#m2-exit-check), [M3](plan/milestones.md#m3-exit-check)).
- **Push text is in English.** There are no notifications for a transfer as such (it arrives as an assignment), or for other changes to a conversation.
- **A session that only runs out does not stop its phone's notifications** while the person has another session. Signing out, a password reset and a refresh token used twice do. A phone registered before this release names no session, so signing out through the API alone does not remove it; the app removes it itself.
- **Not built:** rotating an installation's relay signing key, and alerts on failed deliveries.
- **The app holds one installation at a time** ([ADR-0014](architecture/decisions/0014-one-installation-in-the-app.md)). To use a second installation, you sign out of the first, and notifications from the first stop. The original brief asked for both at once ([M6 exit check](plan/milestones.md#m6-exit-check)).

## The AI assistant

- **All three steps of [ADR-0022](architecture/decisions/0022-ai-assistant.md) are built:** sources, answering visitors, and learning from resolved conversations.
- **The check for personal data in learned answers uses patterns and names.** It can miss a name spelt differently, or a detail with no pattern, such as a street address. Review before approving, and keep approval on until you trust it.
- **Learning can ask the model twice** for one conversation changed twice in the same moment; only one answer is kept, but both count towards the daily limit.
- **App versions before 1.0.1 do not label its messages.** They show its answers as if a visitor wrote them. Later versions, the dashboard and the widget label them AI.
- **A rare missed push.** A visitor's message is not pushed while the assistant answers. If its job fails three times, or the assistant is turned off at that moment, that message gets no push; the conversation still shows in the inbox.
- **Spotting a request for a person, or an attempt to steer it, uses word lists.** Other phrasings reach the model, which is told to decline.
- **Its widget text was machine-translated**, and needs a native speaker's review.
- **On OpenChat Cloud since 20 November 2026,** with its privacy documents' version 3. Each organisation has a monthly allowance, 1,000 answers and 1,000,000 translated characters across its workspaces, on top of the daily limits. Past it, the assistant hands over and the dashboard still says the daily limit was reached.
- **It can be wrong.** The threshold for a relevant passage, 0.45, was set from one website in four languages ([validation](architecture/cloudflare-validation.md#ai-assistant-sources-on-real-cloudflare-2026-11-19)).
- **Changes take up to a minute to show**, because Vectorize applies writes in the background.
- **Its dashboard text was machine-translated**, like the rest.

## Messenger

- **All four steps of [ADR-0027](architecture/decisions/0027-messenger-channel.md) are built:** an installation admin can connect a website's Facebook Page, customers' messages and files reach the inbox, and members and the assistant reply on Messenger, with delivery and read status and Try again. Replies, files, delivery, read and echoes were tested on real Cloudflare with a real Page and phone on 1 December 2026; the assistant on Messenger was tested only in automated tests. The apps' Messenger support (step 4) is in app version 1.4.0, sent to Apple and Google for review on 4 December 2026, and was checked by automated tests only: until it is out, the apps show Messenger conversations without Messenger's mark, delivery status or window.
- **A business cannot reply after 24 hours.** Meta allows replies only within 24 hours of the customer's last message. Its `HUMAN_AGENT` tag, which allows 7 days, needs each business's Meta app approved for it, and OpenChat does not use it. The composer then allows internal notes only.
- **Replies typed in Meta's own inbox are shown, but only as text.** They appear as **Sent from Messenger**, with no member as author. A file sent that way is a line saying so, to be seen in Messenger. Such a reply does not stop the assistant, since Meta's automatic replies arrive the same way.
- **A reply could, rarely, reach the customer twice**, as on WhatsApp: Meta's Send API has no idempotency key.
- **Read status comes from Meta's time.** Messenger says "read up to" a moment, which is the time Meta gave the last reply read. OpenChat compares it with when it began sending each reply. If Cloudflare's clock ran ahead of Meta's by more than the time a send takes, a reply would stay **Delivered** after it was read. The first real test found the comparison must use the start of the send, not its end.
- **A customer's name needs Meta's profile access.** OpenChat asks Meta for a new customer's first and last name; if the Meta app lacks access to it, the contact stays unnamed, as a website visitor who gave no name does.
- **Reactions are shown as messages**, with the emoji, and a reaction removed later is not. Templates, locations and anything else OpenChat cannot show say so, to be seen in Messenger.
- **Customers reach a business's own Meta app without App Review, once the app is published.** On 1 December 2026 a real Page (OpenChat's own) was connected on real Cloudflare: OpenChat checked the token, subscribed the Page, Meta verified the webhook, and messages arrived from a person with a role on the app and, after the app was published, from one without. While the app is unpublished, only people with a role get through.
- **The Page token needs `pages_read_engagement`** as well as `pages_messaging`, `pages_manage_metadata` and `pages_show_list`: without it Meta refuses to let a Page token read its own Page (error 100), found in that test.
- **Its dashboard text was machine-translated**, like the rest.

## Instagram

- **All four steps of [ADR-0028](architecture/decisions/0028-instagram-channel.md) are built:** customers' direct messages reach the inbox, and members and the assistant reply from OpenChat. The iPhone and Android apps show Instagram from version 1.4.0; older versions show its conversations without Instagram's mark, and show Instagram's window as Messenger's. On OpenChat Cloud since 3 December 2026.
- **Instagram shows no Delivered.** Meta sends only reads for Instagram, so a reply stays **Sent** until the customer reads it.
- **An unsent message stays in OpenChat.** When a customer unsends a direct message, a line says so, but the original text is kept, since OpenChat cannot delete a single message yet.
- **Customers get through only after Meta's App Review.** On 2 December 2026, with a published app and no review, a direct message from an account linked to the app's admin reached OpenChat, and three from an account with no role did not, even after its message request was accepted. Each business's Meta app needs Advanced Access to `instagram_manage_messages`, which needs App Review and business verification. Orango Labs sent its own Meta app, the one connected to OpenChat's Page, for App Review on 4 December 2026; Meta says most reviews take up to 20 days. A single Orango Labs app that businesses on Cloud connect through, reviewed once, would spare them this; it is a separate decision.
- **A business needs a Facebook Page** linked to its Instagram professional account. Connecting with Instagram Login, which needs no Page, is a later decision.
- **Comments on posts are not in the inbox**, only direct messages.
- **GIFs and stickers a customer sends will never reach OpenChat:** Meta sends no webhook for them.
- **Its dashboard text was machine-translated**, like the rest.

## Telegram

- **[ADR-0036](architecture/decisions/0036-telegram-channel.md) is built:** a bot connects, customers' messages and files reach the inbox, and the team and the assistant reply. The iPhone and Android apps show Telegram's mark and the blocked state from their next store version; until then they show Telegram conversations as website chats.
- **The assistant and translation on Telegram were not tried with a real bot**, since the test installation had no Workers AI. They use the same code as the other channels.
- **A bot has one webhook.** Connecting a bot that already sends its messages elsewhere moves them to OpenChat, after the admin confirms.
- **No Delivered or Read.** Telegram tells a bot neither, so a reply only ever shows **Sent**.
- **A failed reply shows Telegram's own reason in English**, such as `Bad Request: chat not found`, except for a block, a revoked token and Telegram being unreachable, which are in the dashboard's language.
- **A reply can rarely be sent twice.** Telegram has no idempotency key: if the send job stops between Telegram taking a part and OpenChat recording it, the retry sends that part again, as on Meta's channels.
- **Files up to 20 MB.** Telegram does not let a bot download larger ones; they are a line saying so.
- **A customer's later change of name is not followed.** The contact keeps the name of their first message; their `@username` is updated with each message.
- **Its dashboard text was machine-translated**, like the rest.

## WhatsApp

- **All four steps of [ADR-0026](architecture/decisions/0026-whatsapp-channel.md) are built:** an installation admin can connect a website's number, customers' messages reach the inbox, members and the assistant reply on WhatsApp, and the apps show it all.
- **After 24 hours, or to write first, only a template.** Meta allows anything only within 24 hours of the customer's last message; after that, a member can send a utility template Meta approved ([ADR-0034](architecture/decisions/0034-whatsapp-templates.md)), made in WhatsApp Manager. Only to a contact who wrote to the business on WhatsApp before, never to a typed number. Marketing and authentication templates, templates with a photo or document header, a link with a variable, or buttons that need a value cannot be sent. 30 a minute per member and 500 a day per workspace by default ([abuse limits](operations/abuse-limits.md)). The phone apps send templates from version 1.7.0; older versions show a template's text as an ordinary message and cannot send one. Tested on OpenChat Cloud on 12 December 2026 with Meta's test number: its templates were read, marketing ones listed apart, and `hello_world`, sent in a conversation resolved ten days after its window closed, was delivered to the phone, opened the conversation again and was counted in Analytics.
- **A reply could, rarely, reach the customer twice.** Meta's API has no idempotency key: if the job stops between Meta taking a part and OpenChat recording it, the retry sends that part again.
- **A status Meta sends before OpenChat has recorded the part** is lost, so a reply can show Sent when it was delivered. Later statuses put it right.
- **Translation on WhatsApp needs the customer's language set by hand** on the conversation, since WhatsApp does not say it. The assistant's handover, unless the team wrote its own, is sent in English.
- **The iPhone and Android apps show WhatsApp from version 1.3.0.** Older versions show its conversations, but not the WhatsApp mark, a file still on its way, or what OpenChat cannot show, which appear as empty messages there; nor a reply's delivery, Try again, or the closed window, where a reply from the app is refused.
- **Some of what customers send is not kept:** files of types OpenChat does not store, such as old Word and Excel files, or over 25 MB, and orders and polls. The inbox says so, to be seen in WhatsApp. Edits and deletions made in WhatsApp do not reach OpenChat.
- **A WhatsApp contact is not joined to a website contact** with the same number, since that number was never proven. A supervisor can [merge them by hand](guide/inbox.md#contacts-and-tags).
- **Setting it up takes about half an hour in Meta's dashboard,** with the business's own Meta app and a system user's token ([guide](guide/admin.md#connecting-whatsapp)). A "Connect with Facebook" button needs Orango Labs to be approved by Meta first.
- **Tested with Meta's free test number, not yet a business's own number.** On 1 December 2026, on OpenChat Cloud, a test number was connected with a system user's token: a customer's message reached the inbox, the assistant's reply and a member's reply reached their phone and showed Delivered and Read, Try again resent a refused reply, and a photo arrived attached. A test number replies only to the up to five numbers listed in Meta's dashboard; to others Meta refuses with error 131030, shown as "WhatsApp refused it (error 131030)". In Meta's newer dashboard, the WhatsApp Business Account ID to enter is the one shown as "Messaging account ID", and the system user needs access to that account as well as to the app.
- **Its dashboard text was machine-translated**, like the rest.

## The help centre

- **All 4 steps of [ADR-0023](architecture/decisions/0023-help-centre.md) are built:** articles, collections, images, the public pages with search, Draft with AI, the widget's Help tab, and the AI assistant answering from published articles.
- **The assistant reads at most 40 pieces of an article**, about 40,000 characters, more than an article can hold. A website's articles are brought in 1,000 at a time; more wait for the next change.
- **The widget's Help tab searches by words, not meaning,** even when the assistant is on.
- **For a minute or two after an article is edited, the assistant does not answer from it,** while Vectorize takes the new version. Sources behave the same way.
- **The widget's Help tab lists articles in a fixed order, by position and then title, not the most read,** although views are counted. It appears up to 30 seconds after the first article is published.
- **Only the first conversation records the article.** Still need help? from an article, when the visitor already has a conversation, takes them back to it without noting the article.
- **Draft with AI can be wrong.** It writes from the material only, but a model can still misread it. Every article is a draft for a person to check.
- **Draft with AI reads the website from its first allowed origin's home page**, following links, as the assistant does. It does not read a sitemap, and it reads at most 50 pages.
- **Scanned PDFs** have no text for it to read, and images in files are ignored.
- **Drafted titles can read poorly** in some languages, such as Japanese titles ending "…について?". Edit them before publishing.
- **Search matches words, not meaning.** It ranks by where the words appear, and every word must be there, so "refund" does not find "money back".
- **Only on the installation's own address**, `/help/<slug>`. A custom domain such as `help.example.com` is not offered.
- **Images are public at their link**, including those used only in drafts, though the link cannot be guessed.
- **Its text was machine-translated**, on the public pages and in the dashboard.
- **Changing an address breaks the old links**, with no redirect.

## Automatic translation

- **All 4 steps of [ADR-0024](architecture/decisions/0024-automatic-translation.md) are built:** languages are stored, visitors' messages are translated for the team, and the team's replies are translated for visitors, in the dashboard and the apps. App builds released before this send replies as written and show no translations.
- **The apps name languages in their own language,** such as "Translated from Deutsch", because their JavaScript engine has no list of language names.
- **The account's language follows the device used last.** A member whose phone and dashboard are in different languages gets visitors' messages translated into whichever they used last.
- **A reply waits for its translation,** about a second or two, and up to 15 seconds for a long one before it gives up. A reply with only files is sent as it is; a file's name is not translated.
- **M2M100, the default, translates plainly and sometimes wrongly,** such as "I gave it up a week ago" for "I placed it a week ago". Llama 3.3 translated the same messages well. Every translation is labelled, with the original one tap away.
- **M2M100 writes Simplified Chinese** even for a member who reads Traditional Chinese. The dashboard no longer offers another model; the API still accepts one.
- **Nothing is translated until the visitor's language is known,** which needs the visitor to write once after this release in an older conversation.
- **A member's language is the dashboard's language.** Members who never opened the dashboard since this release have none, and nothing is translated for them unless they ask.
- **On OpenChat Cloud within a monthly allowance,** as for the assistant. Past it, nothing more is translated that month, and the dashboard calls it the daily limit.

## The widget

- **A visitor away for more than 180 days comes back as a new visitor.** Their browser's key stops working after 180 days unused, so the widget no longer shows their earlier conversations, which stay in the inbox under the old contact.
- **One conversation per visitor.** The widget shows one, though the API allows more.
- **Who a website says its visitor is, is not verified** ([identity](architecture/widget.md#identity)). A name or email address from `OpenChat.identify()` comes from the visitor's browser, so treat it as a hint. For the same reason a chat does not follow a signed-in person to another device, or come back after they sign out: that needs a signed identity, which is not built.
- **No native SDK for mobile apps.** An app shows the widget from a chat page on the company's site, in a web view, and is not told about new replies ([widget guide](guide/widget.md#in-a-mobile-app)).
- **"We are online" counts open dashboards and app screens only**, and not members who set themselves away. An agent who answers from a notification shows as away until the app is open, and an open widget does not see the change until it loads again ([realtime](architecture/realtime.md)).
- **"Before the first message" email is enforced only by the widget**, not by the API.
- **Translations have not been reviewed by native speakers** in the widget, the dashboard or the app ([widget](architecture/widget.md#languages), [dashboard](architecture/dashboard.md#languages)). Arabic and Hebrew ([ADR-0035](architecture/decisions/0035-right-to-left-languages.md)) are newest, and read right to left: the widget, the help centre's pages, the emails to visitors, the assistant's greetings and the dashboard speak them; the phone apps do not yet. Their Arabic plurals are worded around a number rather than using Arabic's six forms. Persian and Urdu are not supported.
- **No screen-reader user has reviewed it.** It passes automated checks and was checked by hand ([accessibility](architecture/accessibility.md)).
- **Its focus ring uses the website's colour**, so a very light colour can make it hard to see on a light page.
- **Tested in Chromium only** on real Cloudflare.
- **Greetings** ([ADR-0032](architecture/decisions/0032-greetings-and-visitors-on-the-site.md) part 1) are written in one language and not translated, and how often each was shown is not recorded: analytics counts only conversations that answered one. Whether a visitor has seen a greeting is kept in their browser, so a visitor on another browser, or after clearing storage, sees it again. App versions before the one that knows greetings show an answered greeting as if the visitor had written it.
- **Visitors on the site** ([ADR-0032](architecture/decisions/0032-greetings-and-visitors-on-the-site.md) part 2) lists tabs, not people: someone who has not written appears once per tab, and the same person on two devices twice. How long they have been on the site and how many pages they have seen are what their browser says, and a visit restarts after 30 minutes without a page. A tab the browser puts to sleep, as phones do, may drop off the list after about a minute and a half and come back when it wakes. A member can write to a visitor from the list (part 3) only while the visitor's tab is open and its widget is recent enough, and the message joins the inbox only once the visitor answers. The phone apps do not show the Visitors page or write to visitors.

## The inbox and dashboard

- **Merging contacts is by hand, and cannot be undone** ([ADR-0037](architecture/decisions/0037-merging-contacts.md)). A supervisor merges two contacts from the contact card, or from the Contacts page's Possible duplicates, which pairs only an exact email or phone number (a number written with and without its country code is not paired) and shows at most 50 pairs at a time. It refuses two contacts with different email addresses, and two who both write from the same channel, such as two WhatsApp numbers or two Telegram accounts: replies go to the contact's newest identity on a channel rather than the conversation's own, so they could reach the wrong one. Members' open lists show the moved conversations under the kept contact once they reload them, since no event announces a merge. The phone apps have no Merge button, and show the kept contact once they read the conversation again.
- **The Contacts page lists only people who have written**, by their latest conversation, and searches names, email addresses and phone numbers. A search reads conversations newest first until it has a page, so it slows as a workspace grows. It has no filters, no export of the list, and no adding of contacts by hand. The phone apps do not have it.
- **Improve with AI, notes about a person, website names in the inbox, and Search or go to are only in the dashboard,** not in the phone app. A suggestion can change what you meant, so it is shown before it is used.
- **Two members changing a person's notes at once:** the last one saved stays.
- **Search matches the exact words typed, together.** It finds conversations by the contact's name or email, or by what was written, notes included, but "refund late" does not find "refund is late", and capitals are ignored only for A to Z, so "É" does not find "é". It does not look in translations, file names or tags. It reads the workspace's conversations and their messages newest first until it has a page, so it slows as a workspace grows, most for words that are rare. Opening a result shows the conversation's newest messages, not the one that matched. The phone apps find the same conversations without showing which message matched.
- **Server messages stay in English** in the dashboard, such as errors, though its own words are in thirteen languages ([languages](architecture/dashboard.md#languages)).
- **The dashboard does not show a visitor's read position.** The API gives it, as `visitorReadSeq`, which the apps use.
- **Away is a switch, with no schedule of its own.** A member who forgets to turn it off stays away, and the widget takes up to 30 seconds to follow a change.
- **Opening hours are one period a day, the same every week.** There is no lunch break, no period past midnight, and no holidays or one-off closed days. They change only what the widget says: notifications, follow-up emails and the AI assistant take no notice of them, and the dashboard and the phone apps do not show whether a website is open. The widget follows them within 30 seconds, and only when it loads or is opened, so one left open across opening time still says the team is away. Only an installation admin sets them, in the dashboard.
- **A rating is a thumbs up or down, one per conversation.** A new rating replaces the last, including its comment, so a conversation resolved twice keeps only the second answer. Nobody is notified of a rating, a bad one included; it shows on the conversation and in Analytics. It is asked only in the widget, not by email, and the phone apps do not show it. The question is in the widget's languages, machine-translated like the rest.
- **The visitor's page follows them with a delay**, of up to 3 seconds in the widget and 20 in the dashboard, because no event announces it. Only the current page is kept, and nothing before the visitor's first message. The phone apps do not show it.
- **Analytics are a first set of numbers.** Ratings are counted, but there is no time to resolve, and no filter by website, member or tag. The comparison with the period before favours the older one a little, whose conversations have had longer to be answered and resolved. Days use one clock offset for the whole period, so a clock change inside it moves that day's boundary by an hour. A period with more than 10,000 conversations counts the first 10,000, and says so. The phone apps do not have it.
- **Teams and automatic assignment are simple.** A routing rule, or a member, puts a conversation in a team, each team is a folder in the inbox, and a team can give its conversations to its members automatically ([ADR-0031](architecture/decisions/0031-teams-and-automatic-assignment.md)). Automatic assignment counts a member as available while the dashboard or the app is open and they are not Away: a member who leaves a tab open and walks away keeps getting conversations until they turn on Away, and one who has only the app in their pocket gets none. Conversations that waited for someone are shared out, 50 at a time, when a member of the team connects, turns Away off, resolves a conversation or passes one to someone else, and when a supervisor turns the team on, raises its limit or adds members. They are not shared out when a member puts a conversation down by assigning it to nobody, or when a conversation is deleted or erased: the next of the events above gives them out. A conversation whose member goes Away or leaves is not given to someone else. Rules apply once, when a conversation starts, and match only its website, channel and the visitor's language. A language is known at the start only for website chats, so a language rule never matches WhatsApp, Messenger, Instagram or email; and a rule's language matches its regional forms by the start of the tag, so `zh-Hans` does not match a visitor whose language is `zh-CN`. The widget sends `zh-Hans` or `zh-Hant` itself, so its Chinese visitors match. Teams hide nothing: every member sees every conversation. The phone apps show a conversation's team, change it, and filter by My teams, from their next store version; they do not edit teams or routing rules, or filter by any other team. A dashboard open while someone else adds or deletes a team shows the change within a minute, or on reload.
- **Saved replies are plain text.** They hold no placeholders such as the visitor's name, no files, and no folders, and each belongs to one workspace. The phone apps have them from version 1.1.1.

## Automation rules

- **Ready-made rules are three**, and their words are a starting point: "Tag billing questions" looks for a few billing words in the dashboard's language only, so a customer writing in another language does not match until you add their words.
- **A rule's message comes from the website**, shown in the widget as a greeting is, with no person's name. It is not emailed to a website visitor who has left, as a person's reply would be ([replies by email](guide/admin.md#replies-by-email)).
- **A WhatsApp rule's message is free text**, so it is refused outside the 24 hours; rules cannot send WhatsApp templates.
- **Older follow-up rules are moved one by one**, by a supervisor, from the Email tab. Until then they keep running there, for website conversations only, as before. The follow-up rule routes are deprecated in the API.
- **Saving or switching on a rule that waits schedules at most 10,000 open and pending conversations** at once. Others are looked at after their next message.
- **The clock of a rule that waits starts again when the rule is saved**, also for a change of name.
- **A rule's notes are in the name of the supervisor who last saved it**, marked as the rule's, because a note is always a member's. If that person leaves, the rule's notes are not written until someone saves the rule again; its runs say so.
- **Whole words are letters and digits between spaces or punctuation.** In Chinese and Japanese, which do not put spaces between words, a word inside a sentence does not match.
- **Rules do nothing while the AI assistant may answer** a conversation, and they do not see what it does. A rule for a new conversation on a website whose assistant is on is skipped.
- **Rules run a moment after the event**, in the background, so a new conversation can be in the inbox, and a push sent, before a rule assigns it.
- **The phone apps do not show automation rules**, nor the **Done by rules** list; they show a rule's notes, tags, team and assignee as for any other.
- **Tried on real Cloudflare for the website only**: tags, notes and status, an automatic answer, and a reminder to a customer who had not answered. A rule's message on WhatsApp, Messenger, Instagram or Telegram, a follow-up email sent by a rule, and **Move to Automations** were not tried there.

## Flows

- **[ADR-0042](architecture/decisions/0042-chatbot-flows.md) is built**: flows in the website
  chat, WhatsApp, Messenger, Instagram, Telegram and email, started by rules, and in the website chat by greetings and a
  website's welcome flow, with ready-made flows and each flow's numbers. There is no `flow.completed` webhook.
- **Flows by email were tried on OpenChat Cloud on 19 December 2026**: numbered choices in the email, an answer of "2"
  with a signature under it, and the flow's numbers. WhatsApp, Messenger, Instagram and Telegram are tested against
  recordings of each service, not yet with a real number, Page, account or bot.
- **An answer is matched by its words or number**, not by the ID a WhatsApp button or Messenger quick reply sends back,
  so two buttons with the same words count as the first.
- **Telegram's keyboard stays open** if the customer types instead of tapping, until they close it.
- **A greeting's or welcome flow's opening is up to 30 seconds old** in the widget, as the rest of its settings are. If
  the flow changed meanwhile, the visitor's answer is matched against the flow as it is now, by its words if the button
  is gone.
- **Only supervisors can choose a welcome flow or a greeting's flow**, as only they can list flows. Deleting a flow
  leaves it named in the website's settings, where it starts nothing.
- **A flow's numbers count runs started in the period**, at most 10,000, and show a step's reach under its current
  words; a step removed since is not shown.
- **The phone apps show a flow's name and buttons** on its messages, and a rule's name on a message it sent, from their next store version. They do not edit flows or rules.
- **An email address given in a flow** is kept on the contact without asking to email follow-ups.
- **There is no draft**: saving a flow puts it to use at once. Switch it off to work on it.
- **A flow's waiting time is fixed at 30 minutes** for every question.

## Response-time targets

- **[ADR-0041](architecture/decisions/0041-response-time-targets.md) is built**: targets, the clocks, the inbox's marks, **Due soonest** and **Overdue**, automation rules and webhooks on a miss, and Analytics. The phone apps show the marks, **Due soonest** and **Overdue** from their next store version.
- **A rule's warning counts in clock time**, before a due time that itself counts only opening hours: a 30-minute warning before a clock due at 9:15 when the website opens at 9:00 comes at 8:45.
- **Analytics counts clocks of conversations started in the period**, met or missed so far. A clock still running and not yet due is not counted, and a conversation started last month whose clock was missed today counts under 30 days, not 7.
- **The phone apps show only the clock due soonest** on a row, not the target's name or each clock in the conversation, and do not edit targets. Their **Due soonest** and **Overdue** lists are read again each minute rather than kept live, and the chips appear once a conversation in the list has a clock.
- **A miss is noticed within about a minute** of its due time, by the background sweep, which looks at 100 conversations a minute. Saving a target looks again at up to 10,000 open and pending conversations, 100 a minute, so a large inbox takes a while to show the new times.
- **Opening hours are the website's.** WhatsApp, Messenger, Instagram, Telegram and email conversations belong to a website too, and use its hours. A website with no opening hours counts all hours.
- **Due times are worked out when something changes**, so changing a website's opening hours moves its conversations' due times only at their next message, change or sweep.
- **Not yet tried on real Cloudflare.**

## Slack

- **Public channels only.** OpenChat joins the channel chosen, and cannot see or post to private channels. If someone removes it from the channel, or archives the channel, posting stops without a message in the dashboard; choose the channel again.
- **Translations are not posted**: Slack shows the words as written, and a reply from Slack is sent as written, not translated.
- **Files added in Slack are not sent** to the customer, and edits and deletions in Slack change nothing in OpenChat.
- **A reply from Slack that fails later**, such as a WhatsApp message Meta refuses after OpenChat accepted it, shows as failed in the dashboard only; the thread says nothing. A reply refused at once is explained in the thread.
- **Mentions in a reply from Slack** become `@someone` or `#channel`: the customer never sees Slack's names.
- **A Slack user matches a member by email address.** Someone whose Slack email is not their OpenChat one must change one of them to answer from Slack.
- **Changes of assignment and status come after the messages around them** when a burst of both arrives within the same millisecond.
- **Copies in Slack are Slack's.** Deleting or erasing in OpenChat does not remove them.

## AI tools (MCP)

- **The directories of Claude and ChatGPT do not list OpenChat.** People add the server by its address ([guide](guide/ai-tools.md)).
- **An AI tool must register itself or be given an API key.** Client ID metadata documents, the newer way for a tool to say who it is, are not read yet ([ADR-0047](architecture/decisions/0047-mcp-server.md)).
- **What an AI tool does is recorded in the audit log as the member**, like an API key. Connecting one is recorded.
- **Attachments are named, not read.** A tool sees a file's name and not its contents.
- **The phone apps do not show AI tools.** They are in the dashboard's Settings.

## Webhooks and API keys

- **There is no ready-made Zapier or Make app.** They can take OpenChat's webhooks with their own webhook step, and use an API key in their HTTP step, but this has not been tried ([guide](guide/webhooks.md)).
- **Webhooks have three events**: a new conversation, a conversation changed, and a new message. There is none for contacts, members or help articles, and a webhook filters only by website, not by team, tag or channel. An event can arrive twice or out of order, and its `createdAt` is when it was queued, not when the change happened.
- **Webhooks need `DATA_ENCRYPTION_KEY`**, which keeps their secrets. An installation without one has no webhooks, and Settings does not show the section.
- **What a member does with an API key is recorded in the audit log as that member**, without saying a key was used. A key works in one workspace, cannot make or revoke keys, and stops when its member leaves.
- **The phone apps do not show webhooks or API keys.** They are in the dashboard's Settings.

## Cloudflare Access (only from your team's devices)

- **The phone apps do not work with an installation locked behind Cloudflare Access.** Use the dashboard in the
  phone's browser, with the Cloudflare One Agent connected. An app step is planned
  ([ADR-0048](architecture/decisions/0048-staff-side-behind-cloudflare-access.md)).
- **Parts have not been tried on a real Zero Trust organisation.** An enrolled device reaching the dashboard, and the
  public paths, [were](architecture/cloudflare-validation.md#the-staff-side-behind-a-real-zero-trust-organisation-2026-12-30). A service token with an API key, the channels' webhooks with real messages, and
  "Authenticate with Cloudflare One Client" were not.
- **Assistants on the web cannot connect to a locked installation**, and a script with an API key also needs an
  Access service token.
- **When Access's session ends under an open dashboard, requests fail until the page is reloaded.**
- **`oc deploy` does not create the Access application.** It is made by hand in Zero Trust.

## Signing in

- **"Continue with Google" signs in only to an account that already exists** with the same verified email. It creates no account, so a new member is still invited first ([ADR-0025](architecture/decisions/0025-email-codes-and-google-sign-in.md)).
- **Each installation needs its own Google client** to offer it, set with `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Without them, the button is not shown.
- **A code by email needs the installation to send email.** Without an email provider, only Google, where set up, and the password are offered.
- **The phone apps offer a code and Google from version 1.2.0.** Earlier versions sign in with a password only, so an account without a password cannot use them.
- **Continue with Google in the phone apps needs app 1.10.0 or later on Android, and 1.12.3 or later on iPhone** with iOS 17.4. From 1.19.12 the server refuses the older apps' return address, `openchat://`, because any app on the phone could claim it ([ADR-0038](architecture/decisions/0038-google-sign-in-returns-to-a-verified-address.md)). On iPhone, versions 1.10.0 to 1.12.2 could not finish the sign-in. Codes and passwords work in every version that has them.
- **Single sign-on in the phone apps needs app 1.15.0 and OpenChat 1.24.0 or later** ([ADR-0050](architecture/decisions/0050-single-sign-on.md)). An older app shows a password form that the server refuses where `SSO_ONLY=on`.
- **Single sign-on was not tried with Microsoft Entra.** It follows the standard, and it was tried with Okta and Keycloak. The guide has steps for Entra, but they have not been tried, and Entra does not document what disabling a person does to the refresh token OpenChat checks with. Try it with a test account before you rely on it, and deactivate people in OpenChat too, which works at once.
- **Someone removed at the identity provider keeps access for up to about an hour,** and for up to a day if the provider does not answer.

## Email

- **Three uses only:** replies a visitor has not read, follow-ups to visitors, and account emails to colleagues. No alerts to members, transcripts, or summaries.
- **Email to a support address** ([ADR-0030](architecture/decisions/0030-email-channel.md)). Replies come from the installation's address, not the company's, and a member cannot start an email conversation or copy anyone in. Marking **Not spam** sends no notification and does not wake the assistant: the member is already reading it. The phone apps leave spam out of their lists, but one marked as spam while an app has it open stays there until the app reloads its list. A customer who answers our email by writing a new one with no `In-Reply-To` starts a new conversation. Spam senders show nowhere on the Contacts page. Forwarding was seen working from a personal Gmail account only, not from Google Workspace or Microsoft 365. It needs Cloudflare email and subaddressing, as answers by email do. It is on OpenChat Cloud from 6 December 2026. The phone apps' Email label and "Sender not proven" are in no store build yet: until one ships, they show an email conversation as a website chat.
- **Answers by email need Cloudflare and a step by hand.** An installation that sends with Resend, or was deployed without `--reply-email`, sends reply emails that cannot be answered, and says so in them. Subaddressing is turned on in the Cloudflare dashboard, because Wrangler has no command for it. Receiving was seen on a domain's apex only, not on a subdomain. See [answers by email](guide/admin.md#answers-by-email). On OpenChat Cloud since 5 December 2026, where nothing needs setting up.
- **Email whose sender is not proven waits for your team.** It answers no flow and starts no rule for the customer's messages, even from a customer you marked Not spam. A question a flow asked such a customer waits a day, then the team gets the conversation. A customer who writes by email cannot change their address in the chat or through a flow.
- **What a mail app quoted is cut by rules,** which know Gmail, Apple Mail and Outlook, in the widget's languages. A mail app they do not know leaves the quote in the message. A signature is never cut.
- **An answer by email is accepted from anyone who holds the reply email,** such as a colleague it was forwarded to. The sender's address is shown when it is not the contact's, and it is not proven: an email from a domain without DMARC can claim any address.
- **Small pictures inside an email are dropped,** under 20 KB, because they are nearly always a signature's logo. Attachments of kinds the widget does not take are counted, not kept.
- **The phone apps mark a message as sent by email from version 1.4.1,** sent to Apple and Google for review on 5 December 2026. Older versions show the answer as any other message from the visitor.
- **Whether a visitor has left is a guess.** A phone that locks looks like leaving, and a tab left open looks like staying. So the visitor's read position decides whether a reply is emailed, and the connection only whether it goes after a minute or two or after the workspace's wait. Checks run once a minute, so times are that rough.
- **A reply email has one layout,** which cannot be edited, in the widget's languages, machine-translated like the widget. Each names the conversation's earlier emails, so that mail apps can keep them in one thread, which has not yet been looked at in a real mailbox.
- **Replies by email are switched in the dashboard only.** The phone apps do not show the setting. Replies written before the upgrade that added it are never emailed.
- **One fixed follow-up template**, which cannot be edited per workspace.
- **A new rule, or a shorter wait, applies to a conversation only after its next public message.**
- **Gmail did not show its own Unsubscribe button.** The link in the email works.
- **Bounces and complaints are not received from the provider.** Cloudflare refuses those addresses itself, but they do not appear in **Addresses not to email**.
- **Rarely, an email can be sent twice, or not at all,** if a failure falls between sending and recording it. Cloudflare's email service documents no way to prevent this.

## Data and operations

- **An installation made with the Deploy to Cloudflare button has no `oc` commands**, and no way to reset a password without email ([one-click deploy](operations/one-click-deploy.md#what-you-do-not-get)).
- **Nothing caps total stored data** for a website, and there is no daily limit on files ([security review](architecture/security-review-m1b.md#gaps-to-close-later)).
- **Blocking a person on a website blocks their browser** ([ADR-0045](architecture/decisions/0045-blocking-a-person.md)). In another browser, or after clearing this one, they are someone new. On WhatsApp, Messenger, Instagram, Telegram and email it is their account, number or address. The phone app cannot block yet, and does not show who is.
- **A mention in a note is announced only to dashboards that are open, and to phones** ([ADR-0046](architecture/decisions/0046-mention-notifications.md)). Someone with neither finds the conversation unread, with nothing saying that they were named.
- **A former colleague's name cannot be erased.** Accounts can be deactivated, and their messages keep their name.
- **A restore does not bring back files**, which are not in a backup, and **a contact erased after the restore point comes back**, so erase them again. Other limits apply ([backup and restore](operations/backup-and-restore.md#what-a-restore-does-not-put-back)).
- **Messages moved to file storage lose some abilities** ([ADR-0049](architecture/decisions/0049-old-messages-in-file-storage.md)). They cannot be translated, sent again, or found by a search on their words, and the assistant learns nothing more from them. Nothing moves them back to the database. They are in R2, so they are not in a backup, and the phone app reads them through the same API but has no note saying they are stored. On real Cloudflare a two-message conversation gave back about 60% of its messages' space and a 20-message one about 94%, so an installation of very short conversations gains least.
- **Removing an installation does not empty its file bucket.** Wrangler cannot; empty it in the Cloudflare dashboard first.
- **About 5% of 1,000 open connections closed during a deploy** in the load test, and reconnected only when their clients retried. Messages were not lost ([M1b](plan/milestones.md#m1b-exit-check)).
- **The installation's release version is public**, in its discovery document, because the AGPL source offer needs it ([licensing](operations/licensing.md#the-source-offer)).

## Throughput

Measured once, from one machine: about 45 messages a second with p95 latency under one second, and 1,000 connections reconnecting. What sets the ceiling is not known. Choose a database location near your team and visitors, because latency depends on it ([M1b](plan/milestones.md#m1b-exit-check)).
