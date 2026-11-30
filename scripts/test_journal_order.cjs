'use strict';
// Independent verification of v2 8-tier structure, tier1/tier2 fixed order, retired generalScience,
// legacy ?jtier= compatibility against pinned origin/main rosters, family+IF ordering,
// tierJournalRows stable bucket ordering, and config/journal-if-2025.json integrity.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const tierSource = fs.readFileSync(path.join(root, 'src/app/journal-tiers.js'), 'utf8');
const stateSource = fs.readFileSync(path.join(root, 'src/app/01-state-helpers.js'), 'utf8');
const filtersSource = fs.readFileSync(path.join(root, 'src/app/04-filters.js'), 'utf8');
const qfSource = fs.readFileSync(path.join(root, 'src/app/09z-quick-filters.js'), 'utf8');
const ifConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/journal-if-2025.json'), 'utf8'));
const metricsConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/journal-metrics.json'), 'utf8'));

function createQuickFilterHarness() {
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
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    Map,
    Set,
    window: windowObj,
    globalThis: windowObj,
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, activeElement: null },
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
    weeklyPublicationWindow: () => ({ entries: [] }),
    LANES: [{ id: 'core', short: '心血管+AI' }],
    FEEDS: { items: [] }
  });
  windowObj.window = windowObj;
  vm.runInContext(tierSource, ctx);

  const topicHelpers = stateSource.slice(
    stateSource.indexOf('  const UNCLASSIFIED_TOPIC'),
    stateSource.indexOf('  function selectedTags(')
  );
  const selectedHelper = stateSource.slice(
    stateSource.indexOf('  function selectedJournals('),
    stateSource.indexOf('  function readStateFromUrl(')
  );
  const readHelpers = stateSource.slice(
    stateSource.indexOf('  const validView'),
    stateSource.indexOf('  const URL_STATE_KEYS')
  );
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
    sourceFilter: ''
  };
  ctx.selectedJournals = () => (Array.isArray(ctx.state.journals) && ctx.state.journals.length ? ctx.state.journals : (ctx.state.journal ? [ctx.state.journal] : []));
  ctx.viewInUrl = false;
  ctx.activeDeepReadingId = '';

  const syncSnippet = filtersSource.slice(
    filtersSource.indexOf('  function syncUrl('),
    filtersSource.indexOf('  // Phones: the Back button')
  );
  const favSnippet = filtersSource.slice(
    filtersSource.indexOf('  function favoriteJournalKey('),
    filtersSource.indexOf('  // All conditions must hold')
  );
  vm.runInContext(syncSnippet + '\n' + favSnippet, ctx);
  vm.runInContext(qfSource.slice(0, qfSource.indexOf("  document.addEventListener('click'")), ctx);
  ctx.JT_API = windowObj.XINZHI_JOURNAL_TIERS;
  return ctx;
}

const ctx = createQuickFilterHarness();
const jt = ctx.JT_API;

// 1. 8 visible tiers & exact order; tier1 (6 fixed) & tier2 (5 fixed); exclusive membership; retired generalScience
assert.deepEqual(
  JSON.parse(JSON.stringify(jt.tiers.map(t => [t.id, t.short, t.title]))),
  [
    ['tier1', '一梯队', '第一梯队'],
    ['tier2', '二梯队', '第二梯队'],
    ['cardioClinical', '临床', '心血管临床'],
    ['generalMedicine', '综合', '综合医学'],
    ['ai', 'AI', 'AI 期刊'],
    ['basicTranslational', '转化', '基础与转化'],
    ['nonJournal', '非期刊', '非期刊来源'],
    ['other', '其他', '其他期刊']
  ]
);

const TIER1_EXPECTED = [
  'New England Journal of Medicine',
  'The Lancet',
  'JAMA',
  'The BMJ',
  'Science',
  'Nature'
];
const TIER2_EXPECTED = [
  'European Heart Journal',
  'JACC',
  'Circulation',
  'JAMA Cardiology',
  'Nature Medicine'
];
assert.deepEqual(Array.from(jt.namesInTier('tier1', true)), TIER1_EXPECTED);
assert.deepEqual(Array.from(jt.namesInTier('tier2', true)), TIER2_EXPECTED);

// Subjournals of tier1/tier2 must stay out of tier1/tier2
for (const subjournal of [
  'JAMA Network Open', 'JAMA Internal Medicine', 'The Lancet Digital Health', 'The Lancet Neurology',
  'Nature Communications', 'Nature Cardiovascular Research', 'Nature Biomedical Engineering',
  'Science Advances', 'Circulation Research', 'Circulation: Heart Failure',
  'JACC: Advances', 'JACC: Basic to Translational Science', 'European Heart Journal - Digital Health'
]) {
  assert.notEqual(jt.tierOfName(subjournal), 'tier1', `${subjournal} must not be in tier1`);
  assert.notEqual(jt.tierOfName(subjournal), 'tier2', `${subjournal} must not be in tier2`);
}

