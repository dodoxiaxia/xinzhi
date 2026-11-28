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
import re
import sys
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from daily_fulltext import ReadingError, SECTION_KEYS, deep_reading_scope, dedupe_by_pmcid, public_readings, public_status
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
SAFE_TIMEZONES = frozenset({'Asia/Shanghai', 'UTC'})
SHANGHAI_TZ = dt.timezone(dt.timedelta(hours=8))
SAFE_STEP_SCRIPTS = frozenset({
    'scripts/week_precompute.py',
    'scripts/week_precompute.py --run',
    'scripts/week_precompute.py --run --provider configured',
    'scripts/week_precompute.py --run --provider runtime',
    'scripts/week_precompute.py --read-runtime-cache',
})
SAFE_STEP_OUTCOMES = frozenset({
    'not_requested_fast',
    'not_reached',
    'skipped',
    'returned_without_generation_guarantee',
    'failed',
    'unknown',
})
KNOWN_REQUEST_STATUSES = frozenset({
    'started',
    'failed_or_uncertain',
    'validated',
    'recovered_existing_cache',
    'rejected',
    'abandoned',
})
SAFE_DEEP_READING_STATES = frozenset({
    'complete',
    'pending',
    'partial',
    'waiting',
    'cached',
    'unavailable',
    'unknown',
})
SAFE_DEEP_READING_LEDGER_STATES = frozenset({
    'started',
    'validated',
    'invalid',
    'failed',
    'unknown',
})
SAFE_DEEP_READING_REASONS = frozenset({
    'validation_or_fulltext_shortfall',
    'prior_attempt_uncertain',
    'provider_failed_today',
    'time_budget',
    'redirect_blocked',
    'source_unavailable',
    'source_too_large',
    'invalid_fulltext_xml',
    'unsupported_article_type',
    'fulltext_identity_mismatch',
    'fulltext_title_mismatch',
    'fulltext_body_missing',
    'incomplete_fulltext',
    'fulltext_over_input_limit',
    'unrecoverable_text_artifact',
    'invalid_output',
    'invalid_title_translation',
    'missing_reading_sections',
    'invalid_evidence',
    'quote_not_in_fulltext',
    'invalid_section',
    'unsupported_number',
    'private_pdf_output_contains_source',
    'model_not_configured',
    'model_response_too_large',
    'model_output_incomplete',
    'model_unavailable',
    'checkpoint_not_configured',
    'checkpoint_blocked',
    'checkpoint_write_failed',
    'checkpoint_invalid_ref',
    'checkpoint_concurrent_update',
    'checkpoint_uncertain',
    'durable_checkpoint_required',
    'invalid_reading_store',
    'invalid_reading_ledger',
    'invalid_wanted_list',
    'invalid_reading_identity',
    'invalid_reading_provenance',
    'invalid_reading_scope',
    'invalid_public_reading_field',
    'wanted_state_visibility_unconfirmed',
    'pre_model_crash',
    'discovery_unavailable',
    'unknown',
})
SAFE_WEEK_REASONS = frozenset({
    # Model / transport / runtime errors
    'model_output_invalid',
    'model_output_truncated',
    'model_output_incomplete',
    'model_output_empty',
    'model_output_json',
    'model_output_shape',
    'model_output_blocked',
    'model_context_limit',
    'model_provider_network',
    'model_response_json',
    'model_response_too_large',
    'model_timeout',
    'model_redirect',
    'model_fetch_dns',
    'model_fetch_tls',
    'model_fetch_connection',
    'model_fetch_transport',
    'model_attempt_accounting',
    'model_attempt_cap',
    'model_endpoint_invalid',
    'model_endpoint_insecure',
    'model_failed',
    'model_not_configured',
    'model_unavailable',
    'provider_transport_error',
    'provider_rate_limit',
    'provider_auth',
    'provider_unavailable',
    'provider_or_output_error',
    'provider_budget',
    'http_error',
    'response_too_large',
    'response_invalid',
    'transport_error',
    'redirect_blocked',
    'runtime_error',
    'processing_failed',
    'source_or_cache_identity_mismatch',
    'source_response_invalid',
    'source_identity_mismatch',
    'source_title_mismatch',
    'source_processing_failed',
    'task_timeout',
    'task_cancelled',
    # Preflight / configuration blockers
    'paid_ci_requires_durable_checkpoint',
    'invalid_existing_model_configuration',
    'missing_existing_model_configuration',
    'unsafe_existing_endpoint',
    'utc_day_changed',
    'batch_lock_exists',
    'invalid_checkpoint_format',
    # Budget errors
    'unknown_runtime_task',
    'invalid_pause',
    'invalid_attempt_limit',
    'invalid_output_limit',
    'invalid_daily_ledger',
    'invalid_attempt_accounting',
    'output_budget_unreconciled',
    'invalid_output_accounting',
    'invalid_request_accounting',
    'paid_work_paused',
    'uncertain_prior_attempt',
    'inconsistent_budget_accounting',
    'existing_daily_attempt_budget_exhausted',
    'existing_daily_output_token_budget_exhausted',
    'invalid_requested_output',
    'legacy_output_budget_unreconciled',
    # Checkpoint errors
    'checkpoint_transport_uncertain',
    'checkpoint_redirect_blocked',
    'checkpoint_invalid_api_path',
    'checkpoint_response_too_large',
    'checkpoint_transport_failed',
    'checkpoint_local_head_failed',
    'checkpoint_existing_token_missing',
    'checkpoint_invalid_git_sha',
    'checkpoint_invalid_json',
    'checkpoint_invalid_ledger',
    'checkpoint_invalid_request',
    'checkpoint_restore_required',
    'checkpoint_instance_blocked',
    'checkpoint_too_large',
    'checkpoint_ref_changed',
    'checkpoint_ref_conflict',
    'checkpoint_blob_write_mismatch',
    'checkpoint_ref_update_uncertain',
    'checkpoint_new_reservation_required',
    'checkpoint_paid_work_paused',
    'checkpoint_uncertain_prior_attempt',
    'checkpoint_one_reservation_required',
    'checkpoint_usage_cannot_change',
    'checkpoint_unowned_status_transition',
    'checkpoint_cached_result_cannot_change',
    'checkpoint_unattributed_reservation',
    'checkpoint_pause_cannot_be_cleared',
    'checkpoint_cache_key_conflict',
    'checkpoint_incomplete_tree',
    'checkpoint_cache_without_ledger',
    'checkpoint_invalid_blob',
    'checkpoint_invalid_public_cache',
    'checkpoint_history_cannot_be_removed',
    'checkpoint_reservation_cannot_change',
    'checkpoint_invalid_repository',
    'checkpoint_invalid_pause',
    'checkpoint_invalid_cache',
    'checkpoint_invalid_request_id',
    'checkpoint_unaccounted_request',
    'checkpoint_duplicate_request',
    'checkpoint_missing_dependency',
    'checkpoint_instance_blocked',
    'checkpoint_authentication_failed',
    'checkpoint_access_or_rate_limit',
    'checkpoint_rate_limited',
    'checkpoint_http_failed',
    'checkpoint_invalid_state_ref',
    'checkpoint_already_restored',
    'checkpoint_commit_mismatch',
    'checkpoint_invalid_commit_tree',
    'checkpoint_invalid_tree',
    'checkpoint_invalid_checkpoint_path',
    'checkpoint_ledger_merge_failed',
    'checkpoint_request_cannot_be_removed',
    # Evidence / validation errors
    'evidence_validation_failed',
    'evidence_validation_rejected',
    'unrecognized',
    'invalid',
    'invalid_shape',
    'invalid_length_or_lang',
    'invalid_title',
    'invalid_study_shape',
    'invalid_study_papers',
    'invalid_study_id',
    'invalid_study_field',
    'invalid_study_evidence_id',
    'invalid_study_unknown',
    'invalid_study_quote_length',
    'invalid_study_numeric_notation',
    'study_repair_insufficient',
    'model_not_object',
    'invalid_findings',
    'invalid_finding_shape',
    'invalid_quicklook_shape',
    'quicklook_repair_insufficient',
    'quote_not_in_abstract',
    'numbers_not_in_abstract',
    'numbers_not_in_source',
    'numbers_missing_from_translation',
    'invalid_field_title_zh',
    'invalid_field_one_line',
    'invalid_field_design',
    'invalid_field_limits',
    'invalid_field_why_read',
    'invalid_task',
    'not_object',
    'invalid_theme',
    'invalid_compare',
    'invalid_caveat',
    'invalid_questions',
    'invalid_papers',
    'invalid_paper_item',
    # Summary attribution reasons & step outcomes
    'max_task_rejections_reached',
    'abandoned_by_owner',
    'insufficient_evidence',
    'not_requested_fast',
    'not_reached',
    'skipped',
    'returned_without_generation_guarantee',
    'failed',
    'missing_without_ledger_pause',
    'unknown',
})
_HTTP_PREFIX_RE = re.compile(r'^(?:provider_http|model_http)_[1-5]\d{2}$')
_HTTP_COLON_RE = re.compile(r'^http_[1-5]\d{2}:([a-z0-9_]+)$')
_STEP_EXIT_RE = re.compile(r'^step_exit_-?\d{1,4}$')
_ISO_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
_ISO_TIMESTAMP_RE = re.compile(r'^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$')


