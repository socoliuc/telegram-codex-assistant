import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state.mjs';
import { Assistant } from '../src/assistant.mjs';
import { DesktopMonitor } from '../src/desktop.mjs';
import { Inbox } from '../src/inbox.mjs';
import { Telegram } from '../src/telegram.mjs';
import { DesktopTools } from '../src/desktop-tools.mjs';

const projectRoot = process.platform === 'win32' ? 'D:\\' : '/';
const projectA = process.platform === 'win32' ? 'D:\\a' : '/tmp/tg-projects/a';
const projectB = process.platform === 'win32' ? 'D:\\b' : '/tmp/tg-projects/b';
const unrelatedRoot = process.platform === 'win32' ? 'E:\\unrelated-folder-with-a-long-name' : '/tmp/unrelated-folder-with-a-long-name';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-controls-'));
  const store = new StateStore(join(dir, 'state.json'));
  store.data.owner = { userId: 1, chatId: 1 };
  const calls = [], sent = [], native = [], submissions = [], histories = new Map();
  let clock = Date.now(), update = 100;
  const rpc = new EventEmitter();
  rpc.respond = (id, value) => native.push({ id, value });
  rpc.reject = id => native.push({ rejected: id });
  rpc.call = async (method, params) => { native.push({ method, params }); return {}; };
  const telegram = { token: 'TEST_SECRET', async call(method, params) { calls.push({ method, params }); return true; },
    async send(chat, text, keyboard, onDelivered, options) {
      const message = { message_id: sent.length + 1, chat: { id: 1, type: 'private' } };
      sent.push({ text, keyboard, message, options }); onDelivered?.(message); return [message];
    } };
  const projects = [{ id: 'a', name: 'Project A', roots: [projectA] }, { id: 'b', name: 'Project B', roots: [projectB] }];
  const assistant = new Assistant({ store, telegram, rpc, projects, workspace: dir });
  assistant.classifyMessage = async () => ({ projectId: null });
  const inbox = assistant.controls.inbox; inbox.now = () => clock;
  const tools = { async list() { return [...histories.values()].map(h => ({ ...h.thread, status: h.thread.status.type })); },
    async poll(targets) { return { polls: targets.map(t => { const h = histories.get(t.threadId), cursor = JSON.stringify(h); return { thread: { id: t.threadId, status: h.thread.status }, latestTurn: h.turns[0], cursor, changed: cursor !== t.afterCursor }; }) }; },
    async read(id) { return structuredClone(histories.get(id)); },
    async send(id, text) { submissions.push({ id, text }); return { status: 'sent' }; } };
  const monitor = new DesktopMonitor({ tools, store, send: assistant.send.bind(assistant), loadProjects: () => projects, controls: assistant.controls, minimumScanMs: 0, now: () => clock });
  assistant.desktop = monitor;
  const put = (id, kind = 'completion') => {
    const question = kind === 'input';
    const h = { thread: { id, title: 'Task ' + id, cwd: projectA, hostId: 'local', updatedAt: clock, status: { type: question ? 'active' : 'idle' } },
      turns: [{ id: 'turn-' + id, status: question ? 'inProgress' : 'completed', startedAt: Date.now() / 1000 + 1,
        ...(question ? {} : { completedAt: clock / 1000 }),
        items: [{ type: 'agentMessage', id: question ? 'call_' + id : 'msg_' + id, phase: 'final_answer', text: question ? 'Which color?' : 'Finished the requested work.' }] }] };
    histories.set(id, h); return h;
  };
  const scan = async () => { for (const row of Object.values(store.data.desktopWatch.threads)) row.checkedAt = 0; await monitor.scan();
    await Promise.allSettled([...(assistant.controls.pendingDeliveries || [])]); };
  const nextUpdate = () => { update = Math.max(update, store.data.offset); return update++; };
  const callback = (data, message = sent.at(-1)?.message, userId = 1) => assistant.handleUpdate({ update_id: nextUpdate(), callback_query: { id: 'cb' + update, data, from: { id: userId }, message } });
  const say = (text, messageId) => assistant.handleUpdate({ update_id: update++, message: { text, from: { id: 1 }, chat: { id: 1, type: 'private' }, ...(messageId ? { reply_to_message: { message_id: messageId } } : {}) } });
  return { dir, store, assistant, inbox, tools, monitor, sent, calls, native, submissions, put, scan, callback, say,
    advance(ms) { clock += ms; }, time(at) { clock = at; },
    cleanup() { assistant.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const answerButtons = message => message.keyboard.inline_keyboard.flat().filter(b => b.callback_data?.startsWith('ctl:answer:'));

test('Windows Auto keeps active completions inbox-only and resumes with new work and pending questions', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    const inputAt = f.inbox.now();
    c.activity.readPresence = () => ({ observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false });
    c.activity.refresh(); f.advance(10 * 60_000);
    f.put('active-completion'); f.put('active-question', 'input'); await f.scan();
    const completion = f.inbox.list('updates')[0], question = f.inbox.list()[0];
    assert.equal(completion.delivery, 'inbox'); assert.ok(completion.presenceSuppressedAt);
    assert.equal(question.delivery, 'held');
    f.advance(20 * 60_000); await f.scan(); await c.flushHeld();
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /active-question/);
    assert.equal(completion.delivery, 'inbox');
    f.advance(1); f.put('new-away-completion'); await f.scan();
    assert.equal(f.sent.length, 2); assert.match(f.sent[1].text, /new-away-completion/);
    await c.item(completion.id); assert.equal(f.sent.length, 3, 'explicit Details still works');
    assert.equal(f.store.data.desktopReplies[f.sent[2].message.message_id].threadId, 'active-completion');
  } finally { f.cleanup(); }
});

test('Windows Auto suppresses recovered held, digest and late-discovered active completions without changing routes', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    const inputAt = f.inbox.now();
    c.activity.readPresence = () => ({ observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false });
    c.activity.refresh(); f.advance(10 * 60_000);
    const sourceAt = f.inbox.now();
    const held = f.inbox.observe('recovered-active', { source: 'desktop', kind: 'completion', sourceAt,
      route: { threadId: 'source-a', projectId: 'a' }, text: 'Completed while active', delivery: 'held' });
    const digest = f.inbox.observe('digest-active', { source: 'desktop', kind: 'completion', sourceAt,
      route: { threadId: 'source-b', projectId: 'b' }, text: 'Digest while active', delivery: 'digest', digestAt: f.inbox.now() });
    const routes = [structuredClone(held.route), structuredClone(digest.route)];
    f.advance(20 * 60_000); held.observedAt = digest.observedAt = f.inbox.now();
    f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
    await c.flushHeld(); await c.flush();
    const late = f.inbox.observe('late-active', { source: 'desktop', kind: 'completion', sourceAt,
      route: { threadId: 'source-c' }, text: 'Discovered after idle' });
    await c.notify(late);
    for (const item of [held, digest, late]) { assert.equal(item.delivery, 'inbox'); assert.ok(item.presenceSuppressedAt); assert.equal(item.status, 'open'); }
    assert.deepEqual([held.route, digest.route], routes); assert.equal(f.sent.length, 0);
  } finally { f.cleanup(); }
});

test('image preparation requires a new Windows sample before sending when the owner returned in another app', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    const inputAt = f.inbox.now(); f.advance(30 * 60_000 + 1);
    let sample = { observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false }, refreshes = 0;
    c.activity.readPresence = () => sample; c.activity.refresh();
    c.activity.waitForPresence = async at => { refreshes++; sample = { observedAt: at, lastInputAt: at, locked: false }; };
    const item = f.inbox.observe('windows-during-image', { source: 'desktop', kind: 'completion', label: 'A',
      sourceAt: f.inbox.now(),
      route: { threadId: 'windows-image' }, text: 'Image result', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)` });
    let began; const waiting = new Promise(resolve => { began = resolve; });
    f.tools.read = async () => { began(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'windows-image', cwd: f.dir } }); }); };
    pending = c.notify(item); await waiting; f.advance(100); release(); await pending;
    assert.equal(f.sent.length, 0, 'a cached pre-return Windows sample is insufficient');
    assert.equal(refreshes, 1); assert.equal(item.delivery, 'inbox'); assert.ok(item.presenceSuppressedAt);
  } finally { release?.(); await pending; f.cleanup(); }
});

test('direct Telegram and Always-send image results never wait for Automatic Windows presence', async () => {
  for (const direct of [true, false]) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode(direct ? 'auto' : 'always');
      let waits = 0; c.activity.waitForPresence = async () => { waits++; };
      f.tools.read = async () => ({ thread: { id: 'image-direct', cwd: f.dir } });
      const item = f.inbox.observe('image-bypass', { source: 'desktop', kind: 'completion',
        route: { threadId: 'image-direct', direct }, text: 'Image reply', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)` });
      await c.notify(item); assert.equal(f.sent.length, 1); assert.equal(item.delivery, 'delivered');
      assert.equal(waits, 0, 'this result bypasses Automatic presence');
    } finally { f.cleanup(); }
  }
});

test('a Windows return during awaited cleanup prevents a queued digest from sending', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    const inputAt = f.inbox.now(); f.advance(30 * 60_000 + 1);
    let sample = { observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false };
    c.activity.readPresence = () => sample; c.activity.refresh();
    f.inbox.data.settings.routine = 'digest';
    const item = f.inbox.observe('cleanup-digest', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'digest-source' }, text: 'Queued while away', delivery: 'digest', digestAt: f.inbox.now() });
    let returned = false, waits = 0;
    c.flushCleanup = async () => { f.advance(100); returned = true; };
    c.activity.waitForPresence = async at => { waits++; if (returned) sample = { observedAt: at, lastInputAt: at, locked: false }; };
    await c.flush(); assert.equal(f.sent.length, 0, 'cleanup may await long enough for new Windows input');
    assert.equal(waits, 1, 'the cached pre-cleanup sample must be replaced');
    assert.equal(c.activity.status().blocked, true);
    f.advance(30 * 60_000); sample = { ...sample, observedAt: f.inbox.now() }; item.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 0);
  } finally { f.cleanup(); }
});

test('shutdown during the post-cleanup sample wait leaves an unattempted digest queued', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000 + 1);
    const item = f.inbox.observe('shutdown-digest', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'queued-digest' }, text: 'Fresh result', delivery: 'digest', digestAt: f.inbox.now() });
    c.activity.waitForPresence = async () => { f.assistant.beginShutdown(); };
    await c.flush(); assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('a late completion with no authoritative source time stays inbox-only in Auto', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000 + 1);
    const item = f.inbox.observe('unknown-completion-time', { source: 'desktop', kind: 'completion',
      route: { threadId: 'late-unknown' }, text: 'Finished at an unknown time' });
    await c.notify(item); assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'inbox');
    await c.item(item.id); assert.equal(f.sent.length, 1, 'explicit Details is still available');
  } finally { f.cleanup(); }
});

test('a plain-text Auto completion waits for Windows input newer than its cached sample', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); const inputAt = f.inbox.now(); f.advance(30 * 60_000 + 1);
    let sample = { observedAt: f.inbox.now() - 1000, lastInputAt: inputAt, locked: false }, waits = 0;
    c.activity.readPresence = () => sample;
    c.activity.waitForPresence = async at => { waits++; sample = { observedAt: at, lastInputAt: at, locked: false }; };
    const item = f.inbox.observe('plain-after-return', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'plain-return' }, text: 'Fresh plain result' });
    await c.notify(item); assert.equal(f.sent.length, 0); assert.equal(waits, 1); assert.equal(item.delivery, 'inbox');
  } finally { f.cleanup(); }
});

test('scheduled reminders recheck Windows input reported during cleanup', async () => {
  const f = fixture(); try {
    f.put('cleanup-reminder', 'input'); await f.scan(); const item = f.inbox.list()[0]; f.inbox.snooze(item.id);
    const c = f.assistant.controls; c.activity.setMode('auto'); const inputAt = f.inbox.now(); f.advance(60 * 60_000);
    let sample = { observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false };
    c.activity.readPresence = () => sample; c.activity.refresh();
    item.observedAt = f.inbox.now(); f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
    c.flushCleanup = async () => { sample = { observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: false }; };
    await c.flush(); assert.equal(f.sent.length, 1); assert.equal(item.reminder, 'pending');
  } finally { f.cleanup(); }
});

test('a digest observation that expires during the fresh-sample wait cannot be sent', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const oldObservation = f.inbox.now() - 118_000;
    const item = f.inbox.observe('expired-during-wait', { source: 'desktop', kind: 'completion', sourceAt: oldObservation,
      createdAt: oldObservation, route: { threadId: 'expiring-digest' }, text: 'Needs a fresh observation', delivery: 'digest', digestAt: f.inbox.now() });
    item.observedAt = oldObservation;
    c.activity.waitForPresence = async () => { f.advance(3000); };
    await c.flush(); assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('changed delivery preferences take effect while an Auto alert awaits Windows presence', async () => {
  for (const changed of ['inbox', 'digest', 'mute']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      c.activity.waitForPresence = async () => {
        if (changed === 'mute') f.inbox.data.settings.mutedProjects = ['a'];
        else f.inbox.data.settings.routine = changed;
      };
      const item = f.inbox.observe('preference-during-wait', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'preference-source', projectId: 'a' }, text: 'Fresh result' });
      await c.notify(item); assert.equal(f.sent.length, 0); assert.equal(item.delivery, changed === 'digest' ? 'digest' : 'inbox');
    } finally { f.cleanup(); }
  }
});

test('a digest becoming due during quiet-hours evaluation waits until the next eligibility snapshot', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const item = f.inbox.observe('newly-due-digest', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'due-source' }, text: 'Fresh result', delivery: 'digest', digestAt: f.inbox.now() + 1 });
    f.inbox.quietNow = () => { f.advance(2); return false; };
    await c.flush(); assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('an Auto input alert remains recoverable until the presence wait completes and the API attempt starts', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    let began; const waiting = new Promise(resolve => { began = resolve; });
    c.activity.waitForPresence = () => { began(); return new Promise(resolve => { release = resolve; }); };
    const item = f.inbox.observe('recoverable-presence-wait', { source: 'desktop', kind: 'input',
      route: { threadId: 'waiting-input' }, text: 'Which option?' });
    pending = c.notify(item); await waiting;
    const persisted = new StateStore(f.store.file).data;
    assert.equal(persisted.inbox.items[item.id].delivery, 'preparing');
    await c.flushHeld(); assert.equal(f.sent.length, 0, 'an in-flight preparation must not be duplicated');
    const recovery = fixture(); try {
      recovery.store.data = persisted; recovery.inbox.data = persisted.inbox;
      recovery.inbox.now = f.inbox.now;
      recovery.assistant.controls.activity = new c.activity.constructor(recovery.inbox);
      recovery.inbox.get(item.id).observedAt = recovery.inbox.now();
      await recovery.assistant.controls.flushHeld(); assert.equal(recovery.sent.length, 1, 'a restart can recover a known unattempted alert');
    } finally { recovery.cleanup(); }
    release(); await pending; assert.equal(item.delivery, 'delivered'); assert.equal(f.sent.length, 1);
  } finally { release?.(); await pending; f.cleanup(); }
});

test('active Auto completions are retired from digest before waiting or switching to Always send', async () => {
  for (const switchFirst of [false, true]) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      f.inbox.data.settings.routine = 'digest'; const returnedAt = f.inbox.now(); f.advance(100);
      const item = f.inbox.observe('auto-active-digest', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'digest-active-source' }, text: 'Completed after a Windows return' });
      await c.notify(item); assert.equal(item.delivery, 'digest');
      c.activity.noteWindowsInput(returnedAt);
      if (switchFirst) c.activity.setMode('always'); else await c.flush();
      assert.equal(item.delivery, 'inbox', 'retirement does not wait until digest delivery is eligible');
      c.activity.setMode('always'); f.advance(60 * 60_000); item.observedAt = f.inbox.now();
      await c.flush(); assert.equal(f.sent.length, 0);
    } finally { f.cleanup(); }
  }
});

test('a proactive Windows wait never blocks a later direct Telegram reply in the shared scan', async () => {
  const f = fixture(); let release, scan;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    let began; const waiting = new Promise(resolve => { began = resolve; });
    c.activity.waitForPresence = () => { began(); return new Promise(resolve => { release = resolve; }); };
    f.put('slow-proactive'); let completed = false;
    scan = f.monitor.scan().then(() => { completed = true; }); await waiting; await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, true, 'discovery must finish independently of the notification wait');
    const direct = f.put('phone-fast');
    direct.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text', text: 'Owner replied in Telegram [request 800]' }] });
    f.store.data.desktopSubmissions['800'] = { threadId: 'phone-fast', requestMarker: 'Owner replied in Telegram [request 800]', status: 'submitted' };
    await f.monitor.scan(); assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /phone-fast/);
    release(); await Promise.allSettled([...(c.pendingDeliveries || [])]);
    assert.equal(f.sent.length, 2);
  } finally { release?.(); await scan; await Promise.allSettled([...(f.assistant.controls.pendingDeliveries || [])]); f.cleanup(); }
});

test('an Auto completion keeps its presence decision if Always send is selected during the sample wait', async () => {
  for (const digest of [false, true]) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      if (digest) f.inbox.data.settings.routine = 'digest';
      c.activity.waitForPresence = async () => { c.activity.setMode('always'); c.activity.noteWindowsInput(f.inbox.now()); };
      const item = f.inbox.observe('mode-during-check', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'mode-source' }, text: 'Completed around a Windows return' });
      await c.notify(item);
      if (digest) { item.digestAt = f.inbox.now(); await c.flush(); }
      assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'inbox'); assert.equal(c.activity.mode, 'always');
    } finally { f.cleanup(); }
  }
});

test('retiring an Auto completion preserves the established hourly deadline for later fresh work', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('old-window-owner', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'old-window' }, text: 'Earlier result' });
    await c.notify(old); const deadline = old.digestAt;
    f.advance(5 * 60_000); c.activity.noteWindowsInput(f.inbox.now()); await c.flush(); assert.equal(old.delivery, 'inbox');
    f.advance(45 * 60_000);
    const recent = f.inbox.observe('fresh-window-result', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'fresh-window' }, label: 'Fresh result', text: 'New work while away' });
    await c.notify(recent); f.time(deadline); recent.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 1); assert.equal(recent.delivery, 'delivered');
    assert.doesNotMatch(f.sent[0].text, /Earlier result/);
  } finally { f.cleanup(); }
});

test('an initial preparation-save failure cannot leak a claim and strand an unattempted input alert', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const item = f.inbox.observe('save-before-check', { source: 'desktop', kind: 'input', route: { threadId: 'save-input' }, text: 'Which option?' });
    const save = f.store.save.bind(f.store); let fail = true;
    f.store.save = () => { if (fail && item.delivery === 'preparing') { fail = false; throw Error('Transient save'); } return save(); };
    await assert.rejects(c.notify(item), /Transient save/);
    assert.equal(c.preparingClaims.size, 0); await c.flushHeld(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('a due Always digest cannot release a newer Auto completion without its presence check', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000);
    f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('always-trigger', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-trigger' }, label: 'Always result', text: 'An Always-send result' });
    await c.notify(old); c.activity.setMode('auto'); f.advance(60 * 60_000);
    const recent = f.inbox.observe('auto-future', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'auto-future' }, label: 'Auto result', text: 'Completed after the owner returned' });
    await c.notify(recent); c.activity.setMode('always'); old.observedAt = recent.observedAt = f.inbox.now();
    let waits = 0; c.activity.waitForPresence = async () => { waits++; c.activity.noteWindowsInput(f.inbox.now()); };
    await c.flush(); assert.equal(waits, 1); assert.equal(recent.delivery, 'inbox');
    assert.equal(f.sent.length, 1); assert.doesNotMatch(f.sent[0].text, /Auto result/);
  } finally { f.cleanup(); }
});

test('a failed pre-send save keeps an unattempted Auto alert recoverable', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const item = f.inbox.observe('send-save-failure', { source: 'desktop', kind: 'input', route: { threadId: 'send-save' }, text: 'Please choose' });
    const save = f.store.save.bind(f.store); let fail = true;
    f.store.save = () => { if (fail && item.delivery === 'sending') { fail = false; throw Error('Send claim save failed'); } return save(); };
    await assert.rejects(c.notify(item), /Send claim save failed/);
    assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'preparing');
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].delivery, 'preparing');
    await c.flushHeld(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('a retired digest window survives a temporarily stale newer candidate until its source is refreshed', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const sourceAt = f.inbox.now() - 118_000;
    const item = f.inbox.observe('stale-window-candidate', { source: 'desktop', kind: 'completion', sourceAt, createdAt: sourceAt,
      route: { threadId: 'stale-window-source' }, text: 'Fresh result awaiting verification', delivery: 'digest', digestAt: f.inbox.now() + 60 * 60_000 });
    f.inbox.observe('retired-window-owner', { source: 'desktop', kind: 'completion', sourceAt,
      route: { threadId: 'retired-window-source' }, text: 'Retired result', delivery: 'inbox', retiredDigestAt: f.inbox.now() });
    item.observedAt = sourceAt;
    c.activity.waitForPresence = async () => { f.advance(3000); };
    await c.flush(); assert.equal(f.sent.length, 0); assert.ok(c.retiredDigestDeadline());
    item.observedAt = f.inbox.now(); c.activity.waitForPresence = async () => {};
    await c.flush(); assert.equal(f.sent.length, 1); assert.equal(item.delivery, 'delivered');
    assert.equal(c.retiredDigestDeadline(), 0);
  } finally { f.cleanup(); }
});

test('legacy unflagged Auto digests retain their presence check across a mode change', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const item = f.inbox.observe('legacy-auto-digest', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'legacy-digest' }, text: 'Legacy queued result', delivery: 'digest', digestAt: f.inbox.now() });
    c.activity.waitForPresence = async () => { c.activity.setMode('always'); c.activity.noteWindowsInput(f.inbox.now()); };
    await c.flush(); assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'inbox');
  } finally { f.cleanup(); }
});

test('the desktop monitor first persists an Auto notice as recoverable preparation', async () => {
  for (const kind of ['input', 'completion']) { const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    let firstClaim; const save = f.store.save.bind(f.store);
    f.store.save = () => { save(); if (!firstClaim && Object.keys(f.store.data.notices).length) firstClaim = new StateStore(f.store.file).data; };
    f.put('first-auto-claim', kind); await f.scan();
    const item = Object.values(firstClaim.inbox.items).find(item => item.route?.threadId === 'first-auto-claim');
    assert.equal(item.delivery, 'preparing'); assert.equal(firstClaim.notices[item.key], 'preparing');
    if (kind === 'completion') assert.equal(item.automaticCompletion, true);
  } finally { f.cleanup(); } }
});

test('an advisory presence-save failure cannot drop a direct Telegram reply', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(1000);
    const stamp = f.inbox.now();
    c.activity.loadEvents = () => [{ event: 'UserPromptSubmit', origin: 'desktop-user', sessionId: 'owner-chat', submittedAt: new Date(stamp).toISOString() }];
    const item = f.inbox.observe('direct-during-save-failure', { source: 'desktop', kind: 'completion', sourceAt: stamp,
      route: { threadId: 'owner-request', direct: true }, text: 'The requested direct reply' });
    const save = f.store.save.bind(f.store); let fail = true;
    f.store.save = () => { if (fail && f.inbox.data.activity.lastPromptAt === stamp) { fail = false; throw Error('Advisory presence persistence failed'); } return save(); };
    await assert.doesNotReject(c.notify(item)); assert.equal(f.sent.length, 1); assert.equal(item.delivery, 'delivered');
    c.activity.refresh(); assert.equal(c.activity.windowsPresenceDirty, false);
  } finally { f.cleanup(); }
});

test('question text, buttons and the recorded signature share the state after the presence wait', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const item = f.inbox.observe('late-question-state', { source: 'desktop', kind: 'input',
      route: { threadId: 'question-state' }, label: 'Question state', text: 'Choose color and size', choiceQuestions: [
        { index: 0, title: 'Which color?', options: ['Blue', 'Green'] },
        { index: 1, title: 'Which size?', options: ['Small', 'Large'] }
      ] });
    let expectedText, expectedSignature;
    c.activity.waitForPresence = async () => {
      item.answeredQuestionIndexes = [0]; expectedText = c.questionText(item);
      expectedSignature = JSON.stringify([c.buttons(item), expectedText]);
    };
    const send = f.assistant.telegram.send;
    f.assistant.telegram.send = async (...args) => { item.answeredQuestionIndexes = [0, 1]; return send(...args); };
    await c.notify(item);
    assert.equal(f.sent[0].text, expectedText);
    assert.equal(item.choiceMarkup[String(f.sent[0].message.message_id)].signature, expectedSignature,
      'a later source update during the API request cannot relabel the sent snapshot');
  } finally { f.cleanup(); }
});

test('new Windows input stops remaining Auto text chunks and images while direct replies keep their bypass', async () => {
  for (const change of ['Windows input', 'reviewed']) for (const direct of [false, true]) {
    const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
    try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.detail = 'full';
      f.assistant.telegram = telegram;
      const requests = []; let next = 0;
      telegram.call = async (method, params) => {
        requests.push(method);
        if (requests.length === 1) {
          if (change === 'Windows input') { f.advance(1); c.activity.noteWindowsInput(f.inbox.now()); }
          else f.inbox.review(item.id);
        }
        return { message_id: ++next, chat: { id: 1, type: 'private' }, from: { id: 99, is_bot: true } };
      };
      const image = join(f.dir, 'guard.png');
      writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64'));
      const source = 'A'.repeat(10_000) + `\n![Proof](<${image}>)`;
      const item = f.inbox.observe('parts-after-return', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'parts-source', direct, imageRoots: [f.dir] }, label: 'Result', text: source, imageSource: source });
      await c.notify(item);
      assert.equal(requests.filter(method => method === 'sendMessage').length, direct ? 3 : 1);
      assert.equal(requests.filter(method => method === 'sendPhoto').length, direct ? 1 : 0);
    } finally { telegram.close(); f.cleanup(); }
  }
});

test('long Automatic reminders stop remaining chunks when Windows input resumes', async () => {
  const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    f.assistant.telegram = telegram;
    const requests = [];
    telegram.call = async (method, params) => {
      requests.push(method);
      if (requests.length === 1) { f.advance(1); c.activity.noteWindowsInput(f.inbox.now()); }
      return { message_id: requests.length, chat: { id: 1, type: 'private' } };
    };
    f.inbox.observe('long-reminder', { source: 'desktop', kind: 'input', route: { threadId: 'reminder-source' },
      text: 'A'.repeat(10_000), delivery: 'delivered', reminder: 'pending', snoozedUntil: f.inbox.now() - 1 });
    f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
    await c.flush();
    assert.equal(requests.filter(method => method === 'sendMessage').length, 1);
  } finally { telegram.close(); f.cleanup(); }
});

test('a changed image source during presence preparation is retried from the current source before any send', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const oldImage = join(f.dir, 'old.png'), newImage = join(f.dir, 'new.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64');
    writeFileSync(oldImage, png); writeFileSync(newImage, png);
    const item = f.inbox.observe('changed-attachment', { source: 'desktop', kind: 'input',
      route: { threadId: 'changed-image-source', imageRoots: [f.dir] }, label: 'Question',
      text: 'Old question', imageSource: `![Old proof](<${oldImage}>)` });
    let waits = 0;
    c.activity.waitForPresence = async () => {
      if (++waits === 1) { item.text = 'Current question'; item.imageSource = `![New proof](<${newImage}>)`; }
    };
    const images = [];
    f.assistant.telegram.sendImages = async (chat, prepared, label, replyTo, record) => {
      images.push(...prepared); await record({ message_id: 800 }); return [{ message_id: 800 }];
    };
    await c.notify(item);
    assert.equal(f.sent.length, 0); assert.equal(images.length, 0);
    assert.ok(['held', 'preparing'].includes(item.delivery), 'unattempted delivery remains recoverable');
    await c.flushHeld();
    assert.match(f.sent[0].text, /Current question/); assert.equal(images.length, 1); assert.equal(images[0].alt, 'New proof');
  } finally { f.cleanup(); }
});

test('a revised Always image alert stays recoverable when saving preparation fails before any send', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('always');
    const oldImage = join(f.dir, 'old.png'), newImage = join(f.dir, 'new.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64');
    writeFileSync(oldImage, png); writeFileSync(newImage, png);
    const item = f.inbox.observe('revised-always-image', { source: 'desktop', kind: 'input',
      route: { threadId: 'revised-always-source' }, label: 'Question',
      text: 'Old question', imageSource: `![Old proof](<${oldImage}>)` });
    f.tools.read = async () => {
      item.text = 'Current question'; item.imageSource = `![New proof](<${newImage}>)`;
      return { thread: { id: 'revised-always-source', cwd: f.dir } };
    };
    const save = f.store.save.bind(f.store); let fail = true, preparing = 0;
    f.store.save = () => { if (fail && item.delivery === 'preparing') { fail = false; throw Error('Revision save failed'); } return save(); };
    await assert.rejects(c.notify(item, undefined, undefined, { onPreparing() { preparing++; } }), /Revision save failed/);
    assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'preparing'); assert.equal(preparing, 1);
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].delivery, 'preparing');
    const images = [];
    f.assistant.telegram.sendImages = async (chat, prepared, label, replyTo, record) => {
      images.push(...prepared); await record({ message_id: 800 }); return [{ message_id: 800 }];
    };
    await c.flushHeld(); assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /Current question/);
    assert.equal(images[0].alt, 'New proof'); assert.equal(item.delivery, 'delivered');
  } finally { f.cleanup(); }
});