// Single-tier exclusivity across all 8 visible tiers
const seenTierByKey = new Map();
for (const tier of jt.tiers) {
  for (const name of jt.namesInTier(tier.id, true)) {
    const key = jt.normalizeJournalName(name);
    assert.equal(seenTierByKey.has(key), false, `journal belongs to multiple tiers: ${name}`);
    seenTierByKey.set(key, tier.id);
    assert.equal(jt.tierOfName(name), tier.id, `tierOfName(${name}) === ${tier.id}`);
  }
}

// Retired generalScience: not in top bar, 6 journals directly reachable via ?jtier=generalScience
const RETIRED_GENERAL_SCIENCE = [
  'Nature', 'Science', 'Nature Communications', 'Scientific Reports', 'Science Advances', 'PNAS'
];
assert.equal(jt.isVisibleTierId('generalScience'), false);
assert.equal(jt.isRetiredVisibleTierId('generalScience'), true);
assert.equal(jt.tiers.some(t => t.id === 'generalScience'), false);
assert.deepEqual(Array.from((jt.retiredTierDef('generalScience') || {}).names || []), RETIRED_GENERAL_SCIENCE);

const gsParsed = ctx.readStateFromUrl('?mode=library&jtier=generalScience');
assert.equal(gsParsed.journalTier, 'generalScience');
assert.equal(gsParsed.journalTierLegacy, false);
for (const name of RETIRED_GENERAL_SCIENCE) {
  assert.equal(jt.matchesTierFilter(name, 'generalScience', false), true, `retired generalScience matches ${name}`);
}
for (const [alias, target] of [
  ['Nat Commun', 'Nature Communications'],
  ['Sci Rep', 'Scientific Reports'],
  ['Science Magazine', 'Science'],
  ['Sci Adv', 'Science Advances'],
  ['PNAS-current', 'PNAS']
]) {
  assert.equal(jt.canonName(alias), target);
  assert.equal(jt.matchesTierFilter(alias, 'generalScience', false), true, `retired generalScience matches alias ${alias}`);
}
for (const nonMember of ['Nature Medicine', 'Circulation', 'JAMA', 'Nature Biomedical Engineering']) {
  assert.equal(jt.matchesTierFilter(nonMember, 'generalScience', false), false, `retired generalScience excludes ${nonMember}`);
}

// 2. Legacy link matrix pinned against origin/main (works without git/origin/main)
const PINNED_ORIGIN_MAIN_LEGACY = {
  flagship: [
    'New England Journal of Medicine', 'The Lancet', 'JAMA', 'The BMJ', 'Science', 'Nature'
  ],
  cardioMain: [
    'Circulation', 'JACC', 'JAMA Cardiology', 'European Heart Journal', 'Nature Medicine',
    'Nature Cardiovascular Research', 'Nature Reviews Cardiology', 'Circulation Research'
  ],
  cardioSub: [
    'Circulation: Cardiovascular Interventions', 'Circulation: Heart Failure',
    'Circulation: Genomic and Precision Medicine', 'Circulation: Cardiovascular Imaging',
    'Circulation: Cardiovascular Quality and Outcomes', 'JACC: Case Reports',
    'JACC: Cardiovascular Interventions', 'JACC: Advances', 'JACC: Heart Failure',
    'JACC: Cardiovascular Imaging', 'JACC: Clinical Electrophysiology', 'JACC Asia',
    'JACC: Basic to Translational Science', 'European Heart Journal - Cardiovascular Imaging',
    'European Heart Journal - Cardiovascular Pharmacotherapy', 'European Heart Journal Supplements',
    'Heart Rhythm', 'Heart Rhythm O2', 'Journal of the American Heart Association',
    'Heart', 'Europace', 'European Journal of Heart Failure',
    'Journal of Cardiovascular Electrophysiology', 'Cardiovascular Research', 'Hypertension',
    'Arteriosclerosis, Thrombosis, and Vascular Biology', 'Pacing and Clinical Electrophysiology',
    'npj Cardiovascular Health', 'American Heart Journal', 'Journal of Arrhythmia', '中华心血管病杂志'
  ],
  ai: [
    'NEJM AI', 'The Lancet Digital Health', 'npj Digital Medicine', 'NPJ Digital Medicine',
    'Nature Machine Intelligence', 'JMIR', 'JMIR AI', 'JMIR Biomedical Engineering',
    'JMIR Medical Informatics', 'Journal of the American Medical Informatics Association',
    'European Heart Journal - Digital Health', 'BMJ Digital Health & AI',
    'npj Artificial Intelligence', 'International Journal of Medical Informatics',
    'BMC Medical Informatics and Decision Making', 'Frontiers in Digital Health',
    'Intelligent Medicine', 'Informatics in Medicine Unlocked',
    'Journal of Biomedical Informatics', 'Journal of Imaging Informatics in Medicine',
    'Artificial Intelligence'
  ]
};
const PINNED_RETIRED = {
  review: ['Nature Reviews Cardiology'],
  flagship: ['Science', 'Nature']
};
for (const [legacyId, expectedMembers] of Object.entries(PINNED_ORIGIN_MAIN_LEGACY)) {
  const def = jt.legacyTierDef(legacyId);
  assert.deepEqual(
    [].concat(Array.from(def.names || []), Array.from(def.suggested || [])),
    expectedMembers,
    `legacy ${legacyId} roster matches origin/main`
  );
}
for (const [retiredId, expectedMembers] of Object.entries(PINNED_RETIRED)) {
  const def = jt.retiredTierDef(retiredId);
  assert.deepEqual(Array.from(def.names || []), expectedMembers, `retired ${retiredId} roster matches origin/main`);
}

