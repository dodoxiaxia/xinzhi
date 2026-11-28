#!/usr/bin/env python3
"""Controlled Playwright race tests for deferred part arrival-order and retry recovery."""
import functools
import json
import os
import re
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ASSET_PART_RE = re.compile(r'^/assets/data-([a-z]+(?:-[0-9]+)?)\.[0-9a-f]{12}\.js$')
NON_FEEDS_PARTS = ['library', 'quicklooks', 'radar', 'pregenerated', 'readings', 'health', 'board']


def api_call_dependencies(url, method, part_state=None):
    """Return required loaded parts for a free cached GET, or None if the request is unexpected."""
    parsed = urlparse(url)
    if not (parsed.path.startswith('/api/ql') or parsed.path.startswith('/api/ai')):
        return ()
    if str(method).upper() != 'GET':
        return None
    query = parse_qs(parsed.query, keep_blank_values=True)
    if parsed.path == '/api/ai':
        task = query.get('task', [''])[0]
        if task == 'status' and set(query.keys()) == {'task'}:
            return ()
        if task in ('translate', 'study') and query.get('k', [''])[0]:
            return ('pregenerated',)
        return None
    if parsed.path == '/api/ql':
        if not query.get('k', [''])[0]:
            return None
        deps = ['quicklooks', 'pregenerated']
        if isinstance(part_state, dict):
            for name, status in sorted(part_state.items()):
                if name.startswith('quicklooks-') and status != 'idle':
                    deps.append(name)
        return tuple(deps)
    return None


def premature_ai_calls(calls):
    """Return descriptions for unexpected or dependency-unready /api/ql or /api/ai calls."""
    bad = []
    for call in calls:
        url = call['url']
        method = call['method']
        parsed = urlparse(url)
        if not (parsed.path.startswith('/api/ql') or parsed.path.startswith('/api/ai')):
            continue
        query = parse_qs(parsed.query, keep_blank_values=True)
        task = ','.join(query.get('task', [])) or '-'
        scenario = call.get('scenario') or 'unknown'
        part_state = call.get('deps')
        required = api_call_dependencies(url, method, part_state)
        if required is None:
            bad.append(f"[{scenario}] {method} {parsed.path} task={task} (unexpected)")
            continue
        if not required:
            continue
        state_map = part_state if isinstance(part_state, dict) else {}
        unready = [
            f"{dep}={state_map.get(dep, 'unknown')}"
            for dep in required
            if state_map.get(dep) != 'loaded'
        ]
        if unready:
            bad.append(
                f"[{scenario}] {method} {parsed.path} task={task} unready({', '.join(unready)})"
            )
    return bad


class ControlledHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, gate=None, **kwargs):
        self.gate = gate
        super().__init__(*args, **kwargs)

    def log_message(self, *args):
        pass

    def do_GET(self):
        clean_path = self.path.split('?', 1)[0]
        match = ASSET_PART_RE.match(clean_path)
        if match and self.gate is not None:
            part = match.group(1)
            self.gate['requests'].append(clean_path)
            if part in self.gate['fail']:
                self.send_error(500, 'Simulated deferred part error')
                return
            if part in self.gate['hold']:
                self.gate['event'].wait(timeout=15)
                if part in self.gate['fail']:
                    self.send_error(500, 'Simulated deferred part error')
                    return
            synthetic = (self.gate.get('synthetic_parts') or {}).get(part)
            if synthetic is not None:
                body = synthetic.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/javascript; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        super().do_GET()


def wait_for_data_ready(page, label, timeout=15000):
    try:
        page.wait_for_function('() => window.XINZHI_DATA_READY === true', timeout=timeout)
    except Exception as exc:
        state = page.evaluate('() => window.XINZHI_DATA_STATE || null')
        raise AssertionError(f'{label}: timed out waiting for XINZHI_DATA_READY; state={state}') from exc


def wait_for_parts_state(page, expected, label, timeout=15000):
    try:
        page.wait_for_function(
            '''(expected) => {
                const st = window.XINZHI_DATA_STATE || {};
                return Object.entries(expected).every(([name, val]) => st[name] === val);
            }''',
            arg=expected,
            timeout=timeout,
        )
    except Exception as exc:
        state = page.evaluate('() => window.XINZHI_DATA_STATE || null')
        raise AssertionError(f'{label}: timed out waiting for {expected}; state={state}') from exc


def wait_for_non_feeds_ready(page, expected_feeds_state, label, timeout=15000):
    expected = {name: 'loaded' for name in NON_FEEDS_PARTS}
    expected['feeds'] = expected_feeds_state
    wait_for_parts_state(page, expected, label, timeout=timeout)


def wait_drawer_settled(page, timeout=15000):
    page.wait_for_function(
        '''() => {
            const drawer = document.getElementById('readerDrawer');
            const body = document.getElementById('drawerBody');
            if (!drawer || !drawer.classList.contains('open') || !body) return false;
            return !/加载中/.test(body.innerText || '');
        }''',
        timeout=timeout,
    )


def parse_ris_au_counts(ris_text):
    """Return list of AU line counts per JOUR record in RIS text."""
    counts = []
    current = None
    for raw_line in ris_text.splitlines():
        line = raw_line.strip('\r')
        if not line:
            continue
        if line.startswith('TY  - '):
            assert current is None, f'Nested TY line in RIS: {line}'
            current = 0
        elif line.startswith('ER  -'):
            assert current is not None, 'ER line without TY'
            counts.append(current)
            current = None
        elif line.startswith('AU  - '):
            assert current is not None, 'AU line outside record'
            if line[6:].strip():
                current += 1
    assert current is None, 'Unterminated RIS record'
    return counts


