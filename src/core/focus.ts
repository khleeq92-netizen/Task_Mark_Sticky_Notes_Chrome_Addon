// Focus timer (Pomodoro style). The running session is device-local; the time
// it adds to a task (Task.timeSpent) syncs with the task.

/** local:* keys */
export const FOCUS = 'focus';
export const FOCUS_DONE = 'focusDone';
/** Alert-window item id for "session finished". */
export const FOCUS_ID = 'focus';

export interface FocusState {
  taskId: string;
  mode: 'focus' | 'break';
  startedAt: number;
  endsAt: number;
}

export interface FocusDone {
  taskId: string;
  mode: 'focus' | 'break';
  minutes: number;
}

export const FOCUS_LENGTHS = [15, 20, 25, 30, 45, 50, 60, 90];
export const BREAK_LENGTHS = [3, 5, 10, 15, 20];

/** "1h 20m", "25m", "<1m" */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '<1m';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** "24:59" countdown */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** Focus time to credit when a session stops at `now` (never more than planned). */
export const focusCredit = (state: FocusState, now = Date.now()) => (state.mode === 'focus' ? Math.max(0, Math.min(now, state.endsAt) - state.startedAt) : 0);