def _is_valid_iso_date(value):
    if not isinstance(value, str) or not _ISO_DATE_RE.fullmatch(value):
        return False
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _safe_iso_date(value):
    return value if _is_valid_iso_date(value) else None


def _safe_iso_timestamp(value):
    if not isinstance(value, str) or not _ISO_TIMESTAMP_RE.fullmatch(value):
        return None
    try:
        dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return value


def _sanitize_week_reason(value):
    if not isinstance(value, str) or not value:
        return 'unknown'
    if value in SAFE_WEEK_REASONS or _HTTP_PREFIX_RE.fullmatch(value) or _STEP_EXIT_RE.fullmatch(value):
        return value
    m = _HTTP_COLON_RE.fullmatch(value)
    if m and m.group(1) in SAFE_WEEK_REASONS:
        return value
    return 'unknown'


def _dedupe_sanitized(values, sanitizer):
    out = []
    for item in values:
        safe = sanitizer(item)
        if safe not in out:
            out.append(safe)
    return out


def _sanitize_step_script(value):
    if value is None:
        return None
    if isinstance(value, str) and value in SAFE_STEP_SCRIPTS:
        return value
    return 'unknown'


def _sanitize_step_outcome(value):
    if value is None:
        return None
    if isinstance(value, str) and value in SAFE_STEP_OUTCOMES:
        return value
    return 'unknown'


def _sanitize_deep_state(value):
    if isinstance(value, str) and value in SAFE_DEEP_READING_STATES:
        return value
    return 'unknown'


def _sanitize_deep_reason(value, *, allow_empty=True):
    if value == '' and allow_empty:
        return ''
    if isinstance(value, str) and value in SAFE_DEEP_READING_REASONS:
        return value
    return 'unknown'


def _validate_last_refresh(data):
    if not isinstance(data, dict):
        return False
    steps = data.get('steps')
    if 'steps' in data and steps is not None:
        if not isinstance(steps, list) or any(not isinstance(s, dict) for s in steps):
            return False
    wc = data.get('weeklyContent')
    if 'weeklyContent' in data and wc is not None:
        if not isinstance(wc, dict):
            return False
        gen = wc.get('generationStep')
        if 'generationStep' in wc and gen is not None and not isinstance(gen, dict):
            return False
    dr = data.get('deepReadings')
    if 'deepReadings' in data and dr is not None and not isinstance(dr, dict):
        return False
    return True


def _validate_weekly_board(data):
    if not isinstance(data, dict):
        return False
    items = data.get('items')
    if not isinstance(items, list):
        return False
    for row in items:
        if not isinstance(row, dict):
            return False
        if not any(isinstance(row.get(k), str) and bool(row.get(k)) for k in ('paperID', 'id', 'title')):
            return False
    for key in ('window', 'run', 'coverage'):
        if key in data and data[key] is not None and not isinstance(data[key], dict):
            return False
    return True


def _has_valid_pause_fields(scope):
    """Match week_precompute_checkpoint._pause_reasons validation for pause fields."""
    if not isinstance(scope, dict):
        return False
    reasons = scope.get('pauseReasons', [])
    paused = scope.get('paused')
    tasks = scope.get('pausedTasks', {})
    if tasks is None:
        tasks = {}
    if (not isinstance(reasons, list) or any(not isinstance(r, str) for r in reasons)
            or (paused is not None and not isinstance(paused, str))
            or type(tasks) is not dict
            or any(task not in TASKS or not isinstance(reason, str) or not reason
                   for task, reason in tasks.items())):
        return False
    return True


def _validate_week_ledger(data):
    if not isinstance(data, dict):
        return False
    days = data.get('days')
    if not isinstance(days, dict):
        return False
    if not _has_valid_pause_fields(data):
        return False
    if 'resolvedPauses' in data and data['resolvedPauses'] is not None and not isinstance(data['resolvedPauses'], list):
        return False
    for day, daily in days.items():
        if not _is_valid_iso_date(day) or not isinstance(daily, dict):
            return False
        if not _has_valid_pause_fields(daily):
            return False
        reqs = daily.get('requests')
        if not isinstance(reqs, list):
            return False
        for row in reqs:
            if not isinstance(row, dict) or row.get('status') not in KNOWN_REQUEST_STATUSES:
                return False
            if 'taskFailures' in row and row['taskFailures'] is not None and not isinstance(row['taskFailures'], dict):
                return False
    return True


def _validate_deep_reading_ledger(data):
    if not isinstance(data, dict):
        return False
    days = data.get('days')
    if not isinstance(days, dict):
        return False
    for day, rows in days.items():
        if not _is_valid_iso_date(day) or not isinstance(rows, list):
            return False
        for row in rows:
            if (not isinstance(row, dict)
                    or not isinstance(row.get('identity'), str) or not row['identity']
                    or not isinstance(row.get('state'), str) or not row['state']):
                return False
    return True


def _valid_reading_sections(sections):
    if not isinstance(sections, dict) or set(sections.keys()) != set(SECTION_KEYS):
        return False
    for key in SECTION_KEYS:
        block = sections.get(key)
        if not isinstance(block, dict):
            return False
        text = block.get('text')
        evidence = block.get('evidence')
        if not isinstance(text, str) or not text.strip():
            return False
        if not isinstance(evidence, list) or not evidence:
            return False
    return True


def _load_reading_shard_items(shard_path, month):
    if shard_path is None or not shard_path.is_file():
        return None
    try:
        text = shard_path.read_text(encoding='utf-8')
        marker = f'window.XINZHI_READING_SHARDS[{json.dumps(month)}]='
        idx = text.find(marker)
        if idx < 0:
            return None
        payload_raw = text[idx + len(marker):].lstrip()
        data, _ = json.JSONDecoder().raw_decode(payload_raw)
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get('items'), dict):
        return None
    return data['items']


def _project_public_readings_bundle(pub_raw, pub_path):
    if not isinstance(pub_raw, dict):
        return None, {}, False
    raw_items = pub_raw.get('items')
    raw_status = pub_raw.get('status')
    if not isinstance(raw_items, list):
        return None, {}, False
    if 'status' in pub_raw and raw_status is not None and not isinstance(raw_status, dict):
        return None, {}, False
    raw_status = raw_status if isinstance(raw_status, dict) else {}
    shards = pub_raw.get('shards')
    if 'shards' in pub_raw and shards is not None:
        if not isinstance(shards, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in shards.items()):
            return None, {}, False
    shard_cache = {}
    valid_items = []
    for item in raw_items:
        if not isinstance(item, dict):
            return None, {}, False
        pmcid = item.get('pmcid')
        published_on = item.get('publishedOn')
        if not isinstance(pmcid, str) or not re.fullmatch(r'PMC\d+', pmcid):
            return None, {}, False
        if not _is_valid_iso_date(published_on):
            return None, {}, False
        if 'title' in item and (not isinstance(item['title'], str) or not item['title'].strip()):
            return None, {}, False
        has_body = _valid_reading_sections(item.get('sections'))
        if not has_body and isinstance(shards, dict):
            month = published_on[:7]
            rel = shards.get(month)
            if isinstance(rel, str) and rel:
                if month not in shard_cache:
                    shard_path = (pub_path.parent.parent / rel) if pub_path is not None else None
                    shard_cache[month] = _load_reading_shard_items(shard_path, month)
                shard_items = shard_cache[month]
                if isinstance(shard_items, dict) and _valid_reading_sections(shard_items.get(pmcid)):
                    has_body = True
        if not has_body:
            return None, {}, False
        valid_items.append(item)

    in_scope = [
        i for i in valid_items
        if i.get('scope') == 'public-fulltext-body'
        and i.get('humanReviewed') is False
        and ('title' not in i or deep_reading_scope(i['title']))
    ]
    with contextlib.redirect_stderr(io.StringIO()):
        deduped = dedupe_by_pmcid(in_scope)
    status_in = {}
    if _is_valid_iso_date(raw_status.get('day')):
        status_in['day'] = raw_status['day']
    if type(raw_status.get('target')) is int and raw_status['target'] >= 0:
        status_in['target'] = raw_status['target']
    if type(raw_status.get('completed')) is int and raw_status['completed'] >= 0:
        status_in['completed'] = raw_status['completed']
    if isinstance(raw_status.get('state'), str):
        status_in['state'] = raw_status['state']
    if isinstance(raw_status.get('reason'), str):
        status_in['reason'] = raw_status['reason']
    return deduped, public_status(status_in, deduped), True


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


