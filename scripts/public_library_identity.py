"""Shared public-ID identity rules for the public library sync and apply steps.

Pure functions only: no network, no file reads or writes, no clock. The reviewed
quality pin tables are injected by the caller as a plain quality_policy dict
(see public_library_quality.quality_policy); this module never imports the
quality, apply or sync modules, so it cannot create an import cycle.

Matching decides which public ID a source record *may* belong to. This module
decides whether the bibliography proposed for an already published ID still
describes the same article. An existing public ID must never silently change to
another article.
"""
import hashlib
import json
import re
import unicodedata

IDENTITY_FIELDS = ('id', 'title', 'journal', 'doi', 'pmid')
DATE_FIELDS = ('date', 'datePrecision', 'dateBasis')
ACTIONS = ('unchanged', 'enrichment', 'approved_change', 'hold', 'reject')
APPROVAL_ACTIONS = ('approve_enrichment', 'approve_change', 'keep_previous')

OWNED = 'owned'
RESERVED = 'reserved'
MISBOUND = 'misbound'


class IdentityError(ValueError):
    """Fixed diagnostic codes only."""


def _text(value):
    return value if isinstance(value, str) else ('' if value is None else str(value))


def _doi(value):
    value = _text(value).strip()
    return re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)', '', value, flags=re.I).lower()


def _pmid(value):
    return _text(value).strip()


def identity_view(paper):
    paper = paper or {}
    return {'id': _text(paper.get('id')), 'title': _text(paper.get('title')),
            'journal': _text(paper.get('journal')), 'doi': _doi(paper.get('doi')),
            'pmid': _pmid(paper.get('pmid'))}


def _digest(payload):
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def identity_fingerprint(paper):
    """sha256 over canonical JSON of id/title/journal/doi/pmid."""
    return _digest(identity_view(paper))


def date_fingerprint(paper):
    paper = paper or {}
    return _digest({key: _text(paper.get(key)) for key in DATE_FIELDS})


def normalize_text(value):
    """Casefold, NFKC, punctuation-insensitive comparison key."""
    value = unicodedata.normalize('NFKC', _text(value)).casefold()
    value = ''.join(' ' if unicodedata.category(ch)[0] in 'PS' else ch for ch in value)
    return ' '.join(value.split())


def _tokens(value):
    key = normalize_text(value)
    words = set(key.split())
    if any(len(word) > 6 and not word.isascii() for word in words) or (len(words) <= 1 and len(key) > 6
                                                                       and not key.isascii()):
        compact = key.replace(' ', '')
        return {compact[i:i + 2] for i in range(max(len(compact) - 1, 1))} if compact else set()
    return words


def title_similarity(left, right):
    """Token Jaccard (character bigrams for CJK). A risk signal only, never an authorization."""
    a, b = _tokens(left), _tokens(right)
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _valid_id(value):
    return isinstance(value, str) and bool(value)


