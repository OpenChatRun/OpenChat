// eslint-disable-next-line no-restricted-imports -- A test, never bundled: it keeps the widget's languages in step with the API's.
import { WidgetSettingsSchema } from '@openchat/api-contracts';
import { describe, expect, it } from 'vitest';
import { LOCALES, matchLocale, OPEN_LABEL, pickLocale, visitorLanguage, dirOf, intlTag } from './locale';
import { awayText, formatSize, TRANSLATIONS } from './strings';

describe('choosing a language', () => {
  it.each([
    ['en-GB', 'en'],
    ['pt-BR', 'pt'],
    ['PT_pt', 'pt'],
    ['fr', 'fr'],
    ['zh', 'zh-Hans'],
    ['zh-CN', 'zh-Hans'],
    ['zh-SG', 'zh-Hans'],
    ['zh-Hans-CN', 'zh-Hans'],
    ['zh-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'],
    ['zh-Hant', 'zh-Hant'],
    ['zh-Hant-HK', 'zh-Hant'],
    ['ar', 'ar'],
    ['ar-SA', 'ar'],
    ['he-IL', 'he'],
    ['fa', null],
    ['', null],
    [undefined, null],
  ])('%s is %s', (tag, locale) => {
    expect(matchLocale(tag)).toBe(locale);
  });

  it('takes the first language it speaks, and English when there is none', () => {
    expect(pickLocale([undefined, 'fa', 'de-AT', 'fr'])).toBe('de');
    expect(pickLocale(['fa', 'ur'])).toBe('en');
  });

  it('writes Arabic and Hebrew right to left, and Arabic numbers with Western digits (ADR-0035)', () => {
    expect(LOCALES.filter((locale) => dirOf(locale) === 'rtl')).toEqual(['ar', 'he']);
    expect(new Intl.NumberFormat(intlTag('ar')).format(1234)).toMatch(/1.?234/);
    expect(intlTag('he')).toBe('he');
    expect(pickLocale([])).toBe('en');
  });

  it('offers the same languages as the website setting', () => {
    expect(WidgetSettingsSchema.shape.language.unwrap().options).toEqual(['auto', ...LOCALES]);
  });
});

describe('translations', () => {
  it('has every string in every language, none empty', () => {
    for (const locale of LOCALES) {
      const strings = TRANSLATIONS[locale];
      expect(Object.keys(strings).sort()).toEqual(Object.keys(TRANSLATIONS.en).sort());
      for (const [key, value] of Object.entries(strings)) {
        const text = typeof value === 'function' ? (value as (...args: unknown[]) => string)(2, '3 KB') : Array.isArray(value) ? value.join('') : value;
        expect([locale, key, typeof text === 'string' && text.trim().length > 0]).toEqual([locale, key, true]);
      }
      expect(strings.typing(null)).not.toContain('null');
      expect(strings.unread(3)).toContain('3');
      expect(strings.download('a.pdf', '2 MB')).toContain('a.pdf');
      expect(OPEN_LABEL[locale]).toBe(strings.open);
    }
  });

  it('writes sizes in each language’s units and numbers', () => {
    expect(formatSize(1_572_864, 'en', TRANSLATIONS.en)).toBe('1.5 MB');
    expect(formatSize(1_572_864, 'fr', TRANSLATIONS.fr)).toBe('1,5 Mo');
    expect(formatSize(1_572_864, 'de', TRANSLATIONS.de)).toBe('1,5 MB');
    expect(formatSize(200, 'en', TRANSLATIONS.en)).toBe('1 KB');
  });
});

describe('the language sent for translation', () => {
  it('is the widget\'s when it speaks one the visitor named, else the first they named', () => {
    expect(visitorLanguage([undefined, 'de-AT', 'fr'])).toBe('de');
    expect(visitorLanguage(['', 'ru-RU', 'uk'])).toBe('ru-RU');
    expect(visitorLanguage([])).toBe('en');
  });
});

describe('saying when the team is back', () => {
  const now = new Date(2026, 10, 24, 20, 0).getTime();
  const iso = (day: number, hour: number) => new Date(2026, 10, day, hour, 0).toISOString();

  it('says only that the team is away with no opening time, or one that has passed', () => {
    expect(awayText(null, 'en', TRANSLATIONS.en, now)).toBe(TRANSLATIONS.en.offline);
    expect(awayText(iso(24, 9), 'en', TRANSLATIONS.en, now)).toBe(TRANSLATIONS.en.offline);
    expect(awayText('nonsense', 'en', TRANSLATIONS.en, now)).toBe(TRANSLATIONS.en.offline);
  });

  it("gives the time today, and the day too after that, on the visitor's clock", () => {
    expect(awayText(iso(24, 22), 'en', TRANSLATIONS.en, now)).toMatch(/^We are back at 10:00\sPM\. Leave a message$/);
    expect(awayText(iso(25, 9), 'en', TRANSLATIONS.en, now)).toMatch(/^We are back Wednesday at 9:00\sAM\. Leave a message$/);
    expect(awayText(iso(25, 9), 'de', TRANSLATIONS.de, now)).toBe('Wir sind am Mittwoch um 9:00 wieder da. Hinterlassen Sie eine Nachricht');
  });

  it('has the day and the time in every language', () => {
    for (const locale of LOCALES) {
      expect(TRANSLATIONS[locale].backToday('T1')).toContain('T1');
      expect(TRANSLATIONS[locale].backLater('D1', 'T1')).toMatch(/D1.*T1/s);
    }
  });
});
