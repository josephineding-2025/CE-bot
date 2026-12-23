import { Bot, InlineKeyboard } from 'grammy';
import { BookingError, type Booking, type BookingService, type Button, type Notifier } from './bookings.ts';
import { bookingText, guestText as g, slotLabel } from './strings.ts';

export interface Reply {
  text: string;
  buttons?: Button[][];
}

export type Command = 'start' | 'status' | 'cancel';

/** The link a guest taps after booking. It opens the bot and confirms the booking. */
export function telegramLink(botName: string, accessToken: string): string {
  return `https://t.me/${botName}?start=${accessToken}`;
}

/**
 * The guest side of the bot. Booking itself happens on the web pages. The bot confirms a booking when the guest
 * opens their link, lists and cancels bookings, and answers the buttons on reconfirm and offer messages.
 * One chat can hold several bookings, so every action names the booking it applies to.
 */
export class GuestConversation {
  private service: BookingService;
  private botName: string;
  private clock: () => number;

  constructor(service: BookingService, botName: string, clock: () => number = Date.now) {
    this.service = service;
    this.botName = botName;
    this.clock = clock;
  }

  command(chatId: number, command: Command, payload = ''): Reply[] {
    switch (command) {
      case 'start':
        return payload ? this.link(chatId, payload.trim()) : [{ text: g.welcome(this.botName) }];
      case 'status':
        return [this.status(chatId)];
      case 'cancel':
        return [this.askCancel(chatId)];
    }
  }

  text(): Reply[] {
    return [{ text: g.useCommands }];
  }

  callback(chatId: number, data: string): Reply[] {
    const [kind, id, answer] = data.split(':');
    const number = Number(id);
    if (!Number.isInteger(number)) return [{ text: g.useCommands }];
    switch (kind) {
      case 'reconfirm':
        return this.reconfirm(chatId, number);
      case 'pick':
        return this.confirmCancel(chatId, number);
      case 'cancel':
        return answer === 'no' ? [{ text: g.keptBooking }] : this.cancel(chatId, number);
      case 'offer':
        return this.answerOffer(chatId, number, answer === 'yes');
      default:
        return [{ text: g.useCommands }];
    }
  }

  private link(chatId: number, token: string): Reply[] {
    const result = this.service.linkTelegram(token, chatId);
    // On success the service sends the confirmation itself, so there is nothing more to say here.
    if (result.ok) return [];
    if (result.reason === 'blocked') return [{ text: bookingText.blocked }];
    return [{ text: result.reason === 'expired' ? g.linkExpired : g.linkUnknown }];
  }

  private mine(chatId: number, bookingId: number): Booking | null {
    const booking = this.service.bookingById(bookingId);
    return booking && booking.chatId === chatId ? booking : null;
  }

  private status(chatId: number): Reply {
    const now = this.clock();
    const bookings = this.service.activeBookingsForChat(chatId, now);
    if (bookings.length === 0) return { text: g.noBookings };
    const lines = bookings.flatMap((b) => {
      const link = this.service.bookingLink(b);
      return [g.statusLine(b.number ?? 0, slotLabel(b.slotStart, now), b.pax, b.status === 'checked_in'), ...(link ? [link] : [])];
    });
    const offer = this.service.openOfferFor(chatId);
    if (offer) lines.push('', g.statusOffer(slotLabel(offer.slotStart, now)));
    return { text: lines.join('\n') };
  }

  private cancellable(chatId: number): Booking[] {
    return this.service.activeBookingsForChat(chatId, this.clock()).filter((b) => b.status === 'booked');
  }

  private askCancel(chatId: number): Reply {
    const options = this.cancellable(chatId);
    const now = this.clock();
    const [only] = options;
    if (!only) return { text: g.nothingToCancel };
    if (options.length === 1) return this.confirmReply(only, now);
    return {
      text: g.pickToCancel,
      buttons: options.map((b) => [{ text: g.pickLabel(b.number ?? 0, slotLabel(b.slotStart, now), b.pax), data: `pick:${b.id}` }]),
    };
  }

