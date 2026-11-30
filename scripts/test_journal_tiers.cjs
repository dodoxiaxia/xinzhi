'use strict';
// Offline unit checks for journal-tiers classification, legacy/retired jtier URL compatibility,
// alias & normalization collision checks, comma-name URL round-trips, followed-journal aliases, and quick-filter UI logic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const tierSource = fs.readFileSync(path.join(root, 'src/app/journal-tiers.js'), 'utf8');
const rootTierSource = fs.readFileSync(path.join(root, 'journal-tiers.js'), 'utf8');
assert.equal(tierSource, rootTierSource, 'journal-tiers.js stays identical to src/app/journal-tiers.js');

const stateSource = fs.readFileSync(path.join(root, 'src/app/01-state-helpers.js'), 'utf8');
const qfSource = fs.readFileSync(path.join(root, 'src/app/09z-quick-filters.js'), 'utf8');
const weeklySource = fs.readFileSync(path.join(root, 'src/app/09-weekly.js'), 'utf8');
const filtersSource = fs.readFileSync(path.join(root, 'src/app/04-filters.js'), 'utf8');
const metricsConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/journal-metrics.json'), 'utf8'));

function createHarness() {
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
    addEventListener: () => {},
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
    sourceFilter: ''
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
  return ctx;
}

const ctx = createHarness();
const jt = ctx.JT_API;

// 1. Visible 8 tiers, exact order, no 'suggested' badges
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
assert.deepEqual(
  Array.from(jt.namesInTier('tier1', true)),
  ['New England Journal of Medicine', 'The Lancet', 'JAMA', 'The BMJ', 'Science', 'Nature']
);
assert.deepEqual(
  Array.from(jt.namesInTier('tier2', true)),
  ['European Heart Journal', 'JACC', 'Circulation', 'JAMA Cardiology', 'Nature Medicine']
);
for (const tier of jt.tiers) {
  assert.deepEqual(Array.from(tier.suggested || []), [], `tier ${tier.id} has empty suggested`);
}
assert.equal(jt.isVisibleTierId('review'), false);
assert.equal(jt.isVisibleTierId('flagship'), false);
assert.equal(jt.isVisibleTierId('generalScience'), false);
assert.equal(jt.isRetiredVisibleTierId('review'), true);
assert.equal(jt.isRetiredVisibleTierId('flagship'), true);
assert.equal(jt.isRetiredVisibleTierId('generalScience'), true);
assert.equal(jt.isRetiredVisibleTierId('tier1'), false);
assert.equal(jt.isRetiredVisibleTierId('tier2'), false);
assert.equal(jt.isRetiredVisibleTierId('cardioClinical'), false);
assert.deepEqual(
  Array.from((jt.retiredTierDef('generalScience') || {}).names || []),
  ['Nature', 'Science', 'Nature Communications', 'Scientific Reports', 'Science Advances', 'PNAS']
);

// No canonical name appears in two visible tiers.
const seenVisible = new Map();
for (const tier of jt.tiers) {
  for (const name of jt.namesInTier(tier.id, true)) {
    const key = jt.normalizeJournalName(name);
    assert.equal(seenVisible.has(key), false, `duplicate canonical name across visible tiers: ${name}`);
    seenVisible.set(key, tier.id);
    assert.equal(jt.isSuggestedName(name), false, `isSuggestedName must always be false: ${name}`);
  }
}

// Representative journal classification across all 8 visible tiers
const expectedTierSamples = {
  tier1: [
    'New England Journal of Medicine', 'The Lancet', 'JAMA', 'The BMJ', 'Science', 'Nature'
  ],
  tier2: [
    'European Heart Journal', 'JACC', 'Circulation', 'JAMA Cardiology', 'Nature Medicine'
  ],
  cardioClinical: [
    'Heart Rhythm', 'Europace', 'Nature Reviews Cardiology',
    'Progress in Cardiovascular Diseases', 'Trends in Cardiovascular Medicine',
    'Stroke', 'Hypertension', 'Cardiovascular Diabetology', 'Atherosclerosis',
    'Journal of Cardiovascular Electrophysiology', 'European Journal of Heart Failure',
    'Catheterization and Cardiovascular Interventions', 'Heart, Lung and Circulation',
    'International Journal of Cardiology', '中华心血管病杂志', '实用心脑肺血管病杂志',
    'IJC Heart & Vasculature', 'International Journal of Stroke', 'European Stroke Journal',
    'Journal of NeuroInterventional Surgery'
  ],
  generalMedicine: [
    'JAMA Network Open', 'JAMA Internal Medicine',
    'Annals of Internal Medicine', 'eClinicalMedicine', 'Communications Medicine',
    'Medical Journal of Australia', '中华医学杂志', '中华内科杂志', '中国全科医学',
    'BMJ Open', 'The Lancet Diabetes & Endocrinology', 'JAMA Health Forum',
    'NEJM Catalyst', '中华外科杂志', 'npj Gut and Liver', 'npj Health Systems'
  ],
  ai: [
    'NEJM AI', 'The Lancet Digital Health', 'npj Digital Medicine',
    'Nature Machine Intelligence', 'JMIR', 'JMIR AI', 'JMIR Cardio',
    'BMC Medical Informatics and Decision Making', 'PLOS Digital Health',
    'JAMIA Open', 'Radiology: Artificial Intelligence',
    'Artificial Intelligence', 'Artificial Intelligence in Medicine',
    'BMJ Health & Care Informatics', 'Cardiovascular Digital Health Journal', 'Digital Health',
    'Nature Computational Science', 'Intelligent Systems with Applications',
    'Science Robotics', '计算机辅助设计与图形学学报'
  ],
  basicTranslational: [
    'Circulation Research', 'JACC: Basic to Translational Science',
    'Cardiovascular Research', 'Nature Cardiovascular Research',
    'Arteriosclerosis, Thrombosis, and Vascular Biology',
    'American Journal of Physiology - Heart and Circulatory Physiology',
    'Nature Communications', 'Scientific Reports', 'Science Advances', 'PNAS',
    'Nature Biomedical Engineering', 'Nature Methods', 'Cell Reports Medicine',
    'Nature Reviews Psychology', 'PNAS Nexus', 'eLife'
  ],
  nonJournal: [
    'arXiv', 'OpenAI News', 'Nature News', 'JN Learning', '会议与会议稿',
    'TechRxiv', 'News Center', 'KDD', 'medRxiv', 'Working Papers',
    'ACM会议稿', 'AMIA会议稿', 'EMNLP',
    'IEEE International Conference on Healthcare Informatics',
    'IJCAI', 'nejm系列', 'AI评论', '博客与评论', 'Springer图书',
    'AI Agent Trends', 'AI Co-Clinician', 'Clinician of the Future',
    'State of Generative AI', '医学信息学研究稿'
  ],
  other: [
    'Arabian Journal for Science and Engineering',
    'Technological Forecasting and Social Change',
    'Unknown',
    'Some Unlisted Local Journal'
  ]
};
for (const [tierId, names] of Object.entries(expectedTierSamples)) {
  for (const name of names) {
    assert.equal(jt.tierOfName(name), tierId, `${name} should belong to ${tierId}`);
    assert.equal(jt.isSuggestedName(name), false, `isSuggestedName(${name}) is false`);
  }
}
assert.deepEqual(
  Array.from(jt.namesInTier('other', true)),
  ['Arabian Journal for Science and Engineering', 'Technological Forecasting and Social Change', 'Unknown'],
  'other tier only contains the 3 audit other entries'
);

