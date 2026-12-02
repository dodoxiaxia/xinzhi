#!/usr/bin/env python3
"""Build the supplemental catalogue's added-time index, one KV page per request.

Dry-run unless --apply. Dry-run reads records and full-text jobs and writes nothing.
--apply writes firstAvailableAt (only where it is missing) and one index key per record.
It needs XINZHI_METADATA_BACKFILL_TOKEN, the same fallback-role token as the metadata backfill.
"""

import argparse
from collections import Counter
import json
import os
import sys
import time
from urllib.request import Request, urlopen


SITE = 'https://learn.dryz.info'
ENDPOINT = SITE + '/api/machine/added-backfill'


def request_json(url, body, token):
    request = Request(url, data=json.dumps(body).encode(), headers={
        'Accept': 'application/json', 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
    with urlopen(request, timeout=60) as response:
        data = json.loads(response.read(2 * 1024 * 1024))
    if not isinstance(data, dict) or data.get('ok') is not True or not isinstance(data.get('results'), list):
        raise ValueError('invalid_response')
    return data


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Write the index. Without this flag nothing is written.')
    args = parser.parse_args(argv)
    token = os.environ.get('XINZHI_METADATA_BACKFILL_TOKEN', '')
    if not token:
        parser.error('set XINZHI_METADATA_BACKFILL_TOKEN (the existing fallback-role token)')
    counts, reads, writes, cursor, pages = Counter(), 0, 0, '', 0
    samples = []
    try:
        while True:
            page = request_json(ENDPOINT, {'apply': args.apply, **({'cursor': cursor} if cursor else {})}, token)
            pages += 1
            reads += page.get('reads') or 0
            writes += page.get('writes') or 0
            for row in page['results']:
                counts[row['result']] += 1
                if row['result'] in ('would_set_first_available', 'set_first_available') and len(samples) < 5:
                    samples.append({key: row[key] for key in ('doi', 'result', 'firstAvailableAt', 'source') if key in row})
            cursor = page.get('cursor') or ''
            if page.get('complete') or not cursor:
                break
            time.sleep(0.25)
    except (OSError, ValueError, KeyError) as error:
        print('Scan interrupted. HTTP status or error type:', getattr(error, 'code', type(error).__name__), file=sys.stderr)
        counts['interrupted'] += 1
    print(json.dumps({'mode': 'apply' if args.apply else 'preview', 'pages': pages, 'reads': reads, 'writes': writes,
                      'counts': counts, 'samples': samples}, ensure_ascii=False, indent=2))
    return int(bool(counts['interrupted']))


if __name__ == '__main__':
    sys.exit(main())
