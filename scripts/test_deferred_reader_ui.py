#!/usr/bin/env python3
"""Offline Playwright checks for deferred part loading, badges, sources mode, and early-open reader."""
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
ASSET_PART_RE = re.compile(r'^/assets/data-([a-z]+)\.[0-9a-f]{12}\.js$')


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


def main():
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
                    max_post_scroll = page.evaluate('() => { const b = document.getElementById("drawerBody"); return b ? Math.max(0, b.scrollHeight - b.clientHeight) : 0; }')
                    expected_post_scroll = min(pre_click_scroll, max_post_scroll)
                    check(
                        post_settle_scroll == expected_post_scroll,
                        f'{label} click #{clicks} (data-part={part_attr}): drawer scroll preserved ({post_settle_scroll} == {expected_post_scroll})',
                    )
                    expected_scroll = expected_post_scroll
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

            # 5. Library paper with visible fulltext form preserves passphrase + scroll across deferred merge/retry, and maintainer mode shows #drawerPdfLink.
            page.goto(base + '?mode=library', wait_until='networkidle')
            page.wait_for_function('() => window.XINZHI_DATA_READY === true')
            lib_paper_id = page.evaluate('''() => {
                const cards = [...document.querySelectorAll('#articlesStream .article-card')];
                const pick = cards.find(c => !c.querySelector('.article-gist') && c.querySelector('[data-ft-action="open-form"]'))
                    || cards.find(c => !c.querySelector('.gist-ai') && c.querySelector('[data-ft-action="open-form"]'))
                    || cards.find(c => c.querySelector('[data-ft-action="open-form"]'))
                    || cards[0];
                return pick?.querySelector('[data-action="open-drawer"]')?.dataset.paperId || '';
            }''')
            check(bool(lib_paper_id), 'library page rendered a library paper dynamically')
            lib_base_btn = page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{lib_paper_id}"]').first
            expect(lib_base_btn).to_be_visible()
            lib_base_btn.click()
            expect(page.locator('#readerDrawer')).to_have_class(re.compile(r'\bopen\b'))
            wait_drawer_settled()
            lib_baseline = snapshot_drawer()
            check(bool(lib_baseline['title']), 'baseline library drawer loaded title')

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
            expect(page.locator('#drawerPdfLink')).to_be_hidden()
            expect(page.locator('#drawerPdfForm')).to_have_count(0)
            lib_early_pass, lib_early_kind = open_applicable_passphrase('early-secret')
            check(lib_early_kind == 'fulltext' and lib_early_pass is not None, 'library drawer opened fulltext passphrase form')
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
                lib_early_pass.is_visible() and lib_early_pass.input_value() == 'early-secret',
                'library drawer passphrase preserved after deferred merge',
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
            expect(page.locator('#drawerPdfLink')).to_be_hidden()
            lib_retry_pass, lib_retry_kind = open_applicable_passphrase('retry-secret')
            check(lib_retry_kind == 'fulltext' and lib_retry_pass is not None, 'failed library drawer opened fulltext passphrase form')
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
                lib_retry_pass.is_visible() and lib_retry_pass.input_value() == 'retry-secret',
                'library drawer passphrase preserved on retry',
            )
            check(snapshot_drawer() == lib_baseline, 'library retry-part converges drawer to baseline content')

            # Maintainer mode shows direct #drawerPdfLink even when LIBRARY.pdfIds is empty.
            page.goto(base + '?mode=library&maintainer=1', wait_until='domcontentloaded')
            page.wait_for_function('() => window.XINZHI_DATA_STATE?.library === "loaded"')
            page.locator(f'#articlesStream [data-action="open-drawer"][data-paper-id="{lib_paper_id}"]').first.click()
            expect(page.locator('#drawerPdfLink')).to_be_visible()
            expect(page.locator('#drawerPdfLink')).to_have_text('内部下载')
            expect(page.locator('#drawerPdfLink')).to_have_attribute('href', f'/api/pdf?id={lib_paper_id}')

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
