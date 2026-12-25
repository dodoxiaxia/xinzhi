/**
 * 心知 AIHOT-Med · Modern Clinical Literature Intelligence Platform
 * High-performance client-side multi-dimensional faceted aggregator.
 *
 * Built from src/app/*.js (joined in name order) by scripts/build_sources.py;
 * edit those parts, not app.js. src/app/00-core-data.js · data normalisation,
 * radar archive, search terms, supplemental DOI library.
 */
'use strict';

(function () {
  // Global Data
  const FEEDS = window.FEEDS || { items: [] };
  const LIBRARY = window.LIBRARY || { papers: [] };
  // The build lists the papers whose file the server can find in the literature index; local preview data has no list and keeps the old rule.
  const PDF_LIBRARY_IDS = new Set(Array.isArray(LIBRARY.pdfIds) ? LIBRARY.pdfIds.map(String) : LIBRARY.papers.filter(p => p.doi || p.title).map(p => String(p.id)));
  const CURATED = window.CURATED || [];
  const HEALTH = window.SOURCE_HEALTH || { sources: [] };
  const CONTENT_STATUS = window.CONTENT_STATUS || {};

  // ---- Data normalisation (runs once): tidy titles/journals/links so filters and cards behave ----
  const KIND_MAP = { Articles: '', Article: '', Comment: '评论', Correspondence: '来信', Review: '综述', Viewpoint: '观点', News: '新闻', Series: '系列', 'World Report': '世界报道', Editorial: '社论', Obituary: '讣告' };
  const MINOR_RE = /^(author correction|publisher correction|correction to|correction:|erratum|retraction|letter by|response by|response to|reply to|reply by|reply:|comment on|regarding)/i;
  function shortJournal(j) {
    if (!j) return j;
    const s0 = String(j).split(' : ')[0].trim();
    return s0.length > 48 ? s0.slice(0, 45) + '…' : s0;
  }
  function normalizePaper(p) {
    const m = /^\[([A-Za-z ]+)\]\s*/.exec(p.title || '');
    if (m) {
      p.kind = Object.prototype.hasOwnProperty.call(KIND_MAP, m[1]) ? KIND_MAP[m[1]] : m[1];
      p.title = p.title.slice(m[0].length);
      if (['评论', '来信', '观点', '新闻', '社论', '世界报道', '讣告'].includes(p.kind)) p.studyDesign = '述评观点';
    }
    // 部分 RSS 只给“期刊, Volume x, Issue y, Page z”这种出处行，并非摘要：移到 citationLine，避免被当成有摘要
    if (p.summary && p.summary.length < 240 && /\b(?:Volume|Vol\.)\s*\d+/i.test(p.summary) && /\b(?:Issue|Page|pp?\.)/i.test(p.summary)) { p.citationLine = p.summary; p.summary = ''; }
    p.minor = p.kind === '来信' || MINOR_RE.test(p.title || '');
    // Retain canonical journal names for citation and matching; CSS handles display width.
    const pm = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/.exec(p.url || '');
    if (pm) { if (!p.pmid) p.pmid = pm[1]; p.url = String(p.url).split('?')[0]; }
  }
  FEEDS.items.forEach(normalizePaper);
  LIBRARY.papers.forEach(normalizePaper);

  // 365-day PubMed title archive (compact rows -> paper objects) feeds the radar's 30 / 90 / 365-day views.
  // Recent rows ship in the first-load bundle; older ones arrive later from radar.js (see loadRadarArchive).
  function radarAbstract(store, pmid) {
    if (!store) return null;
    const key = String(pmid);
    return store[key] || store[pmid] || null;
  }
  function expandRadar(R, onAdd) {
    if (!R || !Array.isArray(R.rows)) return 0;
    const seen = new Set();
    let added = 0;
    const ha = new Set((R.ha || []).map(String));
    const xh = new Set((R.xh || []).map(String));
    const absOf = (store, pmid) => {
      if (!store) return null;
      const key = String(pmid);
      return store[key] || store[pmid] || null;
    };
    FEEDS.items.forEach(p => { if (p.doi) seen.add(String(p.doi).toLowerCase()); if (p.pmid) seen.add('pmid:' + p.pmid); });
    R.rows.forEach(r => {
      if ((r[1] && seen.has(r[1])) || seen.has('pmid:' + r[0])) return;
      const p = {
        id: 'pmid-' + r[0], pmid: r[0], doi: r[1], title: r[8], date: r[2], datePrecision: 'day',
        dateBasis: R.dateBases && typeof R.dateBases[r[0]] === 'string' && R.dateBases[r[0]] ? R.dateBases[r[0]] : 'PubMed 电子/刊期日期',
        journal: R.jn[r[3]], cleanJournal: R.jn[r[3]], publisher: R.pub[r[4]], clinicalTier: R.tier[r[5]], studyDesign: R.design[r[6]],
        tags: r[7].map(i => R.tag[i]), url: r[1] ? 'https://doi.org/' + r[1] : 'https://pubmed.ncbi.nlm.nih.gov/' + r[0] + '/',
        publicationStatus: R.publicationStatuses && R.publicationStatuses[r[0]],
        basis: 'PubMed 题录 · 未核验', archived: true, quantitativeMetrics: {}
      };
      if (R.zh && R.zh[r[0]]) p.titleZh = R.zh[r[0]];
      const pmid = String(r[0]);
      const ab = absOf(R.abs, r[0]) || absOf(window.RADAR_ABS, r[0]);
      if (ab) p.abstractSections = ab.map(x => ({ label: x[0], text: x[1] }));
      else if (ha.has(pmid)) p.ha = 1;
      if (R.lh && R.lh[pmid]) p.lh = R.lh[pmid];
      if (xh.has(pmid)) p.xh = 1;
      normalizePaper(p);
      FEEDS.items.push(p);
      if (p.doi) seen.add(String(p.doi).toLowerCase());
      seen.add('pmid:' + p.pmid);
      added++;
      if (onAdd) onAdd(p);
    });
    return added;
  }
  expandRadar(window.RADAR);
  expandRadar(window.RADAR_ARCHIVE);
  CURATED.forEach(normalizePaper);

  // Chinese -> English search expansion (titles/abstracts are English)
  const ZH_EN = {
    '房颤': ['atrial fibrillation'], '房扑': ['atrial flutter'], '心衰': ['heart failure'], '心力衰竭': ['heart failure'], '消融': ['ablation'],
    '射频': ['radiofrequency'], '冷冻': ['cryo'], '脉冲场': ['pulsed field'], '冠脉': ['coronary'], '冠心病': ['coronary artery disease', 'coronary'],
    '心梗': ['myocardial infarction'], '心肌梗死': ['myocardial infarction'], '高血压': ['hypertension'], '卒中': ['stroke'], '中风': ['stroke'],
    '起搏': ['pacing', 'pacemaker'], '除颤': ['defibrillator'], '瓣膜': ['valve', 'valvular'], '主动脉': ['aortic', 'aorta'], '心肌病': ['cardiomyopathy'],
    '心肌炎': ['myocarditis'], '淀粉样': ['amyloid'], '肺动脉高压': ['pulmonary hypertension', 'pulmonary arterial hypertension'], '心脏骤停': ['cardiac arrest'],
    '猝死': ['sudden cardiac death', 'sudden death'], '左心耳': ['left atrial appendage'], '抗凝': ['anticoagul'], '血脂': ['lipid', 'cholesterol'],
    '他汀': ['statin'], '糖尿病': ['diabetes'], '心电图': ['electrocardiogram', 'ECG'], '心电': ['ECG', 'electrocardio'], '超声': ['echocardiograph', 'ultrasound'],
    '磁共振': ['magnetic resonance', 'CMR'], '影像': ['imaging'], '支架': ['stent'], '介入': ['intervention', 'PCI'], '搭桥': ['bypass', 'CABG'],
    '先心': ['congenital'], '先天性': ['congenital'], '心律失常': ['arrhythmia'], '室速': ['ventricular tachycardia'], '室颤': ['ventricular fibrillation'],
    '心脏康复': ['cardiac rehabilitation'], '穿戴': ['wearable'], '大模型': ['large language model', 'LLM'], '语言模型': ['language model'],
    '人工智能': ['artificial intelligence'], '机器学习': ['machine learning'], '深度学习': ['deep learning'], '预测模型': ['prediction model'],
    '随机对照': ['randomized', 'randomised'], '荟萃': ['meta-analysis'], '综述': ['review'], '指南': ['guideline'], '共识': ['consensus'],
    '心脏': ['cardiac', 'heart'], '血管': ['vascular'], '心血管': ['cardiovascular'], '血栓': ['thrombo'], '出血': ['bleeding', 'hemorrhage'],
    '肥厚': ['hypertrophic'], '扩张型': ['dilated'], '二尖瓣': ['mitral'], '三尖瓣': ['tricuspid']
  };
  // Record the original keys before adding whole-word translations. New compounds
  // can then widen a search while retaining matches from an older segmentation.
  const zhTerms = ((legacy, additions) => ({
    keys: Object.keys(Object.assign(ZH_EN, additions)).sort((a, b) => b.length - a.length), legacy
  }))(new Set(Object.keys(ZH_EN)), {
    '心包炎': ['pericarditis'], '心包': ['pericardium', 'pericardial', 'pericarditis'],
    '主动脉夹层': ['aortic dissection', 'aortic dissections', 'dissection of the aorta'],
    '动脉粥样硬化': ['atherosclerosis', 'atherosclerotic'], '心源性休克': ['cardiogenic shock'],
    '房间隔缺损': ['atrial septal defect', 'atrial septal defects'], '卵圆孔未闭': ['patent foramen ovale'],
    '晕厥': ['syncope', 'syncopal'], '长QT': ['long QT', 'QT prolongation', 'prolonged QT', 'LQTS'],
    '希氏束起搏': ['His bundle pacing', 'His-bundle pacing'],
    '左束支起搏': ['left bundle branch pacing', 'left bundle-branch pacing', 'left bundle branch area pacing'],
    '传导阻滞': ['atrioventricular block', 'atrioventricular blocks', 'heart block', 'bundle branch block', 'conduction block'],
    '心脏再同步': ['cardiac resynchronization therapy', 'cardiac resynchronisation therapy'],
    '肌钙蛋白': ['troponin', 'troponins'], '利钠肽': ['natriuretic peptide', 'natriuretic peptides', 'NT-proBNP'],
    '心脏移植': ['heart transplantation', 'heart transplant', 'heart transplants', 'cardiac transplantation'],
    '睡眠呼吸暂停': ['sleep apnea', 'sleep apnoea'], '川崎病': ['Kawasaki disease', "Kawasaki's disease"],
    '钙化积分': ['calcium score', 'calcium scoring', 'calcium scores', 'Agatston score'], '斑块': ['plaque', 'plaques'],
    '肥胖': ['obesity', 'obese', 'adiposity'], '肾': ['renal', 'kidney', 'kidneys'],
    '房早': ['premature atrial contraction', 'premature atrial contractions', 'atrial ectopy', 'atrial extrasystoles'],
    '室早': ['premature ventricular contraction', 'premature ventricular contractions', 'ventricular ectopy', 'ventricular extrasystoles', 'PVCs'],
    '心动过速': ['tachycardia', 'tachycardias'], '心动过缓': ['bradycardia', 'bradycardias'],
    '冠脉CT': ['coronary computed tomography angiography', 'coronary CT angiography', 'coronary computed tomography', 'coronary CT'],
    '心肌灌注': ['myocardial perfusion'], '胆固醇': ['cholesterol', 'hypercholesterolemia', 'hypercholesterolaemia'],
    '炎症': ['inflammation', 'inflammatory'],
    '肿瘤心脏病': ['cardio-oncology', 'cardiooncology', 'onco-cardiology'],
    '妊娠': ['pregnancy', 'pregnant', 'gestational', 'preeclampsia', 'pre-eclampsia'],
    '儿童': ['children', 'child', 'childhood', 'pediatric', 'paediatric', 'infant', 'infants', 'adolescent', 'adolescents'],
    '老年': ['elderly', 'older adult', 'older adults', 'older patients', 'geriatric', 'geriatrics', 'octogenarians'],
    '女性': ['women', 'woman', 'female', 'females'], '男性': ['men', 'man', 'male', 'males'],
    '射血分数保留': ['heart failure with preserved ejection fraction'],
    '射血分数降低': ['heart failure with reduced ejection fraction'],
    '体外膜肺氧合': ['extracorporeal membrane oxygenation'],
    '钠葡萄糖协同转运蛋白2': ['sodium-glucose cotransporter 2']
  });
  const SEARCH_APOSTROPHES = /[\u2018\u2019\u201B\u02BC\u02B9\u2032\uFF07]/g;
  const SEARCH_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\uFF02]/g;
  // 检索两侧都过它，题名/摘要里的弯引号与键盘直引号互认。
  function foldSearch(value) {
    return String(value == null ? '' : value).replace(SEARCH_APOSTROPHES, "'").replace(SEARCH_QUOTES, '"').toLowerCase();
  }
  // Segment adjacent Chinese terms: 房颤消融 and 房颤 消融 both mean AND.
  // The segmentation depends only on the query, so it is planned once per query string
  // (the filter calls this for every paper; re-segmenting per paper froze 14k-row searches).
  function queryMatches(text, q, explain = false) {
    const plans = queryMatches.plans || (queryMatches.plans = new Map());
    let plan = plans.get(q);
    if (!plan) {
      const escapePattern = value => foldSearch(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      const whole = value => new RegExp('\\b' + escapePattern(value) + '\\b');
      const families = [
        [['AF'], ['atrial fibrillation']],
        [['HFpEF'], ['heart failure with preserved ejection fraction']],
        [['HFrEF'], ['heart failure with reduced ejection fraction']],
        [['TAVI', 'TAVR'], ['transcatheter aortic valve implantation', 'transcatheter aortic valve replacement']],
        [['PCI'], ['percutaneous coronary intervention', 'percutaneous coronary interventions']],
        [['CRT'], ['cardiac resynchronization therapy', 'cardiac resynchronisation therapy']],
        [['LBBAP'], ['left bundle branch area pacing', 'left bundle branch-area pacing', 'left bundle-branch area pacing']],
        [['HBP'], ['His bundle pacing', 'His-bundle pacing']],
        [['SGLT2', 'SGLT2i'], ['sodium-glucose cotransporter 2', 'sodium glucose cotransporter 2', 'sodium-glucose co-transporter 2']],
        [['ECMO'], ['extracorporeal membrane oxygenation']],
        [['CCTA'], ['coronary computed tomography angiography', 'coronary CT angiography']],
        [['PFO'], ['patent foramen ovale']],
        [['ASD'], ['atrial septal defect', 'atrial septal defects']],
        [['AVB'], ['atrioventricular block', 'atrioventricular blocks']],
        [['LQTS'], ['long QT syndrome']],
        [['NT-proBNP'], ['N-terminal pro-B-type natriuretic peptide']],
        [['PVC', 'PVCs'], ['premature ventricular contraction', 'premature ventricular contractions']],
        [['PAC', 'PACs'], ['premature atrial contraction', 'premature atrial contractions']]
      ];
      const aliases = new Map();
      const phrases = new Map();
      const forms = new Map();
      for (const [short, long] of families) {
        const variants = [...short, ...long];
        const family = { variants, pattern: new RegExp('\\b(?:' + variants.map(escapePattern).join('|') + ')\\b') };
        for (const name of variants) forms.set(foldSearch(name), variants);
        for (const name of short) aliases.set(foldSearch(name), { name, ...family });
        for (const name of long) {
          const words = foldSearch(name).split(' ');
          if (!phrases.has(words[0])) phrases.set(words[0], []);
          phrases.get(words[0]).push({ name, words, ...family });
        }
      }
      const matches = (text, alternatives) => alternatives.some(a => typeof a === 'string' ? text.includes(a) : a.test(text));
      const expansion = new Map();
      const describe = (name, variants) => expansion.set(name, [...new Set(variants)].filter(v => v !== name));
      const keys = zhTerms.keys.map(name => [name, foldSearch(name)]);
      const legacyKeys = keys.filter(([name]) => zhTerms.legacy.has(name));
      const appendLiteral = (parts, literal) => {
        let start = 0;
        // An alias can border Han text, even when that text has no dictionary entry.
        for (const match of literal.matchAll(/\b[a-z0-9]+(?:-[a-z0-9]+)*\b/g)) {
          const [alias] = match;
          const end = match.index + alias.length;
          const touchesHan = /\p{Script=Han}$/u.test(literal.slice(0, match.index)) ||
            /^\p{Script=Han}/u.test(literal.slice(end));
          if (!aliases.has(alias) || !touchesHan) continue;
          if (start < match.index) parts.push({ term: literal.slice(start, match.index) });
          parts.push({ term: alias });
          start = end;
        }
        if (start < literal.length) parts.push({ term: literal.slice(start) });
      };
      const segment = (term, terms) => {
        const parts = [];
        for (let start = 0; start < term.length;) {
          const zh = terms.find(([, key]) => term.startsWith(key, start));
          if (zh) { parts.push({ zh: zh[0], term: zh[1] }); start += zh[1].length; continue; }
          let end = start + 1;
          while (end < term.length && !terms.some(([, key]) => term.startsWith(key, end))) end++;
          appendLiteral(parts, term.slice(start, end));
          start = end;
        }
        return parts;
      };
      const compile = ({ zh, term }, report) => {
        if (zh) {
          const translations = ZH_EN[zh];
          const related = translations.flatMap(v => forms.get(foldSearch(v)) || []);
          if (report) describe(zh, [...translations, ...related]);
          const translated = zhTerms.legacy.has(zh) ? translations.map(foldSearch) : translations.map(whole);
          return [term, ...translated, ...related.filter(v => !translations.includes(v)).map(whole)];
        }
        const alias = aliases.get(term);
        if (!alias) return [term];
        // TAVR previously expanded to this broader prefix, including e.g. valve-in-valve titles.
        const legacy = term === 'tavr' ? ['transcatheter aortic'] : [];
        if (report) describe(alias.name, [...alias.variants, ...legacy]);
        return [alias.pattern, ...legacy];
      };
      const tests = [];
      const words = foldSearch(q).split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length;) {
        const term = words[i];
        const phrase = phrases.get(term)?.find(p => p.words.every((word, j) => word === words[i + j]));
        if (phrase) {
          describe(phrase.name, phrase.variants);
          tests.push(text => phrase.words.every(word => text.includes(word)) || phrase.pattern.test(text));
          i += phrase.words.length;
          continue;
        }
        i++;
        const parts = segment(term, keys);
        const groups = parts.map(part => compile(part, true));
        const shadowed = parts.some(part => part.zh && !zhTerms.legacy.has(part.zh) &&
          legacyKeys.some(([, key]) => part.term.includes(key)));
        if (parts.length === 1 && !shadowed) {
          const [only] = groups;
          tests.push(only.length === 1 && typeof only[0] === 'string' ? text => text.includes(term) : text => matches(text, only));
          continue;
        }
        const previous = shadowed ? segment(term, legacyKeys).map(part => compile(part, false)) : null;
        const hasAlias = parts.some(part => !part.zh && aliases.has(part.term));
        tests.push(text => (!hasAlias && text.includes(term)) || groups.every(group => matches(text, group)) ||
          (previous && previous.every(group => matches(text, group))));
      }
      plan = { tests, expansion: [...expansion] };
      if (plans.size > 50) plans.clear();
      plans.set(q, plan);
    }
    return explain ? plan.expansion : plan.tests.every(test => test(text));
  }

  // All papers indexed by ID
  const allPapersMap = new Map();
  [...CURATED, ...FEEDS.items, ...LIBRARY.papers].forEach(p => {
    if (p.id && !allPapersMap.has(p.id)) {
      allPapersMap.set(p.id, p);
    }
  });
  const STATIC_DOI_PAPERS = [...CURATED, ...FEEDS.items, ...LIBRARY.papers];
  const REQUEST_LIBRARY_PAPERS = new Set(LIBRARY.papers);
  let requestLibraryPending = !!LIBRARY.deferred;
  function radarShardList() {
    const src = window.RADAR_SRC;
    if (!src) return [];
    if (typeof src === 'string') return [{ src: src, legacy: true, to: '9999-12-31' }];
    return Array.isArray(src.shards) ? src.shards.slice() : [];
  }
  function shardKey(shard) { return shard.month || shard.src; }
  const RADAR_LOAD = { state: radarShardList().length && !window.RADAR_ARCHIVE ? 'idle' : 'loaded', done: new Set(), failed: new Set(), pending: new Set(), absLeft: 0 };
  let radarInFlight = 0;
  const radarQueue = [];
  function rememberRadarPaper(p) {
    if (p.id && !allPapersMap.has(p.id)) allPapersMap.set(p.id, p);
    STATIC_DOI_PAPERS.push(p);
  }
  function refreshAfterRadar() {
    _maxDateCache = null;
    updateHeaderBadges();
    updateHuddleCounter();
    if ($('#huddleModalBackdrop.open')) openHuddleModal();
    if (typeof refreshOpenReader === 'function') refreshOpenReader();
    if (state.mode === 'candidates' || exactDoi(state.search)) { renderSidebarFilters(); renderStream(); }
  }
  function applyRadarAbs(abs) {
    if (!abs || typeof abs !== 'object') return;
    window.RADAR_ABS = Object.assign(window.RADAR_ABS || {}, abs);
    FEEDS.items.forEach(p => {
      if (!p || !p.pmid) return;
      const sections = radarAbstract(abs, p.pmid);
      if (!sections) return;
      p.abstractSections = sections.map(x => ({ label: x[0] || '', text: x[1] || '' }));
      delete p.ha; delete p.lh; delete p.xh;
      forgetPaper(p);
    });
  }
  window.XINZHI_RADAR_ABS = function (body) { applyRadarAbs(body && body.abs); refreshAfterRadar(); };
  window.XINZHI_RADAR_SHARD = function (shard) {
    const key = shard.month || shard.src;
    if (RADAR_LOAD.done.has(key)) return;
    expandRadar(shard, rememberRadarPaper);
    RADAR_LOAD.done.add(key);
    window.RADAR_ARCHIVE = window.RADAR_ARCHIVE || { rows: [] };
    if (Array.isArray(shard.rows)) window.RADAR_ARCHIVE.rows.push(...shard.rows);
    window.XINZHI_RADAR_MONTHS = window.XINZHI_RADAR_MONTHS || [];
    window.XINZHI_RADAR_MONTHS.push(shard.month);
    if (shard.absSrc) loadRadarAbs(shard.absSrc);
  };
  function loadRadarAbs(src) {
    const key = 'abs:' + src;
    if (!src || RADAR_LOAD.done.has(key) || RADAR_LOAD.pending.has(key)) return;
    RADAR_LOAD.pending.add(key);
    RADAR_LOAD.absLeft += 1;
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    const settle = ok => {
      RADAR_LOAD.pending.delete(key);
      if (ok) RADAR_LOAD.done.add(key);
      RADAR_LOAD.absLeft = Math.max(0, RADAR_LOAD.absLeft - 1);
      refreshAfterRadar();
    };
    script.onload = () => settle(true);
    script.onerror = () => { script.remove(); settle(false); };
    document.head.appendChild(script);
  }
  function shardsNeeded() {
    const all = radarShardList();
    if (!all.length) return [];
    const newestFirst = list => list.slice().sort((a, b) => String(b.to || '').localeCompare(String(a.to || '')));
    if (exactDoi(state.search) || !['7', '14', '30', '90'].includes(String(state.range))) return newestFirst(all);
    if (['7', '14'].includes(String(state.range))) return [];
    const start = rangeStart();
    return newestFirst(all.filter(shard => !shard.to || shard.to >= start));
  }
  function updateRadarState() {
    const needed = shardsNeeded();
    if (!needed.length) { RADAR_LOAD.state = 'loaded'; return; }
    const pending = needed.some(shard => !RADAR_LOAD.done.has(shardKey(shard)) && !RADAR_LOAD.failed.has(shardKey(shard)));
    const failed = needed.some(shard => RADAR_LOAD.failed.has(shardKey(shard)));
    RADAR_LOAD.state = pending ? 'loading' : failed ? 'error' : 'loaded';
  }
  function pumpRadarQueue() {
    while (radarInFlight < 2 && radarQueue.length) {
      const shard = radarQueue.shift();
      const key = shardKey(shard);
      if (RADAR_LOAD.done.has(key) || RADAR_LOAD.pending.has(key)) continue;
      RADAR_LOAD.pending.add(key);
      radarInFlight += 1;
      if (shard.legacy) {
        window.XINZHI_RADAR_READY = () => {
          window.XINZHI_RADAR_READY = null;
          expandRadar(window.RADAR_ARCHIVE, rememberRadarPaper);
          RADAR_LOAD.done.add(key);
        };
      }
      const script = document.createElement('script');
      script.src = shard.src;
      script.async = true;
      const settle = ok => {
        RADAR_LOAD.pending.delete(key);
        radarInFlight = Math.max(0, radarInFlight - 1);
        if (!ok || !RADAR_LOAD.done.has(key)) RADAR_LOAD.failed.add(key);
        updateRadarState();
        pumpRadarQueue();
        refreshAfterRadar();
      };
      script.onload = () => settle(true);
      script.onerror = () => { if (shard.legacy) window.XINZHI_RADAR_READY = null; script.remove(); settle(false); };
      document.head.appendChild(script);
    }
  }
  // Month shards (or one legacy file) load only for ranges beyond 14 days, or an exact DOI.
  function loadRadarArchive() {
    // The 14-day card index has to paint before older months share the slow link.
    if (typeof DEFERRED !== 'undefined' && DEFERRED && typeof partsReady === 'function' && !partsReady('feeds', 'radar')) return;
    shardsNeeded().forEach(shard => {
      const key = shardKey(shard);
      if (RADAR_LOAD.done.has(key) || RADAR_LOAD.pending.has(key) || RADAR_LOAD.failed.has(key) || radarQueue.some(queued => shardKey(queued) === key)) return;
      radarQueue.push(shard);
    });
    updateRadarState();
    pumpRadarQueue();
  }
  function radarArchiveNeeded() {
    // First-load rows cover the last three weeks, so only longer ranges (or a site-wide DOI) need the archive.
    return !!exactDoi(state.search) || (state.mode === 'candidates' && !['7', '14'].includes(state.range));
  }
  function radarArchiveNotice() {
    const forDoi = !!exactDoi(state.search);
    if (!forDoi && (state.mode !== 'candidates' || !radarArchiveNeeded())) return '';
    if (forDoi) {
      if (RADAR_LOAD.state === 'loading' || RADAR_LOAD.state === 'idle') return '<p class="radar-archive-note" role="status">正在检索旧雷达存档…</p>';
      if (RADAR_LOAD.state === 'error') return '<p class="radar-archive-note" role="status">旧雷达存档加载失败，暂时无法确认站内是否收录这个 DOI。<button type="button" class="btn-sm" data-action="retry-radar-archive">重试</button></p>';
      return '';
    }
    if (RADAR_LOAD.state === 'loading') return '<p class="radar-archive-note" role="status">正在载入 365 天题录存档，结果将自动补全…</p>';
    if (RADAR_LOAD.state === 'error') return '<p class="radar-archive-note" role="status">365 天题录存档载入失败，当前仅显示近 3 周内容。<button type="button" class="btn-sm" data-action="retry-radar-archive">重试</button></p>';
    return '';
  }
  // Quicklooks follow the radar archive: a small manifest, then one file per publication month.
  // The manifest lives in the quicklooks part. Loose shards have no publication date and stay
  // out of a bounded window. While a needed shard is still coming, the list must not say 无结果.
  const QL_MANIFEST = { shards: [] };
  const QL_LOAD = { done: new Set(), failed: new Set(), pending: new Set() };
  let qlInFlight = 0;
  const qlQueue = [];
  function qlShardId(shard) { return shard && (shard.id || shard.src) || ''; }
  function qlShardList() { return Array.isArray(QL_MANIFEST.shards) ? QL_MANIFEST.shards : []; }
  function shardCovers(shard, date) {
    if (!shard || shard.loose || !date) return false;
    const day = date.slice(0, 10);
    if (shard.from && shard.to && /^\d{4}-\d{2}-\d{2}$/.test(day)) return shard.from <= day && day <= shard.to;
    const month = date.slice(0, 7);
    if (shard.from && shard.to && /^\d{4}-\d{2}$/.test(month)) return shard.from.slice(0, 7) <= month && month <= shard.to.slice(0, 7);
    return !!(shard.year && date.slice(0, 4) === shard.year);
  }
  function qlCoveringShards(paper) {
    const shards = qlShardList();
    const date = paper && typeof paper.date === 'string' ? paper.date : '';
    const placed = shards.filter(shard => shardCovers(shard, date));
    if (placed.length) return placed;
    const year = date.slice(0, 4);
    return shards.filter(shard => shard.loose && (!year || !shard.year || shard.year === year));
  }
  function qlShardsNeeded() {
    const all = qlShardList();
    if (!all.length || typeof state === 'undefined') return [];
    const placed = all.filter(shard => !shard.loose);
    const loose = all.filter(shard => shard.loose);
    const want = new Set();
    const add = list => list.forEach(shard => want.add(qlShardId(shard)));
    const today = typeof beijingToday === 'function' ? beijingToday() : '';
    const addSpan = (start, end) => {
      const stop = end || today || '9999-12-31';
      if (!start) { add(placed); return; }
      add(placed.filter(shard => (!shard.to || shard.to >= start) && (!shard.from || shard.from <= stop)));
    };
    const searching = !!(state.search && String(state.search).trim());
    const doi = typeof exactDoi === 'function' && exactDoi(state.search);
    if (doi) add(all);
    else if (state.mode === 'curated') {
      const days = typeof curatedDays === 'function' ? curatedDays() : [];
      const latest = days[0] && days[0][0];
      const day = typeof curatedDay === 'function' ? curatedDay(days) : '';
      if (searching) {
        const dates = days.map(row => row[0]).filter(item => typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item)).sort();
        addSpan(dates[0] || today, dates[dates.length - 1] || today);
      } else if (!day || (latest && day !== latest) || state.reading === 'quicklook' || state.activeDrawerPaper) {
        addSpan(day || today, day || today);
      }
    } else if (state.mode === 'candidates' || state.mode === 'library') {
      if (state.range === 'all') add(placed);
      else addSpan(typeof rangeStart === 'function' ? rangeStart() : '', today);
    } else if (state.mode === 'weekly' && today) {
      const day = new Date(today + 'T00:00:00Z');
      day.setUTCDate(day.getUTCDate() - 6);
      addSpan(day.toISOString().slice(0, 10), today);
    } else if (searching) add(all);
    if (doi || (searching && state.range === 'all')) add(loose);
    if (state.activeDrawerPaper) add(qlCoveringShards(state.activeDrawerPaper));
    return all.filter(shard => want.has(qlShardId(shard))).sort((a, b) => String(b.to || b.id || '').localeCompare(String(a.to || a.id || '')));
  }
  function qlViewNeedsShards() {
    if (typeof DEFERRED === 'undefined' || !DEFERRED || typeof state === 'undefined') return false;
    if (typeof exactDoi === 'function' && exactDoi(state.search)) return true;
    if (state.search && String(state.search).trim()) return true;
    if (state.reading === 'quicklook' || state.activeDrawerPaper) return true;
    if (state.mode === 'candidates' || state.mode === 'library' || state.mode === 'weekly') return true;
    if (state.mode === 'curated') {
      const days = typeof curatedDays === 'function' ? curatedDays() : [];
      const latest = days[0] && days[0][0];
      const day = typeof curatedDay === 'function' ? curatedDay(days) : '';
      return !day || !!(latest && day !== latest);
    }
    return false;
  }
  function qlShardsPending() {
    if (!qlViewNeedsShards() || typeof PART_STATE === 'undefined' || !('quicklooks' in PART_STATE)) return false;
    if (PART_STATE.quicklooks === 'idle' || PART_STATE.quicklooks === 'loading') return true;
    if (PART_STATE.quicklooks !== 'loaded') return false;
    return qlShardsNeeded().some(shard => {
      const id = qlShardId(shard);
      return !QL_LOAD.done.has(id) && !QL_LOAD.failed.has(id);
    });
  }
  function qlShardsFailed() {
    if (typeof PART_STATE !== 'undefined' && PART_STATE.quicklooks === 'error') return true;
    return qlShardsNeeded().some(shard => QL_LOAD.failed.has(qlShardId(shard)));
  }
  function qlPendingFor(paper) {
    if (typeof DEFERRED === 'undefined' || !DEFERRED || !paper) return false;
    if (typeof quicklookOf === 'function' && quicklookOf(paper)) return false;
    if (typeof PART_STATE === 'undefined' || !('quicklooks' in PART_STATE)) return false;
    if (PART_STATE.quicklooks === 'idle' || PART_STATE.quicklooks === 'loading') return true;
    if (PART_STATE.quicklooks !== 'loaded') return false;
    return qlCoveringShards(paper).some(shard => {
      const id = qlShardId(shard);
      return !QL_LOAD.done.has(id) && !QL_LOAD.failed.has(id);
    });
  }
  function qlFailedFor(paper) {
    if (typeof PART_STATE !== 'undefined' && PART_STATE.quicklooks === 'error') return true;
    return !!(paper && qlCoveringShards(paper).some(shard => QL_LOAD.failed.has(qlShardId(shard))));
  }
  function qlSettledFor(paper) {
    if (typeof DEFERRED === 'undefined' || !DEFERRED) return true;
    if (typeof quicklookOf === 'function' && quicklookOf(paper)) return true;
    return !qlPendingFor(paper) && !qlFailedFor(paper);
  }
  function refreshAfterQuicklook() {
    if (typeof clearAllDerivedCache === 'function') clearAllDerivedCache();
    _maxDateCache = null;
    if ($('#huddleModalBackdrop.open') && typeof openHuddleModal === 'function') openHuddleModal();
    if (typeof refreshOpenReader === 'function') refreshOpenReader();
    if (typeof renderSidebarFilters === 'function') renderSidebarFilters();
    if (typeof renderStream === 'function') renderStream();
  }
  window.XINZHI_QL_YEAR = function (body) {
    const id = body && (body.id || body.src);
    if (!id || QL_LOAD.done.has(id)) return;
    const items = body && body.items;
    if (items && typeof items === 'object') Object.assign(window.QUICKLOOKS || (window.QUICKLOOKS = {}), items);
    QL_LOAD.done.add(id);
    refreshAfterQuicklook();
  };
  function pumpQuicklookQueue() {
    while (qlInFlight < 2 && qlQueue.length) {
      const shard = qlQueue.shift();
      const id = qlShardId(shard);
      if (!id || QL_LOAD.done.has(id) || QL_LOAD.pending.has(id)) continue;
      QL_LOAD.pending.add(id);
      qlInFlight += 1;
      const script = document.createElement('script');
      script.src = shard.src;
      script.async = true;
      const settle = ok => {
        QL_LOAD.pending.delete(id);
        qlInFlight = Math.max(0, qlInFlight - 1);
        if (!ok || !QL_LOAD.done.has(id)) QL_LOAD.failed.add(id);
        pumpQuicklookQueue();
        if (!ok) refreshAfterQuicklook();
      };
      script.onload = () => settle(true);
      script.onerror = () => { script.remove(); settle(false); };
      document.head.appendChild(script);
    }
  }
  function loadQuicklookShards() {
    if (typeof DEFERRED !== 'undefined' && DEFERRED && typeof neededParts === 'function' && typeof partsReady === 'function') {
      const gate = neededParts().filter(name => name !== 'quicklooks');
      if (gate.length && !partsReady(...gate)) return;
    }
    qlShardsNeeded().forEach(shard => {
      const id = qlShardId(shard);
      if (!shard.src || QL_LOAD.done.has(id) || QL_LOAD.pending.has(id) || QL_LOAD.failed.has(id) || qlQueue.some(queued => qlShardId(queued) === id)) return;
      qlQueue.push(shard);
    });
    pumpQuicklookQueue();
  }
  function qlArchiveNotice() {
    if (!qlViewNeedsShards()) return '';
    if (typeof PART_STATE !== 'undefined' && PART_STATE.quicklooks === 'error') {
      return '<p class="radar-archive-note" role="status">速览清单没有载入。<button type="button" class="btn-sm" data-action="retry-part" data-part="quicklooks">重试</button></p>';
    }
    if (qlShardsPending()) return '<p class="radar-archive-note" role="status">正在载入这一时段的速览，结果会继续补全…</p>';
    if (qlShardsFailed()) return '<p class="radar-archive-note" role="status">有一部分速览没有载入。<button type="button" class="btn-sm" data-action="retry-ql-shards">重试</button></p>';
    return '';
  }
  function retryQuicklookShards() {
    qlShardsNeeded().forEach(shard => QL_LOAD.failed.delete(qlShardId(shard)));
    loadQuicklookShards();
    if (typeof renderStream === 'function') renderStream();
  }
  const DOI_FULLTEXT = new Map();
  const DOI_LOOKUPS = new Map();
  const DOI_JOBS = new Map();
  const DOI_JOB_WATCH = { timer: null, doi: '', startedAt: 0 };
  // DOIs whose full-text page the reader opened in another tab; rechecked when they come back.
  const DOI_TOUCHED = new Set();
  const SUPPLEMENTAL_LIBRARY = { state: 'idle', cursor: '', more: false, loadedCount: 0, promise: null, refreshedAt: 0 };
  // Pages of /api/library?sort=added-desc, newest first. rank maps a DOI to its position in the loaded pages.
  const ADDED_LIBRARY = { state: 'idle', cursor: '', more: false, rank: new Map(), indexComplete: false, promise: null };
  const LIBRARY_REFRESH_TTL_MS = 60000;

  function exactDoi(value) {
    if (typeof value !== 'string' || value.length > 500) return '';
    let doi = value.trim();
    if (/^https?:\/\//i.test(doi)) {
      try {
        const url = new URL(doi);
        if (!['doi.org', 'dx.doi.org'].includes(url.hostname.toLowerCase()) || url.username || url.password || url.search || url.hash) return '';
        doi = decodeURIComponent(url.pathname.slice(1));
      } catch (e) { return ''; }
    } else doi = doi.replace(/^doi:\s*/i, '');
    return /^10\.\d{4,9}\/[^\s<>"?#@\x00-\x1f\x7f]+$/.test(doi) && /^[\x20-\x7e]+$/.test(doi) ? doi.toLowerCase() : '';
  }
  function hamburgFulltextUrl(value) {
    const doi = exactDoi(value);
    return doi ? 'https://dx-1doi-1org-10039f8q70087.emedien3.sub.uni-hamburg.de/' + encodeURIComponent(doi).replace(/%2F/gi, '/') : '';
  }
  function doiTitleKey(value) {
    // Same NFKC/lowercase/punctuation rule as backfill title_key, plus existing DOI title aliases.
    return String(value || '').replace(/^\s*\[[A-Za-z ]+\]\s*/, '').normalize('NFKC')
      .toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ').replace(/[\p{P}\p{White_Space}\u001c-\u001f]/gu, '');
  }
  function sameDoiTitle(left, right) {
    const key = doiTitleKey(left);
    return !!key && key === doiTitleKey(right);
  }
  function requestLibraryPapers() {
    if (requestLibraryPending && !LIBRARY.deferred && partsReady('library')) {
      const staticPapers = new Set(STATIC_DOI_PAPERS);
      for (const paper of LIBRARY.papers) {
        if (staticPapers.has(paper)) REQUEST_LIBRARY_PAPERS.add(paper);
      }
      requestLibraryPending = false;
    }
    return REQUEST_LIBRARY_PAPERS;
  }
  function requestLibraryMatch(doi, title) {
    const key = doiTitleKey(title);
    if (!doi || !key) return null;
    const library = requestLibraryPapers();
    const preferred = exactDoiPapers(doi)[0];
    const matches = p => exactDoi(p.doi) === doi && doiTitleKey(p.title) === key;
    if (library.has(preferred) && matches(preferred)) return preferred;
    for (const paper of library) {
      if (matches(paper)) return paper;
    }
    return null;
  }
  function hasRequestLibraryPdf(doi, title) {
    const paper = requestLibraryMatch(doi, title);
    return !!(paper && PDF_LIBRARY_IDS.has(String(paper.id)) && pdfDownloadUrl(paper));
  }
  function supplementalPaper(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^doi-[a-f0-9]{16}$/.test(raw.id)) return null;
    const doi = exactDoi(raw.doi);
    if (!doi || typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 800) return null;
    const rawTags = Array.isArray(raw.tags)
      ? raw.tags.map(t => typeof t === 'string' ? t.trim() : '').filter((t, i, a) => t && t.startsWith('#') && t.length <= 40 && a.indexOf(t) === i).slice(0, 4)
      : [];
    const p = {
      id: raw.id, doi, title: raw.title, journal: typeof raw.journal === 'string' ? raw.journal.slice(0, 200) : '',
      authors: Array.isArray(raw.authors) ? raw.authors.filter(a => typeof a === 'string').slice(0, 30).map(a => a.slice(0, 120)) : [],
      date: typeof raw.date === 'string' && /^\d{4}(?:-\d{2})?(?:-\d{2})?$/.test(raw.date) ? raw.date : '',
      dateBasis: typeof raw.dateBasis === 'string' ? raw.dateBasis.slice(0, 160) : '发表日期未知',
      datePrecision: ['day', 'month', 'year'].includes(raw.datePrecision) ? raw.datePrecision : 'unknown',
      url: 'https://doi.org/' + doi, ingestedAt: typeof raw.ingestedAt === 'string' && raw.ingestedAt.length <= 60 && Number.isFinite(Date.parse(raw.ingestedAt)) ? raw.ingestedAt : '',
      firstAvailableAt: raw.fulltextStatus === 'available' && typeof raw.firstAvailableAt === 'string' && raw.firstAvailableAt.length <= 40 && Number.isFinite(Date.parse(raw.firstAvailableAt)) ? raw.firstAvailableAt : '',
      metadataStatus: 'external_bibliography_checked',
      fulltextStatus: ['available', 'pending', 'review', 'manual_needed'].includes(raw.fulltextStatus) ? raw.fulltextStatus : 'pending',
      // Set only by the server for a paper released through manual hold-review (the DOI-in-full-text check was skipped).
      fulltextVerification: raw.fulltextStatus === 'available' && raw.fulltextVerification === 'manual_release' ? 'manual_release' : '',
      fulltextVersion: raw.fulltextStatus === 'available' && ['accepted', 'proof', 'preprint'].includes(raw.fulltextVersion) ? raw.fulltextVersion : '',
      basis: '官方题录 · 非全文精读', tags: rawTags, studyDesign: '研究类型待核验', quantitativeMetrics: {}
    };
    normalizePaper(p);
    p.cleanJournal = p.journal;
    p.publisher = '其他学术刊物';
    const lane = laneOf(p);
    p.clinicalTier = lane === 'cardio' ? '心血管综合与其他' : lane === 'aimed' ? 'AI医疗与数字医学' : lane === 'aitech' ? 'AI行业动态' : '顶级综合与科学';
    p.category = lane === 'cardio' ? isCrossAI(p) ? '交叉研究' : '心血管' : lane === 'aimed' ? 'AI医疗' : lane === 'aitech' ? 'AI前沿' : '综合医学';
    return p;
  }
  function mergeSupplementalPaper(raw, syncRequest = true) {
    const p = supplementalPaper(raw);
    if (!p) return false;
    const occupied = allPapersMap.get(p.id);
    if (occupied && exactDoi(occupied.doi) !== p.doi) return false;
    if (occupied && STATIC_DOI_PAPERS.includes(occupied) && !sameDoiTitle(occupied.title, p.title)) {
      p.id = 'supplemental-' + p.id;
      const alias = allPapersMap.get(p.id);
      if (alias && (STATIC_DOI_PAPERS.includes(alias) || exactDoi(alias.doi) !== p.doi)) return false;
    }
    DOI_FULLTEXT.set(p.doi, p);
    DOI_LOOKUPS.set(p.doi, { state: 'complete', found: true });
    const existing = STATIC_DOI_PAPERS.filter(item => exactDoi(item.doi) === p.doi);
    const matching = existing.find(item => sameDoiTitle(item.title, p.title));
    // Preserve every static object and ID, including HOLD and editorial fields.
    if (existing.length) {
      if (matching) {
        for (let i = LIBRARY.papers.length - 1; i >= 0; i--) {
          const item = LIBRARY.papers[i];
          if (!STATIC_DOI_PAPERS.includes(item) && exactDoi(item.doi) === p.doi) LIBRARY.papers.splice(i, 1);
        }
        if (!LIBRARY.papers.some(item => exactDoi(item.doi) === p.doi && sameDoiTitle(item.title, p.title))) LIBRARY.papers.push(matching);
      }
      // A conflicting official title stays separate; it cannot inherit the old guide.
      if (!matching) {
        const index = LIBRARY.papers.findIndex(item => item.id === p.id && !STATIC_DOI_PAPERS.includes(item));
        if (index < 0) LIBRARY.papers.push(p); else LIBRARY.papers[index] = p;
        allPapersMap.set(p.id, p);
      }
    } else {
      const index = LIBRARY.papers.findIndex(item => exactDoi(item.doi) === p.doi);
      if (index < 0) LIBRARY.papers.push(p);
      else LIBRARY.papers[index] = p;
      allPapersMap.set(p.id, p);
    }
    _maxDateCache = null;
    if (syncRequest && typeof syncExistingBrowserRequest === 'function') syncExistingBrowserRequest(p.doi, '');
    return true;
  }
  function exactDoiPapers(doi) {
    const matches = [...CURATED, ...FEEDS.items, ...LIBRARY.papers].filter(p => exactDoi(p.doi) === doi);
    const preferred = papers => papers.find(p => p.hasDraft) || papers.find(p => PDF_LIBRARY_IDS.has(String(p.id))) || papers[0];
    const supplemental = DOI_FULLTEXT.get(doi);
    if (supplemental) {
      const matching = preferred(matches.filter(p => sameDoiTitle(p.title, supplemental.title)));
      return [matching || supplemental];
    }
    return matches.length ? [preferred(matches)] : [];
  }
  function fulltextConflict(p) {
    const record = p && DOI_FULLTEXT.get(exactDoi(p.doi));
    return record && !sameDoiTitle(p.title, record.title) ? record : null;
  }
  function acquireDoiUrl(doi) { return exactDoi(doi) ? '/api/acquire?doi=' + encodeURIComponent(exactDoi(doi)) : ''; }
  function doiJobActive(job) { return job && (['queued', 'running'].includes(job.state) || job.stage === 'verifying'); }
  function mergeDoiJob(doi, raw, syncRequest = true) {
    if (!raw) { DOI_JOBS.delete(doi); return; }
    if (typeof raw.id !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.id) || raw.doi !== doi
        || !['queued', 'running', 'available', 'pending', 'review', 'failed', 'manual_needed'].includes(raw.state)) throw new Error('library_unavailable');
    const stage = ['queued','running','uploading','verifying','available','login_required','review','failed'].includes(raw.stage) ? raw.stage : '';
    const iso = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : '';
    DOI_JOBS.set(doi, { id: raw.id, doi, state: raw.state, stage,
      message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : '',
      verificationMode: ['immediate', 'hourly'].includes(raw.verificationMode) ? raw.verificationMode : '',
      verificationExpectedAt: iso(raw.verificationExpectedAt), nextVerificationAt: iso(raw.nextVerificationAt), updatedAt: iso(raw.updatedAt),
      sourceKind: ['reader_upload', 'open_access', 'download'].includes(raw.sourceKind) ? raw.sourceKind : '',
      reason: typeof raw.reason === 'string' && /^[a-z_]{1,40}$/.test(raw.reason) ? raw.reason : '',
      nextCheckSeconds: Number.isInteger(raw.nextCheckSeconds) && raw.nextCheckSeconds >= 15 && raw.nextCheckSeconds <= 120 ? raw.nextCheckSeconds : 15 });
    if (syncRequest && typeof syncExistingBrowserRequest === 'function') syncExistingBrowserRequest(doi, '');
  }
  function watchDoiJob(doi) {
    if (DOI_JOB_WATCH.timer) clearTimeout(DOI_JOB_WATCH.timer);
    DOI_JOB_WATCH.timer = null;
    if (exactDoi(state.search) !== doi || !doiJobActive(DOI_JOBS.get(doi))) { DOI_JOB_WATCH.doi = ''; return; }
    if (DOI_JOB_WATCH.doi !== doi) { DOI_JOB_WATCH.doi = doi; DOI_JOB_WATCH.startedAt = Date.now(); }
    if (typeof document === 'undefined' || document.hidden || Date.now() - DOI_JOB_WATCH.startedAt > 3600000) return;
    DOI_JOB_WATCH.timer = setTimeout(() => lookupSupplementalDoi(doi, true), DOI_JOBS.get(doi).nextCheckSeconds * 1000);
  }
  async function libraryJson(url) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal });
      if (!response.ok) { const error = new Error('library_unavailable'); error.status = response.status; throw error; }
      const result = await response.json();
      if (!result || result.ok !== true) throw new Error('library_unavailable');
      return result;
    } finally { clearTimeout(timer); }
  }
  // Submitting a request, retrying and refreshing all happen inside the status block, so there is no second page
  // to visit and come back from. The passphrase goes in the POST body of a same-origin request, never in a URL.
  function liveFtForm(doi, form, inDrawer) {
    if (form && form.isConnected) return form;
    const forms = [...document.querySelectorAll('form[data-ft-form]')].filter(f => exactDoi(f.dataset.doi) === doi);
    if (inDrawer) {
      const df = forms.find(f => f.closest('#drawerFulltext'));
      if (df) return df;
    }
    return forms.find(f => !f.hidden && !f.closest('#drawerFulltext')) || forms.find(f => !f.hidden) || forms[0] || null;
  }
  function setFtRecheckButton(form, doi, show, disabled = false) {
    if (!form) return;
    let recheck = form.querySelector('[data-ft-action="refresh"]');
    if (!show) { if (recheck) recheck.remove(); return; }
    if (!recheck) {
      recheck = document.createElement('button');
      recheck.type = 'button';
      recheck.className = 'btn-sm ft-recheck-btn';
      recheck.dataset.ftAction = 'refresh';
      recheck.dataset.doi = doi;
      recheck.textContent = '刷新状态';
      form.appendChild(recheck);
    }
    recheck.disabled = !!disabled;
  }
  async function reconcileFtFormAfterLookup(doi, form, inDrawer, prev = null) {
    if (DOI_TOUCHED.size < 10) DOI_TOUCHED.add(doi);
    await lookupSupplementalDoi(doi, true);
    if (exactDoi(state.search) !== doi && !DOI_TOUCHED.has(doi)) refreshSupplementalView();
    const lookup = DOI_LOOKUPS.get(doi);
    const job = DOI_JOBS.get(doi);
    const paper = exactDoiPapers(doi)[0] || DOI_FULLTEXT.get(doi) || { doi };
    const view = fulltextState(paper);
    const hasProgress = doiJobActive(job) || ['ready', 'verifying', 'queued', 'running', 'review'].includes(view.kind)
      || (!!job && (!prev || prev.mode === 'submit' || job.id !== prev.jobId || job.state !== prev.jobState));
    const live = liveFtForm(doi, form, inDrawer);
    if (hasProgress) {
      if (typeof recordConfirmedRequest === 'function') {
        recordConfirmedRequest({
          doi,
          title: paper && paper.title ? paper.title : '',
          journal: paper ? (paper.cleanJournal || paper.journal || '') : '',
          sourceMode: typeof state !== 'undefined' ? (state.mode || '') : '',
          status: view.kind === 'ready' ? 'available' : view.kind,
          stage: job ? (job.stage || '') : (view.kind === 'ready' ? 'available' : ''),
          reason: job?.reason,
          paperId: paper && paper.id ? String(paper.id) : '',
          checked: true
        });
      }
      if (live) {
        const inp = live.querySelector('input[name="passphrase"]'), btn = live.querySelector('button[type="submit"]'), err = live.querySelector('.ft-error');
        if (inp) inp.value = '';
        if (err) err.textContent = '已提交，正在处理';
        if (btn) btn.disabled = true;
        delete live.dataset.busy;
        delete live.dataset.ftUncertain;
        setFtRecheckButton(live, doi, false);
        live.hidden = true;
      }
      showToast('已提交，正在处理');
      return;
    }
    if (lookup && lookup.state === 'complete') {
      if (live) {
        const btn = live.querySelector('button[type="submit"]'), err = live.querySelector('.ft-error');
        if (err) err.textContent = '核对后确认没有提交上，可以重试';
        if (btn) btn.disabled = false;
        delete live.dataset.busy;
        delete live.dataset.ftUncertain;
        setFtRecheckButton(live, doi, false);
        live.hidden = false;
      }
      return;
    }
    if (live) {
      const btn = live.querySelector('button[type="submit"]'), err = live.querySelector('.ft-error');
      if (err) err.textContent = '仍无法确认是否已提交，请稍后再点“刷新状态”核对，先不要重复提交';
      if (btn) btn.disabled = true;
      delete live.dataset.busy;
      live.dataset.ftUncertain = '1';
      setFtRecheckButton(live, doi, true, false);
      live.hidden = false;
    }
  }
  async function submitFulltextForm(form) {
    if (!form || form.dataset.busy === '1' || form.dataset.ftUncertain === '1') return;
    const doi = exactDoi(form.dataset.doi), input = form.querySelector('input[name="passphrase"]'), error = form.querySelector('.ft-error'), button = form.querySelector('button[type="submit"]');
    if (!doi || !input || !input.value || (button && button.disabled)) return;
    const inDrawer = !!(form.closest && form.closest('#drawerFulltext'));
    const cardId = form.closest?.('[data-paper-id]')?.dataset.paperId;
    const paper = inDrawer ? state.activeDrawerPaper : cardId ? allPapersMap.get(cardId) : exactDoiPapers(doi)[0];
    if (typeof hasRequestLibraryPdf === 'function' && hasRequestLibraryPdf(doi, paper?.title)) {
      input.value = '';
      if (error) error.textContent = '库里已有，可直接下载';
      else showToast('库里已有，可直接下载');
      return;
    }
    const mode = form.dataset.mode, route = mode === 'muse-retry' ? '/api/muse/retry' : mode === 'legacy-retry' ? '/api/acquire/retry' : '/api/acquire';
    const prevJob = DOI_JOBS.get(doi);
    const prev = { mode: mode || 'submit', jobId: prevJob ? prevJob.id : '', jobState: prevJob ? prevJob.state : '' };
    const messages = { pdf_passphrase_invalid: '全文口令不正确，请重新输入。', pdf_rate_limited: '口令错误次数过多，请一小时后再试。', library_paused: '这篇暂时停止获取，请稍后再试。', library_identity: '这篇的全文来源还在核对中，暂时不能重新提交。', muse_owner_conflict: '这篇已有任务在进行，请刷新状态。' };
    if (error) error.textContent = ''; if (button) button.disabled = true;
    form.dataset.busy = '1';
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch(route + '?doi=' + encodeURIComponent(doi), { method: 'POST', cache: 'no-store', signal: controller.signal,
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ passphrase: input.value }).toString() });
      let result = null; try { result = await response.json(); } catch (e) { result = null; }
      if (!response.ok && response.status !== 202) {
        const code = result && typeof result.error === 'string' ? result.error : '';
        if (code && (Object.prototype.hasOwnProperty.call(messages, code) || (response.status >= 400 && response.status < 500 && result.ok === false))) {
          throw Object.assign(new Error(code), { code, knownError: true });
        }
        throw Object.assign(new Error(code || 'submit_failed'), { code, uncertain: true });
      }
      if (!result || result.ok !== true) {
        throw Object.assign(new Error('submit_unconfirmed'), { uncertain: true });
      }
      const liveNow = liveFtForm(doi, form, inDrawer);
      const liveNowInput = liveNow && liveNow.querySelector('input[name="passphrase"]');
      if (liveNowInput) liveNowInput.value = '';
      input.value = '';
      if (result && result.job) mergeDoiJob(doi, result.job);
      if (typeof recordConfirmedRequest === 'function') {
        const matchedPaper = exactDoiPapers(doi)[0] || DOI_FULLTEXT.get(doi) || {};
        recordConfirmedRequest({
          doi,
          title: matchedPaper.title || '',
          journal: matchedPaper.cleanJournal || matchedPaper.journal || '',
          sourceMode: typeof state !== 'undefined' ? (state.mode || '') : '',
          status: result.job && result.job.stage === 'verifying' ? 'verifying' : ((result.job && result.job.state) || 'queued'),
          stage: (result.job && result.job.stage) || 'queued',
          reason: result.job?.reason,
          paperId: matchedPaper.id ? String(matchedPaper.id) : '',
          checked: true
        });
      }
      if (DOI_TOUCHED.size < 10) DOI_TOUCHED.add(doi);
      await lookupSupplementalDoi(doi, true);
      if (exactDoi(state.search) !== doi && !DOI_TOUCHED.has(doi)) refreshSupplementalView();
      const live = liveFtForm(doi, form, inDrawer);
      if (live) {
        const liveInput = live.querySelector('input[name="passphrase"]'), liveBtn = live.querySelector('button[type="submit"]');
        if (liveInput) liveInput.value = '';
        if (liveBtn) liveBtn.disabled = false;
        delete live.dataset.busy;
        delete live.dataset.ftUncertain;
        setFtRecheckButton(live, doi, false);
      }
    } catch (e) {
      if (e && e.knownError) {
        const live = liveFtForm(doi, form, inDrawer);
        if (live) {
          const liveErr = live.querySelector('.ft-error'), liveBtn = live.querySelector('button[type="submit"]');
          if (liveErr) liveErr.textContent = messages[e.code] || '提交没有成功，请稍后再试。';
          if (liveBtn) liveBtn.disabled = false;
          delete live.dataset.busy;
          delete live.dataset.ftUncertain;
          setFtRecheckButton(live, doi, false);
        }
        return;
      }
      const live = liveFtForm(doi, form, inDrawer);
      if (live) {
        const liveErr = live.querySelector('.ft-error'), liveBtn = live.querySelector('button[type="submit"]');
        if (liveErr) liveErr.textContent = '不确定是否已提交，正在核对状态…';
        if (liveBtn) liveBtn.disabled = true;
        live.dataset.busy = '1';
      }
      await reconcileFtFormAfterLookup(doi, form, inDrawer, prev);
    } finally { clearTimeout(timer); }
  }
  function captureFtFormSnapshots() {
    if (typeof document === 'undefined') return [];
    const snaps = [];
    const drawerOpen = !!$('#readerDrawer.open');
    const drawerPaperId = state.activeDrawerPaper ? String(state.activeDrawerPaper.id) : '';
    document.querySelectorAll('form[data-ft-form]:not([hidden]), form[data-ft-dl-form]:not([hidden])').forEach(form => {
      const inDrawer = !!form.closest('#drawerFulltext');
      if (inDrawer && !drawerOpen) return;
      const isDl = form.hasAttribute('data-ft-dl-form');
      const paperEl = form.closest('[data-paper-id]');
      const paperId = inDrawer ? drawerPaperId : (paperEl ? String(paperEl.dataset.paperId || '') : '');
      const doi = isDl ? '' : exactDoi(form.dataset.doi);
      if (!isDl && !doi) return;
      if (isDl && form.id !== 'drawerPdfForm' && !paperId) return;
      const input = form.querySelector('input[name="passphrase"]');
      const btn = form.querySelector('button[type="submit"]');
      const err = form.querySelector('.ft-error');
      const recheck = form.querySelector('[data-ft-action="refresh"]');
      const inputFocused = !!(input && document.activeElement === input);
      const btnFocused = !!(btn && document.activeElement === btn);
      const recheckFocused = !!(recheck && document.activeElement === recheck);
      snaps.push({
        isDl,
        inDrawer,
        isDrawerPdfForm: form.id === 'drawerPdfForm',
        paperId,
        doi,
        value: input ? input.value : '',
        inputDisabled: !!(input && input.disabled),
        btnDisabled: !!(btn && btn.disabled),
        btnText: btn ? btn.textContent : '',
        errorText: err ? err.textContent : '',
        busy: form.dataset.busy || '',
        uncertain: form.dataset.ftUncertain || '',
        isBusyClass: form.classList.contains('is-busy'),
        ariaBusy: form.getAttribute('aria-busy'),
        hasRecheck: !!recheck,
        recheckDisabled: !!(recheck && recheck.disabled),
        inputFocused,
        btnFocused,
        recheckFocused,
        selStart: inputFocused && typeof input.selectionStart === 'number' ? input.selectionStart : null,
        selEnd: inputFocused && typeof input.selectionEnd === 'number' ? input.selectionEnd : null,
        selDir: inputFocused ? (input.selectionDirection || 'none') : null
      });
    });
    return snaps;
  }
  function findFtSnapshotTarget(snap) {
    if (snap.isDrawerPdfForm) {
      const drawer = $('#readerDrawer.open');
      const form = $('#drawerPdfForm');
      const link = $('#drawerPdfLink');
      if (!drawer || !form || !link || link.hidden) return null;
      if (snap.paperId && String(state.activeDrawerPaper?.id || '') !== snap.paperId) return null;
      return form;
    }
    if (snap.isDl) {
      if (!snap.paperId) return null;
      const cards = [...document.querySelectorAll('#articlesStream [data-paper-id]')].filter(el => String(el.dataset.paperId || '') === snap.paperId);
      for (const card of cards) {
        const form = card.querySelector('form[data-ft-dl-form]');
        if (form) return form;
      }
      return null;
    }
    if (snap.inDrawer) {
      if (!$('#readerDrawer.open')) return null;
      if (snap.paperId && String(state.activeDrawerPaper?.id || '') !== snap.paperId) return null;
      return [...document.querySelectorAll('#drawerFulltext form[data-ft-form]')].find(f => exactDoi(f.dataset.doi) === snap.doi) || null;
    }
    const streamForms = [...document.querySelectorAll('#articlesStream form[data-ft-form]')].filter(f => exactDoi(f.dataset.doi) === snap.doi);
    if (snap.paperId) {
      const exact = streamForms.find(f => String(f.closest('[data-paper-id]')?.dataset.paperId || '') === snap.paperId);
      if (exact) return exact;
    }
    return streamForms[0] || null;
  }
  function restoreFtFormSnapshots(snaps) {
    if (!snaps || !snaps.length) return;
    for (const snap of snaps) {
      const form = findFtSnapshotTarget(snap);
      if (!form) continue;
      form.hidden = false;
      const input = form.querySelector('input[name="passphrase"]');
      const btn = form.querySelector('button[type="submit"]');
      const err = form.querySelector('.ft-error');
      if (input) {
        input.value = snap.value;
        input.disabled = snap.inputDisabled;
      }
      if (btn) {
        btn.disabled = snap.btnDisabled;
        if (snap.btnText) btn.textContent = snap.btnText;
      }
      if (err) err.textContent = snap.errorText;
      if (snap.busy) form.dataset.busy = snap.busy; else delete form.dataset.busy;
      if (snap.uncertain) form.dataset.ftUncertain = snap.uncertain; else delete form.dataset.ftUncertain;
      form.classList.toggle('is-busy', snap.isBusyClass);
      if (snap.ariaBusy) form.setAttribute('aria-busy', snap.ariaBusy); else form.removeAttribute('aria-busy');
      if (!snap.isDl) setFtRecheckButton(form, snap.doi, snap.hasRecheck, snap.recheckDisabled);
      if (snap.inputFocused && input && !input.disabled) {
        try {
          input.focus({ preventScroll: true });
          if (snap.selStart !== null && snap.selEnd !== null) {
            input.setSelectionRange(snap.selStart, snap.selEnd, snap.selDir || 'none');
          }
        } catch (e) { /* ignore */ }
      } else if (snap.btnFocused && btn && !btn.disabled) {
        try { btn.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      } else if (snap.recheckFocused) {
        const recheck = form.querySelector('[data-ft-action="refresh"]');
        if (recheck && !recheck.disabled) { try { recheck.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
      }
    }
  }
  function syncExistingBrowserRequest(doi, extraNote) {
    if (typeof loadBrowserRequests !== 'function' || typeof recordConfirmedRequest !== 'function') return;
    const clean = exactDoi(doi);
    if (!clean) return;
    const previous = loadBrowserRequests().find(r => r.doi === clean);
    if (!previous) return;
    const supplemental = DOI_FULLTEXT.get(clean);
    const staticPaper = typeof requestLibraryMatch === 'function'
      ? requestLibraryMatch(clean, supplemental?.title || previous.title) : null;
    const available = supplemental?.fulltextStatus === 'available';
    const already = staticPaper && PDF_LIBRARY_IDS.has(String(staticPaper.id)) && pdfDownloadUrl(staticPaper);
    const libraryState = already && (previous.libraryState === 'already_in_library' || !available) ? 'already_in_library'
      : staticPaper && available ? 'ingested'
      : available && typeof requestLibraryPapers === 'function' &&
        [...requestLibraryPapers()].some(p => exactDoi(p.doi) === clean) ? 'identity_conflict'
      : '';
    const paper = (libraryState === 'ingested' || libraryState === 'already_in_library' ? staticPaper : null)
      || supplemental || exactDoiPapers(clean)[0] || null;
    const job = DOI_JOBS.get(clean) || null;
    const status = available || libraryState === 'already_in_library'
      ? 'available'
      : job && job.stage === 'verifying'
      ? 'verifying'
      : job && ['queued', 'running', 'review', 'failed', 'manual_needed'].includes(job.state)
      ? job.state
      : paper && ['review', 'manual_needed', 'pending'].includes(paper.fulltextStatus)
      ? paper.fulltextStatus
      : 'pending';
    recordConfirmedRequest({
      doi: clean,
      title: paper && paper.title ? paper.title : '',
      journal: paper ? (paper.cleanJournal || paper.journal || '') : '',
      status,
      stage: job ? (job.stage || '') : (status === 'available' ? 'available' : ''),
      reason: job?.reason || '',
      libraryState,
      paperId: paper && paper.id ? String(paper.id) : '',
      note: !libraryState && typeof extraNote === 'string' ? extraNote : '',
      checked: true
    });
  }
  function syncRequestsAfterLibraryPart() {
    if (!LIBRARY.deferred) return;
    // The deferred script's load event follows mergePart; capture also works after a shard retry.
    function onLoad() {
      if (LIBRARY.deferred || !partsReady('library')) return;
      document.removeEventListener('load', onLoad, true);
      loadBrowserRequests().forEach(row => {
        if (DOI_LOOKUPS.get(row.doi)?.state === 'complete') {
          syncExistingBrowserRequest(row.doi);
        } else if (['ingested', 'already_in_library'].includes(row.libraryState)) {
          const paper = requestLibraryMatch(row.doi, row.title);
          if (paper?.id && paper.id !== row.paperId) {
            recordConfirmedRequest({ ...row, paperId: paper.id, checked: false });
          }
        }
      });
      if ($('#requestsModalBackdrop.open')) renderRequestsModal();
    }
    document.addEventListener('load', onLoad, true);
  }
  let browserRequestsRefreshing = null;
  function setRefreshRequestsBusy(busy) {
    const btn = typeof $ === 'function' ? $('#refreshRequestsBtn') : null;
    if (btn) btn.disabled = !!busy;
  }
  async function refreshBrowserRequests({ activeOnly = false, limit } = {}) {
    if (typeof loadBrowserRequests !== 'function') return;
    // If a refresh is already in flight, wait for it; a later "全部" click must still run after that.
    while (browserRequestsRefreshing) await browserRequestsRefreshing;
    const run = (async () => {
      setRefreshRequestsBusy(true);
      try {
        const rows = loadBrowserRequests();
        const targets = rows.filter(r => {
          if (!r || !r.doi) return false;
          if (!activeOnly || r.status !== 'available') return true;
          return !['ingested', 'already_in_library'].includes(r.libraryState) ||
            (!LIBRARY.deferred && !requestLibraryMatch(r.doi, r.title));
        });
        // A numeric limit is only for background/active-only probes. "刷新全部状态" omits it and must cover every saved record.
        const capped = Number.isInteger(limit) && limit > 0 ? targets.slice(0, limit) : targets;
        for (const row of capped) {
          await lookupSupplementalDoi(row.doi, true);
        }
      } finally {
        setRefreshRequestsBusy(false);
      }
    })();
    browserRequestsRefreshing = run;
    try {
      await run;
    } finally {
      if (browserRequestsRefreshing === run) browserRequestsRefreshing = null;
    }
  }
  function refreshSupplementalView() {
    const snapshots = captureFtFormSnapshots();
    updateHeaderBadges();
    if (!exactDoi(state.search) && state.mode !== 'weekly' && state.mode !== 'sources') renderSidebarFilters();
    renderStream();
    if (state.activeDrawerPaper) openReaderDrawer(allPapersMap.get(state.activeDrawerPaper.id) || state.activeDrawerPaper);
    if ($('#huddleModalBackdrop.open')) openHuddleModal();
    if ($('#requestsModalBackdrop.open') && typeof renderRequestsModal === 'function') renderRequestsModal();
    restoreFtFormSnapshots(snapshots);
  }
  async function lookupSupplementalDoi(doi, retry = false) {
    if (!doi) return;
    const current = DOI_LOOKUPS.get(doi);
    if (!retry && current) return current.promise;
    if (current?.state === 'loading' && current.promise) await current.promise;
    if (DOI_LOOKUPS.get(doi)?.state === 'loading') return DOI_LOOKUPS.get(doi).promise;
    const run = (async () => {
      try {
        const result = await libraryJson('/api/library?doi=' + encodeURIComponent(doi));
        if (typeof result.found !== 'boolean') throw new Error('library_unavailable');
        const previousJob = DOI_JOBS.get(doi);
        mergeDoiJob(doi, result.job, false);
        if (result.found === true) {
          if (!result.paper || exactDoi(result.paper.doi) !== doi || !mergeSupplementalPaper(result.paper, false)) {
            if (previousJob) DOI_JOBS.set(doi, previousJob); else DOI_JOBS.delete(doi);
            throw new Error('library_unavailable');
          }
        } else if (result.found === false) {
          const previous = DOI_FULLTEXT.get(doi);
          if (previous) DOI_FULLTEXT.set(doi, { ...previous, fulltextStatus: 'pending' });
          DOI_LOOKUPS.set(doi, { state: 'complete', found: false });
        }
        syncExistingBrowserRequest(doi, result.found === false && !result.job ? '当前服务端查无该 DOI 记录或进行中任务' : '');
      } catch (e) { DOI_LOOKUPS.set(doi, { state: e.status === 404 ? 'unsupported' : 'error' }); }
      if (exactDoi(state.search) === doi || DOI_TOUCHED.has(doi)) refreshSupplementalView();
      else if (typeof $ === 'function' && $('#requestsModalBackdrop.open') && typeof renderRequestsModal === 'function') renderRequestsModal();
      // Only the searched DOI owns the polling timer; a background recheck must not cancel it.
      if (exactDoi(state.search) === doi || DOI_JOB_WATCH.doi === doi) watchDoiJob(doi);
    })();
    DOI_LOOKUPS.set(doi, { state: 'loading', promise: run });
    return run;
  }
  function loadSupplementalLibrary(refresh = false) {
    if (SUPPLEMENTAL_LIBRARY.promise) return SUPPLEMENTAL_LIBRARY.promise;
    if (refresh) {
      SUPPLEMENTAL_LIBRARY.cursor = ''; SUPPLEMENTAL_LIBRARY.more = false; SUPPLEMENTAL_LIBRARY.loadedCount = 0;
      if (typeof ADDED_LIBRARY !== 'undefined') { ADDED_LIBRARY.state = 'idle'; ADDED_LIBRARY.cursor = ''; ADDED_LIBRARY.more = false; ADDED_LIBRARY.rank = new Map(); ADDED_LIBRARY.indexComplete = false; }
    }
    SUPPLEMENTAL_LIBRARY.state = 'loading';
    const seenDois = new Set();
    if (!refresh) DOI_FULLTEXT.forEach((_, k) => seenDois.add(k));
    const run = async () => {
      try {
        const visited = new Set();
        for (let page = 0; page < 5; page++) {
          const cursor = SUPPLEMENTAL_LIBRARY.cursor;
          const result = await libraryJson('/api/library?limit=20' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
          if (!Array.isArray(result.papers) || result.papers.length > 20) throw new Error('library_unavailable');
          result.papers.forEach(p => {
            const clean = exactDoi(p && p.doi);
            if (clean) seenDois.add(clean);
            mergeSupplementalPaper(p);
          });
          SUPPLEMENTAL_LIBRARY.loadedCount = seenDois.size;
          if (Array.isArray(result.jobs) && result.jobs.length <= 20) result.jobs.forEach(job => { if (result.papers.some(p => exactDoi(p.doi) === job.doi)) mergeDoiJob(job.doi,job); });
          const next = typeof result.cursor === 'string' && result.cursor.length <= 2000 ? result.cursor : '';
          if (next && (next === cursor || visited.has(next))) throw new Error('library_unavailable');
          SUPPLEMENTAL_LIBRARY.cursor = next; SUPPLEMENTAL_LIBRARY.more = !!next;
          if (!next) break;
          visited.add(next);
        }
        SUPPLEMENTAL_LIBRARY.state = 'complete';
      } catch (e) { SUPPLEMENTAL_LIBRARY.state = e.status === 404 ? 'unsupported' : 'error'; }
      finally { SUPPLEMENTAL_LIBRARY.promise = null; SUPPLEMENTAL_LIBRARY.refreshedAt = Date.now(); refreshSupplementalView(); }
    };
    SUPPLEMENTAL_LIBRARY.promise = run();
    return SUPPLEMENTAL_LIBRARY.promise;
  }
  function loadAddedLibrary() {
    if (ADDED_LIBRARY.promise) return ADDED_LIBRARY.promise;
    if (ADDED_LIBRARY.state === 'complete' && !ADDED_LIBRARY.more) return Promise.resolve();
    ADDED_LIBRARY.state = 'loading';
    const run = (async () => {
      try {
        const cursor = ADDED_LIBRARY.cursor;
        const result = await libraryJson('/api/library?sort=added-desc&limit=20' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
        if (result.sort !== 'added-desc' || !Array.isArray(result.papers) || result.papers.length > 20) throw new Error('library_unavailable');
        result.papers.forEach(raw => {
          const clean = exactDoi(raw && raw.doi);
          if (clean && !ADDED_LIBRARY.rank.has(clean)) ADDED_LIBRARY.rank.set(clean, ADDED_LIBRARY.rank.size);
          mergeSupplementalPaper(raw);
        });
        const next = typeof result.cursor === 'string' && result.cursor.length <= 2000 ? result.cursor : '';
        if (next && next === cursor) throw new Error('library_unavailable');
        ADDED_LIBRARY.cursor = next; ADDED_LIBRARY.more = !!next;
        ADDED_LIBRARY.indexComplete = result.indexComplete === true;
        ADDED_LIBRARY.state = 'complete';
      } catch (e) { ADDED_LIBRARY.state = 'error'; }
      finally { ADDED_LIBRARY.promise = null; refreshSupplementalView(); }
    })();
    ADDED_LIBRARY.promise = run;
    return run;
  }
