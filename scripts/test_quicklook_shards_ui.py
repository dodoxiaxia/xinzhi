#!/usr/bin/env python3
"""Quicklook year shards: default window, older month, search, and the reader."""
import functools
import os
import re
import threading
from datetime import date
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
VIEWPORTS = [(390, 844), (1280, 800)]
TODAY = date(2026, 12, 7)
TOKEN = '十月专属词甲'


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def fixture_public(repo, public):
    import sys
    sys.path.insert(0, str(repo / 'scripts'))
    from public_split import build_assets, js

    papers = [
        {'id': 'dec', 'doi': '10.example/dec', 'date': '2026-12-06', 'title': 'December heart trial',
         'journal': 'Circulation', 'autoPick': {'d': '2026-12-06'}},
        {'id': 'dec2', 'doi': '10.example/dec2', 'date': '2026-12-05', 'title': 'December heart follow-up',
         'journal': 'Circulation'},
        {'id': 'oct', 'doi': '10.example/oct', 'date': '2026-10-02', 'title': 'October heart trial',
         'journal': 'Circulation', 'autoPick': {'d': '2026-10-02'}},
        {'id': 'old', 'doi': '10.example/old', 'date': '2025-12-20', 'title': 'Older heart trial',
         'journal': 'Circulation'},
    ]
    quicklooks = {
        '10.example/dec2': {'one_line': '十二月补篇', 'title_zh': '十二月补题', 'design': '试验',
                            'findings': [{'text': '补篇发现', 'quote': 'Follow up quote from the public abstract.'}],
                            'limits': '摘要未提供', 'why_read': '值得看补篇', 'generatedAt': '2026-12-05'},
        '10.example/dec': {'one_line': '十二月要点', 'title_zh': '十二月题名', 'design': '试验',
                           'findings': [{'text': '十二月发现', 'quote': 'December finding quote from the abstract.'}],
                           'limits': '摘要未提供', 'why_read': '值得看十二月', 'generatedAt': '2026-12-06'},
        '10.example/oct': {'one_line': '十月要点', 'title_zh': TOKEN, 'design': '试验',
                           'findings': [{'text': '十月发现', 'quote': 'October finding quote from the abstract.'}],
                           'limits': '摘要未提供', 'why_read': '值得看十月', 'generatedAt': '2026-10-03'},
        '10.example/old': {'one_line': '旧年要点', 'title_zh': '旧年题名', 'design': '试验',
                           'findings': [{'text': '旧年发现', 'quote': 'Older finding quote from the abstract text.'}],
                           'limits': '摘要未提供', 'why_read': '值得看旧年', 'generatedAt': '2026-11-01'},
    }
    data = dict(FEEDS={'items': papers}, CURATED=[], LIBRARY={'papers': [], 'pdfIds': []},
                CONTENT_STATUS={}, JOURNAL_METRICS={}, SOURCE_HEALTH={}, QUICKLOOKS=quicklooks)
    files, app_path, style_path = build_assets(
        data, js('RADAR_ARCHIVE', {'rows': []}) + '\nwindow.XINZHI_RADAR_READY&&window.XINZHI_RADAR_READY();\n',
        [(repo / name).read_text() for name in ('journal-metrics.js', 'citation-export.js', 'journal-tiers.js', 'app.js')],
        (repo / 'style.css').read_text(),
    )
    html = (repo / 'index.html').read_text()
    html = re.sub(r'<script src="data/library\.js"></script>.*?<script src="app\.js"></script>',
                  f'<script src="{app_path}"></script>', html, flags=re.S)
    files['index.html'] = html.replace('href="style.css"', f'href="{style_path}"')
    paths = {}
    for name, source in files.items():
        path = public / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source, encoding='utf-8')
        if TOKEN in source:
            paths['oct'] = name
        elif '旧年要点' in source and name.startswith('assets/data-qlyear-'):
            paths['old'] = name
        elif '十二月补篇' in source and 'data-qlyear-' in name:
            paths['dec'] = name
    if set(paths) != {'oct', 'old', 'dec'}:
        raise RuntimeError('fixture shards missing: ' + str(paths))
    return paths