const matrixProbeNames = Array.from(new Set([
  ...PINNED_ORIGIN_MAIN_LEGACY.flagship,
  ...PINNED_ORIGIN_MAIN_LEGACY.cardioMain,
  ...PINNED_ORIGIN_MAIN_LEGACY.cardioSub,
  ...PINNED_ORIGIN_MAIN_LEGACY.ai,
  ...RETIRED_GENERAL_SCIENCE,
  'JAMA Network Open',
  'Stroke',
  'PLOS Digital Health',
  'JMIR Cardio',
  'npj Health Systems',
  'Nature Biomedical Engineering',
  'Nature Methods',
  'Journal of NeuroInterventional Surgery',
  'arXiv',
  'AI Agent Trends',
  'Arabian Journal for Science and Engineering',
  'Some Regional Cardiology Journal'
]));
const legacyAssignedSet = new Set(
  Object.values(PINNED_ORIGIN_MAIN_LEGACY).flat().map(n => jt.normalizeJournalName(n))
);

// Check journal-by-journal matching across legacy/retired matrix
for (const name of matrixProbeNames) {
  const key = jt.normalizeJournalName(name);
  assert.equal(jt.matchesTierFilter(name, 'review', false), key === jt.normalizeJournalName('Nature Reviews Cardiology'));
  assert.equal(jt.matchesTierFilter(name, 'flagship', false), ['science', 'nature'].includes(key));
  assert.equal(jt.matchesTierFilter(name, 'flagship', true), PINNED_ORIGIN_MAIN_LEGACY.flagship.some(x => jt.normalizeJournalName(x) === key));
  assert.equal(jt.matchesTierFilter(name, 'cardioMain', true), PINNED_ORIGIN_MAIN_LEGACY.cardioMain.some(x => jt.normalizeJournalName(x) === key));
  assert.equal(jt.matchesTierFilter(name, 'cardioSub', true), PINNED_ORIGIN_MAIN_LEGACY.cardioSub.some(x => jt.normalizeJournalName(x) === key));
  assert.equal(jt.matchesTierFilter(name, 'ai', true), PINNED_ORIGIN_MAIN_LEGACY.ai.some(x => jt.normalizeJournalName(x) === key));
  assert.equal(jt.matchesTierFilter(name, 'other', true), !legacyAssignedSet.has(key));
  assert.equal(jt.matchesTierFilter(name, 'generalScience', false), RETIRED_GENERAL_SCIENCE.some(x => jt.normalizeJournalName(x) === key));
}

// Comma-containing multi-select URL round-trip (including moved and newly categorized journals)
const commaJournals = [
  'Heart, Lung and Circulation',
  'Arteriosclerosis, Thrombosis, and Vascular Biology',
  'Lancet (London, England)',
  'JAMA'
];
const commaSet = new Set(Array.from(jt.namesContainingComma()));
for (const name of commaJournals.slice(0, 3)) {
  assert.ok(commaSet.has(name), `namesContainingComma includes ${name}`);
}
ctx.state.mode = 'library';
ctx.state.journalTier = '';
ctx.state.journals = commaJournals.slice();
ctx.state.journal = commaJournals[0];
ctx.syncUrl();
const commaUrl = new URL(ctx.window.location.href).search;
assert.deepEqual(Array.from(ctx.readStateFromUrl(commaUrl).journals), commaJournals);

// 3. IF file integrity checks (config/journal-if-2025.json + config/journal-metrics.json + sync_journal_order.py --check)
assert.equal(ifConfig.schemaVersion, 1);
assert.equal(ifConfig.ifYear, 2025);
assert.equal(typeof ifConfig.jcrRelease, 'string');
assert.ok(ifConfig.jcrRelease.length > 0);
assert.equal(typeof ifConfig.generatedFrom, 'string');
assert.ok(ifConfig.generatedFrom.length > 0);
assert.equal(typeof ifConfig.notice, 'string');
assert.ok(ifConfig.notice.includes('null'));
assert.ok(Array.isArray(ifConfig.journals) && ifConfig.journals.length > 0);