  private confirmReply(booking: Booking, now: number): Reply {
    return {
      text: g.confirmCancel(booking.number ?? 0, slotLabel(booking.slotStart, now)),
      buttons: [[{ text: g.confirmCancelYes, data: `cancel:${booking.id}:yes` }, { text: g.confirmCancelNo, data: `cancel:${booking.id}:no` }]],
    };
  }

  private confirmCancel(chatId: number, bookingId: number): Reply[] {
    const booking = this.mine(chatId, bookingId);
    if (!booking) return [{ text: g.notYours }];
    if (booking.status !== 'booked') return [{ text: g.cannotCancel }];
    return [this.confirmReply(booking, this.clock())];
  }

  private cancel(chatId: number, bookingId: number): Reply[] {
    if (!this.mine(chatId, bookingId)) return [{ text: g.notYours }];
    try {
      this.service.cancel(bookingId, 'guest');
      return [{ text: g.cancelledReply }];
    } catch (error) {
      if (error instanceof BookingError) return [{ text: g.cannotCancel }];
      throw error;
    }
  }

  private reconfirm(chatId: number, bookingId: number): Reply[] {
    if (!this.mine(chatId, bookingId)) return [{ text: g.notYours }];
    // On success the service sends the thank-you itself.
    return this.service.reconfirm(bookingId) ? [] : [{ text: g.alreadyAnswered }];
  }

  private answerOffer(chatId: number, offerId: number, accept: boolean): Reply[] {
    const offer = this.service.openOfferFor(chatId);
    if (!offer || offer.id !== offerId) return [{ text: g.offerGone }];
    if (!accept) {
      this.service.declineOffer(offerId);
      return [{ text: g.offerDeclined }];
    }
    const result = this.service.acceptOffer(offerId);
    if (result.ok) return [];
    return [{ text: result.reason === 'full' ? g.offerTaken : g.offerGone }];
  }
}

function keyboard(buttons: Button[][] | undefined): InlineKeyboard | undefined {
  if (!buttons) return undefined;
  return InlineKeyboard.from(buttons.map((row) => row.map((b) => (b.url ? InlineKeyboard.url(b.text, b.url) : InlineKeyboard.text(b.text, b.data ?? '')))));
}

/** Sends messages one at a time, with a short pause, so Telegram's rate limits are never hit. */
export function telegramNotifier(bot: Bot): Notifier {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    send(chatId, text, buttons) {
      const markup = keyboard(buttons);
      chain = chain
        .then(() => bot.api.sendMessage(chatId, text, markup ? { reply_markup: markup, link_preview_options: { is_disabled: true } } : { link_preview_options: { is_disabled: true } }))
        .then(() => new Promise((resolve) => setTimeout(resolve, 40)))
        .catch((error: unknown) => console.error(`Telegram send to ${chatId} failed:`, error));
    },
  };
}

export async function startGuestBot(bot: Bot, conversation: GuestConversation): Promise<void> {
  const chats = bot.chatType('private');
  const reply = async (chatId: number, replies: Reply[]) => {
    for (const r of replies) {
      const markup = keyboard(r.buttons);
      await bot.api.sendMessage(chatId, r.text, markup ? { reply_markup: markup, link_preview_options: { is_disabled: true } } : { link_preview_options: { is_disabled: true } });
    }
  };
  chats.command('start', (ctx) => reply(ctx.chat.id, conversation.command(ctx.chat.id, 'start', ctx.match)));
  for (const command of ['status', 'cancel'] as const) {
    chats.command(command, (ctx) => reply(ctx.chat.id, conversation.command(ctx.chat.id, command)));
  }
  chats.on('message:text', (ctx) => reply(ctx.chat.id, conversation.text()));
  chats.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup().catch(() => {});
    await reply(ctx.chat.id, conversation.callback(ctx.chat.id, ctx.callbackQuery.data));
  });
  bot.catch((error) => console.error('Bot error:', error.error));
  await bot.api.setMyCommands([
    { command: 'status', description: g.commandStatus },
    { command: 'cancel', description: g.commandCancel },
  ]);
  bot.start({ drop_pending_updates: false }).catch((error: unknown) => {
    const conflict = error instanceof Error && error.message.includes('409');
    console.error(conflict ? 'Another copy of this app is already running with the same bot token. Stopping this one.' : 'Bot stopped:', conflict ? '' : error);
    process.exit(1);
  });
}
