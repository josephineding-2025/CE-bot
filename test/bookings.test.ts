import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BookingError, BookingService, openBookingDatabase, type Booking } from '../src/bookings.ts';
import {
  checkInCode,
  DEFAULT_SLOT_SETTINGS as S,
  maxWalkinPax,
  openCapacity,
  prebookLeft,
  slotPhase,
  slotStarts,
  walkinSlotFor,
  type SlotUse,
} from '../src/slots.ts';
import { bookingText as bt, guestText as g } from '../src/strings.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string, day = DAY) => atClock(day, hhmm);
const SECRET = 'test-secret';

function setup(start = at('15:00')) {
  let now = start;
  const sent: { chatId: number; text: string }[] = [];
  const db = openBookingDatabase(':memory:');
  const notifier = { send: (chatId: number, text: string) => sent.push({ chatId, text }) };
  const service = new BookingService(db, notifier, SECRET, () => now);

  const confirmed = (result: { ok: boolean; booking?: Booking }, chatId: number): Booking => {
    assert.ok(result.ok && result.booking, `booking failed: ${JSON.stringify(result)}`);
    const linked = service.linkTelegram(result.booking.accessToken, chatId);
    assert.ok(linked.ok, `link failed: ${JSON.stringify(linked)}`);
    return linked.booking;
  };
  return {
    db,
    service,
    sent,
    setNow: (ms: number) => (now = ms),
    inbox: (chatId: number) => sent.filter((m) => m.chatId === chatId).map((m) => m.text),
    prebook: (chatId: number, slot: string, pax: number) =>
      confirmed(service.prebook({ slotStart: at(slot), leaderName: `Guest ${chatId}`, pax }), chatId),
    walkin: (chatId: number, pax: number) => confirmed(service.walkin({ leaderName: `Guest ${chatId}`, pax }), chatId),
    slot: (hhmm: string) => {
      const view = service.slots(DAY).find((s) => s.startsAt === at(hhmm));
      assert.ok(view);
      return view;
    },
  };
}

describe('slot rules', () => {
  const none = { prebook: 0, other: 0 };

  test('a day from 15:00 to 22:00 has 21 slots, the last ending at 22:00', () => {
    const starts = slotStarts(DAY, S);
    assert.equal(starts.length, 21);
    assert.equal(starts[0], at('15:00'));
    assert.equal(starts.at(-1), at('21:40'));
  });

  test('before the cutoff walk-ins only see the walk-in pool, after it they also see unsold pre-book seats', () => {
    const start = at('17:40');
    assert.equal(openCapacity(none, start, at('16:19'), S), 6);
    assert.equal(openCapacity(none, start, at('16:20'), S), 15);
    assert.equal(openCapacity({ prebook: 9, other: 0 }, start, at('16:20'), S), 6);
    assert.equal(openCapacity({ prebook: 3, other: 2 }, start, at('16:20'), S), 10);
  });

  test('pre-book seats stop selling at the cutoff', () => {
    assert.equal(prebookLeft({ prebook: 3, other: 0 }, at('17:40'), at('16:19'), S), 6);
    assert.equal(prebookLeft({ prebook: 3, other: 0 }, at('17:40'), at('16:20'), S), 0);
  });

  test('a walk-in takes the closest slot that holds the whole group, even past a partly filled one', () => {
    const slots: SlotUse[] = [
      { startsAt: at('17:00'), use: { prebook: 0, other: 10 } },
      { startsAt: at('17:20'), use: none },
    ];
    const now = at('16:59');
    assert.equal(walkinSlotFor(slots, 6, now, S), at('17:20'));
    assert.equal(walkinSlotFor(slots, 5, now, S), at('17:00'));
    assert.equal(maxWalkinPax(slots, now, S), 10);
  });

  test('a slot that has begun, or that reception started early, is no longer eligible', () => {
    const slots: SlotUse[] = [{ startsAt: at('17:00'), use: none }, { startsAt: at('17:20'), use: none }];
    assert.equal(walkinSlotFor(slots, 1, at('16:59'), S), at('17:00'));
    assert.equal(walkinSlotFor(slots, 1, at('17:00'), S), at('17:20'));
    assert.equal(walkinSlotFor(slots, 1, at('17:04'), S), at('17:20'));
    const started: SlotUse[] = [{ ...slots[0]!, started: true }, slots[1]!];
    assert.equal(walkinSlotFor(started, 1, at('16:50'), S), at('17:20'));
    assert.equal(maxWalkinPax([{ ...slots[0]!, started: true }], at('16:50'), S), 0);
  });

  test('slot phases follow the check-in window', () => {
    const start = at('17:40');
    assert.equal(slotPhase(start, at('17:34'), S), 'upcoming');
    assert.equal(slotPhase(start, at('17:35'), S), 'check_in');
    assert.equal(slotPhase(start, at('17:45'), S), 'running');
    assert.equal(slotPhase(start, at('18:00'), S), 'done');
  });

  test('the check-in code is four digits, stable, and different for each slot', () => {
    const code = checkInCode(SECRET, at('17:40'));
    assert.match(code, /^\d{4}$/);
    assert.equal(code, checkInCode(SECRET, at('17:40')));
    const codes = new Set(slotStarts(DAY, S).map((start) => checkInCode(SECRET, start)));
    assert.ok(codes.size > 15);
    assert.notEqual(code, checkInCode('other-secret', at('17:40')));
  });
});

