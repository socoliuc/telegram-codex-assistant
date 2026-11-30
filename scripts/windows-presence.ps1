param([int]$ParentPid = 0, [long]$ParentCreatedBefore = 0, [switch]$Once)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $env:PSModulePath = Join-Path $PSHOME 'Modules'
    # Reject a reused PID before pinning the actual listener's process handle.
    if (-not $Once) {
        if ($ParentPid -le 0 -or $ParentCreatedBefore -le 0) { exit 0 }
        $taskParent = [Diagnostics.Process]::GetProcessById($ParentPid)
        $null = $taskParent.Handle
        if ([DateTimeOffset]::new($taskParent.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() -gt $ParentCreatedBefore) { exit 0 }
    }
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class TelegramWindowsPresence {
    [StructLayout(LayoutKind.Sequential)]
    private struct LastInput { public uint Size; public uint Tick; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SessionInfo {
        public uint SessionId;
        public int State;
        public int Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 33)] public string Station;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string User;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 18)] public string Domain;
        public long Logon, Connect, Disconnect, LastInput, Current;
        public uint IncomingBytes, OutgoingBytes, IncomingFrames, OutgoingFrames, IncomingCompressed, OutgoingCompressed;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct SessionInfoEx { public uint Level; public SessionInfo Data; }
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInput input);
    [DllImport("kernel32.dll")] private static extern uint GetTickCount();
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)]
    private static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int info, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr buffer);
    public sealed class Sample { public long observedAt; public long lastInputAt; public long? lastUnlockedInputAt; public bool locked; }
    public sealed class InputClock {
        private bool hasInput, hasTimestamp, tickWasLocked;
        private uint previousTick;
        private long previousInputAt;
        private long? lastUnlockedAt;
        private bool IsOlder(uint tick, uint currentTick) {
            return hasInput && unchecked(currentTick - tick) > unchecked(currentTick - previousTick);
        }
        public void RememberLockedTick(uint tick, uint currentTick) {
            if (IsOlder(tick, currentTick)) return;
            if (!hasInput || tick != previousTick) { hasInput = true; previousTick = tick; hasTimestamp = false; }
            tickWasLocked = true;
        }
        public Sample ObserveCapture(uint tick, uint currentTick, long observedAt, long finishedAt, bool locked) {
            return ObserveCapture(tick, currentTick, observedAt, finishedAt, locked, observedAt);
        }
        public Sample ObserveCapture(uint tick, uint currentTick, long observedAt, long finishedAt, bool locked, long startedAt) {
            // Reject a suspended/stalled capture before it can cache a tick
            // timestamp computed from wall time and uptime taken far apart.
            if (observedAt < startedAt || finishedAt < observedAt || finishedAt - startedAt > 1000) {
                if (locked) RememberLockedTick(tick, currentTick);
                throw new InvalidOperationException();
            }
            return Observe(tick, currentTick, observedAt, locked);
        }
        public Sample Observe(uint tick, uint currentTick, long observedAt, bool locked) {
            if (IsOlder(tick, currentTick)) tick = previousTick;
            if (!hasInput || tick != previousTick) {
                hasInput = true; previousTick = tick; tickWasLocked = locked;
                hasTimestamp = false;
            }
            if (!hasTimestamp) {
                previousInputAt = observedAt - unchecked(currentTick - tick);
                hasTimestamp = true;
            }
            // A tick seen while locked remains unverified after unlock until
            // a new unlocked input event is observed (including face unlock).
            if (!locked && !tickWasLocked && (!lastUnlockedAt.HasValue || previousInputAt > lastUnlockedAt.Value))
                lastUnlockedAt = previousInputAt;
            return new Sample { observedAt = observedAt, lastInputAt = previousInputAt,
                lastUnlockedInputAt = lastUnlockedAt, locked = locked };
        }
    }
    private static readonly InputClock Clock = new InputClock();
    private static bool SessionLocked() {
        IntPtr buffer = IntPtr.Zero;
        int bytes;
        try {
            int session = Process.GetCurrentProcess().SessionId;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, session, 25, out buffer, out bytes) ||
                bytes < Marshal.SizeOf(typeof(SessionInfoEx))) throw new InvalidOperationException();
            var info = (SessionInfoEx)Marshal.PtrToStructure(buffer, typeof(SessionInfoEx));
            if (info.Level != 1 || info.Data.SessionId != session || (info.Data.Flags != 0 && info.Data.Flags != 1))
                throw new InvalidOperationException();
            return info.Data.Flags == 0 || info.Data.State != 0;
        } finally { if (buffer != IntPtr.Zero) WTSFreeMemory(buffer); }
    }
    public static Sample Read() {
        bool initiallyLocked = SessionLocked();
        long startedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
        if (!GetLastInputInfo(ref input)) throw new InvalidOperationException();
        uint currentTick = GetTickCount();
        long observedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        // Keep known lock provenance even if the final WTS query fails.
        if (initiallyLocked) Clock.RememberLockedTick(input.Tick, currentTick);
        bool finallyLocked = SessionLocked();
        // A lock transition across input capture makes that input unverified.
        return Clock.ObserveCapture(input.Tick, currentTick, observedAt, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), initiallyLocked || finallyLocked, startedAt);
    }
}
'@ | Out-Null
    do {
        if (-not $Once -and $taskParent.HasExited) { break }
        try { [TelegramWindowsPresence]::Read() | ConvertTo-Json -Compress }
        catch { '{"available":false}' }
        if ($Once) { break }
        Start-Sleep -Seconds 5
    } while (-not $taskParent.HasExited)
} catch { '{"available":false}' }
finally { if ($taskParent) { $taskParent.Dispose() } }
