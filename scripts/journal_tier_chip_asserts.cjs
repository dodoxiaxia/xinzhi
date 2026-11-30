'use strict';
// Assert journal-tier data is present and renderQuickFilters emits the visible 8-tier menu chips.
// Required by test_weekly_window.cjs so daily.yml pre-release also runs it.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const tiersSrcPath = fs.existsSync(path.join(root, 'journal-tiers.js'))
  ? path.join(root, 'journal-tiers.js')
  : path.join(root, 'src/app/journal-tiers.js');
const tiersSrc = fs.readFileSync(tiersSrcPath, 'utf8');
const appSrc = fs.readFileSync(path.join(root, 'app.js'), 'utf8');

const start = appSrc.indexOf('  function qfPapers() {');
const end = appSrc.indexOf('  function qfMoreActive()', start);
assert(start >= 0 && end > start, 'renderQuickFilters helpers not found in app.js');
// Include through renderQfSummary (after qfMoreActive)
const summaryEnd = appSrc.indexOf('\n  function qfAnchor(', end);
assert(summaryEnd > end, 'renderQfSummary block not found');
const slice = appSrc.slice(start, summaryEnd);

const papers = [
  { id: 'gm', journal: 'The Lancet', cleanJournal: 'The Lancet' },
  { id: 'gm_open', journal: 'JAMA Network Open', cleanJournal: 'JAMA Network Open' },
  { id: 'clin1', journal: 'Circulation', cleanJournal: 'Circulation' },
  { id: 'clin2', journal: 'Heart Rhythm', cleanJournal: 'Heart Rhythm' },
  { id: 'rev', journal: 'Nature Reviews Cardiology', cleanJournal: 'Nature Reviews Cardiology' },
  { id: 'basic', journal: 'Circulation Research', cleanJournal: 'Circulation Research' },
  { id: 'gsci', journal: 'Science', cleanJournal: 'Science' },
  { id: 'ai', journal: 'NEJM AI', cleanJournal: 'NEJM AI' },
  { id: 'nonj', journal: 'arXiv', cleanJournal: 'arXiv' },
  { id: 'oth', journal: 'Some Regional Cardiology Journal', cleanJournal: 'Some Regional Cardiology Journal' },
  { id: 'natbme', journal: 'Nature Biomedical Engineering', cleanJournal: 'Nature Biomedical Engineering' }
];

const nodes = {};
function el(name) {
  if (!nodes[name]) {
    nodes[name] = { hidden: false, innerHTML: '', textContent: '', classList: { toggle() {} }, setAttribute() {} };
  }
  return nodes[name];
}

const state = {
  mode: 'candidates', search: '', favoritesOnly: false, favoriteJournals: [],
  excludeCaseReports: false, journals: [], journal: '', journalTier: '', journalTierLegacy: false,
  clinicalTier: '', publisher: '', studyDesign: '', tag: '', lane: 'core',
  range: '14', ftFilter: '', minor: false, reading: '', page: 1
};

const windowObj = {};
const ctx = vm.createContext({
  URLSearchParams,
  Map,
  Set,
  safeGet: () => null,
  window: windowObj,
  globalThis: windowObj,
  console,
  state,
  qfOpen: null,
  getCurrentDataset: () => papers,
  weeklyPublicationWindow: () => ({ entries: [] }),
  FEEDS: { items: [] },
  usesLane: () => true,
  defaultRange: (m) => (m === 'candidates' ? '14' : 'all'),
  exactDoi: () => '',
  selectedJournals: () => (Array.isArray(state.journals) && state.journals.length ? state.journals : (state.journal ? [state.journal] : [])),
  matchesFilters: () => true,
  cardJournalName: (p) => p.cleanJournal || p.journal || '',
  isInternalSourceName: () => false,
  isCaseReport: () => false,
  esc: (x) => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  $: (sel) => {
    if (sel === '#quickBar') return el('bar');
    if (sel === '#qfChipRow') return el('row');
    if (sel === '#qfScopeBtn') return el('scope');
    if (sel === '#qfSummary') return el('summary');
    return null;
  },
  $$: () => []
});

vm.runInContext(tiersSrc, ctx);
assert.ok(ctx.window.XINZHI_JOURNAL_TIERS, 'XINZHI_JOURNAL_TIERS must be defined');
const visibleTiers = ctx.window.XINZHI_JOURNAL_TIERS.tiers || [];
assert.deepEqual(
  Array.from(visibleTiers.map(t => t.id)),
  ['tier1', 'tier2', 'cardioClinical', 'generalMedicine', 'ai', 'basicTranslational', 'nonJournal', 'other'],
  'visible menu should match the 8-tier order'
);
for (const t of visibleTiers) {
  assert.ok(t.id && t.short && t.title, 'visible tier has id/short/title');
  assert.deepEqual(Array.from(t.suggested || []), [], 'visible tier has no suggested entries');
}

vm.runInContext(slice, ctx);
ctx.renderQuickFilters();
const html = el('row').innerHTML;
for (const t of visibleTiers) {
  assert.ok(html.includes('>' + t.short + '</button>') || html.includes('筛选' + t.title),
    'quick bar should render chip for ' + t.short + '; html=' + html);
  assert.ok(html.includes(t.short), 'quick bar missing label ' + t.short + '; html=' + html);
}
assert.ok(
  !html.includes('data-qf-jtier="review"') &&
  !html.includes('data-qf-jtier="flagship"') &&
  !html.includes('data-qf-jtier="generalScience"'),
  'retired review, flagship and generalScience chips must not render in quick bar'
);

