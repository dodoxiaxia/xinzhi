// ==== edge/src/01c-library-added.js · Catalogue index ordered by first-available / catalogued time ====
// Keys are library:added:<9999999999999 - ms, 13 digits>:<doi>. KV lists keys in ascending order, so the newest comes first.
// A record's time is firstAvailableAt (written once, when its full text first becomes downloadable), else ingestedAt.
// The paper record stays authoritative: listing drops index keys whose time no longer matches the record.
const LIBRARY_ADDED_PREFIX = 'library:added:';
const LIBRARY_ADDED_META_KEY = 'library:added-index:meta';
const LIBRARY_ADDED_MAX_MS = 9999999999999;

function libraryAddedTime(paper) {
  const ms = Date.parse(paper && (paper.firstAvailableAt || paper.ingestedAt) || '');
  return Number.isSafeInteger(ms) && ms > 0 && ms < LIBRARY_ADDED_MAX_MS ? ms : 0;
}
function libraryAddedKey(doi, ms) {
  return LIBRARY_ADDED_PREFIX + String(LIBRARY_ADDED_MAX_MS - ms).padStart(13, '0') + ':' + doi;
}
function libraryAddedParse(name) {
  const match = typeof name === 'string' && /^library:added:(\d{13}):(.+)$/.exec(name);
  const ms = match ? LIBRARY_ADDED_MAX_MS - Number(match[1]) : 0;
  return match && ms > 0 && libraryDoi(match[2]) === match[2] ? { doi:match[2], ms } : null;
}
// A failed index write must not fail a save whose record is already written; the backfill re-creates missing keys.
async function libraryAddedIndex(kv, previous, paper) {
  const ms = libraryAddedTime(paper), before = libraryAddedTime(previous);
  try {
    if (ms) await kv.put(libraryAddedKey(paper.doi, ms), '1');
    if (before && before !== ms) await kv.delete(libraryAddedKey(paper.doi, before));
  } catch (error) { console.warn('library added index: write skipped'); }
}
async function libraryAddedPage(env, limit, cursor) {
  let listing; try { listing = await env.QL_KV.list({ prefix:LIBRARY_ADDED_PREFIX, limit, ...(cursor ? { cursor } : {}) }); } catch { libraryFail('library_storage', 503); }
  if (!listing || !Array.isArray(listing.keys) || listing.keys.length > 20) libraryFail('library_storage', 503);
  const entries = listing.keys.map(key => libraryAddedParse(key && key.name)).filter(Boolean);
  const papers = (await Promise.all(entries.map(async entry => {
    const paper = await libraryPublicPaper(env, LIBRARY_PREFIX + entry.doi, entry.doi);
    return paper && libraryAddedTime(paper) === entry.ms ? paper : null;
  }))).filter(Boolean);
  const meta = await libraryGet(env.QL_KV, LIBRARY_ADDED_META_KEY);
  const more = !listing.list_complete && typeof listing.cursor === 'string';
  return { papers, more, cursor:listing.cursor, indexComplete:!!(meta && meta.version === 1 && meta.completedAt) };
}
async function libraryAddedJobTime(kv, doi) {
  let reads = 0;
  for (const [prefix, source] of [[MUSE_JOB_PREFIX, 'muse_job'], [GROK_JOB_PREFIX, 'grok_job'], [FULLTEXT_JOB_PREFIX, 'fulltext_job']]) {
    reads += 1;
    const job = await libraryGet(kv, prefix + doi);
    if (job && job.doi === doi && job.state === 'available' && Number.isSafeInteger(job.updatedAt) && job.updatedAt > 0 && job.updatedAt < LIBRARY_ADDED_MAX_MS) {
      return { at:new Date(job.updatedAt).toISOString(), source, reads };
    }
  }
  return { reads };
}
// Backfill for records written before the index existed. Dry run unless apply:true; one call handles one KV list page of 20.
// For a downloadable record without firstAvailableAt, the time comes from the full-text job's last update while it was
// available; this equals the first availability unless the PDF was later replaced.
async function handleLibraryAddedBackfill(request, env) {
  try {
    if (request.method !== 'POST' || new URL(request.url).search) libraryFail('machine_bad_request', 405);
    await machineAuthorize(request, env, 'metadata-backfill');
    const input = await fulltextReadJson(request, 4096, 'machine_bad_request');
    if (Object.keys(input).some(key => !['cursor','apply'].includes(key)) || (Object.hasOwn(input, 'apply') && typeof input.apply !== 'boolean')
        || (Object.hasOwn(input, 'cursor') && (typeof input.cursor !== 'string' || !input.cursor || input.cursor.length > 2000 || /[\x00-\x1f]/.test(input.cursor)))) libraryFail('machine_bad_request', 400);
    const apply = input.apply === true;
    let listing; try { listing = await env.QL_KV.list({ prefix:LIBRARY_PREFIX, limit:20, ...(input.cursor ? { cursor:input.cursor } : {}) }); } catch { libraryFail('library_storage', 503); }
    if (!listing || !Array.isArray(listing.keys) || listing.keys.length > 20) libraryFail('library_storage', 503);
    const results = [];
    let reads = 1, writes = 0;
    for (const entry of listing.keys) {
      const doi = typeof entry.name === 'string' && entry.name.startsWith(LIBRARY_PREFIX) ? entry.name.slice(LIBRARY_PREFIX.length) : '';
      if (!doi) continue;
      const key = LIBRARY_PREFIX + doi, record = await libraryGet(env.QL_KV, key), paper = libraryPaper(record, doi);
      reads += 1;
      if (!paper) { results.push({ doi, result:'invalid_record' }); continue; }
      const looked = !paper.firstAvailableAt && paper.fulltextStatus === 'available' ? await libraryAddedJobTime(env.QL_KV, doi) : null;
      if (looked) reads += looked.reads;
      const found = looked && looked.at ? looked : null;
      let target = found ? { ...paper, firstAvailableAt:found.at } : paper, result = found ? 'would_set_first_available' : 'would_index';
      if (apply && libraryAddedTime(target)) {
        if (found) {
          // Re-read so a save that happened since the first read keeps its own firstAvailableAt and PDF.
          const latestRecord = await libraryGet(env.QL_KV, key), latest = libraryPaper(latestRecord, doi);
          reads += 1;
          if (latest && !latest.firstAvailableAt && latest.fulltextStatus === 'available' && latestRecord.pdf.sha256 === record.pdf.sha256) {
            await libraryPut(env.QL_KV, key, JSON.stringify({ ...latestRecord, paper:{ ...latestRecord.paper, firstAvailableAt:found.at } }));
            writes += 1;
          } else target = latest || paper;
        }
        const ms = libraryAddedTime(target);
        if (ms) {
          await libraryPut(env.QL_KV, libraryAddedKey(doi, ms), '1');
          writes += 1;
          result = found && target.firstAvailableAt === found.at ? 'set_first_available' : 'indexed';
        }
      }
      if (!libraryAddedTime(target)) result = 'no_time';
      results.push({ doi, result, firstAvailableAt:target.firstAvailableAt || '', ingestedAt:paper.ingestedAt, ...(found ? { source:found.source } : {}) });
    }
    const complete = !!listing.list_complete || typeof listing.cursor !== 'string';
    if (apply) {
      if (complete) { await libraryPut(env.QL_KV, LIBRARY_ADDED_META_KEY, JSON.stringify({ version:1, completedAt:new Date().toISOString() })); writes += 1; }
      libraryCatalogCache.clear();
    }
    return json({ ok:true, apply, results, reads, writes, complete, ...(!complete ? { cursor:listing.cursor } : {}) });
  } catch (error) { return machineError(error); }
}
