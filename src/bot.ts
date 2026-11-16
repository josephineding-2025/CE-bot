import { Bot, InlineKeyboard } from 'grammy';
import { acceptsCode, MAX_BOT_PAX, type RegistrationStatus, type Settings } from './domain.ts';
import type { Notifier, QueueService } from './queue.ts';
import { t } from './strings.ts';

export interface Reply {
  text: string;
  buttons?: { text: string; data: string }[][];
}

type Draft =
  | { step: 'code' }
  | { step: 'name' }
  | { step: 'pax'; leaderName: string }
  | { step: 'phone'; leaderName: string; pax: number };

const MAX_CODE_ATTEMPTS = 5;
const LOCKOUT_MS = 60_000;

export type Command = 'start' | 'register' | 'status' | 'cancel';

function closedText(registration: Exclude<RegistrationStatus, { kind: 'open' }>, settings: Settings): string {
  switch (registration.reason) {
    case 'full':
      return t.closedFull;
    case 'manual':
      return t.closedManual;
    case 'before_hours':
    case 'after_hours':
      return t.closedHours(settings.openTime, settings.closeTime);
  }
}

export class Conversation {
  private drafts = new Map<number, Draft>();
  private failures = new Map<number, { count: number; lockedUntil: number }>();

  private service: QueueService;
  private codeSecret: string;
  private botName: string;
  private clock: () => number;

  constructor(service: QueueService, codeSecret: string, botName: string, clock: () => number = Date.now) {
    this.service = service;
    this.codeSecret = codeSecret;
    this.botName = botName;
    this.clock = clock;
  }

  command(chatId: number, command: Command): Reply[] {
    switch (command) {
      case 'start':
        this.drafts.delete(chatId);
        return [{ text: t.welcome(this.botName) }];
      case 'register':
        return this.beginRegistration(chatId);
      case 'status':
        return [this.status(chatId)];
      case 'cancel':
        if (this.drafts.delete(chatId)) return [{ text: t.draftAborted }];
        return [this.confirmCancel(chatId)];
    }
  }

  text(chatId: number, text: string): Reply[] {
    const draft = this.drafts.get(chatId);
    if (!draft) return [{ text: t.useCommands }];
    const input = text.trim();
    switch (draft.step) {
      case 'code':
        return this.checkCode(chatId, input);
      case 'name':
        if (input.length < 1 || input.length > 50) return [{ text: t.badName }];
        this.drafts.set(chatId, { step: 'pax', leaderName: input });
        return [paxQuestion()];
      case 'pax':
        return this.takePax(chatId, draft.leaderName, input);
      case 'phone': {
        const phone = input.replace(/[\s-]/g, '');
        if (!/^\+?\d{7,15}$/.test(phone)) return [{ text: t.badPhone, buttons: [[{ text: t.skip, data: 'phone:skip' }]] }];
        return this.submit(chatId, draft.leaderName, draft.pax, phone);
      }
    }
  }

  callback(chatId: number, data: string): Reply[] {
    const draft = this.drafts.get(chatId);
    if (data.startsWith('pax:') && draft?.step === 'pax') return this.takePax(chatId, draft.leaderName, data.slice(4));
    if (data === 'phone:skip' && draft?.step === 'phone') return this.submit(chatId, draft.leaderName, draft.pax, null);
    if (data === 'cancel:yes') {
      return [{ text: this.service.cancelByChat(chatId) ? t.cancelled : t.nothingToCancel }];
    }
    if (data === 'cancel:no') return [{ text: t.keptPlace }];
    return [{ text: t.useCommands }];
  }

  private beginRegistration(chatId: number): Reply[] {
    const existing = this.service.activeGroupForChat(chatId);
    if (existing) return [{ text: t.alreadyQueued(existing.number) }];
    const registration = this.service.registration();
    if (registration.kind === 'closed') return [{ text: closedText(registration, this.service.settings()) }];
    const lock = this.failures.get(chatId);
    const now = this.clock();
    if (lock && lock.lockedUntil > now) return [{ text: t.lockedOut(Math.ceil((lock.lockedUntil - now) / 1000)) }];
    this.drafts.set(chatId, { step: 'code' });
    return [{ text: t.askCode }];
  }

  private checkCode(chatId: number, input: string): Reply[] {
    const now = this.clock();
    const registration = this.service.registration();
    if (registration.kind === 'closed') {
      this.drafts.delete(chatId);
      return [{ text: closedText(registration, this.service.settings()) }];
    }
    if (acceptsCode(this.codeSecret, input, now)) {
      this.failures.delete(chatId);
      this.drafts.set(chatId, { step: 'name' });
      return [{ text: t.askName }];
    }
    const previous = this.failures.get(chatId);
    const count = (previous?.count ?? 0) + 1;
    if (count >= MAX_CODE_ATTEMPTS) {
      this.failures.set(chatId, { count: 0, lockedUntil: now + LOCKOUT_MS });
      this.drafts.delete(chatId);
      return [{ text: t.lockedOut(LOCKOUT_MS / 1000) }];
    }
    this.failures.set(chatId, { count, lockedUntil: 0 });
    return [{ text: t.wrongCode(MAX_CODE_ATTEMPTS - count) }];
  }

