import { rawHandle, type Database } from './handle';

export interface NoticeRecipient {
  userId: string;
  email: string;
  name: string;
}

/** Who is emailed about a workspace's own running: its active supervisors whose accounts are not disabled. */
export async function supervisorsToTell(database: Database, workspaceId: string): Promise<NoticeRecipient[]> {
  const { results } = await rawHandle(database)
    .prepare(
      `SELECT u.id AS userId, u.email, u.name FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = ?1 AND m.role = 'supervisor' AND m.status = 'active' AND u.disabled_at IS NULL
        ORDER BY u.id LIMIT 50`,
    )
    .bind(workspaceId)
    .all<NoticeRecipient>();
  return results;
}
