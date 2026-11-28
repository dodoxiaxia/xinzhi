#!/usr/bin/env python3
"""Read-only offline anomaly summary for the weekly board and daily deep readings.

Reads existing JSON/public artifacts without writing repository state, making
network calls, or invoking any model. Never emits raw requestId, paperID, DOI,
PMID, or sourceHash values in its output.
"""

import argparse
import collections
import contextlib
import datetime as dt
import io
import json
import sys
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from daily_fulltext import ReadingError, dedupe_by_pmcid, public_readings, public_status
import week_precompute as wp
import week_precompute_budget as wpb

ROOT = Path(__file__).resolve().parents[1]
TASKS = wp.TASKS
TASK_BOARD_FIELDS = {'translate': 'translation', 'study': 'study', 'quicklook': 'quicklook'}
DEFAULT_COVERAGE_THRESHOLD = 0.8
DEFAULT_VALIDATION_FAIL_THRESHOLD = 0.25
BUDGET_BLOCKERS = frozenset({
    'existing_daily_attempt_budget_exhausted',
    'existing_daily_output_token_budget_exhausted',
    'output_budget_unreconciled',
    'invalid_attempt_accounting',
    'invalid_output_accounting',
    'inconsistent_budget_accounting',
})
CRITICAL_INPUTS = ('lastRefresh', 'weeklyBoard', 'weekLedger')


def _load_json_dict(path):
    if path is None or not path.exists():
        return None, 'missing'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError, ValueError):
        return None, 'invalid_json'
    if not isinstance(data, dict):
        return None, 'invalid_format'
    return data, 'ok'


def _load_public_readings_js(path):
    if path is None or not path.exists():
        return None, 'missing'
    try:
        text = path.read_text(encoding='utf-8')
        marker = 'window.XINZHI_PART('
        idx = text.find(marker)
        if idx < 0:
            return None, 'invalid_format'
        rest = text[idx + len(marker):]
        part_raw, payload_raw = rest.split(',', 1)
        if json.loads(part_raw) != 'readings':
            return None, 'invalid_format'
        data, _ = json.JSONDecoder().raw_decode(payload_raw.lstrip())
    except (OSError, UnicodeDecodeError, ValueError):
        return None, 'invalid_json'
    if not isinstance(data, dict):
        return None, 'invalid_format'
    return data, 'ok'


def _find_public_readings_file(root):
    assets = root / 'public/assets'
    if not assets.is_dir():
        return None
    matches = sorted(assets.glob('data-readings.*.js'))
    return matches[-1] if matches else None


def _utc_day_from_iso(value):
    if not isinstance(value, str) or not value:
        return ''
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return value[:10] if len(value) >= 10 and value[4:5] == '-' and value[7:8] == '-' else ''
    if parsed.tzinfo is None:
        return parsed.date().isoformat()
    return parsed.astimezone(dt.timezone.utc).date().isoformat()


def _extract_last_precompute_step(last_refresh):
    if not isinstance(last_refresh, dict):
        return {'script': None, 'exitCode': None, 'optional': None, 'outcome': None}
    steps = last_refresh.get('steps') if isinstance(last_refresh.get('steps'), list) else []
    run_steps = [
        s for s in steps
        if isinstance(s, dict) and isinstance(s.get('script'), str)
        and s['script'].startswith('scripts/week_precompute.py --run')
    ]
    chosen = run_steps[-1] if run_steps else None
    if chosen is None:
        board_steps = [
            s for s in steps
            if isinstance(s, dict) and isinstance(s.get('script'), str)
            and s['script'].startswith('scripts/week_precompute.py')
        ]
        chosen = board_steps[-1] if board_steps else None
    gen = ((last_refresh.get('weeklyContent') or {}).get('generationStep')
           if isinstance(last_refresh.get('weeklyContent'), dict) else None)
    if not isinstance(gen, dict):
        gen = {}
    if chosen is not None:
        return {
            'script': chosen.get('script'),
            'exitCode': chosen.get('exitCode'),
            'optional': chosen.get('optional'),
            'outcome': chosen.get('outcome') or gen.get('outcome'),
        }
    return {
        'script': None,
        'exitCode': gen.get('exitCode'),
        'optional': None,
        'outcome': gen.get('outcome'),
    }