def build_identity_registry(previous_papers, quality_policy=None, retired_ids=()):
    """Index published identities plus reviewed pins and DOI relationships."""
    policy = quality_policy or {}
    papers = {}
    for paper in previous_papers or []:
        if isinstance(paper, dict) and _valid_id(paper.get('id')):
            papers[paper['id']] = dict(paper)
    registry = {'papers': papers, 'retired': set(retired_ids or ()), 'pins': {}, 'aliases': {},
                'owned': {}, 'reserved': {}, 'misbound': {}}
    for identifier, paper in papers.items():
        doi = _doi(paper.get('doi'))
        if doi:
            registry['owned'].setdefault(doi, set()).add(identifier)

    def pin(identifier, rule, titles=(), journals=(), dois=(), misbound=(), reserved=(), pmids=(),
            no_identifiers=False, hold_link=False):
        entry = registry['pins'].setdefault(identifier, {
            'rules': set(), 'titles': set(), 'journals': set(), 'dois': set(), 'misbound': set(),
            'reserved': set(), 'pmids': set(), 'noIdentifiers': False, 'holdLink': False})
        entry['rules'].add(rule)
        for key, values in (('titles', titles), ('journals', journals), ('dois', dois),
                            ('misbound', misbound), ('reserved', reserved), ('pmids', pmids)):
            entry[key].update(v for v in values if v is not None)
        entry['noIdentifiers'] = entry['noIdentifiers'] or no_identifiers
        entry['holdLink'] = entry['holdLink'] or hold_link

    for identifier, (title, journal) in (policy.get('navigation') or {}).items():
        pin(identifier, 'navigation', titles=[title], journals=[journal], no_identifiers=True)
    agentic = policy.get('agentic') or {}
    agentic_ids = list(agentic.get('ids') or ())
    for identifier in agentic_ids:
        old = (agentic.get('oldDois') or {}).get(identifier)
        pin(identifier, 'agentic', titles=[agentic.get('title'), agentic.get('fragment')],
            journals=['Lancet Digital Health'], dois=[old, agentic.get('doi')],
            reserved=[agentic.get('doi')], misbound=[old], pmids=['', agentic.get('pmid', '41966941')])
    for alias, (canonical, canonical_doi, title) in (policy.get('duplicates') or {}).items():
        pin(alias, 'duplicates', titles=[title])
        pin(canonical, 'duplicate_canonical', dois=[_doi(canonical_doi)])
        registry['aliases'][alias] = canonical
    holds = policy.get('pdfBindingHolds') or {}
    for identifier in holds:
        pin(identifier, 'pdf_binding_hold')
        current = _doi((papers.get(identifier) or {}).get('doi'))
        if current:
            pin(identifier, 'pdf_binding_hold', misbound=[current])
    for identifier, decision in (policy.get('doiReview') or {}).items():
        title, old_doi, journal = decision['original']
        if decision.get('action') == 'correct':
            pin(identifier, 'doi_review', titles=[title, decision.get('title')], journals=[journal],
                dois=[_doi(old_doi), _doi(decision.get('doi'))], misbound=[_doi(old_doi)],
                reserved=[_doi(decision.get('doi'))], pmids=[''])
        else:
            pin(identifier, 'doi_review', titles=[title], journals=[journal],
                dois=[_doi(old_doi), ''], pmids=[''], hold_link=True)
    for identifier, (doi, title, _category) in (policy.get('topicHides') or {}).items():
        pin(identifier, 'topic_hide', titles=[title], dois=[_doi(doi)])
    for identifier, (doi, pmid, _date) in (policy.get('onlineCorrections') or {}).items():
        pin(identifier, 'online_correction', dois=[_doi(doi)], pmids=['', pmid])

    for identifier, entry in registry['pins'].items():
        for doi in entry['reserved']:
            if doi:
                registry['reserved'].setdefault(doi, set()).add(identifier)
        for doi in entry['misbound']:
            if doi:
                registry['misbound'].setdefault(doi, set()).add(identifier)
    return registry


def pinned_rules(registry, identifier):
    entry = (registry or {}).get('pins', {}).get(identifier)
    return sorted(entry['rules']) if entry else []


def pinned_violations(proposed, registry, identifier):
    """Fixed reasons if proposed leaves the reviewed identity states of a pinned ID."""
    entry = (registry or {}).get('pins', {}).get(identifier)
    if not entry:
        return []
    view = identity_view(proposed)
    reasons = []
    if entry['titles'] and view['title'] not in entry['titles']:
        reasons.append('pinned_title_changed')
    if entry['journals'] and view['journal'] not in entry['journals']:
        reasons.append('pinned_journal_changed')
    if entry['dois'] and view['doi'] not in entry['dois']:
        reasons.append('pinned_doi_changed')
    if entry['pmids'] and view['pmid'] not in entry['pmids']:
        reasons.append('pinned_pmid_changed')
    if entry['noIdentifiers'] and (view['doi'] or view['pmid'] or _text((proposed or {}).get('url'))
                                   or _text((proposed or {}).get('date'))):
        reasons.append('pinned_navigation_identifier_added')
    return reasons


def doi_relationship(registry, doi, identifier):
    """Relationship of a DOI to one public ID: misbound / reserved / owned / None."""
    doi = _doi(doi)
    if not doi or not registry:
        return None
    if identifier in registry['misbound'].get(doi, ()):
        return MISBOUND
    if identifier in registry['reserved'].get(doi, ()):
        return RESERVED
    if identifier in registry['owned'].get(doi, ()):
        return OWNED
    return None


def doi_claimants(registry, doi):
    """Published IDs that own or have reserved this DOI (misbound holders excluded)."""
    doi = _doi(doi)
    if not doi or not registry:
        return set()
    misbound = set(registry['misbound'].get(doi, ()))
    owners = set(registry['owned'].get(doi, ())) - misbound
    return (owners | set(registry['reserved'].get(doi, ()))) - set(registry['retired'])


