"""Pure public payload partitioning and deterministic asset serialization."""
import calendar
import copy
import gzip
import hashlib
import json
import re
from html.parser import HTMLParser
from pathlib import Path

from paper_lane import lane_hints

PICK_FIELDS = ('autoPick', 'weeklyPick')
# feeds/radar stay the card index the radar list paints from. feedtext/radartext hold
# abstracts and author lists and load after the first cards. Order is the client queue.
PART_ORDER = ('feeds', 'feedtext', 'radar', 'radartext', 'library', 'quicklooks', 'pregenerated', 'readings', 'health', 'board')
# Moved off the radar card index. The list, filters and default sort do not read them.
FEED_DETAIL_KEYS = ('summary', 'abstractSections', 'nonAbstractMetadata', 'authors', 'affiliations', 'url', 'basis', 'pubTypes')
FEED_CARD_FLAGS = ('hs', 'ha', 'lh', 'xh')
# One detail chunk stays near 150 KB brotli. The constant is a byte budget, not a row count.
FEED_DETAIL_CHUNK_RAW = 600_000
ARCHIVE_DATE = re.compile(r'\d{4}-\d{2}-\d{2}')
QL_MONTH = re.compile(r'\d{4}-\d{2}')
QL_YEAR = re.compile(r'\d{4}')

# Conservative decimal-KB cap chosen for this branch (not original spec wording):
# tier-1 PREGENERATED retains only `quicklook` snippets needed on first-screen cards;
# translation/study/meta load via deferred `pregenerated`.
FIRST_SCREEN_DATA_BUDGET_BR = 100_000
# Total critical path (index.html + stylesheet + tier-1 script): keeps headroom for code + styles.
FIRST_SCREEN_TOTAL_BUDGET_BR = 225 * 1024
FIRST_SCREEN_GZIP_TO_BR_RATIO = 1.25
_UNSET = object()


def js(name, value):
    return 'window.' + name + '=' + json.dumps(value, ensure_ascii=False, separators=(',', ':')) + ';'


def asset_name(stem, text, extension='js'):
    return 'assets/' + stem + '.' + hashlib.sha256(text.encode('utf-8')).hexdigest()[:12] + '.' + extension


def select_first_screen(feeds, curated, library, board):
    """Return original candidate positions and cache keys needed by the default views."""
    at = [i for i, p in enumerate(feeds['items']) if any(p.get(k) for k in PICK_FIELDS)]
    seen, rows = set(), []
    for p in list(curated) + [feeds['items'][i] for i in at] + library['papers']:
        key = (p.get('doi') or p.get('id') or '').lower()
        if key in seen or not (p.get('hasDraft') and p.get('draftData') or p.get('autoPick')):
            continue
        seen.add(key)
        draft = p.get('draftData') or {}
        day = draft.get('published') or draft.get('source_date') or (p.get('autoPick') or {}).get('d') or '日期待核验'
        rows.append((day[:10], p))
    latest = max((day for day, _ in rows), default='')
    def quicklook_key(p):
        return str(p['doi']).lower() if p.get('doi') else 'pmid-' + str(p.get('pmid'))
    subset_keys = {quicklook_key(feeds['items'][i]) for i in at}
    quick = {quicklook_key(p) for day, p in rows if day == latest and quicklook_key(p) in subset_keys}
    def prepared_key(p):
        if p.get('pmid'):
            return 'pmid:' + str(p['pmid'])
        if p.get('doi'):
            return 'doi:' + str(p['doi']).lower()
        return ''
    prepared = {k for k in (prepared_key(p) for p in (board or {}).get('items', [])) if k}
    return at, quick, prepared


def _nonempty_text(value):
    return isinstance(value, str) and bool(value.strip())


def split_feed_item(item):
    """Return (card, detail) without mutating the source record."""
    if not isinstance(item, dict):
        return item, None
    detail = {key: item[key] for key in FEED_DETAIL_KEYS if key in item}
    card = {key: value for key, value in item.items() if key not in FEED_DETAIL_KEYS}
    if _nonempty_text(item.get('summary')):
        card['hs'] = 1
    sections = item.get('abstractSections') or []
    if any(isinstance(section, dict) and _nonempty_text(section.get('text')) for section in sections):
        card['ha'] = 1
    if card.get('hs') or card.get('ha'):
        card.update(lane_hints(item))
    return card, detail or None


