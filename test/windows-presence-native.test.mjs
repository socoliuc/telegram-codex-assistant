import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

test('real Windows helper clock retains tick timestamps, excludes locked input and rejects interrupted captures',
  { skip: process.platform !== 'win32' }, () => {
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = fileURLToPath(new URL('./windows-presence-clock.ps1', import.meta.url));
    const output = execFileSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.equal(JSON.parse(output.trim()).nativeClockRegressionPassed, true);
  });
