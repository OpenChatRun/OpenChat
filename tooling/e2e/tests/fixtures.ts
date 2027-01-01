export const PASSWORD = 'a browser test password';
export const OWNER = { email: 'owner@example.com', name: 'Olive Owner', memberId: 'mem_owner' };
export const AGENT = { email: 'agent@example.com', name: 'Andy Agent', memberId: 'mem_agent' };
export const WORKSPACE_ID = 'work_e2e';
/** Archived, and 100 days old: the one conversation old enough for file storage (ADR-0049). */
export const OLD_CONVERSATION_ID = 'conv_E2E0LD00000000000000000000';
export const WEBSITE_KEY = 'key_e2e';
export const SITE_ORIGIN = 'https://shop.example';
export const STYLED_WEBSITE_KEY = 'key_e2e_styled';
export const STYLED_WEBSITE_SETTINGS = { welcomeMessage: 'Welcome to the shop', primaryColor: '#fde047', collectEmail: 'required', showAgentNames: true, hideCredit: true };
export const TURNSTILE_WEBSITE_KEY = 'key_e2e_turnstile';
/** A website with greetings (ADR-0032): one for its home page, after a second. */
export const GREETER_WEBSITE_KEY = 'key_e2e_greeter';
export const GREETER_SETTINGS = {
  collectEmail: 'never',
  greetings: [
    { id: 'g_pricing', message: 'Comparing plans?', pages: 'prefix', path: '/pricing', delaySeconds: 0 },
    { id: 'g_home', message: 'Hello! Can we help you find something?', pages: 'exact', path: '/', delaySeconds: 1 },
  ],
};
/** A website that lists who has it open (ADR-0032 part 2). */
export const LISTED_WEBSITE_KEY = 'key_e2e_listed';
/** A website only flows.spec.ts starts a chatbot flow on (ADR-0042), so that other tests' conversations have none. */
export const FLOWS_WEBSITE_KEY = 'key_e2e_flows';
/** A website whose welcome flow only flows.spec.ts sets (ADR-0042 step 2), so no other test's chat opens with one. */
export const WELCOME_WEBSITE_KEY = 'key_e2e_welcome';
/** A website with a published help article, so its widget has a Help tab. */
export const HELP_WEBSITE_KEY = 'key_e2e_help';
export const HELP_ARTICLE = { id: 'hart_e2e_returns', title: 'How returns work', summary: 'Send it back within 30 days', bodyHtml: '<p>Pack the item and <strong>print the label</strong>.</p>' };
/** Cloudflare's published test keys, which always pass. The local Worker really asks Cloudflare about them. */
export const TURNSTILE_TEST_SITE_KEY = '1x00000000000000000000AA';
export const TURNSTILE_TEST_SECRET = '1x0000000000000000000000000000000AA';