test('reviewed or muted retired completions cannot release a newer digest early', async () => {
  for (const when of ['before retirement', 'after retirement']) for (const retired of ['reviewed', 'muted']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
      const old = f.inbox.observe('ineligible-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'old-window', projectId: 'a' }, text: 'Ineligible old result' });
      await c.notify(old); const deadline = old.digestAt;
      f.advance(5 * 60_000); c.activity.noteWindowsInput(f.inbox.now());
      if (when === 'after retirement') await c.flush();
      if (retired === 'reviewed') f.inbox.review(old.id);
      else f.inbox.data.settings.mutedProjects = ['a'];
      await c.flush();
      f.advance(45 * 60_000);
      const recent = f.inbox.observe('future-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'recent-window', projectId: 'b' }, text: 'Later eligible result' });
      await c.notify(recent); f.time(deadline); recent.observedAt = f.inbox.now();
      await c.flush();
      assert.equal(f.sent.length, 0, `${retired} ${when}`); assert.equal(recent.delivery, 'digest');
    } finally { f.cleanup(); }
  }
});

test('discovery resolving or replacing an alert stops its remaining requests after the first acknowledgement', async () => {
  for (const changed of ['resolved', 'image source']) {
    const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
    try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      f.assistant.telegram = telegram; const requests = []; let item;
      telegram.call = async (method, params) => {
        requests.push(method);
        if (requests.length === 1) {
          if (changed === 'resolved') f.inbox.resolve(item, 'Answered in Codex.');
          else item.imageSource = '';
        }
        return { message_id: requests.length, chat: { id: 1, type: 'private' } };
      };
      const image = join(f.dir, 'source.png');
      writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64'));
      const source = 'A'.repeat(10_000) + `\n![Proof](<${image}>)`;
      item = f.inbox.observe('obsolete-parts', { source: 'desktop', kind: 'input',
        route: { threadId: 'obsolete-source', imageRoots: [f.dir] }, text: source, imageSource: source });
      await c.notify(item);
      assert.equal(requests.filter(method => method === 'sendMessage').length, 1, changed);
      assert.equal(requests.filter(method => method === 'sendPhoto').length, 0, changed);
    } finally { telegram.close(); f.cleanup(); }
  }
});

test('superseded attachment preparation cannot overwrite the image status delivered by Details', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const image = join(f.dir, 'current.png');
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64'));
    f.tools.read = () => new Promise(resolve => { release = resolve; });
    const item = f.inbox.observe('superseded-image-status', { source: 'desktop', kind: 'input',
      route: { threadId: 'media-status' }, label: 'Question', text: 'Old question', imageSource: `![Missing](<${join(f.dir, 'missing.png')}>)` });
    f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
      await record({ message_id: 800 }); return [{ message_id: 800 }];
    };
    pending = c.notify(item); assert.ok(release);
    item.text = 'Current question'; item.imageSource = `![Current](<${image}>)`; item.route.imageRoots = [f.dir];
    await c.item(item.id); assert.equal(item.imageSkipped, 0);
    release({ thread: { id: 'media-status', cwd: f.dir } }); await pending;
    assert.equal(item.imageSkipped, 0); assert.equal(f.sent.length, 1);
  } finally {
    release?.({}); await pending?.catch(() => {}); f.cleanup();
  }
});

test('Details keeps question text and prepared attachments on one source snapshot', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls;
    const image = join(f.dir, 'snapshot.png');
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64'));
    const item = f.inbox.observe('details-snapshot', { source: 'desktop', kind: 'input', label: 'Question',
      route: { threadId: 'details-source' }, text: 'Original question', imageSource: `![Original proof](<${image}>)` });
    f.tools.read = () => new Promise(resolve => { release = resolve; });
    const images = [];
    f.assistant.telegram.sendImages = async (chat, prepared, label, replyTo, record) => {
      images.push(...prepared); await record({ message_id: 800 }); return [{ message_id: 800 }];
    };
    pending = c.item(item.id); assert.ok(release);
    item.text = 'Replacement question'; item.imageSource = ''; item.route.imageRoots = [f.dir];
    release({ thread: { id: 'details-source', cwd: f.dir } }); await pending;
    assert.match(f.sent[0].text, /Original question/); assert.doesNotMatch(f.sent[0].text, /Replacement question/);
    assert.equal(images[0].alt, 'Original proof');
  } finally { release?.({}); await pending?.catch(() => {}); f.cleanup(); }
});

test('answer intake awaits cleanup but does not await unrelated proactive presence work', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls; let cleanup = 0, returned = false;
    f.assistant.questionReplies.set('999', { key: 'bridge-question', questionId: 'q' });
    f.assistant.answerQuestion = async () => 0;
    c.flushCleanup = async () => { cleanup++; };
    c.flush = () => new Promise(resolve => { release = resolve; });
    pending = f.say('Blue', 999).then(() => { returned = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, true); assert.equal(cleanup, 1); assert.ok(release);
  } finally { release?.(); await pending?.catch(() => {}); f.cleanup(); }
});

test('Automatic preparation is bounded across scans and direct replies bypass that limit', async () => {
  const f = fixture(), waits = [], pending = [];
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    c.activity.waitForPresence = () => new Promise(resolve => waits.push(resolve));
    const items = Array.from({ length: 5 }, (_, index) => f.inbox.observe('bounded-' + index, {
      source: 'desktop', kind: 'input', route: { threadId: 'bounded-' + index }, text: 'Question ' + index }));
    for (const item of items) pending.push(c.notify(item));
    assert.equal(waits.length, 4); assert.equal(items[4].delivery, 'held');
    const direct = f.inbox.observe('direct-outside-bound', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'direct-source', direct: true }, text: 'Requested answer' });
    await c.notify(direct); assert.equal(f.sent.length, 1); assert.equal(direct.delivery, 'delivered');
    for (const release of waits) release(); await Promise.all(pending);
    c.activity.waitForPresence = async () => {};
    await c.flushHeld(); assert.equal(items[4].delivery, 'delivered');
  } finally { for (const release of waits) release(); await Promise.allSettled(pending); f.cleanup(); }
});

test('leaving Auto durably classifies legacy queued completions before a later Windows sample', async () => {
  for (const delivery of ['held', 'digest']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      const item = f.inbox.observe('legacy-on-switch', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'legacy-switch-source' }, text: 'Legacy Auto result', delivery, digestAt: f.inbox.now() });
      c.activity.setMode('always');
      assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].automaticCompletion, true);
      c.activity.waitForPresence = async () => c.activity.noteWindowsInput(f.inbox.now());
      if (delivery === 'held') await c.flushHeld(); else await c.flush();
      assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'inbox');
    } finally { f.cleanup(); }
  }
});

test('bridge choice callbacks finish cleanup without waiting for unrelated proactive presence', async () => {
  const f = fixture(); let release, pending;
  try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 88, method: 'item/tool/requestUserInput', params: { threadId: 'worker', questions: [
      { id: 'color', question: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }] }
    ] } });
    const first = f.sent[0], c = f.assistant.controls; let cleanup = 0, returned = false;
    c.flushCleanup = async () => { cleanup++; };
    c.flush = () => new Promise(resolve => { release = resolve; });
    pending = f.callback(answerButtons(first)[0].callback_data, first.message).then(() => { returned = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, true); assert.equal(cleanup, 1); assert.equal(f.native.length, 1); assert.ok(release);
  } finally { release?.(); await pending?.catch(() => {}); f.cleanup(); }
});

test('a native form defers an older detached question until that form loses priority', async () => {
  const f = fixture(), waits = [];
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    c.activity.waitForPresence = () => new Promise(resolve => waits.push(resolve));
    const h = f.put('priority-during-wait', 'input');
    await f.monitor.scan(); const question = f.inbox.list()[0]; assert.equal(waits.length, 1);
    h.thread.status.activeFlags = ['waitingOnApproval']; h.thread.updatedAt++;
    await f.monitor.scan(); assert.equal(waits.length, 2);
    waits[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, 0); assert.equal(question.delivery, 'held');
    waits[1](); await Promise.allSettled([...c.pendingDeliveries]);
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /approval|permission/i);
    await c.flushHeld(); assert.equal(f.sent.length, 1);
    h.thread.status.activeFlags = []; h.thread.updatedAt++; c.activity.waitForPresence = async () => {};
    await f.monitor.scan(); await c.flushHeld(); assert.equal(f.sent.length, 2);
    assert.equal(question.delivery, 'delivered'); assert.equal(question.status, 'open');
  } finally {
    for (const release of waits) release(); await Promise.allSettled([...f.assistant.controls.pendingDeliveries]); f.cleanup();
  }
});

test('Details takeover stops the older proactive delivery after its in-flight chunk', async () => {
  for (const direct of [false, true]) { const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    f.assistant.telegram = telegram; const requests = []; let item;
    telegram.call = async (method, params) => {
      const id = requests.length + 1; requests.push({ method, params }); if (id === 1) await c.item(item.id);
      return { message_id: id, chat: { id: 1, type: 'private' } };
    };
    item = f.inbox.observe('takeover-chunks', { source: 'desktop', kind: 'input', route: { threadId: 'takeover-source', direct, telegramReplyTo: 42 }, text: 'A'.repeat(10_000) });
    await c.notify(item);
    assert.equal(requests.filter(r => r.method === 'sendMessage').length, direct ? 6 : 4);
    assert.equal(requests.filter(r => r.params.reply_parameters?.message_id === 42).length, 1);
  } finally { telegram.close(); f.cleanup(); } }
});

test('native form priority defers reminders before sending and stops remaining reminder chunks', async () => {
  for (const phase of ['presence wait', 'API request']) {
    const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
    try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
      f.assistant.telegram = telegram; const requests = [];
      const item = f.inbox.observe('priority-reminder', { source: 'desktop', kind: 'input', route: { threadId: 'priority-reminder-source' },
        text: 'A'.repeat(10_000), delivery: 'delivered', reminder: 'pending', snoozedUntil: f.inbox.now() - 1 });
      c.activity.waitForPresence = async () => { if (phase === 'presence wait') item.nativePriorityDeferred = true; };
      telegram.call = async (method, params) => {
        requests.push(method); if (requests.length === 1) item.nativePriorityDeferred = true;
        return { message_id: requests.length, chat: { id: 1, type: 'private' } };
      };
      f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
      await c.flush(); assert.equal(requests.length, phase === 'presence wait' ? 0 : 1);
      if (phase === 'presence wait') assert.equal(item.reminder, 'pending');
    } finally { telegram.close(); f.cleanup(); }
  }
});

test('a temporary Auto switch pauses an Always digest without permanently retiring it', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(10 * 60_000);
    f.inbox.data.settings.routine = 'digest';
    const item = f.inbox.observe('always-during-activity', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-digest-source' }, text: 'Requested Always-send update' });
    await c.notify(item); const deadline = item.digestAt; assert.equal(item.automaticCompletion, false);
    c.activity.setMode('auto'); await c.flush(); assert.equal(item.delivery, 'digest');
    f.time(deadline); item.observedAt = f.inbox.now(); await c.flush();
    assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'digest');
    c.activity.setMode('always'); await c.flush();
    assert.equal(f.sent.length, 1); assert.equal(item.delivery, 'delivered');
  } finally { f.cleanup(); }
});

test('an unattempted send-save failure preserves explicit Always provenance for recovery', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    const item = f.inbox.observe('always-save-recovery', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-save-source' }, text: 'Always result', automaticCompletion: false });
    const save = f.store.save.bind(f.store); let fail = true;
    f.store.save = () => { if (fail && item.delivery === 'sending') { fail = false; throw Error('Send save failed'); } return save(); };
    await assert.rejects(c.notify(item), /Send save failed/);
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].automaticCompletion, false);
    c.activity.noteWindowsInput(f.inbox.now()); await c.flushHeld(); assert.equal(f.sent.length, 0);
    c.activity.setMode('always'); await c.flushHeld(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('a retired digest deadline survives a temporarily Auto-blocked Always result', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('retired-mode-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'retired-mode-source' }, text: 'Retired Auto result' });
    await c.notify(old); const deadline = old.digestAt;
    f.advance(5 * 60_000); c.activity.noteWindowsInput(f.inbox.now()); await c.flush();
    c.activity.setMode('always'); f.advance(60_000);
    const recent = f.inbox.observe('blocked-always-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'blocked-always-source' }, text: 'Always result' });
    await c.notify(recent); c.activity.setMode('auto'); f.time(deadline); recent.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 0);
    c.activity.setMode('always'); await c.flush(); assert.equal(f.sent.length, 1); assert.equal(recent.delivery, 'delivered');
  } finally { f.cleanup(); }
});

test('switching from Always to Auto during image preparation persists a recoverable wait', async () => {
  for (const failSendSave of [false, true]) {
    const f = fixture(); let releaseRead, releasePresence, pending;
    try {
      const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000);
      const image = join(f.dir, 'mode-change.png');
      writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkI4AAAAASUVORK5CYII=', 'base64'));
      f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
        await record({ message_id: 800 }); return [{ message_id: 800 }];
      };
      const item = f.inbox.observe('mode-change-image', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'mode-change-image-source' }, text: 'Result', imageSource: `![Proof](<${image}>)` });
      f.tools.read = () => new Promise(resolve => { releaseRead = resolve; });
      let signalWait, transitioned = false; const waiting = new Promise(resolve => { signalWait = resolve; });
      c.activity.waitForPresence = () => {
        transitioned = true; signalWait(); return new Promise(resolve => { releasePresence = resolve; });
      };
      const save = f.store.save.bind(f.store); let fail = failSendSave;
      f.store.save = () => { if (fail && transitioned && item.delivery === 'sending') { fail = false; throw Error('Transition send save failed'); } return save(); };
      pending = c.notify(item); const outcome = pending.then(() => null, error => error);
      c.activity.setMode('auto'); releaseRead({ thread: { id: 'mode-change-image-source', cwd: f.dir } }); await waiting;
      const saved = new StateStore(f.store.file).data.inbox.items[item.id];
      assert.equal(saved.delivery, 'preparing'); assert.equal(f.sent.length, 0);
      releasePresence(); const error = await outcome;
      if (failSendSave) {
        assert.match(error.message, /Transition send save failed/); assert.equal(item.delivery, 'preparing');
        c.activity.waitForPresence = async () => {};
        f.tools.read = async () => ({ thread: { id: 'mode-change-image-source', cwd: f.dir } });
        await c.flushHeld();
      }
      assert.equal(f.sent.length, 1);
    } finally { releaseRead?.({}); releasePresence?.(); await pending?.catch(() => {}); f.cleanup(); }
  }
});

test('a completion observed under Pause gets no Always exemption when later processed in Auto', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('paused'); f.put('paused-origin'); await f.scan();
    const item = f.inbox.list('updates')[0]; assert.equal(item.delivery, 'held');
    f.advance(31 * 60_000); c.activity.setMode('auto'); await c.flushHeld();
    assert.equal(item.delivery, 'inbox'); c.activity.setMode('always'); await c.flushHeld(); assert.equal(f.sent.length, 0);
  } finally { f.cleanup(); }
});

test('the monitor detaches a later Auto preparation and preserves its retry state on save failure', async () => {
  for (const failSendSave of [false, true]) {
    const f = fixture(); let releasePreparation, releasePresence, scan;
    try {
      const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000);
      const preparation = new Promise(resolve => { releasePreparation = resolve; });
      const sendItem = c.sendItem.bind(c); c.sendItem = async (...args) => { await preparation; return sendItem(...args); };
      c.activity.waitForPresence = () => new Promise(resolve => { releasePresence = resolve; });
      let returned = false, released = false, fail = failSendSave;
      const save = f.store.save.bind(f.store);
      f.store.save = () => {
        const item = f.inbox.list('updates').find(i => i.route?.threadId === 'late-monitor-preparation');
        if (fail && released && item?.delivery === 'sending') { fail = false; throw Error('Late send claim failed'); }
        return save();
      };
      f.put('late-monitor-preparation'); scan = f.monitor.scan().then(() => { returned = true; });
      await new Promise(resolve => setImmediate(resolve)); assert.equal(returned, false);
      c.activity.setMode('auto'); releasePreparation(); await new Promise(resolve => setImmediate(resolve));
      assert.ok(releasePresence); assert.equal(returned, true, 'the shared scan returns before the new presence wait finishes');
      const item = f.inbox.list('updates')[0]; assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].delivery, 'preparing');
      const direct = f.inbox.observe('direct-during-transition', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'direct-transition-source', direct: true }, text: 'Direct answer' });
      await c.notify(direct); assert.equal(f.sent.length, 1);
      released = true; releasePresence(); await Promise.allSettled([...c.pendingDeliveries]);
      if (failSendSave) {
        assert.equal(item.delivery, 'preparing'); assert.equal(f.store.data.notices[item.key], 'preparing');
        c.activity.waitForPresence = async () => {}; await c.flushHeld();
      }
      assert.equal(f.sent.length, 2); assert.equal(item.delivery, 'delivered');
    } finally {
      releasePreparation?.(); releasePresence?.(); await scan?.catch(() => {});
      await Promise.allSettled([...f.assistant.controls.pendingDeliveries]); f.cleanup();
    }
  }
});

test('an excluded Always result keeps one hourly trigger for fresh Auto work without repeated early batches', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; let waits = 0; c.activity.waitForPresence = async () => { waits++; };
    c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000);
    f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('always-hour-trigger', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'old-always-hour' }, label: 'Always original', text: 'Old Always result' });
    await c.notify(old); const deadline = old.digestAt; c.activity.setMode('auto'); f.advance(45 * 60_000);
    const fresh = f.inbox.observe('auto-hour-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'fresh-auto-hour' }, label: 'Fresh Auto', text: 'Fresh work' });
    await c.notify(fresh); f.time(deadline); old.observedAt = fresh.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /Fresh Auto/); assert.doesNotMatch(f.sent[0].text, /Always original/);
    assert.equal(old.delivery, 'digest'); f.advance(1);
    const later = f.inbox.observe('next-auto-hour', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'next-auto-hour' }, label: 'Next Auto', text: 'Next work' });
    await c.notify(later); await c.flush(); assert.equal(f.sent.length, 1, 'the old trigger is not reused for another early batch');
    assert.equal(waits, 1, 'a consumed trigger does not start another presence wait');
    c.activity.setMode('always'); old.observedAt = f.inbox.now(); await c.flush();
    assert.equal(f.sent.length, 2); assert.equal(old.delivery, 'delivered');
  } finally { f.cleanup(); }
});

test('a recovered consumed Auto window cannot revive after retirement', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('stale-used-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'stale-used-source' }, text: 'Old source awaiting observation' });
    await c.notify(old); const deadline = old.digestAt;
    f.time(deadline); old.observedAt = f.inbox.now() - 121_000; old.digestWindowUsedAt = deadline;
    f.advance(1);
    f.inbox.observe('mode-paused-window-candidate', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'mode-paused-window-source' }, text: 'Queued Always result', automaticCompletion: false,
      delivery: 'digest', digestAt: f.inbox.now() + 60 * 60_000 });
    f.advance(1); c.activity.noteWindowsInput(f.inbox.now()); await c.flush(); assert.equal(old.delivery, 'inbox');
    f.advance(30 * 60_000);
    const next = f.inbox.observe('later-window-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'later-window-source' }, text: 'Next fresh result' });
    await c.notify(next); await c.flush(); assert.equal(f.sent.length, 0); assert.equal(next.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('Auto-originated multipart results retain their presence guard after switching to Always', async () => {
  for (const automaticCompletion of [true, false]) for (const direct of [false, true]) {
    const f = fixture(), telegram = new Telegram('99:TEST_SECRET');
    try {
      const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000);
      f.inbox.data.settings.detail = 'full'; f.assistant.telegram = telegram; const requests = [];
      telegram.call = async (method, params) => {
        requests.push(method); if (requests.length === 1) { f.advance(1); c.activity.noteWindowsInput(f.inbox.now()); }
        return { message_id: requests.length, chat: { id: 1, type: 'private' } };
      };
      const source = 'A'.repeat(10_000);
      const item = f.inbox.observe('origin-after-mode', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'origin-after-mode-source', direct }, text: source, imageSource: source, automaticCompletion });
      await c.notify(item);
      assert.equal(requests.filter(method => method === 'sendMessage').length, automaticCompletion && !direct ? 1 : 3);
    } finally { telegram.close(); f.cleanup(); }
  }
});

test('an established Always digest window can release only fresh bodies when its original source is stale', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('always-stale-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-stale-source' }, label: 'Stale original', text: 'Original result' });
    await c.notify(old); const deadline = old.digestAt; f.advance(45 * 60_000);
    const fresh = f.inbox.observe('always-fresh-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-fresh-source' }, label: 'Fresh result', text: 'Fresh result' });
    await c.notify(fresh); f.time(deadline); old.observedAt = f.inbox.now() - 121_000; fresh.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /Fresh result/); assert.doesNotMatch(f.sent[0].text, /Stale original/);
    assert.equal(old.delivery, 'digest'); f.advance(1);
    const next = f.inbox.observe('always-next-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'always-next-source' }, text: 'Next result' });
    await c.notify(next); await c.flush(); assert.equal(f.sent.length, 1, 'the established window is consumed once');
  } finally { f.cleanup(); }
});

test('refreshing an expired Auto source cannot reuse its already-consumed hourly window', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    let waits = 0; c.activity.waitForPresence = async () => { waits++; };
    const old = f.inbox.observe('expired-used-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'expired-used-source' }, text: 'Old result' });
    await c.notify(old); const deadline = old.digestAt; f.advance(45 * 60_000);
    const first = f.inbox.observe('used-first-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'used-first-source' }, text: 'First fresh body' });
    await c.notify(first); f.time(deadline); old.observedAt = f.inbox.now() - 121_000; first.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 1);
    f.advance(1); old.observedAt = f.inbox.now();
    const next = f.inbox.observe('used-next-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'used-next-source' }, text: 'Next fresh body' });
    await c.notify(next); await c.flush();
    assert.equal(f.sent.length, 1); assert.equal(next.delivery, 'digest'); assert.equal(waits, 1);
  } finally { f.cleanup(); }
});

test('a failed digest claim save restores queued bodies, provenance and hourly windows before retry', async () => {
  for (const window of ['live', 'retired']) for (const automaticCompletion of [true, false]) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
      const retired = window === 'retired' ? f.inbox.observe('save-retired-window', { source: 'desktop', kind: 'completion',
        route: { threadId: 'save-retired-source' }, text: 'Retired original', delivery: 'inbox', retiredDigestAt: f.inbox.now() }) : null;
      const target = f.inbox.observe('save-digest-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'save-digest-source' }, text: 'Fresh body', automaticCompletion, delivery: 'digest',
        digestAt: f.inbox.now() + (retired ? 60 * 60_000 : 0) });
      const deadline = retired?.retiredDigestAt; const save = f.store.save.bind(f.store); let fail = true;
      f.store.save = () => { if (fail && target.delivery === 'sending') { fail = false; throw Error('Digest claim busy'); } return save(); };
      await assert.rejects(c.flush(), /Digest claim busy/); assert.equal(f.sent.length, 0);
      const saved = new StateStore(f.store.file).data.inbox.items;
      assert.equal(saved[target.id].delivery, 'digest'); assert.equal(saved[target.id].automaticCompletion, automaticCompletion);
      assert.equal(saved[target.id].digestWindowUsedAt, undefined);
      if (retired) assert.equal(saved[retired.id].retiredDigestAt, deadline);
      await c.flush(); await c.flush(); assert.equal(f.sent.length, 1); assert.equal(target.delivery, 'delivered');
    } finally { f.cleanup(); }
  }
});

test('an expired live trigger retains its hour until a stale body refreshes or an unattempted claim retries', async () => {
  for (const failure of ['stale observation', 'claim save']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
      const old = f.inbox.observe('expired-live-trigger', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'expired-live-source' }, text: 'Old trigger' });
      await c.notify(old); const deadline = old.digestAt; f.advance(45 * 60_000);
      const fresh = f.inbox.observe('expired-live-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'expired-live-body-source' }, text: 'Fresh body' });
      await c.notify(fresh); f.time(deadline); old.observedAt = f.inbox.now();
      fresh.observedAt = f.inbox.now() - (failure === 'stale observation' ? 118_000 : 0);
      c.activity.waitForPresence = async () => { if (failure === 'stale observation') f.advance(3000); };
      const save = f.store.save.bind(f.store); let fail = failure === 'claim save';
      f.store.save = () => { if (fail && fresh.delivery === 'sending') { fail = false; throw Error('Expired window claim busy'); } return save(); };
      if (failure === 'claim save') await assert.rejects(c.flush(), /Expired window claim busy/); else await c.flush();
      assert.equal(f.sent.length, 0); assert.equal(old.delivery, 'inbox');
      assert.equal(new StateStore(f.store.file).data.inbox.items[old.id].retiredDigestAt, deadline);
      fresh.observedAt = f.inbox.now(); c.activity.waitForPresence = async () => {};
      await c.flush(); assert.equal(f.sent.length, 1); assert.equal(fresh.delivery, 'delivered');
    } finally { f.cleanup(); }
  }
});

test('a consumed window can deliver its own late original without batching future-due entries again', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('late-own-original', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'late-own-source' }, label: 'Late original', text: 'Original result' });
    await c.notify(old); const deadline = old.digestAt; f.advance(45 * 60_000);
    const first = f.inbox.observe('late-own-first', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'late-own-first-source' }, label: 'First fresh', text: 'First fresh' });
    await c.notify(first); f.time(deadline); old.observedAt = f.inbox.now() - 121_000; first.observedAt = f.inbox.now();
    await c.flush(); assert.equal(f.sent.length, 1); f.advance(1);
    const next = f.inbox.observe('late-own-next', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'late-own-next-source' }, label: 'Future entry', text: 'Future result' });
    await c.notify(next); old.observedAt = f.inbox.now(); await c.flush();
    assert.equal(f.sent.length, 2); assert.match(f.sent[1].text, /Late original/); assert.doesNotMatch(f.sent[1].text, /Future entry/);
    assert.equal(old.delivery, 'delivered'); assert.equal(next.delivery, 'digest');
    await c.flush(); assert.equal(f.sent.length, 2);
  } finally { f.cleanup(); }
});

test('an expired stale Auto trigger expires when its hourly window has no recoverable candidates', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const old = f.inbox.observe('empty-expired-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'empty-expired-source' }, text: 'Old result' });
    await c.notify(old); f.time(old.digestAt); old.observedAt = f.inbox.now() - 121_000;
    await c.flush(); assert.equal(old.delivery, 'inbox'); assert.equal(c.retiredDigestDeadline(), 0); assert.equal(f.sent.length, 0);
    f.advance(10 * 60_000);
    const next = f.inbox.observe('new-after-empty-window', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'new-after-empty-source' }, text: 'New result' });
    await c.notify(next); await c.flush(); assert.equal(f.sent.length, 0); assert.equal(next.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('excluded Auto digest entries cannot delay an Always-only batch through a presence wait', async () => {
  for (const excluded of ['reviewed', 'muted']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
      const due = f.inbox.observe('always-only-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'always-only-source', projectId: 'b' }, text: 'Always body', automaticCompletion: false,
        delivery: 'digest', digestAt: f.inbox.now() });
      due.observedAt = f.inbox.now() - 118_000;
      const auto = f.inbox.observe('excluded-auto-body', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
        route: { threadId: 'excluded-auto-source', projectId: 'a' }, text: 'Excluded Auto', automaticCompletion: true,
        delivery: 'digest', digestAt: f.inbox.now() + 60 * 60_000 });
      if (excluded === 'reviewed') f.inbox.review(auto.id); else f.inbox.data.settings.mutedProjects = ['a'];
      let waits = 0; c.activity.waitForPresence = async () => { waits++; f.advance(3000); };
      await c.flush(); assert.equal(waits, 0); assert.equal(f.sent.length, 1); assert.equal(due.delivery, 'delivered');
    } finally { f.cleanup(); }
  }
});

test('a consumed Always window does not wait for future Auto entries excluded from its own-only release', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.noteWindowsInput(f.inbox.now()); f.advance(40 * 60_000); f.inbox.data.settings.routine = 'digest';
    const own = f.inbox.observe('consumed-always-only', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'consumed-always-only-source' }, text: 'Overdue original', automaticCompletion: false,
      delivery: 'digest', digestAt: f.inbox.now(), digestWindowUsedAt: f.inbox.now() - 1 });
    own.observedAt = f.inbox.now() - 118_000;
    const future = f.inbox.observe('future-auto-excluded', { source: 'desktop', kind: 'completion', sourceAt: f.inbox.now(),
      route: { threadId: 'future-auto-excluded-source' }, text: 'Future Auto', automaticCompletion: true,
      delivery: 'digest', digestAt: f.inbox.now() + 60 * 60_000 });
    let waits = 0; c.activity.waitForPresence = async () => { waits++; f.advance(3000); };
    await c.flush(); assert.equal(waits, 0); assert.equal(f.sent.length, 1);
    assert.equal(own.delivery, 'delivered'); assert.equal(future.delivery, 'digest');
  } finally { f.cleanup(); }
});

