import { describe, expect, it, vi } from 'vitest';
import { LOCALES as WIDGET_LOCALES } from '../../../widget/src/locale';
import { en } from './en';
import { CATALOGS, intlLocale, setLocale, startLocale, t, tn } from './index';
import { LOCALES, matchLocale, pickLocale, VISITOR_LANGUAGES } from './locales';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('dashboard languages', () => {
  it('offers the same languages as the widget, for itself and for visitors', () => {
    expect([...LOCALES]).toEqual([...WIDGET_LOCALES]);
    expect(VISITOR_LANGUAGES.map(([code]) => code)).toEqual([...WIDGET_LOCALES]);
  });

  it('turns the page right to left in Arabic and Hebrew, and isolates what it fills in (ADR-0035)', () => {
    // The tests run without a browser: a stand-in for the page's root element.
    const root = { lang: '', dir: '' };
    vi.stubGlobal('document', { documentElement: root });
    expect(startLocale('ar', [])).toBe('ar');
    expect(root.dir).toBe('rtl');
    expect(intlLocale()).toBe('ar-u-nu-latn');
    expect(t('workspaceNamed', { name: 'Acme' })).toContain('\u2068Acme\u2069');
    expect(startLocale('he', [])).toBe('he');
    expect(root.dir).toBe('rtl');
    expect(startLocale('en', [])).toBe('en');
    expect(root.dir).toBe('ltr');
    expect(t('workspaceNamed', { name: 'Acme' })).toBe('Workspace Acme');
    vi.unstubAllGlobals();
  });

  it('matches browser tags to a language', () => {
    expect(matchLocale('pt-BR')).toBe('pt');
    expect(matchLocale('de_AT')).toBe('de');
    expect(matchLocale('zh-TW')).toBe('zh-Hant');
    expect(matchLocale('zh-HK')).toBe('zh-Hant');
    expect(matchLocale('zh-CN')).toBe('zh-Hans');
    expect(matchLocale('zh')).toBe('zh-Hans');
    expect(matchLocale('sv-SE')).toBeNull();
    expect(pickLocale([null, 'sv', 'ja-JP'])).toBe('ja');
    expect(pickLocale(['sv'])).toBe('en');
  });

  it('prefers the language chosen here over the browser', () => {
    expect(startLocale('fr', ['de-DE'])).toBe('fr');
    expect(startLocale(null, ['de-DE'])).toBe('de');
    setLocale('en');
  });

  for (const locale of LOCALES) {
    it(`has every message, with the same placeholders, in ${locale}`, () => {
      const catalog = CATALOGS[locale];
      expect(Object.keys(catalog).sort()).toEqual(Object.keys(en).sort());
      for (const [key, text] of Object.entries(en)) {
        const translated = catalog[key as keyof typeof en];
        expect(translated.trim(), `${locale}.${key}`).not.toBe('');
        expect(placeholders(translated), `${locale}.${key}`).toEqual(placeholders(text));
      }
    });
  }

  it('pairs every plural', () => {
    // typingOne and typingMany choose by how many people, not by a number's plural rule.
    for (const key of Object.keys(en)) {
      const base = key.slice(0, -3);
      if (key.endsWith('One') && !(`${base}Many` in en)) expect(en, key).toHaveProperty(`${base}Other`);
    }
  });

  it('fills placeholders and picks plural forms', () => {
    setLocale('en');
    expect(tn('years', 1)).toBe('1 year');
    expect(tn('years', 2)).toBe('2 years');
    setLocale('de');
    expect(t('workspaceNamed', { name: 'Acme' })).toBe('Arbeitsbereich Acme');
    expect(tn('years', 1)).toBe('1 Jahr');
    setLocale('en');
  });
});
