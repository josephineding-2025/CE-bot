import { clockOf, dayOf } from './time.ts';

function waitPhrase(eta: number | null, now: number): string {
  if (eta === null) return 'We will let you know when your turn is near.';
  const minutes = Math.max(0, Math.round((eta - now) / 60_000));
  if (minutes <= 5) return 'You are up very soon. Please stay near the reception counter.';
  return `Estimated tour time: around ${clockOf(eta)} (about ${minutes} min from now).`;
}

export const t = {
  welcome: (botName: string) =>
    `Welcome to ${botName}.\n\nTo join the tour queue, go to the reception counter, then send /register and enter the code shown on the screen.\n\n/status shows your place in the queue.\n/cancel leaves the queue.`,
  askCode: 'Please enter the 4-digit code shown on the screen at the reception counter.',
  wrongCode: (left: number) => `That code is not valid. Check the screen and try again (${left} attempts left).`,
  lockedOut: (seconds: number) => `Too many wrong codes. Please wait ${seconds} seconds and send /register again.`,
  askName: 'Code accepted. What is the group leader\'s name?',
  badName: 'Please send a name between 1 and 50 characters.',
  askPax: 'How many people are in your group, including you?',
  badPax: (max: number) => `Please pick a number from 1 to ${max}. For bigger groups, please talk to the reception counter.`,
  askPhone: 'Contact number (optional). Send it, or tap Skip.',
  badPhone: 'That does not look like a phone number. Send digits only, or tap Skip.',
  skip: 'Skip',
  registered: (number: number, ahead: number, eta: number | null, now: number) =>
    `You are in the queue. Your number is #${number}.\n\n${ahead === 0 ? 'No groups ahead of you.' : `${ahead} group${ahead === 1 ? '' : 's'} ahead of you.`}\n${waitPhrase(eta, now)}\n\nWe will message you here before your turn. /status to check anytime.`,
  alreadyQueued: (number: number) => `You are already in the queue as #${number}. Send /status to see your place.`,
  closedHours: (open: string, close: string) => `Registration is closed right now. Opening hours are ${open} to ${close}.`,
  closedFull: 'Sorry, all tours for today are full.',
  closedManual: 'Registration is paused right now. Please check with the reception counter.',
  justFilled: 'Sorry, the last spots were just taken while you were registering. Tours for today are now full.',
  notInQueue: 'You are not in the queue. Go to the reception counter and send /register to join.',
  status: (number: number, ahead: number, eta: number | null, now: number) =>
    `You are #${number}. ${ahead === 0 ? 'No groups ahead of you.' : `${ahead} group${ahead === 1 ? '' : 's'} ahead of you.`}\n${waitPhrase(eta, now)}`,
  statusCalled: (number: number) => `#${number}, your tour is starting. Please come to the reception counter now.`,
  statusTouring: (number: number) => `#${number}, you are on your tour now. Enjoy!`,
  confirmCancel: (number: number) => `Leave the queue as #${number}? You will lose your place.`,
  confirmCancelYes: 'Yes, leave the queue',
  confirmCancelNo: 'Keep my place',
  cancelled: 'You have left the queue. Send /register at the counter if you want to join again.',
  keptPlace: 'Okay, you keep your place.',
  draftAborted: 'Registration cancelled.',
  nothingToCancel: 'You are not in the queue.',
  reminder: (number: number, minutes: number) =>
    `#${number}, your tour is coming up in about ${minutes} minutes. Please head to the reception counter.`,
  called: (number: number) => `#${number}, your tour is starting! Please come to the reception counter now.`,
  bumped: (number: number) => `#${number}, slight delay. You are now in the batch after. We will call you soon.`,
  noShow: (number: number) =>
    `#${number}, we called you but could not find your group, so you have been taken off the queue. Please talk to the reception counter if you are still here.`,
  restored: (number: number) => `#${number}, welcome back. You are at the front of the queue and will be called with the next batch.`,
  broadcast: (message: string) => `[Broadcasted message to all]\n${message}`,
  removedByReception: (number: number) => `#${number}, the reception counter has removed you from the queue.`,
  useCommands: 'Send /register to join the queue, /status to check your place, or /cancel to leave.',
};