test('a later Always-to-Auto transition holds a fifth claim until a preparation slot is available', async () => {
  const f = fixture(), waits = [], pending = []; let releasePreparation, fifth;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(40 * 60_000);
    c.activity.waitForPresence = () => new Promise(resolve => waits.push(resolve));
    for (let index = 0; index < 4; index++) pending.push(c.notify(f.inbox.observe('occupied-' + index, {
      source: 'desktop', kind: 'input', route: { threadId: 'occupied-source-' + index }, text: 'Question' })));
    assert.equal(waits.length, 4); c.activity.setMode('always');
    const preparation = new Promise(resolve => { releasePreparation = resolve; }); const sendItem = c.sendItem.bind(c);
    c.sendItem = async (...args) => { await preparation; return sendItem(...args); };
    const item = f.inbox.observe('fifth-transition', { source: 'desktop', kind: 'input', route: { threadId: 'fifth-source' }, text: 'Fifth question' });
    let returned = false; fifth = c.notify(item).then(() => { returned = true; });
    c.activity.setMode('auto'); releasePreparation(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(waits.length, 4); assert.equal(returned, true); assert.equal(item.delivery, 'held');
    assert.equal(c.preparingClaims.size, 4);
    waits[0](); await pending[0]; c.activity.waitForPresence = async () => {}; await c.flushHeld();
    assert.equal(item.delivery, 'delivered');
  } finally {
    releasePreparation?.(); for (const release of waits) release(); await Promise.allSettled([...pending, fifth].filter(Boolean)); f.cleanup();
  }
});

test('a shared parent folder cannot steal a child project title, including on existing inbox cards', async () => {
  const f = fixture(); try {
    const parent = { id: 'parent', name: 'Shopping', roots: [projectRoot, unrelatedRoot] };
    f.assistant.projects.unshift(parent);
    f.put('launch'); await f.scan();
    assert.match(f.sent[0].text, /^Project A · Update/);
    const old = f.inbox.list('updates')[0];
    old.label = old.route.label = 'Shopping · Task launch';
    delete old.route.origin;
    old.route.projectId = 'parent'; old.route.imageRoots = [projectA, ...parent.roots];
    old.text = old.label + ' — has an update\n\nThe launch finished.\n\nReply here to continue.';
    old.imageSource = ''; old.route.context = '';
    await f.say('/updates'); const text = f.sent.at(-1).text;
    assert.match(text, /Project A · Update/); assert.match(text, /The launch finished/); assert.doesNotMatch(text, /Shopping/);
    assert.equal(old.route.threadId, 'launch'); assert.equal(old.route.projectId, 'parent');
    assert.deepEqual(f.assistant.controls.forDisplay(old).allowedImageRoots, [projectA]);
    old.verifiedOrigin = { cwd: projectA, projectId: 'parent' };
    assert.match(f.assistant.controls.forDisplay(old).displayLabel, /^Shopping ·/);
  } finally { f.cleanup(); }
});

test('saved and fresh automation updates put the action before the chat title and show the message body', async () => {
  const f = fixture(); try {
    const h = f.put('launch'); h.thread.title = 'Plan the launch';
    h.turns[0].items[0].text = '<heartbeat>\n<automation_id>abc</automation_id>\n<decision>notify</decision>\n<message>Review the launch date.</message>\n</heartbeat>';
    await f.scan();
    const card = f.sent[0], item = f.inbox.list('updates')[0];
    assert.match(card.text, /^Project A · Update\nPlan the launch\n\nReview the launch date\./);
    assert.doesNotMatch(card.text, /<heartbeat>|<automation_id>/);
    await f.say('/updates');
    assert.match(f.sent.at(-1).text, /Review the launch date/);
    assert.doesNotMatch(f.sent.at(-1).text, /<heartbeat>|<automation_id>/);
    await f.assistant.controls.item(item.id);
    assert.equal(f.store.data.desktopReplies[f.sent.at(-1).message.message_id].threadId, 'launch');
    assert.match(f.sent.at(-1).text, /^Project A · Update/);
  } finally { f.cleanup(); }
});

test('choice cards replace management controls and repeated option lists with answer buttons', async () => {
  const f = fixture(); try {
    const h = f.put('answer-only', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue (Recommended)\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const message = f.sent[0], item = f.inbox.list()[0];
    assert.deepEqual(message.keyboard.inline_keyboard.flat().map(b => b.text),
      ['Q1 · Blue (Recommended)', 'Q1 · Green', 'Q2 · Small', 'Q2 · Large']);
    assert.match(message.text, /Which color\?/); assert.match(message.text, /Which size\?/);
    assert.doesNotMatch(message.text, /- Blue|Recommended|\n- Green|\n- Small|\n- Large/);
    await f.callback(answerButtons(message)[0].callback_data, message.message); await f.assistant.serial;
    assert.deepEqual(f.assistant.controls.buttons(item).inline_keyboard.flat().map(b => b.text), ['Q2 · Small', 'Q2 · Large']);
    await f.callback(answerButtons(message)[3].callback_data, message.message); await f.assistant.serial;
    assert.deepEqual(f.assistant.controls.buttons(item).inline_keyboard, []);
  } finally { f.cleanup(); }
});

test('Auto holds questions, keeps active completions inbox-only, and never resends delivered ones', async () => {
  const f = fixture(); try {
    const controls = f.assistant.controls;
    controls.activity.setMode('auto');
    f.put('held-question', 'input'); f.put('held-completion'); await f.scan();
    assert.equal(f.sent.length, 0);
    const question = f.inbox.list()[0], update = f.inbox.list('updates')[0];
    assert.equal(question.delivery, 'held'); assert.equal(update.delivery, 'inbox');
    f.inbox.resolve(question, 'Answered in Codex.');
    f.advance(30 * 60_000 - 1); await f.scan(); await controls.flushHeld(); assert.equal(f.sent.length, 0);
    f.advance(1); await f.scan(); await controls.flushHeld();
    assert.equal(f.sent.length, 0); assert.equal(update.delivery, 'inbox');
    f.advance(1); f.put('new-after-idle'); await f.scan();
    assert.equal(f.sent.length, 1); assert.ok(f.store.data.desktopReplies[f.sent[0].message.message_id]);
    await controls.flushHeld(); await f.scan(); assert.equal(f.sent.length, 1);
    controls.activity.setMode('paused');
    f.put('paused-failure').turns[0].status = 'failed'; await f.scan();
    assert.equal(f.sent.length, 1);
    await controls.item(update.id); assert.equal(f.sent.length, 2, 'explicit Details still works');
  } finally { f.cleanup(); }
});

test('Automatic catch-up skips pre-absence backlog even when Codex keeps observing it', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    f.put('before-absence', 'input'); await f.scan(); const old = f.inbox.list()[0];
    const originalAt = old.createdAt;
    f.advance(5 * 60_000);
    // A final desktop message, followed by 30 minutes away.
    const lastMessageAt = f.inbox.now();
    c.activity.loadEvents = () => [{ event: 'UserPromptSubmit', origin: 'desktop-user', sessionId: 'human', submittedAt: new Date(lastMessageAt).toISOString(), receivedAt: new Date(lastMessageAt).toISOString() }];
    c.activity.refresh(); f.advance(20 * 60_000);
    f.put('during-absence'); await f.scan(); const recent = f.inbox.list('updates')[0], lastOldObservation = old.observedAt;
    f.advance(10 * 60_000); await f.scan(); await c.flushHeld();
    assert.equal(old.createdAt, originalAt); assert.equal(old.observedAt, lastOldObservation, 'expired active metadata is not a fresh source observation');
    assert.equal(old.delivery, 'inbox'); assert.ok(f.inbox.list().includes(old), 'old unanswered work remains accessible');
    assert.equal(recent.delivery, 'inbox'); assert.equal(f.sent.length, 0, 'the 30m grace period does not create catch-up alerts');
    await c.flushHeld(); assert.equal(f.sent.length, 0);
    await c.item(old.id); assert.equal(f.sent.length, 1, 'explicit Details can still open older work');
    assert.equal(f.store.data.desktopReplies[f.sent[0].message.message_id].threadId, 'before-absence');
  } finally { f.cleanup(); }
});

test('verified-message idle resumes delivery despite repeated background prompts and preserves the 30m cutoff', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto');
    let events = [];
    c.activity.loadEvents = () => events;
    const submit = origin => { const stamp = new Date(f.inbox.now()).toISOString(); events.push({ event: 'UserPromptSubmit', sessionId: 'owner-chat', origin, receivedAt: stamp, submittedAt: stamp }); c.activity.refresh(); };
    submit('desktop-user');
    f.inbox.observe('old-before-last-message', { source: 'desktop', kind: 'input', route: { threadId: 'old' },
      createdAt: f.inbox.now() - 1, label: 'Old question', text: 'Still pending', delivery: 'held' });
    f.advance(10 * 60_000); f.put('real-recent-question', 'input'); await f.scan();
    const question = f.inbox.list().find(item => item.route.threadId === 'real-recent-question');
    for (let i = 0; i < 4; i++) { f.advance(5 * 60_000); submit(i % 2 ? 'unknown' : 'desktop'); await f.scan(); await c.flushHeld(); }
    assert.equal(c.activity.status().blocked, false);
    assert.equal(question.delivery, 'delivered'); assert.equal(f.sent.length, 1);
    assert.equal(f.store.data.desktopReplies[f.sent[0].message.message_id].threadId, 'real-recent-question');
    assert.equal(f.inbox.get(Object.values(f.inbox.data.items).find(item => item.key === 'old-before-last-message').id).delivery, 'inbox');
    submit('desktop-user'); f.put('result-after-return'); await f.scan();
    assert.equal(f.sent.length, 1, 'returning to Codex pauses again');
    for (let i = 0; i < 6; i++) { f.advance(5 * 60_000); submit('unknown'); await f.scan(); await c.flushHeld(); }
    assert.equal(f.sent.length, 1, 'active completion stays inbox-only after resumption');
    assert.equal(c.activity.status().blocked, false, 'background prompts cannot postpone resumption');
    f.advance(1); f.put('result-once-away'); await f.scan();
    assert.equal(f.sent.length, 2); assert.match(f.sent[1].text, /result-once-away/);
    await c.flushHeld(); assert.equal(f.sent.length, 2, 'no replay of earlier delivered notifications');
  } finally { f.cleanup(); }
});

test('Automatic uses original completion time for late discovery and preserves fresh results of long tasks', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000);
    const old = f.put('late-old-completion');
    old.turns[0].completedAt = (f.inbox.now() - 2 * 60 * 60_000) / 1000;
    old.turns[0].startedAt = old.turns[0].completedAt - 60;
    f.store.data.desktopWatch.enabledAt = new Date(f.inbox.now() - 3 * 60 * 60_000).toISOString();
    const fresh = f.put('fresh-long-task');
    fresh.turns[0].startedAt = old.turns[0].startedAt;
    fresh.turns[0].completedAt = f.inbox.now() / 1000;
    await f.scan();
    const staleItem = f.inbox.list('updates').find(i => i.route.threadId === 'late-old-completion');
    assert.equal(staleItem.sourceAt, old.turns[0].completedAt * 1000);
    assert.equal(staleItem.delivery, 'inbox'); assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /fresh-long-task/);
  } finally { f.cleanup(); }
});

test('Automatic hourly digests include only the last 30 minutes while retaining their hourly trigger', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000);
    f.inbox.data.settings.routine = 'digest';
    f.put('older-digest-entry'); await f.scan(); const old = f.inbox.list('updates')[0];
    f.advance(45 * 60_000); f.put('recent-digest-entry'); await f.scan();
    f.advance(15 * 60_000); await f.scan(); await c.flush();
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /recent-digest-entry/);
    assert.doesNotMatch(f.sent[0].text, /older-digest-entry/);
    assert.equal(old.delivery, 'inbox'); assert.ok(f.inbox.list('updates').includes(old));
  } finally { f.cleanup(); }
});

test('Automatic rechecks the 30-minute notification age after awaited image preparation', async () => {
  const f = fixture(); let release, pending;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000);
    const item = f.inbox.observe('age-during-preparation', { source: 'desktop', kind: 'input', route: { threadId: 'held' },
      createdAt: f.inbox.now() - 30 * 60_000 + 1, text: 'Image question', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)` });
    let started; const waiting = new Promise(resolve => { started = resolve; });
    f.tools.read = async () => { started(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'held', cwd: f.dir } }); }); };
    pending = c.notify(item); await waiting; f.advance(2); release(); await pending;
    assert.equal(f.sent.length, 0); assert.equal(item.delivery, 'inbox');
  } finally { release?.(); await pending; f.cleanup(); }
});

test('explicit Details retires held delivery before sending and never replays a successful or uncertain attempt', async () => {
  for (const outcome of ['delivered', 'unknown']) {
    const f = fixture(); let release, pending;
    try {
      const c = f.assistant.controls; c.activity.setMode('auto');
    f.put('manual-held', 'input'); await f.scan(); const item = f.inbox.list()[0];
      assert.equal(item.delivery, 'held');
      const send = f.assistant.send.bind(f.assistant);
      let started; const waiting = new Promise(resolve => { started = resolve; });
      f.assistant.send = async (...args) => {
        started(); await new Promise(resolve => { release = resolve; });
        if (outcome === 'unknown') throw new Error('Delivery unconfirmed');
        return send(...args);
      };
      pending = c.item(item.id).catch(error => { if (outcome !== 'unknown') throw error; });
      await waiting; f.advance(30 * 60_000); await f.scan();
      assert.equal(item.delivery, 'sending', 'claim before the network send');
      await c.flushHeld(); assert.equal(f.sent.length, 0, 'no parallel catch-up');
      release(); await pending;
      assert.equal(item.delivery, outcome);
      assert.equal(f.store.data.notices[item.key], outcome);
      await c.flushHeld(); assert.equal(f.sent.length, outcome === 'delivered' ? 1 : 0);
    } finally { release?.(); await pending; f.cleanup(); }
  }
});

test('Details takes over an already preparing held release without a duplicate notification', async () => {
  for (const outcome of ['delivered', 'unknown']) {
    const f = fixture(); let release, pending;
    try {
      const c = f.assistant.controls;
      const item = f.inbox.observe('release-before-details', { source: 'desktop', kind: 'failure', route: { threadId: 'held' },
        text: 'Image result', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)`, delivery: 'held' });
      let started; const waiting = new Promise(resolve => { started = resolve; });
      f.tools.read = async () => { started(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'held', cwd: f.dir } }); }); };
      pending = c.flushHeld(); await waiting;
      assert.equal(item.delivery, 'sending');
      item.imageRoots = [f.dir];
      if (outcome === 'unknown') f.assistant.send = async () => { throw new Error('Delivery unconfirmed'); };
      await c.item(item.id).catch(error => { if (outcome !== 'unknown') throw error; });
      release(); await pending; await c.flushHeld();
      assert.equal(item.delivery, outcome);
      assert.equal(f.sent.length, outcome === 'delivered' ? 1 : 0, 'automatic preparation must yield to Details');
    } finally { release?.(); await pending; f.cleanup(); }
  }
});

test('resumed digests wait for a fresh source observation before dispatch', async () => {
  const f = fixture(); try {
    const c = f.assistant.controls; c.inbox.data.settings.routine = 'digest';
    f.put('stale-digest'); await f.scan(); const item = f.inbox.list('updates')[0];
    c.activity.setMode('paused'); f.advance(60 * 60_000);
    await c.flush(); assert.equal(f.sent.length, 0);
    c.activity.setMode('always'); await c.flush();
    assert.equal(f.sent.length, 0, 'unavailable history cannot release a stale digest');
    assert.equal(item.delivery, 'digest');
    await f.scan(); await c.flush(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('Auto preserves direct Telegram results and their follow-up questions while Codex is active', async () => {
  const f = fixture(); try {
    f.assistant.controls.activity.setMode('auto');
    const h = f.put('phone-request');
    h.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text', text: 'Owner replied in Telegram [request 800]' }] });
    f.store.data.desktopSubmissions['800'] = { threadId: 'phone-request', requestMarker: 'Owner replied in Telegram [request 800]', status: 'submitted' };
    await f.scan(); assert.equal(f.sent.length, 1);
    h.turns[0].status = 'inProgress'; h.thread.status.type = 'active';
    h.turns[0].items.push({ type: 'agentMessage', id: 'call_phone', phase: 'final_answer', text: 'Which color?\n- Blue\n- Green' });
    await f.scan(); assert.equal(f.sent.length, 2);
    assert.equal(f.inbox.list()[0].route.direct, true);
  } finally { f.cleanup(); }
});

test('Auto preserves scheduled reminders while active-period completions remain available in Updates', async () => {
  const f = fixture(); try {
    f.put('reminder-auto', 'input'); await f.scan(); const item = f.inbox.list()[0];
    f.inbox.snooze(item.id);
    f.assistant.controls.activity.setMode('auto');
    f.inbox.data.settings.routine = 'digest'; f.put('digest-auto'); await f.scan();
    f.advance(60 * 60_000); await f.scan();
    f.assistant.controls.activity.loadEvents = () => [{ event: 'UserPromptSubmit', origin: 'desktop-user', sessionId: 'human', submittedAt: new Date(f.inbox.now()).toISOString(), receivedAt: new Date(f.inbox.now()).toISOString() }];
    f.assistant.controls.activity.refresh();
    const count = f.sent.length; await f.assistant.controls.flush(); assert.equal(f.sent.length, count);
    assert.equal(item.reminder, 'pending');
    assert.ok(Object.values(f.inbox.data.items).some(i => i.kind === 'completion' && i.delivery === 'inbox' && i.status === 'open'));
  } finally { f.cleanup(); }
});

test('activity arriving during image preparation keeps the unsent completion inbox-only', async () => {
  const f = fixture(); let release;
  try {
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000);
    const item = f.inbox.observe('late-activity', { source: 'desktop', kind: 'completion', label: 'A',
      sourceAt: f.inbox.now(),
      route: { threadId: 'late' }, text: 'Image update', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)` });
    let started;
    const waiting = new Promise(resolve => { started = resolve; });
    f.tools.read = async () => { started(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'late', cwd: f.dir } }); }); };
    const pending = c.notify(item); await waiting;
    c.activity.loadEvents = () => [{ event: 'UserPromptSubmit', origin: 'desktop-user', sessionId: 'human', submittedAt: new Date(f.inbox.now()).toISOString(), receivedAt: new Date(f.inbox.now()).toISOString() }];
    release(); await pending;
    assert.equal(item.delivery, 'inbox'); assert.ok(item.presenceSuppressedAt); assert.equal(f.sent.length, 0);
  } finally { release?.(); f.cleanup(); }
});

test('notification mode buttons require the owner and a current Settings panel', async () => {
  const f = fixture(); try {
    await f.say('/settings'); const panel = f.sent.at(-1).message;
    await f.callback('ctl:notify:auto', panel, 2); assert.equal(f.assistant.controls.activity.mode, 'always');
    await f.callback('ctl:notify:auto', panel); assert.equal(f.assistant.controls.activity.mode, 'auto');
    await f.callback('ctl:home', panel);
    await f.callback('ctl:notify:paused', panel); assert.equal(f.assistant.controls.activity.mode, 'auto');
    f.advance(25 * 60 * 60_000);
    await f.callback('ctl:notify:always', panel); assert.equal(f.assistant.controls.activity.mode, 'auto');
    await f.callback('ctl:notify:always', panel); assert.equal(f.assistant.controls.activity.mode, 'always');
    assert.equal(f.sent.length, 1); assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('held media delivery cannot stall the independent notification cleanup timer', async t => {
  const f = fixture(); let release, pending;
  try {
    t.mock.timers.enable({ apis: ['setInterval'] });
    f.put('cleanup-during-catchup'); await f.scan();
    const old = f.inbox.list('updates')[0], original = f.sent[0].message;
    const c = f.assistant.controls; c.activity.setMode('auto'); f.advance(30 * 60_000);
    const item = f.inbox.observe('blocked-held-media', { source: 'desktop', kind: 'completion', route: { threadId: 'held' },
      sourceAt: f.inbox.now(),
      text: 'Image result', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)`, delivery: 'held' });
    let started; const waiting = new Promise(resolve => { started = resolve; });
    f.tools.read = async () => { started(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'held', cwd: f.dir } }); }); };
    c.startCleanup(); t.mock.timers.tick(2000); await waiting;
    pending = c.heldPending || c.cleanupPending;
    f.inbox.resolve(old, 'Answered in Codex.'); t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.calls.some(call => call.method === 'editMessageReplyMarkup' && call.params.message_id === original.message_id));
    assert.equal(item.delivery, 'preparing'); assert.equal(f.sent.length, 1, 'media preparation is still blocked');
    release(); await pending;
  } finally { f.assistant.controls.stopCleanup(); release?.(); await pending; f.cleanup(); }
});

test('a snoozed held alert sends once regardless of reminder and catch-up ordering', async () => {
  for (const order of ['reminder-first', 'release-first', 'concurrent']) {
    const f = fixture(); try {
      const c = f.assistant.controls; c.activity.setMode('auto');
      f.put('snoozed-held').turns[0].status = 'failed'; await f.scan();
      const item = f.inbox.list()[0]; f.inbox.snooze(item.id);
      f.advance(60 * 60_000); await f.scan();
      f.monitor.health.lastScanAt = new Date(f.inbox.now()).toISOString();
      if (order === 'reminder-first') { await c.flush(); assert.equal(f.sent.length, 0); await c.flushHeld(); }
      else if (order === 'release-first') { await c.flushHeld(); await c.flush(); }
      else await Promise.all([c.flushHeld(), c.flush()]);
      await c.flush(); assert.equal(f.sent.length, 1, order); assert.equal(item.reminder, 'delivered');
    } finally { f.cleanup(); }
  }
});

test('held catch-up rechecks resolution, freshness and snooze after awaited image preparation', async () => {
  for (const changed of ['resolved', 'stale', 'snoozed']) {
    const f = fixture(); let release, pending;
    try {
      const c = f.assistant.controls;
      const item = f.inbox.observe('changed-held', { source: 'desktop', kind: 'failure', route: { threadId: 'held' },
        text: 'Image result', imageSource: `![Proof](<${join(f.dir, 'missing.png')}>)`, delivery: 'held', reminder: 'pending', snoozedUntil: f.inbox.now() - 1 });
      let started; const waiting = new Promise(resolve => { started = resolve; });
      f.tools.read = async () => { started(); return new Promise(resolve => { release = () => resolve({ thread: { id: 'held', cwd: f.dir } }); }); };
      pending = c.flushHeld(); await waiting;
      if (changed === 'resolved') f.inbox.resolve(item, 'Answered in Codex.');
      else if (changed === 'stale') f.advance(120_001);
      else assert.equal(f.inbox.snooze(item.id), true);
      release(); await pending;
      assert.equal(f.sent.length, 0, changed);
      assert.equal(item.delivery, changed === 'resolved' ? 'inbox' : 'held');
      if (changed === 'snoozed') { assert.equal(item.reminder, 'pending'); assert.ok(item.snoozedUntil > f.inbox.now()); }
    } finally { release?.(); await pending; f.cleanup(); }
  }
});

test('answers made in Codex clear the inbox and every Telegram copy without submitting work', async () => {
  const f = fixture(); try {
    const h = f.put('reverse-answer', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const item = f.inbox.list()[0];
    await f.assistant.controls.item(item.id);
    await f.assistant.controls.show('attention:0');
    const panelMessage = f.sent.at(-1).message;
    h.turns[0].items.push({ type: 'userMessage', content: [{ type: 'text', text:
      '<send_user_message_question_reply>' + JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'call_reverse-answer', 0]),
        question: 'Which color?', answer: 'Green' }]) + '</send_user_message_question_reply>' }] });
    await f.scan(); await f.assistant.controls.flush();
    assert.equal(item.status, 'resolved'); assert.equal(f.inbox.list().some(i => i.id === item.id), false);
    assert.equal(f.submissions.length, 0);
    const panelEdit = f.calls.find(c => c.method === 'editMessageText' && c.params.message_id === panelMessage.message_id);
    assert.ok(panelEdit, 'the existing inbox panel updates without tapping Refresh');
    assert.match(panelEdit.params.text, /No open requests/);
    assert.doesNotMatch(JSON.stringify(panelEdit.params.reply_markup), new RegExp(item.id));
    for (const id of item.messageIds) {
      assert.ok(f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && String(c.params.message_id) === id),
        'every answered notification copy loses its stale controls');
      assert.equal(f.store.data.desktopReplies[id].threadId, 'reverse-answer', 'routes remain as tombstones');
    }
    const before = f.calls.length; await f.assistant.controls.flush(); assert.equal(f.calls.length, before);
  } finally { f.cleanup(); }
});