def _analyze_weekly_board(board, last_refresh):
    fallback_wc = (last_refresh.get('weeklyContent')
                   if isinstance(last_refresh, dict) and isinstance(last_refresh.get('weeklyContent'), dict)
                   else {})
    items = board.get('items') if isinstance(board, dict) and isinstance(board.get('items'), list) else None
    missing_keys = {t: set() for t in TASKS}
    if items is not None:
        valid_items = [row for row in items if isinstance(row, dict)]
        selected = len(valid_items)
        coverage = {
            'title': sum(bool(row.get('titleZh')) for row in valid_items),
            **{
                t: sum(bool(row.get(field)) for row in valid_items)
                for t, field in TASK_BOARD_FIELDS.items()
            },
        }
        fully_prepared = 0
        partial = 0
        pending = 0
        for row in valid_items:
            present = {t: bool(row.get(field)) for t, field in TASK_BOARD_FIELDS.items()}
            done_count = sum(present.values())
            if done_count == len(TASKS):
                fully_prepared += 1
            elif done_count > 0:
                partial += 1
            else:
                pending += 1
            pid = row.get('paperID')
            sh = row.get('sourceHash')
            for t in TASKS:
                if not present[t] and isinstance(pid, str) and isinstance(sh, str):
                    missing_keys[t].add((pid, sh))
        window = board.get('window') if isinstance(board.get('window'), dict) else {}
        board_run = board.get('run') if isinstance(board.get('run'), dict) else {}
        generated_at = board.get('generatedAt') if isinstance(board.get('generatedAt'), str) else None
    else:
        selected = fallback_wc.get('selected') if isinstance(fallback_wc.get('selected'), int) else 0
        cov_raw = (board.get('coverage') if isinstance(board, dict) and isinstance(board.get('coverage'), dict)
                   else fallback_wc.get('coverage') if isinstance(fallback_wc.get('coverage'), dict) else {})
        coverage = {k: (cov_raw.get(k) if isinstance(cov_raw.get(k), int) else 0)
                    for k in ('title', *TASKS)}
        fully_prepared = (fallback_wc.get('fullyPreparedPapers')
                          if isinstance(fallback_wc.get('fullyPreparedPapers'), int) else 0)
        partial = (fallback_wc.get('partialPapers')
                   if isinstance(fallback_wc.get('partialPapers'), int) else 0)
        pending = (fallback_wc.get('pendingPapers')
                   if isinstance(fallback_wc.get('pendingPapers'), int) else max(0, selected - fully_prepared - partial))
        window = (fallback_wc.get('window') if isinstance(fallback_wc.get('window'), dict) else {})
        board_run = {}
        generated_at = None

    incomplete = max(0, selected - fully_prepared)
    pending_fraction = round(incomplete / selected, 4) if selected > 0 else None
    coverage_rates = {
        k: (round(coverage[k] / selected, 4) if selected > 0 else None)
        for k in ('title', *TASKS)
    }
    return {
        'selected': selected,
        'coverage': coverage,
        'coverageRates': coverage_rates,
        'fullyPreparedPapers': fully_prepared,
        'partialPapers': partial,
        'pendingPapers': pending,
        'incompletePapers': incomplete,
        'pendingFraction': pending_fraction,
        'window': {k: window.get(k) for k in ('start', 'end', 'days', 'timezone') if k in window},
        'boardRunBlocker': board_run.get('blocker') if isinstance(board_run.get('blocker'), str) else None,
        'generatedAt': generated_at,
        '_missingKeys': missing_keys,
    }


def _summarize_requests(rows):
    counts = collections.Counter()
    task_failures_total = 0
    by_task = collections.Counter()
    by_code = collections.Counter()
    for row in rows:
        if not isinstance(row, dict):
            continue
        status = row.get('status')
        if isinstance(status, str) and status:
            counts[status] += 1
        # Abandoned rows are closed by owner decision and never count as task failures or uncertain blockers.
        if status == 'abandoned':
            continue
        failures = row.get('taskFailures')
        if isinstance(failures, dict):
            for task, code in failures.items():
                task_failures_total += 1
                if isinstance(task, str):
                    by_task[task] += 1
                if isinstance(code, str) and code:
                    by_code[code.split(':', 1)[0]] += 1
    validated = counts.get('validated', 0)
    rejected = counts.get('rejected', 0)
    denom = validated + rejected
    return {
        'validated': validated,
        'rejected': rejected,
        'abandoned': counts.get('abandoned', 0),
        'failedOrUncertain': counts.get('failed_or_uncertain', 0),
        'started': counts.get('started', 0),
        'recoveredExistingCache': counts.get('recovered_existing_cache', 0),
        'totalRequests': sum(counts.values()),
        'taskFailures': task_failures_total,
        'failureRate': round(rejected / denom, 4) if denom > 0 else 0.0,
        'taskFailuresByTask': dict(sorted(by_task.items())),
        'taskFailuresByCode': dict(sorted(by_code.items())),
    }


