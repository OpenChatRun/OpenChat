/**
 * WhatsApp message templates (ADR-0034), step 1: reading a connection's templates from Meta and saying which can be
 * sent from OpenChat. Templates are made in WhatsApp Manager; nothing here creates or changes one.
 *
 * Offered: an approved utility template whose variables are only in a text header and the body, with buttons that
 * need no value. Everything else is listed with the reason it is not offered, so nobody wonders where it went.
 */
import { repositories, whatsappTemplatesRepository, type Database, type WhatsAppTemplateInput, type WhatsAppTemplateRow, type WhatsAppTemplateSend, type WorkspaceContext } from '@openchat/database';
import type { AbuseLimits } from '@openchat/shared';
import { AppError, notFound, toIso } from '@openchat/shared';
import type { DataKeys } from '@openchat/auth';
import { requireCapability } from './workspaces';
import { enforce, limitKey, type RateLimiter } from './auth-flows';
import { toMessage } from './messaging';
import type { Fetcher } from './meta';
import { graph, openWhatsAppSecret } from './whatsapp';

/** How long a copy is used before Meta is asked again. A member can ask sooner with Refresh. */
export const TEMPLATES_FRESH_MS = 5 * 60 * 1000;
/** At most this many are kept for a connection; Meta lists them by name. */
export const MAX_TEMPLATES = 250;
const PAGE_SIZE = 100;
const MAX_COMPONENTS_CHARS = 32_000;

export type TemplateRefusal = 'not_approved' | 'category' | 'media_header' | 'link_variable' | 'button' | 'other';

export interface TemplateView {
  id: string;
  name: string;
  language: string;
  category: 'utility' | 'marketing' | 'authentication' | 'other';
  status: string;
  offered: boolean;
  reason: TemplateRefusal | null;
  header: string | null;
  body: string;
  footer: string | null;
  buttons: { type: 'quick_reply' | 'url' | 'phone_number' | 'other'; text: string }[];
  headerVariables: string[];
  bodyVariables: string[];
}

interface MetaComponent {
  type?: unknown;
  format?: unknown;
  text?: unknown;
  buttons?: unknown;
}

interface MetaButton {
  type?: unknown;
  text?: unknown;
  url?: unknown;
}

const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** The variables of a text, each once, in the order they first appear. */
export function variablesOf(text: string): string[] {
  return [...new Set([...text.matchAll(VARIABLE)].map((match) => match[1]!))];
}

const str = (value: unknown) => (typeof value === 'string' ? value : null);

/** What a member sees of a stored template, and whether it can be sent. */
export function toTemplateView(row: Pick<WhatsAppTemplateRow, 'id' | 'name' | 'language' | 'category' | 'status' | 'componentsJson'>): TemplateView {
  let components: MetaComponent[] = [];
  try {
    const parsed: unknown = JSON.parse(row.componentsJson);
    if (Array.isArray(parsed)) components = parsed as MetaComponent[];
  } catch {
    components = [];
  }
  const category = row.category.toUpperCase();
  const view: TemplateView = {
    id: row.id,
    name: row.name,
    language: row.language,
    category: category === 'UTILITY' ? 'utility' : category === 'MARKETING' ? 'marketing' : category === 'AUTHENTICATION' ? 'authentication' : 'other',
    status: row.status.toLowerCase(),
    offered: false,
    reason: null,
    header: null,
    body: '',
    footer: null,
    buttons: [],
    headerVariables: [],
    bodyVariables: [],
  };
  const reasons: TemplateRefusal[] = [];
  for (const component of components) {
    const type = str(component.type)?.toUpperCase();
    const text = str(component.text);
    if (type === 'HEADER') {
      if (str(component.format)?.toUpperCase() === 'TEXT' && text !== null) {
        view.header = text;
        view.headerVariables = variablesOf(text);
      } else reasons.push('media_header');
    } else if (type === 'BODY' && text !== null) {
      view.body = text;
      view.bodyVariables = variablesOf(text);
    } else if (type === 'FOOTER' && text !== null) {
      view.footer = text;
    } else if (type === 'BUTTONS' && Array.isArray(component.buttons)) {
      for (const button of component.buttons as MetaButton[]) {
        const kind = str(button.type)?.toUpperCase();
        const label = str(button.text) ?? '';
        if (kind === 'QUICK_REPLY' || kind === 'PHONE_NUMBER') view.buttons.push({ type: kind === 'QUICK_REPLY' ? 'quick_reply' : 'phone_number', text: label });
        else if (kind === 'URL') {
          view.buttons.push({ type: 'url', text: label });
          if (variablesOf(str(button.url) ?? '').length > 0) reasons.push('link_variable');
        } else {
          view.buttons.push({ type: 'other', text: label });
          reasons.push('button');
        }
      }
    } else reasons.push('other');
  }
  if (!view.body) reasons.push('other');
  // The order says what to fix first: an unapproved template cannot be sent whatever else it holds.
  if (view.status !== 'approved') view.reason = 'not_approved';
  else if (view.category !== 'utility') view.reason = 'category';
  else view.reason = reasons[0] ?? null;
  view.offered = view.reason === null;
  return view;
}