describe('pre-booking', () => {
  test('pax is limited by the seats left and the page shows them', () => {
    const t = setup();
    t.prebook(1, '17:40', 3);
    const option = t.service.prebookOptions(DAY).find((o) => o.startsAt === at('17:40'));
    assert.deepEqual(option, { startsAt: at('17:40'), left: 6, maxPax: 6, closed: null });
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Big', pax: 7 }), { ok: false, reason: 'pax', max: 6 });
    assert.equal(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Fits', pax: 6 }).ok, true);
  });

  test('no group is bigger than 9 and a full slot cannot be booked', () => {
    const t = setup();
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Big', pax: 10 }), { ok: false, reason: 'pax', max: 9 });
    t.prebook(1, '17:40', 9);
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Late', pax: 1 }), { ok: false, reason: 'full' });
  });

  test('booking stops at 80 minutes before the slot', () => {
    const t = setup(at('16:19'));
    assert.equal(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Just in time', pax: 2 }).ok, true);
    t.setNow(at('16:20'));
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Too late', pax: 2 }), { ok: false, reason: 'cutoff' });
  });

  test('rejects bad slots, names and phone numbers', () => {
    const t = setup();
    assert.deepEqual(t.service.prebook({ slotStart: at('17:41'), leaderName: 'A', pax: 1 }), { ok: false, reason: 'no_such_slot' });
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: '  ', pax: 1 }), { ok: false, reason: 'name' });
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'A', pax: 1, phone: 'abc' }), { ok: false, reason: 'phone' });
    t.service.setRegistrationOpen('prebook', false);
    assert.deepEqual(t.service.prebook({ slotStart: at('17:40'), leaderName: 'A', pax: 1 }), { ok: false, reason: 'closed' });
  });

  test('an unlinked booking holds its seats for ten minutes, then they come back', () => {
    const t = setup();
    assert.equal(t.service.prebook({ slotStart: at('17:40'), leaderName: 'Pending', pax: 4 }).ok, true);
    assert.equal(t.service.prebookOptions(DAY).find((o) => o.startsAt === at('17:40'))?.left, 5);
    t.setNow(at('15:11'));
    t.service.tick();
    assert.equal(t.service.prebookOptions(DAY).find((o) => o.startsAt === at('17:40'))?.left, 9);
  });

  test('linking Telegram confirms the booking, gives it a number and sends the confirmation', () => {
    const t = setup();
    const booking = t.prebook(7, '17:40', 4);
    assert.equal(booking.status, 'booked');
    assert.equal(booking.number, 1);
    assert.match(t.inbox(7)[0] ?? '', /#1/);
    assert.equal(t.prebook(8, '18:00', 2).number, 2);
  });

  test('one account can hold several bookings, and each message names its number', () => {
    const t = setup();
    const first = t.prebook(1, '17:40', 2);
    const second = t.prebook(1, '18:00', 3);
    t.service.prebook({ slotStart: at('18:20'), leaderName: 'Same day, same chat', pax: 1 });
    assert.deepEqual([first.number, second.number], [1, 2]);
    assert.deepEqual(t.service.activeBookingsForChat(1).map((b) => b.number), [1, 2]);
    t.setNow(at('16:40'));
    t.service.tick();
    assert.ok(t.inbox(1).some((m) => m.startsWith('#1,') && m.includes('your slot is at 17:40')));
    assert.equal(t.inbox(1).some((m) => m.startsWith('#2')), false);
    t.setNow(at('17:00'));
    t.service.tick();
    assert.ok(t.inbox(1).some((m) => m.startsWith('#2,') && m.includes('your slot is at 18:00')));
  });

  test('an unknown or expired link is refused', () => {
    const t = setup();
    assert.deepEqual(t.service.linkTelegram('nope', 1), { ok: false, reason: 'unknown' });
    const result = t.service.prebook({ slotStart: at('17:40'), leaderName: 'Slow', pax: 2 });
    assert.ok(result.ok);
    t.setNow(at('15:11'));
    assert.deepEqual(t.service.linkTelegram(result.booking.accessToken, 1), { ok: false, reason: 'expired' });
  });
});