def _check_budget_status(daily, attempt_limit, output_limit):
    if not isinstance(daily, dict):
        return {
            'day': None,
            'reservedAttempts': 0,
            'attemptLimit': attempt_limit,
            'reservedOutputTokens': 0,
            'outputTokenLimit': output_limit,
            'attemptExhausted': False,
            'tokenExhausted': False,
            'exhausted': False,
            'accountingError': None,
        }
    attempts = daily.get('reservedAttempts')
    tokens = daily.get('reservedOutputTokens')
    requests = daily.get('requests')
    accounting_error = None
    if type(attempts) is not int or attempts < 0:
        accounting_error = 'invalid_attempt_accounting'
    elif 'reservedOutputTokens' not in daily:
        accounting_error = 'output_budget_unreconciled'
    elif type(tokens) is not int or tokens < 0:
        accounting_error = 'invalid_output_accounting'
    elif not isinstance(requests, list):
        accounting_error = 'invalid_request_accounting'
    else:
        req_attempts = sum(r.get('reservedAttempts', 0) for r in requests if isinstance(r, dict) and type(r.get('reservedAttempts')) is int)
        req_tokens = sum(r.get('reservedOutputTokens', 0) for r in requests if isinstance(r, dict) and type(r.get('reservedOutputTokens')) is int)
        if req_attempts > attempts or req_tokens > tokens:
            accounting_error = 'inconsistent_budget_accounting'
    safe_attempts = attempts if type(attempts) is int and attempts >= 0 else 0
    safe_tokens = tokens if type(tokens) is int and tokens >= 0 else 0
    attempt_exhausted = safe_attempts >= attempt_limit
    token_exhausted = safe_tokens >= output_limit
    return {
        'reservedAttempts': safe_attempts,
        'attemptLimit': attempt_limit,
        'reservedOutputTokens': safe_tokens,
        'outputTokenLimit': output_limit,
        'attemptExhausted': attempt_exhausted,
        'tokenExhausted': token_exhausted,
        'exhausted': attempt_exhausted or token_exhausted or (accounting_error is not None),
        'accountingError': accounting_error,
    }


def _collect_task_rejections(days_map):
    counts = collections.Counter()
    for daily in days_map.values():
        if not isinstance(daily, dict):
            continue
        for row in daily.get('requests') or []:
            if not isinstance(row, dict):
                continue
            if row.get('status') != 'rejected' or row.get('checkVersion') != wp.EVIDENCE_CHECK_VERSION:
                continue
            failed = row.get('taskFailures') if isinstance(row.get('taskFailures'), dict) and row.get('taskFailures') else None
            for task in (failed or wp.row_tasks(row)):
                if task in TASKS:
                    counts[(row.get('paperID'), row.get('sourceHash'), task)] += 1
    return counts


def _collect_abandoned_keys(days_map):
    keys = set()
    for daily in days_map.values():
        if not isinstance(daily, dict):
            continue
        for row in daily.get('requests') or []:
            if not isinstance(row, dict) or row.get('status') != 'abandoned':
                continue
            for task in wp.row_tasks(row):
                keys.add((row.get('paperID'), row.get('sourceHash'), task))
    return keys


