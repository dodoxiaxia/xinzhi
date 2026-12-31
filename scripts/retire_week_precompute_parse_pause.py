#!/usr/bin/env python3
"""Retire the 2026-11-20 weekly-precompute JSON parse failure and clear its pause.

On 2026-11-20T17:28:55Z (2026-11-21 01:28 Beijing) the configured model returned
unusable JSON for ``doi:10.1161/circep.125.015093``. The ledger recorded
``failed_or_uncertain`` / ``model_output_invalid`` and paused translate, study
and quicklook on both that day and the ledger root. Later runs never called the
model again, so the weekly board stayed at 0/24 translations.

This command marks that one request ``rejected`` (the provider answered; the
payload was not usable) and clears only this ``model_output_invalid`` pause.
Reservations and recorded usage stay. Dry-run is the default. ``--apply``
rewrites the local ledger only. It does not push, call a model, or touch the
cache.

The ledger lives on the state branch (``data/`` is not in this repository).
Run it on a restored state checkout. After ``--apply`` prints ``retired``,
the owner commits that ledger onto the state branch. Paid CI checkpoints
refuse to clear pauses themselves.

After the pause is cleared, smoke-verify one or two current weekly-ranking
papers without waiting for the next full day::

  python3 scripts/week_precompute.py --run --provider configured --attempt-limit 2

Usage:
  python3 scripts/retire_week_precompute_parse_pause.py --ledger data/week-precompute-ledger.json
  python3 scripts/retire_week_precompute_parse_pause.py --ledger data/week-precompute-ledger.json --apply
"""
from __future__ import annotations

import argparse
import copy
import datetime
import json
import os
import sys
from pathlib import Path

REQUEST_ID = 'cc5af62e-4f1d-41c3-84c8-70e101e013e8'
DAY = '2026-11-20'
PAPER_ID = 'doi:10.1161/circep.125.015093'
SOURCE_HASH = '7a34c161e2deeea82d53e0827c0320f816709065632ebe0a98b359ded1abed0b'
FAILURE = 'model_output_invalid'
TASKS = ['translate', 'study', 'quicklook']
AT = '2026-11-20T17:28:55.043374+00:00'
USAGE = {'prompt_tokens': 1787, 'completion_tokens': 1236, 'total_tokens': 3023}
PAUSE_TASKS = {task: FAILURE for task in TASKS}
WHO = 'site owner'
WHY = '退役 2026-11-20 单篇 JSON 解析失败，解除因此留下的全任务暂停。已记录用量保留。'
UNCERTAIN = {'started', 'failed_or_uncertain'}


