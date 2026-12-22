"""Exercise a complete offline build and manual-package preflight with synthetic data."""
from public_bundle import bundle_text, app_file
import contextlib
import datetime
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import build_public as builder
import pdf_identity
import apply_public_library as snapshot_apply
import sync_public_library as library_sync
import public_library_identity
from package_release import PUBLIC, public_payloads
from public_library_test_fixture import write_public_library_fixture


def synthetic_root(root):
    for folder in ('scripts', 'data', 'editorial', 'edge', 'docs', 'config'):
        (root / folder).mkdir()
    for name in ('build_public.py', 'release_integrity.py', 'enrich_metadata.py',
                 'editorial_review.py', 'refresh_feeds.py', 'build_data.py', 'source_fallbacks.py',
                 'publication_dates.py', 'journal_metrics.py', 'publication_status.py',
                 'scope_filter.py', 'scope_uncertain_export.py'):
        shutil.copyfile(Path(builder.__file__).parent / name, root / 'scripts' / name)
    for module in (snapshot_apply, library_sync, public_library_identity):
        source = Path(module.__file__)
        shutil.copyfile(source, root / 'scripts' / source.name)
    shutil.copyfile(Path(builder.__file__).parents[1] / 'editorial/legacy_published_guides.json',
                    root / 'editorial/legacy_published_guides.json')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'config/public_library_adjudications.json',
                    root / 'config/public_library_adjudications.json')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'config/public_library_topic_hides.json',
                    root / 'config/public_library_topic_hides.json')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'config/journal-metrics.json',
                    root / 'config/journal-metrics.json')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'config/publication-status.json',
                    root / 'config/publication-status.json')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'journal-metrics.js',
                    root / 'journal-metrics.js')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'requirements-ci.txt', root / 'requirements-ci.txt')
    shutil.copyfile(Path(builder.__file__).parents[1] / 'citation-export.js', root / 'citation-export.js')
    tiers = Path(builder.__file__).parents[1] / 'journal-tiers.js'
    if not tiers.is_file():
        tiers = Path(builder.__file__).parents[1] / 'src/app/journal-tiers.js'
    shutil.copyfile(tiers, root / 'journal-tiers.js')
    for name, text in {
        'index.html': '<script src="data/library.js"></script>\n<script src="app.js"></script>',
        'app.js': '// synthetic application', 'style.css': 'body{color:black}',
        'demo-reading.html': '<p>synthetic example reading</p>', 'edge/_worker.js': 'const PDF_LIBRARY = {}; const DOI_ADJUDICATIONS = {}; const FULLTEXT_OIDC_BUILD_KEYS = {}; const PUBLIC_ABSTRACT_SOURCES = /* public-abstract-sources */ null; const SCOPE_UNCERTAIN_LIST = /* scope-uncertain-list */ null; // synthetic worker',
    }.items():
        (root / name).write_text(text)
    (root / 'icon.png').write_bytes(b'\x89PNG\r\n\x1a\nsynthetic icon')
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    for name, data in {
        'data/candidates.json': {'updatedAt': now, 'items': []},
        'data/source-health.json': {'checkedAt': now, 'sources': []},
        'editorial/source_checked_drafts.json': {'articles': []},
    }.items():
        (root / name).write_text(json.dumps(data))
    (root / 'config/pdf_index_keys.json').write_text(json.dumps(pdf_identity.build_snapshot([])))
    write_public_library_fixture(root)


