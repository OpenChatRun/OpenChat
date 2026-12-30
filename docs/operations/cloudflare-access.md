# Only from your team's devices: Cloudflare Access and Cloudflare's client (WARP)

By default the dashboard's sign-in page answers anyone on the internet, and passwords, codes and limits guard it. If
your team's devices run Cloudflare's client, enrolled in your Zero Trust organisation, you can go further: the
dashboard and the staff API then answer only those devices. Everyone else is turned away before the sign-in page.

Your visitors notice nothing. The chat widget, the help centre, and the channels (WhatsApp, Messenger, Instagram,
Telegram, Slack, email) stay public, because none of them can run Cloudflare's client.

The decision and its limits are in [ADR-0048](../architecture/decisions/0048-staff-side-behind-cloudflare-access.md).

> **Before you start**
>
> - **The phone app does not work with a locked installation yet.** On a phone, use the dashboard in the browser,
>   with the Cloudflare One Agent connected. Notifications still arrive in the app, but it cannot open them.
> - **AI tools on the web cannot connect** (Claude, ChatGPT). API keys and other machines need an
>   [Access service token](#machines-api-keys-and-ai-tools).
> - This is for an installation from `oc deploy` on your own domain. It is not offered on OpenChat Cloud.
> - The steps below were followed on a real Zero Trust organisation on 2026-12-30. Cloudflare renames things in Zero
>   Trust often. Where a name differs, the idea is the same.

## How it works

```text
enrolled device ── Cloudflare's client ── Gateway ── Access ── OpenChat
                                                       │           │
                               "is this device ours?" ─┘           └─ checks Access's signature itself
```

Access lets a request through only from a device connected to your organisation, and signs it. OpenChat checks that
signature on every staff request. So an address Access does not cover, such as the installation's `workers.dev`
address, opens nothing: the lock does not depend on getting every Access setting right.

## What you need

- OpenChat on **your own domain** (`--public-url https://chat.example.com`), on a zone in your Cloudflare account.
- A **Zero Trust organisation** in the same account. Its team name is the first part of
  `<team>.cloudflareaccess.com`, under **Settings** in [Zero Trust](https://one.dash.cloudflare.com).
- Each team member's device enrolled, [as below](#for-each-team-member). Do your own first, or you lock yourself out.

## 1. Let your team enrol their devices

In Zero Trust, under the device enrolment permissions of the Cloudflare One Client's settings, add a rule that allows
your people, for example everyone whose email ends in `@example.com`. Then enrol your own device. A new organisation
has no such rule, and until it has one nobody can enrol.

The client must send the device's traffic through Cloudflare, which is its usual mode (**Traffic and DNS**). In
**DNS only** mode Access does not see the device as yours, and OpenChat stays shut.

## 2. Make the Access application

In Zero Trust, under **Access controls**, **Applications**, add a **self-hosted** application.

1. **Destination:** your OpenChat hostname, with no path, such as `chat.example.com`.
2. **Policy:** action **Allow**. Under **Include**, your people, for example emails ending in `@example.com`. Under
   **Require**, the selector **Gateway**. That is what limits it to devices connected to *your* organisation. The
   selector **WARP** is weaker: it also passes anyone running Cloudflare's free consumer app.
3. Optional: turn on **Authenticate with Cloudflare One Client** for the application, so that a connected device is
   not asked to sign in to Access again in the browser. Cloudflare refuses to save this until a session duration for
   the Cloudflare One Client is set for the whole organisation, in its device settings. Without the switch the lock
   works the same, and Access asks each person to sign in once in the browser.
4. Under **Destinations**, **Public path overrides**, add every line of this list. These are what visitors and the
   channels call:

   ```text
   /widget/*
   /brand/*
   /help/*
   /help-assets/*
   /health
   /.well-known/*
   /api/v1/widget/*
   /api/v1/realtime/connect
   /api/v1/unsubscribe
   /api/v1/whatsapp/webhook/*
   /api/v1/messenger/webhook/*
   /api/v1/telegram/webhook/*
   /api/v1/slack/events
   /api/v1/slack/interactions
   ```

   If your Zero Trust has no public path overrides, make a second Access application for the same hostname with these
   paths as its destinations, and one policy with the action **Bypass** and **Everyone**.

5. Save, then copy the application's **Application Audience (AUD) Tag**: 64 letters and digits.

A new public path took about half a minute to take effect when this was tried.

Leave a path out and that part stops for visitors: without `/api/v1/widget/*` the widget cannot load, and without a
channel's webhook its messages stop arriving. Add a path that is not on the list and nothing opens, because OpenChat
still refuses it.

## 3. Turn the lock on in OpenChat

```bash
pnpm oc deploy --env production --access-team <team> --access-aud <the tag>
```

Both are remembered for later deploys and upgrades. The deploy ends by trying to sign in from your computer's plain
connection and expects to be turned away:

```text
Sign-in is behind Cloudflare Access, as set. This computer was turned away, which is right.
```

An installation from the [Deploy button](one-click-deploy.md) sets `ACCESS_TEAM` and `ACCESS_AUD` under `vars` in its
fork's `wrangler.jsonc` instead.

## 4. Check it

| From | Open | You should see |
|---|---|---|
| An enrolled device, client connected | `https://chat.example.com` | The dashboard's sign-in, then the inbox |
| The same device, client disconnected | `https://chat.example.com` | Cloudflare Access's own page refusing you (403), not OpenChat's sign-in |
| Any device | `https://oc-<name>.<subdomain>.workers.dev` and sign in | "This installation's team side is reached through Cloudflare Access" |
| Any device, no client | A page of your website with the widget | The widget, working as before |
| Any device, no client | `https://chat.example.com/health` | `{"status":"ok"}` |

Send yourself a WhatsApp or Telegram message too, if you use those, to see that the channel still arrives.

## For each team member

Send your team this. They need your **team name**.

### On a phone or tablet (iPhone, iPad, Android)

1. Install **Cloudflare One Agent** from the App Store or Google Play. It is not the "1.1.1.1" app, which no longer
   works for this.
2. Open it, tap **Next**, and accept the privacy policy.
3. Enter the team name.
4. Sign in the way your company does, for example with your work email and the code Cloudflare sends.
5. Tap **Install VPN Profile**, and allow the connection when the phone asks.
6. Turn the switch on, so that it says **Connected**.
7. Open your team's OpenChat address in the browser, and sign in to OpenChat as usual.

A phone runs one such app at a time. If another VPN is on, the agent disconnects, and OpenChat stops opening until it
is connected again.

### On a computer (Mac, Windows, Linux)

1. Install the **Cloudflare One Client**, which used to be called Cloudflare WARP, from
   [Cloudflare's download page](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/).
2. Open its settings, choose **Account**, then **Login with Cloudflare Zero Trust**, and enter the team name.
3. Sign in the way your company does, and connect.
4. Open your team's OpenChat address, and sign in to OpenChat as usual.

### If it does not open

| You see | Do this |
|---|---|
| A Cloudflare Access page that refuses you | Check that the client says **Connected**, and that you signed in to it with your work address |
| "This installation's team side is reached through Cloudflare Access" | You opened an address your team does not use. Use the one your admin gave you |
| The page loads, then every action fails | Access's session ended. Reload the page |

## Machines: API keys and AI tools

A script with an [API key](../guide/webhooks.md) is not an enrolled device. In Zero Trust, create a **service token**,
and add to the application a second policy with the action **Service Auth** that includes that token. The script then
sends two more headers with every request, beside its API key:

```text
CF-Access-Client-Id: <the token's client ID>
CF-Access-Client-Secret: <the token's client secret>
```

Webhooks that OpenChat *sends* are not affected. Assistants on the web cannot send these headers, so
[AI tools](../guide/ai-tools.md) work only from programs on an enrolled device, such as an editor.

## Turning it off, or getting back in

```bash
pnpm oc deploy --env production --no-access
```

This needs no sign-in, only your Cloudflare login, so it is also the way back if a wrong tag has locked everyone out.
It removes OpenChat's own check. Your Access application still stands in front until you delete it in Zero Trust.

If you change the Access application for a new one, its tag changes: deploy again with the new `--access-aud`.

## What it does not do

- It does not replace OpenChat's sign-in. A person still has an account, a role and their workspaces.
- It does not tie the Access identity to the OpenChat account. Any device your policy allows reaches the sign-in page.
- It does not hide that the installation exists. Health and discovery stay public.
