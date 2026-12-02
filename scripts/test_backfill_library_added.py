import contextlib
import io
import json
import unittest
from unittest.mock import patch

import backfill_library_added as backfill


class BackfillLibraryAddedTests(unittest.TestCase):
    def test_preview_walks_pages_and_apply_is_the_only_write_mode(self):
        pages = iter([
            {'ok': True, 'apply': False, 'reads': 41, 'writes': 0, 'complete': False, 'cursor': 'next',
             'results': [{'doi': '10.1000/synthetic', 'result': 'would_set_first_available', 'firstAvailableAt': '2026-11-20T00:00:00.000Z', 'source': 'muse_job'}]},
            {'ok': True, 'apply': False, 'reads': 21, 'writes': 0, 'complete': True,
             'results': [{'doi': '10.1000/other', 'result': 'would_index'}]},
        ])
        seen = []

        def post(url, body, token):
            seen.append((url, body, token))
            return next(pages)

        with patch.object(backfill, 'request_json', post), patch.object(backfill.time, 'sleep'), \
             patch.dict(backfill.os.environ, {'XINZHI_METADATA_BACKFILL_TOKEN': 'synthetic-token'}), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(backfill.main([]), 0)
            report = json.loads(output.getvalue())
        self.assertEqual(report['mode'], 'preview')
        self.assertEqual(report['reads'], 62)
        self.assertEqual(report['writes'], 0)
        self.assertEqual(report['counts']['would_set_first_available'], 1)
        self.assertEqual(report['counts']['would_index'], 1)
        self.assertEqual(seen[0][1]['apply'], False)
        self.assertNotIn('cursor', seen[0][1])
        self.assertEqual(seen[1][1]['cursor'], 'next')
        self.assertTrue(all(call[0] == backfill.ENDPOINT and call[2] == 'synthetic-token' for call in seen))

    def test_apply_sends_apply_true(self):
        def post(url, body, token):
            self.assertEqual(body, {'apply': True})
            return {'ok': True, 'apply': True, 'reads': 3, 'writes': 2, 'complete': True,
                    'results': [{'doi': '10.1000/synthetic', 'result': 'set_first_available'}]}

        with patch.object(backfill, 'request_json', post), \
             patch.dict(backfill.os.environ, {'XINZHI_METADATA_BACKFILL_TOKEN': 'synthetic-token'}), \
             contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(backfill.main(['--apply']), 0)
        self.assertEqual(json.loads(output.getvalue())['counts']['set_first_available'], 1)

    def test_missing_token_is_rejected_before_any_request(self):
        with patch.object(backfill, 'request_json') as post, \
             patch.dict(backfill.os.environ, {}, clear=True):
            with self.assertRaises(SystemExit):
                backfill.main([])
        post.assert_not_called()
