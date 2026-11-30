'use strict';
// Assert journal-tier data is present and renderQuickFilters emits the visible 7-tier menu chips.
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
  ['cardioClinical', 'generalMedicine', 'ai', 'basicTranslational', 'generalScience', 'nonJournal', 'other'],
  'visible menu should match the 7-tier order'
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
assert.ok(!html.includes('data-qf-jtier="review"') && !html.includes('data-qf-jtier="flagship"'),
  'retired review and flagship chips must not render in quick bar');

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
assert.ok(!missing.includes('临床') && !missing.includes('综合') && !missing.includes('综科') && !missing.includes('非期刊'),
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

console.log('journal tier chip contracts passed');
