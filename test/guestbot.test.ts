import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BookingService, openBookingDatabase, type Booking, type Button } from '../src/bookings.ts';
import { GuestConversation, telegramLink } from '../src/guestbot.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string) => atClock(DAY, hhmm);

function setup(start = at('15:00')) {
  let now = start;
  const sent: { chatId: number; text: string; buttons?: Button[][] }[] = [];
  const service = new BookingService(
    openBookingDatabase(':memory:'),
    { send: (chatId, text, buttons) => sent.push({ chatId, text, buttons }) },
    'test-secret',
    () => now,
  );
  const bot = new GuestConversation(service, 'ExpoBot', () => now);
  const confirmed = (result: { ok: boolean; booking?: Booking }, chatId: number): Booking => {
    assert.ok(result.ok && result.booking);
    const linked = service.linkTelegram(result.booking.accessToken, chatId);
    assert.ok(linked.ok);
    return linked.booking;
  };
  return {
    service,
    bot,
    sent,
    setNow: (ms: number) => (now = ms),
    inbox: (chatId: number) => sent.filter((m) => m.chatId === chatId),
    prebook: (chatId: number, slot: string, pax: number) =>
      confirmed(service.prebook({ slotStart: at(slot), leaderName: `Guest ${chatId}`, pax }), chatId),
    walkin: (chatId: number, pax: number) => confirmed(service.walkin({ leaderName: `Guest ${chatId}`, pax }), chatId),
  };
}

const texts = (replies: { text: string }[]) => replies.map((r) => r.text);

describe('opening the booking link', () => {
  test('builds the deep link a guest taps', () => {
    assert.equal(telegramLink('ExpoBot', 'abc_123-XYZ'), 'https://t.me/ExpoBot?start=abc_123-XYZ');
  });

  test('start without a link shows the welcome message', () => {
    const t = setup();
    assert.match(texts(t.bot.command(1, 'start'))[0] ?? '', /Welcome to ExpoBot/);
  });

  test('start with a booking link confirms the booking and sends the confirmation once', () => {
    const t = setup();
    const result = t.service.prebook({ slotStart: at('17:40'), leaderName: 'Tan', pax: 4 });
    assert.ok(result.ok);
    assert.deepEqual(t.bot.command(1, 'start', result.booking.accessToken), []);
    assert.equal(t.inbox(1).length, 1);
    assert.match(t.inbox(1)[0]?.text ?? '', /#1/);
    assert.equal(t.service.bookingById(result.booking.id)?.status, 'booked');
  });

  test('an unknown or expired link gets a clear answer', () => {
    const t = setup();
    assert.match(texts(t.bot.command(1, 'start', 'nope'))[0] ?? '', /not valid/);
    const result = t.service.prebook({ slotStart: at('17:40'), leaderName: 'Slow', pax: 2 });
    assert.ok(result.ok);
    t.setNow(at('15:11'));
    assert.match(texts(t.bot.command(1, 'start', result.booking.accessToken))[0] ?? '', /expired/);
  });

  test('free text points the guest to the commands', () => {
    const t = setup();
    assert.match(texts(t.bot.text())[0] ?? '', /\/status/);
  });
});

describe('status', () => {
  test('says so when there is nothing booked', () => {
    const t = setup();
    assert.match(texts(t.bot.command(1, 'status'))[0] ?? '', /no bookings/);
  });

  test('lists every booking of the chat, soonest first', () => {
    const t = setup();
    t.prebook(1, '18:00', 3);
    t.prebook(1, '17:40', 2);
    t.prebook(2, '17:40', 1);
    const lines = (texts(t.bot.command(1, 'status'))[0] ?? '').split('\n');
    assert.deepEqual(lines, ['#2  17:40  2 人 pax  等待中 waiting', '#1  18:00  3 人 pax  等待中 waiting']);
  });

  test('shows a pending offer', () => {
    const t = setup(at('16:59'));
    const first = t.walkin(1, 10);
    t.walkin(2, 10);
    t.service.cancel(first.id);
    assert.match(texts(t.bot.command(2, 'status'))[0] ?? '', /earlier slot at 17:00 is on offer/);
  });
});

describe('cancel', () => {
  test('nothing to cancel', () => {
    const t = setup();
    assert.match(texts(t.bot.command(1, 'cancel'))[0] ?? '', /no booking that can be cancelled/);
  });

  test('one booking asks for confirmation, then cancels', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    const [ask] = t.bot.command(1, 'cancel');
    assert.match(ask?.text ?? '', /Cancel #1 at 17:40/);
    assert.deepEqual(ask?.buttons?.[0]?.map((b) => b.data), [`cancel:${booking.id}:yes`, `cancel:${booking.id}:no`]);
    assert.match(texts(t.bot.callback(1, `cancel:${booking.id}:yes`))[0] ?? '', /cancelled/);
    assert.equal(t.service.bookingById(booking.id)?.status, 'cancelled');
  });

  test('declining the confirmation keeps the booking', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    assert.match(texts(t.bot.callback(1, `cancel:${booking.id}:no`))[0] ?? '', /kept/);
    assert.equal(t.service.bookingById(booking.id)?.status, 'booked');
  });

  test('several bookings ask which one first', () => {
    const t = setup();
    const first = t.prebook(1, '17:40', 4);
    const second = t.prebook(1, '18:00', 2);
    const [pick] = t.bot.command(1, 'cancel');
    assert.match(pick?.text ?? '', /Which booking/);
    assert.deepEqual(pick?.buttons?.map((row) => row[0]?.data), [`pick:${first.id}`, `pick:${second.id}`]);
    assert.match(texts(t.bot.callback(1, `pick:${second.id}`))[0] ?? '', /Cancel #2 at 18:00/);
    t.bot.callback(1, `cancel:${second.id}:yes`);
    assert.equal(t.service.bookingById(second.id)?.status, 'cancelled');
    assert.equal(t.service.bookingById(first.id)?.status, 'booked');
  });

  test('a guest cannot touch someone else\'s booking', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    assert.match(texts(t.bot.callback(2, `cancel:${booking.id}:yes`))[0] ?? '', /not yours/);
    assert.match(texts(t.bot.callback(2, `pick:${booking.id}`))[0] ?? '', /not yours/);
    assert.match(texts(t.bot.callback(2, `reconfirm:${booking.id}`))[0] ?? '', /not yours/);
    assert.equal(t.service.bookingById(booking.id)?.status, 'booked');
  });

  test('a booking that has checked in cannot be cancelled', () => {
    const t = setup(at('17:36'));
    const booking = t.walkin(1, 2);
    t.service.checkIn(booking.id, t.service.codeFor(booking.slotStart));
    assert.match(texts(t.bot.command(1, 'cancel'))[0] ?? '', /no booking that can be cancelled/);
    assert.match(texts(t.bot.callback(1, `cancel:${booking.id}:yes`))[0] ?? '', /no longer be cancelled/);
  });
});