def _radar_paper(row, tables, sections):
    tier = ''
    tiers = tables.get('tier') or []
    if isinstance(row, list) and len(row) > 5 and isinstance(row[5], int) and 0 <= row[5] < len(tiers):
        tier = tiers[row[5]]
    title = row[8] if isinstance(row, list) and len(row) > 8 else ''
    return {
        'title': title,
        'clinicalTier': tier,
        'abstractSections': [{'text': section[1]} for section in sections if isinstance(section, (list, tuple)) and len(section) > 1],
    }


def slim_radar(radar):
    """Copy a compact radar object, moving abstract bodies into a side payload."""
    if not isinstance(radar, dict):
        return radar, {'abs': {}, 'restore': False}
    slim = copy.deepcopy(radar)
    abstracts = slim.pop('abs') if 'abs' in slim else None
    text = {'abs': abstracts or {}, 'restore': abstracts is not None}
    if not abstracts:
        return slim, text
    hints_lane, hints_cross = {}, []
    tables = {key: slim.get(key) or [] for key in ('tier',)}
    for row in slim.get('rows') or []:
        if not isinstance(row, list) or not row:
            continue
        pmid = str(row[0])
        sections = abstracts.get(pmid)
        if sections is None:
            sections = abstracts.get(row[0])
        if not sections:
            continue
        hints = lane_hints(_radar_paper(row, tables, sections))
        if 'lh' in hints:
            hints_lane[pmid] = hints['lh']
        if hints.get('xh'):
            hints_cross.append(pmid)
    slim['ha'] = sorted(str(key) for key in abstracts)
    if hints_lane:
        slim['lh'] = hints_lane
    if hints_cross:
        slim['xh'] = hints_cross
    return slim, text


def split_parts(data):
    """Partition legacy globals without mutating them or dropping their ordering."""
    at, quick, prepared = select_first_screen(data['FEEDS'], data['CURATED'], data['LIBRARY'], data.get('WEEKLY_BOARD'))
    selected = set(at)
    first = {k: data[k] for k in ('CURATED', 'CONTENT_STATUS', 'JOURNAL_METRICS')}
    first['FEEDS'] = {**data['FEEDS'], 'items': [data['FEEDS']['items'][i] for i in at], 'order': {'total': len(data['FEEDS']['items']), 'at': at}}
    first['LIBRARY'] = {'generatedAt': data['LIBRARY'].get('generatedAt'), 'papers': [], 'pdfIds': [], 'deferred': True}
    first['SOURCE_HEALTH'] = {'checkedAt': data['SOURCE_HEALTH'].get('checkedAt'), 'sources': [], 'deferred': True}
    rest = [i for i in range(len(data['FEEDS']['items'])) if i not in selected]
    cards, details = [], []
    for index in rest:
        card, detail = split_feed_item(data['FEEDS']['items'][index])
        cards.append(card)
        if detail or any(flag in card for flag in FEED_CARD_FLAGS):
            record = {'at': index}
            if isinstance(data['FEEDS']['items'][index], dict) and data['FEEDS']['items'][index].get('id') is not None:
                record['id'] = data['FEEDS']['items'][index].get('id')
            if detail:
                record.update(detail)
            details.append(record)
    radar, radartext = slim_radar(data.get('RADAR'))
    parts = {'feeds': {'items': cards, 'at': rest},
             'feedtext': {'items': details},
             'radartext': radartext,
             'library': {k: data['LIBRARY'][k] for k in ('papers', 'pdfIds')},
             'health': {k: v for k, v in data['SOURCE_HEALTH'].items() if k != 'checkedAt'}}
    quick_values = data.get('QUICKLOOKS') or {}
    first['QUICKLOOKS'] = {k: v for k, v in quick_values.items() if k in quick}
    parts['quicklooks'] = {'items': {k: v for k, v in quick_values.items() if k not in quick}}
    first_pre, rest_pre, field_orders = {}, {}, {}
    pre_values = data.get('PREGENERATED') or {}
    for k, v in pre_values.items():
        if k in prepared and isinstance(v, dict) and 'quicklook' in v:
            first_pre[k] = {'quicklook': v['quicklook']}
            extra = {fk: fv for fk, fv in v.items() if fk != 'quicklook'}
            if extra:
                rest_pre[k] = extra
                if list(v.keys()) != ['quicklook', *extra.keys()]:
                    field_orders[k] = list(v.keys())
        else:
            rest_pre[k] = v
    first['PREGENERATED'] = first_pre
    pre_part = {'items': rest_pre}
    if field_orders:
        pre_part['fieldOrder'] = field_orders
    if first_pre and rest_pre and list(pre_values.keys()) != [*first_pre.keys(), *(k for k in rest_pre if k not in first_pre)]:
        pre_part['keys'] = list(pre_values.keys())
    parts['pregenerated'] = pre_part
    parts['radar'] = radar
    for name, global_name in (('readings', 'DEEP_READINGS'), ('board', 'WEEKLY_BOARD')):
        parts[name] = data.get(global_name)
    return first, {name: parts[name] for name in PART_ORDER}