// 2. Alias & normalization collision checks (config/journal-metrics.json + bilingual + abbreviations + zero false merges)
const metricsKeyToId = new Map();
for (const entry of metricsConfig.journals) {
  for (const rawName of [entry.name, ...(entry.aliases || [])]) {
    const key = jt.normalizeJournalName(rawName);
    assert.ok(key, `non-empty normalized key for ${entry.id}: ${rawName}`);
    if (metricsKeyToId.has(key)) {
      assert.equal(metricsKeyToId.get(key), entry.id,
        `normalizeJournalName cross-journal collision: "${rawName}" (${key}) between ${metricsKeyToId.get(key)} and ${entry.id}`);
    }
    metricsKeyToId.set(key, entry.id);
  }
  if (entry.kind === 'journal') {
    const expectedTier = jt.tierOfName(entry.name);
    if (expectedTier !== 'other') {
      const expectedCanon = jt.canonName(entry.name);
      for (const alias of (entry.aliases || [])) {
        assert.equal(jt.canonName(alias), expectedCanon,
          `journal-metrics alias canon mismatch: "${alias}" -> "${jt.canonName(alias)}" !== "${expectedCanon}"`);
        assert.equal(jt.tierOfName(alias), expectedTier,
          `journal-metrics alias tier mismatch: "${alias}" -> ${jt.tierOfName(alias)} !== ${expectedTier}`);
      }
    }
  } else if (entry.kind === 'collection') {
    for (const alias of (entry.aliases || [])) {
      assert.equal(jt.aliases[alias], undefined, `collection alias must not be registered: ${alias}`);
      assert.equal(jt.tierOfName(alias), 'other', `collection alias must stay other: ${alias}`);
    }
  }
}

// Bilingual & unambiguous abbreviation resolution + aliasesOf()
const aliasFixtures = [
  ['Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)', '中华心血管病杂志', 'cardioClinical'],
  ['Zhonghua Xin Xue Guan Bing Za Zhi', '中华心血管病杂志', 'cardioClinical'],
  ['National Medical Journal of China (中华医学杂志)', '中华医学杂志', 'generalMedicine'],
  ['National Medical Journal of China', '中华医学杂志', 'generalMedicine'],
  ['JCE', 'Journal of Cardiovascular Electrophysiology', 'cardioClinical'],
  ['EJHF', 'European Journal of Heart Failure', 'cardioClinical'],
  ['JAHA', 'Journal of the American Heart Association', 'cardioClinical'],
  ['EHJ', 'European Heart Journal', 'tier2'],
  ['IJC', 'International Journal of Cardiology', 'cardioClinical'],
  ['ATVB', 'Arteriosclerosis, Thrombosis, and Vascular Biology', 'basicTranslational'],
  ['CCI', 'Catheterization and Cardiovascular Interventions', 'cardioClinical'],
  ['AJC', 'American Journal of Cardiology', 'cardioClinical'],
  ['NEJM', 'New England Journal of Medicine', 'tier1'],
  ['Lancet', 'The Lancet', 'tier1'],
  ['BMJ', 'The BMJ', 'tier1'],
  ['JAMA Netw Open', 'JAMA Network Open', 'generalMedicine'],
  ['Lancet Primary Care', 'The Lancet Primary Care', 'generalMedicine'],
  ['Lancet Rheumatology', 'The Lancet Rheumatology', 'generalMedicine'],
  ['JACC: Asia', 'JACC Asia', 'cardioClinical'],
  ['JACC. Advances', 'JACC: Advances', 'cardioClinical'],
  ['NPJ Digital Medicine', 'npj Digital Medicine', 'ai'],
  ['Circulation: Population Health and Outcomes', 'Circulation: Cardiovascular Quality and Outcomes', 'cardioClinical'],
  ['Nat Biomed Eng', 'Nature Biomedical Engineering', 'basicTranslational'],
  ['Nat Rev Clin Oncol', 'Nature Reviews Clinical Oncology', 'basicTranslational'],
  ['JAMA Surg', 'JAMA Surgery', 'generalMedicine'],
  ['Sci Robot', 'Science Robotics', 'ai'],
  ['Cell Rep Med', 'Cell Reports Medicine', 'basicTranslational'],
  ['J Neurointerv Surg', 'Journal of NeuroInterventional Surgery', 'cardioClinical'],
  ['Comput Biol Med', 'Computers in Biology and Medicine', 'ai'],
  ['Lancet Neurol', 'The Lancet Neurology', 'generalMedicine'],
  ['NEJM Catal Innov Care Deliv', 'NEJM Catalyst', 'generalMedicine'],
  ['Zhonghua Wai Ke Za Zhi', '中华外科杂志', 'generalMedicine']
];
for (const [alias, canon, tierId] of aliasFixtures) {
  assert.equal(jt.canonName(alias), canon, `canonName(${alias})`);
  assert.equal(jt.tierOfName(alias), tierId, `tierOfName(${alias})`);
  assert.ok(jt.aliasesOf(canon).length > 0, `aliasesOf(${canon}) non-empty`);
}
assert.ok(jt.aliasesOf('Journal of Cardiovascular Electrophysiology').includes('JCE'));
assert.ok(jt.aliasesOf('JCE').includes('JCE'), 'aliasesOf also accepts an alias');

// Zero false merges across distinct journals
const distinctPairs = [
  ['JAMA', 'JAMA Cardiology'],
  ['JAMA', 'JAMA Network Open'],
  ['JAMA', 'JAMA Internal Medicine'],
  ['Nature', 'Nature Medicine'],
  ['Nature', 'Nature News'],
  ['Nature', 'Nature Communications'],
  ['Nature', 'Nature Reviews Cardiology'],
  ['Science', 'Science Advances'],
  ['Heart', 'Heart Rhythm'],
  ['Heart', 'Heart, Lung and Circulation'],
  ['Stroke', 'Stroke and Vascular Neurology'],
  ['Stroke', 'Stroke: Vascular and Interventional Neurology'],
  ['JMIR', 'JMIR AI'],
  ['JMIR', 'JMIR Cardio'],
  ['Artificial Intelligence', 'Artificial Intelligence in Medicine']
];
for (const [a, b] of distinctPairs) {
  assert.notEqual(jt.normalizeJournalName(a), jt.normalizeJournalName(b), `no norm merge: ${a} vs ${b}`);
  assert.notEqual(jt.canonName(a), jt.canonName(b), `no canon merge: ${a} vs ${b}`);
}

// 3. Legacy & retired URL compatibility matrix
const papers = [
  { id: 'nm', journal: 'Nature Medicine', lane: 'general' },
  { id: 'nejm', journal: 'New England Journal of Medicine', lane: 'general' },
  { id: 'lancet', journal: 'The Lancet', lane: 'general' },
  { id: 'jama', journal: 'JAMA', lane: 'general' },
  { id: 'bmj', journal: 'The BMJ', lane: 'general' },
  { id: 'jno', journal: 'JAMA Network Open', lane: 'general' },
  { id: 'sci', journal: 'Science', lane: 'general' },
  { id: 'nat', journal: 'Nature', lane: 'general' },
  { id: 'ncomm', journal: 'Nature Communications', lane: 'general' },
  { id: 'scirep', journal: 'Scientific Reports', lane: 'general' },
  { id: 'sciadv', journal: 'Science Advances', lane: 'general' },
  { id: 'pnas', journal: 'PNAS', lane: 'general' },
  { id: 'circ', journal: 'Circulation', lane: 'cardio', weeklyPick: 1, weeklyCategory: 'aimed' },
  { id: 'hr', journal: 'Heart Rhythm', lane: 'cardio' },
  { id: 'stroke', journal: 'Stroke', lane: 'cardio' },
  { id: 'hlc', journal: 'Heart, Lung and Circulation', lane: 'cardio' },
  { id: 'cr', journal: 'Circulation Research', lane: 'cardio' },
  { id: 'jbts', journal: 'JACC: Basic to Translational Science', lane: 'cardio' },
  { id: 'atvb', journal: 'Arteriosclerosis, Thrombosis, and Vascular Biology', lane: 'cardio' },
  { id: 'nrc', journal: 'Nature Reviews Cardiology', lane: 'cardio' },
  { id: 'pcvd', journal: 'Progress in Cardiovascular Diseases', lane: 'cardio' },
  { id: 'ncvr', journal: 'Nature Cardiovascular Research', lane: 'cardio' },
  { id: 'ai', journal: 'npj Digital Medicine', lane: 'cardio', weeklyPick: 2, weeklyCategory: 'cardio' },
  { id: 'bmcai', journal: 'BMC Medical Informatics and Decision Making', lane: 'aitech' },
  { id: 'plosai', journal: 'PLOS Digital Health', lane: 'aitech' },
  { id: 'arxiv', journal: 'arXiv', lane: 'aitech' },
  { id: 'natbme', journal: 'Nature Biomedical Engineering', lane: 'aitech' },
  { id: 'arab', journal: 'Arabian Journal for Science and Engineering', lane: 'aitech' },
  { id: 'other', journal: 'Some Regional Cardiology Journal', lane: 'cardio' }
];
const idsFor = () => papers.filter(p => ctx.paperMatchesJournalFilter(p)).map(p => p.id);

