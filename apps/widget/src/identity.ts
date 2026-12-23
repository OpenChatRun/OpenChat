/**
 * Who the page says its visitor is, with `OpenChatConfig.user` or `OpenChat.identify()`. Like attributes, a value the
 * API would refuse is left out or cut short here, so that one mistake does not cost the team the rest.
 * The limits are those of updateVisitorProfile in the contract, which this bundle cannot import.
 */
export interface User {
  userId?: string;
  name?: string;
  email?: string;
  phone?: string;
}

const CONTROL = /\p{Cc}/gu;
// The API's own rule (Zod's email). An address it would refuse must not stand in for asking the visitor.
const EMAIL = /^(?!\.)(?!.*\.\.)([a-z0-9_'+\-.]*)[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i;

/** Null when the page gave nothing that can be used. */
export function cleanUser(input: unknown): User | null {
  if (typeof input !== 'object' || input === null) return null;
  const given = input as Record<string, unknown>;
  const text = (key: string, max: number) => {
    const value = given[key];
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? String(value).replace(CONTROL, ' ').trim().slice(0, max).trim() : '';
  };
  const userId = text('userId', 255);
  const name = text('name', 100);
  const phone = text('phone', 40);
  // Never cut: a shorter address is another address.
  const email = text('email', 1000);
  const user: User = { ...(userId ? { userId } : {}), ...(name ? { name } : {}), ...(email.length <= 254 && EMAIL.test(email) ? { email } : {}), ...(phone ? { phone } : {}) };
  return Object.keys(user).length > 0 ? user : null;
}

/** Short, to tell whether the page says something new without keeping a second copy of someone's details. */
export function fingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length.toString(36)}-${hash.toString(36)}`;
}