def reserved_owner(registry, doi):
    """Single still-published historical ID that reviewed rules reserve this DOI for."""
    doi = _doi(doi)
    if not doi or not registry:
        return None
    ids = set(registry['reserved'].get(doi, ())) - set(registry['retired'])
    return sorted(ids)[0] if len(ids) == 1 else None


def month_precision_invented(before, proposed):
    """True when a coarser published date was auto-completed to the first day/month."""
    old, new = _text((before or {}).get('date')), _text((proposed or {}).get('date'))
    if not old or not new or old == new:
        return False
    if len(old) == 7 and len(new) == 10 and new == old + '-01':
        return True
    if len(old) == 4 and new in (old + '-01', old + '-01-01'):
        return True
    return False


def _verdict(action, code, identifier, reasons=(), before=None, proposed=None, similarity=None):
    audit = {'id': identifier, 'action': action, 'code': code, 'reasons': sorted(set(reasons))}
    if before is not None:
        audit['beforeSha256'] = identity_fingerprint({**identity_view(before), 'id': identifier})
    if proposed is not None:
        audit['afterSha256'] = identity_fingerprint({**identity_view(proposed), 'id': identifier})
    if similarity is not None:
        audit['titleSimilarity'] = round(similarity, 3)
    if before is not None and proposed is not None:
        b, p = identity_view(before), identity_view(proposed)
        audit['changedFields'] = sorted(k for k in ('title', 'journal', 'doi', 'pmid') if b[k] != p[k])
    return {'action': action, 'code': code, 'audit': audit}


def _binds(approval, identifier, before_fp, after_fp):
    return (isinstance(approval, dict) and approval.get('id') == identifier
            and approval.get('beforeSha256') == before_fp and approval.get('afterSha256') == after_fp)


def classify_identity_change(before, proposed, registry=None, match_method=None, approval=None,
                             reviewed=False, identifier=None):
    """Decide whether proposed may replace before on an existing public ID.

    reviewed marks proposals from an existing reviewed channel (source-pinned
    official adjudication or owner-confirmed checksum migration); such channels
    still cannot override quality pins. Returns {'action', 'code', 'audit'}.
    """
    identifier = identifier or _text((before or {}).get('id'))
    b, p = identity_view(before), identity_view(proposed)
    b_fp = identity_fingerprint({**b, 'id': identifier})
    p_fp = identity_fingerprint({**p, 'id': identifier})
    similarity = title_similarity(b['title'], p['title'])
    date_hold = month_precision_invented(before, proposed)
    pin = (registry or {}).get('pins', {}).get(identifier)
    violations = pinned_violations(proposed, registry, identifier)
    same_identity = all(b[k] == p[k] for k in ('title', 'journal', 'doi', 'pmid'))

    def verdict(action, code, reasons=()):
        return _verdict(action, code, identifier, reasons, before, {**p, 'id': identifier}, similarity)

    bound = approval is not None and _binds(approval, identifier, b_fp, p_fp)
    if bound and approval.get('action') == 'keep_previous':
        return verdict('hold', 'identity_kept_by_review', ['reviewed_keep_previous'])
    approved = bound and approval.get('action') in ('approve_enrichment', 'approve_change')
    stale = approval is not None and not bound

    if same_identity and not date_hold:
        return verdict('unchanged', 'identity_unchanged')

    reasons = []
    if violations:
        reasons += ['pinned_identity_conflict', *violations]
    title_changed = normalize_text(b['title']) != normalize_text(p['title'])
    journal_changed = normalize_text(b['journal']) != normalize_text(p['journal'])
    if title_changed:
        reasons.append('title_changed')
        if similarity < 0.4:
            reasons.append('title_similarity_below_0_4')
        if journal_changed:
            reasons.append('title_and_journal_changed')
    elif b['title'] != p['title']:
        reasons.append('title_formatting_changed')
    doi_filled = False
    if b['doi'] and p['doi'] and b['doi'] != p['doi']:
        reasons.append('doi_rewritten')
    elif b['doi'] and not p['doi']:
        reasons.append('doi_removed')
    elif not b['doi'] and p['doi']:
        doi_filled = True
        reasons.append('doi_filled')
        if doi_claimants(registry, p['doi']) - {identifier}:
            reasons.append('doi_claimed_by_other_id')
    if b['pmid'] and p['pmid'] and b['pmid'] != p['pmid']:
        reasons.append('pmid_rewritten')
    elif not b['pmid'] and p['pmid']:
        reasons.append('pmid_filled')
    elif b['pmid'] and not p['pmid']:
        reasons.append('pmid_removed')
    if journal_changed:
        reasons.append('journal_changed')
    elif b['journal'] != p['journal']:
        reasons.append('journal_formatting_changed')
    if date_hold:
        reasons.append('date_precision_invented')
    if match_method:
        reasons.append('matched_by_' + str(match_method))

    if violations:
        return verdict('hold', 'pinned_identity_conflict', reasons + (['stale_approval'] if stale else []))

    # Reviewed corrected identity: the proposal equals a quality-approved state.
    if pin and 'doi_review' in pin['rules'] and p['doi'] and p['doi'] in pin['reserved'] and not date_hold:
        return verdict('approved_change', 'reviewed_corrected_identity', reasons)

    soft = {'title_formatting_changed', 'journal_formatting_changed', 'doi_filled', 'pmid_filled'}
    hard = [r for r in reasons if r not in soft and not r.startswith('matched_by_')]
    fills_ok = 'doi_claimed_by_other_id' not in reasons
    if not hard and fills_ok and not date_hold:
        if reviewed and (doi_filled or 'pmid_filled' in reasons or not reasons):
            return verdict('enrichment', 'safe_enrichment', reasons)
        return verdict('enrichment', 'safe_normalization' if not (doi_filled or 'pmid_filled' in reasons)
                       else 'safe_enrichment', reasons)
    if approved and not date_hold:
        return verdict('approved_change', 'approved_identity_change', reasons)
    if reviewed and not date_hold and 'doi_claimed_by_other_id' not in reasons:
        return verdict('approved_change', 'reviewed_channel_identity_change', reasons)
    if stale:
        reasons.append('stale_approval')
    if date_hold and not hard:
        return verdict('hold', 'date_precision_hold', reasons)
    if date_hold and set(hard) <= {'date_precision_invented'}:
        return verdict('hold', 'date_precision_hold', reasons)
    return verdict('hold', 'identity_change_requires_review', reasons)


