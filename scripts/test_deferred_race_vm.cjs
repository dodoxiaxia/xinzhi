'use strict';
// Offline Node VM regression tests for deferred loading race conditions:
// 1. Blocker 1: Abstract source attribution & reading-mode notes independent of arrival order (RSS short blurb & Crossref).
// 2. Blocker 2: studyBoxHtml() reuses readerAbstractState() for feeds pending / error retry states.
// 3. Blocker 3: Weekly board search includes lightweight quicklooks index (title_zh) without loading body shards.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

function extractSection(startMarker, endMarker) {
  const start = appSrc.indexOf(startMarker);
  assert(start >= 0, 'Missing section marker: ' + startMarker);
  const end = endMarker ? appSrc.indexOf(endMarker, start) : appSrc.length;
  assert(end > start, 'Missing end marker: ' + endMarker);
  return appSrc.slice(start, end);
}

function extractFn(name) {
  const single = appSrc.match(new RegExp('^  (?:async )?function ' + name + '\\([^\\n]*\\}\\s*$', 'm'));
  if (single) return single[0];
  const multi = appSrc.match(new RegExp('^  (?:async )?function ' + name + '\\([^\\n]*\\n[\\s\\S]*?\\n  \\}', 'm'));
  assert(multi, 'Missing function ' + name + ' in app.js');
  return multi[0];
}

function extractConstOrLet(declPrefix) {
  const escaped = declPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = appSrc.match(new RegExp('^  ' + escaped + '[^;]*;', 'm'));
  assert(m, 'Missing declaration: ' + declPrefix);
  return m[0];
}

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach(c => set.add(c)),
    remove: (...cls) => cls.forEach(c => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    contains: c => set.has(c),
  };
}

function makeSimpleEl(extra = {}) {
  return {
    innerHTML: '',
    textContent: '',
    href: '',
    hidden: false,
    disabled: false,
    scrollTop: 0,
    dataset: {},
    className: '',
    title: '',
    parentElement: null,
    classList: makeClassList(),
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    contains() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(child) { if (child) child.parentElement = this; return child; },
    prepend(child) { if (child) child.parentElement = this; return child; },
    remove() { this.parentElement = null; },
    ...extra,
  };
}

function parseRegionDivs(html) {
  const out = [];
  const prefix = '<div class="drawer-region" data-drawer-region="';
  let pos = 0;
  while (pos < html.length) {
    const start = html.indexOf(prefix, pos);
    if (start < 0) break;
    const keyStart = start + prefix.length;
    const keyEnd = html.indexOf('">', keyStart);
    assert(keyEnd > keyStart, 'Malformed drawer-region start');
    const key = html.slice(keyStart, keyEnd);
    let idx = keyEnd + 2;
    let depth = 1;
    while (idx < html.length && depth > 0) {
      const nextOpen = html.indexOf('<div', idx);
      const nextClose = html.indexOf('</div>', idx);
      assert(nextClose >= 0, 'Unclosed drawer-region div for ' + key);
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++;
        idx = nextOpen + 4;
      } else {
        depth--;
        if (depth === 0) {
          out.push([key, html.slice(keyEnd + 2, nextClose)]);
          pos = nextClose + 6;
          break;
        }
        idx = nextClose + 6;
      }
    }
  }
  return out;
}

function makeRegionEl(bodyEl, key, html = '') {
  const region = makeSimpleEl({
    className: 'drawer-region',
    dataset: { drawerRegion: key },
    _html: '',
    _absReader: null,
    remove() {
      const idx = bodyEl._regions.indexOf(this);
      if (idx >= 0) bodyEl._regions.splice(idx, 1);
      this.parentElement = null;
    },
    querySelector(sel) {
      if (sel === '.abstract-reader' && this._html.includes('abstract-reader')) {
        return this._absReader;
      }
      return null;
    },
    querySelectorAll() { return []; },
  });
  Object.defineProperty(region, 'innerHTML', {
    get() { return this._html; },
    set(v) {
      this._html = String(v || '');
      let noteEl = null;
      this._absReader = {
        prepend(child) { noteEl = child; child.parentElement = this; },
        querySelector(sel) {
          if (sel === ':scope > .reading-content-note') return noteEl;
          return null;
        },
        get noteText() { return noteEl && !noteEl.hidden ? noteEl.textContent : ''; },
        get noteElement() { return noteEl; },
      };
    },
  });
  region.innerHTML = html;
  return region;
}

function makeDrawerBody() {
  const body = makeSimpleEl({
    _regions: [],
    insertBefore(el, ref) {
      el.parentElement = this;
      const old = this._regions.indexOf(el);
      if (old >= 0) this._regions.splice(old, 1);
      if (!ref) {
        this._regions.push(el);
      } else {
        const idx = this._regions.indexOf(ref);
        if (idx >= 0) this._regions.splice(idx, 0, el);
        else this._regions.push(el);
      }
      return el;
    },
    appendChild(el) {
      return this.insertBefore(el, null);
    },
    querySelector(sel) {
      const m = String(sel).match(/\[data-drawer-region="([^"]+)"\]/);
      if (m) return this._regions.find(r => r.dataset.drawerRegion === m[1]) || null;
      if (sel === '[data-drawer-region]') return this._regions[0] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-drawer-region]') return this._regions.slice();
      return [];
    },
  });
  Object.defineProperty(body, 'innerHTML', {
    get() {
      return this._regions
        .map(r => `<div class="drawer-region" data-drawer-region="${r.dataset.drawerRegion}">${r.innerHTML}</div>`)
        .join('');
    },
    set(v) {
      this._regions = parseRegionDivs(String(v || '')).map(([k, h]) => makeRegionEl(this, k, h));
    },
  });
  return body;
}

