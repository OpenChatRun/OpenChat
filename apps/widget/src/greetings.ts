/**
 * Which greeting a page shows, and when (ADR-0032 part 1). Pure, so that tests can drive it. Nothing about a
 * greeting leaves the browser until the visitor answers one.
 */
import type { Bootstrap } from './api';

export type Greeting = NonNullable<Bootstrap['settings']['greetings']>[number];

/** A greeting changes when its words do, and is then shown again to visitors who saw the old ones. */
export function greetingKey(greeting: Pick<Greeting, 'id' | 'message'>): string {
  let hash = 5381;
  for (let i = 0; i < greeting.message.length; i++) hash = ((hash * 33) ^ greeting.message.charCodeAt(i)) >>> 0;
  return `${greeting.id}:${hash.toString(36)}`;
}

/** The query and fragment are never part of `path`. A trailing slash does not make another page. */
const trimmed = (path: string) => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path);

export function matchesPage(greeting: Pick<Greeting, 'pages' | 'path'>, path: string): boolean {
  if (greeting.pages === 'all') return true;
  if (!greeting.path) return false;
  return greeting.pages === 'exact' ? trimmed(path) === trimmed(greeting.path) : path.startsWith(greeting.path);
}

/**
 * The first greeting, in the website's order, that matches the page and can show: not seen yet, and not one for
 * when someone is online while nobody is. Null for a visitor talking to the team now.
 */
export function pickGreeting(
  greetings: readonly Greeting[] | undefined,
  input: { path: string; talking: boolean; online: boolean; seen: readonly string[] },
): Greeting | null {
  if (!greetings || input.talking) return null;
  return greetings.find((greeting) => matchesPage(greeting, input.path) && !input.seen.includes(greetingKey(greeting)) && (!greeting.onlyWhenOnline || input.online)) ?? null;
}

/** Enough to stop a long-lived visitor's storage growing without end. */
export const SEEN_GREETINGS_KEPT = 50;