def _analyze_week_ledger(ledger, missing_keys, report_day, attempt_limit, output_limit):
    if not isinstance(ledger, dict):
        return {
            'validation': _summarize_requests([]),
            'latestDay': None,
            'budget': _check_budget_status(None, attempt_limit, output_limit),
            'resolvedPausesCount': 0,
            'pausedGlobal': None,
            'pausedTasks': {},
            'pauseByTask': {t: [] for t in TASKS},
            'uncertainByTask': {t: [] for t in TASKS},
            'uncertainCount': 0,
            'maxRejectedMissingByTask': {t: 0 for t in TASKS},
            'abandonedMissingByTask': {t: 0 for t in TASKS},
        }
    days_map = ledger.get('days') if isinstance(ledger.get('days'), dict) else {}
    sorted_days = sorted(d for d in days_map if isinstance(d, str))
    latest_day_key = sorted_days[-1] if sorted_days else None
    all_rows = []
    for d in sorted_days:
        daily = days_map.get(d)
        if isinstance(daily, dict) and isinstance(daily.get('requests'), list):
            all_rows.extend(daily['requests'])

    validation = _summarize_requests(all_rows)
    latest_daily = days_map.get(latest_day_key) if latest_day_key else None
    latest_summary = None
    if isinstance(latest_daily, dict):
        latest_summary = {'day': latest_day_key, **_summarize_requests(latest_daily.get('requests') or [])}
    validation['latestDay'] = latest_summary

    budget_day_key = report_day if (report_day and report_day in days_map) else (latest_day_key if not report_day else None)
    budget_daily = days_map.get(budget_day_key) if budget_day_key else None
    budget_info = _check_budget_status(budget_daily, attempt_limit, output_limit)
    budget_info['day'] = budget_day_key

    pause_by_task = {t: [] for t in TASKS}
    uncertain_by_task = {t: [] for t in TASKS}
    scopes = [ledger]
    if budget_day_key and isinstance(days_map.get(budget_day_key), dict):
        scopes.append(days_map[budget_day_key])
    elif isinstance(latest_daily, dict):
        scopes.append(latest_daily)

    for scope in scopes:
        for task, reason in wp.pause_reasons_for(scope).items():
            if reason not in pause_by_task[task]:
                pause_by_task[task].append(reason)

    uncertain_count = 0
    for d in sorted_days:
        daily = days_map.get(d)
        if not isinstance(daily, dict):
            continue
        for row in daily.get('requests') or []:
            if not isinstance(row, dict) or row.get('status') not in ('started', 'failed_or_uncertain'):
                continue
            uncertain_count += 1
            code = ('uncertain_prior_attempt'
                    if row.get('status') == 'started' or not isinstance(row.get('failureCode'), str) or not row.get('failureCode')
                    else row['failureCode'])
            for task in wp.row_tasks(row):
                if code not in uncertain_by_task[task]:
                    uncertain_by_task[task].append(code)

    rejections = _collect_task_rejections(days_map)
    abandoned = _collect_abandoned_keys(days_map)
    max_rejected_missing = {
        t: sum(1 for pid, sh in missing_keys[t] if rejections.get((pid, sh, t), 0) >= wp.MAX_TASK_REJECTIONS)
        for t in TASKS
    }
    abandoned_missing = {
        t: sum(1 for pid, sh in missing_keys[t] if (pid, sh, t) in abandoned)
        for t in TASKS
    }

    paused_global = ledger.get('paused') if isinstance(ledger.get('paused'), str) and ledger.get('paused') else None
    paused_tasks = ({t: r for t, r in ledger['pausedTasks'].items() if t in TASKS and isinstance(r, str) and r}
                    if isinstance(ledger.get('pausedTasks'), dict) else {})
    resolved_pauses = ledger.get('resolvedPauses') if isinstance(ledger.get('resolvedPauses'), list) else []

    return {
        'validation': validation,
        'budget': budget_info,
        'resolvedPausesCount': len(resolved_pauses),
        'pausedGlobal': paused_global,
        'pausedTasks': paused_tasks,
        'pauseByTask': pause_by_task,
        'uncertainByTask': uncertain_by_task,
        'uncertainCount': uncertain_count,
        'maxRejectedMissingByTask': max_rejected_missing,
        'abandonedMissingByTask': abandoned_missing,
    }


def _build_blockers_by_task(board_info, ledger_info, last_refresh, last_step):
    selected = board_info['selected']
    budget = ledger_info['budget']
    board_blocker = board_info.get('boardRunBlocker')
    fast = last_refresh.get('fast') if isinstance(last_refresh, dict) else None
    step_code = last_step.get('exitCode')
    step_outcome = last_step.get('outcome')

    blockers = {}
    for task in TASKS:
        missing_count = max(0, selected - board_info['coverage'][task])
        pause_reasons = list(ledger_info['pauseByTask'][task])
        uncertain_reasons = list(ledger_info['uncertainByTask'][task])
        budget_reasons = []
        if budget['accountingError']:
            budget_reasons.append(budget['accountingError'])
        if budget['attemptExhausted']:
            budget_reasons.append('existing_daily_attempt_budget_exhausted')
        if budget['tokenExhausted']:
            budget_reasons.append('existing_daily_output_token_budget_exhausted')
        if board_blocker in BUDGET_BLOCKERS and board_blocker not in budget_reasons:
            budget_reasons.append(board_blocker)

        max_rej = ledger_info['maxRejectedMissingByTask'][task]
        abandoned_missing = ledger_info['abandonedMissingByTask'][task]
        reasons = []
        if pause_reasons:
            category = 'paused'
            reasons.extend(pause_reasons)
        elif uncertain_reasons:
            category = 'uncertain'
            reasons.extend(uncertain_reasons)
        elif budget_reasons and missing_count > 0:
            category = 'budget'
            reasons.extend(budget_reasons)
        elif missing_count > 0 and max_rej > 0 and max_rej >= (missing_count - abandoned_missing):
            category = 'validation'
            reasons.append('max_task_rejections_reached')
        elif missing_count > 0 and (step_outcome in ('not_requested_fast', 'not_reached') or (fast is True and step_code is None)):
            category = 'not_requested'
            reasons.append(step_outcome or 'not_requested_fast')
        elif missing_count > 0 and (step_code not in (None, 0) or board_blocker):
            category = 'validation' if board_blocker and 'invalid' in board_blocker else 'not_requested'
            reasons.append(board_blocker or f'step_exit_{step_code}')
        elif missing_count > 0:
            category = 'not_requested'
            reasons.append('missing_without_ledger_pause')
        else:
            category = 'none'

        blockers[task] = {
            'blocked': category != 'none',
            'category': category,
            'reasons': reasons,
            'missingPapers': missing_count,
            'maxRejectedMissingPapers': max_rej,
            'abandonedMissingPapers': abandoned_missing,
        }
    return blockers


