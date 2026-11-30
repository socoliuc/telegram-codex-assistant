import { validWindowsSample } from './windows-presence.mjs';

export const IDLE_MS = 30 * 60_000;
const modes = ['auto', 'always', 'paused'];

// Windows idle/lock state and verified-message fallback contain no input contents.
// Persist the original activity time, never a poll or listener restart time.
export class ActivityGate {
  constructor(inbox, { loadEvents = () => [], excludeThreadIds = () => [], readPresence = () => null } = {}) {
    Object.assign(this, { inbox, loadEvents, excludeThreadIds, readPresence });
    this.data = inbox.data.activity ||= {};
    if (this.data.presenceVersion !== 1) {
      // Old inferred Desktop timestamps may have come from helpers. Preserve
      // enablement/settings, but rebuild presence only from verified messages.
      delete this.data.lastPromptAt;
      delete this.data.lastActivityAt;
      this.data.presenceVersion = 1; this.inbox.store.save();
    }
  }
  get mode() { return this.inbox.data.settings.notificationMode || 'always'; }
  noteWindowsInput(at) {
    const now = this.inbox.now();
    if (!Number.isFinite(at) || at <= 0 || at > now + 5000) return;
    at = Math.min(at, now);
    let changed = false;
    if (at > (this.data.lastWindowsInputAt || 0)) { this.data.lastWindowsInputAt = at; changed = true; }
    const activityAt = Math.max(this.data.lastActivityAt || this.data.lastPromptAt || 0, at);
    if (activityAt > (this.data.lastActivityAt || 0)) { this.data.lastActivityAt = activityAt; changed = true; }
    if (changed || this.windowsPresenceDirty) {
      this.windowsPresenceDirty = true; this.inbox.store.save(); this.windowsPresenceDirty = false;
    }
  }
  refresh() {
    const now = this.inbox.now();
    let latest = this.data.lastPromptAt || 0;
    const priorActivity = this.data.lastActivityAt || latest;
    let changed = false;
    try {
      const excluded = new Set(this.excludeThreadIds());
      for (const event of this.loadEvents()) {
        if (event.event !== 'UserPromptSubmit' || event.origin !== 'desktop-user' || excluded.has(event.sessionId)) continue;
        const at = Date.parse(event.submittedAt);
        if (Number.isFinite(at) && at > latest && at <= now + 5000) latest = Math.min(at, now);
      }
      if (latest > (this.data.lastPromptAt || 0)) {
        this.data.lastPromptAt = latest; changed = true;
      }
    } catch { /* Advisory presence failures must not stop the listener. */ }
    let sample;
    try { sample = this.readPresence(); } catch { /* Verified-message fallback remains available. */ }
    if (validWindowsSample(sample, now)) {
      this.presenceSource = 'windows';
      // The helper retains positively observed unlocked input independently of
      // its latest lock flag, so a short unlocked interval cannot be lost.
      const unlockedAt = Object.hasOwn(sample, 'lastUnlockedInputAt') ? sample.lastUnlockedInputAt : !sample.locked ? sample.lastInputAt : null;
      if (Number.isFinite(unlockedAt)) {
        const at = Math.min(unlockedAt, now);
        if (at > (this.data.lastWindowsInputAt || 0)) { this.data.lastWindowsInputAt = at; changed = true; }
      }
      latest = Math.max(this.data.lastWindowsInputAt || priorActivity, latest);
      this.lastPresence = sample;
    } else {
      this.presenceSource = this.data.lastWindowsInputAt ? 'codex-fallback' : 'codex';
      this.lastPresence = null;
    }
    const activityAt = Math.max(priorActivity, latest);
    if (activityAt > (this.data.lastActivityAt || 0)) { this.data.lastActivityAt = activityAt; changed = true; }
    if (changed || this.windowsPresenceDirty) {
      this.windowsPresenceDirty = true;
      try { this.inbox.store.save(); this.windowsPresenceDirty = false; }
      catch { /* Keep advisory metadata dirty; never block a direct reply on it. */ }
    }
  }
  async refreshAfter(at) {
    try { await this.waitForPresence?.(at); } catch { /* Bounded sensor failure uses verified-message fallback. */ }
    this.refresh();
  }
  setMode(mode) {
    if (!modes.includes(mode)) return false;
    this.refresh();
    this.beforeModeChange?.();
    this.inbox.data.settings.notificationMode = mode;
    if (mode === 'auto' && !this.data.enabledAt) this.data.enabledAt = this.inbox.now();
    this.inbox.store.save(); return true;
  }
  status() {
    const mode = this.mode;
    const lastActivityAt = this.data.lastActivityAt || this.data.lastPromptAt || this.data.enabledAt;
    const resumesAt = mode === 'auto' && lastActivityAt ? lastActivityAt + IDLE_MS : null;
    const blocked = mode === 'paused' || (mode === 'auto' && resumesAt > this.inbox.now());
    const windows = this.presenceSource === 'windows';
    return { mode, blocked, lastPromptAt: this.data.lastPromptAt || null, lastActivityAt: lastActivityAt || null,
      presenceSource: this.presenceSource || 'codex', locked: this.lastPresence?.locked ?? null, resumesAt,
      label: mode === 'paused' ? 'Paused' : mode === 'always' ? 'Always send' : blocked ?
        `Automatic · paused while ${windows ? 'you use Windows' : 'active in Codex'} · resumes in ${Math.ceil((resumesAt - this.inbox.now()) / 60_000)}m` :
        `Automatic · sending after 30m ${windows ? 'away from Windows' : 'without a Codex message'}` };
  }
  blocks(item) {
    // Explicit conversations with Telegram keep working, including follow-up
    // questions on work the owner requested there.
    if (item.source !== 'desktop' || item.route?.direct) return false;
    // Auto can temporarily pause a known Always-send result without deleting
    // its queued eligibility if the owner switches back to Always send.
    if (this.mode === 'auto' && item.kind === 'completion' && item.automaticCompletion === false &&
        (this.completedWhileActive(item, true) || this.tooOld(item))) return true;
    return this.status().blocked;
  }
  tooOld(item) {
    if (this.mode !== 'auto' || item.source !== 'desktop' || item.route?.direct) return false;
    // A repeated observation proves the request is still open, not that it is
    // new. Late-discovered results also retain their original completion time.
    const timestamps = [item.createdAt, item.sourceAt].filter(at => Number.isFinite(at) && at > 0);
    return !timestamps.length || this.inbox.now() - Math.min(...timestamps) > IDLE_MS;
  }
  completedWhileActive(item, automatic = this.mode === 'auto') {
    if (!automatic || item.source !== 'desktop' || item.route?.direct || item.kind !== 'completion') return false;
    // First observation cannot establish when an old turn actually completed.
    if (!Number.isFinite(item.sourceAt) || item.sourceAt <= 0) return true;
    const activeAt = this.data.lastActivityAt || this.data.lastPromptAt || this.data.enabledAt;
    const timestamps = [item.createdAt, item.sourceAt].filter(at => Number.isFinite(at) && at > 0);
    return Boolean(activeAt && timestamps.length && Math.min(...timestamps) < activeAt + IDLE_MS);
  }
}