function parseUrl(search) {
  ctx.window.location.href = 'https://learn.dryz.info/' + search;
  ctx.window.location.search = search;
  ctx.history.state = null;
  return ctx.readStateFromUrl(search);
}

function applyUrl(search) {
  const parsed = parseUrl(search);
  ctx.state.mode = parsed.mode;
  ctx.state.journalTier = parsed.journalTier;
  ctx.state.journalTierLegacy = parsed.journalTierLegacy;
  ctx.state.journals = parsed.journals;
  ctx.state.journal = parsed.journal;
  return parsed;
}

// ?jtier=review -> ONLY Nature Reviews Cardiology (not PCVD)
let parsed = applyUrl('?mode=library&jtier=review');
assert.equal(parsed.journalTier, 'review');
assert.equal(parsed.journalTierLegacy, false);
assert.equal(ctx.useLegacyTierFilter(), false);
assert.equal(ctx.tierDef('review', ctx.useLegacyTierFilter()).title, '综述（旧链接）');
assert.deepEqual(idsFor(), ['nrc']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jtier'), 'review');
assert.equal(new URL(ctx.window.location.href).searchParams.has('jvis'), false);

// ?jtier=cardioMain -> STILL includes Nature Reviews Cardiology + Nature Medicine + Circulation + CR + NCVR
parsed = applyUrl('?mode=library&jtier=cardioMain');
assert.equal(parsed.journalTier, 'cardioMain');
assert.equal(parsed.journalTierLegacy, true);
assert.equal(ctx.useLegacyTierFilter(), true);
assert.deepEqual(idsFor(), ['nm', 'circ', 'cr', 'nrc', 'ncvr']);
assert.equal(ctx.tierDef(ctx.state.journalTier, ctx.useLegacyTierFilter()).title, '心血管主刊');

// ?jtier=cardioSub -> includes Heart Rhythm, JACC: BTS, ATVB
parsed = applyUrl('?mode=library&jtier=cardioSub');
assert.equal(parsed.journalTierLegacy, true);
assert.deepEqual(idsFor(), ['hr', 'jbts', 'atvb']);
assert.equal(ctx.tierDef(ctx.state.journalTier, ctx.useLegacyTierFilter()).title, '心血管子刊');

// ?jtier=flagship (no jvis) -> 6 historical flagship journals
parsed = applyUrl('?mode=library&jtier=flagship');
assert.equal(parsed.journalTier, 'flagship');
assert.equal(parsed.journalTierLegacy, true);
assert.equal(ctx.useLegacyTierFilter(), true);
assert.deepEqual(idsFor(), ['nm', 'nejm', 'lancet', 'jama', 'bmj', 'sci', 'nat'].filter(id => id !== 'nm'));
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jtier'), 'flagship');
assert.equal(new URL(ctx.window.location.href).searchParams.has('jvis'), false);

// ?jtier=flagship&jvis=1 -> ONLY Science & Nature (retired visible flagship)
parsed = applyUrl('?mode=library&jtier=flagship&jvis=1');
assert.equal(parsed.journalTier, 'flagship');
assert.equal(parsed.journalTierLegacy, false);
assert.equal(ctx.useLegacyTierFilter(), false);
assert.equal(ctx.tierDef('flagship', ctx.useLegacyTierFilter()).title, '顶刊（旧链接）');
assert.deepEqual(idsFor(), ['sci', 'nat']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jtier'), 'flagship');
assert.equal(new URL(ctx.window.location.href).searchParams.get('jvis'), '1');

// ?jtier=ai (no jvis) -> legacy AI only (excludes new AI additions like PLOS Digital Health)
parsed = applyUrl('?mode=library&jtier=ai');
assert.equal(parsed.journalTierLegacy, true);
assert.deepEqual(idsFor(), ['ai', 'bmcai']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.has('jvis'), false);

// ?jtier=ai&jvis=1 -> visible AI (includes PLOS Digital Health)
parsed = applyUrl('?mode=library&jtier=ai&jvis=1');
assert.equal(parsed.journalTierLegacy, false);
assert.deepEqual(idsFor(), ['ai', 'bmcai', 'plosai']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jvis'), '1');

// ?jtier=other (no jvis) -> legacy complement (excludes NCVR & legacy AI, includes Stroke/JNO/NComm/PLOS/arXiv/NatBME/other)
parsed = applyUrl('?mode=library&jtier=other');
assert.equal(parsed.journalTierLegacy, true);
assert.ok(idsFor().includes('natbme'));
assert.ok(idsFor().includes('other'));
assert.ok(idsFor().includes('stroke'));
assert.ok(idsFor().includes('plosai'));
assert.equal(idsFor().includes('ncvr'), false, 'legacy other excludes NCVR (which was in legacy cardioMain)');
assert.equal(idsFor().includes('bmcai'), false, 'legacy other excludes BMC AI (which was in legacy ai)');

// ?jtier=other&jvis=1 -> visible other (excludes Stroke/JNO/NComm/PLOS/arXiv/NCVR/NatBME; keeps Arabian & unlisted)
parsed = applyUrl('?mode=library&jtier=other&jvis=1');
assert.equal(parsed.journalTierLegacy, false);
assert.deepEqual(idsFor(), ['arab', 'other']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jvis'), '1');

// Retired ?jtier=generalScience keeps matching all 6 original generalScience journals without jvis=1
parsed = applyUrl('?mode=library&jtier=generalScience');
assert.equal(parsed.journalTier, 'generalScience');
assert.equal(parsed.journalTierLegacy, false);
assert.equal(ctx.useLegacyTierFilter(), false);
assert.equal(ctx.tierDef('generalScience', ctx.useLegacyTierFilter()).title, '综合科学（旧链接）');
assert.deepEqual(idsFor(), ['sci', 'nat', 'ncomm', 'scirep', 'sciadv', 'pnas']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.get('jtier'), 'generalScience');
assert.equal(new URL(ctx.window.location.href).searchParams.has('jvis'), false);

// New visible tiers in URL (tier1, tier2, nonJournal, generalMedicine, cardioClinical, basicTranslational)
applyUrl('?mode=library&jtier=tier1');
assert.equal(ctx.state.journalTierLegacy, false);
assert.deepEqual(idsFor(), ['nejm', 'lancet', 'jama', 'bmj', 'sci', 'nat']);

applyUrl('?mode=library&jtier=tier2');
assert.equal(ctx.state.journalTierLegacy, false);
assert.deepEqual(idsFor(), ['nm', 'circ']);

applyUrl('?mode=library&jtier=nonJournal');
assert.equal(ctx.state.journalTierLegacy, false);
assert.deepEqual(idsFor(), ['arxiv']);
ctx.syncUrl();
assert.equal(new URL(ctx.window.location.href).searchParams.has('jvis'), false);

applyUrl('?mode=library&jtier=generalMedicine');
assert.deepEqual(idsFor(), ['jno']);

applyUrl('?mode=library&jtier=cardioClinical');
assert.deepEqual(idsFor(), ['hr', 'stroke', 'hlc', 'nrc', 'pcvd']);

applyUrl('?mode=library&jtier=basicTranslational');
assert.deepEqual(idsFor(), ['ncomm', 'scirep', 'sciadv', 'pnas', 'cr', 'jbts', 'atvb', 'ncvr', 'natbme']);

// 4. Comma-containing journal names multi-select URL round-trip (minimal escaping + legacy bare-comma read)
const commaList = Array.from(jt.namesContainingComma());
assert.ok(commaList.includes('Heart, Lung and Circulation'));
assert.ok(commaList.includes('Arteriosclerosis, Thrombosis, and Vascular Biology'));
assert.ok(commaList.includes('Lancet (London, England)'));
assert.equal(new Set(commaList).size, commaList.length, 'namesContainingComma is deduplicated');
for (let i = 1; i < commaList.length; i++) {
  assert.ok(commaList[i - 1].length >= commaList[i].length, 'namesContainingComma sorted descending by length');
}

const threeWithComma = [
  'Heart, Lung and Circulation',
  'Arteriosclerosis, Thrombosis, and Vascular Biology',
  'JAMA'
];
ctx.state.mode = 'library';
ctx.state.journalTier = 'cardioClinical';
ctx.state.journalTierLegacy = false;
ctx.state.journals = threeWithComma.slice();
ctx.state.journal = threeWithComma[0];
ctx.syncUrl();
const commaSearch = new URL(ctx.window.location.href).search;
assert.ok(commaSearch.includes('journals='), 'writes multi-select journals param');
const rawJournalsParam = commaSearch.match(/journals=([^&]+)/)[1];
assert.ok(rawJournalsParam.includes('%252C'), 'minimal escaping escapes internal commas as %2C');
assert.equal(rawJournalsParam.includes('%2520'), false, 'minimal escaping keeps spaces un-double-encoded');
const roundTripped = parseUrl(commaSearch);
assert.deepEqual(Array.from(roundTripped.journals), threeWithComma);
ctx.state.journals = roundTripped.journals;
ctx.state.journal = roundTripped.journal;
ctx.state.journalTier = '';
assert.deepEqual(idsFor(), ['jama', 'hlc', 'atvb']);

// Legacy bare-comma format (written by previous version's names.join(','))
const legacyCommaSearch = '?' + new URLSearchParams({
  mode: 'library',
  journals: threeWithComma.join(',')
}).toString();
const legacyCommaParsed = applyUrl(legacyCommaSearch);
assert.deepEqual(Array.from(legacyCommaParsed.journals), threeWithComma, 'legacy bare-comma format restores all 3 journals without splitting');
ctx.state.journalTier = '';
assert.deepEqual(idsFor(), ['jama', 'hlc', 'atvb']);

// Longest-known-first protection also preserves 'Heart' when combined with 'Heart, Lung and Circulation'
const mixedHeartParsed = parseUrl('?' + new URLSearchParams({
  mode: 'library',
  journals: ['Heart', 'Heart, Lung and Circulation'].join(',')
}).toString());
assert.deepEqual(Array.from(mixedHeartParsed.journals), ['Heart', 'Heart, Lung and Circulation']);
const trailingCommaJournalParsed = parseUrl('?' + new URLSearchParams({
  mode: 'library',
  journals: ['JAMA', 'Heart, Lung and Circulation'].join(',')
}).toString());
assert.deepEqual(Array.from(trailingCommaJournalParsed.journals), ['JAMA', 'Heart, Lung and Circulation']);

// Older full-encodeURIComponent links remain readable
const fullEncodedSearch = '?' + new URLSearchParams({
  mode: 'library',
  journals: threeWithComma.map(encodeURIComponent).join(',')
}).toString();
assert.deepEqual(Array.from(parseUrl(fullEncodedSearch).journals), threeWithComma);

// Plain non-comma multi-select URL matches the previous version's URL format identically
const plainJournals = ['Circulation', 'Nature Medicine'];
ctx.state.mode = 'library';
ctx.state.journalTier = '';
ctx.state.journals = plainJournals.slice();
ctx.state.journal = plainJournals[0];
ctx.syncUrl();
const actualPlainQuery = new URL(ctx.window.location.href).searchParams.get('journals');
const legacyPlainParams = new URLSearchParams({ journals: plainJournals.join(',') });
assert.equal(actualPlainQuery, legacyPlainParams.get('journals'), 'plain journal list matches legacy URL value');
assert.equal(
  new URL(ctx.window.location.href).search.match(/journals=([^&]+)/)[1],
  legacyPlainParams.toString().replace(/^journals=/, ''),
  'plain journal list produces byte-identical query segment to previous version'
);
ctx.state.journals = [];
ctx.state.journal = '';

// 4b. Legacy member stability & intentional bilingual drift pin (中华心血管病杂志)
const ORIGIN_MAIN_LEGACY = {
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
for (const [tierId, expectedMembers] of Object.entries(ORIGIN_MAIN_LEGACY)) {
  const def = jt.legacyTierDef(tierId);
  assert.deepEqual(
    [].concat(Array.from(def.names || []), Array.from(def.suggested || [])),
    expectedMembers,
    `legacy tier ${tierId} member list matches origin/main verbatim`
  );
  for (const name of expectedMembers) {
    assert.equal(jt.matchesLegacyTier(name, tierId), true, `origin/main ${tierId} member still matches ${tierId}: ${name}`);
    assert.equal(jt.matchesLegacyTier(name, 'other'), false, `origin/main ${tierId} member stays out of legacy other: ${name}`);
  }
}

// Pin intentional drift on legacy ?jtier=other / ?jtier=cardioSub (no jvis):
// bilingual 《中华心血管病杂志》 forms now resolve to 中华心血管病杂志 and enter legacy cardioSub (leaving legacy other).
const bilingualDriftFixture = [
  { id: 'zh_cn', journal: '中华心血管病杂志' },
  { id: 'zh_bilingual', journal: 'Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)' },
  { id: 'zh_pinyin', journal: 'Zhonghua Xin Xue Guan Bing Za Zhi' },
  { id: 'nmjc_cn', journal: '中华医学杂志' },
  { id: 'nmjc_bilingual', journal: 'National Medical Journal of China (中华医学杂志)' },
  { id: 'nmjc_en', journal: 'National Medical Journal of China' },
  { id: 'circ', journal: 'Circulation' },
  { id: 'unlisted', journal: 'Some Regional Cardiology Journal' }
];
applyUrl('?mode=library&jtier=cardioSub');
assert.equal(ctx.state.journalTierLegacy, true);
assert.deepEqual(
  bilingualDriftFixture.filter(p => ctx.paperMatchesJournalFilter(p)).map(p => p.id),
  ['zh_cn', 'zh_bilingual', 'zh_pinyin'],
  'legacy cardioSub captures all bilingual 中华心血管病杂志 variants via canonName()'
);
applyUrl('?mode=library&jtier=other');
assert.equal(ctx.state.journalTierLegacy, true);
assert.deepEqual(
  bilingualDriftFixture.filter(p => ctx.paperMatchesJournalFilter(p)).map(p => p.id),
  ['nmjc_cn', 'nmjc_bilingual', 'nmjc_en', 'unlisted'],
  'legacy other excludes bilingual 中华心血管病杂志 (intentional drift) while keeping bilingual 中华医学杂志'
);
ctx.state.journalTier = '';
ctx.state.journalTierLegacy = false;

// 5. Followed journals (favorites) alias matching, including bilingual forms
ctx.state.journalTier = '';
ctx.state.journals = [];
ctx.state.journal = '';
ctx.state.favoritesOnly = true;
ctx.state.favoriteJournals = [
  'Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)',
  '中华医学杂志',
  'JCE',
  'ATVB'
];
assert.equal(ctx.isFavoriteJournal('中华心血管病杂志'), true);
assert.equal(ctx.isFavoriteJournal('Zhonghua Xin Xue Guan Bing Za Zhi'), true);
assert.equal(ctx.isFavoriteJournal('National Medical Journal of China (中华医学杂志)'), true);
assert.equal(ctx.isFavoriteJournal('Journal of Cardiovascular Electrophysiology'), true);
assert.equal(ctx.isFavoriteJournal('Arteriosclerosis, Thrombosis, and Vascular Biology'), true);
assert.equal(ctx.isFavoriteJournal('Circulation'), false);
assert.equal(ctx.matchesQuickFilters({ journal: '中华心血管病杂志' }), true);
assert.equal(ctx.matchesQuickFilters({ journal: 'National Medical Journal of China (中华医学杂志)' }), true);
assert.equal(ctx.matchesQuickFilters({ journal: 'Journal of Cardiovascular Electrophysiology' }), true);
assert.equal(ctx.matchesQuickFilters({ journal: 'Circulation' }), false);
ctx.state.favoriteJournals = ['中华心血管病杂志'];
assert.equal(ctx.isFavoriteJournal('Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)'), true);
assert.equal(ctx.matchesQuickFilters({ journal: 'Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)' }), true);
ctx.state.favoritesOnly = false;
ctx.state.favoriteJournals = [];

// Verify KNOWN_STANDALONE_JOURNALS covers every kind === 'journal' primary name in config/journal-metrics.json
const standaloneSet = new Set(Array.from(jt.KNOWN_STANDALONE_JOURNALS || [], jt.normalizeJournalName));
const metricsJournalNames = metricsConfig.journals.filter(e => e.kind === 'journal').map(e => e.name);
assert.ok(metricsJournalNames.length > 0, 'journal-metrics.json has kind=journal entries');
for (const name of metricsJournalNames) {
  assert.ok(standaloneSet.has(jt.normalizeJournalName(name)), `KNOWN_STANDALONE_JOURNALS missing kind=journal: ${name}`);
}

// Verify register() throws on:
// (a) exact same-spelling duplicate alias,
// (b) different-spelling alias sharing normalized key with a different canonical target,
// (c) collision with visible canonical journal,
// (d) collision with standalone other-tier journal from KNOWN_STANDALONE_JOURNALS.
const exactDuplicateAliasSource = tierSource.replace(
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],",
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],\n    ['JCE', 'Circulation'],"
);
assert.throws(
  () => vm.runInContext(exactDuplicateAliasSource, vm.createContext({ window: {}, globalThis: {} })),
  /duplicate alias/
);
const exactDuplicateSameTargetSource = tierSource.replace(
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],",
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],\n    ['JCE', 'Journal of Cardiovascular Electrophysiology'],"
);
assert.throws(
  () => vm.runInContext(exactDuplicateSameTargetSource, vm.createContext({ window: {}, globalThis: {} })),
  /duplicate alias/
);
const diffSpellingNormCollisionSource = tierSource.replace(
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],",
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],\n    ['jCe', 'Circulation'],"
);
assert.throws(
  () => vm.runInContext(diffSpellingNormCollisionSource, vm.createContext({ window: {}, globalThis: {} })),
  /maps to both/
);
const collisionSource = tierSource.replace(
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],",
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],\n    ['JAMA', 'Circulation'],"
);
assert.throws(
  () => vm.runInContext(collisionSource, vm.createContext({ window: {}, globalThis: {} })),
  /collides with canonical journal/
);
const standaloneOtherCollisionSource = tierSource.replace(
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],",
  "['JCE', 'Journal of Cardiovascular Electrophysiology'],\n    ['Nature Methods', 'Nature'],"
);
assert.throws(
  () => vm.runInContext(standaloneOtherCollisionSource, vm.createContext({ window: {}, globalThis: {} })),
  /collides with canonical journal/
);