def _build_generation_blocker(board_info, ledger_info, last_step, last_refresh, blockers_by_task):
    reasons = []
    for task in TASKS:
        for r in blockers_by_task[task]['reasons']:
            if r not in reasons:
                reasons.append(r)
    return {
        'outcome': last_step.get('outcome'),
        'exitCode': last_step.get('exitCode'),
        'fast': last_refresh.get('fast') if isinstance(last_refresh, dict) else None,
        'stepScript': last_step.get('script'),
        'boardRunBlocker': board_info.get('boardRunBlocker'),
        'ledgerPaused': ledger_info['pausedGlobal'],
        'ledgerPausedTasks': ledger_info['pausedTasks'],
        'uncertainPriorAttempts': ledger_info['uncertainCount'],
        'budgetExhausted': ledger_info['budget']['exhausted'],
        'blockerReasons': reasons,
    }


def _analyze_deep_readings(root, deep_readings_path, public_readings_path, deep_ledger_path, last_refresh):
    dr_raw, dr_status = _load_json_dict(deep_readings_path)
    source_used = 'deep-readings.json'
    if dr_status != 'ok':
        pub_path = public_readings_path or _find_public_readings_file(root)
        pub_raw, pub_status = _load_public_readings_js(pub_path)
        if pub_status == 'ok':
            dr_raw = pub_raw
            dr_status = 'fallback_public'
            source_used = pub_path.name if pub_path else 'public_readings'
        elif dr_status == 'missing' and pub_status != 'missing':
            dr_status = pub_status

    dr_ledger_raw, dr_ledger_status = _load_json_dict(deep_ledger_path)

    lr_dr = (last_refresh.get('deepReadings')
             if isinstance(last_refresh, dict) and isinstance(last_refresh.get('deepReadings'), dict)
             else {})

    total_openable = None
    raw_inventory = None
    pub_status_obj = {}
    raw_status = {}
    validation_mode = None

    if dr_raw is not None:
        raw_items = dr_raw.get('items')
        raw_status = dr_raw.get('status') if isinstance(dr_raw.get('status'), dict) else {}
        if not isinstance(raw_items, list):
            dr_status = 'invalid_format'
        else:
            raw_inventory = len(raw_items)
            if source_used == 'deep-readings.json':
                try:
                    with contextlib.redirect_stderr(io.StringIO()):
                        pub = public_readings(dr_raw)
                    total_openable = len(pub.get('items', []))
                    pub_status_obj = pub.get('status', {})
                    validation_mode = 'public_readings'
                except (ReadingError, KeyError, TypeError, ValueError):
                    dict_items = [i for i in raw_items if isinstance(i, dict)]
                    with contextlib.redirect_stderr(io.StringIO()):
                        deduped = dedupe_by_pmcid(dict_items) if all('pmcid' in i for i in dict_items) else dict_items
                    total_openable = len(deduped)
                    pub_status_obj = public_status(raw_status, deduped)
                    validation_mode = 'structural_fallback'
            else:
                dict_items = [i for i in raw_items if isinstance(i, dict)]
                with contextlib.redirect_stderr(io.StringIO()):
                    deduped = dedupe_by_pmcid(dict_items) if all('pmcid' in i for i in dict_items) else dict_items
                total_openable = len(deduped)
                pub_status_obj = public_status(raw_status, deduped)
                validation_mode = 'public_bundle'

    day = pub_status_obj.get('day') or raw_status.get('day') or lr_dr.get('day')
    target = pub_status_obj.get('target') if isinstance(pub_status_obj.get('target'), int) else (
        raw_status.get('target') if isinstance(raw_status.get('target'), int) else lr_dr.get('target')
    )
    today_added = pub_status_obj.get('completed') if isinstance(pub_status_obj.get('completed'), int) else (
        lr_dr.get('completed') if isinstance(lr_dr.get('completed'), int) else 0
    )
    state = pub_status_obj.get('state') or lr_dr.get('state') or 'unavailable'
    reason = pub_status_obj.get('reason') if 'reason' in pub_status_obj else (lr_dr.get('reason') or '')

    ledger_day_info = {'day': day, 'attempts': 0, 'states': {}}
    if dr_ledger_raw is not None:
        days = dr_ledger_raw.get('days')
        if not isinstance(days, dict):
            dr_ledger_status = 'invalid_format'
        else:
            chosen_day = day if (isinstance(day, str) and day in days) else (max(days.keys()) if days else day)
            rows = days.get(chosen_day) if chosen_day else []
            if isinstance(rows, list):
                state_counts = collections.Counter(
                    r.get('state') for r in rows if isinstance(r, dict) and isinstance(r.get('state'), str)
                )
                ledger_day_info = {
                    'day': chosen_day,
                    'attempts': len(rows),
                    'states': dict(sorted(state_counts.items())),
                }

    info = {
        'day': day,
        'target': target,
        'completed': today_added,
        'todayAdded': today_added,
        'totalOpenable': total_openable,
        'rawInventoryCount': raw_inventory,
        'state': state,
        'reason': reason,
        'rawState': raw_status.get('state'),
        'rawReason': raw_status.get('reason'),
        'errorCodes': raw_status.get('errorCodes') if isinstance(raw_status.get('errorCodes'), list) else [],
        'completeWithZeroToday': bool(state == 'complete' and today_added == 0),
        'source': source_used if dr_status in ('ok', 'fallback_public') else ('last-refresh' if lr_dr else 'none'),
        'validationMode': validation_mode,
        'ledgerDay': ledger_day_info,
    }
    return info, dr_status, dr_ledger_status


