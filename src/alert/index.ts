import { ALERTS, BRIEFING_ID, BRIEFING_PREFS, briefingTasks, DEFAULT_BRIEFING, describeDue, SNOOZE_LATER, SNOOZE_OPTIONS, snoozeUntil, TEST_ALERT_ID, type AlertItem, type BriefingPrefs } from '../core/alerts';
import { friendlyDate, friendlyTime, longDate } from '../core/dates';
import { FOCUS_DONE, FOCUS_ID, formatDuration, type FocusDone } from '../core/focus';
import { getLocal, getRecords, loadAll, save, setLocal, watchLocal, watchRecords } from '../core/db';
import { loadSettings } from '../core/settings';
import { completeTask, PRIORITY_LABEL } from '../core/tasks';
import { ACCENTS, type Task } from '../core/types';
import { platform } from '../platform';

// The reminder pop-up (alert.html). Opened by the background worker in its own
// small window in front of whatever the user is doing. Plain DOM, no React,
// so it appears instantly.

const list = document.getElementById('list')!;
const heading = document.getElementById('heading')!;
let silenced = false;

/** Any click or key press means the user has seen it: stop the chime. */
function silence() {
  if (silenced) return;
  silenced = true;
  void platform.runtime.send({ type: 'stop-sound' }).catch(() => {});
}
document.addEventListener('pointerdown', silence, true);
document.addEventListener('click', silence, true);
document.addEventListener('keydown', silence, true);

