/** Checked at commit, because an admin may lose the role after this request was authorised. */
export const actorIsAdmin = (actor: string) => `EXISTS (SELECT 1 FROM users a WHERE a.id = ${actor} AND a.is_installation_admin = 1 AND a.disabled_at IS NULL)`;