describe('walk-in booking', () => {
  test('a group goes to the first slot that holds it, so a small group can pass a big one', () => {
    const t = setup(at('16:59'));
    assert.equal(t.walkin(1, 10).slotStart, at('17:00'));
    assert.equal(t.walkin(2, 6).slotStart, at('17:20'));
    assert.equal(t.walkin(3, 5).slotStart, at('17:00'));
  });

  test('unsold pre-book seats are open to walk-ins after the cutoff, so a group of 10 fits', () => {
    const t = setup(at('17:00'));
    assert.equal(t.service.walkinOptions().maxPax, 10);
    assert.deepEqual(t.service.walkin({ leaderName: 'Eleven', pax: 11 }), { ok: false, reason: 'pax', max: 10 });
  });

  test('when pre-booking is full a walk-in can take at most the 6 walk-in seats', () => {
    const t = setup();
    t.service.updateSettings({ openTime: '17:20', closeTime: '18:00' });
    t.prebook(1, '17:40', 3);
    t.prebook(2, '17:40', 3);
    t.prebook(3, '17:40', 3);
    t.setNow(at('17:21'));
    // The 17:20 slot has begun, so the walk-in pool of the 17:40 slot is all that is left.
    assert.equal(t.service.walkinOptions().maxPax, 6);
    assert.deepEqual(t.service.walkin({ leaderName: 'Seven', pax: 7 }), { ok: false, reason: 'pax', max: 6 });
    assert.equal(t.walkin(4, 6).slotStart, at('17:40'));
    assert.deepEqual(t.service.walkinRegistration(), { kind: 'closed', reason: 'full' });
  });

  test('the walk-in page is closed before opening, after the last slot, and by hand', () => {
    const t = setup(at('14:30'));
    assert.deepEqual(t.service.walkinRegistration(), { kind: 'closed', reason: 'before_hours' });
    t.setNow(at('21:46'));
    assert.deepEqual(t.service.walkinRegistration(), { kind: 'closed', reason: 'after_hours' });
    t.setNow(at('17:00'));
    assert.deepEqual(t.service.walkinRegistration(), { kind: 'open' });
    t.service.setRegistrationOpen('walkin', false);
    assert.deepEqual(t.service.walkinRegistration(), { kind: 'closed', reason: 'manual' });
    assert.deepEqual(t.service.walkin({ leaderName: 'A', pax: 1 }), { ok: false, reason: 'closed' });
  });
});

describe('reminders and check-in', () => {
  test('a pre-booked guest gets the reconfirm, the reminder and the check-in message once each', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    t.setNow(at('16:39'));
    t.service.tick();
    assert.equal(t.inbox(1).length, 1);
    t.setNow(at('16:40'));
    t.service.tick();
    t.service.tick();
    assert.equal(t.inbox(1).length, 2);
    assert.match(t.inbox(1)[1] ?? '', /reconfirm/i);
    assert.equal(t.service.reconfirm(booking.id), true);
    t.setNow(at('17:30'));
    t.service.tick();
    t.service.tick();
    assert.match(t.inbox(1).at(-1) ?? '', /in about 10 minutes/);
    t.setNow(at('17:35'));
    t.service.tick();
    t.service.tick();
    assert.match(t.inbox(1).at(-1) ?? '', /check-in/);
    assert.equal(t.inbox(1).length, 5);
  });

  test('an unanswered reconfirm releases the booking after ten minutes', () => {
    const t = setup();
    const booking = t.prebook(1, '17:40', 4);
    t.setNow(at('16:40'));
    t.service.tick();
    t.setNow(at('16:49'));
    t.service.tick();
    assert.equal(t.service.bookings(DAY)[0]?.status, 'booked');
    t.setNow(at('16:50'));
    t.service.tick();
    assert.equal(t.service.bookings(DAY)[0]?.status, 'released');
    assert.match(t.inbox(1).at(-1) ?? '', /released/);
    assert.equal(t.slot('17:40').bookedPax, 0);
    assert.equal(t.service.reconfirm(booking.id), false);
  });

  test('a booking made inside the window skips the earlier reminder', () => {
    const t = setup(at('17:36'));
    const booking = t.walkin(1, 2);
    assert.equal(booking.slotStart, at('17:40'));
    t.service.tick();
    const messages = t.inbox(1);
    assert.equal(messages.length, 2);
    assert.match(messages[1] ?? '', /check-in/);
    assert.ok(!messages.some((m) => m.includes('in about 10 minutes')));
  });

  test('a restart does not send a message twice', () => {
    const t = setup();
    t.prebook(1, '17:40', 4);
    t.setNow(at('16:40'));
    t.service.tick();
    const restarted = new BookingService(t.db, { send: (chatId, text) => t.sent.push({ chatId, text }) }, SECRET, () => at('16:41'));
    restarted.tick();
    assert.equal(t.inbox(1).length, 2);
  });

  test('check-in works only in the window and only with the right code', () => {
    const t = setup(at('17:30'));
    const booking = t.walkin(1, 2);
    const slot = booking.slotStart;
    assert.equal(slot, at('17:40'));
    t.service.reconfirm(booking.id);
    const code = t.service.codeFor(slot);
    t.setNow(at('17:34'));
    assert.deepEqual(t.service.checkIn(booking.id, code), { ok: false, reason: 'window' });
    t.setNow(at('17:35'));
    const wrong = code === '0000' ? '1111' : '0000';
    assert.deepEqual(t.service.checkIn(booking.id, wrong), { ok: false, reason: 'wrong', attemptsLeft: 4 });
    assert.deepEqual(t.service.checkIn(booking.id, code), { ok: true });
    assert.equal(t.service.bookings(DAY)[0]?.status, 'checked_in');
    assert.deepEqual(t.service.checkIn(booking.id, code), { ok: false, reason: 'status' });
  });

  test('five wrong codes lock the booking for a minute', () => {
    const t = setup(at('17:36'));
    const booking = t.walkin(1, 2);
    const code = t.service.codeFor(booking.slotStart);
    const wrong = code === '0000' ? '1111' : '0000';
    for (let i = 0; i < 4; i++) assert.equal(t.service.checkIn(booking.id, wrong).ok, false);
    assert.deepEqual(t.service.checkIn(booking.id, wrong), { ok: false, reason: 'locked', retryInSeconds: 60 });
    assert.deepEqual(t.service.checkIn(booking.id, code), { ok: false, reason: 'locked', retryInSeconds: 60 });
    t.setNow(at('17:37'));
    assert.deepEqual(t.service.checkIn(booking.id, code), { ok: true });
  });

  test('a guest who has not checked in by five minutes past the slot is a no-show and the seats are released', () => {
    const t = setup(at('17:30'));
    const booking = t.walkin(1, 6);
    assert.equal(booking.slotStart, at('17:40'));
    t.setNow(at('17:44'));
    t.service.tick();
    assert.equal(t.service.bookings(DAY)[0]?.status, 'booked');
    t.setNow(at('17:45'));
    t.service.tick();
    t.service.tick();
    assert.equal(t.service.bookings(DAY)[0]?.status, 'no_show');
    assert.equal(t.inbox(1).filter((m) => m.includes('did not see you')).length, 1);
    assert.equal(t.slot('17:40').bookedPax, 0);
  });

  test('reception can restore a no-show once and admit a group at the door', () => {
    const t = setup(at('17:30'));
    const booking = t.walkin(1, 6);
    t.setNow(at('17:45'));
    t.service.tick();
    t.service.restore(booking.id);
    assert.equal(t.service.bookings(DAY)[0]?.status, 'checked_in');
    assert.throws(() => t.service.restore(booking.id), BookingError);
    t.setNow(at('17:50'));
    const walkup = t.service.addManual({ leaderName: 'At the door', pax: 3, admit: true });
    assert.equal(walkup.status, 'checked_in');
    assert.equal(walkup.slotStart, at('17:40'));
    assert.equal(t.slot('17:40').checkedInPax, 9);
  });

  test('reception adds a group without Telegram and ticks it in at the counter', () => {
    const t = setup(at('17:36'));
    const manual = t.service.addManual({ leaderName: 'No phone', pax: 12 });
    assert.equal(manual.chatId, null);
    assert.equal(manual.slotStart, at('17:40'));
    t.service.staffCheckIn(manual.id);
    assert.equal(t.service.bookings(DAY)[0]?.status, 'checked_in');
  });
});

