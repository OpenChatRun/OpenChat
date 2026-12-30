import { blockContactRoute, downloadAttachmentRoute, uploadAttachmentRoute, createAgentTicketRoute, createTagRoute, deleteTagRoute, getAnalyticsRoute, listContactsRoute, getContactRoute, listContactConversationsRoute, rewriteReplyRoute, exportContactRoute, eraseContactRoute, mergeContactRoute, listContactDuplicatesRoute, markContactsNotDuplicateRoute, listTagsRoute, setConversationTagsRoute, updateContactRoute, getConversationRoute, listConversationsRoute, listMessagesRoute, markConversationReadRoute, sendMessageRoute, updateConversationRoute, getTranslationSettingsRoute, updateTranslationSettingsRoute, translateMessageRoute, retryWhatsAppMessageRoute, listWhatsAppTemplatesRoute, sendWhatsAppTemplateRoute, startWhatsAppTemplateRoute, retryMessengerMessageRoute, retryTelegramMessageRoute, retryEmailMessageRoute, listSiteVisitorsRoute, writeToSiteVisitorRoute } from '@openchat/api-contracts';
import { agentAttachment, blockContact, beginAgentUpload, createAgentTicket, createTag, deleteTag, getAnalytics, listContacts, getContact, listContactConversations, rewriteReply, exportContact, eraseContact, mergeContact, listContactDuplicates, markContactsNotDuplicate, listTags, setConversationTags, updateContact, getConversation, listConversations, listMessages, markConversationRead, sendMessage, updateConversation, workspaceContext, getTranslationSettings, saveTranslationSettings, translateMessageOnRequest, retryWhatsAppMessage, listWhatsAppTemplates, sendWhatsAppTemplate, startWhatsAppTemplate, enforce, limitKey, retryMessengerMessage, retryTelegramMessage, retryEmailMessage, listSiteVisitors, writeToSiteVisitor } from '@openchat/core';
import type { Context } from 'hono';
import { authDeps, limiterFor, type App, type AppEnv } from '../context';
import { receiveUpload, sendFile } from '../attachments';
import { storedFiles } from '../stored-files';
import { dispatchOutboxRows, dispatchSoon, publishRead, socketUrl } from '../dispatch';
import { shareOutWaiting } from '../auto-assign';
import { limitHeavyRead } from '../request-limits';
import { emailConfigured } from '../email/delivery';
import { rewriteDeps, translationDeps } from '../translation';
import { siteVisitorsName } from '@openchat/realtime';
import { dataKeysFor } from '../whatsapp';

/** Authentication comes from the /api/v1/workspaces/* prefix in routes/workspaces.ts. */
async function scoped(c: Context<AppEnv>, workspaceId: string) {
  const deps = await authDeps(c.env);
  return { db: deps.db, ctx: await workspaceContext(deps.db, c.get('principal'), workspaceId) };
}

