'use strict';
// Shared VM test harness for journal-tier quick-filter & production matchesFilters checks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const tierSource = fs.readFileSync(path.join(root, 'src/app/journal-tiers.js'), 'utf8');
const stateSource = fs.readFileSync(path.join(root, 'src/app/01-state-helpers.js'), 'utf8');
const filtersSource = fs.readFileSync(path.join(root, 'src/app/04-filters.js'), 'utf8');
const weeklySource = fs.readFileSync(path.join(root, 'src/app/09-weekly.js'), 'utf8');
const qfSource = fs.readFileSync(path.join(root, 'src/app/09z-quick-filters.js'), 'utf8');

function filtersPart(start, end) {
  const i = filtersSource.indexOf(start);
  const j = filtersSource.indexOf(end, i);
  assert.ok(i >= 0 && j > i, `missing filters slice: ${start} .. ${end}`);
  return filtersSource.slice(i, j);
}

function createQuickFilterEnv() {
  const listeners = {};
  const windowObj = {
    location: { href: 'https://learn.dryz.info/?mode=library', search: '?mode=library' },
    addEventListener: () => {}
  };
  const historyObj = {
    state: null,
    replaceState(nextState, _title, nextUrl) {
      historyObj.state = nextState;
      const parsed = new URL(nextUrl, 'https://learn.dryz.info');
      windowObj.location.href = parsed.href;
      windowObj.location.search = parsed.search;
    }
  };
  const documentObj = {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(evt, fn) { listeners[evt] = fn; },
    activeElement: null
  };
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    Map,
    Set,
    window: windowObj,
    globalThis: windowObj,
    document: documentObj,
    navigator: {},
    history: historyObj,
    safeGet: () => null,
    safeSet: () => {},
    $: () => null,
    $$: () => [],
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    cardJournalName: p => (p && (p.cleanJournal || p.journal)) || '',
    isInternalSourceName: () => false,
    matchesFilters: () => true,
    matchesQuery: () => true,
    matchesSidebarFilters: () => true,
    isCaseReport: () => false,
    usesLane: () => ctx.state.mode === 'candidates' || ctx.state.mode === 'library',
    defaultRange: m => (m === 'candidates' ? '14' : 'all'),
    getCurrentDataset: () => ctx.__papers || [],
    weeklyPublicationWindow: items => ({ entries: (items || []).filter(p => p.weeklyPick).map(paper => ({ paper })) }),
    LANES: [{ id: 'core', short: '心血管+AI' }],
    FEEDS: { items: [] }
  });
  windowObj.window = windowObj;

  vm.runInContext(tierSource, ctx);

  const readHelpers = stateSource.slice(
    stateSource.indexOf('  const validView'),
    stateSource.indexOf('  const URL_STATE_KEYS')
  );
  const selectedHelper = stateSource.slice(
    stateSource.indexOf('  function selectedJournals('),
    stateSource.indexOf('  function readStateFromUrl(')
  );
  const topicStart = stateSource.indexOf('  const UNCLASSIFIED_TOPIC');
  const topicEnd = stateSource.indexOf('  function selectedTags(');
  assert.ok(topicStart >= 0 && topicEnd > topicStart, 'topic helpers found in 01-state-helpers.js');
  const topicHelpers = stateSource.slice(topicStart, topicEnd);
  vm.runInContext(topicHelpers + '\n' + selectedHelper + '\n' + readHelpers + '\nthis.readStateFromUrl = readStateFromUrl;', ctx);

  ctx.state = {
    mode: 'library',
    viewMode: 'cards',
    lane: 'core',
    range: 'all',
    search: '',
    clinicalTier: '',
    publisher: '',
    journal: '',
    journals: [],
    journalTier: '',
    journalTierLegacy: false,
    studyDesign: '',
    tag: '',
    tags: [],
    topicUnclassified: false,
    tagMode: 'any',
    minor: false,
    reading: '',
    favoritesOnly: false,
    excludeCaseReports: false,
    ftFilter: '',
    favoriteJournals: [],
    page: 1,
    weeklyCat: '',
    weeklyPane: 'board',
    day: '',
    sourceFilter: '',
    sort: 'date-desc'
  };
  ctx.selectedJournals = () => (Array.isArray(ctx.state.journals) && ctx.state.journals.length ? ctx.state.journals : (ctx.state.journal ? [ctx.state.journal] : []));
  ctx.viewInUrl = false;
  ctx.activeDeepReadingId = '';

  const weeklySnippet = weeklySource.slice(
    weeklySource.indexOf('  const WEEKLY_CATEGORIES'),
    weeklySource.indexOf('  function weeklyReadingIds(')
  ) + '\n' + weeklySource.slice(
    weeklySource.indexOf('  function weeklyTitleCountText('),
    weeklySource.indexOf('  function renderWeeklyAuto(')
  );
  vm.runInContext(weeklySnippet, ctx);

  const syncSnippet = filtersSource.slice(
    filtersSource.indexOf('  function syncUrl('),
    filtersSource.indexOf('  // Phones: the Back button')
  );
  const favSnippet = filtersSource.slice(
    filtersSource.indexOf('  function favoriteJournalKey('),
    filtersSource.indexOf('  // All conditions must hold')
  );
  vm.runInContext(syncSnippet + '\n' + favSnippet, ctx);

  const qfBody = qfSource.slice(0, qfSource.indexOf("  document.addEventListener('click'"));
  vm.runInContext(qfBody, ctx);
  ctx.JT_API = windowObj.XINZHI_JOURNAL_TIERS;
  ctx.__listeners = listeners;
  return ctx;
}

function createProdFilterEnv(opts = {}) {
  const ctx = createQuickFilterEnv();
  const today = opts.today || '2026-11-19';
  Object.assign(ctx, {
    beijingToday: () => today,
    paperLane: p => p.lane,
    quicklookOf: () => null,
    paperDerived: p => (p.derived ||= { text: null }),
    foldSearch: s => String(s || '').toLowerCase(),
    queryMatches: (text, q) => String(text || '').toLowerCase().includes(String(q || '').toLowerCase()),
    exactDoi: () => '',
    isCaseReport: p => p.studyDesign === '病例报告'
  });
  const slices = [
    filtersPart('  function hasAbstract(', '  // 摘要明显不完整'),
    filtersPart('  function datePrecision(', '  function dateLabel('),
    filtersPart('  function inLane(', '  const usesLane'),
    filtersPart('  function paperSearchText(', '  // Render Sidebar Filters')
  ];
  if (opts.withClickHandler) {
    ctx.renderSidebarFilters = () => {};
    ctx.renderStream = () => { ctx.syncUrl(); };
    slices.push(
      qfSource.slice(
        qfSource.indexOf("  document.addEventListener('click'"),
        qfSource.indexOf("  document.addEventListener('input'")
      )
    );
  }
  vm.runInContext(slices.join('\n'), ctx);
  return ctx;
}

module.exports = {
  root,
  createQuickFilterEnv,
  createProdFilterEnv
};
