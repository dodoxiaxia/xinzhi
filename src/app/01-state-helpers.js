  // ==== src/app/01-state-helpers.js · Storage, URL state, DOM/format helpers, share text, theme ====
  // Safe storage (private mode / blocked storage must not break the page)
  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function safeRemove(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  // Topic filter vocabulary matches scripts/enrich_metadata.py TOPIC_VOCAB.
  const TOPIC_TAGS = [
    '#房颤/电生理', '#心衰/心肌', '#心电', '#AI-ECG', '#大模型/NLP',
    '#卒中/抗凝', '#高血压/血管', '#冠脉介入', '#穿戴/远程监测', '#影像',
    '#AI-RCT证据', '#结构性心脏病', '#先心病', '#预防/血脂'
  ];
  const UNCLASSIFIED_TOPIC = 'uncategorized';
  function normalizeTagMode(mode) {
    return mode === 'all' ? 'all' : 'any';
  }
  function paperTopicTags(p) {
    if (!p || !Array.isArray(p.tags)) return [];
    const out = [];
    for (const raw of p.tags) {
      if (typeof raw !== 'string') continue;
      const t = raw.trim();
      if (!t || !t.startsWith('#') || out.includes(t)) continue;
      out.push(t);
    }
    return out;
  }
  function parseTopicParams(tagParam, tagsParam) {
    const rawList = [];
    const pushOne = raw => {
      let v = String(raw || '');
      try { v = decodeURIComponent(v); } catch (e) { /* keep literal */ }
      v = v.trim();
      if (v && !rawList.includes(v)) rawList.push(v);
    };
    String(tagsParam || '').split(',').forEach(pushOne);
    if (tagParam) pushOne(tagParam);
    const specific = rawList.filter(v => v !== UNCLASSIFIED_TOPIC && v !== 'all');
    if (specific.length) {
      return { tags: specific, tag: specific.length === 1 ? specific[0] : '', topicUnclassified: false };
    }
    if (rawList.includes(UNCLASSIFIED_TOPIC)) {
      return { tags: [], tag: '', topicUnclassified: true };
    }
    return { tags: [], tag: '', topicUnclassified: false };
  }
  function selectedTags() {
    if (Array.isArray(state.tags) && state.tags.length) return state.tags.filter(t => t && t !== UNCLASSIFIED_TOPIC);
    return state.tag && state.tag !== UNCLASSIFIED_TOPIC ? [state.tag] : [];
  }
  function isTopicUnclassified() {
    if (state.topicUnclassified) return true;
    return !selectedTags().length && state.tag === UNCLASSIFIED_TOPIC;
  }
  function hasTopicFilter() {
    return isTopicUnclassified() || selectedTags().length > 0;
  }

  // This-browser-only request ledger (only confirmed submissions/server records; no secrets/tokens/PDFs)
  const BROWSER_REQ_KEY = 'xz_browser_requests_v1';
  const BROWSER_REQ_MAX = 200;
  const BROWSER_REQ_MAX_BYTES = 60000;
  const BROWSER_REQ_STATUSES = ['queued', 'running', 'verifying', 'available', 'pending', 'manual_needed', 'failed', 'review'];
  function normalizeRequestDoi(value) {
    if (typeof exactDoi === 'function') return exactDoi(value);
    const s = String(value || '').trim().replace(/^doi:\s*/i, '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
    let out = s;
    try { out = decodeURIComponent(s); } catch (e) { /* ignore */ }
    out = out.trim();
    return /^10\.\d{4,9}\/[^\s<>"?#@\x00-\x1f\x7f]+$/.test(out) && /^[\x20-\x7e]+$/.test(out) ? out.toLowerCase() : '';
  }
  function sanitizeBrowserRequest(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const doi = normalizeRequestDoi(raw.doi);
    if (!doi) return null;
    const status = BROWSER_REQ_STATUSES.includes(raw.status) ? raw.status : 'queued';
    const stage = typeof raw.stage === 'string' ? raw.stage.trim().slice(0, 40) : '';
    const requestedAt = typeof raw.requestedAt === 'string' && raw.requestedAt.trim() ? raw.requestedAt.trim().slice(0, 40) : '';
    const lastCheckedAt = typeof raw.lastCheckedAt === 'string' && raw.lastCheckedAt.trim() ? raw.lastCheckedAt.trim().slice(0, 40) : '';
    const paperId = typeof raw.paperId === 'string' && /^[\w-]{1,80}$/.test(raw.paperId.trim()) ? raw.paperId.trim() : '';
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
    const journal = typeof raw.journal === 'string' ? raw.journal.trim().slice(0, 120) : '';
    const sourceMode = typeof raw.sourceMode === 'string' ? raw.sourceMode.trim().slice(0, 32) : '';
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 160) : '';
    const clean = { doi, title, journal, sourceMode, requestedAt, status, stage, paperId, lastCheckedAt, note };
    if (status === 'available' && ['ingested', 'already_in_library', 'identity_conflict'].includes(raw.libraryState)) clean.libraryState = raw.libraryState;
    if (['identity_hold', 'identity_hold_rejected'].includes(raw.reason)) clean.reason = raw.reason;
    return clean;
  }
  function loadBrowserRequests() {
    try {
      const parsed = JSON.parse(safeGet(BROWSER_REQ_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      const byDoi = new Map();
      for (const item of parsed) {
        const clean = sanitizeBrowserRequest(item);
        if (!clean || byDoi.has(clean.doi)) continue;
        byDoi.set(clean.doi, clean);
        if (byDoi.size >= BROWSER_REQ_MAX) break;
      }
      return [...byDoi.values()];
    } catch (e) {
      return [];
    }
  }
  function saveBrowserRequests(list) {
    if (!Array.isArray(list)) return false;
    const dedup = [];
    const seen = new Set();
    for (const item of list) {
      const clean = sanitizeBrowserRequest(item);
      if (!clean || seen.has(clean.doi)) continue;
      seen.add(clean.doi);
      dedup.push(clean);
      if (dedup.length >= BROWSER_REQ_MAX) break;
    }
    let trimmed = dedup;
    while (trimmed.length > 0) {
      const serialized = JSON.stringify(trimmed);
      if (serialized.length <= BROWSER_REQ_MAX_BYTES) {
        if (safeSet(BROWSER_REQ_KEY, serialized)) return true;
      }
      trimmed = trimmed.slice(0, trimmed.length - 1);
    }
    return safeSet(BROWSER_REQ_KEY, '[]');
  }
  function recordConfirmedRequest(entry) {
    if (!entry || typeof entry !== 'object') return false;
    const doi = normalizeRequestDoi(entry.doi);
    if (!doi) return false;
    const now = new Date().toISOString();
    const current = loadBrowserRequests();
    const idx = current.findIndex(r => r.doi === doi);
    const prev = idx >= 0 ? current[idx] : null;
    const isGenericTitle = t => !t || t === '当前申请核验的文献';
    const nextTitle = typeof entry.title === 'string' && !isGenericTitle(entry.title.trim())
      ? entry.title.trim().slice(0, 300)
      : (prev ? prev.title : '');
    const merged = sanitizeBrowserRequest({
      doi,
      title: nextTitle,
      journal: typeof entry.journal === 'string' && entry.journal.trim() ? entry.journal.trim() : (prev ? prev.journal : ''),
      sourceMode: prev && prev.sourceMode ? prev.sourceMode : (typeof entry.sourceMode === 'string' ? entry.sourceMode : ''),
      requestedAt: (prev && prev.requestedAt) || entry.requestedAt || now,
      status: BROWSER_REQ_STATUSES.includes(entry.status) ? entry.status : (prev ? prev.status : 'queued'),
      stage: typeof entry.stage === 'string' ? entry.stage : (prev ? prev.stage : ''),
      libraryState: entry.libraryState,
      reason: entry.reason,
      paperId: typeof entry.paperId === 'string' && entry.paperId ? entry.paperId : (prev ? prev.paperId : ''),
      lastCheckedAt: entry.checked === false ? (prev ? prev.lastCheckedAt : '') : now,
      note: typeof entry.note === 'string' ? entry.note : (prev ? prev.note : '')
    });
    if (!merged) return false;
    const nextList = [merged, ...current.filter(r => r.doi !== doi)];
    const ok = saveBrowserRequests(nextList);
    if (typeof updateRequestsCounter === 'function') updateRequestsCounter();
    return ok;
  }
  function removeBrowserRequest(doi) {
    const clean = normalizeRequestDoi(doi);
    if (!clean) return false;
    const ok = saveBrowserRequests(loadBrowserRequests().filter(r => r.doi !== clean));
    if (typeof updateRequestsCounter === 'function') updateRequestsCounter();
    return ok;
  }

  // URL State & Query Params
  const urlParams = new URLSearchParams(window.location.search);
  // Maintainer-only links (Hamburg institutional access) stay hidden from colleagues.
  // ?maintainer=1 turns them on for this browser, ?maintainer=0 turns them off.
  if (urlParams.get('maintainer') === '1') safeSet('xz_maintainer', '1');
  if (urlParams.get('maintainer') === '0') safeRemove('xz_maintainer');
  const MAINTAINER = safeGet('xz_maintainer') === '1';
  // Server pages (PDF download, full-text request) read the same choice from a cookie.
  try {
    if (MAINTAINER) document.cookie = 'xz_maintainer=1; Path=/; Max-Age=31536000; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    else if (/(?:^|;\s*)xz_maintainer=/.test(document.cookie)) document.cookie = 'xz_maintainer=; Path=/; Max-Age=0; SameSite=Lax';
  } catch (e) { /* cookies blocked */ }
  const validView = value => ['cards', 'compact'].includes(value);
  const validTheme = value => ['light', 'dark'].includes(value);
  const VALID_MODES = ['curated', 'weekly', 'candidates', 'library', 'sources'];
  function parseJournalList(many, one) {
    const out = [];
    const raw = String(many || '');
    const api = typeof window !== 'undefined' && window.XINZHI_JOURNAL_TIERS
      ? window.XINZHI_JOURNAL_TIERS
      : (typeof globalThis !== 'undefined' ? globalThis.XINZHI_JOURNAL_TIERS : null);
    const commaNames = api && typeof api.namesContainingComma === 'function'
      ? api.namesContainingComma()
      : [];
    const pushMember = token => {
      let v = token;
      try { v = decodeURIComponent(token); } catch (e) { /* keep the literal member */ }
      v = v.trim();
      if (v && !out.includes(v)) out.push(v);
    };
    // URLSearchParams already decoded the outer query. Older links used bare commas
    // (names.join(',')) or per-member encoding; protect known comma-containing names
    // longest-first before splitting on ',' while keeping malformed-% tolerance.
    let pos = 0;
    while (pos < raw.length) {
      let start = pos;
      while (start < raw.length && /\s/.test(raw[start])) start++;
      let matched = null;
      let matchAfter = -1;
      for (let i = 0; i < commaNames.length; i++) {
        const known = commaNames[i];
        const end = start + known.length;
        if (end <= raw.length && raw.slice(start, end).toLowerCase() === known.toLowerCase()) {
          let after = end;
          while (after < raw.length && /\s/.test(raw[after])) after++;
          if (after === raw.length || raw[after] === ',') {
            matched = raw.slice(start, end);
            matchAfter = after;
            break;
          }
        }
      }
      if (matched !== null) {
        pushMember(matched);
        pos = matchAfter < raw.length && raw[matchAfter] === ',' ? matchAfter + 1 : raw.length;
      } else {
        const comma = raw.indexOf(',', pos);
        if (comma === -1) {
          pushMember(raw.slice(pos));
          break;
        }
        pushMember(raw.slice(pos, comma));
        pos = comma + 1;
      }
    }
    const single = String(one || '').trim();
    if (single && !out.includes(single)) out.unshift(single);
    return out;
  }
  function selectedJournals() {
    if (Array.isArray(state.journals) && state.journals.length) return state.journals;
    return state.journal ? [state.journal] : [];
  }
  function isCaseReport(p) { return (p && p.studyDesign) === '病例报告'; }
  function defaultRange(m) { return m === 'candidates' ? '14' : 'all'; }
  function readShortlistShareParam(params) {
    const values = params.getAll('list');
    return values.length === 0 ? null : values.length === 1 ? values[0] : '';
  }
  function clearShortlistShareUrl() {
    try {
      const url = new URL(location.href);
      url.searchParams.delete('list');
      history.replaceState(history.state, '', url.href);
    } catch (e) { /* sandboxed history */ }
  }
  function readStateFromUrl(search = window.location.search) {
    const params = new URLSearchParams(search);
    const rawMode = params.get('mode') || 'curated';
    const mode = VALID_MODES.includes(rawMode) ? rawMode : 'curated';
    const nextViewInUrl = validView(params.get('view'));
    const topicState = parseTopicParams(params.get('tag'), params.get('tags'));
    return {
      mode,
      viewInUrl: nextViewInUrl,
      viewMode: nextViewInUrl ? params.get('view') : validView(safeGet('xinzhi_view_mode')) ? safeGet('xinzhi_view_mode') : 'cards',
      search: params.get('q') || '',
      clinicalTier: params.get('tier') || '',
      publisher: params.get('pub') || '',
      journal: params.get('journal') || '',
      studyDesign: params.get('design') || '',
      tag: topicState.tag,
      tags: topicState.tags,
      topicUnclassified: topicState.topicUnclassified,
      tagMode: normalizeTagMode(topicState.topicUnclassified ? null : params.get('tagmode')),
      lane: params.get('lane') || 'core',
      sort: ['smart', 'date-desc', 'date-asc', 'journal-date', 'added-desc'].includes(params.get('sort')) ? params.get('sort') : 'date-desc',
      range: ['7', '14', '30', '90', '365', 'all'].includes(params.get('range')) ? params.get('range') : defaultRange(mode),
      minor: params.get('minor') === '1',
      reading: ['abstract', 'guide', 'quicklook'].includes(params.get('reading')) ? params.get('reading') : '',
      favoritesOnly: params.get('favorites') === '1',
      excludeCaseReports: params.get('nocase') === '1',
      journals: parseJournalList(params.get('journals'), params.get('journal')),
      journalTier: ['tier1', 'tier2', 'cardioClinical', 'generalMedicine', 'ai', 'basicTranslational', 'nonJournal', 'other', 'generalScience', 'review', 'flagship', 'cardioMain', 'cardioSub'].includes(params.get('jtier') || '') ? params.get('jtier') : '',
      journalTierLegacy: ['flagship', 'cardioMain', 'cardioSub', 'ai', 'other'].includes(params.get('jtier') || '') && params.get('jvis') !== '1',
      day: params.get('day') === 'all' || /^\d{4}-\d{2}-\d{2}$/.test(params.get('day') || '') ? params.get('day') : '',
      weeklyCat: ['cardio', 'general', 'aimed', 'aitech'].includes(params.get('wcat')) ? params.get('wcat') : '',
      weeklyPane: params.get('pane') === 'reading' ? 'reading' : 'board',
      sourceFilter: ['ok', 'attention'].includes(params.get('sf')) ? params.get('sf') : '',
      ftFilter: ['ready', 'verifying', 'queued', 'failed', 'none'].includes(params.get('ft')) ? params.get('ft') : ''
    };
  }
  const URL_STATE_KEYS = [
    'mode', 'viewMode', 'search', 'clinicalTier', 'publisher', 'journal',
    'studyDesign', 'tag', 'tags', 'topicUnclassified', 'tagMode', 'lane', 'sort', 'range', 'minor', 'reading',
    'favoritesOnly', 'excludeCaseReports', 'journals', 'journalTier', 'journalTierLegacy', 'day', 'weeklyCat', 'weeklyPane', 'sourceFilter', 'ftFilter'
  ];
  // Saved view preferences affect rendering without adding a URL parameter.
  const initialUrlState = readStateFromUrl(window.location.search);
  let viewInUrl = initialUrlState.viewInUrl;
  const savedTheme = safeGet('xinzhi_theme');
  const state = {
    mode: initialUrlState.mode, // 'curated' | 'weekly' | 'candidates' | 'library' | 'sources'
    shortlistShare: readShortlistShareParam(urlParams),
    viewMode: initialUrlState.viewMode, // 'cards' | 'compact'
    theme: window.XINZHI_BOOT ? window.XINZHI_BOOT.theme : validTheme(urlParams.get('theme')) ? urlParams.get('theme') : validTheme(savedTheme) ? savedTheme : ((window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'),
    search: initialUrlState.search,
    clinicalTier: initialUrlState.clinicalTier,
    publisher: initialUrlState.publisher,
    journal: initialUrlState.journal,
    studyDesign: initialUrlState.studyDesign,
    tag: initialUrlState.tag,
    tags: initialUrlState.tags || [],
    topicUnclassified: !!initialUrlState.topicUnclassified,
    tagMode: initialUrlState.tagMode,
    lane: initialUrlState.lane,
    sort: initialUrlState.sort,
    range: initialUrlState.range,
    minor: initialUrlState.minor,
    reading: initialUrlState.reading,
    favoritesOnly: initialUrlState.favoritesOnly,
    excludeCaseReports: initialUrlState.excludeCaseReports,
    journals: initialUrlState.journals || [],
    journalTier: initialUrlState.journalTier || '',
    journalTierLegacy: (typeof history !== 'undefined' && history.state && typeof history.state.journalTierLegacy === 'boolean')
      ? history.state.journalTierLegacy
      : !!initialUrlState.journalTierLegacy,
    day: initialUrlState.day,
    weeklyCat: initialUrlState.weeklyCat,
    weeklyPane: initialUrlState.weeklyPane,
    sourceFilter: initialUrlState.sourceFilter,
    ftFilter: initialUrlState.ftFilter,
    favoriteJournals: (()=>{try { const a=JSON.parse(safeGet('xz_favorite_journals')||'[]'); return Array.isArray(a)?a.filter(x=>typeof x==='string'):[]; } catch(e){return [];} })(),
    pageSize: 20,
    page: 1,
    huddle: (function () { try { const v = JSON.parse(safeGet('xinzhi_huddle_ids') || '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []; } catch (e) { return []; } })(),
    // Minimal record of each shortlisted paper, so the list stays complete when its paper is not loaded.
    huddleSnap: (function () { try { const v = JSON.parse(safeGet('xinzhi_huddle_snap') || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; } })(),
    activeDrawerPaper: null,
    huddleCompare: [] // Explicit selection, kept only in this browser session.
  };

  // Helper DOM selectors
  const $ = selector => document.querySelector(selector);
  const $$ = selector => document.querySelectorAll(selector);

  // HTML escaping
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function journalMetricBadge(input) {
    return typeof window !== 'undefined' && window.JournalMetrics ? window.JournalMetrics.renderBadge(input) : '';
  }
  function journalMetricDetails(input) {
    return typeof window !== 'undefined' && window.JournalMetrics ? window.JournalMetrics.renderDetails(input) : '';
  }
  function journalMetricText(input) {
    return typeof window !== 'undefined' && window.JournalMetrics ? window.JournalMetrics.compactText(input) : '';
  }
  function renderStaticJournalMetrics() {
    $$('[data-journal-metrics]').forEach(el => { el.innerHTML = journalMetricBadge(el.dataset.journalMetrics); });
    $$('[data-journal-metrics-details]').forEach(el => { el.innerHTML = journalMetricDetails(el.dataset.journalMetricsDetails); });
  }

  // Toast notification
  let toastTimer = null;
  function showToast(msg) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  // Publisher brand class
  function getPublisherClass(pub) {
    const p = (pub || '').toLowerCase();
    if (p.includes('nature')) return 'journal-nature';
    if (p.includes('elsevier') || p.includes('jacc')) return 'journal-elsevier';
    if (p.includes('aha') || p.includes('circulation')) return 'journal-aha';
    if (p.includes('lancet')) return 'journal-lancet';
    if (p.includes('oxford') || p.includes('ehj')) return 'journal-oxford';
    if (p.includes('jama')) return 'journal-jama';
    if (p.includes('bmj')) return 'journal-bmj';
    if (p.includes('nejm') || p.includes('mms')) return 'journal-nejm';
    if (p.includes('wiley')) return 'journal-wiley';
    if (p.includes('pubmed')) return 'journal-pubmed';
    if (p.includes('tech') || p.includes('ai')) return 'journal-tech';
    return '';
  }

  function isInternalSourceName(s) {
    return /^PubMed\s*:/i.test(s) || String(s).includes('追踪');
  }
  function cardJournalName(p) {
    const clean = String((p && p.cleanJournal) || '').trim();
    const raw = String((p && p.journal) || '').trim();
    // A PubMed/追踪 feed label is not a journal; do not fall back to the feed topic (e.g. "atrial fibrillation").
    if (clean && !isInternalSourceName(clean)) return clean;
    if (clean && isInternalSourceName(clean)) return '期刊待补';
    if (raw && !isInternalSourceName(raw)) return raw;
    return '期刊待补';
  }
  function huddleStarSvg(on) {
    return `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.85-4.2 4.1 1 5.8L12 16.9l-5.2 2.75 1-5.8-4.2-4.1 5.8-.85z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
  }

  // One-line takeaway: only existing brief / takeaway / editorial summary / quicklook one_line. Never invent. paper.summary is the abstract, not used here.
  function cardTakeaway(p) {
    const d = (p && p.draftData) || {};
    const ql = typeof quicklookOf === 'function' ? quicklookOf(p) : null;
    const raw = [d.takeaway, d.brief, p && p.takeaway, p && p.brief, ql && ql.one_line, d.summary]
      .find(v => typeof v === 'string' && v.trim());
    return raw ? String(raw).trim() : '';
  }
  function cardSideActionsHtml(p) {
    const isHuddled = state.huddle.includes(p.id);
    const sourceUrl = officialArticleUrl(p);
    const doiBlock = doiStatusBlock(p);
    const pid = esc(p.id);
    return `<div class="card-side-actions" role="group" aria-label="操作">
          <button type="button" class="card-icon-btn card-star${isHuddled ? ' active' : ''}" data-action="toggle-huddle" data-paper-id="${pid}" aria-pressed="${isHuddled}" aria-label="${isHuddled ? '移出精选' : '加入精选'}" title="${isHuddled ? '已精选，点击移出' : '加入精选'}">${huddleStarSvg(isHuddled)}</button>
          ${sourceUrl && !doiBlock ? `<a class="text-btn card-source" href="${esc(sourceUrl)}" target="_blank" rel="noopener" title="在期刊官网打开原文">官网<span aria-hidden="true">&thinsp;↗</span></a>` : ''}
          ${pdfDownloadLink(p)}
        </div>`;
  }
  function authorAffilHtml(p) {
    const authors = Array.isArray(p.authors) ? p.authors.filter(Boolean) : [];
    const affs = Array.isArray(p.affiliations) ? p.affiliations.filter(Boolean) : [];
    if (!authors.length && !affs.length) return '';
    const who = authors.length ? (authors.length > 1 ? `${authors[0]} 等` : authors[0]) : '';
    const aff = affs[0] || '';
    const summary = [who, aff].filter(Boolean).join(' · ');
    const full = [
      authors.length ? `<p class="drawer-bylines-authors">${esc(authors.join('，'))}</p>` : '',
      affs.length ? `<p class="drawer-bylines-affils">${esc(affs.join('；'))}</p>` : ''
    ].join('');
    return `<details class="drawer-bylines"><summary>${esc(summary)}</summary><div class="drawer-bylines-full">${full}</div></details>`;
  }

  // Study design badge class
  function getDesignClass(design) {
    const d = (design || '').toLowerCase();
    if (d === 'rct') return 'design-rct';
    if (d.includes('验证') || d.includes('算法')) return 'design-validation';
    if (d.includes('meta') || d.includes('综述')) return 'design-meta';
    if (d.includes('队列')) return 'design-cohort';
    if (d.includes('指南')) return 'design-guideline';
    return '';
  }
  function prioritizedDesign(paper) {
    if (paper.publicationStatus) return paper.publicationStatus.label;
    return ['研究方案', '述评观点', '更正声明', '撤稿声明', '关注声明', '已撤稿', '存在关注声明', 'RCT 二次分析', '二次分析'].includes(paper.studyDesign) ? paper.studyDesign : '';
  }
  function designBadgeHtml(paper) {
    const role = prioritizedDesign(paper);
    const checked = paper.hasDraft && paper.draftData?.source_checked === true && (!role || paper.draftData.study_type === paper.studyDesign);
    const label = paper.publicationStatus?.label || (checked && !role ? paper.draftData.study_type || paper.studyDesign : paper.studyDesign);
    if (!label || label === '研究类型待核验') return '';
    const type = label;
    if (paper.publicationStatus) return `<span class="design-pill publication-status-pill" title="PubMed 官方出版状态">${esc(type)}</span>`;
    return `<span class="design-pill ${checked ? getDesignClass(type) + ' design-checked' : 'design-unverified'}" title="${checked ? '已根据公开摘要核对研究类型；不是全文终审' : '来源或规则标注；尚未逐篇核对研究类型'}">${esc(type)}</span>`;
  }
  function publicationStatusHtml(paper) {
    const status = paper?.publicationStatus;
    if (!status) return '';
    const label = String(status.label ?? '').trim();
    const pubmedUrl = url => /^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/[1-9]\d*\/$/.test(url || '');
    const links = [];
    if (pubmedUrl(status.sourceUrl)) links.push(`<a href="${esc(status.sourceUrl)}" target="_blank" rel="noopener noreferrer">PubMed 状态来源 ↗</a>`);
    (status.related || []).forEach(r => {
      if (r && pubmedUrl(r.url)) links.push(`<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.label)}（PMID ${esc(r.pmid)}）↗</a>`);
    });
    if (!label && !links.length) return '';
    return `<div class="publication-status" role="note">${label ? `<strong>${esc(label)}</strong>` : ''}${links.join(' · ')}</div>`;
  }
  function publicationStatusText(paper) {
    const s = paper.publicationStatus;
    if (!s) return '';
    return '\n出版状态：' + s.label + (s.sourceUrl ? ' · ' + s.sourceUrl : '') +
      (s.related || []).map(r => '\n' + r.label + '：' + r.url).join('');
  }

  // Generate standardized WeChat share text
  function generateWeChatShareText(p) {
    const title = p.draftData?.title_zh || p.title;
    const origTitle = p.draftData?.title_zh ? `\n原题：${p.title}` : '';
    const journal = p.cleanJournal || p.journal || '权威医学期刊';
    const date = p.date ? p.date.slice(0, 10) : '';
    const design = p.studyDesign || '临床研究';
    const pub = p.publisher || '';
    
    let summary = p.draftData?.summary || p.summary || '';
    if (summary.length > 280) summary = summary.slice(0, 277) + '...';

    const boundary = p.draftData?.limitations 
      ? `\n⚠️ 证据边界与局限：${p.draftData.limitations}` 
      : '';
    const question = p.draftData?.learning_question 
      ? `\n🤔 共读问题：${p.draftData.learning_question}` 
      : '';
    const url = safeSourceUrl(p);

    return `【心知文献情报 · 临床速递】\n📌 题名：${title}${origTitle}\n🏛️ 期刊：${journal} (${pub} · ${date}) | ${design}${publicationStatusText(p)}\n期刊指标：${journalMetricText(p)}\n🎯 核心速览：${summary}${boundary}${question}\n🔗 原文：${url}\n\n（来源：心知 AIHOT-Med 临床文献工作台 · 仅供学习讨论）`;
  }

  // Clipboard copy helper
  async function copyToClipboard(text, successMsg = '已复制到剪贴板') {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
        return true;
      }
    } catch (e) {}
    let ta = null;
    let ok = false;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy') === true;
    } catch (e) {
      ok = false;
    } finally {
      if (ta) {
        try {
          if (ta.parentNode) ta.parentNode.removeChild(ta);
          else document.body.removeChild(ta);
        } catch (e) {}
      }
    }
    showToast(ok ? successMsg : '复制失败，请手动复制');
    return ok;
  }

  // Setup Theme
  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    if (window.XINZHI_BOOT) window.XINZHI_BOOT.apply(theme);
    safeSet('xinzhi_theme', theme);
  }
  applyTheme(state.theme);

  // Initialize Mode Badges
  function getCuratedList() {
    const seen = new Set();
    const out = [];
    [...CURATED, ...FEEDS.items, ...LIBRARY.papers].forEach(p => {
      if (!(p.hasDraft && p.draftData) && !p.autoPick) return;
      const key = (p.doi || p.id || '').toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(p);
    });
    return out;
  }