def pack_feed_details(details, budget=None):
    """Keep a small detail list inline. Larger lists become raw-byte chunks."""
    details = list(details or [])
    limit = FEED_DETAIL_CHUNK_RAW if budget is None else budget
    encoded = [json.dumps(item, ensure_ascii=False, separators=(',', ':')).encode('utf-8') for item in details]
    if sum(len(item) for item in encoded) + max(len(encoded) - 1, 0) + 2 <= limit:
        return {'items': details}
    chunks, buf, size = [], [], 2
    for item, raw in zip(details, encoded):
        if buf and size + len(raw) + 1 > limit:
            chunks.append(buf)
            buf, size = [], 2
        buf.append(item)
        size += len(raw) + 1
    if buf:
        chunks.append(buf)
    return {'chunks': chunks}


def _call_script(marker, payload):
    return marker + json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + ');'


def _dated_archive(radar_text):
    prefix = 'window.RADAR_ARCHIVE='
    if not isinstance(radar_text, str) or not radar_text.startswith(prefix):
        return None
    try:
        obj, _ = json.JSONDecoder().raw_decode(radar_text[len(prefix):])
    except json.JSONDecodeError:
        return None
    rows = obj.get('rows') if isinstance(obj, dict) else None
    if not isinstance(rows, list) or not rows:
        return None
    for row in rows:
        if not isinstance(row, list) or len(row) < 3 or not isinstance(row[2], str) or not ARCHIVE_DATE.fullmatch(row[2][:10]):
            return None
    return obj


def _month_shards(archive):
    """Split a dated 365-day archive into one self-contained month payload."""
    abstracts = archive.get('abs') or {}
    groups = {}
    for index, row in enumerate(archive.get('rows') or []):
        groups.setdefault(row[2][:7], []).append((index, row))
    tables = {key: archive.get(key) for key in ('jn', 'pub', 'tier', 'design', 'tag') if key in archive}
    shards = []
    for month in sorted(groups):
        indexed = groups[month]
        ids = {str(row[0]) for _, row in indexed}
        payload = {
            'month': month,
            'from': min(row[2][:10] for _, row in indexed),
            'to': max(row[2][:10] for _, row in indexed),
            'order': [index for index, _ in indexed],
            'rows': [row for _, row in indexed],
            **tables,
        }
        for key in ('zh', 'dateBases', 'publicationStatuses'):
            if key in archive:
                payload[key] = {pmid: value for pmid, value in archive[key].items() if str(pmid) in ids}
        month_abs = {pmid: value for pmid, value in abstracts.items() if str(pmid) in ids}
        hints_lane, hints_cross = {}, []
        for _, row in indexed:
            pmid = str(row[0])
            sections = month_abs.get(pmid)
            if sections is None:
                sections = month_abs.get(row[0])
            if not sections:
                continue
            hints = lane_hints(_radar_paper(row, tables, sections))
            if 'lh' in hints:
                hints_lane[pmid] = hints['lh']
            if hints.get('xh'):
                hints_cross.append(pmid)
        if month_abs:
            payload['ha'] = sorted(str(pmid) for pmid in month_abs)
        if hints_lane:
            payload['lh'] = hints_lane
        if hints_cross:
            payload['xh'] = hints_cross
        shards.append((payload, month_abs))
    return shards


