import { describe, expect, it } from 'vitest';
import { DataEncryptionError, generateDataKey, importDataKeys, open, seal } from '../src/index';

const secret = (active: object, retired?: object[]) => JSON.stringify({ active, ...(retired ? { retired } : {}) });

describe('data encryption', () => {
  it('opens what it sealed, with the same context', async () => {
    const keys = (await importDataKeys(secret(generateDataKey(1))))!;
    const sealed = await seal(keys, 'EAAG-token', 'ws_1\nwa_1\naccessToken');
    expect(sealed.keyVersion).toBe(1);
    expect(sealed.ciphertext).not.toContain('EAAG');
    expect(await open(keys, sealed, 'ws_1\nwa_1\naccessToken')).toBe('EAAG-token');
  });

  it('uses a fresh IV each time', async () => {
    const keys = (await importDataKeys(secret(generateDataKey(1))))!;
    const a = await seal(keys, 'same', 'ctx');
    const b = await seal(keys, 'same', 'ctx');
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('refuses another context, so a value cannot be moved to another row or workspace', async () => {
    const keys = (await importDataKeys(secret(generateDataKey(1))))!;
    const sealed = await seal(keys, 'secret', 'ws_1\nwa_1\naccessToken');
    await expect(open(keys, sealed, 'ws_2\nwa_1\naccessToken')).rejects.toBeInstanceOf(DataEncryptionError);
    await expect(open(keys, sealed, 'ws_1\nwa_1\nappSecret')).rejects.toBeInstanceOf(DataEncryptionError);
  });

  it('refuses changed bytes', async () => {
    const keys = (await importDataKeys(secret(generateDataKey(1))))!;
    const sealed = await seal(keys, 'secret', 'ctx');
    const flipped = sealed.ciphertext.slice(0, -2) + (sealed.ciphertext.endsWith('AA') ? 'BA' : 'AA');
    await expect(open(keys, { ...sealed, ciphertext: flipped }, 'ctx')).rejects.toBeInstanceOf(DataEncryptionError);
  });

  it('opens with a retired key after rotation, and seals with the new one', async () => {
    const first = generateDataKey(1);
    const old = (await importDataKeys(secret(first)))!;
    const sealed = await seal(old, 'secret', 'ctx');
    const rotated = (await importDataKeys(secret(generateDataKey(2), [first])))!;
    expect(await open(rotated, sealed, 'ctx')).toBe('secret');
    expect((await seal(rotated, 'secret', 'ctx')).keyVersion).toBe(2);
  });

  it('says which key version is missing', async () => {
    const keys = (await importDataKeys(secret(generateDataKey(2))))!;
    await expect(open(keys, { ciphertext: 'AAAA', keyVersion: 1 }, 'ctx')).rejects.toThrow('No data key with version 1');
  });

  it('is absent without a secret, and refuses a malformed one', async () => {
    expect(await importDataKeys(undefined)).toBeNull();
    expect(await importDataKeys('')).toBeNull();
    await expect(importDataKeys('not json')).rejects.toBeInstanceOf(DataEncryptionError);
    await expect(importDataKeys('{}')).rejects.toBeInstanceOf(DataEncryptionError);
    await expect(importDataKeys(secret({ version: 1, key: 'c2hvcnQ' }))).rejects.toBeInstanceOf(DataEncryptionError);
    await expect(importDataKeys(secret({ version: 0, key: generateDataKey(1).key }))).rejects.toBeInstanceOf(DataEncryptionError);
  });
});
