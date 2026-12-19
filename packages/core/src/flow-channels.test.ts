import { describe, expect, it } from 'vitest';
import { chooseWord, numberedChoices, parseFlowChoices, quickReplies, telegramKeyboard, whatsappChoiceForm, whatsappInteractive } from './flow-channels';

const choices = (labels: string[]) => labels.map((label, i) => ({ id: `c${i + 1}`, label }));

describe("a flow's question on other channels (ADR-0042 step 3)", () => {
  it('reads choices from metadata, and nothing else', () => {
    expect(parseFlowChoices('[{"id":"a","label":"A"}]')).toEqual([{ id: 'a', label: 'A' }]);
    expect(parseFlowChoices(null)).toBeNull();
    expect(parseFlowChoices('[]')).toBeNull();
    expect(parseFlowChoices('[{"id":"a"}]')).toBeNull();
    expect(parseFlowChoices('not json')).toBeNull();
  });

  it('picks reply buttons, a list, or numbered lines for WhatsApp by count and length', () => {
    expect(whatsappChoiceForm('Which?', choices(['Sales', 'Support', 'Other']))).toBe('buttons');
    expect(whatsappChoiceForm('Which?', choices(['One', 'Two', 'Three', 'Four']))).toBe('list');
    // A title of 21 to 24 characters fits a list row but not a button.
    expect(whatsappChoiceForm('Which?', choices(['Twenty-one characters', 'B']))).toBe('list');
    expect(whatsappChoiceForm('Which?', choices(['A label far too long for a row', 'B']))).toBe('numbered');
    expect(whatsappChoiceForm('Which?', choices(Array.from({ length: 11 }, (_, i) => `N${i}`)))).toBe('numbered');
    expect(whatsappChoiceForm('x'.repeat(1025), choices(['A', 'B']))).toBe('numbered');

    const list = whatsappInteractive('Which?', choices(['One', 'Two', 'Three', 'Four']), 'list', 'fr-FR');
    expect(list).toEqual({ type: 'list', body: { text: 'Which?' }, action: { button: 'Choisir', sections: [{ rows: ['One', 'Two', 'Three', 'Four'].map((title, i) => ({ id: `flow:c${i + 1}`, title })) }] } });
  });

  it('numbers the choices with how to answer, in the customer’s language or English', () => {
    expect(numberedChoices(' Which? ', choices(['Sales', 'Support']), null)).toBe('Which?\n\n1. Sales\n2. Support\n\nReply with a number, or the words.');
    expect(numberedChoices('どれ？', choices(['A']), 'ja')).toContain('番号か言葉でご返信ください。');
    expect(numberedChoices('?', choices(['A']), 'zh-TW')).toContain('請回覆編號或文字。');
    expect(numberedChoices('?', choices(['A']), 'xx')).toContain('Reply with a number, or the words.');
    expect(chooseWord('zh-Hans')).toBe('选择');
  });

  it('gives quick replies only when every title fits, and a keyboard for Telegram', () => {
    expect(quickReplies(choices(['Sales']))).toEqual([{ content_type: 'text', title: 'Sales', payload: 'flow:c1' }]);
    expect(quickReplies(choices(['Twenty-one characters']))).toBeNull();
    expect(quickReplies(choices(Array.from({ length: 14 }, (_, i) => `N${i}`)))).toBeNull();
    expect(telegramKeyboard(choices(['A', 'B']))).toEqual({ keyboard: [[{ text: 'A' }], [{ text: 'B' }]], one_time_keyboard: true, resize_keyboard: true });
  });
});