// 6. Weekly mode: AI chip matches AI journals only & nonJournal chip hides when 0 papers
ctx.state.mode = 'weekly';
ctx.FEEDS.items = papers;
ctx.selectWholeTier('ai');
assert.deepEqual(idsFor(), ['ai', 'bmcai', 'plosai']);
assert.equal(ctx.weeklyTitleCountText(1, 2), '· AI 期刊 1');

let renderedRowHtml = '';
ctx.$ = sel => (sel === '#qfChipRow' ? { set innerHTML(v) { renderedRowHtml = v; }, get innerHTML() { return renderedRowHtml; }, scrollLeft: 0, dataset: {}, scrollWidth: 0, clientWidth: 1000, classList: { toggle() {} } } : sel === '#quickBar' ? { hidden: false } : null);
ctx.renderQuickFilters();
assert(renderedRowHtml.includes('data-qf-jtier="ai"'), 'weekly bar renders AI journal chip');
assert(renderedRowHtml.includes('data-qf-jtier-menu="ai"'), 'weekly AI chip keeps journal list caret');
assert(!renderedRowHtml.includes('AI 医疗、AI 前沿，以及发在 AI 期刊的稿子'), 'old theme-merged tooltip removed');

ctx.state.mode = 'library';
ctx.state.journalTier = '';
ctx.__papers = papers;
ctx.renderQuickFilters();
assert.equal(renderedRowHtml.includes('data-qf-jtier="nonJournal"'), true, 'nonJournal chip renders when papers exist');
ctx.__papers = papers.filter(p => p.id !== 'arxiv');
ctx.renderQuickFilters();
assert.equal(renderedRowHtml.includes('data-qf-jtier="nonJournal"'), false, 'nonJournal chip hides when 0 papers');