test('continuing a chat in Codex clears its preceding update and copies from an open inbox', async () => {
  const f = fixture(); try {
    const h = f.put('continued-update'); h.turns[0].completedAt = h.turns[0].startedAt + 1;
    f.put('other-project-update'); await f.scan();
    const item = f.inbox.list('updates').find(i => i.route.threadId === 'continued-update');
    const other = f.inbox.list('updates').find(i => i.route.threadId === 'other-project-update');
    await f.assistant.controls.item(item.id);
    await f.assistant.controls.show('updates:0'); const panel = f.sent.at(-1).message;
    h.turns.unshift({ id: 'codex-followup', status: 'inProgress', startedAt: h.turns[0].completedAt + 1,
      items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Thanks, now check the remaining accounts.' }] }] });
    h.thread.status.type = 'active'; // Native catalog changes when a new turn starts.
    await f.scan(); await f.assistant.controls.flush();
    assert.equal(item.status, 'resolved'); assert.equal(item.continuedByTurnId, 'codex-followup');
    assert.equal(other.status, 'open'); assert.equal(f.inbox.list('updates').length, 1);
    assert.ok(item.messageIds.every(id => f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && String(c.params.message_id) === id)));
    assert.ok(f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === panel.message_id && /Recent updates · 1/.test(c.params.text)));
    assert.equal(f.submissions.length, 0); assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('resolved notifications clear on their own timer while an unrelated history read remains blocked', async t => {
  const f = fixture(); let release, scan;
  try {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const h = f.put('answered-source'); h.turns[0].completedAt = h.turns[0].startedAt + 1;
    await f.scan(); const item = f.inbox.list('updates')[0];
    await f.assistant.controls.item(item.id);
    await f.say('/updates'); const panel = f.sent.at(-1).message;
    h.thread.status.type = 'active';
    h.turns.unshift({ id: 'new-codex-message', status: 'inProgress', startedAt: h.turns[0].completedAt + 1,
      items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Continue this work.' }] }] });
    f.put('slow-unrelated-history');
    const read = f.tools.read; let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    f.tools.read = async id => {
      if (id === 'slow-unrelated-history') { entered(); await held; }
      return read(id);
    };
    f.assistant.controls.startCleanup(); scan = f.monitor.scan(); await waiting;
    assert.equal(item.status, 'resolved');
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    await f.assistant.controls.cleanupPending;
    assert.ok(item.messageIds.every(id => f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && String(c.params.message_id) === id)),
      'cleanup must not wait for the rest of the catalog scan or another user message');
    assert.ok(f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === panel.message_id && /Recent updates · 0/.test(c.params.text)));
    assert.equal(f.submissions.length, 0);
    f.assistant.controls.stopCleanup();
    const afterStop = f.calls.length; t.mock.timers.tick(4000);
    await new Promise(resolve => setImmediate(resolve)); assert.equal(f.calls.length, afterStop);
  } finally {
    f.assistant.controls.stopCleanup(); release?.(); await scan;
    await f.assistant.controls.flushing; await f.assistant.controls.cleanupPending;
    f.cleanup();
  }
});

test('a status change, earlier queued prompt or unrelated question answer is not an update reply', async () => {
  const f = fixture(); try {
    for (const mode of ['no-user', 'queued', 'question-answer']) {
      const h = f.put(mode); h.turns[0].completedAt = h.turns[0].startedAt + 1;
      const next = { id: mode + '-next', status: 'inProgress', startedAt: h.turns[0].completedAt + 1, items: [] };
      if (mode !== 'no-user') next.items.push({ type: 'userMessage', content: [{ type: 'text', text:
        mode === 'question-answer' ? '<send_user_message_question_reply>[]</send_user_message_question_reply>' : 'An earlier queued request' }] });
      if (mode === 'queued') next.startedAt = h.turns[0].startedAt;
      h.turns.unshift(next);
    }
    await f.scan(); await f.assistant.controls.flush();
    assert.equal(f.inbox.list('updates').length, 3);
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
  } finally { f.cleanup(); }
});

test('inbox cleanup retries failed edits and leaves expired panels alone', async () => {
  const f = fixture(); try {
    const h = f.put('panel-recovery', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const item = f.inbox.list()[0];
    await f.assistant.controls.show('attention:0'); const expiredId = f.sent.at(-1).message.message_id;
    await f.assistant.controls.show('attention:0'); const panelId = f.sent.at(-1).message.message_id;
    f.inbox.data.panels[expiredId].expiresAt = f.inbox.now() + 10;
    f.inbox.resolve(item, 'Answered in Codex.');
    let attempts = 0; const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageText' && params.message_id === panelId) { attempts++; f.advance(1000); throw new Error('Offline'); }
      return call(method, params);
    };
    await f.assistant.controls.flush(); await f.assistant.controls.flush();
    assert.equal(attempts, 1);
    assert.equal(f.inbox.data.panels[panelId].retryAt, f.inbox.now() + 60_000);
    assert.equal(f.sent.length, 3, 'a panel that expires during another edit must not be resent');
    assert.equal(f.inbox.list().length, 0);
    f.assistant.telegram.call = call; f.advance(60_001); await f.assistant.controls.flush();
    assert.ok(f.calls.some(c => c.params.message_id === panelId && /No open requests/.test(c.params.text)));
    assert.ok(!f.calls.some(c => c.params.message_id === expiredId));
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('a failed closed-question edit retries later without reopening or resubmitting the question', async () => {
  const f = fixture(); try {
    const h = f.put('edit-recovery', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const item = f.inbox.list()[0];
    f.advance(49 * 60 * 60_000); // Telegram cannot delete this old card; edit it instead.
    f.inbox.resolve(item, 'Answered in Codex.');
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageReplyMarkup') throw new Error('Temporary connection failure');
      return call(method, params);
    };
    await f.assistant.controls.flush();
    assert.equal(f.inbox.list().length, 0); assert.equal(f.submissions.length, 0);
    assert.ok(item.notificationMessages[item.messageIds[0]].retryAt > f.inbox.now());
    f.assistant.telegram.call = call; f.advance(60_001); await f.assistant.controls.flush();
    const edit = f.calls.find(c => c.method === 'editMessageReplyMarkup');
    assert.deepEqual(edit.params.reply_markup.inline_keyboard, []);
    assert.equal(f.inbox.list().length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('review removes all copies of the exact notification and refreshes Updates', async () => {
  const f = fixture(); try {
    f.put('review-cleanup'); await f.scan();
    const item = f.inbox.list('updates')[0], message = f.sent[0].message;
    item.mediaMessageIds = [500]; item.messageIds.push('501');
    f.assistant.controls.record(item, { message_id: 500 });
    item.notificationMessages[501] = { sentAt: f.inbox.now(), status: 'closed' };
    await f.assistant.controls.show('updates:0'); const panelId = f.sent.at(-1).message.message_id;
    const review = f.sent[0].keyboard.inline_keyboard.flat().find(b => b.text === 'Review & clear');
    assert.ok(review);
    await f.callback(review.callback_data, message);
    assert.equal(item.status, 'reviewed');
    const deleted = () => f.calls.filter(c => c.method === 'deleteMessage').map(c => c.params.message_id).sort((a,b) => a-b);
    assert.deepEqual(deleted(), [message.message_id, 500, 501]);
    assert.ok(f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === panelId && /Recent updates · 0/.test(c.params.text)));
    assert.equal(f.submissions.length, 0);
    assert.ok(f.store.data.desktopReplies[message.message_id], 'the original conversation route stays recorded');
    await f.assistant.controls.flush();
    assert.deepEqual(deleted(), [message.message_id, 500, 501], 'successful deletions are durable');
  } finally { f.cleanup(); }
});

test('legacy Mark reviewed closes the card without deleting its Telegram message', async () => {
  const f = fixture(); try {
    f.put('legacy-review'); await f.scan();
    const item = f.inbox.list('updates')[0], message = f.sent[0].message;
    await f.callback('ctl:review:' + item.id, message);
    assert.equal(item.status, 'reviewed');
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage'));
  } finally { f.cleanup(); }
});

test('confirmed Telegram answers retire controls, but partial and uncertain submissions remain visible', async () => {
  const f = fixture(); try {
    const h = f.put('cleanup-answer', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const message = f.sent[0], item = f.inbox.list()[0];
    await f.callback(answerButtons(message)[0].callback_data, message.message); await f.assistant.serial;
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    assert.ok(f.inbox.list().includes(item));
    await f.callback(answerButtons(message)[3].callback_data, message.message); await f.assistant.serial;
    const receipt = f.calls.find(c => c.method === 'editMessageText' && c.params.reply_markup.inline_keyboard.length === 0 && c.params.message_id === message.message.message_id);
    assert.match(receipt.params.text, /Answer sent[\s\S]*Blue[\s\S]*Large/);
    assert.equal(f.inbox.list().includes(item), false);
    assert.equal(item.status, 'open', 'submission must not pretend Codex completed the request');
    const uncertainHistory = f.put('cleanup-unknown', 'input');
    uncertainHistory.turns[0].items[0].text = 'Choose?\n- One\n- Two';
    await f.scan(); const uncertain = f.inbox.list()[0], uncertainMessage = f.sent.at(-1);
    f.tools.send = async () => { throw new Error('Outcome unknown'); };
    await f.callback(answerButtons(uncertainMessage)[0].callback_data, uncertainMessage.message); await f.assistant.serial;
    assert.ok(f.inbox.list().includes(uncertain));
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === uncertainMessage.message.message_id));
  } finally { f.cleanup(); }
});

test('notification control removal retries transient failures and records missing or old messages durably', async () => {
  const f = fixture(); try {
    f.put('delete-retry', 'input'); await f.scan(); const item = f.inbox.list()[0];
    f.inbox.resolve(item, 'Answered in Codex.');
    let attempts = 0; const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageReplyMarkup') { attempts++; throw Object.assign(new Error('Slow down'), { retryAfter: 120 }); }
      return call(method, params);
    };
    await f.assistant.controls.flush(); await f.assistant.controls.flush();
    assert.equal(attempts, 1);
    f.advance(120_001);
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageReplyMarkup') { attempts++; throw Object.assign(new Error('Gone'), { telegramReason: 'message-missing' }); }
      return call(method, params);
    };
    await f.assistant.controls.flush(); await f.assistant.controls.flush();
    assert.equal(attempts, 2);
    assert.equal(item.notificationMessages[item.messageIds[0]].status, 'missing');
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('legacy undeletable notifications close without buttons and stay closed across restart', async () => {
  const f = fixture(); try {
    f.put('legacy-cleanup'); await f.scan(); const item = f.inbox.list('updates')[0];
    item.mediaMessageIds = ['501']; f.assistant.controls.record(item, { message_id: 501 });
    delete item.notificationMessages;
    const old = item.messageIds[0];
    item.notificationMessages = { [old]: { sentAt: f.inbox.now() - 49 * 60 * 60_000 } };
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage') {
        f.calls.push({ method, params }); throw Object.assign(new Error('Too old'), { telegramReason: 'message-cannot-delete' });
      }
      return call(method, params);
    };
    await f.callback('ctl:review-clear:' + item.id, f.sent[0].message);
    assert.deepEqual(f.calls.filter(c => c.method === 'deleteMessage').map(c => c.params.message_id), [501]);
    assert.ok(f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && c.params.message_id === 501));
    for (const edit of f.calls.filter(c => /^editMessage/.test(c.method))) assert.deepEqual(edit.params.reply_markup.inline_keyboard, []);
    const saved = new StateStore(f.store.file); const restored = new Inbox(saved);
    assert.equal(restored.list('updates').length, 0);
    assert.ok(Object.values(restored.get(item.id).notificationMessages).every(m => m.status === 'closed'));
    const before = f.calls.length; await f.assistant.controls.flush(); assert.equal(f.calls.length, before);
  } finally { f.cleanup(); }
});

const outgoingPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7x0AAAAASUVORK5CYII=', 'base64');

test('multipart question refresh preserves chunks instead of duplicating the whole question', async () => {
  const f = fixture(); try {
    const item = f.inbox.observe('long-choice', { source: 'desktop', kind: 'input', label: 'Long question',
      text: '', route: { threadId: 'long-choice', hostId: 'local' },
      choiceQuestions: [{ index: 0, title: 'A'.repeat(1890) + '?', options: ['Blue', 'Green'] },
        { index: 1, title: 'B'.repeat(1950) + '?', options: ['Small', 'Large'] }] });
    const payloads = [], tg = new Telegram('test');
    tg.call = async (method, params) => {
      payloads.push({ method, params }); return { message_id: payloads.length, text: params.text };
    };
    f.assistant.telegram = tg;
    await f.assistant.controls.notify(item);
    assert.equal(item.messageIds.length, 2);
    const original = f.assistant.controls.questionText(item);
    assert.ok(original.length > 3900 && original.length < 4000);
    item.choiceSubmissions = { 0: { status: 'saved', answer: 'Blue' } };
    await f.assistant.controls.refreshChoiceMarkup(item);
    const edits = payloads.filter(p => /^edit/.test(p.method));
    assert.equal(edits.length, 2);
    assert.ok(edits.every(p => p.method === 'editMessageReplyMarkup'));
    // Even if the source text becomes short, previously split copies stay split.
    item.choiceQuestions[0].title = 'Color?';
    await f.assistant.controls.refreshChoiceMarkup(item);
    assert.equal(payloads.filter(p => p.method === 'editMessageText').length, 0);
    f.advance(49 * 60 * 60_000);
    f.inbox.resolve(item, 'Answered in Codex.');
    await f.assistant.controls.refreshChoiceMarkup(item);
    const closed = payloads.filter(p => p.method === 'editMessageReplyMarkup' && p.params.reply_markup.inline_keyboard.length === 0);
    assert.equal(closed.length, 2);
    assert.ok(closed.every(p => p.params.text === undefined && p.params.reply_markup.inline_keyboard.length === 0));
  } finally { f.cleanup(); }
});
test('desktop images beyond the brief summary retain exact reply routing and are not resent by Details', async () => {
  const f = fixture(); try {
    const image = join(f.dir, 'proof.png'); writeFileSync(image, outgoingPng);
    const h = f.put('image-source'); h.thread.cwd = f.dir;
    h.turns[0].items[0].text = 'Long summary. '.repeat(85) + `\n![Proof](<${image}>)`;
    let uploads = 0;
    f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
      uploads++; assert.equal(images.length, 1); assert.equal(replyTo, 1);
      assert.deepEqual(images[0].bytes, outgoingPng); await record({ message_id: 800 }); return [{ message_id: 800 }];
    };
    f.store.data.selectedProjectId = 'b'; await f.scan(); const item = f.inbox.list('updates')[0];
    assert.match(f.sent[0].text, /Open & reply/); assert.equal(item.mediaDelivery.status, 'delivered');
    assert.equal(f.store.data.desktopReplies['800'].threadId, 'image-source');
    await f.say('Continue from this image.', 800); await f.assistant.serial;
    assert.equal(f.submissions[0].id, 'image-source'); assert.equal(f.store.data.selectedProjectId, 'b');
    await Promise.all([f.assistant.controls.item(item.id), f.assistant.controls.item(item.id)]);
    assert.equal(uploads, 1); assert.ok(!f.assistant.controls.choiceMessages(item).includes('800'));
  } finally { f.cleanup(); }
});

test('partially failed media preserves text, image routes and persistent no-replay claims', async () => {
  const f = fixture(); try {
    const image = join(f.dir, 'proof.png'); writeFileSync(image, outgoingPng);
    const h = f.put('partial-media'); h.thread.cwd = f.dir; h.turns[0].items[0].text = `An update.\n![Proof](<${image}>)`;
    let uploads = 0;
    f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
      uploads++; await record({ message_id: 801 }); throw new Error('Upload response lost');
    };
    await f.scan(); const item = f.inbox.list('updates')[0];
    assert.equal(item.delivery, 'delivered'); assert.equal(item.mediaDelivery.status, 'unknown');
    assert.equal(f.store.data.desktopReplies['801'].threadId, 'partial-media');
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].mediaDelivery.status, 'unknown');
    await f.assistant.controls.item(item.id); assert.equal(uploads, 1);
    assert.match(f.sent.at(-1).text, /Image delivery is unconfirmed/);
    item.mediaDelivery.status = 'sending'; f.store.save();
    const restored = new StateStore(f.store.file); new Inbox(restored).recoverBridge();
    assert.equal(restored.data.inbox.items[item.id].mediaDelivery.status, 'unknown');
  } finally { f.cleanup(); }
});

test('a media-failure notice leaves the first Details message selected without forcing the native composer', async () => {
  const f = fixture(); try {
    const image = join(f.dir, 'proof.png'); writeFileSync(image, outgoingPng);
    const h = f.put('details-media-failure'); h.thread.cwd = f.dir;
    h.turns[0].items[0].text = `Done.\n![Proof](<${image}>)`;
    f.inbox.data.settings.routine = 'inbox'; await f.scan();
    const item = f.inbox.list('updates')[0];
    f.assistant.telegram.sendImages = async () => { throw new Error('Upload uncertain'); };
    await f.assistant.controls.item(item.id);
    assert.equal(f.sent.length, 2);
    assert.ok(f.sent.every(m => !m.keyboard.force_reply));
    assert.equal(f.inbox.data.nextReplyMessageId, String(f.sent[0].message.message_id));
    f.advance(49 * 60 * 60_000); f.inbox.review(item.id);
    await f.assistant.controls.flushCleanup();
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    let general;
    f.assistant.routeFreshMessage = async text => { general = text; return 'awaiting-route'; };
    await f.say('New general question'); await f.assistant.serial;
    assert.equal(general, 'New general question');
    const edits = f.calls.filter(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0);
    assert.equal(edits.length, 2);
    assert.ok(edits.every(c => !c.params.reply_markup.force_reply && !c.params.reply_markup.inline_keyboard.length));
  } finally { f.cleanup(); }
});

test('bridge image attachments retain job replies and digest mode defers images until Details', async () => {
  const f = fixture(); try {
    const image = join(f.dir, 'proof.png'); writeFileSync(image, outgoingPng);
    let uploads = 0;
    f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
      uploads++; await record({ message_id: 810 + uploads }); return [{ message_id: 810 + uploads }];
    };
    f.store.data.jobs.j = { id: 'j', project: 'A', roots: [], imageRoots: [f.dir], executionMode: 'read-only-control', threadId: 'worker', status: 'completed' };
    const bridge = await f.assistant.notify('bridge-image', `Done.\n![Proof](<${image}>)`, { source: 'bridge', kind: 'completion', jobId: 'j', label: 'A', imageSource: `Done.\n![Proof](<${image}>)` });
    assert.equal(f.store.data.replies['811'], 'j'); assert.equal(bridge.mediaDelivery.status, 'delivered');
    const h = f.put('digest-image'); h.thread.cwd = f.dir; h.turns[0].items[0].text = `Done.\n![Proof](<${image}>)`;
    f.inbox.data.settings.routine = 'digest'; await f.scan(); assert.equal(uploads, 1);
    const item = f.inbox.list('updates').find(i => i.route?.threadId === 'digest-image');
    await Promise.all([f.assistant.controls.item(item.id), f.assistant.controls.item(item.id)]);
    assert.equal(uploads, 2); assert.equal(f.store.data.desktopReplies['812'].threadId, 'digest-image');
  } finally { f.cleanup(); }
});

test('image-like metadata cannot attach files and refreshed question wording is never cached behind media state', async () => {
  const f = fixture(); try {
    const image = join(f.dir, 'proof.png'); writeFileSync(image, outgoingPng);
    let uploads = 0;
    f.assistant.telegram.sendImages = async (chat, images, label, replyTo, record) => {
      uploads++; await record({ message_id: 850 }); return [{ message_id: 850 }];
    };
    const metadata = f.put('metadata-image'); metadata.thread.cwd = f.dir;
    metadata.thread.title = '![Metadata only](proof.png)'; await f.scan();
    assert.equal(uploads, 0);
    const h = f.put('changing-image', 'input'); h.thread.cwd = f.dir;
    h.turns[0].items[0].text = `Old wording ![Proof](<${image}>)\n- Blue\n- Green`;
    await f.scan(); const item = f.inbox.list().find(i => i.route?.threadId === 'changing-image');
    assert.equal(uploads, 1);
    h.turns[0].items[0].text = `New wording ![Current proof](<${image}>)\n- Red\n- Green`;
    await f.scan(); await f.assistant.controls.item(item.id);
    assert.equal(uploads, 1); assert.match(f.sent.at(-1).text, /New wording Image: Current proof/);
    assert.doesNotMatch(f.sent.at(-1).text, /Old wording/);
    assert.ok(answerButtons(f.sent.at(-1)).some(b => b.text === 'Red'));
  } finally { f.cleanup(); }
});

test('desktop choices send the full answer to the source once across project switches and copied Details', async () => {
  const f = fixture(); try {
    const h = f.put('choices', 'input'), label = 'Blue ' + 'very long option '.repeat(10);
    h.turns[0].items[0].text = `Which color?\n- ${label}\n- Green`;
    await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
    assert.equal(answerButtons(original).length, 2);
    assert.equal(answerButtons(original)[0].text, label);
    for (const b of answerButtons(original)) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    f.store.data.selectedProjectId = 'b'; await f.assistant.controls.item(item.id); const details = f.sent.at(-1);
    const data = answerButtons(details)[0].callback_data;
    await f.callback(data, details.message, 2); assert.equal(f.submissions.length, 0);
    await f.callback(data, { ...details.message, message_id: 999 }); await f.assistant.serial;
    assert.equal(f.submissions.length, 0);
    await f.callback(data, details.message); await f.assistant.serial;
    await f.callback(answerButtons(original)[1].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.equal(f.submissions[0].id, 'choices');
    assert.ok(f.submissions[0].text.includes(label)); assert.equal(f.store.data.selectedProjectId, 'b');
    const receipts = f.calls.filter(c => c.method === 'editMessageText' && c.params.reply_markup.inline_keyboard.length === 0);
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every(c => c.params.text.includes(label)));
    assert.equal(answerButtons({ keyboard: f.assistant.controls.buttons(item) }).length, 0);
  } finally { f.cleanup(); }
});

test('desktop choice clicks recheck native answers and changed options before sending', async () => {
  const f = fixture(); try {
    const h = f.put('choices', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const original = f.sent[0], data = answerButtons(original)[0].callback_data;
    h.turns[0].items[0].text = 'Which color?\n- Red\n- Green';
    await f.callback(data, original.message); await f.assistant.serial; assert.equal(f.submissions.length, 0);
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    h.turns[0].items.push({ type: 'userMessage', content: [{ type: 'text', text: '<send_user_message_question_reply>' + JSON.stringify([
      { questionItemId: JSON.stringify(['request_user_input_async', 'call_choices', 0]), question: 'Which color?', answer: 'Blue' }
    ]) + '</send_user_message_question_reply>' }] });
    await f.callback(data, original.message); await f.assistant.serial; assert.equal(f.submissions.length, 0);
    await f.scan(); assert.equal(answerButtons({ keyboard: f.assistant.controls.buttons(f.inbox.get(Object.keys(f.inbox.data.items)[0])) }).length, 0);
  } finally { f.cleanup(); }
});

test('desktop choices verify paginated questions, later answers and changes during paging', async () => {
  for (const mode of ['open', 'completed', 'answered on older page', 'partial answer on older page', 'final on older page',
    'answered during read', 'new turn during read', 'new turn before tap', 'final during read']) {
    const f = fixture(); try {
      const h = f.put('busy-question', 'input'), turn = h.turns[0];
      turn.items[0].text = 'Which color?\n- Blue\n- Green';
      if (mode === 'partial answer on older page') turn.items[0].text += '\n\nWhich size?\n- Small\n- Large';
      await f.scan();
      const original = f.sent[0], item = f.inbox.list()[0];
      const [question] = turn.items;
      turn.items = Array.from({ length: 32 }, (_, index) => ({ type: 'commandExecution', id: `command-${index}` }));
      turn.nextItemCursor = 'recent-activity';
      if (['completed', 'final on older page'].includes(mode)) turn.status = 'completed';
      const finalMessage = { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'The work is done.' };
      const nativeAnswer = { type: 'userMessage', id: 'owner-answer', content: [{ type: 'text', text:
        '<send_user_message_question_reply>' + JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', question.id, 0]),
          question: 'Which color?', answer: 'Green' }]) + '</send_user_message_question_reply>' }] };
      const cursors = [];
      f.tools.readItems = async (id, hostId, cursor) => {
        assert.equal(id, h.thread.id); assert.equal(hostId, 'local'); cursors.push(cursor);
        if (cursor === 'recent-activity') {
          const laterItem = mode === 'final on older page' ? finalMessage : mode.endsWith('on older page') ? nativeAnswer :
            { type: 'commandExecution', id: 'earlier-command' };
          return { items: [laterItem], nextItemCursor: 'earlier' };
        }
        if (mode === 'answered during read') { turn.items.shift(); turn.items.push(nativeAnswer); }
        if (mode === 'new turn during read') h.turns.unshift({ id: 'new-turn', items: [] });
        if (mode === 'final during read') {
          turn.items.shift(); turn.items.push(finalMessage);
          turn.status = 'completed';
        }
        return { items: [question] };
      };
      await f.scan();
      assert.equal(item.status, 'open', mode);
      if (mode === 'open') {
        const lastVerified = item.observedAt;
        f.advance(60_000); await f.scan();
        assert.equal(item.observedAt, lastVerified, 'unchanged metadata does not refresh an omitted question');
      }
      assert.deepEqual(cursors, [], 'background scans keep their existing history budget');
      if (mode === 'new turn before tap') {
        h.turns.unshift({ id: 'new-turn', status: 'inProgress', items: [{ type: 'userMessage', id: 'other-reply',
          content: [{ type: 'text', text: 'Owner replied in Telegram [request another-answer] to a different question' }] }] });
        await f.scan();
        assert.equal(item.status, 'resolved');
        await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
        assert.deepEqual(cursors, []);
        assert.equal(f.submissions.length, 0);
        continue;
      }
      await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
      assert.deepEqual(cursors, ['recent-activity', 'earlier']);
      const shouldSend = ['open', 'completed'].includes(mode);
      assert.equal(f.submissions.length, shouldSend ? 1 : 0, mode);
      if (mode.startsWith('answered')) assert.equal(item.resolution, 'Answered in Codex.');
      if (mode.startsWith('final') || mode === 'new turn during read') assert.equal(item.status, 'resolved', mode);
      if (mode === 'partial answer on older page') {
        assert.deepEqual(item.answeredQuestionIndexes, [0]);
        assert.equal(answerButtons({ keyboard: f.assistant.controls.buttons(item) }).length, 2);
      }
      if (shouldSend) {
        assert.equal(f.submissions[0].id, h.thread.id);
        assert.match(f.submissions[0].text, /My answer: Blue/);
      }
    } finally { f.cleanup(); }
  }
});

test('an unverified older question does not release a held Telegram alert', async () => {
  const f = fixture(); try {
    f.assistant.controls.activity.setMode('auto');
    const h = f.put('held-question', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan();
    const item = f.inbox.list()[0];
    assert.equal(item.delivery, 'held');
    const [question] = h.turns[0].items;
    h.turns[0].items = [{ type: 'commandExecution', id: 'later' }];
    h.turns[0].nextItemCursor = 'earlier';
    await f.scan();
    assert.equal(item.status, 'open');
    f.assistant.controls.activity.setMode('always');
    await f.assistant.controls.flushHeld();
    assert.equal(f.sent.length, 0);
    h.turns[0].items.unshift(question);
    delete h.turns[0].nextItemCursor;
    await f.scan(); await f.assistant.controls.flushHeld();
    assert.equal(item.delivery, 'delivered');
    assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('discovery only alerts on questions that follow the final message in a completed turn', async () => {
  const f = fixture(); try {
    const h = f.put('completed-questions', 'input'), turn = h.turns[0];
    turn.status = 'completed';
    turn.items[0].text = 'Which old color?\n- Blue\n- Green';
    turn.items.push({ type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'The color work is done.' },
      { type: 'agentMessage', id: 'call_next', phase: 'final_answer', text: 'Which size?\n- Small\n- Large' });
    await f.scan();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /Which size/);
    assert.doesNotMatch(f.sent[0].text, /Which old color/);
  } finally { f.cleanup(); }
});

test('multi-question choices keep their original indexes after another question is answered', async () => {
  const f = fixture(); try {
    const h = f.put('multi', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const original = f.sent[0]; assert.equal(answerButtons(original).length, 4);
    h.turns[0].items.push({ type: 'userMessage', content: [{ type: 'text', text: '<send_user_message_question_reply>' + JSON.stringify([
      { questionItemId: JSON.stringify(['request_user_input_async', 'call_multi', 0]), question: 'Which color?', answer: 'Blue' }
    ]) + '</send_user_message_question_reply>' }] });
    await f.scan(); const item = f.inbox.list()[0];
    assert.equal(answerButtons({ keyboard: f.assistant.controls.buttons(item) }).length, 2);
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 0);
    await f.callback(answerButtons(original)[3].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.match(f.submissions[0].text, /Which size\?[\s\S]*Large/);
  } finally { f.cleanup(); }
});

test('desktop groups collect every choice before one follow-up creates a newer turn', async () => {
  const f = fixture(); try {
    const h = f.put('batch', 'input'); h.turns[0].status = 'completed'; h.thread.status.type = 'idle';
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    f.tools.send = async (id, text) => {
      f.submissions.push({ id, text }); h.turns.unshift({ id: 'new-turn', status: 'inProgress', items: [] });
      h.thread.status.type = 'active';
      return { status: 'sent' };
    };
    await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 0);
    assert.match(f.calls.filter(c => c.method === 'answerCallbackQuery').at(-1).params.text, /Saved.*1 more answer/);
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].choiceSubmissions['0'].status, 'saved');
    await f.scan(); assert.equal(f.inbox.list().length, 1);
    await f.callback(answerButtons(original)[3].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.match(f.submissions[0].text, /Which color\?[\s\S]*Blue[\s\S]*Which size\?[\s\S]*Large/);
    assert.ok(Object.values(item.choiceSubmissions).every(c => c.status === 'submitted'));
    await f.scan(); assert.equal(item.status, 'resolved');
  } finally { f.cleanup(); }
});

test('free text includes a saved desktop choice when answering the rest of a group', async () => {
  const f = fixture(); try {
    const h = f.put('mixed', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    await f.say('Use a custom medium size.', original.message.message_id); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.match(f.submissions[0].text, /Blue[\s\S]*custom medium/);
    assert.equal(item.choiceSubmissions['0'].status, 'submitted');
  } finally { f.cleanup(); }
});

test('choice and selected-status labels redact credentials before sending Telegram markup', async () => {
  const f = fixture(); try {
    const h = f.put('redacted-choice', 'input');
    h.turns[0].items[0].text = 'Which setting?\n- password=sampleSecretValue\n- TEST_SECRET';
    await f.scan(); const original = f.sent[0];
    assert.doesNotMatch(JSON.stringify(original.keyboard), /sampleSecretValue|TEST_SECRET/);
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    assert.match(f.submissions[0].text, /password=sampleSecretValue/);
    assert.doesNotMatch(JSON.stringify(f.calls.filter(c => /^editMessage/.test(c.method))), /sampleSecretValue|TEST_SECRET/);
  } finally { f.cleanup(); }
});

test('a queued or uncertain text answer prevents a stale button from submitting the question again', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(); try {
      const h = f.put('text-claim', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
      await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
      f.tools.send = async (id, text) => {
        f.submissions.push({ id, text });
        if (uncertain) throw new Error('Connection lost after sending');
        return { status: 'queued' }; // Original native turn and question remain current.
      };
      await f.say('Custom blue', original.message.message_id); await f.assistant.serial;
      await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
      assert.equal(f.submissions.length, 1);
      assert.equal(answerButtons({ keyboard: f.assistant.controls.buttons(item) }).length, 0);
      assert.ok(new StateStore(f.store.file).data.inbox.items[item.id].answerSubmissionId);
    } finally { f.cleanup(); }
  }
});

test('a failed Telegram confirmation cannot erase a durably collected desktop choice', async () => {
  const f = fixture(); try {
    const h = f.put('confirm-failed', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
    const call = f.assistant.telegram.call;
    let popupFailures = 0;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'answerCallbackQuery') { popupFailures++; throw new Error('Telegram confirmation timed out'); }
      return call(method, params);
    };
    f.assistant.telegram.send = async () => { throw new Error('Fallback notice timed out'); };
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    assert.equal(new StateStore(f.store.file).data.inbox.items[item.id].choiceSubmissions['0'].status, 'saved');
    await f.callback(answerButtons(original)[3].callback_data, original.message); await f.assistant.serial;
    assert.equal(popupFailures, 2);
    assert.equal(f.submissions.length, 1); assert.match(f.submissions[0].text, /Blue[\s\S]*Large/);
  } finally { f.cleanup(); }
});

test('queued and uncertain button answers cannot be replayed through free text', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(); try {
      const h = f.put('button-claim', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
      await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
      f.tools.send = async (id, text) => {
        f.submissions.push({ id, text });
        if (uncertain) throw new Error('Connection lost after sending');
        return { status: 'queued' };
      };
      await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
      const claim = item.answerSubmissionId;
      await f.say('Blue', original.message.message_id); await f.assistant.serial;
      assert.equal(f.submissions.length, 1); assert.equal(item.answerSubmissionId, claim);
    } finally { f.cleanup(); }
  }
});

test('changed groups keep valid saved choices and release only changed unsubmitted selections', async () => {
  for (const changeSavedQuestion of [false, true]) {
    const f = fixture(); try {
      const h = f.put('changed-group', 'input');
      h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
      await f.scan(); const original = f.sent[0], item = f.inbox.list()[0];
      await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
      h.turns[0].items[0].text = changeSavedQuestion ? 'Which color?\n- Red\n- Green\n\nWhich size?\n- Small\n- Large'
        : 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Medium\n- Large';
      if (changeSavedQuestion) {
        // Free text also rechecks saved selections before the next scan.
        await f.say('Use red and medium instead.', original.message.message_id); await f.assistant.serial;
        assert.equal(item.choiceSubmissions['0'], undefined);
        assert.match(f.submissions[0].text, /His new message:\nUse red and medium instead\./);
      } else {
        await f.scan(); assert.equal(item.choiceSubmissions['0'].status, 'saved');
        await f.assistant.controls.item(item.id); const details = f.sent.at(-1);
        await f.callback(answerButtons(details)[0].callback_data, details.message); await f.assistant.serial;
        assert.match(f.submissions[0].text, /Blue[\s\S]*Medium/);
      }
      assert.equal(f.submissions.length, 1);
    } finally { f.cleanup(); }
  }
});

