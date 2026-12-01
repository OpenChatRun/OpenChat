import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { authorizeInstallationAdmin, findMessengerConnection, messengerAdminRepository, openDatabase, type AdminContext } from '../src/index';

const db = () => openDatabase(env.DB);
const auditCount = (action: string) => env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?1').bind(action).first('n');
const sealed = (tag: string) => ({ accessToken: `at-${tag}`, appSecret: `as-${tag}`, verifyToken: `vt-${tag}`, keyVersion: 1 });
const input = (id: string, pageId: string) => ({ id, pageId, pageName: 'Shop', sealed: sealed(id) });

beforeEach(async () => {
  await env.DB.batch(['audit_log', 'messenger_connections', 'websites', 'workspaces', 'users'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO workspaces (id, name, slug, created_at, updated_at) VALUES ('w1', 'One', 'one', 1, 1), ('w2', 'Two', 'two', 1, 1)`),
    env.DB.prepare(`INSERT INTO users (id, email, name, password_hash, is_installation_admin, created_at, updated_at) VALUES ('boss', 'boss@x.test', 'Boss', 'keep', 1, 1, 1)`),
    env.DB.prepare(`INSERT INTO websites (id, workspace_id, name, website_key, created_at, updated_at) VALUES ('s1', 'w1', 'Shop', 'k1', 1, 1), ('s2', 'w1', 'Blog', 'k2', 1, 1), ('s3', 'w2', 'Other', 'k3', 1, 1)`),
  ]);
});

const admin = async () => (await authorizeInstallationAdmin(db(), 'boss'))!;

describe('Messenger connections (ADR-0027)', () => {
  it('connects, reads, updates and removes, with an audit row for each', async () => {
    const repo = messengerAdminRepository(db(), await admin());
    const created = await repo.create('w1', 's1', input('fbc_1', 'pg1'));
    expect(created).toMatchObject({ id: 'fbc_1', websiteId: 's1', pageId: 'pg1', enabled: true, sealed: sealed('fbc_1') });
    expect(await auditCount('messenger.connected')).toBe(1);

    const updated = await repo.update('w1', 's1', { enabled: false, pageName: null });
    expect(updated).toMatchObject({ enabled: false, pageName: null, pageId: 'pg1', sealed: sealed('fbc_1') });
    const resealed = await repo.update('w1', 's1', { sealed: { ...sealed('two'), keyVersion: 2 } });
    expect(resealed).toMatchObject({ pageName: null, sealed: { ...sealed('two'), keyVersion: 2 } });
    expect(await auditCount('messenger.updated')).toBe(2);

    expect(await repo.remove('w1', 's1')).toBe(true);
    expect(await repo.remove('w1', 's1')).toBe(false);
    expect(await auditCount('messenger.disconnected')).toBe(1);
    expect(await repo.get('w1', 's1')).toBeNull();
  });

  it('allows one Page per website, and a Page on one website only', async () => {
    const repo = messengerAdminRepository(db(), await admin());
    await repo.create('w1', 's1', input('fbc_1', 'pg1'));
    expect(await repo.create('w1', 's1', input('fbc_2', 'pg2'))).toBe('exists');
    expect(await repo.create('w2', 's3', input('fbc_3', 'pg1'))).toBe('page_taken');
    await repo.create('w1', 's2', input('fbc_4', 'pg4'));
    expect(await repo.update('w1', 's2', { pageId: 'pg1' })).toBe('page_taken');
    // A refused change leaves no audit row behind, because the batch failed as a whole.
    expect(await auditCount('messenger.connected')).toBe(2);
    expect(await auditCount('messenger.updated')).toBe(0);
  });

  it('turns Instagram on and off, keeps the account, and allows it on one connection only (ADR-0028)', async () => {
    const repo = messengerAdminRepository(db(), await admin());
    expect(await repo.create('w1', 's1', input('fbc_1', 'pg1'))).toMatchObject({ instagram: null });
    expect(await repo.update('w1', 's1', { instagram: { accountId: 'ig1', username: 'shop', enabled: true } })).toMatchObject({ instagram: { accountId: 'ig1', username: 'shop', enabled: true }, enabled: true });
    expect(await repo.update('w1', 's1', { instagram: { enabled: false } })).toMatchObject({ instagram: { accountId: 'ig1', username: 'shop', enabled: false } });
    // A change that does not name Instagram leaves it as it is.
    expect(await repo.update('w1', 's1', { pageName: 'Shop 2' })).toMatchObject({ instagram: { accountId: 'ig1', enabled: false } });

    await repo.create('w1', 's2', input('fbc_2', 'pg2'));
    expect(await repo.update('w1', 's2', { instagram: { accountId: 'ig1', username: 'shop', enabled: true } })).toBe('instagram_taken');
    expect(await repo.get('w1', 's2')).toMatchObject({ instagram: null });
  });

  it('finds nothing for a website named under another workspace', async () => {
    const repo = messengerAdminRepository(db(), await admin());
    expect(await repo.create('w2', 's1', input('fbc_1', 'pg1'))).toBe('not_found');
    await repo.create('w1', 's1', input('fbc_1', 'pg1'));
    expect(await repo.get('w2', 's1')).toBeNull();
    expect(await repo.update('w2', 's1', { enabled: false })).toBe('not_found');
    expect(await repo.remove('w2', 's1')).toBe(false);
    expect(await auditCount('messenger.connected')).toBe(1);
  });

  it('refuses someone who is no longer an admin when the batch commits', async () => {
    const ctx: AdminContext = await admin();
    await env.DB.prepare(`UPDATE users SET is_installation_admin = 0 WHERE id = 'boss'`).run();
    expect(await messengerAdminRepository(db(), ctx).create('w1', 's1', input('fbc_1', 'pg1'))).toBe('not_found');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log').first('n')).toBe(0);
  });

  it('is found by its ID for the webhook, and goes with its website', async () => {
    await messengerAdminRepository(db(), await admin()).create('w1', 's1', input('fbc_1', 'pg1'));
    expect(await findMessengerConnection(db(), 'fbc_1')).toMatchObject({ workspaceId: 'w1', websiteId: 's1', sealed: sealed('fbc_1') });
    expect(await findMessengerConnection(db(), 'fbc_none')).toBeNull();
    await env.DB.prepare(`DELETE FROM websites WHERE id = 's1'`).run();
    expect(await findMessengerConnection(db(), 'fbc_1')).toBeNull();
  });
});
