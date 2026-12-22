"""Shared identity layer: fingerprints, pins, classification, approvals, graph, review inputs."""
import hashlib
import json
import unittest

import public_library_identity as ident
import public_library_quality as quality


def paper(identifier='p1', **updates):
    return {**{'id': identifier, 'title': 'A clinical trial of artificial intelligence',
               'journal': 'Heart', 'doi': '10.1234/trial', 'pmid': ''}, **updates}


POLICY = {
    'duplicates': {'alias': ('canon', '10.1001/canon', 'Pinned alias title')},
    'pdfBindingHolds': {'alias': 'registered_doi_identifies_unrelated_article'},
    'doiReview': {
        'hist': {'original': ('Old fragment title', '10.1016/wrong', 'JAMA Internal Medicine'),
                 'action': 'correct', 'title': 'Corrected full title', 'doi': '10.1001/correct'},
        'held': {'original': ('Held title', '10.1145/nnnnnnn.nnnnnnn', 'arXiv'), 'action': 'hold_link'},
    },
    'navigation': {'nav': ('Navigation text', 'Nature Medicine')},
    'topicHides': {'hidden': ('10.1234/hidden', 'Hidden title', 'x')},
    'onlineCorrections': {'online': ('10.1234/online', '123', '2026-01-01')},
    'agentic': {'ids': ('ag1', 'ag2'), 'doi': '10.1016/agentic', 'title': 'Agentic',
                'fragment': 'Agentic frag', 'oldDois': {'ag1': '10.1038/x-', 'ag2': '10.1016/y'}},
}


def registry(papers=()):
    return ident.build_identity_registry(list(papers), POLICY)


