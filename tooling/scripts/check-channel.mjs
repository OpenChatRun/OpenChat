#!/usr/bin/env node
/**
 * A Messenger conversation keeps `channel = 'web'`, with 'messenger' in `channel_kind` (ADR-0027), because the
 * column's CHECK cannot change without rebuilding the conversations table. SQL that asks whether a conversation is on
 * the widget must therefore read COALESCE(channel_kind, channel): comparing the raw column with 'web' would treat
 * Messenger as the widget, for email follow-ups, ratings and the visitor's page. This fails if any code does.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOTS = ['packages', 'services', 'apps'];
const SKIP = new Set(['node_modules', 'dist', '.wrangler', '.assets', 'generated', 'test']);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|sql)$/.test(name) ? [path] : [];
  });
}

const offending = [];
for (const file of ROOTS.flatMap(files)) {
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/\bchannel\s*(=|<>|!=|IN\s*\()\s*'web'/gi)) {
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    if (!/channel_kind,\s*[\w.]*$/i.test(before)) offending.push(`${file}: ${match[0]}`);
  }
}
if (offending.length > 0) {
  console.error(`Compare COALESCE(channel_kind, channel), not channel, with 'web' (ADR-0027):\n${offending.join('\n')}`);
  process.exit(1);
}
console.log('channel: no raw comparison with web');