// 7. Dropdown ordering (picked first, positive counts next, 0-count last), alias search, no '建议' badge
ctx.state.mode = 'library';
ctx.__papers = [
  { id: 'p-natbme', journal: 'Nature Biomedical Engineering' },
  { id: 'p-arab', journal: 'Arabian Journal for Science and Engineering' },
  { id: 'p-unlisted', journal: 'Some Regional Cardiology Journal' },
  { id: 'p-jce', journal: 'Journal of Cardiovascular Electrophysiology' },
  { id: 'p-zh', journal: 'Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)' }
];
const otherRows = ctx.tierJournalRows('other');
assert.ok(otherRows.some(r => r.name === 'Arabian Journal for Science and Engineering' && r.n === 1 && r.suggested === false));
assert.ok(otherRows.some(r => r.name === 'Some Regional Cardiology Journal' && r.n === 1 && r.suggested === false));
assert.equal(otherRows.some(r => r.name === 'Nature Biomedical Engineering'), false, 'NatBME moved to basicTranslational');
assert.equal(otherRows.some(r => r.name === 'Nature Cardiovascular Research'), false, 'NCVR moved to basicTranslational');

// CardioClinical dropdown: positive rows come before 0-count rows; picked journal is pinned at top; no .qf-suggested
ctx.state.journalTier = '';
ctx.state.journals = [];
ctx.state.favoriteJournals = ['JCE', 'National Medical Journal of China (中华医学杂志)'];
const cardioRows = ctx.tierJournalRows('cardioClinical');
const firstZeroIdx = cardioRows.findIndex(r => r.n === 0);
assert.ok(firstZeroIdx > 0, 'positive-count journals appear before 0-count journals');
assert.ok(cardioRows.slice(0, firstZeroIdx).every(r => r.n > 0), 'all rows before first zero have n > 0');
assert.ok(cardioRows.slice(firstZeroIdx).every(r => r.n === 0), 'all rows from first zero onward have n === 0');

