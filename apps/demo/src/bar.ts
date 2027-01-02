/** The line above the dashboard that says what this is, and where to go from here. */
const STYLE = `
:root { --demo-bar: 2.5rem; }
@media (max-width: 47.99rem) { :root { --demo-bar: 4.5rem; } }
.demo-bar { box-sizing: border-box; height: var(--demo-bar); display: flex; flex-wrap: wrap; align-items: center; align-content: center; justify-content: center; gap: 0 1rem; padding: 0 1rem; overflow: hidden; background: #fff4d6; color: #3d2c00; font: 500 0.8125rem/1.3 system-ui, sans-serif; text-align: center; }
.demo-bar p { margin: 0; }
.demo-bar a { color: inherit; font-weight: 700; text-decoration: underline; }
`;

export function showBar(doc: Document) {
  const style = doc.createElement('style');
  style.textContent = STYLE;
  doc.head.append(style);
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
