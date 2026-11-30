"""Synthetic round trips exercise every deferred global without production counts."""
import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from public_split import (
    QUICKLOOK_SHARD_MAX_BYTES,
    build_assets,
    js,
    select_first_screen,
    shard_quicklooks,
    split_parts,
)
from public_bundle import bundle_text, bundle_files, radar_text, _global
from release_integrity import is_published_file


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
        untouched = copy.deepcopy(data)
        archive = {'rows': [['older']], 'jn': ['journal']}
        files, app, css = build_assets(data, js('RADAR_ARCHIVE', archive), ['// app'], 'body{}')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root/name).parent.mkdir(parents=True, exist_ok=True)
                (root/name).write_text(text)
            (root/'index.html').write_text('<link href="'+css+'"><script src="'+app+'"></script>')
            rebuilt = bundle_text(root)
            for name, value in data.items():
                with self.subTest(name=name):self.assertEqual(_global(rebuilt, name), value)
            self.assertEqual(list(_global(rebuilt, 'PREGENERATED').keys()), list(data['PREGENERATED'].keys()))
            self.assertEqual(list(_global(rebuilt, 'PREGENERATED')['doi:10.example/b'].keys()), list(data['PREGENERATED']['doi:10.example/b'].keys()))
            self.assertEqual(_global(radar_text(root), 'RADAR_ARCHIVE'), archive)
            self.assertEqual(set(bundle_files(root)), {root/name for name in files if name.endswith('.js')})
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            for name, value in data.items():self.assertEqual(_global(node, name), value)
            self.assertEqual(list(_global(node, 'PREGENERATED').keys()), list(data['PREGENERATED'].keys()))
            self.assertEqual(list(_global(node, 'PREGENERATED')['doi:10.example/b'].keys()), list(data['PREGENERATED']['doi:10.example/b'].keys()))
        self.assertEqual(data, untouched)
        self.assertEqual(build_assets(data, js('RADAR_ARCHIVE', archive), ['// app'], 'body{}'), (files, app, css))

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

    def test_quicklooks_sharding_is_deterministic_bounded_and_complete(self):
        data = self.payload()
        qls = {
            '10.example/a': {'one_line': 'latest'},
        }
        expected_deferred = {}
        for i in range(40):
            key = f'10.example/item-{i}' if i % 5 else f'pmid-{8000 + i}'
            entry = {
                'title_zh': f'中文标题 {i}',
                'one_line': f'一句话速览 {i}',
                'design': 'RCT',
                'limits': '样本量有限',
                'why_read': f'值得关注 {i}',
                'findings': [{'text': f'发现 {i}', 'quote': 'Quote ' + ('x' * 900)}],
                'abstract': 'Abstract body ' + ('y' * 900),
            }
            qls[key] = entry
            expected_deferred[key] = entry
        data['QUICKLOOKS'] = qls

        index1, shards1 = shard_quicklooks(expected_deferred, target_bytes=12_000, max_bytes=18_000)
        index2, shards2 = shard_quicklooks(expected_deferred, target_bytes=12_000, max_bytes=18_000)
        self.assertEqual((index1, shards1), (index2, shards2))
        self.assertGreater(len(shards1), 1)
        self.assertEqual(set(index1['shards'].values()), set(shards1))
        seen = []
        for path, text in shards1.items():
            self.assertTrue(is_published_file(path), path)
            self.assertLess(len(text.encode('utf-8')), 18_000)
            payload = json.loads(text.split(',', 1)[1][:-2])
            seen.extend(payload['items'].keys())
        self.assertEqual(len(seen), len(expected_deferred))
        self.assertEqual(set(seen), set(expected_deferred))
        for k, meta in index1['items'].items():
            self.assertIn(meta['s'], index1['shards'])
            self.assertEqual(meta['title_zh'], expected_deferred[k]['title_zh'])
            self.assertEqual(meta['one_line'], expected_deferred[k]['one_line'])
            self.assertTrue(meta['hasAbstract'])

        # Full build_assets round-trips identically through Python and Node bundle helpers.
        with patch('public_split.QUICKLOOK_SHARD_TARGET_BYTES', 12_000), patch('public_split.QUICKLOOK_SHARD_MAX_BYTES', 18_000):
            files, app, css = build_assets(data, js('RADAR_ARCHIVE', {'rows': []}), ['// app'], 'body{}')
        ql_assets = [k for k in files if k.startswith('assets/data-quicklooks-')]
        self.assertGreater(len(ql_assets), 1)
        for k in ql_assets:
            self.assertLess(len(files[k].encode('utf-8')), QUICKLOOK_SHARD_MAX_BYTES)
            self.assertTrue(is_published_file(k), k)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / 'index.html').write_text('<link href="' + css + '"><script src="' + app + '"></script>')
            self.assertEqual(_global(bundle_text(root), 'QUICKLOOKS'), qls)
            self.assertEqual(set(bundle_files(root)), {root / name for name in files if name.endswith('.js')})
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            self.assertEqual(_global(node, 'QUICKLOOKS'), qls)

        # Empty deferred set produces zero shard files; oversized entry fails closed.
        empty_index, empty_shards = shard_quicklooks({})
        self.assertEqual(empty_index, {'shards': {}, 'items': {}})
        self.assertEqual(empty_shards, {})
        with self.assertRaisesRegex(ValueError, 'exceeds shard limit'):
            shard_quicklooks({'10.example/huge': {'abstract': 'z' * 5000}}, target_bytes=1000, max_bytes=2000)

    def test_deferred_loader_deduplicates_inflight_and_retries_after_error(self):
        source = (Path(__file__).resolve().parents[1] / 'src/app/00z-deferred-parts.js').read_text(encoding='utf-8')
        node_script = r'''
const assert = require('assert');
const vm = require('vm');
const source = process.argv[1];
const inserted = [];
const removed = [];
const windowObj = {
  XINZHI_PARTS: {
    v: 1,
    parts: {
      feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
      quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
    },
  },
  QUICKLOOKS: {},
  PREGENERATED: {},
};
const ctx = vm.createContext({
  window: windowObj,
  FEEDS: { items: [] },
  LIBRARY: { papers: [] },
  CURATED: [],
  HEALTH: { sources: [] },
  allPapersMap: new Map(),
  STATIC_DOI_PAPERS: [],
  DOI_FULLTEXT: new Map(),
  PDF_LIBRARY_IDS: new Set(),
  state: { mode: 'candidates', search: '', reading: 'quicklook', weeklyPane: 'board', activeDrawerPaper: null, day: '', sort: 'date' },
  urlParams: { get: () => null },
  activeDeepReadingId: null,
  _maxDateCache: null,
  $: () => null,
  document: {
    activeElement: null,
    head: { appendChild: el => inserted.push(el) },
    createElement: tag => ({
      tagName: String(tag).toUpperCase(),
      src: '',
      async: false,
      onload: null,
      onerror: null,
      remove() { removed.push(this); },
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
  },
  exactDoi: () => false,
  qlKey: p => p && (p.doi ? String(p.doi).toLowerCase() : ('pmid-' + p.pmid)),
  quicklookFullOf: p => {
    const k = p && (p.doi ? String(p.doi).toLowerCase() : ('pmid-' + p.pmid));
    const entry = windowObj.QUICKLOOKS[k];
    return entry && (entry.abstract || (entry.findings && entry.findings.length)) ? entry : null;
  },
  normalizePaper: p => p,
  forgetPaper: () => {},
  expandRadar: () => {},
  updateHeaderBadges: () => {},
  updateHuddleCounter: () => {},
  captureFtFormSnapshots: () => [],
  restoreFtFormSnapshots: () => {},
  renderStream: () => {},
  renderSidebarFilters: () => {},
  renderWeeklyAuto: () => {},
  renderDailyDeepRead: () => {},
  renderNextCandidates: () => {},
  renderSourcesHealth: () => {},
  openReaderDrawer: () => {},
  openHuddleModal: () => {},
});
vm.runInContext(source + '\nthis.__loader = { loadPart, retryParts, quicklookShardFor };', ctx);

const shardSrc = 'assets/data-quicklooks-2.0123456789ab.js';
windowObj.XINZHI_PART('quicklooks', {
  shards: { '2': shardSrc },
  items: {
    '10.1000/alpha': { s: '2', title_zh: '文献甲', one_line: '速览甲' },
    '10.1000/beta': { s: '2', title_zh: '文献乙', one_line: '速览乙' },
  },
});

const paperA = { id: 'p-a', doi: '10.1000/alpha' };
const paperB = { id: 'p-b', doi: '10.1000/beta' };
const shardA = ctx.__loader.quicklookShardFor(paperA);
const shardB = ctx.__loader.quicklookShardFor(paperB);
assert.strictEqual(shardA, 'quicklooks-2');
assert.strictEqual(shardB, 'quicklooks-2');

// Multiple consecutive in-flight calls for the same shard must insert only 1 script.
ctx.__loader.loadPart(shardA);
ctx.__loader.loadPart(shardB);
ctx.__loader.loadPart(shardA);
ctx.__loader.loadPart(shardB);
ctx.__loader.loadPart('quicklooks-2');
assert.strictEqual(inserted.length, 1);
assert.strictEqual(inserted[0].src, shardSrc);
assert.strictEqual(windowObj.XINZHI_DATA_STATE['quicklooks-2'], 'loading');

// Simulated error moves shard into 'error' and removes failed script element.
inserted[0].onerror();
assert.strictEqual(windowObj.XINZHI_DATA_STATE['quicklooks-2'], 'error');
assert.strictEqual(removed.length, 1);

// Retry inserts a 2nd script and succeeds once shard payload + onload run.
// verify-allow: 测试被测模块 retryParts() 的失败恢复逻辑，并非重试断言
ctx.__loader.retryParts(['quicklooks-2']);
assert.strictEqual(inserted.length, 2);
assert.strictEqual(inserted[1].src, shardSrc);
assert.strictEqual(windowObj.XINZHI_DATA_STATE['quicklooks-2'], 'loading');
windowObj.XINZHI_PART('quicklooks-2', {
  items: {
    '10.1000/alpha': { one_line: '速览甲', findings: [{ text: '要点甲', quote: 'Quote A' }], abstract: 'Abs A' },
    '10.1000/beta': { one_line: '速览乙', findings: [{ text: '要点乙', quote: 'Quote B' }], abstract: 'Abs B' },
  },
});
inserted[1].onload();
assert.strictEqual(windowObj.XINZHI_DATA_STATE['quicklooks-2'], 'loaded');
assert.strictEqual(windowObj.QUICKLOOKS['10.1000/alpha'].abstract, 'Abs A');
assert.strictEqual(windowObj.QUICKLOOKS['10.1000/beta'].abstract, 'Abs B');

// Re-opening after load issues no new request.
assert.strictEqual(ctx.__loader.quicklookShardFor(paperB), '');
ctx.__loader.loadPart('quicklooks-2');
assert.strictEqual(inserted.length, 2);
'''
        subprocess.run(['node', '-e', node_script, source], check=True)

    def test_feeds_heavy_fields_deferred_for_non_latest_and_roundtrip(self):
        data = self.payload()
        data['FEEDS']['items'] = [
            {
                'id': 'latest-ap',
                'doi': '10.example/latest',
                'autoPick': {'d': '2026-11-14', 'r': 1},
                'summary': 'Latest abstract',
                'affiliations': ['Hospital A'],
                'authors': ['Alice'],
                'abstractSections': [{'label': 'BG', 'text': 'Text'}],
                'quantitativeMetrics': {'sampleSize': '100'},
            },
            {
                'id': 'older-ap',
                'doi': '10.example/older',
                'summary': 'Older abstract',
                'autoPick': {'d': '2026-11-13', 'r': 1},
                'affiliations': ['Hospital B'],
                'authors': ['Bob'],
                'abstractSections': [{'label': 'BG', 'text': 'Older text'}],
                'quantitativeMetrics': {'sampleSize': '200'},
            },
            {
                'id': 'weekly-only',
                'doi': '10.example/weekly',
                'weeklyPick': 1,
                'summary': 'Weekly abstract',
                'affiliations': ['Hospital C'],
                'authors': ['Carol'],
            },
            {'id': 'bulk-item', 'doi': '10.example/bulk', 'summary': 'Bulk abstract'},
        ]
        first, parts = split_parts(data)
        self.assertEqual([p['id'] for p in first['FEEDS']['items']], ['latest-ap', 'older-ap', 'weekly-only'])
        self.assertIn('summary', first['FEEDS']['items'][0])
        self.assertIn('affiliations', first['FEEDS']['items'][0])
        for stripped_item in first['FEEDS']['items'][1:]:
            for field in ('affiliations', 'summary', 'abstractSections', 'authors', 'quantitativeMetrics'):
                self.assertNotIn(field, stripped_item)
        self.assertEqual(set(parts['feeds']['patch']), {'1', '2'})
        self.assertEqual(parts['feeds']['patch']['1']['summary'], 'Older abstract')
        self.assertEqual(parts['feeds']['patch']['2']['authors'], ['Carol'])

        files, app, css = build_assets(data, js('RADAR_ARCHIVE', {'rows': []}), ['// app'], 'body{}')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / 'index.html').write_text('<link href="' + css + '"><script src="' + app + '"></script>')
            py_feeds = _global(bundle_text(root), 'FEEDS')
            self.assertEqual(py_feeds, data['FEEDS'])
            self.assertEqual(list(py_feeds['items'][1].keys()), list(data['FEEDS']['items'][1].keys()))
            helper = Path(__file__).with_name('public_bundle.cjs')
            node = subprocess.check_output(['node', '-e', 'process.stdout.write(require(process.argv[1]).bundleText(process.argv[2]))', str(helper), tmp], text=True)
            node_feeds = _global(node, 'FEEDS')
            self.assertEqual(node_feeds, data['FEEDS'])
            self.assertEqual(list(node_feeds['items'][1].keys()), list(data['FEEDS']['items'][1].keys()))
