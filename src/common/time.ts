export const IST_TIMEZONE = 'Asia/Kolkata';

// NSE/BSE market holidays (2025-2026) — configurable / extensible via ExpiryCalendar
export const EXCHANGE_HOLIDAYS: Record<string, string> = {
  '2025-12-25': 'Christmas',
  '2026-01-26': 'Republic Day',
  '2026-03-03': 'Holi',
  '2026-03-26': 'Shri Ram Navami',
  '2026-03-31': 'Shri Mahavir Jayanti',
  '2026-04-03': 'Good Friday',
  '2026-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
  '2026-05-01': 'Maharashtra Day',
  '2026-05-28': 'Bakri Id',
  '2026-06-26': 'Muharram',
  '2026-09-14': 'Ganesh Chaturthi',
  '2026-10-02': 'Mahatma Gandhi Jayanti',
  '2026-10-20': 'Dussehra',
  '2026-11-10': 'Diwali Balipratipada',
  '2026-11-24': 'Prakash Gurpurb Sri Guru Nanak Dev',
  '2026-12-25': 'Christmas',
};

export function getIstParts(date: Date = new Date()): {
  dateStr: string;
  timeStr: string;
  hhmm: string;
  hours: number;
  minutes: number;
  seconds: number;
  weekday: number; // 0=Sun..6=Sat
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(date).map((p) => [p.type, p.value])
  );
  const hours = Number(parts.hour === '24' ? '00' : parts.hour);
  const minutes = Number(parts.minute);
  const seconds = Number(parts.second);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const hhmm = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  const timeStr = `${hhmm}:${String(seconds).padStart(2, '0')}`;
  const utcDate = new Date(`${dateStr}T00:00:00Z`);
  return {
    dateStr,
    timeStr,
    hhmm,
    hours,
    minutes,
    seconds,
    weekday: utcDate.getUTCDay(),
  };
}

export function istDateTimeToUtc(dateStr: string, timeIst: string): Date {
  const [hh, mm, ss = '00'] = timeIst.split(':');
  return new Date(`${dateStr}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}+05:30`);
}

export function minuteIndexToIst(minuteIndex: number): string {
  const totalMinutes = 9 * 60 + 15 + minuteIndex; // 555 + minuteIndex
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function isWeekend(dateStr: string): boolean {
  const d = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
}

export function isTradingDay(
  dateStr: string,
  holidays: Record<string, string> = EXCHANGE_HOLIDAYS
): boolean {
  return !isWeekend(dateStr) && !holidays[dateStr];
}

export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function nextTradingDay(
  dateStr: string,
  holidays: Record<string, string> = EXCHANGE_HOLIDAYS
): string {
  let cursor = addDays(dateStr, 1);
  while (!isTradingDay(cursor, holidays)) {
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

export function getNextScheduledEvent(now: Date = new Date()): {
  label: string;
  timeIst: string;
  countdownSeconds: number;
} {
  const ist = getIstParts(now);
  const nowSec = ist.hours * 3600 + ist.minutes * 60 + ist.seconds;
  const events = [
    { label: 'Next-Day SL Activation (09:15 IST)', timeIst: '09:15', sec: 9 * 3600 + 15 * 60 },
    { label: 'Mandatory Market Exit (09:16 IST)', timeIst: '09:16', sec: 9 * 3600 + 16 * 60 },
    { label: 'Daily Signal & Entry (15:20 IST)', timeIst: '15:20', sec: 15 * 3600 + 20 * 60 },
  ];

  if (isTradingDay(ist.dateStr)) {
    for (const ev of events) {
      if (ev.sec > nowSec) {
        return {
          label: ev.label,
          timeIst: ev.timeIst,
          countdownSeconds: ev.sec - nowSec,
        };
      }
    }
  }

  const nextDay = nextTradingDay(ist.dateStr);
  const nextTargetUtc = istDateTimeToUtc(nextDay, '09:15');
  const diffSec = Math.max(0, Math.floor((nextTargetUtc.getTime() - now.getTime()) / 1000));
  return {
    label: `SL Activation (${nextDay} 09:15 IST)`,
    timeIst: '09:15',
    countdownSeconds: diffSec,
  };
}