def _parse_iso_utc(value):
    if not isinstance(value, str) or not _ISO_TIMESTAMP_RE.fullmatch(value):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def _utc_day_from_iso(value):
    if _is_valid_iso_date(value):
        return value
    parsed = _parse_iso_utc(value)
    if parsed is None:
        return None
    return parsed.date().isoformat()


def _shanghai_day_from_iso(value):
    if _is_valid_iso_date(value):
        return value
    parsed = _parse_iso_utc(value)
    if parsed is None:
        return None
    return parsed.astimezone(SHANGHAI_TZ).date().isoformat()


def _find_last_precompute_run_step(last_refresh):
    if not isinstance(last_refresh, dict):
        return None
    steps = last_refresh.get('steps') if isinstance(last_refresh.get('steps'), list) else []
    run_steps = [
        s for s in steps
        if isinstance(s, dict) and isinstance(s.get('script'), str)
        and (s['script'] == 'scripts/week_precompute.py --run'
             or s['script'].startswith('scripts/week_precompute.py --run '))
    ]
    return run_steps[-1] if run_steps else None


def _extract_step_blocker(step, exit_code):
    if not isinstance(step, dict):
        return None
    if 'blocker' in step:
        raw_b = step.get('blocker')
        if raw_b not in (None, ''):
            return _sanitize_week_reason(raw_b)
        return None
    tail = step.get('tail')
    if isinstance(tail, str) and tail.strip():
        try:
            parsed = json.loads(tail)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            run_obj = parsed.get('run') if isinstance(parsed.get('run'), dict) else None
            if run_obj is not None and 'blocker' in run_obj:
                raw_b = run_obj.get('blocker')
                return None if raw_b in (None, '') else _sanitize_week_reason(raw_b)
            if 'blocker' in parsed:
                raw_b = parsed.get('blocker')
                return None if raw_b in (None, '') else _sanitize_week_reason(raw_b)
        run_match = None
        for m in re.finditer(r'"run"\s*:\s*\{', tail):
            run_match = m
        if run_match is not None:
            brace_idx = tail.find('{', run_match.start())
            try:
                run_obj, _ = json.JSONDecoder().raw_decode(tail[brace_idx:])
            except ValueError:
                run_obj = None
            if isinstance(run_obj, dict) and 'blocker' in run_obj:
                raw_b = run_obj.get('blocker')
                return None if raw_b in (None, '') else _sanitize_week_reason(raw_b)
        # ci_daily stores stdout[-300:], so the left side may be sliced while the closing '}' is intact.
        if tail.rstrip().endswith('}'):
            matches = list(re.finditer(r'"blocker"\s*:\s*(null|"([^"\\]*)")\s*(?:,|})', tail))
            if matches:
                last_m = matches[-1]
                if last_m.group(1) == 'null':
                    return None
                val = last_m.group(2)
                return None if val == '' else _sanitize_week_reason(val)
    if exit_code not in (None, 0):
        return 'unknown'
    return None


def _extract_last_precompute_step(last_refresh):
    if not isinstance(last_refresh, dict):
        return {'script': None, 'exitCode': None, 'optional': None, 'outcome': None, 'blocker': None}
    chosen = _find_last_precompute_run_step(last_refresh)
    gen = ((last_refresh.get('weeklyContent') or {}).get('generationStep')
           if isinstance(last_refresh.get('weeklyContent'), dict) else None)
    if not isinstance(gen, dict):
        gen = {}
    if chosen is not None:
        raw_code = gen.get('exitCode') if 'exitCode' in gen and gen.get('exitCode') is not None else chosen.get('exitCode')
        exit_code = raw_code if type(raw_code) is int else None
        raw_optional = chosen.get('optional')
        raw_outcome = gen.get('outcome') if 'outcome' in gen and gen.get('outcome') is not None else chosen.get('outcome')
        return {
            'script': _sanitize_step_script(chosen.get('script')),
            'exitCode': exit_code,
            'optional': raw_optional if type(raw_optional) is bool else None,
            'outcome': _sanitize_step_outcome(raw_outcome),
            'blocker': _extract_step_blocker(chosen, exit_code),
        }
    raw_outcome = gen.get('outcome')
    if raw_outcome is None and last_refresh.get('fast') is True and isinstance(last_refresh.get('steps'), list):
        raw_outcome = 'not_requested_fast'
    raw_code = gen.get('exitCode')
    exit_code = raw_code if type(raw_code) is int else None
    return {
        'script': None,
        'exitCode': exit_code,
        'optional': None,
        'outcome': _sanitize_step_outcome(raw_outcome),
        'blocker': None,
    }


def _resolve_report_day(last_refresh, last_step, week_ledger, weekly_board):
    """Resolve the UTC report day aligned with week_precompute's generation step."""
    if not isinstance(last_refresh, dict):
        return None
    chosen = _find_last_precompute_run_step(last_refresh)
    if chosen is not None:
        for key in ('startedAt', 'executedAt', 'at', 'finishedAt'):
            step_dt = _parse_iso_utc(chosen.get(key))
            if step_dt is not None:
                return step_dt.date().isoformat()

    start_dt = _parse_iso_utc(last_refresh.get('startedAt'))
    end_dt = _parse_iso_utc(last_refresh.get('finishedAt'))
    start_day = start_dt.date().isoformat() if start_dt is not None else None
    end_day = end_dt.date().isoformat() if end_dt is not None else None

    days_map = week_ledger.get('days') if isinstance(week_ledger, dict) and isinstance(week_ledger.get('days'), dict) else {}
    step_ran = (
        chosen is not None
        and last_step.get('outcome') not in ('not_requested_fast', 'not_reached', 'skipped')
    )
    if step_ran and days_map and (start_dt is not None or end_dt is not None):
        matched_days = []
        win_start = start_dt if start_dt is not None else (end_dt - dt.timedelta(hours=12))
        win_end = end_dt if end_dt is not None else (start_dt + dt.timedelta(hours=12))
        for d in sorted(k for k in days_map if _is_valid_iso_date(k)):
            daily = days_map.get(d)
            if not isinstance(daily, dict) or not isinstance(daily.get('requests'), list):
                continue
            for row in daily['requests']:
                if not isinstance(row, dict):
                    continue
                at_dt = _parse_iso_utc(row.get('at'))
                if at_dt is not None and win_start <= at_dt <= win_end:
                    matched_days.append(d)
                    break
        if matched_days:
            return matched_days[-1]

    if start_day and end_day:
        if start_day == end_day:
            return end_day
        if days_map and end_day in days_map and start_day not in days_map:
            return end_day
        board_dt = _parse_iso_utc(weekly_board.get('generatedAt')) if isinstance(weekly_board, dict) else None
        if board_dt is not None and start_dt <= board_dt <= end_dt:
            return board_dt.date().isoformat()
        return end_day
    return end_day or start_day


