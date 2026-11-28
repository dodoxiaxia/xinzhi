"""Unit tests for the read-only weekly anomaly summary script."""

import contextlib
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import daily_fulltext as df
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


def _board(items, *, blocker=None):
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
        'run': {'mode': 'offline', 'paidRequests': 0, 'reservedModelAttempts': 0, 'blocker': blocker},
    }


def _last_refresh(*, day='2026-11-28', fast=False, step_code=0, step_outcome=None,
                  dr_completed=2, dr_target=2, dr_state='complete', include_run_step=None):
    steps = [{'script': 'scripts/apply_public_library.py', 'exitCode': 0, 'optional': False}]
    add_run = (step_code is not None or not fast) if include_run_step is None else include_run_step
    if add_run:
        steps.append({
            'script': 'scripts/week_precompute.py --run --provider configured',
            'exitCode': step_code,
            'optional': True,
            'outcome': step_outcome,
        })
    steps.append({'script': 'scripts/week_precompute.py', 'exitCode': 0, 'optional': False})
    default_outcome = (
        'not_requested_fast'
        if fast and step_code is None
        else ('failed' if step_code else 'returned_without_generation_guarantee')
    )
    return {
        'startedAt': f'{day}T04:47:00+00:00',
        'finishedAt': f'{day}T05:10:00+00:00',
        'fast': fast,
        'status': 'success',
        'steps': steps,
        'weeklyContent': {
            'generationStep': {
                'outcome': step_outcome or default_outcome,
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


def _deep_reading_item(idx, *, published_on='2026-11-28', doi=None, include_source_paragraphs=True):
    quote = 'This randomized cardiovascular trial evaluated clinical outcomes in patients during follow up.'
    section_text = '本研究评估心血管随机临床试验的主要结局指标与临床适用边界。'
    sections = {
        key: {
            'text': section_text,
            'evidence': [{'paragraph': 'p1_1', 'section': 'Results', 'quote': quote}],
        }
        for key in df.SECTION_KEYS
    }
    doi_value = f'10.9999/dr-{idx}' if doi is None else doi
    item = {
        'title': f'Cardiovascular Randomized Clinical Trial {idx}',
        'journal': 'Circulation',
        'date': '2026-11-26',
        'doi': doi_value,
        'pmid': str(90000 + idx),
        'pmcid': f'PMC{idx}',
        'topic': '心血管',
        'publishedOn': published_on,
        'generatedAt': f'{published_on}T04:50:00+00:00',
        'retrievedAt': f'{published_on}T04:50:00+00:00',
        'sourceHash': format(1000 + idx, '064x'),
        'whySelected': '近30天 · 心血管 · 开放全文',
        'scope': 'public-fulltext-body',
        'humanReviewed': False,
        'titleZh': '心血管随机临床试验解读',
        'sections': sections,
    }
    if include_source_paragraphs:
        item['sourceParagraphs'] = [{'id': 'p1_1', 'section': 'Results', 'text': quote}]
    return item


def _deep_readings(items, *, day='2026-11-28', target=2, state='complete', reason='', error_codes=None):
    completed = sum(1 for i in items if i.get('publishedOn') == day)
    status = {
        'day': day,
        'target': target,
        'completed': completed,
        'state': state,
        'reason': reason,
    }
    if error_codes is not None:
        status['errorCodes'] = error_codes
    return {
        'schemaVersion': 1,
        'generatorVersion': 3,
        'items': items,
        'status': status,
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
            [_deep_reading_item(901), _deep_reading_item(902)],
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
            [_deep_reading_item(801), _deep_reading_item(802)],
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
        self.assertTrue(out['validation']['today']['hasSample'])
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
            [_deep_reading_item(701)],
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
            [_deep_reading_item(601)],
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
        self.assertEqual(out['validation']['today']['abandoned'], 0)
        self.assertEqual(out['validation']['cumulative']['abandoned'], 1)
        self.assertEqual(out['validation']['cumulative']['rejected'], 0)
        self.assertEqual(out['validation']['cumulative']['failedOrUncertain'], 0)
        self.assertEqual(out['validation']['cumulative']['taskFailures'], 0)
        self.assertEqual(out['validation']['today']['failureRate'], 0.0)
        self.assertEqual(out['validation']['cumulative']['failureRate'], 0.0)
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
            _deep_reading_item(501, published_on='2026-11-20'),
            _deep_reading_item(502, published_on='2026-11-21'),
            _deep_reading_item(502, published_on='2026-11-21', doi=''),  # duplicate PMCID must dedupe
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
        self.assertEqual(out['deepReadings']['validationMode'], 'public_readings')
        self.assertEqual(out['deepReadings']['todayAdded'], 0)
        self.assertEqual(out['deepReadings']['completed'], 0)
        self.assertEqual(out['deepReadings']['totalOpenable'], 2)
        self.assertEqual(out['deepReadings']['rawInventoryCount'], 3)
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
             'taskFailures': {'translate': 'numbers_missing_from_translation'},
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
            [_deep_reading_item(401)],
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

    def test_multiday_failure_rate_today_vs_cumulative_and_no_sample(self):
        # Codex blocker 1: high historical failure rate + no requests today must NOT trigger today alert.
        items = [_board_item(1)]
        prior_requests = [
            {'paperID': 'doi:10.9999/h1', 'sourceHash': 'a' * 64, 'tasks': list(wp.TASKS),
             'status': 'validated', 'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/h2', 'sourceHash': 'b' * 64, 'tasks': list(wp.TASKS),
             'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'study': 'invalid_study_id'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/h3', 'sourceHash': 'c' * 64, 'tasks': list(wp.TASKS),
             'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'quicklook': 'quote_not_in_abstract'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
        ]
        ledger_no_today = {
            'schemaVersion': 1,
            'days': {
                '2026-11-20': {
                    'reservedAttempts': len(prior_requests),
                    'reservedOutputTokens': len(prior_requests) * 5800,
                    'requests': prior_requests,
                },
                '2026-11-28': {
                    'reservedAttempts': 0,
                    'reservedOutputTokens': 0,
                    'requests': [],
                },
            },
        }
        dr = _deep_readings([_deep_reading_item(411)], day='2026-11-28', target=1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger_no_today,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_no_today = was.build_summary(root=root, validation_fail_threshold=0.25)

        today_v = out_no_today['validation']['today']
        cum_v = out_no_today['validation']['cumulative']
        self.assertFalse(today_v['hasSample'])
        self.assertEqual(today_v['sampleStatus'], 'no_sample')
        self.assertIsNone(today_v['failureRate'])
        self.assertEqual(cum_v['daysCount'], 2)
        self.assertEqual(cum_v['validated'], 1)
        self.assertEqual(cum_v['rejected'], 2)
        self.assertAlmostEqual(cum_v['failureRate'], 0.6667)
        self.assertNotIn('validation_failure_rate_high', out_no_today['triggeredRules'])
        self.assertEqual(out_no_today['alertLevel'], 'ok')
        self.assertIn('无样本', out_no_today['summary'])

        # Same history, plus report_day requests exceeding threshold -> triggers alert using today's rate.
        today_requests = [
            {'paperID': 'doi:10.9999/t1', 'sourceHash': 'd' * 64, 'tasks': list(wp.TASKS),
             'status': 'validated', 'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': 'doi:10.9999/t2', 'sourceHash': 'e' * 64, 'tasks': list(wp.TASKS),
             'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'study': 'invalid_study_id'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
        ]
        ledger_with_today = {
            'schemaVersion': 1,
            'days': {
                '2026-11-20': ledger_no_today['days']['2026-11-20'],
                '2026-11-28': {
                    'reservedAttempts': len(today_requests),
                    'reservedOutputTokens': len(today_requests) * 5800,
                    'requests': today_requests,
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger_with_today,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_with_today = was.build_summary(root=root, validation_fail_threshold=0.25)

        self.assertTrue(out_with_today['validation']['today']['hasSample'])
        self.assertEqual(out_with_today['validation']['today']['sampleStatus'], 'sampled')
        self.assertAlmostEqual(out_with_today['validation']['today']['failureRate'], 0.5)
        self.assertIn('validation_failure_rate_high', out_with_today['triggeredRules'])
        self.assertEqual(out_with_today['alertLevel'], 'warn')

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

    def test_nested_malformed_inputs_do_not_crash_and_report_input_degraded(self):
        # Codex blocker 2: {"days": []}, requests=1, item={}, missing publishedOn, bodyless reading.
        items = [_board_item(1)]
        valid_dr = _deep_readings([_deep_reading_item(421)], day='2026-11-28', target=1)
        valid_ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}

        cases = [
            (
                'days_as_list',
                {'week_ledger': {'days': []}, 'weekly_board': _board(items), 'deep_readings': valid_dr},
                'weekLedger',
                'invalid_format',
            ),
            (
                'requests_as_int',
                {
                    'week_ledger': {
                        'schemaVersion': 1,
                        'days': {'2026-11-28': {'reservedAttempts': 0, 'reservedOutputTokens': 0, 'requests': 1}},
                    },
                    'weekly_board': _board(items),
                    'deep_readings': valid_dr,
                },
                'weekLedger',
                'invalid_format',
            ),
            (
                'board_item_empty_dict',
                {'week_ledger': valid_ledger, 'weekly_board': {'schemaVersion': 1, 'items': [{}]}, 'deep_readings': valid_dr},
                'weeklyBoard',
                'invalid_format',
            ),
            (
                'deep_reading_empty_dict',
                {
                    'week_ledger': valid_ledger,
                    'weekly_board': _board(items),
                    'deep_readings': {'schemaVersion': 1, 'items': [{}], 'status': {'day': '2026-11-28', 'target': 1, 'state': 'complete'}},
                },
                'deepReadings',
                'invalid_format',
            ),
            (
                'deep_reading_missing_published_on',
                {
                    'week_ledger': valid_ledger,
                    'weekly_board': _board(items),
                    'deep_readings': {
                        'schemaVersion': 1,
                        'items': [{'pmcid': 'PMC991', 'title': 'Cardiovascular trial'}],
                        'status': {'day': '2026-11-28', 'target': 1, 'state': 'complete'},
                    },
                },
                'deepReadings',
                'invalid_format',
            ),
            (
                'deep_reading_published_on_without_body',
                {
                    'week_ledger': valid_ledger,
                    'weekly_board': _board(items),
                    'deep_readings': {
                        'schemaVersion': 1,
                        'items': [{'pmcid': 'PMC992', 'publishedOn': '2026-11-28'}],
                        'status': {'day': '2026-11-28', 'target': 1, 'completed': 1, 'state': 'complete', 'reason': ''},
                    },
                },
                'deepReadings',
                'invalid_format',
            ),
        ]

        for label, payload, input_key, expected_status in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                lr = _last_refresh(step_code=0, dr_completed=0, dr_target=1)
                if input_key == 'deepReadings':
                    lr.pop('deepReadings', None)
                _write_fixture(
                    root,
                    last_refresh=lr,
                    weekly_board=payload['weekly_board'],
                    week_ledger=payload['week_ledger'],
                    deep_readings=payload['deep_readings'],
                    deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
                )
                out = was.build_summary(root=root)
                self.assertEqual(out['inputs'][input_key], expected_status)
                self.assertEqual(out['alertLevel'], 'alert')
                self.assertIn('input_degraded', out['triggeredRules'])
                if input_key == 'deepReadings':
                    self.assertIsNone(out['deepReadings']['totalOpenable'])
                    self.assertIsNone(out['deepReadings']['todayAdded'])
                    self.assertNotIn('deep_readings_today_below_target', out['triggeredRules'])

    def test_initial_pending_deep_readings_not_flagged_as_failed(self):
        # Codex review: production initial pending state (daily_fulltext.empty_data()) must not trigger failure alert.
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=0, dr_target=12, dr_state='pending'),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=df.empty_data(),
                deep_ledger=df.empty_ledger(),
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['deepReadings']['state'], 'pending')
        self.assertEqual(out['deepReadings']['totalOpenable'], 0)
        self.assertNotIn('deep_readings_generation_failed', out['triggeredRules'])
        self.assertNotIn('deep_readings_today_below_target', out['triggeredRules'])
        self.assertEqual(out['alertLevel'], 'ok')
        self.assertIn('state=pending', out['summary'])

    def test_in_board_items_distinguish_rejected_abandoned_not_requested_and_unknown(self):
        # Codex blocker 3: use IN-BOARD items to distinguish rejected, abandoned, not_requested, unknown by (paperID, sourceHash, task).
        items = [
            _board_item(1, translate=False, study=False, quicklook=False),
            _board_item(2, translate=False, study=False, quicklook=False),
            _board_item(3, translate=False, study=False, quicklook=False),
        ]
        requests = [
            # Item 1: translate retriable rejected (1x), study abandoned; quicklook not requested
            {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
             'tasks': ['translate'], 'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'translate': 'numbers_missing_from_translation'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
             'tasks': ['study'], 'status': 'abandoned',
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            # Item 2: translate maxRejected (2x), study abandoned, quicklook validated in ledger yet missing on board (unknown)
            {'paperID': items[1]['paperID'], 'sourceHash': items[1]['sourceHash'],
             'tasks': ['translate'], 'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'translate': 'numbers_missing_from_translation'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': items[1]['paperID'], 'sourceHash': items[1]['sourceHash'],
             'tasks': ['translate'], 'status': 'rejected', 'checkVersion': wp.EVIDENCE_CHECK_VERSION,
             'taskFailures': {'translate': 'numbers_missing_from_translation'},
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': items[1]['paperID'], 'sourceHash': items[1]['sourceHash'],
             'tasks': ['study'], 'status': 'abandoned',
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            {'paperID': items[1]['paperID'], 'sourceHash': items[1]['sourceHash'],
             'tasks': ['quicklook'], 'status': 'validated',
             'reservedAttempts': 1, 'reservedOutputTokens': 5800},
            # Item 3: translate abandoned, study abandoned, quicklook not requested
            {'paperID': items[2]['paperID'], 'sourceHash': items[2]['sourceHash'],
             'tasks': ['translate', 'study'], 'status': 'abandoned',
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
        dr = _deep_readings([_deep_reading_item(431)], day='2026-11-28', target=1)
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

        tr_b = out['blockersByTask']['translate']
        st_b = out['blockersByTask']['study']
        ql_b = out['blockersByTask']['quicklook']

        self.assertEqual(tr_b['category'], 'validation')
        self.assertEqual(tr_b['missingBreakdown'], {
            'abandoned': 1, 'maxRejected': 1, 'retriableRejected': 1, 'rejected': 2,
            'uncertain': 0, 'notRequested': 0, 'unknown': 0,
        })
        self.assertEqual(st_b['category'], 'abandoned')
        self.assertFalse(st_b['blocked'])
        self.assertEqual(st_b['abandonedMissingPapers'], 3)
        self.assertEqual(ql_b['category'], 'not_requested')
        self.assertEqual(ql_b['unknownMissingPapers'], 1)
        self.assertEqual(ql_b['notRequestedMissingPapers'], 2)

        # When every missing task across the board is abandoned, generation_not_requested must NOT fire.
        all_abandoned_item = [_board_item(10, translate=False, study=False, quicklook=False)]
        all_abandoned_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': all_abandoned_item[0]['paperID'], 'sourceHash': all_abandoned_item[0]['sourceHash'],
                         'tasks': list(wp.TASKS), 'status': 'abandoned',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(all_abandoned_item),
                week_ledger=all_abandoned_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_abandoned = was.build_summary(root=root)

        for t in wp.TASKS:
            self.assertEqual(out_abandoned['blockersByTask'][t]['category'], 'abandoned')
            self.assertFalse(out_abandoned['blockersByTask'][t]['blocked'])
        self.assertNotIn('generation_not_requested', out_abandoned['triggeredRules'])
        self.assertNotIn('generation_paused', out_abandoned['triggeredRules'])

        # Different sourceHash for the same paperID must not match the board item.
        diff_hash_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': all_abandoned_item[0]['paperID'], 'sourceHash': 'f' * 64,
                         'tasks': list(wp.TASKS), 'status': 'abandoned',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(all_abandoned_item),
                week_ledger=diff_hash_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_diff_hash = was.build_summary(root=root)
        self.assertEqual(out_diff_hash['inputs']['weekLedger'], 'ok')
        for t in wp.TASKS:
            self.assertEqual(out_diff_hash['blockersByTask'][t]['category'], 'not_requested')
            self.assertEqual(out_diff_hash['blockersByTask'][t]['notRequestedMissingPapers'], 1)
            self.assertEqual(out_diff_hash['blockersByTask'][t]['abandonedMissingPapers'], 0)

    def test_fast_refresh_offline_board_step_exit_code_stays_null(self):
        # Codex blocker 3: fast refresh with only offline scripts/week_precompute.py (no --run) -> exitCode=None.
        items = [_board_item(1, translate=False, study=False, quicklook=False)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {'reservedAttempts': 0, 'reservedOutputTokens': 0, 'requests': []}}}
        dr = _deep_readings([_deep_reading_item(441)], day='2026-11-28', target=1)
        lr = _last_refresh(fast=True, step_code=None, step_outcome='not_requested_fast', include_run_step=False, dr_completed=1, dr_target=1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr,
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out = was.build_summary(root=root)

        self.assertIsNone(out['weekPrecomputeExitCode'])
        self.assertIsNone(out['lastPrecomputeStep']['exitCode'])
        self.assertIsNone(out['lastPrecomputeStep']['script'])
        self.assertEqual(out['lastPrecomputeStep']['outcome'], 'not_requested_fast')
        self.assertNotIn('week_precompute_step_failed', out['triggeredRules'])
        self.assertIn('generation_not_requested', out['triggeredRules'])

    def test_older_day_paused_tasks_detected_in_ci_checkpoint_scope_with_empty_today_ledger(self):
        # Codex blocker 4: older day pausedTasks must still be caught by CI checkpoint scope even when today's ledger is empty.
        items = [_board_item(1, translate=True, study=False, quicklook=True)]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-20': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'pausedTasks': {'study': 'model_output_invalid'},
                    'requests': [
                        {'paperID': 'doi:10.9999/old-paper', 'sourceHash': 'a' * 64,
                         'tasks': ['study'], 'status': 'validated',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
                '2026-11-28': {
                    'reservedAttempts': 0,
                    'reservedOutputTokens': 0,
                    'requests': [],
                },
            },
        }
        dr = _deep_readings([_deep_reading_item(451)], day='2026-11-28', target=1)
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

        scopes = out['generationBlocker']['pauseScopes']
        self.assertFalse(scopes['configuredPreflight']['blocked'])
        self.assertTrue(scopes['ciCheckpoint']['blocked'])
        self.assertEqual(scopes['ciCheckpoint']['pausedDays'], ['2026-11-20'])
        self.assertEqual(out['blockersByTask']['study']['category'], 'paused')
        self.assertEqual(out['blockersByTask']['study']['pauseScopes'], {'configuredPreflight': False, 'ciCheckpoint': True})
        self.assertIn('generation_paused', out['triggeredRules'])

    def test_today_validated_request_missing_reservation_fields_reports_invalid_request_accounting(self):
        # Codex blocker 4: align budget accounting check with week_precompute_budget.py.
        items = [_board_item(1, translate=False, study=False, quicklook=False)]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': 'doi:10.9999/missing-res', 'sourceHash': 'b' * 64,
                         'tasks': list(wp.TASKS), 'status': 'validated'},
                    ],
                },
            },
        }
        dr = _deep_readings([_deep_reading_item(461)], day='2026-11-28', target=1)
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
            out = was.build_summary(root=root)

        self.assertEqual(out['budget']['accountingError'], 'invalid_request_accounting')
        self.assertFalse(out['budget']['exhausted'])
        self.assertNotIn('generation_budget_exhausted', out['triggeredRules'])
        self.assertEqual(out['blockersByTask']['translate']['category'], 'budget')
        self.assertIn('invalid_request_accounting', out['blockersByTask']['translate']['reasons'])

    def test_public_readings_bundle_fallback_and_cli_out(self):
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        pub_item = _deep_reading_item(301, include_source_paragraphs=False)
        pub_payload = {
            'schemaVersion': 1,
            'status': {'day': '2026-11-28', 'target': 1, 'completed': 1, 'state': 'complete', 'reason': ''},
            'items': [pub_item],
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
        self.assertEqual(written['deepReadings']['validationMode'], 'public_bundle')
        self.assertEqual(written['deepReadings']['totalOpenable'], 1)
        self.assertEqual(written['deepReadings']['todayAdded'], 1)
        self.assertEqual(written['alertLevel'], 'ok')

    def test_deep_readings_success_path_with_minimal_public_readings_fixture(self):
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        dr_items = [
            _deep_reading_item(201, published_on='2026-11-27'),
            _deep_reading_item(202, published_on='2026-11-28'),
        ]
        dr = _deep_readings(dr_items, day='2026-11-28', target=1, state='complete', reason='')
        # Confirm our minimal fixture genuinely passes daily_fulltext.public_readings directly.
        projected = df.public_readings(dr)
        self.assertEqual(len(projected['items']), len(dr_items))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': [
                    {'identity': dr_items[1]['doi'], 'state': 'validated'},
                ]}},
            )
            out = was.build_summary(root=root)

        self.assertEqual(out['alertLevel'], 'ok')
        self.assertEqual(out['inputs']['deepReadings'], 'ok')
        self.assertEqual(out['deepReadings']['validationMode'], 'public_readings')
        self.assertEqual(out['deepReadings']['totalOpenable'], 2)
        self.assertEqual(out['deepReadings']['rawInventoryCount'], 2)
        self.assertEqual(out['deepReadings']['todayAdded'], 1)
        self.assertEqual(out['deepReadings']['state'], 'complete')
        self.assertEqual(out['deepReadings']['ledgerDay']['attempts'], 1)
        self.assertEqual(out['deepReadings']['ledgerDay']['states'], {'validated': 1})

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
                deep_readings=_deep_readings([_deep_reading_item(111)], day='2026-11-28', target=1),
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': [{'identity': secret_paper_id, 'state': 'invalid'}]}},
            )
            serialized = json.dumps(was.build_summary(root=root), ensure_ascii=False)

        self.assertNotIn(secret_req_id, serialized)
        self.assertNotIn(secret_paper_id, serialized)
        self.assertNotIn('another-secret-paper', serialized)
        self.assertNotIn('another-req-id-xyz', serialized)
        self.assertNotIn(item['sourceHash'], serialized)
        self.assertIsNone(re.search(r'\b[0-9a-fA-F]{32}\b', serialized))

    def test_free_text_and_hex32_in_reason_fields_sanitized_to_unknown(self):
        # Codex blocker 5: dynamic 32-char hex string in free-text fields must be sanitized to 'unknown' and never appear in stdout.
        hex32_marker = 'a1b2c3d4' * 4
        item = _board_item(1, translate=False, study=False, quicklook=False)
        ledger = {
            'schemaVersion': 1,
            'paused': f'global_pause_{hex32_marker}',
            'pausedTasks': {'study': f'study_pause_{hex32_marker}'},
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 2,
                    'reservedOutputTokens': 11600,
                    'requests': [
                        {'paperID': item['paperID'], 'sourceHash': item['sourceHash'],
                         'tasks': ['translate'], 'status': 'rejected',
                         'checkVersion': wp.EVIDENCE_CHECK_VERSION,
                         'taskFailures': {'translate': f'custom_task_fail_{hex32_marker}'},
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                        {'paperID': 'doi:10.9999/uncertain-1', 'sourceHash': '7' * 64,
                         'tasks': ['quicklook'], 'status': 'failed_or_uncertain',
                         'failureCode': f'custom_fail_{hex32_marker}',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        dr = _deep_readings(
            [_deep_reading_item(112)],
            day='2026-11-28', target=1, state='waiting',
            reason=f'custom_dr_reason_{hex32_marker}',
            error_codes=[f'custom_dr_err_{hex32_marker}', 'source_unavailable'],
        )
        lr = _last_refresh(step_code=1, step_outcome=f'weird_outcome_{hex32_marker}', dr_completed=1, dr_target=1, dr_state='waiting')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr,
                weekly_board=_board([item], blocker=f'custom_board_blocker_{hex32_marker}'),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': [
                    {'identity': '10.9999/dr-112', 'state': f'weird_ledger_state_{hex32_marker}'},
                ]}},
            )
            stdout_buf = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf):
                code = was.main(['--root', str(root)])
            self.assertEqual(code, 0)
            stdout_text = stdout_buf.getvalue()

        self.assertNotIn(hex32_marker, stdout_text)
        self.assertIsNone(re.search(r'\b[0-9a-fA-F]{32}\b', stdout_text))
        parsed = json.loads(stdout_text)
        self.assertEqual(parsed['generationBlocker']['ledgerPaused'], 'unknown')
        self.assertEqual(parsed['generationBlocker']['ledgerPausedTasks'], {'study': 'unknown'})
        self.assertEqual(parsed['generationBlocker']['boardRunBlocker'], 'unknown')
        self.assertEqual(parsed['generationBlocker']['outcome'], 'unknown')
        self.assertEqual(parsed['blockersByTask']['study']['reasons'], ['unknown'])
        self.assertEqual(parsed['validation']['today']['taskFailuresByCode'], {'unknown': 1})
        self.assertEqual(parsed['deepReadings']['rawReason'], 'unknown')
        self.assertEqual(parsed['deepReadings']['errorCodes'], ['unknown', 'source_unavailable'])
        self.assertEqual(parsed['deepReadings']['ledgerDay']['states'], {'unknown': 1})

    def test_generated_at_parameter_and_cli_reproducibility(self):
        # Task item 8: fixed generatedAt via build_summary(generated_at=...) and CLI --generated-at.
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        dr = _deep_readings([_deep_reading_item(121)], day='2026-11-28', target=1)
        fixed_ts = '2026-11-28T05:10:00+00:00'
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
            first = json.dumps(was.build_summary(root=root, generated_at=fixed_ts), ensure_ascii=False, sort_keys=True)
            second = json.dumps(was.build_summary(root=root, generated_at=fixed_ts), ensure_ascii=False, sort_keys=True)
            self.assertEqual(first, second)
            self.assertEqual(json.loads(first)['generatedAt'], fixed_ts)

            out_a = root / 'a.json'
            out_b = root / 'b.json'
            self.assertEqual(was.main(['--root', str(root), '--generated-at', '2026-11-28T05:10:00Z', '--out', str(out_a)]), 0)
            self.assertEqual(was.main(['--root', str(root), '--generated-at', '2026-11-28T05:10:00Z', '--out', str(out_b)]), 0)
            self.assertEqual(out_a.read_text(encoding='utf-8'), out_b.read_text(encoding='utf-8'))
            self.assertEqual(json.loads(out_a.read_text(encoding='utf-8'))['generatedAt'], '2026-11-28T05:10:00Z')

            with self.assertRaises(ValueError):
                was.build_summary(root=root, generated_at='not-a-timestamp')

    def test_cross_utc_midnight_refresh_selects_generation_day(self):
        # Fix 1: pipeline starts 11-27 23:59Z, generation runs/rejects 11-28 00:02Z -> report_day is 2026-11-28 (1/1 rejected).
        items = [_board_item(1, translate=False, study=True, quicklook=True)]
        ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-27': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': 'doi:10.9999/prev-day', 'sourceHash': 'a' * 64,
                         'tasks': list(wp.TASKS), 'status': 'validated',
                         'at': '2026-11-27T05:00:00+00:00',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': ['translate'], 'status': 'rejected',
                         'checkVersion': wp.EVIDENCE_CHECK_VERSION,
                         'taskFailures': {'translate': 'numbers_missing_from_translation'},
                         'at': '2026-11-28T00:02:00+00:00',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        dr = _deep_readings([_deep_reading_item(711)], day='2026-11-28', target=1)
        for label, step_started in (('by_request_window', None), ('by_step_timestamp', '2026-11-28T00:02:00+00:00')):
            lr = _last_refresh(step_code=0, dr_completed=1, dr_target=1)
            lr['startedAt'] = '2026-11-27T23:59:00+00:00'
            lr['finishedAt'] = '2026-11-28T00:05:00+00:00'
            if step_started is not None:
                lr['steps'][1]['startedAt'] = step_started
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write_fixture(
                    root,
                    last_refresh=lr,
                    weekly_board=_board(items),
                    week_ledger=ledger,
                    deep_readings=dr,
                    deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
                )
                out = was.build_summary(root=root)
                self.assertEqual(out['validation']['today']['day'], '2026-11-28')
                self.assertTrue(out['validation']['today']['hasSample'])
                self.assertEqual(out['validation']['today']['sampleCount'], 1)
                self.assertEqual(out['validation']['today']['rejected'], 1)
                self.assertAlmostEqual(out['validation']['today']['failureRate'], 1.0)
                self.assertEqual(out['generationBlocker']['pauseScopes']['configuredPreflight']['day'], '2026-11-28')

    def test_public_readings_bundle_excludes_items_missing_scope_or_human_reviewed(self):
        # Fix 2: align public bundle visibility with src/app/09-weekly.js:8.
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}

        def make_bad(mutator):
            it = _deep_reading_item(721, include_source_paragraphs=False)
            mutator(it)
            return it

        cases = [
            ('missing_scope', [make_bad(lambda x: x.pop('scope'))], 0, 0),
            ('wrong_scope', [make_bad(lambda x: x.__setitem__('scope', 'private-pdf'))], 0, 0),
            ('missing_human_reviewed', [make_bad(lambda x: x.pop('humanReviewed'))], 0, 0),
            ('human_reviewed_true', [make_bad(lambda x: x.__setitem__('humanReviewed', True))], 0, 0),
            (
                'mixed_valid_and_excluded',
                [
                    _deep_reading_item(722, include_source_paragraphs=False),
                    make_bad(lambda x: x.pop('scope')),
                    make_bad(lambda x: x.pop('humanReviewed')),
                ],
                1,
                1,
            ),
        ]
        for label, pub_items, exp_openable, exp_today in cases:
            pub_payload = {
                'schemaVersion': 1,
                'status': {'day': '2026-11-28', 'target': 1, 'completed': len(pub_items), 'state': 'complete', 'reason': ''},
                'items': pub_items,
            }
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write_fixture(
                    root,
                    last_refresh=_last_refresh(step_code=0, dr_completed=len(pub_items), dr_target=1),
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
                out = was.build_summary(root=root)
                self.assertEqual(out['inputs']['deepReadings'], 'fallback_public')
                self.assertEqual(out['deepReadings']['totalOpenable'], exp_openable)
                self.assertEqual(out['deepReadings']['todayAdded'], exp_today)
                if exp_today == 0:
                    self.assertIn('deep_readings_today_below_target', out['triggeredRules'])
                else:
                    self.assertNotIn('deep_readings_today_below_target', out['triggeredRules'])

    def test_single_retriable_rejection_not_blocked_and_unknown_status_not_requested(self):
        # Fix 3a: single rejection (< MAX_TASK_REJECTIONS) allows retry -> blocked=False, no generation_blocked_by_validation.
        items = [_board_item(1, translate=False, study=True, quicklook=True)]
        retriable_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': ['translate'], 'status': 'rejected',
                         'checkVersion': wp.EVIDENCE_CHECK_VERSION,
                         'taskFailures': {'translate': 'numbers_missing_from_translation'},
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        dr = _deep_readings([_deep_reading_item(731)], day='2026-11-28', target=1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=retriable_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_retry = was.build_summary(root=root)

        tr = out_retry['blockersByTask']['translate']
        self.assertEqual(tr['category'], 'validation')
        self.assertEqual(tr['retriableRejectedMissingPapers'], 1)
        self.assertEqual(tr['maxRejectedMissingPapers'], 0)
        self.assertFalse(tr['blocked'])
        self.assertNotIn('generation_blocked_by_validation', out_retry['triggeredRules'])
        self.assertIn('仍可重试', out_retry['summary'])
        self.assertNotIn('生成被阻塞', out_retry['summary'])

        # Fix 3b: existing request row with unknown status -> unknown + input_degraded, never not_requested.
        unknown_status_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': 5800,
                    'requests': [
                        {'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                         'tasks': ['translate'], 'status': 'unexpected_custom_status',
                         'reservedAttempts': 1, 'reservedOutputTokens': 5800},
                    ],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=unknown_status_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_unk = was.build_summary(root=root)

        self.assertEqual(out_unk['inputs']['weekLedger'], 'invalid_format')
        self.assertIn('input_degraded', out_unk['triggeredRules'])
        self.assertEqual(out_unk['blockersByTask']['translate']['category'], 'unknown')
        self.assertEqual(out_unk['blockersByTask']['translate']['unknownMissingPapers'], 1)
        self.assertEqual(out_unk['blockersByTask']['translate']['notRequestedMissingPapers'], 0)
        self.assertNotIn('generation_not_requested', out_unk['triggeredRules'])

    def test_budget_and_preflight_align_with_production(self):
        # Fix 4a: 1 attempt, 5800 tokens (clean or with invalid_request_accounting) must NOT trigger generation_budget_exhausted.
        items = [_board_item(1, translate=True, study=False, quicklook=True)]
        dr = _deep_readings([_deep_reading_item(741)], day='2026-11-28', target=1)
        clean_1_call = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 1,
                    'reservedOutputTokens': wpb.MAX_CONFIGURED_OUTPUT_TOKENS,
                    'requests': [
                        {'paperID': 'doi:10.9999/other-ok', 'sourceHash': 'a' * 64,
                         'tasks': ['study'], 'status': 'validated',
                         'reservedAttempts': 1, 'reservedOutputTokens': wpb.MAX_CONFIGURED_OUTPUT_TOKENS},
                    ],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=clean_1_call,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_clean = was.build_summary(root=root)
        self.assertFalse(out_clean['budget']['exhausted'])
        self.assertIsNone(out_clean['budget']['accountingError'])
        self.assertNotIn('generation_budget_exhausted', out_clean['triggeredRules'])

        # Fix 4b: pausedTasks invalid key reports checkpoint_invalid_pause aligned with week_precompute_checkpoint.
        invalid_pause_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-20': {
                    'reservedAttempts': 0,
                    'reservedOutputTokens': 0,
                    'pausedTasks': {'bogus_task': 'model_output_invalid'},
                    'requests': [],
                },
                '2026-11-28': {
                    'reservedAttempts': 0,
                    'reservedOutputTokens': 0,
                    'requests': [],
                },
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=invalid_pause_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_bad_pause = was.build_summary(root=root)
        self.assertEqual(out_bad_pause['inputs']['weekLedger'], 'invalid_format')
        self.assertIn('input_degraded', out_bad_pause['triggeredRules'])
        self.assertIn('generation_paused', out_bad_pause['triggeredRules'])
        self.assertIn('checkpoint_invalid_pause', out_bad_pause['blockersByTask']['translate']['reasons'])
        self.assertIn('checkpoint_invalid_pause', out_bad_pause['generationBlocker']['pauseScopes']['ciCheckpoint']['pausedByTask']['study'])

        # Fix 4c: only today's study paused -> configuredPreflight.blocked is False (matches wp.fully_blocked_reason).
        study_only_pause_ledger = {
            'schemaVersion': 1,
            'days': {
                '2026-11-28': {
                    'reservedAttempts': 0,
                    'reservedOutputTokens': 0,
                    'pausedTasks': {'study': 'model_output_invalid'},
                    'requests': [],
                },
            },
        }
        self.assertIsNone(wp.fully_blocked_reason(study_only_pause_ledger, study_only_pause_ledger['days']['2026-11-28']))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=_last_refresh(step_code=0, dr_completed=1, dr_target=1),
                weekly_board=_board(items),
                week_ledger=study_only_pause_ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_study = was.build_summary(root=root)
        scopes = out_study['generationBlocker']['pauseScopes']
        self.assertFalse(scopes['configuredPreflight']['blocked'])
        self.assertTrue(scopes['ciCheckpoint']['blocked'])
        self.assertTrue(out_study['blockersByTask']['study']['pauseScopes']['configuredPreflight'])
        self.assertFalse(out_study['blockersByTask']['translate']['pauseScopes']['configuredPreflight'])
        self.assertIn('generation_paused', out_study['triggeredRules'])

    def test_free_text_dates_parse_to_none_even_when_week_ledger_missing(self):
        # Fix 5: free-text dates like "test-id-42" or "2026-11-28-free-text" must yield None, even if week_ledger is missing.
        items = [_board_item(1)]
        dr = _deep_readings([_deep_reading_item(751)], day='2026-11-28', target=1)
        for bad_start, bad_finish in (('test-id-42', 'also-invalid'), ('2026-11-28-free-text', '2026-11-28-extra')):
            lr = _last_refresh(step_code=0, dr_completed=1, dr_target=1)
            lr['startedAt'] = bad_start
            lr['finishedAt'] = bad_finish
            wb = _board(items)
            wb['generatedAt'] = 'not-a-timestamp'
            with self.subTest(bad_start=bad_start), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write_fixture(
                    root,
                    last_refresh=lr,
                    weekly_board=wb,
                    deep_readings=dr,
                    deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
                )
                out = was.build_summary(root=root)
                self.assertEqual(out['inputs']['weekLedger'], 'missing')
                self.assertIsNone(out['validation']['today']['day'])
                self.assertIsNone(out['generationBlocker']['pauseScopes']['configuredPreflight']['day'])
                self.assertIsNone(out['sourceGeneratedAt']['lastRefreshFinishedAt'])
                self.assertIsNone(out['sourceGeneratedAt']['weeklyBoardGeneratedAt'])
                self.assertIsNone(out['deepReadings']['refreshDay'])
                serialized = json.dumps(out, ensure_ascii=False)
                self.assertNotIn(bad_start, serialized)
                self.assertNotIn(bad_finish, serialized)

    def test_generation_step_skipped_and_blocker_extraction_and_truncated_tail(self):
        # Fix 6: preserve outcome=skipped, extract allowlisted blocker from tail, and mark truncated tail unknown.
        items = [_board_item(1, translate=False, study=False, quicklook=False)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-28': {'reservedAttempts': 0, 'reservedOutputTokens': 0, 'requests': []}}}
        dr = _deep_readings([_deep_reading_item(761)], day='2026-11-28', target=1)

        # 6a: outcome=skipped
        lr_skipped = _last_refresh(fast=False, step_code=None, step_outcome='skipped', dr_completed=1, dr_target=1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr_skipped,
                weekly_board=_board(items, blocker=None),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_skip = was.build_summary(root=root)
        self.assertEqual(out_skip['lastPrecomputeStep']['outcome'], 'skipped')
        self.assertEqual(out_skip['generationBlocker']['outcome'], 'skipped')
        self.assertEqual(out_skip['blockersByTask']['translate']['category'], 'not_requested')
        self.assertIn('skipped', out_skip['blockersByTask']['translate']['reasons'])

        # 6b: extract missing_existing_model_configuration from truncated-left tail (ci_daily stdout[-300:])
        lr_cfg = _last_refresh(step_code=1, step_outcome='failed', dr_completed=1, dr_target=1)
        lr_cfg['steps'][1]['tail'] = '..."run": {"mode": "configured", "blocker": "missing_existing_model_configuration"}}'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr_cfg,
                weekly_board=_board(items, blocker=None),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_cfg = was.build_summary(root=root)
        self.assertEqual(out_cfg['lastPrecomputeStep']['blocker'], 'missing_existing_model_configuration')
        self.assertEqual(out_cfg['generationBlocker']['stepBlocker'], 'missing_existing_model_configuration')
        self.assertIn('missing_existing_model_configuration', out_cfg['blockersByTask']['translate']['reasons'])
        self.assertIn('missing_existing_model_configuration', out_cfg['generationBlocker']['blockerReasons'])
        self.assertIn('missing_existing_model_configuration', out_cfg['summary'])

        # 6c: truncated tail without confirmation -> unknown
        lr_trunc = _last_refresh(step_code=1, step_outcome='failed', dr_completed=1, dr_target=1)
        lr_trunc['steps'][1]['tail'] = '{"run": {"mode": "configured", "blo'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr_trunc,
                weekly_board=_board(items, blocker=None),
                week_ledger=ledger,
                deep_readings=dr,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_trunc = was.build_summary(root=root)
        self.assertEqual(out_trunc['lastPrecomputeStep']['blocker'], 'unknown')
        self.assertEqual(out_trunc['generationBlocker']['stepBlocker'], 'unknown')
        self.assertEqual(out_trunc['blockersByTask']['translate']['category'], 'unknown')
        self.assertEqual(out_trunc['blockersByTask']['translate']['reasons'], ['unknown'])

    def test_deep_readings_beijing_today_batch_date_and_unavailable_unknown(self):
        # Fix 7a: 11-27T16:45Z is 11-28 00:45 Beijing; batch 11-27 with 1 item must NOT report todayAdded=1.
        items = [_board_item(1)]
        ledger = {'schemaVersion': 1, 'days': {'2026-11-27': {
            'reservedAttempts': 1, 'reservedOutputTokens': 5800,
            'requests': [{'paperID': items[0]['paperID'], 'sourceHash': items[0]['sourceHash'],
                          'tasks': list(wp.TASKS), 'status': 'validated',
                          'reservedAttempts': 1, 'reservedOutputTokens': 5800}],
        }}}
        lr = _last_refresh(day='2026-11-27', step_code=0, dr_completed=1, dr_target=1)
        lr['startedAt'] = '2026-11-27T16:30:00+00:00'
        lr['finishedAt'] = '2026-11-27T16:45:00+00:00'
        dr_prev_batch = _deep_readings(
            [_deep_reading_item(771, published_on='2026-11-27')],
            day='2026-11-27', target=1, state='complete',
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr,
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr_prev_batch,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-27': []}},
            )
            out_prev = was.build_summary(root=root)

        self.assertEqual(out_prev['deepReadings']['batchDay'], '2026-11-27')
        self.assertEqual(out_prev['deepReadings']['refreshDay'], '2026-11-28')
        self.assertEqual(out_prev['deepReadings']['batchCompleted'], 1)
        self.assertEqual(out_prev['deepReadings']['todayAdded'], 0)
        self.assertIn('deep_readings_today_below_target', out_prev['triggeredRules'])
        self.assertEqual(out_prev['alertLevel'], 'warn')
        self.assertIn('最近批次 2026-11-27（完成 1 篇），刷新北京时间 2026-11-28', out_prev['summary'])
        self.assertIn('当日新增 0/1 篇低于目标', out_prev['summary'])
        self.assertNotIn('当日新增 1/1', out_prev['summary'])

        # Fix 7b: item published on Beijing 2026-11-28 counts toward todayAdded=1 even when UTC finishedAt is 2026-11-27T16:45Z.
        dr_bj_today = _deep_readings(
            [_deep_reading_item(772, published_on='2026-11-28')],
            day='2026-11-28', target=1, state='complete',
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr,
                weekly_board=_board(items),
                week_ledger=ledger,
                deep_readings=dr_bj_today,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_bj = was.build_summary(root=root)
        self.assertEqual(out_bj['deepReadings']['refreshDay'], '2026-11-28')
        self.assertEqual(out_bj['deepReadings']['todayAdded'], 1)
        self.assertNotIn('deep_readings_today_below_target', out_bj['triggeredRules'])
        self.assertEqual(out_bj['alertLevel'], 'ok')

        # Fix 7c: both private and public deep readings unavailable -> todayAdded is None and no below-target alert.
        lr_unavail = _last_refresh(day='2026-11-28', step_code=0, dr_completed=0, dr_target=12, dr_state='complete')
        ledger_28 = {'schemaVersion': 1, 'days': {'2026-11-28': ledger['days']['2026-11-27']}}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_fixture(
                root,
                last_refresh=lr_unavail,
                weekly_board=_board(items),
                week_ledger=ledger_28,
                deep_ledger={'schemaVersion': 1, 'days': {'2026-11-28': []}},
            )
            out_unavail = was.build_summary(root=root)
        self.assertEqual(out_unavail['inputs']['deepReadings'], 'missing')
        self.assertIsNone(out_unavail['deepReadings']['todayAdded'])
        self.assertIsNone(out_unavail['deepReadings']['totalOpenable'])
        self.assertNotIn('deep_readings_today_below_target', out_unavail['triggeredRules'])
        self.assertIn('当日新增 未知', out_unavail['summary'])


if __name__ == '__main__':
    unittest.main()
