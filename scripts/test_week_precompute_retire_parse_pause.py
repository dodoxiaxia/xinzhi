#!/usr/bin/env python3
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import retire_week_precompute_parse_pause as retire


def ledger_fixture():
    row = {
        'at': retire.AT, 'failureCode': retire.FAILURE, 'maxOutputTokens': 5800,
        'paperID': retire.PAPER_ID, 'providerFinishReason': 'stop',
        'providerUsage': dict(retire.USAGE, completion_tokens_details={'reasoning_tokens': 1231},
                              prompt_tokens_details={'cached_tokens': 0}),
        'providerUsageKnown': True, 'requestId': retire.REQUEST_ID, 'reservedAttempts': 1,
        'reservedOutputTokens': 5800, 'sourceHash': retire.SOURCE_HASH,
        'status': 'failed_or_uncertain', 'tasks': list(retire.TASKS),
    }
    pause = {task: retire.FAILURE for task in retire.TASKS}
    return {
        'schemaVersion': 1,
        'pausedTasks': dict(pause),
        'days': {retire.DAY: {'pausedTasks': dict(pause), 'reservedAttempts': 4,
                              'reservedOutputTokens': 23200, 'requests': [row]}},
        'resolvedPauses': [],
    }


class RetireParsePauseTests(unittest.TestCase):
    def test_dry_run_does_not_mutate_and_apply_clears_only_this_pause(self):
        original = ledger_fixture()
        updated, report = retire.retire(original, '2026-12-31T00:00:00+00:00')
        self.assertEqual(original['days'][retire.DAY]['requests'][0]['status'], 'failed_or_uncertain')
        self.assertEqual(report['status'], 'retired')
        self.assertEqual(updated['days'][retire.DAY]['requests'][0]['status'], 'rejected')
        self.assertNotIn('pausedTasks', updated)
        self.assertNotIn('pausedTasks', updated['days'][retire.DAY])
        self.assertEqual(updated['days'][retire.DAY]['requests'][0]['providerUsage']['total_tokens'], 3023)
        self.assertIn('ledger.pausedTasks', report['pauseReleased'])
        self.assertIn('day.pausedTasks', report['pauseReleased'])

    def test_other_pause_is_left_untouched(self):
        ledger = ledger_fixture()
        ledger['pausedTasks']['study'] = 'provider_http_403'
        with self.assertRaises(retire.RetireRefusal) as raised:
            retire.retire(ledger, '2026-12-31T00:00:00+00:00')
        self.assertEqual(raised.exception.code, 'pause_not_this_failure')
        self.assertEqual(ledger['pausedTasks']['study'], 'provider_http_403')

    def test_cli_dry_run_and_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'ledger.json'
            path.write_text(json.dumps(ledger_fixture()))
            self.assertEqual(retire.main(['--ledger', str(path)]), 0)
            saved = json.loads(path.read_text())
            self.assertEqual(saved['days'][retire.DAY]['requests'][0]['status'], 'failed_or_uncertain')
            self.assertEqual(retire.main(['--ledger', str(path), '--apply']), 0)
            saved = json.loads(path.read_text())
            self.assertEqual(saved['days'][retire.DAY]['requests'][0]['status'], 'rejected')
            self.assertNotIn('pausedTasks', saved)


if __name__ == '__main__':
    unittest.main()
