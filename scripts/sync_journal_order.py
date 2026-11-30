#!/usr/bin/env python3
"""Sync JOURNAL_ORDER_META in src/app/journal-tiers.js from config/journal-if-2025.json.

Only family and numeric/null IF are injected (no quotes or URLs) inside the
`// <generated:journal-order>` ... `// </generated:journal-order>` block.
Run with `--check` in tests/CI to fail when the generated block is stale.
"""
import argparse
import json
import math
import re
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_IF_PATH = ROOT / 'config/journal-if-2025.json'
DEFAULT_TIERS_PATH = ROOT / 'src/app/journal-tiers.js'
START_MARKER = '// <generated:journal-order>'
END_MARKER = '// </generated:journal-order>'
MARKER_RE = re.compile(
    r'^(?P<indent>[ \t]*)// <generated:journal-order>\r?\n[\s\S]*?^[ \t]*// </generated:journal-order>',
    re.MULTILINE,
)


def normalize_journal_name(name):
    text = unicodedata.normalize('NFKC', str(name or ''))
    text = re.sub(r'[:.\-–—]+', ' ', text)
    return re.sub(r'\s+', ' ', text).strip().lower()


def load_order_meta(if_path=DEFAULT_IF_PATH):
    data = json.loads(Path(if_path).read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError(f'{if_path}: top-level JSON must be an object')
    raw_journals = data.get('journals')
    if isinstance(raw_journals, dict):
        entries = [{'name': k, **v} for k, v in raw_journals.items()]
    elif isinstance(raw_journals, list):
        entries = raw_journals
    else:
        raise ValueError(f'{if_path}: "journals" must be an array or object')
    if not entries:
        raise ValueError(f'{if_path}: "journals" must not be empty')

    meta = {}
    seen_keys = {}
    for idx, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f'{if_path}: entry {idx} must be an object')
        name = entry.get('name')
        family = entry.get('family')
        jif = entry.get('if')
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f'{if_path}: entry {idx} missing valid "name"')
        if not isinstance(family, str) or not family.strip():
            raise ValueError(f'{if_path}: entry {name!r} missing valid "family"')
        if jif is not None:
            if isinstance(jif, bool) or not isinstance(jif, (int, float)) or not math.isfinite(jif):
                raise ValueError(f'{if_path}: entry {name!r} has invalid "if": {jif!r}')
        norm_key = normalize_journal_name(name)
        if not norm_key:
            raise ValueError(f'{if_path}: entry {name!r} normalizes to empty key')
        if norm_key in seen_keys:
            raise ValueError(
                f'{if_path}: duplicate normalized journal name {name!r} and {seen_keys[norm_key]!r}'
            )
        seen_keys[norm_key] = name
        meta[name] = [family, jif]
    return meta


def render_generated_block(meta, indent='  '):
    payload = json.dumps(meta, ensure_ascii=False, separators=(',', ':'))
    return (
        f'{indent}{START_MARKER}\n'
        f'{indent}const JOURNAL_ORDER_META = {payload};\n'
        f'{indent}{END_MARKER}'
    )


def render_tiers_source(source_text, meta):
    matches = list(MARKER_RE.finditer(source_text))
    if len(matches) != 1:
        raise ValueError(
            f'Expected exactly 1 {START_MARKER} ... {END_MARKER} block, found {len(matches)}'
        )
    match = matches[0]
    block = render_generated_block(meta, indent=match.group('indent'))
    updated = source_text[:match.start()] + block + source_text[match.end():]
    if not updated.endswith('\n'):
        updated += '\n'
    return updated


def sync_journal_order(if_path=DEFAULT_IF_PATH, tiers_path=DEFAULT_TIERS_PATH, check=False):
    meta = load_order_meta(if_path)
    tiers_file = Path(tiers_path)
    current = tiers_file.read_text(encoding='utf-8')
    updated = render_tiers_source(current, meta)
    changed = current != updated
    if check:
        return not changed, len(meta)
    if changed:
        tiers_file.write_text(updated, encoding='utf-8')
    return changed, len(meta)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Exit with status 1 if out of sync')
    parser.add_argument('--if-config', default=str(DEFAULT_IF_PATH), help='Path to journal-if-2025.json')
    parser.add_argument('--tiers-file', default=str(DEFAULT_TIERS_PATH), help='Path to src/app/journal-tiers.js')
    args = parser.parse_args(argv)

    try:
        result, count = sync_journal_order(args.if_config, args.tiers_file, check=args.check)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        return 1

    if args.check:
        if not result:
            print(
                f'stale: {args.tiers_file} does not match {args.if_config}; '
                'run python3 scripts/sync_journal_order.py',
                file=sys.stderr,
            )
            return 1
        print(f'up to date ({count} journals)')
        return 0

    status = 'updated' if result else 'up to date'
    print(f'{status}: {args.tiers_file} ({count} journals)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
