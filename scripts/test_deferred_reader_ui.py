#!/usr/bin/env python3
"""Offline Playwright checks for deferred part loading, badges, sources mode, and early-open reader."""
import argparse
import functools
import json
import os
import re
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ASSET_PART_RE = re.compile(r'^/assets/data-([a-z]+(?:-[0-9]+)?)\.[0-9a-f]{12}\.js$')


def premature_ai_calls(calls):
    """Return sanitized descriptions for disallowed /api/ql or /api/ai calls."""
    bad = []
    for call in calls:
        parsed = urlparse(call['url'])
        if not (parsed.path.startswith('/api/ql') or parsed.path.startswith('/api/ai')):
            continue
        query = parse_qs(parsed.query, keep_blank_values=True)
        # Normal page boot checks AI availability with GET /api/ai?task=status.
        if call['method'] == 'GET' and parsed.path == '/api/ai' and query == {'task': ['status']}:
            continue
        task = ','.join(query.get('task', [])) or '-'
        bad.append(f"{call['method']} {parsed.path} task={task}")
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
            if part in self.gate['fail']:
                self.send_error(500, 'Simulated deferred part error')
                return
            if part in self.gate['hold']:
                self.gate['event'].wait(timeout=15)
                if part in self.gate['fail']:
                    self.send_error(500, 'Simulated deferred part error')
                    return
        super().do_GET()


def reader_retry_diagnostics(page):
    """Collect safe PART_STATE and #readerDrawer retry button diagnostics without secrets."""
    return page.evaluate('''() => {
        const drawer = document.getElementById('readerDrawer');
        const body = document.getElementById('drawerBody');
        const buttons = [...document.querySelectorAll('#readerDrawer [data-action="retry-part"]')].map(btn => {
            const rect = btn.getBoundingClientRect();
            const region = btn.closest('[data-drawer-region]')?.dataset.drawerRegion || '';
            return {
                dataPart: btn.getAttribute('data-part') || '',
                region,
                text: (btn.textContent || '').trim(),
                visible: rect.width > 0 && rect.height > 0 && getComputedStyle(btn).visibility !== 'hidden',
            };
        });
        return {
            dataReady: window.XINZHI_DATA_READY,
            partState: window.XINZHI_DATA_STATE ? { ...window.XINZHI_DATA_STATE } : null,
            drawerOpen: Boolean(drawer && drawer.classList.contains('open')),
            paperId: body?.dataset.paperId || '',
            retryButtons: buttons,
        };
    }''')


def wait_for_parts_settled(page, parts, label, timeout=10000):
    """Wait for the specified deferred part names to settle and verify they loaded."""
    try:
        page.wait_for_function(
            '''(targetParts) => {
                const st = window.XINZHI_DATA_STATE || {};
                return targetParts.every(name => st[name] === 'loaded' || st[name] === 'error');
            }''',
            arg=parts,
            timeout=timeout,
        )
    except Exception as exc:
        diag = reader_retry_diagnostics(page)
        raise AssertionError(
            f'{label}: timed out waiting for parts {parts} to settle; '
            f'diagnostics={json.dumps(diag, ensure_ascii=False)}'
        ) from exc
    diag = reader_retry_diagnostics(page)
    part_state = diag.get('partState') or {}
    not_loaded = [p for p in parts if part_state.get(p) != 'loaded']
    if not_loaded:
        raise AssertionError(
            f'{label}: retried parts {parts} settled without loading ({not_loaded}); '
            f'diagnostics={json.dumps(diag, ensure_ascii=False)}'
        )


def wait_for_data_ready(page, label, timeout=10000):
    """Wait for all deferred parts to load, reporting safe PART_STATE diagnostics on timeout."""
    try:
        page.wait_for_function('() => window.XINZHI_DATA_READY === true', timeout=timeout)
    except Exception as exc:
        diag = reader_retry_diagnostics(page)
        raise AssertionError(
            f'{label}: timed out waiting for window.XINZHI_DATA_READY === true; '
            f'diagnostics={json.dumps(diag, ensure_ascii=False)}'
        ) from exc


def wait_drawer_settled(page):
    page.wait_for_load_state('networkidle')
    page.wait_for_function(
        '() => !/加载中|正在读取|正在检查|正在从 Europe PMC/.test(document.querySelector("#drawerBody")?.innerText || "")'
    )


