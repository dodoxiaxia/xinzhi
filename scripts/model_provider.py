"""Sanitized Zhipu/OpenAI-compatible error details for the daily model steps.

Logs HTTP status plus the provider error code and message. Never logs the API
key, Authorization header, request URL, or the raw body. A refresh round that
records only provider HTTP failures increments data/model-call-health.json;
any successful model response clears the streak. ci_daily settles the round.
"""
import json
import os
import re
import sys
import urllib.error

HEALTH_REL = 'data/model-call-health.json'
DEFAULT_ALERT_ROUNDS = 3
ENV_ALERT_ROUNDS = 'XINZHI_MODEL_FAILURE_ALERT_ROUNDS'
ENV_ROUND = 'XINZHI_MODEL_ROUND'
MARKER = 'MODEL_PROVIDER_ERROR'
_MESSAGE_LIMIT = 180
_ROUND = re.compile(r'[A-Za-z0-9_.:-]{1,80}')
_CODE = re.compile(r'[A-Za-z0-9_.:-]{1,32}')
_STEP = re.compile(r'[a-z0-9_-]{1,40}')
_BEARER = re.compile(r'(?i)\bBearer\s+\S+')
_SK = re.compile(r'(?i)\bsk-[A-Za-z0-9_-]{8,}')
_ASSIGNED = re.compile(r'(?i)\b(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+')
_OPAQUE = re.compile(r'[A-Za-z0-9._~+/-]{24,}')


def refresh_round_id(run_id='', attempt='', started_at=''):
    """Stable id for one ci_daily process. Digits from Actions, else a local stamp."""
    if re.fullmatch(r'\d{1,20}', run_id or ''):
        attempt = attempt if re.fullmatch(r'\d{1,4}', attempt or '') else '1'
        return run_id + ':' + attempt
    stamp = re.sub(r'[^0-9]', '', started_at or '')[:14]
    return 'local-' + (stamp or '0')


def alert_threshold():
    raw = os.environ.get(ENV_ALERT_ROUNDS, '')
    if re.fullmatch(r'[1-9]\d?', raw or ''):
        return int(raw)
    return DEFAULT_ALERT_ROUNDS


def bind_model_round(started_at):
    """Publish the round id for child model steps. Returns the previous value."""
    previous = os.environ.get(ENV_ROUND)
    os.environ[ENV_ROUND] = refresh_round_id(
        os.environ.get('GITHUB_RUN_ID', ''),
        os.environ.get('GITHUB_RUN_ATTEMPT', ''),
        started_at)
    return previous


def restore_model_round(previous):
    if previous is None:
        os.environ.pop(ENV_ROUND, None)
    else:
        os.environ[ENV_ROUND] = previous


def parse_provider_error(exc):
    """HTTP status plus Zhipu's error.code and error.message. Empty when absent."""
    status = exc.code if type(getattr(exc, 'code', None)) is int and 100 <= exc.code <= 599 else 0
    code, message = '', ''
    payload = _payload(_read_body(exc))
    if isinstance(payload, dict):
        code, message = _fields(payload)
    return {'httpStatus': status, 'code': _code(code), 'message': _message(message)}


def format_provider_error(step, detail):
    safe_step = step if isinstance(step, str) and _STEP.fullmatch(step) else 'model'
    status = detail.get('httpStatus') or '-'
    code = detail.get('code') or '-'
    message = detail.get('message') or '-'
    return '%s step=%s http=%s code=%s message=%s' % (MARKER, safe_step, status, code, message)


def note_provider_failure(root, exc, step):
    """Log one provider HTTP failure and, inside a refresh round, record it."""
    detail = parse_provider_error(exc)
    print(format_provider_error(step, detail), file=sys.stderr, flush=True)
    round_id = os.environ.get(ENV_ROUND, '')
    if round_id and _ROUND.fullmatch(round_id):
        _record(root, round_id, ok=False, detail=detail, step=step)
    return detail


def note_provider_success(root, step):
    """A parsed model response ends the failure streak for this refresh round."""
    round_id = os.environ.get(ENV_ROUND, '')
    if round_id and _ROUND.fullmatch(round_id):
        _record(root, round_id, ok=True, step=step)