class FingerprintTests(unittest.TestCase):
    def test_fingerprint_is_canonical_and_field_bound(self):
        p = paper()
        expected = hashlib.sha256(json.dumps(
            {'id': 'p1', 'title': p['title'], 'journal': 'Heart', 'doi': '10.1234/trial', 'pmid': ''},
            ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        self.assertEqual(ident.identity_fingerprint(p), expected)
        self.assertEqual(ident.identity_fingerprint(dict(reversed(list(p.items()))), ), expected)
        self.assertEqual(ident.identity_fingerprint({**p, 'doi': 'https://doi.org/10.1234/TRIAL'}), expected)
        for key, value in [('title', 'Other'), ('journal', 'Other'), ('doi', '10.1234/other'), ('pmid', '5')]:
            self.assertNotEqual(ident.identity_fingerprint({**p, key: value}), expected)


class RegistryTests(unittest.TestCase):
    def test_registry_covers_every_pin_table_and_doi_relationships(self):
        papers = [paper('alias', doi='10.1234/misbound'), paper('hist', doi='10.1016/wrong')]
        reg = registry(papers)
        for identifier in ('alias', 'canon', 'hist', 'held', 'nav', 'hidden', 'online', 'ag1', 'ag2'):
            self.assertIn(identifier, reg['pins'], identifier)
        self.assertEqual(ident.doi_relationship(reg, '10.1234/misbound', 'alias'), ident.MISBOUND)
        self.assertEqual(ident.doi_relationship(reg, '10.1016/wrong', 'hist'), ident.MISBOUND)
        self.assertEqual(ident.doi_relationship(reg, '10.1001/correct', 'hist'), ident.RESERVED)
        self.assertEqual(ident.reserved_owner(reg, '10.1001/correct'), 'hist')
        self.assertEqual(ident.doi_relationship(reg, '10.1016/wrong', 'hist'), ident.MISBOUND)
        self.assertIsNone(ident.reserved_owner(reg, '10.1234/unknown'))

    def test_retired_owner_no_longer_reserves_its_corrected_doi(self):
        reg = ident.build_identity_registry([paper('hist')], POLICY, retired_ids={'hist'})
        self.assertIsNone(ident.reserved_owner(reg, '10.1001/correct'))

    def test_quality_policy_helper_exposes_all_tables_without_changing_projection(self):
        policy = quality.quality_policy()
        self.assertEqual(set(policy), {'navigation', 'agentic', 'duplicates', 'pdfBindingHolds',
                                       'doiReview', 'topicHides', 'onlineCorrections'})
        self.assertEqual(policy['duplicates'], quality.DUPLICATES)
        policy['duplicates'].clear()
        self.assertTrue(quality.DUPLICATES)


class ClassificationTests(unittest.TestCase):
    def classify(self, before, proposed, reg=None, **kw):
        return ident.classify_identity_change(before, proposed, reg if reg is not None else registry(),
                                              identifier=before['id'], **kw)

    def test_unchanged_and_formatting_only(self):
        self.assertEqual(self.classify(paper(), paper())['action'], 'unchanged')
        verdict = self.classify(paper(), paper(title='A clinical trial of artificial intelligence.'))
        self.assertEqual((verdict['action'], verdict['code']), ('enrichment', 'safe_normalization'))

    def test_same_doi_unrelated_title_holds(self):
        verdict = self.classify(paper(), paper(title='Completely different genomic epidemiology survey'))
        self.assertEqual(verdict['action'], 'hold')
        self.assertIn('title_similarity_below_0_4', verdict['audit']['reasons'])

    def test_moderate_title_rewrite_still_requires_review(self):
        verdict = self.classify(paper(title='Artificial intelligence in clinical trials'),
                                paper(title='Artificial intelligence in clinical trials: a review'))
        self.assertEqual(verdict['action'], 'hold')

    def test_doi_rewrite_holds_and_fill_is_enrichment_unless_claimed(self):
        self.assertEqual(self.classify(paper(), paper(doi='10.1234/other'))['action'], 'hold')
        self.assertEqual(self.classify(paper(doi=''), paper())['action'], 'enrichment')
        reg = registry([paper('other', doi='10.1234/trial')])
        verdict = self.classify(paper(doi=''), paper(), reg)
        self.assertEqual(verdict['action'], 'hold')
        self.assertIn('doi_claimed_by_other_id', verdict['audit']['reasons'])

    def test_pinned_duplicate_title_swap_holds_even_with_exact_approval(self):
        before = paper('alias', title='Pinned alias title', doi='10.1234/misbound')
        proposed = paper('alias', title='Unrelated article under same doi', doi='10.1234/misbound')
        reg = registry([before])
        approval = {'id': 'alias', 'action': 'approve_change',
                    'beforeSha256': ident.identity_fingerprint(before),
                    'afterSha256': ident.identity_fingerprint(proposed)}
        verdict = self.classify(before, proposed, reg, approval=approval)
        self.assertEqual((verdict['action'], verdict['code']), ('hold', 'pinned_identity_conflict'))

    def test_pinned_hold_link_doi_rewrite_requires_review(self):
        before = paper('held', title='Held title', doi='10.1145/nnnnnnn.nnnnnnn', journal='arXiv')
        verdict = self.classify(before, paper('held', title='Held title', doi='10.48550/arxiv.1', journal='arXiv'),
                                registry([before]))
        self.assertEqual(verdict['code'], 'pinned_identity_conflict')

    def test_reviewed_corrected_identity_is_accepted(self):
        before = paper('hist', title='Old fragment title', doi='10.1016/wrong', journal='JAMA Internal Medicine')
        after = paper('hist', title='Corrected full title', doi='10.1001/correct', journal='JAMA Internal Medicine')
        self.assertEqual(self.classify(before, after, registry([before]))['action'], 'approved_change')

    def test_exact_approval_allows_change_and_stale_approval_does_not(self):
        before = paper()
        after = paper(title='Completely different genomic epidemiology survey')
        approval = {'id': 'p1', 'action': 'approve_enrichment',
                    'beforeSha256': ident.identity_fingerprint(before),
                    'afterSha256': ident.identity_fingerprint(after)}
        self.assertEqual(self.classify(before, after, approval=approval)['action'], 'approved_change')
        other = paper(title='Yet another unrelated article about imaging')
        verdict = self.classify(before, other, approval=approval)
        self.assertEqual(verdict['action'], 'hold')
        self.assertIn('stale_approval', verdict['audit']['reasons'])
        keep = {**approval, 'action': 'keep_previous'}
        self.assertEqual(self.classify(before, after, approval=keep)['code'], 'identity_kept_by_review')

    def test_reviewed_channel_cannot_override_pin(self):
        before = paper('alias', title='Pinned alias title')
        verdict = self.classify(before, paper('alias', title='Other article'), registry([before]), reviewed=True)
        self.assertEqual(verdict['action'], 'hold')
        self.assertEqual(self.classify(paper(), paper(title='Reviewed new title'), reviewed=True)['action'],
                         'approved_change')

    def test_month_precision_cannot_be_invented(self):
        before = {**paper(), 'date': '2026-11'}
        verdict = self.classify(before, {**paper(), 'date': '2026-11-01'})
        self.assertEqual((verdict['action'], verdict['code']), ('hold', 'date_precision_hold'))
        self.assertEqual(self.classify(before, {**paper(), 'date': '2026-11-15'})['action'], 'unchanged')


class TransitionAndGraphTests(unittest.TestCase):
    def test_state_transition_rejects_only_discontinuous_articles(self):
        approved = paper()
        self.assertNotEqual(ident.validate_identity_transition(paper(title='A clinical trial of AI'), approved)['action'],
                            'reject')
        lagging = paper(doi='10.1234/old', title='A clinical trial of artificial intelligence study')
        self.assertNotEqual(ident.validate_identity_transition(lagging, approved)['action'], 'reject')
        other = paper(doi='10.1234/other', title='Genomic epidemiology of zoonotic outbreaks')
        self.assertEqual(ident.validate_identity_transition(other, approved)['action'], 'reject')

    def test_graph_detects_retired_reserved_conflict_and_new_pin_violation(self):
        hist = paper('hist', title='Old fragment title', doi='10.1016/wrong', journal='JAMA Internal Medicine')
        reg = registry([hist])
        competitor = paper('new', title='Corrected full title', doi='10.1001/correct')
        codes = {p['code'] for p in ident.validate_identity_graph([hist, competitor], reg)}
        self.assertIn('reserved_doi_claimed_by_other_id', codes)
        codes = {p['code'] for p in ident.validate_identity_graph([hist], reg, retired_ids={'hist'})}
        self.assertIn('retired_id_present', codes)
        alias = paper('alias', title='Pinned alias title')
        swapped = paper('alias', title='Swapped')
        codes = {p['code'] for p in ident.validate_identity_graph([swapped], registry([alias]))}
        self.assertIn('pinned_identity_conflict', codes)
        self.assertEqual(ident.validate_identity_graph([alias], registry([alias])), [])


class ReviewInputTests(unittest.TestCase):
    def test_approvals_schema(self):
        good = {'schemaVersion': 1, 'decisions': [{'id': 'p1', 'action': 'approve_enrichment',
                                                   'beforeSha256': 'a' * 64, 'afterSha256': 'b' * 64,
                                                   'reason': 'ocr', 'evidenceType': 'official_bibliography'}]}
        self.assertEqual(set(ident.load_identity_approvals(good)), {'p1'})
        for bad in ({**good, 'schemaVersion': True}, {**good, 'extra': 1},
                    {**good, 'decisions': [{**good['decisions'][0], 'beforeSha256': 'x'}]},
                    {**good, 'decisions': good['decisions'] * 2}):
            with self.assertRaises(ident.IdentityError):
                ident.load_identity_approvals(bad)

    def test_retirements_schema(self):
        plan = ident.load_retirements({'schemaVersion': 1, 'newlyRetiredIds': ['b'],
                                       'retiredIds': ['a', 'b']})
        self.assertEqual(plan['priorRetiredIds'], ['a'])
        self.assertEqual(ident.load_retirements({'schemaVersion': 1, 'newlyRetiredIds': []})['retiredIds'], [])
        for bad in ({'schemaVersion': 1, 'newlyRetiredIds': ['b', 'a']},
                    {'schemaVersion': 1, 'newlyRetiredIds': ['c'], 'retiredIds': ['a']},
                    {'schemaVersion': 2, 'newlyRetiredIds': []},
                    {'schemaVersion': 1, 'newlyRetiredIds': [], 'reasons': {'zz': 'x'}},
                    {'schemaVersion': 1, 'newlyRetiredIds': [], 'unknown': 1}):
            with self.assertRaises(ident.IdentityError):
                ident.load_retirements(bad)


if __name__ == '__main__':
    unittest.main()
