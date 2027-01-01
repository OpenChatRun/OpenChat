/**
 * The installation database. Rationale: docs/architecture/data-model.md.
 *
 * Conventions
 *  - IDs are TEXT, `<prefix>_<26 chars>`. Timestamps are INTEGER milliseconds UTC.
 *  - Every workspace-owned table has workspace_id, and child tables reference parents by
 *    (workspace_id, id) so that a cross-tenant reference cannot be stored at all.
 *  - No ON DELETE SET NULL on composite keys: it would also null workspace_id.
 *  - JSON lives in TEXT columns suffixed _json, validated by Zod at the application boundary.
 */
import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

const nocase = customType<{ data: string }>({ dataType: () => 'text COLLATE NOCASE' });
const json = (name: string) => text(name).notNull().default('{}');
const ts = (name: string) => integer(name).notNull();

// ---------- Installation scope (deliberately no workspace_id) ----------

export const installation = sqliteTable(
  'installation',
  {
    id: text('id').primaryKey(),
    singleton: integer('singleton').notNull().default(1).unique(),
    name: text('name').notNull(),
    publicBaseUrl: text('public_base_url').notNull(),
    /** The relay that has accepted this installation. Compared with the configured one, so that a change registers again. */
    relayRegisteredId: text('relay_registered_id'),
    /**
     * The relay an installation admin disconnected from, which erased what it held. While it is still the configured
     * one, push is off, so that a phone asking for a grant does not quietly register the installation again.
     */
    relayDisconnectedId: text('relay_disconnected_id'),
    signupPolicy: text('signup_policy', { enum: ['invite_only', 'open'] }).notNull().default('invite_only'),
    systemEmailEnc: text('system_email_enc'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    check('installation_singleton_ck', sql`${t.singleton} = 1`),
    check('installation_signup_ck', sql`${t.signupPolicy} IN ('invite_only','open')`),
  ],
);

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: nocase('email').notNull().unique(),
  name: text('name').notNull(),
  /** PHC string, so that parameters can be upgraded per hash. */
  passwordHash: text('password_hash').notNull(),
  emailVerifiedAt: integer('email_verified_at'),
  /** Set while the account is deactivated. It can be cleared again, and nothing else about the account changes. */
  disabledAt: integer('disabled_at'),
  /** Manages people across the installation. Reading a workspace still needs a membership. See ADR-0015. */
  isInstallationAdmin: integer('is_installation_admin', { mode: 'boolean' }).notNull().default(false),
  /** The language they read, one of the dashboard's (ADR-0024). The same in every workspace. NULL until a client sets it. */
  language: text('language'),
  createdAt: ts('created_at'),
  updatedAt: ts('updated_at'),
});

export const authSessions = sqliteTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    refreshTokenHash: text('refresh_token_hash').notNull().unique(),
    /** Presenting this hash again means a token was stolen, and revokes the session. */
    previousTokenHash: text('previous_token_hash'),
    clientType: text('client_type', { enum: ['dashboard', 'mobile'] }).notNull(),
    clientLabel: text('client_label'),
    createdAt: ts('created_at'),
    lastUsedAt: ts('last_used_at'),
    expiresAt: ts('expires_at'),
    revokedAt: integer('revoked_at'),
    /** 'sso' for single sign-on (ADR-0050). NULL for every other way. */
    method: text('method'),
  },
  (t) => [
    index('auth_sessions_user_idx').on(t.userId, t.revokedAt),
    index('auth_sessions_expiry_idx').on(t.expiresAt),
    check('auth_sessions_client_ck', sql`${t.clientType} IN ('dashboard','mobile')`),
  ],
);

export const authTokens = sqliteTable(
  'auth_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: ['password_reset', 'email_verification'] }).notNull(),
    expiresAt: ts('expires_at'),
    consumedAt: integer('consumed_at'),
    /** A fresh ID per attempt. Later statements in a batch check this rather than repeating the decision. */
    consumedBy: text('consumed_by'),
  },
  (t) => [
    index('auth_tokens_expiry_idx').on(t.expiresAt),
    // Foreign-key lookups: a cascade from the parent scans the whole table without these.
    index('auth_tokens_user_idx').on(t.userId),
    check('auth_tokens_purpose_ck', sql`${t.purpose} IN ('password_reset','email_verification')`),
  ],
);

/**
 * A person's account at the installation's identity provider (ADR-0050), known by the provider's issuer and its `sub`.
 * The refresh token is sealed with DATA_ENCRYPTION_KEY, and used about once an hour to ask if the person is still there.
 */
export const ssoIdentities = sqliteTable(
  'sso_identities',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    refreshTokenEnc: text('refresh_token_enc'),
    keyVersion: integer('key_version'),
    /** NULL once the provider has refused them. */
    checkDueAt: integer('check_due_at'),
    /** The check under way. Its answer counts only while this is still its own, so a sign-in meanwhile wins. */
    checkId: text('check_id'),
    /** Since when the provider has not answered. */
    failingSince: integer('failing_since'),
    /** When the provider refused the person. Cleared when they sign in again. */
    lapsedAt: integer('lapsed_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [uniqueIndex('sso_identities_subject_idx').on(t.issuer, t.subject), index('sso_identities_due_idx').on(t.checkDueAt)],
);

/**
 * The sign-in code a person asked for by email (ADR-0025): one at a time, so a new one replaces the last. Stored as a
 * hash of the user's ID and the code. A code stops working after its fifth wrong try.
 */
export const loginCodes = sqliteTable(
  'login_codes',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: ts('expires_at'),
  },
  (t) => [index('login_codes_expiry_idx').on(t.expiresAt)],
);

/** A phone app's one-time code after Google sign-in, exchanged with its PKCE verifier within 60 seconds (ADR-0025). */
export const googleAppCodes = sqliteTable(
  'google_app_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The app's S256 code challenge, base64url. */
    challenge: text('challenge').notNull(),
    expiresAt: ts('expires_at'),
  },
  (t) => [index('google_app_codes_user_idx').on(t.userId), index('google_app_codes_expiry_idx').on(t.expiresAt)],
);

// ---------- Workspace, membership ----------