const RELOAD_PAGE_URL = 'https://journalcitationreports.zendesk.com/hc/en-gb/articles/47808147130129-2026';
const VALID_SOURCE_KINDS = new Set(['repo-verified', 'publisher', 'aggregator-2', 'jcr-reload']);
const metricsByNorm = new Map();
for (const entry of metricsConfig.journals) {
  metricsByNorm.set(jt.normalizeJournalName(entry.name), entry);
}
const ifByNorm = new Map();
for (const row of ifConfig.journals) {
  assert.equal(typeof row.name, 'string');
  assert.ok(row.name.trim().length > 0, 'IF row must have non-empty name');
  assert.equal(typeof row.family, 'string');
  assert.ok(row.family.trim().length > 0, `IF row ${row.name} must have non-empty family`);

  const norm = jt.normalizeJournalName(row.name);
  assert.equal(ifByNorm.has(norm), false, `duplicate IF entry for ${row.name}`);
  ifByNorm.set(norm, row);

  const validIf = row.if === null || (typeof row.if === 'number' && Number.isFinite(row.if) && row.if > 0);
  assert.ok(validIf, `IF for ${row.name} must be finite positive number or null, got ${row.if}`);

  const metric = metricsByNorm.get(norm);
  if (row.if !== null) {
    assert.ok(VALID_SOURCE_KINDS.has(row.sourceKind), `${row.name} invalid sourceKind: ${row.sourceKind}`);
    assert.equal(typeof row.source, 'string');
    assert.ok(row.source.trim().length > 0, `${row.name} non-null IF requires non-empty source`);
  } else {
    assert.equal(row.ifYear, null, `${row.name} null IF must have ifYear=null`);
    assert.equal(row.jcrRelease, null, `${row.name} null IF must have jcrRelease=null`);
    assert.equal(row.sourceKind, null, `${row.name} null IF must have sourceKind=null`);
  }

  if (row.sourceKind === 'repo-verified') {
    assert.ok(metric && metric.jif && metric.jif.status === 'verified',
      `repo-verified ${row.name} must have jif.status==='verified' in config/journal-metrics.json`);
    assert.equal(row.if, metric.jif.value,
      `repo-verified ${row.name} IF (${row.if}) must match journal-metrics.json (${metric.jif.value})`);
  } else if (row.sourceKind === 'jcr-reload') {
    assert.ok(typeof row.juneValue === 'number' && Number.isFinite(row.juneValue) && row.juneValue > 0,
      `jcr-reload ${row.name} must have finite positive juneValue`);
    assert.ok(row.source.includes(RELOAD_PAGE_URL),
      `jcr-reload ${row.name} source must include reload page URL`);
    assert.ok(typeof row.quote === 'string' && row.quote.length > 0 && row.quote.length <= 200,
      `jcr-reload ${row.name} quote must be non-empty and <= 200 chars`);
    if (metric && metric.jif && metric.jif.status === 'verified') {
      assert.equal(row.repoValue, metric.jif.value,
        `jcr-reload ${row.name} must record repoValue (${row.repoValue}) matching verified journal-metrics.json (${metric.jif.value})`);
    }
  }

  if (metric && metric.jif && metric.jif.status === 'verified' && row.sourceKind !== 'jcr-reload') {
    assert.equal(row.if, metric.jif.value,
      `journal-if-2025.json ${row.name} IF (${row.if}) must match verified journal-metrics.json (${metric.jif.value})`);
  }
}

// Recompute JOURNAL_ORDER_META directly in Node (no stdio pipe subprocess, works inside sandbox too)
const expectedOrderMeta = {};
for (const row of ifConfig.journals) {
  expectedOrderMeta[row.name] = [row.family, row.if];
}
assert.deepEqual(
  JSON.parse(JSON.stringify(jt.orderMeta)),
  expectedOrderMeta,
  'JOURNAL_ORDER_META in src/app/journal-tiers.js matches config/journal-if-2025.json'
);
const generatedBlockMatch = tierSource.match(
  /\/\/ <generated:journal-order>\r?\n\s*const JOURNAL_ORDER_META = ([\s\S]*?);\r?\n\s*\/\/ <\/generated:journal-order>/
);
assert.ok(generatedBlockMatch, 'generated journal-order block present in src/app/journal-tiers.js');
assert.deepEqual(
  JSON.parse(generatedBlockMatch[1]),
  expectedOrderMeta,
  'generated JOURNAL_ORDER_META literal matches sync_journal_order.py output'
);

// 4. Independent recomputation and structural verification of the 4 ordered tiers
const ORDERED_TIERS = ['cardioClinical', 'generalMedicine', 'ai', 'basicTranslational'];
const codeUnitCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Family IF = max non-null IF across ALL members in JOURNAL_ORDER_META / config/journal-if-2025.json (including tier1/tier2)
const globalFamilyMaxIf = new Map();
for (const row of ifConfig.journals) {
  if (row.if === null) continue;
  const val = Number(row.if);
  const prev = globalFamilyMaxIf.get(row.family);
  if (prev === undefined || val > prev) {
    globalFamilyMaxIf.set(row.family, val);
  }
}

function independentSortTier(tierNames) {
  const items = tierNames.map(name => {
    const meta = ifByNorm.get(jt.normalizeJournalName(name));
    assert.ok(meta, `missing IF metadata in config/journal-if-2025.json for ordered-tier journal: ${name}`);
    return {
      name,
      family: meta.family,
      ifVal: meta.if === null ? null : Number(meta.if)
    };
  });

  return items.slice().sort((a, b) => {
    const famA = globalFamilyMaxIf.has(a.family) ? globalFamilyMaxIf.get(a.family) : null;
    const famB = globalFamilyMaxIf.has(b.family) ? globalFamilyMaxIf.get(b.family) : null;
    if (famA !== famB) {
      if (famA === null) return 1;
      if (famB === null) return -1;
      return famB - famA;
    }
    const famNameCmp = codeUnitCmp(a.family, b.family);
    if (famNameCmp !== 0) return famNameCmp;
    if (a.ifVal !== b.ifVal) {
      if (a.ifVal === null) return 1;
      if (b.ifVal === null) return -1;
      return b.ifVal - a.ifVal;
    }
    return codeUnitCmp(a.name, b.name);
  }).map(item => item.name);
}