def _evaluate_alerts(inputs_status, board_info, ledger_info, last_step, blockers_by_task, deep_info,
                     coverage_threshold, validation_fail_threshold):
    rules = []
    severities = []

    def add_rule(name, level):
        if name not in rules:
            rules.append(name)
        severities.append(level)

    bad_critical = [k for k in CRITICAL_INPUTS if inputs_status[k] != 'ok']
    bad_secondary = [k for k in ('deepReadings', 'deepReadingLedger') if inputs_status[k] not in ('ok', 'fallback_public')]
    if bad_critical:
        add_rule('input_degraded', 'alert')
    elif bad_secondary:
        add_rule('deep_readings_input_degraded', 'warn')

    selected = board_info['selected']
    cov = board_info['coverage']
    rates = board_info['coverageRates']
    if selected == 0:
        if inputs_status['weeklyBoard'] == 'ok':
            add_rule('weekly_board_empty', 'alert')
    else:
        if all(cov[t] == 0 for t in TASKS):
            add_rule('weekly_coverage_zero', 'alert')
        elif any((rates[t] or 0.0) < coverage_threshold for t in TASKS):
            add_rule('weekly_coverage_below_threshold', 'warn')

    categories = {blockers_by_task[t]['category'] for t in TASKS}
    if 'paused' in categories or 'uncertain' in categories or ledger_info['pausedGlobal'] or ledger_info['pausedTasks']:
        add_rule('generation_paused', 'alert')
    if 'budget' in categories or ledger_info['budget']['exhausted']:
        add_rule('generation_budget_exhausted', 'alert')
    if last_step.get('exitCode') not in (None, 0):
        add_rule('week_precompute_step_failed', 'alert')
    if 'validation' in categories:
        add_rule('generation_blocked_by_validation', 'warn')
    if 'not_requested' in categories and not (categories & {'paused', 'uncertain', 'budget'}):
        add_rule('generation_not_requested', 'warn')

    val = ledger_info['validation']
    if (val['validated'] + val['rejected']) > 0 and val['failureRate'] > validation_fail_threshold:
        add_rule('validation_failure_rate_high', 'warn')

    dr_state = deep_info.get('state')
    dr_target = deep_info.get('target')
    dr_today = deep_info.get('todayAdded')
    if dr_state not in ('complete', 'unavailable', None):
        add_rule('deep_readings_generation_failed', 'alert')
    elif isinstance(dr_target, int) and dr_target > 0 and isinstance(dr_today, int) and dr_today < dr_target:
        add_rule('deep_readings_today_below_target', 'warn')

    alert_level = 'alert' if 'alert' in severities else ('warn' if 'warn' in severities else 'ok')
    summary = _build_chinese_summary(
        alert_level, inputs_status, board_info, ledger_info, last_step, blockers_by_task, deep_info,
        coverage_threshold, validation_fail_threshold
    )
    return alert_level, rules, summary


