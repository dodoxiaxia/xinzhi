# -*- coding: utf-8 -*-
#!/usr/bin/env python3
"""Reproducible, allowlisted public build. No credentials, PDFs or private paths."""
import gzip, datetime, hashlib, json, os, re, shutil, sys
from pathlib import Path
from public_split import build_assets, check_first_screen_budget
from apply_public_library import require_snapshot
from release_integrity import (PUBLIC, input_hashes, is_reading_shard, is_published_file, ordinary_file,
                               provenance, published_files, replace_unchanged_input)
from daily_fulltext import public_readings
from deep_reading_input import INPUT_NAME
from editorial_review import article_key, publication_date
from sync_public_library import load_adjudications
from publication_dates import DATE_CORRECTIONS, canonical_publication_date
from journal_metrics import public_registry
from build_sources import require_fresh as require_fresh_sources
from public_library_quality import QUALITY_FIELDS, project_public_library
import pdf_identity
from publication_status import annotate_publication, checked_records
from public_content_corrections import (load_corrections, corrected_title,
                                        corrected_quicklook,
                                        corrected_quicklook_map)
from scope_filter import load_scope_keep_dois
from scope_uncertain_export import (build_scope_uncertain_list, load_topic_hide_filters,
                                    worker_scope_uncertain_payload)
ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'public'
# Outputs of earlier releases that a restored public/ may still hold; removed before building.
OBSOLETE_PUBLIC = {'icon.svg', 'scope-uncertain.json', 'public.js', 'radar.js', 'style.css'}
# Cloudflare Pages rejects a single asset at 25 MiB. Warn at 70% and stop the build at 90%.
ASSET_LIMIT_BYTES = 25 * 1024 * 1024
ASSET_WARN_RATIO = 0.70
ASSET_FAIL_RATIO = 0.90
PAPER_FIELDS = {'id','title','doi','url','journal','cleanJournal','date','dateBasis','dateConfidence','datePrecision','basis','publisher','clinicalTier','studyDesign','tags','authors','affiliations','pmid','pubTypes','summary','abstractSections','localAvailable','quantitativeMetrics','titleZh','ingestedAt','metadataStatus','fulltextStatus'}
PAPER_FIELDS |= QUALITY_FIELDS
DRAFT_FIELDS = {'title_zh','summary','limitations','learning_question','study_type','evidence_basis','source_checked','source_url','source_date','attribution','published','fulltext_status'}
QL_FIELDS = {'title_zh','one_line','design','findings','limits','why_read','abstract','pmid','generatedAt','source_url','abstract_source','abstractSource','abstractSourceUrl'}
QL_FIELDS |= {'contentCorrection'}
SOURCE_FIELDS = {'id','name','url','checkedAt','status','items','itemsWithLinks','itemsWithAbstracts','rawItems','classifiedItems','eligibleItems','parser','feedType','rootKind','doctypeKind','httpStatus','cachedItems','lastSuccessfulAt','lastSuccessfulAtBasis','lastCachedFetchAt','error','responseUrl','responseContentType','failureReason','blockedReason','excludedItems','latestPublishedAt'}
RELEASE = 'v14.4.0'

def load(name): return json.loads((ROOT/name).read_text(encoding='utf-8'))
def js(name,data): return 'window.'+name+'='+json.dumps(data,ensure_ascii=False,separators=(',',':'))+';'

def asset_thresholds(env=None):
    """Single-file size guard. Ratios are fractions of the byte limit, not of the previous build."""
    env = os.environ if env is None else env
    def parse(name, default, cast):
        raw = env.get(name, '')
        if raw is None or str(raw).strip() == '':
            return default
        try:
            return cast(str(raw).strip())
        except (TypeError, ValueError):
            raise ValueError('体积阈值无法读取：' + name) from None
    limit = parse('XINZHI_ASSET_LIMIT_BYTES', ASSET_LIMIT_BYTES, int)
    warn = parse('XINZHI_ASSET_WARN_RATIO', ASSET_WARN_RATIO, float)
    fail = parse('XINZHI_ASSET_FAIL_RATIO', ASSET_FAIL_RATIO, float)
    if type(limit) is not int or limit <= 0 or not (0 < warn < fail <= 1):
        raise ValueError('体积阈值无效：上限须为正整数，警告比例须小于失败比例，且失败比例不超过 1')
    return {'limitBytes': limit, 'warnRatio': warn, 'failRatio': fail}

def _ratio_reached(size, limit, ratio):
    return size * 10000 >= round(ratio * 10000) * limit

def asset_size_findings(payloads, thresholds=None):
    """Check every published file. Warnings continue the build; the fail ratio stops it before any write."""
    thresholds = thresholds or asset_thresholds()
    limit, warn, fail = thresholds['limitBytes'], thresholds['warnRatio'], thresholds['failRatio']
    warnings, blocked = [], []
    for name in sorted(payloads):
        size = len(payloads[name])
        ratio = size / limit
        if _ratio_reached(size, limit, fail):
            blocked.append((name, size, ratio))
        elif _ratio_reached(size, limit, warn):
            warnings.append('公开文件 {name} 为 {size} 字节，占单文件上限 {limit} 字节的 {pct:.1%}，已达到 {mark:.0%} 警告线。'.format(
                name=name, size=size, limit=limit, pct=ratio, mark=warn))
    if blocked:
        detail = '；'.join('{name} {size} 字节（{pct:.1%}）'.format(name=name, size=size, pct=ratio) for name, size, ratio in blocked)
        raise ValueError('公开文件达到单文件上限的 {mark:.0%}，构建停止：{detail}。上限 {limit} 字节。'.format(
            mark=fail, detail=detail, limit=limit))
    return warnings

