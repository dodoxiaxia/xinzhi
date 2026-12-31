#!/usr/bin/env python3
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import translate_titles


def row(key, title, date, paper_id):
    return (key, title, date, {'id': paper_id, 'title': title, 'doi': key.split(':', 1)[-1]})


class TitleTranslationPriorityTests(unittest.TestCase):
    def test_weekly_papers_outrank_held_backlog(self):
        weekly = row('doi:10.1111/jce.70601', 'Weekly paper title', '2026-12-30', 'weekly-1')
        held = row('doi:10.1000/held', 'Held backlog title', '2020-01-01', 'held-1')
        other = row('doi:10.1000/other', 'Other missing title', '2019-01-01', 'other-1')
        env = {'XINZHI_LLM_ENDPOINT': 'https://example.invalid', 'XINZHI_LLM_API_KEY': 'test-only',
               'XINZHI_LLM_MODEL': 'test-model'}
        with patch.object(translate_titles, 'rj', side_effect=[{}, {'endpoint': 'https://example.invalid', 'api_key': 'test-only', 'model': 'test-model'}]), patch.object(
            translate_titles, 'collect', return_value=[held, other, weekly]
        ), patch.object(translate_titles, 'weekly_ids', return_value={'weekly-1'}), patch.object(
            translate_titles, 'call', return_value={'0': '周榜论文标题'}
        ) as call, patch.object(translate_titles, 'save_cache'), patch.dict(
            os.environ, env
        ), patch.object(sys, 'argv', ['translate_titles.py', '--run', '--limit', '1']), patch(
            'title_translation_hold.load_ledger', return_value={'entries': {'doi:10.1000/held': {'reason': 'translation_missing'}}}
        ), patch('builtins.print'):
            translate_titles.main()
        self.assertEqual(call.call_args.args[1][0], 'Weekly paper title')

    def test_invalid_cached_space_thousands_are_retranslated(self):
        source = 'Outcomes after 800 000 implanted leads'
        cached = {'doi:10.1161/circep.126.014868': '植入 80 例导线后的结局'}
        titles = [row('doi:10.1161/circep.126.014868', source, '2026-12-20', 'weekly-rank-16')]
        env = {'XINZHI_LLM_ENDPOINT': 'https://example.invalid', 'XINZHI_LLM_API_KEY': 'test-only',
               'XINZHI_LLM_MODEL': 'test-model'}
        with patch.object(translate_titles, 'collect', return_value=titles), patch.object(
            translate_titles, 'weekly_ids', return_value={'weekly-rank-16'}
        ), patch.object(translate_titles, 'call', return_value={'0': '植入80万根导线后的结局'}) as call, patch.object(
            translate_titles, 'save_cache'
        ) as save, patch.object(translate_titles, 'rj', side_effect=[cached.copy(), {'endpoint': 'https://example.invalid', 'api_key': 'test-only', 'model': 'test-model'}]), patch.dict(
            os.environ, env
        ), patch.object(sys, 'argv', ['translate_titles.py', '--run', '--limit', '1']), patch(
            'title_translation_hold.load_ledger', return_value={'entries': {}}
        ), patch('builtins.print'):
            translate_titles.main()
        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args.args[1], [source])
        save.assert_called_once()
        self.assertEqual(save.call_args.args[0]['doi:10.1161/circep.126.014868'], '植入80万根导线后的结局')

    def test_cached_eighty_wan_matches_space_grouped_source(self):
        self.assertEqual(
            translate_titles.usable_cached_title('植入80万根导线后的结局', 'Outcomes after 800 000 implanted leads'),
            '植入80万根导线后的结局')
        self.assertEqual(
            translate_titles.usable_cached_title('植入800000根导线后的结局', 'Outcomes after 800 000 implanted leads'),
            '植入800000根导线后的结局')
        self.assertEqual(
            translate_titles.usable_cached_title('植入80例导线后的结局', 'Outcomes after 800 000 implanted leads'),
            '')


if __name__ == '__main__':
    unittest.main()