def split_archive_assets(radar_text):
    """Return (RADAR_SRC value, extra files). Undated archives stay one legacy file."""
    archive = _dated_archive(radar_text)
    if archive is None:
        path = asset_name('radar', radar_text)
        return path, {path: radar_text}
    files, shards = {}, []
    for payload, month_abs in _month_shards(archive):
        month_id = payload['month'].replace('-', '')
        if month_abs:
            abs_text = _call_script('window.XINZHI_RADAR_ABS&&window.XINZHI_RADAR_ABS(', {'month': payload['month'], 'abs': month_abs})
            abs_path = asset_name('data-radarabs-' + month_id, abs_text)
            files[abs_path] = abs_text
            payload = {**payload, 'absSrc': abs_path}
        text = _call_script('window.XINZHI_RADAR_SHARD&&window.XINZHI_RADAR_SHARD(', payload)
        path = asset_name('radar-' + month_id, text)
        files[path] = text
        shards.append({'src': path, 'month': payload['month'], 'from': payload['from'], 'to': payload['to']})
    meta = {key: archive[key] for key in ('v', 'updatedAt', 'windowDays', 'source') if key in archive}
    return {'v': 2, 'hadAbs': 'abs' in archive, 'meta': meta, 'shards': shards}, files


def _date_bucket(value):
    """Publication bucket: YYYY-MM when the month is known, else YYYY, else ''."""
    if isinstance(value, str) and QL_MONTH.match(value):
        month = int(value[5:7])
        if 1 <= month <= 12:
            return value[:7]
    if isinstance(value, str) and QL_YEAR.match(value):
        return value[:4]
    return ''


def _paper_bucket(paper):
    if not isinstance(paper, dict):
        return ''
    draft = paper.get('draftData') if isinstance(paper.get('draftData'), dict) else {}
    pick = paper.get('autoPick') if isinstance(paper.get('autoPick'), dict) else {}
    for value in (paper.get('date'), draft.get('published'), draft.get('source_date'), pick.get('d')):
        bucket = _date_bucket(value)
        if bucket:
            return bucket
    return ''


def _remember_bucket(index, key, bucket):
    if key and bucket and key not in index:
        index[key] = bucket


def _index_papers(index, papers):
    for paper in papers or []:
        bucket = _paper_bucket(paper)
        if not bucket or not isinstance(paper, dict):
            continue
        doi = str(paper.get('doi') or '').strip().lower()
        pmid = str(paper.get('pmid') or '').strip()
        _remember_bucket(index, doi, bucket)
        if pmid.isdigit():
            _remember_bucket(index, 'pmid-' + pmid, bucket)


def _index_radar_rows(index, radar):
    if not isinstance(radar, dict):
        return
    for row in radar.get('rows') or []:
        if not isinstance(row, list) or len(row) < 3:
            continue
        bucket = _date_bucket(row[2] if isinstance(row[2], str) else '')
        if not bucket:
            continue
        _remember_bucket(index, 'pmid-' + str(row[0]), bucket)
        if row[1]:
            _remember_bucket(index, str(row[1]).strip().lower(), bucket)


def _radar_object(radar_text):
    prefix = 'window.RADAR_ARCHIVE='
    if not isinstance(radar_text, str) or not radar_text.startswith(prefix):
        return None
    try:
        obj, _ = json.JSONDecoder().raw_decode(radar_text[len(prefix):])
    except json.JSONDecodeError:
        return None
    return obj if isinstance(obj, dict) else None


def quicklook_buckets(data, radar_text):
    """Map a quicklook key to the publication month or year of its paper."""
    index = {}
    _index_papers(index, (data.get('FEEDS') or {}).get('items'))
    _index_papers(index, (data.get('LIBRARY') or {}).get('papers'))
    _index_papers(index, data.get('CURATED'))
    _index_papers(index, (data.get('WEEKLY_BOARD') or {}).get('items'))
    _index_radar_rows(index, data.get('RADAR'))
    _index_radar_rows(index, _radar_object(radar_text))
    return index


