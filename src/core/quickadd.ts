import { addDays, addMonths, dateStr, today } from './dates';
import type { Priority, Recurrence } from './types';

// Smart quick-add: turns one line such as
//   "Call the bank tomorrow 5pm !high #personal @Work"
// into task fields. Runs locally; no AI, nothing leaves the device.
//
// Recognised (anywhere in the line, any letter case):
//   dates      today · tonight · tomorrow (tmr, tmrw) · day after tomorrow · monday…sunday (mon…sat)
//              · next week · next month · weekend · in 3 days / 2 weeks / 1 month
//              · 25/12 · 25/12/2027 · 2027-12-25 · 25 dec · dec 25 · 25th december 2027
//   times      5pm · 5:30 pm · 17:30 · at 9 · noon · midnight · morning · afternoon · evening
//   priority   !urgent !high !medium !low · !1…!4 · !!! (urgent) · !! (high)
//   tags       #tag        category  @Work
//   repeat     daily · weekdays · weekly · monthly · yearly · every day / weekday / week / month / year / monday…
// Text in "double quotes" is kept as it is, so it is never read as a date.

export interface QuickAdd {
  title: string;
  due: string; // YYYY-MM-DD or ''
  dueTime: string; // HH:MM or ''
  priority?: Priority;
  tags: string[];
  category?: string;
  recurrence?: Recurrence;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
};
const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};
const PRIORITY: Record<string, Priority> = { urgent: 'urgent', '1': 'urgent', '!!': 'urgent', high: 'high', '2': 'high', '!': 'high', medium: 'medium', med: 'medium', '3': 'medium', low: 'low', '4': 'low' };

const WD = Object.keys(WEEKDAYS).sort((a, b) => b.length - a.length).join('|');
const MO = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const pad = (n: number) => String(n).padStart(2, '0');

/** The next given weekday after `from` (1–7 days ahead). */
function nextWeekday(from: string, day: number): string {
  const d = new Date(from + 'T12:00');
  const diff = (day - d.getDay() + 7) % 7 || 7;
  return addDays(from, diff);
}

/** A day/month with no year means the next time that date comes round. */
function dayMonth(day: number, month: number, year: number | undefined, t: string): string {
  if (month < 0 || month > 11 || day < 1 || day > 31) return '';
  const y = year ?? Number(t.slice(0, 4));
  const d = new Date(y, month, day);
  if (d.getMonth() !== month) return ''; // 31 Feb and the like
  let s = dateStr(d);
  if (year === undefined && s < t) s = dateStr(new Date(y + 1, month, day));
  return s;
}

const fullYear = (y: string | undefined) => (y === undefined ? undefined : y.length === 2 ? 2000 + Number(y) : Number(y));

