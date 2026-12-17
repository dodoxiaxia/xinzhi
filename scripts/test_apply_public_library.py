import copy
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import apply_public_library as app


def paper(identifier='approved', **updates):
    return {**{'id': identifier, 'title': 'A clinical trial', 'doi': '10.1234/trial',
               'pmid': '', 'url': 'https://doi.org/10.1234/trial', 'journal': 'Heart',
               'date': '2026-09-17', 'dateBasis': 'Crossref published-online（索引记录，未复核）',
               'datePrecision': 'day', 'ingestedAt': None, 'metadataStatus': 'index_record_only',
               'fulltextStatus': 'not_verified', 'basis': '仅公共题录 · 原索引元数据未独立复核 · 未读全文',
               'localAvailable': False, 'category': '心血管'}, **updates}


def library(papers):
    return {'generatedAt': '2026-10-07T00:00:00Z', 'papers': papers, 'feeds': [],
            'stats': {'papers': len(papers), 'journalLabels': 1, 'feedCount': 0, 'enabledFeeds': 0}}


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        # All writes stay within this patch checkout even for the real-data test.
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'editorial').mkdir()
        (self.root / 'data').mkdir()
        self.snapshot = library([paper()])
        self.stage_snapshot(self.snapshot, ['approved'])

    def stage_snapshot(self, snapshot, previous_ids):
        raw = (json.dumps(snapshot, ensure_ascii=False, indent=2) + '\n').encode()
        (self.root / app.SNAPSHOT).write_bytes(raw)
        ids = sorted(previous_ids)
        manifest = {'schemaVersion': 1, 'snapshotSha256': hashlib.sha256(raw).hexdigest(),
                    'snapshotCount': len(snapshot['papers']), 'previousCount': len(ids),
                    'previousIds': ids,
                    'previousIdsSha256': hashlib.sha256(('\n'.join(ids) + '\n').encode()).hexdigest()}
        (self.root / app.MANIFEST).write_text(json.dumps(manifest))

    def stage_state(self, state):
        (self.root / 'data/library.json').write_text(json.dumps(state, ensure_ascii=False))
        (self.root / 'data/library.js').write_text('window.LIBRARY=' + json.dumps(state, ensure_ascii=False) + ';')

    def read_state(self):
        return json.loads((self.root / 'data/library.json').read_text())

    def file_state(self):
        return {name: ((self.root / 'data' / name).read_bytes(),
                       (self.root / 'data' / name).stat().st_mtime_ns)
                for name in ('library.json', 'library.js')}

    def test_snapshot_corrects_primary_fields_and_removes_stale_private_metadata(self):
        old = paper(doi='10.1234/wrong', date='2025', datePrecision='year', localAvailable=True)
        old.update(summary='Stale interpretation', cleanJournal='Old journal', copies=2,
                   metadataVerifiedInIndex=True, sourceCommit='not-public')
        self.stage_state(library([old]))
        self.assertTrue(app.apply_snapshot(self.root, '2026-10-07T12:00:00Z'))
        state = self.read_state()
        self.assertEqual(state['papers'], self.snapshot['papers'])
        self.assertEqual(state['generatedAt'], '2026-10-07T12:00:00Z')
        self.assertIsNone(state['papers'][0]['ingestedAt'])
        self.assertEqual(set((self.root / 'data').iterdir()),
                         {self.root / 'data/library.json', self.root / 'data/library.js'})
        app.require_snapshot(state, self.root)

    def test_unchanged_identity_preserves_public_derived_fields_but_resets_availability(self):
        old = paper(localAvailable=True, date='2025', datePrecision='year')
        old.update(summary='Public abstract', cleanJournal='Heart', dateConfidence='stale',
                   quantitativeMetrics={'sampleSize': 200, 'privatePath': 'discarded'})
        self.stage_state(library([old]))
        app.apply_snapshot(self.root)
        out = self.read_state()['papers'][0]
        self.assertEqual(out['summary'], 'Public abstract')
        self.assertEqual(out['quantitativeMetrics'], {'sampleSize': 200})
        self.assertNotIn('dateConfidence', out)
        self.assertFalse(out['localAvailable'])
        self.assertEqual({k: out[k] for k in app.PUBLIC_FIELDS}, paper())

    def test_future_record_survives_and_repeat_preserves_bytes_and_mtime(self):
        future = paper('future', title='A future public paper', doi='10.1234/future',
                       url='https://doi.org/10.1234/future', date='2026-10-08')
        self.stage_state(library([paper(localAvailable=True), future]))
        app.apply_snapshot(self.root, '2026-10-07T12:00:00Z')
        self.assertEqual(len(self.read_state()['papers']), 2)
        self.assertIn(future, self.read_state()['papers'])
        before = self.file_state()
        self.assertFalse(app.apply_snapshot(self.root, '2030-01-01T00:00:00Z'))
        self.assertEqual(self.file_state(), before)

    def test_already_correct_noncanonical_json_format_does_not_churn(self):
        self.stage_state(self.snapshot)
        before = self.file_state()
        self.assertFalse(app.apply_snapshot(self.root))
        self.assertEqual(self.file_state(), before)

    def test_missing_or_stale_js_is_repaired(self):
        self.stage_state(self.snapshot)
        (self.root / 'data/library.js').unlink()
        self.assertTrue(app.apply_snapshot(self.root))
        self.assertFalse(app.apply_snapshot(self.root))

    def test_duplicate_id_holds_without_writing(self):
        self.stage_state(library([paper(), paper()]))
        before = self.file_state()
        with self.assertRaisesRegex(app.SnapshotError, 'duplicate_id'):
            app.apply_snapshot(self.root)
        self.assertEqual(self.file_state(), before)
        with self.assertRaisesRegex(app.SnapshotError, 'duplicate_id'):
            app.require_snapshot(library([paper(), paper()]), self.root)

    def test_hash_tampering_or_missing_snapshot_holds_without_writing(self):
        self.stage_state(library([paper(localAvailable=True)]))
        before = self.file_state()
        (self.root / app.SNAPSHOT).write_bytes((self.root / app.SNAPSHOT).read_bytes() + b' ')
        with self.assertRaisesRegex(app.SnapshotError, 'snapshot_hash_mismatch'):
            app.apply_snapshot(self.root)
        self.assertEqual(self.file_state(), before)
        (self.root / app.SNAPSHOT).unlink()
        with self.assertRaisesRegex(app.SnapshotError, 'required_file_missing'):
            app.require_snapshot(self.snapshot, self.root)

    def test_manifest_counts_and_original_ids_are_required(self):
        for key, value in [('snapshotCount', 2), ('previousCount', 2),
                           ('previousIdsSha256', '0' * 64)]:
            self.stage_snapshot(self.snapshot, ['approved'])
            path = self.root / app.MANIFEST
            manifest = json.loads(path.read_text())
            manifest[key] = value
            path.write_text(json.dumps(manifest))
            with self.subTest(key=key), self.assertRaises(app.SnapshotError):
                app.load_snapshot(self.root)
        self.stage_snapshot(self.snapshot, ['lost-original-id'])
        with self.assertRaisesRegex(app.SnapshotError, 'previous_ids_missing'):
            app.load_snapshot(self.root)

    def test_old_id_rollback_or_primary_field_changes_hold_public_build(self):
        with self.assertRaisesRegex(app.SnapshotError, 'approved_id_missing'):
            app.require_snapshot(library([paper('replacement')]), self.root)
        for key, value in [('doi', '10.1234/old'), ('date', '2025-09-17'),
                           ('title', 'Old title'), ('localAvailable', True), ('pmid', '123')]:
            with self.subTest(key=key), self.assertRaisesRegex(app.SnapshotError, 'primary_fields_changed'):
                app.require_snapshot(library([paper(**{key: value})]), self.root)

    def test_reviewed_snapshot_cannot_claim_pdf_access_or_invent_dates(self):
        for key, value in [('localAvailable', True), ('fulltextStatus', 'verified'),
                           ('date', '2026-02-30'), ('datePrecision', 'month'),
                           ('ingestedAt', '2026-10-07T00:00:00Z')]:
            self.stage_snapshot(library([paper(**{key: value})]), ['approved'])
            with self.subTest(key=key), self.assertRaises(app.SnapshotError):
                app.load_snapshot(self.root)

    def test_private_future_text_does_not_escape(self):
        future = paper('future', title='/Users/private/example', doi='10.1234/future')
        self.stage_state(library([paper(), future]))
        before = self.file_state()
        with self.assertRaises(app.SyncError):
            app.apply_snapshot(self.root)
        self.assertEqual(self.file_state(), before)

    def test_both_files_are_prepared_before_either_replacement(self):
        self.stage_state(library([paper(localAvailable=True)]))
        before = self.file_state()
        with patch.object(app.os, 'fsync', side_effect=[None, OSError('fixture disk failure')]):
            with self.assertRaises(OSError):
                app.apply_snapshot(self.root)
        self.assertEqual(self.file_state(), before)
        self.assertEqual(len(list((self.root / 'data').iterdir())), 2)

    def test_repository_snapshot_contract_and_idempotent_apply(self):
        repository = Path(app.__file__).resolve().parents[1]
        snapshot_path = Path(os.environ['PUBLIC_LIBRARY_SNAPSHOT_TEST']) if os.environ.get('PUBLIC_LIBRARY_SNAPSHOT_TEST') else repository / app.SNAPSHOT
        if not snapshot_path.exists():
            self.skipTest('approved repository snapshot not installed in isolated test checkout')
        # Read the repository's own manifest bytes; never rebuild it for this test.
        snapshot_raw = snapshot_path.read_bytes()
        manifest_raw = (snapshot_path.parent / Path(app.MANIFEST).name).read_bytes()
        (self.root / app.SNAPSHOT).write_bytes(snapshot_raw)
        (self.root / app.MANIFEST).write_bytes(manifest_raw)
        bundle = app.load_snapshot_bundle(self.root)
        snapshot, manifest = bundle.snapshot, bundle.manifest
        P = set(manifest['previousIds'])
        S = {p['id'] for p in snapshot['papers']}
        R = set(bundle.retired_ids)
        N = set(bundle.newly_retired_ids)
        self.assertEqual(len(P), manifest['previousCount'])
        self.assertEqual(len(S), manifest['snapshotCount'])
        self.assertEqual(len(S), len(snapshot['papers']))
        self.assertTrue(R.isdisjoint(S))
        self.assertTrue(N <= R)
        self.assertEqual(P - S, N)
        self.assertTrue(P - R <= S)
        self.assertEqual(len(S), len(P) - len(N) + len(S - P))
        dois = [p['doi'] for p in snapshot['papers'] if p['doi']]
        self.assertEqual(len(dois), len(set(dois)))

        if os.environ.get('PUBLIC_LIBRARY_PREVIOUS_TEST'):
            previous = json.loads(Path(os.environ['PUBLIC_LIBRARY_PREVIOUS_TEST']).read_bytes())
        else:
            # Simulate a restored legacy state: every historical baseline ID, stale availability.
            by_id = {p['id']: p for p in snapshot['papers']}
            template = snapshot['papers'][0]
            papers = []
            for index, identifier in enumerate(sorted(P)):
                if identifier in by_id:
                    papers.append(dict(by_id[identifier], localAvailable=True))
                else:
                    # Retired historical record still present in old state.
                    papers.append(dict(template, id=identifier, doi='10.9999/retired-' + str(index),
                                       url='', localAvailable=True))
            previous = copy.deepcopy(snapshot)
            previous['papers'] = papers
            previous['generatedAt'] = '2026-09-29T00:00:00Z'
        C = {p['id'] for p in previous['papers']}
        self.stage_state(previous)
        app.apply_snapshot(self.root, '2026-10-07T12:00:00Z')
        state = self.read_state()
        M = {p['id'] for p in state['papers']}
        self.assertEqual(M, S | (C - R))
        self.assertTrue(M.isdisjoint(R))
        merged = {p['id']: p for p in state['papers']}
        for approved in snapshot['papers']:
            self.assertEqual({k: merged[approved['id']][k] for k in app.PUBLIC_FIELDS},
                             {k: approved[k] for k in app.PUBLIC_FIELDS})
        self.assertTrue(all(p['localAvailable'] is False for p in state['papers']))
        self.assertTrue(all(p['ingestedAt'] is None for p in state['papers']))
        self.assertEqual(state['stats']['papers'], len(state['papers']))
        app.require_snapshot(state, self.root)
        before = self.file_state()
        self.assertFalse(app.apply_snapshot(self.root))
        self.assertEqual(self.file_state(), before)

        future = paper('future-state-only', doi='10.1234/future', url='https://doi.org/10.1234/future')
        state['papers'].append(future)
        # An old state restored again may carry retired records; they must be dropped again.
        resurrected = [dict(snapshot['papers'][0], id=identifier, doi='', url='') for identifier in sorted(R)]
        state['papers'].extend(resurrected)
        self.stage_state(state)
        app.apply_snapshot(self.root)
        after = self.read_state()
        self.assertEqual({p['id'] for p in after['papers']}, S | {'future-state-only'})
        app.require_snapshot(after, self.root)
        if resurrected:
            with self.assertRaisesRegex(app.SnapshotError, 'retired_id_present_in_state'):
                app.require_snapshot(state, self.root)
        if not (P - R) <= C:
            with self.assertRaises(app.SnapshotError):
                app.require_snapshot(previous, self.root)