def _quicklook_bucket(key, item, buckets):
    """Return (bucket, loose). Loose items have no publication date on a public paper."""
    month = buckets.get(key) or buckets.get(str(key).lower()) or ''
    pmid = str(item.get('pmid') or '').strip() if isinstance(item, dict) else ''
    if not month and pmid.isdigit():
        month = buckets.get('pmid-' + pmid) or ''
    if month:
        return month, False
    generated = item.get('generatedAt') if isinstance(item, dict) else ''
    fallback = _date_bucket(generated if isinstance(generated, str) else '')
    if fallback:
        return fallback, True
    return 'undated', True


def _bucket_bounds(bucket):
    if len(bucket) == 4 and bucket.isdigit():
        return bucket + '-01-01', bucket + '-12-31', bucket
    if QL_MONTH.fullmatch(bucket):
        year, month = int(bucket[:4]), int(bucket[5:7])
        last = calendar.monthrange(year, month)[1]
        return bucket + '-01', '%s-%02d' % (bucket, last), bucket[:4]
    return '', '', ''


def split_quicklook_assets(items, buckets):
    """Split deferred quicklooks into one file per publication month.

    A single calendar year is still most of the live cache, so the year is recorded on
    each shard and the bytes are cut by month. Items with no publication date stay in
    loose shards and are not mixed into the month a reader is browsing.
    """
    groups = {}
    for key, item in (items or {}).items():
        bucket, is_loose = _quicklook_bucket(key, item, buckets)
        group_id = ('loose-' if is_loose else '') + bucket
        group = groups.setdefault(group_id, {'loose': is_loose, 'bucket': bucket, 'items': {}})
        group['items'][key] = item
    files, shards = {}, []
    for group_id in sorted(groups):
        group = groups[group_id]
        bucket, is_loose = group['bucket'], group['loose']
        if is_loose and bucket == 'undated':
            stem, shard_id, year = 'data-qlloose-0', 'loose-undated', ''
            start, end = '', ''
            items_out = group['items']
        else:
            digits = bucket.replace('-', '')
            stem = ('data-qlloose-' if is_loose else 'data-qlyear-') + digits
            shard_id = ('loose-' if is_loose else '') + bucket
            start, end, year = _bucket_bounds(bucket)
            items_out = group['items']
        payload = {'id': shard_id, 'year': year, 'items': items_out}
        if is_loose:
            payload['loose'] = True
        elif start and end:
            payload['from'] = start
            payload['to'] = end
        text = _call_script('window.XINZHI_QL_YEAR&&window.XINZHI_QL_YEAR(', payload)
        path = asset_name(stem, text)
        files[path] = text
        shard = {'id': shard_id, 'year': year, 'src': path}
        if is_loose:
            shard['loose'] = True
        elif start and end:
            shard['from'] = start
            shard['to'] = end
        shards.append(shard)
    return {'shards': shards}, files


def build_assets(data, radar_text, sources, css):
    first, parts = split_parts(data)
    files, manifest = {}, {'v': 1, 'parts': {}}
    ql_manifest, ql_files = split_quicklook_assets(parts['quicklooks'].get('items'), quicklook_buckets(data, radar_text))
    files.update(ql_files)
    parts['quicklooks'] = ql_manifest
    packed = pack_feed_details(parts['feedtext'].get('items'))
    if 'chunks' in packed:
        srcs = []
        for index, items in enumerate(packed['chunks']):
            text = _call_script('window.XINZHI_FEED_TEXT&&window.XINZHI_FEED_TEXT(', {'items': items})
            path = asset_name('data-feedtext-%d' % index, text)
            files[path] = text
            srcs.append(path)
        parts['feedtext'] = {'chunks': srcs}
    else:
        parts['feedtext'] = packed
    radar_src, radar_files = split_archive_assets(radar_text)
    files.update(radar_files)
    for name, payload in parts.items():
        text = 'window.XINZHI_PART&&window.XINZHI_PART(' + json.dumps(name) + ',' + json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + ');'
        path = asset_name('data-' + name, text)
        files[path] = text
        manifest['parts'][name] = {'src': path}
    text = '\n;\n'.join([js('XINZHI_PARTS', manifest)] + [js(k, v) for k, v in first.items()] + [js('RADAR_SRC', radar_src)] + sources)
    app_path = asset_name('app', text)
    style_path = asset_name('style', css, 'css')
    files.update({app_path: text, style_path: css})
    return files, app_path, style_path


