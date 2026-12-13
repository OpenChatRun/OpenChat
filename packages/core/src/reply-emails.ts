/**
 * Replies by email (ADR-0029): the email that carries the team's unread replies to a visitor who has left, and the
 * workspace's setting for it. The email holds what the team and the assistant wrote and never what the visitor wrote,
 * because the address was typed into the widget and never proven: quoting the visitor would let anyone send words of
 * their choice to any address.
 */
import { replyEmailSettingsRepository, replyEmailsEnabledFor, type Database, type WorkspaceContext } from '@openchat/database';
import { escapeHtml } from './auth-flows';
import { requireCapability } from './workspaces';

// ---------- The setting ----------

export const REPLY_EMAIL_WAIT = { min: 1, max: 1440, default: 5 } as const;

/** `available` is whether the installation can send email at all. Without it the switch is kept and does nothing. */
export async function getReplyEmailSettings(db: Database, ctx: WorkspaceContext, available: boolean) {
  requireCapability(ctx, 'automation.manage');
  return { available, ...(await replyEmailSettingsRepository(db, ctx).get()) };
}

export async function saveReplyEmailSettings(db: Database, ctx: WorkspaceContext, available: boolean, input: { enabled: boolean; waitMinutes: number }) {
  requireCapability(ctx, 'automation.manage');
  await replyEmailSettingsRepository(db, ctx).set(input);
  return getReplyEmailSettings(db, ctx, available);
}

/** For the widget's bootstrap, with no member: only whether the switch is on. */
export const replyEmailsOn = (db: Database, workspaceId: string) => replyEmailsEnabledFor(db, workspaceId);

// ---------- The email ----------

interface ReplyEmailStrings {
  /** One subject for a whole conversation, so that mail apps keep its emails in one thread. */
  subject: string;
  intro: string;
  assistant: string;
  attachments: string;
  back: string;
  backLink: string;
  /** When the installation receives no email. */
  noAnswerByEmail: string;
  /** When it does (ADR-0029 step 2): the email's Reply-To leads back to the conversation. */
  answerByEmail: string;
  why: string;
  stop: string;
  /**
   * For whoever gets an email they never asked for: the address in the widget is typed in and never proven, so the
   * email says so, and offers a report that also stops the emails.
   */
  notMe: string;
  report: string;
}

const en: ReplyEmailStrings = {
  subject: 'New reply from {workspace}',
  intro: '{workspace} replied in your chat:',
  assistant: 'AI assistant',
  attachments: 'Files sent with this, which you can open in the chat: {names}',
  back: 'To answer, go back to the chat: {url}',
  backLink: 'Go back to the chat',
  noAnswerByEmail: 'Answers to this email are not read.',
  answerByEmail: 'You can also answer by replying to this email.',
  why: 'You are getting this because you gave your email address in this chat.',
  stop: 'Stop these emails',
  notMe: 'Didn\'t start this chat? Someone may have typed your email address.',
  report: 'Report it and stop these emails',
};