test('native choice buttons and free text answer separate questions without duplicate native responses', async () => {
  const f = fixture(); try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 88, method: 'item/tool/requestUserInput', params: { threadId: 'worker', questions: [
      { id: 'color', question: 'Which color?', options: [{ label: 'Blue', description: 'A blue background' }, { label: 'Green' }] },
      { id: 'size', question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] }
    ] } });
    const first = f.sent[0], second = f.sent[1];
    const firstItem = f.inbox.list().find(item => item.questionId === 'color');
    await f.assistant.controls.item(firstItem.id);
    assert.ok(f.inbox.data.nextReplyMessageId);
    await f.callback(answerButtons(first)[0].callback_data, first.message); await f.assistant.serial;
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    await f.assistant.controls.item(firstItem.id);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    assert.equal(f.native.length, 0); assert.equal(f.inbox.list().length, 2);
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    await f.callback(answerButtons(first)[1].callback_data, first.message); await f.assistant.serial;
    await f.say('Large', second.message.message_id);
    assert.equal(f.native.length, 1); assert.deepEqual(f.native[0].value.answers, { color: { answers: ['Blue'] }, size: { answers: ['Large'] } });
    await f.callback(answerButtons(second)[0].callback_data, second.message); await f.assistant.serial;
    assert.equal(f.native.length, 1); assert.equal(f.inbox.list().length, 0);
  } finally { f.cleanup(); }
});

test('uncertain desktop choice submissions stay claimed on disk and are never replayed', async () => {
  const f = fixture(); try {
    const h = f.put('uncertain-choice', 'input'); h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const original = f.sent[0];
    f.tools.send = async (id, text) => { f.submissions.push({ id, text }); throw new Error('Connection lost after sending'); };
    await f.callback(answerButtons(original)[0].callback_data, original.message); await f.assistant.serial;
    await f.callback(answerButtons(original)[1].callback_data, original.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 1);
    const saved = new StateStore(f.store.file).data.inbox.items[f.inbox.list()[0].id];
    assert.equal(saved.choiceSubmissions['0'].status, 'unknown');
  } finally { f.cleanup(); }
});

test('Home from a notification opens below the notification and retires the previous menu', async () => {
  const f = fixture(); try {
    await Promise.all([f.say('/menu'), f.say('/help'), f.say('/settings')]);
    const home = f.sent[0].message;
    for (const command of ['/inbox', '/project', '/updates', '/cleanup', '/connection', '/menu']) await f.say(command);
    assert.equal(f.sent.length, 1, 'navigation commands must reuse the existing Home message');
    assert.equal(String(new StateStore(f.store.file).data.inbox.homePanelId), String(home.message_id));
    assert.ok(f.calls.filter(c => c.method === 'editMessageText').every(c => c.params.message_id === home.message_id));
    f.put('source-update'); await f.scan(); const notification = f.sent.at(-1).message;
    const count = f.sent.length;
    await f.callback('ctl:home', notification);
    assert.equal(f.sent.length, count + 1); assert.ok(!f.inbox.data.panels[notification.message_id]);
    assert.equal(f.inbox.data.homePanelId, String(f.sent.at(-1).message.message_id));
    await f.assistant.controls.flushCleanup();
    assert.ok(f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === home.message_id));
    assert.equal(f.store.data.desktopReplies[notification.message_id].threadId, 'source-update');
    assert.equal(f.native.length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('Home recovers confirmed deletion but never duplicates an unknown edit outcome', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const home = f.sent[0].message, call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageText' && params.message_id === home.message_id)
        throw Object.assign(new Error('Gone'), { telegramReason: 'message-missing' });
      return call(method, params);
    };
    await f.say('/settings');
    assert.equal(f.sent.length, 2); assert.ok(f.inbox.data.panels[home.message_id].dismissedAt);
    assert.equal(String(f.inbox.data.homePanelId), String(f.sent.at(-1).message.message_id));
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'editMessageText') throw new Error('Unknown connection outcome');
      return call(method, params);
    };
    await assert.rejects(f.say('/help'), /Unknown connection/);
    assert.equal(f.sent.length, 2);
  } finally { f.cleanup(); }
});

test('digest navigation and resolved Details keep the existing Home panel', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const home = f.sent[0].message;
    await f.assistant.controls.panel('Your updates', { inline_keyboard: [[{ text: 'Updates', callback_data: 'ctl:updates:0' }]] }, undefined, 'digest');
    const digest = f.sent.at(-1).message;
    await f.callback('ctl:updates:0', digest);
    assert.equal(f.sent.length, 2);
    assert.equal(String(f.inbox.data.homePanelId), String(home.message_id));
    assert.equal(f.inbox.data.panels[digest.message_id].view, 'digest');
    assert.equal(f.calls.filter(c => c.method === 'editMessageText').at(-1).params.message_id, home.message_id);
    const item = f.inbox.observe('closed-details', { source: 'desktop', kind: 'completion', label: 'Reviewed result' });
    f.inbox.review(item.id); await f.assistant.controls.item(item.id);
    assert.equal(f.sent.length, 2);
  } finally { f.cleanup(); }
});

test('automatic inbox refreshes cannot overwrite newer Home navigation in either queue order', async () => {
  for (const first of ['refresh', 'navigation']) {
    const f = fixture(); try {
      f.put('home-refresh-race', 'input'); await f.scan(); await f.say('/inbox');
      const home = f.sent.at(-1).message;
      f.inbox.resolve(f.inbox.list()[0], 'Answered in Codex.');
      let entered, release;
      const waiting = new Promise(resolve => { entered = resolve; });
      const held = new Promise(resolve => { release = resolve; });
      const call = f.assistant.telegram.call;
      if (first === 'refresh') f.assistant.telegram.call = async (method, params) => {
        if (method === 'editMessageText' && /No open requests/.test(params.text)) { entered(); await held; }
        return call(method, params);
      };
      else f.tools.list = async () => { entered(); await held; return []; };
      const pending = first === 'refresh' ? f.assistant.controls.refreshClosedInboxPanels() : f.assistant.controls.open('running');
      await waiting;
      const later = first === 'refresh' ? f.assistant.controls.open('settings') : f.assistant.controls.refreshClosedInboxPanels();
      await new Promise(resolve => setImmediate(resolve)); release();
      await Promise.all([pending, later]);
      const expected = first === 'refresh' ? 'settings' : 'running';
      assert.equal(f.inbox.data.panels[home.message_id].view, expected);
      const last = f.calls.filter(c => c.method === 'editMessageText' && c.params.message_id === home.message_id).at(-1).params.text;
      assert.match(last, expected === 'settings' ? /Notification settings/ : /Running work/);
    } finally { f.cleanup(); }
  }
});

test('successful answer buttons use a popup without a new confirmation message', async () => {
  const f = fixture(); try {
    f.put('quiet-button', 'input').turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const message = f.sent[0];
    await f.callback(answerButtons(message)[1].callback_data, message.message); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.equal(f.sent.length, 1);
    assert.ok(f.calls.some(c => c.method === 'answerCallbackQuery' && /Sent.*quiet-button/s.test(c.params.text || '')));
  } finally { f.cleanup(); }
});

test('housekeeping records only controls and offers silent closable help', async () => {
  const f = fixture(); try {
    let dispatched = 0; f.assistant.coordinate = async () => { dispatched++; };
    const send = (id, text) => f.assistant.handleUpdate({ update_id: id, message: { message_id: id,
      from: { id: 1 }, chat: { id: 1, type: 'private' }, text } });
    await send(1001, '/menu'); await send(1002, '/dismiss');
    const help = f.sent.at(-1);
    assert.equal(help.options?.silent, true);
    assert.ok(help.keyboard.inline_keyboard.flat().some(b => b.callback_data === 'ctl:hide'));
    await send(1003, 'Inspect this project'); await f.assistant.serial;
    assert.equal(dispatched, 1);
    assert.ok(f.inbox.data.housekeeping['1001']); assert.ok(f.inbox.data.housekeeping['1002']);
    assert.equal(f.inbox.data.housekeeping['1003']?.delivery, 'submitted');
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 1003), 'ordinary prompts wait for explicit cleanup');
    await f.assistant.callback({ id: 'foreign-hide', data: 'ctl:hide', from: { id: 2 }, message: help.message });
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === help.message.message_id));
    await f.assistant.callback({ id: 'owner-hide', data: 'ctl:hide', from: { id: 1 }, message: help.message });
    assert.equal(f.inbox.data.housekeeping[help.message.message_id].cleanup.status, 'deleted');
  } finally { f.cleanup(); }
});

const ownerReply = (f, id, text, target) => f.assistant.handleUpdate({ update_id: f.store.data.offset,
  message: { message_id: id, date: Math.floor(f.inbox.now() / 1000), text,
    from: { id: 1 }, chat: { id: 1, type: 'private' },
    ...(target ? { reply_to_message: typeof target === 'object' ? target : { message_id: target } } : {}) } });

test('Home offers direct project and Auto controls, with no routing changes from stale taps', async () => {
  const f = fixture(); try {
    f.store.data.selectedProjectId = 'a';
    await f.say('/menu');
    const { message, keyboard } = f.sent[0];
    const buttons = keyboard.inline_keyboard.flat();
    const labels = () => JSON.parse(f.inbox.data.panels[message.message_id].signature)[1].inline_keyboard.flat().map(b => b.text);
    assert.equal(keyboard.inline_keyboard.length, 4);
    assert.ok(!labels().includes('Running'));
    assert.ok(labels().includes('General'));
    assert.ok(buttons.some(b => b.text === 'Set project' && b.callback_data === 'ctl:projects'));
    assert.ok(buttons.some(b => b.text === 'Auto' && b.callback_data === 'ctl:auto'));
    await f.callback('ctl:general', message);
    assert.equal(f.store.data.generalDestination, true);
    assert.equal(JSON.parse(f.inbox.data.panels[message.message_id].signature)[0], 'Home\nSend to: General  ·  ✎ Type now');
    assert.ok(!labels().includes('General'));
    assert.ok(labels().includes('Auto'));
    await f.callback('ctl:more', message);
    assert.ok(labels().includes('Running'));
    await f.callback('ctl:auto', message);
    assert.equal(f.store.data.generalDestination, true);
    await f.callback('ctl:home', message);
    await f.callback('ctl:auto', message);
    assert.ok(!new StateStore(f.store.file).data.generalDestination);
    assert.ok(!labels().includes('Auto'));
    assert.ok(labels().includes('General'));
    assert.equal(f.store.data.selectedProjectId, null);
    await f.say('/general');
    await f.say('/auto');
    assert.ok(!f.store.data.generalDestination);
    assert.equal(f.sent.length, 1);
    assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('browsing never sends plain messages to Auto or a pinned project, even after restart', async () => {
  const f = fixture(); try {
    const routed = [];
    f.assistant.routeFreshMessage = async text => routed.push(text);
    f.assistant.coordinate = async (text, id) => routed.push(id);
    await f.say('/chats');
    const menu = f.sent[0].message;
    const panel = f.inbox.data.panels[menu.message_id];
    const pick = label => JSON.parse(panel.signature)[1].inline_keyboard.flat().find(b => b.text === label).callback_data;
    await f.say('Too early');
    await f.assistant.serial;
    assert.deepEqual(routed, []);
    assert.match(f.sent.at(-1).text, /Nothing was sent/);
    f.store.data.selectedProjectId = 'b';
    await f.callback(pick('Project A'), menu);
    assert.match(JSON.parse(panel.signature)[0], /Project A[\s\S]*Tap/);
    assert.equal(f.store.data.selectedProjectId, 'b');
    await f.say('Still browsing');
    await f.assistant.serial;
    assert.deepEqual(routed, []);
    const restarted = new Assistant({ store: new StateStore(f.store.file), telegram: f.assistant.telegram,
      rpc: new EventEmitter(), projects: f.assistant.projects, workspace: f.dir });
    try {
      restarted.coordinate = async () => routed.push('unexpected');
      await restarted.handleUpdate({ update_id: 500, message: { from: { id: 1 }, chat: { id: 1, type: 'private' }, text: 'After restart' } });
      await restarted.serial;
      assert.deepEqual(routed, []);
    } finally { restarted.close(); }
    await f.callback(pick('Message the project'), menu);
    assert.match(JSON.parse(panel.signature)[0], /Project A[\s\S]*Type/);
    await f.say('Go ahead');
    await f.assistant.serial;
    assert.deepEqual(routed, ['a']);
    await f.say('/project');
    await f.say('Still choosing');
    await f.assistant.serial;
    assert.deepEqual(routed, ['a']);
  } finally { f.cleanup(); }
});

test('chat preview keeps a single long exchange compact and lets me expand it in place', async () => {
  const f = fixture(); try {
    const h = f.put('single');
    h.turns[0].items = [
      { type: 'userMessage', content: [{ type: 'text', text: 'Start\n\n' + 'word '.repeat(24) + 'question end' }] },
      { type: 'agentMessage', text: 'answer '.repeat(34) + 'answer end' }
    ];
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [{ id: 'single', cwd: projectA, name: 'Design' }] });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data, menu);
    await click('Design');
    const first = view()[0];
    assert.match(first, /You · Start word.*…\n\nCodex · answer.*…\n\n✎ Type now/);
    assert.doesNotMatch(first, /question end|answer end/);
    await click('Expand');
    assert.match(view()[0], /question end[\s\S]*answer end/);
    await click('Less');
    assert.equal(view()[0], first);
    assert.equal(f.store.data.activeChat.threadId, 'single');
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('chat preview opens on the latest exchange and expands in place without selecting a new route', async () => {
  const f = fixture(); try {
    const h = f.put('recent');
    h.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text', text: 'Latest request' }] });
    h.turns.push({ items: [{ type: 'agentMessage', text: 'Earlier answer' }] });
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [{ id: 'recent', cwd: projectA, name: 'Design' }] });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data, menu);
    await click('Design');
    const first = view()[0];
    assert.match(first, /Project A · Design[\s\S]*You · Latest request[\s\S]*Codex · Finished[\s\S]*Type/);
    assert.doesNotMatch(first, /Earlier answer|Recent messages/);
    assert.deepEqual(view()[1].inline_keyboard.map(row => row.map(b => b.text)), [['Back', 'Earlier', 'Refresh', 'Home']]);
    const route = structuredClone(f.store.data.activeChat);
    await click('Earlier');
    assert.match(view()[0], /Earlier answer[\s\S]*Latest request/);
    assert.match(view()[0], /Latest request[\s\S]*Project A · Design[\s\S]*✎ Type now/);
    assert.equal(view()[0].split('Project A · Design').length, 2);
    await click('Latest');
    assert.equal(view()[0], first);
    assert.deepEqual(f.store.data.activeChat, route);
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
    await f.say('/status');
    const side = f.sent.at(-1).message;
    assert.notEqual(side.message_id, menu.message_id);
    await click('Back');
    assert.equal(f.inbox.data.homePanelId, String(menu.message_id));
    assert.ok(f.inbox.data.panels[side.message_id].dismissedAt);
    await f.say('No longer in the chat');
    await f.assistant.serial;
    assert.equal(f.native.length, 0);
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('a busy preview finds the prompt on its own turn and never shows an older answer as current', async () => {
  const f = fixture(); try {
    const h = f.put('busy');
    h.turns.unshift({ id: 'active', status: 'inProgress', items: [{ type: 'toolCall' }], nextItemCursor: 'earlier' });
    const thread = { id: 'busy', name: 'Launch', cwd: projectA };
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [thread] });
    let turnId = 'active';
    f.tools.readItems = async (threadId, host, cursor) => {
      assert.equal(host, 'local'); assert.equal(cursor, 'earlier');
      return { threadId, turnId, items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Latest instruction' }] }] };
    };
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data, menu);
    await click('Launch');
    assert.match(view()[0], /Latest instruction[\s\S]*Codex is working/);
    assert.doesNotMatch(view()[0], /Finished the requested work/);
    turnId = 'different';
    await click('Refresh');
    assert.match(view()[0], /Codex is working/);
    assert.doesNotMatch(view()[0], /Latest instruction|Finished the requested work/);
    await click('Earlier');
    assert.match(view()[0], /Finished the requested work[\s\S]*Codex is working/);
  } finally { f.cleanup(); }
});

test('Telegram previews show only the verified request, including an earlier paged reply', async () => {
  const f = fixture(); try {
    const h = f.put('relay');
    const marker = 'Owner replied in Telegram [request 81]';
    const submitted = f.store.data.desktopSubmissions['81'] = { threadId: 'relay', status: 'submitted',
      resultTurnId: h.turns[0].id, requestMarker: marker };
    f.store.data.coordinator = 'sender';
    const relay = { type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
      output: { text: '<codex_delegation>\n<source_thread_id>sender</source_thread_id>\n<input>' +
        marker + ' to this earlier completion from this conversation:\n&lt;quoted_context&gt;\nOld text\n&lt;/quoted_context&gt;\n\nHis new message:\n' +
        'Review A &amp; B\n\nImages attached through Telegram are saved locally on this computer. Hidden path\n</input>\n</codex_delegation>' } };
    h.turns[0].items.unshift(relay);
    const thread = { id: 'relay', name: 'Design', cwd: projectA };
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [thread] });
    const read = f.tools.read;
    f.tools.read = async (id, host, options) => {
      const data = await read(id);
      if (!options?.includeOutputs) for (const turn of data.turns) for (const i of turn.items) delete i.output;
      return data;
    };
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data, menu);
    await click('Design');
    assert.match(view()[0], /You · Review A & B[\s\S]*Codex · Finished/);
    assert.doesNotMatch(view()[0], /Old text|quoted_context|Hidden path|request 81|delegation/);
    for (const change of [{ threadId: 'other' }, { resultTurnId: 'other' }, { status: 'unknown' }, { requestMarker: 'wrong' }]) {
      f.store.data.desktopSubmissions['81'] = { ...submitted, ...change };
      await click('Refresh');
      assert.doesNotMatch(view()[0], /Review A|Old text|Hidden path/);
    }
    f.store.data.desktopSubmissions['81'] = submitted;
    const original = relay.output.text;
    for (const invalid of [original.replace('sender', 'stranger'), original.slice(0, -12),
      original.replace('&lt;/quoted_context&gt;', '')]) {
      relay.output.text = invalid;
      await click('Refresh');
      assert.doesNotMatch(view()[0], /Review A|Old text|Hidden path|request 81|delegation/);
    }
    relay.output.text = original;
    h.turns[0].items.shift();
    h.turns[0].nextItemCursor = 'older';
    h.turns.unshift({ id: 'new', status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Follow up' }] }] });
    let pages = 0;
    f.tools.readItems = async (threadId, host, cursor, options) => {
      pages++;
      return { threadId, turnId: submitted.resultTurnId, items: options?.includeOutputs ? [relay] : [] };
    };
    await click('Refresh');
    assert.equal(pages, 0);
    await click('Earlier');
    assert.match(view()[0], /You · Review A & B[\s\S]*You · Follow up/);
    assert.equal(pages, 1);
    await click('Latest');
    assert.doesNotMatch(view()[0], /Review A/);
    f.tools.readItems = async () => ({ threadId: 'relay', turnId: submitted.resultTurnId, hostId: 'remote', items: [relay] });
    await click('Refresh');
    await click('Earlier');
    assert.doesNotMatch(view()[0], /Review A|Old text|Hidden path/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('failed chat refresh pauses typing until Retry verifies the same project again', async () => {
  const f = fixture(); try {
    const h = f.put('moving');
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [{ id: 'moving', cwd: projectA, name: 'Launch' }] });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data, menu);
    await click('Launch');
    const read = f.tools.read;
    f.tools.read = async () => { throw Error('Temporary outage'); };
    await click('Refresh');
    assert.match(view()[0], /Finished the requested work[\s\S]*Could not refresh/);
    assert.doesNotMatch(view()[0], /Type now/);
    assert.equal(f.store.data.activeChat.threadId, 'moving');
    await f.say('Wait for a refresh');
    await f.assistant.serial;
    assert.match(f.sent.at(-1).text, /Nothing was sent/);
    assert.equal(f.submissions.length, 0);
    f.tools.read = read;
    await click('Retry');
    assert.match(view()[0], /Type now/);
    h.thread.cwd = projectB;
    await click('Refresh');
    assert.doesNotMatch(view()[0], /Type now|Finished the requested work/);
    assert.match(view()[0], /Project A[\s\S]*Launch[\s\S]*Retry/);
    assert.ok(!f.store.data.activeChat);
    await f.say('Too early');
    await f.assistant.serial;
    assert.match(f.sent.at(-1).text, /Nothing was sent/);
    assert.equal(f.submissions.length, 0);
    assert.equal(f.native.length, 0);
    h.thread.cwd = projectA;
    await click('Retry');
    assert.match(view()[0], /Type now/);
    await f.say('Continue');
    await f.assistant.serial;
    assert.deepEqual(f.submissions.map(s => s.id), ['moving']);
  } finally { f.cleanup(); }
});

test('Recent distinguishes a source folder and installed copy even with the same long chat title', async () => {
  const f = fixture(); try {
    f.assistant.projects[0].name = 'Northstar Studio Assistant';
    f.assistant.projects[1].name = 'Northstar Studio Assistant (installed)';
    const name = 'Verify all of the existing discussion routes';
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [
      { id: 'one', name, cwd: projectA }, { id: 'two', name, cwd: projectB }
    ] });
    await f.say('/chats');
    const [, [a], [b]] = f.sent[0].keyboard.inline_keyboard;
    assert.notEqual(a.text, b.text);
    assert.match(b.text, /installed/);
    assert.ok([a, b].every(btn => btn.text.length <= 40 && btn.text.includes('Verify')));
    assert.equal(f.store.data.activeChat, undefined);
  } finally { f.cleanup(); }
});

