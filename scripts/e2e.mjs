// End-to-end smoke test: loads the built extension (dist/) into a real Chrome
// with a throwaway profile and exercises the service worker, the floating
// notes on a web page, the quick-task form and the hub pages.
//
//   npm run build && node scripts/e2e.mjs
//
// Set CHROME_PATH if Chrome is not in its default location.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const candidates = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
].filter(Boolean);
const executablePath = candidates.find((p) => fs.existsSync(p));
if (!executablePath) throw new Error('Chrome not found. Set CHROME_PATH.');

const results = [];
const problems = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? `  — ${detail}` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value || Date.now() > end) return value;
    await wait(100);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Test page ${req.url}</title><body style="height:2000px"><h1>Test page</h1><p id="p">Some text to select on ${req.url}</p></body>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'task-mark-stickynote-e2e-'));
const browser = await puppeteer.launch({ executablePath, headless: true, pipe: true, enableExtensions: true, userDataDir: profile, args: [...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--no-first-run', '--no-default-browser-check'] });

try {
  // A tab that is already open when the extension is installed or updated.
  const earlyPage = await browser.newPage();
  await earlyPage.goto(`${base}/opened-before-install`);
  const id = await browser.installExtension(dist);
  check('extension installs', !!id, id);

  const workerTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes(id), { timeout: 10000 });
  const worker = await workerTarget.worker();
  worker.on('console', (m) => m.type() === 'error' && problems.push(`worker: ${m.text()}`));
  const sw = (fn, ...args) => worker.evaluate(fn, ...args);
  const records = () => sw(async () => Object.entries(await chrome.storage.local.get(null)).filter(([k]) => k.startsWith('r:')).map(([, v]) => v));

  check('service worker starts', true);
  const commands = await sw(() => chrome.commands.getAll());
  check('five keyboard commands registered, including the side panel', commands.length === 5 && commands.some((c) => c.name === 'open-side-panel'), commands.map((c) => `${c.name}=${c.shortcut || 'unset'}`).join(', '));
  const alarms = await until(async () => {
    const all = await sw(() => chrome.alarms.getAll());
    return all.some((a) => a.name === 'sync') && all.some((a) => a.name === 'maintenance') ? all : null;
  });
  check('sync and maintenance alarms scheduled', !!alarms);

  // ---- a tab opened before the install gets the content script without a reload ----
  await earlyPage.bringToFront();
  const earlyTab = await sw(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  const earlyAnswers = await until(() => sw((tabId) => chrome.tabs.sendMessage(tabId, { type: 'jh-ping' }).catch(() => null), earlyTab));
  check('a tab opened before the install works without reloading it', !!earlyAnswers);
  await earlyPage.close();

  // ---- floating note on a web page ----
  const page = await browser.newPage();
  page.on('pageerror', (e) => problems.push(`page: ${e.message}`));
  await page.goto(`${base}/article?x=1`);
  await wait(400);
  const send = (message) => sw(async (msg, urlPrefix) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url?.startsWith(urlPrefix)) ?? tabs.find((t) => t.active);
    return chrome.tabs.sendMessage(tab.id, msg);
  }, message, base);

  check('page with no notes gets no injected UI', await page.evaluate(() => !document.querySelector('jot-hub-notes')));
  check('content script answers a message', (await send({ type: 'jh-new-note', text: 'Captured selection' })) === true);
  const noteSel = () => page.evaluate(() => document.querySelector('jot-hub-notes')?.shadowRoot?.querySelectorAll('.note').length ?? 0);
  check('sticky note appears on the page', (await until(async () => (await noteSel()) === 1)) === true);
  check('selected text is captured into the note', await page.evaluate(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('.body blockquote')?.textContent === 'Captured selection'));

  // type into the note (the editor is focused after creation)
  await page.keyboard.type('Typed on the page');
  const stored = await until(async () => (await records()).find((r) => r.type === 'note' && r.text.includes('Typed on the page')));
  check('typing auto-saves to storage', !!stored, stored ? `scope=${stored.scope} url=${stored.url}` : '');
  check('note is attached to this page', stored?.scope === 'page' && stored?.url === `${base}/article?x=1`);

  // checklist button inside the shadow root
  await page.evaluate(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('button[title="Checklist"]').click());
  await page.keyboard.type('todo item');
  const withList = await until(async () => (await records()).find((r) => r.type === 'note' && r.html.includes('class="checklist"')));
  check('formatting toolbar works inside the page', !!withList);

  // drag by the header
  const box = await page.evaluate(() => {
    const r = document.querySelector('jot-hub-notes').shadowRoot.querySelector('.head .grip').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x - 200, box.y + 120, { steps: 6 });
  await page.mouse.up();
  const moved = await until(async () => (await records()).find((r) => r.type === 'note' && r.pos && Math.abs(r.pos.y - (box.y + 120)) < 40));
  check('dragging moves the note and saves its position', !!moved, moved ? JSON.stringify(moved.pos) : '');

  // persistence across reload, and scoping to the page
  await page.reload();
  check('note reappears after reloading the page', (await until(async () => (await noteSel()) === 1)) === true);
  check('text survives the reload', await page.evaluate(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('.body').innerText.includes('Typed on the page')));
  await page.goto(`${base}/other-page`);
  await wait(600);
  check('note does not show on a different page', (await noteSel()) === 0);

  // ---- quick task from a page ----
  check('quick-task form opens', (await send({ type: 'jh-quick-task', text: 'Follow up on this article' })) === true);
  await until(() => page.evaluate(() => !!document.querySelector('jot-hub-notes')?.shadowRoot?.querySelector('form.card')));
  await page.evaluate(() => {
    const form = document.querySelector('jot-hub-notes').shadowRoot.querySelector('form.card');
    [...form.querySelectorAll('button')].find((b) => b.textContent === 'Tomorrow').click();
    form.requestSubmit();
  });
  const task = await until(async () => (await records()).find((r) => r.type === 'task'));
  check('quick task is saved with its source page', task?.title === 'Follow up on this article' && task?.sourceUrl === `${base}/other-page` && !!task?.due, task ? `due=${task.due} reminder=${task.reminder}` : '');
  const reminderAlarm = await until(async () => (await sw(() => chrome.alarms.getAll())).find((a) => a.name === 'reminder'), 5000);
  check('a reminder alarm is scheduled for the task', !!reminderAlarm, reminderAlarm ? new Date(reminderAlarm.scheduledTime).toLocaleString() : '');

  // ---- hub pages ----
  for (const file of ['app.html', 'popup.html', 'panel.html']) {
    const hub = await browser.newPage();
    const errors = [];
    hub.on('pageerror', (e) => errors.push(e.message));
    hub.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await hub.goto(`chrome-extension://${id}/${file}#/notes`);
    const loaded = await until(() => hub.evaluate(() => document.querySelectorAll('.note-card').length === 1), 6000);
    check(`${file} loads and shows the note made on the page`, !!loaded && errors.length === 0, errors.join(' | '));
    if (file === 'app.html') {
      await hub.evaluate(() => (location.hash = '#/tasks'));
      const seen = await until(() => hub.evaluate(() => [...document.querySelectorAll('.task-title')].some((e) => e.textContent === 'Follow up on this article')));
      check('hub lists the task created from the page', !!seen);
      // complete it in the hub, then confirm the stored record changed
      await hub.evaluate(() => document.querySelector('.task-row .check').click());
      const done = await until(async () => (await records()).find((r) => r.type === 'task' && r.status === 'completed'));
      check('completing a task in the hub saves to storage', !!done);
      // a hub edit reaches the open web page live
      await page.goto(`${base}/article?x=1`);
      await until(async () => (await noteSel()) === 1);
      await hub.evaluate(() => (location.hash = '#/notes'));
      await until(() => hub.evaluate(() => !!document.querySelector('.note-card')));
      await hub.evaluate(() => document.querySelector('.note-card').click());
      await until(() => hub.evaluate(() => !!document.querySelector('.editor-title')));
      await hub.type('.editor-title', 'Renamed in hub');
      const live = await until(() => page.evaluate(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('.title').value === 'Renamed in hub'));
      check('editing in the hub updates the floating note live', !!live);
    } else {
      // the task editor must fit a small window and scroll down to its last controls
      await hub.setViewport({ width: file === 'popup.html' ? 500 : 340, height: 600 });
      const fits = await until(() => hub.evaluate(() => {
        const bar = document.querySelector('.quick-bar');
        const last = bar && [...bar.children].at(-1).getBoundingClientRect();
        return bar && document.documentElement.scrollWidth <= innerWidth && last.right <= innerWidth ? { width: innerWidth } : null;
      }));
      check(`${file} top bar fits without sideways scrolling`, !!fits, fits ? `${fits.width}px wide` : '');
      await hub.evaluate(() => (location.hash = '#/tasks'));
      const opened = await until(() => hub.evaluate(() => {
        const button = [...document.querySelectorAll('button')].find((b) => /new task/i.test(b.textContent));
        button?.click();
        return !!button;
      }));
      if (!opened) throw new Error(`${file}: New task button not found`);
      await until(() => hub.evaluate(() => !!document.querySelector('.overlay.side .modal-body')));
      const fit = await hub.evaluate(async () => {
        const modal = document.querySelector('.overlay.side .modal');
        const body = modal.querySelector('.modal-body');
        body.scrollTop = body.scrollHeight;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const last = [...body.querySelectorAll('button')].at(-1).getBoundingClientRect();
        return { modalH: Math.round(modal.getBoundingClientRect().height), scrolls: body.scrollHeight > body.clientHeight && body.scrollTop > 0, lastVisible: last.bottom <= innerHeight && last.top >= 0 };
      });
      check(`${file} task editor fits the window and scrolls`, fit.modalH <= 600 && fit.scrolls && fit.lastVisible, `height=${fit.modalH}`);
      await hub.keyboard.press('Escape');
    }
    await hub.close();
  }

  // ---- removing a note from the page, from the note itself ----
  const shadow = (fn) => page.evaluate(fn);
  await shadow(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('button[aria-label="More options"]').click());
  const menuInfo = await shadow(() => {
    const root = document.querySelector('jot-hub-notes').shadowRoot;
    const items = [...root.querySelectorAll('.menu .item')];
    const last = items.at(-1).getBoundingClientRect();
    const hit = root.elementFromPoint(last.x + 10, last.y + last.height / 2);
    return { labels: items.map((i) => i.textContent), lastReachable: hit === items.at(-1), inWindow: last.bottom <= innerHeight };
  });
  check('note menu shows every option without being cut off', menuInfo.lastReachable && menuInfo.inWindow && menuInfo.labels.includes('Remove from page (keep note)') && menuInfo.labels.includes('Delete note'), menuInfo.labels.join(' / '));
  await shadow(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('button[aria-label="Remove from this page"]').click());
  check('close button removes the note from the page', (await until(async () => (await noteSel()) === 0)) === true);
  const kept = await until(async () => (await records()).find((r) => r.type === 'note' && r.scope === 'none' && !r.deletedAt));
  check('the removed note is kept in the hub', !!kept);
  await shadow(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('.toast button').click());
  check('Undo puts the note back on the page', (await until(async () => (await noteSel()) === 1)) === true);

  // ---- side panel: the shortcut toggles it, which relies on knowing where it is open ----
  const panelHost = await browser.newPage();
  await panelHost.goto(`chrome-extension://${id}/app.html`);
  await until(() => panelHost.evaluate(() => !!document.querySelector('button[aria-label="Keep open in the side panel"]')));
  const hostWindow = await sw(async () => (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id);
  await panelHost.click('button[aria-label="Keep open in the side panel"]'); // a real click, so Chrome allows opening
  const trackedOpen = await until(async () => {
    const stored = (await sw(() => chrome.storage.session.get('jh-panel-windows')))['jh-panel-windows'] ?? [];
    return stored.includes(hostWindow) ? stored : null;
  });
  check('opening the side panel is tracked for its window', !!trackedOpen);
  await sw((w) => chrome.sidePanel.close({ windowId: w }), hostWindow);
  const trackedClosed = await until(async () => {
    const stored = (await sw(() => chrome.storage.session.get('jh-panel-windows')))['jh-panel-windows'] ?? [];
    const panels = await sw(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length);
    return !stored.includes(hostWindow) && panels === 0;
  });
  check('closing the side panel is tracked too', !!trackedClosed);
  await panelHost.close().catch(() => {});

  // ---- reminder alerts: pop-up window, sound, snooze, test button ----
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const dueTask = {
    id: 'e2e-due', type: 'task', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null,
    title: 'Pay the electricity bill', description: 'Before the office closes.', start: '',
    due: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, dueTime: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    priority: 'urgent', category: '', tags: [], status: 'pending', completedAt: null, recurrence: 'none',
    subtasks: [], noteIds: [], reminder: 0, favorite: false, sourceUrl: '',
  };
  await sw((t) => chrome.storage.local.set({ ['r:' + t.id]: t }), dueTask);
  const alertTarget = await browser.waitForTarget((t) => t.url().endsWith('/alert.html'), { timeout: 8000 }).catch(() => null);
  const alertPage = await alertTarget?.page();
  const alertTitle = await until(() => alertPage?.evaluate(() => document.querySelector('.card h2')?.textContent));
  const alertWindow = await sw(async () => (await chrome.windows.getAll()).find((w) => w.type === 'popup'));
  check('a due task opens a reminder window in front', alertTitle === 'Pay the electricity bill' && !!alertWindow?.focused, alertWindow ? `${alertWindow.width}x${alertWindow.height}` : 'no window');
  const chime = await until(() => sw(() => chrome.runtime.sendMessage({ target: 'jh-offscreen', action: 'status' }).catch(() => null)).then((r) => (r?.playing ? r : null)));
  check('the reminder chime plays', !!chime?.playing);
  const notified = await until(() => sw(() => chrome.notifications.getAll()).then((n) => ('task:e2e-due' in n ? n : null)));
  check('a system notification is shown as well', !!notified);
  await alertPage.evaluate(() => document.querySelector('.chip').click());
  const snoozed = await until(async () => {
    const s = await sw(() => chrome.storage.local.get('local:snoozes'));
    const alarm = await sw(() => chrome.alarms.get('reminder'));
    return s['local:snoozes']?.['e2e-due'] && alarm ? Math.round((alarm.scheduledTime - Date.now()) / 60000) : null;
  });
  const quiet = await until(() => sw(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length === 0));
  const windowGone = await until(async () => !(await browser.targets()).some((t) => t.url().endsWith('/alert.html')));
  check('Snooze stops the sound, closes the window and reschedules', snoozed === 5 && !!quiet && !!windowGone, `next alert in ${snoozed} min`);
  const settingsPage = await browser.newPage();
  await settingsPage.goto(`chrome-extension://${id}/app.html#/settings`);
  const testButton = await until(() => settingsPage.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 'Send test reminder');
    b?.click();
    return !!b;
  }));
  if (!testButton) throw new Error('Send test reminder button not found');
  const testTarget = await browser.waitForTarget((t) => t.url().endsWith('/alert.html'), { timeout: 8000 }).catch(() => null);
  const testPage = await testTarget?.page();
  const testText = await until(() => testPage?.evaluate(() => document.querySelector('.card h2')?.textContent));
  await testPage?.evaluate(() => document.querySelector('.btn.primary').click());
  const testGone = await until(async () => !(await browser.targets()).some((t) => t.url().endsWith('/alert.html')));
  check('Test reminder opens and closes the reminder window', testText === 'This is a test reminder' && !!testGone);
  await settingsPage.close();

  // ---- pasting a screenshot into a floating note ----
  await page.bringToFront();
  const pasted = await page.evaluate(async () => {
    const body = document.querySelector('jot-hub-notes').shadowRoot.querySelector('.body');
    const c = document.createElement('canvas');
    c.width = 2400;
    c.height = 1400;
    const g = c.getContext('2d');
    g.fillStyle = '#eef';
    g.fillRect(0, 0, 2400, 1400);
    g.fillStyle = '#333';
    g.font = '40px sans-serif';
    for (let i = 0; i < 20; i++) g.fillText(`Line ${i} of a screenshot`, 60, 80 + i * 60);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    body.focus();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
    body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  });
  const shownImage = await until(() => page.evaluate(() => {
    const img = document.querySelector('jot-hub-notes').shadowRoot.querySelector('.body img');
    return img?.complete && img.naturalWidth ? { width: img.naturalWidth, webp: img.src.startsWith('data:image/webp') } : null;
  }));
  const savedImage = await until(async () => (await records()).some((r) => r.type === 'note' && !r.deletedAt && r.html.includes('<img src="data:image/webp')));
  check('a pasted screenshot appears in the note, is shrunk, and is saved', !!pasted && shownImage?.width === 1600 && shownImage.webp && !!savedImage, shownImage ? `${shownImage.width}px wide` : '');

  // ---- multi-select: move several notes to the trash at once, then Undo ----
  const bulk = await browser.newPage();
  await bulk.goto(`chrome-extension://${id}/app.html#/notes`);
  const pressButton = (label) => bulk.evaluate((text) => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().startsWith(text) && !x.disabled);
    b?.click();
    return !!b;
  }, label);
  await until(() => bulk.evaluate(() => document.querySelectorAll('.note-card').length > 0));
  const liveNotes = async () => (await records()).filter((r) => r.type === 'note' && !r.deletedAt && !r.purged).length;
  const before = await liveNotes();
  await pressButton('Select');
  await until(() => pressButton('Select all'));
  await pressButton('Move to trash');
  const allTrashed = await until(async () => (await liveNotes()) === 0);
  await until(() => pressButton('Undo'));
  const allBack = await until(async () => (await liveNotes()) === before);
  check('Select all moves every note to the trash, and Undo brings them back', !!allTrashed && !!allBack, `${before} notes`);
  await bulk.close();

  // ---- v2.4 features: quick-add, board, focus timer, briefing, highlights ----
  const hub2 = await browser.newPage();
  await hub2.goto(`chrome-extension://${id}/app.html#/tasks`);
  await until(() => hub2.evaluate(() => !!document.querySelector('input[aria-label="Quick add task"]')));
  await hub2.type('input[aria-label="Quick add task"]', 'Pay rent tomorrow 6pm !urgent #home @Personal');
  await hub2.keyboard.press('Enter');
  const quickTask = await until(async () => (await records()).find((r) => r.type === 'task' && r.title === 'Pay rent'));
  check('smart quick-add fills in date, time, priority, tag and category', quickTask?.dueTime === '18:00' && quickTask.priority === 'urgent' && quickTask.tags.includes('home') && quickTask.category === 'Personal' && !!quickTask.due, quickTask ? `${quickTask.due} ${quickTask.dueTime}` : '');

  await hub2.evaluate(() => [...document.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'Board').click());
  await until(() => hub2.evaluate(() => !!document.querySelector('.board-card')));
  await hub2.evaluate(() => [...document.querySelectorAll('.board-card')].find((c) => c.textContent.includes('Pay rent')).querySelector('[aria-label="Move to In progress"]').click());
  const boardMoved = await until(async () => (await records()).find((r) => r.id === quickTask.id && r.status === 'in_progress'));
  check('board view moves a task to In progress', !!boardMoved);

  await hub2.evaluate((taskId) => chrome.runtime.sendMessage({ type: 'focus-start', taskId, mode: 'focus' }), quickTask.id);
  const badge = await until(() => sw(() => chrome.action.getBadgeText({})).then((text) => (text.endsWith('m') ? text : null)));
  const chip = await until(() => hub2.evaluate(() => document.querySelector('.focus-chip')?.textContent));
  await hub2.evaluate(() => chrome.runtime.sendMessage({ type: 'focus-stop' }));
  const cleared = await until(() => sw(() => chrome.action.getBadgeText({})).then((text) => text === ''));
  check('focus timer shows a countdown and a toolbar badge, and stops', !!badge && !!chip && !!cleared, `badge ${badge}`);

  await hub2.evaluate(() => chrome.runtime.sendMessage({ type: 'briefing-now' }));
  const briefTarget = await browser.waitForTarget((t) => t.url().endsWith('/alert.html'), { timeout: 8000 }).catch(() => null);
  const briefPage = await briefTarget?.page();
  const briefText = await until(() => briefPage?.evaluate(() => document.querySelector('.briefing h2')?.textContent));
  await briefPage?.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Got it').click());
  check('morning briefing preview opens and closes', !!briefText?.includes('your day'));
  await hub2.close();

  const hlPage = await browser.newPage();
  await hlPage.goto(`${base}/highlight-me`);
  await until(() => hlPage.evaluate(() => !!document.getElementById('p')));
  await hlPage.bringToFront();
  const hlTab = await sw(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  await until(() => sw((tabId) => chrome.tabs.sendMessage(tabId, { type: 'jh-ping' }).catch(() => null), hlTab));
  await hlPage.evaluate(() => {
    const text = document.getElementById('p').firstChild;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 9);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await sw((tabId) => chrome.tabs.sendMessage(tabId, { type: 'jh-highlight' }), hlTab);
  const marked = await until(() => hlPage.evaluate(() => document.querySelector('mark[data-jh-hl]')?.textContent));
  const hlNote = await until(async () => (await records()).find((r) => r.type === 'note' && r.highlights?.length === 1));
  await hlPage.reload();
  const restored = await until(() => hlPage.evaluate(() => document.querySelector('mark[data-jh-hl]')?.textContent), 8000);
  check('highlighting text saves it and restores it after a reload', marked === 'Some text' && !!hlNote && restored === 'Some text', hlNote?.title ?? '');
  await hlPage.close();

  // ---- copying: the Copy note button, and copying from a floating note on a page that blocks copying ----
  await browser.defaultBrowserContext().overridePermissions(`chrome-extension://${id}`, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  await browser.defaultBrowserContext().overridePermissions(base, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  const copyHub = await browser.newPage();
  const someNote = (await records()).find((r) => r.type === 'note' && !r.deletedAt && r.text.trim());
  await copyHub.goto(`chrome-extension://${id}/app.html#/notes/${someNote.id}`);
  await until(() => copyHub.evaluate(() => !!document.querySelector('button[aria-label="Copy note"]')));
  await copyHub.evaluate(() => navigator.clipboard.writeText('OLD'));
  await copyHub.click('button[aria-label="Copy note"]');
  const copiedNote = await until(() => copyHub.evaluate(() => navigator.clipboard.readText()).then((t) => (t !== 'OLD' ? t : null)));
  check('Copy note puts the note on the clipboard', !!copiedNote && copiedNote.includes(someNote.text.trim().split('\n')[0]));
  await copyHub.close();

  const blocker = await browser.newPage();
  await blocker.goto(`${base}/blocks-copy`);
  await blocker.evaluate(() => {
    document.addEventListener('copy', (e) => e.preventDefault(), true);
    document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') e.preventDefault(); }, true);
  });
  await blocker.bringToFront();
  const blockTab = await sw(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  await until(() => sw((tabId) => chrome.tabs.sendMessage(tabId, { type: 'jh-ping' }).catch(() => null), blockTab));
  await sw((tabId) => chrome.tabs.sendMessage(tabId, { type: 'jh-new-note', text: '' }), blockTab);
  await until(() => blocker.evaluate(() => !!document.querySelector('jot-hub-notes')?.shadowRoot?.querySelector('.body')));
  await blocker.evaluate(() => navigator.clipboard.writeText('OLD'));
  await blocker.evaluate(() => document.querySelector('jot-hub-notes').shadowRoot.querySelector('.body').focus());
  await blocker.keyboard.type('Copy me please');
  await blocker.keyboard.down('Control');
  await blocker.keyboard.press('KeyA');
  await blocker.keyboard.press('KeyC');
  await blocker.keyboard.up('Control');
  const copiedFromPage = await until(() => blocker.evaluate(() => navigator.clipboard.readText()).then((t) => (t !== 'OLD' ? t : null)));
  check('copying from a floating note works even on a page that blocks copying', copiedFromPage === 'Copy me please', JSON.stringify(copiedFromPage));
  await blocker.close();

  // ---- sync stays off (and harmless) without an account ----
  const status = await sw(async () => (await chrome.storage.local.get('local:syncStatus'))['local:syncStatus'] ?? { state: 'off' });
  check('cloud sync is off until the user signs in', status.state === 'off');
  check('no runtime errors', problems.length === 0, problems.join(' | '));
} finally {
  await browser.close();
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