class RetireRefusal(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _usage_matches(row):
    usage = row.get('providerUsage')
    if not isinstance(usage, dict):
        return False
    return all(usage.get(key) == value for key, value in USAGE.items())


def _identity_matches(row):
    return (row.get('paperID') == PAPER_ID and row.get('sourceHash') == SOURCE_HASH
            and row.get('tasks') == TASKS and row.get('at') == AT
            and row.get('failureCode') == FAILURE and row.get('reservedAttempts') == 1
            and row.get('reservedOutputTokens') == 5800 and row.get('providerUsageKnown') is True
            and row.get('providerFinishReason') == 'stop' and _usage_matches(row))


def _find(ledger):
    if not isinstance(ledger, dict) or not isinstance(ledger.get('days'), dict):
        raise RetireRefusal('ledger_invalid')
    daily = ledger['days'].get(DAY)
    if not isinstance(daily, dict) or not isinstance(daily.get('requests'), list):
        raise RetireRefusal('request_not_found')
    found = [row for row in daily['requests'] if isinstance(row, dict) and row.get('requestId') == REQUEST_ID]
    if len(found) != 1:
        raise RetireRefusal('request_not_found' if not found else 'request_ambiguous')
    for day, other_day in ledger['days'].items():
        if not isinstance(other_day, dict):
            continue
        for row in other_day.get('requests') or []:
            if isinstance(row, dict) and row.get('requestId') == REQUEST_ID and day != DAY:
                raise RetireRefusal('request_ambiguous')
    row = found[0]
    if not _identity_matches(row):
        raise RetireRefusal('request_identity_mismatch')
    return daily, row


def _other_uncertain(ledger, row):
    for daily in ledger['days'].values():
        if not isinstance(daily, dict):
            continue
        for other in daily.get('requests') or []:
            if other is row or not isinstance(other, dict):
                continue
            if other.get('status') in UNCERTAIN:
                return True
    return False


def _pause_is_only_this(scope):
    if not isinstance(scope, dict):
        return False
    if scope.get('paused') not in (None, FAILURE):
        return False
    reasons = scope.get('pauseReasons')
    if reasons not in (None, []) and not (isinstance(reasons, list) and set(reasons) <= {FAILURE}):
        return False
    tasks = scope.get('pausedTasks')
    if tasks in (None, {}):
        return True
    if not isinstance(tasks, dict):
        return False
    return all(task in TASKS and reason == FAILURE for task, reason in tasks.items())


def _clear_pause(scope):
    released = []
    if scope.get('paused') == FAILURE:
        scope.pop('paused', None)
        released.append('paused')
    reasons = scope.get('pauseReasons')
    if isinstance(reasons, list) and FAILURE in reasons:
        kept = [item for item in reasons if item != FAILURE]
        if kept:
            scope['pauseReasons'] = kept
        else:
            scope.pop('pauseReasons', None)
        released.append('pauseReasons')
    tasks = scope.get('pausedTasks')
    if isinstance(tasks, dict) and tasks:
        kept = {task: reason for task, reason in tasks.items() if reason != FAILURE}
        if kept:
            scope['pausedTasks'] = kept
        else:
            scope.pop('pausedTasks', None)
        released.append('pausedTasks')
    return released


def retire(ledger, when):
    """Return ``(updated_ledger, report)``. The input ledger is not mutated."""
    if not isinstance(when, str) or not when.strip():
        raise RetireRefusal('when_missing')
    daily, row = _find(ledger)
    if row.get('status') == 'rejected' and row.get('failureCode') == FAILURE:
        if not ledger.get('pausedTasks') and not daily.get('pausedTasks'):
            return ledger, {
                'status': 'already_retired', 'requestId': REQUEST_ID, 'day': DAY,
                'paperID': PAPER_ID, 'to': 'rejected', 'newProviderCall': False,
                'wrote': False,
            }
    if row.get('status') != 'failed_or_uncertain':
        raise RetireRefusal('request_not_uncertain')
    if _other_uncertain(ledger, row):
        raise RetireRefusal('other_uncertain_work_present')
    if not _pause_is_only_this(ledger) or not _pause_is_only_this(daily):
        raise RetireRefusal('pause_not_this_failure')
    updated = copy.deepcopy(ledger)
    updated_daily, updated_row = _find(updated)
    record = {
        'at': when, 'who': WHO, 'why': WHY, 'requestId': REQUEST_ID,
        'from': 'failed_or_uncertain', 'to': 'rejected', 'newProviderCall': False,
        'basis': 'provider returned unusable JSON for one paper; later papers must not stay paused',
    }
    updated_row['status'] = 'rejected'
    updated_row['disposition'] = record
    released = []
    for scope, label in ((updated, 'ledger'), (updated_daily, 'day')):
        for field in _clear_pause(scope):
            released.append(label + '.' + field)
    updated.setdefault('resolvedPauses', []).append(dict(record, day=DAY, pauseReleased=released, pause=FAILURE))
    return updated, {
        'status': 'retired', 'requestId': REQUEST_ID, 'day': DAY, 'paperID': PAPER_ID,
        'tasks': TASKS, 'newProviderCall': False, 'pauseReleased': released,
        'who': WHO, 'why': WHY, 'at': when, 'wrote': False,
        'smoke': 'python3 scripts/week_precompute.py --run --provider configured --attempt-limit 2',
    }


def _write_ledger(path, ledger):
    text = json.dumps(ledger, ensure_ascii=False, indent=1) + '\n'
    tmp = path.with_name('.' + path.name + '.tmp')
    try:
        tmp.write_text(text)
        os.replace(tmp, path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ledger', type=Path, required=True)
    parser.add_argument('--apply', action='store_true', help='write the local ledger; still does not push or call a model')
    args = parser.parse_args(argv)
    ledger = json.loads(args.ledger.read_text())
    when = datetime.datetime.now(datetime.timezone.utc).isoformat()
    try:
        updated, report = retire(ledger, when)
    except RetireRefusal as exc:
        print(json.dumps({'status': 'refused', 'code': exc.code, 'requestId': REQUEST_ID}, ensure_ascii=False))
        return 2
    if report['status'] == 'retired' and not args.apply:
        report['status'] = 'dry_run'
    elif report['status'] == 'retired' and args.apply:
        _write_ledger(args.ledger, updated)
        report['wrote'] = True
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
