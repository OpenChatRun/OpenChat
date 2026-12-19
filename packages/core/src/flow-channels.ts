/**
 * A flow's question on the other channels (ADR-0042 step 3). Each shows the buttons its own way where it can: WhatsApp
 * reply buttons (up to 3) or a list (up to 10), Messenger and Instagram quick replies, a Telegram keyboard. Where it
 * cannot, as for email or a label too long for the channel, the choices are numbered lines under the question, and
 * the customer answers with the number or the words. Either way the answer comes back as the customer's words, which
 * the flow matches by label or number (matchChoice), so nothing is read from the channel's own reply IDs.
 */

export interface FlowChoiceLabel {
  id: string;
  label: string;
}

/** The choices a flow message carries (`metadata.flow.choices`), as read with json_extract. Null for anything else. */
export function parseFlowChoices(json: string | null | undefined): FlowChoiceLabel[] | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    if (!Array.isArray(value)) return null;
    const choices = value.filter((c): c is FlowChoiceLabel => typeof c === 'object' && c !== null && typeof (c as FlowChoiceLabel).id === 'string' && typeof (c as FlowChoiceLabel).label === 'string');
    return choices.length > 0 && choices.length === value.length ? choices : null;
  } catch {
    return null;
  }
}

/** Language codes the words below are kept in, as the reply emails' are. */
function languageKey(language: string | null | undefined): string {
  const lower = (language ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (lower.startsWith('zh')) return /^zh-(hant|tw|hk|mo)\b/.test(lower) ? 'zh-Hant' : 'zh-Hans';
  return lower.split('-')[0] ?? '';
}

const ANSWER_BY_NUMBER: Record<string, string> = {
  en: 'Reply with a number, or the words.',
  es: 'Responde con un número o con las palabras.',
  fr: 'Répondez avec un numéro, ou les mots.',
  de: 'Antworten Sie mit einer Nummer oder den Worten.',
  it: 'Rispondi con un numero o con le parole.',
  pt: 'Responda com um número ou com as palavras.',
  nl: 'Antwoord met een nummer of de woorden.',
  ja: '番号か言葉でご返信ください。',
  ko: '번호나 단어로 답장해 주세요.',
  'zh-Hans': '请回复编号或文字。',
  'zh-Hant': '請回覆編號或文字。',
  ar: 'ردّ برقم أو بالكلمات.',
  he: 'השיבו במספר או במילים.',
};

/** The button that opens a WhatsApp list: at most 20 characters. */
const CHOOSE: Record<string, string> = {
  en: 'Choose',
  es: 'Elegir',
  fr: 'Choisir',
  de: 'Auswählen',
  it: 'Scegli',
  pt: 'Escolher',
  nl: 'Kiezen',
  ja: '選択',
  ko: '선택',
  'zh-Hans': '选择',
  'zh-Hant': '選擇',
  ar: 'اختر',
  he: 'בחירה',
};

/** The words for the visitor's language, or English. */
const wordFor = (table: Record<string, string>, language: string | null | undefined) => table[languageKey(language)] ?? table.en!;

export const chooseWord = (language: string | null | undefined) => wordFor(CHOOSE, language);

/** The question with its choices as numbered lines under it, and how to answer, for a channel with no buttons. */
export function numberedChoices(content: string, choices: FlowChoiceLabel[], language: string | null | undefined): string {
  const lines = choices.map((c, i) => `${i + 1}. ${c.label}`).join('\n');
  return `${content.trim()}\n\n${lines}\n\n${wordFor(ANSWER_BY_NUMBER, language)}`;
}

/** WhatsApp's limits for interactive messages. */
const WHATSAPP_BUTTONS = 3;
const WHATSAPP_BUTTON_TITLE = 20;
const WHATSAPP_LIST_ROWS = 10;
const WHATSAPP_ROW_TITLE = 24;
const WHATSAPP_INTERACTIVE_BODY = 1024;

/** How WhatsApp shows a question: reply buttons, a list, or numbered lines when neither fits. */
export function whatsappChoiceForm(content: string, choices: FlowChoiceLabel[]): 'buttons' | 'list' | 'numbered' {
  if (content.trim().length === 0 || content.length > WHATSAPP_INTERACTIVE_BODY) return 'numbered';
  const longest = Math.max(...choices.map((c) => [...c.label].length));
  if (choices.length <= WHATSAPP_BUTTONS && longest <= WHATSAPP_BUTTON_TITLE) return 'buttons';
  if (choices.length <= WHATSAPP_LIST_ROWS && longest <= WHATSAPP_ROW_TITLE) return 'list';
  return 'numbered';
}

/** WhatsApp's `interactive` object for a question shown as buttons or a list. Reply IDs only need to be unique. */
export function whatsappInteractive(content: string, choices: FlowChoiceLabel[], form: 'buttons' | 'list', language: string | null | undefined): Record<string, unknown> {
  const body = { text: content.trim() };
  if (form === 'buttons') {
    return { type: 'button', body, action: { buttons: choices.map((c) => ({ type: 'reply', reply: { id: `flow:${c.id}`, title: c.label } })) } };
  }
  return { type: 'list', body, action: { button: chooseWord(language), sections: [{ rows: choices.map((c) => ({ id: `flow:${c.id}`, title: c.label })) }] } };
}

/** Messenger and Instagram quick replies: at most 13, each title at most 20 characters. Null when they do not fit. */
export function quickReplies(choices: FlowChoiceLabel[]): { content_type: 'text'; title: string; payload: string }[] | null {
  if (choices.length > 13 || choices.some((c) => [...c.label].length > 20)) return null;
  return choices.map((c) => ({ content_type: 'text', title: c.label, payload: `flow:${c.id}` }));
}

/** Telegram's keyboard under the message: a button a row, gone once one is tapped. Tapping sends its words. */
export function telegramKeyboard(choices: FlowChoiceLabel[]): Record<string, unknown> {
  return { keyboard: choices.map((c) => [{ text: c.label }]), one_time_keyboard: true, resize_keyboard: true };
}
