import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state.mjs';
import { Inbox } from '../src/inbox.mjs';
import { ActivityGate, IDLE_MS } from '../src/activity.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-activity-'));
  const store = new StateStore(join(dir, 'state.json'));
  const inbox = new Inbox(store);
  let now = Date.now(), events = [];
  inbox.now = () => now;
  const options = { loadEvents: () => events, excludeThreadIds: () => ['bridge-owned'] };
  const gate = new ActivityGate(inbox, options);
  return { dir, store, inbox, gate, options,
    advance(ms) { now += ms; },
    event(overrides = {}) { const stamp = overrides.receivedAt || new Date(now).toISOString(); events = [{ id: 'event', event: 'UserPromptSubmit', origin: 'desktop-user', sessionId: 'chat-a', receivedAt: stamp, submittedAt: stamp, ...overrides }]; },
    cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}
const update = { source: 'desktop', kind: 'completion', route: {} };

test('Windows input in any app resets Auto, locked activity does not, and unavailable sampling falls back', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); f.advance(IDLE_MS);
    let sample = { observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: false };
    f.gate.readPresence = () => sample;
    f.gate.refresh();
    assert.equal(f.gate.status().blocked, true, 'input outside Codex must pause Auto');
    assert.equal(f.gate.status().presenceSource, 'windows');
    const inputAt = sample.lastInputAt;
    f.advance(5_000); sample = { observedAt: f.inbox.now(), lastInputAt: inputAt, locked: true }; f.gate.refresh();
    f.advance(IDLE_MS); sample = { observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: true }; f.gate.refresh();
    assert.equal(f.gate.status().blocked, false, 'lock-screen input cannot extend the clock');
    sample = { observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: false }; f.gate.refresh();
    assert.equal(f.gate.status().blocked, true, 'returning to any app pauses again');
    f.advance(IDLE_MS); sample = null; f.gate.refresh();
    assert.equal(f.gate.status().blocked, false);
    f.event(); f.gate.refresh(); assert.equal(f.gate.status().blocked, true, 'verified-message fallback');
  } finally { f.cleanup(); }
});

test('active-period completions stay inbox-only across the idle boundary, late discovery and restart', () => {
  const f = fixture(); try {
    f.gate.setMode('auto');
    const initialAt = f.inbox.now();
    f.advance(10 * 60_000);
    const item = { ...update, createdAt: f.inbox.now(), sourceAt: f.inbox.now() };
    assert.equal(f.gate.completedWhileActive(item), true);
    f.advance(20 * 60_000);
    assert.equal(f.gate.blocks(item), false);
    assert.equal(f.gate.tooOld(item), false, 'the independent age cutoff alone cannot reject this update');
    assert.equal(f.gate.completedWhileActive(item), true);
    assert.equal(f.gate.completedWhileActive({ ...item, createdAt: f.inbox.now() }), true, 'late discovery retains source time');
    const restarted = new Inbox(new StateStore(f.store.file)); restarted.now = f.inbox.now;
    const gate = new ActivityGate(restarted, f.options);
    assert.equal(gate.completedWhileActive(item), true);
    assert.equal(gate.completedWhileActive({ ...item, createdAt: initialAt + IDLE_MS, sourceAt: initialAt + IDLE_MS }), false, 'new completion at idle boundary');
    for (const other of [{ kind: 'input' }, { kind: 'approval' }, { kind: 'failure' }, { source: 'bridge' }, { route: { direct: true } }])
      assert.equal(gate.completedWhileActive({ ...item, ...other }), false);
    gate.setMode('always'); assert.equal(gate.completedWhileActive(item), false);
  } finally { f.cleanup(); }
});

test('stale and invalid Windows samples cannot renew activity, and a locked restart preserves the real time', () => {
  const f = fixture(); try {
    const inputAt = f.inbox.now(); f.gate.setMode('auto');
    f.gate.readPresence = () => ({ observedAt: f.inbox.now(), lastInputAt: inputAt, locked: false });
    f.gate.refresh(); f.advance(IDLE_MS);
    for (const sample of [
      { observedAt: f.inbox.now() - 15_001, lastInputAt: f.inbox.now(), locked: false },
      { observedAt: f.inbox.now(), lastInputAt: f.inbox.now() + 60_000, locked: false },
      { observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: null }
    ]) {
      f.gate.readPresence = () => sample; f.gate.refresh(); assert.equal(f.gate.status().blocked, false);
    }
    const restarted = new Inbox(new StateStore(f.store.file)); restarted.now = f.inbox.now;
    const gate = new ActivityGate(restarted, { readPresence: () => ({ observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: true }) });
    gate.refresh(); assert.equal(gate.status().lastActivityAt, inputAt); assert.equal(gate.status().blocked, false);
    assert.equal(gate.status().locked, true);
  } finally { f.cleanup(); }
});

