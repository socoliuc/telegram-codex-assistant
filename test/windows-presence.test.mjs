import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const { WindowsPresence } = await import('../src/windows-presence.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

function fixture(options = {}) {
  assert.equal(typeof WindowsPresence, 'function', 'the Windows sampler must be implemented');
  let now = Date.now();
  const calls = [], child = new EventEmitter();
  child.stdout = new EventEmitter(); child.kill = () => { calls.push('kill'); };
  const sensor = new WindowsPresence({ platform: 'win32', now: () => now,
    sampleWaitMs: 20,
    ...options,
    spawn: (...args) => { calls.push(args); return child; } });
  return { sensor, child, calls, now: () => now, advance(ms) { now += ms; },
    sample(overrides = {}) { return { observedAt: now, lastInputAt: now - 5000, locked: false, ...overrides }; },
    emit(value) { child.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n')); } };
}

test('Windows sampler uses one hidden owned helper, bounded JSON and fresh timestamp-only samples', async () => {
  const f = fixture(); try {
    const started = f.sensor.start();
    const sample = f.sample();
    f.emit({ ...sample, windowTitle: 'MUST NOT RETAIN', keys: 'MUST NOT RETAIN' });
    assert.equal(await started, true);
    assert.deepEqual(f.sensor.read(), { ...sample, lastUnlockedInputAt: sample.lastInputAt });
    assert.equal(f.calls[0][2].windowsHide, true);
    assert.ok(f.calls[0][1].includes('-ParentPid'));
    f.advance(15_001); assert.equal(f.sensor.read(), null);
    f.emit(f.sample({ lastInputAt: f.now() + 60_000 })); assert.equal(f.sensor.read(), null);
    f.emit(f.sample({ locked: 'false' })); assert.equal(f.sensor.read(), null);
    f.emit(f.sample({ locked: true })); assert.equal(f.sensor.read().locked, true);
    f.child.stdout.emit('data', Buffer.from('x'.repeat(4097)));
    assert.equal(f.sensor.read(), null, 'oversized output cannot be retained');
  } finally { f.sensor.close(); }
  assert.ok(f.calls.includes('kill'));
});

test('non-Windows and failed Windows helpers are advisory and never spawn repeatedly on reads', async () => {
  assert.equal(typeof WindowsPresence, 'function', 'the Windows sampler must be implemented');
  const unsupported = new WindowsPresence({ platform: 'linux', spawn: () => assert.fail('must not spawn') });
  assert.equal(await unsupported.start(), false); assert.equal(unsupported.read(), null); unsupported.close();
  const f = fixture(); try {
    const started = f.sensor.start(); f.child.emit('error', new Error('Unavailable'));
    assert.equal(await started, false); assert.equal(f.sensor.read(), null);
    for (let i = 0; i < 10; i++) f.sensor.read();
    assert.equal(f.calls.filter(Array.isArray).length, 1);
  } finally { f.sensor.close(); }
});

test('a post-preparation sample wait resolves only for a new sample and shutdown releases pending waits', async () => {
  const f = fixture(); try {
    const started = f.sensor.start(); f.emit(f.sample()); await started;
    assert.equal(typeof f.sensor.after, 'function', 'post-preparation sample waiting must be implemented');
    const at = f.now() + 1; let settled = false;
    const waiting = f.sensor.after(at).then(value => { settled = true; return value; });
    await Promise.resolve(); assert.equal(settled, false);
    f.advance(5); f.emit(f.sample()); assert.equal(await waiting, true);
    const stopped = f.sensor.after(f.now() + 1); f.sensor.close(); assert.equal(await stopped, false);
  } finally { f.sensor.close(); }
});

test('a bounded sample timeout discards the cache so activity can use its documented fallback', async () => {
  const f = fixture(); try {
    const started = f.sensor.start(); f.emit(f.sample()); await started;
    assert.equal(await f.sensor.after(f.now() + 1), false);
    assert.equal(f.sensor.read(), null);
    assert.equal(f.sensor.waiters.size, 0);
  } finally { f.sensor.close(); }
});

test('the sampler retains a verified unlocked timestamp even when a later lock sample replaces the cache', async () => {
  const f = fixture(); try {
    const started = f.sensor.start(), unlockedAt = f.now();
    f.emit(f.sample({ lastInputAt: unlockedAt, lastUnlockedInputAt: unlockedAt })); await started;
    f.advance(5000);
    f.emit(f.sample({ locked: true, lastInputAt: f.now(), lastUnlockedInputAt: null }));
    assert.equal(f.sensor.read().locked, true);
    assert.equal(f.sensor.read().lastUnlockedInputAt, unlockedAt, 'the gate must not lose the intervening unlocked sample');
  } finally { f.sensor.close(); }
});

test('validated input is handed off before a helper exit can clear its live sample', async () => {
  const confirmed = [];
  const f = fixture({ onSample: sample => confirmed.push(sample.lastUnlockedInputAt) });
  try {
    const started = f.sensor.start(), inputAt = f.now();
    f.emit(f.sample({ lastInputAt: inputAt, lastUnlockedInputAt: inputAt })); await started;
    f.child.emit('close', 1);
    assert.equal(f.sensor.read(), null);
    assert.deepEqual(confirmed, [inputAt], 'the listener can persist the original confirmed time immediately');
  } finally { f.sensor.close(); }
});