def reading_month(item):
    published = item.get('publishedOn') if isinstance(item, dict) else ''
    if not isinstance(published, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', published):
        return 'undated'
    try:
        datetime.date.fromisoformat(published)
    except ValueError:
        raise ValueError('AI 全文精读的发布日期无效') from None
    return published[:7]

def split_deep_readings(readings):
    """Keep a light index in public.js. Section text ships in one content-hashed file per month."""
    if not isinstance(readings, dict) or not isinstance(readings.get('items', []), list):
        raise ValueError('AI 全文精读索引无效')
    index_items, grouped, seen = [], {}, set()
    for item in readings.get('items', []):
        if not isinstance(item, dict):
            raise ValueError('AI 全文精读条目无效')
        pmcid = item.get('pmcid')
        if not isinstance(pmcid, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,40}', pmcid):
            raise ValueError('AI 全文精读缺少可用标识')
        if pmcid in seen:
            raise ValueError('AI 全文精读标识重复')
        seen.add(pmcid)
        month = reading_month(item)
        index_items.append({k: v for k, v in item.items() if k != 'sections'})
        sections = item.get('sections')
        if sections is None:
            continue
        if not isinstance(sections, dict):
            raise ValueError('AI 全文精读正文无效')
        grouped.setdefault(month, {})[pmcid] = sections
    payloads, shards = {}, {}
    for month in sorted(grouped):
        encoded = json.dumps({'month': month, 'items': grouped[month]}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        digest = hashlib.sha256(b'readings-v1\0' + encoded).hexdigest()[:12]
        name = 'shards/readings-%s.%s.js' % (month, digest)
        if not is_reading_shard(name):
            raise ValueError('AI 全文精读分片文件名无效')
        script = ('window.XINZHI_READING_SHARDS=window.XINZHI_READING_SHARDS||{};'
                  'window.XINZHI_READING_SHARDS[' + json.dumps(month) + ']=' + encoded.decode('utf-8') + ';\n'
                  'window.XINZHI_READING_READY&&window.XINZHI_READING_READY(' + json.dumps(month) + ');\n')
        payloads[name] = script.encode('utf-8')
        shards[month] = name
    index = {k: v for k, v in readings.items() if k != 'items'}
    index['items'] = index_items
    index['shards'] = shards
    return index, payloads

def remove_stale_shards(dest, payloads):
    """Drop month files from the previous build whose content hash is no longer current."""
    shard_dir = dest / 'shards'
    if not shard_dir.exists():
        return
    if shard_dir.is_symlink() or not shard_dir.is_dir():
        raise ValueError('Unexpected public files: shards')
    keep = {Path(name).name for name in payloads if is_reading_shard(name)}
    for path in list(shard_dir.iterdir()):
        rel = 'shards/' + path.name
        if path.is_symlink() or not path.is_file():
            raise ValueError('Unexpected public files: ' + rel)
        if path.name not in keep:
            path.unlink()
    if not any(shard_dir.iterdir()):
        shard_dir.rmdir()

def safe_url(v):
    return v if isinstance(v,str) and re.match(r'^https?://',v,re.I) else ''
def legacy_guides():
    # The frozen publication registry is required even when state history is absent.
    try:
        registry=load('editorial/legacy_published_guides.json')
        if not isinstance(registry,dict) or type(registry.get('schema_version')) is not int or registry['schema_version']!=1:
            raise ValueError('Unsupported registry schema')
        guides=registry.get('guides')
        if not isinstance(guides,dict) or not guides:raise ValueError('Empty or invalid registry')
        for key,row in guides.items():
            if not isinstance(key,str) or not key or key!=key.strip().lower() or not isinstance(row,dict):
                raise ValueError('Invalid registered identity')
            digest,date=row.get('content_sha256'),row.get('published_on')
            if not isinstance(digest,str) or not re.fullmatch(r'[a-f0-9]{64}',digest):
                raise ValueError('Invalid registered content hash')
            if not isinstance(date,str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}',date):
                raise ValueError('Invalid registered publication date')
            datetime.date.fromisoformat(date)
        return guides
    except (OSError,ValueError,TypeError,KeyError) as exc:
        raise ValueError('Legacy publication registry is missing or invalid; hold public build') from exc
def pdf_library_registry(papers):
    """Only published IDs, DOIs and titles go into the server's download allowlist."""
    registry={}
    for paper in papers:
        paper_id=str(paper.get('id') or '')
        doi=re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)','',str(paper.get('doi') or '').strip(),flags=re.I).lower()
        title=str(paper.get('title') or '').strip()
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',paper_id) or paper_id in ('__proto__','constructor','prototype'):
            continue
        if doi and not re.fullmatch(r'10\.\d{4,9}/[^\s\x00-\x1f\x7f]+',doi):
            continue
        if not doi and not title:continue
        identity={'doi':doi,'title':title}
        if paper_id in registry and registry[paper_id]!=identity:
            raise ValueError('Conflicting PDF library identity')
        registry[paper_id]=identity
    return registry
def doi_adjudication_registry():
    """Project reviewed public identities; keep source evidence and private data out."""
    path=ordinary_file(ROOT,'config/public_library_adjudications.json')
    policy=json.loads(path.read_text(encoding='utf-8'))
    source_commit=policy.get('sourceCommit') if isinstance(policy,dict) else None
    if not isinstance(source_commit,str) or not re.fullmatch(r'[0-9a-f]{40}',source_commit):
        raise ValueError('DOI adjudication source commit is invalid')
    decisions,_=load_adjudications(path,source_commit)
    return {'sourceCommit':source_commit,'decisions':{
        doi:{key:row[key] for key in ('action','acceptedTitles','metadata')}
        for doi,row in decisions.items()
    }}
def public_paper(p,editorial_drafts=None):
    from abstract_quality import normalize_paper
    from enrich_metadata import resolve_notice_topic_tags
    p=annotate_publication(normalize_paper(p), ROOT)
    out={k:v for k,v in p.items() if k in PAPER_FIELDS}
    notice_tags=resolve_notice_topic_tags(p)
    if notice_tags is not None:out['tags']=notice_tags
    if p.get('publicationStatus'):out['publicationStatus']=p['publicationStatus']
    if p.get('abstractStatus') in {'structured','available','missing','unverified','non_abstract_metadata'}:out['abstractStatus']=p['abstractStatus']
    if p.get('abstractSource') in {'Crossref','PubMed','RSS','Europe PMC'}:
        out['abstractSource']=p['abstractSource']
        out['abstractSourceUrl']=safe_url(p.get('abstractSourceUrl'))
    if p.get('nonAbstractMetadata'):
        out['nonAbstractMetadata']=[{'kind':row['kind'],'text':row['text'][:12000]} for row in p['nonAbstractMetadata']
                                   if isinstance(row,dict) and row.get('kind') in {'funding','funding-group','award-group','contrib-group','permissions'} and isinstance(row.get('text'),str)]
    out['url']=safe_url(out.get('url',''))
    out['abstractSections']=[{k:v for k,v in s.items() if k in {'label','text'}} for s in out.get('abstractSections',[]) if isinstance(s,dict)]
    out['quantitativeMetrics']={k:v for k,v in out.get('quantitativeMetrics',{}).items() if k in {'sampleSize','followUp','trialId','effectSizes'}}
    # Main editorial decisions override stale draftData in every state cache.
    d=(editorial_drafts.get(article_key(p),{}) if editorial_drafts is not None else p.get('draftData')) or {}
    date=publication_date(d,article_key(p),legacy_guides()) if (d if editorial_drafts is not None else p.get('hasDraft')) else None
    if date and d.get('content_kind')=='weekly':
        raise ValueError('Weekly handoff requires the dedicated issue renderer')
    out['hasDraft']=bool(date)
    if date:out['draftData']={**{k:v for k,v in d.items() if k in DRAFT_FIELDS},'published':date}
    return out

def public_quicklook(item):
    out={k:v for k,v in item.items() if k in QL_FIELDS}
    correction=out.pop('contentCorrection',None)
    if isinstance(correction,dict) and correction.get('origin')=='codex-editorial-correction':
        allowed=('correctionVersion','correctedOn','origin','reviewScope','sourceHash','scope')
        out['contentCorrection']={k:v for k,v in correction.items() if k in allowed and isinstance(v,str) and len(v)<=300}
    for field in ('source_url','abstractSourceUrl'):
        if field in out:out[field]=safe_url(out[field])
    out['findings']=[{k:v for k,v in x.items() if k in {'text','quote'}} for x in out.get('findings',[]) if isinstance(x,dict)]
    return out

def public_weekly_board(raw, corrections=None, *, maximum_rows=30):
    """Finite, validated public-abstract contract. Never emit private cache/ledger fields."""
    from week_precompute import validate, text_hash, TASKS, CATEGORIES, CAVEAT
    if not raw:return None
    corrections=corrections if corrections is not None else load_corrections(ROOT)
    if raw.get('schemaVersion')!=1 or raw.get('scope')!='public-abstract':
        raise ValueError('Invalid weekly board schema')
    rows=raw.get('items')
    if type(maximum_rows) is not int or maximum_rows < 0:raise ValueError('Invalid public content bound')
    if not isinstance(rows,list) or len(rows)>maximum_rows:raise ValueError('Invalid weekly board count')
    safe=[];seen=set()
    for row in rows:
        allowed={'id','paperID','doi','pmid','rank','category','date','title','sourceHash','abstract','abstractSource','abstractSourceUrl','titleZh','precomputeStatus','missingTasks','allowAutomaticGeneration'}
        out={k:v for k,v in row.items() if k in allowed}
        if out.get('paperID') in seen or out.get('category') not in CATEGORIES:raise ValueError('Invalid weekly board identity/category')
        seen.add(out.get('paperID'))
        if text_hash(out['title'],out['abstract'])!=out['sourceHash']:raise ValueError('Weekly board source hash mismatch')
        out['abstractSourceUrl']=safe_url(out.get('abstractSourceUrl'))
        out['allowAutomaticGeneration']=False
        p={'title':out['title'],'abstract':out['abstract']}
        if out.get('titleZh'):out['titleZh']=validate('title',{'title_zh':corrected_title(out,out['titleZh'],corrections)},p)['title_zh']
        translation=dict(row['translation']) if row.get('translation') else None
        if translation:translation['title_zh']=corrected_title(out,translation.get('title_zh'),corrections)
        out['translation']=validate('translate',translation,p) if translation else None
        quicklook=corrected_quicklook(out.get('doi',''),row.get('quicklook'),corrections,source=out)
        if quicklook:quicklook['title_zh']=corrected_title(out,quicklook.get('title_zh'),corrections)
        checked=validate('quicklook',quicklook,p) if quicklook else None
        if checked and quicklook.get('contentCorrection'):checked['contentCorrection']=quicklook['contentCorrection']
        out['quicklook']=public_quicklook(checked) if checked else None
        study=row.get('study')
        if study:
            if study.get('scope')!='public-abstract' or study.get('task')!='study' or len(study.get('papers',[]))!=1:raise ValueError('Invalid weekly study')
            paper=study['papers'][0]
            fields=validate('study',{f:paper.get(f) for f in ('question','population','design','comparator','endpoints','results')},p)
            # Preserve the existing study renderer's exact shape, sanitize provenance.
            single={k:paper[k] for k in ('n','key','title','doi','pmid','journal','status','sourceFingerprint','generatedAt','model','abstract_source') if k in paper}
            single.update(fields,source_url=safe_url(paper.get('source_url','')))
            out['study']={k:study[k] for k in ('task','schemaVersion','scope','missingKeys','checklist','generatedAt','model','generatedBy') if k in study}
            out['study'].update(papers=[single],caveat=CAVEAT)
        else:out['study']=None
        # Compute coverage states; do not trust an unvalidated ready flag.
        present={'translate':bool(out['translation']),'quicklook':bool(out['quicklook']),'study':bool(out['study'])}
        out['missingTasks']=[t for t in TASKS if not present[t]]
        out['precomputeStatus']='ready' if all(present.values()) else 'partial' if any(present.values()) else 'pending'
        out['generationMeta']={t:{k:v for k,v in m.items() if k in {'modelVersion','generatedAt','promptVersion','origin','validatorVersion','validatedWith','generationPromptVersion','generationVersionKnown','legacyLocalValidationVersion'}} for t,m in row.get('generationMeta',{}).items() if t in TASKS and isinstance(m,dict)}
        safe.append(out)
    window={k:v for k,v in raw.get('window',{}).items() if k in {'start','end','timezone','days','target','eligible','selected','eligibleByCategory','excluded','shortfallReason'}}
    categories=[{k:v for k,v in c.items() if k in {'key','count','eligible','reason'}} for c in raw.get('categories',[]) if isinstance(c,dict)]
    return {'schemaVersion':1,'scope':'public-abstract','generatedAt':raw.get('generatedAt'),'caveat':CAVEAT,'window':window,'categories':categories,'items':safe,'coverage':{'title':sum(bool(r.get('titleZh')) for r in safe),**{t:sum(bool(r[{'translate':'translation','study':'study','quicklook':'quicklook'}[t]]) for r in safe) for t in TASKS}}}

def pregenerated_map(weekly):
    result={}
    for row in (weekly or {}).get('items',[]):
        meta={k:row.get(k) for k in ('paperID','sourceHash','precomputeStatus','missingTasks','allowAutomaticGeneration','abstractSource','abstractSourceUrl','generationMeta')}
        entry={'translation':row.get('translation'),'quicklook':row.get('quicklook'),'study':row.get('study'),'meta':meta}
        keys=[]
        if row.get('pmid'):keys.append('pmid:'+str(row['pmid']))
        if row.get('doi'):keys.append('doi:'+str(row['doi']).lower())
        for key in keys:
            if key in result and result[key]!=entry:raise ValueError('Conflicting precomputed paper alias')
            result[key]=entry
    return result

def public_abstract_sources(weekly, catalogue, candidates):
    """Finite source-matched public boards only; never project arbitrary caches."""
    from urllib.parse import urlsplit
    from week_precompute import text_hash
    rows=list((weekly or {}).get('items',[]))+list((catalogue or {}).get('items',[]))
    items=[]; aliases={}
    allowed_hosts={'pubmed.ncbi.nlm.nih.gov','europepmc.org','www.ebi.ac.uk','doi.org','dx.doi.org'}
    for row in rows:
        title=row.get('title'); abstract=row.get('abstract'); paper_id=row.get('paperID')
        pmid=str(row.get('pmid') or ''); doi=str(row.get('doi') or '').lower()
        if not isinstance(title,str) or not title.strip() or len(title)>1000 or not isinstance(abstract,str) or not abstract.strip() or len(abstract)>32000:
            raise ValueError('Public abstract snapshot text outside bounds')
        if not isinstance(paper_id,str) or paper_id != ('doi:'+doi if doi else 'pmid:'+pmid):
            raise ValueError('Public abstract snapshot paper identity invalid')
        if (pmid and not re.fullmatch(r'[0-9]{1,9}',pmid)) or (doi and not re.fullmatch(r'10\.\d{4,9}/[^\s\x00-\x1f\x7f]+',doi)) or not (pmid or doi):
            raise ValueError('Public abstract snapshot identifier invalid')
        if row.get('sourceHash')!=text_hash(title,abstract):raise ValueError('Public abstract snapshot hash mismatch')
        url=row.get('abstractSourceUrl') or ''; parsed=urlsplit(url)
        if parsed.scheme!='https' or parsed.hostname not in allowed_hosts or parsed.username or parsed.password or parsed.port not in (None,443):
            raise ValueError('Public abstract snapshot source URL invalid')
        matches=[q for q in candidates if (pmid and str(q.get('pmid') or '')==pmid) or (doi and str(q.get('doi') or '').lower()==doi)]
        if any(q.get('title')!=title or (pmid and q.get('pmid') and str(q['pmid'])!=pmid) or (doi and q.get('doi') and str(q['doi']).lower()!=doi) for q in matches):
            raise ValueError('Public abstract snapshot candidate identity conflict')
        journals={q.get('cleanJournal') or q.get('journal') or '' for q in matches}
        if len(journals)>1:raise ValueError('Public abstract snapshot journal conflict')
        journal=next(iter(journals),'')
        if not isinstance(journal,str) or len(journal)>2000:raise ValueError('Public abstract snapshot journal outside bounds')
        item={k:row.get(k,'') for k in ('paperID','title','abstract','sourceHash','abstractSource','abstractSourceUrl','date')}
        item.update(pmid=pmid,doi=doi,journal=journal)
        keys=[paper_id]+(['pmid:'+pmid] if pmid else [])+(['doi:'+doi] if doi else [])
        previous=[aliases[k] for k in keys if k in aliases]
        if previous:
            if any(x!=item for x in previous):raise ValueError('Conflicting public abstract snapshot alias')
            continue
        if len(items)>=96:raise ValueError('Public abstract snapshot count outside bounds')
        items.append(item)
        for key in keys:aliases[key]=item
    return {'schemaVersion':1,'scope':'published-public-abstract','items':items}

def public_health(source, pubmed, now, pubmed_fetch=None):
    from refresh_feeds import safe_url as sanitized_url
    from source_fallbacks import apply_pubmed_fetch, coverage, public_crossref_fallback, public_stale_feed
    out={k:v for k,v in source.items() if k in SOURCE_FIELDS}
    if 'responseUrl' in out:out['responseUrl']=sanitized_url(safe_url(out['responseUrl']))
    if 'excludedItems' in out:
        out['excludedItems']={k:v for k,v in out['excludedItems'].items()
                              if k in {'undated','future','olderThan14Days','unclassifiedOrInvalid'} and type(v) is int and v>=0}
    out['pubmedFallback']=apply_pubmed_fetch(coverage(source,pubmed,now), pubmed_fetch)
    crossref_fb=public_crossref_fallback(source.get('crossrefFallback'))
    if crossref_fb:out['crossrefFallback']=crossref_fb
    stale_fb=public_stale_feed(source.get('staleFeed'))
    if stale_fb:out['staleFeed']=stale_fb
    return out

def make_archive(candidates,library):
    """Keep checked articles readable after they leave the rolling radar."""
    path=ROOT/'data/curated-archive.json'
    previous=load('data/curated-archive.json').get('papers',[]) if path.exists() else []
    pool={str(p.get('doi') or p.get('id')).lower():p for p in previous+library+candidates}
    editorial=load('editorial/source_checked_drafts.json')
    keys=[article_key(d) for d in editorial['articles']]
    if len(keys)!=len(set(keys)):raise ValueError('Duplicate editorial article identity')
    # A latest-edition-only replacement must not silently erase historical guides.
    checked_keys={str(d.get('doi') or d.get('id') or '').lower() for d in editorial['articles'] if d.get('source_checked') is True}
    old_keys={str(p.get('doi') or p.get('id') or '').lower() for p in previous if p.get('hasDraft') and (p.get('draftData') or {}).get('source_checked') is True}
    if old_keys-checked_keys:raise ValueError('Existing checked guides missing from editorial; explicit withdrawal required: '+','.join(sorted(old_keys-checked_keys)))
    archive=[]
    for draft in editorial['articles']:
        key=article_key(draft)
        date=publication_date(draft,key,legacy_guides())
        if not date:
            # Hold the last production build when a pending revision replaces
            # published history. Only an explicit withdrawal may remove it.
            if key in old_keys and draft.get('published') is not False and (draft.get('review') or {}).get('state')!='withdrawn':
                raise ValueError('Pending revision cannot replace published history: '+key)
            continue
        if not key or key not in pool:raise ValueError('Checked article has no archived metadata: '+key)
        p=dict(pool[key]);d=dict(draft)
        from enrich_metadata import classify_publisher, classify_clinical_tier, resolve_paper_journal, resolve_paper_study_design, resolve_topic_tags
        clean_j=resolve_paper_journal(p)
        p.update(cleanJournal=clean_j, publisher=classify_publisher(clean_j or p.get('journal'),p.get('url')), clinicalTier=classify_clinical_tier(clean_j or p.get('journal'),p.get('title',''),p.get('doi')), studyDesign=resolve_paper_study_design(p), tags=resolve_topic_tags(p, title=p.get('title',''), summary=p.get('summary','')))
        d['published']=date
        p.update(hasDraft=True,draftData=d);archive.append(public_paper(p))
    return archive

def content_status(candidates, health, archive, quicklooks, built_at):
    """Reader-facing dates describe evidence scope, never imply medical review."""
    def latest(values):
        return max((v for v in values if isinstance(v,str) and v),default=None)
    return {'release':RELEASE,'builtAt':built_at,'radarUpdatedAt':candidates.get('updatedAt'),
            'healthCheckedAt':health.get('checkedAt'),
            'guideLatestPublishedAt':latest((p.get('draftData') or {}).get('published') for p in archive),
            'quicklookLatestAt':latest(q.get('generatedAt') for q in quicklooks.values()),
            'guideCount':len(archive),'quicklookCount':len(quicklooks)}

def _titlekey(t):
    # Shared with merge_candidates: RSS "[Articles] X" and the PubMed row "X" are one paper.
    from resolve_dois import title_key
    return title_key(t)

_RADAR_JOURNAL_FIX={'Lancet (London, England)':'The Lancet','BMJ (Clinical research ed.)':'The BMJ'}

ABS_DAYS=30  # public bundle carries abstracts for the newest N days only; older ones load on demand

def make_radar(candidates,tz=None,corrections=None):
    tz=tz or {}
    """Compact 365-day PubMed title archive (radar 30/90/365-day views). Day-precision rows only."""
    path=ROOT/'data/radar-archive.json'
    if not path.exists():return None
    from enrich_metadata import clean_journal_name, classify_publisher, classify_clinical_tier, classify_study_design, resolve_topic_tags
    a=load('data/radar-archive.json')
    corrections=corrections if corrections is not None else load_corrections(ROOT)
    # Do not publish a metadata-only rebuild over an existing abstract archive.
    full_path=ROOT/'data/archive-full.json'
    if not full_path.is_file():raise ValueError('Full abstract cache missing; restore state before building the public archive')
    full=json.loads(full_path.read_text())
    abs_days=ABS_DAYS
    floor=(datetime.date.today()-datetime.timedelta(days=abs_days)).isoformat()
    absmap={}
    have=set()
    for p in candidates:
        if p.get('doi'):have.add(str(p['doi']).lower())
        if p.get('pmid'):have.add('pmid:'+str(p['pmid']))
        have.add(_titlekey(p.get('title')))
    pools={k:{} for k in ('jn','pub','tier','design','tag')}
    def idx(kind,val):
        d=pools[kind];return d.setdefault(val,len(d))
    rows=[];seen=set();date_bases={};publication_statuses={}
    for source_record in a.get('rows',[]):
        r=canonical_publication_date(source_record)
        if r.get('datePrecision')!='day':continue
        keys={r.get('doi') or '','pmid:'+r['pmid'],_titlekey(r['title'])}-{''}
        if keys&have or keys&seen:continue
        seen|=keys
        if str(r.get('doi') or '').strip().lower() in DATE_CORRECTIONS:
            date_bases[str(r['pmid'])]=r['dateBasis']
        j=r.get('journal','');url='https://doi.org/'+r['doi'] if r.get('doi') else ''
        cj=_RADAR_JOURNAL_FIX.get(clean_journal_name(j),clean_journal_name(j))
        f=full.get(str(r['pmid']),{})
        atext=' '.join((x.get('l','')+': ' if x.get('l') else '')+x.get('t','') for x in f.get('a',[]))
        pts=tuple(r.get('pubTypes',()))+tuple(f.get('pt',()))
        paper=dict(r,summary=atext,pubTypes=pts,
                   pubmedRelations=f.get('pubmedRelations',r.get('pubmedRelations',())))
        annotated=annotate_publication(paper, ROOT)
        if annotated.get('publicationStatus'):
            publication_statuses[str(r['pmid'])]=annotated['publicationStatus']
        if f.get('a') and r['date']>=floor:
            absmap[str(r['pmid'])]=[[x.get('l',''),x.get('t','')] for x in f['a']]
        rows.append([r['pmid'],r.get('doi',''),r['date'],idx('jn',cj),idx('pub',classify_publisher(j,url)),
                     idx('tier',classify_clinical_tier(j,r['title'],r.get('doi',''))),idx('design',annotated['studyDesign']),
                     [idx('tag',t) for t in resolve_topic_tags(dict(paper,id='pmid:'+str(r['pmid'])))],r['title']])
    if not rows:return None
    lists={k:[v for v,_ in sorted(d.items(),key=lambda kv:kv[1])] for k,d in pools.items()}
    return {'v':1,'updatedAt':a.get('updatedAt'),'windowDays':a.get('windowDays'),'source':a.get('source'),**lists,'abs':absmap,'zh':{str(r[0]):corrected_title({'pmid':r[0],'doi':r[1],'title':r[8]},tz['pmid:%s'%r[0]],corrections) for r in rows if 'pmid:%s'%r[0] in tz},'rows':rows,
            **({'dateBases':date_bases} if date_bases else {}),
            **({'publicationStatuses':publication_statuses} if publication_statuses else {})}

SITE_URL='https://learn.dryz.info/'
FEED_DAYS=7

def make_feed(items,quicklooks,built_at,days=FEED_DAYS):
    """RSS 2.0 of recent daily picks, for feed readers and chat bots. Labels say what is machine-made."""
    from xml.sax.saxutils import escape
    import email.utils
    picks=sorted((q for q in items if q.get('autoPick')),key=lambda q:(q['autoPick']['d'],-q['autoPick']['r']),reverse=True)
    cut=(datetime.date.fromisoformat(picks[0]['autoPick']['d'])-datetime.timedelta(days=days-1)).isoformat() if picks else ''
    rows=[]
    for q in picks:
        if q['autoPick']['d']<cut:break
        link=safe_url(q.get('url')) or ('https://doi.org/'+q['doi'] if q.get('doi') else SITE_URL)
        key=str(q.get('doi') or '').lower() or 'pmid-'+str(q.get('pmid') or '')
        ql=quicklooks.get(key) or {}
        zh=ql.get('title_zh') or q.get('titleZh') or ''
        title=(zh+' | '+q['title']) if zh else q['title']
        parts=[q.get('cleanJournal') or q.get('journal') or '',(q.get('date') or '')[:10]]
        body='<p>'+escape(' · '.join(x for x in parts if x))+'</p>'
        if zh:body+='<p>'+escape(q['title'])+'（中文题名为机器翻译）</p>'
        if ql.get('one_line'):body+='<p>AI 速览（未经人工核对）：'+escape(ql['one_line'])+'</p>'
        if ql.get('why_read'):body+='<p>为什么读：'+escape(ql['why_read'])+'</p>'
        if not ql.get('one_line') and q.get('summary'):
            text=q['summary'].strip()
            body+='<p>'+escape(text[:400]+('…' if len(text)>400 else ''))+'</p>'
        body+='<p>规则自动精选，非医学审查。</p>'
        when=datetime.datetime.fromisoformat(q['autoPick']['d']+'T08:00:00+08:00')
        rows.append('<item><title>'+escape(title)+'</title><link>'+escape(link)+'</link><guid isPermaLink="false">xinzhi-'+escape(str(q.get('id')))+'</guid>'
                    '<pubDate>'+email.utils.format_datetime(when)+'</pubDate><description>'+escape(body)+'</description></item>')
    updated=email.utils.format_datetime(datetime.datetime.fromisoformat(built_at))
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>心知 · 每日精选</title>'
            '<link>'+SITE_URL+'</link><description>心血管与 AI 医疗每日精选（规则自动精选；AI 速览与机器翻译未经人工核对）</description>'
            '<language>zh-CN</language><lastBuildDate>'+updated+'</lastBuildDate>'+''.join(rows)+'</channel></rss>\n')

