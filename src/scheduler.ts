export interface ScheduleSlotInput {
  recipients: string[];
  startAtIso: string;
  dailyLimit: number;
  delayMinutes: number;
  forceWeekend: boolean;
  /** Local timezone offset from UTC in minutes (e.g. +330 for IST) for weekend checks. */
  timezoneOffsetMinutes?: number;
}

export interface ScheduledRecipientJob {
  recipientEmail: string;
  sendAtIso: string;
}

function isWeekendInOffset(utcMs: number, offsetMinutes: number): boolean {
  const local = new Date(utcMs + offsetMinutes * 60_000);
  const day = local.getUTCDay();
  return day === 0 || day === 6;
}

function advancePastWeekend(utcMs: number, offsetMinutes: number): number {
  let current = utcMs;
  while (isWeekendInOffset(current, offsetMinutes)) {
    current += 24 * 60 * 60_000;
  }
  return current;
}

/**
 * Computes deterministic wall-clock send timestamps for every recipient across
 * multi-day batches (up to dailyLimit/day, delayMinutes gap, optional weekend skip).
 */
export function buildScheduleSlots(input: ScheduleSlotInput): ScheduledRecipientJob[] {
  const startMs = Date.parse(input.startAtIso);
  if (!Number.isFinite(startMs)) {
    throw new Error('Invalid startAtIso timestamp');
  }
  if (input.recipients.length === 0) {
    throw new Error('At least one recipient is required');
  }

  const dailyLimit = Math.max(1, Math.min(50, Math.floor(input.dailyLimit)));
  const delayMinutes = Math.max(0, Math.min(120, Math.floor(input.delayMinutes)));
  const offsetMinutes = input.timezoneOffsetMinutes ?? 0;

  let dayStartMs = input.forceWeekend ? startMs : advancePastWeekend(startMs, offsetMinutes);
  const jobs: ScheduledRecipientJob[] = [];

  for (let i = 0; i < input.recipients.length; i++) {
    const dayOffset = i % dailyLimit;
    if (i > 0 && dayOffset === 0) {
      dayStartMs += 24 * 60 * 60_000;
      if (!input.forceWeekend) {
        dayStartMs = advancePastWeekend(dayStartMs, offsetMinutes);
      }
    }

    const zeroDelayMinuteOffset = delayMinutes === 0 ? Math.floor(dayOffset / 15) : 0;
    const sendAtMs = dayStartMs + (dayOffset * delayMinutes + zeroDelayMinuteOffset) * 60_000;
    jobs.push({
      recipientEmail: input.recipients[i].trim().toLowerCase(),
      sendAtIso: new Date(sendAtMs).toISOString(),
    });
  }

  return jobs;
}
