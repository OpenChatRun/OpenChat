# Single sign-on

People can sign in to your installation's dashboard, and to the phone apps, with your company's own identity provider: Okta, Microsoft Entra ID, Keycloak, or another that speaks OpenID Connect. When someone is removed there, OpenChat signs them out within about an hour. The decision and its reasons are in [ADR-0050](../architecture/decisions/0050-single-sign-on.md).

**What has been tried:** Okta and Keycloak 26, on 31 December 2026. The steps for Microsoft Entra follow its documentation and have not been tried with OpenChat yet. Test with one account before you tell your team, including [what happens when you disable it](#try-it).

The phone apps need version 1.15.0 or later, and OpenChat 1.24.0 or later. Nothing more is set up for them: they use the same redirect address. If you make it the only way in, older apps cannot sign in at all, so ask your team to update first.

## Before you start

- People need an account in OpenChat first, with the same email address as at your provider. Single sign-on creates none: an installation admin adds them under **Settings**, **Accounts**, as for everyone.
- For Google Workspace, use [Continue with Google](deployment.md#fresh-install-oc-deploy) instead. Google's address signs in every Google account in the world, so OpenChat refuses it here.

## 1. Add OpenChat to your provider

Every provider asks for a **redirect address** (also called a redirect URI or callback). It is:

```
https://<your OpenChat address>/api/v1/auth/sso/callback
```

You need three things back: the **issuer**, a **client ID** and a **client secret**. The issuer must be exactly what the provider's own document says: open `<issuer>/.well-known/openid-configuration` in a browser, and copy the value of `"issuer"`, with or without a slash at the end as it is there.

### Okta

1. In the Admin Console, under **Applications**, choose **Create App Integration**, **OIDC - OpenID Connect**, **Web Application**. If Okta's new wizard says it cannot make OIDC apps, they are under its **Classic experience** tab. Choose **Use Okta-generated client ID**.
2. Under **Grant type**, tick **Refresh Token** as well as Authorization Code. Without it, OpenChat asks people to sign in again every 12 hours.
3. Give the redirect address, and assign the people or groups who use OpenChat.
4. Copy the client secret when Okta shows it: it does so only once.
5. The issuer is `https://<your organisation>.okta.com`.

Both **Suspend** and **Deactivate** in Okta sign the person out of OpenChat at the next hourly check.

### Microsoft Entra ID

1. In the Entra admin centre, under **App registrations**, choose **New registration**, with **Accounts in this organizational directory only**, and the redirect address as type **Web**.
2. Under **Certificates & secrets**, make a client secret. Note when it expires: the day after it does, everyone is signed out.
3. Under **Token configuration**, add two optional claims to the **ID** token: `email` and `xms_edov`. The second says that Entra knows the address belongs to your organisation. Entra has no other way to say so, and OpenChat links nobody without it.
4. The issuer is `https://login.microsoftonline.com/<your tenant ID>/v2.0`. The addresses with `common` or `organizations` let in people from any company, so OpenChat refuses them.
5. By default anyone in your directory can open the app. To choose who, turn on **Assignment required** under **Enterprise applications**.

### Keycloak

1. In your realm, create a client of type **OpenID Connect** with **Client authentication** on and only **Standard flow** ticked, and the redirect address under **Valid redirect URIs**.
2. The secret is under **Credentials**. The issuer is `https://<your Keycloak>/realms/<realm>`.
3. Each person's **Email verified** must be on.

## 2. Give them to OpenChat

**Installed with `oc deploy`:**

```bash
SSO_CLIENT_SECRET=... pnpm oc deploy --env acme \
  --sso-issuer https://acme.okta.com --sso-client-id <client ID> --sso-name Acme
```

`--sso-name` is what the button says: **Continue with Acme**. They are remembered for later deploys. To replace only the secret, deploy with `SSO_CLIENT_SECRET` set and no other `--sso` option. `--no-sso` takes single sign-on out, and ends the sessions made with it.

**Installed with the Deploy button:** in the Cloudflare dashboard, open your Worker, **Settings**, **Variables and Secrets**, and add `SSO_ISSUER`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET` and `SSO_NAME`, each as a secret, because the next build removes plain variables. `DATA_ENCRYPTION_KEY` must be there too: the button made it.

## Try it

1. Open your OpenChat address in a private window, and choose the new button.
2. Sign in with a test account that has the same address in OpenChat. You land in the inbox. Under **Settings**, **Accounts**, that person now has **Remove single sign-on link**.
3. Disable the test account at your provider, and wait an hour. The dashboard should ask that person to sign in again, and the provider should refuse. If it does not, your provider still renews access for disabled accounts: look for a setting that ends a user's sessions, and deactivate people in OpenChat as well.

## Making it the only way in

```bash
pnpm oc deploy --env acme --sso-only on
```

On a button install, add the secret `SSO_ONLY` with the value `on`. Then the server refuses passwords, email codes, Google and password resets. Everyone signed in another way has to sign in again. API keys and AI tools stop working for each person who has not signed in through the provider, or whom it has refused, and work again once they sign in.

Before you turn it on, sign in with it yourself, as an installation admin.

**Locked out?** If the provider is down or a setting is wrong, nobody can sign in, and that is on purpose. Take it off with `--sso-only off`, or remove `SSO_ONLY` from the Worker. Sessions from before then work again. The link that `oc recover` prints works only after that.

## What goes wrong

| On the sign-in page | Why |
|---|---|
| No button | A setting is missing or wrong. The Worker's log has an `sso_misconfigured` line that says which |
| "No account here uses your address" | Nobody added them under **Settings**, **Accounts**, their address differs at the provider, or they are deactivated |
| "did not confirm your email address" | The provider did not say the address is verified: the `xms_edov` claim in Entra, or **Email verified** in Keycloak |
| "linked to someone else" | The address belonged to another person at your provider, or their account there was made again. If it is right, an installation admin removes the link under **Settings**, **Accounts** |
| "did not let you in" | They cancelled, or the provider has not given them access to OpenChat |
| "did not work" | The log has an `sso_failed` line with a `reason`: `sso_issuer_mismatch` means `SSO_ISSUER` is not exactly the provider's; `sso_token_401`, that the client ID or secret is wrong or has expired |

`sso_check_unanswered` in the log means that the provider did not answer the hourly question, or refused OpenChat's own secret. If that lasts 24 hours, everyone who signed in through it is signed out.
