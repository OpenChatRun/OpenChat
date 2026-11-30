# ADR-0025: Sign in with an email code or Google

**Status:** Accepted (the owner, 30 November 2026)

## Context

Team members sign in with an email address and a password. A new account starts without one: its first email
carries a link to choose it. People forget passwords, the link expires after 7 days, and a merchant who installs the
Shopify app has to leave it, find our email and choose a password before their chat goes live, which Shopify's
reviewer could not do.

The owner asked for sign-in with a one-time code sent by email, instead of a password, and with Google.

Three things constrain it:

- An installation does not always send email. `EMAIL_PROVIDER` may be unset on a self-hosted server.
- App Store, Google Play and Shopify reviewers sign in to a demo account and cannot read our email.
- The iPhone and Android apps already in people's hands sign in with a password, and must keep working.

## Decision

Sign-in offers, in this order: a code by email, Google, and a password.

1. **Email code.** The person types their email and asks for a code. If an active account has that address, a
   6-digit code is emailed. It lasts 10 minutes, is stored only as a hash, works once, and fails after 5 wrong tries,
   after which a new one must be asked for. Asking answers the same, at once, whether or not the account exists, as
   a password reset does: the email is sent from a background job that holds only the user's ID, and the code is
   made as it is sent. Asking is limited per address and per IP address, silently past the limit; trying a code
   counts against the same per-account and per-IP limits as a password. A good code also proves the address.
   Offered only when the installation can send email.
2. **Google.** "Continue with Google" signs in to an **existing** account whose email is the Google account's
   verified email. It creates no account. It is the OpenID Connect authorisation code flow with PKCE, run by the
   server, with the state and the verifier in a short-lived `HttpOnly` cookie. The ID token comes straight from
   Google's token endpoint over TLS, so its claims are trusted without checking its signature (OpenID Connect Core
   3.1.3.7); `email_verified` must be true and `aud` must be this installation's client. Offered only when the
   installation has `GOOGLE_CLIENT_ID` and the secret `GOOGLE_CLIENT_SECRET`, each its operator's own Google client.
   - The dashboard ends on the server: the callback sets the usual refresh cookie and opens the dashboard.
   - The phone app opens the start address in the system's sign-in browser with its own PKCE challenge. The callback
     sends it back to the app's URL scheme with a one-time code that lasts 60 seconds, and the app exchanges that
     code, with its verifier, for tokens. A code read by another app on the phone is useless without the verifier.
3. **Password.** Kept, behind "Use a password instead", for accounts that have one: everyone who has one today, and
   the demo accounts reviewers use. Nothing changes for it: same limits, same reset. A new account no longer needs
   one: its first email says how to sign in, and the link to choose a password stays only for installations that
   cannot send codes.

Every way of signing in makes the same session as a password does today. The discovery document says which ways an
installation offers (`auth.methods`), so the apps show only those, and an older app, which knows only passwords, is
unaffected.

The Shopify app, on Cloud, signs the merchant straight in to the account it made for their shop: Shopify's session
token proves they are an admin of that shop. That is a separate change, in the private repository's ADR-0002.

## Consequences

- People no longer need a password. Someone who controls the email address controls the account, which was already
  true through password reset.
- A code is 6 digits, so it must not be guessable in its life: 5 tries a code, the account limit of 10 tries in 15
  minutes, and the IP limit of 50, keep the chance of a guess under 1 in 10,000 a day for an account.
- Google sign-in shares the email address with Google only as far as the person already does, and Google learns
  which installation they use. The privacy documents of an installation that turns it on must say so; Cloud's do.
- Operators set up their own Google client to offer it. Nothing about Google is in the code beyond its public
  endpoints.
- Migrations: a table for codes, and one for the app's one-time Google codes. Both expand only.
- A new API minor version, for the discovery field and the new routes.
