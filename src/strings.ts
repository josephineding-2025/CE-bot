import { clockOf } from './time.ts';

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