function assertContiguousFamilySlices(tierId, orderedNames) {
  const metaList = orderedNames.map(name => {
    const meta = ifByNorm.get(jt.normalizeJournalName(name));
    return { name, family: meta.family, ifVal: meta.if };
  });

  const seenFamilies = new Set();
  let currentFamily = null;
  let seenNullFamily = false;
  let prevFamilyIf = Infinity;
  let prevFamilyName = null;
  let prevMemberIf = Infinity;
  let seenNullMemberInFamily = false;

  for (const item of metaList) {
    const famIf = globalFamilyMaxIf.has(item.family) ? globalFamilyMaxIf.get(item.family) : null;
    if (item.family !== currentFamily) {
      assert.equal(seenFamilies.has(item.family), false,
        `${tierId}: family "${item.family}" is split across non-contiguous positions (reappeared at ${item.name})`);
      seenFamilies.add(item.family);

      if (famIf === null) {
        seenNullFamily = true;
      } else {
        assert.equal(seenNullFamily, false,
          `${tierId}: non-null family "${item.family}" (${famIf}) appeared after a null family`);
        assert.ok(famIf <= prevFamilyIf,
          `${tierId}: family IF must be non-increasing (${item.family}=${famIf} > prev=${prevFamilyIf})`);
      }
      if (prevFamilyName !== null && famIf === (prevFamilyIf === Infinity ? null : prevFamilyIf)) {
        assert.ok(codeUnitCmp(prevFamilyName, item.family) <= 0,
          `${tierId}: tied family tie-breaker must use code-unit order (${prevFamilyName} vs ${item.family})`);
      }

      currentFamily = item.family;
      prevFamilyIf = famIf;
      prevFamilyName = item.family;
      prevMemberIf = Infinity;
      seenNullMemberInFamily = false;
    }

    if (item.ifVal === null) {
      seenNullMemberInFamily = true;
    } else {
      assert.equal(seenNullMemberInFamily, false,
        `${tierId}: non-null journal ${item.name} (${item.ifVal}) appeared after null in family ${item.family}`);
      assert.ok(item.ifVal <= prevMemberIf,
        `${tierId}: journal IF inside family ${item.family} must be non-increasing (${item.name}=${item.ifVal} > ${prevMemberIf})`);
      prevMemberIf = item.ifVal;
    }
  }
}

for (const tierId of ORDERED_TIERS) {
  const actual = Array.from(jt.namesInTier(tierId, true));
  const expected = independentSortTier(actual);
  assert.deepEqual(actual, expected, `${tierId} namesInTier() matches independent config/journal-if-2025.json sort`);
  assertContiguousFamilySlices(tierId, actual);
}

// Fixed family-grouping samples
function assertFamilyGrouped(tierId, familyName, expectedSubsetInOrder) {
  const list = Array.from(jt.namesInTier(tierId, true));
  const indices = list
    .map((name, idx) => ({ name, idx, fam: ifByNorm.get(jt.normalizeJournalName(name)).family }))
    .filter(x => x.fam === familyName);
  assert.ok(indices.length > 0, `${tierId} has members of family ${familyName}`);
  for (let i = 1; i < indices.length; i++) {
    assert.equal(indices[i].idx, indices[i - 1].idx + 1,
      `${tierId}: ${familyName} members are not contiguous (${indices[i - 1].name} vs ${indices[i].name})`);
  }
  if (expectedSubsetInOrder) {
    assert.deepEqual(indices.map(x => x.name), expectedSubsetInOrder, `${tierId}: ${familyName} exact order`);
  }
  return indices.map(x => x.name);
}

// Circulation family in cardioClinical (does NOT include Circulation Journal or tier2 Circulation or basicTranslational Circulation Research)
const circCardio = assertFamilyGrouped('cardioClinical', 'Circulation', [
  'Circulation: Arrhythmia and Electrophysiology',
  'Circulation: Cardiovascular Imaging',
  'Circulation: Heart Failure',
  'Circulation: Cardiovascular Interventions',
  'Circulation: Cardiovascular Quality and Outcomes',
  'Circulation: Genomic and Precision Medicine'
]);
assert.equal(circCardio.includes('Circulation Journal'), false, 'Circulation Journal stays in its own family');
assertFamilyGrouped('cardioClinical', 'Circulation Journal', ['Circulation Journal']);
assertFamilyGrouped('basicTranslational', 'Circulation', ['Circulation Research']);