describe('cancel and freed seats', () => {
  function queue() {
    const t = setup(at('16:59'));
    const first = t.walkin(1, 10);
    const second = t.walkin(2, 10);
    const third = t.walkin(3, 10);
    assert.deepEqual([first.slotStart, second.slotStart, third.slotStart], [at('17:00'), at('17:20'), at('17:40')]);
    return { t, first, second, third };
  }

  test('a cancel frees the seats at once', () => {
    const { t, first } = queue();
    t.service.cancel(first.id);
    assert.equal(t.slot('17:00').bookedPax, 0);
    assert.throws(() => t.service.cancel(first.id), BookingError);
  });

  test('the freed seats are offered to the first walk-in in line, who can take them', () => {
    const { t, first, second, third } = queue();
    t.service.cancel(first.id);
    const offer = t.service.openOfferFor(2);
    assert.ok(offer);
    assert.equal(offer.slotStart, at('17:00'));
    assert.match(t.inbox(2).at(-1) ?? '', /earlier slot/);
    assert.equal(t.service.openOfferFor(3), null);

    const result = t.service.acceptOffer(offer.id);
    assert.ok(result.ok);
    assert.equal(result.booking.slotStart, at('17:00'));
    assert.equal(t.service.bookings(DAY).find((b) => b.id === second.id)?.slotStart, at('17:00'));
    // The seats the mover left behind are offered onward.
    const onward = t.service.openOfferFor(3);
    assert.ok(onward);
    assert.equal(onward.slotStart, at('17:20'));
    assert.equal(t.service.bookings(DAY).find((b) => b.id === third.id)?.slotStart, at('17:40'));
  });

  test('a declined or ignored offer passes to the next group', () => {
    const { t, first } = queue();
    t.service.cancel(first.id);
    const offer = t.service.openOfferFor(2);
    assert.ok(offer);
    t.service.declineOffer(offer.id);
    assert.equal(t.service.openOfferFor(2), null);
    const next = t.service.openOfferFor(3);
    assert.ok(next);
    assert.equal(next.slotStart, at('17:00'));
  });

  test('an offer lapses with the slot door, and cannot be accepted late', () => {
    const { t, first } = queue();
    t.setNow(at('17:00'));
    t.service.cancel(first.id);
    const offer = t.service.openOfferFor(2);
    assert.ok(offer);
    assert.equal(offer.expiresAt, at('17:05'));
    t.setNow(at('17:05'));
    assert.deepEqual(t.service.acceptOffer(offer.id), { ok: false, reason: 'expired' });
    assert.equal(t.service.openOfferFor(3), null);
  });

  test('a reception cancel tells the guest, a guest cancel does not', () => {
    const { t, first, second } = queue();
    t.service.cancel(first.id, 'guest');
    assert.ok(!t.inbox(1).some((m) => m.includes('reception counter has cancelled')));
    t.service.cancel(second.id, 'reception');
    assert.ok(t.inbox(2).some((m) => m.includes('reception counter has cancelled')));
  });

  test('a checked-in booking cannot be cancelled', () => {
    const t = setup(at('17:36'));
    const booking = t.walkin(1, 2);
    t.service.checkIn(booking.id, t.service.codeFor(booking.slotStart));
    assert.throws(() => t.service.cancel(booking.id), BookingError);
  });
});

