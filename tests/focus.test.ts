import { describe, expect, it } from 'vitest';
import { countdown, focusCredit, formatDuration } from '../src/core/focus';
import { defaultSettings, newTask, validateRecord } from '../src/core/types';

describe('focus timer', () => {
  it('formats durations and countdowns', () => {
    expect(formatDuration(20_000)).toBe('<1m');
    expect(formatDuration(25 * 60_000)).toBe('25m');
    expect(formatDuration(60 * 60_000)).toBe('1h');
    expect(formatDuration(80 * 60_000)).toBe('1h 20m');
    expect(countdown(25 * 60_000)).toBe('25:00');
    expect(countdown(61_500)).toBe('1:02');
    expect(countdown(-5)).toBe('0:00');
  });

  it('credits focus time up to the planned end, and never for breaks', () => {
    const focus = { taskId: 't', mode: 'focus' as const, startedAt: 1_000_000, endsAt: 1_000_000 + 25 * 60_000 };
    expect(focusCredit(focus, 1_000_000 + 10 * 60_000)).toBe(10 * 60_000); // stopped early
    expect(focusCredit(focus, 1_000_000 + 90 * 60_000)).toBe(25 * 60_000); // browser closed past the end
    expect(focusCredit({ ...focus, mode: 'break' }, 1_000_000 + 10 * 60_000)).toBe(0);
  });

  it('keeps time spent and focus settings through validation', () => {
    const task = validateRecord({ ...newTask(), timeSpent: 90_000 });
    expect(task && task.type === 'task' && task.timeSpent).toBe(90_000);
    const bad = validateRecord({ ...newTask(), timeSpent: -5 });
    expect(bad && bad.type === 'task' && bad.timeSpent).toBe(0);
    const settings = validateRecord({ ...defaultSettings(), focusMinutes: 500, breakMinutes: 0 });
    expect(settings && settings.type === 'settings' && [settings.focusMinutes, settings.breakMinutes]).toEqual([180, 1]);
  });
});