describe('buttons on reminders', () => {
  test('the reconfirm message carries a Yes button that keeps the booking', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    t.setNow(at('16:40'));
    t.service.tick();
    const message = t.inbox(1).at(-1);
    assert.match(message?.text ?? '', /#1, your slot is at 17:40/);
    assert.deepEqual(message?.buttons?.flat().map((b) => b.data), [`reconfirm:${booking.id}`, `cancel:${booking.id}`]);

    assert.deepEqual(t.bot.callback(1, `reconfirm:${booking.id}`), []);
    assert.match(t.inbox(1).at(-1)?.text ?? '', /#1 is kept for 17:40/);
    assert.match(texts(t.bot.callback(1, `reconfirm:${booking.id}`))[0] ?? '', /already answered/);
    t.setNow(at('16:50'));
    t.service.tick();
    assert.equal(t.service.bookingById(booking.id)?.status, 'booked');
  });

  test('the Cancel button on the reconfirm message cancels at once', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    t.setNow(at('16:40'));
    t.service.tick();
    t.bot.callback(1, `cancel:${booking.id}`);
    assert.equal(t.service.bookingById(booking.id)?.status, 'cancelled');
  });
});

describe('offers through the bot', () => {
  function queue() {
    const t = setup(at('16:59'));
    const first = t.walkin(1, 10);
    const second = t.walkin(2, 10);
    const third = t.walkin(3, 10);
    t.service.cancel(first.id);
    return { t, second, third };
  }

  test('the offer message has Move and Stay buttons, and Move takes the earlier slot', () => {
    const { t, second } = queue();
    const message = t.inbox(2).at(-1);
    assert.match(message?.text ?? '', /earlier slot at 17:00/);
    const [yes, no] = message?.buttons?.flat() ?? [];
    assert.match(yes?.data ?? '', /^offer:\d+:yes$/);
    assert.match(no?.data ?? '', /^offer:\d+:no$/);

    assert.deepEqual(t.bot.callback(2, yes?.data ?? ''), []);
    assert.equal(t.service.bookingById(second.id)?.slotStart, at('17:00'));
    assert.match(t.inbox(2).at(-1)?.text ?? '', /now in the 17:00 slot/);
    assert.match(t.inbox(3).at(-1)?.text ?? '', /earlier slot at 17:20/);
  });

  test('Stay passes the offer to the next group', () => {
    const { t, second } = queue();
    const no = t.inbox(2).at(-1)?.buttons?.flat()[1];
    assert.match(texts(t.bot.callback(2, no?.data ?? ''))[0] ?? '', /keep your current slot/);
    assert.equal(t.service.bookingById(second.id)?.slotStart, at('17:20'));
    assert.match(t.inbox(3).at(-1)?.text ?? '', /earlier slot at 17:00/);
  });

  test('an answer after the offer ended, or from the wrong chat, is refused politely', () => {
    const { t } = queue();
    const yes = t.inbox(2).at(-1)?.buttons?.flat()[0];
    assert.match(texts(t.bot.callback(3, yes?.data ?? ''))[0] ?? '', /offer has ended/);
    t.setNow(at('17:05'));
    assert.match(texts(t.bot.callback(2, yes?.data ?? ''))[0] ?? '', /offer has ended/);
  });
});

describe('a blocked account', () => {
  test('opening a booking link says the account cannot book', () => {
    const t = setup();
    const first = t.prebook(1, '17:40', 1);
    t.service.blockAccount(first.id);
    const made = t.service.prebook({ slotStart: at('18:00'), leaderName: 'Again', pax: 1 });
    assert.ok(made.ok);
    const replies = texts(t.bot.command(1, 'start', made.booking.accessToken));
    assert.equal(replies.length, 1);
    assert.match(replies[0] ?? '', /can no longer make bookings/);
    assert.match(replies[0] ?? '', /无法预约/);
  });
});

describe('status links', () => {
  test('lists the booking page link under each booking', () => {
    let now = at('15:00');
    const service = new BookingService(openBookingDatabase(':memory:'), { send: () => {} }, 'test-secret', () => now, 'https://expo.example');
    const bot = new GuestConversation(service, 'ExpoBot', () => now);
    const made = service.prebook({ slotStart: at('17:40'), leaderName: 'Mei', pax: 2 });
    assert.ok(made.ok);
    service.linkTelegram(made.booking.accessToken, 1);
    const lines = (texts(bot.command(1, 'status'))[0] ?? '').split('\n');
    assert.equal(lines[1], `https://expo.example/b/${made.booking.accessToken}`);
    now += 1;
  });
});