describe('walk-in link', () => {
  test('rotating replaces the link, with two minutes of grace for the old one', () => {
    const t = setup(at('17:00'));
    const old = t.service.walkinToken();
    assert.equal(t.service.isWalkinToken(old), true);
    assert.equal(t.service.isWalkinToken('wrong-token-xx'), false);
    const fresh = t.service.rotateWalkinToken();
    assert.notEqual(fresh, old);
    assert.equal(t.service.isWalkinToken(fresh), true);
    assert.equal(t.service.isWalkinToken(old), true);
    t.setNow(at('17:02'));
    assert.equal(t.service.isWalkinToken(old), false);
    assert.equal(t.service.isWalkinToken(fresh), true);
  });

  test('existing bookings are untouched by a rotation', () => {
    const t = setup(at('17:00'));
    const booking = t.walkin(1, 2);
    t.service.rotateWalkinToken();
    assert.equal(t.service.bookingByToken(booking.accessToken)?.id, booking.id);
  });
});

describe('settings', () => {
  test('changes are checked against what is already booked', () => {
    const t = setup();
    t.prebook(1, '17:40', 4);
    assert.throws(() => t.service.updateSettings({ prebookSeats: 3 }), BookingError);
    assert.throws(() => t.service.updateSettings({ openTime: '15:10' }), BookingError);
    assert.throws(() => t.service.updateSettings({ prebookSeats: 20 }), BookingError);
    assert.throws(() => t.service.updateSettings({ slotMinutes: 0 }), BookingError);
    t.service.updateSettings({ prebookSeats: 8, maxPrebookPax: 8 });
    assert.equal(t.service.settings().prebookSeats, 8);
    assert.equal(t.service.prebookOptions(DAY).find((o) => o.startsAt === at('17:40'))?.left, 4);
  });
});

describe('kiosk and broadcast', () => {
  test('the check-in code shows only while that slot is in its window', () => {
    const t = setup(at('17:30'));
    const booking = t.walkin(1, 2);
    assert.equal(booking.slotStart, at('17:40'));
    assert.equal(booking.number, 1);
    assert.equal(t.service.kiosk().checkIn, null);
    assert.equal(t.service.kiosk().nextCheckInOpensAt, at('17:35'));
    t.setNow(at('17:36'));
    const kiosk = t.service.kiosk();
    assert.equal(kiosk.checkIn?.startsAt, at('17:40'));
    assert.equal(kiosk.checkIn?.code, t.service.codeFor(at('17:40')));
    assert.equal(kiosk.checkIn?.closesAt, at('17:45'));
    assert.deepEqual(kiosk.nowEntering, [1]);
    t.setNow(at('17:46'));
    assert.equal(t.service.kiosk().checkIn, null);
  });

  test('a broadcast reaches only groups with a live booking', () => {
    const t = setup(at('17:00'));
    t.walkin(1, 2);
    const gone = t.walkin(2, 2);
    t.walkin(3, 2);
    t.service.cancel(gone.id);
    assert.equal(t.service.broadcast('Rain delay'), 2);
    assert.match(t.inbox(1).at(-1) ?? '', /\[全员通知 Broadcasted message to all\]\nRain delay/);
    assert.ok(!t.inbox(2).some((m) => m.includes('Rain delay')));
  });

  test('a broadcast sends one message per chat but counts every group', () => {
    const t = setup(at('17:00'));
    t.walkin(1, 2);
    const again = t.service.walkin({ leaderName: 'Same chat', pax: 2 });
    assert.ok(again.ok);
    t.service.linkTelegram(again.booking.accessToken, 1);
    assert.equal(t.service.broadcast('Rain delay'), 2);
    assert.equal(t.inbox(1).filter((m) => m.includes('Rain delay')).length, 1);
  });

  test('every change is logged', () => {
    const t = setup(at('17:00'));
    const booking = t.walkin(1, 2);
    t.service.cancel(booking.id);
    const types = t.service.events().map((e) => e.type);
    assert.ok(types.includes('booked') && types.includes('cancelled'));
  });
});