export const workspaces = sqliteTable(
  'workspaces',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    settingsJson: json('settings_json'),
    relayWorkspaceStatus: text('relay_workspace_status', { enum: ['unregistered', 'registered', 'revoked'] })
      .notNull()
      .default('unregistered'),
    /** Closed conversations older than this, by their last message, are deleted. NULL keeps them. */
    retentionDays: integer('retention_days'),
    /** Days after which a closed conversation's messages move to file storage (ADR-0049). NULL, the default, never moves any. */
    storageDays: integer('storage_days'),
    /** The AI assistant uses what it learns without waiting for a supervisor's approval (ADR-0022). Off by default. */
    assistantAutoApprove: integer('assistant_auto_approve', { mode: 'boolean' }).notNull().default(false),
    /** Visitors' messages are translated for members (ADR-0024). Off by default; supervisors turn it on. */
    translationEnabled: integer('translation_enabled', { mode: 'boolean' }).notNull().default(false),
    /** The model for visitors' messages. NULL is the default, m2m100. */
    translationModel: text('translation_model'),
    /** A reply the visitor has not read is emailed to them (ADR-0029). On by default; supervisors turn it off. */
    replyEmailEnabled: integer('reply_email_enabled', { mode: 'boolean' }).notNull().default(true),
    /** The longest a reply waits unread before it is emailed, when the visitor still seems to be on the website. */
    replyEmailWaitMinutes: integer('reply_email_wait_minutes').notNull().default(5),
    /**
     * 1: the widget's "Powered by OpenChat" line shows on this workspace's websites whatever they chose (ADR-0051).
     * Nothing here writes it: it is the installation's to set, as OpenChat Cloud does by plan. NULL or 0: each website decides.
     */
    creditRequired: integer('credit_required'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [check('workspaces_relay_ck', sql`${t.relayWorkspaceStatus} IN ('unregistered','registered','revoked')`)],
);

export const workspaceMembers = sqliteTable(
  'workspace_members',
  {
    /** Doubles as the relay recipientId, so that no user ID or email leaves the installation. */
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** No cascade: users are anonymised, never hard-deleted. */
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    role: text('role', { enum: ['owner', 'admin', 'supervisor', 'agent'] }).notNull(),
    status: text('status', { enum: ['active', 'suspended'] }).notNull().default('active'),
    /** Removed members keep this row, with status 'suspended', so that their messages keep a name. See ADR-0015. */
    removedAt: integer('removed_at'),
    /** Set by the member. While it is, they do not make the widget say the team is online. */
    away: integer('away', { mode: 'boolean' }).notNull().default(false),
    /** When automatic assignment last gave them a conversation (ADR-0031), so a tie goes to whoever waited longest. */
    lastAutoAssignedAt: integer('last_auto_assigned_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('workspace_members_tenant_uq').on(t.workspaceId, t.id),
    unique('workspace_members_user_uq').on(t.workspaceId, t.userId),
    index('workspace_members_user_idx').on(t.userId, t.status),
    check('workspace_members_role_ck', sql`${t.role} IN ('owner','admin','supervisor','agent')`),
    check('workspace_members_status_ck', sql`${t.status} IN ('active','suspended')`),
  ],
);

export const invitations = sqliteTable(
  'invitations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: nocase('email').notNull(),
    role: text('role', { enum: ['admin', 'supervisor', 'agent'] }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedByMemberId: text('invited_by_member_id').notNull(),
    expiresAt: ts('expires_at'),
    acceptedAt: integer('accepted_at'),
    createdAt: ts('created_at'),
  },
  (t) => [
    unique('invitations_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'invitations_inviter_fk',
      columns: [t.workspaceId, t.invitedByMemberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }).onDelete('cascade'),
    check('invitations_role_ck', sql`${t.role} IN ('admin','supervisor','agent')`),
    index('invitations_inviter_idx').on(t.workspaceId, t.invitedByMemberId),
  ],
);

// ---------- Websites, visitors, contacts ----------

export const websites = sqliteTable(
  'websites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** A public identifier embedded in page source. Not a credential. */
    websiteKey: text('website_key').notNull().unique(),
    allowedOriginsJson: text('allowed_origins_json').notNull().default('[]'),
    settingsJson: json('settings_json'),
    /** The help centre's address, /help/<slug> (ADR-0023). NULL until a supervisor turns it on. */
    helpSlug: text('help_slug'),
    /** Bumped by every change visitors could see, so cached help pages are never served stale. */
    helpVersion: integer('help_version').notNull().default(1),
    helpNoindex: integer('help_noindex', { mode: 'boolean' }).notNull().default(false),
    /** When a page on an allowed origin first loaded the widget, for the setup checklist. Nothing about who loaded it. */
    widgetSeenAt: integer('widget_seen_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [unique('websites_tenant_uq').on(t.workspaceId, t.id), uniqueIndex('websites_help_slug_uq').on(t.helpSlug).where(sql`${t.helpSlug} IS NOT NULL`)],
);

/**
 * A WhatsApp Business number connected to a website (ADR-0026), one per website. The access token, the Meta app's
 * secret and the webhook's verify token are sealed with DATA_ENCRYPTION_KEY, bound to the workspace and this row, and
 * are never returned by the API. A number belongs to one website of an installation at a time.
 */
export const whatsappConnections = sqliteTable(
  'whatsapp_connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    phoneNumberId: text('phone_number_id').notNull().unique(),
    businessAccountId: text('business_account_id').notNull(),
    /** What Meta says of the number when it was last checked. */
    displayPhoneNumber: text('display_phone_number'),
    verifiedName: text('verified_name'),
    accessTokenSealed: text('access_token_sealed').notNull(),
    appSecretSealed: text('app_secret_sealed').notNull(),
    verifyTokenSealed: text('verify_token_sealed').notNull(),
    /** The DATA_ENCRYPTION_KEY version all three were sealed with. They are always sealed together. */
    keyVersion: integer('key_version').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** When the copy in `whatsapp_templates` was last read from Meta (ADR-0034). Null: never. */
    templatesSyncedAt: integer('templates_synced_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('whatsapp_connections_tenant_uq').on(t.workspaceId, t.id),
    unique('whatsapp_connections_website_uq').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'whatsapp_connections_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
  ],
);

/** Facebook Pages connected to websites (ADR-0027). Sealed as WhatsApp's keys are. */
export const messengerConnections = sqliteTable(
  'messenger_connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    pageId: text('page_id').notNull().unique(),
    /** What Meta says of the Page when it was last checked. */
    pageName: text('page_name'),
    accessTokenSealed: text('access_token_sealed').notNull(),
    appSecretSealed: text('app_secret_sealed').notNull(),
    verifyTokenSealed: text('verify_token_sealed').notNull(),
    /** The DATA_ENCRYPTION_KEY version all three were sealed with. They are always sealed together. */
    keyVersion: integer('key_version').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** The Instagram professional account linked to the Page, once Instagram is turned on (ADR-0028). Kept when it is turned off. */
    instagramAccountId: text('instagram_account_id').unique(),
    instagramUsername: text('instagram_username'),
    instagramEnabled: integer('instagram_enabled', { mode: 'boolean' }).notNull().default(false),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('messenger_connections_tenant_uq').on(t.workspaceId, t.id),
    unique('messenger_connections_website_uq').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'messenger_connections_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
  ],
);

export const contacts = sqliteTable(
  'contacts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name'),
    email: nocase('email'),
    phone: text('phone'),
    /** What the team wrote about them. Only members see it. */
    notes: text('notes'),
    attributesJson: json('attributes_json'),
    /** NULL means no consent recorded. */
    followUpConsentAt: integer('follow_up_consent_at'),
    followUpConsentSource: text('follow_up_consent_source'),
    /** A member marked an email of theirs Not spam (ADR-0030): their unproven email goes to the inbox, still marked. */
    emailTrustedAt: integer('email_trusted_at'),
    /** A member blocked them (ADR-0045): their new messages are dropped on every channel. */
    blockedAt: integer('blocked_at'),
    mergedIntoContactId: text('merged_into_contact_id'),
    firstSeenAt: ts('first_seen_at'),
    lastSeenAt: ts('last_seen_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('contacts_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'contacts_merged_fk',
      columns: [t.workspaceId, t.mergedIntoContactId],
      foreignColumns: [t.workspaceId, t.id],
    }),
    index('contacts_email_idx').on(t.workspaceId, t.email).where(sql`${t.email} IS NOT NULL`),
    index('contacts_list_idx').on(t.workspaceId, sql`${t.lastSeenAt} DESC`, sql`${t.id} DESC`),
    // For the retention sweep, across workspaces.
    index('contacts_stale_idx').on(t.lastSeenAt),
    index('contacts_merged_idx').on(t.workspaceId, t.mergedIntoContactId).where(sql`${t.mergedIntoContactId} IS NOT NULL`),
    // Possible duplicates by phone (ADR-0037 step 2): the number without spaces, dashes, brackets, dots or a plus.
    // Queries must use CONTACT_PHONE_KEY's expression exactly, or SQLite will not use this index.
    index('contacts_phone_key_idx').on(t.workspaceId, sql`replace(replace(replace(replace(replace(replace(${t.phone}, ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', '')`).where(sql`${t.phone} IS NOT NULL`),
  ],
);

/**
 * Two contacts a supervisor said are not the same person (ADR-0037 step 2), so the Possible duplicates list leaves
 * them out. One row a pair, the smaller ID first. It goes with either contact.
 */