async function remove(taskId: string) {
  const alerts = await getLocal<AlertItem[]>(ALERTS, []);
  const rest = alerts.filter((a) => a.taskId !== taskId);
  await setLocal(ALERTS, rest);
  if (!rest.length) window.close();
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function button(label: string, className: string, onClick: () => void | Promise<void>) {
  const b = el('button', { type: 'button', className, textContent: label });
  b.addEventListener('click', () => {
    b.disabled = true;
    void Promise.resolve(onClick()).finally(() => (b.disabled = false));
  });
  return b;
}

function testCard() {
  return el(
    'article',
    { className: 'card' },
    el('h2', { textContent: 'This is a test reminder' }),
    el('p', { className: 'when', textContent: 'If you can see and hear this, reminders work on this browser profile.' }),
    el('div', { className: 'actions' }, button('Got it', 'btn primary', () => remove(TEST_ALERT_ID))),
  );
}

function taskCard(task: Task) {
  const snoozeRow = el('div', { className: 'snooze' }, el('span', { textContent: 'Snooze' }));
  for (const option of SNOOZE_OPTIONS) {
    snoozeRow.append(
      button(option.label, 'chip', async () => {
        await platform.runtime.send({ type: 'snooze', taskId: task.id, minutes: option.minutes });
        await remove(task.id);
      }),
    );
  }
  for (const option of SNOOZE_LATER) {
    snoozeRow.append(
      button(option.label, 'chip', async () => {
        const [settings, briefing] = await Promise.all([loadSettings(), getLocal<Partial<BriefingPrefs>>(BRIEFING_PREFS, {})]);
        const until = snoozeUntil(option.key, Date.now(), briefing.time ?? DEFAULT_BRIEFING.time, settings.weekStart);
        await platform.runtime.send({ type: 'snooze', taskId: task.id, minutes: 60, until });
        await remove(task.id);
      }),
    );
  }
  const details = task.description.trim();
  return el(
    'article',
    { className: `card p-${task.priority}` },
    el('div', { className: 'top' }, el('span', { className: 'badge', textContent: PRIORITY_LABEL[task.priority] }), task.category ? el('span', { className: 'cat', textContent: task.category }) : ''),
    el('h2', { textContent: task.title || 'Untitled task' }),
    el('p', { className: 'when', textContent: describeDue(task) }),
    details ? el('p', { className: 'desc', textContent: details.length > 220 ? `${details.slice(0, 220)}…` : details }) : '',
    el(
      'div',
      { className: 'actions' },
      button('✓ Mark done', 'btn primary', async () => {
        const [fresh] = (await getRecords([task.id])) as Task[];
        if (fresh && fresh.status !== 'completed') {
          const { done, next } = completeTask(fresh);
          await save(...(next ? [done, next] : [done]));
        }
        await remove(task.id);
      }),
      button('Open task', 'btn', async () => {
        await platform.runtime.send({ type: 'open-app', hash: `#/tasks/${task.id}` });
        await remove(task.id);
      }),
      button('Dismiss', 'btn ghost', () => remove(task.id)),
    ),
    snoozeRow,
  );
}

async function completeOne(task: Task) {
  const [fresh] = (await getRecords([task.id])) as Task[];
  if (!fresh || fresh.status === 'completed') return;
  const { done, next } = completeTask(fresh);
  await save(...(next ? [done, next] : [done]));
}

/** The morning briefing: overdue and today's tasks, tick them off right here. */
function briefingCard(all: Task[]) {
  const { overdue, today: dueToday } = briefingTasks(all);
  const row = (task: Task, late: boolean) => {
    const tick = el('button', { type: 'button', className: 'tick', title: 'Mark done' });
    tick.setAttribute('aria-label', `Mark “${task.title || 'Untitled task'}” done`);
    tick.addEventListener('click', () => void completeOne(task));
    const when = late ? `Overdue · ${friendlyDate(task.due)}${task.dueTime ? ` ${friendlyTime(task.dueTime)}` : ''}` : task.dueTime ? friendlyTime(task.dueTime) : 'Today';
    return el('li', { className: late ? 'late' : '' }, tick, el('span', { className: 'b-title', textContent: task.title || 'Untitled task' }), el('span', { className: 'b-when', textContent: when }));
  };
  const total = overdue.length + dueToday.length;
  const summary = total ? [dueToday.length && `${dueToday.length} due today`, overdue.length && `${overdue.length} overdue`].filter(Boolean).join(' · ') : 'Nothing left for today. Nice work!';
  const items = [...overdue.slice(0, 8).map((x) => row(x, true)), ...dueToday.slice(0, 8).map((x) => row(x, false))];
  return el(
    'article',
    { className: 'card briefing' },
    el('h2', { textContent: `Good ${new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 18 ? 'afternoon' : 'evening'} — here’s your day` }),
    el('p', { className: 'when', textContent: `${longDate()} · ${summary}` }),
    items.length ? el('ul', { className: 'b-list' }, ...items) : '',
    total > items.length ? el('p', { className: 'desc', textContent: `…and ${total - items.length} more.` }) : '',
    el(
      'div',
      { className: 'actions' },
      button('Open my tasks', 'btn primary', async () => {
        await platform.runtime.send({ type: 'open-app', hash: '#/tasks' });
        await remove(BRIEFING_ID);
      }),
      button('Got it', 'btn', () => remove(BRIEFING_ID)),
    ),
  );
}

/** "Focus session done" / "Break over", with what to do next. */
async function focusCard(): Promise<HTMLElement | null> {
  const done = await getLocal<FocusDone | null>(FOCUS_DONE, null);
  if (!done) return null;
  const [task] = (await getRecords([done.taskId])) as Task[];
  const settings = await loadSettings();
  const title = task?.title || 'Untitled task';
  const start = (mode: 'focus' | 'break') => async () => {
    await platform.runtime.send({ type: 'focus-start', taskId: done.taskId, mode });
    await remove(FOCUS_ID);
  };
  const actions =
    done.mode === 'focus'
      ? [
          button(`Take a ${settings.breakMinutes}-min break`, 'btn primary', start('break')),
          button(`Another ${settings.focusMinutes} min`, 'btn', start('focus')),
          task && task.status !== 'completed'
            ? button('✓ Mark task done', 'btn', async () => {
                await completeOne(task);
                await remove(FOCUS_ID);
              })
            : '',
          button('Close', 'btn ghost', () => remove(FOCUS_ID)),
        ]
      : [button(`Focus ${settings.focusMinutes} min on this task`, 'btn primary', start('focus')), button('Close', 'btn ghost', () => remove(FOCUS_ID))];
  return el(
    'article',
    { className: 'card focus-card' },
    el('h2', { textContent: done.mode === 'focus' ? `🎯 ${done.minutes} minutes of focus — well done!` : '☕ Break over' }),
    el('p', { className: 'when', textContent: title }),
    task?.timeSpent ? el('p', { className: 'desc', textContent: `Total time on this task: ${formatDuration(task.timeSpent)}` }) : '',
    el('div', { className: 'actions' }, ...actions),
  );
}

async function render() {
  const alerts = await getLocal<AlertItem[]>(ALERTS, []);
  const special = new Set([TEST_ALERT_ID, BRIEFING_ID, FOCUS_ID]);
  const focus = alerts.some((a) => a.taskId === FOCUS_ID) ? await focusCard() : null;
  const tasks = new Map(((await getRecords(alerts.map((a) => a.taskId).filter((id) => !special.has(id)))) as Task[]).map((t) => [t.id, t]));
  const allTasks = alerts.some((a) => a.taskId === BRIEFING_ID) ? ((await loadAll()).filter((r) => r.type === 'task' && !r.purged) as Task[]) : [];
  const cards = alerts
    .map((a) => {
      if (a.taskId === TEST_ALERT_ID) return testCard();
      if (a.taskId === BRIEFING_ID) return briefingCard(allTasks);
      if (a.taskId === FOCUS_ID) return focus;
      const task = tasks.get(a.taskId);
      return task && !task.deletedAt && task.status !== 'completed' ? taskCard(task) : null;
    })
    .filter((c): c is HTMLElement => !!c);
  if (!cards.length) {
    // Nothing left to show (handled elsewhere, or the window was reopened later).
    if (alerts.length) await setLocal(ALERTS, []);
    window.close();
    return;
  }
  const hasBriefing = cards.some((c) => c.classList.contains('briefing'));
  const hasFocus = cards.some((c) => c.classList.contains('focus-card'));
  const count = cards.length - (hasBriefing ? 1 : 0) - (hasFocus ? 1 : 0);
  const onlyBriefing = hasBriefing && count === 0 && !hasFocus;
  const onlyFocus = hasFocus && count === 0 && !hasBriefing;
  const bell = document.querySelector('.bell');
  if (bell) bell.textContent = onlyBriefing ? '☀️' : onlyFocus ? '🎯' : '⏰';
  heading.textContent = onlyFocus ? 'Focus timer' : onlyBriefing ? 'Your day' : count === 1 ? 'Task reminder' : `${count} task reminders`;
  document.title = `${onlyFocus ? '🎯 Focus timer' : onlyBriefing ? '☀️ Your day' : `⏰ ${count === 1 ? 'Task reminder' : `${count} reminders`}`} — Task-Mark-stickynote`;
  list.replaceChildren(...cards);
}

async function start() {
  const settings = await loadSettings();
  const dark = settings.theme === 'dark' || (settings.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--accent', ACCENTS[settings.accent] ?? ACCENTS.indigo);
  await render();
  watchLocal(ALERTS, () => {
    silenced = false;
    void render();
  });
  // A task completed or edited elsewhere (another window, another device) updates the card.
  watchRecords(() => void render());
}

void start();
