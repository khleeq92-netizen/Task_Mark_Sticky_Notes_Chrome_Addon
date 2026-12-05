import { ALERT_PREFS, ALERT_WINDOW, ALERTS, BRIEFING_ID, BRIEFING_PREFS, BRIEFING_SHOWN, briefingPlan, briefingTasks, DEFAULT_ALERT_PREFS, DEFAULT_BRIEFING, mergeAlerts, SNOOZES, TEST_ALERT_ID, type AlertItem, type AlertPrefs, type BriefingPrefs } from '../core/alerts';
import { autoBackupDue } from '../core/backup';
import { today } from '../core/dates';
import { FOCUS, FOCUS_DONE, FOCUS_ID, focusCredit, type FocusDone, type FocusState } from '../core/focus';
import { friendlyDate, friendlyTime } from '../core/dates';
import { getLocal, getRecords, loadAll, putRaw, rebuildStickyIndex, save, setLocal } from '../core/db';
import { hostOf, normalizeUrl, textToHtml } from '../core/notes';
import { loadSettings } from '../core/settings';
import { reminderAt } from '../core/tasks';
import { newNote, newTask, tombstone, type Task } from '../core/types';
import { platform } from '../platform';
import { backupNow, runSync } from '../sync/engine';

// Background logic: reminders, sync scheduling, automatic backups, context
// menus and keyboard commands. Runs as the extension's service worker.

const DAY = 86400000;
const TRASH_DAYS = 30;

