import { answerText, fitMessage, htmlToText, isAutomaticEmail, newReplyToken, parseReplyBase, replyAddress, replyTokenFrom } from '@openchat/core';
import { describe, expect, it } from 'vitest';

describe('the reply address', () => {
  const base = parseReplyBase('Reply@Mail.Example.com')!;

  it('carries a token that fits an address and survives a change of case', () => {
    const token = newReplyToken();
    expect(token).toMatch(/^[a-z2-7]{52}$/);
    expect(newReplyToken()).not.toBe(token);
    const address = replyAddress(base, token);
    expect(address.split('@')[0]!.length).toBeLessThanOrEqual(64);
    expect(replyTokenFrom(address.toUpperCase(), base)).toBe(token);
    expect(replyTokenFrom(` ${address} `, base)).toBe(token);
  });

  it('finds no token in any other address', () => {
    const token = newReplyToken();
    for (const to of ['reply@mail.example.com', `reply+${token}@other.example.com`, `other+${token}@mail.example.com`, `reply+${token}x@mail.example.com`, `reply+${token.slice(1)}@mail.example.com`, `reply+${token}@mail.example.com.evil.test`]) {
      expect(replyTokenFrom(to, base)).toBeNull();
    }
  });

  it('refuses a base that could not carry one', () => {
    for (const address of [undefined, '', 'reply', 'a-very-long-name@example.com', 'reply+x@example.com', 'reply@localhost']) expect(parseReplyBase(address)).toBeNull();
  });
});

describe('automatic email', () => {
  const headers = (h: Record<string, string>) => (name: string) => h[name] ?? null;
  it('is known by its headers or its empty sender', () => {
    expect(isAutomaticEmail('vera@example.com', headers({}))).toBe(false);
    expect(isAutomaticEmail('vera@example.com', headers({ 'auto-submitted': 'no' }))).toBe(false);
    expect(isAutomaticEmail('vera@example.com', headers({ 'auto-submitted': 'auto-generated' }))).toBe(true);
    expect(isAutomaticEmail('vera@example.com', headers({ precedence: 'List' }))).toBe(true);
    expect(isAutomaticEmail('vera@example.com', headers({ 'list-id': '<news.example.com>' }))).toBe(true);
    expect(isAutomaticEmail('<>', headers({}))).toBe(true);
    expect(isAutomaticEmail('postmaster@example.com', headers({}))).toBe(true);
  });
});

describe('the answer in an email', () => {
  it('cuts what Gmail quotes, with its line wrapped or not', () => {
    expect(answerText('Yes please.\r\n\r\nOn Fri, 4 Dec 2026 at 10:00, Acme <no-reply@mail.example.com> wrote:\r\n> Acme replied in your chat:\r\n>\r\n> Hello Vera\r\n')).toBe('Yes please.');
    expect(answerText('Yes please.\n\nOn Fri, 4 Dec 2026 at 10:00, Acme with a very long name <\nno-reply@mail.example.com> wrote:\n\n> Hello Vera\n')).toBe('Yes please.');
  });

  it('cuts what Apple Mail and Outlook quote', () => {
    expect(answerText('Thanks!\n\nSent from my iPhone\n\n> On 4 Dec 2026, at 10:00, Acme <no-reply@mail.example.com> wrote:\n> \n> Hello Vera\n')).toBe('Thanks!\n\nSent from my iPhone');
    expect(answerText('Thanks!\n\n-----Original Message-----\nFrom: Acme\nHello Vera')).toBe('Thanks!');
    expect(answerText('Thanks!\n\n________________________________\nFrom: Acme <no-reply@mail.example.com>\nSent: Friday, December 4, 2026 10:00\nTo: Vera\nSubject: New reply from Acme\n\nHello Vera')).toBe('Thanks!');
  });

  it('cuts the same line in other languages', () => {
    expect(answerText('Merci !\n\nLe ven. 4 déc. 2026 à 10:00, Acme <a@b.example> a écrit :\n> Bonjour')).toBe('Merci !');
    expect(answerText('Danke!\n\nAm 04.12.2026 um 10:00 schrieb Acme <a@b.example>:\n> Hallo')).toBe('Danke!');
    expect(answerText('ありがとう\n\n2026年12月4日(金) 10:00 Acme <a@b.example>:\n> こんにちは')).toBe('ありがとう');
    expect(answerText('谢谢\n\nAcme <a@b.example> 于2026年12月4日写道：\n> 你好')).toBe('谢谢');
  });

  it('keeps more when it is not certain', () => {
    const story = 'My colleague wrote:\nthe invoice is wrong.\n\nFrom: the look of it, he is right.';
    expect(answerText(story)).toBe(story);
    expect(answerText('On Monday the courier wrote: nothing.')).toBe('On Monday the courier wrote: nothing.');
  });

  it('keeps an answer written beneath the quote', () => {
    expect(answerText('On Fri, 4 Dec 2026, Acme wrote:\n> Which size?\n\nMedium, please.')).toBe('Medium, please.');
    expect(answerText('\n\nOn Fri, 4 Dec 2026, Acme wrote:\n> Hello Vera\n')).toBe('');
  });

  it('turns HTML into text, without the quote and without running anything', () => {
    expect(htmlToText('<html><head><style>p{}</style></head><body><p>One &lt;two&gt; &#233;</p><div>Three</div><div class="gmail_quote">On … wrote:<blockquote>old</blockquote></div></body></html>')).toBe('One <two> é\nThree');
    expect(htmlToText('<script>alert(1)</script><p>Hi</p>')).toBe('Hi');
  });

  it('reads hostile HTML in time that grows with its length, not its square', () => {
    for (const unit of ['<head ', '<!--', '<div ', '<', '<div class="x', '<style']) {
      const started = performance.now();
      htmlToText(unit.repeat(Math.ceil((10 * 1024 * 1024) / unit.length)));
      expect(performance.now() - started).toBeLessThan(1000);
    }
    expect(htmlToText('<p>Hi</p><style>p{}')).toBe('Hi');
    expect(htmlToText('<p>Hi</p><!-- unclosed <p>secret</p>')).toBe('Hi');
  });

  it('cuts a message that is too long, and takes control characters out', () => {
    expect(fitMessage('abc\u0000def', 100)).toBe('abcdef');
    expect(fitMessage('a'.repeat(50), 10)).toBe(`${'a'.repeat(9)}…`);
  });
});
