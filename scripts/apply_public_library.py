#!/usr/bin/env python3
"""Apply the reviewed public snapshot after state restore, before daily work.

No source checkout, CSV, audit, PDF or network is read. Public snapshot bytes are
pinned by a checked-in manifest. Both output files are prepared before replacement;
each replacement is atomic, but the pair is not a cross-file transaction. A failed
run must HOLD the pipeline; rerunning repairs a partially replaced pair.
"""
import argparse
import datetime
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from pathlib import Path

from sync_public_library import (PUBLIC_FIELDS, SyncError, normalize_doi,
                                 normalize_pmid, public_feed, public_text,
                                 publication_date, OFFICIAL_DATE_BASES)
import public_library_identity as identity

ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = 'editorial/public_library_snapshot.json'
MANIFEST = 'editorial/public_library_snapshot_manifest.json'
DERIVED_FIELDS = {'cleanJournal', 'publisher', 'clinicalTier', 'studyDesign', 'tags',
                  'authors', 'affiliations', 'pubTypes', 'summary', 'abstractSections',
                  'quantitativeMetrics', 'titleZh'}
DATE_BASES = OFFICIAL_DATE_BASES | {
    'Crossref（索引记录，未复核）', 'Crossref published（索引记录，未复核）',
    'Crossref published-online（索引记录，未复核）',
    'Crossref published-print（索引记录，未复核）',
    'PDF 出版信息（索引记录，未复核）', '期刊官网（索引记录，未复核）'}


class SnapshotError(ValueError):
    """Fixed public diagnostic codes only; never echo input content."""


def _hold(code):
    raise SnapshotError('public_library_snapshot_hold:' + code)


def _read(root, name, limit):
    path = Path(root)
    for part in Path(name).parts:
        path = path / part
        if path.is_symlink():
            _hold('unsafe_path')
    try:
        with path.open('rb') as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            _hold('input_too_large')
        return raw
    except OSError:
        _hold('required_file_missing_or_unreadable')


def _json(raw):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                _hold('duplicate_json_key')
            result[key] = value
        return result
    try:
        return json.loads(raw, object_pairs_hook=pairs,
                          parse_constant=lambda _: _hold('invalid_json'))
    except (ValueError, UnicodeDecodeError):
        _hold('invalid_json')


def _ids(papers):
    if not isinstance(papers, list):
        _hold('papers_schema')
    by_id = {}
    for paper in papers:
        identifier = paper.get('id') if isinstance(paper, dict) else None
        if (not isinstance(identifier, str)
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', identifier)
                or identifier in {'__proto__', 'constructor', 'prototype'}):
            _hold('invalid_id')
        if identifier in by_id:
            _hold('duplicate_id')
        by_id[identifier] = paper
    return by_id


def _timestamp(value):
    if not isinstance(value, str) or 'T' not in value:
        _hold('invalid_timestamp')
    try:
        parsed = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            _hold('invalid_timestamp')
    except ValueError:
        _hold('invalid_timestamp')


def _primary(paper, exact=False):
    if (not PUBLIC_FIELDS <= paper.keys()
            or (exact and set(paper) != PUBLIC_FIELDS)):
        _hold('primary_field_schema')
    for key in PUBLIC_FIELDS - {'ingestedAt', 'localAvailable'}:
        if public_text(paper[key]) != paper[key]:
            _hold('noncanonical_public_text')
    if not paper['title']:
        _hold('blank_title')
    if normalize_doi(paper['doi']) != paper['doi'] or normalize_pmid(paper['pmid']) != paper['pmid']:
        _hold('noncanonical_identifier')
    if paper['url']:
        public_feed({'url': paper['url']})
    if paper['dateBasis'] not in DATE_BASES:
        _hold('unsupported_date_basis')
    basis = paper['dateBasis']
    if basis in OFFICIAL_DATE_BASES - {'发表日期未知'}:
        basis = 'Crossref published-online'
    elif basis == '期刊官网（索引记录，未复核）':
        basis = 'NEJM AI 官网 Recently Published'
    date, precision, _ = publication_date(paper['date'], basis)
    if (date, precision) != (paper['date'], paper['datePrecision']):
        _hold('invalid_date_precision')
    if paper['localAvailable'] is not False or paper['fulltextStatus'] != 'not_verified':
        _hold('unverified_fulltext_claim')
    if paper['ingestedAt'] is not None:
        _timestamp(paper['ingestedAt'])
    if paper['metadataStatus'] not in {'index_record_only', 'official_bibliography_checked', 'hold_bibliography_review'}:
        _hold('invalid_metadata_status')