def load_quicklook_index(pub_root):
    matches = sorted((pub_root / 'assets').glob('data-quicklooks.*.js'))
    if not matches:
        return {}
    text = matches[0].read_text(encoding='utf-8')
    prefix = 'window.XINZHI_PART&&window.XINZHI_PART("quicklooks",'
    assert text.startswith(prefix) and text.endswith(');')
    return json.loads(text[len(prefix):-2])


def pick_cjk_token(title_zh, excluded_blob):
    if '出现分化' in title_zh and '出现分化' not in excluded_blob:
        return '出现分化'
    for run in re.findall(r'[\u4e00-\u9fff]{4,}', title_zh):
        for start in range(0, len(run) - 3):
            tok = run[start:start + 4]
            if tok not in excluded_blob:
                return tok
    return None


def discover_targets(page, base, gate, pub_root, flush_audit=None):
    """Discover deterministic weekly, reading-mode, study, arrival-order, and shortlist targets."""
    ql_index = load_quicklook_index(pub_root)
    ql_meta_items = dict(ql_index.get('items') or {})
    gate['hold'] = set()
    gate['fail'] = set()
    gate['synthetic_parts'] = {}
    gate['event'].set()
    if flush_audit:
        flush_audit(page, 'discover:full')
    page.goto(base + '?mode=weekly', wait_until='domcontentloaded')
    wait_for_data_ready(page, 'discover full snapshot')
    full_info = page.evaluate('''() => {
        const boardIds = [...document.querySelectorAll('#weeklyAuto .weekly-auto-item[data-paper-id]')]
            .map(el => String(el.dataset.paperId));
        const items = (window.FEEDS && Array.isArray(window.FEEDS.items)) ? window.FEEDS.items : [];
        const fullQls = window.QUICKLOOKS || {};
        const byId = {};
        for (const p of items) {
            if (!p || !p.id) continue;
            const absSections = Array.isArray(p.abstractSections) ? p.abstractSections.filter(s => s && s.text && String(s.text).trim()) : [];
            const absText = absSections.map(s => String(s.text)).join(' ').trim()
                || String(p.summary || '').trim();
            const qKey = p.doi ? String(p.doi).toLowerCase() : (p.pmid ? 'pmid-' + p.pmid : '');
            const fullQl = qKey ? fullQls[qKey] : null;
            byId[String(p.id)] = {
                id: String(p.id),
                qlKey: qKey,
                doi: String(p.doi || ''),
                pmid: String(p.pmid || ''),
                hasTier1QlAbs: Boolean(fullQl && (fullQl.abstract || fullQl.hasAbstract)),
                title: String(p.title || ''),
                authors: Array.isArray(p.authors) ? p.authors.filter(Boolean) : [],
                basis: String(p.basis || ''),
                abstractSource: String(p.abstractSource || ''),
                abstractStatus: String(p.abstractStatus || ''),
                hasAbs: Boolean(absText),
                hasAbsSections: absSections.length > 0,
                absSnippet: absText.slice(0, 48),
                weeklyPick: Boolean(p.weeklyPick),
                hasDraft: Boolean(p.hasDraft),
                tier1Text: [
                    p.title, p.titleZh, p.draftData && p.draftData.title_zh,
                    p.cleanJournal, p.journal, p.publisher, p.doi, p.pmid, p.id,
                    p.draftData && p.draftData.summary, ...(p.tags || [])
                ].filter(Boolean).join(' ').toLowerCase(),
                fullText: [
                    p.title, p.titleZh, p.draftData && p.draftData.title_zh,
                    p.cleanJournal, p.journal, p.publisher, p.doi, p.pmid, p.id,
                    p.summary, ...(p.authors || []), ...(p.tags || []),
                    p.draftData && p.draftData.summary
                ].filter(Boolean).join(' ').toLowerCase(),
            };
        }
        return { boardIds, byId };
    }''')

    gate['hold'] = {'feeds'}
    gate['fail'] = set()
    gate['event'].clear()
    if flush_audit:
        flush_audit(page, 'discover:stripped')
    page.goto(base + '?mode=weekly', wait_until='domcontentloaded')
    wait_for_non_feeds_ready(page, 'loading', 'discover stripped tier1 fields')
    stripped_info = page.evaluate('''() => {
        const items = (window.FEEDS && Array.isArray(window.FEEDS.items)) ? window.FEEDS.items : [];
        const out = {};
        for (const p of items) {
            if (!p || !p.id) continue;
            const absText = (p.abstractSections || []).map(s => s && s.text || '').join(' ').trim()
                || String(p.summary || '').trim();
            out[String(p.id)] = {
                hasAuthors: Array.isArray(p.authors) && p.authors.length > 0,
                hasAbs: Boolean(absText),
            };
        }
        return out;
    }''')
    gate['hold'] = set()
    gate['event'].set()
    wait_for_data_ready(page, 'discover cleanup release')

    by_id = full_info['byId']
    board_ids = full_info['boardIds']
    board_tier1_blob = ' '.join(by_id[pid]['tier1Text'] for pid in board_ids if pid in by_id)
    board_full_blob = ' '.join(by_id[pid]['fullText'] for pid in board_ids if pid in by_id)

    # Fallback synthetic quicklooks overlay when running under --fixture (which ships empty QUICKLOOKS).
    if not ql_meta_items:
        synth_shard_src = 'assets/data-quicklooks-0.0123456789ab.js'
        synth_items_meta = {}
        synth_shard_items = {}
        bp = next((by_id[pid] for pid in board_ids if pid in by_id and by_id[pid]['qlKey']), None)
        if bp:
            synth_title = '合成测试中文标题出现分化示例'
            synth_items_meta[bp['qlKey']] = {'s': '0', 'title_zh': synth_title, 'one_line': '合成周榜速览', 'hasAbstract': True}
            synth_shard_items[bp['qlKey']] = {
                'title_zh': synth_title, 'one_line': '合成周榜速览', 'design': '队列研究',
                'limits': '示例局限', 'why_read': '示例要点',
                'findings': [{'text': '示例发现', 'quote': bp['absSnippet'] or 'Sample quote'}],
                'abstract': (bp['absSnippet'] or 'Sample abstract') + ' synthetic body.',
                'abstractSource': 'Europe PMC',
            }
        rp = next(
            (p for pid, p in by_id.items()
             if not p['weeklyPick'] and not p['hasDraft'] and not stripped_info.get(pid, {}).get('hasAbs')
             and p['hasAbs'] and not p['hasAbsSections'] and p['basis'].startswith('RSS') and p['qlKey']),
            None,
        )
        if rp:
            synth_items_meta[rp['qlKey']] = {'s': '0', 'title_zh': '合成RSS短讯测试', 'one_line': '合成RSS速览', 'hasAbstract': True}
            synth_shard_items[rp['qlKey']] = {
                'title_zh': '合成RSS短讯测试', 'one_line': '合成RSS速览', 'design': '系统综述',
                'limits': '示例局限', 'why_read': '示例要点',
                'findings': [{'text': '示例发现', 'quote': rp['absSnippet'] or 'Sample quote'}],
                'abstract': 'Synthetic full abstract from Europe PMC ' + ('x' * 300),
                'abstractSource': 'Europe PMC',
            }
        if synth_items_meta:
            ql_meta_items = synth_items_meta
            gate['synthetic_parts'] = {
                'quicklooks': 'window.XINZHI_PART("quicklooks",' + json.dumps({'shards': {'0': synth_shard_src}, 'items': synth_items_meta}, ensure_ascii=False) + ');',
                'quicklooks-0': 'window.XINZHI_PART("quicklooks-0",' + json.dumps({'items': synth_shard_items}, ensure_ascii=False) + ');',
            }

    weekly_target = None
    for pid in board_ids:
        full_p = by_id.get(pid)
        strip_p = stripped_info.get(pid)
        if not full_p or not strip_p or strip_p['hasAuthors'] or not full_p['authors']:
            continue
        for cand_author in full_p['authors']:
            token = cand_author.strip()
            if len(token) < 4:
                continue
            if token.lower() not in board_tier1_blob:
                expected_hits = 0
                for other_pid in board_ids:
                    op = by_id.get(other_pid)
                    if op and any(token.lower() in a.lower() for a in op['authors']):
                        expected_hits += 1
                if expected_hits >= 1:
                    weekly_target = {
                        'id': pid,
                        'query': token,
                        'expectedHits': expected_hits,
                        'boardTotal': len(board_ids),
                    }
                    break
        if weekly_target:
            break

    def has_ql_abs(full_p):
        if full_p.get('hasTier1QlAbs'):
            return True
        meta = ql_meta_items.get(full_p.get('qlKey') or '')
        return bool(meta and (meta.get('hasAbstract') or meta.get('abstract')))

    def ql_shard_of(full_p):
        meta = ql_meta_items.get(full_p.get('qlKey') or '')
        if not meta or meta.get('s') is None:
            return ''
        return str(meta['s'])

    reading_target = None
    for pid, full_p in by_id.items():
        strip_p = stripped_info.get(pid)
        if not strip_p or strip_p['hasAbs'] or not full_p['hasAbs'] or len(full_p['absSnippet']) < 20 or has_ql_abs(full_p):
            continue
        if full_p['weeklyPick']:
            reading_target = {'id': pid, 'absSnippet': full_p['absSnippet']}
            break
    if not reading_target:
        for pid, full_p in by_id.items():
            strip_p = stripped_info.get(pid)
            if strip_p and not strip_p['hasAbs'] and full_p['hasAbs'] and len(full_p['absSnippet']) >= 20 and not has_ql_abs(full_p):
                reading_target = {'id': pid, 'absSnippet': full_p['absSnippet']}
                break

    study_target = None
    study_order = ['rss-91ca8d4093d75b1d'] + [pid for pid in by_id if pid != 'rss-91ca8d4093d75b1d']
    for pid in study_order:
        full_p = by_id.get(pid)
        strip_p = stripped_info.get(pid)
        if not full_p or not strip_p:
            continue
        if (not full_p['weeklyPick'] and not full_p['hasDraft']
                and (full_p['doi'] or full_p['pmid'])
                and not strip_p['hasAbs'] and full_p['hasAbs'] and not has_ql_abs(full_p)):
            study_target = {'id': pid, 'absSnippet': full_p['absSnippet']}
            break

    rss_race_target = None
    rss_order = ['rss-89ce1e27a4f515d4'] + [pid for pid in by_id if pid != 'rss-89ce1e27a4f515d4']
    for pid in rss_order:
        full_p = by_id.get(pid)
        strip_p = stripped_info.get(pid)
        if not full_p or not strip_p:
            continue
        is_rss = full_p['abstractSource'] == 'RSS' or (not full_p['abstractSource'] and full_p['basis'].startswith('RSS'))
        if (not full_p['weeklyPick'] and not full_p['hasDraft'] and is_rss
                and not full_p['hasAbsSections'] and not strip_p['hasAbs'] and full_p['hasAbs']
                and has_ql_abs(full_p)):
            rss_race_target = {
                'id': pid,
                'kind': 'rss',
                'absSnippet': full_p['absSnippet'],
                'qlShard': ql_shard_of(full_p),
            }
            break

    crossref_race_target = None
    cr_order = ['crossref-4c71895fca0e48b8'] + [pid for pid in by_id if pid != 'crossref-4c71895fca0e48b8']
    for pid in cr_order:
        full_p = by_id.get(pid)
        strip_p = stripped_info.get(pid)
        if not full_p or not strip_p:
            continue
        is_cr = full_p['basis'].startswith('Crossref') or full_p['abstractStatus'] == 'structured'
        if (not full_p['weeklyPick'] and not full_p['hasDraft'] and is_cr
                and full_p['hasAbsSections'] and not strip_p['hasAbs'] and full_p['hasAbs']
                and has_ql_abs(full_p)):
            crossref_race_target = {
                'id': pid,
                'kind': 'crossref',
                'absSnippet': full_p['absSnippet'],
                'qlShard': ql_shard_of(full_p),
            }
            break

    weekly_zh_target = None
    zh_order = ['pmid-43104005'] + [pid for pid in board_ids if pid != 'pmid-43104005']
    for pid in zh_order:
        if pid not in board_ids:
            continue
        full_p = by_id.get(pid)
        if not full_p:
            continue
        meta = ql_meta_items.get(full_p.get('qlKey') or '')
        title_zh = (meta or {}).get('title_zh') or ''
        if not title_zh:
            continue
        tok = pick_cjk_token(title_zh, board_full_blob)
        if not tok:
            continue
        expected_hits = 0
        for other_pid in board_ids:
            op = by_id.get(other_pid)
            if not op:
                continue
            om = ql_meta_items.get(op.get('qlKey') or '')
            o_zh = (om or {}).get('title_zh') or ''
            if tok in o_zh or tok.lower() in op['fullText']:
                expected_hits += 1
        if expected_hits >= 1:
            weekly_zh_target = {
                'id': pid,
                'query': tok,
                'expectedHits': expected_hits,
                'boardTotal': len(board_ids),
            }
            break

    shortlist_target = None
    for pid, full_p in by_id.items():
        strip_p = stripped_info.get(pid)
        if not strip_p or strip_p['hasAuthors'] or not full_p['authors']:
            continue
        if shortlist_target is None or len(full_p['authors']) > len(shortlist_target['authors']):
            shortlist_target = {'id': pid, 'authors': full_p['authors']}

    assert weekly_target, 'Expected at least one weekly board paper with stripped author in feeds.patch'
    assert reading_target, 'Expected at least one tier-1 paper with stripped abstract in feeds.patch'
    assert study_target, 'Expected at least one non-weekly tier-1 paper with stripped abstract for studyBoxHtml'
    assert rss_race_target, 'Expected at least one RSS short-blurb paper with quicklook abstract'
    assert weekly_zh_target, 'Expected at least one weekly board paper searchable via quicklooks title_zh'
    assert shortlist_target, 'Expected at least one tier-1 paper with stripped authors in feeds.patch'
    return {
        'weekly': weekly_target,
        'reading': reading_target,
        'study': study_target,
        'rss_race': rss_race_target,
        'crossref_race': crossref_race_target,
        'weekly_zh': weekly_zh_target,
        'shortlist': shortlist_target,
    }


