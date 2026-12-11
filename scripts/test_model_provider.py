"""Provider error parsing and the consecutive-failure counter. No network."""
import contextlib
import io
import json
import os
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import model_provider as mp


def http_error(status, body, headers=None, url='https://provider.test/chat'):
    payload = body if isinstance(body, bytes) else body.encode()
    return urllib.error.HTTPError(url, status, 'Too Many Requests', headers or {}, io.BytesIO(payload))


class ParseTests(unittest.TestCase):
    def test_zhipu_error_object_keeps_status_code_and_message(self):
        samples = (
            (429, '1113', '余额不足或无可用资源包,请充值。'),
            (429, '1305', '该模型当前访问量过大，请您稍后再试'),
            (429, 1308, '额度已用尽'),
        )
        for status, code, message in samples:
            body = json.dumps({'error': {'code': code, 'message': message}})
            detail = mp.parse_provider_error(http_error(status, body))
            with self.subTest(code=code):
                self.assertEqual(detail['httpStatus'], status)
                self.assertEqual(detail['code'], str(code))
                self.assertEqual(detail['message'], message)

    def test_top_level_code_and_msg(self):
        detail = mp.parse_provider_error(http_error(400, json.dumps({'code': 1113, 'msg': '余额不足', 'success': False})))
        self.assertEqual(detail, {'httpStatus': 400, 'code': '1113', 'message': '余额不足'})

    def test_non_json_empty_body_and_unreadable_body_keep_status_only(self):
        html = mp.parse_provider_error(http_error(502, b'<html>bad gateway</html>'))
        self.assertEqual(html, {'httpStatus': 502, 'code': '', 'message': ''})
        empty = mp.parse_provider_error(http_error(429, b''))
        self.assertEqual(empty['httpStatus'], 429)
        self.assertEqual(empty['code'], '')
        broken = urllib.error.HTTPError('https://provider.test/chat', 429, 'Too Many Requests', {}, None)
        self.assertEqual(mp.parse_provider_error(broken)['httpStatus'], 429)
        self.assertEqual(mp.parse_provider_error(broken)['message'], '')

    def test_log_line_drops_key_header_url_and_raw_secret(self):
        token = 'test-fixture-token-value'
        body = json.dumps({'error': {
            'code': '1113',
            'message': '失败 Bearer %s 以及 sk-test-fixture-token 与 api_key=%s' % (token, token),
        }})
        headers = {'Authorization': 'Bearer ' + token, 'X-Api-Key': token}
        exc = http_error(429, body, headers, url='https://provider.test/chat?api_key=' + token)
        stderr = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {mp.ENV_ROUND: '4242:1'}), contextlib.redirect_stderr(stderr):
            detail = mp.note_provider_failure(Path(tmp), exc, 'translate_titles')
            saved = json.loads((Path(tmp) / mp.HEALTH_REL).read_text())
        line = stderr.getvalue()
        self.assertIn('MODEL_PROVIDER_ERROR step=translate_titles http=429 code=1113', line)
        self.assertIn('失败', line)
        self.assertNotIn(token, line)
        self.assertNotIn(token, json.dumps(saved))
        self.assertNotIn('Authorization', line)
        self.assertNotIn('provider.test', line)
        self.assertNotIn('::', detail['message'])
        self.assertIn('[redacted]', detail['message'])
        self.assertNotIn('\n', line.strip())

    def test_newlines_and_workflow_commands_cannot_escape_the_message(self):
        body = json.dumps({'error': {'code': '1305', 'message': '限流\n::error::注入\r\n第二行'}})
        detail = mp.parse_provider_error(http_error(429, body))
        self.assertEqual(detail['message'], '限流 :error:注入 第二行')
        self.assertNotIn('\n', mp.format_provider_error('generate_quicklooks', detail))


class CounterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.round = '4242:1'

    def note(self, ok, code='1113', message='余额不足', step='translate_titles', round_id=None):
        exc = http_error(429, json.dumps({'error': {'code': code, 'message': message}}))
        with patch.dict(os.environ, {mp.ENV_ROUND: round_id or self.round}), contextlib.redirect_stderr(io.StringIO()):
            if ok:
                mp.note_provider_success(self.root, step)
            else:
                mp.note_provider_failure(self.root, exc, step)

    def settle(self, round_id=None, threshold=None):
        env = {mp.ENV_ROUND: round_id or self.round}
        if threshold is not None:
            env[mp.ENV_ALERT_ROUNDS] = str(threshold)
        with patch.dict(os.environ, env):
            return mp.settle_model_round(self.root, now='2026-12-11T00:00:00+00:00')

    def test_one_round_counts_once_even_with_several_http_failures(self):
        self.note(False, step='translate_titles')
        self.note(False, code='1305', message='访问量过大', step='generate_quicklooks')
        view = self.settle()
        self.assertEqual(view['consecutiveFailures'], 1)
        self.assertEqual(view['thisRound'], 'provider_error')
        self.assertFalse(view['alert'])
        self.assertEqual(view['lastErrorCode'], '1305')
        self.assertEqual(view['lastStep'], 'generate_quicklooks')
        again = self.settle()
        self.assertEqual(again['consecutiveFailures'], 1)
        self.assertEqual(again['thisRound'], 'idle')
        self.assertFalse(again['raised'])

    def test_a_success_in_the_same_round_clears_the_streak(self):
        self.note(False)
        self.note(True, step='daily_fulltext')
        view = self.settle()
        self.assertEqual(view['consecutiveFailures'], 0)
        self.assertEqual(view['thisRound'], 'ok')
        self.assertEqual(view['lastOutcome'], 'ok')
        self.assertFalse(view['alert'])

    def test_third_consecutive_failing_round_raises_and_warning_stays_below(self):
        views = []
        for rid in ('1:1', '2:1', '3:1'):
            self.note(False, round_id=rid)
            views.append(self.settle(round_id=rid))
        first, second, third = views
        self.assertEqual([first['consecutiveFailures'], second['consecutiveFailures'], third['consecutiveFailures']], [1, 2, 3])
        self.assertFalse(second['alert'])
        self.assertTrue(third['alert'])
        self.assertTrue(third['raised'])
        stderr, summary = io.StringIO(), self.root / 'summary.md'
        with patch.dict(os.environ, {'GITHUB_STEP_SUMMARY': str(summary)}), contextlib.redirect_stderr(stderr):
            mp.emit_model_alert(second)
            warned = stderr.getvalue()
            stderr.seek(0)
            stderr.truncate()
            mp.emit_model_alert(third)
        self.assertIn('::warning::', warned)
        self.assertNotIn('::error::', warned)
        alert = stderr.getvalue()
        self.assertIn('::error::', alert)
        self.assertIn('1113', alert)
        self.assertIn('连续3轮', alert)
        self.assertIn('## 模型接口连续失败', summary.read_text())
        self.assertIn('1113', summary.read_text())

    def test_threshold_is_configurable_and_invalid_values_stay_at_three(self):
        self.assertEqual(mp.alert_threshold(), 3)
        for raw in ('0', '100', 'abc', ''):
            with patch.dict(os.environ, {mp.ENV_ALERT_ROUNDS: raw}):
                self.assertEqual(mp.alert_threshold(), 3)
        self.note(False, round_id='9:1')
        with patch.dict(os.environ, {mp.ENV_ROUND: '9:1', mp.ENV_ALERT_ROUNDS: '2'}):
            first = mp.settle_model_round(self.root, now='t1')
        self.note(False, round_id='9:2')
        with patch.dict(os.environ, {mp.ENV_ROUND: '9:2', mp.ENV_ALERT_ROUNDS: '2'}):
            second = mp.settle_model_round(self.root, now='t2')
        self.assertEqual(first['consecutiveFailures'], 1)
        self.assertFalse(first['alert'])
        self.assertEqual(second['consecutiveFailures'], 2)
        self.assertTrue(second['alert'])
        self.assertEqual(second['threshold'], 2)

    def test_idle_round_keeps_the_saved_streak_and_a_quiet_tree_creates_nothing(self):
        self.note(False)
        self.settle()
        with patch.dict(os.environ, {mp.ENV_ROUND: 'other:1'}):
            held = mp.settle_model_round(self.root, now='later')
        self.assertEqual(held['consecutiveFailures'], 1)
        self.assertEqual(held['thisRound'], 'idle')
        other = Path(self.tmp.name) / 'empty'
        other.mkdir()
        with patch.dict(os.environ, {mp.ENV_ROUND: 'other:1'}):
            self.assertIsNone(mp.settle_model_round(other))
        self.assertFalse((other / mp.HEALTH_REL).exists())

    def test_orphan_round_from_a_crashed_run_is_counted_once_on_the_next_settle(self):
        self.note(False, round_id='crashed:1')
        self.note(False, round_id='next:1')
        with patch.dict(os.environ, {mp.ENV_ROUND: 'next:1'}):
            view = mp.settle_model_round(self.root, now='t')
        self.assertEqual(view['consecutiveFailures'], 2)
        self.assertEqual(view['thisRound'], 'provider_error')