def snapshot_drawer(page):
    return page.evaluate('''() => {
        const pick = sel => document.querySelector(sel)?.innerText?.trim() || '';
        return {
            title: pick('#drawerBody .drawer-title-en'),
            quicklook: pick('#drawerBody [data-drawer-region="ai"]'),
            abstract: pick('#drawerBody [data-drawer-region="abstract"]'),
            study: pick('#drawerBody [data-drawer-region="study"]'),
        };
    }''')


def load_quicklook_index():
    idx_files = sorted((ROOT / 'public' / 'assets').glob('data-quicklooks.*.js'))
    if not idx_files:
        return {'shards': {}, 'items': {}}
    text = idx_files[0].read_text(encoding='utf-8')
    _, body = text.split('window.XINZHI_PART("quicklooks",', 1)
    payload, _ = json.JSONDecoder().raw_decode(body)
    return payload


def run_quicklooks_shard_tests(page, base, gate, check):
    """Verify 0-shard first screen, single-shard on-demand load, concurrent dedup, and retry."""
    ql_shard_requests = []

    def track_ql_shard(req):
        if re.search(r'/assets/data-quicklooks-\d+\.[0-9a-f]{12}\.js$', urlparse(req.url).path):
            ql_shard_requests.append(req.url)

    page.set_viewport_size({'width': 1280, 'height': 600})
    page.on('request', track_ql_shard)
    try:
        gate['hold'] = set()
        gate['fail'] = set()
        gate['event'].set()
        page.goto(base + '?mode=candidates', wait_until='networkidle')
        wait_for_data_ready(page, 'quicklooks shard list check')
        check(len(ql_shard_requests) == 0, f'candidates list view loads 0 quicklook shards eagerly ({ql_shard_requests})')

        ql_index = load_quicklook_index()
        shards_map = ql_index.get('shards') or {}
        items_meta = ql_index.get('items') or {}
        check(bool(shards_map), 'built public assets include quicklooks shards')

        selection = page.evaluate(
            '''(metaItems) => {
                const feedsById = new Map((window.FEEDS?.items || []).map(p => [String(p.id), p]));
                const fullQls = window.QUICKLOOKS || {};
                const byShard = new Map();
                const seenIds = new Set();
                for (const btn of document.querySelectorAll('#articlesStream .article-card [data-action="open-drawer"]')) {
                    const pid = String(btn.dataset.paperId || '');
                    if (!pid || seenIds.has(pid)) continue;
                    seenIds.add(pid);
                    const p = feedsById.get(pid);
                    if (!p || p.weeklyPick || p.hasDraft) continue;
                    const key = p.doi ? String(p.doi).toLowerCase() : (p.pmid ? 'pmid-' + p.pmid : '');
                    if (!key) continue;
                    const existing = fullQls[key];
                    if (existing && (existing.abstract || (existing.findings && existing.findings.length))) continue;
                    const meta = metaItems[key];
                    if (!meta || meta.s == null) continue;
                    const shardId = String(meta.s);
                    if (!byShard.has(shardId)) byShard.set(shardId, []);
                    byShard.get(shardId).push(pid);
                }
                const candidates = [...byShard.entries()]
                    .map(([shardId, pids]) => [shardId, pids.slice().sort()])
                    .filter(([, pids]) => pids.length >= 2)
                    .sort((a, b) => a[0].localeCompare(b[0]));
                if (!candidates.length) return null;
                return { shardId: candidates[0][0], paperIds: candidates[0][1].slice(0, 2) };
            }''',
            items_meta,
        )
        check(bool(selection and len(selection.get('paperIds') or []) == 2), f'found deterministic 2-paper shard pair ({selection})')
        target_shard_id = selection['shardId']
        target_shard = f'quicklooks-{target_shard_id}'
        target_shard_rel = shards_map[target_shard_id]
        target_shard_url = base + target_shard_rel
        paper_id_1, paper_id_2 = selection['paperIds']

        # Hold the target shard so two consecutive opens overlap while the shard is in-flight.
        gate['hold'] = {target_shard}
        gate['fail'] = set()
        gate['event'].clear()
        btn_1 = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{paper_id_1}"]').first
        btn_1.scroll_into_view_if_needed()
        expect(btn_1).to_be_visible()
        btn_1.click()
        expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
        page.wait_for_function('(s) => window.XINZHI_DATA_STATE?.[s] === "loading"', arg=target_shard)

        page.locator('#drawerCloseBtn').click()
        expect(page.locator('#readerDrawer')).not_to_have_class(re.compile(r'\bopen\b'))
        btn_2 = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{paper_id_2}"]').first
        btn_2.scroll_into_view_if_needed()
        expect(btn_2).to_be_visible()
        btn_2.click()
        expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))

        gate['hold'] = set()
        gate['event'].set()
        wait_for_parts_settled(page, [target_shard], 'concurrent quicklook shard open')
        wait_drawer_settled(page)
        expect(page.locator('#drawerBody .drawer-section.quicklook .ql-findings')).to_be_visible()
        check(
            len(ql_shard_requests) == 1 and ql_shard_requests.count(target_shard_url) == 1,
            f'concurrent opens on {target_shard} emit exactly 1 raw shard request ({ql_shard_requests})',
        )

        # Re-opening the first paper after load emits no additional request.
        page.locator('#drawerCloseBtn').click()
        expect(page.locator('#readerDrawer')).not_to_have_class(re.compile(r'\bopen\b'))
        btn_1.scroll_into_view_if_needed()
        btn_1.click()
        expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
        wait_drawer_settled(page)
        expect(page.locator('#drawerBody .drawer-section.quicklook .ql-findings')).to_be_visible()
        check(
            len(ql_shard_requests) == 1 and ql_shard_requests.count(target_shard_url) == 1,
            f're-opening paper on loaded {target_shard} emits no extra shard request ({ql_shard_requests})',
        )
        ql_baseline = snapshot_drawer(page)

        # Shard failure and retry: 1 failed request + 1 retry request = 2 raw requests total; subsequent open emits 0 more.
        ql_shard_requests.clear()
        gate['fail'] = {target_shard}
        page.goto(base + '?mode=candidates', wait_until='networkidle')
        wait_for_data_ready(page, 'quicklook shard fail setup')
        check(len(ql_shard_requests) == 0, 'candidates list still loads 0 shards before drawer open')
        fail_btn_1 = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{paper_id_1}"]').first
        fail_btn_1.scroll_into_view_if_needed()
        fail_btn_1.click()
        expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
        page.wait_for_function('(s) => window.XINZHI_DATA_STATE?.[s] === "error"', arg=target_shard)
        check(
            len(ql_shard_requests) == 1 and ql_shard_requests.count(target_shard_url) == 1,
            f'failed shard open emits 1 raw request ({ql_shard_requests})',
        )
        shard_retry_btn = page.locator(f'#readerDrawer [data-action="retry-part"][data-part*="{target_shard}"]').first
        expect(shard_retry_btn).to_be_visible()
        shard_retry_btn.scroll_into_view_if_needed()
        ql_err_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
        check(ql_err_scroll > 0, f'quicklook shard retry scrolled into view ({ql_err_scroll} > 0)')
        gate['fail'] = set()
        shard_retry_btn.click()
        wait_for_parts_settled(page, [target_shard], 'quicklook shard retry')
        wait_drawer_settled(page)
        check(
            len(ql_shard_requests) == 2 and ql_shard_requests.count(target_shard_url) == 2,
            f'shard retry brings total raw requests for {target_shard_url} to 2 ({ql_shard_requests})',
        )
        check(
            page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0') == ql_err_scroll,
            'quicklook shard retry preserves drawer scroll',
        )
        check(snapshot_drawer(page) == ql_baseline, 'quicklook shard retry converges drawer to baseline content')

        page.locator('#drawerCloseBtn').click()
        expect(page.locator('#readerDrawer')).not_to_have_class(re.compile(r'\bopen\b'))
        after_btn_2 = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{paper_id_2}"]').first
        after_btn_2.scroll_into_view_if_needed()
        after_btn_2.click()
        expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
        wait_drawer_settled(page)
        expect(page.locator('#drawerBody .drawer-section.quicklook .ql-findings')).to_be_visible()
        check(
            len(ql_shard_requests) == 2 and ql_shard_requests.count(target_shard_url) == 2,
            f'opening second paper after shard retry emits no extra request ({ql_shard_requests})',
        )
    finally:
        page.remove_listener('request', track_ql_shard)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        '--quicklooks-only',
        action='store_true',
        help='Run only the deterministic quicklooks sharding, concurrent dedup, and retry tests.',
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    out = ROOT / '.local/deferred-reader-qa'
    out.mkdir(parents=True, exist_ok=True)

    index_html = (ROOT / 'public' / 'index.html').read_text(encoding='utf-8')
    assert '加载中</span>' in index_html, 'index.html should render literal 加载中 in header badges'
    for badge_id in ('curatedCountBadge', 'candCountBadge', 'libCountBadge'):
        assert f'id="{badge_id}"' in index_html
        snippet = index_html.split(f'id="{badge_id}"', 1)[1].split('</span>', 1)[0]
        assert '加载中' in snippet and '…' not in snippet, f'{badge_id} static markup must use 加载中, not …'

    gate = {'hold': set(), 'fail': set(), 'event': threading.Event()}
    gate['event'].set()
    handler = functools.partial(ControlledHandler, directory=str(ROOT / 'public'), gate=gate)
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}/'

    checks = []
    api_calls = []
    post_calls = []
    errors = []

    def check(cond, label):
        assert cond, label
        checks.append(label)

    def route_handler(route):
        url = route.request.url
        if '/api/' in url:
            api_calls.append({'url': url, 'method': route.request.method})
            if route.request.method == 'POST':
                post_calls.append(url)
            if '/api/ql?' in url:
                return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': True})
            if '/api/ai?' in url:
                return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': True, 'pdfSignedLink': True})
            return route.fulfill(json={'ok': False, 'error': 'offline_test'})
        if 'ebi.ac.uk' in url or not url.startswith(base):
            return route.abort('blockedbyclient')
        return route.continue_()

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=os.environ.get('CHROMIUM_PATH') or '/usr/bin/chromium',
                args=['--no-sandbox'],
            )
            context = browser.new_context(viewport={'width': 1440, 'height': 900})
            context.route('**/*', route_handler)
            page = context.new_page()
            page.on('pageerror', lambda e: errors.append(str(e)))

            if args.quicklooks_only:
                run_quicklooks_shard_tests(page, base, gate, check)
                check(len(post_calls) == 0, f'no paid POST calls emitted: {post_calls}' if post_calls else 'no paid POST calls emitted')
                check(not errors, f'no page JavaScript errors: {errors}')
                browser.close()
                print(f'{len(checks)} deferred reader UI assertions passed; offline fixtures only.')
                return

            # 1. Badges show literal '加载中' while deferred parts are pending, with no overflow across 390/884/1440.
            gate['event'].clear()
            gate['hold'] = {'feeds', 'radar', 'library'}
            gate['fail'] = set()
            page.goto(base, wait_until='domcontentloaded')
            page.wait_for_function('() => /^\\d+$/.test((document.querySelector("#curatedCountBadge")?.textContent || "").trim())')
            expect(page.locator('#candCountBadge')).to_have_text('加载中')
            expect(page.locator('#libCountBadge')).to_have_text('加载中')
            for width, height in ((1440, 900), (884, 900), (390, 844)):
                page.set_viewport_size({'width': width, 'height': height})
                check(page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), f'loading badges width {width}: no overflow')

            gate['hold'] = set()
            gate['event'].set()
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')
            expect(page.locator('#candCountBadge')).to_have_text(re.compile(r'^\d+$'))
            expect(page.locator('#libCountBadge')).to_have_text(re.compile(r'^\d+$'))
            for width, height in ((1440, 900), (884, 900), (390, 844)):
                page.set_viewport_size({'width': width, 'height': height})
                check(page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), f'loaded badges width {width}: no overflow')

            # A URL search waits for its last dependency even when it comes
            # from a different section. An ordinary library visit renders sooner.
            stream = page.locator('#articlesStream')
            for mode, last_part in (('library', 'radar'), ('candidates', 'library')):
                gate['hold'] = {last_part}
                gate['event'].clear()
                page.goto(base + f'?mode={mode}&q=offline-missing-search-term', wait_until='domcontentloaded')
                expect(stream.locator('.data-loading-note')).to_be_visible()
                wait_for_parts_settled(page, sorted({'feeds', 'library', 'quicklooks', 'radar'} - {last_part}), mode)
                gate['hold'] = set()
                gate['event'].set()
                expect(stream.locator('.empty-state')).to_be_visible()
                expect(stream.locator('.data-loading-note')).to_have_count(0)
                wait_for_data_ready(page, mode)
            gate['hold'] = {'radar'}
            gate['event'].clear()
            page.goto(base + '?mode=library&lane=all', wait_until='domcontentloaded')
            expect(stream.locator('.title-open').first).to_be_visible()
            check(page.evaluate("XINZHI_DATA_STATE.radar === 'loading' || XINZHI_DATA_STATE.radar === 'idle'"),
                  'Unfiltered library results do not wait for the radar part')
            gate['hold'] = set()
            gate['event'].set()
            wait_for_data_ready(page, 'unfiltered library')

            # 2. Sources mode renders '加载中' while health is pending and offers retry on failure instead of 0 counts.
            page.set_viewport_size({'width': 1280, 'height': 800})
            gate['event'].clear()
            gate['hold'] = {'health'}
            gate['fail'] = set()
            page.goto(base + '?mode=sources', wait_until='domcontentloaded')
            expect(page.locator('#sourcesHealthGrid .data-loading-note')).to_contain_text('加载中')
            expect(page.locator('#sourcesHealthMeta')).to_contain_text('加载中')
            check(page.locator('#sourcesHealthSummary .source-filter').count() == 0, 'sources loading hides 0-count summary tiles')
            gate['hold'] = set()
            gate['event'].set()
            expect(page.locator('#sourcesHealthGrid .source-item').first).to_be_visible()
            check(page.locator('#sourcesHealthSummary .source-filter').count() > 0, 'sources loaded shows real summary tiles')

            gate['fail'] = {'health'}
            page.goto(base + '?mode=sources', wait_until='domcontentloaded')
            retry_health = page.locator('#sourcesHealthGrid [data-action="retry-part"][data-part="health"]')
            expect(retry_health).to_be_visible()
            check(page.locator('#sourcesHealthSummary .source-filter').count() == 0, 'sources error hides 0-count summary tiles')
            gate['fail'] = set()
            retry_health.click()
            expect(page.locator('#sourcesHealthGrid .source-item').first).to_be_visible()
            check('加载中' not in page.locator('#sourcesHealthMeta').inner_text(), 'sources retry restores report metadata')

            # 3. Baseline capture of loaded candidates reader drawer, then early-open convergence & scroll/input preservation.
            page.set_viewport_size({'width': 1280, 'height': 380})
            page.goto(base + '?mode=candidates', wait_until='networkidle')
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')

            def wait_drawer_settled():
                page.wait_for_load_state('networkidle')
                page.wait_for_function(
                    '() => !/加载中|正在读取|正在检查|正在从 Europe PMC/.test(document.querySelector("#drawerBody")?.innerText || "")'
                )

            non_gist_btn = page.locator('#articlesStream .article-card:not(:has(.article-gist)) [data-action="open-drawer"]').first
            non_ql_btn = page.locator('#articlesStream .article-card:not(:has(.gist-ai)) [data-action="open-drawer"]').first
            first_btn = (
                non_gist_btn if non_gist_btn.count() > 0
                else non_ql_btn if non_ql_btn.count() > 0
                else page.locator('#articlesStream [data-action="open-drawer"]').first
            )
            expect(first_btn).to_be_visible()
            target_paper_id = first_btn.get_attribute('data-paper-id')
            first_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            wait_drawer_settled()

            def snapshot_drawer():
                return page.evaluate('''() => {
                    const pick = sel => document.querySelector(sel)?.innerText?.trim() || '';
                    return {
                        title: pick('#drawerBody .drawer-title-en'),
                        quicklook: pick('#drawerBody [data-drawer-region="ai"]'),
                        abstract: pick('#drawerBody [data-drawer-region="abstract"]'),
                        study: pick('#drawerBody [data-drawer-region="study"]'),
                    };
                }''')

            baseline = snapshot_drawer()
            check(bool(baseline['title']), 'baseline candidates drawer loaded title')

            # Hold quicklooks & pregenerated, open the same paper early before they arrive.
            api_calls.clear()
            gate['event'].clear()
            gate['hold'] = {'quicklooks', 'pregenerated'}
            gate['fail'] = set()
            page.goto(base + '?mode=candidates', wait_until='domcontentloaded')
            early_btn = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{target_paper_id}"]')
            expect(early_btn).to_be_visible()
            early_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            expect(page.locator('#drawerBody')).to_contain_text('加载中')
            page.wait_for_timeout(100)
            premature_ai = premature_ai_calls(api_calls)
            check(
                len(premature_ai) == 0,
                'early-open drawer suppresses premature /api/ql and /api/ai calls'
                + (f': {premature_ai}' if premature_ai else ''),
            )

            def open_applicable_passphrase(secret):
                pdf_link = page.locator('#drawerPdfLink')
                pdf_form = page.locator('#drawerPdfForm')
                if pdf_link.is_visible():
                    pdf_link.click()
                    expect(pdf_form).to_be_visible()
                    inp = pdf_form.locator('input[name="passphrase"]')
                    expect(inp).to_be_visible()
                    inp.fill(secret)
                    return inp, 'pdf'
                check(not pdf_form.is_visible(), 'hidden #drawerPdfLink keeps #drawerPdfForm hidden')
                open_form_btn = page.locator('#drawerFulltext [data-ft-action="open-form"]').first
                if open_form_btn.count() > 0 and open_form_btn.is_visible():
                    open_form_btn.click()
                    ft_form = page.locator('#drawerFulltext form[data-ft-form]').first
                    expect(ft_form).to_be_visible()
                    inp = ft_form.locator('input[name="passphrase"]')
                    expect(inp).to_be_visible()
                    inp.fill(secret)
                    return inp, 'fulltext'
                return None, ''

            early_pass_input, early_pass_kind = open_applicable_passphrase('early-secret')
            scrolled = page.evaluate('''() => {
                const body = document.getElementById('drawerBody');
                body.scrollTop = 100;
                return body.scrollTop;
            }''')
            check(scrolled > 0, 'drawer body scrolled before deferred parts finish')

            gate['hold'] = set()
            gate['event'].set()
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')
            wait_drawer_settled()
            after_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
            check(after_scroll == scrolled, f'drawer scroll preserved after deferred merge ({after_scroll} == {scrolled})')
            if early_pass_input is not None:
                check(
                    early_pass_input.is_visible() and early_pass_input.input_value() == 'early-secret',
                    f'drawer {early_pass_kind} passphrase input preserved after deferred merge',
                )
            converged = snapshot_drawer()
            check(converged == baseline, 'early-open drawer converges to exact baseline content')

            def retry_reader_parts(label):
                visible_btns = page.locator('#readerDrawer [data-action="retry-part"]:visible')
                expect(visible_btns.first).to_be_visible()
                retried_parts = set()
                clicks = 0
                expected_scroll = None
                max_clicks = 6
                while visible_btns.count() > 0:
                    if clicks >= max_clicks:
                        diag = reader_retry_diagnostics(page)
                        raise AssertionError(
                            f'{label}: exceeded {max_clicks} retry clicks; '
                            f'diagnostics={json.dumps(diag, ensure_ascii=False)}'
                        )
                    btn = visible_btns.first
                    part_attr = (btn.get_attribute('data-part') or '').strip()
                    target_parts = [p.strip() for p in part_attr.split(',') if p.strip()]
                    if not target_parts:
                        diag = reader_retry_diagnostics(page)
                        raise AssertionError(
                            f'{label}: visible retry button missing data-part; '
                            f'diagnostics={json.dumps(diag, ensure_ascii=False)}'
                        )
                    btn.scroll_into_view_if_needed()
                    pre_click_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
                    check(
                        pre_click_scroll > 0,
                        f'{label} click #{clicks + 1}: drawer body scrolled before retry ({pre_click_scroll} > 0)',
                    )
                    btn.click()
                    clicks += 1
                    retried_parts.update(target_parts)
                    wait_for_parts_settled(page, target_parts, f'{label} click #{clicks} (data-part={part_attr})')
                    post_settle_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
                    check(
                        post_settle_scroll == pre_click_scroll,
                        f'{label} click #{clicks} (data-part={part_attr}): drawer scroll preserved ({post_settle_scroll} == {pre_click_scroll})',
                    )
                    expected_scroll = pre_click_scroll
                check(clicks >= 1, f'{label}: clicked retry-part UI button(s) ({clicks})')
                check(len(retried_parts) > 0, f'{label}: retried explicit data-part set ({sorted(retried_parts)})')
                return expected_scroll

            # 4. Failed quicklooks/pregenerated -> retry inside drawer preserves scroll + applicable input & succeeds.
            api_calls.clear()
            gate['hold'] = set()
            gate['fail'] = {'quicklooks', 'pregenerated'}
            page.goto(base + '?mode=candidates', wait_until='domcontentloaded')
            page.wait_for_function('() => window.XINZHI_DATA_STATE?.quicklooks === "error" && window.XINZHI_DATA_STATE?.pregenerated === "error"')
            retry_target = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{target_paper_id}"]')
            expect(retry_target).to_be_visible()
            retry_target.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            expect(page.locator('#readerDrawer [data-action="retry-part"]:visible').first).to_be_visible()
            premature_on_err = premature_ai_calls(api_calls)
            check(
                len(premature_on_err) == 0,
                'failed deferred parts do not trigger /api/ql or /api/ai calls'
                + (f': {premature_on_err}' if premature_on_err else ''),
            )

            retry_pass_input, retry_pass_kind = open_applicable_passphrase('retry-secret')
            err_scrolled = page.evaluate('''() => {
                const body = document.getElementById('drawerBody');
                body.scrollTop = 90;
                return body.scrollTop;
            }''')
            check(err_scrolled > 0, 'drawer body scrolled before clicking retry-part')
            gate['fail'] = set()
            expected_retry_scroll = retry_reader_parts('candidates drawer retry')
            wait_for_data_ready(page, 'candidates drawer retry')
            wait_drawer_settled()
            after_retry_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
            check(
                after_retry_scroll == expected_retry_scroll,
                f'drawer scroll preserved on retry ({after_retry_scroll} == {expected_retry_scroll})',
            )
            if retry_pass_input is not None:
                check(
                    retry_pass_input.is_visible() and retry_pass_input.input_value() == 'retry-secret',
                    f'drawer {retry_pass_kind} passphrase preserved on retry',
                )
            check(snapshot_drawer() == baseline, 'retry-part converges drawer to baseline content')

            # 5. Downloadable library paper with visible #drawerPdfForm preserves passphrase + scroll across deferred merge/retry.
            page.goto(base + '?mode=library', wait_until='networkidle')
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')
            lib_paper_id = page.evaluate('''() => {
                const pdfIds = new Set((window.LIBRARY?.pdfIds || []).map(String));
                const cards = [...document.querySelectorAll('#articlesStream .article-card')];
                const pick = cards.find(c => !c.querySelector('.article-gist') && pdfIds.has(String(c.querySelector('[data-action="open-drawer"]')?.dataset.paperId || '')))
                    || cards.find(c => !c.querySelector('.gist-ai') && pdfIds.has(String(c.querySelector('[data-action="open-drawer"]')?.dataset.paperId || '')))
                    || cards.find(c => pdfIds.has(String(c.querySelector('[data-action="open-drawer"]')?.dataset.paperId || '')));
                return pick?.querySelector('[data-action="open-drawer"]')?.dataset.paperId || '';
            }''')
            check(bool(lib_paper_id), 'library page rendered a downloadable paper dynamically')
            lib_base_btn = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{lib_paper_id}"]').first
            expect(lib_base_btn).to_be_visible()
            lib_base_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            wait_drawer_settled()
            lib_baseline = snapshot_drawer()
            check(bool(lib_baseline['title']), 'baseline downloadable library drawer loaded title')

            api_calls.clear()
            gate['event'].clear()
            gate['hold'] = {'quicklooks', 'pregenerated'}
            gate['fail'] = set()
            page.goto(base + '?mode=library', wait_until='domcontentloaded')
            page.wait_for_function('() => window.XINZHI_DATA_STATE?.library === "loaded"')
            lib_early_btn = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{lib_paper_id}"]').first
            expect(lib_early_btn).to_be_visible()
            lib_early_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            page.wait_for_timeout(100)
            lib_premature_ai = premature_ai_calls(api_calls)
            check(
                len(lib_premature_ai) == 0,
                'early-open library drawer suppresses premature /api/ql and /api/ai calls'
                + (f': {lib_premature_ai}' if lib_premature_ai else ''),
            )
            expect(page.locator('#drawerPdfLink')).to_be_visible()
            lib_early_pass, lib_early_kind = open_applicable_passphrase('early-secret')
            check(lib_early_kind == 'pdf' and lib_early_pass is not None, 'downloadable library drawer opened #drawerPdfForm')
            lib_scrolled = page.evaluate('''() => {
                const body = document.getElementById('drawerBody');
                body.scrollTop = 100;
                return body.scrollTop;
            }''')
            check(lib_scrolled > 0, 'library drawer body scrolled before deferred parts finish')

            gate['hold'] = set()
            gate['event'].set()
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')
            wait_drawer_settled()
            lib_after_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
            check(lib_after_scroll == lib_scrolled, f'library drawer scroll preserved after deferred merge ({lib_after_scroll} == {lib_scrolled})')
            check(
                page.locator('#drawerPdfForm').is_visible() and lib_early_pass.input_value() == 'early-secret',
                'library #drawerPdfForm passphrase preserved after deferred merge',
            )
            check(snapshot_drawer() == lib_baseline, 'early-open library drawer converges to exact baseline content')

            api_calls.clear()
            gate['hold'] = set()
            gate['fail'] = {'quicklooks', 'pregenerated'}
            page.goto(base + '?mode=library', wait_until='domcontentloaded')
            page.wait_for_function(
                '() => window.XINZHI_DATA_STATE?.library === "loaded" && window.XINZHI_DATA_STATE?.quicklooks === "error" && window.XINZHI_DATA_STATE?.pregenerated === "error"'
            )
            lib_retry_btn = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{lib_paper_id}"]').first
            expect(lib_retry_btn).to_be_visible()
            lib_retry_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            lib_err_premature_ai = premature_ai_calls(api_calls)
            check(
                len(lib_err_premature_ai) == 0,
                'failed library drawer suppresses premature /api/ql and /api/ai calls'
                + (f': {lib_err_premature_ai}' if lib_err_premature_ai else ''),
            )
            expect(page.locator('#drawerPdfLink')).to_be_visible()
            lib_retry_pass, lib_retry_kind = open_applicable_passphrase('retry-secret')
            check(lib_retry_kind == 'pdf' and lib_retry_pass is not None, 'failed library drawer opened #drawerPdfForm')
            lib_err_scrolled = page.evaluate('''() => {
                const body = document.getElementById('drawerBody');
                body.scrollTop = 90;
                return body.scrollTop;
            }''')
            check(lib_err_scrolled > 0, 'library drawer body scrolled before retry')
            gate['fail'] = set()
            lib_expected_retry_scroll = retry_reader_parts('library drawer retry')
            wait_for_data_ready(page, 'library drawer retry')
            wait_drawer_settled()
            lib_after_retry_scroll = page.evaluate('() => document.getElementById("drawerBody")?.scrollTop || 0')
            check(
                lib_after_retry_scroll == lib_expected_retry_scroll,
                f'library drawer scroll preserved on retry ({lib_after_retry_scroll} == {lib_expected_retry_scroll})',
            )
            check(
                page.locator('#drawerPdfForm').is_visible() and lib_retry_pass.input_value() == 'retry-secret',
                'library #drawerPdfForm passphrase preserved on retry',
            )
            check(snapshot_drawer() == lib_baseline, 'library retry-part converges drawer to baseline content')

            # 6. On-demand quicklooks sharding: list view loads 0 quicklooks-<num> shards; opening a paper loads only its 1 shard, concurrent opens emit 1 request, and shard retry works.
            run_quicklooks_shard_tests(page, base, gate, check)

            check(len(post_calls) == 0, f'no paid POST calls emitted: {post_calls}' if post_calls else 'no paid POST calls emitted')
            check(not errors, f'no page JavaScript errors: {errors}')
            browser.close()
    finally:
        gate['fail'] = set()
        gate['hold'] = set()
        gate['event'].set()
        server.shutdown()
        (out / 'results.json').write_text(json.dumps({
            'assertions': len(checks),
            'checks': checks,
            'api_calls': api_calls,
            'page_errors': errors,
        }, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    print(f'{len(checks)} deferred reader UI assertions passed; offline fixtures only.')


if __name__ == '__main__':
    main()