def _build_chinese_summary(alert_level, inputs_status, board_info, ledger_info, last_step, blockers_by_task,
                           deep_info, coverage_threshold, validation_fail_threshold):
    parts = []
    selected = board_info['selected']
    cov = board_info['coverage']
    if inputs_status['weeklyBoard'] != 'ok' and selected == 0:
        parts.append('周榜输入不可用（状态：' + inputs_status['weeklyBoard'] + '）')
    elif selected == 0:
        parts.append('近7天榜入选 0 篇')
    elif all(cov[t] == 0 for t in TASKS):
        parts.append(f'近7天榜 {selected} 篇中三项 AI 预生成覆盖全为 0（题名 {cov["title"]}/{selected}）')
    elif board_info['fullyPreparedPapers'] < selected:
        parts.append(
            f'近7天榜 {selected} 篇覆盖低于目标（完全齐备 {board_info["fullyPreparedPapers"]}/{selected}，'
            f'译文 {cov["translate"]}、结构 {cov["study"]}、速览 {cov["quicklook"]}）'
        )
    else:
        parts.append(f'近7天榜 {selected} 篇三项预生成全部齐备')

    pause_reasons = []
    for t in TASKS:
        if blockers_by_task[t]['category'] in ('paused', 'uncertain', 'budget', 'validation'):
            for r in blockers_by_task[t]['reasons']:
                if r not in pause_reasons:
                    pause_reasons.append(r)
    if pause_reasons:
        step_note = f'，最近预生成步骤 exitCode={last_step["exitCode"]}' if last_step.get('exitCode') not in (None, 0) else ''
        parts.append('生成被阻塞（' + '、'.join(pause_reasons) + step_note + '）')
    elif last_step.get('exitCode') not in (None, 0):
        parts.append(f'最近预生成步骤失败（exitCode={last_step["exitCode"]}）')
    elif any(blockers_by_task[t]['category'] == 'not_requested' for t in TASKS):
        parts.append('部分任务未发起本次预生成请求')

    val = ledger_info['validation']
    denom = val['validated'] + val['rejected']
    if denom > 0 and val['failureRate'] > validation_fail_threshold:
        pct = round(val['failureRate'] * 100, 1)
        parts.append(f'账本校验失败率 {pct}% 高于阈值（rejected={val["rejected"]}、validated={val["validated"]}、taskFailures={val["taskFailures"]}）')

    openable = deep_info.get('totalOpenable')
    openable_txt = f'{openable} 篇' if isinstance(openable, int) else '未知'
    today_added = deep_info.get('todayAdded', 0)
    target = deep_info.get('target')
    target_txt = str(target) if isinstance(target, int) else '?'
    if deep_info.get('state') not in ('complete', 'unavailable', None):
        parts.append(f'全文精读异常（state={deep_info["state"]}，存量可打开 {openable_txt}，当日新增 {today_added}/{target_txt} 篇）')
    elif isinstance(target, int) and today_added < target:
        parts.append(f'全文精读存量可打开 {openable_txt}，当日新增 {today_added}/{target_txt} 篇低于目标（state={deep_info.get("state")}）')
    else:
        parts.append(f'全文精读存量可打开 {openable_txt}、当日新增 {today_added}/{target_txt} 篇')

    if inputs_status['weekLedger'] != 'ok' or inputs_status['lastRefresh'] != 'ok':
        bad = [k for k in ('lastRefresh', 'weekLedger') if inputs_status[k] != 'ok']
        parts.append('部分输入文件缺失或损坏（' + ','.join(bad) + '）')

    prefix = {'ok': '正常：', 'warn': '注意：', 'alert': '告警：'}[alert_level]
    return prefix + '；'.join(parts) + '。'


