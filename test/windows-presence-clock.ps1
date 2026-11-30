$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows-presence.ps1') -Once | Out-Null
if (-not ([System.Management.Automation.PSTypeName]'TelegramWindowsPresence+InputClock').Type) {
    throw 'The native input clock must expose the real state transition logic for this regression.'
}
$taskClock = New-Object 'TelegramWindowsPresence+InputClock'
$taskFirst = $taskClock.Observe(100, 100, 2000000, $false)
$taskDelayed = $taskClock.Observe(100, 500, 2500000, $false)
if ($taskFirst.lastInputAt -ne $taskDelayed.lastInputAt) { throw 'Polling or query latency renewed one input tick.' }
$taskLocked = $taskClock.Observe(200, 200, 2501000, $true)
$taskUnlockedSame = $taskClock.Observe(200, 300, 2501100, $false)
if ($taskLocked.lastUnlockedInputAt -ne $taskFirst.lastUnlockedInputAt -or
    $taskUnlockedSame.lastUnlockedInputAt -ne $taskFirst.lastUnlockedInputAt) { throw 'A locked tick was reclassified as unlocked activity.' }
$taskNewInput = $taskClock.Observe(400, 400, 2502000, $false)
if ($taskNewInput.lastUnlockedInputAt -ne 2502000) { throw 'New unlocked input did not advance the clock.' }
$taskFreshClock = New-Object 'TelegramWindowsPresence+InputClock'
$taskUnknownLocked = $taskFreshClock.Observe(100, 100, 2000000, $true)
$taskUnknownUnlocked = $taskFreshClock.Observe(100, 200, 2000100, $false)
if ($null -ne $taskUnknownLocked.lastUnlockedInputAt -or $null -ne $taskUnknownUnlocked.lastUnlockedInputAt) { throw 'No unlocked input was verified.' }
$taskCaptureClock = New-Object 'TelegramWindowsPresence+InputClock'
foreach ($taskFinishedAt in @(2005000, 1999999)) {
    $taskRejected = $false
    try { $null = $taskCaptureClock.ObserveCapture(100, 1000, 2000000, $taskFinishedAt, $false) }
    catch { $taskRejected = $_.Exception.InnerException -is [System.InvalidOperationException] }
    if (-not $taskRejected) { throw 'An interrupted or reversed capture was not rejected before caching its input tick.' }
}
$taskValidCapture = $taskCaptureClock.ObserveCapture(100, 1000, 2005000, 2005001, $false)
if ($taskValidCapture.lastInputAt -ne 2004100) { throw 'Rejected capture poisoned the next valid input timestamp.' }
$taskRejectedLockedClock = New-Object 'TelegramWindowsPresence+InputClock'
try { $null = $taskRejectedLockedClock.ObserveCapture(200, 200, 3000000, 3005000, $true) } catch {}
$taskAfterRejectedLock = $taskRejectedLockedClock.ObserveCapture(200, 300, 3005100, 3005101, $false)
if ($null -ne $taskAfterRejectedLock.lastUnlockedInputAt) { throw 'A rejected capture lost its known locked-tick observation.' }
$taskAfterRealInput = $taskRejectedLockedClock.ObserveCapture(400, 400, 3005200, 3005201, $false)
if ($taskAfterRealInput.lastUnlockedInputAt -ne 3005200) { throw 'Fresh input did not recover after the rejected locked capture.' }
$taskFailedQueryClock = New-Object 'TelegramWindowsPresence+InputClock'
$taskFailedQueryClock.RememberLockedTick(200, 200)
$taskAfterQueryFailure = $taskFailedQueryClock.ObserveCapture(200, 300, 4000100, 4000101, $false)
if ($null -ne $taskAfterQueryFailure.lastUnlockedInputAt) { throw 'A final session-query failure lost already known locked input.' }
$taskPairedClock = New-Object 'TelegramWindowsPresence+InputClock'
$taskPairedCapture = $taskPairedClock.ObserveCapture(1000, 1500, 5000500, 5000501, $false, 5000000)
if ($taskPairedCapture.lastInputAt -ne 5000000) { throw 'The tick age was not dated with its paired UTC reading.' }
$taskOutOfOrder = New-Object 'TelegramWindowsPresence+InputClock'
$null = $taskOutOfOrder.Observe(200, 250, 6000000, $true)
$null = $taskOutOfOrder.Observe(100, 300, 6000050, $false)
$taskReturnedTick = $taskOutOfOrder.Observe(200, 400, 6000100, $false)
if ($null -ne $taskReturnedTick.lastUnlockedInputAt) { throw 'A backward input tick erased known lock provenance.' }
$taskWrappedClock = New-Object 'TelegramWindowsPresence+InputClock'
$null = $taskWrappedClock.Observe([uint32]4294967280, [uint32]4294967288, 7000000, $true)
$taskWrappedInput = $taskWrappedClock.Observe(5, 10, 7000018, $false)
if ($taskWrappedInput.lastUnlockedInputAt -ne 7000013) { throw 'A genuine tick wrap was mistaken for older input.' }
$taskLongIdleClock = New-Object 'TelegramWindowsPresence+InputClock'
$null = $taskLongIdleClock.Observe(100, 100, 8000000, $true)
$taskLongGapTick = [uint32](100 + 25 * 86400000L)
$taskLongGapInput = $taskLongIdleClock.Observe($taskLongGapTick, $taskLongGapTick, (8000000L + 25 * 86400000L), $false)
if ($taskLongGapInput.lastUnlockedInputAt -ne (8000000L + 25 * 86400000L)) { throw 'An unambiguous long idle was mistaken for a backward input tick.' }
'{"nativeClockRegressionPassed":true}'
