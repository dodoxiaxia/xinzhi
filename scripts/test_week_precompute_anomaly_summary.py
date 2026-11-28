"""Unit tests for the read-only weekly anomaly summary script."""

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import week_anomaly_summary as was
import week_precompute as wp
import week_precompute_budget as wpb


def _board_item(idx, *, translate=True, study=True, quicklook=True, title=True):
    pid = f'doi:10.9999/fixture-{idx}'
    sh = format(idx, '064x')
    missing = [
        task for task, ok in (('translate', translate), ('study', study), ('quicklook', quicklook)) if not ok
    ]
    present_count = 3 - len(missing)
    return {
        'id': f'p{idx}',
        'paperID': pid,
        'doi': f'10.9999/fixture-{idx}',
        'pmid': str(10000 + idx),
        'rank': idx,
        'category': '心血管',
        'date': '2026-11-26',
        'title': f'Fixture Clinical Study {idx}',
        'sourceHash': sh,
        'abstract': 'Randomized trial abstract.',
        'abstractSource': 'Europe PMC',
        'abstractSourceUrl': 'https://europepmc.org',
        'titleZh': f'夹具研究 {idx}' if title else '',
        'translation': {'title_zh': f'夹具研究 {idx}', 'abstract_zh': '译文'} if translate else None,
        'study': {'papers': [{'status': 'available'}]} if study else None,
        'quicklook': {'one_line': '要点'} if quicklook else None,
        'precomputeStatus': 'ready' if present_count == 3 else ('partial' if present_count else 'pending'),
        'missingTasks': missing,
        'allowAutomaticGeneration': False,
    }


def _board(items):
    return {
        'schemaVersion': 1,
        'generatedAt': '2026-11-28T17:08:00+00:00',
        'window': {'start': '2026-11-22', 'end': '2026-11-28', 'days': 7, 'timezone': 'Asia/Shanghai'},
        'items': items,
        'coverage': {
            'title': sum(bool(i['titleZh']) for i in items),
            'translate': sum(bool(i['translation']) for i in items),
            'study': sum(bool(i['study']) for i in items),
            'quicklook': sum(bool(i['quicklook']) for i in items),
        },
        'run': {'mode': 'offline', 'paidRequests': 0, 'reservedModelAttempts': 0, 'blocker': None},
    }


def _last_refresh(*, day='2026-11-28', fast=False, step_code=0, step_outcome=None,
                  dr_completed=2, dr_target=2, dr_state='complete'):
    steps = [{'script': 'scripts/apply_public_library.py', 'exitCode': 0, 'optional': False}]
    if step_code is not None or not fast:
        steps.append({
            'script': 'scripts/week_precompute.py --run --provider configured',
            'exitCode': step_code,
            'optional': True,
            'outcome': step_outcome,
        })
    steps.append({'script': 'scripts/week_precompute.py', 'exitCode': 0, 'optional': False})
    return {
        'startedAt': f'{day}T04:47:00+00:00',
        'finishedAt': f'{day}T05:10:00+00:00',
        'fast': fast,
        'status': 'success',
        'steps': steps,
        'weeklyContent': {
            'generationStep': {
                'outcome': step_outcome or ('not_requested_fast' if fast and step_code is None else ('failed' if step_code else 'returned_without_generation_guarantee')),
                'exitCode': step_code,
            },
        },
        'deepReadings': {
            'day': day,
            'target': dr_target,
            'completed': dr_completed,
            'state': dr_state,
            'reason': '',
        },
    }


def _deep_readings(items, *, day='2026-11-28', target=2, state='complete', reason=''):
    completed = sum(1 for i in items if i.get('publishedOn') == day)
    return {
        'schemaVersion': 1,
        'generatorVersion': 3,
        'items': items,
        'status': {
            'day': day,
            'target': target,
            'completed': completed,
            'state': state,
            'reason': reason,
        },
    }


def _write_fixture(root, *, last_refresh=None, weekly_board=None, week_ledger=None,
                   deep_readings=None, deep_ledger=None):
    (root / 'docs').mkdir(parents=True, exist_ok=True)
    (root / 'data').mkdir(parents=True, exist_ok=True)
    if last_refresh is not None:
        (root / 'docs/last-refresh.json').write_text(json.dumps(last_refresh), encoding='utf-8')
    if weekly_board is not None:
        (root / 'data/weekly-board.json').write_text(json.dumps(weekly_board), encoding='utf-8')
    if week_ledger is not None:
        (root / 'data/week-precompute-ledger.json').write_text(json.dumps(week_ledger), encoding='utf-8')
    if deep_readings is not None:
        (root / 'data/deep-readings.json').write_text(json.dumps(deep_readings), encoding='utf-8')
    if deep_ledger is not None:
        (root / 'data/deep-reading-ledger.json').write_text(json.dumps(deep_ledger), encoding='utf-8')