class CallerTests(unittest.TestCase):
    def test_daily_fulltext_logs_the_body_and_still_reports_model_unavailable(self):
        import daily_fulltext as daily
        token = 'test-fixture-token-value'
        body = json.dumps({'error': {'code': '1308', 'message': '额度已用尽'}}).encode()
        exc = urllib.error.HTTPError('https://provider.test/chat?key=' + token, 429, token,
                                      {'Authorization': 'Bearer ' + token}, io.BytesIO(body))

        class Opener:
            def open(self, *args, **kwargs):
                raise exc

        stderr = io.StringIO()
        cfg = {'endpoint': 'https://provider.test/chat', 'api_key': token, 'model': 'glm-test'}
        with patch.object(daily.urllib.request, 'build_opener', return_value=Opener()), \
                patch.dict(os.environ, {mp.ENV_ROUND: ''}), contextlib.redirect_stderr(stderr):
            with self.assertRaises(daily.ReadingError) as caught:
                daily.call_model(cfg, {'title': 'T', 'journal': 'J'}, [])
        self.assertEqual(str(caught.exception), 'model_unavailable')
        log = stderr.getvalue()
        self.assertIn('step=daily_fulltext http=429 code=1308 message=额度已用尽', log)
        self.assertNotIn(token, log)
        self.assertNotIn('Authorization', log)

    def test_translate_and_quicklook_log_then_reraise_without_the_key(self):
        import generate_quicklooks as quick
        import translate_titles as titles
        token = 'test-fixture-token-value'
        body = json.dumps({'error': {'code': '1113', 'message': '余额不足'}}).encode()

        def boom(*args, **kwargs):
            raise urllib.error.HTTPError('https://provider.test/chat?key=' + token, 429, token,
                                          {'Authorization': 'Bearer ' + token}, io.BytesIO(body))

        cfg = {'endpoint': 'https://provider.test/chat', 'api_key': token, 'model': 'glm-test'}
        stderr = io.StringIO()
        with patch.object(titles.urllib.request, 'urlopen', side_effect=boom), \
                patch.dict(os.environ, {mp.ENV_ROUND: ''}), contextlib.redirect_stderr(stderr):
            with self.assertRaises(urllib.error.HTTPError):
                titles.call(cfg, ['Heart failure trial'])
        self.assertIn('step=translate_titles http=429 code=1113 message=余额不足', stderr.getvalue())
        self.assertNotIn(token, stderr.getvalue())

        class Opener:
            def open(self, *args, **kwargs):
                boom()

        stderr = io.StringIO()
        with patch.object(quick.urllib.request, 'build_opener', return_value=Opener()), \
                patch.dict(os.environ, {mp.ENV_ROUND: ''}), contextlib.redirect_stderr(stderr):
            with self.assertRaises(urllib.error.HTTPError):
                quick.call(cfg, 'Title', 'Journal', 'Abstract text for the call.')
        self.assertIn('step=generate_quicklooks http=429 code=1113 message=余额不足', stderr.getvalue())
        self.assertNotIn(token, stderr.getvalue())

    def test_week_precompute_keeps_provider_http_status_and_logs_the_code(self):
        import datetime as dt
        import week_precompute as week
        token = 'test-fixture-token-value'
        body = json.dumps({'error': {'code': '1113', 'message': '余额不足'}}).encode()
        clock = dt.datetime(2026, 10, 7, 9, tzinfo=dt.timezone.utc)
        abstract = ('METHODS: This randomized trial compared treatment and placebo in 120 patients. '
                    'RESULTS: Events occurred in 12 patients with treatment and 24 with placebo. '
                    'CONCLUSIONS: There was no significant difference in survival. Limitations included short follow-up.')
        paper = dict(id='p1', pmid='1', doi='10.1234/1', title='A randomized clinical trial', date='2026-10-03',
                     dateBasis='ArticleDate', datePrecision='day', clinicalTier='心血管旗舰顶刊',
                     sourceId='pubmed-journal-fallback', summary=abstract, summary_truncated=False)
        selected = week.select([paper], clock)[0][0]

        class Opener:
            def open(self, *args, **kwargs):
                raise urllib.error.HTTPError('https://provider.test/chat?key=' + token, 429, token,
                                              {'Authorization': 'Bearer ' + token}, io.BytesIO(body))

        stderr = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(week.urllib.request, 'build_opener', return_value=Opener()), \
                patch.dict(os.environ, {'GITHUB_ACTIONS': '', mp.ENV_ROUND: '',
                                        'XINZHI_LLM_ENDPOINT': 'https://provider.test/chat',
                                        'XINZHI_LLM_MODEL': 'glm-test', 'XINZHI_LLM_API_KEY': token}), \
                contextlib.redirect_stderr(stderr):
            report = week.configured_batch([selected], {'entries': {}}, Path(tmp) / 'cache', {'days': {}}, Path(tmp) / 'ledger', 8)
        self.assertEqual(report['blocker'], 'provider_http_429')
        self.assertIn('step=week_precompute http=429 code=1113 message=余额不足', stderr.getvalue())
        self.assertNotIn(token, stderr.getvalue())


if __name__ == '__main__':
    unittest.main()