export const kioskText = {
  title: 'Join the tour queue',
  steps: (bot: string) => [`Open @${bot} on Telegram`, 'Send /register', 'Enter this code'],
  full: 'Full',
  fullSub: 'All tours for today are taken',
  closed: 'Closed',
  closedSub: 'Registration is paused',
  beforeHours: (open: string) => `Opens at ${open}`,
  afterHours: 'See you tomorrow',
  nowCalling: 'Now calling',
  wait: 'Estimated wait if you join now',
};

/** Slot time as guests read it: just the clock for today, with the date for another day. */
export function slotLabel(slotStart: number, now: number): string {
  return dayOf(slotStart) === dayOf(now) ? clockOf(slotStart) : `${dayOf(slotStart)} ${clockOf(slotStart)}`;
}

/** Bot messages are Chinese first, then English, in one message. */
const bi = (zh: string, en: string) => `${zh}\n\n${en}`;

/** The guest's own booking page, where the check-in code is entered. */
export const linkLine = (link: string | null | undefined) => (link ? `\n\n我的预约 My booking:\n${link}` : '');

export const bookingText = {
  confirmedPrebook: (number: number, slot: string, link?: string | null) =>
    bi(
      `预约成功!你的号码是 #${number}。\n\n场次:${slot}\n开场前一小时我们会请你再次确认。如无法前来,请发送 /cancel 取消。`,
      `Your booking is confirmed. Your number is #${number}.\n\nSlot: ${slot}.\nWe will ask you to reconfirm an hour before. Send /cancel if you can no longer come.`,
    ) + linkLine(link),
  confirmedWalkin: (number: number, slot: string, link?: string | null) =>
    bi(
      `排队成功!你的号码是 #${number}。\n\n预计场次:${slot}。开场前 10 分钟会再次确认,我们会在这里通知你。如无法前来,请发送 /cancel 取消。`,
      `You are in. Your number is #${number}.\n\nEstimated slot: ${slot}. It is confirmed 10 minutes before. We will message you here. Send /cancel if you can no longer come.`,
    ) + linkLine(link),
  reconfirm: (number: number, slot: string, minutes: number) =>
    bi(
      `#${number},你的场次是 ${slot}。你还会来吗?请在 ${minutes} 分钟内确认,否则预约将被释放。`,
      `#${number}, your slot is at ${slot}. Are you still coming? Please reconfirm within ${minutes} minutes or the booking is released.`,
    ),
  reconfirmed: (number: number, slot: string) => bi(`谢谢。#${number} 已为你保留 ${slot} 场次。`, `Thank you. #${number} is kept for ${slot}.`),
  released: (number: number, slot: string) =>
    bi(`#${number},我们没有收到你的回复,${slot} 场次的预约已被释放。`, `#${number}, we did not hear back, so your booking for ${slot} was released.`),
  reminder: (number: number, slot: string, link?: string | null) =>
    bi(`#${number},你的场次是 ${slot},约 10 分钟后开始。`, `#${number}, your slot is at ${slot}, in about 10 minutes.`) + linkLine(link),
  checkIn: (number: number, slot: string, closes: string, link?: string | null) =>
    bi(
      `#${number},${slot} 场次现已开放签到。请立即前往会场,打开下方的「我的预约」页面,输入屏幕上显示的签到码。入口将于 ${closes} 关闭。`,
      `#${number}, check-in for your ${slot} slot is open. Please go to the venue now, open your booking page below and enter the code shown on the screen. The door closes at ${closes}.`,
    ) + linkLine(link),
  noShow: (number: number, slot: string) =>
    bi(
      `#${number},我们没有看到你签到 ${slot} 场次,预约已被释放。如果你仍在现场,请联系接待柜台。`,
      `#${number}, we did not see you check in for ${slot}, so the booking was released. Please talk to the reception counter if you are still here.`,
    ),
  offer: (number: number, slot: string, minutes: number) =>
    bi(
      `#${number},较早的 ${slot} 场次有空位。你想换到这一场吗?请在 ${minutes} 分钟内回复。`,
      `#${number}, a seat opened up in an earlier slot at ${slot}. Do you want to move to it? Please answer within ${minutes} minutes.`,
    ),
  moved: (number: number, slot: string) => bi(`好的。#${number} 已改到 ${slot} 场次。`, `Done. #${number} is now in the ${slot} slot.`),
  cancelledByReception: (number: number) => bi(`#${number},接待柜台已取消你的预约。`, `#${number}, the reception counter has cancelled your booking.`),
  blocked: bi('你的账号目前无法预约。请联系接待柜台。', 'Your account can no longer make bookings. Please talk to the reception counter.'),
  cancelled: bi('你的预约已取消。', 'Your booking is cancelled.'),
  openBooking: '打开我的预约 Open my booking',
  yesComing: '是的,我会来 Yes, I am coming',
  cancelBooking: '取消预约 Cancel my booking',
  moveMe: '好,换场次 Yes, move me',
  stay: '不用,保留原场次 No, keep my slot',
  broadcast: (message: string) => `[全员通知 Broadcasted message to all]\n${message}`,
};

