"""Read published bundles through the HTML entry point and deferred manifest."""
import json
import re
from pathlib import Path
from public_split import js, tier1_data_statements


def _merge_dict(target, source):
    out = dict(target)
    for k, v in source.items():
        if k in out and isinstance(out[k], dict) and isinstance(v, dict):
            out[k] = _merge_dict(out[k], v)
        else:
            out[k] = v
    return out


def _reorder_dict(mapping, order):
    if not order:
        return mapping
    out = {k: mapping[k] for k in order if k in mapping}
    for k, v in mapping.items():
        if k not in out:
            out[k] = v
    return out


def _read(directory, name):
    path = directory / name
    if Path(name).is_absolute() or '..' in Path(name).parts or path.is_symlink():
        raise ValueError('Unsafe public asset name')
    return path.read_text(encoding='utf-8')


def app_file(public_dir):
    directory = Path(public_dir)
    html = _read(directory, 'index.html')
    match = re.search(r'<script\s+src=["\'](assets/app\.[0-9a-f]{12}\.js)["\']', html)
    if not match:
        raise ValueError('Built app reference missing')
    return match[1]


def _global(text, name):
    return json.JSONDecoder().raw_decode(text.split('window.' + name + '=', 1)[1])[0]


def _radar_src_paths(src):
    if isinstance(src, str):
        return [src]
    if not isinstance(src, dict):
        return []
    return [shard['src'] for shard in src.get('shards') or [] if isinstance(shard, dict) and shard.get('src')]


def _feedtext_paths(payload):
    if isinstance(payload, dict) and isinstance(payload.get('chunks'), list):
        return [src for src in payload['chunks'] if isinstance(src, str)]
    return []


def bundle_files(public_dir):
    directory = Path(public_dir)
    app = app_file(directory)
    text = _read(directory, app)
    manifest = _global(text, 'XINZHI_PARTS')
    paths = [directory / app]
    for row in manifest['parts'].values():
        paths.append(directory / row['src'])
        if row['src'].startswith('assets/data-feedtext.'):
            payload = json.JSONDecoder().raw_decode(_read(directory, row['src']).split(',', 1)[1])[0]
            paths.extend(directory / src for src in _feedtext_paths(payload))
        if row['src'].startswith('assets/data-quicklooks.'):
            payload = json.JSONDecoder().raw_decode(_read(directory, row['src']).split(',', 1)[1])[0]
            paths.extend(directory / shard['src'] for shard in (payload.get('shards') or []) if isinstance(shard, dict) and shard.get('src'))
    radar_src = _global(text, 'RADAR_SRC')
    paths.extend(directory / src for src in _radar_src_paths(radar_src))
    if isinstance(radar_src, dict):
        for shard in radar_src.get('shards') or []:
            body = _read(directory, shard['src'])
            payload = json.JSONDecoder().raw_decode(body.split('window.XINZHI_RADAR_SHARD&&window.XINZHI_RADAR_SHARD(', 1)[1])[0]
            if payload.get('absSrc'):
                paths.append(directory / payload['absSrc'])
    return paths


def bundle_text(public_dir, *, before_app=''):
    directory = Path(public_dir)
    text = _read(directory, app_file(directory))
    if not text.startswith('window.XINZHI_PARTS='):
        return text
    header = tier1_data_statements(text)
    assignments = {stmt.split('=', 1)[0].removeprefix('window.'): stmt for stmt in header}
    manifest = _global(assignments['XINZHI_PARTS'], 'XINZHI_PARTS')
    data = {name: _global(assignments[name], name) for name in ('FEEDS', 'LIBRARY', 'SOURCE_HEALTH', 'QUICKLOOKS', 'PREGENERATED')}
    for name, row in manifest['parts'].items():
        raw = _read(directory, row['src'])
        payload = json.JSONDecoder().raw_decode(raw.split('window.XINZHI_PART(', 1)[1].split(',', 1)[1])[0]
        if name == 'feeds':
            feed = data['FEEDS']
            ordered = dict(zip(feed['order']['at'], feed['items']))
            ordered.update(zip(payload['at'], payload['items']))
            feed['items'] = [ordered[i] for i in range(feed['order']['total'])]
            del feed['order']
        elif name == 'quicklooks':
            data['QUICKLOOKS'].update(payload.get('items') or {})
            for shard in payload.get('shards') or []:
                if not isinstance(shard, dict) or not shard.get('src'):
                    continue
                raw = _read(directory, shard['src'])
                body = json.JSONDecoder().raw_decode(raw.split('window.XINZHI_QL_YEAR&&window.XINZHI_QL_YEAR(', 1)[1])[0]
                data['QUICKLOOKS'].update(body.get('items') or {})
        elif name == 'pregenerated':
            store = data['PREGENERATED']
            field_orders = payload.get('fieldOrder') or {}
            for k, v in (payload.get('items') or {}).items():
                if k in store and isinstance(store[k], dict) and isinstance(v, dict):
                    store[k] = _reorder_dict(_merge_dict(store[k], v), field_orders.get(k))
                else:
                    store[k] = v
            data['PREGENERATED'] = _reorder_dict(store, payload.get('keys'))
        elif name in ('library', 'health'):
            target = data['LIBRARY' if name == 'library' else 'SOURCE_HEALTH']
            target.pop('deferred', None)
            target.update(payload)
        elif name == 'feedtext':
            _apply_feedtext(directory, data, payload)
        elif name == 'radartext':
            _apply_radartext(data, payload)
        else:
            data[{'radar': 'RADAR', 'readings': 'DEEP_READINGS', 'board': 'WEEKLY_BOARD'}[name]] = payload
    # Runtime assignments in the app may use the same names as the data header.
    merged = [js(name, value) for name, value in data.items() if name not in assignments]
    merged.extend(js(name, data[name]) if name in data else stmt for name, stmt in assignments.items())
    separator = '\n;\n'
    if before_app:
        merged.append(before_app)
    return separator.join(merged) + text[len(separator.join(header)):]


