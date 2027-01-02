/** The demo (ADR-0052): the real dashboard, with a stand-in for its server. Nothing here is in an installation's build. */
import { showBar } from './bar';
import { demoFetch, demoSocket } from './install';
import { createDemoServer } from './server';

declare const __OPENCHAT_VERSION__: string;

const server = createDemoServer({ version: __OPENCHAT_VERSION__, now: () => Date.now(), later: (run, ms) => void setTimeout(run, ms) });
const ownFetch = window.fetch.bind(window);
window.fetch = demoFetch(server, window.location.origin, ownFetch);
window.WebSocket = demoSocket(server) as unknown as typeof WebSocket;
document.documentElement.dataset.openchatDemo = 'true';
showBar(document);

// After the lines above, because the dashboard makes its client as it loads.
void import('../../dashboard/src/main');