interface MetaTemplate {
  id?: unknown;
  name?: unknown;
  language?: unknown;
  category?: unknown;
  status?: unknown;
  parameter_format?: unknown;
  components?: unknown;
}

/** Reads the business account's templates, page by page, up to MAX_TEMPLATES. Anything malformed is left out. */
export async function readTemplatesFromMeta(fetcher: Fetcher, accessToken: string, businessAccountId: string): Promise<WhatsAppTemplateInput[]> {
  const templates: WhatsAppTemplateInput[] = [];
  let after: string | null = null;
  do {
    const query = new URLSearchParams({ fields: 'id,name,language,category,status,parameter_format,components', limit: String(PAGE_SIZE) });
    if (after) query.set('after', after);
    const page = (await graph(fetcher, accessToken, `${businessAccountId}/message_templates?${query}`)) as { data?: unknown; paging?: { cursors?: { after?: unknown }; next?: unknown } };
    for (const raw of Array.isArray(page.data) ? (page.data as MetaTemplate[]) : []) {
      const [id, name, language, category, status] = [str(raw.id), str(raw.name), str(raw.language), str(raw.category), str(raw.status)];
      if (!id || !name || !language || !category || !status || name.length > 512 || language.length > 20) continue;
      const componentsJson = JSON.stringify(Array.isArray(raw.components) ? raw.components : []);
      if (componentsJson.length > MAX_COMPONENTS_CHARS) continue;
      templates.push({ metaId: id, name, language, category: category.toUpperCase(), status: status.toUpperCase(), parameterFormat: str(raw.parameter_format)?.toUpperCase() === 'NAMED' ? 'NAMED' : 'POSITIONAL', componentsJson });
      if (templates.length >= MAX_TEMPLATES) return templates;
    }
    // Only a page that says there is another is followed, by its cursor: never by a link from the answer.
    after = typeof page.paging?.next === 'string' ? (str(page.paging.cursors?.after) ?? null) : null;
  } while (after);
  return templates;
}

export interface TemplateDeps {
  db: Database;
  keys: DataKeys | null;
  fetcher: Fetcher;
}

/**
 * A website's WhatsApp templates, for a member who can reply. The copy is read from Meta again when it is older
 * than five minutes or the member asks. If Meta cannot be reached, the copy there is still shown, marked stale.
 */
export async function listWhatsAppTemplates(deps: TemplateDeps, ctx: WorkspaceContext, websiteId: string, options: { refresh?: boolean | undefined } = {}) {
  requireCapability(ctx, 'conversation.reply');
  const repo = whatsappTemplatesRepository(deps.db, ctx);
  const connection = await repo.connection(websiteId);
  if (!connection) throw notFound();
  if (!deps.keys) throw new AppError(400, 'data_encryption_key_missing', 'This installation has no DATA_ENCRYPTION_KEY, which WhatsApp needs. Deploy it again to add one');
  let stale = false;
  const due = options.refresh === true || connection.templatesSyncedAt === null || Date.now() - connection.templatesSyncedAt > TEMPLATES_FRESH_MS;
  if (due) {
    try {
      const token = await openWhatsAppSecret(deps.keys, connection, 'accessToken');
      await repo.replace(connection.id, await readTemplatesFromMeta(deps.fetcher, token, connection.businessAccountId));
    } catch (error) {
      // Meta is down: the copy there is better than nothing. A problem the admin must fix is said, not hidden.
      if (!(error instanceof AppError && error.status === 503) || connection.templatesSyncedAt === null) throw error;
      stale = true;
    }
  }
  const rows = await repo.list(connection.id);
  const syncedAt = stale ? connection.templatesSyncedAt : ((await repo.connection(websiteId))?.templatesSyncedAt ?? null);
  return { syncedAt: syncedAt === null ? null : toIso(syncedAt), stale, templates: rows.map(toTemplateView) };
}

/** A member's sends a minute. The workspace's day is an abuse limit, LIMIT_WHATSAPP_TEMPLATES_PER_WORKSPACE_PER_DAY. */
export const TEMPLATES_PER_MEMBER_PER_MINUTE = 30;
const DAY_SECONDS = 24 * 60 * 60;

const notOffered = () => new AppError(400, 'template_not_offered', 'This template cannot be sent from OpenChat. Choose one from the list, after Refresh if it is new');

/** Exactly one non-empty value for each variable, and nothing else. */
function filled(names: string[], given: Record<string, string> | undefined): { name: string; value: string }[] {
  const values = given ?? {};
  const extra = Object.keys(values).filter((name) => !names.includes(name));
  const missing = names.filter((name) => !values[name]?.trim());
  if (extra.length > 0 || missing.length > 0) throw new AppError(400, 'template_variables', 'Fill in every variable of the template, and nothing else', { missing, extra });
  return names.map((name) => ({ name, value: values[name]!.trim() }));
}

export interface SendTemplateDeps {
  db: Database;
  limiter: RateLimiter;
  limits: Pick<AbuseLimits, 'whatsappTemplatesPerWorkspacePerDay'>;
}

