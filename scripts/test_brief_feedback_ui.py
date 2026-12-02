"""Offline saved-bundle AI brief count and stalled-request browser regression."""
if __name__ == '__main__':
    import functools, json, os, sys, threading
    from pathlib import Path
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from playwright.sync_api import sync_playwright, expect
    # Usage: test_brief_feedback_ui.py [PUBLIC_DIR_OR_ROOT] [--fixed]. With no directory it checks this checkout's
    # built public/ and expects the fixed behavior; evidence goes to .local/.
    positional = [a for a in sys.argv[1:] if not a.startswith('--')]
    repo = Path(__file__).resolve().parents[1]
    root = Path(positional[0]) if positional else repo
    public = root / 'public' if (root / 'public').is_dir() else root
    fixed = '--fixed' in sys.argv or not positional; out = repo / '.local' / ('qa-' + root.name + '-brief'); out.mkdir(parents=True, exist_ok=True)
    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *args): pass
    server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(public)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}/'; posts, gets, errors = [], [], []
    controls = {'hold': False, 'post_error': None, 'can_generate': True, 'cached_brief': None}; held = []
    def route(r):
        if '/api/' in r.request.url:
            if r.request.method == 'POST':
                data = r.request.post_data_json; posts.append(data)
                if controls['hold']: held.append(r); return
                if controls['post_error']:
                    status, err = controls['post_error']
                    return r.fulfill(status=status, json={'ok': False, 'error': err})
                items = data['items']; refs = [{'n': i+1, 'key': 'pmid:' + str(x['pmid']) if x['pmid'] else 'doi:' + x['doi'].lower(), 'title': 'Synthetic public abstract', 'journal': 'Fixture'} for i,x in enumerate(items[:2])]
                return r.fulfill(json={'ok': True, 'brief': {'theme': '离线测试主题', 'papers': [{'n': 1, 'point': '离线摘要一'}, {'n': 2, 'point': '离线摘要二'}], 'refs': refs, 'compare': '离线比较', 'questions': ['离线问题'], 'caveat': '仅为合成测试'}, 'cached': False})
            gets.append(r.request.url)
            if 'task=brief' in r.request.url:
                if controls['cached_brief']:
                    return r.fulfill(json={'ok': True, 'found': True, 'brief': controls['cached_brief']})
                return r.fulfill(json={'ok': True, 'found': False})
            can_gen = controls['can_generate'] if 'task=status' in r.request.url else True
            return r.fulfill(json={'ok': True, 'found': False, 'canGenerate': can_gen, 'papers': []})
        if not r.request.url.startswith(base): return r.abort()
        return r.continue_()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or '/usr/bin/chromium', args=['--no-sandbox'])
            context = browser.new_context(viewport={'width': 390, 'height': 950}); context.route('**/*', route)
            page = context.new_page(); page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(base+'?mode=candidates&lane=all&view=compact', wait_until='networkidle')
            digest = page.locator('#aiDigest')
            modal = page.locator('#huddleModalBackdrop')
            brief = modal.locator('.brief-box')
            expect(digest).to_be_hidden()
            page.evaluate("localStorage.setItem('xinzhi_huddle_ids',JSON.stringify(FEEDS.items.filter(p=>p.pmid||p.doi).slice(0,8).map(p=>p.id)))")

            def open_brief():
                page.reload(wait_until='networkidle')
                page.locator('#openHuddleBtn').click()
                return modal.locator('[data-action="ai-brief"][data-mode="huddle"]')

            button = open_brief()
            label = button.inner_text()
            button.click()
            expect(brief).to_contain_text('离线测试主题')
            partial = brief.inner_text()
            expect(brief).to_contain_text('实际纳入 2 篇')
            missing = len(posts[0]['items']) - 2
            expect(brief).to_contain_text(f'{missing} 篇公开摘要未纳入')

            controls['hold'] = True
            button = open_brief()
            page.clock.install()
            button.click()
            expect(brief).to_contain_text('正在读取摘要')
            page.clock.fast_forward(45001)
            expect(brief).to_contain_text('用时较长')
            slow = brief.inner_text()
            page.clock.fast_forward(195001)
            expect(brief).to_contain_text('本次等待已到时限')
            stalled = brief.inner_text()
            modal.locator('[data-action="brief-check"]').click()
            expect(brief).to_contain_text('尚未查到已保存结果')
            assert len(posts) == 2 and any('task=brief' in x for x in gets)

            open_brief().click()
            expect(brief).to_contain_text('正在读取摘要')
            page.locator('#closeHuddleModalBtn').click()
            page.clock.fast_forward(240002)
            expect(modal).to_be_hidden()
            assert len(posts) == 3 and not errors

            controls['hold'] = False
            controls['post_error'] = (403, 'login_required')
            open_brief().click()
            expect(brief).to_contain_text('生成需要实名登录；已有缓存仍可正常阅读。')
            assert modal.locator('[data-action="ai-brief"]').count() == 0

            controls['post_error'] = None
            controls['can_generate'] = False
            controls['cached_brief'] = None
            page.goto(base + '?mode=candidates&lane=all&view=compact&maintainer=1', wait_until='networkidle')
            expect(digest).to_be_hidden()
            assert digest.evaluate("e => e.hidden === false && e.innerHTML.includes('data-action=\"brief-check\"') && !e.innerHTML.includes('data-action=\"ai-brief\"')")
            page.locator('#articlesStream .title-open').first.click()
            expect(page.locator('#drawerBody')).to_be_visible()
            assert page.locator('#drawerBody [data-action="ai-interpret"]').count() == 0
            assert page.locator('#drawerBody [data-action="ai-study"]').count() == 0
            page.locator('#drawerCloseBtn').click()

            # Anonymous reader (can_generate=False): huddle brief still exposes read-only brief-check and renders server cache on click without POST.
            page.locator('#openHuddleBtn').click()
            expect(modal.locator('[data-action="brief-check"][data-mode="huddle"]')).to_be_visible()
            assert modal.locator('[data-action="ai-brief"]').count() == 0
            cached_fixture = {
                'theme': '离线缓存主题',
                'papers': [{'n': 1, 'point': '缓存要点一'}, {'n': 2, 'point': '缓存要点二'}],
                'refs': [{'n': 1, 'key': 'pmid:1', 'title': 'Cached 1', 'journal': 'J'}, {'n': 2, 'key': 'pmid:2', 'title': 'Cached 2', 'journal': 'J'}],
                'compare': '缓存比较',
                'questions': ['缓存问题'],
                'caveat': '缓存边界'
            }
            controls['cached_brief'] = cached_fixture
            modal.locator('[data-action="brief-check"][data-mode="huddle"]').click()
            expect(brief).to_contain_text('离线缓存主题')
            assert modal.locator('[data-action="ai-brief"]').count() == 0

            # Fresh anonymous session when server already has digest & huddle cache: auto-loads via GET without POST.
            page.goto(base + '?mode=candidates&lane=all&view=compact', wait_until='networkidle')
            expect(digest).to_be_hidden()
            assert digest.evaluate("e => e.hidden === false && e.innerHTML.includes('离线缓存主题') && !e.innerHTML.includes('data-action=\"ai-brief\"')")
            page.locator('#openHuddleBtn').click()
            expect(brief).to_contain_text('离线缓存主题')
            assert modal.locator('[data-action="ai-brief"]').count() == 0
            # 3 earlier POSTs + exactly one 403 login_required POST; anonymous cache reads add none.
            assert len(posts) == 4 and not errors
            for pending in held:
                try: pending.abort()
                except Exception: pass
            context.close(); browser.close()
        report = {'fixedExpected': fixed, 'scope': 'Offline Chromium; synthetic partial/stalled API; no paid calls', 'requestedLabel': label, 'requestedItems': len(posts[0]['items']), 'actualReturnedRefs': 2, 'partialStatus': partial, 'slowStatus': slow, 'stalledStatus': stalled, 'closedModalStaysClosed': fixed, 'posts': len(posts), 'pageErrors': errors}
        (out/'results.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n'); print(json.dumps(report, ensure_ascii=False))
    finally: server.shutdown()
