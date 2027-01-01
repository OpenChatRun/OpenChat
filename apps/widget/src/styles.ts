/**
 * The panel, laid out as customer-messaging widgets such as Tidio made familiar: a tall header in the website's
 * colour, rounded bubbles with the teammate's initial beside them, and a message box with round icon buttons.
 * Dark mode is black and neutral grey; only the website's colour stays coloured. See docs/architecture/design-system.md.
 */
/**
 * Where the panel and the greeting sit on the page: above the button, bottom right, in every language. The page is
 * the website's, so they do not move to the left for Arabic or Hebrew; only what is inside them mirrors (ADR-0035).
 */
// eslint-disable-next-line no-restricted-syntax -- the one place a side is meant
const ON_THE_PAGE = '.oc-panel,.oc-greet{right:20px}';

export const CHAT_CSS = ON_THE_PAGE + `
:host{--oc-bg:#fff;--oc-fg:#0b1437;--oc-muted:#4d5a80;--oc-line:#e6eaf2;--oc-soft:#f5f7fc;--oc-theirs:#eef1f7;--oc-error:#b42318;--oc-shadow:0 12px 48px rgba(14,26,79,.18),0 2px 8px rgba(14,26,79,.08)}
@media (prefers-color-scheme:dark){:host{--oc-bg:#121214;--oc-fg:#f4f4f5;--oc-muted:#a1a1aa;--oc-line:#27272a;--oc-soft:#000;--oc-theirs:#27272a;--oc-error:#fda29b;--oc-shadow:0 12px 48px rgba(0,0,0,.6),0 0 0 1px #27272a}}
*{box-sizing:border-box}
.oc-panel{position:fixed;bottom:96px;z-index:2147483000;width:376px;height:min(680px,calc(100vh - 116px));height:min(680px,calc(100dvh - 116px));display:flex;flex-direction:column;background:var(--oc-bg);color:var(--oc-fg);border-radius:16px;box-shadow:var(--oc-shadow);overflow:hidden;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:start}
.oc-panel[hidden]{display:none}
.oc-head{position:relative;z-index:1;display:flex;align-items:center;gap:12px;padding:20px 12px 26px 20px;background:var(--oc-primary);background-image:linear-gradient(135deg,rgba(255,255,255,.18),rgba(0,0,0,.12));color:var(--oc-on-primary);border-radius:0 0 50% 50%/0 0 16px 16px}
.oc-face{position:relative;flex:none;width:44px;height:44px;border-radius:50%;background:rgba(255,255,255,.22);display:flex;align-items:center;justify-content:center}
.oc-face svg{width:24px;height:24px;fill:currentColor}
.oc-face.on::after{content:"";position:absolute;inset-inline-end:0;bottom:1px;width:11px;height:11px;border-radius:50%;background:#32d583;border:2px solid var(--oc-primary)}
.oc-head h2{margin:0;font-size:18px;font-weight:700;letter-spacing:-.01em}
.oc-head p{margin:2px 0 0;font-size:13px;opacity:.9}
.oc-head div{flex:1;min-width:0}
.oc-x{flex:none;width:44px;height:44px;padding:10px;border:0;background:none;color:inherit;cursor:pointer;border-radius:50%;transition:background .15s}
.oc-x svg{display:block;width:100%;height:100%;fill:currentColor}
.oc-x:hover{background:rgba(255,255,255,.18)}
.oc-x:focus-visible,.oc-link:focus-visible,.oc-send:focus-visible,.oc-input:focus-visible,.oc-attach:focus-visible{outline:2px solid var(--oc-primary);outline-offset:1px}
.oc-head .oc-x:focus-visible{outline-color:currentColor;outline-offset:-3px}
.oc-log{flex:1;overflow-y:auto;margin-top:-16px;padding:30px 16px 12px;display:flex;flex-direction:column;gap:4px;overscroll-behavior:contain;background:var(--oc-bg)}
.oc-msg{max-width:80%;display:flex;flex-direction:column;align-items:flex-start;align-self:flex-start;margin-top:2px}
.oc-msg.first{margin-top:10px}
.oc-msg.theirs{position:relative;padding-inline-start:36px}
.oc-msg.mine{align-self:flex-end;align-items:flex-end}
.oc-msg.system{align-self:center;align-items:center;max-width:90%;margin:10px 0;color:var(--oc-muted);font-size:12px}
.oc-ava{position:absolute;inset-inline-start:0;bottom:0;width:28px;height:28px;border-radius:50%;background:var(--oc-primary);color:var(--oc-on-primary);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;text-transform:uppercase}
.oc-who{font-size:12px;color:var(--oc-muted);margin:0 0 4px 4px}
.oc-ai{display:inline-block;margin-inline-start:6px;padding:0 5px;border:1px solid var(--oc-muted);border-radius:4px;font-size:10px;font-weight:600;line-height:16px}
.oc-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.oc-bubble{padding:10px 14px;border-radius:18px;border-end-start-radius:4px;background:var(--oc-theirs);white-space:pre-wrap;overflow-wrap:anywhere}
.mine .oc-bubble{border-radius:18px;border-end-end-radius:4px;background:var(--oc-primary);color:var(--oc-on-primary)}
.mine.sending .oc-bubble{opacity:.7}
.system .oc-bubble{background:none;padding:0}
.oc-choices{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;margin:6px 0 4px}
.oc-choice{padding:7px 14px;border:1px solid var(--oc-primary);border-radius:999px;background:var(--oc-bg);color:var(--oc-fg);font:inherit;cursor:pointer}
.oc-choice:hover{background:var(--oc-theirs)}
.oc-choice:focus-visible{outline:2px solid var(--oc-primary);outline-offset:1px}
.oc-state{font-size:11px;color:var(--oc-muted);margin:3px 4px 0}
.oc-state.bad{color:var(--oc-error)}
.oc-link{border:0;background:none;padding:0;color:inherit;font:inherit;text-decoration:underline;cursor:pointer}
.oc-credit{flex:none;margin:0;padding:0 12px 8px;text-align:center;font-size:11px;line-height:16px;color:var(--oc-muted)}
.oc-credit a{color:inherit;font-weight:600;text-decoration:none}
.oc-credit a:hover{text-decoration:underline}
.oc-credit a:focus-visible{outline:2px solid var(--oc-primary);outline-offset:1px;border-radius:2px}
.oc-older{align-self:center;color:var(--oc-muted);font-size:12px;min-height:32px}
.oc-file{margin-top:4px;font-size:12px;overflow-wrap:anywhere}
.oc-image{display:block;max-width:100%;max-height:220px;margin-bottom:4px;border-radius:12px}
.oc-attach{width:40px;height:40px;flex:none;padding:9px;border:0;border-radius:50%;background:none;color:var(--oc-muted);cursor:pointer;transition:background .15s,color .15s}
.oc-attach:hover{background:var(--oc-soft);color:var(--oc-fg)}
.oc-attach svg,.oc-send svg{display:block;width:100%;height:100%;fill:currentColor}
.oc-challenge{padding:0 16px;max-width:100%;overflow:auto}
.oc-typing{min-height:20px;padding:0 20px 2px;font-size:12px;color:var(--oc-muted)}
.oc-note{margin:0;padding:8px 16px;font-size:12px;color:var(--oc-muted);border-top:1px solid var(--oc-line)}
.oc-note.bad{color:var(--oc-error)}
.oc-compose{display:flex;gap:4px;margin:0 12px 12px;padding-block:6px;padding-inline:14px 6px;border:1px solid var(--oc-line);border-radius:24px;align-items:flex-end;background:var(--oc-bg);transition:border-color .15s,box-shadow .15s}
.oc-compose:focus-within{border-color:var(--oc-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--oc-primary) 18%,transparent)}
.oc-input{flex:1;min-width:0;padding:8px 10px;border:1px solid var(--oc-line);border-radius:12px;background:var(--oc-bg);color:var(--oc-fg);font:inherit;font-size:16px;line-height:1.3;resize:none}
.oc-compose .oc-input{align-self:center;border:0;padding:8px 2px;max-height:120px;background:none}
.oc-compose .oc-input:focus-visible{outline:none}
.oc-send{min-height:40px;padding:0 16px;border:0;border-radius:12px;background:var(--oc-primary);color:var(--oc-on-primary);font:inherit;font-weight:600;cursor:pointer;transition:opacity .15s,transform .15s}
.oc-compose .oc-send{flex:none;width:40px;height:40px;padding:10px;border-radius:50%}
[dir=rtl] .oc-send svg{transform:scaleX(-1)}
.oc-send:disabled{opacity:.35;cursor:default}
.oc-form{display:flex;flex-direction:column;gap:10px;margin:0 12px 12px;padding:16px;border:1px solid var(--oc-line);border-radius:16px;background:var(--oc-bg)}
.oc-form p{margin:0;font-weight:600}
.oc-form.oc-rate{gap:8px;padding:12px}
.oc-thumbs{display:flex;gap:8px}
.oc-thumb{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:0 12px;border:1px solid var(--oc-line);border-radius:12px;background:var(--oc-bg);color:var(--oc-fg);font:inherit;font-weight:600;cursor:pointer}
.oc-thumb[aria-pressed=true]{border-color:var(--oc-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--oc-primary) 30%,transparent)}
.oc-thumb:focus-visible{outline:2px solid var(--oc-primary);outline-offset:1px}
.oc-thumb:disabled{opacity:.6;cursor:default}
.oc-form label{display:flex;flex-direction:column;gap:4px;font-size:12px}
.oc-form label.oc-check{flex-direction:row;align-items:flex-start;gap:6px}
.oc-hint{font-size:12px;color:var(--oc-muted)}
.oc-actions{display:flex;gap:12px;align-items:center}
.oc-tabs{display:flex;gap:4px;margin:-12px 16px 0;position:relative;z-index:2;padding:4px;border-radius:12px;background:var(--oc-bg);box-shadow:0 1px 4px rgba(14,26,79,.12)}
.oc-tabs button{flex:1;min-height:36px;border:0;border-radius:9px;background:none;color:var(--oc-muted);font:inherit;font-weight:600;cursor:pointer}
.oc-tabs button.on{background:var(--oc-soft);color:var(--oc-fg)}
.oc-tabs button:focus-visible,.oc-articles button:focus-visible,.oc-article:focus-visible{outline:2px solid var(--oc-primary);outline-offset:1px}
.oc-tabs~.oc-log{margin-top:0;padding-top:12px}
.oc-help form,.oc-help form .oc-input{width:100%}
.oc-help{flex:1;overflow-y:auto;padding:12px 16px 16px;display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}
.oc-group{margin:6px 0 0;font-size:12px;font-weight:600;color:var(--oc-muted);text-transform:uppercase;letter-spacing:.04em}
.oc-articles{list-style:none;margin:0;padding:0;border:1px solid var(--oc-line);border-radius:12px;overflow:hidden}
.oc-articles li+li{border-top:1px solid var(--oc-line)}
.oc-articles button{display:flex;flex-direction:column;gap:2px;width:100%;padding:10px 12px;border:0;background:none;color:inherit;font:inherit;text-align:start;cursor:pointer}
.oc-articles button:hover{background:var(--oc-soft)}
.oc-articles span{font-size:12px;color:var(--oc-muted)}
.oc-back{align-self:flex-start;font-size:13px;text-decoration:none}
.oc-small{font-size:12px;color:var(--oc-muted)}
.oc-article{overflow-wrap:anywhere}
.oc-article h3{margin:0 0 8px;font-size:17px}
.oc-article h2,.oc-article h4{font-size:15px;margin:14px 0 6px}
.oc-article p,.oc-article ul,.oc-article ol,.oc-article pre,.oc-article blockquote{margin:0 0 10px}
.oc-article ul,.oc-article ol{padding-inline-start:20px}
.oc-article img{max-width:100%;height:auto;border-radius:8px}
.oc-article a{color:inherit}
.oc-article pre{overflow-x:auto;padding:8px;border-radius:8px;background:var(--oc-soft)}
.oc-article blockquote{padding-inline-start:10px;border-inline-start:3px solid var(--oc-line);color:var(--oc-muted)}
.oc-still{margin-top:auto;padding:12px;border-radius:12px;background:var(--oc-soft);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.oc-still p{margin:0;font-weight:600}
.oc-helpful{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0;padding:10px 0;border-top:1px solid var(--oc-line);font-size:14px}
.oc-helpful p{margin:0}
.oc-greet{position:fixed;bottom:92px;z-index:2147483000;display:flex;align-items:flex-start;max-width:min(300px,calc(100vw - 40px));background:var(--oc-bg);color:var(--oc-fg);border-radius:16px 16px 4px 16px;box-shadow:var(--oc-shadow);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:start}
.oc-greet-text{flex:1;min-width:0;padding-block:14px;padding-inline:16px 4px;border:0;background:none;color:inherit;font:inherit;text-align:inherit;cursor:pointer;white-space:pre-wrap;overflow-wrap:anywhere;border-start-start-radius:16px;border-end-start-radius:4px}
.oc-greet-who{display:block;font-size:12px;color:var(--oc-muted);margin-bottom:2px}
.oc-greet-text:focus-visible{outline:2px solid var(--oc-primary);outline-offset:-2px}
.oc-greet .oc-x{width:36px;height:36px;padding:10px;margin:4px;color:var(--oc-muted)}
.oc-greet .oc-x:hover{background:var(--oc-soft)}
@media (max-width:640px),(max-height:500px){
.oc-panel{inset:0;width:auto;height:100%;border-radius:0;box-shadow:none;z-index:2147483001;padding:0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
.oc-head{padding-top:calc(16px + env(safe-area-inset-top))}
}
@media (prefers-reduced-motion:no-preference){.oc-panel,.oc-greet{animation:oc-in .22s cubic-bezier(.2,.8,.3,1);transform-origin:bottom right}@keyframes oc-in{from{opacity:0;transform:translateY(16px) scale(.96)}}}
`;
