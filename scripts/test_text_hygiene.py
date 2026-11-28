"""Exercise text writers and the offline public-data gate."""
import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import archive_details
from audit_text_hygiene import ROOT, audit
from build_public import split_deep_readings
import fetch_archive
import fetch_pubmed
import generate_quicklooks
from public_split import build_assets, js
from refresh_feeds import parse_feed
from text_hygiene import artifact_counts, normalize_text
import translate_titles


class TextHygieneTests(unittest.TestCase):
    def test_each_artifact(self):
        for kind, text, reference, count in (
            ('octal_escape', r'A\342\200\224B', None, 3),
            ('octal_escape', r'A\037B\035C', None, 2),
            ('hex_escape', r'\xe2\x80\x94', None, 3),
            ('unicode_escape', r'\u2014', None, 1),
            ('nested_html_entity', '&amp;amp; &amp;lt;', None, 2),
            ('html_entity', '&ge; &#8805; &#x2265;', None, 3),
            ('control', 'one\x1ftwo\x85three', None, 2),
            ('replacement', 'mo\ufffdel', None, 1),
            ('mojibake', 'JosÃ© â€” â€™', None, 3),
            ('bare_dash_residue', 'Code 037, MRI 035 CT', 'Code 037, MRI — CT', 1),
        ):
            with self.subTest(kind=kind, text=text):
                self.assertEqual(artifact_counts(text, reference=reference)[kind], count)

    def test_legitimate_text_and_numbers_survive(self):
        for text in (
            'N-acetyl-L-cysteine, Na⁺/K⁺-ATPase, Fe2(SO4)3',
            'C-reactive protein ≥ 4, TNF-α and β-blockers',
            '中文标点，括号（样本）；风险：低。',
            r'Path A\B; literal \ in a LaTeX-free title',
            'NCT03701234, sample 035, 254 037 participants',
            'SÃO PAULO & Co.; AT&T; unknown &copycat;',
        ):
            with self.subTest(text=text):
                self.assertFalse(any(artifact_counts(text, reference=text).values()))
                self.assertEqual(normalize_text(text), text)
        self.assertEqual(artifact_counts('037', reference='study —')['bare_dash_residue'], 0)
        self.assertEqual(artifact_counts('one\n\ntwo')['control'], 0)
        self.assertEqual(artifact_counts('one\ntwo', single_line=True)['control'], 1)

    def test_decoding_order_and_unrecoverable_text(self):
        text = r'José\342\x80\224 A &amp;lt;B&amp;gt; \uD83D\uDE00 â€™'
        expected = 'José— A <B> 😀 ’'
        self.assertEqual(normalize_text(text), expected)
        self.assertEqual(normalize_text(expected), expected)
        self.assertEqual(normalize_text(r'A\037B\035C'), 'A B C')
        self.assertEqual(normalize_text(r'\xFF \777 \uD800 �'), r'\xFF \777 \uD800 �')

    def test_rss_ingest_decodes_text_and_flattens_wiley_author_wrapping(self):
        xml = r'''<rss xmlns:dc="urn:dc"><channel><item>
          <title>Cardiac MRI \342\200\224 cohort</title>
          <link>https://example.invalid/article</link>
          <description><![CDATA[<p>JosÃ© &amp;lt;4</p>]]></description>
          <dc:creator>First Author,
                Second Author</dc:creator></item></channel></rss>'''.encode()
        rows = parse_feed(xml, {'id': 'wiley-fixture', 'name': 'Cardiology', 'url': 'https://example.invalid/feed'})['items']
        self.assertEqual(rows[0]['title'], 'Cardiac MRI — cohort')
        self.assertEqual(rows[0]['summary'], 'José <4')
        self.assertEqual(rows[0]['authors'], ['First Author, Second Author'])

    def test_pubmed_and_crossref_ingest(self):
        xml = r'''<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID>
          <Article><ArticleTitle>Cardiac \u2014 study</ArticleTitle><Abstract>
          <AbstractText Label="METHODS">A &amp;amp; B &#x85; &lt;5</AbstractText>
          </Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'''
        paper = fetch_pubmed.parse(ET.fromstring(xml))[0]
        self.assertEqual(paper['title'], 'Cardiac — study')
        self.assertEqual(paper['summary'], 'METHODS: A & B <5')
        self.assertEqual(archive_details.parse_efetch(xml)['123']['a'][0]['t'], 'A & B <5')
        self.assertEqual(fetch_archive.ingest({'123': {'t': r'Cardiac \u2014 study.'}})[0]['title'], paper['title'])
        with patch.object(archive_details, 'get', return_value={'message': {'abstract': '<jats:p>JosÃ© &amp;ge;4</jats:p>'}}):
            self.assertEqual(archive_details.crossref_abs('10.1000/example'), 'José ≥4')

    def test_translation_dry_run_counts_invalid_cache_without_writing(self):
        cache = {'pmid:123': '心脏�病', 'pmid:456': '阈值 &ge; 4', 'pmid:789': None}
        titles = [('pmid:123', 'Heart disease'), ('pmid:456', 'Threshold'), ('pmid:321', 'New title')]
        with patch.object(translate_titles, 'rj', return_value=cache), patch.object(
            translate_titles, 'collect', return_value=titles
        ), patch.object(translate_titles, 'call') as call, patch.object(
            translate_titles, 'save_cache'
        ) as save, patch.object(sys, 'argv', ['translate_titles.py']), patch('builtins.print') as log:
            translate_titles.main()
        self.assertEqual(json.loads(log.call_args.args[0]), {
            'cached': 1, 'invalid_cached': 2, 'missing': 2, 'calls_needed': 1,
        })
        call.assert_not_called()
        save.assert_not_called()

    def test_translation_invalid_and_new_titles_share_one_batch_limit(self):
        invalid_titles = [(f'pmid:{n}', f'Invalid cached title {n}') for n in range(500)]
        valid_titles = [('pmid:500', 'Valid title'), ('pmid:501', 'Threshold')]
        cache = dict.fromkeys((key for key, _ in invalid_titles), '心脏�病')
        cache.update({'pmid:500': '有效标题', 'pmid:501': '阈值 &ge; 4'})
        titles = valid_titles + [('pmid:502', 'New title')] + invalid_titles
        env = {'XINZHI_LLM_ENDPOINT': 'https://example.invalid', 'XINZHI_LLM_API_KEY': 'test-only', 'XINZHI_LLM_MODEL': 'test-model'}
        args = ['translate_titles.py', '--run', '--limit', '1']
        with patch.object(translate_titles, 'rj', side_effect=[cache.copy(), {}]), patch.object(
            translate_titles, 'collect', return_value=titles
        ), patch.object(translate_titles, 'call', return_value={
            '0': '新标题', '1': r'心脏\u2014疾病', '2': '仍有�损坏',
        }) as call, patch.object(translate_titles, 'save_cache') as save, patch.dict(
            os.environ, env
        ), patch.object(sys, 'argv', args), patch('builtins.print') as log:
            translate_titles.main()

        self.assertEqual(call.call_count, 1)
        self.assertEqual(call.call_args.args[1], ['New title'] + [title for _, title in invalid_titles[:29]])
        save.assert_called_once_with(cache | {'pmid:0': '心脏—疾病', 'pmid:502': '新标题'})
        self.assertEqual(json.loads(log.call_args.args[0]), {
            'translated': 2, 'cached': 4, 'invalid_cached': 499, 'missing': 499,
        })

    def test_translation_failed_batch_leaves_old_cache_file_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'translations.json'
            original = json.dumps({'pmid:123': '心脏�病', 'pmid:456': '有效标题'}, indent=2).encode('utf-8')
            out.write_bytes(original)
            env = {'XINZHI_LLM_ENDPOINT': 'https://example.invalid', 'XINZHI_LLM_API_KEY': 'test-only', 'XINZHI_LLM_MODEL': 'test-model'}
            titles = [('pmid:123', 'Heart disease'), ('pmid:456', 'Valid title')]
            args = ['translate_titles.py', '--run', '--limit', '1']
            with patch.object(translate_titles, 'OUT', out), patch.object(
                translate_titles, 'collect', return_value=titles
            ), patch.object(translate_titles, 'call', side_effect=TimeoutError) as call, patch.dict(
                os.environ, env
            ), patch.object(sys, 'argv', args), patch('builtins.print'):
                translate_titles.main()

            self.assertEqual(call.call_count, 1)
            self.assertEqual(call.call_args.args[1], ['Heart disease'])
            self.assertEqual(out.read_bytes(), original)

    def test_quicklook_cleans_model_text_before_matching_quotes(self):
        abstract = 'The study reported a threshold of ≥4. The design did not confirm causation.'
        findings = [
            {'text': '阈值为4。', 'quote': r'The study reported a threshold of \u22654.'},
            {'text': '未证实因果。', 'quote': 'The design did not confirm causation.'},
        ]
        raw = {'title_zh': '阈值研究', 'one_line': '研究 &amp; 分析', 'design': '观察设计',
               'limits': '未证实因果', 'why_read': '核对证据', 'findings': findings}
        paper = {'id': 'pmid-123', 'pmid': '123', 'title': 'Trial'}
        staged, *_ = generate_quicklooks.batch(
            [paper], {'items': {}}, {}, {'model': 'test-model'}, datetime.date(2026, 11, 17), 1, 1,
            fetch=lambda _paper: {'abstract': abstract}, model=lambda *_: (raw, {}),
        )
        result = next(iter(staged['items'].values()))
        self.assertEqual(result['findings'][0]['quote'], 'The study reported a threshold of ≥4.')
        self.assertEqual(result['one_line'], '研究 & 分析')
        with self.assertRaisesRegex(generate_quicklooks.QuicklookError, 'invalid_field_one_line'):
            generate_quicklooks.normalize_model_output(dict(raw, one_line='观�测'))

    def test_bundle_audit_and_exit_status_cover_first_screen_parts_radar_shards_and_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / 'data'
            data.mkdir()
            (data / 'translations.json').write_text(json.dumps({'pmid:123': '题名�'}), encoding='utf-8')
            readings, shards = split_deep_readings({'items': [
                {'pmcid': 'PMC123', 'publishedOn': '2026-11-17', 'sections': {'design': {'text': 'Stage &amp;lt;4'}}},
            ]})
            radar = {'rows': [['123', '', '', 0, 0, 0, 0, [], 'MRI 037 CT']]}
            public = {
                'CURATED': [{'id': 'rss-test', 'title': r'Title \u2014 here', 'url': 'https://example.invalid/?x=1&amp;y=2'}],
                'CONTENT_STATUS': {}, 'JOURNAL_METRICS': {}, 'FEEDS': {'items': [
                    {'id': 'rss-test-2', 'summary': 'JosÃ©', 'authors': ['First,\nSecond'],
                     'quantitativeMetrics': {'effectSizes': 'OR &#8805; 2', 'trialId': 'NCT03701234'}},
                ]}, 'LIBRARY': {'papers': [], 'pdfIds': []}, 'SOURCE_HEALTH': {},
                'DEEP_READINGS': readings,
            }
            assets, app, _ = build_assets(public, js('RADAR_ARCHIVE', radar), [r'const regex = /\u2014/;'], '')
            for name, content in {**{k: v.encode() for k, v in assets.items()}, **shards}.items():
                path = root / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(content)
            (root / 'index.html').write_text(f'<script src="{app}"></script>', encoding='utf-8')
            reference = root / 'reference.json'
            reference.write_text(json.dumps({'123': {'title': 'MRI — CT'}}), encoding='utf-8')
            report = audit(root, data, json.loads(reference.read_text(encoding='utf-8')))
            self.assertEqual({row['artifact']: (row['source'], row['example_ids']) for row in report['groups']}, {
                'replacement': ('translate_titles.py', ['pmid:123']),
                'unicode_escape': ('refresh_feeds.py', ['rss-test']),
                'mojibake': ('refresh_feeds.py', ['rss-test-2']),
                'control': ('refresh_feeds.py', ['rss-test-2']),
                'html_entity': ('enrich_metadata.py (metric extraction)', ['rss-test-2']),
                'nested_html_entity': ('daily_fulltext.py', ['PMC123']),
                'bare_dash_residue': ('fetch_archive.py', ['123']),
            })
            proc = subprocess.run(
                [sys.executable, str(ROOT / 'scripts/audit_text_hygiene.py'), '--public-dir', str(root),
                 '--data-dir', str(data), '--dash-reference', str(reference), '--check'],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertEqual(json.loads(proc.stdout), report)

    def _write_sharded_quicklooks_bundle(self, root):
        import public_split
        quicklooks = {
            '10.1000/pick1': {'title_zh': '首屏标题', 'one_line': 'JosÃ©'},
        }
        # Populate enough entries so QUICKLOOK_SHARD_TARGET_BYTES=150 produces >=2 shards.
        shard_inputs = {
            '10.1000/bulk-a': {'title_zh': r'标题\u2014甲', 'one_line': '速览 &amp;lt;1', 'abstract': 'A' * 60},
            '10.1000/bulk-b': {'title_zh': '标题乙', 'one_line': '速览乙', 'why_read': r'原因\u2014乙'},
            '10.1000/bulk-c': {'title_zh': '标题丙', 'one_line': '速览丙', 'design': 'Cohort\ufffd'},
            '10.1000/bulk-d': {'title_zh': '标题丁', 'one_line': '速览丁', 'limits': 'Limit &#8805; 1'},
            '10.1000/bulk-e': {'title_zh': '标题戊', 'one_line': '速览戊', 'abstract': r'Abs \xe2\x80\x94'},
            '10.1000/bulk-f': {'title_zh': '标题己', 'one_line': '速览己', 'why_read': 'Clean\x1f'},
        }
        quicklooks.update(shard_inputs)
        readings, _ = split_deep_readings({'items': []})
        public = {
            'CURATED': [],
            'CONTENT_STATUS': {},
            'JOURNAL_METRICS': {},
            'FEEDS': {'items': [{'id': 'cand-pick', 'doi': '10.1000/pick1', 'autoPick': {'d': '2026-11-17', 'r': 1}}]},
            'LIBRARY': {'papers': [], 'pdfIds': []},
            'SOURCE_HEALTH': {},
            'QUICKLOOKS': quicklooks,
            'PREGENERATED': {},
            'DEEP_READINGS': readings,
            'WEEKLY_BOARD': {'items': []},
            'RADAR': {'rows': []},
        }
        with patch.object(public_split, 'QUICKLOOK_SHARD_TARGET_BYTES', 150):
            assets, app, _ = build_assets(public, js('RADAR_ARCHIVE', {'rows': []}), ['// app\n'], 'body{}')
        for name, content in assets.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding='utf-8')
        (root / 'index.html').write_text(f'<script src="{app}"></script>', encoding='utf-8')
        return assets

    def test_sharded_quicklooks_audit_avoids_double_count_and_covers_all_shards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = self._write_sharded_quicklooks_bundle(root)
            shard_paths = sorted(k for k in assets if k.startswith('assets/data-quicklooks-'))
            self.assertGreaterEqual(len(shard_paths), 2)
            index_key = next(k for k in assets if k.startswith('assets/data-quicklooks.'))
            index_payload = json.JSONDecoder().raw_decode(assets[index_key].split(',', 1)[1])[0]
            self.assertGreaterEqual(
                len({meta['s'] for meta in index_payload['items'].values()}),
                2,
            )

            report = audit(root)
            self.assertEqual(report['totals'], {
                'octal_escape': 0,
                'hex_escape': 3,
                'unicode_escape': 2,
                'nested_html_entity': 1,
                'html_entity': 1,
                'control': 1,
                'replacement': 1,
                'mojibake': 1,
                'bare_dash_residue': 0,
            })
            # 1 pick item (2 prose fields) + 6 sharded items (18 prose fields across shards) = 20 strings.
            # Double-counting the index would add 12 more (title_zh + one_line for all 6 sharded items).
            self.assertEqual(report['strings_scanned']['public'], 20)
            by_key = {(row['artifact'], row['field']): (row['count'], row['example_ids']) for row in report['groups']}
            self.assertEqual(by_key[('mojibake', 'one_line')], (1, ['10.1000/pick1']))
            self.assertEqual(by_key[('unicode_escape', 'items.title_zh')], (1, ['10.1000/bulk-a']))
            self.assertEqual(by_key[('nested_html_entity', 'items.one_line')], (1, ['10.1000/bulk-a']))
            self.assertEqual(by_key[('unicode_escape', 'items.why_read')], (1, ['10.1000/bulk-b']))
            self.assertEqual(by_key[('replacement', 'items.design')], (1, ['10.1000/bulk-c']))
            self.assertEqual(by_key[('html_entity', 'items.limits')], (1, ['10.1000/bulk-d']))
            self.assertEqual(by_key[('hex_escape', 'items.abstract')], (3, ['10.1000/bulk-e']))
            self.assertEqual(by_key[('control', 'items.why_read')], (1, ['10.1000/bulk-f']))

    def test_sharded_quicklooks_audit_detects_index_shard_mismatch(self):
        def mutate_part(path, mutator):
            raw = path.read_text(encoding='utf-8')
            prefix, rest = raw.split('window.XINZHI_PART(', 1)
            part_name_json, payload_str = rest.split(',', 1)
            payload = json.JSONDecoder().raw_decode(payload_str)[0]
            mutator(payload)
            path.write_text(
                f'{prefix}window.XINZHI_PART({part_name_json},{json.dumps(payload, ensure_ascii=False, separators=(",", ":"))});',
                encoding='utf-8',
            )

        cases = [
            ('one_line_drift', lambda p: p['items']['10.1000/bulk-a'].__setitem__('one_line', 'tampered')),
            ('hasAbstract_drift', lambda p: p['items']['10.1000/bulk-b'].__setitem__('hasAbstract', True)),
            ('missing_key', lambda p: p['items'].__setitem__('10.1000/extra', {'s': '0', 'one_line': 'extra'})),
            ('wrong_shard_id', lambda p: p['items']['10.1000/bulk-a'].__setitem__('s', '999')),
        ]
        for label, mutator in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                assets = self._write_sharded_quicklooks_bundle(root)
                index_path = root / next(k for k in assets if k.startswith('assets/data-quicklooks.'))
                mutate_part(index_path, mutator)
                with self.assertRaises(ValueError):
                    audit(root)

        with self.subTest(case='duplicate_key_across_shards'), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            assets = self._write_sharded_quicklooks_bundle(root)
            shard_paths = sorted(k for k in assets if k.startswith('assets/data-quicklooks-'))
            first_shard = json.JSONDecoder().raw_decode((root / shard_paths[0]).read_text(encoding='utf-8').split(',', 1)[1])[0]
            dup_key, dup_val = next(iter(first_shard['items'].items()))
            mutate_part(root / shard_paths[1], lambda p: p['items'].__setitem__(dup_key, dup_val))
            with self.assertRaises(ValueError):
                audit(root)


def check_built():
    public = ROOT / 'public'
    data = ROOT / 'data'
    if not public.exists() and not data.exists():
        print('No built public/ or data/. Synthetic audit is covered by unittest discovery.')
        return 0
    report = audit(public if public.exists() else None, data if data.exists() else None)
    print(json.dumps(report, ensure_ascii=True, indent=2))
    return int(any(report['totals'].values()))


if __name__ == '__main__':
    if sys.argv[1:] == ['--check-built']:
        sys.exit(check_built())
    unittest.main()
