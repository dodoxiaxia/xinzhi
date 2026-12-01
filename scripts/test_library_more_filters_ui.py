#!/usr/bin/env python3
"""Library 'more filters' publisher counts must use the same rules as the list."""
import os
import re
from datetime import date, timedelta
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = 'https://library-more-filters.invalid'
VIEWPORTS = [(1280, 800), (390, 844)]
TODAY = date(2026, 11, 30)
PUB = 'Nature Portfolio'
OTHER_PUB = 'AHA (Circulation)'

# In-lane (core = 心血管+AI) Nature Portfolio papers, plus out-of-lane and a
# correction letter. Counts are derived from this fixture, never hard-coded
# production totals.
def papers():
    def row(pid, title, journal, publisher, tier, days=3, kind=''):
        d = TODAY - timedelta(days=days)
        return dict(
            id=pid, pmid=pid.replace('p-', ''), title=title,
            date=str(d), datePrecision='day', journal=journal,
            cleanJournal=journal, publisher=publisher, clinicalTier=tier,
            studyDesign='RCT' if 'trial' in title.lower() else '队列研究',
            tags=['#心衰'] if 'Heart' in title or 'Cardiac' in title or 'Atrial' in title else [],
            summary='Fixture abstract.',
            url='https://pubmed.ncbi.nlm.nih.gov/%s/' % pid.replace('p-', ''),
            kind=kind,
        )
    cardio = '心血管旗舰顶刊'
    ai = 'AI医疗与数字医学'
    other = '综合医学与其他'
    return [
        row('p-nm-hf', 'Heart failure outcomes in Nature Medicine', 'Nature Medicine', PUB, cardio, 4),
        row('p-npj-ai', 'Cardiac imaging with deep learning', 'npj Digital Medicine', PUB, ai, 5),
        row('p-nrc-af', 'Atrial fibrillation ablation trial', 'Nature Reviews Cardiology', PUB, cardio, 6),
        row('p-nat-mat', 'Quantum materials synthesis methods', 'Nature', PUB, other, 7),
        row('p-ncomms-chem', 'Polymer surface chemistry methods', 'Nature Communications', PUB, other, 8),
        row('p-nm-letter', 'Correction: Heart failure outcomes', 'Nature Medicine', PUB, cardio, 4, kind='来信'),
        row('p-circ-hf', 'Heart failure cohort in Circulation', 'Circulation', OTHER_PUB, cardio, 4),
    ]


def in_core_non_minor(rows, publisher=None):
    cardio_tiers = {
        '心血管旗舰顶刊', '心律失常与电生理', '心衰与重症心肌', '冠脉介入与结构',
        '心血管影像与表型', '脑血管与高血压', '心血管综合与其他', '定向专病与团队',
    }
    out = []
    for p in rows:
        if p.get('kind') == '来信' or p['title'].lower().startswith('correction:'):
            continue
        if publisher is not None and p['publisher'] != publisher:
            continue
        if p['clinicalTier'] in cardio_tiers or p['clinicalTier'] == 'AI医疗与数字医学':
            out.append(p)
    return out


FIXTURE = papers()
EXPECTED_LIST = in_core_non_minor(FIXTURE, PUB)
EXPECTED_CORE = in_core_non_minor(FIXTURE)
ALL_PUB = [p for p in FIXTURE if p['publisher'] == PUB]


def fulfill(route, scripts):
    req = route.request
    u = req.url
    path = re.sub(r'^https://[^/]+', '', u).split('?')[0]
    if path.startswith('/api/'):
        return route.fulfill(json={'ok': True, 'found': False, 'canGenerate': False})
    mapping = {
        '/style.css': (ROOT / 'style.css', 'text/css'),
        '/citation-export.js': (ROOT / 'citation-export.js', 'application/javascript'),
        '/journal-tiers.js': (ROOT / 'journal-tiers.js', 'application/javascript'),
        '/app.js': (ROOT / 'app.js', 'application/javascript'),
        '/icon.png': (ROOT / 'icon.png', 'image/png'),
        '/': (ROOT / 'index.html', 'text/html'),
        '/index.html': (ROOT / 'index.html', 'text/html'),
    }
    if path in scripts:
        return route.fulfill(body=scripts[path], content_type='application/javascript')
    if path in mapping:
        file, ctype = mapping[path]
        body = file.read_bytes()
        return route.fulfill(body=body, content_type=ctype)
    raise AssertionError('unexpected request ' + u)


