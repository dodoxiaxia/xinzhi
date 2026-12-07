  // ==== src/app/04-filters.js · Dates, full-text links, lane/range bars, URL sync, filtering, sidebar facets ====
  function hasAbstract(p) { return !!(p && (p.summary || p.hs || (p.abstractSections||[]).some(x=>x&&x.text) || p.ha || quicklookOf(p)?.abstract)); }
  // 摘要明显不完整（只有结论）：保守判定，只在下面两种情况成立，其余一律不提示。
  // 1) 有分段：所有分段的标题都是 Conclusion(s) / 结论，没有 Background、Methods、Results 等其他段。
  // 2) 无分段（单段无标题，或只有 summary）：全文不超过 600 字，且以 Conclusion(s): / In conclusion, 开头，
  //    或以 “These/Our findings|results support|suggest|indicate|show|demonstrate|highlight” 这类结论句型开头。
  function abstractMayBeIncomplete(p) {
    if (!p) return false;
    const concluding = t => {
      t = String(t || '').trim();
      return t.length > 0 && t.length <= 600 && (/^(conclusions?|in conclusion)\s*[:：.,]/i.test(t) || /^(these|our) (findings|results) (support|suggest|indicate|show|demonstrate|highlight)\b/i.test(t));
    };
    const secs = (p.abstractSections || []).filter(x => x && String(x.text || '').trim());
    if (secs.length) {
      if (secs.every(x => /^(conclusions?|结论)\s*[:：]?$/i.test(String(x.label || '').trim()))) return true;
      return secs.length === 1 && !String(secs[0].label || '').trim() && concluding(secs[0].text);
    }
    return concluding(p.summary);
  }
  function datePrecision(p) {
    if (p.datePrecision) return p.datePrecision;
    if (!p.date) return 'unknown';
    if (/^\d{4}-\d{2}$/.test(p.date)) return 'month';
    // Historic import flattened month-level issue dates to the first day. Never assert that day.
    if (p.date.slice(8,10)==='01' && /published-print|正式期号/.test(p.dateBasis||'')) return 'month';
    return 'day';
  }
  function dateLabel(p) { return !p.date ? '日期待核验' : datePrecision(p)==='month' ? p.date.slice(0,7)+' · 刊期' : p.date.slice(0,10); }
  // Cached: this runs inside per-paper filters, so building an Intl formatter each call froze the page on 10k+ rows
  const BJ_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
  let _bj = { t: 0, v: '' };
  function beijingToday() { const n = Date.now(); if (n - _bj.t > 30000) _bj = { t: n, v: BJ_FMT.format(new Date(n)) }; return _bj.v; }
  function listSort() { return state.sort === 'added-desc' && state.mode !== 'library' ? 'date-desc' : state.sort; }
  // firstAvailableAt is written once, when the full text first becomes downloadable. Otherwise the catalogue time is ingestedAt.
  // Static snapshot papers have neither unless the same DOI and title also come back from /api/library.
  function libraryAddedAt(p) {
    const rec = p && DOI_FULLTEXT.get(exactDoi(p.doi));
    if (!rec || (rec !== p && !sameDoiTitle(p.title, rec.title))) return '';
    return (rec.fulltextStatus === 'available' && rec.firstAvailableAt) || rec.ingestedAt || '';
  }
  function libraryAddedDay(p) { const t = libraryAddedAt(p); return t ? BJ_FMT.format(new Date(t)) : ''; }
  function safeSourceUrl(p) {
    const val=p.url || (p.doi?'https://doi.org/'+p.doi:'');
    try { const u=new URL(val); return ['https:','http:'].includes(u.protocol)?u.href:''; } catch(e){return '';}
  }
  function officialArticleUrl(p) {
    const doi = p && exactDoi(p.doi);
    if (doi) return 'https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/');
    return p && p.url ? safeSourceUrl({ url: p.url }) : '';
  }
  function pdfDownloadUrl(p) {
    if (p && typeof DOI_FULLTEXT !== 'undefined') {
      const doi = exactDoi(p.doi), record = DOI_FULLTEXT.get(doi);
      if (record) return sameDoiTitle(p.title, record.title) && record.fulltextStatus === 'available' ? '/api/fulltext?doi=' + encodeURIComponent(doi) : '';
    }
    return p && PDF_LIBRARY_IDS.has(String(p.id)) ? '/api/pdf?id=' + encodeURIComponent(p.id) : '';
  }
  // One status description per paper for the whole page. The card, the DOI search view and the empty state all
  // render it, so the same task never shows different words in two places (see docs/使用说明.md "全文状态").
  const FT_STEPS = ['排队下载', '核验中', '可阅读'];
  const FT_VERSION_LABEL = { accepted: '接收稿', proof: '校样', preprint: '预印本' };
  function ftMaintainerMode() { return typeof MAINTAINER !== 'undefined' && MAINTAINER === true; }
  function fulltextView(p) {
    const view = fulltextState(p);
    view.headline = (view.kind === 'ready' ? '' : '暂无 PDF：') + view.headline;
    view.eta = '下一步：' + (view.action === 'refresh' ? '稍后点「查看进度」；' : '') + view.eta;
    return view;
  }
  function fulltextState(p) {
    const doi = p && exactDoi(p.doi), job = doi ? DOI_JOBS.get(doi) : null, url = p ? pdfDownloadUrl(p) : '';
    if (url) {
      // A paper released by a maintainer after hand review: say so, so it is not mistaken for a fully machine-verified one.
      const manual = !!(doi && DOI_FULLTEXT.get(doi) && DOI_FULLTEXT.get(doi).fulltextVerification === 'manual_release');
      return manual
        ? { kind: 'ready', step: 2, manual: true, headline: '全文经人工放行，可以下载', short: '人工放行', eta: '首页题名与文件校验已通过；全文里没有 DOI，由维护者人工放行。点「下载 PDF」获取', action: 'download', url }
        : { kind: 'ready', step: 2, headline: '全文已核验，可以下载', short: '可下载', eta: '点「下载 PDF」获取已核验的全文', action: 'download', url };
    }
    if (!doi) return { kind: 'none', step: -1, short: '未申请', headline: '这篇没有 DOI，无法向站内申请全文', eta: '到官网原文查看', action: 'official' };
    const record = DOI_FULLTEXT.get(doi), received = job && job.sourceKind === 'reader_upload' ? '已收到你上传的 PDF' : job && job.sourceKind === 'open_access' ? '已取得开放获取的 PDF' : '已收到 PDF';
    if (job && doiJobActive(job)) {
      if (job.stage === 'verifying') {
        const fast = job.verificationMode === 'immediate';
        return { kind: 'verifying', step: 1, headline: received + '，正在核验', short: '核验中', action: 'refresh',
          eta: fast ? '核验通常几分钟内完成' : '即时核验没有赶上，正在等待下一轮核验，具体时间不固定，可能需要数小时' };
      }
      if (job.stage === 'queued' || job.state === 'queued') return { kind: 'queued', step: 0, headline: '已排入下载队列，等待下载端领取', short: '排队下载', eta: '预计数小时内，不保证即时', action: 'refresh', upload: true };
      return { kind: 'running', step: 0, headline: '下载端正在获取全文', short: '排队下载', eta: '通常几十分钟内；取得后自动进入核验', action: 'refresh', upload: true };
    }
    if ((job && job.state === 'review') || (!job && record && record.fulltextStatus === 'review'))
      return job ? { kind: 'review', step: 1, stopped: true, stopLabel: '未取得', short: '未取得 · 核验未通过', headline: '已收到 PDF，但核验没有通过，不能确认它是这篇文献的原文', eta: '可以直接上传正确的 PDF，核验通常几分钟内完成', action: 'upload' }
        : { kind: 'review', step: 1, stopped: true, stopLabel: '未取得', short: '未取得 · 来源核对中', headline: '这篇文献的全文来源还在核对中', eta: '暂时没有可下载的 PDF，可以先看官网原文', action: 'official' };
    if ((job && ['failed', 'manual_needed'].includes(job.state)) || (record && record.fulltextStatus === 'manual_needed'))
      return { kind: 'failed', step: 0, stopped: true, stopLabel: '未取得', short: '未取得', headline: '这次没能取得全文', eta: '可以重新提交；已有 PDF 也可以直接上传', action: 'retry', upload: true };
    return { kind: 'none', step: -1, short: '未申请', headline: '站内还没有这篇的全文', eta: '点「获取全文」提交，通常数小时内；也可以直接上传已有 PDF', action: job ? 'retry' : 'submit', upload: true };
  }
  // 卡片内口令下载：表单标记写在 fulltextStatusHtml 里（卡片、DOI 搜索视图共用）；阅读台在 index.html 里有同样结构的 #drawerPdfForm。
  const DL_BTN_LABEL = '下载';
  // 下载链接 ↔ 口令表单：卡片里表单紧跟在链接后面；全文状态块里在同一个 .ft-status 内；阅读台用固定 id。
  function dlFormFor(link) {
    if (!link) return null;
    if (link.id === 'drawerPdfLink') return document.getElementById('drawerPdfForm');
    const next = link.nextElementSibling;
    if (next && next.matches('form[data-ft-dl-form]')) return next;
    const box = link.closest('.ft-status');
    return box ? box.querySelector('form[data-ft-dl-form]') : null;
  }
  function dlLinkFor(form) {
    if (!form) return null;
    if (form.id === 'drawerPdfForm') return document.getElementById('drawerPdfLink');
    const prev = form.previousElementSibling;
    if (prev && prev.matches('a[data-ft-download]')) return prev;
    const box = form.closest('.ft-status');
    return box ? box.querySelector('a[data-ft-download]') : null;
  }
  // 收起并清空：口令不留在页面上。
  function resetDlForm(form) {
    if (!form) return;
    const input = form.querySelector('input[name="passphrase"]'), btn = form.querySelector('button[type="submit"]'), err = form.querySelector('.ft-error');
    if (input) { input.value = ''; input.disabled = false; }
    if (btn) { btn.disabled = false; btn.textContent = DL_BTN_LABEL; }
    if (err) err.textContent = '';
    form.classList.remove('is-busy');
    form.removeAttribute('aria-busy');
    delete form.dataset.busy;
    form.hidden = true;
  }
  function fulltextStatusHtml(p, full, drawer = false) {
    const conflict = fulltextConflict(p);
    if (conflict) return ftMaintainerMode() ? '<span class="fulltext-state fulltext-review" title="官方题名：' + esc(conflict.title) + '">维护者：题录对应待核实</span>' : '';
    const view = fulltextView(p), doi = p && exactDoi(p.doi);
    if (!view) return '';
    if (full && !drawer && view.action === 'download' && doi && exactDoi(state.search) === doi &&
        typeof requestLibraryMatch === 'function') {
      const label = hasRequestLibraryPdf(doi, p.title) ? '库里已有'
        : DOI_FULLTEXT.get(doi)?.fulltextStatus === 'available' && !requestLibraryMatch(doi, p.title)
        ? '已取得全文，待归类入库' : '';
      if (label) view.short = view.headline = label;
    }
    const job = doi && DOI_JOBS.get(doi), safeDoi = esc(doi || '');
    const versionName = view.action === 'download' && doi ? FT_VERSION_LABEL[DOI_FULLTEXT.get(doi) && DOI_FULLTEXT.get(doi).fulltextVersion] : '';
    const versionHtml = versionName ? '<span class="ft-version" title="这份 PDF 的出版版本">' + esc(versionName) + '</span>' : '';
    const upload = doi && view.upload ? '<a class="ft-link" href="/api/muse/reader-upload?doi=' + encodeURIComponent(doi) + '" target="_blank" rel="noopener">已有 PDF？直接上传</a>' : '';
    const officialUrl = officialArticleUrl(p);
    const official = officialUrl ? '<a class="ft-link" href="' + esc(officialUrl) + '" target="_blank" rel="noopener">官网原文 ↗</a>' : '';
    const mode = job && job.stage ? 'muse' : 'legacy';
    const primary = view.action === 'download' ? '<a href="' + esc(view.url) + '" target="_blank" rel="noopener" class="btn-sm btn-primary" data-ft-download title="输入全文口令即可下载">下载 PDF</a>'
      : view.action === 'refresh' ? (full ? '<button type="button" class="btn-sm btn-primary" data-ft-action="refresh" data-doi="' + safeDoi + '">查看进度</button>' : '<button type="button" class="btn-sm btn-primary" data-action="open-drawer" data-paper-id="' + esc(p.id) + '">查看进度</button>')
      : view.action === 'upload' ? '<a class="btn-sm btn-primary" href="/api/muse/reader-upload?doi=' + encodeURIComponent(doi) + '" target="_blank" rel="noopener">直接上传 PDF</a>'
      : view.action === 'official' ? (officialUrl ? '<a class="btn-sm btn-primary" href="' + esc(officialUrl) + '" target="_blank" rel="noopener">官网原文 ↗</a>' : '')
      : '<button type="button" class="btn-sm btn-primary" data-ft-action="open-form" data-doi="' + safeDoi + '">' + (view.action === 'retry' ? '重新获取全文' : '获取全文') + '</button>';
    // 已可下载：口令框默认隐藏；仅当服务端开关 pdfSignedLink 打开时，点「下载 PDF」才会原位展开（见 10-browse-events.js）。
    const form = view.action === 'download' ? '<form class="ft-form ft-dl-form" data-ft-dl-form hidden><label>全文口令 <input name="passphrase" type="password" maxlength="256" autocomplete="current-password" required></label><button type="submit" class="btn-sm btn-primary">下载</button><span class="ft-error" role="alert"></span></form>' : view.action === 'submit' || view.action === 'retry'
      ? '<form class="ft-form" data-ft-form data-doi="' + safeDoi + '" data-mode="' + (view.action === 'retry' ? mode + '-retry' : 'submit') + '" hidden><label>全文口令 <input name="passphrase" type="password" maxlength="256" autocomplete="current-password" required></label><button type="submit" class="btn-sm btn-primary">提交</button><span class="ft-error" role="alert"></span></form>' : '';
    const maint = ftMaintainerMode() && job ? '<small class="ft-maint">维护者：任务状态 ' + esc(job.state) + (job.stage ? ' / ' + esc(job.stage) : '') + (job.reason ? ' / ' + esc(job.reason) : '') + '</small>' : '';
    if (!full) {
      const badgeTitle = view.headline + (view.eta ? '。' + view.eta : '');
      const badgeAria = view.short + '：' + badgeTitle;
      if (view.action === 'download') return '<span class="ft-badge ft-badge-ready" role="status" title="' + esc(badgeTitle) + '" aria-label="' + esc(badgeAria) + '">' + esc(view.short) + '</span>' + primary + form + versionHtml;
      const compactBadge = view.kind === 'none' ? '' : '<span class="ft-badge ft-badge-' + view.kind + '" title="' + esc(badgeTitle) + '" aria-label="' + esc(badgeAria) + '">' + esc(view.short) + '</span>';
      const compactPrimary = view.kind === 'none' ? primary.replace(/^(<(?:button|a)\b)/, '$1 title="' + esc(badgeTitle) + '"') : primary;
      return '<span class="ft-status ft-compact ft-' + view.kind + '" role="status" data-ft-doi="' + safeDoi + '">' + compactBadge + '<span class="ft-summary">' + esc(badgeTitle) + '</span>' + compactPrimary + '</span>' + form;
    }
    const steps = FT_STEPS.map((label, i) => {
      const stop = view.stopped && i === view.step, done = !stop && (i < view.step || (i === view.step && view.kind === 'ready'));
      return '<li class="' + (stop ? 'stop' : done ? 'done' : i === view.step ? 'current' : '') + '"' + (i === view.step ? ' aria-current="step"' : '') + '>' + esc(stop ? view.stopLabel : label) + '</li>';
    }).join('');
    const fullBadge = view.kind === 'none' ? '' : '<span class="ft-badge ft-badge-' + view.kind + '">' + esc(view.short) + '</span>';
    if (drawer) {
      const secondary = (view.eta ? '<span class="ft-eta">' + esc(view.eta) + '</span>' : '')
        + ((view.action !== 'official' && official) || upload ? '<span class="ft-actions">' + (view.action === 'official' ? '' : official) + upload + '</span>' : '');
      return '<div class="ft-status ft-full ft-' + view.kind + '" data-ft-doi="' + safeDoi + '">'
        + '<div class="ft-head">' + fullBadge
        + '<p class="ft-line" role="status"><b title="' + esc(view.headline) + '">' + esc(view.headline) + '</b></p>'
        + '<span class="ft-head-action" data-drawer-ft-primary>' + (view.action === 'download' ? '' : primary) + '</span>' + (view.action === 'download' ? versionHtml : '') + '</div>'
        + (view.action === 'download' ? '<div class="ft-dl-slot" data-drawer-ft-form-slot></div>' : form)
        + (view.kind === 'ready' ? '' : '<ol class="ft-steps">' + steps + '</ol>')
        + (secondary ? '<div class="ft-sub">' + secondary + '</div>' : '')
        + maint + '</div>';
    }
    return '<div class="ft-status ft-full ft-' + view.kind + '" data-ft-doi="' + safeDoi + '">' + fullBadge + (view.kind === 'ready' ? '' : '<ol class="ft-steps">' + steps + '</ol>')
      + '<p class="ft-line" role="status"><b>' + esc(view.headline) + '</b>' + (view.eta ? '<span class="ft-eta">' + esc(view.eta) + '</span>' : '') + '</p>'
      + '<div class="ft-actions">' + primary + versionHtml + (view.action === 'official' ? '' : official) + upload + '</div>' + form + maint + '</div>';
  }
  function pdfDownloadLink(p) {
    // In the DOI search view the card carries the full status block instead, so it is never repeated.
    const doi = p && exactDoi(p.doi);
    if (doi && exactDoi(state.search) === doi) return '';
    return fulltextStatusHtml(p, false);
  }
  function doiStatusBlock(p) {
    const doi = p && exactDoi(p.doi);
    return doi && exactDoi(state.search) === doi ? fulltextStatusHtml(p, true) : '';
  }
  function inLane(p, lane) {
    if (lane === 'all') return true;
    if (lane === 'crossai') return paperCrossAI(p);
    const l = paperLane(p);
    return lane === 'core' ? (l === 'cardio' || l === 'aimed') : l === lane;
  }
  const usesLane = () => state.mode === 'candidates' || state.mode === 'library';

  const RANGES_BY_MODE = {
    candidates: [['7', '近 7 天'], ['14', '近 14 天'], ['30', '近 30 天'], ['90', '近 90 天'], ['365', '近 365 天']],
    library: [['all', '全部时间'], ['30', '近 30 天'], ['90', '近 90 天'], ['365', '近 365 天']]
  };
  function renderRangeBar() {
    const el = $('#rangeBar');
    if (!el) return;
    if (!usesLane() || exactDoi(state.search)) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    const ranges = RANGES_BY_MODE[state.mode] || RANGES_BY_MODE.library;
    el.innerHTML = '<span class="range-label">发表时间</span><select class="range-select" data-range-select aria-label="发表时间">' + ranges.map(([v, n]) => `<option value="${v}"${state.range === v ? ' selected' : ''}>${n}</option>`).join('') + '</select>';
  }
  const FT_FILTERS = [['', '全部'], ['ready', '可阅读'], ['verifying', '核验中'], ['queued', '排队下载'], ['failed', '未取得'], ['none', '未申请']];
  function fulltextFilterBucket(p) {
    const view = fulltextView(p);
    if (view && view.kind === 'ready') return 'ready';
    if (view && view.kind === 'verifying') return 'verifying';
    if (view && (view.kind === 'queued' || view.kind === 'running')) return 'queued';
    if (view && (view.kind === 'failed' || view.kind === 'review')) return 'failed';
    return 'none';
  }
  function fulltextFilterCounts() {
    const counts = { '': 0, ready: 0, verifying: 0, queued: 0, failed: 0, none: 0 };
    for (const p of getCurrentDataset()) {
      if (!matchesFilters(p, false, 'ft')) continue;
      counts['']++;
      counts[fulltextFilterBucket(p)]++;
    }
    return counts;
  }
  function renderFtBar() {
    const el = $('#ftBar');
    if (!el) return;
    if (state.mode !== 'library' || exactDoi(state.search)) { el.hidden = true; el.innerHTML = ''; return; }
    const counts = fulltextFilterCounts();
    const active = state.ftFilter || '';
    el.hidden = false;
    el.innerHTML = '<select class="range-select ft-select" data-ft-select aria-label="全文状态（各档篇数按当前领域、时间与搜索统计）">' + FT_FILTERS.map(([v, n]) =>
      `<option value="${v}" data-count="${counts[v]}"${active === v ? ' selected' : ''}>${v === '' ? '全部全文' : n}</option>`).join('') + '</select>';
  }
  function renderLaneBar() {
    const el = $('#laneBar');
    if (!el) return;
    if (exactDoi(state.search)) { el.hidden = true; el.innerHTML = ''; return; }
    if (state.mode === 'curated') {
      // 主题芯片整行已按站长要求去掉；日期条仍由 curatedDayBar 渲染。
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    if (!usesLane()) { el.hidden = true; el.innerHTML = ''; return; }
    // One pass: every paper that passes the non-lane conditions counts towards its own lanes.
    const counts = { core: 0, crossai: 0, cardio: 0, aimed: 0, general: 0, aitech: 0, all: 0 };
    for (const p of getCurrentDataset()) {
      if (!matchesFilters(p, true)) continue;
      const lane = paperLane(p);
      counts.all++; counts[lane]++;
      if (lane === 'cardio' || lane === 'aimed') counts.core++;
      if (paperCrossAI(p)) counts.crossai++;
    }
    el.hidden = false;
    el.innerHTML = '<span class="lane-label">领域</span>' + '<select class="lane-select" data-lane-select aria-label="领域">' + LANES.map(l => `<option value="${l.id}" data-count="${counts[l.id]}"${state.lane === l.id ? ' selected' : ''}>${esc(l.short || l.name)}</option>`).join('') + '</select>';
  }

  // 每日精选 opens on the newest day; earlier days are one tap away instead of a long scroll.
  function curatedDays() {
    const counts = new Map();
    getCuratedList().filter(p => matchesFilters(p, false)).forEach(p => { const d = publishedDate(p); counts.set(d, (counts.get(d) || 0) + 1); });
    return [...counts.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }
  // '' means every day. An explicit day wins; otherwise a search spans all days.
  function curatedDay(days = curatedDays()) {
    if (state.day === 'all') return '';
    if (state.day && days.some(([d]) => d === state.day)) return state.day;
    return state.search || !days.length ? '' : days[0][0];
  }
  function renderCuratedDayBar() {
    const el = $('#curatedDayBar'); if (!el) return;
    if (state.mode !== 'curated' || exactDoi(state.search)) { el.hidden = true; el.innerHTML = ''; return; }
    const days = curatedDays(), active = curatedDay(days), total = days.reduce((sum, [, n]) => sum + n, 0);
    const label = d => /^\d{4}-\d{2}-\d{2}$/.test(d) ? d.slice(5) : d;
    el.hidden = days.length < 2;
    el.innerHTML = '<span class="lane-label">日期</span>' + days.map(([d, n], i) => `<button type="button" class="lane-chip${d === active ? ' active' : ''}" data-day="${esc(i === 0 && !state.search ? '' : d)}" aria-pressed="${d === active}">${i === 0 ? '最新 · ' : ''}${esc(label(d))} <small>${n}</small></button>`).join('')
      + `<button type="button" class="lane-chip${active ? '' : ' active'}" data-day="all" aria-pressed="${!active}">全部 <small>${total}</small></button>`;
  }

  function publishedDate(p) {
    if (p.autoPick && !(p.draftData && (p.draftData.published || p.draftData.source_date))) return p.autoPick.d;
    return ((p.draftData && (p.draftData.published || p.draftData.source_date)) || '日期待核验').slice(0, 10);
  }

  function radarDefaultCount() {
    const d = new Date(beijingToday() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 13);
    const s0 = d.toISOString().slice(0, 10), t0 = beijingToday();
    return FEEDS.items.filter(p => !p.minor && datePrecision(p) === 'day' && p.date.slice(0, 10) >= s0 && p.date.slice(0, 10) <= t0).length;
  }
  function updateHeaderBadges() {
    const cb = $('#candCountBadge');
    if (cb) {
      if (DEFERRED && !partsReady('feeds', 'radar')) {
        cb.textContent = '加载中';
        cb.title = '加载中';
        cb.setAttribute('aria-label', '加载中');
      } else {
        cb.textContent = radarDefaultCount();
        cb.removeAttribute('title');
        cb.removeAttribute('aria-label');
      }
    }
    const cub = $('#curatedCountBadge');
    if (cub) {
      cub.textContent = getCuratedList().length;
      cub.removeAttribute('title');
      cub.removeAttribute('aria-label');
    }
    const lb = $('#libCountBadge');
    if (lb) {
      if (DEFERRED && !partsReady('library')) {
        lb.textContent = '加载中';
        lb.title = '加载中';
        lb.setAttribute('aria-label', '加载中');
      } else {
        lb.textContent = LIBRARY.papers.length;
        lb.title = '已收录题录总数，含更正 / 来信；列表按当前筛选计数';
        lb.setAttribute('aria-label', `已收录 ${LIBRARY.papers.length} 条题录，含更正 / 来信；列表按当前筛选计数`);
      }
    }
  }

  function contentDate(value) {
    if (!value) return '尚无记录';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '日期待核验' : d.toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false });
  }
  function olderThan(value, hours) {
    const time = Date.parse(value || '');
    return !Number.isFinite(time) || Date.now() - time > hours * 3600000;
  }
  const MODE_NOTES = {
    candidates: '自动聚合的期刊新文献，未经逐篇核对。<span class="mode-note-more">近 14 天来自 RSS 与 PubMed（多数带摘要）；更早的是 PubMed 题录（已关注的心血管与 AI 医学期刊），点题名打开阅读面板再取公开摘要。已核对导读与 AI 速览分别标记。</span><button type="button" class="mode-note-toggle" aria-expanded="false">数据来源</button>',
    library: '既往题录档案，按期刊与时间检索。<span class="mode-note-more">输入全文口令后可下载已收录的 PDF；未收录全文的条目可访问官网。没有摘要的条目，可尝试获取公开摘要。刊期按月份显示，日期未知的排在最后。</span><button type="button" class="mode-note-toggle" aria-expanded="false">说明</button>'
  };

  function renderModeNote() {
    const el = $('#modeNote');
    if (!el) return;
    const rail = $('#streamRail');
    if (rail) rail.hidden = state.mode !== 'curated';
    const laneBar = $('#laneBar'), laneSlot = $(state.mode === 'curated' ? '#curatedTopicsSlot' : '#streamLaneSlot');
    if (laneBar && laneSlot && laneBar.parentElement !== laneSlot) laneSlot.append(laneBar);
    el.innerHTML = '';
    el.hidden = true;
  }
  function syncToolRowVisibility() {
    renderModeNote();
    renderLaneBar();
    renderRangeBar();
    renderFtBar();
    const toggle = document.querySelector('#filterToggleBtn');
    if (toggle) toggle.hidden = true;
    if (typeof renderQuickFilters === 'function') renderQuickFilters();
  }

  // URL <-> state sync so filtered views are shareable / survive refresh
  function validHistoryPage(page) {
    return Number.isSafeInteger(page) && page > 0 ? page : 1;
  }

  function historyStateWithPage(extra = {}, source = history.state) {
    const existing = source && typeof source === 'object' ? source : {};
    const next = Object.assign({}, existing, extra);
    if (validHistoryPage(state.page) > 1 || Object.prototype.hasOwnProperty.call(existing, 'page')) {
      next.page = validHistoryPage(state.page);
    }
    return next;
  }

  function syncUrl() {
    if (typeof syncSearchPanel === 'function') syncSearchPanel();
    try {
      const u = new URL(window.location.href);
      const set = (k, v, def) => { if (v && v !== def) u.searchParams.set(k, v); else u.searchParams.delete(k); };
      set('mode', state.mode, 'curated');
      set('q', state.search, '');
      set('tier', state.clinicalTier, '');
      set('pub', state.publisher, '');
      const js = selectedJournals();
      const encodeJournalMember = s => String(s).replace(/%/g, '%25').replace(/,/g, '%2C');
      set('journal', js.length === 1 ? js[0] : '', '');
      set('journals', js.length > 1 ? js.map(encodeJournalMember).join(',') : '', '');
      set('jtier', state.journalTier || '', '');
      const overlappingLegacy = ['flagship', 'ai', 'other'].includes(state.journalTier);
      if (state.journalTier && !state.journalTierLegacy && overlappingLegacy) u.searchParams.set('jvis', '1');
      else u.searchParams.delete('jvis');
      set('nocase', state.excludeCaseReports ? '1' : '', '');
      set('design', state.studyDesign, '');
      const topicTags = typeof selectedTags === 'function' ? selectedTags() : (state.tag && state.tag !== 'uncategorized' ? [state.tag] : []);
      const topicUncat = typeof isTopicUnclassified === 'function' ? isTopicUnclassified() : (state.tag === 'uncategorized' || !!state.topicUnclassified);
      if (topicUncat) {
        set('tag', '', '');
        set('tags', 'uncategorized', '');
      } else if (topicTags.length > 1) {
        set('tag', '', '');
        set('tags', topicTags.join(','), '');
      } else {
        set('tag', topicTags[0] || '', '');
        set('tags', '', '');
      }
      set('tagmode', !topicUncat && state.tagMode === 'all' ? 'all' : '', '');
      set('lane', usesLane() ? state.lane : '', 'core');
      set('sort', state.sort === 'added-desc' && state.mode !== 'library' ? '' : state.sort, 'date-desc');
      set('range', state.range, defaultRange(state.mode));
      set('minor', state.minor ? '1' : '', '');
      set('reading', usesLane()?state.reading:'', '');
      set('favorites', state.favoritesOnly ? '1' : '', '');
      set('wcat', state.mode === 'weekly' ? state.weeklyCat : '', '');
      set('day', state.mode === 'curated' ? state.day : '', '');
      set('pane', state.mode === 'weekly' ? state.weeklyPane : '', 'board');
      set('sf', state.mode === 'sources' ? state.sourceFilter : '', '');
      set('read', state.mode === 'weekly' ? activeDeepReadingId : '', '');
      set('ft', state.mode === 'library' ? state.ftFilter : '', '');
      u.searchParams.delete('maintainer');
      const filteredView = state.search || state.clinicalTier || state.publisher || selectedJournals().length || state.studyDesign || topicTags.length || topicUncat
        || state.ftFilter || state.range !== defaultRange(state.mode) || state.favoritesOnly || state.excludeCaseReports || (usesLane() && (state.lane !== 'core' || state.minor || state.reading));
      if (viewInUrl || filteredView) u.searchParams.set('view', state.viewMode);
      else u.searchParams.delete('view');
      const existing = history.state && typeof history.state === 'object' ? history.state : null;
      const page = Number.isSafeInteger(state.page) && state.page > 0 ? state.page : 1;
      const pageStateNeeded = page > 1 || (existing && Object.prototype.hasOwnProperty.call(existing, 'page'));
      let histState = existing ? Object.assign({}, existing) : null;
      if (histState || state.journalTier || pageStateNeeded) {
        histState = Object.assign({}, histState || {});
        if (existing || state.journalTier) histState.journalTierLegacy = !!state.journalTierLegacy;
        if (pageStateNeeded) histState.page = page;
      }
      history.replaceState(histState, '', u.pathname + (u.search || '') + u.hash);
    } catch (e) { /* file:// or sandboxed */ }
  }

  // Phones: the Back button closes the open panel instead of leaving the site.
  // Opening a panel pushes one history entry; closing it by button or Esc walks back over it.
  const OVERLAY_PUSHED = new Set();
  function pushOverlay(name) {
    try {
      if (OVERLAY_PUSHED.has(name) && history.state && history.state.overlay === name) return;
      const current = history.state && typeof history.state === 'object' ? history.state : {};
      const scrollY = current.overlay && Number.isSafeInteger(current.scrollY) && current.scrollY >= 0
        ? current.scrollY : Math.round(window.scrollY);
      window.invalidateHistoryScrollRestore?.();
      history.replaceState(historyStateWithPage({ scrollY }, current), '', location.href);
      const overlayState = historyStateWithPage({ overlay: name, scrollY }, current);
      history.pushState(overlayState, '', location.href);
      OVERLAY_PUSHED.add(name);
    } catch (e) { /* file:// or sandboxed */ }
  }
  function popOverlay(name) {
    try {
      if (OVERLAY_PUSHED.has(name) && history.state && history.state.overlay === name) { history.back(); return true; }
    } catch (e) { /* file:// or sandboxed */ }
    return false;
  }

  // Get current dataset based on mode
  function getCurrentDataset() {
    if (state.mode === 'curated') {
      return getCuratedList();
    }
    if (state.mode === 'library') {
      return LIBRARY.papers;
    }
    // Default: candidates
    return FEEDS.items;
  }

  // A journal and its publisher share one source facet. Expanding the tree
  // is presentation state and must never change the selected papers.
  const expandedPublishers = new Set();
  function publisherForJournal(journal) {
    if (!journal) return '';
    const paper = getCurrentDataset().find(p => p.cleanJournal === journal || p.journal === journal);
    return paper ? paper.publisher || '其他学术刊物' : '';
  }
  // 快捷条选刊不再自动带上出版方。
  if (state.publisher) expandedPublishers.add(state.publisher);

  function sidebarSelections() {
    const journals = selectedJournals();
    const tags = typeof selectedTags === 'function' ? selectedTags() : (state.tag && state.tag !== 'uncategorized' ? [state.tag] : []);
    const untagged = typeof isTopicUnclassified === 'function' ? isTopicUnclassified() : (state.tag === 'uncategorized' || !!state.topicUnclassified);
    return [
      { group: 'tier', value: state.clinicalTier, label: '信源分组' },
      ...journals.map(j => ({ group: 'journal', value: j, label: '期刊' })),
      ...(journals.length ? [] : [{ group: 'pub', value: state.publisher, label: '出版方' }]),
      { group: 'design', value: state.studyDesign, label: '研究设计' },
      ...(untagged
        ? [{ group: 'tag', value: 'uncategorized', displayValue: '未分类', label: '文章主题' }]
        : tags.map(t => ({ group: 'tag', value: t, label: state.tagMode === 'all' ? '文章主题（同时包含）' : '文章主题（任一）' })))
    ].filter(selection => selection.value);
  }
  function clearSidebarFilters() {
    state.clinicalTier = state.publisher = state.journal = state.studyDesign = state.tag = '';
    state.tags = [];
    state.topicUnclassified = false;
    state.tagMode = 'any';
    state.journals = [];
    state.journalTier = '';
    state.journalTierLegacy = false;
    state.excludeCaseReports = false;
    state.page = 1;
  }
  function selectSidebarFilter(group, value, only = false) {
    if (!['tier', 'pub', 'journal', 'design', 'tag'].includes(group) || typeof value !== 'string') return false;
    if (only) clearSidebarFilters();
    if (group === 'tier') state.clinicalTier = value;
    if (group === 'pub') {
      const clear = !only && value && state.publisher === value && !selectedJournals().length;
      state.publisher = clear ? '' : value;
      state.journal = '';
      state.journals = [];
    }
    if (group === 'journal') {
      const list = selectedJournals();
      if (!value) {
        state.journals = [];
        state.journal = '';
      } else {
        const clear = !only && list.includes(value);
        state.journals = clear ? list.filter(j => j !== value) : (only ? [value] : list.concat(value).filter((j, i, a) => a.indexOf(j) === i));
        state.journal = state.journals[0] || '';
        if (state.journals.length) state.publisher = '';
      }
    }
    if (group === 'design') {
      state.studyDesign = value;
      if (state.studyDesign === '病例报告') state.excludeCaseReports = false;
    }
    if (group === 'tag') {
      if (!value || value === 'uncategorized') state.tagMode = 'any';
      if (!value) {
        state.tag = '';
        state.tags = [];
        state.topicUnclassified = false;
      } else if (value === 'uncategorized') {
        const wasUncat = typeof isTopicUnclassified === 'function' ? isTopicUnclassified() : (state.tag === 'uncategorized' || !!state.topicUnclassified);
        if (!only && wasUncat) {
          state.topicUnclassified = false;
          state.tag = '';
          state.tags = [];
        } else {
          state.topicUnclassified = true;
          state.tags = [];
          state.tag = '';
        }
      } else {
        state.topicUnclassified = false;
        const cur = typeof selectedTags === 'function' ? selectedTags() : (state.tag && state.tag !== 'uncategorized' ? [state.tag] : []);
        const next = only ? [value] : typeof topicToggle === 'function' ? topicToggle(cur, value)
          : (cur.includes(value) ? cur.filter(t => t !== value) : cur.concat(value));
        state.tags = next;
        state.tag = next.length === 1 ? next[0] : '';
      }
    }
    if (state.publisher) expandedPublishers.add(state.publisher);
    state.page = 1;
    return true;
  }
  function browseOnlyButton(group, value, label) {
    const facet = group === 'journal' ? 'pub' : group;
    const other = sidebarSelections().some(selection => (selection.group === 'journal' ? 'pub' : selection.group) !== facet);
    if (!value || !other) return '';
    return `<button type="button" class="browse-only-btn" data-browse-only="${group}" data-browse-value="${esc(value)}" aria-label="只看${esc(label)}" title="清除其他左侧筛选；保留领域、时间、搜索和可读内容条件">只看</button>`;
  }
  function refreshFilterResults(control, group, value) {
    const focused = control && document.activeElement === control;
    const inSidebar = control && control.closest('#appSidebar');
    renderSidebarFilters();
    renderStream();
    if (!focused || control.isConnected) return;
    const attribute = { tier: 'tier', pub: 'publisher', journal: 'journal', design: 'design', tag: 'tag' }[group];
    const replacement = inSidebar && attribute && Array.from(document.querySelectorAll(`#appSidebar [data-filter-${attribute}]`))
      .find(button => button.getAttribute(`data-filter-${attribute}`) === value);
    (replacement || $('#activeFiltersBar'))?.focus({ preventScroll: true });
  }
  function changeSidebarFilter(group, value, only, control) {
    if (selectSidebarFilter(group, value, only)) refreshFilterResults(control, group, value);
  }

  // Filter & Sort
  function paperSearchText(p) {
    const d = paperDerived(p);
    if (d.text === null) d.text = foldSearch([
      p.title, p.draftData?.title_zh, p.titleZh, p.cleanJournal, p.journal, p.publisher, p.doi, p.pmid, p.id,
      p.summary, ...(p.abstractSections || []).map(x => x.text), quicklookOf(p)?.title_zh,
      p.draftData?.summary, ...(p.authors || []), ...(p.tags || []),
      p.quantitativeMetrics?.trialId, p.quantitativeMetrics?.sampleSize
    ].filter(Boolean).join(' '));
    return d.text;
  }
  function matchesQuery(p) {
    const q = foldSearch(state.search.trim());
    if (!q) return true;
    // List, lane counts and sidebar counts all ask again for the same keyword.
    const d = paperDerived(p);
    if (d.query !== q) { d.query = q; d.hit = queryMatches(paperSearchText(p), q); }
    return d.hit;
  }
  function specialSearchStatus(scope, matched, total, noun) {
    if (!state.search) return '';
    return `<div class="special-search-status"><span class="search-scope" role="status">检索范围：${esc(scope)} · 匹配 ${matched}/${total} ${noun}；切换栏目保留关键词</span><span>搜索：${esc(state.search)}</span><button class="btn-sm" data-clear="search" aria-label="清除检索关键词">清除关键词</button></div>`;
  }
  function favoriteJournalKey(name) {
    const raw = String(name || '').trim();
    if (!raw) return '';
    const api = typeof window !== 'undefined' ? window.XINZHI_JOURNAL_TIERS : null;
    if (api && typeof api.normalizeJournalName === 'function') {
      const canon = typeof api.canonName === 'function' ? api.canonName(raw) : raw;
      return api.normalizeJournalName(canon);
    }
    return raw.normalize('NFKC').replace(/[:.\-–—]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }
  function isFavoriteJournal(name) {
    const key = favoriteJournalKey(name);
    if (!key) return false;
    return (state.favoriteJournals || []).some(j => favoriteJournalKey(j) === key);
  }
  // All conditions must hold; the cheap ones run first and the keyword search last.
  function matchesFilters(p, skipLane, skip) {
    const lane = usesLane();
    if (lane) {
      if (!state.minor && p.minor) return false;
      if (state.range !== 'all' && (datePrecision(p)!=='day' || p.date.slice(0,10)<rangeStart() || p.date.slice(0,10)>beijingToday())) return false;
      if (!skipLane && !inLane(p, state.lane)) return false;
      if (state.reading==='guide' && !p.hasDraft) return false;
    }
    if (state.favoritesOnly) {
      const favMatched = typeof isFavoriteJournal === 'function'
        ? isFavoriteJournal(p.cleanJournal || p.journal || '')
        : (state.favoriteJournals || []).some(j => String(j || '').trim().toLowerCase() === String(p.cleanJournal || p.journal || '').trim().toLowerCase());
      if (!favMatched) return false;
    }
    if (state.excludeCaseReports && isCaseReport(p)) return false;
    if (!matchesSidebarFilters(p, skip)) return false;
    if (lane && state.reading==='abstract' && !hasAbstract(p)) return false;
    if (lane && state.reading==='quicklook' && (!quicklookOf(p) || p.hasDraft)) return false;
    if (state.mode === 'library' && skip !== 'ft' && state.ftFilter && fulltextFilterBucket(p) !== state.ftFilter) return false;
    return matchesQuery(p);
  }
  // Bit set of the sidebar groups a paper fails, so facet counts need one pass, not one per group.
  const FACET_BITS = { tier: 1, pub: 2, design: 4, tag: 8 };
  function sidebarMisses(p, skip) {
    const mask = ~(FACET_BITS[skip] || 0);
    let miss = 0;
    if ((mask & 1) && state.clinicalTier && (p.clinicalTier || '综合医学与其他') !== state.clinicalTier) miss |= 1;
    if (mask & 2) {
      if (typeof paperMatchesJournalFilter === 'function') {
        if (!paperMatchesJournalFilter(p)) miss |= 2;
      } else {
        const js = selectedJournals();
        if (js.length) {
          if (!js.includes(p.cleanJournal) && !js.includes(p.journal)) miss |= 2;
        } else if (state.journalTier) {
          miss |= 2;
        }
      }
      if (!selectedJournals().length && !state.journalTier && state.publisher && (p.publisher || '其他学术刊物') !== state.publisher) miss |= 2;
    }
    if ((mask & 4) && state.studyDesign && p.studyDesign !== state.studyDesign) miss |= 4;
    if (mask & 8) {
      const tags = typeof selectedTags === 'function' ? selectedTags() : (state.tag && state.tag !== 'uncategorized' ? [state.tag] : []);
      const untagged = typeof isTopicUnclassified === 'function' ? isTopicUnclassified() : (state.tag === 'uncategorized' || !!state.topicUnclassified);
      if (untagged || tags.length) {
        if (typeof paperMatchesTopics === 'function') {
          if (!paperMatchesTopics(p, untagged ? ['uncategorized'] : tags, state.tagMode)) miss |= 8;
        } else {
          // Legacy standalone VM tests load the sidebar helpers without the topic module.
          const pTags = paperTopicTags(p);
          if (untagged ? pTags.length > 0 : !tags.some(t => pTags.includes(t))) miss |= 8;
        }
      }
    }
    return miss;
  }
  function matchesSidebarFilters(p, skip) {
    if (skip === 'sidebar') return true;
    return sidebarMisses(p, skip) === 0;
  }

  let _maxDateCache = null;
  function maxDate() {
    if (_maxDateCache && _maxDateCache.ds === getCurrentDataset()) return _maxDateCache.v;
    const ds = getCurrentDataset();
    let v = '';
    ds.forEach(p => { if ((p.date || '') > v && p.date <= '9999') v = p.date; });
    _maxDateCache = { ds, v };
    return v;
  }
  const _rs = { key: '', v: '' };
  function rangeStart() {
    if (state.range === 'all') return '';
    const key = state.range + '|' + beijingToday();
    if (_rs.key === key) return _rs.v;
    const d = new Date(beijingToday() + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - parseInt(state.range, 10) + 1);
    _rs.key = key; _rs.v = d.toISOString().slice(0, 10);
    return _rs.v;
  }
  // Within the same day, papers that come with something to read (guide > AI quick-look > abstract) go first
  function richRank(p) {
    return (p.hasDraft ? 8 : 0) + (quicklookOf(p) ? 4 : 0)
      + (p.media ? 2 + Math.min(4, p.media.reduce((s, m) => s + (m.w || 1), 0)) : 0)
      + (paperLane(p) === 'cardio' || paperCrossAI(p) ? 3 : 0) + ((p.summary || p.hs) ? 2 : 0) + (((p.abstractSections && p.abstractSections.length) || p.ha) ? 1 : 0);
  }
  function getFilteredArticles() {
    const doi = exactDoi(state.search);
    if (doi) return exactDoiPapers(doi);
    const list = getCurrentDataset();
    const curated = state.mode === 'curated';
    let arr = list.filter(p => matchesFilters(p, false));
    if (curated) { const day = curatedDay(); if (day) arr = arr.filter(p => publishedDate(p) === day); }
    const jn = p => p.cleanJournal || p.journal || '';
    // The comparator runs O(n log n) times; rank each paper once.
    const ranks = new Map();
    const rank = p => { let r = ranks.get(p); if (r === undefined) ranks.set(p, r = richRank(p)); return r; };
    const sort = state.sort === 'added-desc' && state.mode !== 'library' ? 'date-desc' : state.sort;
    const addedIndex = sort === 'added-desc' && typeof ADDED_LIBRARY !== 'undefined' ? ADDED_LIBRARY : null;
    if (addedIndex && addedIndex.rank) arr = arr.filter(p => addedIndex.rank.has(exactDoi(p.doi)) || (addedIndex.state === 'complete' && !addedIndex.more && !libraryAddedAt(p)));
    let jLatest = null;
    if (!curated && sort === 'journal-date') {
      jLatest = new Map();
      arr.forEach(p => { const j = jn(p); if ((p.date || '') > (jLatest.get(j) || '')) jLatest.set(j, p.date || ''); });
    }
    const added = sort === 'added-desc' ? new Map(arr.map(p => [p, Date.parse(libraryAddedAt(p)) || 0])) : null;
    return arr.sort((a, b) => {
      if (curated) {
        const c = publishedDate(b).localeCompare(publishedDate(a));
        if (c) return c;
      }
      if (added) {
        if (addedIndex && addedIndex.rank && addedIndex.rank.size) {
          const ia = addedIndex.rank.has(exactDoi(a.doi)) ? addedIndex.rank.get(exactDoi(a.doi)) : 1e9;
          const ib = addedIndex.rank.has(exactDoi(b.doi)) ? addedIndex.rank.get(exactDoi(b.doi)) : 1e9;
          if (ia !== ib) return ia - ib;
        }
        const d = added.get(b) - added.get(a);
        if (d) return d;
      }
      if (sort === 'smart') {
        const d = rank(b) - rank(a);
        if (d) return d;
      }
      if (jLatest) {
        const ja = jn(a), jb = jn(b);
        if (ja !== jb) return (jLatest.get(jb) || '').localeCompare(jLatest.get(ja) || '') || ja.localeCompare(jb);
      }
      const da = (a.date || '').slice(0, 10), db = (b.date || '').slice(0, 10);
      if (!da || !db) return da ? -1 : db ? 1 : 0;
      if (sort === 'date-asc') return da.localeCompare(db) || rank(b) - rank(a);
      return db.localeCompare(da) || rank(b) - rank(a);
    });
  }

  // Render Sidebar Filters with dynamic counts
  function renderSidebarFilters() {
    if (DEFERRED && !partsReady(...neededParts())) {
      ['#tierFilterList', '#publisherAccordion', '#designFilterList', '#tagsCloud'].forEach(sel => {
        const el = $(sel);
        if (el) el.innerHTML = '';
      });
      return;
    }
    const all = getCurrentDataset();
    const base = all.filter(p => matchesFilters(p, false, 'sidebar'));
    // One pass: a paper belongs to a group's facet when it fails no other group.
    const facets = { tier: [], pub: [], design: [], tag: [] };
    for (const p of base) {
      const miss = sidebarMisses(p);
      if (!(miss & ~FACET_BITS.tier)) facets.tier.push(p);
      if (!(miss & ~FACET_BITS.pub)) facets.pub.push(p);
      if (!(miss & ~FACET_BITS.design)) facets.design.push(p);
      if (!(miss & ~FACET_BITS.tag)) facets.tag.push(p);
    }
    const facet = skip => facets[skip];
    const dataset = facet('tier');

    // 1. Clinical Tier Counts
    const tierCounts = {};
    const tiers = [
      { id: '', name: '全部专科', dotClass: 'dot-all' },
      { id: '心血管旗舰顶刊', name: '心血管旗舰顶刊', dotClass: 'dot-flagship' },
      { id: '心律失常与电生理', name: '心律失常与电生理', dotClass: 'dot-ep' },
      { id: '心衰与重症心肌', name: '心衰与重症心肌', dotClass: 'dot-hf' },
      { id: '冠脉介入与结构', name: '冠脉介入与结构', dotClass: 'dot-cad' },
      { id: '心血管影像与表型', name: '心血管影像与表型', dotClass: 'dot-imaging' },
      { id: '脑血管与高血压', name: '脑血管与高血压', dotClass: 'dot-neuro' },
      { id: 'AI医疗与数字医学', name: 'AI医疗与数字医学', dotClass: 'dot-aimed' },
      { id: '顶级综合与科学', name: '顶级综合与科学', dotClass: 'dot-general' },
      { id: '前沿大模型与科技', name: '前沿大模型与科技', dotClass: 'dot-tech' },
      { id: '定向专病与团队', name: '定向专病与团队', dotClass: 'dot-team' },
      { id: '综合医学与其他', name: '综合医学与其他', dotClass: 'dot-general' }
    ];

    dataset.forEach(p => {
      const t = p.clinicalTier || '综合医学与其他';
      tierCounts[t] = (tierCounts[t] || 0) + 1;
    });

    const tierListEl = $('#tierFilterList');
    if (tierListEl) {
      const availableTiers = new Set(base.map(p => p.clinicalTier || '综合医学与其他'));
      tierListEl.innerHTML = tiers.filter(t => t.id === '' || availableTiers.has(t.id) || state.clinicalTier === t.id).map(t => {
        const isAll = t.id === '';
        const count = isAll ? dataset.length : (tierCounts[t.id] || 0);
        const isActive = isAll ? !state.clinicalTier : state.clinicalTier === t.id;

        return `<button type="button" class="panel-opt${isActive ? ' active' : ''}" data-filter-tier="${esc(t.id)}" aria-pressed="${isActive}">${esc(isAll ? '全部信源' : t.name)}</button>`;
      }).join('');
    }

    // 2. Publisher & Journals Tree (Sorted by prestigious academic hierarchy)
    const PUBLISHER_ORDER = [
      'MMS (NEJM)',
      'The Lancet Group',
      'JAMA Network',
      'AHA (Circulation)',
      'Elsevier / ACC / HRS',
      'Oxford (OUP / ESC)',
      'BMJ Group',
      'Nature Portfolio',
      'Wiley',
      'AAAS (Science)',
      'NAS (PNAS)',
      'PubMed 专题追踪',
      'AI 与科技前沿',
      '其他学术刊物'
    ];

    const pubMap = new Map();
    // Keep zero-count options available so "只看" can leave a combination.
    base.forEach(p => {
      const pub = p.publisher || '其他学术刊物';
      const j = p.cleanJournal || p.journal || '其他';
      if (!pubMap.has(pub)) pubMap.set(pub, new Map());
      pubMap.get(pub).set(j, 0);
    });
    if (state.publisher && !pubMap.has(state.publisher)) pubMap.set(state.publisher, new Map());
    if (state.journal) {
      const pub = state.publisher || '其他学术刊物';
      if (!pubMap.has(pub)) pubMap.set(pub, new Map());
      if (!pubMap.get(pub).has(state.journal)) pubMap.get(pub).set(state.journal, 0);
    }
    facet('pub').forEach(p => {
      const jMap = pubMap.get(p.publisher || '其他学术刊物');
      const j = p.cleanJournal || p.journal || '其他';
      jMap.set(j, (jMap.get(j) || 0) + 1);
    });

    const pubAccEl = $('#publisherAccordion');
    if (pubAccEl) {
      // Sort publishers strictly by PUBLISHER_ORDER
      const sortedPubEntries = Array.from(pubMap.entries()).sort((a, b) => {
        let idxA = PUBLISHER_ORDER.indexOf(a[0]);
        let idxB = PUBLISHER_ORDER.indexOf(b[0]);
        if (idxA === -1) idxA = 999;
        if (idxB === -1) idxB = 999;
        return idxA - idxB || a[0].localeCompare(b[0]);
      });

      let accHtml = '', pubIndex = 0;
      for (const [pubName, journals] of sortedPubEntries) {
        const contentId = 'publisher-journals-' + pubIndex++;
        const pubTotal = Array.from(journals.values()).reduce((a, b) => a + b, 0);
        const isPubActive = state.publisher === pubName;
        const isOpen = expandedPublishers.has(pubName);

        // Sort journals inside publisher by volume descending, then name
        const sortedJournals = Array.from(journals.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

        let jHtml = '';
        for (const [jName, jCount] of sortedJournals) {
          const isJActive = state.journal === jName;
          const starred = typeof isFavoriteJournal === 'function' ? isFavoriteJournal(jName) : !!state.favoriteJournals?.includes(jName);
          jHtml += `<button type="button" class="panel-opt accordion-journal-btn${isJActive ? ' active' : ''}${jCount ? '' : ' is-empty'}" data-filter-journal="${esc(jName)}" aria-pressed="${isJActive}">${starred ? '★ ' : ''}<span class="journal-filter-label">${esc(jName)}</span></button>`;
        }

        accHtml += `<div class="accordion-group ${isOpen ? 'open' : ''}">
            <div class="accordion-heading panel-opt${isPubActive && !state.journal ? ' active' : ''}${pubTotal ? '' : ' is-empty'}">
              <button type="button" class="accordion-header ${isPubActive && !state.journal ? 'active' : ''}" data-filter-publisher="${esc(pubName)}" aria-pressed="${isPubActive && !state.journal}">${esc(pubName)}</button>
              <button type="button" class="accordion-expand-btn" data-pub-expand="${esc(pubName)}" aria-expanded="${isOpen}" aria-controls="${contentId}" aria-label="展开或收起${esc(pubName)}旗下期刊"><span class="accordion-arrow" aria-hidden="true">▸</span></button>
            </div>
            <div class="accordion-content panel-options" id="${contentId}">${jHtml}</div>
          </div>`;
      }
      pubAccEl.innerHTML = accHtml || '<p class="text-muted" style="padding:10px; font-size:12px;">暂无匹配期刊</p>';
    }

    // 3. Study Design Counts
    const designCounts = {};
    facet('design').forEach(p => {
      const d = p.studyDesign || '研究类型待核验';
      designCounts[d] = (designCounts[d] || 0) + 1;
    });

    const designs = [
      { name: '全部设计', key: '' },
      { name: 'RCT 随机对照', key: 'RCT' },
      { name: 'RCT 二次分析', key: 'RCT 二次分析' },
      { name: '二次分析（母研究待核验）', key: '二次分析' },
      { name: '已撤稿', key: '已撤稿' },
      { name: '存在关注声明', key: '存在关注声明' },
      { name: '撤稿声明', key: '撤稿声明' },
      { name: '关注声明', key: '关注声明' },
      { name: '更正声明', key: '更正声明' },
      { name: '队列研究', key: '队列研究' },
      { name: 'Meta/系统综述', key: 'Meta/综述' },
      { name: '方法/模型验证', key: '方法/模型验证' },
      { name: '指南共识', key: '指南共识' },
      { name: '述评观点', key: '述评观点' },
      { name: '叙述综述', key: '叙述综述' },
      { name: '研究方案', key: '研究方案' },
      { name: '横断面研究', key: '横断面研究' },
      { name: '病例报告', key: '病例报告' },
      { name: '研究类型待核验', key: '研究类型待核验' }
    ];

    const designListEl = $('#designFilterList');
    if (designListEl) {
      designListEl.innerHTML = designs.map(d => {
        const isAll = d.key === '';
        const count = isAll ? facet('design').length : (designCounts[d.key] || 0);
        const isActive = isAll ? !state.studyDesign : state.studyDesign === d.key;

        return `<button type="button" class="panel-opt${isActive ? ' active' : ''}${isAll || designCounts[d.key] ? '' : ' is-empty'}" data-filter-design="${esc(d.key)}" aria-pressed="${isActive}">${esc(isAll ? '全部设计' : d.name)}</button>`;
      }).join('');
    }

    // 4. Tags Cloud
    const tagsCloudEl = $('#tagsCloud');
    if (tagsCloudEl && typeof topicOptionCounts === 'function') {
      const activeTags = selectedTags();
      const keys = [...new Set([...base.flatMap(paperTopicTags), ...activeTags])];
      const { tags } = topicOptionCounts(facet('tag'), keys, activeTags, state.tagMode, isTopicUnclassified());
      const sortedTags = [...tags].sort((a, b) => b[1] - a[1]);
      tagsCloudEl.innerHTML = sortedTags.map(([tag, count]) => {
        const isActive = activeTags.includes(tag);
        return `<button type="button" class="panel-opt tag-chip${isActive ? ' active' : ''}${count ? '' : ' is-empty'}" data-filter-tag="${esc(tag)}" aria-pressed="${isActive}">${esc(tag)} <small>${count}</small></button>`;
      }).join('') || '<span class="text-muted" style="font-size:12px;">暂无标签</span>';
    }
  }

  // Render Active Filter Chips
  let streamTotal = 0;
  function renderActiveFilterChips(totalCount) {
    const container = $('#activeFiltersBar');
    if (!container) return;

    let chips = '';
    streamTotal = totalCount;
    if (typeof renderStreamTotal === 'function') renderStreamTotal();
    if (state.search) {
      const scope = { curated: '每日精选', candidates: '文献雷达', library: '文献库' }[state.mode] || '当前栏目';
      chips += `<span class="filter-badge-active search-scope" role="status">检索范围：${scope} · 当前筛选；切换栏目保留关键词</span>`;
      const expansion = queryMatches('', foldSearch(state.search.trim()), true);
      if (expansion.length) {
        const terms = expansion.map(([term, alternatives]) => `${term} → ${alternatives.join(' / ')}`).join('；');
        chips += `<span class="filter-badge-active" role="status" data-search-expansion>已按 ${esc(terms)} 检索</span>`;
      }
    }
    container.innerHTML = chips;
    if (typeof renderQfSummary === 'function') renderQfSummary();
  }
  // 共 N 篇 sits at the head of the list, with sort, view and the AI digest link beside it.
  function renderStreamTotal() {
    const total = $('#listTotal');
    const qlWaiting = !streamTotal && typeof qlShardsPending === 'function' && qlShardsPending();
    if (total) total.textContent = qlWaiting ? '速览载入中' : `共 ${streamTotal} 篇`;
    const apply = $('#panelApplyBtn');
    if (apply) {
      apply.textContent = streamTotal ? `查看 ${streamTotal} 篇` : (qlWaiting ? '速览载入中' : '无结果，清除条件');
      apply.dataset.empty = streamTotal || qlWaiting ? '' : '1';
    }
  }
  // Search opens above the filter row; it stays open while there is a keyword.
  function syncSearchPanel(forceOpen) {
    const panel = $('#searchPanel'), btn = $('#searchToggleBtn'), input = $('#globalSearch');
    if (!panel || !btn) return;
    const open = !!forceOpen || !!(input && input.value) || !!state.search || (!panel.hidden && document.activeElement === input);
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    btn.classList.toggle('active', open);
  }

  function renderEmptyFilters() {
    const selections = sidebarSelections();
    const base = getCurrentDataset().filter(p => matchesFilters(p, false, 'sidebar'));
    const suggestions = selections.length > 1 ? selections.map(selection => {
      const count = base.filter(p => {
        if (selection.group === 'tier') return (p.clinicalTier || '综合医学与其他') === selection.value;
        if (selection.group === 'pub') return (p.publisher || '其他学术刊物') === selection.value;
        if (selection.group === 'journal') return p.cleanJournal === selection.value || p.journal === selection.value;
        if (selection.group === 'design') return p.studyDesign === selection.value;
        const pTags = typeof paperTopicTags === 'function' ? paperTopicTags(p) : (p.tags || []);
        return selection.value === 'uncategorized' ? pTags.length === 0 : pTags.includes(selection.value);
      }).length;
      return count ? `<button type="button" class="btn-sm" data-browse-only="${selection.group}" data-browse-value="${esc(selection.value)}">只看${esc(selection.displayValue || selection.value)} · ${count} 篇</button>` : '';
    }).join('') : '';
    const noFollowed = !!(state.favoritesOnly && !(state.favoriteJournals || []).length);
    const message = noFollowed ? '还没有关注期刊，点期刊名旁的 ☆ 关注。关注后可在这里只看这些期刊。'
      : selections.length > 1 ? '这些条件需要同时满足，目前没有交集。可保留其中一项切换浏览。'
      : state.mode === 'curated' ? '当前条件下没有精选，可清除筛选或查看文献雷达。' : '当前领域、时间、关键词与筛选条件下暂无匹配。';
    const heading = noFollowed ? '还没有关注期刊' : '没有找到匹配的文献';
    return `<div class="empty-state"><h3>${heading}</h3><p>${message}</p><div class="empty-filter-actions">${suggestions}
      ${selections.length ? `<button type="button" class="btn-sm" data-clear="sidebar">${state.mode === 'candidates' ? '清除筛选' : '清空左侧筛选'}</button>` : ''}
      ${state.search ? '<button type="button" class="btn-sm" data-clear="search">清除关键词</button>' : ''}
      <button type="button" class="btn-sm btn-primary" id="clearAllFiltersBtn">重置所有条件</button></div></div>`;
  }
