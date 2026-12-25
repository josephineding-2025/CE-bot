import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import { html, raw } from 'hono/html';
import { BookingError, type BookResult, type Booking, type BookingService } from './bookings.ts';
import { telegramLink } from './guestbot.ts';
import { checkInClosesAt, checkInOpensAt } from './slots.ts';
import { webText as w } from './strings.ts';
import { clockOf, dayOf } from './time.ts';

export interface GuestWebConfig {
  service: BookingService;
  cookieSecret: string;
  botUsername: string;
  publicDir: string;
  clock?: () => number;
}

/** Online booking is offered for today and this many days after it. */
const PREBOOK_DAYS_AHEAD = 2;
const DAY_MS = 86_400_000;
const WALKIN_COOKIE = 'walkin';
const WALKIN_SESSION_SECONDS = 30 * 60;

type Html = ReturnType<typeof html>;

/** A copy string is "Chinese\nEnglish". It renders as two lines, or one line in tight spots (see guest.css). */
function bilingual(text: string): Html {
  const [zh = '', ...rest] = text.split('\n');
  if (rest.length === 0) return html`${zh}`;
  return html`<span class="zh-line">${zh}</span><span class="en-line">${rest.join(' ')}</span>`;
}

/** `html` that also lays out any copy string containing a line break as Chinese and English. */
function h(strings: TemplateStringsArray, ...values: unknown[]): Html {
  return html(strings, ...(values.map((v) => (typeof v === 'string' && v.includes('\n') ? bilingual(v) : v)) as Parameters<typeof html>[1][]));
}

const plain = (text: string) => text.replace(/\n/g, ' / ');

const TZ_KL = 'Asia/Kuala_Lumpur';

/** A day written for each language: "11月20日周五" for Chinese, "Fri 20 Nov" for English. */
const dayParts = (day: string) => {
  const date = new Date(`${day}T00:00:00+08:00`);
  return {
    zhDate: date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', timeZone: TZ_KL }) + date.toLocaleDateString('zh-CN', { weekday: 'short', timeZone: TZ_KL }),
    zhWeekday: date.toLocaleDateString('zh-CN', { weekday: 'short', timeZone: TZ_KL }),
    en: date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: TZ_KL }),
  };
};
/** Short mixed label for tight spots such as tabs and summary rows. */
const dayLabel = (day: string) => {
  const { zhWeekday, en } = dayParts(day);
  return `${zhWeekday} ${en}`;
};

function field(form: Record<string, unknown>, key: string): string {
  const value = form[key];
  // One line only: a line break is how page copy marks its Chinese and English lines.
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ') : '';
}

