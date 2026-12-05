import { describe, expect, it } from 'vitest';
import { parseQuickAdd } from '../src/core/quickadd';

// Wednesday 2 December 2026, 10:00 local time
const NOW = new Date(2026, 11, 2, 10, 0).getTime();
const p = (text: string, dayFirst = true) => parseQuickAdd(text, NOW, { dayFirst });

describe('smart quick-add', () => {
  it('reads the example from the help text', () => {
    expect(p('Call the bank tomorrow 5pm !high #personal @Work')).toEqual({
      title: 'Call the bank', due: '2026-12-03', dueTime: '17:00', priority: 'high', tags: ['personal'], category: 'Work',
    });
  });

  it('leaves a plain title alone', () => {
    expect(p('Buy milk and eggs')).toEqual({ title: 'Buy milk and eggs', due: '', dueTime: '', tags: [] });
  });

  it('understands relative days and weekdays', () => {
    expect(p('Pay rent today').due).toBe('2026-12-02');
    expect(p('Pay rent tmr').due).toBe('2026-12-03');
    expect(p('Dentist day after tomorrow').due).toBe('2026-12-04');
    expect(p('Report friday').due).toBe('2026-12-04');
    expect(p('Report on Wednesday').due).toBe('2026-12-09'); // a weekday name always means the next one
    expect(p('Review in 3 days').due).toBe('2026-12-05');
    expect(p('Review in 2 weeks').due).toBe('2026-12-16');
    expect(p('Plan next week').due).toBe('2026-12-07'); // next Monday
    expect(p('Clean the car this weekend').due).toBe('2026-12-05');
  });

  it('understands written and numeric dates', () => {
    expect(p('Party 25 dec').due).toBe('2026-12-25');
    expect(p('Party Dec 25th').due).toBe('2026-12-25');
    expect(p('Party 25/12').due).toBe('2026-12-25');
    expect(p('Party 12/25', false).due).toBe('2026-12-25'); // month first (US)
    expect(p('Taxes 2027-03-31').due).toBe('2027-03-31');
    expect(p('Exam 15 jan').due).toBe('2027-01-15'); // already passed this year -> next year
    expect(p('Renew 3 March 2028').due).toBe('2028-03-03');
  });

  it('understands times', () => {
    expect(p('Call at 9').dueTime).toBe('09:00');
    expect(p('Call at 5').dueTime).toBe('17:00');
    expect(p('Call 5:30pm').dueTime).toBe('17:30');
    expect(p('Call 17:45').dueTime).toBe('17:45');
    expect(p('Lunch noon').dueTime).toBe('12:00');
    expect(p('Call 12am').dueTime).toBe('00:00');
    expect(p('Call tonight')).toMatchObject({ due: '2026-12-02', dueTime: '20:00', title: 'Call' });
    expect(p('Stand-up 9am').due).toBe('2026-12-03'); // 9 AM already passed today -> tomorrow
    expect(p('Stand-up 4pm').due).toBe('2026-12-02');
  });

  it('understands priority, tags, category and repeats', () => {
    expect(p('Fix server !!!').priority).toBe('urgent');
    expect(p('Fix server !!').priority).toBe('high');
    expect(p('Fix server !low').priority).toBe('low');
    expect(p('Fix server !2').priority).toBe('high');
    expect(p('Read #exam #Biology').tags).toEqual(['exam', 'biology']);
    expect(p('Water plants every day')).toMatchObject({ title: 'Water plants', recurrence: 'daily', due: '2026-12-02' });
    expect(p('Team sync every monday 10am')).toMatchObject({ title: 'Team sync', recurrence: 'weekly', due: '2026-12-07', dueTime: '10:00' });
    expect(p('Trading journal weekdays 8pm')).toMatchObject({ recurrence: 'weekdays', dueTime: '20:00' });
    expect(p('Pay electricity monthly on 5/1')).toMatchObject({ title: 'Pay electricity', recurrence: 'monthly', due: '2027-01-05' });
  });

  it('avoids common false matches', () => {
    expect(p('Call May about the offer')).toMatchObject({ title: 'Call May about the offer', due: '' });
    expect(p('Buy sun cream')).toMatchObject({ title: 'Buy sun cream', due: '' });
    expect(p('Buy 2 apples')).toMatchObject({ title: 'Buy 2 apples', dueTime: '' });
    expect(p('Email bob@example.com today').title).toBe('Email bob@example.com');
    expect(p('Read "Tomorrow and Tomorrow" friday')).toMatchObject({ title: 'Read Tomorrow and Tomorrow', due: '2026-12-04' });
    expect(p('Meet at the cafe').title).toBe('Meet at the cafe');
  });
});