def _analyze_weekly_board(board, last_refresh):
    fallback_wc = (last_refresh.get('weeklyContent')
                   if isinstance(last_refresh, dict) and isinstance(last_refresh.get('weeklyContent'), dict)
                   else {})
    items = board.get('items') if isinstance(board, dict) and isinstance(board.get('items'), list) else None
    missing_keys = {t: [] for t in TASKS}
    unidentifiable_missing = {t: 0 for t in TASKS}
    if items is not None:
        valid_items = [
            row for row in items
            if isinstance(row, dict) and any(isinstance(row.get(k), str) and bool(row.get(k)) for k in ('paperID', 'id', 'title'))
        ]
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
            valid_identity = isinstance(pid, str) and bool(pid) and isinstance(sh, str) and bool(sh)
            for t in TASKS:
                if not present[t]:
                    if valid_identity:
                        missing_keys[t].append((pid, sh))
                    else:
                        unidentifiable_missing[t] += 1
        window = board.get('window') if isinstance(board.get('window'), dict) else {}
        board_run = board.get('run') if isinstance(board.get('run'), dict) else {}
        generated_at = _safe_iso_timestamp(board.get('generatedAt'))
    else:
        selected = fallback_wc.get('selected') if _is_nonneg_int(fallback_wc.get('selected')) else 0
        cov_raw = (board.get('coverage') if isinstance(board, dict) and isinstance(board.get('coverage'), dict)
                   else fallback_wc.get('coverage') if isinstance(fallback_wc.get('coverage'), dict) else {})
        coverage = {k: (cov_raw.get(k) if _is_nonneg_int(cov_raw.get(k)) else 0)
                    for k in ('title', *TASKS)}
        fully_prepared = (fallback_wc.get('fullyPreparedPapers')
                          if _is_nonneg_int(fallback_wc.get('fullyPreparedPapers')) else 0)
        partial = (fallback_wc.get('partialPapers')
                   if _is_nonneg_int(fallback_wc.get('partialPapers')) else 0)
        pending = (fallback_wc.get('pendingPapers')
                   if _is_nonneg_int(fallback_wc.get('pendingPapers')) else max(0, selected - fully_prepared - partial))
        window = (fallback_wc.get('window') if isinstance(fallback_wc.get('window'), dict) else {})
        board_run = {}
        generated_at = None
        unidentifiable_missing = {t: max(0, selected - coverage[t]) for t in TASKS}

    safe_window = {}
    for k in ('start', 'end'):
        if k in window:
            safe_d = _safe_iso_date(window.get(k))
            if safe_d is not None:
                safe_window[k] = safe_d
    if 'days' in window and _is_nonneg_int(window.get('days')):
        safe_window['days'] = window['days']
    if 'timezone' in window:
        tz = window.get('timezone')
        safe_window['timezone'] = tz if isinstance(tz, str) and tz in SAFE_TIMEZONES else 'unknown'

    raw_blocker = board_run.get('blocker') if isinstance(board_run, dict) else None
    board_blocker = _sanitize_week_reason(raw_blocker) if raw_blocker not in (None, '') else None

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
        'window': safe_window,
        'boardRunBlocker': board_blocker,
        'generatedAt': generated_at,
        '_missingKeys': missing_keys,
        '_unidentifiableMissing': unidentifiable_missing,
    }


def _is_nonneg_int(value):
    return type(value) is int and value >= 0


def _summarize_requests(rows):
    counts = collections.Counter()
    task_failures_total = 0
    by_task = collections.Counter()
    by_code = collections.Counter()
    for row in rows if isinstance(rows, list) else []:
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
                safe_task = task if isinstance(task, str) and task in TASKS else 'unknown'
                by_task[safe_task] += 1
                raw_code = code.split(':', 1)[0] if isinstance(code, str) and code else ''
                by_code[_sanitize_week_reason(raw_code)] += 1
    validated = counts.get('validated', 0)
    rejected = counts.get('rejected', 0)
    denom = validated + rejected
    has_sample = denom > 0
    return {
        'validated': validated,
        'rejected': rejected,
        'abandoned': counts.get('abandoned', 0),
        'failedOrUncertain': counts.get('failed_or_uncertain', 0),
        'started': counts.get('started', 0),
        'recoveredExistingCache': counts.get('recovered_existing_cache', 0),
        'totalRequests': sum(counts.values()),
        'taskFailures': task_failures_total,
        'sampleCount': denom,
        'hasSample': has_sample,
        'sampleStatus': 'sampled' if has_sample else 'no_sample',
        'failureRate': round(rejected / denom, 4) if has_sample else None,
        'taskFailuresByTask': dict(sorted(by_task.items())),
        'taskFailuresByCode': dict(sorted(by_code.items())),
    }


def _check_budget_status(daily, attempt_limit, output_limit, *, day_present=False):
    if not _is_nonneg_int(attempt_limit) or attempt_limit > wpb.MAX_ATTEMPTS:
        return {
            'day': None,
            'reservedAttempts': 0,
            'attemptLimit': attempt_limit if _is_nonneg_int(attempt_limit) else 0,
            'reservedOutputTokens': 0,
            'outputTokenLimit': output_limit if _is_nonneg_int(output_limit) else 0,
            'attemptExhausted': False,
            'tokenExhausted': False,
            'exhausted': False,
            'accountingError': 'invalid_attempt_limit',
        }
    if not _is_nonneg_int(output_limit) or output_limit > wpb.MAX_OUTPUT_TOKENS:
        return {
            'day': None,
            'reservedAttempts': 0,
            'attemptLimit': attempt_limit,
            'reservedOutputTokens': 0,
            'outputTokenLimit': output_limit if _is_nonneg_int(output_limit) else 0,
            'attemptExhausted': False,
            'tokenExhausted': False,
            'exhausted': False,
            'accountingError': 'invalid_output_limit',
        }
    if not day_present and daily is None:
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
    if type(daily) is not dict:
        return {
            'day': None,
            'reservedAttempts': 0,
            'attemptLimit': attempt_limit,
            'reservedOutputTokens': 0,
            'outputTokenLimit': output_limit,
            'attemptExhausted': False,
            'tokenExhausted': False,
            'exhausted': False,
            'accountingError': 'invalid_daily_ledger',
        }
    attempts = daily.get('reservedAttempts')
    tokens = daily.get('reservedOutputTokens')
    requests = daily.get('requests')
    accounting_error = None
    if not _is_nonneg_int(attempts):
        accounting_error = 'invalid_attempt_accounting'
    elif 'reservedOutputTokens' not in daily:
        accounting_error = 'output_budget_unreconciled'
    elif not _is_nonneg_int(tokens):
        accounting_error = 'invalid_output_accounting'
    elif type(requests) is not list or any(
        type(row) is not dict or not isinstance(row.get('status'), str) or not row['status']
        for row in requests
    ):
        accounting_error = 'invalid_request_accounting'
    elif any(
        not _is_nonneg_int(row.get('reservedAttempts')) or not _is_nonneg_int(row.get('reservedOutputTokens'))
        for row in requests
    ):
        accounting_error = 'invalid_request_accounting'
    elif (
        sum(row['reservedAttempts'] for row in requests) > attempts
        or sum(row['reservedOutputTokens'] for row in requests) > tokens
    ):
        accounting_error = 'inconsistent_budget_accounting'
    elif daily.get('pausedTasks') is not None:
        paused = daily.get('pausedTasks')
        if type(paused) is not dict or any(
            task not in TASKS or not isinstance(reason, str) or not reason
            for task, reason in paused.items()
        ):
            accounting_error = 'invalid_pause'
    safe_attempts = attempts if _is_nonneg_int(attempts) else 0
    safe_tokens = tokens if _is_nonneg_int(tokens) else 0
    attempt_exhausted = safe_attempts >= attempt_limit
    token_exhausted = safe_tokens >= output_limit
    return {
        'reservedAttempts': safe_attempts,
        'attemptLimit': attempt_limit,
        'reservedOutputTokens': safe_tokens,
        'outputTokenLimit': output_limit,
        'attemptExhausted': attempt_exhausted,
        'tokenExhausted': token_exhausted,
        'exhausted': attempt_exhausted or token_exhausted,
        'accountingError': accounting_error,
    }