def main(public_dir=None):
    pub_root = Path(public_dir) if public_dir else (ROOT / 'public')
    assert (pub_root / 'index.html').is_file(), f'Missing built public/index.html at {pub_root}'

    out_dir = ROOT / '.local/deferred-feeds-race-qa'
    out_dir.mkdir(parents=True, exist_ok=True)

    gate = {'hold': set(), 'fail': set(), 'event': threading.Event(), 'requests': [], 'synthetic_parts': {}}
    gate['event'].set()
    handler = functools.partial(ControlledHandler, directory=str(pub_root), gate=gate)
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}/'

    checks = []
    api_calls = []
    route_api_calls = []
    post_calls = []
    errors = []
    current_scenario = ['init']
    post_checked = False

    def check(cond, label):
        assert cond, label
        checks.append(label)

    def flush_api_audit(page, next_scenario=None):
        entries = page.evaluate('''() => {
            if (!Array.isArray(window.__apiAudit)) return [];
            return window.__apiAudit.splice(0);
        }''')
        for entry in entries:
            entry['scenario'] = current_scenario[0]
            api_calls.append(entry)
        if next_scenario is not None:
            current_scenario[0] = next_scenario
        return entries

    def assert_zero_post():
        nonlocal post_checked
        check(len(post_calls) == 0, f'no paid POST calls: {post_calls}')
        post_checked = True

    def route_handler(route):
        url = route.request.url
        if '/api/' in url:
            route_api_calls.append({'scenario': current_scenario[0], 'url': url, 'method': route.request.method})
            if route.request.method == 'POST':
                post_calls.append({'scenario': current_scenario[0], 'url': url})
            if '/api/ql?' in url:
                return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': False})
            if '/api/ai?' in url:
                return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': False, 'pdfSignedLink': False})
            return route.fulfill(json={'ok': False, 'error': 'offline_test'})
        if 'ebi.ac.uk' in url or not url.startswith(base):
            return route.abort()
        return route.continue_()

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=os.environ.get('CHROMIUM_PATH') or '/usr/bin/chromium',
                args=['--no-sandbox'],
            )
            context = browser.new_context(viewport={'width': 1280, 'height': 900}, accept_downloads=True)
            context.add_init_script('''(() => {
                const origFetch = window.fetch;
                window.__apiAudit = [];
                window.fetch = function(input, init) {
                    const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
                    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                    if (rawUrl.includes('/api/')) {
                        let absUrl = rawUrl;
                        try { absUrl = new URL(rawUrl, location.href).href; } catch (e) {}
                        window.__apiAudit.push({
                            url: absUrl,
                            method,
                            deps: { ...(window.XINZHI_DATA_STATE || {}) },
                            dataReady: Boolean(window.XINZHI_DATA_READY),
                        });
                    }
                    return origFetch.apply(this, arguments);
                };
            })();''')
            context.route('**/*', route_handler)
            page = context.new_page()
            page.set_default_timeout(15000)
            page.on('pageerror', lambda err: errors.append(str(err)))

            targets = discover_targets(page, base, gate, pub_root, flush_audit=flush_api_audit)
            weekly_target = targets['weekly']
            reading_target = targets['reading']
            study_target = targets['study']
            rss_race_target = targets['rss_race']
            crossref_race_target = targets['crossref_race']
            weekly_zh_target = targets['weekly_zh']
            shortlist_target = targets['shortlist']

            expected_au = len(shortlist_target['authors'])
            check(expected_au > 0, f'discovered shortlist target with {expected_au} authors')

            # ---- Scenario A: feeds arrives last ----
            # A.1 Weekly board author search while feeds is held, then released
            gate['hold'] = {'feeds'}
            gate['fail'] = set()
            gate['event'].clear()
            flush_api_audit(page, 'A.1 weekly pending')
            page.goto(base + '?mode=weekly', wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'loading', 'scenario A weekly')
            if not page.locator('#searchPanel').is_visible():
                page.locator('#searchToggleBtn').click()
            page.locator('#globalSearch').fill(weekly_target['query'])
            expect(page.locator('#weeklyAuto .special-search-status')).to_contain_text(weekly_target['query'])
            expect(page.locator('#weeklyAuto .weekly-total')).to_contain_text('加载中')
            expect(page.locator('#weeklyAuto')).not_to_contain_text('当前榜内没有匹配文献')
            check(page.locator('#weeklyAuto .weekly-auto-item').count() == 0, 'A.1 weekly search shows 0 items before feeds without locking empty state')

            flush_api_audit(page, 'A.1 weekly release')
            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'scenario A weekly release')
            expect(page.locator('#weeklyAuto .weekly-auto-item')).to_have_count(weekly_target['expectedHits'])
            expect(page.locator(f'#weeklyAuto .weekly-auto-item[data-paper-id="{weekly_target["id"]}"]')).to_be_visible()
            expect(page.locator('#weeklyAuto .weekly-total')).to_contain_text(f'匹配 {weekly_target["expectedHits"]} / {weekly_target["boardTotal"]}')
            expect(page.locator('#weeklyAuto .special-search-status')).to_contain_text(f'匹配 {weekly_target["expectedHits"]}/{weekly_target["boardTotal"]}')
            expect(page.locator('#weeklyPaneBoardCount')).to_have_text(str(weekly_target['expectedHits']))
            check(True, 'A.1 weekly author search recomputes hits and counts when feeds arrives')

            # A.2 Reading mode abstract & studyBoxHtml while feeds is held, then released
            gate['hold'] = {'feeds'}
            gate['fail'] = set()
            gate['event'].clear()
            flush_api_audit(page, 'A.2 reading pending')
            page.goto(base + '?mode=weekly&paper=' + quote(reading_target['id']), wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'loading', 'scenario A reading mode')
            expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()
            abs_region = page.locator('#readerDrawer [data-drawer-region="abstract"]')
            expect(abs_region).to_contain_text('加载中')
            expect(page.locator('#readerDrawer')).not_to_contain_text('暂无摘要')
            check(True, 'A.2 reading mode shows 加载中 and avoids 暂无摘要 while feeds is pending')

            flush_api_audit(page, 'A.2 reading release')
            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'scenario A reading mode release')
            expect(abs_region).to_contain_text(reading_target['absSnippet'])
            expect(page.locator('#readerDrawer')).not_to_contain_text('暂无摘要')
            check(True, 'A.2 reading mode restores full abstract when feeds arrives')

            # A.2b Blocker 2: studyBoxHtml pending when pregenerated loaded and feeds held
            gate['hold'] = {'feeds'}
            gate['fail'] = set()
            gate['event'].clear()
            flush_api_audit(page, 'A.2b study pending')
            page.goto(base + '?mode=candidates&paper=' + quote(study_target['id']), wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'loading', 'scenario A.2b study pending')
            expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()
            study_region = page.locator('#readerDrawer [data-drawer-region="study"]')
            expect(study_region).to_contain_text('加载中')
            expect(study_region).not_to_contain_text('暂无公开摘要')
            check(True, 'A.2b studyBoxHtml shows 加载中 and avoids 暂无公开摘要 while feeds is pending')

            pending_a2b = flush_api_audit(page, 'A.2b study release')
            assert_zero_post()
            bad_a2b = premature_ai_calls(pending_a2b)
            check(len(bad_a2b) == 0, f'A.2b pending phase has no premature AI calls: {bad_a2b}')
            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'scenario A.2b study release')
            expect(page.locator('#readerDrawer [data-drawer-region="abstract"]')).to_contain_text(study_target['absSnippet'])
            expect(study_region).not_to_contain_text('加载中')
            expect(study_region).not_to_contain_text('暂无公开摘要')
            check(True, 'A.2b studyBoxHtml updates cleanly once feeds delivers abstract')

            # A.3 Shortlist RIS export disabled while feeds is held, then enabled with full AU lines
            gate['hold'] = {'feeds'}
            gate['fail'] = set()
            gate['event'].clear()
            page.evaluate(
                'id => localStorage.setItem("xinzhi_huddle_ids", JSON.stringify([id]))',
                shortlist_target['id'],
            )
            flush_api_audit(page, 'A.3 shortlist pending')
            page.goto(base + '?mode=curated', wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'loading', 'scenario A shortlist')
            page.locator('#openHuddleBtn').click()
            expect(page.locator('#huddleModalBackdrop.open')).to_be_visible()
            expect(page.locator('#huddleModalBody')).to_contain_text('正在加载作者信息')
            citation_panel = page.locator('#huddleModalBody [data-citation-export]')
            citation_panel.locator('summary').click()
            expect(citation_panel.locator('[data-citation-ris]')).to_be_disabled()
            expect(citation_panel.locator('[data-citation-copy]')).to_be_disabled()
            expect(citation_panel.locator('[role="status"]')).to_contain_text('正在加载作者信息')
            check(True, 'A.3 shortlist disables export/copy and shows author loading status while feeds is pending')

            flush_api_audit(page, 'A.3 shortlist release')
            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'scenario A shortlist release')
            expect(page.locator('#huddleModalBody')).not_to_contain_text('正在加载作者信息')
            expect(citation_panel.locator('[data-citation-ris]')).to_be_enabled()
            expect(citation_panel.locator('[data-citation-copy]')).to_be_enabled()
            with page.expect_download() as dl_info:
                citation_panel.locator('[data-citation-ris]').click()
            ris_path = out_dir / 'scenario-a.ris'
            dl_info.value.save_as(str(ris_path))
            ris_au = parse_ris_au_counts(ris_path.read_text(encoding='utf-8'))
            check(ris_au == [expected_au], f'A.3 RIS AU lines match full authors ({ris_au} == [{expected_au}])')

            # ---- Scenario B: feeds fails with 500, then recovers via reload ----
            # B.1 Weekly board author search fails -> click reload -> recovers
            gate['hold'] = set()
            gate['fail'] = {'feeds'}
            gate['event'].set()
            flush_api_audit(page, 'B.1 weekly fail')
            page.goto(base + '?mode=weekly&q=' + quote(weekly_target['query']), wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'error', 'scenario B weekly fail')
            expect(page.locator('#weeklyAuto .weekly-auto-item')).to_have_count(0)
            weekly_retry = page.locator('#weeklyAuto [data-action="retry-part"][data-part*="feeds"]')
            expect(weekly_retry).to_be_visible()
            check(True, 'B.1 weekly author search displays retry button on feeds 500 error')

            flush_api_audit(page, 'B.1 weekly reload')
            gate['fail'] = set()
            weekly_retry.click()
            wait_for_data_ready(page, 'scenario B weekly retry')
            expect(page.locator('#weeklyAuto .weekly-auto-item')).to_have_count(weekly_target['expectedHits'])
            expect(page.locator(f'#weeklyAuto .weekly-auto-item[data-paper-id="{weekly_target["id"]}"]')).to_be_visible()
            expect(page.locator('#weeklyAuto .weekly-total')).to_contain_text(f'匹配 {weekly_target["expectedHits"]} / {weekly_target["boardTotal"]}')
            expect(page.locator('#weeklyPaneBoardCount')).to_have_text(str(weekly_target['expectedHits']))
            check(True, 'B.1 weekly author search recovers hits and counts after retry')

            # B.2 Reading mode abstract fails -> click reload -> recovers
            gate['hold'] = set()
            gate['fail'] = {'feeds'}
            gate['event'].set()
            flush_api_audit(page, 'B.2 reading fail')
            page.goto(base + '?mode=weekly&paper=' + quote(reading_target['id']), wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'error', 'scenario B reading fail')
            expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()
            expect(page.locator('#readerDrawer')).not_to_contain_text('暂无摘要')
            abs_region = page.locator('#readerDrawer [data-drawer-region="abstract"]')
            reading_retry = abs_region.locator('[data-action="retry-part"][data-part*="feeds"]')
            expect(reading_retry).to_be_visible()
            check(True, 'B.2 reading mode displays retry button and avoids 暂无摘要 on feeds 500 error')

            flush_api_audit(page, 'B.2 reading reload')
            gate['fail'] = set()
            reading_retry.click()
            wait_for_data_ready(page, 'scenario B reading retry')
            expect(abs_region).to_contain_text(reading_target['absSnippet'])
            expect(abs_region.locator('[data-action="retry-part"]')).to_have_count(0)
            check(True, 'B.2 reading mode restores full abstract after retry')

            # B.2b Blocker 2: studyBoxHtml shows reload button on feeds 500 error, then recovers
            gate['hold'] = set()
            gate['fail'] = {'feeds'}
            gate['event'].set()
            flush_api_audit(page, 'B.2b study fail')
            page.goto(base + '?mode=candidates&paper=' + quote(study_target['id']), wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'error', 'scenario B.2b study fail')
            expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()
            study_region = page.locator('#readerDrawer [data-drawer-region="study"]')
            expect(study_region).not_to_contain_text('暂无公开摘要')
            study_retry = study_region.locator('[data-action="retry-part"][data-part*="feeds"]')
            expect(study_retry).to_be_visible()
            check(True, 'B.2b studyBoxHtml exposes retry button including feeds on feeds 500 error')

            error_b2b = flush_api_audit(page, 'B.2b study reload')
            assert_zero_post()
            bad_b2b = premature_ai_calls(error_b2b)
            check(len(bad_b2b) == 0, f'B.2b error phase has no premature AI calls: {bad_b2b}')
            gate['fail'] = set()
            study_retry.click()
            wait_for_data_ready(page, 'scenario B.2b study retry')
            expect(study_region.locator('[data-action="retry-part"]')).to_have_count(0)
            expect(study_region).not_to_contain_text('暂无公开摘要')
            check(True, 'B.2b studyBoxHtml recovers after clicking study retry button')

            # B.3 Shortlist RIS export fails -> blocks authorless RIS -> click reload -> recovers
            gate['hold'] = set()
            gate['fail'] = {'feeds'}
            gate['event'].set()
            flush_api_audit(page, 'B.3 shortlist fail')
            page.goto(base + '?mode=curated', wait_until='domcontentloaded')
            wait_for_non_feeds_ready(page, 'error', 'scenario B shortlist fail')
            page.locator('#openHuddleBtn').click()
            expect(page.locator('#huddleModalBackdrop.open')).to_be_visible()
            citation_panel = page.locator('#huddleModalBody [data-citation-export]')
            citation_panel.locator('summary').click()
            expect(citation_panel.locator('[data-citation-ris]')).to_be_disabled()
            expect(citation_panel.locator('[data-citation-copy]')).to_be_disabled()
            citation_retry = citation_panel.locator('[data-action="retry-part"][data-part="feeds"]')
            expect(citation_retry).to_be_visible()
            check(True, 'B.3 shortlist disables export/copy and exposes retry on feeds 500 error')

            flush_api_audit(page, 'B.3 shortlist reload')
            gate['fail'] = set()
            citation_retry.click()
            wait_for_data_ready(page, 'scenario B shortlist retry')
            expect(citation_panel.locator('[data-citation-ris]')).to_be_enabled()
            expect(citation_panel.locator('[data-citation-copy]')).to_be_enabled()
            with page.expect_download() as dl_info:
                citation_panel.locator('[data-citation-ris]').click()
            ris_path_b = out_dir / 'scenario-b.ris'
            dl_info.value.save_as(str(ris_path_b))
            ris_au_b = parse_ris_au_counts(ris_path_b.read_text(encoding='utf-8'))
            check(ris_au_b == [expected_au], f'B.3 RIS AU lines match full authors after recovery: {ris_au_b} == [{expected_au}]')

            # ---- Scenario C: Blocker 1 — arrival order independence (quicklooks-before-feeds vs feeds-before-quicklooks) ----
            race_targets = [t for t in (rss_race_target, crossref_race_target) if t]
            for rt in race_targets:
                shard_part = f'quicklooks-{rt["qlShard"]}' if rt.get('qlShard') else ''

                def capture_drawer_snapshot():
                    return page.evaluate('''() => {
                        const absRegion = document.querySelector('#readerDrawer [data-drawer-region="abstract"]');
                        const noteEl = absRegion?.querySelector('.abstract-reader > .reading-content-note');
                        const drawerBody = document.getElementById('drawerBody');
                        return {
                            noteText: noteEl && !noteEl.hidden ? noteEl.textContent.trim() : '',
                            absHtml: absRegion ? absRegion.innerHTML : '',
                            bodyText: drawerBody ? drawerBody.innerText : '',
                        };
                    }''')

                # Order 1: quicklooks (+ shard) arrives while feeds is held, then feeds arrives
                gate['hold'] = {'feeds'}
                gate['fail'] = set()
                gate['event'].clear()
                flush_api_audit(page, f'C.{rt["kind"]} ql-first pending')
                page.goto(base + '?mode=candidates&paper=' + quote(rt['id']), wait_until='domcontentloaded')
                expected_ql_first = {name: 'loaded' for name in NON_FEEDS_PARTS}
                expected_ql_first['feeds'] = 'loading'
                if shard_part:
                    expected_ql_first[shard_part] = 'loaded'
                wait_for_parts_state(page, expected_ql_first, f'scenario C {rt["kind"]} ql-first')
                expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()

                flush_api_audit(page, f'C.{rt["kind"]} ql-first release')
                gate['hold'] = set()
                gate['event'].set()
                wait_for_data_ready(page, f'scenario C {rt["kind"]} ql-first release')
                wait_drawer_settled(page)
                snap_ql_first = capture_drawer_snapshot()

                # Order 2: feeds arrives while quicklooks (+ shard) is held, then quicklooks arrives
                held_ql = {'quicklooks', shard_part} if shard_part else {'quicklooks'}
                gate['hold'] = held_ql
                gate['fail'] = set()
                gate['event'].clear()
                flush_api_audit(page, f'C.{rt["kind"]} feeds-first pending')
                page.goto(base + '?mode=candidates&paper=' + quote(rt['id']), wait_until='domcontentloaded')
                wait_for_parts_state(
                    page,
                    {'feeds': 'loaded', 'pregenerated': 'loaded', 'quicklooks': 'loading'},
                    f'scenario C {rt["kind"]} feeds-first',
                )
                expect(page.locator('#readerDrawer.reading-mode.open')).to_be_visible()
                pending_c_feeds_first = flush_api_audit(page, f'C.{rt["kind"]} feeds-first release')
                assert_zero_post()
                bad_c_pending = premature_ai_calls(pending_c_feeds_first)
                check(len(bad_c_pending) == 0, f'C.{rt["kind"]} feeds-first pending has no premature AI calls: {bad_c_pending}')

                gate['hold'] = set()
                gate['event'].set()
                wait_for_data_ready(page, f'scenario C {rt["kind"]} feeds-first release')
                if shard_part:
                    wait_for_parts_state(page, {shard_part: 'loaded'}, f'scenario C {rt["kind"]} shard release')
                wait_drawer_settled(page)
                snap_feeds_first = capture_drawer_snapshot()

                check(
                    snap_ql_first['noteText'] == snap_feeds_first['noteText'],
                    f'C.{rt["kind"]} reading-mode note identical across arrival orders ({snap_ql_first["noteText"]!r})',
                )
                check(
                    snap_ql_first['absHtml'] == snap_feeds_first['absHtml'],
                    f'C.{rt["kind"]} abstract region HTML identical across arrival orders',
                )
                check(
                    '摘要来自 Europe PMC / PubMed' not in snap_ql_first['bodyText']
                    and '摘要来自 Europe PMC / PubMed' not in snap_feeds_first['bodyText'],
                    f'C.{rt["kind"]} avoids false Europe PMC / PubMed attribution in both orders',
                )
                if rt['kind'] == 'rss':
                    check(
                        snap_ql_first['noteText'] == 'RSS 短讯，非完整公开摘要',
                        f'C.rss preserves RSS short-blurb reading note ({snap_ql_first["noteText"]!r})',
                    )

            # ---- Scenario D: Blocker 3 — weekly board Chinese title search via quicklooks index (no body shards) ----
            # D.1 Hold quicklooks index -> loading indicator, no premature empty state, 0 body shards -> release -> hit
            gate['requests'].clear()
            gate['hold'] = {'quicklooks'}
            gate['fail'] = set()
            gate['event'].clear()
            flush_api_audit(page, 'D.1 weekly zh pending')
            page.goto(base + '?mode=weekly', wait_until='domcontentloaded')
            wait_for_parts_state(page, {'feeds': 'loaded', 'quicklooks': 'loading'}, 'scenario D.1 weekly zh hold')
            if not page.locator('#searchPanel').is_visible():
                page.locator('#searchToggleBtn').click()
            page.locator('#globalSearch').fill(weekly_zh_target['query'])
            expect(page.locator('#weeklyAuto .weekly-total')).to_contain_text('加载中')
            expect(page.locator('#weeklyAuto')).not_to_contain_text('当前榜内没有匹配文献')
            check(page.locator('#weeklyAuto .weekly-auto-item').count() == 0, 'D.1 weekly Chinese search shows 0 items before quicklooks index arrives')
            shard_reqs_pending = [r for r in gate['requests'] if re.search(r'data-quicklooks-\d+', r)]
            check(len(shard_reqs_pending) == 0, f'D.1 weekly Chinese search loads 0 body shards while pending ({shard_reqs_pending})')
            pending_d1 = flush_api_audit(page, 'D.1 weekly zh release')
            assert_zero_post()
            bad_d1 = premature_ai_calls(pending_d1)
            check(len(bad_d1) == 0, f'D.1 pending phase has no premature AI calls: {bad_d1}')

            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'scenario D.1 weekly zh release')
            expect(page.locator('#weeklyAuto .weekly-auto-item')).to_have_count(weekly_zh_target['expectedHits'])
            expect(page.locator(f'#weeklyAuto .weekly-auto-item[data-paper-id="{weekly_zh_target["id"]}"]')).to_be_visible()
            expect(page.locator('#weeklyAuto .weekly-total')).to_contain_text(f'匹配 {weekly_zh_target["expectedHits"]} / {weekly_zh_target["boardTotal"]}')
            expect(page.locator('#weeklyAuto')).not_to_contain_text('当前榜内没有匹配文献')
            shard_reqs_after = [r for r in gate['requests'] if re.search(r'data-quicklooks-\d+', r)]
            check(len(shard_reqs_after) == 0, f'D.1 weekly Chinese search loads 0 body shards after index merge ({shard_reqs_after})')

            # D.2 Fail quicklooks index -> reload button including quicklooks -> click reload -> hit without body shards
            gate['requests'].clear()
            gate['hold'] = set()
            gate['fail'] = {'quicklooks'}
            gate['event'].set()
            flush_api_audit(page, 'D.2 weekly zh fail')
            page.goto(base + '?mode=weekly&q=' + quote(weekly_zh_target['query']), wait_until='domcontentloaded')
            wait_for_parts_state(page, {'feeds': 'loaded', 'quicklooks': 'error'}, 'scenario D.2 weekly zh fail')
            expect(page.locator('#weeklyAuto')).not_to_contain_text('当前榜内没有匹配文献')
            ql_retry = page.locator('#weeklyAuto [data-action="retry-part"][data-part*="quicklooks"]')
            expect(ql_retry).to_be_visible()
            check(True, 'D.2 weekly Chinese search displays quicklooks retry button on error')
            error_d2 = flush_api_audit(page, 'D.2 weekly zh reload')
            assert_zero_post()
            bad_d2 = premature_ai_calls(error_d2)
            check(len(bad_d2) == 0, f'D.2 error phase has no premature AI calls: {bad_d2}')

            gate['fail'] = set()
            ql_retry.click()
            wait_for_data_ready(page, 'scenario D.2 weekly zh retry')
            expect(page.locator('#weeklyAuto .weekly-auto-item')).to_have_count(weekly_zh_target['expectedHits'])
            expect(page.locator(f'#weeklyAuto .weekly-auto-item[data-paper-id="{weekly_zh_target["id"]}"]')).to_be_visible()
            shard_reqs_after_reload = [r for r in gate['requests'] if re.search(r'data-quicklooks-\d+', r)]
            check(len(shard_reqs_after_reload) == 0, f'D.2 weekly Chinese search loads 0 body shards after the reload click ({shard_reqs_after_reload})')

            flush_api_audit(page)
            assert_zero_post()
            check(
                len(api_calls) == len(route_api_calls),
                f'API audit captured every /api/ request ({len(api_calls)} == {len(route_api_calls)})',
            )
            bad_ai = premature_ai_calls(api_calls)
            check(len(bad_ai) == 0, f'no premature AI calls: {bad_ai}')
            check(len(errors) == 0, f'no page JS errors: {errors}')
            browser.close()
    finally:
        gate['fail'] = set()
        gate['hold'] = set()
        gate['synthetic_parts'] = {}
        gate['event'].set()
        server.shutdown()
        (out_dir / 'results.json').write_text(
            json.dumps(
                {
                    'assertions': len(checks),
                    'checks': checks,
                    'post_calls': post_calls,
                    'api_calls': api_calls,
                    'page_errors': errors,
                },
                ensure_ascii=False,
                indent=2,
            ) + '\n',
            encoding='utf-8',
        )
        if not post_checked and post_calls:
            raise AssertionError(f'no paid POST calls: {post_calls}')

    print(f'{len(checks)} deferred feeds race UI assertions passed; offline fixtures only.')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else None)
