#!/usr/bin/env python3
"""Library 'recently downloadable / catalogued' sort: order, day groups, paging and URL state."""
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = 'https://library-added-sort.invalid'
VIEWPORTS = [(1280, 800), (390, 844)]
BJ = timezone(timedelta(hours=8))
TIER = '心衰与重症心肌'


def static_row(pid, doi, title, date):
    return dict(id=pid, doi=doi, title=title, date=date, datePrecision='day', dateBasis='fixture',
                journal='Circulation', cleanJournal='Circulation', publisher='AHA (Circulation)',
                clinicalTier=TIER, studyDesign='队列研究', tags=[], summary='Fixture abstract.',
                url='https://doi.org/' + doi, ingestedAt=None)


def kv_row(n, title, status, ingested, date='', available_at=''):
    doi = '10.5555/added.%d' % n
    paper = dict(id='doi-%016x' % n, doi=doi, title=title, journal='Circulation', date=date,
                 datePrecision='day' if date else 'unknown', dateBasis='fixture' if date else '发表日期未知',
                 ingestedAt=ingested, fulltextStatus=status, metadataStatus='external_bibliography_checked',
                 **({'firstAvailableAt': available_at} if available_at else {}))
    job = None
    if available_at:
        job = dict(id='00000000-0000-4000-8000-%012d' % n, doi=doi, state='available', stage='available',
                   attempts=0, createdAt=ingested, updatedAt=available_at, message='全文已核验，可下载。')
    return paper, job


STATIC_OLD = static_row('s-old', '10.5555/static.old', 'Heart failure registry from the static snapshot', '2026-11-29')
SHARED_TITLE = 'Atrial fibrillation cohort shared with the catalogue'
STATIC_SHARED = static_row('s-shared', '10.5555/added.4', SHARED_TITLE, '2025-01-01')

# Six catalogue pages of one record each: the first load stops after five pages, so the last record
# only appears once the new sort pulls the remaining pages.
PAGES = [
    kv_row(1, 'Atrial fibrillation ablation outcomes without a print date', 'available',
           '2026-11-01T02:00:00.000Z', available_at='2026-11-29T20:00:00.000Z'),
    kv_row(2, 'Heart failure trial with a recent print date', 'available',
           '2026-11-20T02:00:00.000Z', date='2026-11-28', available_at='2026-11-27T01:00:00.000Z'),
    kv_row(3, 'Atrial fibrillation screening awaiting full text', 'pending', '2026-11-28T03:00:00.000Z'),
    kv_row(4, SHARED_TITLE, 'manual_needed', '2026-11-25T05:00:00.000Z', date='2025-01-01'),
    kv_row(5, 'Heart failure biomarkers catalogued long ago', 'pending', '2026-10-01T02:00:00.000Z', date='2026-10-01'),
    kv_row(6, 'Atrial fibrillation anticoagulation on the last catalogue page', 'available', '2026-11-26T02:00:00.000Z'),
]
CATALOGUE = {p['id']: (p, j) for p, j in PAGES}


def added_at(paper_id):
    if paper_id == 's-old':
        return None
    kv_id = 'doi-%016x' % 4 if paper_id == 's-shared' else paper_id
    paper, _job = CATALOGUE[kv_id]
    stamp = paper.get('firstAvailableAt') or paper['ingestedAt']
    return datetime.fromisoformat(stamp.replace('Z', '+00:00'))


VISIBLE = ['s-old', 's-shared'] + [p['id'] for p, _ in PAGES if p['id'] != 'doi-%016x' % 4]
EXPECTED = sorted(VISIBLE, key=lambda i: (added_at(i) is None, -(added_at(i).timestamp() if added_at(i) else 0)))
LAST_PAGE_ID = PAGES[-1][0]['id']


def heading_for(paper_id):
    at = added_at(paper_id)
    return at.astimezone(BJ).date().isoformat() + ' 可下载/入库' if at else '入库时间未记录'


REQUESTS = []


def sorted_papers():
    return sorted((paper for paper, _job in PAGES),
                  key=lambda paper: datetime.fromisoformat((paper.get('firstAvailableAt') or paper['ingestedAt']).replace('Z', '+00:00')),
                  reverse=True)


def fulfill(route, scripts):
    url = route.request.url
    parsed = urlparse(url)
    query = parse_qs(parsed.query)
    if parsed.path == '/api/library':
        REQUESTS.append(query)
    if parsed.path == '/api/library' and query.get('sort') == ['added-desc']:
        # One page, already in index order. No cursor, so the browser must not keep requesting pages.
        return route.fulfill(json={'ok': True, 'papers': sorted_papers(), 'sort': 'added-desc', 'indexComplete': True})
    if parsed.path == '/api/library' and 'limit' in query:
        cursor = query.get('cursor', [''])[0]
        index = int(cursor[1:]) if cursor else 0
        paper, job = PAGES[index]
        body = {'ok': True, 'papers': [paper], **({'jobs': [job]} if job else {})}
        if index + 1 < len(PAGES):
            body['cursor'] = 'c%d' % (index + 1)
        return route.fulfill(json=body)
    if parsed.path.startswith('/api/'):
        return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': False})
    mapping = {
        '/style.css': (ROOT / 'style.css', 'text/css'),
        '/citation-export.js': (ROOT / 'citation-export.js', 'application/javascript'),
        '/journal-tiers.js': (ROOT / 'journal-tiers.js', 'application/javascript'),
        '/journal-metrics.js': (ROOT / 'journal-metrics.js', 'application/javascript'),
        '/app.js': (ROOT / 'app.js', 'application/javascript'),
        '/icon.png': (ROOT / 'icon.png', 'image/png'),
        '/': (ROOT / 'index.html', 'text/html'),
        '/index.html': (ROOT / 'index.html', 'text/html'),
    }
    if parsed.path in scripts:
        return route.fulfill(body=scripts[parsed.path], content_type='application/javascript')
    if parsed.path in mapping:
        file, ctype = mapping[parsed.path]
        return route.fulfill(body=file.read_bytes(), content_type=ctype)
    raise AssertionError('unexpected request ' + url)