RADAR_INLINE_DAYS=21  # rows this recent ship in public.js; the rest load on demand from radar.js

def make_404_page():
    return """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>页面未找到 · 心知</title>
</head>
<body>
  <main>
    <h1>404 · 页面未找到</h1>
    <p>此页面不存在或已移动。</p>
    <p><a href="/">返回心知首页</a></p>
  </main>
</body>
</html>
"""

def make_sitemap(built_at):
    lastmod=datetime.datetime.fromisoformat(built_at).date().isoformat()
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://learn.dryz.info/</loc><lastmod>{lastmod}</lastmod></url>
</urlset>
"""

def split_radar(radar,today=None):
    """Recent rows stay in the first-load bundle (radar default 14-day view and badges);
    the 365-day remainder becomes radar.js, fetched only for longer ranges or searches."""
    if not radar:return None,None
    today=today or datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date()
    cut=(today-datetime.timedelta(days=RADAR_INLINE_DAYS)).isoformat()
    tables={k:radar[k] for k in ('v','updatedAt','windowDays','source','jn','pub','tier','design','tag') if k in radar}
    def part(rows):
        ids={str(r[0]) for r in rows}
        out={**tables,'rows':rows}
        for k in ('abs','zh','dateBases','publicationStatuses'):
            if k in radar:out[k]={i:v for i,v in radar[k].items() if i in ids}
        return out
    return part([r for r in radar['rows'] if r[2]>=cut]),part([r for r in radar['rows'] if r[2]<cut])

def validate_public(text):
    forbidden=(r'/Users/',r'/home/',r'(?i)[A-Z]:\\(?:Users|Documents)\\',r'(?i)"(?:api_key|admin_token|password|client_secret)"\s*:',r'\.local/',
               r'(?i)deep-reading-input[/\\]')
    for pattern in forbidden:
        if re.search(pattern,text):raise ValueError('Public build contains a private field or path')


def minify_app_source(root):
    try:
        import minify
    except ImportError as exc:
        raise ValueError('Public build requires tdewolff-minify; install requirements-ci.txt') from exc
    names = ('journal-metrics.js', 'citation-export.js', 'journal-tiers.js', 'app.js')
    # The code follows data assignments in the published script, outside a directive prologue.
    source = '\n;\n'.join(['', *((root / name).read_text(encoding='utf-8') for name in names)])
    validate_public(source)
    return minify.string('application/javascript', source)


def main():
    require_fresh_sources(ROOT)  # app.js / edge/_worker.js must match their src parts
    if next(DEST.rglob(INPUT_NAME), None) is not None:
        raise ValueError('Public directory contains a private reading input')
    reading_file = ordinary_file(ROOT, 'data/deep-readings.json')
    if reading_file.exists() and reading_file.stat().st_nlink != 1:
        raise ValueError('Public reading store must not be a hardlink')
    build_before = provenance(ROOT)
    inputs_before = build_before['inputs']
    legacy_guides()  # Required publication registry, even when article lists are empty.
    checked_records(str(ROOT))  # Missing official-status evidence blocks a complete release.
    DEST.mkdir(exist_ok=True)
    extra=[rel for rel in published_files(DEST) if not is_published_file(rel) and rel not in OBSOLETE_PUBLIC]
    if extra:raise ValueError('Unexpected public files: '+','.join(extra))
    c=load('data/candidates.json');l=load('data/library.json');h=load('data/source-health.json')
    require_snapshot(l, ROOT)
    # Old state may predate the reviewed publisher correction. Correct before
    # archive selection and public ordering without changing approved library rows.
    c['items']=sorted((canonical_publication_date(p) for p in c['items']),
                      key=lambda p:p.get('date') or '',reverse=True)
    archive=make_archive(c['items'],l['papers'])
    editorial_drafts={article_key(d):d for d in load('editorial/source_checked_drafts.json')['articles']}
    library={'generatedAt':l.get('generatedAt'),'papers':[public_paper(p,editorial_drafts) for p in l['papers']]}
    library['papers'],library_quality=project_public_library(library['papers'])
    # A download button exists only where the Worker can find exactly one usable file in the private index
    # (hashed snapshot in config/pdf_index_keys.json); the same ids feed the Worker's allowlist below.
    pdf_keys=pdf_identity.load_snapshot(ROOT)
    pdf_age=pdf_identity.snapshot_age_days(pdf_keys)
    if pdf_age>pdf_identity.STALE_AFTER_DAYS:print('PDF index snapshot is',pdf_age,'days old; run scripts/refresh_pdf_index_keys.py so newly indexed PDFs get a download button')
    library['pdfIds']=pdf_identity.downloadable_ids(library['papers'],pdf_keys,set(library_quality['pdfBindingHoldIds']))
    print('papers with a download button:',len(library['pdfIds']),'of',len(library['papers']))
    candidates={'updatedAt':c.get('updatedAt'),'windowDays':c.get('windowDays',14),'items':[public_paper(p,editorial_drafts) for p in c['items']]}
    pubmed=load('data/pubmed.json') if (ROOT/'data/pubmed.json').is_file() else {}
    now=datetime.datetime.now(datetime.timezone.utc)
    from source_fallbacks import public_crossref_fetch, public_pubmed_fetch
    pubmed_fetch=public_pubmed_fetch(h.get('pubmedFetch'))
    crossref_fetch=public_crossref_fetch(h.get('crossrefFetch'))
    health={'checkedAt':h.get('checkedAt'),'sources':[public_health(s,pubmed,now,h.get('pubmedFetch')) for s in h['sources']]}
    if pubmed_fetch:health['pubmedFetch']=pubmed_fetch
    if crossref_fetch:health['crossrefFetch']=crossref_fetch
    tz=json.loads((ROOT/'data/translations.json').read_text()) if (ROOT/'data/translations.json').exists() else {}
    corrections=load_corrections(ROOT)
    from week_precompute import editorial_title
    editorial_titles=load('editorial/public_title_translations.json') if (ROOT/'editorial/public_title_translations.json').exists() else {'entries':{}}
    from resolve_dois import translation_title_key
    def zhkey(q):return tz.get('pmid:%s'%q.get('pmid')) or tz.get('doi:%s'%str(q.get('doi') or '').lower()) or (tz.get(translation_title_key(q.get('title'))) if not q.get('doi') and not q.get('pmid') else None)
    for q in candidates['items']+library['papers']:
        z=zhkey(q) or ('' if q.get('titleZh') else editorial_title(q,editorial_titles))
        if z:q['titleZh']=z
        if q.get('titleZh'):q['titleZh']=corrected_title(q,q['titleZh'],corrections)
    mp=ROOT/'data/media.json'
    if mp.exists():
        mm=json.loads(mp.read_text()).get('matches',{});nm=0
        for q in candidates['items']+library['papers']:
            m=mm.get(q.get('id'))
            if m:q['media']=[{'s':x['s'],'t':x['t'],'u':x['u'],'w':x.get('w',1)} for x in m][:4];nm+=1
        print('papers with media coverage:',nm)
    pk=ROOT/'data/picks.json'
    if pk.exists():
        from abstract_quality import readable_abstract
        picks=json.loads(pk.read_text());byid={q.get('id'):q for q in candidates['items']}
        for d,ids in picks.get('daily',{}).items():
            for i,x in enumerate(ids):
                if x in byid and readable_abstract(byid[x]):byid[x]['autoPick']={'d':d,'r':i+1}
        for i,x in enumerate(picks.get('weekly',[])):
            if x in byid and readable_abstract(byid[x]):byid[x]['weeklyPick']=i+1;byid[x]['weeklyAt']=picks.get('updatedAt');byid[x]['weeklyCategory']={'心血管':'cardio','综合医学':'general','AI医疗':'aimed','AI前沿':'aitech'}.get(picks.get('weeklyCategories',{}).get(x))
        print('auto picks:',sum(1 for q in candidates['items'] if q.get('autoPick')),'weekly:',len(picks.get('weekly',[])))
    fullp=ROOT/'data/archive-full.json'
    if fullp.exists():
        full=json.loads(fullp.read_text());bydoi={str(v.get('d','')).lower():v for v in full.values() if v.get('d')}
        filled=0
        for q in candidates['items']:
            if q.get('abstractStatus') in {'non_abstract_metadata','unverified'}:continue
            if q.get('summary') or q.get('abstractSections'):continue
            v=full.get(str(q.get('pmid') or ''))or bydoi.get(str(q.get('doi') or '').lower())
            if v and v.get('a'):
                q['abstractSections']=[{'label':x.get('l',''),'text':x.get('t','')} for x in v['a']];filled+=1
        print('candidates filled from private store:',filled)
    from public_editorial_overlay import apply_board, current_catalog, load_board
    editorial_overlay=load_board(ROOT)
    weekly_raw=load('data/weekly-board.json') if (ROOT/'data/weekly-board.json').exists() else None
    weekly=public_weekly_board(apply_board(weekly_raw,editorial_overlay),corrections)
    # The strict rolling board remains capped at 30. The off-week catalogue
    # is bounded by the exact reviewed registry already loaded and source-matched.
    editorial_catalog=public_weekly_board(current_catalog(c['items'],editorial_overlay),corrections,
                                        maximum_rows=len(editorial_overlay['items']) if editorial_overlay else 0)
    prepared=pregenerated_map(editorial_catalog)
    prepared.update(pregenerated_map(weekly))
    if weekly:
        byid={q['id']:q for q in candidates['items']}
        for q in candidates['items']:
            for field in ('weeklyPick','weeklyAt','weeklyCategory'):q.pop(field,None)
        for row in weekly['items']:
            if row['id'] not in byid:raise ValueError('Weekly board paper missing from current candidates')
            q=byid[row['id']]
            q.update(title=row['title'],doi=row.get('doi',''),pmid=row.get('pmid',''),weeklyPick=row['rank'],weeklyAt=weekly['generatedAt'],weeklyCategory={'心血管':'cardio','综合医学':'general','AI医疗':'aimed','AI前沿':'aitech'}[row['category']],date=row['date'],datePrecision='day',dateBasis='Europe PMC firstPublicationDate' if row['abstractSource']=='Europe PMC' else q.get('dateBasis'),summary=row['abstract'],abstractSections=[])
            if row['titleZh']:q['titleZh']=row['titleZh']
            else:q.pop('titleZh',None)  # Do not revive a legacy title rejected by the board's source checks.
    radar=make_radar(c['items'],tz,corrections)
    ql=load('data/quicklooks.json').get('items',{}) if (ROOT/'data/quicklooks.json').exists() else {}
    ql={k:public_quicklook(val) for k,val in ql.items()}
    from week_precompute import public_abstract as public_source_abstract
    correction_dois={e['doi'] for e in corrections['entries'] if e.get('quicklookCorrections')}
    correction_sources={str(p.get('doi') or '').lower():{**p,**(public_source_abstract(p) or {'abstract':''})}
                        for p in c['items'] if str(p.get('doi') or '').lower() in correction_dois}
    ql=corrected_quicklook_map(ql,correction_sources,corrections)
    if weekly:
        from week_precompute import validate as validate_week_task
        for row in weekly['items']:
            key=row.get('doi') or 'pmid-'+str(row.get('pmid'))
            if key in ql:
                try:validate_week_task('quicklook',ql[key],row)
                except ValueError:ql.pop(key)  # Preserve original cache; hide stale evidence from this board.
    from title_translation_hold import (load_ledger, save_ledger, partition, paper_key,
                                        seen_times, weekly_coverage, alert_rows)
    times={**seen_times(c['items']), **seen_times(l['papers'])}
    ledger=load_ledger(ROOT)
    candidates['items'],held_c,legacy_c,ledger=partition(candidates['items'],now,ledger,times)
    library_keys={paper_key(p) for p in library['papers'] if paper_key(p)}
    library['papers'],held_l,legacy_l,ledger=partition(library['papers'],now,ledger,times,legacy_keys=library_keys)
    library['pdfIds']=pdf_identity.downloadable_ids(library['papers'],pdf_keys,set(library_quality['pdfBindingHoldIds']))
    held_w,legacy_w,held_cat,legacy_cat,held_r,legacy_r=[],[],[],[],[],[]
    if weekly:
        weekly['items'],held_w,legacy_w,ledger=partition(weekly['items'],now,ledger,times)
        weekly['coverage']=weekly_coverage(weekly['items'])
    if editorial_catalog:
        editorial_catalog['items'],held_cat,legacy_cat,ledger=partition(editorial_catalog['items'],now,ledger,times)
        editorial_catalog['coverage']=weekly_coverage(editorial_catalog['items'])
    prepared=pregenerated_map(editorial_catalog)
    prepared.update(pregenerated_map(weekly))
    if radar and radar.get('rows'):
        zhmap=radar.get('zh') or {}
        radar_papers=[{'pmid':row[0],'doi':row[1],'date':row[2],'title':row[8],'titleZh':zhmap.get(str(row[0])) or ''} for row in radar['rows']]
        kept_r,held_r,legacy_r,ledger=partition(radar_papers,now,ledger,times)
        kept_pmids={str(p.get('pmid') or '') for p in kept_r}
        radar['rows']=[row for row in radar['rows'] if str(row[0]) in kept_pmids]
        radar['zh']={str(r[0]):zhmap[str(r[0])] for r in radar['rows'] if str(r[0]) in zhmap}
    save_ledger(ROOT,ledger)
    def _uniq(rows):
        seen,out=set(),[]
        for row in rows:
            key=row.get('key') or row.get('doi') or row.get('id')
            if key in seen:
                continue
            seen.add(key)
            out.append(row)
        return out
    held_alerts=_uniq(alert_rows(held_c+held_l+held_w+held_cat+held_r))
    legacy_alerts=_uniq(alert_rows(legacy_c+legacy_l+legacy_w+legacy_cat+legacy_r))
    if held_alerts:
        print('TITLE TRANSLATION HOLD: %s papers kept off public lists until a qualified Chinese title exists'%len(held_alerts))
        for row in held_alerts:
            print('  %s  %s  %s'%(row['doi'] or row['id'] or row['key'], row['reason'], row['title']))
    if legacy_alerts:
        print('TITLE TRANSLATION ALERT: %s approved library papers remain visible without a Chinese title'%len(legacy_alerts))
        for row in legacy_alerts:
            print('  %s  %s  %s'%(row['doi'] or row['id'] or row['key'], row['reason'], row['title']))
    title_hold_counts={'titles_held':len(held_alerts),'titles_held_alerts':held_alerts,
                       'titles_legacy_missing_zh':len(legacy_alerts),'titles_legacy_missing_zh_alerts':legacy_alerts}
    built_at=datetime.datetime.now(datetime.timezone.utc).isoformat()
    status=content_status(candidates,health,archive,ql,built_at)
    metrics=public_registry(ROOT)
    readings,reading_shards=split_deep_readings(public_readings(load('data/deep-readings.json') if reading_file.exists() else None))
    radar_recent,radar_archive=split_radar(radar)
    radar_js=js('RADAR_ARCHIVE',radar_archive if radar else {'rows':[]})+'\n;window.XINZHI_RADAR_READY&&window.XINZHI_RADAR_READY();\n'
    data=dict(LIBRARY=library,FEEDS=candidates,SOURCE_HEALTH=health,CURATED=archive,QUICKLOOKS=ql,CONTENT_STATUS=status,JOURNAL_METRICS=metrics,DEEP_READINGS=readings,WEEKLY_BOARD=weekly,PREGENERATED=prepared,RADAR=radar_recent)
    sources = [minify_app_source(ROOT)]
    css = (ROOT / 'style.css').read_text(encoding='utf-8')
    assets,app_path,style_path=build_assets(data,radar_js,sources,css)
    # Reuse time only when all hashed assets match, even after restoring docs.
    from public_bundle import app_file, _global
    try:
        old_app=app_file(DEST)
        old_text=(DEST/old_app).read_text()
        old_time=_global(old_text,'CONTENT_STATUS')['builtAt']
        age=datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.fromisoformat(old_time.replace('Z','+00:00'))
        if datetime.timedelta(0) <= age < datetime.timedelta(hours=6):
            old_status={**status,'builtAt':old_time}
            trial_data={**data,'CONTENT_STATUS':old_status}
            trial,trial_app,trial_style=build_assets(trial_data,radar_js,sources,css)
            if trial_app==old_app and all((DEST/name).is_file() and (DEST/name).read_text()==content for name,content in trial.items()):
                built_at,status,assets,app_path,style_path=old_time,old_status,trial,trial_app,trial_style
    except (OSError, ValueError, KeyError, IndexError):
        pass
    public_index=re.sub(r'<script src="data/library\.js"></script>.*?<script src="app\.js"></script>','<script src="'+app_path+'"></script>',(ROOT/'index.html').read_text(),flags=re.DOTALL)
    public_index=public_index.replace('href="style.css"','href="'+style_path+'"')
    if 'data/library.js' in public_index or app_path not in public_index:raise ValueError('Script bundling failed')
    headers="""/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://www.ebi.ac.uk; script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