describe('reception tools', () => {
  test('marking a no-show releases the seats, tells the guest and offers them on', () => {
    const t = setup(at('17:30'));
    const first = t.walkin(1, 6);
    const second = t.walkin(2, 6);
    const third = t.walkin(3, 6);
    const later = t.service.bookingById(third.id);
    assert.ok(later && later.slotStart > first.slotStart);
    t.service.noShow(first.id);
    assert.equal(t.service.bookingById(first.id)?.status, 'no_show');
    assert.ok(t.inbox(1).some((m) => m.includes('did not see you')));
    assert.equal(t.service.bookingById(second.id)?.status, 'booked');
    assert.ok(t.service.openOffers().length >= 1);
  });

  test('only a waiting booking can be marked as a no-show', () => {
    const t = setup(at('17:30'));
    const b = t.walkin(1, 2);
    t.service.cancel(b.id);
    assert.throws(() => t.service.noShow(b.id), BookingError);
  });

  test('the standby pool is the next three walk-in groups with Telegram, in queue order', () => {
    const t = setup(at('17:30'));
    const groups = [1, 2, 3, 4, 5].map((chat) => t.walkin(chat, 6));
    const standby = t.service.standbyIds();
    assert.deepEqual(standby, groups.filter((g) => g.slotStart > at('17:30')).slice(0, 3).map((g) => g.id));
    assert.ok(standby.length <= 3);
  });

  test('walk-in stats count recent groups and the no-show share of decided ones', () => {
    const t = setup(at('16:59'));
    const a = t.walkin(1, 2);
    const b = t.walkin(2, 3);
    assert.deepEqual(
      { groups: t.service.walkinStats().recentGroups, pax: t.service.walkinStats().recentPax, rate: t.service.walkinStats().noShowRate },
      { groups: 2, pax: 5, rate: null },
    );
    t.service.staffCheckIn(a.id);
    t.service.noShow(b.id);
    const stats = t.service.walkinStats();
    assert.equal(stats.decided, 2);
    assert.equal(stats.noShowRate, 0.5);
    t.setNow(at('16:59') + 11 * 60_000);
    assert.equal(t.service.walkinStats().recentGroups, 0);
  });
});

describe('bilingual messages', () => {
  const zh = /[\u4e00-\u9fff]/;
  const en = /[A-Za-z]/;

  test('every bot message and button has Chinese and English', () => {
    const texts = [
      bt.confirmedPrebook(1, '17:20'), bt.confirmedWalkin(1, '17:20'), bt.reconfirm(1, '17:20', 10), bt.reconfirmed(1, '17:20'),
      bt.released(1, '17:20'), bt.reminder(1, '17:20'), bt.checkIn(1, '17:20', '17:25'), bt.noShow(1, '17:20'), bt.offer(1, '17:20', 5),
      bt.moved(1, '17:20'), bt.cancelledByReception(1), bt.blocked, bt.cancelled, bt.broadcast('x'),
      bt.yesComing, bt.cancelBooking, bt.moveMe, bt.stay,
      ...Object.values(g).flatMap((v) => (typeof v === 'string' ? [v] : typeof v === 'function' ? [(v as (...a: any[]) => string)('Bot', '17:20', 2, false)] : [])),
    ];
    assert.ok(texts.length > 30);
    for (const text of texts) {
      assert.match(text, zh, `no Chinese in: ${text}`);
      assert.match(text, en, `no English in: ${text}`);
    }
  });
});

