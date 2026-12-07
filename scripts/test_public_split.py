"""Synthetic round trips exercise every deferred global without production counts."""
import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from public_split import build_assets, js, split_parts, select_first_screen
from public_bundle import bundle_text, bundle_files, radar_text, _global


class PublicSplitTests(unittest.TestCase):
    def payload(self):
        papers = [{'id': 'same', 'doi': '10.example/a', 'autoPick': {'d': '2026-11-12'}},
                  {'id': 'other'}, {'id': 'board', 'doi': '10.example/b', 'weeklyPick': 1},
                  {'id': 'same'}, {'id': 'old', 'autoPick': {'d': '2026-11-11'}}]
        return dict(FEEDS={'updatedAt': 'now', 'windowDays': 14, 'items': papers},
                    LIBRARY={'generatedAt': 'now', 'papers': [{'id': 'lib'}], 'pdfIds': ['lib']},
                    SOURCE_HEALTH={'checkedAt': 'now', 'sources': [{'id': 'source'}], 'pubmedFetch': {'status': 'ok'}},
                    CURATED=[], CONTENT_STATUS={'builtAt': 'now'}, JOURNAL_METRICS={'journals': []},
                    QUICKLOOKS={'10.example/a': {'one_line': 'latest'}, '10.example/b': {'one_line': 'rest'}},
                    PREGENERATED={'other': {'title': 'rest'}, 'doi:10.example/b': {'translation': {'abstract_zh': '译文'}, 'quicklook': {'one_line': 'board'}, 'study': {'papers': []}}},
                    WEEKLY_BOARD={'items': [papers[2]]}, DEEP_READINGS={'items': [{'id': 'reading'}]},
                    RADAR={'rows': [['recent']], 'jn': ['journal']})

    def test_roundtrip_every_global_and_original_item_order(self):
        data = self.payload()
        data['CURATED'] = [{'title': 'window.FEEDS= is not a data assignment'}]
        untouched = copy.deepcopy(data)
        archive = {'rows': [['older']], 'jn': ['journal']}
        source = '(()=>{function receive(payload){window.WEEKLY_BOARD=payload}})();'
        files, app, css = build_assets(data, js('RADAR_ARCHIVE', archive), [source], 'body{}')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root/name).parent.mkdir(parents=True, exist_ok=True)
                (root/name).write_text(text)
            (root/'index.html').write_text('<link href="'+css+'"><script src="'+app+'"></script>')
            rebuilt = bundle_text(root)
            for name, value in data.items():
                with self.subTest(name=name):
                    assignment = next(part for part in rebuilt.split('\n;\n') if part.startswith(f'window.{name}='))
                    self.assertEqual(_global(assignment, name), value)
            self.assertTrue(rebuilt.endswith(source))
            setup = 'window.FIXTURE=true;'
            with_setup = bundle_text(root, before_app=setup)
            boundary = '\n;\n'
            self.assertEqual(with_setup, rebuilt.removesuffix(source) + setup + boundary + source)
            self.assertEqual(list(_global(rebuilt, 'PREGENERATED').keys()), list(data['PREGENERATED'].keys()))
            self.assertEqual(list(_global(rebuilt, 'PREGENERATED')['doi:10.example/b'].keys()), list(data['PREGENERATED']['doi:10.example/b'].keys()))
            self.assertEqual(_global(radar_text(root), 'RADAR_ARCHIVE'), archive)
            self.assertEqual(set(bundle_files(root)), {root/name for name in files if name.endswith('.js')})
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            for name, value in data.items():
                with self.subTest(name=name):
                    assignment = next(part for part in node.split('\n;\n') if part.startswith(f'window.{name}='))
                    self.assertEqual(_global(assignment, name), value)
            self.assertEqual(list(_global(node, 'PREGENERATED').keys()), list(data['PREGENERATED'].keys()))
            self.assertEqual(list(_global(node, 'PREGENERATED')['doi:10.example/b'].keys()), list(data['PREGENERATED']['doi:10.example/b'].keys()))
        self.assertEqual(data, untouched)
        self.assertEqual(build_assets(data, js('RADAR_ARCHIVE', archive), [source], 'body{}'), (files, app, css))

    def test_first_screen_and_partition_keys(self):
        data = self.payload()
        at, quick, prepared = select_first_screen(data['FEEDS'], [], data['LIBRARY'], data['WEEKLY_BOARD'])
        self.assertEqual([data['FEEDS']['items'][i] for i in at], [p for p in data['FEEDS']['items'] if p.get('autoPick') or p.get('weeklyPick')])
        first, parts = split_parts(data)
        self.assertEqual(set(first['QUICKLOOKS']), {'10.example/a'})
        self.assertEqual(first['PREGENERATED'], {'doi:10.example/b': {'quicklook': {'one_line': 'board'}}})
        self.assertNotIn('RADAR', first)
        self.assertNotIn('DEEP_READINGS', first)
        self.assertNotIn('WEEKLY_BOARD', first)
        self.assertEqual(first['FEEDS']['order']['total'], len(data['FEEDS']['items']))
        self.assertEqual(parts['feeds']['at'], [i for i in range(len(data['FEEDS']['items'])) if i not in at])
        curated = [{'id': 'curated-only', 'doi': '10.example/c', 'hasDraft': True, 'draftData': {'published': '2026-11-13'}}]
        _, latest_keys, _ = select_first_screen(data['FEEDS'], curated, data['LIBRARY'], data['WEEKLY_BOARD'])
        self.assertEqual(latest_keys, set())

    def test_pregenerated_splits_by_weekly_board_tr_keys(self):
        board_items = [
            {'id': 'b-both', 'pmid': '1001', 'doi': '10.Example/B1', 'weeklyPick': 1},
            {'id': 'b-doi', 'doi': '10.Example/B2', 'weeklyPick': 2},
            {'id': 'b-pmid', 'pmid': '1003', 'weeklyPick': 3},
        ]
        pregenerated = {
            'pmid:9001': {'translation': {'abstract_zh': '非周榜'}, 'title': 'offweek-pmid'},
            'pmid:1001': {
                'translation': {'abstract_zh': '双键译文'},
                'quicklook': {'one_line': 'both-pmid-ql'},
                'study': {'papers': [{'key': 'pmid:1001'}]},
                'meta': {'builtAt': '2026-11-14'},
            },
            'doi:10.example/b1': {'title': 'both-doi-alias'},
            'doi:10.example/b2': {'quicklook': {'one_line': 'doi-ql'}, 'translation': {'abstract_zh': 'DOI译文'}},
            'pmid:1003': {'translation': {'abstract_zh': '仅译文无速览'}},
            'doi:10.example/off': {'title': 'offweek-doi'},
        }
        data = self.payload()
        data['FEEDS'] = {'updatedAt': 'now', 'windowDays': 14, 'items': list(board_items)}
        data['WEEKLY_BOARD'] = {'items': board_items}
        data['PREGENERATED'] = pregenerated
        first, parts = split_parts(data)
        self.assertEqual(first['PREGENERATED'], {
            'pmid:1001': {'quicklook': {'one_line': 'both-pmid-ql'}},
            'doi:10.example/b2': {'quicklook': {'one_line': 'doi-ql'}},
        })
        self.assertNotIn('quicklook', parts['pregenerated']['items']['pmid:1001'])
        self.assertEqual(set(parts['pregenerated']['items']['pmid:1001']), {'translation', 'study', 'meta'})
        self.assertEqual(parts['pregenerated']['items']['pmid:1003'], {'translation': {'abstract_zh': '仅译文无速览'}})
        self.assertEqual(parts['pregenerated']['items']['doi:10.example/b1'], {'title': 'both-doi-alias'})
        files, app, css = build_assets(data, js('RADAR_ARCHIVE', {'rows': []}), ['// app'], 'body{}')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / 'index.html').write_text('<link href="' + css + '"><script src="' + app + '"></script>')
            py_pre = _global(bundle_text(root), 'PREGENERATED')
            self.assertEqual(py_pre, pregenerated)
            self.assertEqual(list(py_pre.keys()), list(pregenerated.keys()))
            for k in pregenerated:
                self.assertEqual(list(py_pre[k].keys()), list(pregenerated[k].keys()))
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            node_pre = _global(node, 'PREGENERATED')
            self.assertEqual(node_pre, pregenerated)
            self.assertEqual(list(node_pre.keys()), list(pregenerated.keys()))
            for k in pregenerated:
                self.assertEqual(list(node_pre[k].keys()), list(pregenerated[k].keys()))
        no_board = {**data, 'WEEKLY_BOARD': None}
        first_none, parts_none = split_parts(no_board)
        self.assertEqual(first_none['PREGENERATED'], {})
        self.assertEqual(parts_none['pregenerated'], {'items': pregenerated})

    def test_feed_abstracts_roundtrip_outside_the_card_index(self):
        data = self.payload()
        data['FEEDS']['items'] = [
            {'id': 'keep', 'title': 'Kept on the card', 'doi': '10.example/keep'},
            {'id': 'heavy', 'title': 'Stroke outcomes', 'summary': 'machine learning in hospital patients ' + ('A' * 80),
             'abstractSections': [{'label': 'Results', 'text': 'The trial met its endpoint.'}],
             'authors': ['Ada Lovelace'], 'url': 'https://example.invalid/heavy'},
        ]
        data['RADAR'] = {'rows': [['9', '10.example/r', '2026-11-02', 0, 0, 0, 0, [], 'Recent title']], 'jn': ['Circulation'], 'abs': {'9': [['', 'machine learning abstract']]}, 'zh': {'9': '近期题名'}}
        untouched = copy.deepcopy(data)
        archive = {
            'v': 1, 'updatedAt': '2026-11-19T00:00:00Z', 'jn': ['Circulation', 'JAMA'], 'pub': ['AHA'], 'tier': ['综合医学与其他'],
            'design': ['研究类型待核验'], 'tag': [], 'abs': {'1': [['', 'deep learning in clinic']]}, 'zh': {'1': '十月', '2': '九月'},
            'rows': [
                ['1', '', '2026-10-26', 0, 0, 0, 0, [], 'Stroke machine learning outcomes'],
                ['2', '', '2026-09-20', 1, 0, 0, 0, [], 'Older archive title'],
            ],
        }
        files, app, css = build_assets(data, js('RADAR_ARCHIVE', archive), ['// app'], 'body{}')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / 'index.html').write_text('<link href="' + css + '"><script src="' + app + '"></script>')
            self.assertEqual(_global(bundle_text(root), 'FEEDS'), data['FEEDS'])
            self.assertEqual(_global(bundle_text(root), 'RADAR'), data['RADAR'])
            self.assertEqual(_global(radar_text(root), 'RADAR_ARCHIVE'), archive)
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            self.assertEqual(_global(node, 'FEEDS'), data['FEEDS'])
            self.assertEqual(_global(node, 'RADAR'), data['RADAR'])
            manifest = _global((root / app).read_text(), 'XINZHI_PARTS')
            feed_part = json.JSONDecoder().raw_decode((root / manifest['parts']['feeds']['src']).read_text().split(',', 1)[1])[0]
            heavy = next(item for item in feed_part['items'] if item['id'] == 'heavy')
            self.assertNotIn('summary', heavy)
            self.assertNotIn('authors', heavy)
            self.assertEqual(heavy.get('hs'), 1)
            self.assertEqual(heavy.get('xh'), 1)
            self.assertTrue(any(name.startswith('assets/radar-') for name in files))
            src = _global((root / app).read_text(), 'RADAR_SRC')
            self.assertIsInstance(src, dict)
            self.assertEqual([shard['month'] for shard in src['shards']], ['2026-09', '2026-10'])
        self.assertEqual(data, untouched)

    def test_quicklook_months_load_on_demand_and_roundtrip(self):
        from release_integrity import is_published_file
        data = self.payload()
        data['FEEDS']['items'] = [
            {'id': 'dec', 'doi': '10.example/dec', 'date': '2026-12-05', 'title': 'December heart'},
            {'id': 'oct', 'doi': '10.example/oct', 'date': '2026-10-02', 'title': 'October heart'},
            {'id': 'old', 'doi': '10.example/old', 'date': '2025-06-01', 'title': 'Older heart'},
            {'id': 'pick', 'doi': '10.example/a', 'date': '2026-12-06', 'autoPick': {'d': '2026-12-06'}},
        ]
        data['LIBRARY'] = {'generatedAt': 'now', 'papers': [{'id': 'lib', 'doi': '10.example/lib', 'pmid': '555', 'date': '2024-03-04'}], 'pdfIds': []}
        data['QUICKLOOKS'] = {
            '10.example/a': {'one_line': 'first-screen', 'generatedAt': '2026-12-06'},
            '10.example/dec': {'one_line': '十二月', 'pmid': '111', 'generatedAt': '2026-12-06'},
            '10.example/oct': {'one_line': '十月', 'generatedAt': '2026-10-03'},
            '10.example/old': {'one_line': '二五年', 'generatedAt': '2026-11-01'},
            '10.example/lib': {'one_line': '库里的', 'generatedAt': '2026-11-02'},
            '10.example/orphan': {'one_line': '没有题录', 'pmid': '999', 'generatedAt': '2026-10-08'},
        }
        data['RADAR'] = {'rows': [['111', '10.example/dec', '2026-12-05', 0, 0, 0, 0, [], 'December heart']]}
        untouched = copy.deepcopy(data)
        files, app, css = build_assets(data, js('RADAR_ARCHIVE', {'rows': [['555', '10.example/lib', '2024-03-04']]}), ['// app'], 'body{}')
        month_files = {name: text for name, text in files.items() if '/data-qlyear-' in name or '/data-qlloose-' in name}
        self.assertTrue(month_files)
        for name in month_files:
            self.assertTrue(is_published_file(name), name)
        joined = '\n'.join(month_files.values())
        self.assertIn('十二月', joined)
        self.assertNotIn('first-screen', joined)
        ids = []
        for text in month_files.values():
            body = json.loads(text.split('window.XINZHI_QL_YEAR&&window.XINZHI_QL_YEAR(', 1)[1].rstrip().rstrip(');'))
            ids.append(body['id'])
            if body['id'] == '2026-12':
                self.assertEqual(set(body['items']), {'10.example/dec'})
                self.assertEqual(body['from'], '2026-12-01')
                self.assertEqual(body['to'], '2026-12-31')
            if body['id'] == '2025-06':
                self.assertEqual(set(body['items']), {'10.example/old'})
            if body['id'] == '2024-03':
                self.assertEqual(set(body['items']), {'10.example/lib'})
            if body['id'] == 'loose-2026-10':
                self.assertTrue(body.get('loose'))
                self.assertEqual(set(body['items']), {'10.example/orphan'})
                self.assertNotIn('from', body)
        self.assertEqual(sorted(ids), ['2024-03', '2025-06', '2026-10', '2026-12', 'loose-2026-10'])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / 'index.html').write_text('<link href="' + css + '"><script src="' + app + '"></script>')
            self.assertEqual(_global(bundle_text(root), 'QUICKLOOKS'), data['QUICKLOOKS'])
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            self.assertEqual(_global(node, 'QUICKLOOKS'), data['QUICKLOOKS'])
            self.assertIn(root / next(iter(month_files)), set(bundle_files(root)))
        self.assertEqual(data, untouched)

    def test_build_twice_cleans_legacy_and_stale_assets(self):
        import contextlib
        import io
        from unittest.mock import patch
        import build_public as builder
        from test_release_build import synthetic_root
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            synthetic_root(root)
            dest = root/'public'
            with patch.object(builder, 'ROOT', root), patch.object(builder, 'DEST', dest), contextlib.redirect_stdout(io.StringIO()):
                builder.main()
                def snapshot():
                    return {p.relative_to(dest).as_posix(): p.read_bytes() for p in dest.rglob('*') if p.is_file()}
                before = snapshot()
                for name in ('public.js', 'radar.js', 'style.css'):
                    (dest/name).write_text('// previous output')
                (dest/'assets/app.aaaaaaaaaaaa.js').write_text('// stale')
                (dest/'shards').mkdir(exist_ok=True)
                (dest/'shards/readings-2026-01.aaaaaaaaaaaa.js').write_text('// stale')
                # A reverted receipt cannot change published asset hashes.
                (root/'docs/public-manifest.json').write_text('{}')
                builder.main()
                self.assertEqual(snapshot(), before)
