import { addDays, friendlyDate, friendlyTime, parseDate, today } from './dates';
import { compareTasks, displayStatus, dueAt, isOpen } from './tasks';
import type { Task } from './types';

// Reminder alerts: the pop-up window, its sound, and snoozing.
// All of this is device-local (local:* keys), so each browser profile decides
// for itself whether it wants to be interrupted.

export interface AlertItem {
  taskId: string;
  /** When the reminder fired. */
  at: number;
  test?: boolean;
}

export interface AlertPrefs {
  popup: boolean;
  sound: boolean;
}

export const DEFAULT_ALERT_PREFS: AlertPrefs = { popup: true, sound: true };

/** local:* key names */
export const ALERTS = 'alerts';
export const ALERT_WINDOW = 'alertWindow';
export const SNOOZES = 'snoozes';
export const ALERT_PREFS = 'alertPrefs';

export const TEST_ALERT_ID = 'test';

export const SNOOZE_OPTIONS = [
  { minutes: 5, label: '5 min' },
  { minutes: 15, label: '15 min' },
  { minutes: 60, label: '1 hour' },
];

/** Longer snoozes, to a fixed moment rather than a number of minutes. */
export const SNOOZE_LATER = [
  { key: 'tomorrow', label: 'Tomorrow morning' },
  { key: 'nextweek', label: 'Next week' },
] as const;

/** When a "later" snooze ends: tomorrow at the morning time, or the first day of next week. */
export function snoozeUntil(key: 'tomorrow' | 'nextweek', now = Date.now(), morning = '09:00', weekStart: 0 | 1 = 1): number {
  const t = today(now);
  if (key === 'tomorrow') return atTime(addDays(t, 1), morning);
  const diff = (weekStart - parseDate(t).getDay() + 7) % 7 || 7;
  return atTime(addDays(t, diff), morning);
}

// ---- morning briefing ----

export const BRIEFING_ID = 'briefing';
/** local:* keys */
export const BRIEFING_PREFS = 'briefing';
export const BRIEFING_SHOWN = 'briefingShown';

export interface BriefingPrefs {
  enabled: boolean;
  time: string; // HH:MM
}

export const DEFAULT_BRIEFING: BriefingPrefs = { enabled: true, time: '09:00' };

/** The moment `time` (HH:MM) on day `day` (YYYY-MM-DD), local time. */
export function atTime(day: string, time: string): number {
  const [h, m] = time.split(':').map(Number);
  const d = parseDate(day);
  d.setHours(h || 0, m || 0, 0, 0);
  return d.getTime();
}

/**
 * What to do about today's briefing: show it now, or wait until a moment.
 * It is shown once a day, at the chosen time or — if the browser was closed then —
 * the next time the extension wakes up that day.
 */
export function briefingPlan(prefs: BriefingPrefs, shownOn: string, now = Date.now()): { showNow: boolean; next: number | null } {
  if (!prefs.enabled) return { showNow: false, next: null };
  const t = today(now);
  const todayAt = atTime(t, prefs.time);
  const tomorrowAt = atTime(addDays(t, 1), prefs.time);
  if (shownOn === t) return { showNow: false, next: tomorrowAt };
  if (now < todayAt) return { showNow: false, next: todayAt };
  return { showNow: true, next: tomorrowAt };
}

/** Open tasks for the briefing: overdue first, then the rest due today. */
export function briefingTasks(tasks: Task[], now = Date.now()): { overdue: Task[]; today: Task[] } {
  const t = today(now);
  const open = tasks.filter((x) => isOpen(x) && !x.deletedAt).sort(compareTasks(now));
  const overdue = open.filter((x) => displayStatus(x, now) === 'overdue');
  return { overdue, today: open.filter((x) => x.due === t && !overdue.includes(x)) };
}

/** Adds new alerts, keeping one entry per task (the newest). */
export function mergeAlerts(current: AlertItem[], incoming: AlertItem[]): AlertItem[] {
  const byTask = new Map(current.map((a) => [a.taskId, a]));
  for (const item of incoming) byTask.set(item.taskId, item);
  return [...byTask.values()];
}

/** "Due now", "Due in 15 min · 3:30 PM", "Overdue · was due Today at 2:00 PM" */
export function describeDue(task: Task, now = Date.now()): string {
  const due = dueAt(task);
  if (due == null) return '';
  const when = `${friendlyDate(task.due, now)}${task.dueTime ? ` at ${friendlyTime(task.dueTime)}` : ''}`;
  const minutes = Math.round((due - now) / 60000);
  if (Math.abs(minutes) <= 1 && task.dueTime) return `Due now · ${when}`;
  if (minutes > 1 && minutes < 60) return `Due in ${minutes} min · ${when}`;
  if (minutes >= 60 && minutes < 24 * 60 && task.dueTime) return `Due in ${Math.round(minutes / 60)} h · ${when}`;
  if (minutes < -1) return `Overdue · was due ${when}`;
  return `Due ${when}`;
}