const cardioHtml = ctx.journalListHtml('', 'cardioClinical');
assert.equal(cardioHtml.includes('qf-suggested'), false, 'no .qf-suggested badge rendered');
assert.equal(cardioHtml.includes('建议'), false, 'no 建议 text rendered');
assert.ok(/data-qf-follow="Journal of Cardiovascular Electrophysiology"[^>]*aria-pressed="true"/.test(cardioHtml),
  'followed alias JCE highlights canonical row in dropdown');

// Abbreviation & bilingual search in dropdown
const jceSearchHtml = ctx.journalListHtml('JCE', 'cardioClinical');
assert.ok(jceSearchHtml.includes('data-qf-pick-journal="Journal of Cardiovascular Electrophysiology"'),
  'searching JCE finds Journal of Cardiovascular Electrophysiology');
const zhSearchHtml = ctx.journalListHtml('中华心血管', 'cardioClinical');
assert.ok(zhSearchHtml.includes('data-qf-pick-journal="中华心血管病杂志"'),
  'searching 中华心血管 finds 中华心血管病杂志');
const pinyinSearchHtml = ctx.journalListHtml('zhonghua xin', 'cardioClinical');
assert.ok(pinyinSearchHtml.includes('data-qf-pick-journal="中华心血管病杂志"'),
  'searching pinyin alias finds 中华心血管病杂志');
const natBmeSearchHtml = ctx.journalListHtml('Nat Biomed Eng', 'basicTranslational');
assert.ok(natBmeSearchHtml.includes('data-qf-pick-journal="Nature Biomedical Engineering"'),
  'searching Nat Biomed Eng finds Nature Biomedical Engineering');
const natRevClinOncolSearchHtml = ctx.journalListHtml('Nat Rev Clin Oncol', 'basicTranslational');
assert.ok(natRevClinOncolSearchHtml.includes('data-qf-pick-journal="Nature Reviews Clinical Oncology"'),
  'searching Nat Rev Clin Oncol finds Nature Reviews Clinical Oncology');
const sciRobotSearchHtml = ctx.journalListHtml('Sci Robot', 'ai');
assert.ok(sciRobotSearchHtml.includes('data-qf-pick-journal="Science Robotics"'),
  'searching Sci Robot finds Science Robotics');
const jnisSearchHtml = ctx.journalListHtml('J Neurointerv Surg', 'cardioClinical');
assert.ok(jnisSearchHtml.includes('data-qf-pick-journal="Journal of NeuroInterventional Surgery"'),
  'searching J Neurointerv Surg finds Journal of NeuroInterventional Surgery');
const zhWaikeSearchHtml = ctx.journalListHtml('Zhonghua Wai Ke Za Zhi', 'generalMedicine');
assert.ok(zhWaikeSearchHtml.includes('data-qf-pick-journal="中华外科杂志"'),
  'searching Zhonghua Wai Ke Za Zhi finds 中华外科杂志');

// Picked 0-count journal pins at top of dropdown
ctx.state.journalTier = 'cardioClinical';
ctx.state.journals = ['Europace'];
const pinnedHtml = ctx.journalListHtml('', 'cardioClinical');
const firstRowMatch = pinnedHtml.match(/data-qf-journal="([^"]+)"/);
assert.equal(firstRowMatch && firstRowMatch[1], 'Europace', 'picked journal pins to top of dropdown');
ctx.state.journalTier = '';
ctx.state.journals = [];
ctx.state.favoriteJournals = [];

// 8. Radar journal counts must use the same filters as the rendered stream (across all 8 visible tiers).
const radar = createHarness();
const filtersPart = (start, end) => filtersSource.slice(filtersSource.indexOf(start), filtersSource.indexOf(end));
Object.assign(radar, {
  beijingToday: () => '2026-11-19',
  paperLane: p => p.lane,
  quicklookOf: () => null,
  paperDerived: p => (p.derived ||= { text: null }),
  foldSearch: s => s.toLowerCase(),
  queryMatches: (text, q) => text.includes(q),
  exactDoi: () => '',
  isCaseReport: p => p.studyDesign === '病例报告'
});
vm.runInContext([
  filtersPart('  function hasAbstract(', '  // 摘要明显不完整'),
  filtersPart('  function datePrecision(', '  function dateLabel('),
  filtersPart('  function inLane(', '  const usesLane'),
  filtersPart('  function paperSearchText(', '  // Render Sidebar Filters')
].join('\n'), radar);

// Order aligned 1-to-1 with jt.tiers:
// ['tier1', 'tier2', 'cardioClinical', 'generalMedicine', 'ai', 'basicTranslational', 'nonJournal', 'other']
const journals = [
  'Nature',
  'Circulation',
  'Stroke',
  'JAMA Network Open',
  'NEJM AI',
  'Circulation Research',
  'arXiv',
  'Some Regional Cardiology Journal'
];
const eligible = { date: '2026-11-19', title: 'Heart study', lane: 'cardio',
  summary: 'Abstract', tags: ['#心衰/心肌'], studyDesign: 'RCT', clinicalTier: '心血管' };
radar.__papers = journals.flatMap(journal => [
  { ...eligible, journal },
  { ...eligible, journal, date: '2026-11-08' },
  { ...eligible, journal, title: 'Other keyword' },
  { ...eligible, journal, minor: true },
  { ...eligible, journal, summary: '' },
  { ...eligible, journal, tags: ['#其他'] },
  { ...eligible, journal, studyDesign: '队列研究' },
  { ...eligible, journal, clinicalTier: '综合医学与其他' },
  { ...eligible, journal, lane: 'aitech' }
]);
radar.__papers.push(
  ...Array.from({ length: 5 }, () => ({ ...eligible, journal: 'Nature Machine Intelligence', lane: 'aitech' })),
  { ...eligible, journal: 'npj Digital Medicine' },
  { ...eligible, journal: 'Out of scope regional journal', lane: 'aitech' }
);
const radarDefaults = { mode: 'candidates', lane: 'core', range: '14', search: '', publisher: '',
  tag: '', tags: [], studyDesign: '', reading: '', clinicalTier: '', journalTier: '', journals: [], journal: '',
  favoritesOnly: false };
const resetRadar = extra => Object.assign(radar.state, radarDefaults, extra);
const rowCount = (html, journal) => {
  const row = html.split('data-qf-pick-journal="' + radar.esc(journal) + '"')[1];
  assert.ok(row, 'missing journal row: ' + journal);
  return Number(row.match(/<small>(\d+)<\/small>/)[1]);
};
resetRadar();
const defaultAi = radar.journalListHtml('', 'ai');
radar.toggleJournalInTier('ai', 'Nature Machine Intelligence');
assert.equal(rowCount(defaultAi, 'Nature Machine Intelligence'), radar.getFilteredArticles().length,
  'regression: five out-of-lane Nature Machine Intelligence papers must display as zero');
assert.match(defaultAi, /class="qf-jrow is-empty" data-qf-journal="Nature Machine Intelligence"/);
assert.equal(rowCount(defaultAi, 'JMIR'), 0, 'a journal that has no data stays at zero');

const active = { range: '7', search: 'heart', tag: '#心衰/心肌', studyDesign: 'RCT',
  reading: 'abstract', clinicalTier: '心血管' };
