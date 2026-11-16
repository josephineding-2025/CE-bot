import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Conversation } from '../src/bot.ts';
import { acceptsCode, currentCode, DEFAULT_SETTINGS, forecast, planBatches, type Batch, type Group } from '../src/domain.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, QueueService } from '../src/queue.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string, day = DAY) => atClock(day, hhmm);
const SECRET = 'test-secret';

function setup(start = at('15:00')) {
  let now = start;
  const sent: { chatId: number; text: string }[] = [];
  const service = new QueueService(openDatabase(':memory:'), { send: (chatId, text) => sent.push({ chatId, text }) }, () => now);
  const bot = new Conversation(service, SECRET, 'TourBot', () => now);
  const register = (chatId: number, name: string, pax: number) => {
    bot.command(chatId, 'register');
    bot.text(chatId, currentCode(SECRET, now).code);
    bot.text(chatId, name);
    bot.callback(chatId, `pax:${pax}`);
    return bot.callback(chatId, 'phone:skip')[0]?.text ?? '';
  };
  return {
    service,
    bot,
    sent,
    register,
    setNow: (ms: number) => (now = ms),
    soloFacilitator: () => {
      for (const f of service.facilitators().slice(1)) service.removeFacilitator(f.id);
    },
    inbox: (chatId: number) => sent.filter((m) => m.chatId === chatId).map((m) => m.text),
  };
}

describe('planBatches', () => {
  const groups = (...pax: number[]) => pax.map((p) => ({ pax: p, bundle: null }));

  test('fills strictly in order without skipping ahead', () => {
    const plan = planBatches(groups(4, 4, 5, 2), 10);
    assert.deepEqual(plan.map((b) => b.map((g) => g.pax)), [[4, 4], [5, 2]]);
  });

  test('an oversized group becomes its own batch', () => {
    const plan = planBatches(groups(3, 15, 2), 10);
    assert.deepEqual(plan.map((b) => b.map((g) => g.pax)), [[3], [15], [2]]);
  });

  test('a pinned bundle is one batch at its earliest member, however big', () => {
    const plan = planBatches(
      [
        { pax: 3, bundle: null },
        { pax: 6, bundle: 1 },
        { pax: 2, bundle: null },
        { pax: 6, bundle: 1 },
        { pax: 2, bundle: null },
      ],
      10,
    );
    assert.deepEqual(plan.map((b) => b.map((g) => g.pax)), [[3], [6, 6], [2, 2]]);
  });
});

describe('forecast', () => {
  const five = [1, 2, 3, 4, 5].map((id) => ({ id }));
  const base = { settings: DEFAULT_SETTINGS, facilitators: five, openAt: at('15:00'), closeAt: at('22:00'), waiting: [] as Group[] };

  test('five idle facilitators fit twelve tours each between 15:00 and 22:00', () => {
    const f = forecast({ ...base, now: at('15:00'), activeBatches: [] });
    assert.equal(f.tourStarts.length, 60);
    assert.equal(f.tourStarts.at(-1), at('21:25'));
  });

  test('a tour running 15 minutes late costs that facilitator a tour', () => {
    const touring: Batch = { id: 1, day: DAY, facilitatorId: 1, status: 'touring', calledAt: at('20:15'), startedAt: at('20:20'), endedAt: null };
    const facilitators = [{ id: 1 }];
    const onTime = forecast({ ...base, facilitators, now: at('20:40'), activeBatches: [touring] });
    const late = forecast({ ...base, facilitators, now: at('21:05'), activeBatches: [touring] });
    assert.deepEqual(onTime.tourStarts, [at('20:55'), at('21:30')]);
    assert.deepEqual(late.tourStarts, [at('21:05')]);
  });
});

describe('venue code', () => {
  test('accepts the current and previous code only', () => {
    const now = at('16:00');
    assert.equal(acceptsCode(SECRET, currentCode(SECRET, now).code, now), true);
    assert.equal(acceptsCode(SECRET, currentCode(SECRET, now - 30_000).code, now), true);
    const stale = currentCode(SECRET, now - 60_000).code;
    if (stale !== currentCode(SECRET, now).code && stale !== currentCode(SECRET, now - 30_000).code) {
      assert.equal(acceptsCode(SECRET, stale, now), false);
    }
  });
});

