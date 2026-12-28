/** Email that the application sends, apart from account email. Nothing anyone wrote is ever in it. */
import { escapeHtml } from './auth-flows';
import { reportUrlOf } from './reply-emails';

const oneLine = (name: string) => name.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();

/** To a visitor who asked for it. Fixed text, so that nothing anyone wrote, and no internal note, can be in it. */
export function followUpEmail(input: { workspaceName: string; websiteUrl: string | null; unsubscribeUrl: string }) {
  const workspace = oneLine(input.workspaceName);
  const line = `Your conversation with ${workspace} has gone quiet. If you still need help, we would be glad to hear from you.`;
  const back = input.websiteUrl ? `Come back to the chat at ${input.websiteUrl}` : null;
  const why = 'You are getting this because you asked to be emailed about this conversation.';
  const notMe = "Didn't start this chat? Someone may have typed your email address.";
  const reportUrl = reportUrlOf(input.unsubscribeUrl);
  return {
    subject: `Do you still need help from ${workspace}?`,
    text: [line, back, why, `Stop these emails: ${input.unsubscribeUrl}`, `${notMe} Report it and stop these emails: ${reportUrl}`].filter(Boolean).join('\n\n'),
    html: [
      `<p>${escapeHtml(line)}</p>`,
      input.websiteUrl ? `<p><a href="${escapeHtml(input.websiteUrl)}">Come back to the chat</a></p>` : '',
      `<p>${escapeHtml(why)} <a href="${escapeHtml(input.unsubscribeUrl)}">Stop these emails</a></p>`,
      `<p>${escapeHtml(notMe)} <a href="${escapeHtml(reportUrl)}">Report it and stop these emails</a></p>`,
    ].join(''),
  };
}

/** To a workspace's supervisors, when a website's visitors have sent as many messages as one day allows. */
export function websiteLimitEmail(input: { workspaceName: string; websiteName: string; limit: number; until: Date; dashboardUrl: string }) {
  const website = oneLine(input.websiteName);
  const until = `${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).format(input.until)} UTC`;
  const lines = [
    `The chat on ${website}, in ${oneLine(input.workspaceName)}, has received ${input.limit.toLocaleString('en-GB')} messages from visitors in a day, which is the most it takes. It takes no more until ${until}.`,
    'Until then, visitors who write in the chat are asked to try again later. Your team can still reply, nothing sent before is lost, and your other websites and channels are not affected.',
    'If your inbox is full of messages that mean nothing, someone is probably flooding the chat. In the website\'s settings, under Chat, "Check that new visitors are people" makes that harder, if your installation offers it.',
    'If these are real customers, ask whoever runs this OpenChat installation to raise the limit. The chat then works again at once.',
  ];
  return {
    subject: `The chat on ${website} has stopped until ${until}`,
    text: [...lines, input.dashboardUrl].join('\n\n'),
    html: [...lines.map((line) => `<p>${escapeHtml(line)}</p>`), `<p><a href="${escapeHtml(input.dashboardUrl)}">Open the inbox</a></p>`].join(''),
  };
}
