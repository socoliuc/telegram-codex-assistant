import ctypes
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
SOURCE = Path(__file__).absolute().parent.parent / 'scripts' / 'launch-silent.pyw'


class SilentLauncherTests(unittest.TestCase):
    def load(self):
        self.assertTrue(SOURCE.is_file(), 'Console-free launcher must exist')
        loader = importlib.machinery.SourceFileLoader('telegram_silent_fixture', str(SOURCE))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module

    def test_process_flags_and_exit_status(self):
        module = self.load()
        with patch.object(module.subprocess, 'run') as run:
            run.return_value.returncode = 7
            self.assertEqual(module.launch('watcher'), 7)
            args, options = run.call_args
            self.assertIn('watch-codex.ps1', args[0][-1])
            self.assertEqual(options['creationflags'], subprocess.CREATE_NO_WINDOW)
            self.assertFalse(options.get('shell', False))
            self.assertEqual(options['stdin'], subprocess.DEVNULL)
            self.assertEqual(options['stdout'], subprocess.DEVNULL)

    def test_concurrent_listener_does_not_launch_or_truncate_logs(self):
        with tempfile.TemporaryDirectory(prefix='tg-launch-race-') as temp:
            root = Path(temp)
            for name in ['scripts', 'src', '.local']:
                (root / name).mkdir()
            launcher = root / 'scripts' / 'launch-silent.pyw'
            launcher.write_bytes(SOURCE.read_bytes())
            (root / '.local' / 'config.json').write_text(json.dumps({'nodeBin': sys.executable}))
            (root / 'src' / 'main.mjs').write_text(
                'from pathlib import Path\nimport time\n'
                'print("listener ready", flush=True)\n'
                'with open("starts", "a") as log: log.write("x")\n'
                'for _ in range(200):\n'
                '    if Path("finish").exists(): break\n'
                '    time.sleep(0.05)\n')
            command = [sys.executable, str(launcher), 'listener']
            with subprocess.Popen(command, creationflags=subprocess.CREATE_NO_WINDOW) as first:
                try:
                    for _ in range(100):
                        if (root / 'starts').exists():
                            break
                        time.sleep(0.05)
                    self.assertTrue((root / 'starts').exists())
                    subprocess.run(command, creationflags=subprocess.CREATE_NO_WINDOW, check=True, timeout=4)
                    self.assertEqual((root / 'starts').read_text(), 'x')
                    self.assertEqual((root / '.local' / 'stdout.log').read_text().strip(), 'listener ready')
                finally:
                    (root / 'finish').touch()
                self.assertEqual(first.wait(timeout=5), 0)
            subprocess.run(command, creationflags=subprocess.CREATE_NO_WINDOW, check=True, timeout=4)
            self.assertEqual((root / 'starts').read_text(), 'xx')

    def test_real_gui_parent_and_console_child_have_no_console(self):
        self.load()
        pythonw = Path(sys.executable).with_name('pythonw.exe')
        self.assertTrue(pythonw.is_file())
        with tempfile.TemporaryDirectory(prefix='tg-silent-') as temp:
            root = Path(temp)
            (root / 'scripts').mkdir()
            (root / '.local').mkdir()
            (root / 'src').mkdir()
            (root / 'scripts' / 'launch-silent.pyw').write_bytes(SOURCE.read_bytes())
            marker = root / 'watcher-proof.json'
            probe = "$s='using System;using System.Runtime.InteropServices;public class NoConsoleProbe{[DllImport(\"kernel32.dll\")]public static extern IntPtr GetConsoleWindow();}';Add-Type $s;[pscustomobject]@{console=[NoConsoleProbe]::GetConsoleWindow().ToInt64();pid=$PID}|ConvertTo-Json|Set-Content -LiteralPath '" + str(marker).replace("'", "''") + "';exit 7"
            (root / 'scripts' / 'watch-codex.ps1').write_text(probe, encoding='utf-8')
            result = subprocess.run([str(pythonw), str(root / 'scripts' / 'launch-silent.pyw'), 'watcher'], creationflags=subprocess.CREATE_NO_WINDOW, timeout=20)
            self.assertEqual(result.returncode, 7)
            self.assertEqual(json.loads(marker.read_text(encoding='utf-8-sig'))['console'], 0)
            listener = root / 'listener-proof.json'
            (root / '.local' / 'config.json').write_text(json.dumps({'nodeBin': sys.executable}), encoding='utf-8')
            (root / 'src' / 'main.mjs').write_text('import ctypes,json,pathlib\npathlib.Path(' + repr(str(listener)) + ').write_text(json.dumps({"console":ctypes.windll.kernel32.GetConsoleWindow()}))\nprint("synthetic output")\nraise SystemExit(9)\n', encoding='utf-8')
            result = subprocess.run([str(pythonw), str(root / 'scripts' / 'launch-silent.pyw'), 'listener'], creationflags=subprocess.CREATE_NO_WINDOW, timeout=20)
            self.assertEqual(result.returncode, 9)
            self.assertEqual(json.loads(listener.read_text())['console'], 0)
            self.assertEqual((root / '.local' / 'stdout.log').read_text().strip(), 'synthetic output')


if __name__ == '__main__':
    unittest.main()
