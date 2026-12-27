# The dashboard

The team inbox and its settings pages, in `apps/dashboard`: a React single-page app served by the API Worker. This page covers its live connection, notifications and languages. Its layout and colours are in the [design system](design-system.md), and what it does for accessibility in [accessibility](accessibility.md).

## Live connection and notifications

`LiveProvider` (`src/inbox/live.tsx`) holds the workspace's one agent socket ([realtime](realtime.md)) for as long as the dashboard is open, on every page. So a member counts as online with any page open, and new messages are heard of outside the inbox. It keeps the cached lists and conversations fresh and asks again for the unread count behind the rail's badge and the tab's title. The person's other workspaces have no socket: their counts, on the workspace switcher, are asked for every minute with the same `inbox-summary` request.

`src/inbox/alerts.ts` announces a message with a sound and a browser notification, by the same rules as push to the phone (`services/api/src/push/fanout.ts`), except that being assigned a conversation is not announced. Notifications come from the open page: there is no web push and no service worker, so nothing arrives once the dashboard is closed. Of several open tabs, the first to claim a message in local storage announces it. The choices are local preferences (`openchat.alerts.*`).

## Languages

The dashboard speaks the same languages as the [widget](widget.md#languages) and the iPhone app: English, Spanish, French, German, Italian, Portuguese, Dutch, Japanese, Korean, Simplified Chinese, Traditional Chinese, Arabic, and Hebrew. It chooses:

1. The language picked in the dashboard, under the sign-in card or, signed in, in Settings. It is kept in this browser (`openchat.language` in local storage) and, when signed in, in the account (`users.language`), because it is the language translation is into ([ADR-0024](decisions/0024-automatic-translation.md)). A browser that has never been given one takes the account's at sign-in. Otherwise, at sign-in the account is told the language this browser shows, so the device used last wins.
2. The browser's languages, in order. Tags match as they do for the widget, so `zh-HK` is Traditional Chinese.
3. English.

Choosing a language reloads the page, so that everything changes at once. The page's `<html lang>` follows the choice, for screen readers. Dates and times use the language's format.

**The menu.** `DAILY` and `SETTINGS` in `src/pages/workspace-pages.tsx` are the rail and the settings menu, with who sees each page. Pages kept the addresses they had before the menu was regrouped (`/members`, `/email`, `/integrations`, `/admin/people`), so links and bookmarks work; the newer ones are under `/settings/`. A channel page (`ChannelPage` in `websites.tsx`) shows one channel for every website, with the same forms and cached data as each website's own tabs. The server decides who may read or change anything; the menu only leaves out what it would refuse. OpenChat Cloud adds its billing link to the group marked `data-settings-group="workspace"`.

**Right to left** ([ADR-0035](decisions/0035-right-to-left-languages.md)). In Arabic and Hebrew, `<html dir="rtl">` is set with the language, and the whole dashboard mirrors: the rail runs down the right, and the inbox's panes, bubbles and menus swap sides. This works because no class names a side: margins, padding, offsets, borders, corners and alignment use Tailwind's logical classes (`ms-`, `me-`, `ps-`, `pe-`, `start-`, `end-`, `border-s`, `rounded-ee-`, `text-start`, `text-end`), and `styles.css` uses logical properties. A lint rule refuses `ml-`, `mr-`, `pl-`, `pr-`, `left-`, `right-`, `text-left`, `text-right`, `border-l`, `border-r` and `rounded-l…`/`rounded-r…` in `apps/dashboard/src` outside `i18n/`. Icons that point along a line (back, send, sign out, and the arrows in team rules and editors' back links) flip with `rtl:-scale-x-100`; others do not. What people write, in messages, notes and every text area, carries `dir="auto"`, so each reads in its own direction. In those languages `t()` wraps each value it fills in with Unicode isolates, so a name, address or number written left to right keeps its place in the sentence. Arabic writes numbers with Western digits (`intlLocale()` gives `ar-u-nu-latn`). Arabic has six plural forms and `tn()` chooses between two, so its `…Other` texts are worded to read correctly with any count, usually as a label and a number.

**Not translated:** what the server says, such as error messages and the names of audit actions it does not know; what people write, such as tag names, workspace names and messages; and email sent to visitors.

**The translations have not been reviewed by native speakers.** Corrections are welcome, in `apps/dashboard/src/i18n/`.

### How the strings work

- `en.ts` is the source. Every other language is typed as `Messages`, so a missing key fails the type check, and `i18n.test.ts` checks that each keeps the same `{placeholders}`.
- `t(key, values)` fills placeholders. A sentence with an element in it, such as a name or a time, uses `tNode`, so that each language puts the element where its grammar needs it.
- A message with a number has two keys, `…One` and `…Other`, and `tn(base, count)` chooses by `Intl.PluralRules`. Languages without a plural, such as Japanese, give the same text for both.
- Audit-log sentences are whole templates, such as `{actor} added {target}`, not pieces joined in English word order.

### Adding a language

Add it to the widget first ([how](widget.md#adding-a-language)), then to `LANGUAGES` in `apps/dashboard/src/i18n/locales.ts`, with a catalog beside `en.ts` and an entry in `CATALOGS`. The test fails until the dashboard and widget offer the same languages. A right-to-left language also goes in `dirOf` there.