// 当前栏目数据无该档文章时隐藏；当前栏目有记录但被时间范围筛空时 chip 仍显示
ctx.getCurrentDataset = () => papers.filter(p => p.id !== 'nonj');
ctx.renderQuickFilters();
assert.ok(!el('row').innerHTML.includes('data-qf-jtier="nonJournal"'), 'nonJournal chip hidden when current column dataset has 0 nonJournal papers');
const datedPapers = papers.map(p => (p.id === 'nonj' ? { ...p, date: '2026-11-01' } : { ...p, date: '2026-11-18' }));
ctx.getCurrentDataset = () => datedPapers;
ctx.state.range = '7';
ctx.renderQuickFilters();
assert.ok(el('row').innerHTML.includes('data-qf-jtier="nonJournal"'), 'nonJournal chip stays visible when column dataset has record outside active range');
ctx.state.range = '14';
ctx.getCurrentDataset = () => papers;

// Without the global, no tier chips are emitted.
ctx.window.XINZHI_JOURNAL_TIERS = undefined;
ctx.renderQuickFilters();
const missing = el('row').innerHTML;
assert.ok(!missing.includes('一梯队') && !missing.includes('二梯队') && !missing.includes('临床') && !missing.includes('综合') && !missing.includes('非期刊'),
  'tier chips must not render when XINZHI_JOURNAL_TIERS is missing; html=' + missing);

// 近7天榜：AI 期刊芯片只按期刊名单筛选，并保留期刊清单。
const fnSrc = n => { const m = appSrc.match(new RegExp('  function ' + n + '\\([^]*?\\n  }')); assert(m, n + ' not found in app.js'); return m[0]; };
const weeklyPapers = [
  { id: 'w1', journal: 'Circulation', cleanJournal: 'Circulation', weeklyCategory: 'cardio' },
  { id: 'w2', journal: 'JAMA', cleanJournal: 'JAMA', weeklyCategory: 'general' },
  { id: 'w3', journal: 'JACC: Advances', cleanJournal: 'JACC: Advances', weeklyCategory: 'aimed' },
  { id: 'w4', journal: 'Nature Communications', cleanJournal: 'Nature Communications', weeklyCategory: 'aitech' },
  { id: 'w5', journal: 'npj Digital Medicine', cleanJournal: 'npj Digital Medicine', weeklyCategory: 'cardio' },
  { id: 'w6', journal: 'Circulation', cleanJournal: 'Circulation' }
];
ctx.window.XINZHI_JOURNAL_TIERS = undefined;
vm.runInContext(tiersSrc, ctx);
ctx.laneOf = p => (p.id === 'w6' ? 'cardio' : 'general');
vm.runInContext(fnSrc('weeklyCategoryOf'), ctx);
ctx.state.mode = 'weekly';
ctx.state.journalTierLegacy = false;
ctx.weeklyPublicationWindow = () => ({ entries: weeklyPapers.map(paper => ({ paper })) });
ctx.renderQuickFilters();
let weeklyHtml = el('row').innerHTML;
assert.ok(/data-qf-jtier="ai"[^>]*>AI<\/button>/.test(weeklyHtml), 'weekly quick bar should render the AI chip; html=' + weeklyHtml);
assert.ok(weeklyHtml.includes('aria-label="筛选AI 期刊"'), 'weekly AI chip is named AI 期刊');
assert.ok(weeklyHtml.includes('data-qf-jtier-menu="ai"'), 'weekly AI chip keeps the journal list');
ctx.state.journalTier = 'ai';
assert.deepEqual(weeklyPapers.filter(ctx.paperMatchesJournalFilter).map(p => p.id), ['w5'], 'weekly AI filter is the AI journal list only');
ctx.renderQfSummary();
assert.ok(el('summary').innerHTML.includes('AI 期刊'), 'weekly selected condition is AI 期刊');
// 只剩 AI 期刊时，仍显示 AI 档并筛出该稿
const journalOnly = weeklyPapers.filter(p => !['w3', 'w4'].includes(p.id));
ctx.weeklyPublicationWindow = () => ({ entries: journalOnly.map(paper => ({ paper })) });
ctx.renderQuickFilters();
assert.ok(/data-qf-jtier="ai"/.test(el('row').innerHTML), 'weekly AI chip remains for AI journals');
assert.deepEqual(journalOnly.filter(ctx.paperMatchesJournalFilter).map(p => p.id), ['w5'], 'AI journal alone still matches the journal list');
// 主题 AI 仍在、但 AI 期刊稿移除后，榜内不出 AI 期刊档
ctx.weeklyPublicationWindow = () => ({ entries: weeklyPapers.filter(p => p.id !== 'w5').map(paper => ({ paper })) });
ctx.state.journalTier = '';
ctx.renderQuickFilters();
assert.ok(!/data-qf-jtier="ai"/.test(el('row').innerHTML), 'weekly AI chip hidden when no AI journals remain, even if topic AI papers exist');
// 其他栏目：仍按 AI 期刊名单
ctx.state.mode = 'candidates';
ctx.state.journalTier = 'ai';
assert.deepEqual(weeklyPapers.filter(ctx.paperMatchesJournalFilter).map(p => p.id), ['w5'], 'non-weekly AI filter keeps the journal list');

// 事项 2：legacy other / ai 筛选结果、下拉清单成员、置顶与点击取消选中口径一致
const topicStart = appSrc.indexOf('  const UNCLASSIFIED_TOPIC');
const topicEnd = appSrc.indexOf('  function selectedTags(');
const readStart = appSrc.indexOf('  const validView');
const readEnd = appSrc.indexOf('  const URL_STATE_KEYS');
const listStart = appSrc.indexOf('  function journalPopHtml(');
const listEnd = appSrc.indexOf('\n  function specialtyPopHtml(', listStart);
assert(topicStart >= 0 && topicEnd > topicStart && readStart >= 0 && readEnd > readStart, 'URL state helpers not found in app.js');
assert(listStart >= 0 && listEnd > listStart, 'journalListHtml block not found in app.js');
vm.runInContext(
  appSrc.slice(topicStart, topicEnd) + '\n' +
  appSrc.slice(readStart, readEnd) + '\n' +
  appSrc.slice(listStart, listEnd) + '\n' +
  'this.readStateFromUrl = readStateFromUrl; this.journalListHtml = journalListHtml;',
  ctx
);