for (const [i, tier] of jt.tiers.entries()) {
  resetRadar(active);
  const html = radar.journalListHtml('', tier.id);
  const rows = radar.tierJournalRows(tier.id);
  assert.ok(rows.length > 0, tier.short + ' must have journal rows');
  for (const { name } of rows) {
    resetRadar(active);
    radar.toggleJournalInTier(tier.id, name);
    assert.equal(rowCount(html, name), radar.getFilteredArticles().length, tier.short + ': ' + name);
  }
  resetRadar(active);
  radar.selectWholeTier(tier.id);
  const tierCount = rows.reduce((sum, { name }) => sum + rowCount(html, name), 0);
  assert.equal(tierCount, radar.getFilteredArticles().length, tier.short + ': whole tier');
  assert.equal(rowCount(html, journals[i]), 1, 'one eligible paper: ' + journals[i]);
}
resetRadar({ ...active, publisher: 'Different Publisher' });
assert.equal(radar.getFilteredArticles().length, 0);
assert.equal(rowCount(radar.journalListHtml('', 'ai'), 'NEJM AI'), 1, 'a journal choice replaces the publisher');
radar.toggleJournalInTier('ai', 'NEJM AI');
assert.equal(rowCount(radar.journalListHtml('', 'ai'), 'npj Digital Medicine'), 1, 'other eligible journals remain selectable for OR');
radar.toggleJournalInTier('ai', 'npj Digital Medicine');
assert.equal(radar.getFilteredArticles().length, 2);
assert.deepEqual(Array.from(radar.state.journals), ['NEJM AI', 'npj Digital Medicine'], 'filtered-out journals do not collapse the subset to a whole tier');
resetRadar({ ...active, favoritesOnly: true, favoriteJournals: ['NEJM AI'] });
assert.equal(rowCount(radar.journalListHtml('', 'ai'), 'npj Digital Medicine'), 0, 'followed-only filter is retained');
assert.equal(rowCount(radar.journalListHtml('', 'ai'), 'NEJM AI'), 1);
resetRadar({ mode: 'library', search: 'no match' });
const libNoMatchHtml = radar.journalListHtml('', 'ai');
assert.equal(rowCount(libNoMatchHtml, 'Nature Machine Intelligence'), 0, 'library menu counts reflect active scope instead of full-column 5');
radar.toggleJournalInTier('ai', 'Nature Machine Intelligence');
assert.equal(
  rowCount(libNoMatchHtml, 'Nature Machine Intelligence'),
  radar.getFilteredArticles().length,
  'library menu count equals actual filtered result count after picking journal'
);