describe('strikes and blocking', () => {
  const miss = (t: ReturnType<typeof setup>, chat: number, slot = '17:40') => {
    const b = t.prebook(chat, slot, 1);
    t.service.noShow(b.id);
    return b;
  };

  test('a no-show, a late cancel and a missed reconfirm each add a strike', () => {
    const t = setup();
    miss(t, 1);
    const late = t.prebook(1, '18:00', 1);
    t.setNow(at('17:50'));
    t.service.cancel(late.id, 'guest');
    assert.equal(t.service.accountSummaries([1]).get(1)?.strikes, 2);

    const t2 = setup();
    const b = t2.prebook(2, '17:40', 1);
    t2.setNow(at('16:40'));
    t2.service.tick();
    t2.setNow(at('16:51'));
    t2.service.tick();
    assert.equal(t2.service.bookingById(b.id)?.status, 'released');
    assert.equal(t2.service.accountSummaries([2]).get(2)?.strikes, 1);
  });

  test('a guest tick-detected no-show counts, a reception cancel and an early cancel do not', () => {
    const t = setup();
    const gone = t.prebook(1, '17:40', 1);
    t.setNow(at('17:46'));
    t.service.tick();
    assert.equal(t.service.bookingById(gone.id)?.status, 'no_show');
    assert.equal(t.service.accountSummaries([1]).get(1)?.strikes, 1);
    const t2 = setup();
    const early = t2.prebook(2, '18:00', 1);
    t2.service.cancel(early.id, 'guest');
    const byStaff = t2.prebook(2, '18:20', 1);
    t2.setNow(at('18:15'));
    t2.service.cancel(byStaff.id, 'reception');
    assert.equal(t2.service.accountSummaries([2]).get(2)?.strikes, 0);
  });

  test('restoring a no-show takes its strike back', () => {
    const t = setup(at('17:30'));
    const b = t.walkin(1, 2);
    t.service.noShow(b.id);
    assert.equal(t.service.accountSummaries([1]).get(1)?.strikes, 1);
    t.service.restore(b.id);
    assert.equal(t.service.accountSummaries([1]).get(1)?.strikes, 0);
  });

  test('an account is flagged at the strike limit and shows its breakdown', () => {
    const t = setup();
    miss(t, 1, '17:40');
    assert.deepEqual(t.service.flaggedAccounts(), []);
    miss(t, 1, '18:00');
    const [flag] = t.service.flaggedAccounts();
    assert.ok(flag);
    assert.equal(flag.strikes, 2);
    assert.equal(flag.noShows, 2);
    assert.equal(flag.blocked, false);
    t.service.updateSettings({ flagStrikes: 3 });
    assert.deepEqual(t.service.flaggedAccounts(), []);
  });

  test('blocking cancels open bookings, tells the guest and frees the seats', () => {
    const t = setup();
    const a = t.prebook(1, '17:40', 4);
    const b = t.prebook(1, '18:00', 2);
    const other = t.prebook(2, '17:40', 3);
    t.service.blockAccount(a.id);
    assert.equal(t.service.bookingById(a.id)?.status, 'cancelled');
    assert.equal(t.service.bookingById(b.id)?.status, 'cancelled');
    assert.equal(t.service.bookingById(other.id)?.status, 'booked');
    assert.ok(t.inbox(1).some((m) => m.includes('can no longer make bookings')));
    assert.equal(t.slot('17:40').prebookLeft, 6);
    assert.equal(t.service.flaggedAccounts()[0]?.blocked, true);
  });

  test('a blocked account cannot confirm a new booking, and the seats are released', () => {
    const t = setup();
    const first = t.prebook(1, '17:40', 1);
    t.service.blockAccount(first.id);
    const made = t.service.prebook({ slotStart: at('18:00'), leaderName: 'Again', pax: 2 });
    assert.ok(made.ok);
    const linked = t.service.linkTelegram(made.booking.accessToken, 1);
    assert.deepEqual(linked, { ok: false, reason: 'blocked' });
    assert.equal(t.service.bookingById(made.booking.id)?.status, 'released');
    assert.equal(t.slot('18:00').prebookLeft, 9);
  });

  test('unblocking restores booking and wipes the strikes', () => {
    const t = setup();
    const a = miss(t, 1);
    miss(t, 1, '18:00');
    t.service.blockAccount(a.id);
    t.service.unblockAccount(a.id);
    assert.deepEqual(t.service.flaggedAccounts(), []);
    assert.ok(t.service.prebook({ slotStart: at('18:20'), leaderName: 'Back', pax: 1 }).ok);
    const made = t.service.prebook({ slotStart: at('18:20'), leaderName: 'Back', pax: 1 });
    assert.ok(made.ok && t.service.linkTelegram(made.booking.accessToken, 1).ok);
  });

  test('guests without Telegram cannot be blocked, and unblocking needs a block', () => {
    const t = setup();
    const manual = t.service.addManual({ leaderName: 'Walk', pax: 1 });
    assert.throws(() => t.service.blockAccount(manual.id), BookingError);
    const b = t.prebook(1, '17:40', 1);
    assert.throws(() => t.service.unblockAccount(b.id), BookingError);
    t.service.blockAccount(b.id);
    assert.throws(() => t.service.blockAccount(b.id), BookingError);
  });
});

describe('booking link in messages', () => {
  function withUrl(publicUrl: string) {
    let now = at('15:00');
    const sent: { text: string; buttons?: { text: string; url?: string; data?: string }[][] }[] = [];
    const service = new BookingService(openBookingDatabase(':memory:'), { send: (_c, text, buttons) => sent.push({ text, buttons }) }, SECRET, () => now, publicUrl);
    const made = service.prebook({ slotStart: at('17:20'), leaderName: 'Mei', pax: 2 });
    assert.ok(made.ok);
    const linked = service.linkTelegram(made.booking.accessToken, 1);
    assert.ok(linked.ok);
    return { service, sent, token: made.booking.accessToken, setNow: (ms: number) => (now = ms) };
  }

  test('an https site address puts the booking page in the text and on a button', () => {
    const t = withUrl('https://expo.example/');
    const link = `https://expo.example/b/${t.token}`;
    assert.ok(t.sent[0]?.text.endsWith(link));
    assert.deepEqual(t.sent[0]?.buttons, [[{ text: bt.openBooking, url: link }]]);
    t.setNow(at('17:16'));
    t.service.tick();
    const checkIn = t.sent.find((m) => m.text.includes('check-in for your'));
    assert.ok(checkIn?.text.includes(link));
    assert.deepEqual(checkIn?.buttons, [[{ text: bt.openBooking, url: link }]]);
  });

  test('the reminder carries the link too', () => {
    const t = withUrl('https://expo.example');
    t.setNow(at('17:11'));
    t.service.tick();
    assert.ok(t.sent.some((m) => m.text.includes('in about 10 minutes') && m.text.includes(`/b/${t.token}`)));
  });

  test('a plain http address is written in the text but gets no button, which Telegram would refuse', () => {
    const t = withUrl('http://localhost:3000');
    assert.ok(t.sent[0]?.text.endsWith(`http://localhost:3000/b/${t.token}`));
    assert.equal(t.sent[0]?.buttons, undefined);
  });

  test('with no site address there is no link', () => {
    const t = withUrl('');
    assert.doesNotMatch(t.sent[0]?.text ?? '', /http/);
    assert.equal(t.service.bookingLink({ accessToken: 'x' }), null);
  });
});