const legacyMenuPapers = [
  { id: 'circ', journal: 'Circulation', cleanJournal: 'Circulation' },
  { id: 'stroke', journal: 'Stroke', cleanJournal: 'Stroke' },
  { id: 'arxiv', journal: 'arXiv', cleanJournal: 'arXiv' },
  { id: 'unlisted', journal: 'Unlisted Regional Heart Journal', cleanJournal: 'Unlisted Regional Heart Journal' },
  { id: 'nejmAi', journal: 'NEJM AI', cleanJournal: 'NEJM AI' },
  { id: 'npjDm', journal: 'NPJ Digital Medicine', cleanJournal: 'NPJ Digital Medicine' },
  { id: 'jmirCardio', journal: 'JMIR Cardio', cleanJournal: 'JMIR Cardio' }
];
ctx.getCurrentDataset = () => legacyMenuPapers;

function parseMenuRows(menuHtml) {
  const unesc = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return [...menuHtml.matchAll(/<button type="button" class="qf-jname" data-qf-pick-journal="([^"]+)" data-qf-journal-tier="([^"]+)" aria-pressed="(true|false)"/g)]
    .map(m => ({ name: unesc(m[1]), tier: m[2], pressed: m[3] === 'true' }));
}

// 1) ?jtier=other&journal=Stroke (legacy other，无 jvis)
const otherParsed = ctx.readStateFromUrl('?mode=library&jtier=other&journal=Stroke');
assert.equal(otherParsed.journalTier, 'other');
assert.equal(otherParsed.journalTierLegacy, true);
assert.deepEqual(Array.from(otherParsed.journals), ['Stroke']);
Object.assign(ctx.state, {
  mode: otherParsed.mode,
  journalTier: otherParsed.journalTier,
  journalTierLegacy: otherParsed.journalTierLegacy,
  journals: otherParsed.journals,
  journal: otherParsed.journal
});
const otherFilteredIds = legacyMenuPapers.filter(ctx.paperMatchesJournalFilter).map(p => p.id);
assert.ok(otherFilteredIds.includes('stroke'), 'legacy ?jtier=other&journal=Stroke result includes Stroke');
assert.deepEqual(otherFilteredIds, ['stroke']);

const otherRows = parseMenuRows(ctx.journalListHtml('', 'other'));
assert.ok(otherRows.some(r => r.name === 'Stroke'), 'legacy other dropdown includes Stroke');
assert.equal(otherRows[0].name, 'Stroke', 'selected Stroke row is pinned first in legacy other dropdown');
assert.equal(otherRows[0].pressed, true, 'Stroke row is marked selected in legacy other dropdown');
assert.ok(otherRows.some(r => r.name === 'arXiv') && otherRows.some(r => r.name === 'JMIR Cardio'),
  'legacy other dropdown retains legacy other members');

// 点击 Stroke 行取消选中（单选时清空选中态；保留 legacy 视图多选时行回到未选中态且不再置顶）
ctx.toggleJournalInTier('other', 'Stroke');
assert.deepEqual(Array.from(ctx.selectedJournals()), [], 'clicking selected Stroke removes it from selected journals');
assert.equal(ctx.state.journal, '');
assert.equal(ctx.state.journalTier, '');
assert.equal(ctx.state.journalTierLegacy, false);

// 在 ?jtier=other&journal=Stroke 下加选 arXiv 后再取消 Stroke，确认 legacy other 菜单里 Stroke 取消选中且取消置顶
const otherMultiParsed = ctx.readStateFromUrl('?mode=library&jtier=other&journal=Stroke');
Object.assign(ctx.state, {
  mode: otherMultiParsed.mode,
  journalTier: otherMultiParsed.journalTier,
  journalTierLegacy: otherMultiParsed.journalTierLegacy,
  journals: otherMultiParsed.journals,
  journal: otherMultiParsed.journal
});
ctx.toggleJournalInTier('other', 'arXiv');
assert.equal(ctx.state.journalTierLegacy, true);
assert.deepEqual(Array.from(ctx.selectedJournals()), ['Stroke', 'arXiv']);
ctx.toggleJournalInTier('other', 'Stroke');
assert.equal(ctx.state.journalTierLegacy, true);
assert.deepEqual(Array.from(ctx.selectedJournals()), ['arXiv']);
const otherRowsAfterDeselect = parseMenuRows(ctx.journalListHtml('', 'other'));
assert.equal(otherRowsAfterDeselect[0].name, 'arXiv', 'remaining selected journal stays pinned first');
assert.equal(otherRowsAfterDeselect.find(r => r.name === 'Stroke').pressed, false, 'Stroke row is deselected after toggle');

// 2) ?jtier=ai (legacy ai，无 jvis)：只包含 legacy ai 成员而不含新增 AI 刊 JMIR Cardio，且支持置顶/取消
const aiParsed = ctx.readStateFromUrl('?mode=library&jtier=ai');
assert.equal(aiParsed.journalTier, 'ai');
assert.equal(aiParsed.journalTierLegacy, true);
Object.assign(ctx.state, {
  mode: aiParsed.mode,
  journalTier: aiParsed.journalTier,
  journalTierLegacy: aiParsed.journalTierLegacy,
  journals: aiParsed.journals,
  journal: aiParsed.journal
});
const legacyAiCanonSet = new Set(ctx.window.XINZHI_JOURNAL_TIERS.namesInLegacyTier('ai', true).map(n => ctx.window.XINZHI_JOURNAL_TIERS.canonName(n)));
const aiRowsInitial = parseMenuRows(ctx.journalListHtml('', 'ai'));
assert.ok(aiRowsInitial.some(r => r.name === 'NEJM AI') && aiRowsInitial.some(r => r.name === 'npj Digital Medicine'),
  'legacy ai dropdown includes legacy ai members (including canonicalized NPJ Digital Medicine)');