def _normalize_asset_ref(raw_ref):
    ref = str(raw_ref or '').strip().split('#', 1)[0].split('?', 1)[0].strip()
    if not ref or ref.startswith('/') or re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', ref) or ref.startswith('//'):
        return ''
    parts = Path(ref).parts
    if '..' in parts:
        raise ValueError('Unsafe critical asset path: ' + ref)
    return Path(ref).as_posix()


class _CriticalHtmlParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stylesheets = []
        self.scripts = []

    def handle_starttag(self, tag, attrs):
        tag_name = tag.lower()
        attr_map = {}
        for k, v in attrs:
            key = k.lower()
            if key not in attr_map:
                attr_map[key] = v
        if tag_name == 'link':
            rels = {part.lower() for part in (attr_map.get('rel') or '').split()}
            if 'stylesheet' in rels and attr_map.get('href'):
                ref = _normalize_asset_ref(attr_map['href'])
                if ref:
                    self.stylesheets.append(ref)
        elif tag_name == 'script' and attr_map.get('src'):
            if 'async' in attr_map or 'defer' in attr_map:
                return
            kind = (attr_map.get('type') or '').strip().lower()
            if kind and kind not in ('text/javascript', 'application/javascript', 'module'):
                return
            ref = _normalize_asset_ref(attr_map['src'])
            if ref:
                self.scripts.append(ref)


def critical_assets_from_html(index_html):
    """Return ordered synchronous stylesheet and script paths referenced by index.html."""
    parser = _CriticalHtmlParser()
    parser.feed(index_html)
    parser.close()
    seen, refs = set(), []
    for rel in parser.stylesheets + parser.scripts:
        if rel not in seen:
            seen.add(rel)
            refs.append(rel)
    return refs, parser.stylesheets, parser.scripts


def tier1_data_statements(app_text):
    """Return individual leading window.NAME=...; statements before executable code."""
    statements = []
    for part in app_text.split('\n;\n'):
        if re.match(r'^window\.[A-Z][A-Z0-9_]*=', part):
            statements.append(part)
        else:
            break
    return statements


def _resolve_brotli(brotli_module=_UNSET):
    if brotli_module is not _UNSET:
        return brotli_module
    try:
        import brotli
        return brotli
    except ImportError:
        return None


def _measure_bytes(raw, br_mod):
    return {
        'raw': len(raw),
        'gzip': len(gzip.compress(raw, compresslevel=9, mtime=0)),
        'br': len(br_mod.compress(raw, quality=11)) if br_mod is not None else None,
    }


def _as_bytes(value):
    return value.encode('utf-8') if isinstance(value, str) else bytes(value)


def measure_first_screen(payloads, *, brotli_module=_UNSET):
    """Measure raw, gzip(9, mtime=0) and brotli(11) sizes for synchronous critical files and tier-1 data."""
    if 'index.html' not in payloads:
        raise ValueError('First-screen check requires index.html')
    index_bytes = _as_bytes(payloads['index.html'])
    refs, _, scripts = critical_assets_from_html(index_bytes.decode('utf-8'))
    if not scripts:
        raise ValueError('index.html references no synchronous script')
    for rel in refs:
        if rel not in payloads:
            raise ValueError('First-screen asset missing from build: ' + rel)
    hashed_apps = [s for s in scripts if re.fullmatch(r'assets/app\.[0-9a-f]{12}\.js', s)]
    if len(hashed_apps) == 1:
        app_path = hashed_apps[0]
    elif len(scripts) == 1:
        app_path = scripts[0]
    else:
        raise ValueError('Cannot uniquely identify tier-1 script in index.html: ' + ', '.join(scripts))
    br_mod = _resolve_brotli(brotli_module)
    critical_rows = []
    for rel in ['index.html'] + refs:
        metrics = _measure_bytes(_as_bytes(payloads[rel]), br_mod)
        critical_rows.append({'path': rel, **metrics})
    app_text = _as_bytes(payloads[app_path]).decode('utf-8')
    statements = tier1_data_statements(app_text)
    stmt_metrics = [_measure_bytes(stmt.encode('utf-8'), br_mod) for stmt in statements]
    data_metrics = {
        'raw': sum(m['raw'] for m in stmt_metrics),
        'gzip': sum(m['gzip'] for m in stmt_metrics),
        'br': sum(m['br'] for m in stmt_metrics) if br_mod is not None else None,
    }
    total_metrics = {
        'raw': sum(r['raw'] for r in critical_rows),
        'gzip': sum(r['gzip'] for r in critical_rows),
        'br': sum(r['br'] for r in critical_rows) if br_mod is not None else None,
    }
    return {
        'brotliAvailable': br_mod is not None,
        'appPath': app_path,
        'criticalFiles': critical_rows,
        'dataStatements': len(statements),
        'data': data_metrics,
        'total': total_metrics,
    }