def build_summary(
    *,
    root=ROOT,
    last_refresh_path=None,
    weekly_board_path=None,
    week_ledger_path=None,
    deep_reading_ledger_path=None,
    deep_readings_path=None,
    public_readings_path=None,
    coverage_threshold=DEFAULT_COVERAGE_THRESHOLD,
    validation_fail_threshold=DEFAULT_VALIDATION_FAIL_THRESHOLD,
    attempt_limit=wpb.MAX_ATTEMPTS,
    output_limit=wpb.MAX_OUTPUT_TOKENS,
):
    root = Path(root)
    lr_path = Path(last_refresh_path) if last_refresh_path else root / 'docs/last-refresh.json'
    wb_path = Path(weekly_board_path) if weekly_board_path else root / 'data/weekly-board.json'
    wl_path = Path(week_ledger_path) if week_ledger_path else root / 'data/week-precompute-ledger.json'
    drl_path = Path(deep_reading_ledger_path) if deep_reading_ledger_path else root / 'data/deep-reading-ledger.json'
    dr_path = Path(deep_readings_path) if deep_readings_path else root / 'data/deep-readings.json'
    pub_path = Path(public_readings_path) if public_readings_path else None

    last_refresh, lr_status = _load_json_dict(lr_path)
    weekly_board, wb_status = _load_json_dict(wb_path)
    week_ledger, wl_status = _load_json_dict(wl_path)

    report_day = _utc_day_from_iso(
        (last_refresh.get('startedAt') or last_refresh.get('finishedAt'))
        if isinstance(last_refresh, dict) else ''
    )
    last_step = _extract_last_precompute_step(last_refresh)
    board_info = _analyze_weekly_board(weekly_board, last_refresh)
    ledger_info = _analyze_week_ledger(week_ledger, board_info['_missingKeys'], report_day, attempt_limit, output_limit)
    blockers_by_task = _build_blockers_by_task(board_info, ledger_info, last_refresh, last_step)
    generation_blocker = _build_generation_blocker(board_info, ledger_info, last_step, last_refresh, blockers_by_task)
    deep_info, dr_status, drl_status = _analyze_deep_readings(root, dr_path, pub_path, drl_path, last_refresh)

    inputs_status = {
        'lastRefresh': lr_status,
        'weeklyBoard': wb_status,
        'weekLedger': wl_status,
        'deepReadings': dr_status,
        'deepReadingLedger': drl_status,
    }
    alert_level, triggered_rules, summary_zh = _evaluate_alerts(
        inputs_status, board_info, ledger_info, last_step, blockers_by_task, deep_info,
        coverage_threshold, validation_fail_threshold
    )

    return {
        'schemaVersion': 1,
        'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
        'sourceGeneratedAt': {
            'lastRefreshFinishedAt': last_refresh.get('finishedAt') if isinstance(last_refresh, dict) else None,
            'weeklyBoardGeneratedAt': board_info['generatedAt'],
        },
        'alertLevel': alert_level,
        'triggeredRules': triggered_rules,
        'summary': summary_zh,
        'inputs': inputs_status,
        'weeklySelected': board_info['selected'],
        'coverage': board_info['coverage'],
        'coverageRates': board_info['coverageRates'],
        'fullyPreparedPapers': board_info['fullyPreparedPapers'],
        'partialPapers': board_info['partialPapers'],
        'pendingPapers': board_info['pendingPapers'],
        'incompletePapers': board_info['incompletePapers'],
        'pendingFraction': board_info['pendingFraction'],
        'window': board_info['window'],
        'weekPrecomputeExitCode': last_step.get('exitCode'),
        'lastPrecomputeStep': last_step,
        'generationBlocker': generation_blocker,
        'blockersByTask': blockers_by_task,
        'validation': ledger_info['validation'],
        'budget': ledger_info['budget'],
        'resolvedPausesCount': ledger_info['resolvedPausesCount'],
        'deepReadings': deep_info,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT, help='Workspace/snapshot root directory')
    parser.add_argument('--last-refresh', type=Path, default=None, help='Path to docs/last-refresh.json')
    parser.add_argument('--weekly-board', type=Path, default=None, help='Path to data/weekly-board.json')
    parser.add_argument('--week-ledger', type=Path, default=None, help='Path to data/week-precompute-ledger.json')
    parser.add_argument('--deep-reading-ledger', type=Path, default=None, help='Path to data/deep-reading-ledger.json')
    parser.add_argument('--deep-readings', type=Path, default=None, help='Path to data/deep-readings.json')
    parser.add_argument('--public-readings', type=Path, default=None, help='Path to public/assets/data-readings.*.js')
    parser.add_argument('--coverage-threshold', type=float, default=DEFAULT_COVERAGE_THRESHOLD)
    parser.add_argument('--validation-fail-threshold', type=float, default=DEFAULT_VALIDATION_FAIL_THRESHOLD)
    parser.add_argument('--out', type=Path, default=None, help='Write JSON summary to file instead of stdout')
    args = parser.parse_args(argv)

    result = build_summary(
        root=args.root,
        last_refresh_path=args.last_refresh,
        weekly_board_path=args.weekly_board,
        week_ledger_path=args.week_ledger,
        deep_reading_ledger_path=args.deep_reading_ledger,
        deep_readings_path=args.deep_readings,
        public_readings_path=args.public_readings,
        coverage_threshold=args.coverage_threshold,
        validation_fail_threshold=args.validation_fail_threshold,
    )
    rendered = json.dumps(result, ensure_ascii=False, indent=2) + '\n'
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered, encoding='utf-8')
    else:
        sys.stdout.write(rendered)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