def run_viewport(browser, origin, shards, width, height):
    mobile = width == 390
    context = browser.new_context(viewport={'width': width, 'height': height}, has_touch=mobile, is_mobile=mobile,
                                  locale='zh-CN', timezone_id='Asia/Shanghai', reduced_motion='reduce', service_workers='block')
    context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/')
                  and route.request.method == 'GET' else route.abort())
    try:
        page = context.new_page()
        page.clock.set_fixed_time(TODAY.isoformat() + 'T09:00:00+08:00')
        errors, requested = [], []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('request', lambda request: requested.append(request.url))

        def saw(name):
            return any(url.endswith('/' + shards[name]) or shards[name] in url for url in requested)

        with page.expect_request(lambda request: shards['dec'] in request.url):
            page.goto(origin + '/', wait_until='domcontentloaded')
        expect(page.get_by_role('button', name='十二月题名')).to_be_visible()
        assert saw('dec'), requested
        assert not saw('oct'), requested
        assert not saw('old'), requested
        page.locator('.lane-chip[data-day="2026-10-02"]').click()
        expect(page.locator('.article-gist', has_text='十月要点')).to_be_visible()
        assert saw('oct'), requested

        page.goto(origin + '/?mode=candidates&lane=all&range=14', wait_until='domcontentloaded')
        expect(page.get_by_role('button', name='十二月题名')).to_be_visible()
        expect(page.get_by_role('button', name=TOKEN)).to_have_count(0)
        page.goto(origin + '/?mode=candidates&lane=all&range=365', wait_until='domcontentloaded')
        expect(page.get_by_role('button', name='旧年题名')).to_be_visible()
        assert saw('old'), requested
        assert not errors, errors
    finally:
        context.close()

    context = browser.new_context(viewport={'width': width, 'height': height}, has_touch=mobile, is_mobile=mobile,
                                  locale='zh-CN', timezone_id='Asia/Shanghai', reduced_motion='reduce', service_workers='block')
    release = threading.Event()
    held_routes = []

    def gate(route):
        if shards['oct'] in route.request.url and not release.is_set():
            held_routes.append(route)
            return
        if route.request.url.startswith(origin + '/') and route.request.method == 'GET':
            route.continue_()
        else:
            route.abort()

    context.route('**/*', gate)
    try:
        page = context.new_page()
        page.clock.set_fixed_time(TODAY.isoformat() + 'T09:00:00+08:00')
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/?mode=candidates&lane=all&range=365&q=' + TOKEN, wait_until='domcontentloaded')
        expect(page.get_by_text('正在载入这一时段的速览，结果会继续补全…')).to_be_visible()
        assert '无结果' not in page.locator('#articlesStream').inner_text()
        assert '没有找到匹配的文献' not in page.locator('#articlesStream').inner_text()
        release.set()
        for held in held_routes:
            held.continue_()
        expect(page.get_by_text('正在载入这一时段的速览，结果会继续补全…')).to_have_count(0)
        expect(page.get_by_role('button', name=TOKEN)).to_be_visible()
        page.get_by_role('button', name=TOKEN).click()
        expect(page.locator('#readerDrawer .quicklook')).to_contain_text('十月发现')
        expect(page.locator('#readerDrawer .ql-findings')).to_contain_text('October finding quote')
        assert not errors, errors
    finally:
        release.set()
        context.close()
    print(f'{width} quicklook shards: default month, older month, search, reader')


def main():
    import tempfile
    with tempfile.TemporaryDirectory(prefix='ql-shard-fixture-') as tmp, sync_playwright() as playwright:
        shards = fixture_public(ROOT, Path(tmp))
        handler = functools.partial(QuietHandler, directory=tmp)
        with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH', '/usr/bin/chromium'))
            try:
                origin = f'http://127.0.0.1:{server.server_port}'
                for width, height in VIEWPORTS:
                    run_viewport(browser, origin, shards, width, height)
            finally:
                browser.close()
                server.shutdown()
    print('Quicklook shards: 390 and 1280 checked')


if __name__ == '__main__':
    main()