/icon.png
  Cache-Control: public, max-age=86400
/feed.xml
  Content-Type: application/xml; charset=utf-8
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/assets/*.js
  Content-Type: application/javascript; charset=utf-8
/assets/*.css
  Content-Type: text/css; charset=utf-8
/shards/*
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/javascript; charset=utf-8
"""
    for route in ('/', '/index.html', '/demo-reading.html'):
        headers+=route+'\n  Cache-Control: public, max-age=0, must-revalidate\n'
    worker=(ROOT/'edge/_worker.js').read_text()
    from github_oidc_keys import build_keys
    key_placeholder='const FULLTEXT_OIDC_BUILD_KEYS = {};'
    if worker.count(key_placeholder)!=1:raise ValueError('Public signing key placeholder missing')
    worker=worker.replace(key_placeholder,'const FULLTEXT_OIDC_BUILD_KEYS = '+json.dumps(build_keys(ROOT),separators=(',',':'))+';')
    placeholder='const PDF_LIBRARY = {};'
    if worker.count(placeholder)!=1:raise ValueError('PDF download allowlist placeholder missing')
    # A public DOI correction is not evidence for rebinding a private PDF.
    pdf_ids=set(library['pdfIds'])
    pdf_papers=[p for p in library['papers'] if p['id'] in pdf_ids and p['id'] not in library_quality['pdfBindingHoldIds']]
    worker=worker.replace(placeholder,'const PDF_LIBRARY = '+json.dumps(pdf_library_registry(pdf_papers),ensure_ascii=False,separators=(',',':'))+';')
    doi_placeholder='const DOI_ADJUDICATIONS = {};'
    if worker.count(doi_placeholder)!=1:raise ValueError('DOI adjudication placeholder missing')
    worker=worker.replace(doi_placeholder,'const DOI_ADJUDICATIONS = '+json.dumps(doi_adjudication_registry(),ensure_ascii=False,separators=(',',':'))+';')
    abstract_placeholder='const PUBLIC_ABSTRACT_SOURCES = /* public-abstract-sources */ null;'
    if worker.count(abstract_placeholder)!=1:raise ValueError('Public abstract snapshot placeholder missing')
    sources=public_abstract_sources(weekly,editorial_catalog,candidates['items'])
    worker=worker.replace(abstract_placeholder,'const PUBLIC_ABSTRACT_SOURCES = '+json.dumps(sources,ensure_ascii=False,separators=(',',':'))+';')
    scope_uncertain_placeholder='const SCOPE_UNCERTAIN_LIST = /* scope-uncertain-list */ null;'
    if worker.count(scope_uncertain_placeholder)!=1:raise ValueError('Scope uncertain list placeholder missing')
    hidden_ids,hidden_dois=load_topic_hide_filters(ROOT/'config/public_library_topic_hides.json')
    keep_dois=load_scope_keep_dois(ROOT/'config/public_library_scope_keeps.json')
    scope_uncertain=build_scope_uncertain_list(library['papers']+candidates['items'],pdf_ids=pdf_ids,hidden_ids=hidden_ids,hidden_dois=hidden_dois,keep_dois=keep_dois,generated_at=built_at)
    worker=worker.replace(scope_uncertain_placeholder,'const SCOPE_UNCERTAIN_LIST = '+json.dumps(worker_scope_uncertain_payload(scope_uncertain),ensure_ascii=False,separators=(',',':'))+';')
    files={
        'index.html':public_index,
        '404.html':make_404_page(),
        'robots.txt':'User-agent: *\nDisallow: /api/\nDisallow: /kb\nSitemap: https://learn.dryz.info/sitemap.xml\n',
        'sitemap.xml':make_sitemap(built_at),
        'feed.xml':make_feed(candidates['items'],ql,built_at),
        'demo-reading.html':(ROOT/'demo-reading.html').read_text(),
        '_worker.js':worker,
        '_headers':headers+"""/404
  Cache-Control: public, max-age=0, must-revalidate
/404.html
  Cache-Control: public, max-age=0, must-revalidate
/robots.txt
  Cache-Control: public, max-age=300, must-revalidate
  Content-Type: text/plain; charset=utf-8
/sitemap.xml
  Cache-Control: public, max-age=300, must-revalidate
  Content-Type: application/xml; charset=utf-8
""",
    }
    files.update(assets)
    for value in files.values():validate_public(value)
    payloads={name:value.encode('utf-8') for name,value in files.items()}
    for name,content in reading_shards.items():
        validate_public(content.decode('utf-8'))
        payloads[name]=content
    icon=(ROOT/'icon.png').read_bytes()
    if not icon.startswith(b'\x89PNG\r\n\x1a\n') or len(icon)>65536:raise ValueError('icon.png must be a small PNG')
    payloads['icon.png']=icon
    try:
        import brotli
    except ImportError:
        brotli=None
    for name in ('index.html',app_path,style_path,'icon.png'):
        raw=payloads[name]
        print('asset sizes',name,'raw',len(raw),'gzip(9)',len(gzip.compress(raw,compresslevel=9,mtime=0)),'brotli(11)',len(brotli.compress(raw,quality=11)) if brotli else 'unavailable')
    thresholds=asset_thresholds()
    size_warnings=asset_size_findings(payloads,thresholds)
    for line in size_warnings:print(line,file=sys.stderr)
    budget_report=check_first_screen_budget(payloads)
    if not budget_report['brotliAvailable']:
        print('first-screen budget: brotli module missing; skipped brotli(11) and checked gzip(9) only')
    print('first-screen budget',
          'data raw',budget_report['data']['raw'],
          'gzip(9)',budget_report['data']['gzip'],'/',budget_report['budgets']['dataGz'],
          'brotli(11)',budget_report['data']['br'] if budget_report['brotliAvailable'] else 'skipped','/',budget_report['budgets']['dataBr'],
          'total raw',budget_report['total']['raw'],
          'gzip(9)',budget_report['total']['gzip'],'/',budget_report['budgets']['totalGz'],
          'brotli(11)',budget_report['total']['br'] if budget_report['brotliAvailable'] else 'skipped','/',budget_report['budgets']['totalBr'])
    if input_hashes(ROOT) != inputs_before:raise ValueError('Build inputs changed during construction; rebuild public')
    for name in OBSOLETE_PUBLIC:
        old=ordinary_file(ROOT,'public/'+name)
        if old.exists():old.unlink()
    for name,value in payloads.items():
        path=DEST/name
        path.parent.mkdir(parents=True,exist_ok=True)
        path.write_bytes(value)
    remove_stale_shards(DEST,payloads)
    for path in (DEST/'assets').iterdir():
        if path.relative_to(DEST).as_posix() not in payloads:path.unlink()
    # Local generated assets use the same sanitized archive/quicklooks as the public build.
    archive_text=json.dumps({'papers':archive},ensure_ascii=False,indent=2)
    replace_unchanged_input(ROOT,'data/curated-archive.json',archive_text.encode('utf-8'),inputs_before['data/curated-archive.json'])
    (ROOT/'data/curated.js').write_text(js('CURATED',archive))
    (ROOT/'data/quicklooks.js').write_text(js('QUICKLOOKS',ql))
    # The receipt describes the bytes we constructed and validated, never replacements.
    manifest=[{'path':name,'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest()} for name,content in sorted(payloads.items())]
    assert PUBLIC<={p['path'] for p in manifest}==set(payloads)
    meta={'release':RELEASE,'createdAt':built_at,'files':manifest,'assetLimit':{**thresholds,'warnings':size_warnings},'contentStatus':status,'counts':{'radar':len(candidates['items']),'library':len(library['papers']),'checked_guides':len(archive),'ai_quicklooks_unchecked':len(ql),'radar_archive_titles':len(radar['rows']) if radar else 0,'titles_zh':len(tz),'weekly_board':len(weekly['items']) if weekly else 0,'weekly_precomputed':weekly['coverage'] if weekly else {},'deep_readings':len(readings['items']),'deep_readings_today':sum(p.get('publishedOn')==datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date().isoformat() for p in readings['items']),**title_hold_counts},'excludes':['PDFs','local paths','private notes','database','credentials'],'deployed':False}
    # curated-archive is both input and sanitized output; record its final bytes.
    build_after=provenance(ROOT)
    expected_inputs=dict(inputs_before)
    expected_inputs['data/curated-archive.json']=hashlib.sha256(archive_text.encode('utf-8')).hexdigest()
    if build_after['inputs']!=expected_inputs or build_after['codeSha']!=build_before['codeSha']:
        raise ValueError('Build inputs or checkout changed before completion; rebuild public')
    if set(published_files(DEST))!=set(payloads):
        raise ValueError('Public outputs changed before completion; rebuild public')
    for name,content in payloads.items():
        if ordinary_file(ROOT,'public/'+name).read_bytes()!=content:
            raise ValueError('Public output changed before completion: '+name)
    meta['buildProvenance']=build_after
    # Local audit only; the public allowlist does not include this report.
    (ROOT/'docs/public-library-quality-audit.json').write_text(json.dumps(library_quality,ensure_ascii=False,indent=2)+'\n')
    (ROOT/'docs/public-manifest.json').write_text(json.dumps(meta,ensure_ascii=False,indent=2))
    print(json.dumps({'built':len(manifest),'release':meta['release'],'counts':meta['counts']},ensure_ascii=False))
if __name__=='__main__':main()