def open_library(page, scripts, width, height):
    page.set_viewport_size({'width': width, 'height': height})
    page.route('**/*', lambda route: fulfill(route, scripts))
    page.goto(ORIGIN + '/?mode=library&view=compact', wait_until='load')
    expect(page.locator('#listTotal')).to_have_text(re.compile(r'共 \d+ 篇'))
    expect(page.locator('#qfScopeBtn')).to_contain_text('心血管+AI')
    expect(page.locator('#qfScopeBtn')).to_contain_text('全部时间')


def publisher_count(pop, name):
    btn = pop.locator('[data-qf-pub="%s"]' % name)
    expect(btn).to_be_visible()
    label = btn.locator('small')
    expect(label).to_have_text(re.compile(r'^\d+$'))
    return int(label.inner_text().strip()), btn


def list_total(page):
    text = page.locator('#listTotal').inner_text().strip()
    m = re.search(r'(\d+)', text)
    assert m, text
    return int(m.group(1))


def run_viewport(page, scripts, width, height, shot_dir):
    open_library(page, scripts, width, height)
    expect(page.locator('#listTotal')).to_have_text('共 %d 篇' % len(EXPECTED_CORE))

    more = page.locator('#qfChipRow [data-qf="more"]')
    expect(more).to_be_visible()
    more.click()
    pop = page.locator('#qfPop')
    expect(pop.get_by_text('更多筛选', exact=True)).to_be_visible()
    count_before, btn = publisher_count(pop, PUB)
    # Same口径 as the list: core lane, all-time, default exclude letters.
    assert count_before == len(EXPECTED_LIST), (
        'publisher count must ignore out-of-lane and minor papers; got %s, expected %s (full-library would be %s)'
        % (count_before, len(EXPECTED_LIST), len(ALL_PUB))
    )
    if shot_dir:
        page.screenshot(path=str(Path(shot_dir) / ('library-more-%sx%s-before-click.png' % (width, height))),
                        full_page=True)

    btn.click()
    # Panel stays open; list and counts update without waiting for close.
    expect(pop.get_by_text('更多筛选', exact=True)).to_be_visible()
    expect(page.locator('#qfSummary')).to_contain_text(PUB)
    expect(page.locator('#listTotal')).to_have_text('共 %d 篇' % len(EXPECTED_LIST))
    count_after, _ = publisher_count(pop, PUB)
    assert count_after == list_total(page) == len(EXPECTED_LIST)
    ids = page.locator('#articlesStream .compact-row[data-paper-id]').evaluate_all(
        'els => els.map(el => el.getAttribute("data-paper-id"))')
    assert sorted(ids) == sorted(p['id'] for p in EXPECTED_LIST), ids
    for excluded in ('p-nat-mat', 'p-ncomms-chem', 'p-nm-letter', 'p-circ-hf'):
        assert excluded not in ids, excluded

    # Study-design options currently close the more panel, but the list updates
    # immediately (no need to confirm or re-open first). Re-open to check counts.
    rct = pop.locator('[data-qf-design="RCT"]')
    expect(rct).to_be_visible()
    rct.click()
    rct_ids = [p['id'] for p in EXPECTED_LIST if p['studyDesign'] == 'RCT']
    expect(page.locator('#listTotal')).to_have_text('共 %d 篇' % len(rct_ids))
    more.click()
    expect(pop.get_by_text('更多筛选', exact=True)).to_be_visible()
    assert list_total(page) == publisher_count(pop, PUB)[0] == len(rct_ids)

    if shot_dir:
        page.screenshot(path=str(Path(shot_dir) / ('library-more-%sx%s-after-click.png' % (width, height))),
                        full_page=True)
    print('viewport %sx%s: list and Nature Portfolio count both %s (full-library would be %s)'
          % (width, height, len(EXPECTED_LIST), len(ALL_PUB)))


def main():
    shot_dir = os.environ.get('SCREENSHOT_DIR')
    if shot_dir:
        Path(shot_dir).mkdir(parents=True, exist_ok=True)
    scripts = {
        '/data/library.js': 'window.LIBRARY=' + __import__('json').dumps({'papers': FIXTURE, 'pdfIds': []}),
        '/data/candidates.js': 'window.FEEDS=' + __import__('json').dumps({'updatedAt': str(TODAY), 'items': []}),
        '/data/source-health.js': 'window.SOURCE_HEALTH={sources:[]}',
        '/data/curated.js': 'window.CURATED=[]',
        '/data/quicklooks.js': 'window.QUICKLOOKS={}',
    }
    chrome = os.environ.get('CHROMIUM_PATH') or '/usr/bin/google-chrome'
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
    print('Library more-filters: both viewports checked')


if __name__ == '__main__':
    main()
