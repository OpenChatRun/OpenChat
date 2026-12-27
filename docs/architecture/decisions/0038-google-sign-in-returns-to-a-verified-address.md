# ADR-0038: Google sign-in in the phone app returns to a verified web address

**Status:** Accepted, 2026-12-17, by the owner: the app's minimum goes to iOS 17.4; the scheme is refused in the first
server release at least 30 days after the new app is live on both stores; and white-label apps are out of scope, as the
app is closed source and only the official one exists ([open questions](#open-questions)).

**Step 1 note, 17 December 2026.** Built as decided. openchat.run publishes both files and the page (website #44); the
Android file names the Play app signing certificate, read from the Play API's generated APKs, and Google's Digital
Asset Links API reads it back. The server accepts the address exactly, with no query or fragment, beside the schemes
(#298), released in 1.9.4.

**Step 2 note, 17 December 2026.** Built as decided in app version 1.10.0 (private repository): Google sign-in returns
to the address, the app claims it (Android App Link, iOS associated domain) and needs iOS 17.4, and the sign-in screen
explains `google_unproven_address`. Sent to Apple and Google for review the same day, before a real-phone check, at the
owner's request; a real Android phone and iPhone are still to confirm the return. Step 3's 30 days count from the day
1.10.0 is live on both stores.

**Step 3 note, 27 December 2026.** The server refuses `openchat://` from 1.19.12, and `APP_URL_SCHEMES` is gone. The
owner chose not to wait the 30 days: on iPhone the return did not work from 1.10.0 to 1.12.2, for want of
`webcredentials` in the associated domains, and 1.12.3, tried on a real iPhone, went on sale the same day. Someone with
an app older than 1.10.0 is told to update it, or to sign in with a code or a password.

## Context

[ADR-0025](0025-email-codes-and-google-sign-in.md) lets the phone app sign in with Google. The app makes a PKCE
verifier, opens the installation's start link in the system sign-in browser with the verifier's challenge and a return
address of `openchat://auth/google`, and gets back a one-time code that only its verifier can exchange for a session.

The [second security review](../security-review-2026-12.md#second-pass-2026-12-08) found the weak point: the challenge
and the return address come from the start link, which anyone can write. Someone who writes a link with a challenge of
their own and sends it to a member gets the member's session if:

1. the member opens the link in an ordinary browser, not the app, and signs in at Google, and
2. an app of the attacker's on the member's phone also claims the `openchat://` scheme, so the browser hands it the
   code.

The attacker holds the verifier, so the code is good to them. A custom scheme proves nothing: on Android and on iOS any
app can declare `openchat://`, and the system does not promise which one opens it. Inside the app itself the attack does
not work: on iOS the sign-in browser (`ASWebAuthenticationSession`) returns to the app that opened it, whatever the
scheme. But the server cannot tell a link the app opened from one an attacker sent.

A **verified web address** can be claimed only by apps its owner names. On Android the site publishes
`/.well-known/assetlinks.json` with the app's package and signing key (App Links); on iOS,
`/.well-known/apple-app-site-association` with the team and bundle ID (universal links). An app that declares that it
opens such an address, and that the system has checked against the file, is the only one that can, and a browser that
reaches it opens that app or, without it, loads the page.

What the app's sign-in library, `expo-web-browser` 58, supports was checked in its source:

- **iOS 17.4 and later:** `openAuthSessionAsync(url, 'https://…', { preferUniversalLinks: true })` uses
  `ASWebAuthenticationSession`'s HTTPS callback, which needs the Associated Domains entitlement for the host.
- **iOS before 17.4:** only a custom scheme. The app supports iOS 16.4 and later today.
- **Android:** the library waits for a link that starts with the return address, so an App Link that opens the app
  is picked up as a scheme is today.

## Decision

1. **One return address for every installation:** `https://www.openchat.run/app/google-return`. The apps are built
   once and sign in to any installation, so the address cannot be the installation's own. `www.` because the bare
   domain redirects there, and App Links verification does not follow redirects.
2. **The website publishes** `assetlinks.json` and `apple-app-site-association` for that path only, naming the
   official app on each platform, and a plain page at the path for a browser without the app ("Open the OpenChat app
   to finish signing in"). The page reads nothing and sends nothing. The code in its address is useless without the
   app's verifier.
3. **The app** declares the address (Android intent filter with `autoVerify`, iOS `applinks:www.openchat.run`), and
   asks for it as its return address, on Android and on iOS 17.4 and later. What happens on older iOS is open
   question 1.
4. **The server** accepts the verified address as a return address, beside the schemes in `APP_URL_SCHEMES`. It is
   fixed: the only app is the official one, so there is no setting for another.
5. **Refusing the scheme**, which is what closes the gap, comes later, once the new app has been out long enough: the
   server then refuses a custom-scheme return address from a sign-in. Until then nothing gets safer; the app is merely
   ready.

## Steps

1. **Website and server.** The two well-known files and the page; the server accepting the address; tests that the verified address
   is accepted and others are not. Released, and Cloud deployed.
2. **App.** The return address, the entitlement and intent filter, and new store builds. Tried on a real Android phone
   and a real iPhone: that the system opens the app for the address, that a sign-in works, and that a browser without
   the app shows the page.
3. **Refusing the scheme**, on the date the owner chooses. The known issues and the guide say from when an old app
   cannot use Continue with Google.

## Open questions

The owner answered all three on 17 December 2026.

1. **iOS before 17.4.** The server cannot tell the app's sign-in from a link someone else wrote, so it cannot accept
   `openchat://` from old iPhones only: while it accepts the scheme from anyone, the gap stays open on every phone,
   Android included. Recommended: raise the app's minimum to iOS 17.4 in step 2, so that every current app can use the
   verified address, and refuse the scheme at step 3. Phones that cannot update past iOS 16 then keep the app version
   they have, which loses Continue with Google at step 3. The alternative is to keep iOS 16.4 and never refuse the
   scheme, which leaves the gap as it is.
2. **When to refuse the scheme.** Recommended: in the first server release at least 30 days after the new app is live
   on both stores. An app older than that loses Continue with Google, and keeps code and password sign-in.
3. **White-label apps.** Out of scope: the app is closed source, and only the official one exists. `APP_URL_SCHEMES`
   stays until step 3, when the scheme is refused for every app.

## Consequences

- Once the scheme is refused, a link someone else wrote can no longer give an app of theirs a member's session.
- openchat.run becomes part of signing in on the phone: the well-known files must stay published, and changing the
  website's host or the app's signing key needs the files changed first.
- An app from before step 2 loses Continue with Google at step 3. Code and password sign-in are unchanged.
- Self-hosted installations need nothing new: the official app's return address is the default.
