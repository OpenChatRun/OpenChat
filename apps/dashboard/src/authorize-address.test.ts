import { describe, expect, it } from 'vitest';
import { keepAuthorizeAddress, takeAuthorizeAddress } from './session';

const store = () => {
  const values = new Map<string, string>();
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) };
};

describe('an AI tool’s request, while its person signs in with Google (ADR-0047)', () => {
  it('is given back once', () => {
    const s = store();
    keepAuthorizeAddress({ pathname: '/oauth/authorize', search: '?client_id=a' }, s, 0);
    expect(takeAuthorizeAddress(s, 1000)).toBe('/oauth/authorize?client_id=a');
    expect(takeAuthorizeAddress(s, 1000)).toBeNull();
  });
  it('is forgotten after ten minutes', () => {
    const s = store();
    keepAuthorizeAddress({ pathname: '/oauth/authorize', search: '?client_id=a' }, s, 0);
    expect(takeAuthorizeAddress(s, 10 * 60 * 1000)).toBeNull();
  });
  it('never leads anywhere else', () => {
    const s = store();
    for (const kept of ['{"to":"https://evil.example/oauth/authorize?","until":9e15}', '{"to":"//evil.example","until":9e15}', 'nonsense']) {
      s.setItem('openchat-authorize', kept);
      expect(takeAuthorizeAddress(s, 0)).toBeNull();
    }
  });
});