def _safe_value(value):
    if isinstance(value, str):
        public_text(value)
    elif value is None or isinstance(value, bool):
        pass
    elif isinstance(value, (int, float)):
        if not math.isfinite(value):
            _hold('invalid_derived_value')
    elif isinstance(value, list):
        for item in value:
            _safe_value(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            public_text(key)
            _safe_value(item)
    else:
        _hold('invalid_derived_value')


def _derived(paper):
    out = {key: value for key, value in paper.items() if key in DERIVED_FIELDS}
    if 'abstractSections' in out:
        if not isinstance(out['abstractSections'], list):
            _hold('invalid_derived_value')
        out['abstractSections'] = [{k: v for k, v in section.items() if k in {'label', 'text'}}
                                  for section in out['abstractSections'] if isinstance(section, dict)]
    if 'quantitativeMetrics' in out:
        if not isinstance(out['quantitativeMetrics'], dict):
            _hold('invalid_derived_value')
        out['quantitativeMetrics'] = {k: v for k, v in out['quantitativeMetrics'].items()
                                      if k in {'sampleSize', 'followUp', 'trialId', 'effectSizes'}}
    _safe_value(out)
    return out


MANIFEST_LIMIT = 1024 * 1024
V1_FIELDS = {'schemaVersion', 'snapshotSha256', 'snapshotCount', 'previousCount',
             'previousIds', 'previousIdsSha256'}
V2_REQUIRED = V1_FIELDS | {'retiredIds', 'retiredIdsSha256', 'retiredCount',
                           'newlyRetiredIds', 'newlyRetiredIdsSha256', 'previousSnapshotSha256'}
V2_OPTIONAL = {'approvedIdentityChanges', 'approvedIdentityChangesSha256'}
BASELINE = 'data/public_library_apply_baseline.json'
BASELINE_FIELDS = {'schemaVersion', 'appliedSnapshotSha256', 'previousSnapshotSha256', 'previousIds',
                   'previousIdsSha256', 'snapshotIds', 'snapshotIdsSha256', 'retiredIds', 'retiredIdsSha256'}
# The last v1 snapshot (773b3cf). A v2 manifest applied to state that carries no
# baseline must be the direct successor of this snapshot; any later v2 relies on
# the baseline written by the preceding apply.
LEGACY_V1_SNAPSHOT_SHA256 = '0ab90009add955d93997c19ff6e9bda53e27fd039a20a05be871dc36b1d2a388'
LEGACY_V1_SNAPSHOT_IDS_SHA256 = 'e4f3a0a2af83605ec1e5ed23266cc5855097bcde8c0fe4514c190efc0d410e60'
APPROVED_CHANGE_FIELDS = {'id', 'action', 'beforeSha256', 'afterSha256', 'reason'}


class SnapshotBundle:
    """Validated snapshot plus the retirement/identity metadata of its manifest."""

    def __init__(self, snapshot, manifest, retired_ids=(), newly_retired_ids=(), approved_changes=()):
        self.snapshot = snapshot
        self.manifest = manifest
        self.retired_ids = frozenset(retired_ids)
        self.newly_retired_ids = frozenset(newly_retired_ids)
        self.approved_changes = tuple(approved_changes)


def ids_sha256(ids):
    return hashlib.sha256(('\n'.join(sorted(ids)) + '\n').encode()).hexdigest()


def _id_list(value, code):
    if (not isinstance(value, list)
            or any(not isinstance(v, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', v)
                   or v in {'__proto__', 'constructor', 'prototype'} for v in value)
            or value != sorted(set(value))):
        _hold(code)
    return value


def _sha(value):
    return isinstance(value, str) and bool(re.fullmatch(r'[a-f0-9]{64}', value))


def _approved_changes(manifest, approved):
    changes = manifest.get('approvedIdentityChanges', [])
    if not isinstance(changes, list):
        _hold('approved_identity_changes_schema')
    seen = set()
    for item in changes:
        if (not isinstance(item, dict) or set(item) != APPROVED_CHANGE_FIELDS
                or not isinstance(item['id'], str) or item['id'] in seen
                or item['action'] not in ('approve_enrichment', 'approve_change')
                or not _sha(item['beforeSha256']) or not _sha(item['afterSha256'])
                or not isinstance(item['reason'], str)):
            _hold('approved_identity_changes_schema')
        seen.add(item['id'])
        paper = approved.get(item['id'])
        if paper is None or identity.identity_fingerprint(paper) != item['afterSha256']:
            _hold('approved_identity_change_mismatch')
    if changes != sorted(changes, key=lambda c: (c['id'], c['action'])):
        _hold('approved_identity_changes_schema')
    if 'approvedIdentityChangesSha256' in manifest or changes:
        digest = hashlib.sha256(json.dumps(changes, ensure_ascii=False, sort_keys=True,
                                           separators=(',', ':')).encode()).hexdigest()
        if manifest.get('approvedIdentityChangesSha256') != digest:
            _hold('approved_identity_changes_hash_mismatch')
    return changes


def load_snapshot_bundle(root=ROOT):
    manifest = _json(_read(root, MANIFEST, MANIFEST_LIMIT))
    if not isinstance(manifest, dict) or type(manifest.get('schemaVersion')) is not int:
        _hold('manifest_schema')
    version = manifest['schemaVersion']
    if version == 1:
        if set(manifest) != V1_FIELDS:
            _hold('manifest_schema')
    elif version == 2:
        if not V2_REQUIRED <= set(manifest) or not set(manifest) <= V2_REQUIRED | V2_OPTIONAL:
            _hold('manifest_schema')
    else:
        _hold('manifest_schema')
    if (type(manifest['snapshotCount']) is not int or manifest['snapshotCount'] <= 0
            or type(manifest['previousCount']) is not int or manifest['previousCount'] <= 0):
        _hold('manifest_schema')
    for key in ('snapshotSha256', 'previousIdsSha256'):
        if not _sha(manifest[key]):
            _hold('manifest_schema')
    old = _id_list(manifest['previousIds'], 'previous_ids_schema')
    if len(old) != manifest['previousCount']:
        _hold('previous_ids_schema')
    if ids_sha256(old) != manifest['previousIdsSha256']:
        _hold('previous_ids_hash_mismatch')
    retired, newly = [], []
    if version == 2:
        retired = _id_list(manifest['retiredIds'], 'retired_ids_schema')
        newly = _id_list(manifest['newlyRetiredIds'], 'newly_retired_ids_schema')
        if type(manifest['retiredCount']) is not int or manifest['retiredCount'] != len(retired):
            _hold('retired_count_mismatch')
        for key, values in (('retiredIdsSha256', retired), ('newlyRetiredIdsSha256', newly)):
            if not _sha(manifest[key]):
                _hold('manifest_schema')
            if ids_sha256(values) != manifest[key]:
                _hold('retired_ids_hash_mismatch')
        if not _sha(manifest.get('previousSnapshotSha256')):
            _hold('previous_snapshot_sha_required')
        if not set(newly) <= set(retired) or not set(newly) <= set(old):
            _hold('newly_retired_ids_not_cumulative')
    raw = _read(root, SNAPSHOT, 32 * 1024 * 1024)
    if hashlib.sha256(raw).hexdigest() != manifest['snapshotSha256']:
        _hold('snapshot_hash_mismatch')
    snapshot = _json(raw)
    if not isinstance(snapshot, dict) or set(snapshot) != {'generatedAt', 'papers', 'feeds', 'stats'}:
        _hold('snapshot_schema')
    approved = _ids(snapshot['papers'])
    if len(approved) != manifest['snapshotCount']:
        _hold('snapshot_count_mismatch')
    if version == 1:
        if not set(old) <= approved.keys():
            _hold('previous_ids_missing_from_snapshot')
    else:
        if set(retired) & approved.keys():
            _hold('retired_id_in_snapshot')
        if set(old) - approved.keys() != set(newly):
            _hold('retirement_set_mismatch')
        if manifest['snapshotCount'] != manifest['previousCount'] - len(newly) + len(approved.keys() - set(old)):
            _hold('snapshot_count_mismatch')
    _timestamp(snapshot['generatedAt'])
    if not isinstance(snapshot['feeds'], list) or not isinstance(snapshot['stats'], dict):
        _hold('snapshot_schema')
    for feed in snapshot['feeds']:
        if not isinstance(feed, dict) or public_feed(feed) != feed:
            _hold('snapshot_feed_schema')
    for paper in approved.values():
        _primary(paper, exact=True)
        if paper['ingestedAt'] is not None:
            _hold('snapshot_ingestion_date_invented')
    changes = _approved_changes(manifest, approved) if version == 2 else []
    return SnapshotBundle(snapshot, manifest, retired, newly, changes)


def load_snapshot(root=ROOT):
    return load_snapshot_bundle(root).snapshot


def _load_baseline(root):
    path = Path(root) / BASELINE
    if not path.exists() and not path.is_symlink():
        return None
    data = _json(_read(root, BASELINE, MANIFEST_LIMIT))
    if (not isinstance(data, dict) or set(data) != BASELINE_FIELDS
            or type(data['schemaVersion']) is not int or data['schemaVersion'] != 1
            or not _sha(data['appliedSnapshotSha256']) or not _sha(data['retiredIdsSha256'])):
        _hold('apply_baseline_schema')
    retired = _id_list(data['retiredIds'], 'apply_baseline_schema')
    if ids_sha256(retired) != data['retiredIdsSha256']:
        _hold('apply_baseline_hash_mismatch')
    if not _sha(data['previousSnapshotSha256']) or not _sha(data['snapshotIdsSha256']):
        _hold('apply_baseline_schema')
    lists = {}
    for key in ('snapshotIds', 'previousIds'):
        if not _sha(data[key + 'Sha256']):
            _hold('apply_baseline_schema')
        lists[key] = _id_list(data[key], 'apply_baseline_schema')
        if ids_sha256(lists[key]) != data[key + 'Sha256']:
            _hold('apply_baseline_hash_mismatch')
    return {'appliedSnapshotSha256': data['appliedSnapshotSha256'], 'retiredIds': frozenset(retired),
            'previousSnapshotSha256': data['previousSnapshotSha256'],
            'snapshotIds': frozenset(lists['snapshotIds']), 'previousIds': frozenset(lists['previousIds'])}


def check_continuity(bundle, library, root=ROOT):
    """Cross-period check for manifest v2 against the baseline recorded in state.

    The baseline names the snapshot last applied to this state and the cumulative
    tombstones at that time. A new v2 manifest must descend from exactly that
    snapshot and keep every earlier tombstone. v1 manifests are unchanged.
    """
    baseline = _load_baseline(root)
    if bundle.manifest['schemaVersion'] != 2:
        # Once a v2 snapshot has been applied to this state, a v1 manifest may not
        # be applied again: it carries no tombstones and would resurrect retired IDs.
        if baseline is not None:
            _hold('manifest_downgrade_to_v1')
        return None
    manifest = bundle.manifest
    current = set(_ids(library.get('papers'))) if isinstance(library, dict) else set()
    retired = set(bundle.retired_ids)
    newly = set(bundle.newly_retired_ids)
    previous = set(manifest['previousIds'])
    approved = {p['id'] for p in bundle.snapshot['papers']}
    if baseline is not None:
        if baseline['appliedSnapshotSha256'] == manifest['snapshotSha256']:
            # Re-applying the snapshot that produced this baseline (idempotent replay).
            if retired != set(baseline['retiredIds']):
                _hold('retired_ids_changed_for_same_snapshot')
            if manifest['previousSnapshotSha256'] != baseline['previousSnapshotSha256']:
                _hold('previous_snapshot_sha_mismatch')
            if previous != set(baseline['previousIds']):
                _hold('previous_ids_not_previous_snapshot')
            return baseline
        if manifest['previousSnapshotSha256'] != baseline['appliedSnapshotSha256']:
            _hold('previous_snapshot_sha_mismatch')
        if previous != set(baseline['snapshotIds']):
            _hold('previous_ids_not_previous_snapshot')
        prior = set(baseline['retiredIds'])
    else:
        if manifest['previousSnapshotSha256'] != LEGACY_V1_SNAPSHOT_SHA256:
            _hold('apply_baseline_missing')
        if manifest['previousIdsSha256'] != LEGACY_V1_SNAPSHOT_IDS_SHA256:
            _hold('previous_ids_not_previous_snapshot')
        prior = set()
    if retired != prior | newly:
        _hold('retired_ids_not_cumulative')
    if prior & approved:
        _hold('retired_id_in_snapshot')
    return baseline


def _baseline_bytes(bundle):
    retired = sorted(bundle.retired_ids)
    snapshot_ids = sorted(p['id'] for p in bundle.snapshot['papers'])
    previous_ids = sorted(bundle.manifest['previousIds'])
    data = {'schemaVersion': 1, 'appliedSnapshotSha256': bundle.manifest['snapshotSha256'],
            'previousSnapshotSha256': bundle.manifest['previousSnapshotSha256'],
            'previousIds': previous_ids, 'previousIdsSha256': ids_sha256(previous_ids),
            'snapshotIds': snapshot_ids, 'snapshotIdsSha256': ids_sha256(snapshot_ids),
            'retiredIds': retired, 'retiredIdsSha256': ids_sha256(retired)}
    return (json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + '\n').encode()


def _write_baseline(root, bundle):
    if bundle.manifest['schemaVersion'] != 2:
        return False
    directory = Path(root) / 'data'
    target = directory / Path(BASELINE).name
    if directory.is_symlink() or not directory.is_dir() or target.is_symlink():
        _hold('unsafe_output_file')
    raw = _baseline_bytes(bundle)
    if target.exists() and target.read_bytes() == raw:
        return False
    fd, name = tempfile.mkstemp(prefix='.baseline-', suffix='.tmp', dir=directory)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, target)
    finally:
        Path(name).unlink(missing_ok=True)
    return True


def require_snapshot(library, root=ROOT):
    """HOLD a public build if state has silently reverted approved bibliography."""
    bundle = load_snapshot_bundle(root)
    snapshot = bundle.snapshot
    if not isinstance(library, dict):
        _hold('library_schema')
    current = _ids(library.get('papers'))
    if current.keys() & bundle.retired_ids:
        _hold('retired_id_present_in_state')
    for approved in snapshot['papers']:
        paper = current.get(approved['id'])
        if paper is None:
            _hold('approved_id_missing')
        if any(key not in paper or paper[key] != approved[key] for key in PUBLIC_FIELDS):
            _hold('approved_primary_fields_changed')
    for paper in current.values():
        _primary(paper)
    return library


def merge_snapshot(library, snapshot, generated_at=None, *, retired_ids=frozenset(), approved_changes=None,
                   block_unapproved_holds=False):
    if not isinstance(library, dict):
        _hold('library_schema')
    retired = frozenset(retired_ids or ())
    approvals = {c['id']: c for c in (approved_changes or ())}
    current = _ids(library.get('papers'))
    approved = _ids(snapshot['papers'])
    if retired & approved.keys():
        _hold('retired_id_in_snapshot')
    papers = []
    for identifier, paper in approved.items():
        previous = current.get(identifier, {})
        if previous:
            verdict = identity.validate_identity_transition(previous, paper, approvals.get(identifier))
            if verdict['action'] == 'reject':
                _hold('state_identity_discontinuous')
            if verdict['action'] == 'hold' and block_unapproved_holds:
                # Manifest v2: an identity change that needs review is never applied
                # unless the manifest binds an approval to exactly these before/after
                # fingerprints. (A bound approval yields 'approved_change'.)
                _hold('state_identity_change_unapproved')
        same_identity = all((previous.get(k) or '') == (paper[k] or '')
                            for k in ('doi', 'pmid', 'title', 'journal'))
        papers.append({**(_derived(previous) if same_identity else {}), **paper})
    for identifier, paper in current.items():
        if identifier in approved or identifier in retired:
            continue
        _primary(paper)
        papers.append({**_derived(paper), **{k: paper[k] for k in PUBLIC_FIELDS}})
    merged_ids = {p['id'] for p in papers}
    if merged_ids != approved.keys() | (current.keys() - retired) or merged_ids & retired:
        _hold('merge_set_mismatch')
    papers.sort(key=lambda p: (p['date'], p['id']), reverse=True)
    feeds = library.get('feeds', snapshot['feeds'])
    if not isinstance(feeds, list) or any(not isinstance(f, dict) for f in feeds):
        _hold('feed_schema')
    feeds = [public_feed(feed) for feed in feeds]
    merged = {'papers': papers, 'feeds': feeds,
              'stats': {'papers': len(papers), 'journalLabels': len({p['journal'] for p in papers}),
                        'feedCount': len(feeds), 'enabledFeeds': sum(f.get('enabled') is True for f in feeds)}}
    if isinstance(library.get('enrichedAt'), str):
        _timestamp(library['enrichedAt'])
        merged['enrichedAt'] = library['enrichedAt']
    unchanged = {k: v for k, v in library.items() if k != 'generatedAt'} == merged
    merged['generatedAt'] = (library.get('generatedAt') if unchanged else None) or generated_at or datetime.datetime.now(datetime.timezone.utc).isoformat()
    _timestamp(merged['generatedAt'])
    return merged


def apply_snapshot(root=ROOT, generated_at=None):
    bundle = load_snapshot_bundle(root)
    snapshot = bundle.snapshot
    library = _json(_read(root, 'data/library.json', 32 * 1024 * 1024))
    check_continuity(bundle, library, root)
    merged = merge_snapshot(library, snapshot, generated_at, retired_ids=bundle.retired_ids,
                            approved_changes=bundle.approved_changes,
                            block_unapproved_holds=bundle.manifest['schemaVersion'] == 2)
    require_snapshot(merged, root)
    # Preserve an already correct library's exact JSON formatting and mtime. JS is
    # checked semantically too; a missing or stale browser file is repaired below.
    js_raw = _read(root, 'data/library.js', 32 * 1024 * 1024) if (Path(root) / 'data/library.js').exists() else b''
    if merged == library and js_raw.startswith(b'window.LIBRARY=') and js_raw.rstrip().endswith(b';'):
        try:
            if _json(js_raw[len(b'window.LIBRARY='):].rstrip()[:-1].replace(b'<\\/', b'</')) == merged:
                _write_baseline(root, bundle)
                return False
        except SnapshotError:
            pass
    changed = _write_pair(root, merged)
    _write_baseline(root, bundle)
    return changed


def _write_pair(root, data):
    directory = Path(root) / 'data'
    if directory.is_symlink() or not directory.is_dir():
        _hold('unsafe_data_directory')
    payloads = {
        'library.json': (json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + '\n').encode(),
        'library.js': ('window.LIBRARY=' + json.dumps(data, ensure_ascii=False, sort_keys=True,
                      separators=(',', ':')).replace('</', '<\\/') + ';\n').encode()}
    prepared = []
    try:
        for name, raw in payloads.items():
            target = directory / name
            if target.is_symlink():
                _hold('unsafe_output_file')
            if target.exists() and target.read_bytes() == raw:
                continue
            fd, name = tempfile.mkstemp(prefix='.' + target.name + '-', suffix='.tmp', dir=directory)
            temp = Path(name)
            prepared.append((temp, target))
            with os.fdopen(fd, 'wb') as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
        for temp, target in prepared:
            os.replace(temp, target)
    finally:
        for temp, _ in prepared:
            temp.unlink(missing_ok=True)
    return bool(prepared)



def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT)
    args = parser.parse_args(argv)
    try:
        changed = apply_snapshot(args.root)
    except (SnapshotError, SyncError) as error:
        print(json.dumps({'error': str(error)}), file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError):
        print(json.dumps({'error': 'public_library_snapshot_hold:local_input_or_output_failed'}), file=sys.stderr)
        return 1
    print(json.dumps({'publicLibrarySnapshotApplied': True, 'changed': changed}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