export const guestText = {
  welcome: (botName: string) =>
    bi(
      `欢迎使用 ${botName}。\n\n请先在预约页面预约场次。预约后,点击页面上的 Telegram 按钮,我们会在这里发送提醒。\n\n/status 查看预约\n/cancel 取消预约`,
      `Welcome to ${botName}.\n\nBook a slot for the exhibition on the booking page. After you book, tap the Telegram button on that page and we will message you here with reminders.\n\n/status shows your bookings.\n/cancel cancels a booking.`,
    ),
  linkUnknown: bi('这个链接无效。请回到预约页面重新预约。', 'This link is not valid. Please book again on the booking page.'),
  linkExpired: bi('这个链接已过期。请回到预约页面重新预约。', 'This link has expired. Please book again on the booking page.'),
  noBookings: bi('你目前没有预约。请在预约页面预约场次。', 'You have no bookings. Use the booking page to book a slot.'),
  statusLine: (number: number, slot: string, pax: number, checkedIn: boolean) =>
    `#${number}  ${slot}  ${pax} 人 pax  ${checkedIn ? '已签到 checked in' : '等待中 waiting'}`,
  statusOffer: (slot: string) =>
    bi(`较早的 ${slot} 场次有空位可换。请查看消息并回复。`, `An earlier slot at ${slot} is on offer. Check your messages to accept it.`),
  pickToCancel: bi('你想取消哪一个预约?', 'Which booking do you want to cancel?'),
  confirmCancel: (number: number, slot: string) =>
    bi(`确定取消 #${number}(${slot})吗?取消后将失去你的位置。`, `Cancel #${number} at ${slot}? You will lose your place.`),
  confirmCancelYes: '确定取消 Yes, cancel it',
  confirmCancelNo: '保留 Keep it',
  pickLabel: (number: number, slot: string, pax: number) => `#${number}  ${slot}  ${pax} 人 pax`,
  nothingToCancel: bi('你没有可以取消的预约。已签到的预约无法取消。', 'You have no booking that can be cancelled. A booking that has checked in cannot be cancelled.'),
  cancelledReply: bi('你的预约已取消。', 'Your booking is cancelled.'),
  keptBooking: bi('好的,你的预约已保留。', 'Okay, your booking is kept.'),
  cannotCancel: bi('这个预约已无法取消。', 'This booking can no longer be cancelled.'),
  notYours: bi('这不是你的预约。', 'That booking is not yours.'),
  alreadyAnswered: bi('这个问题已回复,或已无需回复。', 'This was already answered or is no longer needed.'),
  offerGone: bi('抱歉,这个换场次的邀请已结束。', 'Sorry, that offer has ended.'),
  offerTaken: bi('抱歉,这些座位刚刚被占用了。', 'Sorry, those seats were just taken.'),
  offerDeclined: bi('好的,你保留原来的场次。', 'Okay, you keep your current slot.'),
  useCommands: bi('发送 /status 查看预约,或 /cancel 取消预约。要预约请使用预约页面。', 'Send /status to see your bookings or /cancel to cancel one. To book, use the booking page.'),
  commandStatus: '查看预约 See your bookings',
  commandCancel: '取消预约 Cancel a booking',
};