const STRINGS: Record<string, ReplyEmailStrings> = {
  en,
  es: {
    subject: 'Nueva respuesta de {workspace}',
    intro: '{workspace} ha respondido en tu chat:',
    assistant: 'Asistente de IA',
    attachments: 'Archivos enviados con este mensaje, que puedes abrir en el chat: {names}',
    back: 'Para responder, vuelve al chat: {url}',
    backLink: 'Volver al chat',
    noAnswerByEmail: 'Las respuestas a este correo no se leen.',
    answerByEmail: 'También puedes contestar respondiendo a este correo.',
    why: 'Recibes este correo porque diste tu dirección en este chat.',
    stop: 'Dejar de recibir estos correos',
    notMe: '¿No iniciaste este chat? Puede que alguien haya escrito tu dirección de correo.',
    report: 'Avisar y dejar de recibir estos correos',
  },
  fr: {
    subject: 'Nouvelle réponse de {workspace}',
    intro: '{workspace} a répondu dans votre conversation :',
    assistant: 'Assistant IA',
    attachments: 'Fichiers envoyés avec ce message, à ouvrir dans la conversation : {names}',
    back: 'Pour répondre, revenez à la conversation : {url}',
    backLink: 'Revenir à la conversation',
    noAnswerByEmail: 'Les réponses à cet e-mail ne sont pas lues.',
    answerByEmail: 'Vous pouvez aussi répondre directement à cet e-mail.',
    why: 'Vous recevez cet e-mail parce que vous avez donné votre adresse dans cette conversation.',
    stop: 'Ne plus recevoir ces e-mails',
    notMe: 'Vous n’avez pas commencé cette conversation ? Quelqu’un a peut-être saisi votre adresse e-mail.',
    report: 'Le signaler et ne plus recevoir ces e-mails',
  },
  de: {
    subject: 'Neue Antwort von {workspace}',
    intro: '{workspace} hat in Ihrem Chat geantwortet:',
    assistant: 'KI-Assistent',
    attachments: 'Mitgesendete Dateien, die Sie im Chat öffnen können: {names}',
    back: 'Um zu antworten, kehren Sie zum Chat zurück: {url}',
    backLink: 'Zurück zum Chat',
    noAnswerByEmail: 'Antworten auf diese E-Mail werden nicht gelesen.',
    answerByEmail: 'Sie können auch direkt auf diese E-Mail antworten.',
    why: 'Sie erhalten diese E-Mail, weil Sie in diesem Chat Ihre E-Mail-Adresse angegeben haben.',
    stop: 'Diese E-Mails abbestellen',
    notMe: 'Sie haben diesen Chat nicht begonnen? Vielleicht hat jemand Ihre E-Mail-Adresse eingegeben.',
    report: 'Melden und diese E-Mails abbestellen',
  },
  it: {
    subject: 'Nuova risposta da {workspace}',
    intro: '{workspace} ha risposto nella tua chat:',
    assistant: 'Assistente IA',
    attachments: 'File inviati con questo messaggio, che puoi aprire nella chat: {names}',
    back: 'Per rispondere, torna alla chat: {url}',
    backLink: 'Torna alla chat',
    noAnswerByEmail: 'Le risposte a questa email non vengono lette.',
    answerByEmail: 'Puoi anche rispondere direttamente a questa email.',
    why: 'Ricevi questa email perché hai lasciato il tuo indirizzo in questa chat.',
    stop: 'Non ricevere più queste email',
    notMe: 'Non hai avviato tu questa chat? Qualcuno potrebbe aver inserito il tuo indirizzo email.',
    report: 'Segnalalo e non ricevere più queste email',
  },
  pt: {
    subject: 'Nova resposta de {workspace}',
    intro: '{workspace} respondeu no seu chat:',
    assistant: 'Assistente de IA',
    attachments: 'Arquivos enviados com esta mensagem, que você pode abrir no chat: {names}',
    back: 'Para responder, volte ao chat: {url}',
    backLink: 'Voltar ao chat',
    noAnswerByEmail: 'As respostas a este e-mail não são lidas.',
    answerByEmail: 'Você também pode responder diretamente a este e-mail.',
    why: 'Você recebeu este e-mail porque informou seu endereço neste chat.',
    stop: 'Parar de receber estes e-mails',
    notMe: 'Não iniciou este chat? Alguém pode ter digitado seu endereço de e-mail.',
    report: 'Denunciar e parar de receber estes e-mails',
  },
  nl: {
    subject: 'Nieuw antwoord van {workspace}',
    intro: '{workspace} heeft in je chat geantwoord:',
    assistant: 'AI-assistent',
    attachments: 'Meegestuurde bestanden, die je in de chat kunt openen: {names}',
    back: 'Ga terug naar de chat om te antwoorden: {url}',
    backLink: 'Terug naar de chat',
    noAnswerByEmail: 'Antwoorden op deze e-mail worden niet gelezen.',
    answerByEmail: 'Je kunt ook antwoorden door deze e-mail te beantwoorden.',
    why: 'Je krijgt deze e-mail omdat je in deze chat je e-mailadres hebt opgegeven.',
    stop: 'Deze e-mails stoppen',
    notMe: 'Heb je deze chat niet zelf gestart? Misschien heeft iemand je e-mailadres ingevuld.',
    report: 'Meld het en stop deze e-mails',
  },
  ja: {
    subject: '{workspace} から新しい返信があります',
    intro: '{workspace} がチャットに返信しました。',
    assistant: 'AI アシスタント',
    attachments: '一緒に送信されたファイル（チャットで開けます）: {names}',
    back: '返信するにはチャットに戻ってください: {url}',
    backLink: 'チャットに戻る',
    noAnswerByEmail: 'このメールへの返信は読まれません。',
    answerByEmail: 'このメールに返信してお答えいただくこともできます。',
    why: 'このチャットでメールアドレスを入力されたため、このメールをお送りしています。',
    stop: 'このメールの配信を停止する',
    notMe: 'このチャットに心当たりがない場合は、誰かがあなたのメールアドレスを入力した可能性があります。',
    report: '報告して、このメールの配信を停止する',
  },
  ko: {
    subject: '{workspace}에서 새 답변이 도착했습니다',
    intro: '{workspace}에서 채팅에 답변했습니다.',
    assistant: 'AI 어시스턴트',
    attachments: '함께 보낸 파일(채팅에서 열 수 있습니다): {names}',
    back: '답장하려면 채팅으로 돌아가세요: {url}',
    backLink: '채팅으로 돌아가기',
    noAnswerByEmail: '이 이메일에 대한 답장은 확인하지 않습니다.',
    answerByEmail: '이 이메일에 답장하여 답변하실 수도 있습니다.',
    why: '이 채팅에 이메일 주소를 남기셨기 때문에 이 이메일을 보내드립니다.',
    stop: '이 이메일 수신 중지',
    notMe: '이 채팅을 시작하지 않으셨나요? 누군가 이메일 주소를 잘못 입력했을 수 있습니다.',
    report: '신고하고 이 이메일 수신 중지',
  },
  'zh-Hans': {
    subject: '{workspace} 有新回复',
    intro: '{workspace} 在聊天中回复了你：',
    assistant: 'AI 助手',
    attachments: '随消息发送的文件，可在聊天中打开：{names}',
    back: '如需回复，请回到聊天：{url}',
    backLink: '回到聊天',
    noAnswerByEmail: '回复这封邮件不会被看到。',
    answerByEmail: '你也可以直接回复这封邮件来回答。',
    why: '你收到这封邮件，是因为你在这次聊天中留下了电子邮箱。',
    stop: '不再接收这些邮件',
    notMe: '不是你发起的聊天？可能有人填写了你的电子邮箱。',
    report: '举报并不再接收这些邮件',
  },
  'zh-Hant': {
    subject: '{workspace} 有新回覆',
    intro: '{workspace} 在對話中回覆了你：',
    assistant: 'AI 助理',
    attachments: '隨訊息傳送的檔案，可在對話中開啟：{names}',
    back: '如要回覆，請回到對話：{url}',
    backLink: '回到對話',
    noAnswerByEmail: '回覆這封電子郵件不會有人看到。',
    answerByEmail: '你也可以直接回覆這封電子郵件來回答。',
    why: '你收到這封電子郵件，是因為你在這次對話中留下了電子郵件地址。',
    stop: '不再接收這些電子郵件',
    notMe: '不是你發起的對話？可能有人填寫了你的電子郵件地址。',
    report: '檢舉並不再接收這些電子郵件',
  },
  ar: {
    subject: 'رد جديد من {workspace}',
    intro: 'ردّ {workspace} في محادثتك:',
    assistant: 'مساعد الذكاء الاصطناعي',
    attachments: 'ملفات أُرسلت مع هذه الرسالة، ويمكنك فتحها في المحادثة: {names}',
    back: 'للرد، عُد إلى المحادثة: {url}',
    backLink: 'العودة إلى المحادثة',
    noAnswerByEmail: 'لا تتم قراءة الردود على هذه الرسالة.',
    answerByEmail: 'يمكنك أيضًا الرد مباشرةً على هذه الرسالة.',
    why: 'تصلك هذه الرسالة لأنك كتبت بريدك الإلكتروني في هذه المحادثة.',
    stop: 'إيقاف هذه الرسائل',
    notMe: 'لم تبدأ هذه المحادثة؟ ربما كتب أحدهم بريدك الإلكتروني.',
    report: 'الإبلاغ عن ذلك وإيقاف هذه الرسائل',
  },
  he: {
    subject: 'תשובה חדשה מ־{workspace}',
    intro: '{workspace} ענו לך בצ׳אט:',
    assistant: 'עוזר AI',
    attachments: 'קבצים שנשלחו עם ההודעה, שאפשר לפתוח בצ׳אט: {names}',
    back: 'כדי לענות, חזרו לצ׳אט: {url}',
    backLink: 'חזרה לצ׳אט',
    noAnswerByEmail: 'תשובות לאימייל הזה לא נקראות.',
    answerByEmail: 'אפשר גם לענות ישירות לאימייל הזה.',
    why: 'קיבלת את האימייל הזה כי השארת את כתובת האימייל שלך בצ׳אט הזה.',
    stop: 'הפסקת האימיילים האלה',
    notMe: 'לא פתחת את הצ׳אט הזה? ייתכן שמישהו הקליד את כתובת האימייל שלך.',
    report: 'דיווח והפסקת האימיילים האלה',
  },
};

