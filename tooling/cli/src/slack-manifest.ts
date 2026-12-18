/**
 * The Slack app an installation needs (ADR-0039), as a manifest to paste at api.slack.com/apps, "From a manifest".
 * The scopes are the ones OpenChat asks for in Add to Slack. Events bring replies from threads and the app's removal;
 * interactivity brings the buttons. Slack checks the events address when the app is saved, so the Worker must be
 * deployed with the signing secret first.
 */
export const SLACK_BOT_SCOPES = ['chat:write', 'channels:read', 'channels:join', 'channels:history', 'users:read', 'users:read.email'];

export function slackManifest(publicUrl: string) {
  const url = new URL(publicUrl);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) throw new Error('--url must be the installation\'s https origin, such as https://chat.example.com');
  const base = url.origin;
  return {
    display_information: { name: 'OpenChat', description: 'Your OpenChat conversations, in Slack', background_color: '#111111' },
    features: { bot_user: { display_name: 'OpenChat', always_online: true } },
    oauth_config: { redirect_urls: [`${base}/api/v1/slack/oauth/callback`], scopes: { bot: SLACK_BOT_SCOPES } },
    settings: {
      event_subscriptions: { request_url: `${base}/api/v1/slack/events`, bot_events: ['message.channels', 'app_uninstalled', 'tokens_revoked'] },
      interactivity: { is_enabled: true, request_url: `${base}/api/v1/slack/interactions` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