test('duplicate chat titles use dates or times and open the matching thread in both lists', async () => {
  const f = fixture(); try {
    const rows = ['first', 'second', 'third', 'unique'].map((id, i) => {
      f.put(id);
      return { id, name: i === 3 ? 'Other' : 'Discussion', cwd: projectA,
        updatedAt: new Date(2026, 3, i === 2 ? 3 : 4, 17 - i, 15).getTime() / 1000 };
    });
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: rows });
    f.assistant.rpc.call = async () => ({ data: rows });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const buttons = () => view()[1].inline_keyboard.flat();
    const click = label => f.callback(buttons().find(b => b.text === label).callback_data, menu);
    for (const prefix of ['Project A · ', '']) {
      if (!prefix) { await click('By project'); await click('Project A'); }
      const original = buttons().map(b => b.text);
      assert.equal(new Set(original).size, original.length);
      assert.ok(original.includes(prefix + 'Other'));
      const choices = original.filter(t => t.startsWith(prefix + 'Discussion'));
      assert.equal(choices.length, 3);
      assert.match(choices[0], /17:15/);
      assert.match(choices[1], /16:15/);
      assert.match(choices[2], /3 Apr/);
      for (const [i, label] of choices.entries()) {
        await click(label);
        assert.equal(f.store.data.activeChat.threadId, rows[i].id);
        assert.ok(view()[0].includes(label));
        await click('Back');
        assert.deepEqual(buttons().map(b => b.text), original);
      }
    }
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('duplicate chat titles with the same update minute keep the number in Earlier and Latest', async () => {
  const f = fixture(); try {
    const recent = ['first', 'second'].map(id => {
      const h = f.put(id);
      h.turns.push({ items: [{ type: 'agentMessage', text: 'Older answer' }] });
      return { id, name: 'Discussion', cwd: projectA, updatedAt: h.thread.updatedAt };
    });
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const click = label => f.callback(view()[1].inline_keyboard.flat().find(b => b.text === label).callback_data, menu);
    const label = 'Project A · Discussion · #2';
    await click(label);
    for (const action of ['Earlier', 'Refresh', 'Latest']) {
      await click(action);
      assert.ok(view()[0].includes(label));
      assert.equal(f.store.data.activeChat.threadId, 'second');
    }
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('duplicate chat titles stay distinct after truncation, missing dates and navigation name collisions', async () => {
  const f = fixture(); try {
    const long = 'Long discussion '.repeat(5);
    const rows = [long + 'A', long + 'B', 'Home', 'Back', 'Back · #4', 'Message the project']
      .map((name, i) => ({ id: 'hidden-id-' + i, cwd: projectA, name }));
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: rows });
    f.assistant.rpc.call = async () => ({ data: rows });
    await f.say('/chats');
    const menu = f.sent[0].message;
    const buttons = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature)[1].inline_keyboard.flat();
    const click = label => f.callback(buttons().find(b => b.text === label).callback_data, menu);
    for (const limit of [40, 56]) {
      if (limit === 56) { await click('By project'); await click('Project A'); }
      const labels = buttons().map(b => b.text);
      assert.equal(new Set(labels).size, labels.length);
      assert.ok(labels.every(t => t.length <= limit && !t.includes('hidden-id')));
      assert.equal(labels.filter(t => t.includes('Long discussion')).length, 2);
    }
    await click('Back');
    assert.ok(buttons().some(b => b.text === '✓ By project'));
    assert.ok(!f.store.data.activeChat);
  } finally { f.cleanup(); }
});

test('Recent and By project use distinct pages, restore Back and reject stale selections', async () => {
  const f = fixture(); try {
    const recent = Array.from({ length: 12 }, (_, i) => {
      f.put('chat-' + i);
      return { id: 'chat-' + i, cwd: projectA, name: 'Discussion ' + (i + 1), updatedAt: f.inbox.now() };
    });
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent });
    f.assistant.projects.push(...Array.from({ length: 11 }, (_, i) => ({
      id: 'p' + i, name: i === 0 ? 'Full width project name' : 'Site ' + i, roots: []
    })));
    f.store.data.selectedProjectId = 'b';
    await f.say('/menu');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const rows = () => view()[1].inline_keyboard.map(row => row.map(b => b.text));
    const pick = label => view()[1].inline_keyboard.flat().find(b => b.text === label).callback_data;
    const click = label => f.callback(pick(label), menu);
    assert.deepEqual(rows()[0], ['Chats']);
    await click('Chats');
    assert.match(view()[0], /^Chats · 1\/2 .*Tap a chat$/);
    assert.deepEqual(rows()[0], ['✓ Recent', 'By project']);
    assert.equal(rows().flat().includes('Project B'), false);
    const stale = pick('Project A · Discussion 1');
    await click('Next');
    await click('Project A · Discussion 12');
    assert.equal(f.store.data.activeChat.threadId, 'chat-11');
    assert.equal((view()[0].match(/✎/g) || []).length, 1);
    await click('Back');
    assert.match(view()[0], /Chats · 2\/2/);
    assert.deepEqual(rows()[0], ['✓ Recent', 'By project']);
    assert.deepEqual(rows().at(-1), ['Previous', 'Home']);
    assert.ok(!f.store.data.activeChat);
    await click('By project');
    assert.match(view()[0], /^Chats · 1\/3 .*Tap a project$/);
    assert.deepEqual(rows().slice(0, 3), [['Recent', '✓ By project'], ['Project A', 'Project B'], ['Full width project name']]);
    await f.callback(stale, menu);
    assert.ok(!f.store.data.activeChat);
    assert.doesNotMatch(view()[0], /✎/);
    await click('Next');
    f.assistant.rpc.call = async () => ({ data: [] });
    await click('Site 6');
    assert.match(view()[0], /Site 6 · Chats/);
    await click('Back');
    assert.match(view()[0], /Chats · 2\/3/);
    assert.deepEqual(rows()[0], ['Recent', '✓ By project']);
    await click('Recent');
    assert.match(view()[0], /Chats · 1\/2/);
    await click('Home');
    assert.match(view()[0], /Send to: Project B/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
    assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('project chat pages skip hidden batches and only offer Next for visible conversations', async () => {
  const f = fixture(); try {
    const chats = Array.from({ length: 8 }, (_, i) => f.put('visible-' + i).thread);
    const foreign = { id: 'outside', cwd: projectB, name: 'Outside' };
    const owned = { id: 'managed', cwd: projectA, name: 'Managed' };
    f.monitor.excludeThreadIds = () => ['managed'];
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [] });
    const batches = [
      [chats[0], foreign, owned, chats[1]], [owned, foreign], [...chats.slice(2), foreign], [owned]
    ];
    f.assistant.rpc.call = async (method, { cursor }) => {
      assert.equal(method, 'thread/list');
      const i = Number(cursor || 0);
      return { data: batches[i], nextCursor: i + 1 < batches.length ? String(i + 1) : null };
    };
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const buttons = () => view()[1].inline_keyboard.flat();
    const click = label => f.callback(buttons().find(b => b.text === label).callback_data, menu);
    const titles = () => buttons().filter(b => b.text.startsWith('Task ')).map(b => b.text);
    await click('Project A');
    assert.deepEqual(titles(), chats.slice(0, 6).map(t => t.title));
    assert.doesNotMatch(JSON.stringify(view()), /Managed|Outside/);
    await click('Next');
    assert.deepEqual(titles(), chats.slice(6).map(t => t.title));
    assert.ok(!buttons().some(b => b.text === 'Next'));
    await click(chats[6].title);
    assert.equal(f.store.data.activeChat.threadId, chats[6].id);
    await click('Back');
    assert.match(view()[0], /Page 2/);
    assert.deepEqual(titles(), chats.slice(6).map(t => t.title));
    await click('Previous');
    assert.deepEqual(titles(), chats.slice(0, 6).map(t => t.title));
    await click('Back');
    assert.ok(buttons().some(b => b.text === '✓ By project'));
    assert.ok(!f.store.data.activeChat);
    assert.equal(f.sent.length, 1);
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('project chat pages bound sparse searches, stop repeated cursors and recheck catalog assignments', async () => {
  const f = fixture(); try {
    const project = f.assistant.projects[0];
    f.assistant.projects.push({ id: 'shared', name: 'Shared', roots: [projectA] });
    const rows = Array.from({ length: 7 }, (_, i) => f.put('chat-' + i).thread);
    let queries = 0, owner = project.id;
    f.tools.list = async () => rows.map(row => ({ ...row, projectId: owner }));
    f.assistant.rpc.call = async (method, { cursor }) => {
      queries++;
      return cursor === '3' ? { data: rows, nextCursor: cursor } :
        { data: [{ id: 'foreign', cwd: projectB }], nextCursor: String(queries) };
    };
    const first = await f.assistant.chats.projectChatPage(project);
    assert.equal(first.chats.length, 0);
    assert.equal(queries, 3);
    assert.equal(first.next.cursor, '3');
    const second = await f.assistant.chats.projectChatPage(project, first.next);
    assert.equal(second.chats.length, 6);
    assert.equal(second.next.rest.length, 1);
    assert.equal(second.next.cursor, undefined);
    owner = 'shared';
    const last = await f.assistant.chats.projectChatPage(project, second.next);
    assert.deepEqual(last.chats, []);
    assert.equal(last.next, undefined);
    assert.equal(queries, 4);
  } finally { f.cleanup(); }
});

test('shared folders use live local membership for browse, preview, delivery and reply checks', async () => {
  const f = fixture(); try {
    f.assistant.projects.push({ id: 'shared', name: 'Shared', roots: [projectA] });
    const h = f.put('shared-chat');
    const thread = { id: h.thread.id, name: 'Shared discussion', cwd: projectA };
    const catalog = { ...thread, hostId: 'local', projectId: 'shared', updatedAt: h.thread.updatedAt, status: 'idle' };
    f.tools.list = async () => [{ ...catalog }];
    f.assistant.refreshContext = async () => ({ status: 'fresh', recent: [thread] });
    f.assistant.rpc.call = async method => { assert.equal(method, 'thread/list'); return { data: [thread] }; };
    await f.say('/chats');
    const menu = f.sent[0].message;
    const view = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
    const pick = label => view()[1].inline_keyboard.flat().find(b => b.text === label).callback_data;
    assert.match(JSON.stringify(view()[1]), /Shared · Shared discussion/);
    await f.callback(pick('By project'), menu);
    await f.callback(pick('Project A'), menu);
    assert.doesNotMatch(JSON.stringify(view()[1]), /Shared discussion/);
    await f.callback(pick('Back'), menu);
    await f.callback(pick('Shared'), menu);
    await f.callback(pick('Shared discussion'), menu);
    assert.match(view()[0], /^Shared · Shared discussion/);
    const route = f.store.data.activeChat;
    assert.equal(route.projectId, 'shared');
    await f.scan();
    assert.match(f.sent.at(-1).text, /^Shared · Update/);
    await f.say('Continue');
    await f.assistant.serial;
    assert.deepEqual(f.submissions.map(s => s.id), [thread.id]);
    for (const change of [{ hostId: 'remote' }, { cwd: projectB }, { projectId: 'a' }, { id: 'other' }]) {
      f.tools.list = async () => [{ ...catalog, ...change }];
      await assert.rejects(f.monitor.reply(route, 'Do not send', 7654), /moved|verify/);
    }
    f.tools.list = async () => { throw Error('unavailable'); };
    await assert.rejects(f.monitor.reply(route, 'Do not send', 7654), /moved|verify/);
    assert.equal(f.submissions.length, 1);
    assert.equal(f.store.data.desktopSubmissions['7654'], undefined);
  } finally { f.cleanup(); }
});

test('recent shortcuts verify the chat, accept only current preview quotes, and return to Chats', async () => {
  const f = fixture(); try {
    f.assistant.telegram.token = '42:TEST_SECRET';
    const chat = f.put('recent');
    chat.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text',
      text: 'Owner replied in Telegram [request 123] in this conversation:\n\nLast message' }] });
    const snapshot = { status: 'fresh', recent: [
      { id: 'managed', cwd: projectA, name: 'Private worker' },
      { id: 'outside', cwd: unrelatedRoot, name: 'Unrelated' },
      { id: 'recent', cwd: projectA, name: 'Design' }
    ] };
    f.monitor.excludeThreadIds = () => ['managed'];
    f.assistant.refreshContext = async () => snapshot;
    await f.say('/chats');
    const { message, keyboard } = f.sent[0];
    const panel = f.inbox.data.panels[message.message_id];
    const view = () => JSON.parse(panel.signature);
    const pick = label => view()[1].inline_keyboard.flat().find(b => b.text.includes(label)).callback_data;
    assert.doesNotMatch(JSON.stringify(keyboard), /Private worker|Unrelated/);
    const first = pick('Design');
    await f.callback(first, message);
    assert.match(view()[0], /Last message/);
    assert.doesNotMatch(view()[0], /request 123/);
    const quote = { ...message, text: view()[0], from: { id: 42, is_bot: true } };
    await ownerReply(f, 1111, 'Continue', quote);
    await f.assistant.serial;
    assert.deepEqual(f.submissions.map(s => s.id), ['recent']);
    await ownerReply(f, 1112, 'Outdated', { ...quote, text: 'Previous preview' });
    await f.callback(pick('Back'), message);
    assert.equal(panel.view, 'browse');
    assert.ok(!f.store.data.activeChat);
    await ownerReply(f, 1113, 'Closed', quote);
    await f.callback(first, message);
    assert.equal(panel.view, 'browse');
    chat.thread.cwd = projectB;
    await f.callback(pick('Design'), message);
    assert.match(view()[0], /Could not open/);
    assert.ok(!f.store.data.activeChat);
    await f.callback(pick('Back'), message);
    snapshot.status = 'stale';
    await f.say('/chats');
    assert.doesNotMatch(panel.signature, /Design/);
    await f.assistant.serial;
    assert.equal(f.submissions.length, 1);
    assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('bulk review saves once, protects questions, and cleanup indexes legacy replies once', async () => {
  const f = fixture(); try {
    const items = Array.from({ length: 10 }, (_, n) =>
      f.inbox.observe('done' + n, { kind: 'completion', source: 'desktop' }));
    const question = f.inbox.observe('keep', { kind: 'input', source: 'desktop' });
    const replies = { 9001: { inboxId: items[0].id } };
    let enumerations = 0, writes = 0;
    f.store.data.desktopReplies = new Proxy(replies, { ownKeys(value) { enumerations++; return Reflect.ownKeys(value); } });
    f.store.save = () => { writes++; };
    assert.equal(f.inbox.reviewCompletions([question, ...items, ...items].map(i => i.id)), items.length);
    assert.equal(writes, 1);
    assert.equal(question.status, 'open');
    await f.assistant.controls.cleanupNow();
    assert.equal(enumerations, 1);
    assert.ok(f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 9001));
  } finally { f.cleanup(); }
});

test('menus skip unchanged job writes and Running includes older unresolved work', async () => {
  const f = fixture(); try {
    f.store.data.jobs.old = { id: 'old', project: 'Earlier', status: 'uncertain' };
    for (let i = 0; i < 32; i++) f.store.data.jobs['new' + i] = { status: 'completed' };
    await f.say('/menu');
    const c = f.assistant.controls;
    let writes = 0;
    f.store.save = () => { writes++; };
    await c.open('running');
    assert.match(f.calls.findLast(c => c.method === 'editMessageText').params.text, /Earlier/);
    assert.equal(writes, 1);
    await c.open('home');
    assert.equal(writes, 2);
  } finally { f.cleanup(); }
});

test('sent replies and notifications are retained without a separate success message', async () => {
  const f = fixture(); try {
    f.put('reply-clutter'); await f.scan();
    const item = f.inbox.list('updates')[0], original = f.sent[0].message;
    await f.assistant.controls.item(item.id); const details = f.sent.at(-1).message;
    f.store.data.selectedProjectId = 'b';
    await ownerReply(f, 9001, 'Thanks, will do', details.message_id); await f.assistant.serial;
    await f.assistant.controls.flushCleanup();
    for (const id of [original.message_id, details.message_id])
      assert.ok(f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && c.params.message_id === id));
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    assert.equal(f.submissions[0].id, 'reply-clutter'); assert.equal(f.inbox.list('updates').length, 0);
    assert.equal(f.inbox.data.housekeeping['9001'].delivery, 'submitted');
    assert.equal(f.sent.at(-1).message, details, 'the next bot bubble is the actual Codex answer');
    assert.ok(f.store.data.desktopReplies[details.message_id], 'cleanup preserves exact reply routes');
  } finally { f.cleanup(); }
});

test('typed commands bring controls forward, inline buttons reuse them, and an uncertain send keeps the current picker', async () => {
  const f = fixture(); try {
    await ownerReply(f, 9001, '/menu'); const old = f.sent.at(-1).message;
    await ownerReply(f, 9002, '/inbox'); const inbox = f.sent.at(-1).message;
    assert.notEqual(inbox.message_id, old.message_id);
    assert.equal(f.inbox.data.homePanelId, String(inbox.message_id));
    assert.ok(f.inbox.data.panels[old.message_id].dismissedAt);
    await f.callback('ctl:projects', inbox);
    assert.equal(f.sent.length, 2);
    assert.equal(f.inbox.data.panels[inbox.message_id].view, 'projects');
    const picker = structuredClone(f.store.data.projectPicker);
    f.assistant.telegram.send = async () => { throw Error('Unknown send outcome'); };
    await assert.rejects(ownerReply(f, 9003, '/project'), /Unknown send outcome/);
    assert.deepEqual(f.store.data.projectPicker, picker);
    assert.equal(f.inbox.data.homePanelId, String(inbox.message_id));
    assert.ok(!f.inbox.data.panels[inbox.message_id].dismissedAt);
  } finally { f.cleanup(); }
});

test('Clear bot panels and notices uses one snapshot and keeps uncertain replies, requests, updates and Home', async () => {
  const f = fixture(); try {
    await ownerReply(f, 9001, '/menu');
    await f.assistant.controls.show('settings'); const other = f.sent.at(-1).message;
    await f.assistant.controls.help('Sent your earlier reply.'); const help = f.sent.at(-1).message;
    f.put('uncertain-clutter'); f.put('pending-clutter', 'input'); await f.scan();
    const item = f.inbox.list('updates')[0], original = Number(item.messageIds[0]);
    f.tools.send = async () => { throw new Error('Unknown delivery'); };
    await ownerReply(f, 9002, 'Keep this until confirmed', original); await f.assistant.serial;
    await ownerReply(f, 9003, '/cleanup');
    const home = f.sent.at(-1).message;
    const buttons = f.sent.at(-1).keyboard.inline_keyboard.flat();
    const action = buttons.find(b => b.text.startsWith('Clear bot panels and notices')).callback_data;
    await f.assistant.controls.help('A newly arrived notice'); const fresh = f.sent.at(-1).message;
    await f.callback(action, home, 2);
    assert.ok(!f.inbox.data.panels[other.message_id].dismissedAt);
    await f.callback(action, home); await f.assistant.controls.flushCleanup();
    for (const id of [help.message_id, other.message_id])
      assert.ok(f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === id));
    for (const id of [9001, 9002, 9003, home.message_id, original, fresh.message_id])
      assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === id));
    assert.equal(item.status, 'open'); assert.equal(f.inbox.list().length, 1);
    assert.ok(f.inbox.data.housekeeping['9002']);
    assert.ok(!f.assistant.controls.housekeeping.candidates().includes('9002'));
    await f.callback(action, home); await f.assistant.controls.flushCleanup();
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === fresh.message_id), 'stale buttons cannot sweep new arrivals');
  } finally { f.cleanup(); }
});

test('partial native text answers stay until the entire group reaches Codex', async () => {
  const f = fixture(); try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 88, method: 'item/tool/requestUserInput', params: { threadId: 'worker', questions: [
      { id: 'a', question: 'Which color?' }, { id: 'b', question: 'Which size?' }
    ] } });
    const first = f.sent[0].message, second = f.sent[1].message;
    await ownerReply(f, 9001, 'Blue', first.message_id); await f.assistant.controls.flushCleanup();
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 9001));
    assert.ok(!f.assistant.controls.housekeeping.candidates().includes('9001'));
    await ownerReply(f, 9003, 'Red', first.message_id);
    await ownerReply(f, 9002, 'Large', second.message_id); await f.assistant.controls.flushCleanup();
    assert.equal(f.native.length, 1);
    for (const id of [9001, 9002]) assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === id));
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 9003), 'a rejected duplicate answer was never sent');
    assert.ok(!f.assistant.controls.housekeeping.candidates().includes('9003'));
    assert.equal(f.inbox.list().length, 0);
  } finally { f.cleanup(); }
});

test('dismiss can remove an older owner message without adopting foreign or forwarded content', async () => {
  const f = fixture(); try {
    for (const [id, from, extra] of [[9001, 1, {}], [9002, 2, {}], [9003, 1, { forward_origin: { type: 'user' } }]]) {
      await ownerReply(f, id + 100, '/dismiss', { message_id: id, text: 'Old reply',
        from: { id: from }, chat: { id: 1, type: 'private' }, ...extra });
    }
    assert.ok(f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 9001));
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && [9002, 9003].includes(c.params.message_id)));
    assert.ok(!f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === 9001));
  } finally { f.cleanup(); }
});

test('Cleanup opens from More and preserves the owner message', async () => {
  const f = fixture(); try {
    f.assistant.coordinate = async () => {};
    await ownerReply(f, 9001, 'An ordinary accepted prompt'); await f.assistant.serial;
    assert.ok(!f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 9001));
    await ownerReply(f, 9002, '/menu'); const home = f.sent.at(-1).message;
    assert.ok(!f.sent.at(-1).keyboard.inline_keyboard.flat().some(b => b.callback_data.startsWith('ctl:clean:')));
    await f.callback('ctl:more', home); await f.callback('ctl:cleanup', home);
    const action = f.calls.filter(c => c.method === 'editMessageText').at(-1).params.reply_markup.inline_keyboard.flat().find(b => b.text.startsWith('Clear bot panels and notices')).callback_data;
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage' && params.message_id === 9001)
        throw Object.assign(new Error('Cannot delete'), { telegramReason: 'message-cannot-delete' });
      return call(method, params);
    };
    await f.callback(action, home); await f.assistant.controls.flushCleanup();
    assert.equal(f.inbox.data.housekeeping['9001'].cleanup, undefined);
    assert.ok(!f.calls.some(c => /^editMessage/.test(c.method) && c.params.message_id === 9001));
    assert.equal(f.inbox.data.panels[home.message_id].view, 'cleanup');
    assert.equal(f.sent.length, 1, 'the clear action updates Home without appending another panel');
  } finally { f.cleanup(); }
});

test('a rejected callback acknowledgement cannot block Close or Refresh', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    const panel = f.sent.at(-1).message;
    await f.callback('ctl:running', panel);
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'answerCallbackQuery') throw Object.assign(new Error('Callback acknowledgement expired'), { code: 400 });
      return call(method, params);
    };
    f.put('new-active-task', 'input');
    await f.callback('ctl:running', panel);
    assert.match(f.calls.filter(entry => entry.method === 'editMessageText').at(-1).params.text, /new-active-task/);
    await f.callback('ctl:close', panel);
    assert.deepEqual(f.calls.filter(entry => entry.method === 'deleteMessage').map(entry => entry.params.message_id), [panel.message_id]);
  } finally { f.cleanup(); }
});

test('a verified tap retires a reviewed update whose delivery acknowledgement was lost', async () => {
  const f = fixture(); try {
    f.assistant.telegram.token = '111222:' + 'fixture'.repeat(5);
    const item = f.inbox.observe('uncertain-notification', { source: 'desktop', kind: 'completion',
      label: 'An update', text: 'The full update stays here.', route: { threadId: 'source', hostId: 'local' } });
    item.delivery = 'unknown';
    f.inbox.review(item.id);
    const data = 'ctl:item:' + item.id;
    const card = { message_id: 891, chat: { id: 1, type: 'private' }, from: { id: 111222, is_bot: true },
      reply_markup: { inline_keyboard: [[{ text: 'Open & reply', callback_data: data }]] } };
    await f.callback(data, { ...card, message_id: 892, from: { id: 111223, is_bot: true } });
    assert.equal(item.messageIds, undefined);
    await f.callback(data, card);
    assert.equal(item.delivery, 'delivered');
    assert.deepEqual(item.messageIds, ['891']);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    assert.ok(f.calls.some(c => c.method === 'answerCallbackQuery' && /already reviewed/.test(c.params.text)));
    assert.deepEqual(f.calls.filter(c => c.params.message_id === 891).map(({ method }) => method), ['editMessageReplyMarkup']);
  } finally { f.cleanup(); }
});

test('navigation and automatic housekeeping preserve sent messages and delivered updates', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    const first = f.sent.at(-1).message;
    await ownerReply(f, 9001, '/status');
    const second = f.sent.at(-1).message;
    const h = f.assistant.controls.housekeeping;
    h.trackReply({ message_id: 9002 });
    h.submitted(9002);
    f.put('reviewed-update'); await f.scan();
    const item = f.inbox.list('updates')[0];
    f.inbox.review(item.id);
    f.advance(90_000);
    await f.assistant.controls.flushCleanup();
    assert.ok(f.inbox.data.panels[first.message_id].dismissedAt);
    assert.ok(!f.inbox.data.panels[second.message_id].dismissedAt);
    assert.deepEqual(f.calls.filter(entry => entry.method === 'deleteMessage').map(entry => entry.params.message_id),
      [first.message_id]);
    for (const id of item.messageIds) {
      assert.ok(f.calls.some(entry => entry.method === 'editMessageReplyMarkup' &&
        entry.params.message_id === Number(id) && entry.params.reply_markup.inline_keyboard.length === 0));
    }
  } finally { f.cleanup(); }
});

test('Clear chat takes one tap on Home and removes recent messages from both sides', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    const home = f.sent.at(-1).message;
    const buttons = () => JSON.parse(f.inbox.data.panels[home.message_id].signature)[1].inline_keyboard.flat();
    const deletes = () => f.calls.filter(c => c.method === 'deleteMessages');
    const history = f.assistant.controls.history;
    const today = Math.floor(f.inbox.now() / 1000);
    const item = f.inbox.observe('keep-inbox', { source: 'desktop', kind: 'input', label: 'Check task',
      route: { threadId: 'keep-inbox', hostId: 'local' },
      choiceQuestions: [{ index: 0, title: 'Which color?', options: ['Blue', 'Green'] }] });
    item.notificationMessages = { 802: { sentAt: today * 1000 } };
    f.assistant.telegram.token = '42:TEST_SECRET';
    await ownerReply(f, 800, '/unknown', { message_id: 801, date: today, from: { id: 42, is_bot: true }, chat: { id: 1, type: 'private' } });
    history.record({ message_id: 803, date: today - 49 * 3600 });
    history.record({ message_id: 804, date: today, dice: {} });
    history.record({ message_id: 805, date: today });
    f.assistant.controls.housekeeping.record({ message_id: 806 }, 'help');
    f.assistant.controls.housekeeping.record({ message_id: 809, date: today }, 'command');
    const legacyReplies = f.assistant.controls.housekeeping;
    legacyReplies.trackReply({ message_id: 810, date: today - 3600 });
    legacyReplies.submitted('810');
    legacyReplies.trackReply({ message_id: 811, date: today - 49 * 3600 });
    legacyReplies.submitted('811');
    const beforeForward = f.sent.length;
    await f.assistant.handleUpdate({ update_id: f.store.data.offset + 1, message: {
      message_id: 807, date: today, text: 'Forwarded message', forward_origin: { type: 'hidden_user' },
      from: { id: 1 }, chat: { id: 1, type: 'private' }
    } });
    await f.assistant.handleUpdate({ update_id: f.store.data.offset, edited_message: {
      message_id: 812, date: today, text: '/clear_chat', from: { id: 1 }, chat: { id: 1, type: 'private' }
    } });
    await f.assistant.handleUpdate({ update_id: f.store.data.offset, edited_message: {
      message_id: 813, date: today, text: '/clear_chat', from: { id: 1 }, chat: { id: 2, type: 'private' }
    } });
    assert.equal(f.sent.length, beforeForward);
    f.store.save();
    const action = buttons().find(b => b.text === 'Clear chat').callback_data;
    await f.callback(action, home, 2);
    assert.equal(deletes().length, 0);
    let later;
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessages') {
        later = (await f.assistant.send('An answer delivered during cleanup'))[0];
        item.notificationMessages[808] = { sentAt: today * 1000 };
      }
      return call(method, params);
    };
    await f.callback(action, home);
    assert.equal(deletes().length, 1);
    const { chat_id: chat, message_ids: snapshot } = deletes()[0].params;
    assert.equal(chat, 1);
    for (const id of [home.message_id, 800, 801, 802, 805, 807, 809, 810, 812])
      assert.ok(snapshot.includes(id), 'Missing eligible message ' + id);
    assert.ok(!snapshot.some(id => [803, 804, 806, 808, 811, 813, later.message_id].includes(id)));
    assert.equal(history.entries[String(later.message_id)].removed, undefined);
    assert.equal(f.inbox.get(item.id).status, 'open');
    const beforeRefresh = f.calls.length;
    await f.assistant.controls.refreshChoiceMarkup(item);
    assert.deepEqual(f.calls.slice(beforeRefresh).map(c => c.params.message_id), [808]);
    const panel = f.inbox.data.panels[home.message_id];
    assert.equal(panel.cleanup.status, 'deleted');
    assert.equal(f.inbox.data.homePanelId, undefined);
    assert.equal(f.sent.at(-1).message, later, 'cleanup sends no replacement menu');
    await f.callback(action, home);
    await f.callback('ctl:home', home);
    assert.equal(deletes().length, 1, 'a queued repeat tap cannot clear replies that arrived during the first clear');
    assert.equal(f.sent.at(-1).message, later, 'a queued Home tap cannot repopulate the chat');
  } finally { f.cleanup(); }
});

test('the native menu clear command clears itself and a stale Home button cannot remove new messages', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    const home = f.sent.at(-1).message;
    const oldClear = f.sent.at(-1).keyboard.inline_keyboard.flat().find(b => b.text === 'Clear chat');
    await ownerReply(f, 9500, '/clear_chat@sococodex_bot');
    const batches = () => f.calls.filter(c => c.method === 'deleteMessages');
    assert.equal(batches().length, 1);
    assert.deepEqual(new Set(batches()[0].params.message_ids), new Set([home.message_id, 9500]));
    assert.equal(f.inbox.data.homePanelId, undefined);
    assert.equal(f.sent.length, 1, 'the command clears its own message without sending Home');
    await f.assistant.send('New reply');
    await f.callback(oldClear.callback_data, home);
    assert.equal(batches().length, 1);
    await ownerReply(f, 9600, '/menu');
    assert.equal(f.sent.length, 3, 'Home can still be opened explicitly');
    await f.assistant.registerMenu();
    const menu = f.calls.find(c => c.method === 'setMyCommands').params;
    assert.deepEqual(menu.scope, { type: 'chat', chat_id: 1 });
    assert.deepEqual(menu.commands.slice(0, 2).map(item => item.command), ['menu', 'clear_chat']);
  } finally { f.cleanup(); }
});

test('an old or interrupted Clear chat keyboard refreshes without deleting again', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    const home = f.sent.at(-1).message, panel = f.inbox.data.panels[home.message_id];
    const clearButton = () => JSON.parse(panel.signature)[1].inline_keyboard.flat().find(b => b.text === 'Clear chat').callback_data;
    const deletes = () => f.calls.filter(c => c.method === 'deleteMessages');
    delete panel.clearAction; // A Home panel persisted before the one-tap upgrade.
    await f.assistant.send('A message in the chat');
    await f.callback('ctl:clear-chat', home);
    assert.equal(deletes().length, 0);
    const interruptedRender = clearButton();
    delete panel.clearAction;
    await f.callback(interruptedRender, home);
    assert.equal(deletes().length, 0);
    const action = clearButton();
    assert.notEqual(action, interruptedRender);
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      const result = await call(method, params);
      if (method === 'deleteMessages') throw Error('Telegram unavailable');
      return result;
    };
    const before = f.sent.length;
    await f.callback(action, home);
    assert.equal(f.sent.length, before);
    assert.equal(deletes().length, 1);
    assert.match(f.calls.filter(c => c.method === 'answerCallbackQuery').at(-1).params.text, /retry/);
    f.assistant.telegram.call = call;
    await f.assistant.send('A new reply after the clear');
    await f.callback(action, home);
    assert.equal(deletes().length, 1);
    assert.notEqual(clearButton(), action);
    panel.view = 'clear-chat';
    f.inbox.data.homePanelId = '1234';
    f.inbox.data.nextReplyMessageId = '555';
    await f.callback('ctl:clear-confirm:legacy', home);
    assert.equal(f.inbox.data.nextReplyMessageId, '555');
  } finally { f.cleanup(); }
});

test('clearing before the introduction leaves the chat empty until it gets a new message', async () => {
  const f = fixture(); try {
    await ownerReply(f, 9700, '/clear_chat');
    await f.assistant.controls.introduce();
    await f.assistant.controls.flush();
    assert.equal(f.sent.length, 0);
    assert.ok(new StateStore(f.store.file).data.inbox.announcement, 'restart cannot recreate the introduction');
    await f.assistant.send('A new Codex reply');
    assert.deepEqual(f.sent.map(entry => entry.text), ['A new Codex reply']);
  } finally { f.cleanup(); }
});

test('Clear chat keeps the chosen alert mode and sends no replacement menu', async () => {
  for (const mode of ['auto', 'always', 'paused']) {
    const f = fixture();
    try {
      f.assistant.controls.activity.setMode(mode);
      await ownerReply(f, 9730, '/clear_chat');
      assert.equal(new StateStore(f.store.file).data.inbox.settings.notificationMode, mode);
      assert.equal(f.sent.length, 0);

      f.advance(31 * 60_000);
      f.put('new-alert', 'input');
      await f.scan();
      if (mode === 'paused') assert.equal(f.sent.length, 0);
      else assert.match(f.sent.at(-1).text, /new-alert/);
    } finally { f.cleanup(); }
  }
});