def settle_model_round(root, now=None):
    """Apply recorded rounds once. Idle when this process made no model call.

    Any successful response in a round clears the streak. A round with provider
    HTTP failures and no success increments it. Rounds already applied are removed
    so a second settle does not count them again. Returns None when there is no
    readable health file (a quiet run does not create one).
    """
    path = root / HEALTH_REL
    if not path.exists():
        return None
    health = _load(path)
    if health is None:
        return None
    current = os.environ.get(ENV_ROUND, '')
    rounds = health.get('rounds') if isinstance(health.get('rounds'), dict) else {}
    ordered = [rid for rid in rounds if rid != current]
    if current in rounds:
        ordered.append(current)
    threshold = alert_threshold()
    this_round = 'idle'
    changed = False
    for rid in ordered:
        outcome = _apply_bucket(health, rounds.get(rid), now)
        if outcome is None:
            continue
        changed = True
        if rid == current:
            this_round = outcome
    if changed or rounds:
        health['rounds'] = {}
        health['schemaVersion'] = 1
        health['threshold'] = threshold
        if now:
            health['updatedAt'] = now
        health['consecutiveFailures'] = _count(health.get('consecutiveFailures'))
        try:
            _save(path, health)
        except OSError:
            return None
    else:
        health['threshold'] = threshold
    raised = this_round == 'provider_error' and _count(health.get('consecutiveFailures')) >= threshold
    return _view(health, this_round, raised, threshold)


def emit_model_alert(view):
    """Warn on a failed round; error annotation and step summary once the streak hits N.

    The refresh process still exits 0. Workflow commands are single-line and use
    only the already sanitized code and message.
    """
    if not view or view.get('thisRound') != 'provider_error':
        return
    text = alert_text(view)
    print(text, file=sys.stderr, flush=True)
    if view.get('alert'):
        print('::error::' + text, file=sys.stderr, flush=True)
    else:
        print('::warning::' + text, file=sys.stderr, flush=True)
    _summary(text, bool(view.get('alert')))


def alert_text(view):
    code = view.get('lastErrorCode') or '-'
    status = view.get('lastHttpStatus') or '-'
    message = view.get('lastErrorMessage') or '无提供方说明'
    step = view.get('lastStep') or 'model'
    count = _count(view.get('consecutiveFailures'))
    threshold = view.get('threshold') or DEFAULT_ALERT_ROUNDS
    if view.get('alert'):
        return ('模型接口已连续%d轮刷新失败（%s，HTTP %s，错误码 %s）：%s。'
                '达到阈值 %d，请检查智谱余额与配额。') % (count, step, status, code, message, threshold)
    return ('模型接口本轮调用失败（%s，HTTP %s，错误码 %s）：%s。'
            '连续失败 %d/%d 轮。') % (step, status, code, message, count, threshold)


def provider_error_lines(stderr):
    """Lines a zero-exit model step still needs echoed into the Actions log."""
    return [line for line in (stderr or '').splitlines() if line.startswith(MARKER + ' ')]


def _view(health, this_round, raised, threshold):
    count = _count(health.get('consecutiveFailures'))
    alert = count >= threshold and health.get('lastOutcome') == 'provider_error'
    return {
        'consecutiveFailures': count,
        'threshold': threshold,
        'alert': alert,
        'raised': raised,
        'thisRound': this_round,
        'lastOutcome': health.get('lastOutcome') if health.get('lastOutcome') in ('ok', 'provider_error') else '',
        'lastStep': health.get('lastStep') if isinstance(health.get('lastStep'), str) else '',
        'lastHttpStatus': health.get('lastHttpStatus') if type(health.get('lastHttpStatus')) is int else 0,
        'lastErrorCode': health.get('lastErrorCode') if isinstance(health.get('lastErrorCode'), str) else '',
        'lastErrorMessage': health.get('lastErrorMessage') if isinstance(health.get('lastErrorMessage'), str) else '',
    }


def _apply_bucket(health, bucket, now):
    if not isinstance(bucket, dict):
        return None
    success = bucket.get('success') if type(bucket.get('success')) is int and bucket.get('success') >= 0 else 0
    failure = bucket.get('providerFailure') if type(bucket.get('providerFailure')) is int and bucket.get('providerFailure') >= 0 else 0
    if success == 0 and failure == 0:
        return None
    if success > 0:
        health['consecutiveFailures'] = 0
        health['lastOutcome'] = 'ok'
        if now:
            health['lastSuccessAt'] = now
        if isinstance(bucket.get('step'), str) and bucket['step']:
            health['lastStep'] = bucket['step']
        return 'ok'
    health['consecutiveFailures'] = min(10000, _count(health.get('consecutiveFailures')) + 1)
    health['lastOutcome'] = 'provider_error'
    if now:
        health['lastFailureAt'] = now
    status = bucket.get('httpStatus')
    if type(status) is int and 100 <= status <= 599:
        health['lastHttpStatus'] = status
    if isinstance(bucket.get('code'), str) and bucket['code']:
        health['lastErrorCode'] = bucket['code']
    if isinstance(bucket.get('message'), str) and bucket['message']:
        health['lastErrorMessage'] = bucket['message']
    if isinstance(bucket.get('step'), str) and bucket['step']:
        health['lastStep'] = bucket['step']
    return 'provider_error'