/** Page copy for the guest web pages. Each string is the Chinese line, a newline, then the English line. */
export const webText = {
  today: '今天\nToday',
  bookTitle: '预约场次\nBook your slot',
  bookIntro: '请选择参观时间。下一步将在 Telegram 确认预约。\nPick a time for the exhibition. You will confirm on Telegram in the next step.',
  seatsLeft: (n: number) => `剩 ${n} 位\n${n === 1 ? '1 seat left' : `${n} seats left`}`,
  slotFull: '已满\nFull',
  slotClosed: '已截止\nClosed',
  prebookClosed: '线上预约暂时关闭。请到现场扫描二维码加入现场排队。\nOnline booking is closed right now. Please scan the QR code at the venue to join the walk-in queue.',
  noSlots: '这一天没有场次。\nNo slots on this day.',
  formSlot: (zhWhen: string, enWhen: string) => `场次 ${zhWhen}\nSlot ${enWhen}`,
  formName: '你的姓名\nYour name',
  formPax: '人数\nNumber of people',
  formPhone: '电话号码(选填)\nPhone number (optional)',
  formBook: '继续\nContinue',
  formBack: '选择其他场次\nPick another slot',
  walkinTitle: '加入现场排队\nJoin the walk-in queue',
  walkinIntro: (slot: string) => `目前最早可入场的场次是 ${slot}。下一页会显示你的排队号码。\nThe earliest slot open to you now is ${slot}. You get your queue number on the next page.`,
  walkinClosed: {
    full: '现场名额暂时已满,有空位时会重新开放,请稍后再试。\nWalk-in is full for now. Please check again soon, seats can open up.',
    manual: '现场排队已暂停,请询问接待柜台。\nWalk-in registration is paused. Please ask at the reception counter.',
    before_hours: '现场排队尚未开放,请稍后再来。\nWalk-in registration has not opened yet. Please come back later.',
    after_hours: '今日现场排队已结束。\nWalk-in registration is closed for today.',
  } as Record<string, string>,
  walkinBadLink: '请在现场扫描二维码。\nPlease scan the QR code at the venue.',
  walkinExpired: '页面已超时,请重新在现场扫描二维码。\nThis page has timed out. Please scan the QR code at the venue again.',
  maxPax: (n: number) => `目前最多 ${n} 人。\nUp to ${n} people right now.`,
  errors: {
    closed: '目前无法预约。\nBooking is closed right now.',
    full: '该场次刚刚满了,请选择其他场次。\nThat slot just filled up. Please pick another.',
    cutoff: '该场次的线上预约已截止。\nOnline booking for that slot has closed.',
    no_such_slot: '没有这个场次。\nThat slot does not exist.',
    name: '请填写姓名(最多 50 个字)。\nPlease enter your name (up to 50 characters).',
    phone: '电话号码格式不正确。\nThat phone number does not look right.',
    pax: (max?: number) =>
      max ? `请选择 1 到 ${max} 人。\nPlease choose 1 to ${max} people.` : '请选择有效的人数。\nPlease choose a valid number of people.',
  },
  myBooking: (number: number) => `预约 #${number}\nBooking #${number}`,
  yourBooking: '你的预约\nYour booking',
  pendingTitle: '还差一步\nOne more step',
  pendingBody: (until: string) =>
    `请在 ${until} 前打开 Telegram 并按 Start 确认,否则预约将被释放,我们也无法向你发送提醒。\nPlease open Telegram and press Start by ${until} to confirm, or the booking is released. We cannot remind you without it.`,
  noTelegramLink: '没有 Telegram?\nDon\'t have access to Telegram?',
  noTelegramConfirm: '没有 Telegram 我们将无法向你发送任何通知,你需要自己留意本页面和接待处屏幕上的号码。继续吗?\nWithout Telegram we cannot message you. You must watch this page and the numbers on the reception screen yourself. Continue?',
  noTelegramNotice: '你没有使用 Telegram,我们无法发送通知。请保持本页面打开,并留意接待处屏幕上的号码。轮到你时,请到会场输入屏幕上的签到码。\nYou are not on Telegram, so we cannot message you. Keep this page open and watch the numbers on the reception screen. When it is your turn, go to the venue and enter the code on the screen.',
  noTelegramOnly: 'Telegram 之外的确认方式只提供给现场排队。\nConfirming without Telegram is only for walk-in queue guests.',
  queueStatus: '排队情况\nQueue status',
  nowEntering: '正在入场\nNow entering',
  nobodyEntering: '暂无\nNobody yet',
  notStarted: (at: string) => `还没开始,下一场签到于 ${at} 开放。\nNot started yet. The next check-in opens at ${at}.`,
  yourTurn: '轮到你了!请立即到会场输入签到码。\nIt is your turn! Please go to the venue and enter the code now.',
  windowRow: '签到时段\nCheck-in window',
  pendingExpired: '预约未在时限内确认,已被释放。请重新预约。\nThis booking was not confirmed in time and was released. Please book again.',
  openTelegram: '打开 Telegram 确认\nOpen Telegram to confirm',
  slotRow: '场次\nSlot',
  paxRow: '人数\nPeople',
  statusRow: '状态\nStatus',
  status: {
    booked: '已确认\nConfirmed',
    checked_in: '已签到\nChecked in',
    no_show: '未到场,已释放\nMissed - released',
    cancelled: '已取消\nCancelled',
    released: '已释放\nReleased',
    pending: '等待 Telegram 确认\nWaiting for Telegram',
  } as Record<string, string>,
  checkInOpens: (at: string) =>
    `签到将于 ${at} 开放。届时请到现场,输入屏幕上显示的签到码。\nCheck-in opens at ${at}. Come to the venue then and enter the code shown on the screen.`,
  checkInTitle: '签到\nCheck in',
  checkInHelp: '请输入会场屏幕上显示的 4 位签到码。\nEnter the 4-digit code shown on the screen at the venue.',
  checkInCode: '签到码\nCode',
  checkInButton: '签到\nCheck in',
  checkInDone: '签到成功,祝你参观愉快!\nYou are checked in. Enjoy the exhibition!',
  checkInClosed: '这一场的签到已截止。\nCheck-in for this slot has closed.',
  checkInErrors: {
    wrong: (left?: number) => `签到码不正确。${left !== undefined ? `还剩 ${left} 次机会。` : ''}\nThat code is not right.${left !== undefined ? ` ${left} tries left.` : ''}`,
    locked: (seconds?: number) => `错误次数过多,请等待 ${seconds ?? 60} 秒。\nToo many wrong tries. Please wait ${seconds ?? 60} seconds.`,
    window: '这一场现在不开放签到。\nCheck-in is not open for this slot right now.',
    status: '这个预约无法签到。\nThis booking cannot check in.',
    not_found: '找不到预约。\nBooking not found.',
  },
  cancel: '取消预约\nCancel booking',
  cancelConfirm: '确定取消这个预约吗?取消后将失去你的位置。\nCancel this booking? You will lose your place.',
  cancelFailed: '这个预约已无法取消。\nThis booking can no longer be cancelled.',
  notFoundTitle: '找不到预约\nBooking not found',
  notFoundBody: '这个链接无效,请重新预约。\nThis link is not valid. Please book again.',
};