assert.ok(!aiRowsInitial.some(r => r.name === 'JMIR Cardio'), 'legacy ai dropdown must exclude new visible AI additions such as JMIR Cardio');
assert.ok(aiRowsInitial.every(r => legacyAiCanonSet.has(r.name)), 'legacy ai dropdown contains only legacy ai members');

// 选中 legacy ai 成员并置顶（保留 2+ 篇在菜单中以确保单选不折叠为整档），再点击取消
ctx.toggleJournalInTier('ai', 'npj Digital Medicine');
assert.equal(ctx.state.journalTier, 'ai');
assert.equal(ctx.state.journalTierLegacy, true);
assert.deepEqual(Array.from(ctx.selectedJournals()), ['npj Digital Medicine']);
const aiRowsPinned = parseMenuRows(ctx.journalListHtml('', 'ai'));
assert.equal(aiRowsPinned[0].name, 'npj Digital Medicine', 'selected legacy ai journal is pinned first');
assert.equal(aiRowsPinned[0].pressed, true, 'pinned legacy ai journal row is selected');
assert.equal(aiRowsPinned.find(r => r.name === 'NEJM AI').pressed, false);
assert.ok(!aiRowsPinned.some(r => r.name === 'JMIR Cardio'), 'JMIR Cardio remains excluded while subset is active');

ctx.toggleJournalInTier('ai', 'npj Digital Medicine');
assert.deepEqual(Array.from(ctx.selectedJournals()), [], 'clicking selected legacy ai journal removes it from selected state');
const aiRowsAfterDeselect = parseMenuRows(ctx.journalListHtml('', 'ai'));
assert.equal(aiRowsAfterDeselect.find(r => r.name === 'npj Digital Medicine').pressed, false, 'legacy ai journal row is deselected after toggle');

// 事项 5：10-browse-events.js 隐藏的 #favoriteJournalBtn 按规范名比较与切换（不重复写入）
const favHelperStart = appSrc.indexOf('  function favoriteJournalKey(');
const favHelperEnd = appSrc.indexOf('  // All conditions must hold;', favHelperStart);
const renderMoreStart = appSrc.indexOf('  function favJournalKey(');
const renderMoreEnd = appSrc.indexOf("  document.addEventListener('click', e => {\n    const opt", renderMoreStart);
const favBtnStart = appSrc.indexOf("  $('#favoriteJournalBtn')?.addEventListener(");
const favBtnEnd = appSrc.indexOf("  $('#favoritesOnlyBtn')?.addEventListener(", favBtnStart);
assert(favHelperStart >= 0 && favHelperEnd > favHelperStart, 'favoriteJournalKey helpers not found in app.js');
assert(renderMoreStart >= 0 && renderMoreEnd > renderMoreStart, 'renderMoreFilters block not found in app.js');
assert(favBtnStart >= 0 && favBtnEnd > favBtnStart, '#favoriteJournalBtn listener not found in app.js');

const favAttrs = {};
const favListeners = {};
const favStorage = {};
const favBtn = {
  disabled: true,
  textContent: '',
  setAttribute(k, v) { favAttrs[k] = String(v); },
  getAttribute(k) { return favAttrs[k]; },
  addEventListener(evt, fn) { favListeners[evt] = fn; }
};
const favCtx = vm.createContext({
  window: { XINZHI_JOURNAL_TIERS: ctx.window.XINZHI_JOURNAL_TIERS },
  document: { addEventListener() {} },
  state: {
    mode: 'library',
    journal: '中华心血管病杂志',
    favoriteJournals: ['Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)'],
    lane: 'core',
    range: 'all',
    reading: '',
    favoritesOnly: false,
    minor: false,
    ftFilter: ''
  },
  moreFilterCount: () => 0,
  usesLane: () => true,
  renderPanelGroups: () => {},
  renderSidebarFilters: () => favCtx.renderMoreFilters(),
  renderStream: () => {},
  safeSet: (k, v) => { favStorage[k] = v; },
  $: (sel) => (sel === '#favoriteJournalBtn' ? favBtn : null)
});
vm.runInContext(
  appSrc.slice(favHelperStart, favHelperEnd) + '\n' +
  appSrc.slice(renderMoreStart, renderMoreEnd) + '\n' +
  appSrc.slice(favBtnStart, favBtnEnd) + '\n' +
  'this.renderMoreFilters = renderMoreFilters;',
  favCtx
);
assert.equal(typeof favListeners.click, 'function', '#favoriteJournalBtn click listener registered');

// 旧双语名收藏 + 规范名 state.journal -> 显示已关注，点击按规范键移除
favCtx.renderMoreFilters();
assert.equal(favBtn.disabled, false);
assert.equal(favBtn.textContent, '★ 已关注');
assert.equal(favBtn.getAttribute('aria-pressed'), 'true');
favListeners.click();
assert.deepEqual(Array.from(favCtx.state.favoriteJournals), [], 'clicking #favoriteJournalBtn removes old bilingual entry');
assert.equal(favStorage.xz_favorite_journals, '[]');
assert.equal(favBtn.textContent, '☆ 关注期刊');
assert.equal(favBtn.getAttribute('aria-pressed'), 'false');