def validate_identity_transition(before, after, approval=None, registry=None):
    """Check a state record that an approved record is about to overwrite.

    The approved snapshot is authoritative for its own IDs, and state may lag
    behind earlier approved corrections. Only a state record that looks like a
    different article (different strong identifier and unrelated title) and is
    not covered by an exactly bound approval is rejected.
    """
    identifier = _text((after or {}).get('id') or (before or {}).get('id'))
    if not before:
        return _verdict('unchanged', 'no_previous_state_record', identifier)
    verdict = classify_identity_change(before, after, registry, approval=approval, identifier=identifier)
    if verdict['action'] in ('unchanged', 'enrichment', 'approved_change'):
        return verdict
    b, a = identity_view(before), identity_view(after)
    strong_differs = ((b['doi'] and a['doi'] and b['doi'] != a['doi'])
                      or (b['pmid'] and a['pmid'] and b['pmid'] != a['pmid']))
    if strong_differs and title_similarity(b['title'], a['title']) < 0.4:
        return _verdict('reject', 'state_identity_discontinuous', identifier,
                        verdict['audit']['reasons'], before, after)
    return verdict


def validate_identity_graph(papers, registry=None, retired_ids=()):
    """Whole-library identity checks; returns a list of fixed-code problems."""
    problems = []
    registry = registry or {}
    retired = set(retired_ids or ()) | set(registry.get('retired', ()))
    by_id, dois, pmids = {}, {}, {}
    for paper in papers or []:
        identifier = paper.get('id') if isinstance(paper, dict) else None
        if not _valid_id(identifier) or identifier in by_id:
            problems.append({'code': 'duplicate_or_invalid_id', 'id': identifier})
            continue
        by_id[identifier] = paper
        if identifier in retired:
            problems.append({'code': 'retired_id_present', 'id': identifier})
    for identifier, paper in sorted(by_id.items()):
        view = identity_view(paper)
        if view['doi']:
            dois.setdefault(view['doi'], []).append(identifier)
        if view['pmid']:
            pmids.setdefault(view['pmid'], []).append(identifier)
        previous = registry.get('papers', {}).get(identifier)
        if previous is not None:
            before_v = pinned_violations(previous, registry, identifier)
            after_v = pinned_violations(paper, registry, identifier)
            if set(after_v) - set(before_v):
                problems.append({'code': 'pinned_identity_conflict', 'id': identifier,
                                 'reasons': sorted(set(after_v) - set(before_v))})
    for doi, ids in sorted(dois.items()):
        reserved = reserved_owner(registry, doi)
        if reserved and reserved not in ids and reserved in by_id:
            problems.append({'code': 'reserved_doi_claimed_by_other_id', 'doi': doi,
                             'ids': sorted(ids), 'reservedFor': reserved})
    for pmid, ids in sorted(pmids.items()):
        if len(ids) > 1:
            problems.append({'code': 'duplicate_pmid', 'pmid': pmid, 'ids': sorted(ids)})
    return problems


