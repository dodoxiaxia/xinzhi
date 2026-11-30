  // ==== src/app/06-reader.js · Reading drawer and public abstracts ====
  function readerAbstractState(paper) {
    const deferred = typeof DEFERRED !== 'undefined' && DEFERRED;
    const partState = typeof PART_STATE !== 'undefined' ? PART_STATE : {};
    const isTier1Feed = Boolean(typeof TIER1_FEEDS !== 'undefined' && TIER1_FEEDS && TIER1_FEEDS.includes(paper));
    const hasOwnAbs = Boolean(paper && (paper.summary?.trim() || (paper.abstractSections || []).some(s => s && s.text && String(s.text).trim())));
    const qlShard = (paper && !paper.hasDraft && typeof quicklookShardFor === 'function') ? quicklookShardFor(paper) : '';
    const qlParts = qlShard ? ['quicklooks', 'pregenerated', qlShard] : ['quicklooks', 'pregenerated'];
    const feedsPending = Boolean(deferred && isTier1Feed && !hasOwnAbs && partsPending('feeds'));
    const feedsFailed = Boolean(deferred && isTier1Feed && !hasOwnAbs && !feedsPending && partState.feeds === 'error');
    const qlPending = Boolean(deferred && partsPending(...qlParts));
    const qlFailed = Boolean(deferred && !qlPending && qlParts.some(n => partState[n] === 'error'));
    const prePending = Boolean(deferred && partsPending('pregenerated'));
    const preFailed = Boolean(deferred && !prePending && partState.pregenerated === 'error');
    const abstractPending = Boolean(!hasOwnAbs && (feedsPending || qlPending || (paper && paper._absState === 'loading')));
    const abstractFailed = Boolean(!hasOwnAbs && !abstractPending && (feedsFailed || (qlFailed && !(paper && paper.weeklyPick)) || (paper && paper._absState === 'error')));
    const retryPartsList = [];
    if (!hasOwnAbs && feedsFailed) retryPartsList.push('feeds');
    if (!hasOwnAbs && qlFailed && !(paper && paper.weeklyPick)) {
      qlParts.forEach(n => { if (partState[n] === 'error' && !retryPartsList.includes(n)) retryPartsList.push(n); });
    }
    return {
      isTier1Feed,
      hasOwnAbs,
      qlShard,
      qlParts,
      feedsPending,
      feedsFailed,
      qlPending,
      qlFailed,
      prePending,
      preFailed,
      abstractPending,
      abstractFailed,
      retryParts: retryPartsList
    };
  }

  // Slide-over Reader Drawer Open/Close
  function openReaderDrawer(paper, { push = true, opener = document.activeElement } = {}) {
    const changedPaper = !state.activeDrawerPaper || state.activeDrawerPaper.id !== paper.id;
    hydratePreGenerated(paper);
    state.activeDrawerPaper = paper;
    let absFetchPlanned = false;
    const drawer = $('#readerDrawer');
    const backdrop = $('#drawerBackdrop');
    if (!drawer || !backdrop) return;
    const initialAbs = readerAbstractState(paper);
    if (DEFERRED && (!partsReady('pregenerated', 'quicklooks') || initialAbs.feedsPending)) {
      prioritizeParts();
      pumpPartQueue();
    }
    const qlShard = initialAbs.qlShard;
    if (qlShard && PART_STATE[qlShard] === 'idle') {
      if (typeof ensurePartLoading === 'function') ensurePartLoading(qlShard);
      else loadPart(qlShard);
    }
    const ql = (typeof quicklookFullOf === 'function') ? quicklookFullOf(paper) : quicklookOf(paper);
    const qlNeedParts = initialAbs.qlParts;
    const prevScrollTop = (!changedPaper && $('#drawerBody')) ? $('#drawerBody').scrollTop : 0;

    const pubClass = getPublisherClass(paper.publisher);
    const designClass = getDesignClass(paper.studyDesign);
    const journalName = cardJournalName(paper);
    const dateStr = dateLabel(paper);
    const doiUrl = officialArticleUrl(paper) || '#';
    const isHuddled = state.huddle.includes(paper.id);

    // Header Badges
    const headerBadges = $('#drawerJournalBadges');
    if (headerBadges) {
      headerBadges.innerHTML = `
        <span class="journal-badge ${pubClass}">${esc(journalName)}</span>
        ${journalMetricBadge(paper)}
        ${designBadgeHtml(paper)}
        ${paper.kind ? `<span class="tag-pill kind-pill">${esc(paper.kind)}</span>` : ''}
        <span class="date-badge">${esc(dateStr)}</span>
      `;
    }

    // Body
    const bodyEl = $('#drawerBody');
    if (bodyEl) {
      const draft = paper.draftData;

      let editorialSection = '';
      if (draft && (draft.limitations || draft.learning_question)) {
        editorialSection = `
          <div class="drawer-section drawer-editorial-extra">
            ${draft.limitations ? `<details class="drawer-extra"><summary>证据边界</summary><p>${esc(draft.limitations)}</p></details>` : ''}
            ${draft.learning_question ? `<div class="clinical-question-box"><b>共读问题</b><p>${esc(draft.learning_question)}</p></div>` : ''}
          </div>
        `;
      }

      const authorBox = authorAffilHtml(paper);

      // Quantitative Metrics Grid
      let quantBox = '';
      const q = paper.quantitativeMetrics;
      if (q && (q.sampleSize || q.followUp || q.trialId || (q.effectSizes && q.effectSizes.length))) {
        quantBox = `
          <div class="quant-metrics-grid">
            ${q.sampleSize ? `
              <div class="quant-card">
                <span class="quant-label">样本规模</span>
                <span class="quant-value" style="color:var(--accent);">${esc(q.sampleSize)}</span>
              </div>
            ` : ''}
            ${q.followUp ? `
              <div class="quant-card">
                <span class="quant-label">随访周期</span>
                <span class="quant-value">${esc(q.followUp)}</span>
              </div>
            ` : ''}
            ${q.trialId ? `
              <div class="quant-card">
                <span class="quant-label">试验注册</span>
                <span class="quant-value"><a href="https://clinicaltrials.gov/study/${esc(q.trialId)}" target="_blank" rel="noopener">${esc(q.trialId)} ↗</a></span>
              </div>
            ` : ''}
            ${(q.effectSizes || []).map(eff => `
              <div class="quant-card">
                <span class="quant-label">效应量/显著性</span>
                <span class="quant-value" style="font-size:12px; color:var(--emerald);">${esc(eff)}</span>
              </div>
            `).join('')}
          </div>
        `;
      }

      // AI 速览 (daily batch, labelled unreviewed) + its stored public abstract
      if (ql && ql.abstract && !paper.summary && !(paper.abstractSections && paper.abstractSections.length)) {
        paper.abstractSections = [{ label: '', text: ql.abstract }];
        forgetPaper(paper);
        paper._absFetched = true;
        paper._absFetchedFromQl = true;
        if (!paper.pmid && ql.pmid) { paper.pmid = ql.pmid; paper._pmidFromQl = true; }
      }
      const absState = readerAbstractState(paper);
      const readerQlPending = absState.qlPending;
      const readerQlFailed = absState.qlFailed;
      const readerFeedsPending = absState.feedsPending;
      const readerFeedsFailed = absState.feedsFailed;
      const readerPrePending = absState.prePending;
      const readerPreFailed = absState.preFailed;
      // 公开摘要要去 Europe PMC 拉取时，先标成拉取中再渲染：速览和结构区在拉取期间显示「正在获取摘要…」，
      // 不抢跑写「暂无公开摘要」。拉取结束（含失败）后才按真实结果显示。
      absFetchPlanned = !paper.weeklyPick && !readerFeedsPending && !readerFeedsFailed && partsReady(...qlNeedParts) && !absState.hasOwnAbs && !!(paper.doi || paper.pmid) && !paper._absTries;
      if (absFetchPlanned) { paper._absTries = 1; paper._absState = 'loading'; }
      const quickBox = (ql && !draft) ? `
        <div class="drawer-section quicklook">
          <div class="drawer-section-title">速览</div>
          ${ql.one_line && ql.one_line.trim() !== cardTakeaway(paper) ? `<p class="ql-line"><strong>${esc(ql.one_line)}</strong></p>` : ''}
          <p class="ql-meta"><span>${esc(prioritizedDesign(paper) || ql.design)}</span></p>
          <ul class="ql-findings">${ql.findings.map(f => `<li>${esc(f.text)}<blockquote>${esc(f.quote)}</blockquote></li>`).join('')}</ul>
          <p class="ql-meta"><b>局限：</b>${esc(ql.limits)}</p>
          <p class="ql-meta"><b>为什么值得看：</b>${esc(ql.why_read)}</p>
          <p class="text-muted" style="font-size:11.5px;">要点下方的英文为摘要原句，供你核对；如与原文不符，以原文为准。</p>
          ${(ql.abstractSource || ql.abstract_source) ? `<p class="text-muted" style="font-size:11.5px;">摘要来源：${esc(ql.abstractSource || ql.abstract_source)}${safeSourceUrl({url:ql.abstractSourceUrl || ql.source_url}) ? ` · <a href="${esc(safeSourceUrl({url:ql.abstractSourceUrl || ql.source_url}))}" target="_blank" rel="noopener">查看来源 ↗</a>` : ''}</p>` : ''}
        </div>` : '';
      const aiBox = (!ql && !draft) ? (() => {
        if (readerQlPending || (!absState.hasOwnAbs && readerFeedsPending)) {
          return '<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div><p class="ql-meta" role="status">加载中...</p></div>';
        }
        if (readerQlFailed || (!absState.hasOwnAbs && readerFeedsFailed)) {
          const failed = [...qlNeedParts, ...(readerFeedsFailed ? ['feeds'] : [])].filter(n => PART_STATE[n] === 'error').join(',');
          return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div><p class="ql-meta" role="status">加载失败，请重试。<button type="button" class="btn-sm" data-action="retry-part" data-part="${failed}">重试</button></p></div>`;
        }
        if (paper.weeklyPick) return '';
        const s = paper._aiState;
        // Do not name this hasAbstract: openReaderDrawer later declares a local const hasAbstract (TDZ).
        const hasPubAbs = !!(paper.summary || (paper.abstractSections || []).some(sec => sec && sec.text) || (typeof quicklookOf === 'function' && quicklookOf(paper) && (quicklookOf(paper).abstract || quicklookOf(paper).hasAbstract)));
        if (!hasPubAbs && paper._absState === 'loading') {
          return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div>
          <p class="ql-meta" role="status">正在获取摘要…</p></div>`;
        }
        if (!hasPubAbs && (s === 'none' || s === 'error' || s === 'noabs' || !s)) {
          return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div>
          ${s === 'error' ? `<p class="ql-meta" style="color:#b45309;">${esc(paper._aiMsg || '')}</p>` : ''}
          <p class="ql-meta">暂无公开摘要，无法生成 AI 速览。请查看官方原文。</p></div>`;
        }
        if (s === 'none' || s === 'error') return `<div class="drawer-section quicklook ai-ask">
          <div class="drawer-section-title">速览</div>
          ${s === 'error' ? `<p class="ql-meta" style="color:#b45309;">${esc(paper._aiMsg || '')}</p>` : ''}
          <p class="ql-meta">点击后由模型根据公开摘要生成 AI 速览；生成时间取决于公开来源和模型响应。生成后会保存在本站，之后所有读者可直接查看。</p>
          <button class="btn-sm btn-primary" data-action="ai-interpret" data-paper-id="${esc(paper.id)}">一键生成 AI 速览</button></div>`;
        if (s === 'noabs') return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div>
          <p class="ql-meta">本次已完成的公开来源查询未取得可用摘要，因此未生成 AI 速览。请查看官方原文；页面展示的摘要与服务本次可验证的来源可能不同。</p>
          ${!paper.titleZh ? `<button class="btn-sm" data-action="${['waiting','checking'].includes(paper._ttState) ? 'title-check' : 'ai-title'}" data-paper-id="${esc(paper.id)}"${['loading','checking'].includes(paper._ttState) ? ' disabled' : ''}>${['waiting','checking'].includes(paper._ttState) ? '读取已有标题译文' : '只翻译标题'}</button>` : ''}${paper._ttMsg ? `<span class="ql-meta" style="color:#b45309;"> ${esc(paper._ttMsg)}</span>` : ''}</div>`;
        if (s === 'waiting' || s === 'lookup-error') return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div><p class="ql-meta" role="status">${esc(paper._aiMsg || aiWaitingMessage())}</p><button class="btn-sm" data-action="ai-check" data-paper-id="${esc(paper.id)}">读取已有 AI 速览</button></div>`;
        if (s === 'checking') return '<div class="drawer-section quicklook ai-ask"><p class="ql-meta" role="status">正在读取已有 AI 速览…</p></div>';
        if (s === 'loading') return `<div class="drawer-section quicklook ai-ask"><div class="drawer-section-title">速览</div><p class="ql-meta">正在读取公开摘要并生成 AI 速览，请稍候…${paper._aiSlow ? '用时较长，无需重复点击。' : ''}</p></div>`;
        return '';
      })() : '';

      // Structured Abstract formatting
      let abstractHtml = '';
      if (paper.abstractSections && paper.abstractSections.length) {
        abstractHtml = paper.abstractSections.map(s => `
          <div class="abstract-section-block">
            ${s.label ? `<span class="abstract-section-label">${esc(s.label)}</span>` : ''}
            <p>${esc(s.text)}</p>
          </div>
        `).join('');
      } else if (paper.summary) {
        abstractHtml = `<p>${esc(paper.summary)}</p>`;
      } else if (readerQlPending || readerFeedsPending) {
        abstractHtml = '<p class="text-muted" role="status">加载中...</p>';
      } else if ((readerQlFailed && !paper.weeklyPick) || readerFeedsFailed) {
        const failed = [...(readerQlFailed && !paper.weeklyPick ? qlNeedParts : []), ...(readerFeedsFailed ? ['feeds'] : [])].filter(n => PART_STATE[n] === 'error').join(',');
        abstractHtml = `<p class="text-muted" role="status">摘要数据加载失败 <button type="button" class="btn-sm" data-action="retry-part" data-part="${failed}">重试</button></p>`;
      } else if (paper.weeklyPick) {
        abstractHtml = '<p class="text-muted">公开摘要尚未准备好，请查看官方原文。</p>';
      } else if (paper._absState === 'loading') {
        abstractHtml = '<p class="text-muted">正在从 Europe PMC 获取公开摘要…</p>';
      } else if (paper._absState === 'error') {
        abstractHtml = '<p class="text-muted">获取公开摘要失败（网络或 Europe PMC 暂不可用），请稍后重开，或前往官方原文。</p>';
      } else {
        abstractHtml = '<p class="text-muted">公开数据库（Europe PMC / PubMed）暂未收录该文摘要，可能是述评、社论或刚上线的文章。请前往官方原文查看。</p>';
      }
      const absSource = (paper.abstractSections && paper.abstractSections.length && paper._absFetched)
        ? '<p class="text-muted" style="font-size:11.5px;margin-top:8px;">摘要来自 Europe PMC / PubMed 公开数据，版权归原出版商；此处未做 AI 加工。</p>' : '';
      const hasAbstract = !!(paper.summary || (paper.abstractSections && paper.abstractSections.length));

      const zhTitle = (draft && draft.title_zh) || (ql && ql.title_zh) || paper.titleZh || '';
      const takeaway = cardTakeaway(paper);
      // 已核对导读（source_checked）不论有无证据边界/共读问题，都在要点行上方标明，与未核对草稿分得清；不重复摘要。
      const checkedTitle = draft && draft.source_checked === true ? '<div class="drawer-section-title">已核对导读 <small>对照公开摘要核对</small></div>' : '';
      const head = `
        ${publicationStatusHtml(paper)}
        ${paper.media && paper.media.length ? `<div class="drawer-media">${paper.media.slice(0, 2).map(m => `<a class="media-pill" href="${esc(m.u)}" target="_blank" rel="noopener noreferrer" title="${esc(m.t)}">媒体关注 · ${esc(m.s)}</a>`).join('')}</div>` : ''}

        ${paper.title ? `<h2 class="drawer-title-en">${esc(paper.title)}</h2>` : ''}
        ${zhTitle ? `<div class="drawer-title-zh">${esc(zhTitle)}</div>` : ''}
        ${checkedTitle}
        ${takeaway ? `<p class="drawer-takeaway">${esc(takeaway)}</p>` : ''}
      `.trim();
      const tr = LIVE_TR[trKeyOf(paper)] || (paper.doi ? LIVE_TR['doi:' + String(paper.doi).toLowerCase()] : null);
      const zhAbs = (hasAbstract && validTranslation(tr)) ? tr.abstract_zh.split(/\n+/).map(s => `<p>${esc(s)}</p>`).join('') : '';
      const translationReady = !!(hasAbstract && zhAbs);
      const trDeferredNote = (hasAbstract && !translationReady && (paper.pmid || paper.doi) && readerPrePending)
        ? '<p class="ql-meta drawer-deferred-status" role="status">加载中...</p>'
        : (hasAbstract && !translationReady && (paper.pmid || paper.doi) && readerPreFailed)
          ? '<p class="ql-meta drawer-deferred-status" role="status">中文摘要加载失败 <button type="button" class="btn-sm" data-action="retry-part" data-part="pregenerated">重试</button></p>'
          : '';
      const abstractSection = `
        <section class="drawer-section abstract-reader" aria-label="摘要">
          <div class="drawer-section-title">摘要</div>
          ${translationReady ? `
            <div class="abs-tabs" role="tablist" aria-label="摘要语言">
              <button type="button" class="abs-tab is-active" role="tab" data-abs-tab="zh" aria-selected="true">中文</button>
              <button type="button" class="abs-tab" role="tab" data-abs-tab="en" aria-selected="false">原文</button>
            </div>
            <div class="abs-panel" data-abs-panel="zh" role="tabpanel">${zhAbs}</div>
            <div class="abs-panel" data-abs-panel="en" role="tabpanel" hidden lang="en"><div class="structured-abstract">${abstractHtml}</div></div>
          ` : `${trDeferredNote}<div class="structured-abstract">${abstractHtml}</div>`}
          ${abstractMayBeIncomplete(paper) ? '<p class="abs-incomplete-note">摘要可能不完整</p>' : ''}
          ${absSource}
        </section>
        ${quantBox ? `<details class="metric-details"><summary>摘要自动提取的数字</summary>${quantBox}</details>` : ''}
        ${authorBox}
      `;
      // 口令框正在输入时整块重画：搬动 DOM 会让输入框失焦，重画后原样还给它（光标位置也保留）。
      var typingEl = document.activeElement && document.activeElement.matches && document.activeElement.matches('#drawerFulltext input[name="passphrase"]') ? document.activeElement : null;
      var typingSel = typingEl ? [typingEl.selectionStart, typingEl.selectionEnd] : null;
      const ftSection = $('#drawerFulltext');
      const pdfLinkEl = $('#drawerPdfLink');
      const pdfFormEl = $('#drawerPdfForm');
      const ftRegion = bodyEl.querySelector('[data-drawer-region="fulltext"]');
      const keepFtMounted = !changedPaper && bodyEl.dataset.paperId === String(paper.id) && !!(ftRegion && ftSection && ftSection.parentElement === ftRegion);
      if (!keepFtMounted) ftSection.remove();
      const aiHtml = quickBox + aiBox;
      const studyHtml = studyBoxHtml(paper);
      const regions = [
        ...(head ? [['head', head]] : []),
        ['abstract', abstractSection],
        ...(editorialSection ? [['editorial', editorialSection]] : []),
        ...(aiHtml ? [['ai', aiHtml]] : []),
        ...(studyHtml ? [['study', studyHtml]] : []),
        ['fulltext', '']
      ];
      renderDrawerRegions(bodyEl, paper, changedPaper, regions);
      if (!keepFtMounted) bodyEl.querySelector('[data-drawer-region="fulltext"]').appendChild(ftSection);
      const ftHtml = fulltextStatusHtml(paper, true, true);
      const ftStatus = ftSection.querySelector('[data-drawer-ft-status]');
      if (ftStatus && ftStatus.dataset.ftHtml !== ftHtml) {
        // 先把挂载在状态块里的持久节点挪回 #drawerFulltext，避免被 innerHTML 覆盖销毁。
        if (pdfLinkEl && pdfLinkEl.parentElement !== ftSection) ftSection.appendChild(pdfLinkEl);
        if (pdfFormEl && pdfFormEl.parentElement !== ftSection) ftSection.appendChild(pdfFormEl);
        ftStatus.innerHTML = ftHtml;
        ftStatus.dataset.ftHtml = ftHtml;
      }
    }

    // Footer buttons: ☆, 官网, 微信群文案。下载 PDF 留在 #drawerFulltext 固定下载区。
    const huddleBtn = $('#drawerHuddleToggleBtn');
    if (huddleBtn) {
      huddleBtn.innerHTML = huddleStarSvg(isHuddled);
      huddleBtn.className = `card-icon-btn card-star${isHuddled ? ' active' : ''}`;
      huddleBtn.setAttribute('aria-pressed', String(!!isHuddled));
      huddleBtn.setAttribute('aria-label', isHuddled ? '移出精选' : '加入精选');
      huddleBtn.title = isHuddled ? '已精选，点击移出' : '加入精选';
    }

    const shareBtn = $('#drawerCopyShareBtn');
    if (shareBtn) shareBtn.hidden = !paper.hasDraft;
    const extLink = $('#drawerExternalLink');
    if (extLink) {
      extLink.href = doiUrl; extLink.hidden=doiUrl==='#';
    }
    const ftSectionNow = $('#drawerFulltext');
    const pdfLink = $('#drawerPdfLink');
    const pdfForm = $('#drawerPdfForm');
    if (pdfLink) {
      const pdfUrl = pdfDownloadUrl(paper);
      pdfLink.href = pdfUrl || '#'; pdfLink.hidden = !pdfUrl;
      // 口令框跟着下载链接走：换了一篇，或同篇确已无可用下载链接且口令框正展开时才收起并清空口令。
      if (changedPaper || (!pdfUrl && pdfForm && !pdfForm.hidden && partsReady('library'))) resetDlForm(pdfForm);
      if (ftSectionNow) {
        const primarySlot = pdfUrl ? ftSectionNow.querySelector('[data-drawer-ft-primary]') : null;
        const formSlot = pdfUrl ? ftSectionNow.querySelector('[data-drawer-ft-form-slot]') : null;
        const linkTarget = primarySlot || ftSectionNow;
        const formTarget = formSlot || ftSectionNow;
        if (pdfLink.parentElement !== linkTarget) linkTarget.appendChild(pdfLink);
        if (pdfForm && pdfForm.parentElement !== formTarget) formTarget.appendChild(pdfForm);
      }
    }

    if (typeof typingEl !== 'undefined' && typingEl && typingEl.isConnected && !typingEl.disabled && !typingEl.closest('[hidden]')) {
      try { typingEl.focus({ preventScroll: true }); if (typingSel && typingSel[0] !== null) typingEl.setSelectionRange(typingSel[0], typingSel[1]); } catch (e) { /* ignore */ }
    }
    if (!drawer.classList.contains('open')) {
      lastFocus = opener;
      if (push) pushOverlay('drawer');
    }
    drawer.classList.add('open');
    backdrop.classList.add('open');
    if (bodyEl) bodyEl.scrollTop = changedPaper ? 0 : prevScrollTop;
    if (!drawer.classList.contains('reading-mode') && (changedPaper || (lastFocus && !drawer.contains(document.activeElement)))) {
      $('#drawerCloseBtn')?.focus({ preventScroll: true });
    }
    document.body.classList.add('dialog-open');
    drawer.setAttribute('aria-hidden','false');
    if (drawer.classList.contains('reading-mode')) refreshReadingContent();

    if (!paper.weeklyPick) {
      if (!paper.hasDraft && !ql && partsReady(...qlNeedParts)) aiApiCheck(paper);
      if (partsReady('pregenerated')) {
        trCheck(paper);
        studyCheck(paper);
      }
    }

    // No abstract in our data? Fetch the public one from Europe PMC (free, no API key).
    if (absFetchPlanned) {
      fetchPublicAbstract(paper).then(res => {
        if (res && res.sections.length) {
          paper.abstractSections = res.sections;
          paper._absFetched = true;
          paper._absState = 'ok';
          if (!paper.authors || !paper.authors.length) paper.authors = res.authors;
          if ((!paper.affiliations || !paper.affiliations.length) && res.affiliation) paper.affiliations = [res.affiliation];
          if (!paper.pmid && res.pmid) paper.pmid = res.pmid;
          forgetPaper(paper);
        } else {
          paper._absState = 'none';
        }
      }).catch(() => { paper._absState = 'error'; }).then(() => {
        if (state.activeDrawerPaper === paper) openBodyOnly(paper);
      });
    }
  }

  // AI lookups finish one by one and each rerenders the drawer. Replacing only the region whose
  // markup changed keeps the reader's open <details>, text selection and focus everywhere else.
  let drawerRegionHtml = {};
  function renderDrawerRegions(bodyEl, paper, changedPaper, regions) {
    const fresh = changedPaper || bodyEl.dataset.paperId !== String(paper.id) || !bodyEl.querySelector('[data-drawer-region]');
    if (fresh) {
      bodyEl.innerHTML = regions.map(([key, html]) => `<div class="drawer-region" data-drawer-region="${key}">${html}</div>`).join('');
      bodyEl.dataset.paperId = String(paper.id);
      drawerRegionHtml = Object.fromEntries(regions);
      return;
    }
    const desired = new Set(regions.map(([key]) => key));
    if (bodyEl.querySelectorAll) {
      bodyEl.querySelectorAll('[data-drawer-region]').forEach(el => {
        const key = el.dataset && el.dataset.drawerRegion;
        if (key && !desired.has(key)) {
          el.remove();
          delete drawerRegionHtml[key];
        }
      });
    }
    regions.forEach(([key, html], idx) => {
      if (drawerRegionHtml[key] === html) return;
      let el = bodyEl.querySelector(`[data-drawer-region="${key}"]`);
      if (!el) {
        if (!document.createElement) return;
        el = document.createElement('div');
        el.className = 'drawer-region';
        el.dataset.drawerRegion = key;
        el.innerHTML = html;
        let nextEl = null;
        for (let j = idx + 1; j < regions.length; j++) {
          nextEl = bodyEl.querySelector(`[data-drawer-region="${regions[j][0]}"]`);
          if (nextEl) break;
        }
        if (bodyEl.insertBefore) bodyEl.insertBefore(el, nextEl);
        else bodyEl.appendChild(el);
        drawerRegionHtml[key] = html;
        return;
      }
      const open = new Set([...el.querySelectorAll('details[open] > summary')].map(x => x.textContent));
      const active = el.contains(document.activeElement) ? document.activeElement.closest('[data-action]') : null;
      const focus = active && { action: active.dataset.action, id: active.dataset.paperId };
      el.innerHTML = html;
      el.querySelectorAll('details > summary').forEach(x => { if (open.has(x.textContent)) x.parentElement.open = true; });
      if (focus) [...el.querySelectorAll('[data-action]')].find(x => x.dataset.action === focus.action && x.dataset.paperId === focus.id && !x.disabled)?.focus({ preventScroll: true });
      drawerRegionHtml[key] = html;
    });
  }

  function openBodyOnly(paper) {
    if (state.activeDrawerPaper === paper) openReaderDrawer(paper);
  }

  // ---- Public abstracts from Europe PMC (free, CORS-enabled, no key) ----
  const absMemo = new Map();
  function parseAbstractHtml(html) {
    if (!html) return [];
    const parts = String(html).split(/<h4[^>]*>(.*?)<\/h4>/i);
    const txt = h => (new DOMParser().parseFromString(h, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
    const out = [];
    if (parts[0] && txt(parts[0])) out.push({ label: '', text: txt(parts[0]) });
    for (let i = 1; i < parts.length; i += 2) {
      const text = txt(parts[i + 1] || '');
      if (text) out.push({ label: txt(parts[i]), text });
    }
    return out;
  }
  async function fetchPublicAbstract(p) {
    const key = (p.doi || 'pmid:' + p.pmid).toLowerCase();
    if (absMemo.has(key)) return absMemo.get(key);
    try {
      const c = JSON.parse(safeGet('xz_abs_' + key) || 'null');
      if (c && c.sections && c.sections.length) { absMemo.set(key, c); return c; }
    } catch (e) { /* ignore */ }
    const q = p.doi ? 'DOI:"' + p.doi + '"' : 'EXT_ID:' + p.pmid + ' AND SRC:MED';
    const r = await fetch('https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=1&query=' + encodeURIComponent(q));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const it = j && j.resultList && j.resultList.result && j.resultList.result[0];
    const res = {
      sections: it ? parseAbstractHtml(it.abstractText) : [],
      authors: it && it.authorString ? it.authorString.replace(/\.$/, '').split(/,\s*/).filter(Boolean) : [],
      affiliation: it && it.affiliation ? it.affiliation : '',
      pmid: it && it.pmid ? it.pmid : ''
    };
    if (res.sections.length) absMemo.set(key, res);
    if (res.sections.length) safeSet('xz_abs_' + key, JSON.stringify(res));
    return res;
  }

  function closeReaderDrawer({ fromHistory = false } = {}) {
    if (!$('#readerDrawer.open')) return;
    if (!fromHistory && $('#readerDrawer.reading-mode')) { closeReadingMode(); return; }
    if (!fromHistory && popOverlay('drawer')) return;
    if ($('#readerDrawer.reading-mode')) {
      // A shared link can open before its list row renders, and the reader can turn to another paper.
      if (readingLinkOpenerId) lastFocus = readingListOpener(readingLinkOpenerId);
      setReadingMode(false);
    }
    OVERLAY_PUSHED.delete('drawer');
    if (state.activeDrawerPaper && state.activeDrawerPaper._absState === 'error') { state.activeDrawerPaper._absTries = 0; state.activeDrawerPaper._absState = ''; }
    state.activeDrawerPaper = null;
    const drawer = $('#readerDrawer');
    const backdrop = $('#drawerBackdrop');
    if (drawer) { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden','true'); }
    document.body.classList.remove('dialog-open');
    if (backdrop) backdrop.classList.remove('open');
    let restoreFocus = lastFocus;
    // Same-paper actions can rerender the list and replace the original opener.
    if (restoreFocus && !restoreFocus.isConnected && restoreFocus.dataset?.paperId) {
      const paperId = restoreFocus.dataset.paperId;
      restoreFocus = [...document.querySelectorAll('[data-action="open-drawer"]')]
        .find(el => el.dataset.paperId === paperId && el.getClientRects().length) || null;
    }
    if (restoreFocus && restoreFocus.focus) { try { restoreFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    lastFocus = null;
  }