def _collect_request_records(days_map, sorted_days):
    abandoned_keys = set()
    current_rejections = collections.Counter()
    stale_rejections = collections.Counter()
    uncertain_keys = set()
    other_requested_keys = set()
    unknown_status_keys = set()
    for d in sorted_days:
        daily = days_map.get(d)
        if not isinstance(daily, dict):
            continue
        reqs = daily.get('requests')
        if not isinstance(reqs, list):
            continue
        for row in reqs:
            if not isinstance(row, dict):
                continue
            pid = row.get('paperID')
            sh = row.get('sourceHash')
            status = row.get('status')
            if not isinstance(pid, str) or not pid or not isinstance(sh, str) or not sh:
                continue
            row_tasks = wp.row_tasks(row)
            if status == 'abandoned':
                for task in row_tasks:
                    abandoned_keys.add((pid, sh, task))
            elif status == 'rejected':
                failed = row.get('taskFailures') if isinstance(row.get('taskFailures'), dict) and row.get('taskFailures') else None
                target_tasks = failed.keys() if failed else row_tasks
                target_set = {t for t in target_tasks if t in TASKS}
                if row.get('checkVersion') == wp.EVIDENCE_CHECK_VERSION:
                    for task in target_set:
                        current_rejections[(pid, sh, task)] += 1
                else:
                    for task in target_set:
                        stale_rejections[(pid, sh, task)] += 1
                for task in row_tasks:
                    if task not in target_set:
                        other_requested_keys.add((pid, sh, task))
            elif status in ('started', 'failed_or_uncertain'):
                for task in row_tasks:
                    uncertain_keys.add((pid, sh, task))
            elif status in ('validated', 'recovered_existing_cache'):
                for task in row_tasks:
                    other_requested_keys.add((pid, sh, task))
            else:
                for task in row_tasks:
                    unknown_status_keys.add((pid, sh, task))
    return {
        'abandoned': abandoned_keys,
        'currentRejections': current_rejections,
        'staleRejections': stale_rejections,
        'uncertain': uncertain_keys,
        'otherRequested': other_requested_keys,
        'unknownStatus': unknown_status_keys,
    }


def _classify_missing_by_task(missing_keys, unidentifiable_missing, records, ledger_evidence_complete):
    classified = {}
    for task in TASKS:
        counts = {
            'abandoned': 0,
            'maxRejected': 0,
            'retriableRejected': 0,
            'rejected': 0,
            'uncertain': 0,
            'notRequested': 0,
            'unknown': unidentifiable_missing.get(task, 0),
        }
        for pid, sh in missing_keys.get(task, []):
            key = (pid, sh, task)
            if key in records['abandoned']:
                counts['abandoned'] += 1
            elif records['currentRejections'].get(key, 0) >= wp.MAX_TASK_REJECTIONS:
                counts['maxRejected'] += 1
            elif records['currentRejections'].get(key, 0) > 0 or records['staleRejections'].get(key, 0) > 0:
                counts['retriableRejected'] += 1
            elif key in records['uncertain']:
                counts['uncertain'] += 1
            elif not ledger_evidence_complete or key in records['otherRequested'] or key in records['unknownStatus']:
                counts['unknown'] += 1
            else:
                counts['notRequested'] += 1
        counts['rejected'] = counts['maxRejected'] + counts['retriableRejected']
        classified[task] = counts
    return classified


def _analyze_week_ledger(ledger, board_info, report_day, attempt_limit, output_limit):
    missing_keys = board_info['_missingKeys']
    unidentifiable_missing = board_info['_unidentifiableMissing']
    if not isinstance(ledger, dict):
        safe_report_day = _safe_iso_date(report_day)
        empty_req = _summarize_requests([])
        today_summary = {'day': safe_report_day, 'hasLedgerDay': False, **empty_req}
        cumulative_summary = {'daysCount': 0, **empty_req}
        validation = {**today_summary, 'today': dict(today_summary), 'cumulative': cumulative_summary, 'latestDay': None}
        empty_records = _collect_request_records({}, [])
        missing_by_task = _classify_missing_by_task(missing_keys, unidentifiable_missing, empty_records, False)
        return {
            'validation': validation,
            'budget': _check_budget_status(None, attempt_limit, output_limit),
            'resolvedPausesCount': 0,
            'pausedGlobal': None,
            'pausedTasks': {},
            'pauseByTask': {t: [] for t in TASKS},
            'uncertainByTask': {t: [] for t in TASKS},
            'pauseScopes': {
                'configuredPreflight': {
                    'day': safe_report_day,
                    'hasReportDayLedger': False,
                    'pausedByTask': {t: [] for t in TASKS},
                    'uncertainByTask': {t: [] for t in TASKS},
                    'blocked': False,
                },
                'ciCheckpoint': {
                    'daysChecked': 0,
                    'pausedDays': [],
                    'pausedByTask': {t: [] for t in TASKS},
                    'uncertainByTask': {t: [] for t in TASKS},
                    'blocked': False,
                },
            },
            'uncertainCount': 0,
            'missingByTask': missing_by_task,
            'maxRejectedMissingByTask': {t: missing_by_task[t]['maxRejected'] for t in TASKS},
            'abandonedMissingByTask': {t: missing_by_task[t]['abandoned'] for t in TASKS},
        }

    days_raw = ledger.get('days')
    days_valid = isinstance(days_raw, dict)
    days_map = days_raw if days_valid else {}
    sorted_days = sorted(d for d in days_map if _is_valid_iso_date(d))
    latest_day_key = sorted_days[-1] if sorted_days else None

    ledger_evidence_complete = days_valid and all(
        _is_valid_iso_date(d)
        and isinstance(daily, dict)
        and isinstance(daily.get('requests'), list)
        and all(
            isinstance(r, dict) and r.get('status') in KNOWN_REQUEST_STATUSES
            for r in daily.get('requests')
        )
        for d, daily in days_map.items()
    )

    all_rows = []
    for d in sorted_days:
        daily = days_map.get(d)
        if isinstance(daily, dict) and isinstance(daily.get('requests'), list):
            all_rows.extend(daily['requests'])

    safe_report_day = _safe_iso_date(report_day)
    today_daily = days_map.get(safe_report_day) if (safe_report_day and safe_report_day in days_map) else None
    has_today_ledger = isinstance(today_daily, dict)
    today_rows = today_daily.get('requests') if (has_today_ledger and isinstance(today_daily.get('requests'), list)) else []
    today_summary = {'day': safe_report_day, 'hasLedgerDay': has_today_ledger, **_summarize_requests(today_rows)}
    cumulative_summary = {'daysCount': len(sorted_days), **_summarize_requests(all_rows)}

    latest_daily = days_map.get(latest_day_key) if latest_day_key else None
    latest_summary = None
    if isinstance(latest_daily, dict):
        latest_reqs = latest_daily.get('requests') if isinstance(latest_daily.get('requests'), list) else []
        latest_summary = {'day': latest_day_key, **_summarize_requests(latest_reqs)}

    validation = {
        **today_summary,
        'today': dict(today_summary),
        'cumulative': cumulative_summary,
        'latestDay': latest_summary,
    }

    if safe_report_day and safe_report_day in days_map:
        budget_day_key = safe_report_day
        budget_day_present = True
        budget_daily = days_map.get(safe_report_day)
    elif not safe_report_day and latest_day_key:
        budget_day_key = latest_day_key
        budget_day_present = True
        budget_daily = days_map.get(latest_day_key)
    else:
        budget_day_key = None
        budget_day_present = False
        budget_daily = None
    budget_info = _check_budget_status(budget_daily, attempt_limit, output_limit, day_present=budget_day_present)
    budget_info['day'] = budget_day_key

    configured_pause_by_task = {t: [] for t in TASKS}
    configured_uncertain_by_task = {t: [] for t in TASKS}
    configured_scopes = [ledger]
    if has_today_ledger:
        configured_scopes.append(today_daily)
    for scope in configured_scopes:
        if not _has_valid_pause_fields(scope):
            for task in TASKS:
                if 'checkpoint_invalid_pause' not in configured_pause_by_task[task]:
                    configured_pause_by_task[task].append('checkpoint_invalid_pause')
        for task, reason in wp.pause_reasons_for(scope).items():
            safe_reason = _sanitize_week_reason(reason)
            if safe_reason not in configured_pause_by_task[task]:
                configured_pause_by_task[task].append(safe_reason)
    if has_today_ledger and isinstance(today_daily.get('requests'), list):
        for row in today_daily['requests']:
            if not isinstance(row, dict) or row.get('status') not in ('started', 'failed_or_uncertain'):
                continue
            raw_code = ('uncertain_prior_attempt'
                        if row.get('status') == 'started' or not isinstance(row.get('failureCode'), str) or not row.get('failureCode')
                        else row['failureCode'])
            safe_code = _sanitize_week_reason(raw_code)
            for task in wp.row_tasks(row):
                if safe_code not in configured_uncertain_by_task[task]:
                    configured_uncertain_by_task[task].append(safe_code)

    checkpoint_pause_by_task = {t: [] for t in TASKS}
    if not _has_valid_pause_fields(ledger):
        for task in TASKS:
            checkpoint_pause_by_task[task].append('checkpoint_invalid_pause')
    for task, reason in wp.pause_reasons_for(ledger).items():
        safe_reason = _sanitize_week_reason(reason)
        if safe_reason not in checkpoint_pause_by_task[task]:
            checkpoint_pause_by_task[task].append(safe_reason)
    paused_days = []
    checkpoint_uncertain_by_task = {t: [] for t in TASKS}
    uncertain_count = 0
    for d in sorted_days:
        daily = days_map.get(d)
        if not isinstance(daily, dict):
            continue
        day_pauses = wp.pause_reasons_for(daily)
        day_pause_invalid = not _has_valid_pause_fields(daily)
        if day_pauses or day_pause_invalid:
            paused_days.append(d)
            if day_pause_invalid:
                for task in TASKS:
                    if 'checkpoint_invalid_pause' not in checkpoint_pause_by_task[task]:
                        checkpoint_pause_by_task[task].append('checkpoint_invalid_pause')
            for task, reason in day_pauses.items():
                safe_reason = _sanitize_week_reason(reason)
                if safe_reason not in checkpoint_pause_by_task[task]:
                    checkpoint_pause_by_task[task].append(safe_reason)
        reqs = daily.get('requests')
        if not isinstance(reqs, list):
            continue
        for row in reqs:
            if not isinstance(row, dict) or row.get('status') not in ('started', 'failed_or_uncertain'):
                continue
            uncertain_count += 1
            raw_code = ('uncertain_prior_attempt'
                        if row.get('status') == 'started' or not isinstance(row.get('failureCode'), str) or not row.get('failureCode')
                        else row['failureCode'])
            safe_code = _sanitize_week_reason(raw_code)
            for task in wp.row_tasks(row):
                if safe_code not in checkpoint_uncertain_by_task[task]:
                    checkpoint_uncertain_by_task[task].append(safe_code)

    records = _collect_request_records(days_map, sorted_days)
    missing_by_task = _classify_missing_by_task(missing_keys, unidentifiable_missing, records, ledger_evidence_complete)

    raw_paused = ledger.get('paused')
    if isinstance(raw_paused, str) and raw_paused:
        paused_global = _sanitize_week_reason(raw_paused)
    elif raw_paused not in (None, ''):
        paused_global = 'unknown'
    else:
        paused_global = None
    paused_tasks = ({t: _sanitize_week_reason(r) for t, r in ledger['pausedTasks'].items() if t in TASKS and isinstance(r, str) and r}
                    if isinstance(ledger.get('pausedTasks'), dict) else {})
    resolved_pauses = ledger.get('resolvedPauses') if isinstance(ledger.get('resolvedPauses'), list) else []

    pause_scopes = {
        'configuredPreflight': {
            'day': safe_report_day,
            'hasReportDayLedger': has_today_ledger,
            'pausedByTask': configured_pause_by_task,
            'uncertainByTask': configured_uncertain_by_task,
            'blocked': all(configured_pause_by_task[t] or configured_uncertain_by_task[t] for t in TASKS),
        },
        'ciCheckpoint': {
            'daysChecked': len(sorted_days),
            'pausedDays': paused_days,
            'pausedByTask': checkpoint_pause_by_task,
            'uncertainByTask': checkpoint_uncertain_by_task,
            'blocked': any(checkpoint_pause_by_task[t] or checkpoint_uncertain_by_task[t] for t in TASKS),
        },
    }

    return {
        'validation': validation,
        'budget': budget_info,
        'resolvedPausesCount': len(resolved_pauses),
        'pausedGlobal': paused_global,
        'pausedTasks': paused_tasks,
        'pauseByTask': checkpoint_pause_by_task,
        'uncertainByTask': checkpoint_uncertain_by_task,
        'pauseScopes': pause_scopes,
        'uncertainCount': uncertain_count,
        'missingByTask': missing_by_task,
        'maxRejectedMissingByTask': {t: missing_by_task[t]['maxRejected'] for t in TASKS},
        'abandonedMissingByTask': {t: missing_by_task[t]['abandoned'] for t in TASKS},
    }