class ReleaseBuildTests(unittest.TestCase):
    def test_build_receipt_packages_fresh_inputs_and_rejects_changed_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            synthetic_root(root)
            with patch.object(builder, 'ROOT', root), patch.object(builder, 'DEST', root / 'public'), contextlib.redirect_stdout(io.StringIO()):
                builder.main()
            self.assertEqual(set(public_payloads(root)), {row['path'] for row in json.loads((root/'docs/public-manifest.json').read_text())['files']})
            self.assertFalse((root / 'public/scope-uncertain.json').exists())
            worker_text = (root / 'public/_worker.js').read_text(encoding='utf-8')
            self.assertNotIn('/* scope-uncertain-list */ null', worker_text)
            self.assertIn('const SCOPE_UNCERTAIN_LIST = {"generatedAt":', worker_text)
            public_js = (root / 'public' / app_file(root / 'public')).read_text(encoding='utf-8')
            self.assertNotIn('scope-uncertain', public_js)
            self.assertNotIn('// synthetic application', public_js)
            subprocess.run(['node', '-e', """
                const assert = require('node:assert/strict');
                const window = {};
                require('node:vm').runInNewContext(require('node:fs').readFileSync(0, 'utf8'), { window, URL });
                assert.equal(typeof window.CITATION_EXPORT.mount, 'function');
                const { tiers, legacyTiers } = window.XINZHI_JOURNAL_TIERS;
                const labels = new Set([...tiers, ...legacyTiers].map(tier => tier.short));
                for (const label of ['顶刊', '心刊', '子刊', 'AI', '其他']) assert(labels.has(label), label);
            """], input=public_js, text=True, check=True)
            self.assertNotIn(b'citation-export.js', (root / 'public/index.html').read_bytes())
            manifest = json.loads((root / 'docs/public-manifest.json').read_text())
            self.assertEqual(manifest['release'], builder.RELEASE)
            self.assertIsNotNone(manifest['buildProvenance']['inputs']['data/curated-archive.json'])
            # Provenance stays private in docs, outside the six-file public bundle.
            self.assertNotIn(b'buildProvenance', bundle_text(root / 'public').encode())
            for name in ('app.js', 'citation-export.js', 'journal-tiers.js', 'requirements-ci.txt', 'data/candidates.json', 'editorial/source_checked_drafts.json',
                         'config/public_library_adjudications.json',
                         'config/public_library_topic_hides.json',
                         'scripts/publication_status.py', 'config/publication-status.json',
                         'editorial/public_library_snapshot.json',
                         'editorial/public_library_snapshot_manifest.json'):
                with self.subTest(input=name):
                    file = root / name
                    before = file.read_bytes()
                    file.write_bytes(before + b' ')
                    with self.assertRaisesRegex(ValueError, 'provenance'):
                        public_payloads(root)
                    file.write_bytes(before)

    def test_archive_update_during_output_writes_is_preserved_and_build_fails(self):
        for existed in (False, True):
            with self.subTest(existed=existed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                synthetic_root(root)
                archive = root / 'data/curated-archive.json'
                if existed:
                    archive.write_text('{"papers":[]}')
                receipt = root / 'docs/public-manifest.json'
                receipt.write_text('previous receipt')
                update = b'{"papers":[],"concurrent_update":"preserved"}'
                original = Path.write_bytes

                def update_during_write(path, content):
                    if path == root / 'public/index.html':
                        original(archive, update)
                    return original(path, content)

                with patch.object(builder, 'ROOT', root), patch.object(builder, 'DEST', root / 'public'), patch.object(Path, 'write_bytes', update_during_write), contextlib.redirect_stdout(io.StringIO()):
                    with self.assertRaisesRegex(ValueError, 'changed before archive rewrite'):
                        builder.main()
                self.assertEqual(archive.read_bytes(), update)
                self.assertEqual(receipt.read_text(), 'previous receipt')
                self.assertEqual(list((root / 'data').glob('.curated-archive.json-*')), [])

    def test_replaced_public_output_is_not_blessed_by_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            synthetic_root(root)
            receipt = root / 'docs/public-manifest.json'
            receipt.write_text('previous receipt')
            original = Path.write_text

            def replace_during_local_write(path, text, *args, **kwargs):
                if path == root / 'data/curated.js':
                    original(root / 'public' / app_file(root/'public'), '// concurrent replacement')
                return original(path, text, *args, **kwargs)

            with patch.object(builder, 'ROOT', root), patch.object(builder, 'DEST', root / 'public'), patch.object(Path, 'write_text', replace_during_local_write), contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(ValueError, 'Public output changed'):
                    builder.main()
            self.assertEqual(receipt.read_text(), 'previous receipt')


if __name__ == '__main__':
    unittest.main()