export function startBackground() {
  const p = platform;
  let reminderTimer: ReturnType<typeof setTimeout> | undefined;
  p.sidePanel.watch();

  async function setup() {
    await p.menus.setup([
      { id: 'jh-highlight', title: 'Highlight selection', contexts: ['selection'] },
      { id: 'jh-note-selection', title: 'Add selection to a new floating note', contexts: ['selection'] },
      { id: 'jh-note-page', title: 'New floating note on this page', contexts: ['page'] },
      { id: 'jh-task', title: 'Create a task from this page', contexts: ['page', 'selection'] },
    ]);
    await p.alarms.set('sync', { periodInMinutes: 15 });
    await p.alarms.set('maintenance', { delayInMinutes: 2, periodInMinutes: 60 });
    await rebuildStickyIndex();
    await checkReminders();
    await checkBriefing();
    await resumeFocus();
  }

  /** Sends due reminders (and finished snoozes) and sets one alarm for the next upcoming one. */
  async function checkReminders() {
    const now = Date.now();
    const [records, reminded, snoozes, settings] = await Promise.all([
      loadAll(),
      getLocal<Record<string, number>>('reminded', {}),
      getLocal<Record<string, number>>(SNOOZES, {}),
      loadSettings(),
    ]);
    const tasks = new Map(records.filter((r): r is Task => r.type === 'task' && !r.purged).map((t) => [t.id, t]));
    const due: Task[] = [];
    let next = Infinity;
    let changed = false;
    for (const task of tasks.values()) {
      const when = reminderAt(task);
      if (when == null || reminded[task.id] === when) continue;
      if (when > now) {
        next = Math.min(next, when);
        continue;
      }
      reminded[task.id] = when;
      changed = true;
      if (now - when < DAY) due.push(task);
    }
    let snoozesChanged = false;
    for (const [id, when] of Object.entries(snoozes)) {
      const task = tasks.get(id);
      if (!task || task.status === 'completed' || task.deletedAt) {
        delete snoozes[id];
        snoozesChanged = true;
      } else if (when <= now) {
        delete snoozes[id];
        snoozesChanged = true;
        if (!due.includes(task)) due.push(task);
      } else next = Math.min(next, when);
    }
    if (changed) await setLocal('reminded', reminded);
    if (snoozesChanged) await setLocal(SNOOZES, snoozes);
    if (next < Infinity) await p.alarms.set('reminder', { when: next });
    else await p.alarms.clear('reminder');
    if (due.length && settings.notifications) await raiseAlerts(due.map((t) => ({ taskId: t.id, at: now })), due);
  }

  /** The pop-up window in front of everything, the chime, and a system notification as a backup. */
  async function openAlertWindow() {
    const open = await getLocal<number | null>(ALERT_WINDOW, null);
    if (open == null || !(await p.windows.raise(open))) {
      const id = await p.windows.alert(p.runtime.url('alert.html'), 440, 460);
      await setLocal(ALERT_WINDOW, id ?? null);
    }
  }

  async function raiseAlerts(items: AlertItem[], tasks: Task[]) {
    const prefs = { ...DEFAULT_ALERT_PREFS, ...(await getLocal<Partial<AlertPrefs>>(ALERT_PREFS, {})) };
    await setLocal(ALERTS, mergeAlerts(await getLocal<AlertItem[]>(ALERTS, []), items));
    if (prefs.popup) await openAlertWindow();
    if (prefs.sound) await p.sound.play();
    for (const task of tasks) await notify(task);
  }

  // ---- focus timer ----

  async function creditTime(taskId: string, ms: number) {
    if (ms < 1000) return;
    const [task] = (await getRecords([taskId])) as Task[];
    if (task?.type === 'task') await save({ ...task, timeSpent: (task.timeSpent ?? 0) + ms });
  }

  async function updateBadge() {
    const state = await getLocal<FocusState | null>(FOCUS, null);
    if (!state) return p.badge.set('');
    const left = Math.max(0, Math.ceil((state.endsAt - Date.now()) / 60000));
    await p.badge.set(`${left}m`, state.mode === 'focus' ? '#d6336c' : '#0f8a65');
  }

  async function startFocus(taskId: string, mode: 'focus' | 'break') {
    await stopFocus(); // one session at a time; credits any running one
    const settings = await loadSettings();
    const minutes = mode === 'focus' ? settings.focusMinutes : settings.breakMinutes;
    const now = Date.now();
    const state: FocusState = { taskId, mode, startedAt: now, endsAt: now + minutes * 60000 };
    await setLocal(FOCUS, state);
    await p.alarms.set('focus-end', { when: state.endsAt });
    await p.alarms.set('focus-tick', { periodInMinutes: 1 });
    await updateBadge();
  }

  async function stopFocus() {
    const state = await getLocal<FocusState | null>(FOCUS, null);
    await p.alarms.clear('focus-end');
    await p.alarms.clear('focus-tick');
    await setLocal(FOCUS, null);
    await p.badge.set('');
    if (state) await creditTime(state.taskId, focusCredit(state));
  }

  /** A session reached its end: credit it and ask what's next. */
  async function finishFocus() {
    const state = await getLocal<FocusState | null>(FOCUS, null);
    if (!state) return;
    if (state.endsAt > Date.now() + 2000) return void p.alarms.set('focus-end', { when: state.endsAt }); // early alarm
    await stopFocus();
    const done: FocusDone = { taskId: state.taskId, mode: state.mode, minutes: Math.round((state.endsAt - state.startedAt) / 60000) };
    await setLocal(FOCUS_DONE, done);
    const prefs = { ...DEFAULT_ALERT_PREFS, ...(await getLocal<Partial<AlertPrefs>>(ALERT_PREFS, {})) };
    await setLocal(ALERTS, mergeAlerts(await getLocal<AlertItem[]>(ALERTS, []), [{ taskId: FOCUS_ID, at: Date.now() }]));
    if (prefs.popup) await openAlertWindow();
    if (prefs.sound) await p.sound.play();
    await p.notifications.show('focus', state.mode === 'focus' ? 'Focus session done' : 'Break over', state.mode === 'focus' ? `${done.minutes} minutes of focus. Time for a break?` : 'Ready for the next focus session?');
  }

  /** After a browser restart: finish an expired session, or keep counting down. */
  async function resumeFocus() {
    const state = await getLocal<FocusState | null>(FOCUS, null);
    if (!state) return p.badge.set('');
    if (state.endsAt <= Date.now()) return finishFocus();
    await p.alarms.set('focus-end', { when: state.endsAt });
    await p.alarms.set('focus-tick', { periodInMinutes: 1 });
    await updateBadge();
  }

  // ---- morning briefing ----

  /** Shows today's briefing if it is due (once a day), and schedules the next one. */
  async function checkBriefing() {
    const prefs = { ...DEFAULT_BRIEFING, ...(await getLocal<Partial<BriefingPrefs>>(BRIEFING_PREFS, {})) };
    const plan = briefingPlan(prefs, await getLocal<string>(BRIEFING_SHOWN, ''));
    if (plan.next != null) await p.alarms.set('briefing', { when: plan.next });
    else await p.alarms.clear('briefing');
    if (!plan.showNow) return;
    await setLocal(BRIEFING_SHOWN, today());
    const settings = await loadSettings();
    if (!settings.notifications) return;
    const tasks = (await loadAll()).filter((r): r is Task => r.type === 'task' && !r.purged);
    const { overdue, today: dueToday } = briefingTasks(tasks);
    if (!overdue.length && !dueToday.length) return; // nothing to say: stay quiet
    await showBriefing(overdue.length, dueToday.length);
  }

  async function showBriefing(overdue: number, dueToday: number) {
    const prefs = { ...DEFAULT_ALERT_PREFS, ...(await getLocal<Partial<AlertPrefs>>(ALERT_PREFS, {})) };
    await setLocal(ALERTS, mergeAlerts(await getLocal<AlertItem[]>(ALERTS, []), [{ taskId: BRIEFING_ID, at: Date.now() }]));
    if (prefs.popup) await openAlertWindow();
    else {
      const parts = [dueToday && `${dueToday} due today`, overdue && `${overdue} overdue`].filter(Boolean).join(', ');
      await p.notifications.show('briefing', 'Your day', parts || 'Nothing due today.');
    }
  }

  const notify = (task: Task) =>
    p.notifications.show(
      `task:${task.id}`,
      task.reminder === 0 ? 'Task due now' : 'Task reminder',
      `${task.title || 'Untitled task'} — due ${friendlyDate(task.due)}${task.dueTime ? ` at ${friendlyTime(task.dueTime)}` : ''}`,
    );

  async function snooze(taskId: string, minutes: number, until?: number) {
    const snoozes = await getLocal<Record<string, number>>(SNOOZES, {});
    snoozes[taskId] = until && until > Date.now() ? until : Date.now() + minutes * 60000;
    await setLocal(SNOOZES, snoozes);
    await checkReminders();
  }

  async function maintenance() {
    const now = Date.now();
    const records = await loadAll();

    // Empty trash items after 30 days, leaving a stub so the deletion syncs.
    const expired = records.filter((r) => !r.purged && r.deletedAt && now - r.deletedAt > TRASH_DAYS * DAY);
    if (expired.length) await putRaw(expired.map((r) => tombstone(r, now)));

    const settings = await loadSettings();
    if (autoBackupDue(settings.autoBackup, await getLocal('lastBackupAt', 0), now) && records.some((r) => !r.purged)) await backupNow('auto');
    await rebuildStickyIndex();
  }

  const openApp = (hash = '') => p.tabs.open(p.runtime.url('app.html') + hash);

  async function newNoteOn(tabId: number | undefined, text: string, pageUrl?: string) {
    if (tabId != null && (await p.tabs.send(tabId, { type: 'jh-new-note', text }))) return;
    // No content script there (browser pages, the Web Store): keep the note in the hub instead.
    const settings = await loadSettings();
    const web = pageUrl && /^https?:/.test(pageUrl);
    await save(newNote({ text, html: textToHtml(text), color: settings.noteColor, ...(web ? { scope: 'page' as const, url: normalizeUrl(pageUrl), host: hostOf(pageUrl) } : {}) }));
    await p.notifications.show(`saved:${Date.now()}`, 'Saved to Task-Mark-stickynote', web ? 'The note is in My Notes.' : 'Notes cannot float on this page, so it is in My Notes.');
  }

  async function quickTaskOn(tabId: number | undefined, text: string, pageUrl?: string) {
    if (tabId != null && (await p.tabs.send(tabId, { type: 'jh-quick-task', text }))) return;
    const settings = await loadSettings();
    const [task] = await save(newTask({ title: text.trim().slice(0, 140) || 'New task', sourceUrl: pageUrl ?? '', reminder: settings.defaultReminder }));
    await openApp(`#/tasks/${task.id}`);
  }

  p.runtime.onInstalled(() => {
    void setup();
    // Tabs that were open before this install or update have no content script yet:
    // add it now, so floating notes and the shortcuts work without reloading pages.
    void p.tabs.injectAll();
  });
  p.runtime.onStartup(() => void setup());

  p.storage.onChanged((changes) => {
    if ('local:' + BRIEFING_PREFS in changes) void checkBriefing();
    if (!Object.keys(changes).some((key) => key.startsWith('r:'))) return;
    void p.alarms.set('sync-soon', { delayInMinutes: 0.5 });
    clearTimeout(reminderTimer);
    reminderTimer = setTimeout(() => void checkReminders(), 1500);
  });

  p.alarms.onAlarm((name) => {
    if (name === 'sync' || name === 'sync-soon') void runSync();
    else if (name === 'reminder') void checkReminders();
    else if (name === 'maintenance') void maintenance().then(checkBriefing);
    else if (name === 'briefing') void checkBriefing();
    else if (name === 'focus-end') void finishFocus();
    else if (name === 'focus-tick') void updateBadge();
  });

  p.windows.onRemoved((id) => {
    void getLocal<number | null>(ALERT_WINDOW, null).then(async (open) => {
      if (open !== id) return;
      await setLocal(ALERT_WINDOW, null);
      await setLocal(ALERTS, []);
      await p.sound.stop();
    });
  });

  p.notifications.onClick((id) => {
    if (id.startsWith('task:')) void openApp(`#/tasks/${id.slice(5)}`);
    else void openApp('#/notes');
  });

  p.menus.onClick((click) => {
    if (click.id === 'jh-highlight') {
      if (click.tabId != null) void p.tabs.send(click.tabId, { type: 'jh-highlight' });
      return;
    }
    if (click.id === 'jh-task') void quickTaskOn(click.tabId, click.selectionText ?? '', click.pageUrl);
    else void newNoteOn(click.tabId, click.id === 'jh-note-selection' ? (click.selectionText ?? '') : '', click.pageUrl);
  });

  p.commands.onCommand((name, tabId, windowId) => {
    // Toggled right away, before any await, so Chrome still counts it as the user's key press.
    if (name === 'open-side-panel') {
      if (windowId != null) void p.sidePanel.toggleIn(windowId).catch(() => openApp());
      else void openApp();
      return;
    }
    if (name === 'new-note') void newNoteOn(tabId, '');
    else if (name === 'quick-task') void quickTaskOn(tabId, '');
    else if (name === 'open-hub') void openApp();
  });

  p.runtime.onMessage((message) => {
    switch (message?.type) {
      case 'sync-now':
        return runSync({ full: !!message.full });
      case 'backup-now':
        return backupNow('manual');
      case 'open-app':
        return openApp(typeof message.hash === 'string' ? message.hash : '').then(() => true);
      case 'check-reminders':
        return checkReminders().then(() => true);
      case 'snooze':
        return snooze(String(message.taskId), Number(message.minutes) || 5, Number(message.until) || undefined).then(() => true);
      case 'focus-start':
        return startFocus(String(message.taskId), message.mode === 'break' ? 'break' : 'focus').then(() => true);
      case 'focus-stop':
        return stopFocus().then(() => true);
      case 'briefing-now': {
        // "Preview" from Settings: show it even when nothing is due.
        return loadAll().then(async (records) => {
          const { overdue, today: dueToday } = briefingTasks(records.filter((r): r is Task => r.type === 'task' && !r.purged));
          await showBriefing(overdue.length, dueToday.length);
          return true;
        });
      }
      case 'stop-sound':
        return p.sound.stop().then(() => true);
      case 'test-reminder':
        return raiseAlerts([{ taskId: TEST_ALERT_ID, at: Date.now(), test: true }], []).then(() => true);
    }
    return undefined;
  });
}
