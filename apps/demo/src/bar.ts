/** The line above the dashboard that says what this is, and where to go from here. */
// A file, because the page's security headers allow no inline styles.
import './bar.css';

export function showBar(doc: Document) {
  const bar = doc.createElement('aside');
  bar.className = 'demo-bar';
  bar.lang = 'en';
  bar.dir = 'ltr';
  bar.setAttribute('aria-label', 'About this demo');
  const text = doc.createElement('p');
  text.textContent = 'Demo with made-up data. Nothing you type is sent anywhere.';
  const link = (label: string, href: string) => Object.assign(doc.createElement('a'), { textContent: label, href });
  bar.append(text, link('Deploy your own', 'https://www.openchat.run/?utm_source=demo#deploy'), link('Start on Cloud', 'https://app.openchat.run/signup?utm_source=demo'));
  doc.body.prepend(bar);
}