describe('holding a booking until it is confirmed', () => {
  test('the hold is 10 minutes, but never longer than the slot allows check-in', () => {
    const early = setup(at('15:00'));
    const far = early.service.prebook({ slotStart: at('17:20'), leaderName: 'Far', pax: 1 });
    assert.ok(far.ok);
    assert.equal(far.booking.pendingUntil, at('15:10'));

    const late = setup(at('17:39'));
    const made = late.service.walkin({ leaderName: 'Late', pax: 1 });
    assert.ok(made.ok);
    assert.equal(made.booking.slotStart, at('17:40'));
    // 17:39 + 10 minutes would be 17:49, but the 17:40 slot stops check-in at 17:45.
    assert.equal(made.booking.pendingUntil, at('17:45'));
  });

  test('a walk-in who confirms too late for the slot is released rather than left to miss the door', () => {
    const t = setup(at('17:39'));
    const made = t.service.walkin({ leaderName: 'Late', pax: 1 });
    assert.ok(made.ok);
    t.setNow(at('17:46'));
    assert.deepEqual(t.service.linkTelegram(made.booking.accessToken, 1), { ok: false, reason: 'expired' });
    t.service.tick();
    assert.equal(t.service.bookingById(made.booking.id)?.status, 'released');
  });
});

describe('a walk-in without Telegram', () => {
  test('confirms on its own, takes a number, and gets no messages', () => {
    const t = setup(at('16:59'));
    const made = t.service.walkin({ leaderName: 'No phone', pax: 2 });
    assert.ok(made.ok);
    const result = t.service.confirmWithoutTelegram(made.booking.accessToken);
    assert.ok(result.ok);
    assert.equal(result.booking.status, 'booked');
    assert.equal(result.booking.number, 1);
    assert.equal(result.booking.chatId, null);
    t.setNow(at('17:16'));
    t.service.tick();
    assert.equal(t.sent.length, 0);
  });

  test('can still check in with the slot code, and is a silent no-show if they never do', () => {
    const t = setup(at('16:59'));
    const a = t.service.walkin({ leaderName: 'A', pax: 1 });
    const b = t.service.walkin({ leaderName: 'B', pax: 1 });
    assert.ok(a.ok && b.ok);
    t.service.confirmWithoutTelegram(a.booking.accessToken);
    t.service.confirmWithoutTelegram(b.booking.accessToken);
    t.setNow(at('17:02'));
    assert.deepEqual(t.service.checkIn(a.booking.id, t.service.codeFor(a.booking.slotStart)), { ok: true });
    t.setNow(at('17:06'));
    t.service.tick();
    assert.equal(t.service.bookingById(b.booking.id)?.status, 'no_show');
    assert.equal(t.sent.length, 0);
  });

  test('is for walk-ins only, and only while the booking is held', () => {
    const t = setup(at('15:00'));
    const pre = t.service.prebook({ slotStart: at('17:20'), leaderName: 'Pre', pax: 1 });
    assert.ok(pre.ok);
    assert.deepEqual(t.service.confirmWithoutTelegram(pre.booking.accessToken), { ok: false, reason: 'telegram_required' });
    assert.deepEqual(t.service.confirmWithoutTelegram('nope'), { ok: false, reason: 'unknown' });
    const walk = t.service.walkin({ leaderName: 'Walk', pax: 1 });
    assert.ok(walk.ok);
    t.setNow(at('15:11'));
    assert.deepEqual(t.service.confirmWithoutTelegram(walk.booking.accessToken), { ok: false, reason: 'expired' });
  });

  test('confirming twice is harmless', () => {
    const t = setup(at('17:00'));
    const made = t.service.walkin({ leaderName: 'Twice', pax: 1 });
    assert.ok(made.ok);
    const first = t.service.confirmWithoutTelegram(made.booking.accessToken);
    const second = t.service.confirmWithoutTelegram(made.booking.accessToken);
    assert.ok(first.ok && second.ok);
    assert.equal(second.booking.number, 1);
  });
});

describe('walk-ins and slots that have begun', () => {
  test('a walk-in at 17:24 goes to 17:40, not to the 17:20 slot that is already running', () => {
    const t = setup(at('17:24'));
    assert.equal(t.service.walkinOptions().estimate, at('17:40'));
    assert.equal(t.walkin(1, 2).slotStart, at('17:40'));
  });

  test('reception can start a slot early, and walk-ins then skip it', () => {
    const t = setup(at('17:10'));
    assert.equal(t.service.walkinOptions().estimate, at('17:20'));
    t.service.startSlot(at('17:20'));
    assert.equal(t.slot('17:20').started, true);
    assert.equal(t.service.walkinOptions().estimate, at('17:40'));
    assert.equal(t.walkin(1, 2).slotStart, at('17:40'));
  });

  test('a slot cannot be started twice, after its time, or when it does not exist', () => {
    const t = setup(at('17:10'));
    t.service.startSlot(at('17:20'));
    assert.throws(() => t.service.startSlot(at('17:20')), BookingError);
    assert.throws(() => t.service.startSlot(at('17:00')), BookingError);
    assert.throws(() => t.service.startSlot(at('17:05')), BookingError);
  });

  test('guests already booked in a started slot can still check in', () => {
    const t = setup(at('15:00'));
    const b = t.prebook(1, '17:20', 2);
    t.setNow(at('17:10'));
    t.service.startSlot(at('17:20'));
    t.setNow(at('17:16'));
    assert.deepEqual(t.service.checkIn(b.id, t.service.codeFor(at('17:20'))), { ok: true });
  });
});
