# ADR-0048: The staff side behind Cloudflare Access, for teams on Cloudflare's client (WARP)

**Status:** Proposed, 2026-12-29. The owner chose the scope (lock the staff side, leave visitors alone) and the order
of the steps the same day.

## Context

An installation's dashboard and API answer the whole internet. A sign-in page that anyone can reach is guarded by
passwords, codes and limits, and that is enough for most teams. Some want more: the dashboard and the phone app should
work only from the company's own devices. Teams on Cloudflare already have the tool for it. Their devices run
Cloudflare's client (the Cloudflare One Client on computers, formerly WARP, and the Cloudflare One Agent app on
phones), enrolled in the company's Zero Trust organisation.

What Cloudflare offers a Worker to tell such a device from any other, read from its documentation on 2026-12-29:

| Way | Why not, or why |
|---|---|
| The address the request comes from | Devices leave Cloudflare from shared addresses. An address of one's own is an Enterprise add-on |
| A header added by a Gateway HTTP policy | Needs TLS decryption, so a root certificate on every device, and Android apps do not trust one a person installs |
| A field in `request.cf`, or a firewall rule | None is documented |
| **Cloudflare Access, with a policy that requires Gateway** | The documented way. Access lets a request through only from a device whose traffic goes through the organisation's Gateway, and signs what it lets through |

Visitors do not run Cloudflare's client, and neither do WhatsApp, Meta, Telegram or Slack. So the lock can only ever
cover the staff side.

## Decision

An operator can put the staff side behind Cloudflare Access, and the Worker then checks Access's signature itself.

### 1. Two settings, off unless both are given

`oc deploy --access-team <team> --access-aud <tag>` sets the Worker variables `ACCESS_TEAM`, the Zero Trust team name,
and `ACCESS_AUD`, the audience tag of the Access application. Both are remembered. `--no-access` takes the lock off.
An installation from the Deploy button sets the two variables in its `wrangler.jsonc`.

Access is the operator's: the application, who may enrol a device, and the policy are set up in Zero Trust, following
the [guide](../../operations/cloudflare-access.md). `oc deploy` creates nothing there, because Wrangler's login cannot,
and because a policy that decides who reaches a company's support inbox should be made by a person who reads it.

### 2. The Worker checks every staff request

With the lock on, a request to the staff side must carry `Cf-Access-Jwt-Assertion`, and the Worker checks that the
token is signed by a key published at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, with RS256 and no
other algorithm, names that team as issuer and the application's tag as audience, and is in date. Otherwise it answers
403 `access_required`.

Access alone would not be enough. It covers the hostnames it is told to. The `workers.dev` address, a second domain, or
a path left public by mistake would open the staff side to everyone, silently. With the check in the Worker, such an
address opens nothing, and a mistake in Access's settings can only lock more, never less.

- **The staff side is everything under `/api/` and `/mcp`, except a short list**: the widget's routes, the webhooks of
  WhatsApp, Messenger, Instagram, Telegram and Slack, the unsubscribe link, and the socket's address. A route added
  later is locked unless it is put on the list.
- **The socket's address is public because its ticket is the proof.** A staff ticket lasts seconds and is given only by
  a route behind the lock. So nothing depends on how Access treats a WebSocket.
- **Health, discovery, `security.txt` and the help centre stay public.** The dashboard's files do too, as far as the
  Worker goes: they are the open-source build and hold nothing. Access covers them at the edge.
- **Keys are read once per isolate** and again for a key ID not seen before, at most once a minute, so made-up tokens
  cannot make the Worker fetch. If the keys cannot be read at all, the answer is 503, not an open door. Half a
  setting, or a malformed one, is also a 503 on staff routes.
- **Access is a second lock, not a second account.** The token says a device was let through. Who the person is, and
  what they may do, is still their OpenChat sign-in. The email in Access's token is not compared with the account's.

### 3. What stops working behind the lock, by design

- **API keys, webhooks' senders and AI tools** call the staff API from machines that are not enrolled devices. The
  operator gives a machine an Access service token and a Service Auth policy; the Worker accepts any token Access
  signed for the application. Assistants on the web, such as Claude and ChatGPT, cannot send one, so they cannot
  connect to a locked installation.
- **Links in email to team members** (invitations, password resets) open only on an enrolled device.
- **`oc deploy`'s own check** cannot sign in from the operator's computer. Being turned away, by Access or by the
  Worker, is what it takes as healthy.

### 4. The phone app, as a later step

The app is not a browser. Access signs a browser in with a redirect and a cookie, and Cloudflare documents no way for
an enrolled device alone to pass it from a native app. Until the app has a step of its own it does not work with a
locked installation, and the guide says to use the dashboard in the phone's browser, which does.

The plan for that step, to be proven on real Cloudflare before it is built:

1. Discovery gains `auth.access`, with the team name, so the app knows before it tries to sign in.
2. The app opens a locked address of the installation in the system browser sheet. Access signs the device in, without
   a prompt where the organisation has turned on **Authenticate with Cloudflare One Client**.
3. The installation hands Access's token back to the app through the verified return address of
   [ADR-0038](0038-google-sign-in-returns-to-a-verified-address.md), and the app sends it with each request, in the
   header that `cloudflared access` uses. It repeats the step when Access's session ends.

Whether Access takes that header from a phone's requests, and for how long a session can last, is not in the pages
read, and decides the design. Notifications are not affected: they travel from the Worker to the relay.

### Steps

1. **The server and `oc deploy`** (this change): the settings, the check, the guide.
2. **The dashboard**: say so plainly when Access's session has ended under an open page, instead of a failed request.
3. **The app**, as above, with a store build.

### Not now

- Creating the Access application from `oc deploy`.
- Matching Access's identity to the OpenChat account, or signing in with it.
- A lock for one workspace of an installation. It is per installation, as Access is per hostname.
- OpenChat Cloud. It is one hostname for every customer, so this lock is not offered there.

## Consequences

- An installation can be made unreachable for its own team by a wrong tag. The way back needs no sign-in:
  `oc deploy --no-access`.
- Every staff request costs one signature check, with a key already in memory.
- The Worker makes one more kind of outbound request, to Cloudflare, for the keys.
- A previous Worker version ignores the two variables, so rolling back takes the Worker's check away and leaves
  Access's.
- No migration, and no change to the API's contract in step 1.