test('the first locked sample cannot count an unverified lock-screen keypress as owner activity', () => {
  for (const hadWindowsSample of [true, false]) {
    const f = fixture(); try {
      f.gate.setMode('auto'); const inputAt = f.inbox.now();
      if (hadWindowsSample) {
        f.gate.readPresence = () => ({ observedAt: inputAt, lastInputAt: inputAt, locked: false }); f.gate.refresh();
      }
      f.advance(IDLE_MS);
      f.gate.readPresence = () => ({ observedAt: f.inbox.now(), lastInputAt: f.inbox.now(), locked: true });
      f.gate.refresh(); assert.equal(f.gate.status().blocked, false, 'the first locked sample must not renew the delay');
    } finally { f.cleanup(); }
  }
});

test('a locked restart keeps a newer verified Codex submission from the downtime', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); const oldInputAt = f.inbox.now();
    f.inbox.data.activity.lastWindowsInputAt = oldInputAt;
    f.gate.readPresence = () => ({ observedAt: f.inbox.now(), lastInputAt: oldInputAt, lastUnlockedInputAt: oldInputAt, locked: true });
    f.advance(60 * 60_000); f.event({ submittedAt: new Date(f.inbox.now() - 2 * 60_000).toISOString() });
    f.gate.refresh(); assert.equal(f.gate.status().blocked, true); assert.equal(f.gate.status().resumesAt, f.inbox.now() + 28 * 60_000);
  } finally { f.cleanup(); }
});

test('a confirmed Windows callback persists its original time even if the live helper disappears', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); f.advance(IDLE_MS); const inputAt = f.inbox.now();
    assert.equal(typeof f.gate.noteWindowsInput, 'function');
    f.gate.noteWindowsInput(inputAt); f.gate.readPresence = () => null; f.gate.refresh();
    assert.equal(f.gate.status().blocked, true);
    const restarted = new Inbox(new StateStore(f.store.file)); restarted.now = f.inbox.now;
    const gate = new ActivityGate(restarted); assert.equal(gate.status().lastActivityAt, inputAt);
    f.advance(IDLE_MS); assert.equal(gate.status().blocked, false, 'helper loss cannot renew the original time');
  } finally { f.cleanup(); }
});

test('the same confirmed Windows tick retries persistence after a transient save failure', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); f.advance(IDLE_MS); const inputAt = f.inbox.now();
    const save = f.store.save.bind(f.store); let fail = true;
    f.store.save = () => { if (fail) { fail = false; throw Error('Presence save failed'); } return save(); };
    assert.throws(() => f.gate.noteWindowsInput(inputAt), /Presence save failed/);
    f.advance(5000); f.gate.noteWindowsInput(inputAt);
    assert.equal(new StateStore(f.store.file).data.inbox.activity.lastWindowsInputAt, inputAt);
  } finally { f.cleanup(); }
});

test('background prompts cannot postpone resumption, but a verified new manual message pauses it again', () => {
  const f = fixture(); try {
    f.gate.setMode('auto');
    const lastUserAt = f.inbox.now();
    for (let i = 0; i < 6; i++) {
      f.advance(5 * 60_000);
      f.event({ origin: i % 2 ? 'unknown' : 'desktop' }); f.gate.refresh();
    }
    assert.equal(f.gate.status().blocked, false, 'six background prompts must not extend the 30m window');
    assert.equal(f.gate.status().resumesAt, lastUserAt + IDLE_MS);
    f.event({ origin: 'desktop-user' }); f.gate.refresh();
    assert.equal(f.gate.status().blocked, true, 'an actual manual submission pauses immediately');
    const actualSubmission = new Date(f.inbox.now()).toISOString();
    f.advance(5 * 60_000); f.event({ origin: 'desktop-user', submittedAt: actualSubmission }); f.gate.refresh();
    assert.equal(f.gate.status().lastPromptAt, Date.parse(actualSubmission), 'a delayed duplicate cannot renew the actual submission time');
    f.advance(IDLE_MS - 5 * 60_000); assert.equal(f.gate.status().blocked, false);
  } finally { f.cleanup(); }
});

test('legacy inferred activity is discarded on upgrade without changing notification settings', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); const settings = structuredClone(f.inbox.data.settings);
    f.inbox.data.activity = { lastPromptAt: f.inbox.now(), enabledAt: f.inbox.now() - 60 * 60_000 };
    const upgraded = new ActivityGate(f.inbox, f.options);
    assert.equal(upgraded.status().blocked, false, 'an unverified legacy timestamp cannot keep Auto muted');
    assert.deepEqual(f.inbox.data.settings, settings);
  } finally { f.cleanup(); }
});