/** Kiosk copy, in Chinese and English like the event poster. */
export const expoKioskText = {
  title: { zh: '器语无声', en: 'Where Silence Speaks' },
  walkin: { zh: '现场排队', en: 'Walk-in queue' },
  scan: { zh: '扫码加入', en: 'Scan to join' },
  earliest: { zh: '最早可入场', en: 'Earliest slot' },
  maxGroup: (n: number) => ({ zh: `每组最多 ${n} 人`, en: `Up to ${n} per group` }),
  code: { zh: '签到码', en: 'Check-in code' },
  slot: { zh: '场次', en: 'Slot' },
  closesIn: { zh: '截止签到', en: 'Check-in closes in' },
  nextOpens: { zh: '下一场签到开放', en: 'Next check-in opens at' },
  noMoreSlots: { zh: '今日场次已结束', en: 'No more slots today' },
  enter: { zh: '在 Telegram 消息中打开「我的预约」,输入此代码', en: 'Open your booking link from the Telegram message and enter this code' },
  entering: { zh: '正在入场', en: 'Now entering' },
  nobody: { zh: '暂无', en: 'Nobody yet' },
  closed: {
    full: { zh: '现场名额已满', en: 'Walk-in is full', sub: { zh: '有空位时会自动重开', en: 'It reopens when seats free up' } },
    manual: { zh: '现场排队暂停', en: 'Walk-in paused', sub: { zh: '请询问柜台', en: 'Please ask at the counter' } },
    before_hours: { zh: '尚未开放', en: 'Not open yet', sub: { zh: '请稍后再来', en: 'Please come back later' } },
    after_hours: { zh: '今日已结束', en: 'Closed for today', sub: { zh: '明天见', en: 'See you tomorrow' } },
  },
};
