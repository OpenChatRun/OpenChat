---
name: openchat-widget
description: Add the OpenChat live chat widget to a website or web app, or fix one that does not appear. Use when someone wants live chat, a support chat button, or OpenChat on their site, or asks about OpenChatConfig, identify, reset or setAttributes.
---

# Add OpenChat to a website

1. **Get the two values.** Ask for the installation's address, such as `https://chat.company.com` (OpenChat Cloud is `https://app.openchat.run`), and the website key, which starts with `wk_`. Both are in the snippet under **Websites** in OpenChat. The key is not a secret. Never make one up.
2. **Add the snippet once,** in the layout every page uses, just before `</body>`:

   ```html
   <script src="https://chat.company.com/widget/widget.js" data-website-key="wk_..." async></script>
   ```

   In a single-page app, put it in `index.html`, not in a component that mounts again. In the Next.js App Router, in `app/layout.tsx` inside `<body>`:

   ```tsx
   <Script src="https://chat.company.com/widget/widget.js" data-website-key="wk_..." strategy="afterInteractive" />
   ```

3. **Tell the person to allow the site's addresses.** Each origin, such as `https://www.company.com` and `http://localhost:3000`, must be in the website's **allowed origins** in OpenChat, exactly. You cannot do this from the code.
4. **If the site has a content security policy,** add the installation's address to `script-src` and `connect-src`.
5. **If the site has sign-in,** offer to pass on who the visitor is:

   ```js
   // Before the script, or later with window.OpenChat.identify({ ... })
   window.OpenChatConfig = { user: { userId: 'C-1042', name: 'Vera Chan', email: 'vera@example.com' } };
   // On sign-out, so that the next person does not see the chat
   window.OpenChat?.reset();
   ```

   These details are not verified, so never send anything secret.
6. **Check it.** Load the page: the button is at the bottom right. If it is not, the browser's console names the reason, usually an origin that is not allowed.

`data-locale` sets the language. `data-consent="pending"` stores nothing lasting until `window.OpenChat.grantConsent()`, for sites with a consent banner. `window.OpenChat.open()` opens the chat from your own link.

Everything else: https://www.openchat.run/guide/widget