  private takePax(chatId: number, leaderName: string, input: string): Reply[] {
    const pax = Number(input);
    if (!Number.isInteger(pax) || pax < 1 || pax > MAX_BOT_PAX) return [{ text: t.badPax(MAX_BOT_PAX) }, paxQuestion()];
    this.drafts.set(chatId, { step: 'phone', leaderName, pax });
    return [{ text: t.askPhone, buttons: [[{ text: t.skip, data: 'phone:skip' }]] }];
  }

  private submit(chatId: number, leaderName: string, pax: number, phone: string | null): Reply[] {
    this.drafts.delete(chatId);
    const result = this.service.register({ chatId, leaderName, pax, phone });
    if (result.ok) return [{ text: t.registered(result.group.number, result.ahead, result.eta, this.clock()) }];
    switch (result.reason) {
      case 'duplicate':
        return [{ text: t.alreadyQueued(result.number) }];
      case 'filled':
        return [{ text: t.justFilled }];
      case 'closed':
        if (result.registration.kind === 'open') return [{ text: t.closedManual }];
        if (result.registration.reason === 'full') return [{ text: t.justFilled }];
        return [{ text: closedText(result.registration, this.service.settings()) }];
    }
  }

  private status(chatId: number): Reply {
    const group = this.service.activeGroupForChat(chatId);
    if (!group) return { text: t.notInQueue };
    if (group.status === 'called') return { text: t.statusCalled(group.number) };
    if (group.status === 'touring') return { text: t.statusTouring(group.number) };
    const { ahead, eta } = this.service.positionOf(group);
    return { text: t.status(group.number, ahead, eta, this.clock()) };
  }

  private confirmCancel(chatId: number): Reply {
    const group = this.service.activeGroupForChat(chatId);
    if (!group || group.status === 'touring') return { text: t.nothingToCancel };
    return {
      text: t.confirmCancel(group.number),
      buttons: [[{ text: t.confirmCancelYes, data: 'cancel:yes' }, { text: t.confirmCancelNo, data: 'cancel:no' }]],
    };
  }
}

function paxQuestion(): Reply {
  const numbers = Array.from({ length: MAX_BOT_PAX }, (_, i) => ({ text: String(i + 1), data: `pax:${i + 1}` }));
  return { text: t.askPax, buttons: [numbers.slice(0, 5), numbers.slice(5)] };
}

function keyboard(reply: Reply): InlineKeyboard | undefined {
  if (!reply.buttons) return undefined;
  return InlineKeyboard.from(reply.buttons.map((row) => row.map((b) => InlineKeyboard.text(b.text, b.data))));
}

export function createBot(token: string): Bot {
  return new Bot(token);
}

export function telegramNotifier(bot: Bot): Notifier {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    send(chatId, text) {
      chain = chain
        .then(() => bot.api.sendMessage(chatId, text))
        .then(() => new Promise((resolve) => setTimeout(resolve, 40)))
        .catch((error: unknown) => console.error(`Telegram send to ${chatId} failed:`, error));
    },
  };
}

export async function startBot(bot: Bot, conversation: Conversation): Promise<void> {
  const chats = bot.chatType('private');
  const reply = async (chatId: number, replies: Reply[]) => {
    for (const r of replies) {
      const markup = keyboard(r);
      await bot.api.sendMessage(chatId, r.text, markup ? { reply_markup: markup } : {});
    }
  };
  for (const command of ['start', 'register', 'status', 'cancel'] as const) {
    chats.command(command, (ctx) => reply(ctx.chat.id, conversation.command(ctx.chat.id, command)));
  }
  chats.on('message:text', (ctx) => reply(ctx.chat.id, conversation.text(ctx.chat.id, ctx.message.text)));
  chats.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup().catch(() => {});
    await reply(ctx.chat.id, conversation.callback(ctx.chat.id, ctx.callbackQuery.data));
  });
  bot.catch((error) => console.error('Bot error:', error.error));
  await bot.api.setMyCommands([
    { command: 'register', description: 'Join the tour queue (at the counter)' },
    { command: 'status', description: 'See your place in the queue' },
    { command: 'cancel', description: 'Leave the queue' },
  ]);
  bot.start({ drop_pending_updates: false }).catch((error: unknown) => {
    const conflict = error instanceof Error && error.message.includes('409');
    console.error(conflict ? 'Another copy of this app is already running with the same bot token. Stopping this one.' : 'Bot stopped:', conflict ? '' : error);
    process.exit(1);
  });
}
