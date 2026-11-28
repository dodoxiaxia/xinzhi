'use strict';
// 政策 B 前端下载边界（匿名访客隐藏站内下载、仅提供出版社链接；维护者模式直接显示「内部下载」链接，无口令弹窗、无 PDF_SIGNED_LINK）。
// 离线浏览器测试：假后端 + 合成数据，不连任何真实服务、不用真实口令。
const fs = require('fs'), path = require('path'), assert = require('assert'), crypto = require('crypto');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'https://dl-inline.invalid';
const DOI = '10.1234/inline.dl', ENC = encodeURIComponent(DOI);
const paperId = 'doi-' + crypto.createHash('sha256').update(DOI).digest('hex').slice(0, 16);
const staticPaper = { id: 'static-lib-1', doi: '10.1234/static.lib', title: 'Static library paper title', journal: 'Circulation', date: '2026-09-17', datePrecision: 'day' };
const paper = { id: paperId, doi: DOI, title: 'Inline download clinical title', journal: 'Nature Medicine', date: '2026-09-18', datePrecision: 'day',
  dateBasis: 'Crossref published-online', ingestedAt: '2026-10-07T08:00:00Z', metadataStatus: 'external_bibliography_checked', fulltextStatus: 'available' };
const ANON_URL = '/?mode=library&lane=all&range=all&maintainer=0';
const MAINT_URL = '/?mode=library&lane=all&range=all&maintainer=1';
const CARD_LINK = '#articlesStream [data-paper-id="' + paperId + '"] a[data-ft-download]';
const STATIC_LINK = '#articlesStream [data-paper-id="' + staticPaper.id + '"] a[data-ft-download]';
const STATIC_CHECK = '#articlesStream [data-paper-id="' + staticPaper.id + '"] a[data-ft-check]';

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [], requests = [], posts = [];
  page.on('pageerror', e => errors.push(e.message));

  await context.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    requests.push(req.url());
    if (req.method() === 'POST') posts.push(u.pathname);
    if (u.origin === 'https://www.ebi.ac.uk') return route.fulfill({ json: { hitCount: 0, resultList: { result: [] } } });
    if (u.origin !== origin) { errors.push('Unexpected origin ' + u.origin); return route.abort(); }
    if (u.pathname === '/api/ai' && u.searchParams.get('task') === 'status') {
      return route.fulfill({ json: { ok: true, canGenerate: false } });
    }
    if (u.pathname === '/api/library') {
      if (u.searchParams.has('doi')) return route.fulfill({ json: { ok: true, found: true, paper, status: 'available' } });
      return route.fulfill({ json: { ok: true, papers: [paper], jobs: [] } });
    }
    if (u.pathname === '/api/fulltext' || u.pathname === '/api/pdf') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Access protected endpoint</body></html>' });
    }
    if (u.pathname.startsWith('/api/')) return route.fulfill({ json: { ok: true, found: false, canGenerate: false } });
    const assets = {
      '/data/library.js': 'window.LIBRARY=' + JSON.stringify({ papers: [staticPaper], pdfIds: [] }),
      '/data/candidates.js': 'window.FEEDS=' + JSON.stringify({ items: [] }) + ';window.RADAR=' + JSON.stringify({ rows: [], jn: [], pub: [], tier: [], design: [], tag: [] }),
      '/data/curated.js': 'window.CURATED=[]', '/data/quicklooks.js': 'window.QUICKLOOKS={items:{}}',
      '/data/source-health.js': 'window.SOURCE_HEALTH=' + JSON.stringify({ sources: [] })
    };
    if (assets[u.pathname]) return route.fulfill({ body: assets[u.pathname], contentType: 'application/javascript' });
    const file = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
    if (['index.html', 'app.js', 'journal-tiers.js', 'citation-export.js', 'journal-metrics.js', 'style.css', 'icon.png'].includes(file)) {
      return route.fulfill({ body: fs.readFileSync(path.join(root, file)), contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html' });
    }
    return route.fulfill({ status: 404, body: '' });
  });

  async function open(url, ready) {
    const status = page.waitForResponse(r => r.url().includes('task=status'));
    await page.goto(origin + url);
    await status;
    await page.locator(ready).first().waitFor();
  }
  const newTab = async trigger => {
    const [tab] = await Promise.all([context.waitForEvent('page'), trigger]);
    await tab.waitForURL(/\/api\/(fulltext|pdf)\?/);
    return tab;
  };

  try {
    // ---------- 1. 匿名访客：无站内下载按钮/口令框/可下载徽标，保留出版社外链与说明 ----------
    await open(ANON_URL, '#articlesStream article[data-paper-id="' + paperId + '"]');
    assert.equal(await page.locator('#articlesStream a[data-ft-download], a[data-ft-download]:visible').count(), 0, '匿名视图无可见站内下载按钮');
    assert.equal(await page.locator('form[data-ft-dl-form], #drawerPdfForm').count(), 0, '无签名短链下载口令表单');
    assert.equal(await page.locator('.ft-badge-ready').count(), 0, '匿名视图无 .ft-badge-ready 徽标');
    const anonCard = page.locator('#articlesStream article[data-paper-id="' + paperId + '"]');
    const anonCardText = await anonCard.innerText();
    assert(!anonCardText.includes('下载 PDF') && !anonCardText.includes('全文可下载') && !anonCardText.includes('输入全文口令'));
    assert(anonCardText.includes('官网原文 ↗'));
    assert((await anonCard.textContent()).includes('需实名登录'));
    assert((await anonCard.textContent()).includes('公开页仅提供出版社链接'));

    // 匿名 DOI 搜索视图直接展示完整中文说明与官网外链
    await open('/?mode=library&lane=all&maintainer=0&q=' + ENC, '.ft-status.ft-ready');
    const anonDoiText = await page.locator('.ft-status.ft-ready').innerText();
    assert(anonDoiText.includes('公开页仅提供出版社链接；需实名登录后下载站内全文 PDF。') && anonDoiText.includes('官网原文 ↗'));
    assert.equal(await page.locator('#articlesStream a[data-ft-download]').count(), 0);

    await open(ANON_URL, '#articlesStream article[data-paper-id="' + paperId + '"]');

    await page.locator('#articlesStream [data-paper-id="' + paperId + '"] [data-action="open-drawer"]').first().click();
    await page.locator('#readerDrawer.open').waitFor();
    assert.equal(await page.locator('#drawerPdfLink').isVisible(), false, '匿名阅读面板隐藏 #drawerPdfLink');
    assert.equal(await page.locator('#drawerExternalLink').isVisible(), true, '匿名阅读面板保留出版社外链');
    assert.equal(await page.locator('#drawerExternalLink').evaluate(el => el.classList.contains('is-prominent')), true, '匿名阅读面板突出展示出版社外链');
    assert((await page.locator('#drawerFulltext').innerText()).includes('公开页仅提供出版社链接'));
    await page.locator('#drawerCloseBtn').click();

    // ---------- 2. 维护者视图：DOI_FULLTEXT 已核验条目显示「内部下载」；pdfIds 为空时静态题录显示「查询内部全文」，均无口令框 ----------
    await open(MAINT_URL, CARD_LINK);
    assert.equal(await page.locator('form[data-ft-dl-form], #drawerPdfForm').count(), 0, '维护者视图也无下载口令框');
    assert.equal((await page.locator(CARD_LINK).innerText()).trim(), '内部下载');
    assert.equal(await page.locator(CARD_LINK).getAttribute('target'), '_blank');
    assert((await page.locator(CARD_LINK).getAttribute('rel')).includes('noopener'));
    assert.equal(await page.locator(CARD_LINK).getAttribute('title'), '需实名登录后下载；仅内部成员可用');
    assert.equal(await page.locator(CARD_LINK).getAttribute('href'), '/api/fulltext?doi=' + ENC);

    assert.equal(await page.locator(STATIC_LINK).count(), 0, 'pdfIds 为空时静态题录不直接显示内部下载');
    assert.equal((await page.locator(STATIC_CHECK).innerText()).trim(), '查询内部全文');
    assert.equal(await page.locator(STATIC_CHECK).getAttribute('href'), '/api/pdf?id=' + staticPaper.id);

    let tab = await newTab(page.locator(CARD_LINK).click());
    assert(tab.url().includes('/api/fulltext?doi=' + ENC), '点击内部下载直跳 /api/fulltext');
    await tab.close();

    // ---------- 3. DOI 搜索视图（维护者） ----------
    await open('/?mode=library&lane=all&maintainer=1&q=' + ENC, '.ft-status.ft-ready a[data-ft-download]');
    assert.equal((await page.locator('.ft-status.ft-ready a[data-ft-download]').innerText()).trim(), '内部下载');
    assert.equal(await page.locator('.ft-status.ft-ready a[data-ft-download]').getAttribute('href'), '/api/fulltext?doi=' + ENC);

    // ---------- 4. 维护者阅读面板 + 390px 手机视口 ----------
    await page.setViewportSize({ width: 390, height: 844 });
    await open(MAINT_URL, CARD_LINK);
    assert((await page.locator(CARD_LINK).boundingBox()).height >= 44, '卡片内部下载按钮触控高度 ≥44');
    await page.locator('#articlesStream [data-paper-id="' + paperId + '"] [data-action="open-drawer"]').first().click();
    await page.locator('#drawerPdfLink').waitFor();
    assert.equal((await page.locator('#drawerPdfLink').innerText()).trim(), '内部下载');
    assert.equal(await page.locator('#drawerPdfLink').getAttribute('href'), '/api/fulltext?doi=' + ENC);
    assert.equal(await page.locator('#drawerPdfLink').getAttribute('title'), '需实名登录后下载；仅内部成员可用');
    assert((await page.locator('#drawerPdfLink').boundingBox()).height >= 44, '阅读台内部下载按钮触控高度 ≥44');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '390px 视口无横向溢出');
    tab = await newTab(page.locator('#drawerPdfLink').click());
    assert(tab.url().includes('/api/fulltext?doi=' + ENC), '阅读台内部下载直跳 /api/fulltext');
    await tab.close();

    assert.equal(posts.length, 0, '不发送任何 POST 口令换短链请求');
    assert(!requests.some(url => url.includes('link=1')), '绝不发 link=1 请求');
    assert.deepEqual(errors, []);
    console.log('Policy B download boundary UI checks passed (anonymous public-link-only, maintainer direct internal links, drawer, 390px mobile).');
  } finally { await context.close(); await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