// 别名点击关注写入规范名；规范名收藏 + 别名 state.journal 显示已关注且点击取消（不重复写入）
favCtx.state.journal = 'JCE';
favListeners.click();
assert.deepEqual(Array.from(favCtx.state.favoriteJournals), ['Journal of Cardiovascular Electrophysiology'],
  'following via alias stores canonical journal name');
favCtx.state.journal = 'Journal of Cardiovascular Electrophysiology';
favCtx.renderMoreFilters();
assert.equal(favBtn.textContent, '★ 已关注');
assert.equal(favBtn.getAttribute('aria-pressed'), 'true');
favCtx.state.journal = 'JCE';
favCtx.renderMoreFilters();
assert.equal(favBtn.textContent, '★ 已关注');
assert.equal(favBtn.getAttribute('aria-pressed'), 'true');
favListeners.click();
assert.deepEqual(Array.from(favCtx.state.favoriteJournals), [], 'clicking #favoriteJournalBtn with alias removes canonical entry without duplicates');

// 事项 3：真实点击监听器验证旧菜单「查看整档」保留 legacy 成员与 URL/history.state，以及仅历史 other 成员时旧入口可见
{
  const listeners = {};
  const nodesMap = {};
  const makeNode = name => {
    if (!nodesMap[name]) {
      nodesMap[name] = {
        hidden: false,
        innerHTML: '',
        textContent: '',
        scrollLeft: 0,
        scrollWidth: 0,
        clientWidth: 1000,
        scrollTop: 0,
        style: {},
        dataset: {},
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 16, top: 16, right: 120, bottom: 48, height: 32 }),
        addEventListener() {}
      };
    }
    return nodesMap[name];
  };
  const winObj = {
    location: { href: 'https://learn.dryz.info/?mode=library', search: '?mode=library' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {}
  };
  const histObj = {
    state: null,
    replaceState(nextState, _title, nextUrl) {
      histObj.state = nextState;
      const parsed = new URL(nextUrl, 'https://learn.dryz.info');
      winObj.location.href = parsed.href;
      winObj.location.search = parsed.search;
    }
  };
  const clickCtx = vm.createContext({
    URL,
    URLSearchParams,
    Map,
    Set,
    window: winObj,
    globalThis: winObj,
    history: histObj,
    document: {
      activeElement: null,
      addEventListener(evt, fn) { listeners[evt] = fn; }
    },
    safeGet: () => null,
    safeSet: () => {},
    LANES: [{ id: 'core', short: '心血管+AI' }],
    FEEDS: { items: [] },
    usesLane: () => clickCtx.state.mode === 'candidates' || clickCtx.state.mode === 'library',
    defaultRange: m => (m === 'candidates' ? '14' : 'all'),
    exactDoi: () => '',
    inLane: () => true,
    datePrecision: () => 'day',
    beijingToday: () => '2026-11-19',
    rangeStart: () => '2026-11-01',
    hasAbstract: () => true,
    quicklookOf: () => null,
    isCaseReport: () => false,
    paperTopicTags: () => [],
    paperMatchesTopics: () => true,
    matchesQuery: () => true,
    cardJournalName: p => (p && (p.cleanJournal || p.journal)) || '',
    isInternalSourceName: () => false,
    weeklyPublicationWindow: () => ({ entries: [] }),
    getCurrentDataset: () => clickCtx.__papers || [],
    renderSidebarFilters: () => {},
    renderStream: () => { clickCtx.syncUrl(); },
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    $: sel => {
      if (sel === '#quickBar') return makeNode('quickBar');
      if (sel === '#qfChipRow') return makeNode('qfChipRow');
      if (sel === '#qfScopeBtn') return makeNode('qfScopeBtn');
      if (sel === '#qfSummary') return makeNode('qfSummary');
      if (sel === '#qfPop') return makeNode('qfPop');
      if (sel === '#qfBackdrop') return makeNode('qfBackdrop');
      if (sel === '#qfJournalSearch') return null;
      if (sel === '#qfJournalList') return makeNode('qfJournalList');
      return null;
    },
    $$: () => [],
    viewInUrl: false,
    activeDeepReadingId: ''
  });
  winObj.window = winObj;

  vm.runInContext(tiersSrc, clickCtx);

  const selectedHelper = appSrc.slice(
    appSrc.indexOf('  function selectedJournals('),
    appSrc.indexOf('  function readStateFromUrl(')
  );
  const syncSnippet = appSrc.slice(
    appSrc.indexOf('  function historyStateWithPage('),
    appSrc.indexOf('  // Phones: the Back button')
  );
  const filterSnippet = appSrc.slice(
    appSrc.indexOf('  // All conditions must hold;'),
    appSrc.indexOf('  let _maxDateCache = null;')
  );
  const qfFullStart = appSrc.indexOf('  function qfPapers() {');
  const qfFullEnd = appSrc.indexOf("  document.addEventListener('input'", qfFullStart);
  assert(qfFullStart >= 0 && qfFullEnd > qfFullStart, 'quick-filters click listener block not found in app.js');

  vm.runInContext(
    appSrc.slice(topicStart, topicEnd) + '\n' +
    selectedHelper + '\n' +
    appSrc.slice(readStart, readEnd) + '\n' +
    'this.readStateFromUrl = readStateFromUrl;\n' +
    syncSnippet + '\n' +
    filterSnippet + '\n' +
    appSrc.slice(qfFullStart, qfFullEnd),
    clickCtx
  );
  assert.equal(typeof listeners.click, 'function', 'quick-filters click listener registered');

  const unescHtml = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  function findTagAttrs(htmlStr, attrName, attrVal) {
    const escaped = clickCtx.esc(attrVal).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('<button\\b[^>]*\\b' + attrName + '="' + escaped + '"[^>]*>');
    const m = htmlStr.match(re);
    assert.ok(m, `missing button [${attrName}="${attrVal}"] in rendered html`);
    const tag = m[0];
    const attrs = {};
    for (const am of tag.matchAll(/\b([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
      if (am[1] === 'button') continue;
      attrs[am[1]] = am[2] === undefined ? '' : unescHtml(am[2]);
    }
    return attrs;
  }
  function clickControl(htmlStr, attrName, attrVal) {
    const attrs = findTagAttrs(htmlStr, attrName, attrVal);
    const target = {
      disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled'),
      dataset: {},
      hasAttribute: name => Object.prototype.hasOwnProperty.call(attrs, name),
      getAttribute: name => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      closest(sel) {
        for (const part of sel.split(',').map(x => x.trim())) {
          const m = part.match(/^\[([a-zA-Z0-9_-]+)\]$/);
          if (m && target.hasAttribute(m[1])) return target;
        }
        return null;
      }
    };
    listeners.click({ target, preventDefault() {}, stopPropagation() {} });
  }
  function loadLegacyUrl(search, dataset) {
    clickCtx.__papers = dataset;
    winObj.location.href = 'https://learn.dryz.info/' + search;
    winObj.location.search = search;
    histObj.state = null;
    const parsed = clickCtx.readStateFromUrl(search);
    clickCtx.state = {
      mode: parsed.mode,
      viewMode: 'cards',
      lane: parsed.lane,
      range: parsed.range,
      search: parsed.search,
      clinicalTier: parsed.clinicalTier,
      publisher: parsed.publisher,
      journal: parsed.journal,
      journals: parsed.journals,
      journalTier: parsed.journalTier,
      journalTierLegacy: parsed.journalTierLegacy,
      studyDesign: parsed.studyDesign,
      tag: parsed.tag,
      tags: parsed.tags,
      topicUnclassified: parsed.topicUnclassified,
      tagMode: parsed.tagMode,
      minor: parsed.minor,
      reading: parsed.reading,
      favoritesOnly: parsed.favoritesOnly,
      excludeCaseReports: parsed.excludeCaseReports,
      ftFilter: parsed.ftFilter,
      favoriteJournals: [],
      page: 1,
      weeklyCat: '',
      weeklyPane: 'board',
      day: '',
      sourceFilter: '',
      sort: 'date-desc'
    };
    clickCtx.qfOpen = null;
    clickCtx.renderStream();
    clickCtx.renderQuickFilters();
    return parsed;
  }

  const fullLegacyDataset = [
    { id: 'circ', journal: 'Circulation', cleanJournal: 'Circulation', lane: 'cardio', date: '2026-11-18' },
    { id: 'stroke', journal: 'Stroke', cleanJournal: 'Stroke', lane: 'cardio', date: '2026-11-18' },
    { id: 'arxiv', journal: 'arXiv', cleanJournal: 'arXiv', lane: 'aitech', date: '2026-11-18' },
    { id: 'arabSci', journal: 'Arabian Journal for Science and Engineering', cleanJournal: 'Arabian Journal for Science and Engineering', lane: 'general', date: '2026-11-18' },
    { id: 'nejmAi', journal: 'NEJM AI', cleanJournal: 'NEJM AI', lane: 'aimed', date: '2026-11-18' },
    { id: 'npjDm', journal: 'npj Digital Medicine', cleanJournal: 'npj Digital Medicine', lane: 'aimed', date: '2026-11-18' },
    { id: 'jmirCardio', journal: 'JMIR Cardio', cleanJournal: 'JMIR Cardio', lane: 'cardio', date: '2026-11-18' }
  ];

  // (a) 旧 ?jtier=other&journal=Stroke：打开菜单 -> 点击「查看整档」保留 legacy other 口径
  loadLegacyUrl('?mode=library&jtier=other&journal=Stroke', fullLegacyDataset);
  assert.deepEqual(fullLegacyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['stroke']);
  assert.equal(clickCtx.qfChipVis().tiers.other, true);

  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  assert.equal(clickCtx.qfOpen && clickCtx.qfOpen.kind, 'jtier:other');
  const otherMenuBefore = parseMenuRows(makeNode('qfPop').innerHTML);
  assert.equal(otherMenuBefore[0].name, 'Stroke');
  assert.equal(otherMenuBefore[0].pressed, true);
  assert.deepEqual(
    otherMenuBefore.map(r => r.name),
    ['Stroke', 'Arabian Journal for Science and Engineering', 'arXiv', 'JMIR Cardio'],
    'legacy other menu lists Stroke, Arabian Journal for Science and Engineering, arXiv, JMIR Cardio before 查看整档'
  );

  clickControl(makeNode('qfPop').innerHTML, 'data-qf-jtier-all', 'other');
  assert.equal(clickCtx.state.journalTier, 'other');
  assert.equal(clickCtx.state.journalTierLegacy, true, '查看整档 preserves journalTierLegacy on legacy other');
  assert.deepEqual(Array.from(clickCtx.selectedJournals()), []);
  assert.equal(new URL(winObj.location.href).searchParams.get('jtier'), 'other');
  assert.equal(new URL(winObj.location.href).searchParams.has('jvis'), false, '查看整档 does not add jvis=1 in legacy other');
  assert.equal(histObj.state && histObj.state.journalTierLegacy, true, 'history.state retains journalTierLegacy=true');
  assert.deepEqual(
    fullLegacyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id),
    ['stroke', 'arxiv', 'arabSci', 'jmirCardio'],
    'legacy other 查看整档 keeps Stroke, arXiv, Arabian Journal for Science and Engineering, JMIR Cardio'
  );
  const otherMenuAfter = parseMenuRows(makeNode('qfPop').innerHTML);
  assert.deepEqual(
    otherMenuAfter.map(r => r.name),
    ['Arabian Journal for Science and Engineering', 'arXiv', 'JMIR Cardio', 'Stroke'],
    're-rendered legacy other menu keeps legacy members'
  );
  assert.ok(otherMenuAfter.every(r => r.pressed === true), 'all legacy other menu rows show selected after 查看整档');

  // (b) 旧 ?jtier=ai&journal=NEJM+AI：点击「查看整档」不混入 JMIR Cardio
  loadLegacyUrl('?mode=library&jtier=ai&journal=NEJM+AI', fullLegacyDataset);
  assert.deepEqual(fullLegacyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['nejmAi']);
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'ai');
  const aiMenuBefore = parseMenuRows(makeNode('qfPop').innerHTML);
  assert.equal(aiMenuBefore[0].name, 'NEJM AI');
  assert.equal(aiMenuBefore[0].pressed, true);
  assert.ok(!aiMenuBefore.some(r => r.name === 'JMIR Cardio'), 'legacy ai menu excludes JMIR Cardio');

  clickControl(makeNode('qfPop').innerHTML, 'data-qf-jtier-all', 'ai');
  assert.equal(clickCtx.state.journalTier, 'ai');
  assert.equal(clickCtx.state.journalTierLegacy, true, '查看整档 preserves journalTierLegacy on legacy ai');
  assert.equal(new URL(winObj.location.href).searchParams.get('jtier'), 'ai');
  assert.equal(new URL(winObj.location.href).searchParams.has('jvis'), false, '查看整档 does not add jvis=1 in legacy ai');
  assert.equal(histObj.state && histObj.state.journalTierLegacy, true, 'history.state retains journalTierLegacy=true for legacy ai');
  assert.deepEqual(
    fullLegacyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id),
    ['nejmAi', 'npjDm'],
    'legacy ai 查看整档 keeps legacy ai results only without JMIR Cardio'
  );
  const aiMenuAfter = parseMenuRows(makeNode('qfPop').innerHTML);
  assert.ok(!aiMenuAfter.some(r => r.name === 'JMIR Cardio'), 're-rendered legacy ai menu still excludes JMIR Cardio');
  assert.ok(aiMenuAfter.some(r => r.name === 'NEJM AI' && r.pressed) && aiMenuAfter.some(r => r.name === 'npj Digital Medicine' && r.pressed));

  // (c) 可见 ?jtier=other&jvis=1&journal=Arabian+Journal+for+Science+and+Engineering 仍走可见口径
  loadLegacyUrl('?mode=library&jtier=other&jvis=1&journal=' + encodeURIComponent('Arabian Journal for Science and Engineering'), fullLegacyDataset);
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  clickControl(makeNode('qfPop').innerHTML, 'data-qf-jtier-all', 'other');
  assert.equal(clickCtx.state.journalTierLegacy, false);
  assert.equal(new URL(winObj.location.href).searchParams.get('jvis'), '1');
  assert.equal(histObj.state && histObj.state.journalTierLegacy, false);
  assert.deepEqual(fullLegacyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['arabSci']);

  // (c2) 旧链接中已迁档的选刊（Nature Methods: other -> basicTranslational）在菜单置顶可取消，且再选 Unknown 时不折叠丢失
  const migratedOtherDataset = [
    { id: 'natmeth', journal: 'Nature Methods', cleanJournal: 'Nature Methods', lane: 'general', date: '2026-11-18' },
    { id: 'unk', journal: 'Unknown', cleanJournal: 'Unknown', lane: 'general', date: '2026-11-18' }
  ];
  loadLegacyUrl('?mode=library&jtier=other&jvis=1&journal=' + encodeURIComponent('Nature Methods'), migratedOtherDataset);
  assert.equal(clickCtx.state.journalTier, 'other');
  assert.equal(clickCtx.state.journalTierLegacy, false);
  assert.deepEqual(migratedOtherDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['natmeth']);
  assert.equal(clickCtx.qfChipVis().tiers.other, true, 'qfChipVis keeps other visible for migrated selected journal');

  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  const migratedMenuBefore = parseMenuRows(makeNode('qfPop').innerHTML);
  assert.equal(migratedMenuBefore[0].name, 'Nature Methods', 'migrated selected journal Nature Methods stays in menu and pinned first');
  assert.equal(migratedMenuBefore[0].pressed, true, 'migrated selected journal shows pressed=true');
  assert.ok(migratedMenuBefore.some(r => r.name === 'Unknown' && r.pressed === false));

  // Clicking Nature Methods cancels it cleanly
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'Nature Methods');
  assert.deepEqual(Array.from(clickCtx.selectedJournals()), []);
  assert.equal(clickCtx.state.journalTier, '');

  // Reload migrated URL, open other menu, check Unknown -> must NOT collapse to whole-tier and drop Nature Methods
  loadLegacyUrl('?mode=library&jtier=other&jvis=1&journal=' + encodeURIComponent('Nature Methods'), migratedOtherDataset);
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'Unknown');
  assert.equal(clickCtx.state.journalTier, 'other');
  assert.equal(clickCtx.state.journalTierLegacy, false);
  assert.deepEqual(Array.from(clickCtx.selectedJournals()), ['Nature Methods', 'Unknown'],
    'selecting sole in-tier member Unknown does not fold away migrated Nature Methods');
  const migratedUrlAfter = new URL(winObj.location.href);
  assert.equal(migratedUrlAfter.searchParams.get('jtier'), 'other');
  assert.equal(migratedUrlAfter.searchParams.get('jvis'), '1');
  const urlSelectedAfter = clickCtx.readStateFromUrl(migratedUrlAfter.search).journals;
  assert.deepEqual(Array.from(urlSelectedAfter), ['Nature Methods', 'Unknown'],
    'URL journals parameter retains Nature Methods and Unknown after picking Unknown');
  assert.deepEqual(migratedOtherDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['natmeth', 'unk']);

  // (d) 栏目只有历史 other 成员（Stroke、arXiv）时，旧 ?jtier=other 链接入口仍可见并可打开菜单
  const legacyOtherOnlyDataset = [
    { id: 'stroke', journal: 'Stroke', cleanJournal: 'Stroke', lane: 'cardio', date: '2026-11-18' },
    { id: 'arxiv', journal: 'arXiv', cleanJournal: 'arXiv', lane: 'aitech', date: '2026-11-18' }
  ];
  loadLegacyUrl('?mode=library&jtier=other', legacyOtherOnlyDataset);
  assert.equal(clickCtx.qfChipVis().tiers.other, true, 'qfChipVis keeps other visible when active legacy other has Stroke/arXiv');
  assert.ok(makeNode('qfChipRow').innerHTML.includes('data-qf-jtier-menu="other"'), 'quick bar renders legacy other menu entry');
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  assert.deepEqual(parseMenuRows(makeNode('qfPop').innerHTML).map(r => r.name), ['arXiv', 'Stroke']);

  loadLegacyUrl('?mode=library&jtier=other&journal=Stroke', legacyOtherOnlyDataset);
  assert.equal(clickCtx.qfChipVis().tiers.other, true, 'qfChipVis keeps other visible on ?jtier=other&journal=Stroke with only Stroke/arXiv');
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'other');
  assert.deepEqual(
    parseMenuRows(makeNode('qfPop').innerHTML).map(r => [r.name, r.pressed]),
    [['Stroke', true], ['arXiv', false]]
  );
  clickControl(makeNode('qfPop').innerHTML, 'data-qf-jtier-all', 'other');
  assert.equal(clickCtx.state.journalTierLegacy, true);
  assert.equal(new URL(winObj.location.href).searchParams.has('jvis'), false);
  assert.equal(histObj.state && histObj.state.journalTierLegacy, true);
  assert.deepEqual(legacyOtherOnlyDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['stroke', 'arxiv']);

  // 对照：同一栏目下若访问可见 ?jtier=other&jvis=1，则 other 入口按可见口径隐藏
  loadLegacyUrl('?mode=library&jtier=other&jvis=1', legacyOtherOnlyDataset);
  assert.equal(clickCtx.qfChipVis().tiers.other, false, 'visible ?jtier=other&jvis=1 hides other when column has only Stroke/arXiv');

  // (e) 同档零篇刊显式勾选不误触发整档折叠（live2 每日精选反例）：
  // 栏目 tier1 present 仅 NEJM、JAMA（The Lancet 为 0 篇）：
  // ① 选 NEJM + JAMA → 恰好覆盖全部 n>0 本档刊，折叠为整档 ?jtier=tier1
  // ② 依次多选 The Lancet（0 篇）、NEJM、JAMA → 保留三刊，不折叠成整档
  const live2CuratedDataset = [
    { id: 'nejm', journal: 'New England Journal of Medicine', cleanJournal: 'New England Journal of Medicine', lane: 'general', date: '2026-11-18' },
    { id: 'jama', journal: 'JAMA', cleanJournal: 'JAMA', lane: 'general', date: '2026-11-18' }
  ];

  // ① present = {NEJM, JAMA}, pick NEJM + JAMA -> folds to whole tier1
  loadLegacyUrl('?mode=curated', live2CuratedDataset);
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'tier1');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'New England Journal of Medicine');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'JAMA');
  assert.equal(clickCtx.state.journalTier, 'tier1');
  assert.deepEqual(Array.from(clickCtx.selectedJournals()), [], 'selecting all n>0 tier1 journals (NEJM + JAMA) folds to whole tier');
  const foldedTier1Url = new URL(winObj.location.href);
  assert.equal(foldedTier1Url.searchParams.get('jtier'), 'tier1');
  assert.equal(foldedTier1Url.searchParams.has('journal'), false);
  assert.equal(foldedTier1Url.searchParams.has('journals'), false);
  assert.deepEqual(live2CuratedDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['nejm', 'jama']);

  // ② pick zero-paper The Lancet, then NEJM, then JAMA -> must retain all 3 journals without folding
  loadLegacyUrl('?mode=curated', live2CuratedDataset);
  clickControl(makeNode('qfChipRow').innerHTML, 'data-qf-jtier-menu', 'tier1');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'The Lancet');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'New England Journal of Medicine');
  clickControl(makeNode('qfJournalList').innerHTML || makeNode('qfPop').innerHTML, 'data-qf-pick-journal', 'JAMA');
  assert.equal(clickCtx.state.journalTier, 'tier1');
  assert.deepEqual(
    Array.from(clickCtx.selectedJournals()),
    ['The Lancet', 'New England Journal of Medicine', 'JAMA'],
    'explicitly picking 0-paper Lancet + NEJM + JAMA must not fold into whole tier1'
  );
  const multiTier1Url = new URL(winObj.location.href);
  assert.equal(multiTier1Url.searchParams.get('jtier'), 'tier1');
  assert.deepEqual(
    Array.from(clickCtx.readStateFromUrl(multiTier1Url.search).journals),
    ['The Lancet', 'New England Journal of Medicine', 'JAMA'],
    'URL retains all three picked journals including 0-paper The Lancet'
  );
  assert.deepEqual(live2CuratedDataset.filter(clickCtx.paperMatchesJournalFilter).map(p => p.id), ['nejm', 'jama']);
}

console.log('journal tier chip contracts passed');
