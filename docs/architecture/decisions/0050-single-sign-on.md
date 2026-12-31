# ADR-0050: Single sign-on with the company's own identity provider

**Status:** Accepted, 2026-12-30, by the owner: one provider for the installation, not one for each workspace, set by
whoever deploys it and not in the dashboard.

**Step 2 note, 31 December 2026.** Built: the phone app signs in the same way, from API minor 49 and app 1.15.0. See
[what was settled](#settled-while-building-step-2).

## Context

People sign in with a code by email, Google, or a password ([ADR-0025](0025-email-codes-and-google-sign-in.md)). A
company that runs Okta, Microsoft Entra ID, Keycloak or the like wants its people to use that instead: one account, the
company's own second factor, and one place to remove someone who leaves. OpenChat offers none of the three. There is no
second factor of its own, and someone who leaves has to be deactivated here by hand.

[Cloudflare Access](0048-staff-side-behind-cloudflare-access.md) does not replace this. It says that a device was let
through. Who the person is stays their OpenChat sign-in.

What the providers' documentation says, read on 2026-12-30:

| Fact | Consequence |
|---|---|
| Google and Microsoft both say to know a person by `sub`, not by email, which can change | The link between the two accounts is the provider's issuer and `sub` |
| Entra's token has no documented `email_verified`. An optional claim, `xms_edov`, says that the owner of the email's domain was verified | Either claim counts, and an address with neither is refused |
| Entra's refresh tokens last 90 days for a web app, and an administrator can revoke them. Its page does not say what disabling a person does to them, and neither does Okta's | Must be tried on real providers before we promise it |
| Okta can replace the refresh token on each use, and treats a second use of an old one as theft | One check at a time for each person, and the new token is stored before anything else |

## Decision

An installation can have one OpenID Connect provider.

### 1. Set by the operator, not in the dashboard

`SSO_ISSUER`, `SSO_CLIENT_ID` and the secret `SSO_CLIENT_SECRET` turn it on. `SSO_NAME` is what the button says, as in
"Continue with Acme", and `SSO_ONLY=on` makes it the only way in. `oc deploy` sets and remembers them, as it does
Google's. An installation from the Deploy button sets them on the Worker.

So nobody signed in to OpenChat can point sign-in at a provider of their own. And there is always a way back from a
broken provider, for whoever runs the installation: take `SSO_ONLY` off.

It needs `DATA_ENCRYPTION_KEY`, for the refresh tokens. Half a setting offers nothing. With `SSO_ONLY=on` it refuses
every sign-in, with an error the log explains, instead of quietly letting passwords back in.

### 2. The sign-in

The authorisation code flow with PKCE, state and nonce, as for Google, sharing its code. The provider's addresses come
from its discovery document, which must name exactly the issuer that was set, and must all be `https`. That also refuses
Entra's `common` and `organizations` addresses, which would let in any company's people. The ID token comes straight
from the token endpoint over TLS, so its issuer, audience, nonce and expiry are checked but not its signature (OpenID
Connect Core 3.1.3.7).

Google's own issuer is refused, with a pointer to Continue with Google. It is every Google account's, and that way in
already knows which addresses Google can vouch for.

### 3. Which account

1. An account already linked to this issuer and `sub` is signed in, whatever its email now is.
2. Otherwise, an active account with the same email is linked, if the token says that the address is verified and the
   account has no link yet. The link is permanent until an installation admin removes it.
3. Otherwise nobody is signed in, and the page says why. No account is created: an admin adds people as today.

An address that passes to a new person at the company comes with another `sub`, so it does not open the old account.

Installation admins are linked by the same rule. An operator who sets a provider trusts it to say who their people are,
and whoever can read an admin's email can already ask for a code.

### 4. Someone removed at the provider loses access here

At sign-in OpenChat asks for `offline_access` and keeps the refresh token, encrypted, one for each person. About once
an hour a job uses it.

- **The provider refuses it** (`invalid_grant`): the sessions made by single sign-on end, with their open sockets and
  their phones' notifications.
- **The provider does not answer:** it is asked again, and after 24 hours the same sessions end.
- **The provider gave no refresh token:** the session ends 12 hours after sign-in, and signing in again asks the
  provider.

With `SSO_ONLY=on`, the person's API keys and AI tools are also refused until they next sign in. They are not revoked,
because a provider answers the same for someone who left and for a token that merely ran out.

Someone removed keeps access for up to about an hour. Deactivating the account in OpenChat still works at once.

### 5. Single sign-on only

With `SSO_ONLY=on`, passwords, codes, Google and password resets are refused by the server, not only hidden, and
sessions made another way stop working at their next request. The sessions are not deleted, so taking the setting off
brings them back until they would have ended.

Discovery's `auth.methods` gains `sso`, with the button's name. Apps already show only the ways it lists.

### Data

- `sso_identities`: the user, issuer and `sub`, unique together, the sealed refresh token, when it was last checked and
  since when the provider has not answered.
- `auth_sessions.method`: how the session was made. NULL, for older ones, counts as another way.

Both only add, so the previous Worker keeps working.

## Steps

1. **The dashboard:** sign-in, linking, removing a link, `SSO_ONLY`, and the hourly check. Released together, since
   the setting without the check would promise more than it does. Tried first on a real Entra or Okta, and on Keycloak.
2. **The phone app:** the same return as Google's ([ADR-0038](0038-google-sign-in-returns-to-a-verified-address.md)),
   in a new app version. Until it is out, the app cannot sign in to an installation with `SSO_ONLY=on`, and the guide
   says so.
3. **Later, if asked for:** allowed groups, making accounts at first sign-in, and the provider's own sign-out notice
   (back-channel logout), which would end access at once.

OpenChat Cloud does not get this. Its customers share one installation, so it needs a provider for each organisation,
and a way to prove that an organisation owns its email domain. That is a decision of its own.

## Settled while building step 1

- **One mechanism ends access.** A person whose provider gave no refresh token also gets a check, 12 hours after sign-in.
  It finds nothing to ask with and ends their sessions, sockets and phones, and with `SSO_ONLY` their API keys, as a
  refusal does. So no session needs an end date of its own.
- **The email can come from the provider's userinfo address,** when the ID token has none or does not say
  whether it is verified, and only for the same `sub`. Okta's has the email and leaves out `email_verified`. An ID token
  that says the email is not verified is believed.
- **Any `SSO_ONLY` value but `off` counts as on,** so that a slip such as `true` does not quietly leave passwords working.
- **Moving to another provider replaces the links.** Links to the old one no longer sign anyone in, and each person is
  found by email once more.
- **Tried on Keycloak 26,** as it comes and with refresh token rotation: disabling a person made the next check end their
  sessions, and enabling them let them sign in again.
- **Tried on Okta,** on a trial organisation: suspending a person and deactivating one each made the next check end their
  sessions, and a person no longer suspended could sign in again. Entra is still to be tried.

## Settled while building step 2

- **The app comes back as from Google:** to the same verified address ([ADR-0038](0038-google-sign-in-returns-to-a-verified-address.md)),
  with a one-time code that only its own PKCE verifier can exchange, and with the server's address. The provider needs no
  second redirect address, because it only ever returns to the installation.
- **A code remembers how it was earned.** One from single sign-on works only at its own exchange address, and Google's
  only at Google's. Otherwise a code could become a session that the hourly check does not know about.
- **The app's session is one of single sign-on's,** so the hourly check ends it, with its notifications, as it does the
  dashboard's.
- **An app that meets an older server** (API minor 48) with `SSO_ONLY=on` says that the installation needs an update,
  instead of showing a password form that would be refused.

## Alternatives

- **SAML.** Older, and needs XML signature checking, a common source of holes. The providers above all speak OpenID
  Connect.
- **A second factor of our own.** Useful to teams with no provider, and a separate decision. It would not remove
  someone who leaves.
- **Settings in the dashboard.** Easier for an installation from the Deploy button. But a stolen admin session could
  then take over every account, and a mistake could lock out everyone who could correct it.

## Consequences

- The provider learns when each person signs in, and about once an hour that OpenChat still has them signed in. The
  privacy guide must say so.
- With `SSO_ONLY=on`, a provider that is down stops new sign-ins at once, and ends existing ones after 24 hours.
- A provider that forgets refresh tokens early makes people sign in more often, and pauses their API keys each time.
- We cannot test every provider. The guide names those that were tried.