def load_identity_approvals(data):
    """Validate a parsed private identity-approval document."""
    if (not isinstance(data, dict) or set(data) != {'schemaVersion', 'decisions'}
            or type(data['schemaVersion']) is not int or data['schemaVersion'] != 1
            or not isinstance(data['decisions'], list)):
        raise IdentityError('identity_approvals_schema')
    approvals = {}
    fields = {'id', 'action', 'beforeSha256', 'afterSha256', 'reason', 'evidenceType'}
    for item in data['decisions']:
        if (not isinstance(item, dict) or set(item) != fields or item['action'] not in APPROVAL_ACTIONS
                or not _valid_id(item['id']) or item['id'] in approvals
                or any(not isinstance(item[k], str) or not re.fullmatch(r'[a-f0-9]{64}', item[k])
                       for k in ('beforeSha256', 'afterSha256'))
                or not isinstance(item['reason'], str) or not isinstance(item['evidenceType'], str)):
            raise IdentityError('identity_approvals_schema')
        approvals[item['id']] = dict(item)
    return approvals


def load_retirements(data):
    """Validate a parsed private retirement plan.

    {"schemaVersion": 1, "newlyRetiredIds": [sorted unique ids],
     "retiredIds": [cumulative sorted unique ids]?, "previousSnapshotSha256"?,
     "sourceCommit"?, "reasons": {id: code}?, "successors": {id: successorId}?}
    retiredIds defaults to newlyRetiredIds; prior tombstones = retiredIds - newlyRetiredIds.
    """
    required = {'schemaVersion', 'newlyRetiredIds'}
    optional = {'retiredIds', 'previousSnapshotSha256', 'sourceCommit', 'reasons', 'successors'}
    if (not isinstance(data, dict) or not required <= set(data) or not set(data) <= required | optional
            or type(data['schemaVersion']) is not int or data['schemaVersion'] != 1):
        raise IdentityError('retirements_schema')

    def ids(value):
        if (not isinstance(value, list) or any(not isinstance(v, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', v)
                                              for v in value) or value != sorted(set(value))):
            raise IdentityError('retirements_schema')
        return list(value)
    newly = ids(data['newlyRetiredIds'])
    cumulative = ids(data['retiredIds']) if 'retiredIds' in data else list(newly)
    if not set(newly) <= set(cumulative):
        raise IdentityError('retirements_schema')
    if 'previousSnapshotSha256' in data and (not isinstance(data['previousSnapshotSha256'], str)
                                             or not re.fullmatch(r'[a-f0-9]{64}', data['previousSnapshotSha256'])):
        raise IdentityError('retirements_schema')
    if 'sourceCommit' in data and (not isinstance(data['sourceCommit'], str)
                                   or not re.fullmatch(r'[a-f0-9]{40}', data['sourceCommit'])):
        raise IdentityError('retirements_schema')
    reasons = data.get('reasons', {})
    successors = data.get('successors', {})
    for mapping in (reasons, successors):
        if (not isinstance(mapping, dict) or any(not isinstance(k, str) or not isinstance(v, str)
                                                 for k, v in mapping.items())
                or not set(mapping) <= set(cumulative)):
            raise IdentityError('retirements_schema')
    return {'newlyRetiredIds': newly, 'retiredIds': cumulative,
            'priorRetiredIds': sorted(set(cumulative) - set(newly)),
            'previousSnapshotSha256': data.get('previousSnapshotSha256'),
            'sourceCommit': data.get('sourceCommit'),
            'reasons': dict(reasons), 'successors': dict(successors)}

