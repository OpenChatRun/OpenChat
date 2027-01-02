import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const { version } = JSON.parse(readFileSync(here('../../package.json'), 'utf8')) as { version: string };

/** The dashboard's own page, opened by the demo's entry point, which starts the dashboard's. */
const demoPage: Plugin = {
  name: 'openchat-demo-page',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      const page = html.replace('src="/src/main.tsx"', 'src="/demo-entry"').replace('<title>', '<meta name="robots" content="noindex" />\n    <title>');
      if (!page.includes('/demo-entry') || !page.includes('noindex')) throw new Error("The dashboard's index.html changed: the demo no longer finds its place in it");
      return page;
    },
  },
};

/** The dashboard fills the window's height, and the demo's bar takes some of it. Class names that hold a height stay as they are. */
const roomForTheBar: Plugin = {
  name: 'openchat-demo-height',
  generateBundle(_options, bundle) {
    for (const file of Object.values(bundle)) {
      if (file.type === 'asset' && file.fileName.endsWith('.css')) file.source = String(file.source).replaceAll(/([:(])100dvh(?=[ ;}])/g, (_, before: string) => `${before}${before === ':' ? 'calc' : ''}(100dvh - var(--demo-bar))`);
    }
  },
};

// The root is the dashboard, so that its page, its public files and its styles are built as its own build does.
export default defineConfig({
  root: here('../dashboard'),
  plugins: [demoPage, react(), tailwindcss(), roomForTheBar],
  resolve: { alias: { '/demo-entry': here('src/entry.ts') } },
  define: { __OPENCHAT_VERSION__: JSON.stringify(version) },
  // The notices the dashboard's footer links to, which its bundled packages ask for.
  build: { outDir: here('dist'), emptyOutDir: true, license: { fileName: 'third-party-licenses.txt' } },
  server: { port: 5174 },
  test: { root: here('.') },
} as Parameters<typeof defineConfig>[0]);
