# Automatic notifications

On Windows, Automatic uses keyboard/mouse idle time across apps in the signed-in
session running the listener. A single hidden helper checks Windows' last-input
timestamp and session lock state every five seconds. Locking does not bypass the
30-minute delay, and continued input at the lock screen cannot extend it.

After 30 minutes without input, new desktop completions can notify you. Work
completed before that boundary remains in Updates without being pushed later.
This also applies when a result is discovered late or was held before an update.
The original activity and completion timestamps survive rescans and restarts;
reading the same state cannot make it new.
If the original completion time cannot be established, Automatic keeps that
result inbox-only; first observation is not treated as completion time.

Questions, approvals and failures still awaiting action can notify you after the
idle delay. Their original 30-minute freshness cutoff remains: older entries are
inbox-only. Answering, reviewing and delivery remain separate facts. Explicit
Details, scheduled reminders, direct Telegram replies, Always send and Pause keep
their existing purposes.

If the Windows helper is unavailable or its sample is more than 15 seconds old,
verified Codex Desktop submissions provide the fallback. macOS and Linux use that
same message-based presence signal. Automation, agent and unknown prompts do not
reset the fallback clock. Health identifies `presenceSource` as `windows`,
`codex` or `codex-fallback`; Windows samples also report the current lock flag.

The helper stores no keystrokes, window titles or application names. Its bounded
output contains only `observedAt`, `lastInputAt`, `lastUnlockedInputAt` and `locked`. The listener owns
and stops it; it also exits when its pinned parent process exits. No extra
scheduled task or elevated permission is required.

Before an Automatic desktop alert sends, delivery waits at most six seconds for
a new Windows sample, including after preparing images. A timeout discards the cached sample and uses
the documented fallback. Repeated polls of one input tick retain one timestamp;
session-query latency cannot move the activity clock forward.
Confirmed new input also stops any remaining text chunks or image uploads in an
Automatic desktop alert. An API request already in progress cannot be withdrawn.

An eligible Automatic digest also awaits a post-cleanup sample. Presence is an
idle/lock inference sampled every five seconds, not a history of every lock
transition. Input first observed in an unlocked session can count as a return;
ticks actually observed while locked are not later promoted to unlocked input.

Hourly digests keep their established send window across Automatic and Always
send. The originating entry may establish that one-shot deadline without joining
the message body; every body entry still needs a fresh source observation and
the selected mode's age/activity eligibility. Reviewed, muted and already-used
windows cannot release another early batch. A stale original source can therefore
release fresh updates at the established hour without sending its own content.

Windows reports input for the caller's session, rather than all signed-in users.
See Microsoft's [GetLastInputInfo documentation](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastinputinfo)
and [session lock-state definitions](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ns-wtsapi32-wtsinfoex_level1_w).

## Verification

The focused activity, sampler, native input-clock, notification-control and desktop-monitor suites pass 248 checks.
New failing regressions first reproduced missing Windows-wide presence and queued
active completions. Checks cover the exact idle boundary, fresh work, pending
questions, late discovery, recovered held/digest entries, image preparation,
locked restart, invalid/stale samples, direct replies, explicit Details and
existing notification controls. Timing tests use a controlled clock; they are
not a 30-minute real-time absence test.