assertFamilyGrouped('cardioClinical', 'JACC', [
  'JACC: Cardiovascular Imaging',
  'JACC: Cardiovascular Interventions',
  'JACC: Heart Failure',
  'JACC: Clinical Electrophysiology',
  'JACC Asia',
  'JACC: Advances',
  'JACC: Case Reports'
]);
assertFamilyGrouped('cardioClinical', 'European Heart Journal', [
  'European Heart Journal - Cardiovascular Pharmacotherapy',
  'European Heart Journal: Acute Cardiovascular Care',
  'European Heart Journal - Cardiovascular Imaging',
  'European Heart Journal - Quality of Care and Clinical Outcomes',
  'European Heart Journal Supplements'
]);
assertFamilyGrouped('cardioClinical', 'BMJ', [
  'Stroke and Vascular Neurology',
  'Heart',
  'Journal of NeuroInterventional Surgery',
  'Open Heart'
]);
assertFamilyGrouped('cardioClinical', '中华系列', ['中华心血管病杂志']);

assertFamilyGrouped('generalMedicine', 'The Lancet');
assertFamilyGrouped('generalMedicine', 'JAMA');
assertFamilyGrouped('generalMedicine', 'BMJ');
assertFamilyGrouped('generalMedicine', '中华系列');

assertFamilyGrouped('basicTranslational', 'Nature');
assertFamilyGrouped('ai', 'Nature');
assertFamilyGrouped('ai', 'JMIR');

// Global cross-tier family IF positioning:
// NEJM AI (ai), Nature Health (generalMedicine), Circulation (cardioClinical/basicTranslational), BMJ & JAMA families
const cardioNames = Array.from(jt.namesInTier('cardioClinical', true));
const gmNames = Array.from(jt.namesInTier('generalMedicine', true));
const aiNames = Array.from(jt.namesInTier('ai', true));
const btNames = Array.from(jt.namesInTier('basicTranslational', true));

// ai: The Lancet (109.0) > Nature (94.6) > NEJM (85.0) > BMJ (55.1) > Science (47.3) > European Heart Journal (43.5) > Radiology (20.1) > ...
assert.ok(aiNames.indexOf('The Lancet Digital Health') < aiNames.indexOf('NEJM AI'),
  'ai: The Lancet family (109.0) precedes NEJM AI (85.0)');
assert.ok(aiNames.indexOf('Nature Computational Science') < aiNames.indexOf('NEJM AI'),
  'ai: Nature family (94.6) precedes NEJM AI (85.0)');
assert.ok(aiNames.indexOf('NEJM AI') < aiNames.indexOf('BMJ Health & Care Informatics'),
  'ai: NEJM AI (global NEJM IF=85.0) precedes BMJ family (55.1) and all lower-IF families');
assert.ok(aiNames.indexOf('NEJM AI') < aiNames.indexOf('Radiology: Artificial Intelligence'),
  'ai: NEJM AI precedes Radiology: Artificial Intelligence (20.1)');
assert.ok(aiNames.indexOf('BMJ Digital Health & AI') < aiNames.indexOf('Science Robotics'),
  'ai: BMJ family (global IF=55.1) precedes Science family (47.3)');

// generalMedicine: The Lancet (109.0) > Nature (94.6) > NEJM (85.0) > JAMA (65.4) > BMJ (55.1) > npj (18.0) > Annals (17.3)
assert.ok(gmNames.indexOf('The Lancet Primary Care') < gmNames.indexOf('Nature Health'),
  'generalMedicine: The Lancet family (109.0) precedes Nature Health (94.6)');
assert.ok(gmNames.indexOf('Nature Health') < gmNames.indexOf('NEJM Evidence'),
  'generalMedicine: Nature Health (global Nature IF=94.6) precedes NEJM family (85.0)');
assert.ok(gmNames.indexOf('NEJM Catalyst') < gmNames.indexOf('JAMA Internal Medicine'),
  'generalMedicine: NEJM family (85.0) precedes JAMA family (65.4)');
assert.ok(gmNames.indexOf('JAMA Otolaryngology-Head & Neck Surgery') < gmNames.indexOf('BMJ Evidence-Based Medicine'),
  'generalMedicine: JAMA family (global IF=65.4) precedes BMJ family (55.1)');
assert.ok(gmNames.indexOf('BMJ Open') < gmNames.indexOf('npj Gut and Liver'),
  'generalMedicine: BMJ family (global IF=55.1) precedes npj family (18.0)');

// cardioClinical: Nature (94.6) > BMJ (55.1) > European Heart Journal (43.5) > Circulation (41.4) > JACC (22.3) > Radiology (20.1) > npj (18.0) > Cardiovascular Diabetology (15.6)
assert.ok(cardioNames.indexOf('Nature Reviews Cardiology') < cardioNames.indexOf('Stroke and Vascular Neurology'),
  'cardioClinical: Nature family (94.6) precedes BMJ family (55.1)');
assert.ok(cardioNames.indexOf('Open Heart') < cardioNames.indexOf('European Heart Journal - Cardiovascular Pharmacotherapy'),
  'cardioClinical: BMJ family (global IF=55.1) precedes European Heart Journal family (43.5)');
assert.ok(cardioNames.indexOf('European Heart Journal Supplements') < cardioNames.indexOf('Circulation: Arrhythmia and Electrophysiology'),
  'cardioClinical: European Heart Journal family (43.5) precedes Circulation family (41.4)');
