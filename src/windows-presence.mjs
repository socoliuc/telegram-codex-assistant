import { spawn as spawnProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const PRESENCE_MAX_AGE_MS = 15_000;
export const validWindowsSample = (sample, now) => Boolean(sample && typeof sample.locked === 'boolean' &&
  Number.isFinite(sample.observedAt) && sample.observedAt > 0 && sample.observedAt <= now + 5000 &&
  now - sample.observedAt <= PRESENCE_MAX_AGE_MS && Number.isFinite(sample.lastInputAt) &&
  sample.lastInputAt > 0 && sample.lastInputAt <= Math.min(now + 5000, sample.observedAt + 1000) &&
  (sample.lastUnlockedInputAt == null || (Number.isFinite(sample.lastUnlockedInputAt) && sample.lastUnlockedInputAt > 0 &&
    sample.lastUnlockedInputAt <= Math.min(now + 5000, sample.observedAt + 1000))));

// One hidden, listener-owned process. Reads never spawn or call native APIs.
export class WindowsPresence {
  constructor({ platform = process.platform, spawn = spawnProcess, now = Date.now,
    script = fileURLToPath(new URL('../scripts/windows-presence.ps1', import.meta.url)), sampleWaitMs = 6000, onSample = () => {} } = {}) {
    Object.assign(this, { platform, spawn, now, script, sampleWaitMs, onSample });
    this.waiters = new Set();
  }
  start() {
    if (this.closed || this.platform !== 'win32') return Promise.resolve(false);
    if (this.ready) return this.ready;
    this.ready = new Promise(resolve => {
      this.finish = value => { clearTimeout(this.startTimer); resolve(value); };
      this.startTimer = setTimeout(() => this.finish(false), 8000);
      this.connect();
    });
    return this.ready;
  }
  connect() {
    if (this.closed) return;
    this.buffer = '';
    try {
      const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const child = this.child = this.spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive',
        '-ExecutionPolicy', 'Bypass', '-File', this.script, '-ParentPid', String(process.pid), '-ParentCreatedBefore', String(this.now())],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.on('data', chunk => {
        if (this.closed || this.child !== child) return;
        this.buffer += chunk.toString('utf8');
        if (this.buffer.length > 4096) { this.sample = null; this.buffer = ''; this.settleWaiters(false); child.kill(); return; }
        let end;
        while ((end = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
          let value; try { value = JSON.parse(line); } catch { continue; }
          if (!validWindowsSample(value, this.now())) { this.sample = null; this.settleWaiters(false); this.finish(false); continue; }
          const unlockedAt = Object.hasOwn(value, 'lastUnlockedInputAt') ? value.lastUnlockedInputAt : !value.locked ? value.lastInputAt : null;
          if (Number.isFinite(unlockedAt)) this.lastUnlockedInputAt = Math.max(this.lastUnlockedInputAt || 0, unlockedAt);
          this.sample = { observedAt: value.observedAt, lastInputAt: value.lastInputAt, locked: value.locked,
            lastUnlockedInputAt: this.lastUnlockedInputAt || null };
          try { this.onSample({ ...this.sample }); } catch { /* An advisory observer must not kill sampling. */ }
          this.finish(true);
          this.settleWaiters(true);
        }
      });
      const failed = () => {
        if (this.child !== child) return;
        this.child = null; this.sample = null; this.finish(false);
        this.settleWaiters(false);
        if (!this.closed) { this.retry = setTimeout(() => this.connect(), 30_000); this.retry.unref(); }
      };
      child.once('error', failed); child.once('close', failed);
    } catch {
      this.sample = null; this.finish(false);
      this.retry = setTimeout(() => this.connect(), 30_000); this.retry.unref();
    }
  }
  read() { return validWindowsSample(this.sample, this.now()) ? { ...this.sample } : null; }
  after(at) {
    if (this.closed || !this.child || this.platform !== 'win32') return Promise.resolve(false);
    if (this.read()?.observedAt >= at) return Promise.resolve(true);
    return new Promise(resolve => {
      const waiter = { at, done: value => { clearTimeout(timer); this.waiters.delete(waiter); resolve(value); } };
      const timer = setTimeout(() => { this.sample = null; waiter.done(false); }, this.sampleWaitMs);
      this.waiters.add(waiter);
    });
  }
  settleWaiters(valid) {
    for (const waiter of [...this.waiters]) if (!valid || this.sample?.observedAt >= waiter.at) waiter.done(valid);
  }
  close() {
    this.closed = true; clearTimeout(this.retry); clearTimeout(this.startTimer);
    this.sample = null; this.child?.kill(); this.finish?.(false);
    this.settleWaiters(false);
  }
}
