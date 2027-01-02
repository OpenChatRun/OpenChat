/**
 * The invented shop of the demo (ADR-0052). Every person, address and order here is made up: addresses end in `.example`,
 * and phone numbers are from the ranges kept for fiction. Times are minutes before the page was opened.
 */
import type { Conversation } from '@openchat/api-client';

export type Channel = Conversation['channel'];

export interface Line {
  /** `customer`, `ai`, `handover`, a colleague's key, or `note:` and a colleague's key. */
  from: string;
  ago: number;
  text: string;
  /** What a visitor wrote, in English: prepared, because the demo runs no translation model. */
  english?: string;
  file?: { name: string; text: string };
}

export interface Case {
  name: string;
  email?: string;
  phone?: string;
  channel: Channel;
  site: 'shop' | 'wholesale';
  page?: string;
  language?: string;
  status?: Conversation['status'];
  priority?: Conversation['priority'];
  assignee?: string;
  team?: string;
  tags?: string[];
  rating?: 'good' | 'bad';
  /** The automation rule that gave it its team and its first tag. */
  rule?: string;
  notes?: string;
  /** How many of the last messages nobody on the team has read. */
  unread?: number;
  online?: boolean;
  lines: Line[];
  /** What the customer answers, in turn, each time the team replies. */
  answers?: (string | { text: string; english: string })[];
}

export const WORKSPACE = { name: 'Willow & Wick', slug: 'willow-and-wick' };
/** The person looking at the demo. */
export const YOU = 'alex';
export const COLLEAGUES: Record<string, { name: string; role: 'supervisor' | 'agent'; online: boolean; away?: boolean }> = {
  alex: { name: 'Alex Rivera', role: 'supervisor', online: true },
  mara: { name: 'Mara Lindqvist', role: 'agent', online: true },
  theo: { name: 'Theo Brandt', role: 'agent', online: true },
  sana: { name: 'Sana Iqbal', role: 'agent', online: false, away: true },
};
export const TEAMS: Record<string, { name: string; members: string[] }> = {
  orders: { name: 'Orders', members: ['alex', 'mara'] },
  products: { name: 'Product help', members: ['theo', 'sana'] },
  trade: { name: 'Trade customers', members: ['alex', 'theo'] },
};
export const TAGS = ['Delivery', 'Refund', 'Damaged', 'Gift', 'Trade', 'Stock', 'Safety'];
export const SITES = {
  shop: { name: 'Willow & Wick', host: 'willowandwick.example' },
  wholesale: { name: 'Trade shop', host: 'trade.willowandwick.example' },
} as const;

export const SAVED_REPLIES = [
  { title: 'Where is my order?', content: 'Thanks for your message. Orders leave our workshop within two working days, and the tracking link is in your dispatch email. Could you give me the order number, so that I can check yours?' },
  { title: 'Return an item', content: 'You can return anything unused within 30 days. I can send you a label now. Would you like a refund or an exchange?' },
  { title: 'Arrived damaged', content: 'I am sorry it arrived like that. Could you send me a photo? I will send a replacement today, and you do not need to post the broken one back.' },
  { title: 'First burn', content: 'For the first burn, let the whole top melt to the edge, about two to three hours. After that it will burn evenly.' },
];