def _build_blockers_by_task(board_info, ledger_info, last_refresh, last_step):
    selected = board_info['selected']
    budget = ledger_info['budget']
    board_blocker = board_info.get('boardRunBlocker')
    step_blocker = last_step.get('blocker')
    effective_blocker = board_blocker or step_blocker
    fast = last_refresh.get('fast') if isinstance(last_refresh, dict) else None
    step_code = last_step.get('exitCode')
    step_outcome = last_step.get('outcome')
    pause_scopes = ledger_info['pauseScopes']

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
        if effective_blocker in BUDGET_BLOCKERS and effective_blocker not in budget_reasons:
            budget_reasons.append(effective_blocker)

        mb = ledger_info['missingByTask'][task]
        max_rej = mb['maxRejected']
        retriable_rej = mb['retriableRejected']
        rejected_missing = mb['rejected']
        abandoned_missing = mb['abandoned']
        not_requested_missing = mb['notRequested']
        unknown_missing = mb['unknown']

        reasons = []
        if pause_reasons:
            category = 'paused'
            reasons.extend(pause_reasons)
        elif uncertain_reasons:
            category = 'uncertain'
            reasons.extend(uncertain_reasons)
        elif budget_reasons and (missing_count > 0 or budget['accountingError']):
            category = 'budget'
            reasons.extend(budget_reasons)
        elif missing_count == 0:
            category = 'none'
        elif unknown_missing == missing_count or (unknown_missing > 0 and not_requested_missing == 0):
            category = 'unknown'
            if max_rej > 0:
                reasons.append('max_task_rejections_reached')
            if retriable_rej > 0:
                reasons.append('evidence_validation_rejected')
            if abandoned_missing > 0:
                reasons.append('abandoned_by_owner')
            reasons.append('insufficient_evidence')
        elif abandoned_missing == missing_count:
            category = 'abandoned'
            reasons.append('abandoned_by_owner')
        elif rejected_missing > 0 and not_requested_missing == 0 and unknown_missing == 0:
            category = 'validation'
            if max_rej > 0:
                reasons.append('max_task_rejections_reached')
            if retriable_rej > 0:
                reasons.append('evidence_validation_rejected')
            if abandoned_missing > 0:
                reasons.append('abandoned_by_owner')
        else:
            # At least one missing paper has no matching request record (not_requested_missing > 0).
            if max_rej > 0:
                reasons.append('max_task_rejections_reached')
            if retriable_rej > 0:
                reasons.append('evidence_validation_rejected')
            if abandoned_missing > 0:
                reasons.append('abandoned_by_owner')
            if unknown_missing > 0:
                reasons.append('insufficient_evidence')
            if step_outcome in ('not_requested_fast', 'not_reached', 'skipped') or (fast is True and step_code is None):
                category = 'not_requested'
                reasons.append(step_outcome or 'not_requested_fast')
            elif step_code not in (None, 0) or effective_blocker:
                if effective_blocker == 'unknown' and not board_blocker:
                    category = 'unknown'
                    reasons.append('unknown')
                elif board_blocker and 'invalid' in board_blocker and board_blocker not in ('model_output_invalid', 'invalid_existing_model_configuration', 'invalid_checkpoint_format'):
                    category = 'validation'
                    reasons.append(effective_blocker)
                else:
                    category = 'not_requested'
                    reasons.append(effective_blocker or f'step_exit_{step_code}')
            else:
                category = 'not_requested'
                reasons.append('missing_without_ledger_pause')

        is_blocked = category not in ('none', 'abandoned') and not (category == 'validation' and max_rej == 0)
        blockers[task] = {
            'blocked': is_blocked,
            'category': category,
            'reasons': _dedupe_sanitized(reasons, _sanitize_week_reason),
            'missingPapers': missing_count,
            'maxRejectedMissingPapers': max_rej,
            'retriableRejectedMissingPapers': retriable_rej,
            'rejectedMissingPapers': rejected_missing,
            'abandonedMissingPapers': abandoned_missing,
            'notRequestedMissingPapers': not_requested_missing,
            'unknownMissingPapers': unknown_missing,
            'missingBreakdown': dict(mb),
            'pauseScopes': {
                'configuredPreflight': bool(
                    pause_scopes['configuredPreflight']['pausedByTask'][task]
                    or pause_scopes['configuredPreflight']['uncertainByTask'][task]
                ),
                'ciCheckpoint': bool(
                    pause_scopes['ciCheckpoint']['pausedByTask'][task]
                    or pause_scopes['ciCheckpoint']['uncertainByTask'][task]
                ),
            },
        }
    return blockers