assert.ok(cardioNames.indexOf('Circulation: Genomic and Precision Medicine') < cardioNames.indexOf('JACC: Cardiovascular Imaging'),
  'cardioClinical: Circulation family (global IF=41.4) precedes JACC family (22.3)');
assert.ok(cardioNames.indexOf('Circulation: Genomic and Precision Medicine') < cardioNames.indexOf('Cardiovascular Diabetology'),
  'cardioClinical: Circulation family sits in the flagship front block ahead of Cardiovascular Diabetology (15.6) and Stroke (11.1)');

// basicTranslational: Nature (94.6) > Science (47.3) > Circulation (41.4) > JACC (22.3) > National Science Review (18.1)
assert.ok(btNames.indexOf('Science Advances') < btNames.indexOf('Circulation Research'),
  'basicTranslational: Science family (global IF=47.3) precedes Circulation Research (41.4)');
assert.ok(btNames.indexOf('Circulation Research') < btNames.indexOf('JACC: Basic to Translational Science'),
  'basicTranslational: Circulation Research (global IF=41.4) precedes JACC (22.3)');

// 5. tierJournalRows bucket stability test (selected -> positive papers -> zero papers; family+IF order preserved inside each bucket)
for (const tierId of ORDERED_TIERS) {
  const ordered = Array.from(jt.namesInTier(tierId, true));
  assert.ok(ordered.length >= 6, `${tierId} has enough journals for bucket stability test`);
  const pickedNames = [ordered[ordered.length - 1], ordered[2]];
  const positiveNames = [ordered[ordered.length - 2], ordered[0], ordered[4]];

  ctx.state.mode = 'library';
  ctx.state.journalTier = tierId;
  ctx.state.journalTierLegacy = false;
  ctx.state.journals = pickedNames.slice();
  ctx.state.journal = pickedNames[0];
  ctx.__papers = [
    ...positiveNames.map((j, idx) => ({ id: `${tierId}-pos-${idx}`, journal: j, cleanJournal: j })),
    { id: `${tierId}-picked-zero`, journal: pickedNames[1], cleanJournal: pickedNames[1] }
  ];

  const rows = ctx.tierJournalRows(tierId);
  assert.equal(rows.length, ordered.length, `${tierId} row count equals namesInTier count`);

  const pickedSet = new Set(pickedNames);
  const posSet = new Set(positiveNames);
  const bucketOf = r => (pickedSet.has(r.name) ? 0 : r.n > 0 ? 1 : 2);

  // Buckets appear strictly in order 0 -> 1 -> 2
  let maxBucket = 0;
  for (const r of rows) {
    const b = bucketOf(r);
    assert.ok(b >= maxBucket, `${tierId}: bucket regression (${r.name} bucket ${b} after ${maxBucket})`);
    maxBucket = b;
  }

  // Inside each bucket, order matches the canonical family+IF order from namesInTier()
  for (const b of [0, 1, 2]) {
    const actualBucketNames = Array.from(rows).filter(r => bucketOf(r) === b).map(r => r.name);
    const expectedBucketNames = ordered.filter(n => {
      if (b === 0) return pickedSet.has(n);
      if (b === 1) return !pickedSet.has(n) && posSet.has(n);
      return !pickedSet.has(n) && !posSet.has(n);
    });
    assert.deepEqual(actualBucketNames, expectedBucketNames,
      `${tierId}: bucket ${b} preserves family+IF order`);
  }

  // journalListHtml renders rows in the exact same order as tierJournalRows
  const html = ctx.journalListHtml('', tierId);
  const htmlNames = [...html.matchAll(/data-qf-pick-journal="([^"]+)"/g)]
    .map(m => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  assert.deepEqual(htmlNames, Array.from(rows, r => r.name), `${tierId}: journalListHtml order matches tierJournalRows`);
}

// 6. Real-filter secondary-sort stability (column has papers, active filter reduces some to 0 alongside column-zero journals)
{
  const parseHtmlPickNames = html => [...html.matchAll(/data-qf-pick-journal="([^"]+)"/g)]
    .map(m => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));

  const filterCtx = createQuickFilterHarness();
  filterCtx.matchesFilters = (p, _ignoreQ, _skip) => {
    if (!filterCtx.state.search) return true;
    return String(p.title || '').toLowerCase().includes(filterCtx.state.search.toLowerCase());
  };

  // (a) tier1: column has Lancet & Science; filter keeps only Lancet -> Lancet first, zero-paper block preserves NEJM, JAMA, The BMJ, Science, Nature
  for (const mode of ['library', 'candidates']) {
    filterCtx.state.mode = mode;
    filterCtx.state.journalTier = '';
    filterCtx.state.journals = [];
    filterCtx.state.journal = '';
    filterCtx.state.search = 'cardio';
    filterCtx.__papers = [
      { id: 't1-lancet', journal: 'The Lancet', cleanJournal: 'The Lancet', title: 'Cardio trial' },
      { id: 't1-science', journal: 'Science', cleanJournal: 'Science', title: 'Quantum physics' }
    ];
    const htmlNames = parseHtmlPickNames(filterCtx.journalListHtml('', 'tier1'));
    assert.deepEqual(
      htmlNames,
      ['The Lancet', 'New England Journal of Medicine', 'JAMA', 'The BMJ', 'Science', 'Nature'],
      `${mode} tier1 zero-paper block preserves NEJM, JAMA, The BMJ, Science, Nature when Science is filtered to 0`
    );
  }

  // (b) cardioClinical: column-zero (Nature Reviews Cardiology, Open Heart) + filtered-out (Heart) + filtered-in (Circulation: Arrhythmia and Electrophysiology)
  filterCtx.state.mode = 'library';
  filterCtx.state.journalTier = '';
  filterCtx.state.journals = [];
  filterCtx.state.journal = '';
  filterCtx.state.search = 'cardio';
  filterCtx.__papers = [
    { id: 'cc-cae', journal: 'Circulation: Arrhythmia and Electrophysiology', cleanJournal: 'Circulation: Arrhythmia and Electrophysiology', title: 'Cardio pacing' },
    { id: 'cc-heart', journal: 'Heart', cleanJournal: 'Heart', title: 'Non-matching topic' }
  ];
  const ccHtmlNames = parseHtmlPickNames(filterCtx.journalListHtml('', 'cardioClinical'));
  assert.equal(ccHtmlNames[0], 'Circulation: Arrhythmia and Electrophysiology', 'filtered-in cardioClinical journal sorts first');
  const ccZeroBlock = ccHtmlNames.slice(1);
  const expectedCcZeroBlock = Array.from(filterCtx.JT_API.namesInTier('cardioClinical', true))
    .filter(n => n !== 'Circulation: Arrhythmia and Electrophysiology');
  assert.deepEqual(ccZeroBlock, expectedCcZeroBlock,
    'cardioClinical zero-paper block keeps column-zero (Nature Reviews Cardiology) and filtered-out (Heart) in canonical ord order');

  // (c) other tier: registered 3 journals + extra journals merge and sort together by paper count desc (name tie-breaker)
  filterCtx.state.mode = 'library';
  filterCtx.state.search = '';
  filterCtx.state.journalTier = '';
  filterCtx.state.journals = [];
  filterCtx.state.journal = '';
  filterCtx.__papers = [
    { id: 'o-unk', journal: 'Unknown', cleanJournal: 'Unknown', title: 'Cardio' },
    { id: 'o-ext1-a', journal: 'Extra Journal Alpha', cleanJournal: 'Extra Journal Alpha', title: 'Cardio' },
    { id: 'o-ext1-b', journal: 'Extra Journal Alpha', cleanJournal: 'Extra Journal Alpha', title: 'Other' },
    { id: 'o-ext1-c', journal: 'Extra Journal Alpha', cleanJournal: 'Extra Journal Alpha', title: 'Other' },
    { id: 'o-ext1-d', journal: 'Extra Journal Alpha', cleanJournal: 'Extra Journal Alpha', title: 'Other' },
    { id: 'o-ext2-a', journal: 'Extra Journal Beta', cleanJournal: 'Extra Journal Beta', title: 'Cardio' },
    { id: 'o-ext2-b', journal: 'Extra Journal Beta', cleanJournal: 'Extra Journal Beta', title: 'Cardio' },
    { id: 'o-ext2-c', journal: 'Extra Journal Beta', cleanJournal: 'Extra Journal Beta', title: 'Other' },
    { id: 'o-arab-a', journal: 'Arabian Journal for Science and Engineering', cleanJournal: 'Arabian Journal for Science and Engineering', title: 'Other' },
    { id: 'o-arab-b', journal: 'Arabian Journal for Science and Engineering', cleanJournal: 'Arabian Journal for Science and Engineering', title: 'Other' }
  ];
  const otherRows = Array.from(filterCtx.tierJournalRows('other'), r => [r.name, r.n]);
  assert.deepEqual(otherRows, [
    ['Extra Journal Alpha', 4],
    ['Extra Journal Beta', 3],
    ['Arabian Journal for Science and Engineering', 2],
    ['Unknown', 1],
    ['Technological Forecasting and Social Change', 0]
  ], 'other tier merges registered and extra journals sorted by count desc');
  assert.deepEqual(
    parseHtmlPickNames(filterCtx.journalListHtml('', 'other')),
    ['Extra Journal Alpha', 'Extra Journal Beta', 'Arabian Journal for Science and Engineering', 'Unknown', 'Technological Forecasting and Social Change'],
    'other dropdown unfiltered matches merged count-desc order'
  );
  // Filtered other tier: Extra Journal Beta (2) > Extra Journal Alpha (1) = Unknown (1) > 0-count
  filterCtx.state.search = 'cardio';
  assert.deepEqual(
    parseHtmlPickNames(filterCtx.journalListHtml('', 'other')),
    ['Extra Journal Beta', 'Extra Journal Alpha', 'Unknown', 'Arabian Journal for Science and Engineering', 'Technological Forecasting and Social Change'],
    'other dropdown under active filter sorts by scoped count desc + name tie-break'
  );
}

console.log('journal-order unit checks passed');