export function parseQuickAdd(input: string, now = Date.now(), options: { dayFirst?: boolean } = {}): QuickAdd {
  const dayFirst = options.dayFirst ?? true;
  const t = today(now);
  const out: QuickAdd = { title: '', due: '', dueTime: '', tags: [] };

  // Protect "quoted text" from parsing.
  const quoted: string[] = [];
  let s = ` ${input} `.replace(/"([^"]*)"/g, (_, q: string) => `\u0000${quoted.push(q) - 1}\u0000`);
  const take = (re: RegExp, fn: (...m: string[]) => boolean | void) => {
    s = s.replace(re, (...args) => (fn(...(args as string[])) === false ? args[0] : ' '));
  };

  // ---- repeat ----
  take(new RegExp(`\\s(?:every\\s+(day|weekday|week|month|year|${WD})|(daily|weekdays|weekly|monthly|yearly))(?=\\s)`, 'i'), (_m, every = '', word = '') => {
    const w = (every || word).toLowerCase();
    if (w === 'day' || w === 'daily') out.recurrence = 'daily';
    else if (w === 'weekday' || w === 'weekdays') out.recurrence = 'weekdays';
    else if (w === 'week' || w === 'weekly') out.recurrence = 'weekly';
    else if (w === 'month' || w === 'monthly') out.recurrence = 'monthly';
    else if (w === 'year' || w === 'yearly') out.recurrence = 'yearly';
    else if (w in WEEKDAYS && w !== 'sun') {
      out.recurrence = 'weekly';
      out.due = nextWeekday(addDays(t, -1), WEEKDAYS[w]); // this coming one, today included
    } else return false;
  });

  // ---- priority, tags, category ----
  take(/\s!(urgent|high|medium|med|low|[1-4]|!!|!)(?=\s)/i, (_m, p) => {
    out.priority = PRIORITY[p.toLowerCase()];
  });
  take(/\s#([\p{L}\p{N}_-]{1,40})(?=\s)/gu, (_m, tag) => {
    const v = tag.toLowerCase();
    if (!out.tags.includes(v)) out.tags.push(v);
  });
  take(/\s@([\p{L}\p{N}_-]{1,40})(?=\s)/u, (_m, cat) => {
    out.category = cat;
  });

  // ---- time ----
  let time = '';
  take(/\s(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?=\s)/i, (_m, h, m = '00', ap) => {
    let hour = Number(h);
    if (hour < 1 || hour > 12 || Number(m) > 59) return false;
    const pm = ap.toLowerCase().startsWith('p');
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
    time = `${pad(hour)}:${m}`;
  });
  if (!time)
    take(/\s(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)(?=\s)/, (_m, h, m) => {
      time = `${pad(Number(h))}:${m}`;
    });
  if (!time)
    take(/\sat\s+(\d{1,2})(?=\s)/i, (_m, h) => {
      const hour = Number(h);
      if (hour > 23) return false;
      time = `${pad(hour >= 1 && hour <= 6 ? hour + 12 : hour)}:00`; // "at 5" means 5 PM
    });
  if (!time)
    take(/\s(?:at\s+|in\s+the\s+|this\s+)?(noon|midday|midnight|morning|afternoon|evening|tonight)(?=\s)/i, (_m, w) => {
      const word = w.toLowerCase();
      time = { noon: '12:00', midday: '12:00', midnight: '23:59', morning: '09:00', afternoon: '15:00', evening: '18:00', tonight: '20:00' }[word]!;
      if (word === 'tonight' && !out.due) out.due = t;
    });

  // ---- date ----
  const setDue = (d: string) => {
    if (d && !out.due) out.due = d;
    return !!d;
  };
  const lead = '(?:on\\s+|by\\s+|due\\s+)?';
  take(new RegExp(`\\s${lead}(day\\s+after\\s+tomorrow|today|tomorrow|tmrw|tmr|tonight)(?=\\s)`, 'i'), (_m, w) => {
    const word = w.toLowerCase();
    if (word === 'tonight' && !time) time = '20:00';
    setDue(word.startsWith('day') ? addDays(t, 2) : word === 'today' || word === 'tonight' ? t : addDays(t, 1));
  });
  take(/\sin\s+(\d{1,3}|a|an|one|two|three)\s+(days?|weeks?|months?)(?=\s)/i, (_m, n, unit) => {
    const count = ({ a: 1, an: 1, one: 1, two: 2, three: 3 } as Record<string, number>)[n.toLowerCase()] ?? Number(n);
    const u = unit.toLowerCase();
    setDue(u.startsWith('day') ? addDays(t, count) : u.startsWith('week') ? addDays(t, count * 7) : addMonths(t, count));
  });
  take(/\snext\s+(week|month)(?=\s)/i, (_m, w) => {
    setDue(w.toLowerCase() === 'week' ? nextWeekday(t, 1) : addMonths(t, 1));
  });
  take(/\s(?:this\s+)?weekend(?=\s)/i, () => {
    setDue(new Date(t + 'T12:00').getDay() === 6 ? t : nextWeekday(t, 6));
  });
  take(new RegExp(`\\s${lead}(?:next\\s+|this\\s+)?(${WD})(?=\\s)`, 'i'), (_m, w) => {
    setDue(nextWeekday(t, WEEKDAYS[w.toLowerCase()]));
  });
  take(new RegExp(`\\s${lead}(\\d{4})-(\\d{1,2})-(\\d{1,2})(?=\\s)`), (_m, y, mo, d) => setDue(dayMonth(Number(d), Number(mo) - 1, Number(y), t)) || false);
  take(new RegExp(`\\s${lead}(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?(?=\\s)`), (_m, a, b, y) => {
    let [day, month] = dayFirst ? [Number(a), Number(b)] : [Number(b), Number(a)];
    if (month > 12 && day <= 12) [day, month] = [month, day];
    return setDue(dayMonth(day, month - 1, fullYear(y), t)) || false;
  });
  take(new RegExp(`\\s${lead}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MO})(?:,?\\s+(\\d{4}))?(?=\\s)`, 'i'), (_m, d, mo, y) => setDue(dayMonth(Number(d), MONTHS[mo.toLowerCase()], fullYear(y), t)) || false);
  take(new RegExp(`\\s${lead}(${MO})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?=\\s)`, 'i'), (_m, mo, d, y) => setDue(dayMonth(Number(d), MONTHS[mo.toLowerCase()], fullYear(y), t)) || false);

  // A time with no date: today if it is still ahead, otherwise tomorrow.
  if (time) {
    out.dueTime = time;
    if (!out.due) {
      const nowTime = new Date(now);
      out.due = time > `${pad(nowTime.getHours())}:${pad(nowTime.getMinutes())}` ? t : addDays(t, 1);
    }
  }
  if (out.recurrence && !out.due) out.due = t;

  // ---- title: what is left ----
  out.title = s
    .replace(/\u0000(\d+)\u0000/g, (_, i) => quoted[Number(i)])
    .replace(/\s+/g, ' ')
    .replace(/(?:\s+(?:at|on|by|due|in|every|,|-))+\s*$/i, '')
    .replace(/^\s*(?:,|-)\s*/, '')
    .trim();
  return out;
}

/** True when the line contains something the parser understood, so the UI can show a preview. */
export const quickAddFound = (q: QuickAdd) => !!(q.due || q.dueTime || q.priority || q.tags.length || q.category || q.recurrence);