def _build_generation_blocker(board_info, ledger_info, last_step, last_refresh, blockers_by_task):
    reasons = []
    for task in TASKS:
        for r in blockers_by_task[task]['reasons']:
            safe_r = _sanitize_week_reason(r)
            if safe_r not in reasons:
                reasons.append(safe_r)
    return {
        'outcome': _sanitize_step_outcome(last_step.get('outcome')),
        'exitCode': last_step.get('exitCode') if type(last_step.get('exitCode')) is int else None,
        'fast': last_refresh.get('fast') if isinstance(last_refresh, dict) and type(last_refresh.get('fast')) is bool else None,
        'stepScript': _sanitize_step_script(last_step.get('script')),
        'stepBlocker': last_step.get('blocker'),
        'boardRunBlocker': _sanitize_week_reason(board_info.get('boardRunBlocker')) if board_info.get('boardRunBlocker') not in (None, '') else None,
        'ledgerPaused': ledger_info['pausedGlobal'],
        'ledgerPausedTasks': ledger_info['pausedTasks'],
        'pauseScopes': ledger_info['pauseScopes'],
        'uncertainPriorAttempts': ledger_info['uncertainCount'],
        'budgetExhausted': ledger_info['budget']['exhausted'],
        'blockerReasons': reasons,
    }


def _safe_bundle_source_name(pub_path):
    if pub_path is not None and re.fullmatch(r'data-readings\.[0-9a-f]{1,16}\.js', pub_path.name):
        return pub_path.name
    return 'public_readings'


