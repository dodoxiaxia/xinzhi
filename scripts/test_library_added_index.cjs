'use strict';
const assert = require('node:assert/strict');
const {harness, hash, error, record, seed} = require('./test_doi_library_worker.cjs');

const base = 'https://learn.dryz.info';
const fallback = 'synthetic_fallback_token_0123456789abc';
const downloader = 'synthetic_downloader_token_0123456789ab';
const MAX = 9999999999999;

function addedKey(doi, iso) { return 'library:added:' + String(MAX - Date.parse(iso)).padStart(13, '0') + ':' + doi; }
function post(h, body, token = fallback) {
  return h.context.worker.fetch(new Request(base + '/api/machine/added-backfill', {
    method: 'POST', headers: {'content-type': 'application/json', ...(token ? {authorization: 'Bearer ' + token} : {})}, body: JSON.stringify(body)
  }), h.env);
}
function paper(doi, ingestedAt, status = 'available', extra = {}) {
  const value = record(status);
  value.paper = {...value.paper, doi, id: 'doi-' + hash(doi).slice(0, 16), ingestedAt, ...extra};
  return value;
}

async function run() {
  const h = harness({clock: {now: Date.parse('2026-11-30T00:00:00.000Z')}});
  h.env.MACHINE_TOKENS = JSON.stringify([{id: 'fallback', role: 'fallback', token: fallback}, {id: 'downloader', role: 'downloader', token: downloader}]);
  const acquired = await h.request('/api/acquire');
  assert.equal(acquired.status, 200);
  const stored = JSON.parse(h.values.get('library:paper:10.1000/exact'));
  assert.equal(stored.paper.firstAvailableAt, '2026-11-30T00:00:00.000Z');
  assert.equal(h.values.get(addedKey('10.1000/exact', stored.paper.firstAvailableAt)), '1');
  const writes = h.writes.length;
  const again = await h.request('/api/acquire');
  assert.equal((await again.json()).cached, true);
  assert.equal(h.writes.length, writes, 'a repeat download must not refresh firstAvailableAt or the index');
  assert.equal(JSON.parse(h.values.get('library:paper:10.1000/exact')).paper.firstAvailableAt, '2026-11-30T00:00:00.000Z');

  const sorted = await (await h.request('/api/library', {method: 'GET', query: 'sort=added-desc'})).json();
  assert.equal(sorted.sort, 'added-desc');
  assert.equal(sorted.indexComplete, false);
  assert.deepEqual(sorted.papers.map(item => item.doi), ['10.1000/exact']);
  assert.equal(sorted.papers[0].firstAvailableAt, '2026-11-30T00:00:00.000Z');
  await error(await h.request('/api/library', {method: 'GET', query: 'sort=date-desc'}), 400, 'library_bad_doi');

  const older = '10.1000/older', newer = '10.1000/newer';
  const olderRecord = paper(older, '2026-10-01T00:00:00.000Z');
  const newerRecord = paper(newer, '2026-11-01T00:00:00.000Z');
  newerRecord.paper.firstAvailableAt = undefined;
  h.values.set('library:paper:' + older, JSON.stringify(olderRecord));
  h.values.set('library:paper:' + newer, JSON.stringify(newerRecord));
  h.values.set('library:muse-job:' + newer, JSON.stringify({version: 1, id: '00000000-0000-4000-8000-000000000001', doi: newer, state: 'available', updatedAt: Date.parse('2026-12-01T00:00:00.000Z')}));
  h.values.set(addedKey(older, '2026-09-01T00:00:00.000Z'), '1');
  await error(await post(h, {apply: true}, ''), 401, 'machine_unauthorized');
  await error(await post(h, {apply: true}, downloader), 403, 'machine_forbidden');
  await error(await post(h, {apply: true, doi: older}), 400, 'machine_bad_request');
  const preview = await (await post(h, {})).json();
  assert.equal(preview.apply, false);
  assert.equal(preview.writes, 0);
  assert.equal(h.values.has('library:added-index:meta'), false);
  assert.equal(JSON.parse(h.values.get('library:paper:' + newer)).paper.firstAvailableAt, undefined);

  let cursor = '', seen = [];
  for (let page = 0; page < 5; page++) {
    const applied = await (await post(h, {apply: true, ...(cursor ? {cursor} : {})})).json();
    seen.push(...applied.results.map(row => row.result + ':' + row.doi));
    if (applied.complete) { cursor = ''; break; }
    cursor = applied.cursor;
  }
  assert.equal(cursor, '');
  assert(seen.includes('set_first_available:' + newer), seen.join(','));
  assert(seen.includes('indexed:' + older));
  assert.equal(JSON.parse(h.values.get('library:paper:' + newer)).paper.firstAvailableAt, '2026-12-01T00:00:00.000Z');
  assert.equal(JSON.parse(h.values.get('library:paper:' + older)).paper.firstAvailableAt, undefined);
  assert.equal(h.values.get(addedKey(newer, '2026-12-01T00:00:00.000Z')), '1');
  assert.equal(JSON.parse(h.values.get('library:added-index:meta')).version, 1);

  const order = await (await h.request('/api/library', {method: 'GET', query: 'sort=added-desc&limit=20'})).json();
  assert.equal(order.indexComplete, true);
  assert.deepEqual(order.papers.map(item => item.doi), [newer, '10.1000/exact', older]);
  assert.equal(order.papers.length, 3, 'a stale index key is not a second row');

  const repeat = await (await post(h, {apply: true})).json();
  assert(repeat.results.every(row => row.result === 'indexed'));
  assert.equal(JSON.parse(h.values.get('library:paper:' + newer)).paper.firstAvailableAt, '2026-12-01T00:00:00.000Z');
  console.log('library added index: firstAvailableAt, order and backfill checked');
}

run().catch(error => { console.error(error); process.exit(1); });