class AnomalySummaryTests(unittest.TestCase):
    def test_zero_coverage_with_paused_tasks_and_exit_code(self):
        items = [_board_item(i, translate=False, study=False, quicklook=False) for i in range(1, 5)]
        ledger = {
            'schemaVersion': 1,
            'pausedTasks': {t: 'model_output_invalid' for t in wp.TASKS},
            'days': {
                '2026-11-27': {
                    'reservedAttempts': 2,
                    'reservedOutputTokens': 11600,
                    'pausedTasks': {t: 'model_output_invalid' for t in wp.TASKS},
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'validated', 'reservedAttempts': 1,
                         'reservedOutputTokens': 5800},
                        {'paperID': items[1]['paperID'], 'sourceHash': items[1]['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'failed_or_uncertain',
                         'failureCode': 'model_output_invalid', 'requestId': 'req-sensitive-uuid-001',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        dr = _deep_readings(
            [{'pmcid': f'PMC90{i}', 'publishedOn': '2026-11-28'} for i in range(1, 3)],
            day='2026-11-28', target=2,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=1, step_outcome='failed'),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['alertLevel'], 'alert')
        self.assertIn('weekly_coverage_zero', out['triggeredRules'])
        self.assertIn('generation_paused', out['triggeredRules'])
        self.assertIn('week_precompute_step_failed', out['triggeredRules'])
        self.assertEqual(out['weeklySelected'], len(items))
        self.assertEqual(out['coverage'], {'title': len(items), 'translate': 0, 'study': 0, 'quicklook': 0})
        self.assertEqual(out['pendingFraction'], 1.0)
        self.assertEqual(out['weekPrecomputeExitCode'], 1)
        for task in wp.TASKS:
            self.assertEqual(out['blockersByTask'][task]['category'], 'paused')
            self.assertEqual(out['blockersByTask'][task]['reasons'], ['model_output_invalid'])
        self.assertIn('告警：', out['summary'])

    def test_full_coverage_returns_ok(self):
        items = [_board_item(i) for i in range(1, 4)]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 3,
                    'reservedOutputTokens': 17400,
                    'requests': [
                        {'paperID': it['paperID'], 'sourceHash': it['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'validated', 'reservedAttempts': 1,
                         'reservedOutputTokens': 5800}
                        for it in items
                    ],
                },
            },
        }
        dr = _deep_readings(
            [{'pmcid': f'PMC80{i}', 'publishedOn': '2026-11-28'} for i in range(1, 3)],
            day='2026-11-28', target=2,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=2, dr_target=2),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': [
                    {'identity': '10.9999/dr1', 'state': 'validated'},
                    {'identity': '10.9999/dr2', 'state': 'validated'},
                ]}},
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['alertLevel'], 'ok')
        self.assertEqual(out['triggeredRules'], [])
        self.assertEqual(out['weeklySelected'], len(items))
        self.assertEqual(out['fullyPreparedPapers'], len(items))
        self.assertEqual(out['pendingFraction'], 0.0)
        self.assertEqual(out['validation']['validated'], len(items))
        self.assertEqual(out['validation']['rejected'], 0)
        self.assertEqual(out['validation']['failureRate'], 0.0)
        for task in wp.TASKS:
            self.assertFalse(out['blockersByTask'][task]['blocked'])
        self.assertTrue(out['summary'].startswith('正常：'))

    def test_budget_exhaustion_is_reported(self):
        items = [_board_item(1, translate=False, study=False, quicklook=False)]
        attempt_cap = 2
        token_cap = 2 * wpb.MAX_CONFIGURED_OUTPUT_TOKENS
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': attempt_cap,
                    'reservedOutputTokens': token_cap,
                    'requests': [
                        {'paperID': 'doi:10.9999/other-1', 'sourceHash': 'b' * 64,
                         'tasks': list(wp.TASKS), 'status': 'validated', 'reservedAttempts': 1,
                         'reservedOutputTokens': wpb.MAX_CONFIGURED_OUTPUT_TOKENS},
                        {'paperID': 'doi:10.9999/other-2', 'sourceHash': 'c' * 64,
                         'tasks': list(wp.TASKS), 'status': 'validated', 'reservedAttempts': 1,
                         'reservedOutputTokens': wpb.MAX_CONFIGURED_OUTPUT_TOKENS},
                    ],
                },
            },
        }
        dr = _deep_readings(
            [{'pmcid': 'PMC701', 'publishedOn': '2026-11-28'}],
            day='2026-11-28', target=1,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=1, step_outcome='failed', dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root, attempt_limit=attempt_cap, output_limit=token_cap)

        self.assertEqual(out['alertLevel'], 'alert')
        self.assertIn('generation_budget_exhausted', out['triggeredRules'])
        self.assertTrue(out['budget']['exhausted'])
        self.assertTrue(out['budget']['attemptExhausted'])
        self.assertTrue(out['budget']['tokenExhausted'])
        self.assertEqual(out['blockersByTask']['translate']['category'], 'budget')
        self.assertIn('existing_daily_attempt_budget_exhausted', out['blockersByTask']['translate']['reasons'])

    def test_abandoned_requests_are_not_treated_as_failures_or_blockers(self):
        items = [_board_item(1)]
        abandoned_pid = 'doi:10.9999/abandoned-oct24'
        abandoned_hash = 'd' * 64
        ledger = {
            'schemaVersion': 1,
            'resolvedPauses': [{'day': '2026-10-24', 'to': 'abandoned'}],
            'days': {
                '2026-10-24': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': abandoned_pid, 'sourceHash': abandoned_hash,
                         'tasks': list(wp.TASKS), 'status': 'abandoned',
                         'failureCode': 'checkpoint_transport_uncertain',
                         'taskFailures': {'study': 'ignored_after_abandon'},
                         'requestId': 'req-abandoned-secret-id',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'validated',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        dr = _deep_readings(
            [{'pmcid': 'PMC601', 'publishedOn': '2026-11-28'}],
            day='2026-11-28', target=1,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['alertLevel'], 'ok')
        self.assertEqual(out['validation']['abandoned'], 1)
        self.assertEqual(out['validation']['rejected'], 0)
        self.assertEqual(out['validation']['failedOrUncertain'], 0)
        self.assertEqual(out['validation']['taskFailures'], 0)
        self.assertEqual(out['validation']['failureRate'], 0.0)
        self.assertEqual(out['generationBlocker']['uncertainPriorAttempts'], 0)
        self.assertNotIn('generation_paused', out['triggeredRules'])

    def test_deep_readings_inventory_separated_from_zero_today_complete(self):
        items = [_board_item(1)]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'validated',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        prior_readings = [
            {'pmcid': 'PMC501', 'publishedOn': '2026-11-20'},
            {'pmcid': 'PMC502', 'publishedOn': '2026-11-21'},
            {'pmcid': 'PMC502', 'publishedOn': '2026-11-21'},  # duplicate PMCID must dedupe
        ]
        dr = _deep_readings(
            prior_readings, day='2026-11-28', target=12,
            state='complete', reason='validation_or_fulltext_shortfall',
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=0, dr_target=12, dr_state='complete'),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['deepReadings']['state'], 'complete')
        self.assertEqual(out['deepReadings']['todayAdded'], 0)
        self.assertEqual(out['deepReadings']['completed'], 0)
        self.assertEqual(out['deepReadings']['totalOpenable'], 2)
        self.assertTrue(out['deepReadings']['completeWithZeroToday'])
        self.assertIn('deep_readings_today_below_target', out['triggeredRules'])
        self.assertIn('存量可打开 2 篇', out['summary'])
        self.assertIn('当日新增 0/12 篇', out['summary'])

    def test_validation_failure_rate_calculation(self):
        items = [_board_item(1)]
        requests = [
            {'paperID': 'doi:10.9999/v1', 'sourceHash': 'e' * 64, 'tasks': list(wp.TASKS),
             'status': 'validated', 'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/v2', 'sourceHash': 'f' * 64, 'tasks': list(wp.TASKS),
             'status': 'validated', 'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/r1', 'sourceHash': '1' * 64, 'tasks': list(wp.TASKS),
             'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'study': 'numbers_not_in_source:99', 'quicklook': 'quote_not_in_abstract'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/r2', 'sourceHash': '2' * 64, 'tasks': list(wp.TASKS),
             'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'translate': 'numbers_changed'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
        ]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': len(requests),
                    'reservedOutputTokens': len(requests) * 5800,
                    'requests': requests,
                },
            },
        }
        dr = _deep_readings(
            [{'pmcid': 'PMC401', 'publishedOn': '2026-11-28'}],
            day='2026-11-28', target=1,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root, validation_fail_threshold=0.25)

        val = out['validation']
        self.assertEqual(val['validated'], 2)
        self.assertEqual(val['rejected'], 2)
        self.assertEqual(val['taskFailures'], 3)
        self.assertAlmostEqual(val['failureRate'], 0.5)
        self.assertEqual(val['taskFailuresByTask'], {'quicklook': 1, 'study': 1, 'translate': 1})
        self.assertIn('validation_failure_rate_high', out['triggeredRules'])
        self.assertEqual(out['alertLevel'], 'warn')

    def test_missing_and_corrupt_files_degrade_gracefully(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'docs').mkdir(parents=True)
            (root / 'data').mkdir(parents=True)
            (root / 'docs/last-refresh.json').write_text('{corrupt-json', encoding='utf-8')
            (root / 'data/week-precompute-ledger.json').write_text('[]', encoding='utf-8')
            out = was.build_summary(root=root)

        self.assertEqual(out['alertLevel'], 'alert')
        self.assertIn('input_degraded', out['triggeredRules'])
        self.assertEqual(out['inputs']['lastRefresh'], 'invalid_json')
        self.assertEqual(out['inputs']['weeklyBoard'], 'missing')
        self.assertEqual(out['inputs']['weekLedger'], 'invalid_format')
        self.assertEqual(out['inputs']['deepReadings'], 'missing')
        self.assertEqual(out['weeklySelected'], 0)
        self.assertIsNone(out['pendingFraction'])

    def test_public_readings_bundle_fallback_and_cli_out(self):
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        pub_payload = {
            'schemaVersion': 1,
            'status': {'day': '2026-11-28', 'target': 1, 'completed': 1, 'state': 'complete', 'reason': ''},
            'items': [{'pmcid': 'PMC301', 'publishedOn': '2026-11-28'}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            assets = root / 'public/assets'
            assets.mkdir(parents=True)
            (assets / 'data-readings.abc123def456.js').write_text(
                'window.XINZHI_PART&&window.XINZHI_PART("readings",' + json.dumps(pub_payload) + ');',
                encoding='utf-8',
            )
            out_path = root / 'out/summary.json'
            exit_code = was.main(['--root', str(root), '--out', str(out_path)])
            self.assertEqual(exit_code, 0)
            written = json.loads(out_path.read_text(encoding='utf-8'))

        self.assertEqual(written['inputs']['deepReadings'], 'fallback_public')
        self.assertEqual(written['deepReadings']['totalOpenable'], 1)
        self.assertEqual(written['deepReadings']['todayAdded'], 1)
        self.assertEqual(written['alertLevel'], 'ok')

    def test_output_never_leaks_request_id_or_paper_id_or_hex32(self):
        secret_req_id = 'secret-req-identifier-98765'
        secret_paper_id = 'doi:10.9999/sensitive-paper-id-42'
        item = _board_item(1, translate=False, study=False, quicklook=False)
        item['paperID'] = secret_paper_id
        ledger = {
            'schemaVersion': 1,
            'pausedTasks': {'study': 'model_output_invalid'},
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 2,
                    'reservedOutputTokens': 11600,
                    'requests': [
                        {'paperID': secret_paper_id, 'sourceHash': item['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'rejected',
                         'checkVersion': wp.EVIDENCE_CHECK_VERSION,
                         'taskFailures': {'study': 'invalid_study_id'},
                         'requestId': secret_req_id,
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                        {'paperID': 'doi:10.9999/another-secret-paper', 'sourceHash': '9' * 64,
                         'tasks': list(wp.TASKS), 'status': 'abandoned',
                         'requestId': 'another-req-id-xyz',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=1, step_outcome='failed'),
                weekly_board=_board([item]),
                week_ledger=ledger,
                deep_readings=_deep_readings([{'pmcid': 'PMC111', 'publishedOn': '2026-11-28'}], day='2026-11-28', target=1),
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': [{'identity': secret_paper_id, 'state': 'invalid'}]}},
            )
            serialized = json.dumps(was.build_summary(root=root), ensure_ascii=False)

        self.assertNotIn(secret_req_id, serialized)
        self.assertNotIn(secret_paper_id, serialized)
        self.assertNotIn('another-secret-paper', serialized)
        self.assertNotIn('another-req-id-xyz', serialized)
        self.assertNotIn(item['sourceHash'], serialized)
        self.assertIsNone(re.search(r'\b[0-9a-fA-F]{32}\b', serialized))


if __name__ == '__main__':
    unittest.main()