// 9. Library mode: scoped counts, 0-count journals sorted last, picked pinned first, click results match displayed counts (Stroke 0 / JCE 1)
{
  const libListeners = {};
  const lib = createHarness();
  Object.assign(lib, {
    beijingToday: () => '2026-11-19',
    paperLane: p => p.lane,
    quicklookOf: () => null,
    paperDerived: p => (p.derived ||= { text: null }),
    foldSearch: s => String(s || '').toLowerCase(),
    queryMatches: (text, q) => String(text || '').toLowerCase().includes(String(q || '').toLowerCase()),
    exactDoi: () => '',
    isCaseReport: p => p.studyDesign === '病例报告',
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(evt, fn) { libListeners[evt] = fn; },
      activeElement: null
    },
    renderSidebarFilters: () => {},
    renderStream: () => { lib.syncUrl(); }
  });
  vm.runInContext([
    filtersPart('  function hasAbstract(', '  // 摘要明显不完整'),
    filtersPart('  function datePrecision(', '  function dateLabel('),
    filtersPart('  function inLane(', '  const usesLane'),
    filtersPart('  function paperSearchText(', '  // Render Sidebar Filters'),
    qfSource.slice(qfSource.indexOf("  document.addEventListener('click'"), qfSource.indexOf("  document.addEventListener('input'"))
  ].join('\n'), lib);
  assert.equal(typeof libListeners.click, 'function', 'library click listener registered');

  const libPapers = [
    {
      id: 'lib-stroke',
      journal: 'Stroke',
      cleanJournal: 'Stroke',
      title: 'Coronary stent optimization outcomes',
      summary: 'Abstract',
      lane: 'cardio',
      date: '2026-11-18',
      tags: ['#冠脉介入'],
      studyDesign: '队列研究',
      clinicalTier: '心血管',
      publisher: 'AHA'
    },
    {
      id: 'lib-jce',
      journal: 'Journal of Cardiovascular Electrophysiology',
      cleanJournal: 'Journal of Cardiovascular Electrophysiology',
      title: 'Catheter ablation for atrial fibrillation',
      summary: 'Abstract',
      lane: 'cardio',
      date: '2026-11-18',
      tags: ['#房颤/电生理'],
      studyDesign: '队列研究',
      clinicalTier: '心血管',
      publisher: 'Wiley'
    },
    {
      id: 'lib-hr-general',
      journal: 'Heart Rhythm',
      cleanJournal: 'Heart Rhythm',
      title: 'Catheter ablation in non-cardio lane fixture',
      summary: 'Abstract',
      lane: 'general',
      date: '2026-11-18',
      tags: ['#房颤/电生理'],
      studyDesign: '队列研究',
      clinicalTier: '心血管',
      publisher: 'Elsevier'
    }
  ];
  lib.__papers = libPapers;
  const resetLib = (extra = {}) => Object.assign(lib.state, {
    mode: 'library',
    lane: 'core',
    range: 'all',
    search: 'ablation',
    publisher: '',
    tag: '',
    tags: [],
    topicUnclassified: false,
    studyDesign: '',
    reading: '',
    clinicalTier: '',
    journalTier: '',
    journalTierLegacy: false,
    journals: [],
    journal: '',
    favoritesOnly: false,
    excludeCaseReports: false,
    ftFilter: ''
  }, extra);
  const parseLibRows = html => [...html.matchAll(/<button type="button" class="qf-jname" data-qf-pick-journal="([^"]+)" data-qf-journal-tier="([^"]+)" aria-pressed="(true|false)"([^>]*)><span class="qf-jlabel">[^<]*<\/span><small>(\d+)<\/small><\/button>/g)]
    .map(m => ({ name: m[1], tier: m[2], pressed: m[3] === 'true', disabled: /\bdisabled\b/.test(m[4]), n: Number(m[5]) }));
  const clickJournalRow = (html, journalName) => {
    const row = parseLibRows(html).find(r => r.name === journalName);
    assert.ok(row, 'missing library menu row: ' + journalName);
    assert.equal(row.disabled, false, 'library menu row remains clickable: ' + journalName);
    const attrs = {
      'data-qf-pick-journal': row.name,
      'data-qf-journal-tier': row.tier
    };
    const target = {
      disabled: row.disabled,
      hasAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k),
      getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      closest(sel) {
        for (const part of sel.split(',').map(x => x.trim())) {
          const m = part.match(/^\[([a-zA-Z0-9_-]+)\]$/);
          if (m && target.hasAttribute(m[1])) return target;
        }
        return null;
      }
    };
    libListeners.click({ target, preventDefault() {}, stopPropagation() {} });
  };

  resetLib();
  const libHtml = lib.journalListHtml('', 'cardioClinical');
  const libRows = parseLibRows(libHtml);
  const jceIdx = libRows.findIndex(r => r.name === 'Journal of Cardiovascular Electrophysiology');
  const strokeIdx = libRows.findIndex(r => r.name === 'Stroke');
  assert.ok(jceIdx >= 0 && strokeIdx >= 0, 'JCE and Stroke both present in library cardioClinical menu');
  assert.equal(libRows[jceIdx].n, 1, 'JCE shows 1 in library current scope');
  assert.equal(libRows[strokeIdx].n, 0, 'Stroke shows 0 in library current scope');
  assert.ok(jceIdx < strokeIdx, 'JCE (1) sorts before Stroke (0) even though Stroke precedes JCE in JOURNAL_TIERS');
  const hrIdx = libRows.findIndex(r => r.name === 'Heart Rhythm');
  assert.equal(libRows[hrIdx].n, 0, 'lane=core excludes Heart Rhythm general-lane paper from library count');

  // 点击 JCE：结果数匹配菜单显示的 1
  clickJournalRow(libHtml, 'Journal of Cardiovascular Electrophysiology');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-jce']);
  assert.equal(lib.getFilteredArticles().length, libRows[jceIdx].n, 'clicking JCE matches displayed count 1');

  // 重置并点击 Stroke：结果数匹配菜单显示的 0
  resetLib();
  clickJournalRow(libHtml, 'Stroke');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), []);
  assert.equal(lib.getFilteredArticles().length, libRows[strokeIdx].n, 'clicking Stroke matches displayed count 0');

  // 已选刊继续置顶（即使自身在当前范围 0 篇，保留 is-empty 与零篇后置），点击取消后恢复全范围 1 篇；其后仍是 1 篇的 JCE，其余 0 篇刊在后
  const pinnedHtml = lib.journalListHtml('', 'cardioClinical');
  const pinnedRows = parseLibRows(pinnedHtml);
  assert.equal(pinnedRows[0].name, 'Stroke');
  assert.equal(pinnedRows[0].pressed, true);
  assert.match(pinnedHtml, /<div class="qf-jrow is-on is-empty" data-qf-journal="Stroke"/);
  assert.equal(pinnedRows[0].n, 1);
  assert.equal(pinnedRows[1].name, 'Journal of Cardiovascular Electrophysiology');
  assert.equal(pinnedRows[1].n, 1);
  clickJournalRow(pinnedHtml, 'Stroke');
  assert.equal(lib.getFilteredArticles().length, pinnedRows[0].n, 'cancelling only selected 0-count journal restores full scoped list');

  // 存在会被点选替换的 publisher / 其它 tier 条件时，仍按替换后的实际篇数计数
  resetLib({ publisher: 'Other Publisher', journalTier: 'ai' });
  const replacedHtml = lib.journalListHtml('', 'cardioClinical');
  const replacedRows = parseLibRows(replacedHtml);
  assert.equal(replacedRows.find(r => r.name === 'Journal of Cardiovascular Electrophysiology').n, 1);
  assert.equal(replacedRows.find(r => r.name === 'Stroke').n, 0);
  clickJournalRow(replacedHtml, 'Journal of Cardiovascular Electrophysiology');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-jce']);

  // 多选连续点击：已选 Stroke（1 篇）时，JCE 显示 2（并集），连续点 JCE 得 2 篇；再点取消回到 1 篇 / 全部 2 篇
  resetLib({ search: '' });
  const multiStep1Html = lib.journalListHtml('', 'cardioClinical');
  const multiStep1Rows = parseLibRows(multiStep1Html);
  assert.equal(multiStep1Rows.find(r => r.name === 'Stroke').n, 1);
  assert.equal(multiStep1Rows.find(r => r.name === 'Journal of Cardiovascular Electrophysiology').n, 1);
  clickJournalRow(multiStep1Html, 'Stroke');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-stroke']);

  const afterStrokeHtml = lib.journalListHtml('', 'cardioClinical');
  const afterStrokeRows = parseLibRows(afterStrokeHtml);
  assert.equal(afterStrokeRows[0].name, 'Stroke', 'selected Stroke pinned first');
  assert.equal(afterStrokeRows[0].pressed, true);
  assert.equal(afterStrokeRows[0].n, 2, 'cancelling sole selected Stroke restores both core papers');
  const jceAfterStroke = afterStrokeRows.find(r => r.name === 'Journal of Cardiovascular Electrophysiology');
  const hrAfterStroke = afterStrokeRows.find(r => r.name === 'Heart Rhythm');
  assert.equal(jceAfterStroke.n, 2, 'JCE row shows union total 2 when Stroke (1) is already selected');
  assert.equal(hrAfterStroke.n, 1, '0-count Heart Rhythm row shows union total 1 while staying sorted after JCE');
  assert.ok(afterStrokeRows.indexOf(jceAfterStroke) < afterStrokeRows.indexOf(hrAfterStroke), 'positive own-count JCE sorts before 0-count Heart Rhythm');
  assert.match(afterStrokeHtml, /<div class="qf-jrow is-empty" data-qf-journal="Heart Rhythm"/);

  clickJournalRow(afterStrokeHtml, 'Journal of Cardiovascular Electrophysiology');
  assert.equal(lib.getFilteredArticles().length, jceAfterStroke.n, 'clicking JCE matches displayed union count 2');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-stroke', 'lib-jce']);

  const afterBothHtml = lib.journalListHtml('', 'cardioClinical');
  const afterBothRows = parseLibRows(afterBothHtml);
  const strokeDeselect = afterBothRows.find(r => r.name === 'Stroke');
  const jceDeselect = afterBothRows.find(r => r.name === 'Journal of Cardiovascular Electrophysiology');
  assert.equal(strokeDeselect.pressed, true);
  assert.equal(jceDeselect.pressed, true);
  assert.equal(strokeDeselect.n, 1, 'cancelling Stroke leaves JCE (1)');
  assert.equal(jceDeselect.n, 1, 'cancelling JCE leaves Stroke (1)');

  clickJournalRow(afterBothHtml, 'Stroke');
  assert.equal(lib.getFilteredArticles().length, strokeDeselect.n, 'cancelling Stroke matches displayed count 1');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-jce']);

  const afterCancelStrokeHtml = lib.journalListHtml('', 'cardioClinical');
  const afterCancelStrokeRows = parseLibRows(afterCancelStrokeHtml);
  const jceFinal = afterCancelStrokeRows.find(r => r.name === 'Journal of Cardiovascular Electrophysiology');
  assert.equal(jceFinal.n, 2, 'cancelling last selected JCE restores full scoped count 2');
  clickJournalRow(afterCancelStrokeHtml, 'Journal of Cardiovascular Electrophysiology');
  assert.equal(lib.getFilteredArticles().length, jceFinal.n, 'cancelling last selected journal matches displayed count 2');
  assert.deepEqual(lib.getFilteredArticles().map(p => p.id), ['lib-stroke', 'lib-jce']);

  // 10. skip='pub' equivalence & skipping journal matching when building source facet counts
  const cardioNames = Array.from(jt.namesInTier('cardioClinical', true));
  const perfPapers = cardioNames.slice(0, 55).map((journal, idx) => ({
    id: 'perf-' + idx,
    journal,
    cleanJournal: journal,
    title: idx % 2 === 0 ? 'Cardio trial ' + idx : 'Other study ' + idx,
    summary: 'Abstract',
    lane: 'cardio',
    date: '2026-11-18',
    tags: idx % 3 === 0 ? ['#冠脉介入'] : ['#房颤/电生理'],
    studyDesign: idx % 2 === 0 ? '队列研究' : 'RCT',
    clinicalTier: '心血管',
    publisher: 'Pub' + (idx % 3)
  }));
  lib.__papers = perfPapers;
  resetLib({
    search: 'trial',
    studyDesign: '队列研究',
    clinicalTier: '心血管',
    journalTier: 'cardioClinical',
    journals: cardioNames.slice(0, 50),
    publisher: 'Pub1'
  });
  let journalFilterCalls = 0;
  const origPaperMatchesJournalFilter = lib.paperMatchesJournalFilter;
  lib.paperMatchesJournalFilter = p => {
    journalFilterCalls += 1;
    return origPaperMatchesJournalFilter(p);
  };
  const skippedIds = perfPapers.filter(p => lib.matchesFilters(p, false, 'pub')).map(p => p.id);
  assert.equal(journalFilterCalls, 0, "matchesFilters(..., 'pub') skips paperMatchesJournalFilter completely");
  lib.paperMatchesJournalFilter = origPaperMatchesJournalFilter;

  const savedTier = lib.state.journalTier;
  const savedJournals = lib.state.journals.slice();
  const savedPub = lib.state.publisher;
  lib.state.journalTier = '';
  lib.state.journals = [];
  lib.state.publisher = '';
  const clearedIds = perfPapers.filter(p => lib.matchesFilters(p, false)).map(p => p.id);
  assert.deepEqual(skippedIds, clearedIds, "skip='pub' produces identical results to clearing journal/tier/publisher filters");
  lib.state.journalTier = savedTier;
  lib.state.journals = savedJournals;
  lib.state.publisher = savedPub;
}

console.log('journal-tiers unit checks passed');
