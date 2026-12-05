import { describe, expect, it } from 'vitest';
import { atTime, briefingPlan, briefingTasks, describeDue, mergeAlerts, snoozeUntil } from '../src/core/alerts';
import { newTask } from '../src/core/types';

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();

describe('reminder alerts', () => {
  it('keeps one alert per task, newest wins', () => {
    const merged = mergeAlerts([{ taskId: 'a', at: 1 }, { taskId: 'b', at: 1 }], [{ taskId: 'a', at: 5 }, { taskId: 'c', at: 5 }]);
    expect(merged).toEqual([{ taskId: 'a', at: 5 }, { taskId: 'b', at: 1 }, { taskId: 'c', at: 5 }]);
  });

  it('says when a task is due', () => {
    const task = newTask({ due: '2026-11-14', dueTime: '15:00' });
    expect(describeDue(task, at(2026, 11, 14, 15, 0))).toMatch(/^Due now · Today at/);
    expect(describeDue(task, at(2026, 11, 14, 14, 45))).toMatch(/^Due in 15 min · Today at/);
    expect(describeDue(task, at(2026, 11, 14, 13, 0))).toMatch(/^Due in 2 h · Today at/);
    expect(describeDue(task, at(2026, 11, 14, 16, 30))).toMatch(/^Overdue · was due Today at/);
    expect(describeDue(task, at(2026, 11, 13, 9, 0))).toMatch(/^Due Tomorrow at/);
  });

  it('handles a deadline with no time', () => {
    const task = newTask({ due: '2026-11-14' });
    expect(describeDue(task, at(2026, 11, 14, 9, 0))).toBe('Due Today');
    expect(describeDue(newTask(), at(2026, 11, 14, 9, 0))).toBe('');
  });
});

describe('morning briefing', () => {
  const prefs = { enabled: true, time: '09:00' };
  it('waits for the chosen time, then shows once a day', () => {
    expect(briefingPlan(prefs, '', at(2026, 12, 2, 8, 0))).toEqual({ showNow: false, next: atTime('2026-12-02', '09:00') });
    expect(briefingPlan(prefs, '', at(2026, 12, 2, 9, 0))).toEqual({ showNow: true, next: atTime('2026-12-03', '09:00') });
    // Chrome was closed at 9: show it when it next wakes up that day
    expect(briefingPlan(prefs, '2026-12-01', at(2026, 12, 2, 14, 30)).showNow).toBe(true);
    // already shown today
    expect(briefingPlan(prefs, '2026-12-02', at(2026, 12, 2, 14, 30))).toEqual({ showNow: false, next: atTime('2026-12-03', '09:00') });
    expect(briefingPlan({ enabled: false, time: '09:00' }, '', at(2026, 12, 2, 10, 0))).toEqual({ showNow: false, next: null });
  });

  it('lists overdue tasks first, then the rest due today', () => {
    const now = at(2026, 12, 2, 10, 0);
    const late = newTask({ title: 'late', due: '2026-12-01' });
    const earlier = newTask({ title: 'earlier today', due: '2026-12-02', dueTime: '08:00' });
    const later = newTask({ title: 'later today', due: '2026-12-02', dueTime: '17:00' });
    const done = newTask({ title: 'done', due: '2026-12-02', status: 'completed' });
    const tomorrow = newTask({ title: 'tomorrow', due: '2026-12-03' });
    const r = briefingTasks([tomorrow, later, done, earlier, late], now);
    expect(r.overdue.map((x) => x.title)).toEqual(['late', 'earlier today']);
    expect(r.today.map((x) => x.title)).toEqual(['later today']);
  });
});

describe('longer snoozes', () => {
  it('goes to tomorrow morning or the start of next week', () => {
    const wed = at(2026, 12, 2, 15, 0); // a Wednesday
    expect(snoozeUntil('tomorrow', wed, '09:00')).toBe(at(2026, 12, 3, 9, 0));
    expect(snoozeUntil('nextweek', wed, '09:00', 1)).toBe(at(2026, 12, 7, 9, 0)); // Monday
    expect(snoozeUntil('nextweek', wed, '08:30', 0)).toBe(at(2026, 12, 6, 8, 30)); // Sunday
    expect(snoozeUntil('nextweek', at(2026, 12, 7, 10, 0), '09:00', 1)).toBe(at(2026, 12, 14, 9, 0)); // on a Monday: the next one
  });
});