test('Automatic excludes notifications older than 30 minutes using immutable age, not last observation', () => {
  const f = fixture(); try {
    f.gate.setMode('auto');
    const createdAt = f.inbox.now();
    f.advance(IDLE_MS);
    for (const kind of ['input', 'approval', 'failure', 'completion']) {
      const item = { ...update, kind, createdAt, observedAt: f.inbox.now() };
      assert.equal(f.gate.tooOld(item), false, 'the exact 30-minute boundary remains eligible');
      f.advance(1);
      item.observedAt = f.inbox.now();
      assert.equal(f.gate.tooOld(item), true, 'a fresh scan must not renew an old notification');
      f.advance(-1);
    }
    assert.equal(f.gate.tooOld({ ...update, createdAt: f.inbox.now(), sourceAt: createdAt - 1 }), true, 'late discovery uses original source time');
    assert.equal(f.gate.tooOld({ ...update, createdAt: createdAt - 1, route: { direct: true } }), false);
    assert.equal(f.gate.tooOld({ ...update, source: 'bridge', createdAt: createdAt - 1 }), false);
    const recovered = f.inbox.observe('late-source-time', { ...update, label: 'Old completion', text: 'Completed earlier' });
    f.inbox.observe('late-source-time', { ...update, sourceAt: createdAt - 1 });
    f.inbox.observe('late-source-time', { ...update, sourceAt: f.inbox.now() });
    assert.equal(recovered.sourceAt, createdAt - 1, 'later scans cannot renew recovered source time');
    assert.equal(f.gate.tooOld(recovered), true);
    f.gate.setMode('always');
    assert.equal(f.gate.tooOld({ ...update, createdAt: createdAt - 1 }), false);
  } finally { f.cleanup(); }
});

test('automatic alerts resume at 30 minutes, and a message in any Codex chat pauses them again', () => {
  const f = fixture(); try {
    assert.equal(f.gate.blocks(update), false, 'existing installations keep their previous delivery until Auto is selected');
    f.gate.setMode('auto'); assert.equal(f.gate.blocks(update), true);
    f.advance(IDLE_MS - 1); assert.equal(f.gate.blocks(update), true);
    f.advance(1); assert.equal(f.gate.blocks(update), false);
    f.event({ sessionId: 'another-project' }); f.gate.refresh();
    assert.equal(f.gate.blocks(update), true);
    assert.equal(f.gate.blocks({ ...update, kind: 'input' }), true);
    assert.equal(f.gate.blocks({ ...update, kind: 'approval' }), true);
    assert.equal(f.gate.blocks({ ...update, kind: 'failure' }), true);
    f.advance(IDLE_MS); assert.equal(f.gate.blocks(update), false);
    f.gate.setMode('paused'); assert.equal(f.gate.blocks(update), true);
    f.gate.setMode('always'); assert.equal(f.gate.blocks(update), false);
  } finally { f.cleanup(); }
});

test('tool activity, Telegram, automation and owned sessions never reset the direct-message clock', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); f.advance(IDLE_MS);
    for (const event of [
      { event: 'PostToolUse' }, { event: 'Stop' }, { origin: 'telegram' },
      { origin: 'automation' }, { origin: 'agent' }, { origin: undefined },
      { sessionId: 'bridge-owned' }, { receivedAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() }
    ]) { f.event(event); f.gate.refresh(); assert.equal(f.gate.blocks(update), false, JSON.stringify(event)); }
    assert.equal(f.gate.blocks({ source: 'bridge', kind: 'input' }), false);
    f.gate.setMode('paused');
    assert.equal(f.gate.blocks({ ...update, route: { direct: true } }), false);
    assert.equal(f.gate.blocks({ source: 'bridge', kind: 'completion' }), false);
  } finally { f.cleanup(); }
});

test('the automatic mode and activity timestamp survive restart without retaining prompt text', () => {
  const f = fixture(); try {
    f.gate.setMode('auto'); f.advance(5000); f.event(); f.gate.refresh();
    f.advance(29 * 60_000);
    const restarted = new Inbox(new StateStore(f.store.file)); restarted.now = f.inbox.now;
    const gate = new ActivityGate(restarted, f.options);
    assert.equal(gate.blocks(update), true);
    f.advance(60_000); assert.equal(gate.blocks(update), false);
    assert.ok(!JSON.stringify(restarted.data.activity).includes('prompt text'));
  } finally { f.cleanup(); }
});
