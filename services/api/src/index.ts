import { createApp } from './app';
import { handleQueue, handleScheduled } from './background';
import { handleEmail } from './email/inbound';
import type { Env } from './env';

export { ConversationRoom, SiteVisitors, WorkspaceHub } from '@openchat/realtime';
export { AuthGuard } from './auth-guard';

const app = createApp();

export default {
  fetch: app.fetch,
  queue: (batch, env) => handleQueue(batch, env),
  scheduled: (controller, env) => handleScheduled(controller, env),
  email: (message, env) => handleEmail(message, env),
} satisfies ExportedHandler<Env>;