export const contactNotDuplicates = sqliteTable(
  'contact_not_duplicates',
  {
    workspaceId: text('workspace_id').notNull(),
    contactId: text('contact_id').notNull(),
    otherContactId: text('other_contact_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.contactId, t.otherContactId] }),
    foreignKey({
      name: 'contact_not_duplicates_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'contact_not_duplicates_other_fk',
      columns: [t.workspaceId, t.otherContactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    index('contact_not_duplicates_other_idx').on(t.workspaceId, t.otherContactId),
    check('contact_not_duplicates_order_ck', sql`${t.contactId} < ${t.otherContactId}`),
  ],
);

/**
 * A copy of a WhatsApp connection's message templates, as Meta lists them (ADR-0034). Templates are made in WhatsApp
 * Manager; OpenChat only reads them. The copy is replaced whole on each read, with the connection's
 * `templates_synced_at`, and goes with the connection.
 */
export const whatsappTemplates = sqliteTable(
  'whatsapp_templates',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    connectionId: text('connection_id').notNull(),
    /** Meta's ID for the template in this language. */
    metaId: text('meta_id').notNull(),
    name: text('name').notNull(),
    language: text('language').notNull(),
    /** As Meta says: `UTILITY`, `MARKETING` or `AUTHENTICATION`. */
    category: text('category').notNull(),
    /** As Meta says: `APPROVED`, `PENDING`, `REJECTED`, `PAUSED`, `DISABLED`... */
    status: text('status').notNull(),
    /** `POSITIONAL` ({{1}}) or `NAMED` ({{order}}). */
    parameterFormat: text('parameter_format').notNull(),
    /** Meta's components, as Meta gave them. */
    componentsJson: text('components_json').notNull(),
    syncedAt: integer('synced_at').notNull(),
  },
  (t) => [
    unique('whatsapp_templates_tenant_uq').on(t.workspaceId, t.id),
    unique('whatsapp_templates_name_uq').on(t.workspaceId, t.connectionId, t.name, t.language),
    foreignKey({
      name: 'whatsapp_templates_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [whatsappConnections.workspaceId, whatsappConnections.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A WhatsApp customer (ADR-0026), on one connected number: their business-scoped user ID, their phone number when Meta
 * gives it, or both. Keyed by the number's Meta ID rather than the connection, so disconnecting and connecting the
 * number again finds the same contacts. It goes with its contact, so erasure and retention reach it.
 */
export const whatsappIdentities = sqliteTable(
  'whatsapp_identities',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    contactId: text('contact_id').notNull(),
    phoneNumberId: text('phone_number_id').notNull(),
    /** Meta's business-scoped user ID (BSUID). */
    userId: text('user_id'),
    /** The customer's phone number, digits only, as Meta's wa_id. */
    waId: text('wa_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('whatsapp_identities_tenant_uq').on(t.workspaceId, t.id),
    unique('whatsapp_identities_user_uq').on(t.workspaceId, t.phoneNumberId, t.userId),
    unique('whatsapp_identities_wa_uq').on(t.workspaceId, t.phoneNumberId, t.waId),
    foreignKey({
      name: 'whatsapp_identities_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    index('whatsapp_identities_contact_idx').on(t.workspaceId, t.contactId),
    check('whatsapp_identities_key_ck', sql`${t.userId} IS NOT NULL OR ${t.waId} IS NOT NULL`),
  ],
);

/** A Messenger customer of one connected Page: the page-scoped ID Meta gives them (ADR-0027). */
export const messengerIdentities = sqliteTable(
  'messenger_identities',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    contactId: text('contact_id').notNull(),
    pageId: text('page_id').notNull(),
    /** Meta's page-scoped ID (PSID): another Page sees the same person under another ID. On Instagram, the IGSID. */
    psid: text('psid').notNull(),
    /**
     * 'instagram' for a customer of the Instagram account linked to a Page (ADR-0028), whose ID is in `page_id` and whose
     * IGSID is in `psid`; 'messenger' otherwise. Validated in code, with no CHECK, as `conversations.channel_kind`.
     */
    channel: text('channel', { enum: ['messenger', 'instagram'] }).notNull().default('messenger'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('messenger_identities_tenant_uq').on(t.workspaceId, t.id),
    unique('messenger_identities_psid_uq').on(t.workspaceId, t.pageId, t.psid),
    foreignKey({
      name: 'messenger_identities_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    index('messenger_identities_contact_idx').on(t.workspaceId, t.contactId),
  ],
);

/** A contact can be many browsers and devices. Merging contacts only repoints visitors. */
export const visitors = sqliteTable(
  'visitors',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    contactId: text('contact_id').notNull(),
    refreshTokenHash: text('refresh_token_hash').notNull().unique(),
    createdAt: ts('created_at'),
    lastSeenAt: ts('last_seen_at'),
  },
  (t) => [
    unique('visitors_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'visitors_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'visitors_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    index('visitors_contact_idx').on(t.workspaceId, t.contactId),
    index('visitors_stale_idx').on(t.lastSeenAt),
    index('visitors_website_idx').on(t.workspaceId, t.websiteId),
  ],
);

// ---------- Conversations, messages ----------

export const conversations = sqliteTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    websiteId: text('website_id').notNull(),
    contactId: text('contact_id').notNull(),
    assignedMemberId: text('assigned_member_id'),
    /**
     * The team it belongs to (ADR-0031), or none. No foreign key: one cannot be added to this table without
     * rebuilding it. Deleting a team clears it in the same batch, and setting it checks the team is this workspace's.
     */
    teamId: text('team_id'),
    status: text('status', { enum: ['open', 'pending', 'resolved', 'archived'] }).notNull().default('open'),
    priority: text('priority', { enum: ['low', 'normal', 'high', 'urgent'] }).notNull().default('normal'),
    subject: text('subject'),
    /** Spam, for an email conversation (ADR-0030): left out of the inbox, counts, push, the assistant and analytics. */
    spamAt: integer('spam_at'),
    lastMessageSeq: integer('last_message_seq').notNull().default(0),
    /** The gapless sequence shown to visitors. */
    lastPublicSeq: integer('last_public_seq').notNull().default(0),
    /**
     * The highest `seq` the storage sweep has looked at (ADR-0049): every message up to it is in a file, or stays in D1
     * for good. Written only by the sweep, never with `version`.
     */
    storedSeq: integer('stored_seq').notNull().default(0),
    lastMessageAt: integer('last_message_at'),
    lastVisitorMessageAt: integer('last_visitor_message_at'),
    lastAgentMessageAt: integer('last_agent_message_at'),
    /** Cron work-list. See docs/architecture/background-jobs.md. */
    nextAutomationAt: integer('next_automation_at'),
    /** Cron work-list for emailing unread replies (ADR-0029). Set by a public message from the team on the website. */
    nextReplyEmailAt: integer('next_reply_email_at'),
    /** The public_seq the last reply email reached, so that no reply is emailed twice. */
    replyEmailedSeq: integer('reply_emailed_seq').notNull().default(0),
    /** No longer written, since members are not emailed (amendment A15). A later contract migration drops it. */
    nextUnansweredAlertAt: integer('next_unanswered_alert_at'),
    /** Optimistic concurrency token. */
    version: integer('version').notNull().default(1),
    /** Guards follow-up statements in a batch. See data-model.md, Pattern 2. */
    lastMutationId: text('last_mutation_id'),
    /**
     * The AI assistant here (ADR-0022): NULL until it or a member acts, 'answering', 'handed_over', or 'stopped'.
     * Added with ALTER TABLE, so its CHECK is in migration 0017 and not declared below: declaring it would make
     * Drizzle rebuild this table, which D1 cannot do in time on a large installation.
     */
    assistantState: text('assistant_state', { enum: ['answering', 'handed_over', 'stopped'] }),
    /** The help article the visitor was reading when they started it (ADR-0023). Kept if the article goes. */
    helpArticleId: text('help_article_id'),
    /**
     * The visitor's language (ADR-0024), a BCP 47 tag: the widget's, or the browser's when the widget does not speak
     * it. The first one sent is kept; a supervisor can correct it.
     */
    visitorLanguage: text('visitor_language'),
    /** The page the visitor is on now, without its query or fragment. The current one only: each report replaces the last. */
    visitorPageUrl: text('visitor_page_url'),
    visitorPageAt: integer('visitor_page_at'),
    /**
     * What the visitor said of a resolved conversation: 'good' or 'bad', a comment if they left one, and when. One per
     * conversation: a new rating replaces the last. Its CHECK is in migration 0030, as for assistant_state above.
     */
    visitorRating: text('visitor_rating', { enum: ['good', 'bad'] }),
    visitorRatingComment: text('visitor_rating_comment'),
    visitorRatedAt: integer('visitor_rated_at'),
    /**
     * Where the customer writes from (ADR-0026): 'web', the widget, or 'whatsapp'. Its CHECK is in migration 0037, as
     * for assistant_state above. Widget-only things, such as ratings and the visitor's page, stay with 'web'.
     */
    channel: text('channel', { enum: ['web', 'whatsapp'] }).notNull().default('web'),
    /**
     * A channel `channel`'s CHECK cannot take, which SQLite cannot change without rebuilding this table (ADR-0027):
     * 'messenger', 'instagram' (ADR-0028), 'email' (ADR-0030) or 'telegram' (ADR-0036), with `channel` left 'web'. Null
     * otherwise. Validated in code, with no CHECK. Read the two together as COALESCE(channel_kind, channel).
     */
    channelKind: text('channel_kind', { enum: ['messenger', 'instagram', 'email', 'telegram'] }),
    /**
     * Response-time targets (ADR-0041), written only by the targets job and the sweep, never with `version`, so they
     * conflict with no member's change. The target that applies, or null; the reply clock (its kind, start and due
     * time); the resolution clock (its start, when it was paused for pending, the open minutes paused so far, and its
     * due time); when it was last resolved, so a reopening starts a new clock; the soonest due time of a running clock,
     * for the inbox; and the next time the sweep looks again. No CHECK on the kind, as for channel_kind above.
     */
    targetId: text('target_id'),
    targetReplyKind: text('target_reply_kind', { enum: ['first_reply', 'next_reply'] }),
    targetReplyStartedAt: integer('target_reply_started_at'),
    targetReplyDueAt: integer('target_reply_due_at'),
    targetResolveStartedAt: integer('target_resolve_started_at'),
    targetResolvePausedAt: integer('target_resolve_paused_at'),
    targetResolvePausedMinutes: integer('target_resolve_paused_minutes').notNull().default(0),
    targetResolveDueAt: integer('target_resolve_due_at'),
    targetResolvedAt: integer('target_resolved_at'),
    targetDueAt: integer('target_due_at'),
    nextTargetAt: integer('next_target_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('conversations_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'conversations_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'conversations_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'conversations_assignee_fk',
      columns: [t.workspaceId, t.assignedMemberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }),
    index('conversations_inbox_idx').on(t.workspaceId, t.status, sql`${t.lastMessageAt} DESC`, sql`${t.id} DESC`),
    index('conversations_assignee_idx').on(
      t.workspaceId,
      t.assignedMemberId,
      t.status,
      sql`${t.lastMessageAt} DESC`,
      sql`${t.id} DESC`,
    ),
    index('conversations_contact_idx').on(t.workspaceId, t.contactId, sql`${t.lastMessageAt} DESC`),
    // The inbox's Team and My teams filters (ADR-0031). Partial, so conversations with no team cost nothing.
    index('conversations_team_idx')
      .on(t.workspaceId, t.teamId, t.status, sql`${t.lastMessageAt} DESC`, sql`${t.id} DESC`)
      .where(sql`${t.teamId} IS NOT NULL`),
    index('conversations_automation_idx').on(t.nextAutomationAt).where(sql`${t.nextAutomationAt} IS NOT NULL`),
    // Response-time targets (ADR-0041): the inbox's Due soonest and Overdue, and the sweep's work-list.
    index('conversations_target_due_idx').on(t.workspaceId, t.status, t.targetDueAt, t.id).where(sql`${t.targetDueAt} IS NOT NULL`),
    index('conversations_next_target_idx').on(t.nextTargetAt).where(sql`${t.nextTargetAt} IS NOT NULL`),
    index('conversations_reply_email_idx').on(t.nextReplyEmailAt).where(sql`${t.nextReplyEmailAt} IS NOT NULL`),
    index('conversations_unanswered_idx').on(t.nextUnansweredAlertAt).where(sql`${t.nextUnansweredAlertAt} IS NOT NULL`),
    index('conversations_updated_idx').on(t.workspaceId, t.updatedAt, t.id),
    index('conversations_website_idx').on(t.workspaceId, t.websiteId),
    // For the Analytics page, which reads the conversations started in a period.
    index('conversations_created_idx').on(t.workspaceId, t.createdAt),
    // The storage sweep's work-list (ADR-0049): closed conversations with messages it has not looked at. An open
    // conversation, and one that is all in storage, cost nothing here.
    index('conversations_storage_idx').on(t.workspaceId, t.lastMessageAt).where(sql`${t.lastMessageSeq} > ${t.storedSeq} AND ${t.status} IN ('resolved', 'archived')`),
    // The Spam view, and the retention job's 30 days.
    index('conversations_spam_idx').on(t.workspaceId, sql`${t.spamAt} DESC`).where(sql`${t.spamAt} IS NOT NULL`),
    check('conversations_status_ck', sql`${t.status} IN ('open','pending','resolved','archived')`),
    check('conversations_priority_ck', sql`${t.priority} IN ('low','normal','high','urgent')`),
  ],
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    /** All messages, used by agents. */
    seq: integer('seq').notNull(),
    /** Visitors see this as their seq. Notes do not consume it, so gaps cannot reveal them. */
    publicSeq: integer('public_seq'),
    /** Idempotency key supplied by the client. */
    clientMessageId: text('client_message_id'),
    senderType: text('sender_type', { enum: ['visitor', 'member', 'system'] }).notNull(),
    senderId: text('sender_id'),
    messageType: text('message_type', { enum: ['text', 'image', 'file', 'system', 'internal_note'] }).notNull(),
    /** Stored rather than derived so that every visitor-facing query can filter on it directly. */
    visibility: text('visibility', { enum: ['public', 'internal'] }).notNull(),
    content: text('content').notNull().default(''),
    metadataJson: json('metadata_json'),
    createdAt: ts('created_at'),
    /**
     * Set when the AI assistant wrote it (ADR-0022), with sender_type 'system'. A CHECK in migration 0017 holds
     * that; it is not declared here, for the reason given on conversations.assistant_state.
     */
    assistantId: text('assistant_id'),
    /**
     * Set when a member wrote this in another language and it was sent translated (ADR-0024): `content` is what the
     * visitor received, and what they wrote is its translation in this language.
     */
    originalLanguage: text('original_language'),
  },
  (t) => [
    unique('messages_tenant_uq').on(t.workspaceId, t.id),
    unique('messages_seq_uq').on(t.workspaceId, t.conversationId, t.seq),
    unique('messages_public_seq_uq').on(t.workspaceId, t.conversationId, t.publicSeq),
    unique('messages_client_uq').on(t.workspaceId, t.conversationId, t.clientMessageId),
    /** The assistant's answers and handovers, newest first, for the list of questions it could not answer. */
    index('messages_assistant_idx').on(t.workspaceId, t.createdAt).where(sql`${t.assistantId} IS NOT NULL`),
    /** WhatsApp templates members sent (ADR-0034), counted by Analytics. */
    index('messages_whatsapp_template_idx').on(t.workspaceId, t.createdAt).where(sql`json_extract(${t.metadataJson}, '$.whatsapp.template.name') IS NOT NULL`),
    foreignKey({
      name: 'messages_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    check('messages_sender_ck', sql`${t.senderType} IN ('visitor','member','system')`),
    check('messages_type_ck', sql`${t.messageType} IN ('text','image','file','system','internal_note')`),
    check('messages_visibility_ck', sql`${t.visibility} IN ('public','internal')`),
    check('messages_note_visibility_ck', sql`(${t.messageType} = 'internal_note') = (${t.visibility} = 'internal')`),
    check('messages_public_seq_ck', sql`(${t.visibility} = 'public') = (${t.publicSeq} IS NOT NULL)`),
    check('messages_note_sender_ck', sql`${t.messageType} <> 'internal_note' OR ${t.senderType} = 'member'`),
  ],
);

/**
 * What OpenChat sent to WhatsApp for a message (ADR-0026): one row per part, since a reply with files goes as several
 * WhatsApp messages. Meta's status webhooks name the WhatsApp message ID, which finds the message here. A part with a
 * row is not sent again by a retry. It goes with its message.
 */
export const whatsappSent = sqliteTable(
  'whatsapp_sent',
  {
    wamid: text('wamid').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id').notNull(),
    /** 0 and on for the text, in WhatsApp's 4,096 characters at most, then one per file, in order. */
    part: integer('part').notNull(),
    /** Meta's status for this part. The message's own, in its metadata, is the least advanced of its parts. */
    status: text('status', { enum: ['sent', 'delivered', 'read', 'failed'] }).notNull().default('sent'),
    /**
     * Why it failed: `meta:<code>` with Meta's error code, or OpenChat's own `window_closed`, `not_connected` or
     * `unavailable`, under a made-up WhatsApp ID. Meta's text is not kept: it is in English and can name the app.
     */
    error: text('error'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('whatsapp_sent_part_uq').on(t.workspaceId, t.messageId, t.part),
    foreignKey({
      name: 'whatsapp_sent_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete('cascade'),
  ],
);

/** What OpenChat sent to Messenger for each message, and Meta's status for it (ADR-0027 step 3). As whatsapp_sent. */
export const messengerSent = sqliteTable(
  'messenger_sent',
  {
    /** Meta's message ID for the part, which its echo carries too. */
    mid: text('mid').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id').notNull(),
    /** 0 and on for the text, in Messenger's 2,000 characters at most, then one per file, in order. */
    part: integer('part').notNull(),
    /** Meta's status for this part. The message's own, in its metadata, is the least advanced of its parts. */
    status: text('status', { enum: ['sent', 'delivered', 'read', 'failed'] }).notNull().default('sent'),
    /** Why it failed, as for whatsapp_sent. Meta's text is not kept. */
    error: text('error'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('messenger_sent_part_uq').on(t.workspaceId, t.messageId, t.part),
    foreignKey({
      name: 'messenger_sent_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Machine translations of messages (ADR-0024), one per message and language. They go with their message, so erasure
 * and retention need nothing more. Members read them; visitors never do.
 */
export const messageTranslations = sqliteTable(
  'message_translations',
  {
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id').notNull(),
    /** A BCP 47 tag: a member's language, one of OpenChat's. */
    language: text('language').notNull(),
    content: text('content').notNull(),
    /** The Workers AI model that wrote it. */
    model: text('model').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ name: 'message_translations_pk', columns: [t.workspaceId, t.messageId, t.language] }),
    foreignKey({
      name: 'message_translations_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A supervisor has dealt with a question the assistant could not answer: answered it, or dismissed it. Keyed by the
 * assistant's handover message, and gone with it, so erasure and retention need nothing more.
 */
export const assistantQuestionReviews = sqliteTable(
  'assistant_question_reviews',
  {
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id').notNull(),
    outcome: text('outcome').notNull(),
    memberId: text('member_id'),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ name: 'assistant_question_reviews_pk', columns: [t.workspaceId, t.messageId] }),
    foreignKey({
      name: 'assistant_question_reviews_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete('cascade'),
    check('assistant_question_reviews_outcome_ck', sql`${t.outcome} IN ('answered','dismissed')`),
  ],
);

/** Cursors, not one row per message and reader. For visitors they compare with public_seq. */
export const conversationReadCursors = sqliteTable(
  'conversation_read_cursors',
  {
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    readerType: text('reader_type', { enum: ['visitor', 'member'] }).notNull(),
    readerId: text('reader_id').notNull(),
    deliveredSeq: integer('delivered_seq').notNull().default(0),
    readSeq: integer('read_seq').notNull().default(0),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.readerType, t.readerId] }),
    foreignKey({
      name: 'read_cursors_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    check('read_cursors_reader_ck', sql`${t.readerType} IN ('visitor','member')`),
  ],
);

export const conversationEvents = sqliteTable(
  'conversation_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    eventType: text('event_type').notNull(),
    actorType: text('actor_type', { enum: ['visitor', 'member', 'system'] }).notNull(),
    actorId: text('actor_id'),
    metadataJson: json('metadata_json'),
    createdAt: ts('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'conversation_events_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    index('conversation_events_idx').on(t.workspaceId, t.conversationId, t.createdAt),
    check('conversation_events_actor_ck', sql`${t.actorType} IN ('visitor','member','system')`),
  ],
);

/**
 * What of a conversation's messages has moved to files in R2 (ADR-0049): one row per conversation with stored
 * messages, going with its conversation. A query that asks something of all of a conversation's messages reads the
 * rows still in `messages` and this row together. The two never hold the same message.
 */
export const conversationStorage = sqliteTable(
  'conversation_storage',
  {
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    /** The highest `seq` moved. Messages with files, and WhatsApp template messages, stay behind below it. */
    throughSeq: integer('through_seq').notNull(),
    /** The files, in order: `[{ key, firstSeq, lastSeq, firstPublicSeq, lastPublicSeq, messages }]`. */
    partsJson: text('parts_json').notNull().default('[]'),
    messages: integer('messages').notNull().default(0),
    /** Of those, how many a visitor could see. */
    publicMessages: integer('public_messages').notNull().default(0),
    /** The inbox's preview line, when the conversation's last message moved: as `lastMessageJson` is built. */
    lastMessageJson: text('last_message_json'),
    /** The visitor's first words, for the contact page. */
    opening: text('opening'),
    /** What Analytics reads from messages, for the ones that moved. */
    firstReplyAt: integer('first_reply_at'),
    assistant: integer('assistant').notNull().default(0),
    greetingId: text('greeting_id'),
    /** `{ "<member id>": replies }`. */
    memberRepliesJson: text('member_replies_json').notNull().default('{}'),
    storedAt: ts('stored_at'),
  },
  (t) => [
    primaryKey({ name: 'conversation_storage_pk', columns: [t.workspaceId, t.conversationId] }),
    foreignKey({
      name: 'conversation_storage_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
  ],
);

export const attachments = sqliteTable(
  'attachments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    /** NULL until the sending message commits. */
    messageId: text('message_id'),
    /** w/<workspace_id>/c/<conversation_id>/<id> */
    storageKey: text('storage_key').notNull().unique(),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    status: text('status', { enum: ['pending', 'ready', 'rejected'] }).notNull().default('pending'),
    uploadedByType: text('uploaded_by_type', { enum: ['visitor', 'member'] }).notNull(),
    uploadedById: text('uploaded_by_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    unique('attachments_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'attachments_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'attachments_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }),
    index('attachments_message_idx').on(t.workspaceId, t.messageId),
    // Every deleted conversation (retention, erasure) cascades here.
    index('attachments_conversation_idx').on(t.workspaceId, t.conversationId),
    index('attachments_orphan_idx').on(t.createdAt).where(sql`${t.messageId} IS NULL`),
    check('attachments_size_ck', sql`${t.size} > 0`),
    check('attachments_status_ck', sql`${t.status} IN ('pending','ready','rejected')`),
    check('attachments_uploader_ck', sql`${t.uploadedByType} IN ('visitor','member')`),
  ],
);

export const tags = sqliteTable(
  'tags',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: nocase('name').notNull(),
    color: text('color'),
    createdAt: ts('created_at'),
  },
  (t) => [unique('tags_tenant_uq').on(t.workspaceId, t.id), unique('tags_name_uq').on(t.workspaceId, t.name)],
);

/** Teams of a workspace's members (ADR-0031). A member can be in any number of them. */
export const teams = sqliteTable(
  'teams',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: nocase('name').notNull(),
    /** ADR-0031 step 3: give the team's conversations to its connected members. Off when the team is made. */
    autoAssign: integer('auto_assign', { mode: 'boolean' }).notNull().default(false),
    /**
     * Open and pending conversations a member may have before automatic assignment skips them, 1 to 100. The API
     * checks the range: a CHECK here would need the table rebuilt, and on D1 that deletes its members and rules.
     */
    assignLimit: integer('assign_limit').notNull().default(10),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('teams_tenant_uq').on(t.workspaceId, t.id),
    unique('teams_name_uq').on(t.workspaceId, t.name),
  ],
);

export const teamMembers = sqliteTable(
  'team_members',
  {
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    memberId: text('member_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.teamId, t.memberId] }),
    // My teams, and taking a removed member out of every team.
    index('team_members_member_idx').on(t.workspaceId, t.memberId),
    foreignKey({
      name: 'team_members_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [teams.workspaceId, teams.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'team_members_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Telegram bots connected to websites (ADR-0036). The bot token is the only credential; it and the webhook's secret are
 * sealed with DATA_ENCRYPTION_KEY, as Meta's keys are, and never returned.
 */
export const telegramConnections = sqliteTable(
  'telegram_connections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    /** Telegram's ID for the bot, the number before the colon in its token. A bot belongs to one website. */
    botId: text('bot_id').notNull().unique(),
    /** What Telegram says of the bot when it was last checked. */
    botUsername: text('bot_username').notNull(),
    botName: text('bot_name'),
    tokenSealed: text('token_sealed').notNull(),
    /** The secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token on every webhook request. */
    secretSealed: text('secret_sealed').notNull(),
    /** The DATA_ENCRYPTION_KEY version both were sealed with. They are always sealed together. */
    keyVersion: integer('key_version').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('telegram_connections_tenant_uq').on(t.workspaceId, t.id),
    unique('telegram_connections_website_uq').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'telegram_connections_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
  ],
);

// ---------- Slack (ADR-0039) ----------

/** A workspace's Slack workspace. One each: connecting again replaces it. Found by team when Slack sends an event. */
export const slackConnections = sqliteTable(
  'slack_connections',
  {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  /** Slack's ID and name for its workspace, which Slack calls a team. */
  teamId: text('team_id').notNull(),
  teamName: text('team_name').notNull(),
  /** The bot's own Slack user, so that its messages are never taken for a person's. */
  botUserId: text('bot_user_id').notNull(),
  /** The bot token, sealed with DATA_ENCRYPTION_KEY for this workspace and team. Never returned by the API. */
  tokenSealed: text('token_sealed').notNull(),
  keyVersion: integer('key_version').notNull(),
  /** Who connected it. Not a foreign key: the connection outlives a person leaving. */
  connectedByUserId: text('connected_by_user_id'),
  createdAt: ts('created_at'),
  },
  (t) => [index('slack_connections_team_idx').on(t.teamId)],
);

/** The channel a website's conversations are posted to. A website with none is not posted. */
export const slackChannels = sqliteTable(
  'slack_channels',
  {
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    channelId: text('channel_id').notNull(),
    channelName: text('channel_name').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ name: 'slack_channels_pk', columns: [t.workspaceId, t.websiteId] }),
    foreignKey({ name: 'slack_channels_website_fk', columns: [t.workspaceId, t.websiteId], foreignColumns: [websites.workspaceId, websites.id] }).onDelete('cascade'),
  ],
);

/**
 * A conversation's message in Slack, and how far its thread has been posted. `lease_until` lets one job post at a time,
 * so the thread keeps the conversation's order.
 */
export const slackThreads = sqliteTable(
  'slack_threads',
  {
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    channelId: text('channel_id').notNull(),
    /** Slack's timestamp of the conversation's message, which names its thread. Null until it is posted. */
    threadTs: text('thread_ts'),
    /** The `seq` of the last message posted. */
    postedSeq: integer('posted_seq').notNull().default(0),
    /** The last assignment or status change posted (step 3), by `created_at` and ID. Null: none yet. */
    eventsAt: integer('events_at'),
    eventsId: text('events_id'),
    leaseUntil: integer('lease_until'),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ name: 'slack_threads_pk', columns: [t.workspaceId, t.conversationId] }),
    // A reply in Slack finds its conversation by the thread.
    index('slack_threads_thread_idx').on(t.channelId, t.threadTs),
    foreignKey({ name: 'slack_threads_conversation_fk', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
  ],
);

/**
 * An event Slack sent, by its ID, kept a day so that one Slack sends again is acted on once (step 3). Housekeeping
 * deletes the rest.
 */
export const slackEvents = sqliteTable(
  'slack_events',
  {
    eventId: text('event_id').primaryKey(),
    createdAt: ts('created_at'),
  },
  (t) => [index('slack_events_created_idx').on(t.createdAt)],
);

/** An Add to Slack under way: only the hash of the state is kept, for ten minutes, and it is used once. */
export const slackOauthStates = sqliteTable(
  'slack_oauth_states',
  {
    stateHash: text('state_hash').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('slack_oauth_states_expires_idx').on(t.expiresAt), index('slack_oauth_states_workspace_idx').on(t.workspaceId)],
);

/**
 * A Telegram customer of one bot (ADR-0036): their user ID, which every bot sees alike. Keyed by the bot rather than the
 * connection, so connecting the bot again finds the same contacts. It goes with its contact, so erasure and retention
 * reach it.
 */
export const telegramIdentities = sqliteTable(
  'telegram_identities',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    contactId: text('contact_id').notNull(),
    botId: text('bot_id').notNull(),
    userId: text('user_id').notNull(),
    /** Their @username, without the @, as their last message gave it. */
    username: text('username'),
    /** They blocked the bot: Telegram refuses replies until they start it again. */
    blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('telegram_identities_tenant_uq').on(t.workspaceId, t.id),
    unique('telegram_identities_user_uq').on(t.workspaceId, t.botId, t.userId),
    foreignKey({
      name: 'telegram_identities_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    index('telegram_identities_contact_idx').on(t.workspaceId, t.contactId),
  ],
);

/**
 * The parts of a reply that went to a customer on Telegram (ADR-0036 step 2), as messenger_sent does for Messenger, so
 * that a retried job sends no part twice. Telegram has no receipts, so a part stays `sent`, or is `failed`.
 */
export const telegramSent = sqliteTable(
  'telegram_sent',
  {
    /** `<bot ID>:<chat ID>:<message ID>`: Telegram numbers messages per chat. */
    telegramId: text('telegram_id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    messageId: text('message_id').notNull(),
    /** 0 and on for the text, in Telegram's 4,096 characters at most, then one per file, in order. */
    part: integer('part').notNull(),
    status: text('status', { enum: ['sent', 'delivered', 'read', 'failed'] }).notNull().default('sent'),
    /** Why it failed: `blocked`, a reason of OpenChat's, or `telegram:<code>:<Telegram's description>`. */
    error: text('error'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('telegram_sent_part_uq').on(t.workspaceId, t.messageId, t.part),
    foreignKey({
      name: 'telegram_sent_message_fk',
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Routing rules (ADR-0031 step 2): in order, the first that matches a new conversation puts it in its team. A null
 * condition matches anything. Deleting the team, or the website, deletes the rule.
 */
export const routingRules = sqliteTable(
  'routing_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    websiteId: text('website_id'),
    /** web, whatsapp, messenger, instagram, email or telegram, as a conversation's channel. */
    channel: text('channel'),
    /** A language tag. It matches that language and its regional forms, so en matches en-GB. */
    language: text('language'),
    teamId: text('team_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    index('routing_rules_order_idx').on(t.workspaceId, t.position),
    index('routing_rules_team_idx').on(t.workspaceId, t.teamId),
    index('routing_rules_website_idx').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'routing_rules_team_fk',
      columns: [t.workspaceId, t.teamId],
      foreignColumns: [teams.workspaceId, teams.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'routing_rules_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    check('routing_rules_channel_ck', sql`${t.channel} IS NULL OR ${t.channel} IN ('web','whatsapp','messenger','instagram','email','telegram')`),
  ],
);

/**
 * A member's API key for one workspace (ADR-0033). Only its SHA-256 hash is kept; `prefix` is its first characters,
 * to recognise it. It acts as the member, with their role, and dies with the membership.
 */
export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    memberId: text('member_id').notNull(),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    keyHash: text('key_hash').notNull(),
    /** read: GET only. write: anything the member may do. */
    scope: text('scope').notNull(),
    createdAt: ts('created_at'),
    expiresAt: integer('expires_at'),
    /** To the hour, so that a busy key does not write on every request. */
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    /**
     * For an AI assistant's connection (ADR-0047), all null for a key a person made. `key_hash` is then its access
     * token's, which works only at /mcp until `access_expires_at`; `expires_at` is when the connection itself ends.
     */
    clientHash: text('client_hash'),
    /** Where the client returns to, such as claude.ai: the one thing about it that is known. */
    clientHost: text('client_host'),
    accessExpiresAt: integer('access_expires_at'),
    refreshHash: text('refresh_hash'),
    /** Every refresh token of one connection carries the same secret, so that an old one is recognised. */
    refreshFamilyHash: text('refresh_family_hash'),
    previousRefreshHash: text('previous_refresh_hash'),
    previousKeyHash: text('previous_key_hash'),
    refreshedAt: integer('refreshed_at'),
  },
  (t) => [
    uniqueIndex('api_keys_hash_idx').on(t.keyHash),
    uniqueIndex('api_keys_refresh_family_idx').on(t.refreshFamilyHash),
    index('api_keys_previous_hash_idx').on(t.previousKeyHash),
    index('api_keys_member_idx').on(t.workspaceId, t.memberId),
    foreignKey({
      name: 'api_keys_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }).onDelete('cascade'),
    check('api_keys_scope_ck', sql`${t.scope} IN ('read','write')`),
  ],
);

/**
 * Where a workspace's events are sent (ADR-0033 step 2). The signing secret is sealed with DATA_ENCRYPTION_KEY; a
 * rolled one keeps signing beside the new one until `previous_secret_until`.
 */
export const webhookEndpoints = sqliteTable(
  'webhook_endpoints',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** A JSON array of event types. */
    eventsJson: text('events_json').notNull(),
    /** A JSON array of website IDs, or null for every website. */
    websiteIdsJson: text('website_ids_json'),
    includeNotes: integer('include_notes').notNull().default(0),
    secretCiphertext: text('secret_ciphertext').notNull(),
    secretKeyVersion: integer('secret_key_version').notNull(),
    previousSecretCiphertext: text('previous_secret_ciphertext'),
    previousSecretKeyVersion: integer('previous_secret_key_version'),
    previousSecretUntil: integer('previous_secret_until'),
    enabled: integer('enabled').notNull().default(1),
    /** Set when it was turned off for failing for 3 days, null when a person turned it off or it is on. */
    disabledAt: integer('disabled_at'),
    /** The first failure since the last success. */
    failingSince: integer('failing_since'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [unique('webhook_endpoints_tenant_uq').on(t.workspaceId, t.id), check('webhook_endpoints_notes_ck', sql`${t.includeNotes} IN (0, 1)`), check('webhook_endpoints_enabled_ck', sql`${t.enabled} IN (0, 1)`)],
);

/** What happened to each request, without its body (ADR-0033 step 2). Kept 7 days, and at most 100 an endpoint. */
export const webhookAttempts = sqliteTable(
  'webhook_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    endpointId: text('endpoint_id').notNull(),
    /** The outbox row's ID, or for a test event, its own. */
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    /** The conversation or message the event is about, to send it again. Null for a test event. */
    aggregateId: text('aggregate_id'),
    attempt: integer('attempt').notNull(),
    statusCode: integer('status_code'),
    /** timeout, network, redirect or http, when it failed. */
    error: text('error'),
    durationMs: integer('duration_ms').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    index('webhook_attempts_endpoint_idx').on(t.workspaceId, t.endpointId, t.createdAt),
    foreignKey({
      name: 'webhook_attempts_endpoint_fk',
      columns: [t.workspaceId, t.endpointId],
      foreignColumns: [webhookEndpoints.workspaceId, webhookEndpoints.id],
    }).onDelete('cascade'),
  ],
);

/** Replies a team writes once and sends often. The title is what a member searches for; the content is what is put in the reply box. */
export const savedReplies = sqliteTable(
  'saved_replies',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: nocase('title').notNull(),
    content: text('content').notNull(),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [unique('saved_replies_title_uq').on(t.workspaceId, t.title)],
);

export const conversationTags = sqliteTable(
  'conversation_tags',
  {
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    tagId: text('tag_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.tagId] }),
    index('conversation_tags_tag_idx').on(t.workspaceId, t.tagId),
    foreignKey({
      name: 'conversation_tags_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'conversation_tags_tag_fk',
      columns: [t.workspaceId, t.tagId],
      foreignColumns: [tags.workspaceId, tags.id],
    }).onDelete('cascade'),
  ],
);

export const contactTags = sqliteTable(
  'contact_tags',
  {
    workspaceId: text('workspace_id').notNull(),
    contactId: text('contact_id').notNull(),
    tagId: text('tag_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.contactId, t.tagId] }),
    index('contact_tags_tag_idx').on(t.workspaceId, t.tagId),
    foreignKey({
      name: 'contact_tags_contact_fk',
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [contacts.workspaceId, contacts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'contact_tags_tag_fk',
      columns: [t.workspaceId, t.tagId],
      foreignColumns: [tags.workspaceId, tags.id],
    }).onDelete('cascade'),
  ],
);

// ---------- Push: handles only. APNs tokens never enter this database (ADR-0005) ----------

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    memberId: text('member_id').notNull(),
    relayId: text('relay_id').notNull(),
    /** Opaque handle issued by the relay. */
    relaySubscriptionId: text('relay_subscription_id').notNull(),
    /** The phone's X25519 public key for this subscription. Notifications are encrypted to it (ADR-0017). */
    previewKey: text('preview_key').notNull().default(''),
    platform: text('platform', { enum: ['ios', 'android'] }).notNull(),
    deviceLabel: text('device_label'),
    /** The sign-in session that registered the phone, which takes it along when it is revoked. Null for a row older than this column. */
    sessionId: text('session_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('push_subscriptions_tenant_uq').on(t.workspaceId, t.id),
    uniqueIndex('push_subscriptions_relay_uq').on(t.relayId, t.relaySubscriptionId),
    foreignKey({
      name: 'push_subscriptions_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }).onDelete('cascade'),
    index('push_subscriptions_member_idx').on(t.workspaceId, t.memberId),
    check('push_subscriptions_platform_ck', sql`${t.platform} IN ('ios', 'android')`),
  ],
);

export const notificationPreferences = sqliteTable(
  'notification_preferences',
  {
    workspaceId: text('workspace_id').notNull(),
    memberId: text('member_id').notNull(),
    eventType: text('event_type').notNull(),
    channel: text('channel', { enum: ['push', 'email'] }).notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.memberId, t.eventType, t.channel] }),
    foreignKey({
      name: 'notification_preferences_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.id],
    }).onDelete('cascade'),
    check('notification_preferences_channel_ck', sql`${t.channel} IN ('push','email')`),
  ],
);

// ---------- Email, automation ----------

export const emailSettings = sqliteTable('email_settings', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  senderName: text('sender_name').notNull(),
  senderEmail: text('sender_email').notNull(),
  /** AES-GCM ciphertext, never plaintext JSON. */
  configurationEnc: text('configuration_enc').notNull(),
  keyVersion: integer('key_version').notNull(),
  createdAt: ts('created_at'),
  updatedAt: ts('updated_at'),
});

/** One row for each unsubscribe link sent. The address is here, and not in the link. */
export const emailUnsubscribeLinks = sqliteTable(
  'email_unsubscribe_links',
  {
    tokenHash: text('token_hash').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: nocase('email').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [index('email_unsubscribe_links_email_idx').on(t.workspaceId, t.email)],
);

/**
 * A website's address for email forwarded from its support address (ADR-0030): `inbox+<code>@…`. The code proves no
 * more than a support address does, so it is kept as it is, to be shown. A new one replaces it.
 */
export const websiteEmailChannels = sqliteTable(
  'website_email_channels',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    code: text('code').notNull().unique(),
    /** The company's own address, which it forwards from. Shown, and named in emails; never verified or sent from. */
    supportAddress: text('support_address'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    lastReceivedAt: integer('last_received_at'),
    /** The link in Gmail's latest forwarding confirmation, shown for a day so the owner can confirm. */
    gmailConfirmUrl: text('gmail_confirm_url'),
    gmailConfirmAt: integer('gmail_confirm_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('website_email_channels_tenant_uq').on(t.workspaceId, t.id),
    unique('website_email_channels_website_uq').on(t.workspaceId, t.websiteId),
    foreignKey({ name: 'website_email_channels_website_fk', columns: [t.workspaceId, t.websiteId], foreignColumns: [websites.workspaceId, websites.id] }).onDelete('cascade'),
  ],
);

/**
 * The Message-IDs of an email conversation's emails, received and sent (ADR-0030), hashed, so that an answer that
 * names one in In-Reply-To or References joins its conversation.
 */
export const emailMessageIds = sqliteTable(
  'email_message_ids',
  {
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    messageIdHash: text('message_id_hash').notNull(),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conversationId, t.messageIdHash] }),
    index('email_message_ids_hash_idx').on(t.workspaceId, t.messageIdHash),
    foreignKey({ name: 'email_message_ids_conversation_fk', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
    check('email_message_ids_direction_ck', sql`${t.direction} IN ('in','out')`),
  ],
);

/**
 * The addresses a visitor answers a reply email at (ADR-0029): `reply+<token>@…`, one for each email sent. The token
 * is the proof that the sender was sent that email. Only its hash is kept, and it goes with its conversation.
 */
export const conversationReplyAddresses = sqliteTable(
  'conversation_reply_addresses',
  {
    tokenHash: text('token_hash').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    foreignKey({ name: 'conversation_reply_addresses_conversation_fk', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
    index('conversation_reply_addresses_conversation_idx').on(t.workspaceId, t.conversationId),
    index('conversation_reply_addresses_created_idx').on(t.createdAt),
  ],
);

export const emailSuppressions = sqliteTable(
  'email_suppressions',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: nocase('email').notNull(),
    reason: text('reason', { enum: ['unsubscribe', 'bounce', 'complaint', 'manual'] }).notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.email] }),
    check('email_suppressions_reason_ck', sql`${t.reason} IN ('unsubscribe','bounce','complaint','manual')`),
  ],
);

export const emailDeliveries = sqliteTable(
  'email_deliveries',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    dedupeKey: text('dedupe_key').notNull(),
    template: text('template').notNull(),
    /** No plaintext address in the delivery log. */
    recipientHash: text('recipient_hash').notNull(),
    status: text('status', { enum: ['claimed', 'sent', 'failed', 'suppressed'] }).notNull(),
    providerMessageId: text('provider_message_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('email_deliveries_dedupe_uq').on(t.workspaceId, t.dedupeKey),
    /** For the daily limits on reply emails (ADR-0029), which count a workspace's last day. */
    index('email_deliveries_recent_idx').on(t.workspaceId, t.createdAt),
    check('email_deliveries_status_ck', sql`${t.status} IN ('claimed','sent','failed','suppressed')`),
  ],
);

export const automationRules = sqliteTable(
  'automation_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    triggerType: text('trigger_type').notNull(),
    conditionsJson: text('conditions_json').notNull(),
    actionsJson: text('actions_json').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** The order of a workspace's automation rules (ADR-0040), from 0. Null for follow-up email rules, which have none. */
    position: integer('position'),
    /**
     * The member who last saved an automation rule (ADR-0040). Its internal notes are written in their name, as a note
     * must be a member's; the note is marked as the rule's. No foreign key: a rule outlives a member's removal, and a
     * note is then refused, as the run records. Null for follow-up email rules.
     */
    editedByMemberId: text('edited_by_member_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('automation_rules_tenant_uq').on(t.workspaceId, t.id),
    index('automation_rules_trigger_idx').on(t.workspaceId, t.triggerType, t.enabled),
  ],
);

export const automationRuns = sqliteTable(
  'automation_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    ruleId: text('rule_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    /** For inactivity rules: last_message_seq at evaluation. One run per rule per quiet period. */
    triggerKey: text('trigger_key').notNull(),
    outcome: text('outcome').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    unique('automation_runs_dedupe_uq').on(t.workspaceId, t.ruleId, t.conversationId, t.triggerKey),
    index('automation_runs_conversation_idx').on(t.workspaceId, t.conversationId),
    /** A rule's latest runs, for its page (ADR-0040). */
    index('automation_runs_rule_recent_idx').on(t.workspaceId, t.ruleId, t.createdAt),
    foreignKey({
      name: 'automation_runs_rule_fk',
      columns: [t.workspaceId, t.ruleId],
      foreignColumns: [automationRules.workspaceId, automationRules.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'automation_runs_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
  ],
);

// ---------- Chatbot flows (ADR-0042) ----------

/** A flow: its name, its switch, and the version new runs use. Each save of its steps is a new version. */
export const flows = sqliteTable(
  'flows',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** The version new runs start on. No foreign key, as the two rows point at each other; set in the same batch. */
    versionId: text('version_id').notNull(),
    /** The member who last saved it: a Do step's notes are written in their name, as a rule's are. */
    editedByMemberId: text('edited_by_member_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [unique('flows_tenant_uq').on(t.workspaceId, t.id)],
);

/** A flow's steps as saved, never changed afterwards: a run finishes on the version it started with. */
export const flowVersions = sqliteTable(
  'flow_versions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    flowId: text('flow_id').notNull(),
    stepsJson: text('steps_json').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    unique('flow_versions_tenant_uq').on(t.workspaceId, t.id),
    index('flow_versions_flow_idx').on(t.workspaceId, t.flowId),
    foreignKey({ name: 'flow_versions_flow_fk', columns: [t.workspaceId, t.flowId], foreignColumns: [flows.workspaceId, flows.id] }).onDelete('cascade'),
  ],
);

/**
 * One flow in one conversation. `running` while its steps are being done, from `step_id` (null: the end); `waiting`
 * for the customer's answer to `step_id`, from messages after `waiting_seq`. A move from one to the other is a
 * compare-and-set on the state, the step and `attempts`, so an answer counted twice moves it once. At most one run is
 * running or waiting in a conversation. `due_at` is when the sweep looks: a question unanswered, or a run that stopped
 * part way.
 */
export const flowRuns = sqliteTable(
  'flow_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    flowId: text('flow_id').notNull(),
    versionId: text('version_id').notNull(),
    /** What started it, such as the rule's run, so that a rule's run done twice starts it once. */
    startKey: text('start_key').notNull(),
    state: text('state', { enum: ['running', 'waiting', 'handed_over', 'ended', 'taken_over', 'timed_out', 'failed'] }).notNull(),
    stepId: text('step_id'),
    /** How many times the waiting step was asked again. */
    attempts: integer('attempts').notNull().default(0),
    waitingSeq: integer('waiting_seq'),
    /** How it ended: `team`, `assistant`, `resolve`, or why it failed. */
    outcome: text('outcome'),
    dueAt: integer('due_at'),
    startedAt: ts('started_at'),
    updatedAt: ts('updated_at'),
    endedAt: integer('ended_at'),
  },
  (t) => [
    unique('flow_runs_start_uq').on(t.workspaceId, t.conversationId, t.startKey),
    uniqueIndex('flow_runs_active_uq').on(t.workspaceId, t.conversationId).where(sql`${t.state} IN ('running','waiting')`),
    index('flow_runs_timeout_idx').on(t.dueAt).where(sql`${t.state} IN ('running','waiting')`),
    index('flow_runs_flow_recent_idx').on(t.workspaceId, t.flowId, t.startedAt),
    foreignKey({ name: 'flow_runs_flow_fk', columns: [t.workspaceId, t.flowId], foreignColumns: [flows.workspaceId, flows.id] }).onDelete('cascade'),
    foreignKey({ name: 'flow_runs_conversation_fk', columns: [t.workspaceId, t.conversationId], foreignColumns: [conversations.workspaceId, conversations.id] }).onDelete('cascade'),
    check('flow_runs_state_ck', sql`${t.state} IN ('running','waiting','handed_over','ended','taken_over','timed_out','failed')`),
  ],
);

/**
 * The steps each run reached, and the button chosen at a question (ADR-0042 step 2), for a flow's numbers. Written
 * when a run reaches a step, once however often it does, and never read to decide what a run does.
 */
export const flowRunSteps = sqliteTable(
  'flow_run_steps',
  {
    workspaceId: text('workspace_id').notNull(),
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    /** A question's button, `other` for an answer typed that went the Anything else way, or null. */
    choiceId: text('choice_id'),
    reachedAt: ts('reached_at'),
  },
  (t) => [
    primaryKey({ name: 'flow_run_steps_pk', columns: [t.runId, t.stepId] }),
    foreignKey({ name: 'flow_run_steps_run_fk', columns: [t.runId], foreignColumns: [flowRuns.id] }).onDelete('cascade'),
  ],
);

// ---------- Response-time targets (ADR-0041) ----------

export const responseTargets = sqliteTable(
  'response_targets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** The order of a workspace's targets, from 0: a conversation takes the first whose conditions hold. */
    position: integer('position').notNull(),
    conditionsJson: text('conditions_json').notNull(),
    firstReplyMinutes: integer('first_reply_minutes'),
    nextReplyMinutes: integer('next_reply_minutes'),
    resolutionMinutes: integer('resolution_minutes'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [unique('response_targets_tenant_uq').on(t.workspaceId, t.id), index('response_targets_order_idx').on(t.workspaceId, t.position)],
);

/**
 * Each clock's outcome, once (ADR-0041): its ID is made from the conversation, the kind and the start, so a job run
 * twice writes it once. A missed clock is written at the miss, and given `ended_at` when the reply or resolution
 * comes. No foreign key to the target: what was met or missed stays when a target is deleted, with its name.
 */
export const responseTargetEvents = sqliteTable(
  'response_target_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    targetId: text('target_id').notNull(),
    targetName: text('target_name').notNull(),
    kind: text('kind', { enum: ['first_reply', 'next_reply', 'resolution'] }).notNull(),
    outcome: text('outcome', { enum: ['met', 'missed'] }).notNull(),
    startedAt: integer('started_at').notNull(),
    dueAt: integer('due_at').notNull(),
    endedAt: integer('ended_at'),
    createdAt: ts('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'response_target_events_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    index('response_target_events_conversation_idx').on(t.workspaceId, t.conversationId),
    // For Analytics (step 2), which reads a period's outcomes.
    index('response_target_events_created_idx').on(t.workspaceId, t.createdAt),
    check('response_target_events_kind_ck', sql`${t.kind} IN ('first_reply','next_reply','resolution')`),
    check('response_target_events_outcome_ck', sql`${t.outcome} IN ('met','missed')`),
  ],
);

// ---------- The AI assistant (ADR-0022) ----------

/** One per website that has been given an assistant. Without a row, the website has none. */
export const assistantSettings = sqliteTable(
  'assistant_settings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    /** What visitors will see it called. */
    name: text('name').notNull(),
    /** A Workers AI text model from ASSISTANT_MODELS. NULL means the installation's default. */
    model: text('model'),
    /** Answers visitors. Off until a supervisor turns it on. */
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    /** Learns a question and answer from each resolved conversation (step 3). Off until a supervisor turns it on. */
    learn: integer('learn', { mode: 'boolean' }).notNull().default(false),
    /** How the team wants it to write: its tone, never its rules. NULL means nothing was asked. */
    instructions: text('instructions'),
    /** What a visitor reads when it hands over, as the team wrote it. NULL means the widget's own words, in the visitor's language. */
    handoverMessage: text('handover_message'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('assistant_settings_tenant_uq').on(t.workspaceId, t.id),
    unique('assistant_settings_website_uq').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'assistant_settings_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
  ],
);

/**
 * What the assistant may answer from. Each change bumps `generation`, and the indexing job for that generation
 * writes chunks whose IDs are `<source id>.<generation>.<n>`, the same IDs as their vectors. So a retried job
 * overwrites rather than duplicates, and the vectors of any generation can be named without a lookup.
 */
export const assistantSources = sqliteTable(
  'assistant_sources',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    kind: text('kind', { enum: ['page', 'text'] }).notNull(),
    title: text('title').notNull(),
    /** For a page: where reading starts. Only pages under it, on the same host, are read. */
    url: text('url'),
    /** For text: what the admin pasted. */
    content: text('content'),
    status: text('status', { enum: ['pending', 'indexing', 'ready', 'failed'] }).notNull().default('pending'),
    /** A code, never a message from elsewhere. */
    errorCode: text('error_code'),
    generation: integer('generation').notNull().default(1),
    /** The generation whose chunks are in use, and how many it has. Together they name its vectors. */
    indexedGeneration: integer('indexed_generation'),
    chunkCount: integer('chunk_count').notNull().default(0),
    pageCount: integer('page_count').notNull().default(0),
    indexedAt: integer('indexed_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('assistant_sources_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'assistant_sources_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    index('assistant_sources_website_idx').on(t.workspaceId, t.websiteId),
    // Pages are refreshed weekly.
    index('assistant_sources_refresh_idx').on(t.indexedAt).where(sql`${t.kind} = 'page'`),
    check('assistant_sources_kind_ck', sql`${t.kind} IN ('page','text')`),
    check('assistant_sources_status_ck', sql`${t.status} IN ('pending','indexing','ready','failed')`),
    check('assistant_sources_shape_ck', sql`(${t.kind} = 'page') = (${t.url} IS NOT NULL) AND (${t.kind} = 'text') = (${t.content} IS NOT NULL)`),
  ],
);

/** The text of each chunk. Vectorize holds only its vector, under the same ID. */
export const assistantChunks = sqliteTable(
  'assistant_chunks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    sourceId: text('source_id').notNull(),
    title: text('title').notNull(),
    url: text('url'),
    content: text('content').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'assistant_chunks_source_fk',
      columns: [t.workspaceId, t.sourceId],
      foreignColumns: [assistantSources.workspaceId, assistantSources.id],
    }).onDelete('cascade'),
    index('assistant_chunks_source_idx').on(t.workspaceId, t.sourceId),
  ],
);

/**
 * How often a published help article was opened, and what readers answered to "Was this helpful?". Counts only:
 * nothing about a reader is kept. One row per article, made by its first view, and gone with the article.
 */
export const helpArticleStats = sqliteTable(
  'help_article_stats',
  {
    workspaceId: text('workspace_id').notNull(),
    articleId: text('article_id').notNull(),
    views: integer('views').notNull().default(0),
    helpful: integer('helpful').notNull().default(0),
    notHelpful: integer('not_helpful').notNull().default(0),
  },
  (t) => [
    primaryKey({ name: 'help_article_stats_pk', columns: [t.workspaceId, t.articleId] }),
    foreignKey({
      name: 'help_article_stats_article_fk',
      columns: [t.workspaceId, t.articleId],
      foreignColumns: [helpArticles.workspaceId, helpArticles.id],
    }).onDelete('cascade'),
  ],
);

/** A published help article's text in pieces, for the assistant (ADR-0023 step 4). Vectorize holds the vectors. */
export const helpArticleChunks = sqliteTable(
  'help_article_chunks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    articleId: text('article_id').notNull(),
    content: text('content').notNull(),
    createdAt: ts('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'help_article_chunks_article_fk',
      columns: [t.workspaceId, t.articleId],
      foreignColumns: [helpArticles.workspaceId, helpArticles.id],
    }).onDelete('cascade'),
    index('help_article_chunks_article_idx').on(t.workspaceId, t.articleId),
  ],
);

/**
 * A question and answer learned from one resolved conversation (ADR-0022, step 3), never its messages. One per
 * conversation, deleted with it by cascade; its vector goes through the outbox in the same batch. Only `approved`
 * ones are used. Its vector's ID is `<id>.<indexed generation>.0`, so the sources' removal works for it too.
 * `discarded` keeps the conversation from being read again when nothing could be learned from it.
 */
export const assistantLearned = sqliteTable(
  'assistant_learned',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    question: text('question').notNull(),
    answer: text('answer').notNull(),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'discarded'] }).notNull(),
    /** Why nothing was learned, for a discarded one: a code. */
    discardReason: text('discard_reason'),
    /** The conversation's last message when it was learned, so that it is read again only after new messages. */
    learnedSeq: integer('learned_seq').notNull(),
    generation: integer('generation').notNull().default(1),
    indexedGeneration: integer('indexed_generation'),
    decidedByMemberId: text('decided_by_member_id'),
    decidedAt: integer('decided_at'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('assistant_learned_conversation_uq').on(t.workspaceId, t.conversationId),
    foreignKey({
      name: 'assistant_learned_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'assistant_learned_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    index('assistant_learned_website_idx').on(t.workspaceId, t.websiteId, t.status),
    check('assistant_learned_status_ck', sql`${t.status} IN ('pending','approved','rejected','discarded')`),
  ],
);

// ---------- Help centre (ADR-0023) ----------

/** Groups of articles, in one language. */
export const helpCollections = sqliteTable(
  'help_collections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    language: text('language').notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
  },
  (t) => [
    unique('help_collections_tenant_uq').on(t.workspaceId, t.id),
    unique('help_collections_slug_uq').on(t.websiteId, t.language, t.slug),
    index('help_collections_website_idx').on(t.workspaceId, t.websiteId),
    foreignKey({
      name: 'help_collections_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Articles. The Markdown is what a supervisor wrote; the HTML is rendered from it on save, and is all a visitor is
 * ever sent. search_title and search_text are normalised for LIKE search: no FTS5, because D1 cannot export
 * virtual tables.
 */
export const helpArticles = sqliteTable(
  'help_articles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    /** Removed from a collection before the collection is deleted, in the same batch. */
    collectionId: text('collection_id'),
    /** Articles that say the same thing in other languages share it. */
    translationGroupId: text('translation_group_id').notNull(),
    language: text('language').notNull(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    bodyMarkdown: text('body_markdown').notNull().default(''),
    bodyHtml: text('body_html').notNull().default(''),
    searchTitle: text('search_title').notNull().default(''),
    searchText: text('search_text').notNull().default(''),
    status: text('status', { enum: ['draft', 'published'] }).notNull().default('draft'),
    position: integer('position').notNull().default(0),
    version: integer('version').notNull().default(1),
    publishedAt: integer('published_at'),
    updatedByMemberId: text('updated_by_member_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
    /** Written by Draft with AI (ADR-0023 step 2): the run, and which of its outline it is. Kept after edits. */
    draftRunId: text('draft_run_id'),
    draftIndex: integer('draft_index'),
    /** Shown as "Drafted by AI" until a person changes the words. */
    aiDrafted: integer('ai_drafted', { mode: 'boolean' }).notNull().default(false),
    /** The pages and files it was drafted from: [{ title, url }], url null for a file. */
    aiSourcesJson: text('ai_sources_json'),
    /**
     * The assistant's copy (ADR-0023 step 4): the version whose chunks are in help_article_chunks, and how many.
     * Its vectors are `<id>.<indexed version>.<n>`, as a source's are, so the same removal works for them.
     */
    indexedVersion: integer('indexed_version'),
    indexedChunks: integer('indexed_chunks').notNull().default(0),
  },
  (t) => [
    unique('help_articles_tenant_uq').on(t.workspaceId, t.id),
    uniqueIndex('help_articles_draft_uq').on(t.draftRunId, t.draftIndex).where(sql`${t.draftRunId} IS NOT NULL`),
    unique('help_articles_slug_uq').on(t.websiteId, t.language, t.slug),
    foreignKey({
      name: 'help_articles_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'help_articles_collection_fk',
      columns: [t.workspaceId, t.collectionId],
      foreignColumns: [helpCollections.workspaceId, helpCollections.id],
    }),
    index('help_articles_website_idx').on(t.workspaceId, t.websiteId),
    index('help_articles_public_idx').on(t.websiteId, t.language, t.status),
    index('help_articles_collection_idx').on(t.workspaceId, t.collectionId),
    index('help_articles_group_idx').on(t.workspaceId, t.translationGroupId),
    check('help_articles_status_ck', sql`${t.status} IN ('draft','published')`),
    check('help_articles_published_ck', sql`(${t.status} = 'published') = (${t.publishedAt} IS NOT NULL)`),
  ],
);

/**
 * One Draft with AI (ADR-0023 step 2). Holds its inputs (links and file names, never the files, which are in R2
 * only while it runs), its outline, and what came of it.
 */
export const helpDraftRuns = sqliteTable(
  'help_draft_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    language: text('language').notNull(),
    /** All its articles go here, if chosen. Not a foreign key: a deleted collection leaves the articles outside any. */
    collectionId: text('collection_id'),
    readWebsite: integer('read_website', { mode: 'boolean' }).notNull().default(false),
    linksJson: text('links_json').notNull().default('[]'),
    /** [{ name, contentType, sizeBytes }] */
    filesJson: text('files_json').notNull().default('[]'),
    status: text('status', { enum: ['uploading', 'queued', 'reading', 'writing', 'done', 'failed'] }).notNull().default('uploading'),
    errorCode: text('error_code'),
    /** [{ title, summary, collectionId, sources: number[] }] */
    outlineJson: text('outline_json'),
    planned: integer('planned').notNull().default(0),
    /** Outline positions the model could not write, so that a repeat does not count one twice. */
    failedJson: text('failed_json').notNull().default('[]'),
    materialChars: integer('material_chars').notNull().default(0),
    createdByMemberId: text('created_by_member_id'),
    createdAt: ts('created_at'),
    updatedAt: ts('updated_at'),
    finishedAt: integer('finished_at'),
  },
  (t) => [
    unique('help_draft_runs_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'help_draft_runs_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    index('help_draft_runs_website_idx').on(t.workspaceId, t.websiteId, t.createdAt),
    index('help_draft_runs_open_idx').on(t.updatedAt).where(sql`${t.status} NOT IN ('done','failed')`),
    check('help_draft_runs_status_ck', sql`${t.status} IN ('uploading','queued','reading','writing','done','failed')`),
  ],
);

/** Images in articles. The file is in R2 at help/<id>; it is the company's, not a visitor's. */
export const helpAssets = sqliteTable(
  'help_assets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    websiteId: text('website_id').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    filename: text('filename').notNull(),
    createdByMemberId: text('created_by_member_id'),
    createdAt: ts('created_at'),
  },
  (t) => [
    unique('help_assets_tenant_uq').on(t.workspaceId, t.id),
    foreignKey({
      name: 'help_assets_website_fk',
      columns: [t.workspaceId, t.websiteId],
      foreignColumns: [websites.workspaceId, websites.id],
    }).onDelete('cascade'),
    index('help_assets_website_idx').on(t.workspaceId, t.websiteId),
    check('help_assets_type_ck', sql`${t.contentType} IN ('image/png','image/jpeg','image/gif','image/webp')`),
  ],
);

/** What the assistant cost each workspace each day (UTC), so that a limit can stop it and an operator can see it. */
export const assistantUsage = sqliteTable(
  'assistant_usage',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** YYYY-MM-DD */
    day: text('day').notNull(),
    answers: integer('answers').notNull().default(0),
    pages: integer('pages').notNull().default(0),
    chunks: integer('chunks').notNull().default(0),
    /** Characters sent to be translated (ADR-0024), counted before the call, and limited per day. */
    translatedChars: integer('translated_chars').notNull().default(0),
  },
  (t) => [primaryKey({ name: 'assistant_usage_pk', columns: [t.workspaceId, t.day] })],
);

// ---------- Reliability, audit ----------

export const outbox = sqliteTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    topic: text('topic').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    payloadJson: text('payload_json').notNull(),
    createdAt: ts('created_at'),
    dispatchedAt: integer('dispatched_at'),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [
    index('outbox_pending_idx').on(t.createdAt).where(sql`${t.dispatchedAt} IS NULL`),
    // For finishing one send. The index above would scan the whole backlog, just when there is a backlog.
    index('outbox_pending_aggregate_idx').on(t.workspaceId, t.aggregateId).where(sql`${t.dispatchedAt} IS NULL`),
    index('outbox_purge_idx').on(t.dispatchedAt).where(sql`${t.dispatchedAt} IS NOT NULL`),
  ],
);

export const jobReceipts = sqliteTable(
  'job_receipts',
  {
    idempotencyKey: text('idempotency_key').primaryKey(),
    jobType: text('job_type').notNull(),
    status: text('status', { enum: ['claimed', 'done'] }).notNull(),
    claimedAt: ts('claimed_at'),
    completedAt: integer('completed_at'),
  },
  (t) => [check('job_receipts_status_ck', sql`${t.status} IN ('claimed','done')`), index('job_receipts_claimed_idx').on(t.claimedAt)],
);

/** The DLQ sink, so that failures outlive queue retention. IDs only, no message content. */
export const failedJobs = sqliteTable(
  'failed_jobs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id'),
    queue: text('queue').notNull(),
    jobType: text('job_type').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    attempts: integer('attempts').notNull(),
    envelopeJson: text('envelope_json').notNull(),
    failedAt: ts('failed_at'),
    replayedAt: integer('replayed_at'),
  },
  (t) => [index('failed_jobs_recent_idx').on(sql`${t.failedAt} DESC`)],
);

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    metadataJson: json('metadata_json'),
    createdAt: ts('created_at'),
  },
  (t) => [
    index('audit_log_idx').on(t.workspaceId, sql`${t.createdAt} DESC`, sql`${t.id} DESC`),
    // For the installation-wide list, newest first.
    index('audit_log_recent_idx').on(sql`${t.createdAt} DESC`, sql`${t.id} DESC`),
  ],
);

/** Tables with no workspace_id. Every other table must have the column, and a test enforces this. */
export const TABLES_WITHOUT_WORKSPACE = [
  'installation',
  'users',
  'auth_sessions',
  'auth_tokens',
  'login_codes',
  'google_app_codes',
  'sso_identities',
  'workspaces',
  'job_receipts',
  'failed_jobs',
  // Slack's event IDs (ADR-0039): kept before the event's workspace is known, and only to tell a repeat.
  'slack_events',
] as const;