export function registerConversationRoutes(app: App) {
  app.openapi(getTranslationSettingsRoute, async (c) => {
    const { ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await getTranslationSettings(translationDeps(c.env), ctx), 200);
  });

  app.openapi(updateTranslationSettingsRoute, async (c) => {
    const { ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await saveTranslationSettings(translationDeps(c.env), ctx, c.req.valid('json')), 200);
  });

  app.openapi(translateMessageRoute, async (c) => {
    const { workspaceId, conversationId, messageId } = c.req.valid('param');
    const { ctx } = await scoped(c, workspaceId);
    return c.json(await translateMessageOnRequest(translationDeps(c.env), ctx, c.get('principal').userId, { conversationId, messageId, language: c.req.valid('json').language }), 200);
  });

  app.openapi(listConversationsRoute, async (c) => {
    if (c.req.valid('query').q) await limitHeavyRead(c, 'conversation-search');
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listConversations(db, ctx, c.req.valid('query')), 200);
  });

  app.openapi(getAnalyticsRoute, async (c) => {
    await limitHeavyRead(c, 'analytics');
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await getAnalytics(db, ctx, c.req.valid('query')), 200);
  });

  /** Visitors on the site (ADR-0032 part 2). Reading the list also asks each website for its changes for two minutes. */
  app.openapi(listSiteVisitorsRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    const namespace = c.env.SITE_VISITORS;
    const read = (websiteId: string) => namespace!.getByName(siteVisitorsName(websiteId)).snapshot({ watch: true });
    return c.json(await listSiteVisitors(db, ctx, read, { visitorPage: c.env.VISITOR_PAGE, visitorList: c.env.VISITOR_LIST, bound: namespace !== undefined }), 200);
  });

  /** Writing to one of them (ADR-0032 part 3). The message goes to the tab's socket and is stored only once answered. */
  app.openapi(writeToSiteVisitorRoute, async (c) => {
    const { workspaceId, websiteId, tabId } = c.req.valid('param');
    const { ctx } = await scoped(c, workspaceId);
    const namespace = c.env.SITE_VISITORS;
    const send = (site: string, tab: string, frame: string) => namespace!.getByName(siteVisitorsName(site)).invite(tab, frame);
    return c.json(await writeToSiteVisitor(await authDeps(c.env), ctx, { websiteId, tabId, content: c.req.valid('json').content }, send, { visitorPage: c.env.VISITOR_PAGE, visitorList: c.env.VISITOR_LIST, bound: namespace !== undefined }), 200);
  });

  app.openapi(listContactsRoute, async (c) => {
    if (c.req.valid('query').q) await limitHeavyRead(c, 'contact-search');
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listContacts(db, ctx, c.req.valid('query')), 200);
  });

  app.openapi(getContactRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await getContact(db, ctx, contactId, emailConfigured(c.env)), 200);
  });

  app.openapi(listContactConversationsRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await listContactConversations(db, ctx, contactId), 200);
  });

  app.openapi(rewriteReplyRoute, async (c) => {
    const { ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await rewriteReply(rewriteDeps(c.env), ctx, c.req.valid('json')), 200);
  });

  app.openapi(updateContactRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await updateContact(db, ctx, contactId, c.req.valid('json'), emailConfigured(c.env)), 200);
  });

  app.openapi(blockContactRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await blockContact(db, ctx, contactId, c.req.valid('json').blocked, emailConfigured(c.env)), 200);
  });

  app.openapi(exportContactRoute, async (c) => {
    await limitHeavyRead(c, 'contact-export');
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const data = await exportContact(db, ctx, contactId, c.req.valid('query').include === 'notes', storedFiles(c.env));
    return c.json(data, 200, { 'content-disposition': `attachment; filename="contact-${contactId}.json"`, 'cache-control': 'no-store' });
  });

  app.openapi(eraseContactRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    await eraseContact(db, ctx, contactId);
    // Deletes the files from storage now, and the sweep retries if this fails.
    dispatchSoon(c, workspaceId, [contactId]);
    return c.body(null, 204);
  });

  app.openapi(mergeContactRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const merged = await mergeContact(db, ctx, contactId, c.req.valid('json').contactId);
    // Tells webhooks (ADR-0037) now, and the sweep retries if this fails.
    dispatchSoon(c, workspaceId, [contactId]);
    return c.json(merged, 200);
  });

  app.openapi(listContactDuplicatesRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listContactDuplicates(db, ctx), 200);
  });

  app.openapi(markContactsNotDuplicateRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    await markContactsNotDuplicate(db, ctx, contactId, c.req.valid('json').contactId);
    return c.body(null, 204);
  });

  app.openapi(listTagsRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    return c.json(await listTags(db, ctx), 200);
  });

  app.openapi(createTagRoute, async (c) => {
    const { db, ctx } = await scoped(c, c.req.valid('param').workspaceId);
    const { created, tag } = await createTag(db, ctx, c.req.valid('json').name);
    return c.json(tag, created ? 201 : 200);
  });

  app.openapi(deleteTagRoute, async (c) => {
    const { workspaceId, tagId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    await deleteTag(db, ctx, tagId);
    return c.body(null, 204);
  });

  app.openapi(setConversationTagsRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    await setConversationTags(db, ctx, conversationId, c.req.valid('json').tagIds);
    dispatchSoon(c, workspaceId, [conversationId]);
    return c.body(null, 204);
  });

  app.openapi(getConversationRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await getConversation(db, ctx, conversationId), 200);
  });

  app.openapi(updateConversationRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    let freed: string | null = null;
    const updated = await updateConversation(db, ctx, conversationId, c.req.valid('json'), (memberId) => (freed = memberId));
    dispatchSoon(c, workspaceId, [conversationId]);
    // Resolved or passed on: its member has room for a conversation waiting in their teams (ADR-0031).
    if (freed) c.executionCtx.waitUntil(shareOutWaiting(c.env, workspaceId, [freed], (rows) => dispatchOutboxRows(c.env, rows)));
    return c.json(updated, 200);
  });

  app.openapi(listMessagesRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await listMessages(db, ctx, conversationId, c.req.valid('query'), storedFiles(c.env)), 200);
  });

  app.openapi(sendMessageRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const { created, message } = await sendMessage(db, ctx, conversationId, c.req.valid('json'), { deps: translationDeps(c.env), userId: c.get('principal').userId });
    // A replay too: if the first attempt died before dispatching, this finishes the job.
    dispatchSoon(c, workspaceId, [message.id]);
    return created ? c.json(message, 201) : c.json(message, 200);
  });

  app.openapi(listWhatsAppTemplatesRoute, async (c) => {
    const { workspaceId, websiteId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const refresh = c.req.valid('query').refresh === 'true';
    // Each refresh reads the business's templates from Meta with its own token.
    if (refresh) await enforce(limiterFor(c.env), await limitKey('whatsapp-templates-refresh', `${workspaceId}:${websiteId}`), { limit: 6, windowSeconds: 60 });
    const templates = await listWhatsAppTemplates({ db, keys: await dataKeysFor(c.env), fetcher: (input, init) => fetch(input, init) }, ctx, websiteId, { refresh });
    return c.json(templates, 200);
  });

  app.openapi(sendWhatsAppTemplateRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const deps = await authDeps(c.env);
    const result = await sendWhatsAppTemplate({ db, limiter: deps.limiter, limits: deps.limits }, ctx, conversationId, c.req.valid('json'));
    // The message's outbox rows queue the send job; a conversation opened again tells the inbox. A replay too, as for a reply.
    dispatchSoon(c, workspaceId, [result.message.id, conversationId]);
    return c.json(result.message, result.created ? 201 : 200);
  });

  app.openapi(startWhatsAppTemplateRoute, async (c) => {
    const { workspaceId, contactId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const deps = await authDeps(c.env);
    const result = await startWhatsAppTemplate({ db, limiter: deps.limiter, limits: deps.limits }, ctx, contactId, c.req.valid('json'));
    dispatchSoon(c, workspaceId, [result.message.id, result.message.conversationId]);
    return c.json(result.message, result.created ? 201 : 200);
  });

  app.openapi(retryWhatsAppMessageRoute, async (c) => {
    const { workspaceId, conversationId, messageId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const message = await retryWhatsAppMessage(db, ctx, conversationId, messageId);
    // The outbox row written with the change queues the send job.
    dispatchSoon(c, workspaceId, [messageId]);
    return c.json(message, 200);
  });

  app.openapi(retryMessengerMessageRoute, async (c) => {
    const { workspaceId, conversationId, messageId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const message = await retryMessengerMessage(db, ctx, conversationId, messageId);
    dispatchSoon(c, workspaceId, [messageId]);
    return c.json(message, 200);
  });

  app.openapi(retryTelegramMessageRoute, async (c) => {
    const { workspaceId, conversationId, messageId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const message = await retryTelegramMessage(db, ctx, conversationId, messageId);
    dispatchSoon(c, workspaceId, [messageId]);
    return c.json(message, 200);
  });

  app.openapi(retryEmailMessageRoute, async (c) => {
    const { workspaceId, conversationId, messageId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const message = await retryEmailMessage(db, ctx, conversationId, messageId);
    dispatchSoon(c, workspaceId, [messageId]);
    return c.json(message, 200);
  });

  app.openapi(createAgentTicketRoute, async (c) => {
    const deps = await authDeps(c.env);
    const ctx = await workspaceContext(deps.db, c.get('principal'), c.req.valid('param').workspaceId);
    const { ticket, expiresAt } = await createAgentTicket(deps, ctx, c.req.header('origin'), c.get('apiKeyId') === undefined ? { sessionId: c.get('principal').sessionId } : { apiKey: true });
    return c.json({ ticket, expiresAt, url: socketUrl(c, ticket) }, 201);
  });

  app.openapi(uploadAttachmentRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    return c.json(await receiveUpload(c, conversationId, c.req.valid('query').filename, (input) => beginAgentUpload(db, ctx, input)), 201);
  });

  app.openapi(downloadAttachmentRoute, (async (c: Context<AppEnv>) => {
    const { workspaceId, attachmentId } = c.req.param() as { workspaceId: string; attachmentId: string };
    const { db, ctx } = await scoped(c, workspaceId);
    return sendFile(c, await agentAttachment(db, ctx, attachmentId));
  }) as never);

  app.openapi(markConversationReadRoute, async (c) => {
    const { workspaceId, conversationId } = c.req.valid('param');
    const { db, ctx } = await scoped(c, workspaceId);
    const position = await markConversationRead(db, ctx, conversationId, c.req.valid('json'));
    publishRead(c, { v: 1, kind: 'conversation.read', workspaceId, conversationId, reader: { type: 'member', id: ctx.memberId }, ...position });
    return c.body(null, 204);
  });
}