export function createGuestApp(config: GuestWebConfig): Hono {
  const { service, botUsername } = config;
  const clock = config.clock ?? Date.now;
  // The shared poster theme first (its font import must lead the sheet), then the guest page rules.
  const css = readFileSync(`${config.publicDir}/v2/theme.css`, 'utf8') + readFileSync(`${config.publicDir}/guest.css`, 'utf8');
  const app = new Hono();

  const layout = (title: string, body: Html, options: { refreshSeconds?: number } = {}) => h`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <meta name="theme-color" content="#121415" />
        ${options.refreshSeconds ? h`<meta http-equiv="refresh" content="${options.refreshSeconds}" />` : ''}
        <title>${plain(title)}</title>
        <style>
          ${raw(css)}
        </style>
      </head>
      <body>
        <main>
          <header class="brand">
            <a href="/book"><span class="steel zh">器语无声</span><span class="latin">Where Silence Speaks</span></a>
          </header>
          ${body}
        </main>
      </body>
    </html>`;

  const send = (c: Context, title: string, body: Html, status: 200 | 400 | 404 | 409 = 200, options: { refreshSeconds?: number } = {}) => {
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    return c.html(layout(title, body, options), status);
  };

  const bookError = (result: Extract<BookResult, { ok: false }>): string => {
    if (result.reason === 'pax') return w.errors.pax(result.max);
    return w.errors[result.reason];
  };

  // ---- pre-booking: public ---------------------------------------------------

  const bookDays = (now: number) => Array.from({ length: PREBOOK_DAYS_AHEAD + 1 }, (_, i) => dayOf(now + i * DAY_MS));

  app.get('/book', (c) => {
    const now = clock();
    const days = bookDays(now);
    const requested = c.req.query('day') ?? '';
    const day = days.includes(requested) ? requested : days[0] ?? dayOf(now);
    if (!service.prebookOpen()) return send(c, w.bookTitle, h`<h1>${w.bookTitle}</h1><p class="notice">${w.prebookClosed}</p>`);
    const options = service.prebookOptions(day);
    const rows = options.map((o) => {
      const time = h`<strong class="num">${clockOf(o.startsAt)}</strong>`;
      if (o.closed) {
        return h`<div class="slot off">${time}<span class="tag">${o.closed === 'full' ? w.slotFull : w.slotClosed}</span></div>`;
      }
      const low = o.left <= 3 ? ' low' : '';
      return h`<a class="slot" href="/book/${o.startsAt}"
        >${time}<span class="tag${low}">${w.seatsLeft(o.left)}</span></a
      >`;
    });
    return send(
      c,
      w.bookTitle,
      h`<h1>${w.bookTitle}</h1>
        <p class="muted">${w.bookIntro}</p>
        <nav class="days">
          ${days.map((d) => h`<a class="day${d === day ? ' on' : ''}" href="/book?day=${d}">${d === days[0] ? w.today : dayLabel(d)}</a>`)}
        </nav>
        <div class="slots">${rows.length ? rows : h`<p class="muted">${w.noSlots}</p>`}</div>`,
    );
  });

  const prebookForm = (slotStart: number, max: number, values: { name?: string; phone?: string; pax?: string }, error?: string): Html => h`
    <h1>${w.formSlot(`${dayParts(dayOf(slotStart)).zhDate} ${clockOf(slotStart)}`, `${dayParts(dayOf(slotStart)).en} ${clockOf(slotStart)}`)}</h1>
    ${error ? h`<p class="notice bad">${error}</p>` : ''}
    <form class="card" method="post" action="/book/${slotStart}">
      <label><span>${w.formName}</span><input name="name" required maxlength="50" autocomplete="name" value="${values.name ?? ''}" /></label>
      <label
        ><span>${w.formPax}</span>
        <select name="pax">
          ${Array.from({ length: max }, (_, i) => i + 1).map((n) => h`<option value="${n}" ${String(n) === values.pax ? 'selected' : ''}>${n}</option>`)}
        </select>
      </label>
      <label><span>${w.formPhone}</span><input name="phone" type="tel" inputmode="tel" maxlength="20" autocomplete="tel" value="${values.phone ?? ''}" /></label>
      <button class="btn" type="submit">${w.formBook}</button>
      <a class="btn ghost" href="/book?day=${dayOf(slotStart)}">${w.formBack}</a>
    </form>`;

  app.get('/book/:slot', (c) => {
    const slotStart = Number(c.req.param('slot'));
    const option = service.prebookOptions(dayOf(slotStart)).find((o) => o.startsAt === slotStart);
    if (!option) return send(c, w.bookTitle, h`<h1>${w.bookTitle}</h1><p class="notice bad">${w.errors.no_such_slot}</p>`, 404);
    if (option.closed) return send(c, w.bookTitle, h`<h1>${w.bookTitle}</h1><p class="notice bad">${w.errors[option.closed === 'full' ? 'full' : 'cutoff']}</p><a class="btn ghost" href="/book?day=${dayOf(slotStart)}">${w.formBack}</a>`, 409);
    return send(c, w.bookTitle, prebookForm(slotStart, option.maxPax, {}));
  });

  app.post('/book/:slot', async (c) => {
    const slotStart = Number(c.req.param('slot'));
    const form = await c.req.parseBody();
    const values = { name: field(form, 'name'), phone: field(form, 'phone'), pax: field(form, 'pax') };
    const result = service.prebook({ slotStart, leaderName: values.name, pax: Number(values.pax), phone: values.phone });
    if (result.ok) return c.redirect(`/b/${result.booking.accessToken}`, 303);
    if (result.reason === 'full' || result.reason === 'cutoff' || result.reason === 'closed' || result.reason === 'no_such_slot') {
      return send(c, w.bookTitle, h`<h1>${w.bookTitle}</h1><p class="notice bad">${bookError(result)}</p><a class="btn ghost" href="/book?day=${dayOf(slotStart)}">${w.formBack}</a>`, 409);
    }
    const max = service.prebookOptions(dayOf(slotStart)).find((o) => o.startsAt === slotStart)?.maxPax ?? 1;
    return send(c, w.bookTitle, prebookForm(slotStart, max, values, bookError(result)), 400);
  });

  // ---- walk-in: only through the venue QR ------------------------------------

  const badLink = (c: Context, message: string) => send(c, w.walkinTitle, h`<h1>${w.walkinTitle}</h1><p class="notice">${message}</p>`, 404);

  const walkinForm = (values: { name?: string; phone?: string; pax?: string }, error?: string): Html => {
    const registration = service.walkinRegistration();
    if (registration.kind === 'closed') {
      return h`<h1>${w.walkinTitle}</h1><p class="notice">${w.walkinClosed[registration.reason] ?? w.errors.closed}</p>`;
    }
    const { maxPax, estimate } = service.walkinOptions(1);
    return h`<h1>${w.walkinTitle}</h1>
      ${estimate !== null ? h`<p class="muted">${w.walkinIntro(clockOf(estimate))}</p>` : ''}
      ${error ? h`<p class="notice bad">${error}</p>` : ''}
      <form class="card" method="post" action="/walkin">
        <label><span>${w.formName}</span><input name="name" required maxlength="50" autocomplete="name" value="${values.name ?? ''}" /></label>
        <label
          ><span>${w.formPax}</span>
          <select name="pax">
            ${Array.from({ length: maxPax }, (_, i) => i + 1).map((n) => h`<option value="${n}" ${String(n) === values.pax ? 'selected' : ''}>${n}</option>`)}
          </select>
          <span class="muted">${w.maxPax(maxPax)}</span>
        </label>
        <label><span>${w.formPhone}</span><input name="phone" type="tel" inputmode="tel" maxlength="20" autocomplete="tel" value="${values.phone ?? ''}" /></label>
        <button class="btn" type="submit">${w.formBook}</button>
      </form>`;
  };

  app.get('/w/:token', async (c) => {
    const token = c.req.param('token');
    if (!service.isWalkinToken(token)) return badLink(c, w.walkinBadLink);
    await setSignedCookie(c, WALKIN_COOKIE, token, config.cookieSecret, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: WALKIN_SESSION_SECONDS,
    });
    return send(c, w.walkinTitle, walkinForm({}));
  });

  app.post('/walkin', async (c) => {
    const token = await getSignedCookie(c, config.cookieSecret, WALKIN_COOKIE);
    if (!token || !service.isWalkinToken(token)) {
      deleteCookie(c, WALKIN_COOKIE, { path: '/' });
      return badLink(c, w.walkinExpired);
    }
    const form = await c.req.parseBody();
    const values = { name: field(form, 'name'), phone: field(form, 'phone'), pax: field(form, 'pax') };
    const result = service.walkin({ leaderName: values.name, pax: Number(values.pax), phone: values.phone });
    if (result.ok) {
      deleteCookie(c, WALKIN_COOKIE, { path: '/' });
      return c.redirect(`/b/${result.booking.accessToken}`, 303);
    }
    return send(c, w.walkinTitle, walkinForm(values, bookError(result)), result.reason === 'closed' || result.reason === 'full' ? 409 : 400);
  });

  // ---- my booking -------------------------------------------------------------

  /** For a guest we cannot message: their number, and which numbers are being let in right now. */
  const queueCard = (b: Booking, now: number): Html => {
    const k = service.kiosk();
    const entering = k.nowEntering;
    const chips = entering.map((n) => h`<li class="chip${n === b.number ? ' me' : ''}">#${n}</li>`);
    return h`<div class="card">
      <h2>${w.queueStatus}</h2>
      <p class="muted">${w.nowEntering}</p>
      ${chips.length ? h`<ul class="chips">${chips}</ul>` : h`<p>${k.nextCheckInOpensAt !== null ? w.notStarted(clockOf(k.nextCheckInOpensAt)) : w.nobodyEntering}</p>`}
      <p class="muted">${w.noTelegramNotice}</p>
    </div>`;
  };

  const bookingPage = (b: Booking, notice?: { kind: 'ok' | 'bad' | ''; text: string }): { body: Html; refresh?: number } => {
    const now = clock();
    const s = service.settings();
    const expired = b.status === 'pending' && (b.pendingUntil === null || b.pendingUntil <= now);
    const status = expired ? 'released' : b.status;
    const when = `${dayLabel(b.day)} ${clockOf(b.slotStart)}`;
    const head = h`<h1>${b.number !== null ? w.myBooking(b.number) : w.yourBooking}</h1>
      ${notice ? h`<p class="notice ${notice.kind}">${notice.text}</p>` : ''}`;
    const summary = h`<dl>
      <dt>${w.slotRow}</dt><dd class="num">${when}</dd>
      <dt>${w.paxRow}</dt><dd>${b.pax}</dd>
      <dt>${w.statusRow}</dt><dd>${w.status[status] ?? status}</dd>
      ${status === 'pending' || status === 'booked' ? h`<dt>${w.windowRow}</dt><dd class="num">${clockOf(checkInOpensAt(b.slotStart, s))} - ${clockOf(checkInClosesAt(b.slotStart, s))}</dd>` : ''}
    </dl>`;

    if (expired) {
      return { body: h`${head}<div class="card"><p>${w.pendingExpired}</p>${summary}</div><a class="btn" href="/book">${w.bookTitle}</a>` };
    }
    if (b.status === 'pending') {
      return {
        refresh: 5,
        body: h`${head}
          <div class="card">
            <h2>${w.pendingTitle}</h2>
            <p>${w.pendingBody(clockOf(b.pendingUntil ?? now))}</p>
            <a class="btn" href="${telegramLink(botUsername, b.accessToken)}">${w.openTelegram}</a>
            ${b.source === 'walkin' ? h`<form method="post" action="/b/${b.accessToken}/no-telegram" onsubmit="return confirm('${plain(w.noTelegramConfirm)}')"><button class="linkbtn" type="submit">${w.noTelegramLink}</button></form>` : ''}
            ${summary}
          </div>`,
      };
    }

    const parts: Html[] = [h`<div class="card">${summary}</div>`];
    const noTelegram = b.status === 'booked' && b.chatId === null;
    if (noTelegram) parts.push(queueCard(b, now));
    if (b.status === 'booked') {
      const opens = checkInOpensAt(b.slotStart, s);
      const closes = checkInClosesAt(b.slotStart, s);
      if (noTelegram && now >= opens && now < closes) parts.push(h`<p class="notice ok">${w.yourTurn}</p>`);
      if (now < opens) {
        parts.push(h`<div class="card"><p>${w.checkInOpens(clockOf(opens))}</p></div>`);
      } else if (now < closes) {
        parts.push(h`<form class="card" method="post" action="/b/${b.accessToken}/checkin">
          <h2>${w.checkInTitle}</h2>
          <p class="muted">${w.checkInHelp}</p>
          <label><span>${w.checkInCode}</span><input class="code" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="one-time-code" required /></label>
          <button class="btn" type="submit">${w.checkInButton}</button>
        </form>`);
      } else {
        parts.push(h`<p class="notice">${w.checkInClosed}</p>`);
      }
    }
    if (b.status === 'checked_in') parts.push(h`<p class="notice ok">${w.checkInDone}</p>`);
    if (b.status === 'booked') {
      parts.push(h`<form method="post" action="/b/${b.accessToken}/cancel" onsubmit="return confirm('${plain(w.cancelConfirm)}')">
        <button class="btn danger" type="submit">${w.cancel}</button>
      </form>`);
    }
    if (b.status === 'cancelled' || b.status === 'released' || b.status === 'no_show') {
      parts.push(h`<a class="btn" href="/book">${w.bookTitle}</a>`);
    }
    // While waiting for the check-in window, keep the page current.
    const refresh = b.status === 'booked' && now < checkInClosesAt(b.slotStart, s) ? (noTelegram ? 10 : 30) : undefined;
    return { body: h`${head}${parts}`, ...(refresh ? { refresh } : {}) };
  };

  const renderBooking = (c: Context, token: string, notice?: { kind: 'ok' | 'bad' | ''; text: string }, status: 200 | 400 = 200) => {
    const b = service.bookingByToken(token);
    if (!b) return send(c, w.notFoundTitle, h`<h1>${w.notFoundTitle}</h1><p class="notice">${w.notFoundBody}</p>`, 404);
    const page = bookingPage(b, notice);
    return send(c, w.myBooking(b.number ?? 0), page.body, status, page.refresh ? { refreshSeconds: page.refresh } : {});
  };

  app.get('/b/:token', (c) => renderBooking(c, c.req.param('token')));

  app.post('/b/:token/checkin', async (c) => {
    const token = c.req.param('token');
    const b = service.bookingByToken(token);
    if (!b) return renderBooking(c, token);
    const form = await c.req.parseBody();
    const result = service.checkIn(b.id, field(form, 'code'));
    if (result.ok) return c.redirect(`/b/${token}`, 303);
    const errors = w.checkInErrors;
    const text =
      result.reason === 'wrong' ? errors.wrong(result.attemptsLeft) : result.reason === 'locked' ? errors.locked(result.retryInSeconds) : errors[result.reason];
    return renderBooking(c, token, { kind: 'bad', text }, 400);
  });

  app.post('/b/:token/no-telegram', (c) => {
    const token = c.req.param('token');
    const result = service.confirmWithoutTelegram(token);
    if (result.ok) return c.redirect(`/b/${token}`, 303);
    if (result.reason === 'unknown') return renderBooking(c, token);
    return renderBooking(c, token, { kind: 'bad', text: result.reason === 'telegram_required' ? w.noTelegramOnly : w.pendingExpired }, 400);
  });

  app.post('/b/:token/cancel', (c) => {
    const token = c.req.param('token');
    const b = service.bookingByToken(token);
    if (!b) return renderBooking(c, token);
    try {
      service.cancel(b.id, 'guest');
    } catch (error) {
      if (error instanceof BookingError) return renderBooking(c, token, { kind: 'bad', text: w.cancelFailed }, 400);
      throw error;
    }
    return c.redirect(`/b/${token}`, 303);
  });

  return app;
}
