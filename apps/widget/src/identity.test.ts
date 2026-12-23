import { describe, expect, it } from 'vitest';
import { cleanUser, fingerprint } from './identity';

describe('cleanUser', () => {
  it('keeps who the page says it is, and a number as an ID', () => {
    expect(cleanUser({ userId: 1042, name: ' Vera ', email: 'vera@example.com', phone: '+44 20 7946 0000', plan: 'Pro' })).toEqual({ userId: '1042', name: 'Vera', email: 'vera@example.com', phone: '+44 20 7946 0000' });
  });

  it('is nothing when there is nothing to use', () => {
    for (const input of [undefined, null, 'Vera', 3, [], {}, { name: '' }, { name: '  ', email: null, userId: undefined }, { email: 'not an address' }]) expect(cleanUser(input)).toBeNull();
  });

  it('leaves out an address the API would refuse, and never cuts one', () => {
    for (const email of ['vera@', 'vera@localhost', 'a..b@example.com', '.vera@example.com', `${'v'.repeat(250)}@example.com`]) expect(cleanUser({ name: 'Vera', email })).toEqual({ name: 'Vera' });
  });

  it('cuts what is too long, and takes out control characters', () => {
    expect(cleanUser({ name: 'n'.repeat(150), phone: '1'.repeat(60), userId: 'a\tb' })).toEqual({ name: 'n'.repeat(100), phone: '1'.repeat(40), userId: 'a b' });
  });
});

describe('fingerprint', () => {
  it('is the same for the same words only', () => {
    expect(fingerprint('{"name":"Vera"}')).toBe(fingerprint('{"name":"Vera"}'));
    expect(fingerprint('{"name":"Vera"}')).not.toBe(fingerprint('{"name":"Vero"}'));
  });
});