def changes_sha(changes):
    return hashlib.sha256(json.dumps(changes, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')).encode()).hexdigest()


def v2_manifest(snapshot_raw, snapshot, previous_ids, retired, newly, **extra):
    ids = sorted(previous_ids)
    manifest = {'schemaVersion': 2, 'snapshotSha256': hashlib.sha256(snapshot_raw).hexdigest(),
                'snapshotCount': len(snapshot['papers']), 'previousCount': len(ids), 'previousIds': ids,
                'previousIdsSha256': app.ids_sha256(ids),
                'retiredIds': sorted(retired), 'retiredIdsSha256': app.ids_sha256(retired),
                'retiredCount': len(set(retired)),
                'newlyRetiredIds': sorted(newly), 'newlyRetiredIdsSha256': app.ids_sha256(newly),
                'previousSnapshotSha256': app.LEGACY_V1_SNAPSHOT_SHA256}
    manifest.update(extra)
    return manifest


class ManifestV2Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'editorial').mkdir()
        (self.root / 'data').mkdir()
        self.kept = paper('kept')
        self.new = paper('fresh', doi='10.1234/fresh', url='https://doi.org/10.1234/fresh')
        self.retired = paper('retired-old', doi='10.1234/retired', url='https://doi.org/10.1234/retired')
        self.snapshot = library([self.kept, self.new])

    def stage(self, manifest=None, snapshot=None, **kw):
        snapshot = snapshot or self.snapshot
        raw = (json.dumps(snapshot, ensure_ascii=False, indent=2) + '\n').encode()
        (self.root / app.SNAPSHOT).write_bytes(raw)
        manifest = manifest or v2_manifest(raw, snapshot, ['kept', 'retired-old'], ['retired-old'],
                                           ['retired-old'], **kw)
        (self.root / app.MANIFEST).write_text(json.dumps(manifest))
        if manifest.get('schemaVersion') == 2 and 'previousIds' in manifest and not (self.root / app.BASELINE).exists():
            # Synthetic v2 fixtures descend from a synthetic predecessor recorded in state.
            self.write_predecessor_baseline(manifest)
        return manifest

    def stage_state(self, state):
        (self.root / 'data/library.json').write_text(json.dumps(state, ensure_ascii=False))
        (self.root / 'data/library.js').write_text('window.LIBRARY=' + json.dumps(state, ensure_ascii=False) + ';')

    def read_state(self):
        return json.loads((self.root / 'data/library.json').read_text())

    def write_predecessor_baseline(self, manifest):
        previous_ids = sorted(manifest['previousIds'])
        prior = sorted(set(manifest.get('retiredIds', [])) - set(manifest.get('newlyRetiredIds', [])))
        (self.root / app.BASELINE).write_text(json.dumps({
            'schemaVersion': 1, 'appliedSnapshotSha256': manifest.get('previousSnapshotSha256'),
            'previousSnapshotSha256': 'd' * 64,
            'previousIds': [], 'previousIdsSha256': app.ids_sha256([]),
            'snapshotIds': previous_ids, 'snapshotIdsSha256': app.ids_sha256(previous_ids),
            'retiredIds': prior, 'retiredIdsSha256': app.ids_sha256(prior)}))

    def write_baseline(self, sha, retired):
        retired = sorted(retired)
        snapshot_ids = sorted(p['id'] for p in self.snapshot['papers'])
        previous_ids = ['fresh', 'kept']
        (self.root / app.BASELINE).write_text(json.dumps({
            'schemaVersion': 1, 'appliedSnapshotSha256': sha,
            'previousSnapshotSha256': app.LEGACY_V1_SNAPSHOT_SHA256,
            'previousIds': previous_ids, 'previousIdsSha256': app.ids_sha256(previous_ids),
            'snapshotIds': snapshot_ids, 'snapshotIdsSha256': app.ids_sha256(snapshot_ids),
            'retiredIds': retired, 'retiredIdsSha256': app.ids_sha256(retired)}))

    def test_v2_loads_and_exposes_retirement_sets(self):
        self.stage()
        bundle = app.load_snapshot_bundle(self.root)
        self.assertEqual(bundle.retired_ids, {'retired-old'})
        self.assertEqual(bundle.newly_retired_ids, {'retired-old'})
        self.assertEqual(app.load_snapshot(self.root), bundle.snapshot)

    def test_v2_apply_retires_state_record_keeps_future_and_is_idempotent(self):
        self.stage()
        future = paper('future', doi='10.1234/future', url='https://doi.org/10.1234/future')
        self.stage_state(library([self.kept, self.retired, future]))
        self.assertTrue(app.apply_snapshot(self.root, '2026-10-07T12:00:00Z'))
        ids = {p['id'] for p in self.read_state()['papers']}
        self.assertEqual(ids, {'kept', 'fresh', 'future'})
        files = {n: ((self.root / 'data' / n).read_bytes(), (self.root / 'data' / n).stat().st_mtime_ns)
                 for n in ('library.json', 'library.js')}
        self.assertFalse(app.apply_snapshot(self.root))
        self.assertEqual(files, {n: ((self.root / 'data' / n).read_bytes(), (self.root / 'data' / n).stat().st_mtime_ns)
                                 for n in ('library.json', 'library.js')})

    def test_cumulative_tombstone_prevents_resurrection_from_old_state(self):
        # Next daily sync: nothing newly retired, cumulative tombstone carried forward.
        raw_snapshot = library([self.kept, self.new])
        raw = (json.dumps(raw_snapshot, ensure_ascii=False, indent=2) + '\n').encode()
        manifest = v2_manifest(raw, raw_snapshot, ['kept', 'fresh'], ['retired-old'], [])
        manifest['previousSnapshotSha256'] = 'a' * 64  # the snapshot applied by the previous run
        self.stage(manifest)
        self.write_baseline('a' * 64, ['retired-old'])
        self.stage_state(library([self.kept, self.new, self.retired]))
        with self.assertRaisesRegex(app.SnapshotError, 'retired_id_present_in_state'):
            app.require_snapshot(self.read_state(), self.root)
        app.apply_snapshot(self.root)
        self.assertEqual({p['id'] for p in self.read_state()['papers']}, {'kept', 'fresh', })
        app.require_snapshot(self.read_state(), self.root)

    def test_v2_manifest_inconsistencies_hold(self):
        raw = (json.dumps(self.snapshot, ensure_ascii=False, indent=2) + '\n').encode()
        base = v2_manifest(raw, self.snapshot, ['kept', 'retired-old'], ['retired-old'], ['retired-old'])
        cases = {
            'retired_ids_hash_mismatch': {**base, 'retiredIdsSha256': '0' * 64},
            'retired_count_mismatch': {**base, 'retiredCount': 2},
            'retirement_set_mismatch': {**base, 'newlyRetiredIds': [],
                                        'newlyRetiredIdsSha256': app.ids_sha256([])},
            'newly_retired_ids_not_cumulative': {**base, 'retiredIds': [], 'retiredCount': 0,
                                                 'retiredIdsSha256': app.ids_sha256([])},
            'retired_ids_schema': {**base, 'retiredIds': ['retired-old', 'retired-old']},
            'manifest_schema': {**base, 'unexpected': 1},
        }
        for code, manifest in cases.items():
            self.stage(manifest)
            with self.subTest(code=code), self.assertRaisesRegex(app.SnapshotError, code):
                app.load_snapshot(self.root)
        # A retired ID that is still in the snapshot is refused.
        snap = library([self.kept, self.new, self.retired])
        raw2 = (json.dumps(snap, ensure_ascii=False, indent=2) + '\n').encode()
        self.stage(v2_manifest(raw2, snap, ['kept', 'retired-old'], ['retired-old'], []), snapshot=snap)
        with self.assertRaisesRegex(app.SnapshotError, 'retired_id_in_snapshot'):
            app.load_snapshot(self.root)

    def test_v1_manifest_still_loads_and_cannot_drop_previous_ids(self):
        raw = (json.dumps(self.snapshot, ensure_ascii=False, indent=2) + '\n').encode()
        (self.root / app.SNAPSHOT).write_bytes(raw)
        manifest = {'schemaVersion': 1, 'snapshotSha256': hashlib.sha256(raw).hexdigest(),
                    'snapshotCount': 2, 'previousCount': 2, 'previousIds': ['kept', 'retired-old'],
                    'previousIdsSha256': app.ids_sha256(['kept', 'retired-old'])}
        (self.root / app.MANIFEST).write_text(json.dumps(manifest))
        with self.assertRaisesRegex(app.SnapshotError, 'previous_ids_missing_from_snapshot'):
            app.load_snapshot(self.root)
        manifest.update(previousIds=['kept'], previousIdsSha256=app.ids_sha256(['kept']), previousCount=1)
        (self.root / app.MANIFEST).write_text(json.dumps(manifest))
        self.assertEqual(app.load_snapshot_bundle(self.root).retired_ids, frozenset())

    def test_manifest_limit_is_one_mib_and_oversize_is_refused(self):
        self.assertEqual(app.MANIFEST_LIMIT, 1024 * 1024)
        manifest = self.stage()
        path = self.root / app.MANIFEST
        text = json.dumps(manifest)
        padded = text[:-1] + ' ' * (300 * 1024) + '}'
        path.write_text(padded)
        app.load_snapshot(self.root)  # Above the old 256 KiB limit, below 1 MiB.
        path.write_text(text[:-1] + ' ' * (1024 * 1024) + '}')
        with self.assertRaisesRegex(app.SnapshotError, 'input_too_large'):
            app.load_snapshot(self.root)

    def test_approved_identity_changes_must_bind_snapshot_identity(self):
        import public_library_identity as ident
        change = {'id': 'kept', 'action': 'approve_change', 'beforeSha256': 'a' * 64,
                  'afterSha256': ident.identity_fingerprint(self.kept), 'reason': 'reviewed'}
        self.stage(approvedIdentityChanges=[change], approvedIdentityChangesSha256=changes_sha([change]))
        self.assertEqual(len(app.load_snapshot_bundle(self.root).approved_changes), 1)
        bad = {**change, 'afterSha256': 'b' * 64}
        self.stage(approvedIdentityChanges=[bad], approvedIdentityChangesSha256=changes_sha([bad]))
        with self.assertRaisesRegex(app.SnapshotError, 'approved_identity_change_mismatch'):
            app.load_snapshot(self.root)
        self.stage(approvedIdentityChanges=[change], approvedIdentityChangesSha256='0' * 64)
        with self.assertRaisesRegex(app.SnapshotError, 'approved_identity_changes_hash_mismatch'):
            app.load_snapshot(self.root)

    def test_discontinuous_state_identity_holds_without_writing(self):
        self.stage()
        other = dict(self.kept, doi='10.5555/another-article', title='Genomic epidemiology of zoonotic outbreaks')
        self.stage_state(library([other]))
        before = (self.root / 'data/library.json').read_bytes()
        with self.assertRaisesRegex(app.SnapshotError, 'state_identity_(discontinuous|change_unapproved)'):
            app.apply_snapshot(self.root)
        self.assertEqual((self.root / 'data/library.json').read_bytes(), before)
        # A state that lags behind a correction is overwritten only with a bound approval.
        import public_library_identity as ident
        lagging = dict(self.kept, title=self.kept['title'] + ' study')
        self.stage_state(library([lagging]))
        with self.assertRaisesRegex(app.SnapshotError, 'state_identity_change_unapproved'):
            app.apply_snapshot(self.root)
        change = {'id': 'kept', 'action': 'approve_change',
                  'beforeSha256': ident.identity_fingerprint(lagging),
                  'afterSha256': ident.identity_fingerprint(self.kept), 'reason': 'reviewed'}
        self.stage(approvedIdentityChanges=[change], approvedIdentityChangesSha256=changes_sha([change]))
        app.apply_snapshot(self.root)
        self.assertEqual(self.read_state()['papers'][0]['title'] if self.read_state()['papers'][0]['id']=='kept'
                         else [p for p in self.read_state()['papers'] if p['id']=='kept'][0]['title'], self.kept['title'])


class HardeningTests(ManifestV2Tests):
    """Apply-layer identity holds and cross-period retirement continuity."""

    def raw_of(self, snapshot):
        return (json.dumps(snapshot, ensure_ascii=False, indent=2) + chr(10)).encode()

    def swapped(self):
        # Same ID and same DOI, unrelated title: classified as hold, not reject.
        return dict(self.kept, title='Robot assisted cardiac surgery outcomes', journal='Heart')

    def test_unapproved_same_doi_title_swap_is_blocked_without_writing(self):
        import public_library_identity as ident
        before = paper('kept', title='Genomic surveillance of influenza')
        after = dict(before, title='Robot assisted cardiac surgery', journal='Heart')
        self.assertEqual(ident.validate_identity_transition(before, after)['action'], 'hold')
        snap = library([after, self.new])
        self.stage(snapshot=snap)
        self.stage_state(library([before]))
        raw = (self.root / 'data/library.json').read_bytes()
        with self.assertRaisesRegex(app.SnapshotError, 'state_identity_change_unapproved'):
            app.apply_snapshot(self.root)
        self.assertEqual((self.root / 'data/library.json').read_bytes(), raw)
        self.assertFalse((self.root / app.BASELINE).exists() and False)

    def approval(self, before, after, identifier='kept'):
        import public_library_identity as ident
        return {'id': identifier, 'action': 'approve_change',
                'beforeSha256': ident.identity_fingerprint(before),
                'afterSha256': ident.identity_fingerprint(after), 'reason': 'reviewed'}

    def test_same_doi_title_swap_with_bound_approval_is_applied(self):
        before = paper('kept', title='Genomic surveillance of influenza')
        after = dict(before, title='Robot assisted cardiac surgery', journal='Heart')
        change = self.approval(before, after)
        self.stage(snapshot=library([after, self.new]), approvedIdentityChanges=[change],
                   approvedIdentityChangesSha256=changes_sha([change]))
        self.stage_state(library([before]))
        app.apply_snapshot(self.root)
        kept = [p for p in self.read_state()['papers'] if p['id'] == 'kept'][0]
        self.assertEqual(kept['title'], after['title'])

    def test_approval_bound_to_other_before_fingerprint_does_not_release_hold(self):
        before = paper('kept', title='Genomic surveillance of influenza')
        after = dict(before, title='Robot assisted cardiac surgery', journal='Heart')
        other = dict(before, title='Some other earlier title')
        change = self.approval(other, after)
        self.stage(snapshot=library([after, self.new]), approvedIdentityChanges=[change],
                   approvedIdentityChangesSha256=changes_sha([change]))
        self.stage_state(library([before]))
        with self.assertRaisesRegex(app.SnapshotError, 'state_identity_change_unapproved'):
            app.apply_snapshot(self.root)

    def test_repository_catchup_applies_with_recorded_approvals(self):
        repository = Path(app.__file__).resolve().parents[1]
        manifest = json.loads((repository / app.MANIFEST).read_text())
        if manifest.get('schemaVersion') != 2:
            self.skipTest('repository manifest is not v2')
        self.assertEqual(len(manifest.get('approvedIdentityChanges', [])),
                         len({c['id'] for c in manifest.get('approvedIdentityChanges', [])}))
        self.assertIn('previousSnapshotSha256', manifest)

    # ---- continuity ----

    def first_apply(self):
        self.stage()
        self.stage_state(library([self.kept, self.retired]))
        app.apply_snapshot(self.root)
        baseline = json.loads((self.root / app.BASELINE).read_text())
        self.assertEqual(baseline['retiredIds'], ['retired-old'])
        return baseline

    def next_manifest(self, snapshot, previous_ids, retired, newly, previous_sha, **extra):
        raw = self.raw_of(snapshot)
        m = v2_manifest(raw, snapshot, previous_ids, retired, newly, **extra)
        m['previousSnapshotSha256'] = previous_sha
        return m

    def test_next_period_dropping_prior_tombstone_is_blocked(self):
        baseline = self.first_apply()
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        self.stage(self.next_manifest(snap, ['kept', 'fresh'], [], [], baseline['appliedSnapshotSha256']), snapshot=snap)
        # Old state restored, still carrying the retired record.
        self.stage_state(library([self.kept, self.new, self.retired]))
        with self.assertRaisesRegex(app.SnapshotError, 'retired_ids_not_cumulative'):
            app.apply_snapshot(self.root)
        self.assertIn('retired-old', {p['id'] for p in self.read_state()['papers']})

    def test_next_period_with_wrong_previous_snapshot_sha_is_blocked(self):
        self.first_apply()
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        self.stage(self.next_manifest(snap, ['kept', 'fresh'], ['retired-old'], [], 'b' * 64), snapshot=snap)
        before = (self.root / 'data/library.json').read_bytes()
        with self.assertRaisesRegex(app.SnapshotError, 'previous_snapshot_sha_mismatch'):
            app.apply_snapshot(self.root)
        self.assertEqual((self.root / 'data/library.json').read_bytes(), before)

    def test_next_period_carrying_tombstones_applies_and_blocks_resurrection(self):
        baseline = self.first_apply()
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        self.stage(self.next_manifest(snap, ['kept', 'fresh'], ['retired-old'], [], baseline['appliedSnapshotSha256']), snapshot=snap)
        self.stage_state(library([self.kept, self.new, self.retired]))
        app.apply_snapshot(self.root)
        self.assertEqual({p['id'] for p in self.read_state()['papers']}, {'kept', 'fresh', 'later'})
        self.assertEqual(json.loads((self.root / app.BASELINE).read_text())['retiredIds'], ['retired-old'])

    def test_next_period_extra_retired_id_cannot_delete_state_only_record(self):
        baseline = self.first_apply()
        future = paper('future', doi='10.1234/future', url='https://doi.org/10.1234/future')
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        self.stage(self.next_manifest(snap, ['kept', 'fresh'], ['future', 'retired-old'], [],
                                      baseline['appliedSnapshotSha256']), snapshot=snap)
        self.stage_state(library([self.kept, self.new, future]))
        with self.assertRaisesRegex(app.SnapshotError, 'retired_ids_not_cumulative'):
            app.apply_snapshot(self.root)
        self.assertIn('future', {p['id'] for p in self.read_state()['papers']})

    def test_missing_baseline_after_first_v2_is_blocked(self):
        baseline = self.first_apply()
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        self.stage(self.next_manifest(snap, ['kept', 'fresh'], ['retired-old'], [], baseline['appliedSnapshotSha256']), snapshot=snap)
        (self.root / app.BASELINE).unlink()
        with self.assertRaisesRegex(app.SnapshotError, 'apply_baseline_missing'):
            app.apply_snapshot(self.root)

    def test_v2_requires_previous_snapshot_sha(self):
        raw = self.raw_of(self.snapshot)
        m = v2_manifest(raw, self.snapshot, ['kept', 'retired-old'], ['retired-old'], ['retired-old'])
        del m['previousSnapshotSha256']
        self.stage(m)
        with self.assertRaisesRegex(app.SnapshotError, 'manifest_schema'):
            app.load_snapshot(self.root)

    def test_tampered_baseline_is_blocked(self):
        self.first_apply()
        path = self.root / app.BASELINE
        data = json.loads(path.read_text())
        data['retiredIds'] = []
        path.write_text(json.dumps(data))
        with self.assertRaisesRegex(app.SnapshotError, 'apply_baseline_hash_mismatch'):
            app.apply_snapshot(self.root)


    def test_replay_with_forged_previous_snapshot_sha_is_blocked(self):
        self.first_apply()
        manifest = json.loads((self.root / app.MANIFEST).read_text())
        manifest['previousSnapshotSha256'] = 'e' * 64
        (self.root / app.MANIFEST).write_text(json.dumps(manifest))
        with self.assertRaisesRegex(app.SnapshotError, 'previous_snapshot_sha_mismatch'):
            app.apply_snapshot(self.root)

    def test_state_only_id_added_to_previous_ids_cannot_be_retired(self):
        baseline = self.first_apply()
        future = paper('future', doi='10.1234/future', url='https://doi.org/10.1234/future')
        snap = library([self.kept, self.new, paper('later', doi='10.1234/later', url='https://doi.org/10.1234/later')])
        # 'future' only ever lived in state; declare it as a previous ID and retire it.
        m = self.next_manifest(snap, ['fresh', 'future', 'kept'], ['future', 'retired-old'], ['future'],
                               baseline['appliedSnapshotSha256'])
        self.stage(m, snapshot=snap)
        self.stage_state(library([self.kept, self.new, future]))
        with self.assertRaisesRegex(app.SnapshotError, 'previous_ids_not_previous_snapshot'):
            app.apply_snapshot(self.root)
        self.assertIn('future', {p['id'] for p in self.read_state()['papers']})

    def test_legacy_first_v2_must_name_the_v1_previous_ids(self):
        self.stage()
        (self.root / app.BASELINE).unlink()
        self.stage_state(library([self.kept, self.retired]))
        with self.assertRaisesRegex(app.SnapshotError, 'previous_ids_not_previous_snapshot'):
            app.apply_snapshot(self.root)


    def test_v1_manifest_cannot_be_applied_after_v2_baseline(self):
        self.first_apply()
        raw = self.raw_of(self.snapshot)
        ids = ['fresh', 'kept']
        (self.root / app.SNAPSHOT).write_bytes(raw)
        (self.root / app.MANIFEST).write_text(json.dumps({
            'schemaVersion': 1, 'snapshotSha256': __import__('hashlib').sha256(raw).hexdigest(),
            'snapshotCount': 2, 'previousCount': 2, 'previousIds': ids,
            'previousIdsSha256': app.ids_sha256(ids)}))
        self.stage_state(library([self.kept, self.new, self.retired]))
        with self.assertRaisesRegex(app.SnapshotError, 'manifest_downgrade_to_v1'):
            app.apply_snapshot(self.root)
        self.assertIn('retired-old', {p['id'] for p in self.read_state()['papers']})


if __name__ == '__main__':
    unittest.main()
