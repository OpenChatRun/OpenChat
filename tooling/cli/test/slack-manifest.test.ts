import { describe, expect, it } from 'vitest';
import { SLACK_BOT_SCOPES, slackManifest } from '../src/slack-manifest';

describe('slackManifest', () => {
  it('points Slack at the installation', () => {
    const manifest = slackManifest('https://chat.example.com/');
    expect(manifest.oauth_config.redirect_urls).toEqual(['https://chat.example.com/api/v1/slack/oauth/callback']);
    expect(manifest.settings.event_subscriptions.request_url).toBe('https://chat.example.com/api/v1/slack/events');
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['message.channels', 'app_uninstalled', 'tokens_revoked']);
    expect(manifest.settings.interactivity.request_url).toBe('https://chat.example.com/api/v1/slack/interactions');
    expect(manifest.settings.token_rotation_enabled).toBe(false);
    expect(manifest.settings.org_deploy_enabled).toBe(false);
  });

  // The same list as SLACK_BOT_SCOPES in @openchat/core, which Add to Slack asks for.
  it('asks for the bot scopes', () => expect(SLACK_BOT_SCOPES).toEqual(['chat:write', 'channels:read', 'channels:join', 'channels:history', 'users:read', 'users:read.email']));

  it.each(['http://chat.example.com', 'https://chat.example.com/openchat', 'not a url'])('refuses %s', (url) => expect(() => slackManifest(url)).toThrow());
});