export const CASES: Case[] = [
  {
    name: 'Nadia Farouk', email: 'nadia@farouk.example', channel: 'web', site: 'shop', page: '/orders/WW-20418', priority: 'high', assignee: 'alex', team: 'orders', tags: ['Delivery'], unread: 1, online: true,
    lines: [
      { from: 'customer', ago: 19, text: 'Hi, my order WW-20418 was meant to arrive yesterday and the tracking has not moved since Monday.' },
      { from: 'alex', ago: 15, text: 'Hi Nadia, sorry about that. I am checking with the courier now.' },
      { from: 'note:mara', ago: 13, text: 'The courier lost a whole van load from Monday. Three other orders are the same. We can send replacements.' },
      { from: 'customer', ago: 4, text: 'Thank you. It is a birthday present for Saturday, so I am getting a bit worried.' },
    ],
    answers: ['Oh, that would be wonderful. Will it still be here by Saturday?', 'Perfect, thank you so much for sorting this out. You have saved the birthday!'],
  },
  {
    name: 'Jonas Weber', phone: '+44 7700 900142', channel: 'whatsapp', site: 'shop', tags: ['Damaged'], team: 'orders', rule: 'Broken parcels go to Orders', unread: 2, online: true,
    lines: [
      { from: 'customer', ago: 9, text: 'Hello, the large amber jar arrived with a crack down the side' },
      { from: 'customer', ago: 8, text: 'Order WW-20397. Can I get a new one?' },
    ],
    answers: ['That was quick, thank you! Should I send the broken one back?', 'Great, I will recycle it then. Thanks again 👍'],
  },
  {
    name: 'Priscilla Okonkwo', email: 'priscilla@harbourhotel.example', channel: 'email', site: 'wholesale', priority: 'normal', assignee: 'theo', team: 'trade', tags: ['Trade'], unread: 1,
    lines: [
      { from: 'customer', ago: 190, text: 'Good morning,\n\nWe run a 40-room hotel and would like to put one of your small candles in each room every month. Do you offer trade prices for a standing order?\n\nKind regards,\nPriscilla Okonkwo\nHarbour Hotel' },
      { from: 'theo', ago: 150, text: 'Good morning Priscilla,\n\nYes, we do. For 40 small candles a month the trade price is 35% below the shop price, with free delivery. Shall I send two or three scents for you to try first?\n\nTheo' },
      { from: 'customer', ago: 31, text: 'Dear Theo,\n\nThat sounds very good. Samples of Linen, Cedar and Sea Salt would be perfect.\n\nPriscilla' },
    ],
    answers: ['Thank you. I will let you know which ones our guests like best.\n\nPriscilla'],
  },
  {
    name: 'Camille Laurent', channel: 'instagram', site: 'shop', language: 'fr', unread: 1, team: 'products',
    lines: [{ from: 'customer', ago: 23, text: 'Bonjour ! Est-ce que la bougie « Figuier » revient bientôt en stock ?', english: 'Hello! Will the “Fig Tree” candle be back in stock soon?' }],
    answers: [{ text: 'Super, merci beaucoup ! 🕯️', english: 'Great, thank you very much!' }],
  },
  {
    name: 'Diego Morales', email: 'diego@morales.example', channel: 'web', site: 'shop', page: '/products/cedar-and-smoke', online: true, unread: 0,
    lines: [
      { from: 'customer', ago: 42, text: 'Is Cedar & Smoke safe to burn around a cat?' },
      { from: 'ai', ago: 42, text: 'Our candles are soy wax with a cotton wick. Cedar & Smoke contains cedarwood oil, and we suggest burning it in an aired room that your cat can leave. Keep the flame out of reach.' },
      { from: 'customer', ago: 40, text: 'She has asthma though. Would you still say that?' },
      { from: 'handover', ago: 40, text: 'I am not sure about that one, so I have asked the team to help you.' },
    ],
    answers: ['That makes sense, I will ask our vet first. Thanks for being honest!'],
    tags: ['Safety'],
  },
  {
    name: 'Ruth Adler', email: 'ruth@adler.example', channel: 'messenger', site: 'shop', assignee: 'mara', team: 'orders', tags: ['Gift'],
    lines: [
      { from: 'customer', ago: 75, text: 'Can you add a handwritten card to an order?' },
      { from: 'mara', ago: 71, text: 'Yes, with pleasure. Write the words in the order note, up to about 40 words, and we write it by hand.' },
      { from: 'customer', ago: 66, text: 'Lovely, I have just ordered. The note is in there.' },
      { from: 'mara', ago: 64, text: 'Found it, Ruth. It goes out this afternoon.' },
    ],
    answers: ['You are a star. Thank you!'],
  },
  {
    name: 'Tom Hale', phone: '+1 202-555-0143', channel: 'telegram', site: 'shop', assignee: 'alex', team: 'products',
    lines: [
      { from: 'customer', ago: 128, text: 'My candle burns a tunnel down the middle. Am I doing something wrong?' },
      { from: 'alex', ago: 121, text: 'It happens when the first burn is short. Wrap foil round the rim, leave a gap in the middle, and burn it for two hours. It should level out.' },
      { from: 'customer', ago: 96, text: 'Trying it tonight' },
    ],
    answers: ['It worked!! Completely flat now.'],
  },
  {
    name: 'Ingrid Solberg', email: 'ingrid@solberg.example', channel: 'web', site: 'shop', page: '/returns', priority: 'high', tags: ['Refund'], team: 'orders', unread: 1,
    lines: [
      { from: 'customer', ago: 57, text: 'I sent a parcel back two weeks ago and I still have no refund.' },
      { from: 'ai', ago: 57, text: 'Refunds are made within five working days of a parcel reaching us, to the card you paid with. I cannot see single orders, so I have asked the team to look at yours.' },
      { from: 'handover', ago: 57, text: 'A person will answer you here.' },
      { from: 'customer', ago: 54, text: 'The return number is R-3391.' },
    ],
    answers: ['Thank you. I can see it in my bank app now.'],
  },
  {
    name: 'Kenji Mori', email: 'kenji@mori.example', channel: 'web', site: 'wholesale', page: '/price-list', assignee: 'theo', team: 'trade', tags: ['Trade', 'Stock'],
    lines: [
      { from: 'customer', ago: 300, text: 'Do you ship pallets to Japan?' },
      { from: 'theo', ago: 292, text: 'We do, from 300 pieces. It takes about five weeks by sea. Here is the current price list.', file: { name: 'trade-price-list.txt', text: 'Willow & Wick trade price list (made up for the demo)\n\nSmall candle  6.50\nLarge jar    14.00\nReed diffuser 11.00\n' } },
      { from: 'customer', ago: 275, text: 'Thank you. I will discuss it with my partner this week.' },
    ],
    answers: ['We would like to start with 300 large jars.'],
  },
  {
    name: 'Amara Diallo', email: 'amara@diallo.example', channel: 'email', site: 'shop', status: 'pending', assignee: 'mara', team: 'orders', tags: ['Refund'],
    lines: [
      { from: 'customer', ago: 1500, text: 'Hello,\n\nI was charged twice for order WW-20288. Could you look into it?\n\nAmara' },
      { from: 'mara', ago: 1460, text: 'Hello Amara,\n\nI am sorry about that. The second payment has been sent back today. Banks take up to three days to show it, so I will keep this open until you see it.\n\nMara' },
    ],
    answers: ['Hello Mara,\n\nIt has arrived. Thank you.\n\nAmara'],
  },
  {
    name: 'Lucas Pereira', phone: '+1 202-555-0178', channel: 'whatsapp', site: 'shop', language: 'pt', status: 'pending', assignee: 'alex', team: 'orders', tags: ['Delivery'],
    lines: [
      { from: 'customer', ago: 610, text: 'Oi! Posso mudar o endereço de entrega do pedido WW-20411?', english: 'Hi! Can I change the delivery address of order WW-20411?' },
      { from: 'alex', ago: 600, text: 'Oi Lucas! Claro. Qual é o novo endereço?' },
    ],
    answers: [{ text: 'Obrigado! Já mandei por e-mail.', english: 'Thank you! I have already sent it by email.' }],
  },
  {
    name: 'Hannah Fischer', email: 'hannah@fischer.example', channel: 'web', site: 'shop', language: 'de', page: '/', status: 'resolved', assignee: 'sana', team: 'products', rating: 'good',
    lines: [
      { from: 'customer', ago: 1710, text: 'Hallo, sind die Gläser wiederverwendbar?', english: 'Hello, can the jars be used again?' },
      { from: 'sana', ago: 1700, text: 'Hallo Hannah, ja! Wachsreste mit heißem Wasser lösen, den Docht entfernen und das Glas spülen.' },
      { from: 'customer', ago: 1694, text: 'Prima, danke!', english: 'Great, thanks!' },
    ],
    answers: [{ text: 'Noch eine Frage: gibt es auch Nachfüllpackungen?', english: 'One more question: are there refills as well?' }],
  },
  {
    name: 'Oliver Grant', email: 'oliver@grant.example', channel: 'web', site: 'shop', page: '/gift-sets', status: 'resolved', assignee: 'mara', team: 'orders', tags: ['Gift'], rating: 'good',
    lines: [
      { from: 'customer', ago: 2950, text: 'Can a gift set go to a different address than mine?' },
      { from: 'ai', ago: 2950, text: 'Yes. At the checkout, choose "Send to someone else" and enter their address. The parcel has no prices in it.' },
      { from: 'customer', ago: 2946, text: 'Exactly what I needed' },
    ],
  },
  {
    name: 'Mei Chen', email: 'mei@chen.example', channel: 'web', site: 'shop', page: '/products/linen', status: 'resolved', assignee: 'theo', team: 'products', tags: ['Stock'], rating: 'bad',
    lines: [
      { from: 'customer', ago: 4300, text: 'When is Linen back?' },
      { from: 'theo', ago: 4150, text: 'In about three weeks, sorry for the wait. Shall I write to you when it is here?' },
      { from: 'customer', ago: 4140, text: 'No, I needed it this week.' },
    ],
  },
  {
    name: 'Samir Patel', email: 'samir@patel.example', channel: 'email', site: 'wholesale', status: 'resolved', assignee: 'theo', team: 'trade', tags: ['Trade'],
    lines: [
      { from: 'customer', ago: 5800, text: 'Hi,\n\nPlease send the invoice for September again.\n\nSamir' },
      { from: 'theo', ago: 5760, text: 'Hi Samir,\n\nIt is on its way to you now.\n\nTheo' },
    ],
  },
  {
    name: 'Elena Petrova', channel: 'instagram', site: 'shop', status: 'resolved', assignee: 'sana', team: 'products',
    lines: [
      { from: 'customer', ago: 900, text: 'Your new autumn photos are gorgeous 😍 which candle is in the second one?' },
      { from: 'sana', ago: 880, text: 'Thank you! That is Fig Leaf, in the large amber jar.' },
    ],
  },
  {
    name: 'Grace Mwangi', email: 'grace@mwangi.example', channel: 'web', site: 'shop', page: '/contact', status: 'resolved', assignee: 'alex', team: 'orders', tags: ['Delivery'], rating: 'good',
    lines: [
      { from: 'customer', ago: 7300, text: 'Do you deliver on Saturdays?' },
      { from: 'alex', ago: 7290, text: 'We do, if you order before noon on Thursday and choose Saturday at the checkout.' },
      { from: 'customer', ago: 7288, text: 'Great, thanks' },
    ],
  },
  {
    name: 'Peter Novak', phone: '+44 7700 900318', channel: 'messenger', site: 'shop', status: 'resolved', assignee: 'mara', team: 'orders', tags: ['Damaged'],
    lines: [
      { from: 'customer', ago: 1290, text: 'The lid was missing from my parcel' },
      { from: 'mara', ago: 1280, text: 'Sorry, Peter. A lid is in the post to you today.' },
      { from: 'customer', ago: 1272, text: 'Thanks!' },
    ],
  },
  {
    name: 'Isla Campbell', email: 'isla@campbell.example', channel: 'web', site: 'shop', page: '/products/reed-diffuser', status: 'archived', assignee: 'sana', team: 'products',
    lines: [
      { from: 'customer', ago: 14500, text: 'How long does a diffuser last?' },
      { from: 'ai', ago: 14500, text: 'About three months. Turn the reeds once a week to keep the scent strong.' },
    ],
  },
  {
    name: 'Victor Lindgren', email: 'victor@lindgren.example', channel: 'email', site: 'wholesale', status: 'archived', assignee: 'theo', team: 'trade', tags: ['Trade'],
    lines: [
      { from: 'customer', ago: 20200, text: 'Hello,\n\nCould we visit the workshop in October?\n\nVictor' },
      { from: 'theo', ago: 20100, text: 'Hello Victor,\n\nYou are very welcome. Any weekday after ten is fine.\n\nTheo' },
    ],
  },
  {
    name: 'Nadia Farouk', email: 'nadia@farouk.example', channel: 'web', site: 'shop', page: '/products/fig-leaf', status: 'resolved', assignee: 'mara', team: 'orders', tags: ['Gift'], rating: 'good',
    lines: [
      { from: 'customer', ago: 11600, text: 'Do you gift wrap?' },
      { from: 'mara', ago: 11590, text: 'We do, in recycled paper. Tick the box in the basket.' },
      { from: 'customer', ago: 11580, text: 'Thank you!' },
    ],
  },
  {
    name: 'Yusuf Demir', email: 'yusuf@demir.example', channel: 'web', site: 'shop', page: '/basket', unread: 1, online: true,
    lines: [{ from: 'customer', ago: 2, text: 'Hi! The code WELCOME10 says it has expired. Is there another one?' }],
    answers: ['It works now, thanks for the quick help!'],
  },
  {
    name: 'Sofia Rossi', phone: '+1 202-555-0119', channel: 'telegram', site: 'shop', language: 'it', unread: 1,
    lines: [{ from: 'customer', ago: 36, text: 'Ciao! Spedite anche in Italia?', english: 'Hi! Do you ship to Italy too?' }],
    answers: [{ text: 'Perfetto, grazie mille!', english: 'Perfect, many thanks!' }],
  },
  {
    name: 'Ben Carter', email: 'ben@carter.example', channel: 'web', site: 'shop', page: '/help/burn-times', assignee: 'sana', team: 'products', tags: ['Safety'],
    lines: [
      { from: 'customer', ago: 210, text: 'Can I leave the large jar burning all evening?' },
      { from: 'sana', ago: 205, text: 'Up to four hours at a time, please, and never on its own. Let it cool for two hours before you light it again.' },
    ],
    answers: ['Good to know. Thanks, Sana.'],
  },
];

/** Someone who writes a little after the demo is opened, so that a new conversation is seen arriving. */
export const NEWCOMER: Case = {
  name: 'Zoe Martin', email: 'zoe@martin.example', channel: 'web', site: 'shop', page: '/products/sea-salt', online: true, unread: 1,
  lines: [{ from: 'customer', ago: 0, text: 'Hello! Do you have Sea Salt in the small size as well?' }],
  answers: ['Brilliant, I will take two. Thank you!'],
};