test('a paused listener skips the automatic Home introduction', async () => {
  const f = fixture();
  try {
    f.assistant.controls.activity.setMode('paused');
    await f.assistant.controls.introduce();
    assert.equal(f.sent.length, 0);
    await ownerReply(f, 9732, '/menu');
    assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('pausing during an automatic notification stops its pending attachments', async () => {
  const f = fixture();
  let release, scan;
  try {
    const image = join(f.dir, 'proof.png');
    writeFileSync(image, outgoingPng);
    const h = f.put('alert-upload');
    h.thread.cwd = f.dir;
    h.turns[0].items[0].text = `An update.\n![Proof](<${image}>)`;
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const send = f.assistant.telegram.send;
    f.assistant.telegram.send = async (...args) => {
      const result = await send(...args);
      entered();
      await gate;
      return result;
    };
    let uploads = 0;
    f.assistant.telegram.sendImages = async () => { uploads++; return []; };
    scan = f.scan();
    await waiting;
    f.assistant.controls.activity.setMode('paused');
    release();
    await scan;
    assert.equal(uploads, 0);
    assert.equal(f.sent.length, 1);
  } finally {
    release?.();
    await scan;
    f.cleanup();
  }
});

test('a scheduled reminder stays quiet when its original direct result was requested in Telegram', async () => {
  const f = fixture();
  try {
    const h = f.put('direct-reminder');
    h.turns[0].status = 'failed';
    const marker = 'Owner replied in Telegram [request 9734]';
    h.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text', text: marker }] });
    f.store.data.desktopSubmissions['9734'] = { threadId: 'direct-reminder', requestMarker: marker, status: 'submitted' };
    await f.scan();
    const [item] = f.inbox.list();
    assert.equal(item.route.direct, true);
    assert.equal(f.sent.length, 1);
    assert.ok(f.inbox.snooze(item.id));
    f.assistant.controls.activity.setMode('paused');
    f.advance(60 * 60_000 + 1);
    item.observedAt = f.inbox.now();
    f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
    await f.assistant.controls.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(item.reminder, 'pending');
  } finally { f.cleanup(); }
});

test('pausing while a released direct reminder is preparing files stops it before delivery', async () => {
  const f = fixture();
  let release, pending;
  try {
    const image = join(f.dir, 'proof.png');
    writeFileSync(image, outgoingPng);
    const text = `Failed.\n![Proof](<${image}>)`;
    const item = f.inbox.observe('direct-reminder-preparing', {
      source: 'desktop', kind: 'failure', label: 'General', text, imageSource: text,
      route: { threadId: 'direct', hostId: 'local', direct: true },
      delivery: 'held', reminder: 'pending', snoozedUntil: f.inbox.now() - 1
    });
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.tools.read = async () => {
      entered();
      await gate;
      return { thread: { id: 'direct', cwd: f.dir } };
    };
    pending = f.assistant.controls.flushHeld();
    await waiting;
    f.assistant.controls.activity.setMode('paused');
    release();
    await pending;
    assert.equal(f.sent.length, 0);
    assert.equal(item.reminder, 'pending');
  } finally {
    release?.();
    await pending;
    f.cleanup();
  }
});

test('Clear chat preserves a reply that arrives while an earlier menu action is pending', async () => {
  const f = fixture();
  let release;
  try {
    await f.say('/menu');
    const home = f.sent[0].message;
    const action = f.sent[0].keyboard.inline_keyboard.flat().find(b => b.text === 'Clear chat').callback_data;
    f.assistant.controls.queuePanel(() => new Promise(resolve => { release = resolve; }));
    const clear = f.callback(action, home);
    await new Promise(resolve => setImmediate(resolve));
    const [reply] = await f.assistant.send('New reply while a menu refresh finishes');
    release();
    await clear;
    const batch = f.calls.find(c => c.method === 'deleteMessages').params.message_ids;
    assert.deepEqual(batch, [home.message_id]);
    assert.equal(f.sent.at(-1).message, reply);
  } finally { release?.(); f.cleanup(); }
});

test('Clear chat also removes an introduction that was already being sent', async () => {
  const f = fixture();
  let release, entered, introduction, clear;
  try {
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const send = f.assistant.telegram.send;
    f.assistant.telegram.send = async (...args) => {
      if (args[1].startsWith('Home\n')) { entered(); await gate; }
      return send(...args);
    };
    introduction = f.assistant.controls.introduce();
    await waiting;
    clear = ownerReply(f, 9750, '/clear_chat');
    const [reply] = await f.assistant.send('New message during startup');
    release();
    await Promise.all([clear, introduction]);
    const home = f.sent.find(entry => entry.text.startsWith('Home\n')).message;
    const batch = f.calls.find(c => c.method === 'deleteMessages').params.message_ids;
    assert.deepEqual(new Set(batch), new Set([9750, home.message_id]));
    assert.notEqual(reply.message_id, home.message_id);
    assert.equal(f.inbox.data.homePanelId, undefined);
    assert.equal(f.sent.length, 2);
  } finally {
    release?.();
    await Promise.allSettled([clear, introduction]);
    f.cleanup();
  }
});

test('a Home callback queued during deletion cannot recreate a cleared notice', async () => {
  const f = fixture();
  let release, clear, home;
  try {
    const [notice] = await f.assistant.send('A prior result', undefined,
      { inline_keyboard: [[{ text: 'Home', callback_data: 'ctl:home' }]] });
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, payload) => {
      if (method === 'deleteMessages') { entered(); await gate; }
      return call(method, payload);
    };
    clear = ownerReply(f, 9760, '/clear_chat');
    await waiting;
    home = f.callback('ctl:home', notice);
    release();
    await Promise.all([clear, home]);
    assert.equal(f.sent.length, 1, 'only the cleared notice was ever sent');
  } finally {
    release?.();
    await Promise.allSettled([clear, home]);
    f.cleanup();
  }
});

test('a failed clear invalidates the button on a Home panel that was still being sent', async () => {
  const f = fixture();
  let release, introduction, clear, savedAction;
  try {
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const send = f.assistant.telegram.send;
    const call = f.assistant.telegram.call;
    f.assistant.telegram.send = async (...args) => { entered(); await gate; return send(...args); };
    f.assistant.telegram.call = async (method, payload) => {
      if (method !== 'deleteMessages') return call(method, payload);
      const saved = new StateStore(f.store.file).data.inbox;
      savedAction = saved.panels[saved.homePanelId]?.clearAction;
      await call(method, payload);
      throw new Error('Uncertain Telegram outcome');
    };
    introduction = f.assistant.controls.introduce();
    await waiting;
    clear = ownerReply(f, 9770, '/clear_chat');
    release();
    await Promise.all([clear, introduction]);
    assert.equal(savedAction, '', 'the late Home button is invalidated on disk before deletion');
    const [home] = f.sent;
    const button = home.keyboard.inline_keyboard.flat().find(b => b.text === 'Clear chat');
    await f.callback(button.callback_data, home.message);
    assert.equal(f.calls.filter(c => c.method === 'deleteMessages').length, 1);
    assert.equal(f.sent.length, 1);
  } finally {
    release?.();
    await Promise.allSettled([clear, introduction]);
    f.cleanup();
  }
});

test('a clear invalidates any Home button restored by an earlier edit of the same message', async () => {
  const f = fixture();
  let release, edit, clear, savedAction;
  try {
    await f.say('/menu');
    const home = f.sent[0].message;
    delete f.inbox.data.panels[home.message_id].clearAction;
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, payload) => {
      if (method === 'editMessageText') { entered(); await gate; }
      if (method === 'deleteMessages') {
        savedAction = new StateStore(f.store.file).data.inbox.panels[home.message_id].clearAction;
        throw new Error('Uncertain Telegram outcome');
      }
      return call(method, payload);
    };
    edit = f.assistant.controls.open('home', home);
    await waiting;
    clear = ownerReply(f, 9780, '/clear_chat');
    release();
    await Promise.all([clear, edit]);
    assert.equal(savedAction, '');
    assert.equal(f.sent.length, 1);
  } finally {
    release?.();
    await Promise.allSettled([clear, edit]);
    f.cleanup();
  }
});

test('a failed command consumes the old Clear button and an already deleted panel cannot reopen Home', async () => {
  const f = fixture();
  try {
    await f.say('/menu');
    const old = f.sent.at(-1).message;
    await f.assistant.controls.dismissPanel(old);
    await f.say('/menu');
    const current = f.sent.at(-1);
    const action = current.keyboard.inline_keyboard.flat().find(b => b.text === 'Clear chat').callback_data;
    const call = f.assistant.telegram.call;
    let fail = true;
    f.assistant.telegram.call = async (method, payload) => {
      const result = await call(method, payload);
      if (method === 'deleteMessages' && fail) { fail = false; throw new Error('Uncertain Telegram outcome'); }
      return result;
    };
    await ownerReply(f, 9800, '/clear_chat');
    const [reply] = await f.assistant.send('An independent result');
    await f.callback(action, current.message);
    assert.equal(f.calls.filter(c => c.method === 'deleteMessages').length, 1);
    assert.equal(f.sent.at(-1).message, reply);
    await ownerReply(f, 9801, '/clear_chat');
    const before = f.sent.length;
    await f.callback('ctl:home', old);
    assert.equal(f.sent.length, before);
  } finally { f.cleanup(); }
});

test('checking Running leaves an open Codex chat and its reply destination available', async () => {
  const f = fixture(); try {
    const chat = f.put('active-route');
    const chatId = await f.assistant.controls.panel('Active chat', { inline_keyboard: [] }, undefined, 'chat-active');
    f.inbox.data.homePanelId = String(chatId);
    f.store.data.activeChat = { threadId: chat.thread.id, hostId: 'local', kind: 'chat', projectId: 'a', label: chat.thread.title, panelId: chatId };
    await ownerReply(f, 9000, '/status');
    assert.equal(f.inbox.data.panels[chatId].view, 'chat-active');
    assert.ok(!f.inbox.data.panels[chatId].dismissedAt);
    assert.match(f.sent.at(-1).text, /Messages go to Task active-route/);
    const selected = f.inbox.observe('selected', { source: 'desktop', kind: 'completion', label: 'Selected conversation' });
    selected.notificationMessages = { 9300: { sentAt: f.inbox.now() } };
    f.inbox.data.nextReplyMessageId = '9300';
    await ownerReply(f, 9001, '/status');
    assert.match(f.sent.at(-1).text, /Next reply goes to Selected conversation/);
    f.assistant.controls.clearReplyDestination();
    await ownerReply(f, 9002, 'Continue this chat');
    await f.assistant.serial;
    assert.equal(f.submissions[0].id, chat.thread.id);
    await ownerReply(f, 9003, '/menu');
    assert.ok(!f.store.data.activeChat);
    assert.ok(f.inbox.data.panels[chatId].dismissedAt);
  } finally { f.cleanup(); }
});

test('Clear chat batches Telegram requests and keeps a failed batch eligible for explicit retry', async () => {
  const f = fixture(); try {
    const history = f.assistant.controls.history, date = Math.floor(f.inbox.now() / 1000);
    for (let id = 1000; id < 1105; id++) history.record({ message_id: id, date });
    const call = f.assistant.telegram.call;
    const batches = [];
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessages') {
        batches.push(params.message_ids);
        if (batches.length === 2) throw new Error('Unknown outcome');
      }
      return call(method, params);
    };
    const targets = history.targets();
    assert.deepEqual(await history.clear(targets, f.assistant.telegram), { accepted: 100, remaining: 5 });
    assert.deepEqual(batches.map(batch => batch.length), [100, 5]);
    assert.deepEqual(history.targets(), ['1100', '1101', '1102', '1103', '1104']);
    assert.deepEqual(await history.clear(history.targets(), f.assistant.telegram), { accepted: 5, remaining: 0 });
    assert.deepEqual(history.targets(), []);
  } finally { f.cleanup(); }
});

test('Clear chat isolates one definite rejection and excludes messages that age out between batches', async () => {
  const f = fixture(); try {
    const history = f.assistant.controls.history, date = Math.floor(f.inbox.now() / 1000);
    for (let id = 1000; id < 1101; id++) history.record({ message_id: id, date });
    history.record({ message_id: 1101, date: date - 48 * 3600 + 1 });
    const cleared = [];
    const telegram = { async call(method, { message_ids }) {
      assert.equal(method, 'deleteMessages');
      if (message_ids.includes(1000)) throw Object.assign(new Error('Definite rejection'), { telegramReason: 'message-cannot-delete' });
      f.advance(1000);
      cleared.push(...message_ids);
      return true;
    } };
    assert.deepEqual(await history.clear(history.targets(), telegram), { accepted: 100, remaining: 2 });
    assert.deepEqual(cleared, Array.from({ length: 100 }, (_, index) => 1001 + index));
  } finally { f.cleanup(); }
});

