/**
 * Domain modules arrive from Milestone 1a. For now this package defines the ports through which domain
 * code talks to the platform. See docs/architecture/monorepo.md.
 */
import type { JobEnvelope } from '@openchat/shared';

export interface JobQueue {
  send(job: JobEnvelope): Promise<void>;
  /** Implementations chunk to the platform limit of 100 messages or 256 KB. */
  sendBatch(jobs: JobEnvelope[]): Promise<void>;
}

export interface BlobMeta {
  contentType: string;
  filename: string;
}
export interface BlobResult {
  body: ReadableStream;
  meta: BlobMeta;
  size: number;
}
export interface BlobStore {
  put(key: string, body: ReadableStream, meta: BlobMeta): Promise<void>;
  get(key: string): Promise<BlobResult | null>;
  delete(key: string): Promise<void>;
}

export * from './auth-flows';
export * from './app-sign-in';
export * from './google-sign-in';
export * from './setup';
export * from './workspaces';
export * from './push';
export * from './email-templates';
export * from './email-consent';
export * from './follow-ups';
export * from './reply-emails';
export * from './email-answers';
export * from './email-channel';
export * from './email-channel-replies';
export * from './rewrite';
export * from './saved-replies';
export * from './teams';
export * from './analytics';
export * from './admin';
export * from './messaging';
export * from './widget';
export * from './site-visitors';
export * from './api-keys';
export * from './mcp-oauth';
export * from './webhooks';
export * from './slack';
export * from './attachments';
export * from './assistant';
export * from './assistant-learning';
export * from './help';
export * from './help-public';
export * from './help-draft';
export * from './help-assistant';
export * from './translation';
export * from './meta';
export * from './messenger';
export * from './messenger-inbound';
export * from './instagram-inbound';
export * from './messenger-outbound';
export * from './telegram';
export * from './telegram-inbound';
export * from './telegram-outbound';
export * from './whatsapp';
export * from './whatsapp-inbound';
export * from './whatsapp-outbound';
export * from './whatsapp-templates';
export * from './automation';
export * from './flows';
export * from './flow-channels';
export * from './targets';
export * from './oidc';
export * from './sso';
