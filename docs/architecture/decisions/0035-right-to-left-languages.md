# ADR-0035: Right-to-left languages, starting with Arabic and Hebrew

Status: Proposed, 2026-12-12. The owner asked for it ("let's do it"); the choices below are for them to accept.

## Context

OpenChat speaks 11 languages, all written left to right: English, Spanish, French, German, Italian, Portuguese,
Dutch, Japanese, Korean, and Simplified and Traditional Chinese. The same list is in the widget
(`apps/widget/src/locale.ts`), the dashboard (`apps/dashboard/src/i18n/locales.ts`), the phone apps, the help
centre's pages and article languages (`HELP_LANGUAGES`), the emails a visitor receives (`reply-emails.ts`,
`email-channel-replies.ts`), the assistant's small talk (`assistant.ts`), and the contract (`AppLanguageSchema`, a
website's `language`, the help centre's languages).

Messages already work in any script: bubbles carry `dir="auto"`, so an Arabic message from a visitor reads correctly
today. What is missing is the interface: a shop in the Gulf or in Israel cannot give its visitors a widget in their
language, and its team cannot use the dashboard or the app in theirs. Tidio and Intercom offer both.

A right-to-left language needs more than words. The layout mirrors: what is on the left goes on the right, arrows
point the other way, text aligns right. And text that mixes directions, such as an Arabic sentence with an order
number, an email address or a product name in English, must keep its pieces in order.

## Decision

### Which languages

**Arabic** (`ar`, Modern Standard Arabic, which every Arabic-speaking country reads) and **Hebrew** (`he`). They are
the two right-to-left languages with the most online shops. Persian and Urdu can follow the same path later; nothing
below is specific to two.

### Where

Everywhere the 11 languages are, in this order, each step usable on its own:

1. **What visitors see.** The widget, in both languages and mirrored; the help centre's public pages, with Arabic and
   Hebrew as article languages; the emails a visitor gets; the assistant's greeting and thanks. A website's
   `language` setting and the contract's language lists gain `ar` and `he` (an API minor bump). This is the step
   that lets a shop serve its customers, so it goes first.
2. **The dashboard.** Both languages, and the layout mirrored: `dir="rtl"` on the page, and Tailwind's logical
   classes (`ms-`/`me-`, `ps-`/`pe-`, `start`/`end`) in place of left and right, so one stylesheet serves both
   directions. Icons that point (back, next, send) are flipped; others are not.
3. **The phone apps** (private repository). Both languages, React Native's right-to-left layout (`I18nManager`,
   which takes effect after the app restarts, as the system does when the phone's language changes), and store
   listings in Arabic and Hebrew. Needs a store build.

The website openchat.run is not in this ADR. It is marketing, and can follow if the owner wants it.

### How

- **The launcher stays where the website puts it**, bottom right. The page is the shop's, not ours. Inside the panel
  everything mirrors.
- **Mixed text** is isolated where we insert it: names, emails, numbers and links in a translated sentence are
  wrapped so they keep their own direction (`<bdi>` in HTML, Unicode isolates in plain text and in the apps).
- **Plurals.** The dashboard and widget pick between "one" and "other". Hebrew fits. Arabic has six forms; rather
  than add them to every catalogue, the Arabic strings are written to read correctly with a number beside a noun
  that does not agree with it (as in a label "المحادثات: 5"), which is the usual practice in Arabic software.
- **Dates and numbers** already come from `Intl` with the chosen language. Arabic uses Western digits (0-9), as
  most Arabic websites and apps do, by asking `Intl` for the `latn` numbering system.
- **Fonts:** the system's, as now. Every platform OpenChat runs on has Arabic and Hebrew fonts.
- **Translations** are written by the project's AI agent, as the other ten were, and listed in
  [known issues](../../known-issues.md) as needing a native speaker's review.
- **Automatic translation** ([ADR-0024](0024-automatic-translation.md)) needs no change: its models already handle
  Arabic and Hebrew, and a visitor's language is already detected from their messages.

## Consequences

- Shops writing in Arabic or Hebrew can give their visitors, and their team, OpenChat in their language.
- Every later change to the interface must use logical CSS and isolate inserted text, or it breaks one direction.
  A lint rule refuses Tailwind's `ml-`, `mr-`, `pl-`, `pr-`, `left-`, `right-`, `text-left` and `text-right` in the
  dashboard, and the widget's styles are written with logical properties.
- 13 languages to translate every new string into, not 11.
- Until a native speaker has read them, the Arabic and Hebrew texts may sound machine-made.