/** Whether the language is written right to left (ADR-0035): Arabic and Hebrew, which OpenChat speaks. */
export function rightToLeft(language: string | null): boolean {
  const base = (language ?? '').trim().toLowerCase().replace(/_/g, '-').split('-')[0];
  return base === 'ar' || base === 'he';
}

/** The tag for Intl: Arabic with Western digits, as the widget writes numbers (ADR-0035). */
export const intlLanguage = (language: string | null) => (rightToLeft(language) && (language ?? '').toLowerCase().startsWith('ar') ? 'ar-u-nu-latn' : (language ?? 'en'));

const TRADITIONAL = /^zh-(hant|tw|hk|mo)\b/;

/** The widget's languages, by the rule the widget itself uses, or English. */
function stringsFor(language: string | null): ReplyEmailStrings {
  const lower = (language ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (lower.startsWith('zh')) return STRINGS[TRADITIONAL.test(lower) ? 'zh-Hant' : 'zh-Hans']!;
  return STRINGS[lower.split('-')[0]!] ?? en;
}

/** "AI assistant" in the language, for email to a support address (ADR-0030) too. */
export const assistantLabel = (language: string | null) => stringsFor(language).assistant;

const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
/** The unsubscribe link with `report=1`: the same token, so nothing new can be guessed, and the page says it was reported. */
export const reportUrlOf = (unsubscribeUrl: string) => `${unsubscribeUrl}&report=1`;

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');

export interface EmailedReply {
  /** Null when the website does not show members' names: the workspace's name stands in. */
  senderName: string | null;
  fromAssistant: boolean;
  content: string;
  attachmentNames: string[];
}

/**
 * `replies` are public messages from the team and the assistant only. Everything written by a person is escaped, and
 * nothing here is a link but the website and the unsubscribe page.
 */
export function replyEmail(input: { workspaceName: string; language: string | null; websiteUrl: string | null; unsubscribeUrl: string; answerable?: boolean; replies: EmailedReply[] }) {
  const s = stringsFor(input.language);
  const reportUrl = reportUrlOf(input.unsubscribeUrl);
  const workspace = oneLine(input.workspaceName);
  const intro = fill(s.intro, { workspace });
  const answer = input.answerable ? s.answerByEmail : s.noAnswerByEmail;
  const blocks = input.replies.map((reply) => {
    const name = oneLine(reply.senderName ?? '') || workspace;
    return {
      heading: reply.fromAssistant ? `${name} (${s.assistant})` : name,
      content: reply.content.trim(),
      files: reply.attachmentNames.length ? fill(s.attachments, { names: reply.attachmentNames.map(oneLine).join(', ') }) : null,
    };
  });
  const text = [
    intro,
    ...blocks.map((b) => [`${b.heading}:`, b.content, b.files].filter(Boolean).join('\n')),
    input.websiteUrl ? fill(s.back, { url: input.websiteUrl }) : null,
    answer,
    s.why,
    `${s.stop}: ${input.unsubscribeUrl}`,
    `${s.notMe} ${s.report}: ${reportUrl}`,
  ];
  const small = 'color:#666;font-size:13px';
  const rtl = rightToLeft(input.language);
  // Inline styles, because many mail apps drop <style>; so the rule's side is chosen here rather than with CSS.
  const rule = rtl ? 'padding:0 12px 0 0;border-right:3px solid #ccc' : 'padding:0 0 0 12px;border-left:3px solid #ccc';
  const html = [
    `<p>${escapeHtml(intro)}</p>`,
    ...blocks.map(
      (b) =>
        `<div style="margin:16px 0;${rule}"><p style="margin:0 0 4px"><strong dir="auto">${escapeHtml(b.heading)}</strong></p>` +
        (b.content ? `<p style="margin:0" dir="auto">${escapeHtml(b.content).replace(/\r?\n/g, '<br>')}</p>` : '') +
        (b.files ? `<p style="margin:4px 0 0;${small}">${escapeHtml(b.files)}</p>` : '') +
        `</div>`,
    ),
    input.websiteUrl ? `<p><a href="${escapeHtml(input.websiteUrl)}">${escapeHtml(s.backLink)}</a></p>` : '',
    `<p style="${small}">${escapeHtml(answer)}</p>`,
    `<p style="${small}">${escapeHtml(s.why)} <a href="${escapeHtml(input.unsubscribeUrl)}">${escapeHtml(s.stop)}</a></p>`,
    `<p style="${small}">${escapeHtml(s.notMe)} <a href="${escapeHtml(reportUrl)}">${escapeHtml(s.report)}</a></p>`,
  ];
  const body = html.join('');
  return { subject: fill(s.subject, { workspace }), text: text.filter(Boolean).join('\n\n'), html: rtl ? `<div dir="rtl" style="text-align:right">${body}</div>` : body };
}