def _record(root, round_id, *, ok, detail=None, step=''):
    path = root / HEALTH_REL
    if path.exists():
        health = _load(path)
        if health is None:
            return
    else:
        health = _empty()
    rounds = health.get('rounds')
    if not isinstance(rounds, dict):
        rounds = {}
        health['rounds'] = rounds
    bucket = rounds.get(round_id)
    if not isinstance(bucket, dict):
        bucket = {'success': 0, 'providerFailure': 0}
        rounds[round_id] = bucket
    if ok:
        bucket['success'] = min(10000, _count(bucket.get('success')) + 1)
    else:
        bucket['providerFailure'] = min(10000, _count(bucket.get('providerFailure')) + 1)
        if detail:
            if type(detail.get('httpStatus')) is int and 100 <= detail['httpStatus'] <= 599:
                bucket['httpStatus'] = detail['httpStatus']
            if detail.get('code'):
                bucket['code'] = detail['code']
            if detail.get('message'):
                bucket['message'] = detail['message']
    if isinstance(step, str) and _STEP.fullmatch(step):
        bucket['step'] = step
    if len(rounds) > 8:
        for key in list(rounds)[:-8]:
            del rounds[key]
    health['schemaVersion'] = 1
    try:
        _save(path, health)
    except OSError:
        return


def _empty():
    return {'schemaVersion': 1, 'consecutiveFailures': 0, 'rounds': {}}


def _count(value):
    if type(value) is int and 0 <= value <= 10000:
        return value
    return 0


def _load(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, UnicodeError):
        return None
    if not isinstance(data, dict) or data.get('schemaVersion') != 1:
        return None
    return data


def _save(path, health):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name('.' + path.name + '.tmp')
    temporary.write_text(json.dumps(health, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    os.replace(temporary, path)


def _read_body(exc, limit=8192):
    try:
        raw = exc.read(limit)
    except Exception:
        return b''
    if not isinstance(raw, (bytes, bytearray)):
        return b''
    return bytes(raw[:limit])


def _payload(raw):
    if not raw:
        return None
    try:
        return json.loads(raw.decode('utf-8', 'replace'))
    except (ValueError, UnicodeError):
        return None


def _fields(payload):
    err = payload.get('error')
    if isinstance(err, dict):
        message = err.get('message') if isinstance(err.get('message'), str) else err.get('msg')
        return err.get('code'), message
    if isinstance(err, str):
        return payload.get('code'), err
    message = payload.get('message') if isinstance(payload.get('message'), str) else payload.get('msg')
    return payload.get('code'), message


def _code(value):
    if type(value) is bool:
        return ''
    if type(value) is int:
        value = str(value)
    if type(value) is not str:
        return ''
    value = value.strip()
    return value if _CODE.fullmatch(value) else ''


def _message(value):
    if not isinstance(value, str):
        return ''
    text = ''.join(ch if ch.isprintable() else ' ' for ch in value)
    text = re.sub(r'\s+', ' ', text).strip()
    text = _BEARER.sub('Bearer [redacted]', text)
    text = _SK.sub('[redacted]', text)
    text = _ASSIGNED.sub('[redacted]', text)
    text = _OPAQUE.sub('[redacted]', text)
    text = text.replace('::', ':')
    if len(text) > _MESSAGE_LIMIT:
        text = text[:_MESSAGE_LIMIT] + '…'
    return text


def _summary(text, alert):
    path = os.environ.get('GITHUB_STEP_SUMMARY')
    if not path:
        return
    title = '模型接口连续失败' if alert else '模型接口本轮失败'
    try:
        with open(path, 'a', encoding='utf-8') as handle:
            handle.write('\n## %s\n\n%s\n' % (title, text))
    except OSError:
        return