def _detail_lists(directory, payload):
    if not isinstance(payload, dict):
        return []
    if isinstance(payload.get('chunks'), list):
        lists = []
        for src in payload['chunks']:
            raw = _read(directory, src)
            body = json.JSONDecoder().raw_decode(raw.split('window.XINZHI_FEED_TEXT&&window.XINZHI_FEED_TEXT(', 1)[1])[0]
            lists.append(body.get('items') or [])
        return lists
    return [payload.get('items') or []]


def _apply_feedtext(directory, data, payload):
    feed = data.get('FEEDS')
    if not isinstance(feed, dict) or not isinstance(feed.get('items'), list):
        return
    for paper in feed['items']:
        if isinstance(paper, dict):
            for flag in ('hs', 'ha', 'lh', 'xh'):
                paper.pop(flag, None)
    for items in _detail_lists(directory, payload):
        for detail in items:
            if not isinstance(detail, dict):
                continue
            index = detail.get('at')
            paper = feed['items'][index] if isinstance(index, int) and 0 <= index < len(feed['items']) else None
            if not isinstance(paper, dict):
                continue
            for key, value in detail.items():
                if key not in ('id', 'at'):
                    paper[key] = value


def _apply_radartext(data, payload):
    radar = data.get('RADAR')
    if not isinstance(radar, dict) or not isinstance(payload, dict):
        return
    for flag in ('ha', 'lh', 'xh'):
        radar.pop(flag, None)
    if payload.get('restore'):
        radar['abs'] = payload.get('abs') or {}


def load_radar_archive(directory, src, read=None):
    """Reconstitute RADAR_ARCHIVE from a legacy file or month shards."""
    directory = Path(directory) if directory is not None else None
    if read is None:
        read = lambda name: _read(directory, name)
    if isinstance(src, str):
        return _global(read(src), 'RADAR_ARCHIVE')
    if not isinstance(src, dict):
        raise ValueError('Radar manifest missing')
    rows, tables = [], None
    merged = {}
    abs_map = {}
    for shard in src.get('shards') or []:
        raw = read(shard['src'])
        payload = json.JSONDecoder().raw_decode(raw.split('window.XINZHI_RADAR_SHARD&&window.XINZHI_RADAR_SHARD(', 1)[1])[0]
        if tables is None:
            tables = {key: payload[key] for key in ('v', 'updatedAt', 'windowDays', 'source', 'jn', 'pub', 'tier', 'design', 'tag') if key in payload}
        order = payload.get('order') or list(range(len(payload.get('rows') or [])))
        for index, row in zip(order, payload.get('rows') or []):
            rows.append((index, row))
        for key in ('zh', 'dateBases', 'publicationStatuses'):
            if key in payload:
                merged.setdefault(key, {}).update(payload[key])
        if payload.get('absSrc'):
            abs_raw = read(payload['absSrc'])
            abs_body = json.JSONDecoder().raw_decode(abs_raw.split('window.XINZHI_RADAR_ABS&&window.XINZHI_RADAR_ABS(', 1)[1])[0]
            abs_map.update(abs_body.get('abs') or {})
    archive = dict(src.get('meta') or {})
    archive.update(tables or {})
    archive['rows'] = [row for _, row in sorted(rows, key=lambda item: item[0])]
    archive.update(merged)
    if src.get('hadAbs'):
        archive['abs'] = abs_map
    return archive


def radar_text(public_dir):
    directory = Path(public_dir)
    src = _global(_read(directory, app_file(directory)), 'RADAR_SRC')
    if isinstance(src, str):
        return _read(directory, src)
    return js('RADAR_ARCHIVE', load_radar_archive(directory, src))