test('Running reuses Home and separates live desktop activity from bridge jobs', async () => {
  const f = fixture(); try {
    f.put('active-desktop', 'input'); f.put('idle-desktop');
    await f.say('/menu'); await f.say('/status');
    const panel = f.calls.filter(c => c.method === 'editMessageText').at(-1).params;
    assert.match(panel.text, /Codex desktop[\s\S]*Task active-desktop[\s\S]*Work requested through Telegram/);
    assert.doesNotMatch(panel.text, /Task idle-desktop/);
    assert.equal(f.sent.length, 1); assert.equal(f.submissions.length, 0);
    f.tools.list = async () => { throw new Error('Desktop unavailable'); };
    await f.callback('ctl:running', f.sent[0].message);
    assert.match(f.calls.filter(c => c.method === 'editMessageText').at(-1).params.text, /desktop activity is unavailable/);
    assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('Cleanup uses the displayed snapshot and protects questions, approvals, failures and new updates', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const home = f.sent.at(-1).message;
    f.put('question-protected', 'input'); f.put('old-completion'); await f.scan();
    const old = f.inbox.list('updates')[0], question = f.inbox.list()[0];
    const approval = f.inbox.observe('protected-approval', { source: 'bridge', kind: 'approval', label: 'Approval', text: 'Approve?' });
    const failure = f.inbox.observe('protected-failure', { source: 'bridge', kind: 'failure', label: 'Failure', text: 'Check this' });
    await f.say('/cleanup');
    const keyboard = f.calls.filter(c => c.method === 'editMessageText').at(-1).params.reply_markup;
    const oldAction = keyboard.inline_keyboard.flat().find(b => b.callback_data.startsWith('ctl:clean:updates:')).callback_data;
    const panel = f.inbox.data.panels[home.message_id];
    delete panel.cleanupOffer.reviewDeletes;
    await f.callback(oldAction, home);
    assert.equal(old.status, 'open');
    const action = JSON.parse(panel.signature)[1].inline_keyboard.flat().find(b => b.callback_data.startsWith('ctl:clean:updates:')).callback_data;
    assert.notEqual(action, oldAction);
    f.put('new-completion'); await f.scan();
    await f.callback(action, home, 2); assert.equal(old.status, 'open');
    await f.callback(action, home); await f.assistant.controls.flush();
    assert.equal(old.status, 'reviewed');
    assert.deepEqual(f.calls.filter(c => c.method === 'deleteMessage').map(c => String(c.params.message_id)), old.messageIds);
    assert.equal(f.inbox.list('updates').length, 1);
    assert.equal(question.status, 'open'); assert.equal(approval.status, 'open'); assert.equal(failure.status, 'open');
    await f.callback(action, home);
    assert.equal(f.inbox.list('updates').length, 1, 'a stale cleanup button cannot include a new update');
    assert.ok(f.store.data.desktopReplies[old.messageIds[0]]);
    assert.equal(f.native.length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('Cleanup closes other bot panels and retries bot notice deletion without editing user messages', async () => {
  const f = fixture(); try {
    await f.say('/menu');
    await f.assistant.controls.show('settings'); const other = f.sent.at(-1).message;
    const command = { update_id: 9001, message: { message_id: 9001, text: '/cleanup', from: { id: 1 }, chat: { id: 1, type: 'private' } } };
    await f.assistant.handleUpdate(command);
    const home = f.sent.at(-1).message;
    const keyboard = () => JSON.parse(f.inbox.data.panels[home.message_id].signature)[1].inline_keyboard.flat();
    const panelAction = keyboard().find(b => b.callback_data.startsWith('ctl:clean:panels:')).callback_data;
    await f.assistant.callback({ id: 'clean-panels', data: panelAction, from: { id: 1 }, message: home });
    assert.ok(f.inbox.data.panels[other.message_id].dismissedAt); assert.ok(!f.inbox.data.panels[home.message_id].dismissedAt);
    const notice = (await f.assistant.controls.help('Retry this notice'))[0];
    await f.callback('ctl:cleanup', home);
    const chatAction = keyboard().find(b => b.callback_data.startsWith('ctl:clean:chat:')).callback_data;
    const call = f.assistant.telegram.call; let deletes = 0;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage' && params.message_id === notice.message_id) { deletes++; throw Object.assign(new Error('Slow'), { retryAfter: 60 }); }
      return call(method, params);
    };
    await f.assistant.callback({ id: 'clean-chat', data: chatAction, from: { id: 1 }, message: home });
    await f.assistant.controls.flush(); assert.equal(deletes, 1);
    f.advance(60_001);
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage' && params.message_id === notice.message_id) throw Object.assign(new Error('Old'), { telegramReason: 'message-cannot-delete' });
      return call(method, params);
    };
    await f.assistant.controls.flush();
    assert.equal(f.inbox.data.housekeeping[notice.message_id].cleanup.status, 'closed');
    assert.ok(!f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === notice.message_id));
    assert.ok(!f.inbox.data.panels[home.message_id].dismissedAt);
    assert.equal(f.inbox.data.housekeeping['9001'].cleanup, undefined);
  } finally { f.cleanup(); }
});

test('menu, settings, project selection and connection share the same message', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const panel = f.sent.at(-1).message;
    await f.callback('ctl:settings', panel);
    await f.callback('ctl:detail:full', panel);
    await f.callback('ctl:home', panel);
    await f.callback('ctl:projects', panel);
    assert.equal(f.sent.length, 1, 'navigation must not append a project picker');
    const picker = f.calls.filter(c => c.method === 'editMessageText').at(-1).params;
    assert.equal(picker.message_id, panel.message_id);
    assert.ok(picker.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'ctl:home'));
    const choice = picker.reply_markup.inline_keyboard.flat().find(b => b.text === 'Project A').callback_data;
    await f.callback(choice, panel);
    assert.equal(f.store.data.selectedProjectId, 'a');
    assert.equal(f.inbox.data.panels[panel.message_id].view, 'home');
    assert.match(f.calls.filter(c => c.method === 'editMessageText').at(-1).params.text, /Send to: Project A/);
    await f.callback('ctl:settings', panel);
    await f.callback('ctl:health', panel);
    await f.callback('ctl:home', panel);
    assert.equal(f.sent.length, 1, 'selection and return navigation stay in place');
    assert.ok(f.calls.filter(c => c.method === 'editMessageText').every(c => c.params.message_id === panel.message_id));
    assert.equal(f.native.length, 0); assert.deepEqual(f.store.data.jobs, {});
    await f.say('A menu reply must not launch work', panel.message_id);
    await f.assistant.serial;
    assert.equal(f.native.length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('Close removes only its panel, keeps settings and routes, and survives repeated callbacks', async () => {
  const f = fixture(); try {
    f.put('untouched-question', 'input'); await f.scan(); const question = f.inbox.list()[0];
    await f.say('/settings'); const panel = f.sent.at(-1).message;
    const settings = structuredClone(f.inbox.data.settings);
    assert.ok(f.sent.at(-1).keyboard.inline_keyboard.flat().some(b => b.callback_data === 'ctl:close'));
    await f.callback('ctl:close', panel, 2);
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    await f.callback('ctl:close', panel);
    await f.callback('ctl:close', panel);
    await f.assistant.controls.flush();
    assert.deepEqual(f.calls.filter(c => c.method === 'deleteMessage').map(c => c.params.message_id), [panel.message_id]);
    assert.ok(f.inbox.data.panels[panel.message_id].dismissedAt);
    assert.equal(new StateStore(f.store.file).data.inbox.panels[panel.message_id].cleanup.status, 'deleted');
    assert.deepEqual(f.inbox.data.settings, settings);
    assert.equal(question.status, 'open'); assert.equal(f.inbox.list().length, 1);
    assert.equal(f.sent.length, 2, 'closing must not append a replacement message');
    assert.equal(f.native.length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('replying /dismiss recognizes a legacy bot picker but refuses foreign or routed messages', async () => {
  const f = fixture(); try {
    f.assistant.telegram.token = '999:TEST_SECRET';
    const legacy = { message_id: 900, date: Math.floor(Date.now() / 1000), from: { id: 999, is_bot: true },
      chat: { id: 1, type: 'private' }, text: 'Current project: General / No project\n\nChoose a project for your next messages, or General for a separate general discussion. Switching does not start or stop work.',
      reply_markup: { inline_keyboard: [[{ text: 'General / No project', callback_data: 'project:0123456789abcdef:0' }]] } };
    let updateId = 9000;
    const dismiss = reply => f.assistant.handleUpdate({ update_id: updateId++, message: { message_id: updateId,
      text: '/dismiss', from: { id: 1 }, chat: { id: 1, type: 'private' }, reply_to_message: reply } });
    await dismiss({ ...legacy, message_id: 901, from: { id: 998, is_bot: true } });
    await dismiss({ ...legacy, message_id: 902, forward_origin: { type: 'user' } });
    f.store.data.desktopReplies['903'] = { threadId: 'original', kind: 'input' };
    await dismiss({ ...legacy, message_id: 903 });
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    f.store.data.projectPicker = { nonce: '0123456789abcdef', choices: [null, 'a'], expiresAt: Date.now() + 60_000 };
    await dismiss(legacy);
    assert.ok(f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === 900));
    assert.ok(f.inbox.data.panels['900'].dismissedAt);
    await f.assistant.callback({ id: 'legacy-closed', data: 'project:0123456789abcdef:1', from: { id: 1 }, message: legacy });
    assert.equal(f.store.data.selectedProjectId || null, null);
    await f.assistant.serial;
    assert.equal(f.native.length, 0); assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('closing panels retries transient failures and leaves old undeletable menus without controls', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const panel = f.sent.at(-1).message;
    const call = f.assistant.telegram.call; let attempts = 0;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage') { attempts++; throw Object.assign(new Error('Slow down'), { retryAfter: 120 }); }
      return call(method, params);
    };
    await f.callback('ctl:close', panel); await f.assistant.controls.flush();
    assert.equal(attempts, 1); assert.equal(f.inbox.data.panels[panel.message_id].cleanup.retryAt, f.inbox.now() + 120_000);
    f.advance(120_001); f.assistant.telegram.call = call; await f.assistant.controls.flush();
    assert.equal(f.inbox.data.panels[panel.message_id].cleanup.status, 'deleted');
    await f.say('/menu'); const old = f.sent.at(-1).message;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage') throw Object.assign(new Error('Old'), { telegramReason: 'message-cannot-delete' });
      return call(method, params);
    };
    await f.callback('ctl:close', old);
    const edit = f.calls.find(c => c.method === 'editMessageReplyMarkup' && c.params.message_id === old.message_id);
    assert.deepEqual(edit.params.reply_markup.inline_keyboard, []);
    assert.equal(f.inbox.data.panels[old.message_id].cleanup.status, 'closed');
    assert.equal(f.sent.length, 2);
  } finally { f.cleanup(); }
});

test('a closed panel survives an interrupted cleanup start and an in-flight inbox refresh', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const menu = f.sent.at(-1).message;
    const cleanup = f.assistant.controls.cleanupPanel.bind(f.assistant.controls);
    f.assistant.controls.cleanupPanel = async () => 0;
    await f.callback('ctl:close', menu);
    assert.ok(new StateStore(f.store.file).data.inbox.panels[menu.message_id].cleanup,
      'dismissal must persist its cleanup job in the same save');
    f.assistant.controls.cleanupPanel = cleanup;
    await f.assistant.controls.flush();
    assert.equal(f.inbox.data.panels[menu.message_id].cleanup.status, 'deleted');

    f.put('refresh-race', 'input'); await f.scan();
    await f.say('/inbox'); const inboxPanel = f.sent.at(-1).message;
    f.inbox.resolve(f.inbox.list()[0], 'Answered in Codex.');
    let release, entered, editFinished = false, deletedDuringEdit = false;
    const waiting = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const call = f.assistant.telegram.call;
    f.assistant.telegram.call = async (method, params) => {
      if (method === 'deleteMessage' && params.message_id === inboxPanel.message_id) {
        deletedDuringEdit = !editFinished;
        throw Object.assign(new Error('Old'), { telegramReason: 'message-cannot-delete' });
      }
      if (method === 'editMessageText' && params.message_id === inboxPanel.message_id && !/panel is closed/.test(params.text)) {
        entered(); await held; editFinished = true;
      }
      return call(method, params);
    };
    const refresh = f.assistant.controls.refreshClosedInboxPanels(); await waiting;
    const closing = f.assistant.controls.dismissPanel(inboxPanel);
    await new Promise(resolve => setImmediate(resolve));
    release(); await Promise.all([closing, refresh]);
    assert.equal(deletedDuringEdit, false, 'closure must wait until the earlier edit finishes');
    assert.equal(f.inbox.data.panels[inboxPanel.message_id].expiresAt, 0);
    const lastEdit = f.calls.filter(c => c.method.startsWith('editMessage') && c.params.message_id === inboxPanel.message_id).at(-1);
    assert.equal(lastEdit.method, 'editMessageReplyMarkup');
    assert.deepEqual(lastEdit.params.reply_markup.inline_keyboard, []);
    const sent = f.sent.length;
    await f.assistant.controls.show('attention:0', inboxPanel);
    await f.assistant.controls.flush();
    assert.equal(f.sent.length, sent, 'a concurrent or delayed refresh cannot recreate a closed panel');
  } finally { f.cleanup(); }
});

test('expired settings refresh in place without applying the stale action', async () => {
  const f = fixture(); try {
    await f.say('/settings'); const panel = f.sent.at(-1).message;
    f.advance(25 * 60 * 60_000);
    await f.callback('ctl:mode:digest', panel);
    assert.equal(f.inbox.data.settings.routine, 'immediate');
    assert.equal(f.sent.length, 1, 'the known panel is refreshed instead of duplicated');
    assert.ok(f.inbox.data.panels[panel.message_id].expiresAt > f.inbox.now());
    await f.callback('ctl:mode:digest', panel);
    assert.equal(f.inbox.data.settings.routine, 'digest');
    assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('project selection is bound to its panel and cannot apply after navigating away', async () => {
  const f = fixture(); try {
    await f.say('/project'); const panel = f.sent.at(-1).message;
    const choice = f.sent.at(-1).keyboard.inline_keyboard.flat().find(b => b.text === 'Project B').callback_data;
    assert.equal(f.inbox.data.panels[panel.message_id]?.view, 'projects');
    await f.callback(choice, { ...panel, message_id: 999 });
    assert.ok(!f.store.data.selectedProjectId);
    await f.callback('ctl:home', panel);
    await f.callback(choice, panel);
    assert.ok(!f.store.data.selectedProjectId);
    assert.equal(f.sent.length, 1); assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('dismissed panels remain closed when old navigation is clicked', async () => {
  const f = fixture(); try {
    await f.say('/menu'); const panel = f.sent.at(-1).message;
    f.inbox.data.panels[panel.message_id].dismissedAt = f.inbox.now();
    f.inbox.data.panels[panel.message_id].expiresAt = 0;
    await f.callback('ctl:settings', panel);
    assert.equal(f.sent.length, 1);
    assert.ok(!f.calls.some(c => c.method === 'editMessageText' && c.params.message_id === panel.message_id));
  } finally { f.cleanup(); }
});

test('native menus edit in place without Codex turns, preserve preferences and reject foreign users', async () => {
  const f = fixture(); try {
    f.store.data.selectedProjectId = 'a';
    await f.say('/settings'); const panel = f.sent.at(-1).message;
    await f.callback('ctl:mode:digest', panel, 2);
    assert.equal(f.inbox.data.settings.routine, 'immediate');
    await f.callback('ctl:mode:digest', panel);
    await f.callback('ctl:quiet:on', panel);
    assert.equal(f.sent.length, 1); assert.ok(f.calls.some(c => c.method === 'editMessageText'));
    f.store.data.selectedProjectId = 'b';
    await f.callback('ctl:mute:on', panel); // Stale project A button refreshes, never mutes B.
    assert.deepEqual(f.inbox.data.settings.mutedProjects, []);
    await f.callback('ctl:mute:on', panel);
    assert.deepEqual(f.inbox.data.settings.mutedProjects, ['b']);
    await f.callback('ctl:mode:invalid', panel);
    const saved = new Inbox(new StateStore(f.store.file));
    assert.equal(saved.data.settings.routine, 'digest'); assert.equal(saved.data.settings.quiet, true);
    assert.equal(f.native.length, 0);
    for (const m of f.sent) for (const row of m.keyboard?.inline_keyboard || []) for (const b of row)
      assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    f.advance(25 * 60 * 60_000);
    await f.callback('ctl:mode:immediate', panel);
    assert.equal(f.inbox.data.settings.routine, 'digest'); // Expired setting button refreshes only.
  } finally { f.cleanup(); }
});

test('catalog monitoring is visible in connection details without a repeated Inbox warning', async () => {
  const f = fixture(); try {
    f.monitor.health = { status: 'connected', mode: 'catalog-changes', lastScanAt: new Date(f.inbox.now()).toISOString() };
    assert.match(f.assistant.controls.freshness(), /watching recent chats/);
    assert.equal(f.assistant.controls.freshness(true), '');
    f.monitor.health.readFailures = 2;
    assert.match(f.assistant.controls.freshness(true), /2 chats unavailable/);
    f.advance(121000);
    assert.match(f.assistant.controls.freshness(true), /not current/);
  } finally { f.cleanup(); }
});

test('short Inbox and Updates pages keep number buttons bound to their own page', async () => {
  for (const [view, kind] of [['attention', 'input'], ['updates', 'completion']]) {
    const f = fixture(); try {
      for (let i = 0; i < 7; i++) f.inbox.observe('entry-' + i, { source: 'desktop', kind,
        label: 'Northstar Studio · A detailed discussion for the next release ' + i,
        text: 'Notes for the next step. '.repeat(15), route: { threadId: 'thread-' + i } });
      await f.assistant.controls.open(view + ':0');
      const menu = f.sent.at(-1).message;
      const current = () => JSON.parse(f.inbox.data.panels[menu.message_id].signature);
      const [text, keyboard] = current();
      assert.equal(keyboard.inline_keyboard[0].length, 3);
      assert.ok(text.length < 540);
      await f.callback('ctl:' + view + ':1', menu);
      const expected = f.inbox.list(view).slice(3, 6).map(item => 'ctl:item:' + item.id);
      assert.deepEqual(current()[1].inline_keyboard[0].map(b => b.callback_data), expected);
      await f.callback(keyboard.inline_keyboard[0][0].callback_data, menu);
      assert.equal(f.sent.length, 1);
      assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    } finally { f.cleanup(); }
  }
});

test('Inbox buttons open numbered requests without repeating titles and keep one clear typing cue', async () => {
  const f = fixture(); try {
    f.put('color', 'input').turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    f.put('size', 'input').turns[0].items[0].text = 'Which size?\n- Small\n- Large';
    await f.scan();
    f.store.data.selectedProjectId = 'b';
    await f.say('/inbox');
    const list = f.sent.at(-1), [numbers] = list.keyboard.inline_keyboard;
    assert.deepEqual(numbers.map(b => b.text), ['1', '2']);
    assert.match(list.text, /Tap a number[\s\S]*Project B/);
    assert.doesNotMatch(list.text, /Desktop monitoring: connected/);
    const target = f.inbox.list()[1];
    assert.equal(numbers[1].callback_data, 'ctl:item:' + target.id);
    await f.callback(numbers[1].callback_data, list.message);
    const detail = f.sent.at(-1);
    assert.ok(detail.text.includes(target.label.split(' · ')[1]));
    assert.match(detail.text, /Tap an answer or type one reply now/);
    assert.doesNotMatch(detail.text, /Reply here|your own words/);
    assert.equal(answerButtons(detail).length, 2);
    await f.callback(numbers[1].callback_data, list.message);
    assert.equal(f.sent.at(-1), detail, 'a repeated tap should not resend the card');
    await f.callback('ctl:home', detail.message);
    await f.assistant.controls.flushCleanup();
    const edit = f.calls.findLast(c => c.method === 'editMessageText' && c.params.message_id === detail.message.message_id);
    assert.match(edit.params.text, /Telegram’s Reply/);
    assert.doesNotMatch(edit.params.text, /type one reply now/);
    await f.callback(numbers[1].callback_data, list.message);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined, 'an old list cannot take over after Home');
  } finally { f.cleanup(); }
});

test('Open & reply quotes full updates once, expands brief ones and leaves no recursive button', async () => {
  for (const brief of [true, false]) {
    const f = fixture(); try {
      f.inbox.data.settings.detail = brief ? 'brief' : 'full';
      f.put('result').turns[0].items[0].text = 'Ready. '.repeat(130) + 'Final sentence.';
      await f.scan();
      const card = f.sent[0], item = f.inbox.list('updates')[0];
      assert.equal(card.text.includes('Final sentence.'), !brief);
      await f.callback('ctl:item:' + item.id, card.message);
      const prompt = f.sent.at(-1);
      assert.equal(prompt.text.includes('Final sentence.'), brief);
      if (!brief) assert.equal(prompt.options.replyTo, card.message.message_id);
      assert.match(prompt.text, /Project A[\s\S]*Task result[\s\S]*Type one reply now/);
      assert.doesNotMatch(prompt.text, /Reply here/);
      assert.ok(!prompt.keyboard.inline_keyboard.flat().some(b => b.callback_data.startsWith('ctl:item:')));
      await f.callback('ctl:item:' + item.id, card.message);
      assert.equal(f.sent.length, 2);
      await f.say('/chats');
      await f.say('Continue here', prompt.message.message_id);
      await f.assistant.serial;
      assert.deepEqual(f.submissions.map(s => s.id), ['result']);
    } finally { f.cleanup(); }
  }
});

test('Details retain original reply routes while menus can never become mutable conversation targets', async () => {
  const f = fixture(); try {
    f.put('original'); await f.scan();
    const item = Object.values(f.inbox.data.items)[0], original = f.sent[0].message;
    f.store.data.selectedProjectId = 'b';
    await f.callback('ctl:item:' + item.id, original);
    const details = f.sent.at(-1).message;
    assert.ok(!f.sent.at(-1).keyboard.force_reply);
    assert.equal(f.inbox.data.nextReplyMessageId, String(details.message_id));
    await f.callback('ctl:home', details);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    assert.ok(!f.calls.some(c => c.method === 'editMessageText' && [original.message_id, details.message_id].includes(c.params.message_id)));
    const menu = f.sent.at(-1).message;
    await f.say('Do it', menu.message_id); await f.assistant.serial;
    assert.equal(f.submissions.length, 0); assert.equal(f.native.length, 0);
    await f.say('Change the original', details.message_id); await f.assistant.serial;
    assert.equal(f.submissions[0].id, 'original');
    assert.match(f.submissions[0].text, /Change the original/);
    assert.ok([original, details].every(m => f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && c.params.message_id === m.message_id)),
      'a confirmed reply clears both the original and the Details copy');
    await f.say('Unknown old menu', 9999); await f.assistant.serial;
    assert.equal(f.submissions.length, 1); assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('an uncertain Details reply retains every notification copy and cannot fall through to General', async () => {
  const f = fixture(); try {
    f.put('uncertain-details'); await f.scan();
    const item = f.inbox.list('updates')[0], original = f.sent[0].message;
    await f.callback('ctl:item:' + item.id, original); const details = f.sent.at(-1).message;
    f.store.data.selectedProjectId = 'b';
    f.tools.send = async (id, text) => { f.submissions.push({ id, text }); throw new Error('Delivery is unknown'); };
    await f.say('Continue the original task', details.message_id); await f.assistant.serial;
    await f.assistant.controls.flushCleanup();
    assert.equal(f.submissions.length, 1); assert.equal(f.submissions[0].id, 'uncertain-details');
    assert.equal(item.replySentAt, undefined);
    assert.ok([original, details].every(m => !f.calls.some(c => c.method === 'deleteMessage' && c.params.message_id === m.message_id)));
    assert.equal(f.native.length, 0);
  } finally { f.cleanup(); }
});

test('Open and reply selects one plain message, and Home restores Auto without an explicit Telegram reply', async () => {
  const f = fixture(); try {
    f.put('project-a'); await f.scan();
    const item = f.inbox.list('updates')[0], card = f.sent[0].message;
    const fresh = [];
    f.assistant.routeFreshMessage = async text => { fresh.push(text); return 'awaiting-route'; };
    await f.callback('ctl:item:' + item.id, card);
    assert.equal(new StateStore(f.store.file).data.inbox.nextReplyMessageId, String(f.sent.at(-1).message.message_id));
    const telegramCall = f.assistant.telegram.call.bind(f.assistant.telegram);
    f.assistant.telegram.call = async (method, args) => {
      if (method === 'answerCallbackQuery') throw new Error('Callback expired');
      return telegramCall(method, args);
    };
    await f.callback('ctl:home', f.sent.at(-1).message);
    f.assistant.telegram.call = telegramCall;
    await f.say('A general question'); await f.assistant.serial;
    assert.deepEqual(fresh, ['A general question']);
    assert.deepEqual(f.submissions, []);
    await f.callback('ctl:item:' + item.id, card);
    const selected = f.inbox.data.nextReplyMessageId;
    await f.say('/status');
    assert.equal(f.inbox.data.nextReplyMessageId, selected);
    await f.say('Explicit reply to an unknown target', 9999);
    assert.equal(f.inbox.data.nextReplyMessageId, selected);
    await assert.rejects(f.say('/release missing'), /interrupted/);
    assert.equal(f.inbox.data.nextReplyMessageId, selected);
    await f.assistant.controls.help('Unrelated notice');
    await f.callback('ctl:hide', f.sent.at(-1).message);
    await f.say('Follow up in Project A'); await f.assistant.serial;
    assert.equal(f.submissions[0].id, 'project-a');
    await f.say('Another general question'); await f.assistant.serial;
    assert.deepEqual(fresh, ['A general question', 'Another general question']);
    assert.ok(!f.store.data.selectedProjectId);
  } finally { f.cleanup(); }
});

test('partial choices keep the selected Details route and Home control', async () => {
  const f = fixture(); try {
    f.put('partial-details', 'input').turns[0].items[0].text = 'Which color?\n- Blue\n- Green\n\nWhich size?\n- Small\n- Large';
    await f.scan(); const item = f.inbox.list()[0];
    await f.assistant.controls.item(item.id); const details = f.sent.at(-1);
    assert.ok(!details.keyboard.force_reply);
    await f.callback(answerButtons(details)[0].callback_data, details.message); await f.assistant.serial;
    const edit = f.calls.filter(c => /^editMessage/.test(c.method) && c.params.message_id === details.message.message_id).at(-1);
    assert.ok(!edit.params.reply_markup.force_reply);
    assert.equal(f.inbox.data.nextReplyMessageId, String(details.message.message_id));
    const labels = edit.params.reply_markup.inline_keyboard.flat().map(b => b.text);
    assert.ok(labels.includes('Home'));
    assert.ok(labels.some(label => label.startsWith('Q2')));
    assert.ok(!labels.some(label => label.startsWith('Q1')));
    assert.equal(f.submissions.length, 0);
  } finally { f.cleanup(); }
});

test('uncertain Details delivery cannot silently route a follow-up to Auto', async () => {
  const f = fixture(); try {
    f.put('target'); await f.scan();
    const item = f.inbox.list('updates')[0];
    const send = f.assistant.telegram.send;
    f.assistant.telegram.send = async () => { throw new Error('unknown delivery'); };
    await assert.rejects(f.assistant.controls.item(item.id), /unknown delivery/);
    f.assistant.telegram.send = send;
    f.assistant.routeFreshMessage = () => assert.fail('Unexpected Auto dispatch');
    await f.say('Sensitive follow-up'); await f.assistant.serial;
    assert.match(f.sent.at(-1).text, /could not confirm which reply card opened/);
    await f.callback('ctl:home', f.sent[0].message);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
  } finally { f.cleanup(); }
});

test('reply sent stays distinct from resolved and only fresh source evidence clears an input item', async () => {
  const f = fixture(); try {
    const h = f.put('question', 'input'); await f.scan();
    const item = f.inbox.list()[0], route = f.store.data.desktopReplies['1'];
    await f.assistant.controls.item(item.id);
    assert.ok(f.inbox.data.nextReplyMessageId);
    await f.say('Blue', 1); await f.assistant.serial;
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    assert.ok(item.replySentAt); assert.equal(item.status, 'open');
    const poll = f.tools.poll; f.tools.poll = async () => { throw new Error('offline'); };
    await f.scan(); assert.equal(item.status, 'open'); assert.match(f.assistant.controls.freshness(), /not current/);
    f.tools.poll = poll;
    h.turns[0].items.push({ type: 'userMessage', content: [{ type: 'text', text: '<send_user_message_question_reply>' + JSON.stringify([
      { questionItemId: JSON.stringify(['request_user_input_async', 'call_question', 0]), question: 'Which color?', answer: 'Blue' }
    ]) + '</send_user_message_question_reply>' }] });
    await f.scan(); assert.equal(item.status, 'resolved');
    await assert.rejects(f.monitor.reply(route, 'Red instead', 802), /no longer pending/);
    assert.equal(f.submissions.length, 1);
  } finally { f.cleanup(); }
});

test('a completed question that now has a final result rejects stale replies even before the next scan', async () => {
  const f = fixture(); try {
    const h = f.put('done', 'input'); await f.scan();
    h.turns[0].status = 'completed'; h.thread.status.type = 'idle';
    h.turns[0].items.push({ type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'All work finished.' });
    await assert.rejects(f.monitor.reply(f.store.data.desktopReplies['1'], 'Blue', 803), /no longer pending/);
    await f.scan(); assert.equal(f.inbox.list().length, 0); assert.equal(f.inbox.list('updates').length, 1);
  } finally { f.cleanup(); }
});

test('desktop answers without choice text resolve flattened choice questions and reject stale replies before scanning', async () => {
  const f = fixture(); try {
    const h = f.put('choices', 'input');
    h.turns[0].items[0].text = 'Which color?\n- Blue\n- Green';
    await f.scan(); const item = f.inbox.list()[0], route = f.store.data.desktopReplies['1'];
    h.turns[0].items.push({ type: 'userMessage', content: [{ type: 'text', text: '<send_user_message_question_reply>' + JSON.stringify([
      { questionItemId: JSON.stringify(['request_user_input_async', 'call_choices', 0]), question: 'Which color?', answer: 'Blue' }
    ]) + '</send_user_message_question_reply>' }] });
    await assert.rejects(f.monitor.reply(route, 'Blue again', 804), /no longer pending/);
    assert.equal(f.submissions.length, 0);
    await f.scan(); assert.equal(item.status, 'resolved');
  } finally { f.cleanup(); }
});

test('existing and uncertain notifications populate the inbox without replaying across restart', async () => {
  const f = fixture(); try {
    f.put('known', 'input');
    f.store.data.notices['desktop:local:known:turn-known:question:call_known'] = 'unknown';
    await f.scan(); assert.equal(f.sent.length, 0); assert.equal(f.inbox.list()[0].delivery, 'unknown');
    f.store.save(); const restored = new StateStore(f.store.file);
    const monitor = new DesktopMonitor({ tools: f.tools, store: restored, loadProjects: () => [], send: async () => { throw new Error('must not send'); } });
    restored.data.desktopWatch.threads.known.checkedAt = 0;
    await monitor.scan(); assert.equal(monitor.inbox.list().length, 1);
    assert.equal(monitor.inbox.list()[0].delivery, 'unknown');
  } finally { f.cleanup(); }
});

test('native collected answers stay visible until submission and retain stale-reply guards after restart', async () => {
  const f = fixture(); try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 88, method: 'item/tool/requestUserInput', params: { threadId: 'worker', questions: [
      { id: 'a', question: 'Which color?' }, { id: 'b', question: 'Which size?' }
    ] } });
    const items = f.inbox.list(); assert.equal(items.length, 2);
    const first = items.find(i => i.questionId === 'a'); await f.assistant.controls.item(first.id);
    await f.say('Blue', f.sent.at(-1).message.message_id);
    assert.equal(f.inbox.list().length, 2); assert.match(f.sent.at(-1).text, /1 more question/);
    assert.equal(f.native.length, 0);
    const pending = items.find(i => i.questionId === 'b'); await f.assistant.controls.item(pending.id);
    const replyId = f.sent.at(-1).message.message_id;
    const restarted = new Inbox(new StateStore(f.store.file)); restarted.recoverBridge();
    assert.equal(restarted.list().length, 0);
    assert.ok(restarted.store.data.inputReplies[replyId]);
    await f.say('Large', replyId);
    assert.equal(f.native.length, 1); assert.deepEqual(f.native[0].value.answers, { a: { answers: ['Blue'] }, b: { answers: ['Large'] } });
    assert.equal(f.inbox.list().length, 0);
  } finally { f.cleanup(); }
});

test('an uncertain native answer is retained through restart instead of deleted as answered', async () => {
  const f = fixture(); try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 88, method: 'item/tool/requestUserInput', params: { threadId: 'worker', questions: [
      { id: 'a', question: 'Choose a color?', options: [{ label: 'Blue' }, { label: 'Green' }] }
    ] } });
    const item = f.inbox.list()[0], message = f.sent[0];
    f.assistant.rpc.respond = () => { throw new Error('Pipe disconnected'); };
    await f.callback(answerButtons(message)[0].callback_data, message.message);
    assert.equal(item.status, 'open'); assert.equal(item.nativeAnswerState, 'unknown');
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    await f.assistant.controls.flushing; // Real shutdown drains the prior process's background work.
    f.inbox.recoverBridge(); await f.assistant.controls.flush();
    assert.equal(f.calls.filter(c => c.method === 'deleteMessage').length, 0);
    assert.ok(f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.message_id === message.message.message_id &&
      c.params.reply_markup.inline_keyboard.length === 0));
  } finally { f.cleanup(); }
});

test('confirmed replies dismiss only their exact bridge result for workers, steering and coordinators', async () => {
  for (const mode of ['worker', 'steer', 'coordinator', 'uncertain']) {
    const f = fixture(); try {
      f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', projectId: mode === 'coordinator' ? undefined : 'a',
        status: mode === 'steer' ? 'running' : 'completed', turnId: 'old-turn' };
      const first = f.inbox.observe('reply-result-a', { source: 'bridge', kind: 'completion', jobId: 'j', text: 'First result' });
      const other = f.inbox.observe('reply-result-b', { source: 'bridge', kind: 'completion', jobId: 'j', text: 'Other result' });
      await f.assistant.controls.notify(first); const message = f.sent.at(-1).message;
      await f.assistant.controls.notify(other);
      f.assistant.dispatch = async () => { if (mode === 'uncertain') throw new Error('Unknown result'); };
      f.assistant.coordinate = async () => {};
      f.store.data.selectedProjectId = 'b';
      await f.say('Test follow-up', message.message_id); await f.assistant.serial;
      assert.equal(Boolean(first.replySentAt), mode !== 'uncertain');
      assert.equal(f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.params.reply_markup.inline_keyboard.length === 0 && c.params.message_id === message.message_id), mode !== 'uncertain');
      assert.ok(f.inbox.list('updates').includes(other));
      assert.equal(f.store.data.selectedProjectId, 'b');
    } finally { f.cleanup(); }
  }
});

test('native approval buttons from Details authorize exactly once and reviewing failures never releases jobs', async () => {
  const f = fixture(); try {
    f.store.data.jobs.j = { id: 'j', threadId: 'worker', project: 'A', status: 'running' }; f.assistant.active.set('worker', 'j');
    await f.assistant.onRequest({ id: 89, method: 'item/commandExecution/requestApproval', params: { threadId: 'worker', command: 'echo hello' } });
    const item = f.inbox.list()[0]; await f.assistant.controls.item(item.id);
    const data = f.sent.at(-1).keyboard.inline_keyboard[0][0].callback_data;
    await f.callback(data); await f.callback(data);
    assert.equal(f.native.length, 1); assert.equal(f.native[0].value.decision, 'accept'); assert.equal(item.status, 'resolved');
    f.store.data.jobs.j.status = 'uncertain'; f.assistant.controls.syncJobs();
    const failure = f.inbox.list()[0]; await f.callback('ctl:review:' + failure.id);
    assert.equal(f.store.data.jobs.j.status, 'uncertain'); assert.equal(failure.status, 'reviewed');
  } finally { f.cleanup(); }
});

test('quiet hours cross midnight locally and preserve urgent visibility and direct responses', () => {
  const f = fixture(); try {
    const settings = f.inbox.data.settings; settings.quiet = true; settings.timeZone = 'UTC';
    const routine = { source: 'desktop', kind: 'completion', route: { projectId: 'a' } };
    f.time(Date.parse('2026-10-28T23:30:00Z'));
    assert.equal(f.inbox.policy(routine), 'digest');
    assert.equal(f.inbox.policy({ kind: 'input', source: 'desktop' }), 'immediate');
    settings.urgentDuringQuiet = false;
    assert.equal(f.inbox.policy({ kind: 'approval', source: 'desktop' }), 'silent');
    assert.equal(f.inbox.policy({ kind: 'completion', source: 'bridge' }), 'immediate');
    f.time(Date.parse('2026-10-29T07:30:00Z')); assert.equal(f.inbox.quietNow(), true);
    f.time(Date.parse('2026-10-29T08:00:00Z')); assert.equal(f.inbox.quietNow(), false);
    settings.mutedProjects = ['a']; assert.equal(f.inbox.policy(routine), 'inbox');
    assert.equal(f.inbox.policy({ ...routine, kind: 'failure' }), 'immediate');
  } finally { f.cleanup(); }
});

test('hourly digest survives persisted state, sends once, and sends no reviewed or newly muted updates', async () => {
  const f = fixture(); try {
    f.inbox.data.settings.routine = 'digest';
    f.put('first'); f.put('second'); await f.scan(); assert.equal(f.sent.length, 0);
    assert.equal(new Inbox(new StateStore(f.store.file)).list('updates').length, 2);
    const items = f.inbox.list('updates'); f.inbox.review(items[0].id);
    f.advance(60 * 60_000 + 1); await f.scan(); await f.assistant.controls.flush();
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /Your updates · 1/); assert.equal(f.sent[0].options.silent, false);
    await f.assistant.controls.flush(); assert.equal(f.sent.length, 1);
    f.put('third'); await f.scan();
    f.inbox.data.settings.mutedProjects = ['a'];
    f.advance(60 * 60_000 + 1); await f.assistant.controls.flush(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('unknown digest delivery is never retried automatically', async () => {
  const f = fixture(); try {
    f.inbox.data.settings.routine = 'digest'; f.put('unknown'); await f.scan();
    f.advance(60 * 60_000 + 1); await f.scan(); let attempts = 0;
    f.assistant.telegram.send = async () => { attempts++; throw new Error('timeout'); };
    await f.assistant.controls.flush(); await f.assistant.controls.flush();
    assert.equal(attempts, 1); assert.equal(f.inbox.list('updates')[0].delivery, 'unknown');
  } finally { f.cleanup(); }
});

test('snooze is not an answer and reminders require a fresh observation of that specific request', async () => {
  const f = fixture(); try {
    f.put('snooze', 'input'); await f.scan(); const item = f.inbox.list()[0];
    f.inbox.snooze(item.id); assert.equal(f.inbox.list().length, 0); assert.equal(f.inbox.list('snoozed').length, 1);
    assert.equal(item.status, 'open'); f.advance(60 * 60_000 + 1);
    f.monitor.health = { status: 'connected', lastScanAt: new Date(f.inbox.now()).toISOString() };
    await f.assistant.controls.flush(); assert.equal(f.sent.length, 1); // Global health cannot prove this chat still needs input.
    item.observedAt = f.inbox.now(); await f.assistant.controls.flush(); await f.assistant.controls.flush();
    assert.equal(f.sent.length, 2); assert.match(f.sent[1].text, /Reminder/);
    assert.equal(f.store.data.desktopReplies['2'].threadId, 'snooze');
    f.inbox.snooze(item.id); f.inbox.resolve(item, 'Answered'); f.advance(60 * 60_000 + 1);
    item.observedAt = f.inbox.now(); f.monitor.health.lastScanAt = new Date(f.inbox.now()).toISOString();
    await f.assistant.controls.flush(); assert.equal(f.sent.length, 2);
  } finally { f.cleanup(); }
});

test('Telegram honors quiet delivery and menus introduce themselves only once', async () => {
  const tg = new Telegram('test'); const payloads = [];
  tg.call = async (method, payload) => { payloads.push(payload); return { message_id: payloads.length }; };
  await tg.send(1, 'Normal'); await tg.send(1, 'Quiet', undefined, undefined, { silent: true });
  assert.equal(payloads[0].disable_notification, false); assert.equal(payloads[1].disable_notification, true); tg.close();
  const f = fixture(); try {
    await f.assistant.controls.introduce(); await f.assistant.controls.introduce();
    assert.equal(f.sent.length, 1); assert.equal(f.inbox.data.announcement, 'delivered');
    const fresh = new Inbox(new StateStore(f.store.file)); assert.equal(fresh.data.announcement, 'delivered');
  } finally { f.cleanup(); }
});

test('oversized desktop histories retain the preceding turn when possible without replaying writes', async () => {
  const tools = new DesktopTools({}), calls = [];
  tools.call = async (method, args) => {
    calls.push({ method, args });
    if (args.turnLimit === 10) throw new Error('Thread history exceeds the read size limit. Try fewer turns.');
    return { thread: { id: args.threadId }, turns: [{ id: 'latest' }, { id: 'preceding' }] };
  };
  const result = await tools.read('large'); assert.equal(result.turns[0].id, 'latest');
  assert.equal(result.turns[1].id, 'preceding');
  assert.deepEqual(calls.map(c => c.args.turnLimit), [10, 2]);
  calls.length = 0;
  tools.call = async (method, args) => {
    calls.push({ method, args });
    if (args.turnLimit > 1) throw new Error('Thread history exceeds the read size limit.');
    return { turns: [{ id: 'latest' }] };
  };
  assert.equal((await tools.read('larger')).turns[0].id, 'latest');
  assert.deepEqual(calls.map(c => c.args.turnLimit), [10, 2, 1]);
  calls.length = 0;
  tools.call = async (method, args) => { calls.push({ method, args }); throw new Error('Connection lost'); };
  await assert.rejects(tools.read('large'), /Connection lost/); assert.equal(calls.length, 1);
  calls.length = 0;
  await assert.rejects(tools.send('large', 'Do not replay'), /Connection lost/); assert.equal(calls.length, 1);
  calls.length = 0;
  tools.call = async (method, args) => { calls.push({ method, args }); throw new Error('Thread history exceeds the read size limit.'); };
  await assert.rejects(tools.read('oversized-single-turn'), /read size limit/); assert.equal(calls.length, 3);
});

test('native waiting priority never resolves an unanswered async question', async () => {
  const f = fixture(); try {
    const h = f.put('both', 'input'); await f.scan(); const question = f.inbox.list()[0];
    h.thread.status.activeFlags = ['waitingOnApproval']; await f.scan();
    assert.equal(f.inbox.list().length, 2); assert.equal(question.status, 'open');
    assert.equal(f.sent.length, 2); // Question first, then the native approval only.
    h.thread.status.activeFlags = []; await f.scan();
    assert.equal(f.inbox.list().length, 1); assert.equal(question.status, 'open');
    await f.monitor.reply(question.route, 'Blue', 900); assert.equal(f.submissions[0].id, 'both');
  } finally { f.cleanup(); }
});

test('desktop results explicitly requested in Telegram bypass mute and consume only their matching turn', async () => {
  const f = fixture(); try {
    f.put('original'); await f.scan();
    f.inbox.data.settings.routine = 'inbox'; f.inbox.data.settings.mutedProjects = ['a'];
    const source = f.inbox.list('updates')[0];
    await ownerReply(f, 505, 'Change it', Number(source.messageIds[0]));
    await f.assistant.serial;
    const request = Object.values(f.store.data.desktopSubmissions)[0];
    assert.equal(request.telegramReplyTo, 505);
    const h = f.put('original'); h.turns[0].id = 'requested-turn';
    h.thread.updatedAt++; // A completed follow-up advances native catalog metadata.
    h.turns[0].items.unshift({ type: 'userMessage', content: [{ type: 'text', text: f.submissions[0].text }] }); await f.scan();
    assert.equal(f.sent.length, 2); assert.equal(request.resultTurnId, 'requested-turn');
    assert.equal(f.inbox.list('updates').find(i => i.route.turnId === 'requested-turn').route.telegramReplyTo, 505);
    assert.equal(f.sent[1].options.replyTo, 505);
    assert.deepEqual(f.sent[1].keyboard.inline_keyboard.flat().map(button => button.text), ['Home']);
    assert.match(f.sent[1].text, /Task original\n\nFinished the requested work\.$/);
    h.turns.unshift({ ...h.turns[0], id: 'unrequested-turn', items: h.turns[0].items.filter(i => i.type !== 'userMessage') }); h.thread.updatedAt++; await f.scan();
    assert.equal(f.sent.length, 2);
    const routine = f.inbox.list('updates').find(i => i.route.turnId === 'unrequested-turn');
    assert.equal(routine.delivery, 'inbox');
  } finally { f.cleanup(); }
});

test('queued desktop follow-ups do not mistake the already-running turn for their result', async () => {
  const f = fixture(); try {
    const h = f.put('queued', 'input'); await f.scan();
    f.inbox.data.settings.routine = 'inbox';
    await f.monitor.reply(f.inbox.list()[0].route, 'Also fix the footer', 902);
    h.turns[0].status = 'completed'; h.turns[0].items = [{ type: 'agentMessage', phase: 'final_answer', text: 'Previous work finished.' }];
    await f.scan(); assert.equal(f.store.data.desktopSubmissions['902'].resultTurnId, undefined);
    h.turns.unshift({ id: 'actual-requested-turn', status: 'completed', startedAt: Date.now() / 1000 + 1, items: [
      { type: 'userMessage', content: [{ type: 'text', text: f.submissions[0].text }] },
      { type: 'agentMessage', phase: 'final_answer', text: 'Footer fixed.' }
    ] });
    await f.scan(); assert.equal(f.store.data.desktopSubmissions['902'].resultTurnId, 'actual-requested-turn');
    assert.match(f.sent.at(-1).text, /Footer fixed/);
  } finally { f.cleanup(); }
});

test('questions observed in old running turns remain pending after completion and repeated scans', async () => {
  for (const explicit of [true, false]) {
    const f = fixture(); try {
      const h = f.put('old', 'input'); h.turns[0].startedAt = 1;
      if (!explicit) h.turns[0].items[0].id = 'ordinary-final';
      await f.scan();
      h.turns[0].status = 'completed'; h.thread.status.type = 'idle';
      await f.scan(); await f.scan(); await f.scan();
      assert.equal(f.inbox.list().length, 1); assert.equal(f.inbox.list()[0].status, 'open');
      assert.equal(f.sent.length, 1); // Kept visible, never rebroadcast.
      await f.monitor.reply(f.inbox.list()[0].route, 'Blue', 903);
      assert.equal(f.submissions[0].id, 'old');
    } finally { f.cleanup(); }
  }
});

test('a reply to a failure without a conversation cannot submit work to General', async () => {
  const f = fixture(); try {
    f.store.data.jobs.reservation = { id: 'reservation', project: 'A', status: 'failed', roots: [projectA] };
    f.assistant.controls.syncJobs(); const item = f.inbox.list()[0];
    assert.equal(f.assistant.controls.buttons(item).inline_keyboard[0][0].text, 'Details');
    await f.assistant.controls.item(item.id);
    const details = f.sent.at(-1);
    assert.match(details.text, /No conversation was created/);
    assert.deepEqual(details.keyboard.inline_keyboard.flat().map(b => b.text), ['Review & clear', 'Home']);
    assert.equal(f.inbox.data.nextReplyMessageId, undefined);
    await f.say('Try again', f.sent.at(-1).message.message_id); await f.assistant.serial;
    assert.equal(f.native.length, 0); assert.match(f.sent.at(-1).text, /not sent to General/);
  } finally { f.cleanup(); }
});

test('staggered updates share a single digest window instead of producing delayed individual alerts', async () => {
  const f = fixture(); try {
    f.inbox.data.settings.routine = 'digest'; f.put('early'); await f.scan();
    f.advance(30 * 60_000); f.put('later'); await f.scan();
    f.advance(30 * 60_000 + 1); await f.scan(); await f.assistant.controls.flush();
    assert.equal(f.sent.length, 1); assert.match(f.sent[0].text, /Your updates · 2/);
    f.advance(30 * 60_000); await f.assistant.controls.flush(); assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});
