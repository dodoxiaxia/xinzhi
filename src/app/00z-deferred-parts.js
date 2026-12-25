  // ==== src/app/00z-deferred-parts.js · Deferred data parts loader and in-place merger ====
  const DEFERRED = !!(window.XINZHI_PARTS && window.XINZHI_PARTS.parts);
  const PART_ORDER = DEFERRED ? Object.keys(window.XINZHI_PARTS.parts) : [];
  const PART_STATE = {};
  PART_ORDER.forEach(name => { PART_STATE[name] = 'idle'; });

  const TIER1_FEEDS = DEFERRED ? FEEDS.items.slice() : null;
  let pendingRadar = null;
  const FEED_TEXT = { hold: false, chunks: 0, got: 0, queued: [], inline: null, failed: false };
  let feedChunkFlight = 0;
  const feedChunkQueue = [];
  const partQueue = [];
  let inFlight = 0;
  const MAX_IN_FLIGHT = 2;
  // Abstracts stay off the first paint. They load when the reader opens a paper,
  // searches, or turns on a filter that reads abstract text.
  const ON_DEMAND_PARTS = new Set(['feedtext', 'radartext']);

  function syncDataState() {
    if (!DEFERRED) return;
    window.XINZHI_DATA_STATE = { ...PART_STATE };
    const background = PART_ORDER.filter(n => !ON_DEMAND_PARTS.has(n));
    if (background.every(n => PART_STATE[n] === 'loaded')) {
      window.XINZHI_DATA_READY = true;
    }
  }
  if (DEFERRED) {
    window.XINZHI_DATA_READY = false;
    syncDataState();
  }

  function partsReady(...names) {
    return !DEFERRED || names.every(n => !(n in PART_STATE) || PART_STATE[n] === 'loaded');
  }

  function partsSettled(...names) {
    return !DEFERRED || names.every(n => !(n in PART_STATE) || PART_STATE[n] === 'loaded' || PART_STATE[n] === 'error');
  }

  function partsPending(...names) {
    return DEFERRED && names.some(n => (n in PART_STATE) && (PART_STATE[n] === 'idle' || PART_STATE[n] === 'loading'));
  }

  function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  }

  function deepMergeRecord(target, source) {
    if (!isPlainObject(source)) return source;
    const out = isPlainObject(target) ? { ...target } : {};
    Object.keys(source).forEach(key => {
      const val = source[key];
      out[key] = isPlainObject(out[key]) && isPlainObject(val) ? deepMergeRecord(out[key], val) : val;
    });
    return out;
  }

  function controlStateKey(el, idx) {
    const container = el.closest('[data-drawer-region], #huddleModal, #readerDrawer');
    const scope = container ? (container.dataset.drawerRegion || container.id || 'root') : 'root';
    if (el.id) return `${scope}#${el.id}`;
    if (el.name) return `${scope}[name=${el.name}]`;
    return `${scope}:${el.tagName}:${idx}`;
  }

  function captureControlStates() {
    const root = document.querySelector('#readerDrawer.open, #huddleModalBackdrop.open');
    if (!root) return [];
    const active = document.activeElement;
    return [...root.querySelectorAll('textarea, input:not([type="password"]), select')].map((el, idx) => ({
      key: controlStateKey(el, idx),
      value: el.value,
      checked: el.checked,
      focused: active === el,
      selectionStart: typeof el.selectionStart === 'number' ? el.selectionStart : null,
      selectionEnd: typeof el.selectionEnd === 'number' ? el.selectionEnd : null
    }));
  }

  function restoreControlStates(states) {
    if (!states || !states.length) return;
    const root = document.querySelector('#readerDrawer.open, #huddleModalBackdrop.open');
    if (!root) return;
    const byKey = new Map();
    root.querySelectorAll('textarea, input:not([type="password"]), select').forEach((el, idx) => {
      byKey.set(controlStateKey(el, idx), el);
    });
    states.forEach(s => {
      const el = byKey.get(s.key);
      if (!el) return;
      if (el.type === 'checkbox' || el.type === 'radio') el.checked = !!s.checked;
      else if (el.value !== s.value) el.value = s.value;
      if (s.focused && el.focus) {
        try {
          el.focus({ preventScroll: true });
          if (s.selectionStart !== null && el.setSelectionRange) el.setSelectionRange(s.selectionStart, s.selectionEnd);
        } catch (e) { /* ignore */ }
      }
    });
  }

  function neededParts() {
    if (!DEFERRED) return [];
    if (typeof exactDoi === 'function' && exactDoi(state.search)) return ['feeds', 'library', 'quicklooks', 'radar'];
    if (state.mode === 'sources') return ['health'];
    if (state.mode === 'weekly') return state.weeklyPane === 'reading' ? ['board', 'readings'] : ['board'];
    if (state.search && state.search.trim()) return ['feeds', 'library', 'quicklooks', 'radar'];
    const needQuicklooks = state.reading === 'quicklook';
    if (state.mode === 'candidates') return needQuicklooks ? ['feeds', 'radar', 'quicklooks'] : ['feeds', 'radar'];
    if (state.mode === 'library') return needQuicklooks ? ['library', 'quicklooks'] : ['library'];
    return [];
  }

  function detailPartsNeeded() {
    if (!DEFERRED) return false;
    if (state.search && state.search.trim()) return true;
    if ($('#readerDrawer.open') || state.activeDrawerPaper) return true;
    if (state.reading === 'abstract') return true;
    return false;
  }

  function priorityParts() {
    const req = neededParts();
    if (!DEFERRED) return req;
    const extra = [];
    if (detailPartsNeeded()) {
      extra.unshift('radartext');
      extra.unshift('feedtext');
    }
    if ($('#readerDrawer.open') || state.activeDrawerPaper) {
      extra.push('pregenerated', 'quicklooks', 'feedtext', 'radartext');
    } else if (typeof qlViewNeedsShards === 'function' && qlViewNeedsShards()) {
      extra.push('quicklooks');
    }
    if (!extra.length) return req;
    const combined = req.slice();
    extra.forEach(p => { if (!combined.includes(p)) combined.push(p); });
    return combined;
  }

  function registerPaper(p) {
    if (!p) return;
    if (p.id && !allPapersMap.has(p.id)) allPapersMap.set(p.id, p);
    STATIC_DOI_PAPERS.push(p);
  }

  function clearAllDerivedCache() {
    allPapersMap.forEach(forgetPaper);
    CURATED.forEach(forgetPaper);
    FEEDS.items.forEach(forgetPaper);
    LIBRARY.papers.forEach(forgetPaper);
  }

  function mergeFeedsPart(payload) {
    const incoming = Array.isArray(payload && payload.items) ? payload.items : [];
    const at = Array.isArray(payload && payload.at) ? payload.at : [];
    incoming.forEach(normalizePaper);
    const tier1 = TIER1_FEEDS || [];
    const tier1Set = new Set(tier1);
    const tier1At = (FEEDS.order && Array.isArray(FEEDS.order.at)) ? FEEDS.order.at : [];
    const trailing = FEEDS.items.filter(p => !tier1Set.has(p));
    const total = Math.max(
      (FEEDS.order && Number.isInteger(FEEDS.order.total)) ? FEEDS.order.total : 0,
      tier1.length + incoming.length
    );
    const rebuilt = new Array(total);
    tier1.forEach((p, idx) => {
      const pos = tier1At[idx];
      if (Number.isInteger(pos) && pos >= 0) rebuilt[pos] = p;
      else rebuilt.push(p);
    });
    incoming.forEach((p, idx) => {
      const pos = at[idx];
      if (Number.isInteger(pos) && pos >= 0) rebuilt[pos] = p;
      else rebuilt.push(p);
    });
    FEEDS.items.length = 0;
    for (let i = 0; i < rebuilt.length; i++) {
      if (rebuilt[i]) FEEDS.items.push(rebuilt[i]);
    }
    incoming.forEach(registerPaper);
    if (trailing.length) {
      const seen = new Set();
      FEEDS.items.forEach(p => {
        if (p.doi) seen.add(String(p.doi).toLowerCase());
        if (p.pmid) seen.add('pmid:' + p.pmid);
      });
      trailing.forEach(p => {
        const d = p.doi ? String(p.doi).toLowerCase() : '';
        const pm = p.pmid ? 'pmid:' + p.pmid : '';
        if ((d && seen.has(d)) || (pm && seen.has(pm))) return;
        FEEDS.items.push(p);
        if (d) seen.add(d);
        if (pm) seen.add(pm);
      });
    }
    if (pendingRadar) {
      const held = pendingRadar;
      pendingRadar = null;
      expandRadar(held, registerPaper);
    }
    flushFeedText();
  }

  function applyFeedDetails(items) {
    (items || []).forEach(detail => {
      if (!detail || !Number.isInteger(detail.at)) return;
      let paper = FEEDS.items[detail.at];
      if (!paper || (detail.id != null && paper.id !== detail.id)) {
        paper = FEEDS.items.find(item => item && detail.id != null && item.id === detail.id);
      }
      if (!paper) return;
      Object.keys(detail).forEach(key => {
        if (key !== 'id' && key !== 'at') paper[key] = detail[key];
      });
      delete paper.hs; delete paper.ha; delete paper.lh; delete paper.xh;
      forgetPaper(paper);
      normalizePaper(paper);
    });
  }
  function feedTextReady() {
    return FEED_TEXT.got >= FEED_TEXT.chunks && !feedChunkQueue.length && feedChunkFlight === 0;
  }
  function finishFeedText() {
    if (!feedTextReady()) return;
    if (('feeds' in PART_STATE) && PART_STATE.feeds !== 'loaded') return;
    FEED_TEXT.queued.forEach(applyFeedDetails);
    FEED_TEXT.queued = [];
    if (FEED_TEXT.inline) { applyFeedDetails(FEED_TEXT.inline); FEED_TEXT.inline = null; }
    if (FEED_TEXT.failed) {
      PART_STATE.feedtext = 'error';
      syncDataState();
      onPartError('feedtext');
      return;
    }
    PART_STATE.feedtext = 'loaded';
    FEED_TEXT.hold = false;
    syncDataState();
    afterPartMerged('feedtext');
  }
  function flushFeedText() {
    if (!FEED_TEXT.hold) return;
    const queued = FEED_TEXT.queued.splice(0);
    queued.forEach(applyFeedDetails);
    if (FEED_TEXT.inline && feedTextReady()) { applyFeedDetails(FEED_TEXT.inline); FEED_TEXT.inline = null; }
    finishFeedText();
  }
  function receiveFeedItems(items) {
    FEED_TEXT.got += 1;
    if (!('feeds' in PART_STATE) || PART_STATE.feeds === 'loaded') applyFeedDetails(items);
    else FEED_TEXT.queued.push(items);
    finishFeedText();
  }
  function pumpFeedChunks() {
    while (feedChunkFlight < 2 && feedChunkQueue.length) {
      const src = feedChunkQueue.shift();
      feedChunkFlight += 1;
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      const settle = ok => {
        feedChunkFlight = Math.max(0, feedChunkFlight - 1);
        if (!ok) FEED_TEXT.failed = true;
        pumpFeedChunks();
        finishFeedText();
      };
      script.onload = () => settle(true);
      script.onerror = () => { script.remove(); FEED_TEXT.got += 1; settle(false); };
      document.head.appendChild(script);
    }
  }
  window.XINZHI_FEED_TEXT = function (payload) { receiveFeedItems(payload && payload.items); };
  function receiveFeedText(payload) {
    FEED_TEXT.hold = true;
    FEED_TEXT.failed = false;
    if (payload && Array.isArray(payload.chunks)) {
      FEED_TEXT.chunks = payload.chunks.length;
      FEED_TEXT.got = 0;
      payload.chunks.forEach(src => { if (!feedChunkQueue.includes(src)) feedChunkQueue.push(src); });
      pumpFeedChunks();
      return false;
    }
    FEED_TEXT.chunks = 1;
    FEED_TEXT.got = 0;
    FEED_TEXT.inline = (payload && payload.items) || [];
    if (!('feeds' in PART_STATE) || PART_STATE.feeds === 'loaded') {
      applyFeedDetails(FEED_TEXT.inline);
      FEED_TEXT.inline = null;
      FEED_TEXT.got = 1;
      return true;
    }
    FEED_TEXT.got = 1;
    return false;
  }

  function mergeLibraryPart(payload) {
    const papers = Array.isArray(payload && payload.papers) ? payload.papers : [];
    const seenIds = new Set(LIBRARY.papers.map(p => p && p.id).filter(Boolean));
    papers.forEach(p => {
      normalizePaper(p);
      const doi = exactDoi(p.doi);
      if (doi && DOI_FULLTEXT.has(doi)) {
        const sup = DOI_FULLTEXT.get(doi);
        if (sameDoiTitle(p.title, sup.title)) {
          for (let i = LIBRARY.papers.length - 1; i >= 0; i--) {
            const item = LIBRARY.papers[i];
            if (!STATIC_DOI_PAPERS.includes(item) && exactDoi(item.doi) === doi) {
              LIBRARY.papers.splice(i, 1);
            }
          }
        }
      }
      if (!p.id || !seenIds.has(p.id)) {
        LIBRARY.papers.push(p);
        if (p.id) seenIds.add(p.id);
      }
      if (p.id && (!allPapersMap.has(p.id) || !STATIC_DOI_PAPERS.includes(allPapersMap.get(p.id)))) {
        allPapersMap.set(p.id, p);
      }
      STATIC_DOI_PAPERS.push(p);
    });
    if (Array.isArray(payload && payload.pdfIds)) {
      LIBRARY.pdfIds = payload.pdfIds;
      PDF_LIBRARY_IDS.clear();
      payload.pdfIds.forEach(id => PDF_LIBRARY_IDS.add(String(id)));
    } else {
      papers.filter(p => p.doi || p.title).forEach(p => PDF_LIBRARY_IDS.add(String(p.id)));
    }
    delete LIBRARY.deferred;
  }

  function afterPartMerged(name) {
    _maxDateCache = null;
    updateHeaderBadges();
    updateHuddleCounter();

    const snapshots = captureFtFormSnapshots();
    const fieldStates = captureControlStates();
    const doi = exactDoi(state.search);

    if (doi) {
      if (['feeds', 'library', 'quicklooks', 'radar'].includes(name)) {
        renderStream();
      }
    } else if (state.mode === 'weekly') {
      if (name === 'readings') {
        renderDailyDeepRead();
        renderWeeklyAuto();
        const readId = urlParams.get('read');
        if (readId && !activeDeepReadingId) openDeepReading(readId, { push: false });
      } else if (name === 'library') {
        renderNextCandidates();
      } else if (['quicklooks', 'pregenerated', 'board'].includes(name)) {
        renderWeeklyAuto();
      }
    } else if (state.mode === 'sources') {
      if (name === 'health') renderSourcesHealth();
    } else if (state.mode === 'candidates') {
      if (neededParts().includes(name) || name === 'quicklooks' || name === 'feedtext' || name === 'radartext') {
        renderSidebarFilters();
        renderStream();
      }
    } else if (state.mode === 'library') {
      if (neededParts().includes(name) || name === 'quicklooks') {
        renderSidebarFilters();
        renderStream();
      }
    } else if (state.mode === 'curated') {
      const relevant = (state.search && state.search.trim())
        ? ['feeds', 'library', 'quicklooks', 'radar', 'feedtext', 'radartext'].includes(name)
        : ['quicklooks', 'library'].includes(name);
      if (relevant) {
        renderSidebarFilters();
        renderStream();
      }
    }

    if (state.activeDrawerPaper && $('#readerDrawer.open')) {
      const livePaper = allPapersMap.get(state.activeDrawerPaper.id) || state.activeDrawerPaper;
      if (['quicklooks', 'pregenerated', 'feedtext', 'radartext'].includes(name) || livePaper !== state.activeDrawerPaper) {
        openReaderDrawer(livePaper);
      }
    }
    if ($('#huddleModalBackdrop.open')) {
      openHuddleModal();
    }
    restoreFtFormSnapshots(snapshots);
    restoreControlStates(fieldStates);
  }

  function mergePart(name, payload) {
    if (!DEFERRED) return;
    const idx = partQueue.indexOf(name);
    if (idx >= 0) partQueue.splice(idx, 1);
    if (name === 'feeds') {
      mergeFeedsPart(payload);
    } else if (name === 'feedtext') {
      if (!receiveFeedText(payload)) return;
    } else if (name === 'radartext') {
      if (typeof applyRadarAbs === 'function') applyRadarAbs(payload && payload.abs);
    } else if (name === 'radar') {
      if (PART_STATE.feeds === 'loaded' || !('feeds' in PART_STATE)) expandRadar(payload, registerPaper);
      else pendingRadar = payload;
    } else if (name === 'library') {
      mergeLibraryPart(payload);
    } else if (name === 'quicklooks') {
      const wrapped = payload && typeof payload.items === 'object' && !Array.isArray(payload.items);
      const items = wrapped ? payload.items
        : (payload && typeof payload === 'object' && !Array.isArray(payload) && !Array.isArray(payload.shards) ? payload : null);
      if (items) Object.assign(window.QUICKLOOKS || (window.QUICKLOOKS = {}), items);
      if (payload && Array.isArray(payload.shards)) QL_MANIFEST.shards = payload.shards;
      clearAllDerivedCache();
    } else if (name === 'pregenerated') {
      const items = payload && typeof payload.items === 'object' ? payload.items : (payload || {});
      const store = window.PREGENERATED || (window.PREGENERATED = {});
      Object.keys(items).forEach(k => {
        store[k] = deepMergeRecord(store[k], items[k]);
      });
      clearAllDerivedCache();
    } else if (name === 'health') {
      if (Array.isArray(payload && payload.sources)) {
        HEALTH.sources.length = 0;
        payload.sources.forEach(s => HEALTH.sources.push(s));
      }
      if (payload && 'pubmedFetch' in payload) HEALTH.pubmedFetch = payload.pubmedFetch;
      delete HEALTH.deferred;
    } else if (name === 'readings') {
      window.DEEP_READINGS = payload;
    } else if (name === 'board') {
      window.WEEKLY_BOARD = payload;
    }
    PART_STATE[name] = 'loaded';
    syncDataState();
    afterPartMerged(name);
  }

  function onPartError(name) {
    const snapshots = captureFtFormSnapshots();
    const fieldStates = captureControlStates();
    const doi = exactDoi(state.search);
    if (doi && ['feeds', 'library', 'quicklooks', 'radar'].includes(name)) {
      renderStream();
    } else if (state.mode === 'sources' && name === 'health') {
      renderSourcesHealth();
    } else if (state.mode === 'weekly' && name === 'readings') {
      renderDailyDeepRead();
    } else if (neededParts().includes(name)) {
      renderStream();
    }
    if (state.activeDrawerPaper && $('#readerDrawer.open')) {
      const livePaper = allPapersMap.get(state.activeDrawerPaper.id) || state.activeDrawerPaper;
      if (['quicklooks', 'pregenerated', 'feedtext', 'radartext'].includes(name) || livePaper !== state.activeDrawerPaper) {
        openReaderDrawer(livePaper);
      }
    }
    if ($('#huddleModalBackdrop.open')) {
      openHuddleModal();
    }
    restoreFtFormSnapshots(snapshots);
    restoreControlStates(fieldStates);
  }

  function enqueueNeededParts() {
    if (!DEFERRED) return;
    priorityParts().forEach(name => {
      if (PART_STATE[name] === 'idle' && !partQueue.includes(name)) partQueue.push(name);
    });
  }

  function prioritizeParts() {
    if (!DEFERRED) return;
    enqueueNeededParts();
    if (!partQueue.length) return;
    const priority = priorityParts();
    partQueue.sort((a, b) => {
      const ai = priority.indexOf(a);
      const bi = priority.indexOf(b);
      const an = ai >= 0 ? ai : priority.length;
      const bn = bi >= 0 ? bi : priority.length;
      if (an !== bn) return an - bn;
      return PART_ORDER.indexOf(a) - PART_ORDER.indexOf(b);
    });
  }

  function loadPart(name) {
    if (!DEFERRED || !window.XINZHI_PARTS.parts[name]) return;
    if (PART_STATE[name] === 'loading' || PART_STATE[name] === 'loaded') return;
    const info = window.XINZHI_PARTS.parts[name];
    if (!info || !info.src) {
      PART_STATE[name] = 'error';
      syncDataState();
      onPartError(name);
      return;
    }
    PART_STATE[name] = 'loading';
    syncDataState();
    inFlight++;
    const script = document.createElement('script');
    script.src = info.src;
    script.async = true;
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      inFlight = Math.max(0, inFlight - 1);
      if (!ok && PART_STATE[name] === 'loading') {
        PART_STATE[name] = 'error';
        syncDataState();
        script.remove();
        onPartError(name);
      }
      pumpPartQueue();
    };
    script.onload = () => {
      if (PART_STATE[name] === 'loaded' || (name === 'feedtext' && FEED_TEXT.hold)) finish(true);
      else finish(false);
    };
    script.onerror = () => finish(false);
    document.head.appendChild(script);
  }

  function pumpPartQueue() {
    if (!DEFERRED) return;
    const needed = new Set(neededParts());
    const urgent = new Set(priorityParts());
    // While the list is still waiting, do not open another multi-megabyte download beside it.
    // Reader/search extras stay eligible so an open paper is not stuck on 加载中.
    const blocking = [...needed].some(name => PART_STATE[name] === 'idle' || PART_STATE[name] === 'loading');
    while (inFlight < MAX_IN_FLIGHT && partQueue.length) {
      const index = partQueue.findIndex(name => PART_STATE[name] === 'idle' && (!blocking || needed.has(name) || urgent.has(name)));
      if (index < 0) return;
      const next = partQueue.splice(index, 1)[0];
      loadPart(next);
    }
  }

  function retryParts(names) {
    if (!DEFERRED) return;
    const list = (names && names.length ? names : PART_ORDER).filter(n => PART_STATE[n] === 'error');
    const targets = list.length ? list : PART_ORDER.filter(n => PART_STATE[n] === 'error');
    if (!targets.length) return;
    targets.forEach(n => {
      PART_STATE[n] = 'idle';
      if (!partQueue.includes(n)) partQueue.push(n);
    });
    syncDataState();
    prioritizeParts();
    pumpPartQueue();
  }

  function startDeferredParts() {
    if (!DEFERRED) return;
    PART_ORDER.forEach(n => {
      if (ON_DEMAND_PARTS.has(n) && !detailPartsNeeded()) return;
      if (PART_STATE[n] === 'idle' && !partQueue.includes(n)) partQueue.push(n);
    });
    prioritizeParts();
    pumpPartQueue();
  }

  if (DEFERRED) {
    window.XINZHI_PART = function (name, payload) {
      mergePart(name, payload);
    };
  }
