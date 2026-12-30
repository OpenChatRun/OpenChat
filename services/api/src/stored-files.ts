import type { StoredMessageFiles } from '@openchat/database';
import type { Env } from './env';

/** Messages in file storage (ADR-0049) are read from the installation's bucket, where files are. */
export function storedFiles(env: Pick<Env, 'ATTACHMENTS'>): StoredMessageFiles {
  return {
    read: async (key) => {
      const object = await env.ATTACHMENTS.get(key);
      return object ? object.arrayBuffer() : null;
    },
  };
}
