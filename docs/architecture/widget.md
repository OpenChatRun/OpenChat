# Website widget

The widget is two files, both served by the installation:

- `widget.js`, the loader. It has no dependencies and must stay under 5 KB gzipped. It draws the button and makes no API call.
- `chat.js`, the panel, in Preact, under 40 KB gzipped. It loads when the browser is idle, or on the first click.

Both live in a Shadow DOM, so the host page's styles cannot reach them and theirs cannot leak out. `tooling/scripts/check-budget.mjs` enforces the size limits in CI.

## Embedding

```html
<script src="https://<installation>/widget/widget.js" data-website-key="wk_…" async></script>
```

| Attribute | `window.OpenChatConfig` | What it does |
|---|---|---|
| `data-website-key` | `websiteKey` | Which website this is. Required. The page's origin must be in the website's allowed origins |
| `data-consent="pending"` | `consent: 'pending'` | Keeps everything in `sessionStorage` until the page calls `window.OpenChat.grantConsent()`. See [security](security.md#visitor-authentication) |
| `data-locale` | `locale` | The widget's language, such as `fr` or `zh-Hant`. See [Languages](#languages) |
| | `apiUrl` | The API, if not where `widget.js` came from. For local development |

| | `user` | Who the page says its visitor is. See [Identity](#identity) |
| | `attributes` | What the page knows about its visitor. See [Attributes](#attributes) |

`window.OpenChat` also has `open()`, `close()`, `setAttributes()`, `identify()`, and `reset()`.

## Identity

A page whose visitors sign in says who they are with `OpenChatConfig.user` or `window.OpenChat.identify({ userId, name, email, phone })`, and ends the chat with `window.OpenChat.reset()`.

- **Cleaned like attributes,** in `apps/widget/src/identity.ts`. An email address the API would refuse is left out, never cut, and then the visitor is still asked for one.
- **Told before the first words,** so that whoever is notified of the conversation sees a name. Otherwise it waits for a conversation, as attributes do: a page view makes no session and no contact.
- **Sent when the page says something new.** The browser keeps a fingerprint of the last details, not a copy, so a name a member corrected is not written over on each page.
- **`userId` is an attribute.** It is sent as `attributes.userId`, ahead of the page's own, and kept in the browser's storage. The server gives it no meaning. It chooses only whether this browser's chat goes on: a page that names another one gets a new chat. It is kept in the browser before the installation is told, and checked again when consent makes an earlier chat readable.
- **Unverified, so it opens nothing.** Knowing an ID or an email address gives no history and joins no contacts, as with an email the visitor types. A signed identity, which could, is not built and needs its own ADR.
- **No consent.** An email address the page gives is stored without follow-up consent, and hides the form that asks for it. A changed address clears consent given for the old one.
- **Reset starts another chat, and lets go of the old one whole:** a new controller, API client and storage, so that an answer still on its way cannot reach the next person. It removes `openchat:<key>` from both storages, which other open tabs notice and then clear their own session storage, and works before the chat bundle has loaded. The visitor session is not revoked on the server; its token is only forgotten.

## Attributes

A page can tell the team what it knows about its visitor, such as a customer number or a plan, with `OpenChatConfig.attributes` or `window.OpenChat.setAttributes({...})`. The team sees it on the contact, read-only, as `attributes`.

- **Shape.** A flat object of at most 20 entries. A name has 1 to 40 characters; a value is a string of at most 255, a finite number, or a boolean; no control characters. `VISITOR_ATTRIBUTE_LIMITS` in the contract holds the numbers, and `apps/widget/src/attributes.ts` repeats them, because the bundle cannot import the contract.
- **The widget cleans it; the API refuses.** `PATCH /api/v1/widget/me` answers 400 for one bad entry. So that a page's mistake with one value does not lose the rest, the chat bundle leaves out what would be refused and cuts what is too long.
- **Sent only once there is a conversation,** as the visitor's page is, so a page view still makes no session and no contact. It is sent again when it changes, and once on each page load after that. A failure is not retried: the next page sends it.
- **Replaces, never merges.** The page states what it knows now. An empty object clears it. A profile update without `attributes` leaves it alone.
- **Stored on the contact,** in `contacts.attributes_json`, so two browsers of one contact write over each other. Merging contacts is not built.
- **Its own limit.** An update that carries only `attributes` counts against the per-website limit on page reports, not the one for other visitor writes, since both are sent by the widget itself on each page.
- **Unverified.** It comes from the visitor's browser with the visitor's token, so a visitor can send anything about themselves. The dashboard and the app say so. A signed form, where the website's server vouches for the values, is not built.
- **Not consent-gated.** `data-consent="pending"` is about what the widget stores in the browser. Attributes are not stored there, and leave only for a visitor who has started a conversation.
- **Version skew.** The loader keeps the page's value on the handoff, and calls the chat bundle's `setAttributes` only if it has one.

## The contact's email

The email on a contact comes only from the visitor, through the widget's own form, with their choice about follow-up emails. `PATCH …/contacts/{id}` takes a name and a phone number, and refuses a body that names `email` with 400. Until this change a member could set or change it, which cleared the consent, and let a member point a contact at an address its owner never gave.

## The Help tab

[ADR-0023](decisions/0023-help-centre.md), step 3. When the website has published help articles, the bootstrap lists their languages in `helpLanguages`, and the panel shows **Chat** and **Help** tabs. It opens on Help until the visitor has a conversation.

- **Reading needs no session.** `GET /api/v1/widget/help` (list, or search with `q`) and `GET /api/v1/widget/help/articles/{id}` take the website key, check the Origin as the bootstrap does, and are limited per IP with the public help centre (300 a minute). Opening an article counts a view once an hour per address. A visitor who only reads never becomes a visitor row or a contact.
- **Language.** The widget asks in its own language. The server answers in that language if it has articles, else English, else the language with most.
- **The list** is the first 100 published articles by position, grouped by collection, as on the help centre's home page; not the most read. Search reaches the rest. The list and articles are cached for 30 seconds by website key, as the bootstrap is; searches are not cached.
- **An article is the one HTML the panel sets.** It is `body_html`, rendered from an allow-list on save, with `/help-assets/` images and `/help/` links made absolute on the installation, and help links opening in a new tab.
- **Was this helpful?** under an article sends `POST /api/v1/widget/help/articles/{id}/feedback` with the website key and `helpful`, and thanks the visitor whatever comes back. Opening an article counts a view. Neither needs a session or sends anything about the visitor. The widget remembers which articles were answered until the page is reloaded; the server counts one answer per address and article in a day.
- **Still need help?** switches to Chat. If the visitor has no conversation yet, the first message sends `helpArticleId`, which is kept on the conversation only if it names a published article of the same website. The inbox shows "Came from the help article …".
- **Freshness.** The tab appears or goes with the bootstrap, which is cached for 30 seconds.

## Greetings

[ADR-0032](decisions/0032-greetings-and-visitors-on-the-site.md), part 1. A website's settings may hold up to 10 `greetings`, each `{ id, message, pages, path?, delaySeconds, onlyWhenOnline? }`: up to 300 characters, shown on every page (`all`), on pages whose path starts with `path` (`prefix`), or on the page whose path is `path` (`exact`, a trailing slash aside), after 0 to 600 seconds. They reach the widget in the bootstrap, with the rest of the settings.

- **Choosing one is the widget's.** Once the bootstrap and any returning conversation are in, and again when a single-page site changes its address, the widget takes the first greeting, in the website's order, that matches the path, has not been seen, and is not `onlyWhenOnline` while the team is away. Nothing is chosen for a visitor whose conversation is open or pending. At most one is tried a page view. When its delay ends, it shows only if the visitor is still on that page with the panel closed, and the same greeting would still be chosen.
- **Seen** is kept in the widget's storage as the greeting's ID with a hash of its words, so new words are shown again, and only in session storage while consent is pending, as the session is. The last 50 are kept.
- **Nothing reaches the installation until the visitor answers.** The bubble above the button opens the panel, where the greeting sits in place of the welcome message, or after an earlier, resolved conversation. **×** dismisses it. Shows are not counted anywhere.
- **Answering.** The visitor's first message sends `greetingId`, with createVisitorConversation, or sendVisitorMessage into a resolved conversation. The server reads the greeting's words from the website's settings, never from the request, and inserts them in the same batch, before the visitor's message, as a system text message with `metadata_json.greeting.id`, under the client ID `greeting:<the visitor's client ID>`, so a retry adds neither again. An unknown ID is ignored, and so is any `greetingId` sent into a conversation that is open or pending, checked in the insert itself. Visitors see such a message with `greeting: true`; members see `greeting: { id }`, on the team's side of the conversation, labelled **Greeting**. A conversation that opens with a greeting still notifies as a new conversation.
- **Analytics** counts, for each greeting ID, the conversations in the period that opened with it, and how many of those a person answered. The dashboard names them by their current words.

## Flows

[ADR-0042](decisions/0042-chatbot-flows.md) step 1. A flow's messages reach the widget as system messages with
`greeting: true`, so they sit on the team's side with the website's name, and a question carries
`flow: { stepId, choices: [{ id, label }] }`. The widget shows the choices as buttons under the last message while it is
the newest and nothing is sending. A tap sends the label as the visitor's message with
`flowChoice: { stepId, choiceId }`; the server stores it as `metadata_json.flowAnswer` and matches the run's waiting
step by the choice, so a label that matches two buttons, or a stale tap, cannot pick the wrong branch. Typing the
label or its number works too.

**Before the conversation** (step 2). A greeting may name a `flowId`, and a website's settings a `welcomeFlowId`. The
bootstrap then carries `flowOpenings`: for each such flow that is on, its leading messages (a saved reply's words as
they are now) and its first question with its buttons, if it comes next. The widget shows a greeting's opening after
the greeting, and the welcome flow's in place of the welcome message while no conversation is open or pending; the
opening's buttons work before there is a conversation. The visitor's first message, typed or tapped, carries the
greeting's ID or `welcomeFlow: true`, and `flowChoice` for a tap. The server reads the flow from the website's settings,
never from the request, works out the opening again from the flow as it is, and stores it in the batch that stores the
visitor's message, after any greeting: the run (`open:<client ID>` as its start key, its ID made from the visitor and the
client ID), the opening's messages under the run's client IDs, and the run waiting at the question. So a retry stores
nothing twice, nothing is stored for a visitor who does not answer, and a flow switched off meanwhile starts nothing.
An opening with no question leaves the run at its next step, which carries on once the visitor's message is in.

## Visitors on the site

[ADR-0032](decisions/0032-greetings-and-visitors-on-the-site.md), part 2. A website with `showVisitors` in its settings gets `siteVisitors: true` in the bootstrap, unless the installation set `VISITOR_LIST=off` or `VISITOR_PAGE=off`, or its configuration has no `SITE_VISITORS` binding. The widget then puts the tab on the dashboard's **Visitors** page:

- **When.** Three seconds after the bootstrap, and never while consent is pending (`grantConsent()` starts it) or when the browser sends Global Privacy Control (`navigator.globalPrivacyControl`).
- **What it sends.** One WebSocket to `GET /api/v1/widget/site-visitors`, whose query names the tab, the page's path, when the visit began, how many pages it has seen, the referring site's host, the browser's language and whether it looks like a phone. When the visitor has a conversation, a realtime ticket for it proves who they are. A single-page site's new path goes as a `page` frame. `ping` every 30 seconds keeps it, answered without waking the object.
- **What it keeps.** In session storage, under `openchat:visit:<website key>`: the tab's random ID, when the visit began, the page count, the last page and the referring host. A visit restarts after 30 minutes without a page. It ends with the tab.
- **A member's message** (part 3). The widget connects with `invites=1`, and may receive `{"v":1,"type":"invite","data":{"token","content","name"}}`. It shows the words as a greeting from the member, by `name`, or from the team when the website hides names, in place of any greeting on show. When the visitor answers, `invite: token` goes with their message instead of `greetingId`. The token, signed by the installation for an hour, carries the member, the website and the words, so the installation stores exactly what the member wrote, before the visitor's message; one that does not verify is ignored. A member's message goes in whatever the conversation's state, unlike a greeting.
- **Failures.** It tries again after 5, 10, 20, 40 and 60 seconds, and stops after six attempts in a row that did not stay open for 30 seconds. The chat works the same without it.

## Powered by OpenChat

[ADR-0051](decisions/0051-powered-by-link-in-the-widget.md). The window ends with one line of small text, "Powered by OpenChat", under the composer and under the Help tab. The widget shows it only when the bootstrap says `credit: true`, so a bundle from before the change, or a server from before it, shows none.

The server decides, the first that applies:

1. The installation set the Worker variable `WIDGET_CREDIT` to `off`: never.
2. `workspaces.credit_required` is 1 for the website's workspace: always. Nothing in this repository writes that column; it is for whoever runs the installation, as OpenChat Cloud does by plan.
3. Otherwise: unless the website's settings have `hideCredit: true`.

The link is `https://www.openchat.run/?utm_source=widget`, in a new tab, with `rel="noopener"` and `referrerpolicy="origin"`: openchat.run learns the site's host, and only from a visitor who clicks. The line is text in the widget's own bundle. Nothing is loaded from openchat.run to draw it, and no ID is in the address. "Powered by" is a string like any other (`poweredBy`, with `%s` where the link goes); the name is not translated.

## Translated replies

A team reply translated automatically (ADR-0024) carries `original`, what the team member wrote. The widget labels it **Translated automatically**, with **Show original** to see the member's words, marked with their language.

## Languages

The widget speaks English, Spanish, French, German, Italian, Portuguese, Dutch, Japanese, Korean, Simplified Chinese, Traditional Chinese, Arabic, and Hebrew. It chooses the first of these that it speaks:

1. `data-locale` on the script tag, or `OpenChatConfig.locale`. A site in several languages sets it per page.
2. The website's **Widget language** setting, under Workspaces, unless it is Automatic.
3. The page's `<html lang>`.
4. The visitor's browser languages, in order.
5. English.

A tag matches by its language, so `pt-BR` is Portuguese and `de-AT` German. Chinese is Traditional for `zh-Hant`, `zh-TW`, `zh-HK`, and `zh-MO`, and Simplified otherwise. The panel and the button carry a `lang` attribute, so that screen readers pronounce them correctly. File sizes use the language's number format and units.

The button's label is chosen by the loader, before the website's setting is known, from steps 1, 3, and 4. The chat bundle corrects it once the setting arrives.

**The visitor's language, for translation** ([ADR-0024](decisions/0024-automatic-translation.md)). Each message the visitor sends carries `language`: the language the widget chose, or, if it speaks none of those named in steps 1 to 4, the first one named, so that a visitor whose browser is in Russian is `ru-RU`, not English. The server keeps the first one it receives on the conversation.

**Not translated:** the welcome message, which is shown as the site owner wrote it, and agents' replies. Follow-up emails are in English. The dashboard has [its own language choice](dashboard.md#languages).

**Right-to-left languages** ([ADR-0035](decisions/0035-right-to-left-languages.md)). In Arabic and Hebrew the panel and the greeting bubble carry `dir="rtl"`, and mirror: the styles use logical properties (`inset-inline-start`, `padding-inline-start`, `border-end-start-radius`, `text-align:start`) rather than left and right, the send arrow and the help tab's back arrow point the other way, and the visitor's bubbles are on the left. The button stays where the page puts it, bottom right, since the page is the site's. Messages keep `dir="auto"`, so each reads in its own direction whatever the panel's. A file name in a translated sentence is wrapped in Unicode isolates, so its direction cannot reorder the words around it. Arabic writes numbers and times with Western digits (`ar-u-nu-latn`), as most Arabic websites do. New styles must keep to logical properties, or they break one direction.

**The translations have not been reviewed by native speakers.** They were written with care and are checked for completeness by `apps/widget/src/locale.test.ts`, which also keeps the list in step with the API's `language` setting. Corrections are welcome: change `apps/widget/src/strings.ts`, where English is the source and every language must have every key.

### Adding a language

1. Add it to `LOCALES` and `OPEN_LABEL` in `apps/widget/src/locale.ts`, and its strings to `apps/widget/src/strings.ts`.
2. Add it to the `language` enum in `WidgetSettingsSchema`, `AppLanguageSchema` and the help centre's languages (with `HELP_LANGUAGES`), run `pnpm contracts:generate`, and add it to the dashboard ([how](dashboard.md#adding-a-language)).
3. A right-to-left language also goes in `dirOf` in `locale.ts` ([ADR-0035](decisions/0035-right-to-left-languages.md)).
4. Check the bundle budget with `pnpm verify`.
