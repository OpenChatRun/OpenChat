import { describe, expect, it } from 'vitest';
import { TRANSLATIONS } from './strings';

describe('the credit line (ADR-0051)', () => {
  it('has exactly one place for the link in every language, and never the name itself', () => {
    for (const [locale, strings] of Object.entries(TRANSLATIONS)) {
      expect(strings.poweredBy.split('%s'), locale).toHaveLength(2);
      expect(strings.poweredBy, locale).not.toContain('OpenChat');
      expect(strings.poweredBy.replace('%s', '').trim(), locale).not.toBe('');
    }
  });
});