/**
 * Sends a WhatsApp template in a conversation (ADR-0034 step 2): committed as the member's message with its text
 * filled in, then sent by the WhatsApp send job, which does not wait for the window. Each one costs the business
 * money with Meta, so a member and a workspace are limited, and a replay is answered before anything is counted.
 */
export async function sendWhatsAppTemplate(deps: SendTemplateDeps, ctx: WorkspaceContext, conversationId: string, input: TemplateInput) {
  requireCapability(ctx, 'conversation.reply');
  const repos = repositories(deps.db, ctx);
  const conversation = await repos.conversations.get(conversationId);
  if (!conversation) throw notFound();
  if (conversation.channel !== 'whatsapp') throw new AppError(409, 'not_whatsapp', 'Templates are for WhatsApp conversations');
  const sent = await repos.messages.byClientId(conversationId, input.clientMessageId);
  if (sent) return { created: false, message: toMessage(sent) };
  const message = await prepare(deps, ctx, conversation.websiteId, input);
  const result = await whatsappTemplatesRepository(deps.db, ctx).sendTemplate(conversationId, message);
  if (!result) throw notFound();
  return { created: result.created, message: toMessage(result.message) };
}

/**
 * Writes first to a contact who wrote on WhatsApp before (ADR-0034): a new conversation, assigned to the member, opened
 * by the template. Only through the number the contact wrote to, while it is on; never to a typed number.
 */
export async function startWhatsAppTemplate(deps: SendTemplateDeps, ctx: WorkspaceContext, contactId: string, input: TemplateInput) {
  requireCapability(ctx, 'conversation.reply');
  const templates = whatsappTemplatesRepository(deps.db, ctx);
  const sent = await templates.sentToContact(contactId, input.clientMessageId);
  if (sent) return { created: false, message: toMessage(sent) };
  const websiteId = await templates.websiteForContact(contactId);
  if (!websiteId) {
    if (!(await repositories(deps.db, ctx).contacts.get(contactId))) throw notFound();
    throw new AppError(409, 'no_whatsapp', 'This contact has not written to a WhatsApp number that is connected and on');
  }
  const message = await prepare(deps, ctx, websiteId, input);
  const result = await templates.startWithTemplate(contactId, websiteId, message);
  // Nothing written: the contact was erased meanwhile, or the installation refused a new conversation, as Cloud's plan does.
  if (!result) {
    if (!(await repositories(deps.db, ctx).contacts.get(contactId))) throw notFound();
    throw new AppError(409, 'conversation_refused', 'No new conversation can be started now, as the plan allows no more this month');
  }
  return { created: result.created, message: toMessage(result.message) };
}

type TemplateInput = { clientMessageId: string; templateId: string; header?: Record<string, string> | undefined; body?: Record<string, string> | undefined };

/** Checks the template and its values against the website's copy, counts it against the limits, and fills it in. */
async function prepare(deps: SendTemplateDeps, ctx: WorkspaceContext, websiteId: string, input: TemplateInput) {
  const templates = whatsappTemplatesRepository(deps.db, ctx);
  const [connection, row] = await Promise.all([templates.connection(websiteId), templates.get(input.templateId)]);
  if (!connection) throw new AppError(409, 'whatsapp_not_connected', "This website's WhatsApp number is off or disconnected");
  if (!row || row.connectionId !== connection.id) throw notOffered();
  const view = toTemplateView(row);
  if (!view.offered) throw notOffered();
  const header = filled(view.headerVariables, input.header);
  const body = filled(view.bodyVariables, input.body);

  await enforce(deps.limiter, await limitKey('whatsapp-template-member', `${ctx.workspaceId}:${ctx.memberId}`), { limit: TEMPLATES_PER_MEMBER_PER_MINUTE, windowSeconds: 60 });
  const day = await deps.limiter.consume(await limitKey('whatsapp-template-workspace', ctx.workspaceId), deps.limits.whatsappTemplatesPerWorkspacePerDay, DAY_SECONDS);
  if (!day.allowed) throw new AppError(429, 'whatsapp_template_limit', 'This workspace has sent its WhatsApp templates for today. An admin can raise the limit', { retryAfterSeconds: day.retryAfterSeconds });

  const values = (list: { name: string; value: string }[]) => Object.fromEntries(list.map(({ name, value }) => [name, value]));
  const content = [view.header === null ? null : fillText(view.header, values(header)), fillText(view.body, values(body))].filter((part): part is string => part !== null && part.length > 0).join('\n\n');
  const template: WhatsAppTemplateSend = { id: row.id, name: row.name, language: row.language, category: view.category, parameterFormat: row.parameterFormat === 'NAMED' ? 'NAMED' : 'POSITIONAL', header, body };
  return { clientMessageId: input.clientMessageId, content, metadata: { whatsapp: { template } } };
}

/** The text with each variable replaced by its value. */
export function fillText(text: string, values: Record<string, string>): string {
  return text.replace(VARIABLE, (whole, name: string) => values[name] ?? whole);
}