def check_first_screen_budget(
    payloads,
    *,
    data_budget_br=None,
    total_budget_br=None,
    gzip_ratio=None,
    brotli_module=_UNSET,
):
    """Enforce first-screen tier-1 data and critical total budgets; raise ValueError on violation."""
    if data_budget_br is None:
        data_budget_br = FIRST_SCREEN_DATA_BUDGET_BR
    if total_budget_br is None:
        total_budget_br = FIRST_SCREEN_TOTAL_BUDGET_BR
    if gzip_ratio is None:
        gzip_ratio = FIRST_SCREEN_GZIP_TO_BR_RATIO
    if data_budget_br <= 0 or total_budget_br <= 0 or gzip_ratio <= 0:
        raise ValueError('First-screen budgets and gzip ratio must be positive')
    br_mod = _resolve_brotli(brotli_module)
    if br_mod is None:
        raise ValueError(
            'First-screen budget check requires Python brotli module for brotli(11) enforcement. '
            'Fix: install brotli (e.g. `pip install brotli`).'
        )
    report = measure_first_screen(payloads, brotli_module=br_mod)
    if not report['brotliAvailable'] or report['data']['br'] is None or report['total']['br'] is None:
        raise ValueError(
            'First-screen budget check requires Python brotli module for brotli(11) enforcement. '
            'Fix: install brotli (e.g. `pip install brotli`).'
        )
    data_budget_gz = int(round(data_budget_br * gzip_ratio))
    total_budget_gz = int(round(total_budget_br * gzip_ratio))
    report['budgets'] = {
        'dataBr': data_budget_br,
        'dataGz': data_budget_gz,
        'totalBr': total_budget_br,
        'totalGz': total_budget_gz,
        'gzipRatio': gzip_ratio,
    }
    violations = []
    data = report['data']
    if data['gzip'] > data_budget_gz or data['br'] > data_budget_br:
        violations.append(
            f"First-screen tier-1 data budget exceeded in {report['appPath']}: "
            f"measured raw={data['raw']}B, gzip(9)={data['gzip']}B (budget {data_budget_gz}B), "
            f"brotli(11)={data['br']}B (budget {data_budget_br}B). "
            f"Fix: move data into a deferred part (assets/data-*.js in scripts/public_split.py)."
        )
    total = report['total']
    if total['gzip'] > total_budget_gz or total['br'] > total_budget_br:
        names = ', '.join(row['path'] for row in report['criticalFiles'])
        violations.append(
            f"First-screen total budget exceeded for [{names}]: "
            f"measured raw={total['raw']}B, gzip(9)={total['gzip']}B (budget {total_budget_gz}B), "
            f"brotli(11)={total['br']}B (budget {total_budget_br}B). "
            f"Fix: move data into a deferred part (assets/data-*.js in scripts/public_split.py) or trim synchronous critical assets."
        )
    if violations:
        raise ValueError(' | '.join(violations))
    return report


def read_critical_payloads(public_dir):
    """Read index.html and its synchronous stylesheet/script assets from an existing public/ directory."""
    directory = Path(public_dir)

    def read_safe(rel):
        if Path(rel).is_absolute() or '..' in Path(rel).parts:
            raise ValueError('Unsafe critical asset path: ' + rel)
        path = directory / rel
        if path.is_symlink() or not path.is_file():
            raise ValueError('Missing critical asset: ' + rel)
        return path.read_bytes()

    index_bytes = read_safe('index.html')
    refs, _, _ = critical_assets_from_html(index_bytes.decode('utf-8'))
    payloads = {'index.html': index_bytes}
    for rel in refs:
        payloads[rel] = read_safe(rel)
    return payloads