describe('registration through the bot', () => {
  test('registers a group and assigns daily sequence numbers', () => {
    const { register, service } = setup();
    assert.match(register(1, 'Aisha', 4), /Your number is #1\./);
    assert.match(register(2, 'Ben', 3), /Your number is #2\./);
    assert.deepEqual(service.dashboard().waiting.map((g) => [g.number, g.leaderName, g.pax]), [
      [1, 'Aisha', 4],
      [2, 'Ben', 3],
    ]);
  });

  test('one active registration per Telegram account', () => {
    const { register, bot } = setup();
    register(1, 'Aisha', 4);
    assert.deepEqual(bot.command(1, 'register'), [{ text: 'You are already in the queue as #1. Send /status to see your place.' }]);
  });

  test('five wrong codes lock the account for a minute', () => {
    const { bot, setNow } = setup();
    bot.command(1, 'register');
    for (let i = 0; i < 4; i++) bot.text(1, 'nope');
    assert.match(bot.text(1, 'nope')[0]?.text ?? '', /wait 60 seconds/);
    assert.match(bot.command(1, 'register')[0]?.text ?? '', /Too many wrong codes/);
    setNow(at('15:01') + 1);
    assert.equal(bot.command(1, 'register')[0]?.text, 'Please enter the 4-digit code shown on the screen at the reception counter.');
  });

  test('rejects registration outside opening hours', () => {
    const { bot } = setup(at('14:30'));
    assert.equal(bot.command(1, 'register')[0]?.text, 'Registration is closed right now. Opening hours are 15:00 to 22:00.');
  });

  test('pax above the bot limit is refused', () => {
    const { bot } = setup();
    bot.command(1, 'register');
    bot.text(1, currentCode(SECRET, at('15:00')).code);
    bot.text(1, 'Aisha');
    assert.match(bot.text(1, '11')[0]?.text ?? '', /from 1 to 10/);
  });

  test('a new day starts with an empty queue and #1 again', () => {
    const { register, setNow, service } = setup();
    register(1, 'Aisha', 4);
    setNow(at('15:00', '2026-11-21'));
    assert.equal(service.dashboard().waiting.length, 0);
    assert.match(register(1, 'Aisha', 4), /Your number is #1\./);
  });
});

describe('serving the queue', () => {
  test('call, no-show, skip to front, start and back', () => {
    const { register, service, inbox } = setup();
    register(1, 'Aisha', 4);
    register(2, 'Ben', 4);
    register(3, 'Chen', 5);
    const s = service.dashboard();
    assert.deepEqual(s.proposalIds.map((id) => s.waiting.find((g) => g.id === id)?.number), [1, 2]);

    service.callBatch(1, s.proposalIds);
    assert.equal(inbox(1).at(-1), '#1, your tour is starting! Please come to the reception counter now.');
    assert.deepEqual(service.publicState().nowCalling, [1, 2]);

    const ben = s.waiting[1]!.id;
    service.noShow(ben);
    assert.match(inbox(2).at(-1) ?? '', /could not find your group/);
    service.restore(ben);
    assert.deepEqual(service.dashboard().waiting.map((g) => g.number), [2, 3]);

    const batch = service.dashboard().slots[0]!.batch!;
    service.startBatch(batch.id);
    service.markBack(batch.id);
    assert.deepEqual(service.dashboard().served, { groups: 1, pax: 4 });
    assert.equal(service.dashboard().slots[0]!.batch, null);
  });

  test('reminder is sent once when the predicted call is within the lead time', () => {
    const { register, service, inbox, setNow, soloFacilitator } = setup();
    soloFacilitator();
    register(1, 'Aisha', 10);
    register(2, 'Ben', 10);
    service.callBatch(1, [service.dashboard().waiting[0]!.id]);
    service.startBatch(service.dashboard().slots[0]!.batch!.id);
    setNow(at('15:20'));
    service.tick();
    assert.equal(inbox(2).filter((m) => m.includes('coming up')).length, 0);
    setNow(at('15:26'));
    service.tick();
    service.tick();
    assert.deepEqual(inbox(2).filter((m) => m.includes('coming up')), [
      '#2, your tour is coming up in about 10 minutes. Please head to the reception counter.',
    ]);
  });

  test('a reminded group left out of the batch hears about the delay', () => {
    const { register, service, inbox } = setup();
    register(1, 'Aisha', 4);
    const other = service.addManual({ leaderName: 'Walk-in', pax: 3, phone: null });
    service.callBatch(1, [other.id]);
    assert.equal(inbox(1).at(-1), '#1, slight delay. You are now in the batch after. We will call you soon.');
  });
});

describe('capacity', () => {
  test('closes as Full when the queue reaches capacity and never reopens by itself', () => {
    const { register, service, bot, soloFacilitator } = setup(at('20:30'));
    soloFacilitator();
    register(1, 'Aisha', 10);
    assert.deepEqual(service.registration(), { kind: 'open' });
    register(2, 'Ben', 10);
    assert.deepEqual(service.registration(), { kind: 'closed', reason: 'full' });
    assert.equal(bot.command(3, 'register')[0]?.text, 'Sorry, all tours for today are full.');

    bot.command(2, 'cancel');
    bot.callback(2, 'cancel:yes');
    assert.deepEqual(service.registration(), { kind: 'closed', reason: 'full' });
    assert.equal(service.dashboard().reopenBatches, 1);

    service.setRegistrationOpen(true);
    assert.deepEqual(service.registration(), { kind: 'open' });
  });

  test('a registration that no longer fits at submit is refused', () => {
    const { bot, register, service, soloFacilitator } = setup(at('20:30'));
    soloFacilitator();
    register(1, 'Aisha', 8);
    bot.command(2, 'register');
    bot.text(2, currentCode(SECRET, at('20:30')).code);
    bot.text(2, 'Ben');
    bot.callback(2, 'pax:2');
    service.addManual({ leaderName: 'Walk-in', pax: 9, phone: null });
    assert.equal(bot.callback(2, 'phone:skip')[0]?.text, 'Sorry, the last spots were just taken while you were registering. Tours for today are now full.');
  });

  test('reception can open early, and tours are planned from that moment', () => {
    const { register, service } = setup(at('14:00'));
    assert.deepEqual(service.registration(), { kind: 'closed', reason: 'before_hours' });
    service.setRegistrationOpen(true);
    assert.deepEqual(service.registration(), { kind: 'open' });
    assert.match(register(1, 'Aisha', 4), /Your number is #1\./);
    assert.equal(service.dashboard().waiting[0]?.eta, at('14:00'));
    assert.equal(service.dashboard().events[1]?.message, 'Registration opened early by reception');
  });

  test('closing after opening early keeps the early start for the rest of the day', () => {
    const { service } = setup(at('14:00'));
    service.setRegistrationOpen(true);
    service.setRegistrationOpen(false);
    assert.deepEqual(service.registration(), { kind: 'closed', reason: 'manual' });
    service.setRegistrationOpen(true);
    assert.deepEqual(service.registration(), { kind: 'open' });
  });

  test('cannot open after closing time', () => {
    const { service } = setup(at('22:30'));
    assert.throws(() => service.setRegistrationOpen(true), /Past closing time/);
  });

  test('manual close shows Closed and blocks codes', () => {
    const { bot, service } = setup();
    bot.command(1, 'register');
    service.setRegistrationOpen(false);
    assert.equal(bot.text(1, currentCode(SECRET, at('15:00')).code)[0]?.text, 'Registration is paused right now. Please check with the reception counter.');
  });
});

describe('broadcast', () => {
  test('reaches everyone waiting or called and is logged', () => {
    const { register, service, inbox } = setup();
    register(1, 'Aisha', 4);
    register(2, 'Ben', 4);
    service.addManual({ leaderName: 'Walk-in', pax: 2, phone: null });
    assert.equal(service.broadcast('Tours paused due to rain'), 2);
    assert.equal(inbox(1).at(-1), '[Broadcasted message to all]\nTours paused due to rain');
    assert.match(service.dashboard().events[0]!.message, /Broadcast to 2 groups/);
  });
});

describe('manual batches', () => {
  const numbersByBatch = (service: QueueService) => {
    const batches: number[][] = [];
    for (const g of service.dashboard().waiting) (batches[g.batchIndex] ??= []).push(g.number);
    return batches;
  };

  test('dragging a group into the next batch pins it, so one Call takes everyone even past the batch size', () => {
    const { service, register, inbox } = setup();
    register(1, 'Aisha', 6);
    register(2, 'Ben', 6);
    register(3, 'Chen', 2);
    const [aisha, ben] = service.dashboard().waiting;
    assert.deepEqual(numbersByBatch(service), [[1], [2, 3]]);

    service.moveGroup(ben!.id, aisha!.id);
    assert.deepEqual(numbersByBatch(service), [[1, 2], [3]]);

    const s = service.dashboard();
    service.callBatch(1, s.proposalIds);
    assert.deepEqual(service.publicState().nowCalling, [1, 2]);
    assert.match(inbox(2).at(-1) ?? '', /your tour is starting/);
  });

  test('a pinned batch keeps its shape as people join, and unpinning returns it to automatic batching', () => {
    const { service, register } = setup();
    register(1, 'Aisha', 6);
    register(2, 'Ben', 6);
    register(3, 'Chen', 3);
    const [aisha, , chen] = service.dashboard().waiting;
    service.moveGroup(chen!.id, aisha!.id);
    register(4, 'Dev', 1);
    assert.deepEqual(numbersByBatch(service), [[1, 3], [2, 4]]);

    service.unpin(aisha!.id);
    assert.deepEqual(service.dashboard().waiting.map((g) => g.bundle), [null, null, null, null]);
    assert.match(service.dashboard().events[0]?.message ?? '', /returned to automatic batching/);
  });

  test('moving the second-last member out dissolves the pinned batch', () => {
    const { service, register } = setup();
    register(1, 'Aisha', 6);
    register(2, 'Ben', 6);
    register(3, 'Chen', 6);
    const [aisha, ben, chen] = service.dashboard().waiting;
    service.moveGroup(ben!.id, aisha!.id);
    service.moveGroup(ben!.id, chen!.id);
    const waiting = service.dashboard().waiting;
    assert.equal(waiting.find((g) => g.id === aisha!.id)?.bundle, null);
    assert.deepEqual(numbersByBatch(service), [[1], [3, 2]]);
  });

  test('a cancelled member leaves the rest of a pinned batch alone', () => {
    const { service, register, bot } = setup();
    register(1, 'Aisha', 6);
    register(2, 'Ben', 6);
    register(3, 'Chen', 6);
    const [aisha, ben, chen] = service.dashboard().waiting;
    service.moveGroup(ben!.id, aisha!.id);
    service.moveGroup(chen!.id, aisha!.id);
    bot.command(2, 'cancel');
    bot.callback(2, 'cancel:yes');
    assert.deepEqual(numbersByBatch(service), [[1, 3]]);
  });
});

describe('facilitators', () => {
  test('reception can add, rename and remove facilitators, and capacity follows', () => {
    const { service } = setup();
    assert.deepEqual(service.facilitators().map((f) => f.name), ['Facilitator 1', 'Facilitator 2', 'Facilitator 3', 'Facilitator 4', 'Facilitator 5']);
    const capacity = service.dashboard().capacity;

    const sam = service.addFacilitator(service.nextFacilitatorName());
    assert.equal(sam.name, 'Facilitator 6');
    service.renameFacilitator(sam.id, 'Sam');
    assert.equal(service.dashboard().capacity, capacity + 12);
    assert.throws(() => service.renameFacilitator(1, 'sam'), /already a facilitator called sam/);

    service.removeFacilitator(2);
    assert.deepEqual(service.facilitators().map((f) => f.name), ['Facilitator 1', 'Facilitator 3', 'Facilitator 4', 'Facilitator 5', 'Sam']);
    assert.equal(service.dashboard().capacity, capacity);
    assert.equal(service.dashboard().events[0]?.message, 'Facilitator 2 removed as a facilitator');
  });

  test('a facilitator with a batch cannot be removed', () => {
    const { service, register } = setup();
    register(1, 'Aisha', 4);
    service.renameFacilitator(3, 'Kim');
    service.callBatch(3, service.dashboard().proposalIds);
    assert.equal(service.dashboard().events[0]?.message, 'Kim called #1');
    assert.throws(() => service.removeFacilitator(3), /Kim is with a batch/);
  });

  test('the last facilitator stays', () => {
    const { service, soloFacilitator } = setup();
    soloFacilitator();
    assert.throws(() => service.removeFacilitator(1), /at least one/);
  });

  test('an older database keeps its facilitator count and batches', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'queue-')), 'old.db');
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE batches (id INTEGER PRIMARY KEY, day TEXT NOT NULL, slot INTEGER NOT NULL, status TEXT NOT NULL, called_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER);
      INSERT INTO meta VALUES ('settings', '{"facilitatorCount":3,"tourMinutes":45}');
      INSERT INTO batches (day, slot, status, called_at) VALUES ('${DAY}', 2, 'touring', ${at('15:00')});
    `);
    db.close();
    const service = new QueueService(openDatabase(path), { send: () => {} }, () => at('15:10'));
    assert.deepEqual(service.facilitators().map((f) => f.id), [1, 2, 3]);
    assert.equal(service.settings().tourMinutes, 45);
    assert.equal('facilitatorCount' in service.settings(), false);
    assert.equal(service.dashboard().slots[1]?.batch?.status, 'touring');
  });
});