def _analyze_deep_readings(root, deep_readings_path, public_readings_path, deep_ledger_path, last_refresh):
    dr_raw, dr_status = _load_json_dict(deep_readings_path)
    dr_ledger_raw, dr_ledger_status = _load_json_dict(deep_ledger_path)

    lr_dr = (last_refresh.get('deepReadings')
             if isinstance(last_refresh, dict) and isinstance(last_refresh.get('deepReadings'), dict)
             else {})

    source_used = 'none'
    total_openable = None
    raw_inventory = None
    pub_status_obj = {}
    raw_status = {}
    validation_mode = None
    visible_items = None

    if dr_raw is not None:
        raw_items = dr_raw.get('items')
        raw_status_field = dr_raw.get('status')
        if 'status' in dr_raw and raw_status_field is not None and not isinstance(raw_status_field, dict):
            dr_status = 'invalid_format'
        raw_status = raw_status_field if isinstance(raw_status_field, dict) else {}
        if not isinstance(raw_items, list):
            dr_status = 'invalid_format'
        else:
            raw_inventory = len(raw_items)
            if dr_status == 'ok':
                try:
                    with contextlib.redirect_stderr(io.StringIO()):
                        pub = public_readings(dr_raw)
                    visible_items = pub.get('items', [])
                    total_openable = len(visible_items)
                    pub_status_obj = pub.get('status', {})
                    validation_mode = 'public_readings'
                    source_used = 'deep-readings.json'
                except (ReadingError, KeyError, TypeError, ValueError, AttributeError):
                    dr_status = 'invalid_format'

    if validation_mode is None:
        pub_path = public_readings_path or _find_public_readings_file(root)
        pub_raw, pub_status = _load_public_readings_js(pub_path)
        if pub_status == 'ok':
            deduped, bundle_status, bundle_ok = _project_public_readings_bundle(pub_raw, pub_path)
            if bundle_ok:
                if dr_status == 'missing':
                    dr_status = 'fallback_public'
                visible_items = deduped
                total_openable = len(deduped)
                if raw_inventory is None:
                    raw_inventory = len(pub_raw.get('items', []))
                if not raw_status and isinstance(pub_raw.get('status'), dict):
                    raw_status = pub_raw['status']
                pub_status_obj = bundle_status
                validation_mode = 'public_bundle'
                source_used = _safe_bundle_source_name(pub_path)
            else:
                if dr_status == 'missing':
                    dr_status = 'invalid_format'
        elif dr_status == 'missing' and pub_status != 'missing':
            dr_status = pub_status

    day = _safe_iso_date(pub_status_obj.get('day')) or _safe_iso_date(raw_status.get('day')) or _safe_iso_date(lr_dr.get('day'))
    refresh_day = (
        (_shanghai_day_from_iso(last_refresh.get('finishedAt')) or _shanghai_day_from_iso(last_refresh.get('startedAt')))
        if isinstance(last_refresh, dict) else None
    )
    target = pub_status_obj.get('target') if _is_nonneg_int(pub_status_obj.get('target')) else (
        raw_status.get('target') if _is_nonneg_int(raw_status.get('target')) else (
            lr_dr.get('target') if _is_nonneg_int(lr_dr.get('target')) else None
        )
    )
    if validation_mode is not None and isinstance(visible_items, list):
        batch_completed = (
            pub_status_obj.get('completed')
            if _is_nonneg_int(pub_status_obj.get('completed'))
            else (sum(1 for item in visible_items if item.get('publishedOn') == day) if day else None)
        )
        today_added = (
            sum(1 for item in visible_items if item.get('publishedOn') == refresh_day)
            if refresh_day is not None else None
        )
    else:
        batch_completed = None
        today_added = None
    raw_state_val = pub_status_obj.get('state') or lr_dr.get('state') or 'unavailable'
    state = _sanitize_deep_state(raw_state_val)
    raw_reason_val = pub_status_obj.get('reason') if 'reason' in pub_status_obj else (lr_dr.get('reason') if 'reason' in lr_dr else '')
    reason = '' if raw_reason_val in (None, '') else _sanitize_deep_reason(raw_reason_val)

    ledger_day_info = {'day': day, 'attempts': 0, 'states': {}}
    if dr_ledger_raw is not None:
        if not _validate_deep_reading_ledger(dr_ledger_raw):
            dr_ledger_status = 'invalid_format'
        days = dr_ledger_raw.get('days')
        if isinstance(days, dict):
            valid_days = [d for d in days if _is_valid_iso_date(d)]
            chosen_day = day if (isinstance(day, str) and day in days) else (max(valid_days) if valid_days else day)
            rows = days.get(chosen_day) if chosen_day else []
            if isinstance(rows, list):
                state_counts = collections.Counter()
                for r in rows:
                    if isinstance(r, dict) and isinstance(r.get('state'), str) and r['state']:
                        raw_s = r['state']
                        safe_s = raw_s if raw_s in SAFE_DEEP_READING_LEDGER_STATES else 'unknown'
                        state_counts[safe_s] += 1
                ledger_day_info = {
                    'day': _safe_iso_date(chosen_day),
                    'attempts': len(rows),
                    'states': dict(sorted(state_counts.items())),
                }

    raw_status_state = _sanitize_deep_state(raw_status['state']) if 'state' in raw_status and raw_status.get('state') is not None else None
    if 'reason' not in raw_status or raw_status.get('reason') is None:
        raw_status_reason = None
    elif raw_status.get('reason') == '':
        raw_status_reason = ''
    else:
        raw_status_reason = _sanitize_deep_reason(raw_status.get('reason'))
    raw_error_codes = raw_status.get('errorCodes') if isinstance(raw_status.get('errorCodes'), list) else []
    safe_error_codes = _dedupe_sanitized(raw_error_codes, lambda c: _sanitize_deep_reason(c, allow_empty=False))

    info = {
        'day': day,
        'batchDay': day,
        'refreshDay': refresh_day,
        'batchCompleted': batch_completed,
        'target': target,
        'completed': batch_completed if batch_completed is not None else today_added,
        'todayAdded': today_added,
        'totalOpenable': total_openable,
        'rawInventoryCount': raw_inventory,
        'state': state,
        'reason': reason,
        'rawState': raw_status_state,
        'rawReason': raw_status_reason,
        'errorCodes': safe_error_codes,
        'completeWithZeroToday': bool(state == 'complete' and today_added == 0),
        'source': source_used if source_used != 'none' else ('last-refresh' if lr_dr else 'none'),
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
    corrupt_secondary = [k for k in bad_secondary if inputs_status[k] in ('invalid_json', 'invalid_format')]
    if bad_critical or corrupt_secondary:
        add_rule('input_degraded', 'alert')
    if bad_secondary and not bad_critical:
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
    if (
        'paused' in categories
        or 'uncertain' in categories
        or ledger_info['pausedGlobal']
        or ledger_info['pausedTasks']
        or any(ledger_info['pauseByTask'][t] for t in TASKS)
        or ledger_info['uncertainCount'] > 0
    ):
        add_rule('generation_paused', 'alert')
    if ledger_info['budget']['exhausted'] or any(
        r in ('existing_daily_attempt_budget_exhausted', 'existing_daily_output_token_budget_exhausted')
        for t in TASKS for r in blockers_by_task[t]['reasons']
    ):
        add_rule('generation_budget_exhausted', 'alert')
    if last_step.get('exitCode') not in (None, 0):
        add_rule('week_precompute_step_failed', 'alert')
    if any(
        blockers_by_task[t]['maxRejectedMissingPapers'] > 0
        and blockers_by_task[t]['category'] not in ('paused', 'uncertain', 'budget')
        for t in TASKS
    ):
        add_rule('generation_blocked_by_validation', 'warn')
    if 'not_requested' in categories and not (categories & {'paused', 'uncertain', 'budget'}):
        add_rule('generation_not_requested', 'warn')

    today_val = ledger_info['validation']['today']
    if today_val['hasSample'] and today_val['failureRate'] is not None and today_val['failureRate'] > validation_fail_threshold:
        add_rule('validation_failure_rate_high', 'warn')

    dr_state = deep_info.get('state')
    dr_target = deep_info.get('target')
    dr_today = deep_info.get('todayAdded')
    if dr_state not in ('complete', 'pending', 'unavailable', None):
        add_rule('deep_readings_generation_failed', 'alert')
    elif dr_state != 'pending' and isinstance(dr_target, int) and dr_target > 0 and isinstance(dr_today, int) and dr_today < dr_target:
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
        if blockers_by_task[t]['blocked'] and blockers_by_task[t]['category'] in ('paused', 'uncertain', 'budget', 'validation'):
            for r in blockers_by_task[t]['reasons']:
                if r not in pause_reasons:
                    pause_reasons.append(r)
    if pause_reasons:
        step_note = f'，最近预生成步骤 exitCode={last_step["exitCode"]}' if last_step.get('exitCode') not in (None, 0) else ''
        parts.append('生成被阻塞（' + '、'.join(pause_reasons) + step_note + '）')
    elif last_step.get('exitCode') not in (None, 0):
        sb = last_step.get('blocker')
        note = f'exitCode={last_step["exitCode"]}，{sb}' if sb else f'exitCode={last_step["exitCode"]}'
        parts.append(f'最近预生成步骤失败（{note}）')
    elif any(blockers_by_task[t]['category'] == 'not_requested' for t in TASKS):
        parts.append('部分任务未发起本次预生成请求')
    elif any(blockers_by_task[t]['category'] == 'unknown' for t in TASKS):
        parts.append('部分缺失任务请求证据不足（未知）')
    elif any(blockers_by_task[t]['category'] == 'abandoned' for t in TASKS):
        parts.append('缺失任务已由维护者标记放弃（abandoned）')
    elif any(blockers_by_task[t]['retriableRejectedMissingPapers'] > 0 and not blockers_by_task[t]['blocked'] for t in TASKS):
        parts.append('部分缺失任务校验未通过但未达上限（仍可重试）')

    today_val = ledger_info['validation']['today']
    if not today_val['hasSample']:
        parts.append('当日账本无已校验请求样本（无样本）')
    elif today_val['failureRate'] is not None and today_val['failureRate'] > validation_fail_threshold:
        pct = round(today_val['failureRate'] * 100, 1)
        parts.append(
            f'当日账本校验失败率 {pct}% 高于阈值（rejected={today_val["rejected"]}、'
            f'validated={today_val["validated"]}、taskFailures={today_val["taskFailures"]}）'
        )

    openable = deep_info.get('totalOpenable')
    openable_txt = f'{openable} 篇' if isinstance(openable, int) else '未知'
    today_added = deep_info.get('todayAdded')
    target = deep_info.get('target')
    target_txt = str(target) if isinstance(target, int) else '?'
    today_txt = f'{today_added}/{target_txt} 篇' if isinstance(today_added, int) else '未知'
    dr_state = deep_info.get('state')
    batch_day = deep_info.get('batchDay') or deep_info.get('day')
    refresh_day = deep_info.get('refreshDay')
    batch_completed = deep_info.get('batchCompleted')
    if batch_day and refresh_day and batch_day != refresh_day:
        if isinstance(batch_completed, int):
            date_ctx = f'最近批次 {batch_day}（完成 {batch_completed} 篇），刷新北京时间 {refresh_day}'
        else:
            date_ctx = f'最近批次 {batch_day}，刷新北京时间 {refresh_day}'
    elif batch_day:
        date_ctx = f'批次日期 {batch_day}'
    elif refresh_day:
        date_ctx = f'批次日期未知，刷新北京时间 {refresh_day}'
    else:
        date_ctx = '批次日期未知'
    if dr_state == 'pending':
        parts.append(f'全文精读待首次生成（state=pending，{date_ctx}，存量可打开 {openable_txt}，目标 {target_txt} 篇）')
    elif dr_state not in ('complete', 'unavailable', None):
        parts.append(f'全文精读异常（state={dr_state}，{date_ctx}，存量可打开 {openable_txt}，当日新增 {today_txt}）')
    elif isinstance(target, int) and isinstance(today_added, int) and today_added < target:
        parts.append(f'全文精读存量可打开 {openable_txt}（{date_ctx}），当日新增 {today_txt}低于目标（state={dr_state}）')
    else:
        parts.append(f'全文精读存量可打开 {openable_txt}（{date_ctx}）、当日新增 {today_txt}')

    bad = [
        k for k in ('lastRefresh', 'weeklyBoard', 'weekLedger', 'deepReadings', 'deepReadingLedger')
        if inputs_status[k] not in ('ok', 'fallback_public')
        and not (k == 'weeklyBoard' and selected == 0)
    ]
    if bad:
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
    generated_at=None,
):
    if generated_at is None:
        resolved_generated_at = dt.datetime.now(dt.timezone.utc).isoformat()
    else:
        resolved_generated_at = _safe_iso_timestamp(generated_at)
        if resolved_generated_at is None:
            raise ValueError('invalid_generated_at')

    root = Path(root)
    lr_path = Path(last_refresh_path) if last_refresh_path else root / 'docs/last-refresh.json'
    wb_path = Path(weekly_board_path) if weekly_board_path else root / 'data/weekly-board.json'
    wl_path = Path(week_ledger_path) if week_ledger_path else root / 'data/week-precompute-ledger.json'
    drl_path = Path(deep_reading_ledger_path) if deep_reading_ledger_path else root / 'data/deep-reading-ledger.json'
    dr_path = Path(deep_readings_path) if deep_readings_path else root / 'data/deep-readings.json'
    pub_path = Path(public_readings_path) if public_readings_path else None

    last_refresh, lr_status = _load_json_dict(lr_path)
    if lr_status == 'ok' and not _validate_last_refresh(last_refresh):
        lr_status = 'invalid_format'
    weekly_board, wb_status = _load_json_dict(wb_path)
    if wb_status == 'ok' and not _validate_weekly_board(weekly_board):
        wb_status = 'invalid_format'
    week_ledger, wl_status = _load_json_dict(wl_path)
    if wl_status == 'ok' and not _validate_week_ledger(week_ledger):
        wl_status = 'invalid_format'

    last_step = _extract_last_precompute_step(last_refresh)
    report_day = _resolve_report_day(last_refresh, last_step, week_ledger, weekly_board)
    board_info = _analyze_weekly_board(weekly_board, last_refresh)
    ledger_info = _analyze_week_ledger(week_ledger, board_info, report_day, attempt_limit, output_limit)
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
        'generatedAt': resolved_generated_at,
        'sourceGeneratedAt': {
            'lastRefreshFinishedAt': _safe_iso_timestamp(last_refresh.get('finishedAt')) if isinstance(last_refresh, dict) else None,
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
    parser.add_argument('--generated-at', type=str, default=None, help='Fixed ISO-8601 generatedAt timestamp')
    parser.add_argument('--out', type=Path, default=None, help='Write JSON summary to file instead of stdout')
    args = parser.parse_args(argv)

    if args.generated_at is not None and _safe_iso_timestamp(args.generated_at) is None:
        parser.error('--generated-at must be a valid ISO-8601 timestamp')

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
        generated_at=args.generated_at,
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