def row_ids(page):
    return page.locator('#articlesStream .compact-row[data-paper-id]').evaluate_all(
        'els => els.map(el => el.getAttribute("data-paper-id"))')


def run_viewport(page, scripts, width, height, shot_dir):
    REQUESTS.clear()
    page.set_viewport_size({'width': width, 'height': height})
    page.route('**/*', lambda route: fulfill(route, scripts))
    page.goto(ORIGIN + '/?mode=library&view=compact', wait_until='load')
    sort = page.locator('#sortSelector')
    expect(sort).to_be_visible()
    expect(sort).to_have_value('date-desc')
    expect(page.locator('.doi-library-notice')).to_contain_text('继续加载补录')
    assert LAST_PAGE_ID not in row_ids(page), 'the default sort must not pull every catalogue page'
    assert not any(query.get('sort') == ['added-desc'] for query in REQUESTS)
    # Publication-date order leaves the undated, newly downloadable record at the bottom.
    ids = row_ids(page)
    assert ids.index(PAGES[0][0]['id']) > ids.index('s-old'), ids

    sort.select_option('added-desc')
    expect(page.locator('.added-sort-note')).to_contain_text('按全文首次变为可下载的时间排序')
    expect(page.locator('#articlesStream .compact-row[data-paper-id="%s"]' % LAST_PAGE_ID)).to_have_count(1)
    expect(page.locator('.added-sort-note')).not_to_contain_text('正在加载')
    added_requests = [query for query in REQUESTS if query.get('sort') == ['added-desc']]
    assert len(added_requests) == 1, added_requests
    assert not any(query.get('cursor') == ['c5'] for query in REQUESTS), 'the time sort must not walk the DOI pages'
    assert row_ids(page) == EXPECTED, (row_ids(page), EXPECTED)
    assert parse_qs(urlparse(page.url).query).get('sort') == ['added-desc'], page.url
    headings = page.locator('#articlesStream .day-heading').evaluate_all(
        'els => els.map(el => el.firstChild.textContent.trim())')
    expected_headings = list(dict.fromkeys(heading_for(i) for i in EXPECTED))
    assert headings == expected_headings, (headings, expected_headings)
    if shot_dir:
        page.screenshot(path=str(Path(shot_dir) / ('library-added-sort-%sx%s.png' % (width, height))), full_page=False)
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'no horizontal overflow'

    page.reload(wait_until='load')
    expect(sort).to_have_value('added-desc')
    expect(page.locator('#articlesStream .compact-row[data-paper-id="%s"]' % LAST_PAGE_ID)).to_have_count(1)

    page.locator('#modeTabs [data-mode="candidates"], [data-mode="candidates"]').first.click()
    expect(sort).to_have_value('date-desc')
    assert page.locator('#sortSelector option[value="added-desc"]').evaluate('o => o.hidden && o.disabled')
    assert 'sort' not in parse_qs(urlparse(page.url).query), page.url
    page.go_back()
    expect(sort).to_have_value('added-desc')
    print('viewport %sx%s: %d rows ordered by download/catalogue time' % (width, height, len(EXPECTED)))


def main():
    shot_dir = os.environ.get('SCREENSHOT_DIR')
    if shot_dir:
        Path(shot_dir).mkdir(parents=True, exist_ok=True)
    today = datetime(2026, 11, 30).date().isoformat()
    scripts = {
        '/data/library.js': 'window.LIBRARY=' + json.dumps({'papers': [STATIC_OLD, STATIC_SHARED], 'pdfIds': []}),
        '/data/candidates.js': 'window.FEEDS=' + json.dumps({'updatedAt': today, 'items': []}),
        '/data/source-health.js': 'window.SOURCE_HEALTH={sources:[]}',
        '/data/curated.js': 'window.CURATED=[]',
        '/data/quicklooks.js': 'window.QUICKLOOKS={}',
    }
    chrome = os.environ.get('CHROMIUM_PATH') or '/usr/bin/chromium'
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chrome, args=['--no-sandbox'])
        try:
            for width, height in VIEWPORTS:
                page = browser.new_page()
                try:
                    run_viewport(page, scripts, width, height, shot_dir)
                finally:
                    page.close()
        finally:
            browser.close()
    print('Library added sort: both viewports checked')


if __name__ == '__main__':
    main()
