"""Unit tests running Node VM verification for deferred part arrival-order races."""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DeferredRaceVmTests(unittest.TestCase):
    def test_deferred_race_vm_assertions(self):
        script = ROOT / 'scripts/test_deferred_race_vm.cjs'
        result = subprocess.run(
            ['node', str(script)],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn('assertions passed', result.stdout)


if __name__ == '__main__':
    unittest.main()