function createHarness({
  tier1Feeds,
  feedsOrderTotal,
  feedsOrderAt,
  tier1Quicklooks = {},
  tier1Pregenerated = {},
  partsManifest,
  readingMode = false,
  mode = 'curated',
  search = '',
  fixedNow = Date.parse('2026-11-28T06:00:00Z'),
  translateCache = {},
}) {
  const inserted = [];
  const removed = [];
  const fetchCalls = [];
  const drawerBody = makeDrawerBody();
  const ftStatus = makeSimpleEl();
  const ftSection = makeSimpleEl({
    querySelector: sel => (String(sel).includes('data-drawer-ft-status') ? ftStatus : null),
  });
  const drawerClasses = readingMode ? ['reading-mode'] : [];
  const nodes = {
    '#readerDrawer': makeSimpleEl({ classList: makeClassList(drawerClasses) }),
    '#drawerBackdrop': makeSimpleEl(),
    '#drawerJournalBadges': makeSimpleEl(),
    '#drawerBody': drawerBody,
    '#drawerHuddleToggleBtn': makeSimpleEl(),
    '#drawerCopyShareBtn': makeSimpleEl(),
    '#drawerExternalLink': makeSimpleEl(),
    '#drawerInstitutionLink': makeSimpleEl(),
    '#drawerInstitutionLoginLink': makeSimpleEl(),
    '#drawerPdfLink': makeSimpleEl(),
    '#drawerPdfForm': makeSimpleEl(),
    '#drawerCloseBtn': makeSimpleEl(),
    '#drawerFulltext': ftSection,
    '#readingTocNav': makeSimpleEl(),
    '#weeklyAuto': makeSimpleEl(),
    '#weeklyPaneBoardCount': makeSimpleEl(),
    '#huddleModalBackdrop': makeSimpleEl(),
  };
  const resolveSel = sel => {
    if (nodes[sel]) return nodes[sel];
    if (sel === '#readerDrawer.open') return nodes['#readerDrawer'].classList.contains('open') ? nodes['#readerDrawer'] : null;
    if (sel === '#readerDrawer.reading-mode') return nodes['#readerDrawer'].classList.contains('reading-mode') ? nodes['#readerDrawer'] : null;
    if (sel === '#huddleModalBackdrop.open') return nodes['#huddleModalBackdrop'].classList.contains('open') ? nodes['#huddleModalBackdrop'] : null;
    const regionMatch = String(sel).match(/^#drawerBody \[data-drawer-region="([^"]+)"\]$/);
    if (regionMatch) return drawerBody.querySelector(`[data-drawer-region="${regionMatch[1]}"]`);
    return null;
  };

  const windowObj = {
    XINZHI_PARTS: { v: 1, parts: partsManifest },
    FEEDS: {
      updatedAt: '2026-11-28T04:00:00Z',
      windowDays: 14,
      items: JSON.parse(JSON.stringify(tier1Feeds)),
      order: { total: feedsOrderTotal, at: feedsOrderAt.slice() },
    },
    LIBRARY: { generatedAt: '2026-11-28T04:00:00Z', papers: [], pdfIds: [], deferred: true },
    SOURCE_HEALTH: { checkedAt: '2026-11-28T04:00:00Z', sources: [], deferred: true },
    CURATED: [],
    QUICKLOOKS: JSON.parse(JSON.stringify(tier1Quicklooks)),
    PREGENERATED: JSON.parse(JSON.stringify(tier1Pregenerated)),
    DEEP_READINGS: { items: [] },
  };

  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }

  const ctx = vm.createContext({
    Date: FixedDate,
    Intl,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Math,
    Promise,
    Error,
    AbortController,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    decodeURIComponent,
    esc,
    fetch: (url, options = {}) => {
      const method = (options && options.method) || 'GET';
      fetchCalls.push({ url: String(url), method, options });
      if (String(url).startsWith('/api/ai?task=translate&k=')) {
        const key = decodeURIComponent(String(url).slice('/api/ai?task=translate&k='.length));
        if (translateCache && Object.prototype.hasOwnProperty.call(translateCache, key)) {
          return Promise.resolve({ json: async () => ({ ok: true, found: true, tr: translateCache[key] }) });
        }
        return Promise.resolve({ json: async () => ({ ok: true, found: false, tr: null }) });
      }
      return Promise.resolve({ json: async () => ({ ok: true, found: false }) });
    },
    window: windowObj,
    FEEDS: windowObj.FEEDS,
    LIBRARY: windowObj.LIBRARY,
    CURATED: windowObj.CURATED,
    HEALTH: windowObj.SOURCE_HEALTH,
    STATIC_DOI_PAPERS: [],
    DOI_FULLTEXT: new Map(),
    DOI_JOBS: new Map(),
    PDF_LIBRARY_IDS: new Set(),
    allPapersMap: new Map(),
    state: {
      mode,
      search,
      reading: '',
      weeklyPane: 'board',
      weeklyCat: '',
      viewMode: 'cards',
      activeDrawerPaper: null,
      huddle: [],
      day: '',
      sort: 'date',
      lane: 'core',
      range: '14d',
      minor: false,
      favoritesOnly: false,
      favoriteJournals: [],
      excludeCaseReports: false,
    },
    urlParams: { get: () => null, has: () => false },
    activeDeepReadingId: '',
    _maxDateCache: null,
    lastFocus: null,
    OVERLAY_PUSHED: new Set(),
    $: resolveSel,
    $$: () => [],
    document: {
      activeElement: null,
      body: makeSimpleEl(),
      head: { appendChild: el => inserted.push(el) },
      createElement: tag => {
        const node = makeSimpleEl({
          tagName: String(tag).toUpperCase(),
          src: '',
          async: false,
          onload: null,
          onerror: null,
          remove() { removed.push(this); },
        });
        return node;
      },
      querySelector: resolveSel,
      querySelectorAll: () => [],
    },
    expandRadar: () => {},
    updateHeaderBadges: () => {},
    updateHuddleCounter: () => {},
    captureFtFormSnapshots: () => [],
    restoreFtFormSnapshots: () => {},
    renderStream: () => {},
    renderSidebarFilters: () => {},
    renderDailyDeepRead: () => {},
    renderNextCandidates: () => {},
    renderSourcesHealth: () => {},
    openHuddleModal: () => {},
    openDeepReading: () => {},
    renderQuickFilters: () => {},
    matchesQuickFilters: () => true,
    dailyReadingList: () => [],
    journalMetricBadge: () => '',
    journalMetricDetails: () => '',
    doiStatusBlock: () => '',
    pdfDownloadLink: () => '',
    fulltextStatusHtml: () => '<p>全文暂未获取</p>',
    pdfDownloadUrl: () => '',
    resetDlForm: () => {},
    pushOverlay: () => {},
    aiApiCheck: () => {},
    studyCheck: () => {},
    fetchPublicAbstract: () => new Promise(() => {}),
    syncReadingProgress: () => {},
    scheduleReadingRefresh: () => {},
    studyResultOf: (rec, task) => (rec && rec[task] && rec[task].papers ? rec[task] : null),
  });

  // 00-core-data helpers
  vm.runInContext([
    extractConstOrLet('const KIND_MAP ='),
    extractConstOrLet('const MINOR_RE ='),
    extractFn('normalizePaper'),
    extractConstOrLet('const SEARCH_APOSTROPHES ='),
    extractConstOrLet('const SEARCH_QUOTES ='),
    extractFn('foldSearch'),
    extractConstOrLet('const ZH_EN ='),
    extractConstOrLet('const zhTerms ='),
    extractFn('queryMatches'),
    extractFn('exactDoi'),
  ].join('\n'), ctx);

  // 02-lanes helpers
  vm.runInContext(
    extractSection('  // ==== src/app/02-lanes.js', '  // ==== src/app/03-ai.js'),
    ctx
  );

  // 01-state-helpers + 04-filters needed helpers
  vm.runInContext([
    extractFn('getPublisherClass'),
    extractFn('isInternalSourceName'),
    extractFn('cardJournalName'),
    extractFn('huddleStarSvg'),
    extractFn('cardTakeaway'),
    extractFn('cardSideActionsHtml'),
    extractFn('authorAffilHtml'),
    extractFn('getDesignClass'),
    extractFn('prioritizedDesign'),
    extractFn('designBadgeHtml'),
    extractFn('publicationStatusHtml'),
    extractFn('hasAbstract'),
    extractFn('abstractMayBeIncomplete'),
    extractFn('datePrecision'),
    extractFn('dateLabel'),
    extractConstOrLet('const BJ_FMT ='),
    extractConstOrLet('let _bj ='),
    extractFn('beijingToday'),
    extractFn('safeSourceUrl'),
    extractFn('officialArticleUrl'),
    extractFn('fulltextState'),
    extractFn('contentDate'),
    extractFn('paperSearchText'),
    extractFn('matchesQuery'),
    extractFn('specialSearchStatus'),
  ].join('\n'), ctx);

  // 03-ai helpers needed for translation/study
  vm.runInContext([
    extractFn('aiRequest'),
    extractFn('aiRun'),
    extractFn('paperTask'),
    extractFn('rerenderReader'),
    extractFn('aiWaitingMessage'),
    extractConstOrLet('const LIVE_TR ='),
    extractConstOrLet('const trKeyOf ='),
    extractFn('validTranslation'),
    extractFn('hydratePreGenerated'),
    extractFn('trCheck'),
    extractConstOrLet('const STUDY_RESULTS ='),
    extractFn('studyKey'),
    extractFn('studyIds'),
    extractFn('studyRows'),
    extractFn('studyFieldHtml'),
    extractFn('studySourceHtml'),
    extractFn('studyMetaHtml'),
    extractFn('studyChecklistHtml'),
    extractFn('studyResultHtml'),
    extractFn('studyBoxHtml'),
  ].join('\n'), ctx);

  // 00z-deferred-parts (whole section)
  vm.runInContext(
    extractSection('  // ==== src/app/00z-deferred-parts.js', '  // ==== src/app/01-state-helpers.js'),
    ctx
  );

  // 06-reader + 06b-reading-mode helpers
  vm.runInContext([
    extractFn('readerAbstractState'),
    extractFn('openReaderDrawer'),
    extractConstOrLet('let drawerRegionHtml ='),
    extractFn('renderDrawerRegions'),
    extractFn('openBodyOnly'),
    extractFn('readingRegion'),
    extractFn('setReadingNote'),
    extractFn('refreshReadingContent'),
  ].join('\n'), ctx);

  // 09-weekly helpers
  vm.runInContext([
    extractFn('weeklyPublicationDate'),
    extractFn('weeklyPublicationWindow'),
    extractConstOrLet('const WEEKLY_CATEGORIES ='),
    extractFn('weeklyCategoryOf'),
    extractFn('weeklyReadingIds'),
    extractFn('weeklyCard'),
    extractFn('weeklyRow'),
    extractFn('weeklyTitleCountText'),
    extractFn('renderWeeklyAuto'),
  ].join('\n'), ctx);

  // Register initial tier-1 papers in allPapersMap like 00-core-data/07 does
  vm.runInContext(`
    FEEDS.items.forEach(p => { normalizePaper(p); if (p && p.id) allPapersMap.set(p.id, p); });
    this.__test = {
      openReaderDrawer,
      refreshReadingContent,
      readerAbstractState,
      studyBoxHtml,
      renderWeeklyAuto,
      neededParts,
      priorityParts,
      loadPart,
      retryParts,
      ensurePartLoading,
      pumpPartQueue,
      prioritizeParts,
      startDeferredParts,
      partQueue,
      getInFlight: () => inFlight,
      MAX_IN_FLIGHT,
      matchesQuery,
      quicklookOf,
      quicklookFullOf,
      PART_STATE,
      QUICKLOOK_META,
      QUICKLOOK_SHARDS,
      LIVE_TR,
      trKeyOf,
      trCheck,
      state,
      FEEDS,
    };
  `, ctx);

  async function flushAsync() {
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  function snapshotDrawer() {
    const regions = {};
    for (const r of drawerBody._regions) {
      regions[r.dataset.drawerRegion] = r.innerHTML;
    }
    const absReader = drawerBody.querySelector('[data-drawer-region="abstract"]')?.querySelector('.abstract-reader');
    return {
      fullHtml: drawerBody.innerHTML,
      regions,
      readingNote: absReader ? absReader.noteText : '',
    };
  }

  return {
    ctx,
    windowObj,
    nodes,
    drawerBody,
    inserted,
    removed,
    fetchCalls,
    flushAsync,
    api: ctx.__test,
    snapshotDrawer,
  };
}

let assertions = 0;
function ok(cond, msg) {
  assert(cond, msg);
  assertions++;
}
function eq(a, b, msg) {
  assert.strictEqual(a, b, msg);
  assertions++;
}

// =============================================================================
// 1. Blocker 1: Both arrival orders produce identical drawer HTML & reading-mode note
// =============================================================================
async function main() {
{
  const rssPaperBase = {
    id: 'rss-89ce1e27a4f515d4',
    doi: '10.1093/eurjpc/zwag591',
    pmid: '43075921',
    autoPick: { d: '2026-11-24', r: 5 },
    basis: 'RSS 元数据 · 待编辑核验',
    abstractStatus: 'available',
    hasDraft: false,
    title: 'Association of Cardiac Rehabilitation with Mortality after Aortic Valve Replacement (TAVI/SAVR): A Systematic Review and Meta-analysis',
    journal: 'European journal of preventive cardiology',
    cleanJournal: 'European Journal of Preventive Cardiology',
    publisher: 'Oxford (EHJ)',
    date: '2026-11-24T00:00:00+00:00',
    datePrecision: 'day',
  };
  const rssPatch = {
    summary: 'CONCLUSION: Participation in CR after TAVI/SAVR is associated with a lower risk of all-cause mortality. Future studies should focus on optimal timing and delivery of CR programmes in this patient population.',
    authors: ['Doe J', 'Smith A'],
    affiliations: ['Department of Cardiology'],
  };
  const rssQl = {
    title_zh: '心脏康复与主动脉瓣置换术后（TAVI/SAVR）死亡率的关联：系统综述与荟萃分析',
    one_line: 'TAVI/SAVR术后参加心脏康复与全因死亡风险降低相关（HR 0.59）。',
    design: '系统综述与荟萃分析',
    limits: '纳入研究存在一定异质性。',
    why_read: '为瓣膜置换术后心脏康复提供定量依据。',
    findings: [{ text: '全因死亡率降低', quote: 'Participation in CR after TAVI/SAVR is associated with a lower risk of all-cause mortality.' }],
    abstract: 'Aims: To evaluate the association of cardiac rehabilitation with mortality after aortic valve replacement. ' + 'x'.repeat(1700),
    pmid: '43075921',
    abstractSource: 'Europe PMC',
    abstractSourceUrl: 'https://europepmc.org/article/MED/43075921',
  };

  const crossrefPaperBase = {
    id: 'crossref-4c71895fca0e48b8',
    doi: '10.1161/circulationaha.126.081043',
    autoPick: { d: '2026-11-24', r: 2 },
    basis: 'Crossref 期刊增量 · 待核验',
    abstractStatus: 'structured',
    hasDraft: false,
    title: 'Low Ventricular Chamber Stiffness Identifies a High-Risk Eccentric Remodeling Phenotype in the Fontan Circulation: A FORCE Registry Analysis',
    journal: 'Circulation',
    cleanJournal: 'Circulation',
    publisher: 'AHA (Circulation)',
    date: '2026-11-24T00:00:00+00:00',
    datePrecision: 'day',
  };
  const crossrefPatch = {
    summary: 'BACKGROUND:: Rising end-diastolic pressure in patients with a Fontan circulation has led to the hypothesis that circulatory dysfunction is driven by stiffness.',
    abstractSections: [
      { label: 'BACKGROUND:', text: 'Rising end-diastolic pressure in patients with a Fontan circulation has led to the hypothesis that circulatory dysfunction is driven by stiffness.' },
      { label: 'METHODS:', text: 'We analyzed FORCE registry patients who underwent cardiac magnetic resonance and catheterization.' },
      { label: 'RESULTS:', text: 'Low ventricular chamber stiffness identified an eccentric remodeling phenotype associated with adverse events.' },
      { label: 'CONCLUSIONS:', text: 'Eccentric dilation rather than stiffness defines high-risk Fontan physiology.' },
    ],
    authors: ['Rathod RH'],
  };
  const crossrefQl = {
    title_zh: '低心室腔僵硬度识别Fontan循环中高危的离心性重构表型：FORCE注册研究分析',
    one_line: 'Fontan患者心室腔僵硬度偏低而非偏高与不良预后相关，提示离心性扩张重构表型才是高危特征。',
    design: '多中心注册队列研究',
    limits: '回顾性注册研究可能存在选择偏倚。',
    why_read: '修正传统对Fontan循环舒张僵硬的认知。',
    findings: [{ text: '低僵硬度对应离心性重构', quote: 'Low ventricular chamber stiffness identified an eccentric remodeling phenotype.' }],
    abstract: 'BACKGROUND: Rising end-diastolic pressure in patients with a Fontan circulation... ' + 'y'.repeat(2200),
    pmid: '43099999',
    abstractSource: 'Europe PMC',
    abstractSourceUrl: 'https://europepmc.org/article/MED/43099999',
  };

  async function runOrder({ paperBase, patch, ql, order, openBeforeParts, translateCache = {} }) {
    const manifest = {
      feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
      quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
      pregenerated: { src: 'assets/data-pregenerated.cccccccccccc.js' },
    };
    const shardSrc = 'assets/data-quicklooks-0.dddddddddddd.js';
    const doiKey = paperBase.doi.toLowerCase();
    const h = createHarness({
      tier1Feeds: [paperBase],
      feedsOrderTotal: 1,
      feedsOrderAt: [0],
      partsManifest: manifest,
      readingMode: true,
      translateCache,
    });
    const livePaper = h.api.FEEDS.items[0];
    const deliverQuicklooks = () => {
      h.windowObj.XINZHI_PART('quicklooks', {
        shards: { '0': shardSrc },
        items: { [doiKey]: { s: '0', title_zh: ql.title_zh, one_line: ql.one_line, hasAbstract: true } },
      });
      h.windowObj.XINZHI_PART('quicklooks-0', {
        items: { [doiKey]: ql },
      });
    };
    const deliverFeeds = () => {
      h.windowObj.XINZHI_PART('feeds', {
        items: [],
        at: [],
        patch: { '0': patch },
      });
    };
    h.windowObj.XINZHI_PART('pregenerated', { items: {} });

    if (openBeforeParts) {
      h.nodes['#readerDrawer'].classList.add('open');
      h.api.openReaderDrawer(livePaper);
      await h.flushAsync();
      if (order === 'ql-first') {
        deliverQuicklooks();
        await h.flushAsync();
        deliverFeeds();
      } else {
        deliverFeeds();
        await h.flushAsync();
        deliverQuicklooks();
      }
    } else {
      if (order === 'ql-first') {
        deliverQuicklooks();
        h.nodes['#readerDrawer'].classList.add('open');
        h.api.openReaderDrawer(livePaper);
        await h.flushAsync();
        deliverFeeds();
      } else {
        deliverFeeds();
        h.nodes['#readerDrawer'].classList.add('open');
        h.api.openReaderDrawer(livePaper);
        await h.flushAsync();
        deliverQuicklooks();
      }
    }
    await h.flushAsync();
    h.api.refreshReadingContent();
    return {
      ...h.snapshotDrawer(),
      fetchCalls: h.fetchCalls,
      liveTr: h.api.LIVE_TR,
    };
  }

  for (const openBeforeParts of [false, true]) {
    const rssQlFirst = await runOrder({ paperBase: rssPaperBase, patch: rssPatch, ql: rssQl, order: 'ql-first', openBeforeParts });
    const rssFeedsFirst = await runOrder({ paperBase: rssPaperBase, patch: rssPatch, ql: rssQl, order: 'feeds-first', openBeforeParts });

    eq(rssQlFirst.fullHtml, rssFeedsFirst.fullHtml, `RSS short-blurb drawer HTML identical regardless of arrival order (openBeforeParts=${openBeforeParts})`);
    eq(rssQlFirst.readingNote, 'RSS 短讯，非完整公开摘要', `RSS short-blurb keeps reading-mode RSS note when quicklooks arrives first (openBeforeParts=${openBeforeParts})`);
    eq(rssFeedsFirst.readingNote, 'RSS 短讯，非完整公开摘要', `RSS short-blurb keeps reading-mode RSS note when feeds arrives first (openBeforeParts=${openBeforeParts})`);
    ok(!rssQlFirst.fullHtml.includes('摘要来自 Europe PMC / PubMed'), 'RSS short-blurb does not misattribute Europe PMC / PubMed');
    ok(rssQlFirst.regions.abstract.includes(rssPatch.summary), 'RSS short-blurb renders feeds summary text');

    const crQlFirst = await runOrder({ paperBase: crossrefPaperBase, patch: crossrefPatch, ql: crossrefQl, order: 'ql-first', openBeforeParts });
    const crFeedsFirst = await runOrder({ paperBase: crossrefPaperBase, patch: crossrefPatch, ql: crossrefQl, order: 'feeds-first', openBeforeParts });

    eq(crQlFirst.fullHtml, crFeedsFirst.fullHtml, `Crossref drawer HTML identical regardless of arrival order (openBeforeParts=${openBeforeParts})`);
    eq(crQlFirst.readingNote, crFeedsFirst.readingNote, `Crossref reading-mode note identical regardless of arrival order (openBeforeParts=${openBeforeParts})`);
    ok(!crQlFirst.fullHtml.includes('摘要来自 Europe PMC / PubMed'), 'Crossref does not falsely attribute Europe PMC / PubMed when quicklooks arrives first');
    ok(crQlFirst.regions.abstract.includes('METHODS:'), 'Crossref preserves structured sections from feeds');
  }

  // Real trCheck() with cached /api/ai?task=translate GET hit on crossref-4c71895fca0e48b8
  const crossrefQlTempPmid = {
    ...crossrefQl,
    pmid: '42663127',
    abstractSourceUrl: 'https://europepmc.org/article/MED/42663127',
  };
  const crossrefTr = {
    title_zh: crossrefQlTempPmid.title_zh,
    abstract_zh: '背景：Fontan 循环患者舒张末压升高。\n方法：分析 FORCE 注册研究队列。\n结果：低心室腔僵硬度识别高危离心性重构表型。\n结论：离心性扩张而非僵硬决定高危表型。',
  };
  const bothKeyCache = {
    'doi:10.1161/circulationaha.126.081043': crossrefTr,
    'pmid:42663127': crossrefTr,
  };
  const doiOnlyCache = {
    'doi:10.1161/circulationaha.126.081043': crossrefTr,
  };
  for (const [cacheLabel, cache] of [['both-keys', bothKeyCache], ['doi-only', doiOnlyCache]]) {
    for (const openBeforeParts of [false, true]) {
      const qlFirst = await runOrder({
        paperBase: crossrefPaperBase,
        patch: crossrefPatch,
        ql: crossrefQlTempPmid,
        order: 'ql-first',
        openBeforeParts,
        translateCache: cache,
      });
      const feedsFirst = await runOrder({
        paperBase: crossrefPaperBase,
        patch: crossrefPatch,
        ql: crossrefQlTempPmid,
        order: 'feeds-first',
        openBeforeParts,
        translateCache: cache,
      });
      for (const [orderLabel, snap] of [['ql-first', qlFirst], ['feeds-first', feedsFirst]]) {
        ok(snap.regions.abstract.includes('data-abs-tab="zh"'), `Crossref shows .abs-tab[data-abs-tab="zh"] (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(snap.regions.abstract.includes('data-abs-panel="zh"'), `Crossref shows .abs-panel[data-abs-panel="zh"] (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(snap.regions.abstract.includes('低心室腔僵硬度识别高危离心性重构表型'), `Crossref renders Chinese abstract text (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(snap.regions.abstract.includes('METHODS:'), `Crossref retains structured English abstract (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(snap.fetchCalls.every(c => c.method === 'GET'), `Crossref trCheck uses strictly zero POST (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(snap.fetchCalls.some(c => c.url === '/api/ai?task=translate&k=doi%3A10.1161%2Fcirculationaha.126.081043'), `Crossref trCheck queries stable DOI key (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        eq(snap.liveTr['pmid:42663127'], undefined, `Temporary PMID does not pollute LIVE_TR (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
        ok(!!snap.liveTr['doi:10.1161/circulationaha.126.081043'], `Stable DOI key stored in LIVE_TR (${cacheLabel}, ${orderLabel}, openBeforeParts=${openBeforeParts})`);
      }
      eq(qlFirst.fullHtml, feedsFirst.fullHtml, `Crossref cached-translation drawer HTML identical across arrival orders (${cacheLabel}, openBeforeParts=${openBeforeParts})`);
    }
  }

  // Real trCheck() re-queries when a paper legitimately transitions to a new stable key (e.g., Europe PMC resolves real pmid)
  {
    const transitionPaper = {
      ...crossrefPaperBase,
      ...crossrefPatch,
    };
    const h = createHarness({
      tier1Feeds: [transitionPaper],
      feedsOrderTotal: 1,
      feedsOrderAt: [0],
      partsManifest: {
        feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
        quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
        pregenerated: { src: 'assets/data-pregenerated.cccccccccccc.js' },
      },
      translateCache: { 'pmid:42663127': crossrefTr },
    });
    h.windowObj.XINZHI_PART('feeds', { items: [], at: [] });
    h.windowObj.XINZHI_PART('quicklooks', { shards: {}, items: {} });
    h.windowObj.XINZHI_PART('pregenerated', { items: {} });
    const live = h.api.FEEDS.items[0];
    h.nodes['#readerDrawer'].classList.add('open');
    h.api.openReaderDrawer(live);
    await h.flushAsync();
    ok(h.fetchCalls.some(c => c.url === '/api/ai?task=translate&k=doi%3A10.1161%2Fcirculationaha.126.081043'), 'initial trCheck queries DOI key');
    ok(!h.snapshotDrawer().regions.abstract.includes('data-abs-tab="zh"'), 'no Chinese tab before real PMID translation hit');
    live.pmid = '42663127';
    h.api.openReaderDrawer(live);
    await h.flushAsync();
    ok(h.fetchCalls.some(c => c.url === '/api/ai?task=translate&k=pmid%3A42663127'), 'trCheck queries new real PMID key after key transition');
    ok(h.snapshotDrawer().regions.abstract.includes('data-abs-tab="zh"'), 'Chinese tab appears after key transition');
    ok(h.snapshotDrawer().regions.abstract.includes('data-abs-panel="zh"'), 'Chinese panel appears after key transition');
    ok(h.fetchCalls.every(c => c.method === 'GET'), 'key transition trCheck strictly zero POST');
  }
}

// =============================================================================
// 2. Blocker 2: studyBoxHtml() reuses readerAbstractState() for feeds pending / error
// =============================================================================
{
  const rssStudyPaper = {
    id: 'rss-91ca8d4093d75b1d',
    doi: '10.3389/fcvm.2026.1974463',
    autoPick: { d: '2026-11-26', r: 4 },
    basis: 'RSS 元数据 · 待编辑核验',
    abstractStatus: 'available',
    hasDraft: false,
    title: 'PCI use in patients with cancer and acute coronary syndromes: a focused systematic review and exploratory meta-analysis',
    journal: 'Frontiers in Cardiovascular Medicine',
    date: '2026-11-26T00:00:00+00:00',
    datePrecision: 'day',
  };
  const h = createHarness({
    tier1Feeds: [rssStudyPaper],
    feedsOrderTotal: 1,
    feedsOrderAt: [0],
    partsManifest: {
      feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
      quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
      pregenerated: { src: 'assets/data-pregenerated.cccccccccccc.js' },
    },
  });
  const livePaper = h.api.FEEDS.items[0];
  h.windowObj.XINZHI_PART('pregenerated', { items: {} });
  h.windowObj.XINZHI_PART('quicklooks', { shards: {}, items: {} });
  h.api.loadPart('feeds');
  eq(h.api.PART_STATE.feeds, 'loading', 'feeds is in-flight');

  const pendingStudyHtml = h.api.studyBoxHtml(livePaper);
  ok(pendingStudyHtml.includes('加载中'), 'studyBoxHtml shows 加载中 while feeds is pending');
  ok(!pendingStudyHtml.includes('暂无公开摘要'), 'studyBoxHtml does not falsely claim 暂无公开摘要 while feeds is pending');

  // Simulate feeds failure -> studyBoxHtml shows retry button including feeds
  h.inserted[0].onerror();
  eq(h.api.PART_STATE.feeds, 'error', 'feeds transitioned to error');
  const failedStudyHtml = h.api.studyBoxHtml(livePaper);
  ok(failedStudyHtml.includes('data-action="retry-part"'), 'studyBoxHtml exposes retry button when feeds failed');
  ok(/data-part="[^"]*\bfeeds\b[^"]*"/.test(failedStudyHtml), 'studyBoxHtml retry button includes feeds part');
  ok(!failedStudyHtml.includes('暂无公开摘要'), 'studyBoxHtml does not falsely claim 暂无公开摘要 when feeds failed');

  // Retry feeds and deliver full summary -> studyBoxHtml transitions out of pending/error
  // verify-allow: 测试被测模块 retryParts() 的 feeds 失败恢复状态，并非重试断言
  h.api.retryParts(['feeds']);
  h.windowObj.XINZHI_PART('feeds', {
    items: [],
    at: [],
    patch: { '0': { summary: 'Background: Acute myocardial infarction (AMI) in patients with cancer. ' + 'z'.repeat(1950) } },
  });
  h.inserted[1].onload();
  const settledStudyHtml = h.api.studyBoxHtml(livePaper);
  ok(!settledStudyHtml.includes('加载中') && !settledStudyHtml.includes('retry-part') && !settledStudyHtml.includes('暂无公开摘要'),
    'studyBoxHtml updates once feeds delivers abstract');
}

// =============================================================================
// 3. Blocker 3: Weekly board search depends on quicklooks index (not body shards)
// =============================================================================
{
  const weeklyTarget = {
    id: 'pmid-43104005',
    doi: '10.1038/s41746-026-03455-y',
    pmid: '43104005',
    weeklyPick: 18,
    weeklyCategory: 'aimed',
    basis: 'PubMed 官方结构化元数据',
    hasDraft: false,
    title: 'Safety and accuracy diverge across deployment conditions in clinical large language models.',
    journal: 'npj Digital Medicine',
    date: '2026-11-27',
    datePrecision: 'day',
  };
  const weeklyOther = {
    id: 'pmid-43109999',
    doi: '10.1000/other-weekly',
    pmid: '43109999',
    weeklyPick: 19,
    weeklyCategory: 'cardio',
    basis: 'PubMed 官方结构化元数据',
    hasDraft: false,
    title: 'Atrial fibrillation catheter ablation outcomes.',
    journal: 'Circulation',
    date: '2026-11-27',
    datePrecision: 'day',
  };
  const shardSrc = 'assets/data-quicklooks-0.0123456789ab.js';
  const h = createHarness({
    tier1Feeds: [weeklyTarget, weeklyOther],
    feedsOrderTotal: 2,
    feedsOrderAt: [0, 1],
    tier1Pregenerated: { 'pmid:43104005': { quicklook: null } },
    partsManifest: {
      feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
      quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
    },
    mode: 'weekly',
    search: '出现分化',
  });

  // feeds loaded, quicklooks still idle/loading
  h.windowObj.XINZHI_PART('feeds', { items: [], at: [] });
  const needed = h.api.neededParts();
  ok(needed.includes('quicklooks'), 'weekly search includes quicklooks index in neededParts()');
  ok(!needed.some(p => p.startsWith('quicklooks-')), 'weekly search never requires quicklooks body shards');

  h.api.renderWeeklyAuto();
  const pendingWeeklyHtml = h.nodes['#weeklyAuto'].innerHTML;
  ok(pendingWeeklyHtml.includes('加载中'), 'weekly search shows loading notice while quicklooks index is pending');
  ok(!pendingWeeklyHtml.includes('当前榜内没有匹配文献'), 'weekly search does not declare no match before quicklooks index arrives');
  ok(h.inserted.some(s => s.src === 'assets/data-quicklooks.bbbbbbbbbbbb.js'), 'weekly search triggers loading of quicklooks index');
  ok(!h.inserted.some(s => /data-quicklooks-\d+/.test(s.src)), 'weekly search loads zero quicklooks body shards while pending');

  // Simulate quicklooks index error
  const qlScript = h.inserted.find(s => s.src === 'assets/data-quicklooks.bbbbbbbbbbbb.js');
  qlScript.onerror();
  eq(h.api.PART_STATE.quicklooks, 'error', 'quicklooks index moves to error state');
  const errorWeeklyHtml = h.nodes['#weeklyAuto'].innerHTML;
  ok(errorWeeklyHtml.includes('data-action="retry-part"') && /data-part="[^"]*\bquicklooks\b[^"]*"/.test(errorWeeklyHtml),
    'weekly search shows retry button for quicklooks on error');
  ok(!errorWeeklyHtml.includes('当前榜内没有匹配文献'), 'weekly search does not declare no match when quicklooks failed');

  // Retry quicklooks index and deliver lightweight index payload (no shard body load)
  // verify-allow: 测试被测模块 retryParts() 的 quicklooks 索引失败恢复逻辑，并非重试断言
  h.api.retryParts(['quicklooks']);
  h.windowObj.XINZHI_PART('quicklooks', {
    shards: { '0': shardSrc },
    items: {
      '10.1038/s41746-026-03455-y': {
        s: '0',
        title_zh: '临床大语言模型的安全性与准确性在不同部署条件下出现分化',
        one_line: '临床LLM安全性不随准确性扩展而提升，而是取决于部署条件。',
        hasAbstract: true,
      },
      '10.1000/other-weekly': {
        s: '0',
        title_zh: '房颤导管消融结局研究',
        one_line: '房颤消融随访结果。',
        hasAbstract: true,
      },
    },
  });
  const retryScript = h.inserted.filter(s => s.src === 'assets/data-quicklooks.bbbbbbbbbbbb.js').pop();
  retryScript.onload();

  eq(h.api.PART_STATE.quicklooks, 'loaded', 'quicklooks index loaded after retry');
  const resolvedHtml = h.nodes['#weeklyAuto'].innerHTML;
  ok(resolvedHtml.includes('data-paper-id="pmid-43104005"'), 'weekly search hits pmid-43104005 via quicklooks index title_zh');
  ok(!resolvedHtml.includes('data-paper-id="pmid-43109999"'), 'weekly search excludes non-matching weekly item');
  ok(resolvedHtml.includes('匹配 1 / 2'), 'weekly search updates match count after quicklooks merge');
  ok(!resolvedHtml.includes('加载中') && !resolvedHtml.includes('当前榜内没有匹配文献'), 'weekly search clears loading/empty notices after quicklooks merge');
  ok(!h.inserted.some(s => /data-quicklooks-\d+/.test(s.src)), 'weekly search loads zero quicklooks body shards even after index merge');
  eq(h.nodes['#weeklyPaneBoardCount'].textContent, 1, 'weekly board tab counter updates to 1 match');

  // Searching an unmatched keyword after both feeds and quicklooks settled DOES show empty notice
  h.api.state.search = '完全不存在的医学词汇xyz';
  h.api.renderWeeklyAuto();
  ok(h.nodes['#weeklyAuto'].innerHTML.includes('当前榜内没有匹配文献'), 'weekly search shows empty notice once feeds and quicklooks are both settled');
}

// =============================================================================
// 4. Concurrency cap: ensurePartLoading, weekly search, drawer & reload stay <= MAX_IN_FLIGHT (2)
// =============================================================================
{
  const weeklyTarget = {
    id: 'pmid-43104005',
    doi: '10.1038/s41746-026-03455-y',
    pmid: '43104005',
    weeklyPick: 18,
    weeklyCategory: 'aimed',
    basis: 'PubMed 官方结构化元数据',
    hasDraft: false,
    title: 'Safety and accuracy diverge across deployment conditions in clinical large language models.',
    journal: 'npj Digital Medicine',
    date: '2026-11-27',
    datePrecision: 'day',
  };
  const partsManifest = {
    feeds: { src: 'assets/data-feeds.aaaaaaaaaaaa.js' },
    library: { src: 'assets/data-library.111111111111.js' },
    radar: { src: 'assets/data-radar.222222222222.js' },
    pregenerated: { src: 'assets/data-pregenerated.cccccccccccc.js' },
    quicklooks: { src: 'assets/data-quicklooks.bbbbbbbbbbbb.js' },
  };
  const h = createHarness({
    tier1Feeds: [weeklyTarget],
    feedsOrderTotal: 1,
    feedsOrderAt: [0],
    partsManifest,
    mode: 'curated',
  });

  h.api.startDeferredParts();
  eq(h.api.MAX_IN_FLIGHT, 2, 'MAX_IN_FLIGHT stays 2');
  eq(h.api.getInFlight(), 2, 'startDeferredParts launches exactly 2 parts initially');
  eq(h.inserted.length, 2, 'exactly 2 scripts inserted while feeds and library are in-flight');
  eq(h.api.PART_STATE.feeds, 'loading', 'feeds is in-flight');
  eq(h.api.PART_STATE.library, 'loading', 'library is in-flight');
  eq(h.api.PART_STATE.quicklooks, 'idle', 'quicklooks starts idle in queue');
  eq(h.api.partQueue[0], 'radar', 'radar initially leads queue ahead of quicklooks');

  // Switch to weekly board and search while feeds & library are still in-flight
  h.api.state.mode = 'weekly';
  h.api.state.search = '出现分化';
  h.api.renderWeeklyAuto();
  eq(h.api.getInFlight(), 2, 'weekly search must not exceed MAX_IN_FLIGHT=2 while feeds and library are in-flight');
  eq(h.inserted.length, 2, 'weekly search must not insert quicklooks script immediately when 2 parts are in-flight');
  ok(!h.inserted.some(s => s.src.includes('quicklooks')), 'no quicklooks script inserted while inFlight=2');
  eq(h.api.partQueue[0], 'quicklooks', 'quicklooks is promoted to head of partQueue ahead of radar');

  // Repeated ensurePartLoading calls while in-flight deduplicate instead of duplicating queue entries
  h.api.ensurePartLoading('quicklooks');
  h.api.ensurePartLoading('quicklooks');
  eq(h.api.partQueue.filter(n => n === 'quicklooks').length, 1, 'repeated ensurePartLoading deduplicates partQueue');
  eq(h.api.getInFlight(), 2, 'repeated ensurePartLoading keeps inFlight <= 2');

  // When library completes, quicklooks launches ahead of radar and pregenerated
  const libraryScript = h.inserted.find(s => s.src === partsManifest.library.src);
  h.windowObj.XINZHI_PART('library', { papers: [], pdfIds: [] });
  libraryScript.onload();
  eq(h.api.getInFlight(), 2, 'inFlight remains 2 after library completes and next queued part starts');
  eq(h.inserted.length, 3, 'completing one in-flight part launches exactly one queued part');
  eq(h.inserted[2].src, partsManifest.quicklooks.src, 'quicklooks launches first after library finishes, ahead of radar');
  eq(h.api.PART_STATE.quicklooks, 'loading', 'quicklooks transitions to loading via queue pump');
  eq(h.api.PART_STATE.radar, 'idle', 'radar waits in queue behind quicklooks');

  // Deliver quicklooks index with shard 0; now feeds and quicklooks are loaded or in-flight:
  // finish feeds -> radar starts (inFlight=2 with quicklooks), then deliver quicklooks -> inFlight=1,
  // then start pregenerated so inFlight=2 (radar + pregenerated), then test openReaderDrawer + shard reload
  const qlIndexScript = h.inserted[2];
  const shardSrc = 'assets/data-quicklooks-0.0123456789ab.js';
  h.windowObj.XINZHI_PART('quicklooks', {
    shards: { '0': shardSrc },
    items: {
      '10.1038/s41746-026-03455-y': {
        s: '0',
        title_zh: '临床大语言模型的安全性与准确性在不同部署条件下出现分化',
        one_line: '临床LLM安全性取决于部署条件。',
        hasAbstract: true,
      },
    },
  });
  qlIndexScript.onload();
  // radar started (inFlight=2: feeds + radar); pregenerated is next
  eq(h.api.getInFlight(), 2, 'radar starts when quicklooks finishes so inFlight=2 (feeds + radar)');
  eq(h.api.PART_STATE.radar, 'loading', 'radar is now in-flight');
  eq(h.api.PART_STATE.pregenerated, 'idle', 'pregenerated waits in queue');

  // Open reader drawer while feeds and radar are both in-flight (inFlight=2): quicklooks-0 must queue, not bypass cap
  h.nodes['#readerDrawer'].classList.add('open');
  h.api.openReaderDrawer(h.api.FEEDS.items[0]);
  eq(h.api.getInFlight(), 2, 'openReaderDrawer must not exceed MAX_IN_FLIGHT=2 when requesting quicklooks-0');
  eq(h.api.PART_STATE['quicklooks-0'], 'idle', 'quicklooks-0 waits in queue while inFlight=2');
  eq(h.api.partQueue[0], 'quicklooks-0', 'quicklooks-0 is placed at head of partQueue ahead of pregenerated');

  // Finish feeds -> quicklooks-0 starts ahead of pregenerated (inFlight stays 2)
  const feedsScript = h.inserted.find(s => s.src === partsManifest.feeds.src);
  h.windowObj.XINZHI_PART('feeds', { items: [], at: [] });
  feedsScript.onload();
  eq(h.api.getInFlight(), 2, 'inFlight stays 2 when feeds completes and quicklooks-0 starts');
  eq(h.api.PART_STATE['quicklooks-0'], 'loading', 'quicklooks-0 starts ahead of pregenerated');
  const shardScript1 = h.inserted[h.inserted.length - 1];
  eq(shardScript1.src, shardSrc, 'inserted script is quicklooks-0 shard');

  // Simulate shard error -> pregenerated starts (inFlight=2: radar + pregenerated), then test shard reload cap
  shardScript1.onerror();
  eq(h.api.PART_STATE['quicklooks-0'], 'error', 'quicklooks-0 moves to error state on script error');
  eq(h.api.getInFlight(), 2, 'pregenerated starts after shard error so inFlight=2 (radar + pregenerated)');
  eq(h.api.PART_STATE.pregenerated, 'loading', 'pregenerated is now in-flight');

  // Reloading failed shard while radar & pregenerated are in-flight must also respect MAX_IN_FLIGHT=2
  // verify-allow: 测试被测模块 retryParts() 在 inFlight 满载时不绕过并发上限
  h.api.retryParts(['quicklooks-0']);
  eq(h.api.getInFlight(), 2, 'reloading quicklooks-0 while 2 parts are in-flight keeps inFlight=2');
  eq(h.api.PART_STATE['quicklooks-0'], 'idle', 'quicklooks-0 resets to idle in queue');
  eq(h.api.partQueue[0], 'quicklooks-0', 'reloaded quicklooks-0 is placed at head of partQueue');

  const radarScript = h.inserted.find(s => s.src === partsManifest.radar.src);
  h.windowObj.XINZHI_PART('radar', { rows: [] });
  radarScript.onload();
  eq(h.api.getInFlight(), 2, 'inFlight stays 2 when radar completes and reloaded quicklooks-0 starts');
  eq(h.api.PART_STATE['quicklooks-0'], 'loading', 'reloaded quicklooks-0 starts once a slot frees');
}

console.log(`test_deferred_race_vm: ${assertions} assertions passed`);
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
