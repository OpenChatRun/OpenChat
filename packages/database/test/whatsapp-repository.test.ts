import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { authorizeInstallationAdmin, findWhatsAppConnection, openDatabase, whatsappAdminRepository, type AdminContext } from '../src/index';

const db = () => openDatabase(env.DB);
const auditCount = (action: string) => env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?1').bind(action).first('n');
const sealed = (tag: string) => ({ accessToken: `at-${tag}`, appSecret: `as-${tag}`, verifyToken: `vt-${tag}`, keyVersion: 1 });
const input = (id: string, phoneNumberId: string) => ({ id, phoneNumberId, businessAccountId: 'waba1', displayPhoneNumber: '+44 7700 900000', verifiedName: 'Shop', sealed: sealed(id) });

beforeEach(async () => {
  await env.DB.batch(['audit_log', 'whatsapp_connections', 'websites', 'workspaces', 'users'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('w1', 'One', 'one', 1, 1), ('w2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES ('boss', 'boss@x.test', 'Boss', 'keep', 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('s1', 'w1', 'Shop', 'k1', 1, 1), ('s2', 'w1', 'Blog', 'k2', 1, 1), ('s3', 'w2', 'Other', 'k3', 1, 1)`),
  ]);
});

const admin = async () => (await authorizeInstallationAdmin(db(), 'boss'))!;

describe('WhatsApp connections', () => {
  it('connects, reads, updates and removes, with an audit row for each', async () => {
    const repo = whatsappAdminRepository(db(), await admin());
    const created = await repo.create('w1', 's1', input('wac_1', 'pn1'));
    expect(created).toMatchObject({ id: 'wac_1', websiteId: 's1', phoneNumberId: 'pn1', enabled: true, sealed: sealed('wac_1') });
    expect(await auditCount('whatsapp.connected')).toBe(1);

    const updated = await repo.update('w1', 's1', { enabled: false, displayPhoneNumber: null, verifiedName: 'New name' });
    expect(updated).toMatchObject({ enabled: false, displayPhoneNumber: null, verifiedName: 'New name', phoneNumberId: 'pn1', sealed: sealed('wac_1') });
    const resealed = await repo.update('w1', 's1', { sealed: { ...sealed('two'), keyVersion: 2 } });
    expect(resealed).toMatchObject({ verifiedName: 'New name', sealed: { ...sealed('two'), keyVersion: 2 } });
    expect(await auditCount('whatsapp.updated')).toBe(2);

    expect(await repo.remove('w1', 's1')).toBe(true);
    expect(await repo.remove('w1', 's1')).toBe(false);
    expect(await auditCount('whatsapp.disconnected')).toBe(1);
    expect(await repo.get('w1', 's1')).toBeNull();
  });

  it('allows one number per website, and a number on one website only', async () => {
    const repo = whatsappAdminRepository(db(), await admin());
    await repo.create('w1', 's1', input('wac_1', 'pn1'));
    expect(await repo.create('w1', 's1', input('wac_2', 'pn2'))).toBe('exists');
    expect(await repo.create('w2', 's3', input('wac_3', 'pn1'))).toBe('number_taken');
    await repo.create('w1', 's2', input('wac_4', 'pn4'));
    expect(await repo.update('w1', 's2', { phoneNumberId: 'pn1' })).toBe('number_taken');
    // A refused change leaves no audit row behind, because the batch failed as a whole.
    expect(await auditCount('whatsapp.connected')).toBe(2);
    expect(await auditCount('whatsapp.updated')).toBe(0);
  });

  it('finds nothing for a website named under another workspace', async () => {
    const repo = whatsappAdminRepository(db(), await admin());
    expect(await repo.create('w2', 's1', input('wac_1', 'pn1'))).toBe('not_found');
    await repo.create('w1', 's1', input('wac_1', 'pn1'));
    expect(await repo.get('w2', 's1')).toBeNull();
    expect(await repo.update('w2', 's1', { enabled: false })).toBe('not_found');
    expect(await repo.remove('w2', 's1')).toBe(false);
    expect(await auditCount('whatsapp.connected')).toBe(1);
  });

  it('refuses someone who is no longer an admin when the batch commits', async () => {
    const ctx: AdminContext = await admin();
    await env.DB.prepare(`UPDATE users SET is_installation_admin = 0 WHERE id = 'boss'`).run();
    expect(await whatsappAdminRepository(db(), ctx).create('w1', 's1', input('wac_1', 'pn1'))).toBe('not_found');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log').first('n')).toBe(0);
  });

  it('is found by its ID for the webhook, and goes with its website', async () => {
    await whatsappAdminRepository(db(), await admin()).create('w1', 's1', input('wac_1', 'pn1'));
    expect(await findWhatsAppConnection(db(), 'wac_1')).toMatchObject({ workspaceId: 'w1', websiteId: 's1', sealed: sealed('wac_1') });
    expect(await findWhatsAppConnection(db(), 'wac_none')).toBeNull();
    await env.DB.prepare(`DELETE FROM websites WHERE id = 's1'`).run();
    expect(await findWhatsAppConnection(db(), 'wac_1')).toBeNull();
  });
});
