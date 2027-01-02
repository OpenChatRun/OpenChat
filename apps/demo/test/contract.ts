import * as contracts from '@openchat/api-contracts';
import type { z } from 'zod';

interface RouteLike {
  method: string;
  path: string;
  responses: Record<string, { content?: Record<string, { schema?: z.ZodType }> }>;
}
const isRoute = (value: unknown): value is RouteLike => typeof value === 'object' && value !== null && 'method' in value && 'path' in value && 'responses' in value;
const routes = Object.values(contracts as Record<string, unknown>).filter(isRoute);

const matches = (route: RouteLike, method: string, path: string) => {
  if (route.method.toUpperCase() !== method) return false;
  const its = route.path.split('/');
  const asked = path.split('/');
  return its.length === asked.length && its.every((part, index) => part.startsWith('{') || part.startsWith(':') || part === asked[index]);
};

/** What a schema drops or changes is something the API does not say, such as a field that was renamed. */
function check(schema: z.ZodType, value: unknown, what: string) {
  const sent: unknown = JSON.parse(JSON.stringify(value));
  const result = schema.safeParse(sent);
  if (!result.success) throw new Error(`${what} breaks the contract: ${JSON.stringify(result.error.issues.slice(0, 3))}`);
  const unknown = difference(sent, result.data, '');
  if (unknown) throw new Error(`${what} has something the contract does not know: ${unknown}`);
}

function difference(sent: unknown, read: unknown, path: string): string | null {
  if (typeof sent !== 'object' || sent === null) return Object.is(sent, read) ? null : path || 'the value';
  if (typeof read !== 'object' || read === null) return path;
  for (const [key, value] of Object.entries(sent)) {
    const found = key in read ? difference(value, (read as Record<string, unknown>)[key], `${path}.${key}`) : `${path}.${key}`;
    if (found) return found;
  }
  return null;
}

export function checkAnswer(method: string, url: string, status: number, body: unknown) {
  const path = url.split('?')[0]!;
  // A route with a fixed last part, such as `members/me`, comes before one that takes any.
  const route = routes.filter((one) => matches(one, method, path)).sort((a, b) => a.path.split('{').length - b.path.split('{').length)[0];
  if (!route) throw new Error(`The API has no ${method} ${path}`);
  const response = route.responses[status];
  if (!response) throw new Error(`${method} ${route.path} never answers ${status}`);
  const schema = Object.values(response.content ?? {})[0]?.schema;
  if (schema && body !== undefined) check(schema, body, `${method} ${route.path}`);
  if (!schema && body !== undefined) throw new Error(`${method} ${route.path} answers ${status} without a body`);
}

export const checkFrame = (frame: unknown) => check(contracts.AgentServerFrameSchema, frame, `The frame ${(frame as { type: string }).type}`);
