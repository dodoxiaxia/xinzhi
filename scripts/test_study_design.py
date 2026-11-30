"""Offline regressions for designs that change clinical evidence interpretation."""
import unittest

from enrich_metadata import classify_study_design, clean_journal_name, enrich_paper, extract_quantitative_metrics
from publication_status import annotate_publication


class StudyDesignTests(unittest.TestCase):
    def test_actual_cardiovascular_metadata(self):
        # Fixed excerpts from the 2026-09-30 candidates snapshot. Keeping the
        # PMID makes each regression traceable after the rolling feed expires.
        cases = [
            ('pmid-42786657',
             'Clinical Outcomes of Left Atrial Appendage Occlusion During Cardiac Surgery in Patients Without Atrial Fibrillation: A Systematic Review and Meta-Analysis.',
             'METHODS: We searched PubMed, Web of Science, EMBASE, and the Cochrane Library for randomized controlled trials and observational studies comparing surgical left atrial appendage occlusion (LAAO) versus no LAAO in patients with sinus rhythm undergoing cardiac surgery.',
             ['Journal Article'], 'Meta/综述'),
            ('pmid-42804572',
             'From Hippocrates to Biologics, The Evolving History of Pericarditis: A Review.',
             'Randomized trials established colchicine as a cornerstone therapy for both acute and recurrent pericarditis.',
             ['Journal Article', 'Review', 'Historical Article'], '叙述综述'),
            ('pmid-42757907',
             'Outcome-Guided Immunosuppressive Therapy and Clinical Events in Patients With Cardiac Sarcoidosis: An Observational Registry.',
             'Because treatment was not randomized, these associations cannot establish causality.',
             ['Journal Article'], '队列研究'),
        ]
        for paper_id, title, summary, pub_types, design in cases:
            with self.subTest(paper_id=paper_id):
                self.assertEqual(classify_study_design(title, summary, pub_types), design)

    def test_review_title_overrides_randomized_studies_in_abstract(self):
        self.assertEqual(classify_study_design('A systematic review and meta-analysis of randomised controlled trials'), 'Meta/综述')
        self.assertEqual(classify_study_design('Cardiovascular care: a review', 'Randomized trials improved care.'), '叙述综述')

    def test_observational_design_and_negation(self):
        self.assertEqual(classify_study_design('An observational registry', 'Treatment was not randomized.'), '队列研究')
        self.assertEqual(classify_study_design('Non-randomized controlled trial of treatment'), '研究类型待核验')
        self.assertEqual(classify_study_design('Phase 2 single-arm trial'), '研究类型待核验')

    def test_direct_allocation_evidence(self):
        self.assertEqual(classify_study_design('An open-label randomized controlled trial'), 'RCT')
        self.assertEqual(classify_study_design('Treatment of disease', 'BACKGROUND: Earlier randomized trials were inconclusive. METHODS: Patients were randomly assigned to therapy or placebo. RESULTS: Outcomes improved.'), 'RCT')
        self.assertEqual(classify_study_design('Treatment of disease', '', ['Journal Article', 'Randomized Controlled Trial']), 'RCT')

    def test_mentions_and_synthesis_are_not_allocation(self):
        self.assertEqual(classify_study_design('Treatment of disease', 'Earlier randomized controlled trials and guidelines were reviewed.'), '研究类型待核验')
        self.assertEqual(classify_study_design('Treatment of disease', 'METHODS: We searched databases for randomized controlled trials. RESULTS: Five studies were included.'), '研究类型待核验')
        self.assertEqual(classify_study_design('Experimental treatment', 'METHODS: Mice were randomly assigned to treatment or control.'), '研究类型待核验')
        self.assertEqual(classify_study_design('A large-scale randomized study of large language model feedback in peer review'), '研究类型待核验')

    def test_unknown_is_explicit_and_ai_does_not_prove_validation(self):
        for title in ('Untitled', 'AI for patient care', 'Deep learning for ECG', 'Electronic health record outcomes', 'A phase 2 study', ''):
            with self.subTest(title=title):
                self.assertEqual(classify_study_design(title), '研究类型待核验')
        self.assertEqual(classify_study_design('External validation of a prediction model'), '方法/模型验证')

    def test_protocol_and_commentary(self):
        self.assertEqual(classify_study_design('Protocol for a randomized controlled trial'), '研究方案')
        self.assertEqual(classify_study_design('[Comment] Findings from a randomized controlled trial'), '述评观点')

    def test_cross_sectional_design_remains_distinct(self):
        self.assertEqual(classify_study_design('A cross-sectional analysis of EHR data'), '横断面研究')


class AdditionalRegression(unittest.TestCase):
    def test_interpreting_guidelines_is_not_a_guideline(self):
        self.assertEqual(classify_study_design('Large language models standardize the interpretation of complex oncology guidelines for brain metastases'), '研究类型待核验')
    def test_registry_randomized_conflict_is_conservative(self):
        self.assertEqual(classify_study_design('A registry-based randomized trial of care'), '研究类型待核验')


class OctoberStudyMetadataRegression(unittest.TestCase):
    def test_case_control_title_and_methods_remain_distinct_from_cohort(self):
        title = 'Computed Tomography-Based Periaortic Adipose Tissue Imaging Phenotypes in Type B Aortic Dissection: A Retrospective Case-Control Study.'
        methods = ('METHODS: This retrospective case-control study included 100 patients with TBAD '
                   'and 50 normal controls frequency matched by age and sex. RESULTS: Associations were observed.')
        for heading, abstract in ((title, ''), ('Periaortic imaging phenotypes', methods),
                                  ('A retrospective case–control study', '')):
            with self.subTest(title=heading):
                self.assertEqual(classify_study_design(heading, abstract), '病例对照研究')

    def test_case_control_and_randomized_title_conflict_remains_unknown(self):
        self.assertEqual(classify_study_design('A case-control randomized controlled trial of care'), '研究类型待核验')

    def test_actual_ckm_jama_design_section_identifies_cohort(self):
        # DOI 10.1001/jamacardio.2026.4215; fixed public NCBI excerpt.
        summary = ('IMPORTANCE: The impact on outcomes remains poorly characterized. '
                   'OBJECTIVE: To evaluate the prevalence of CKM multimorbidity. '
                   'DESIGN, SETTING, AND PARTICIPANTS: This was a retrospective cohort study of patients '
                   'hospitalized for HF at US hospitals participating in the Get With The Guidelines-Heart Failure registry. '
                   'EXPOSURES: Presence of additional CKM conditions. RESULTS: Associations were observed.')
        self.assertEqual(classify_study_design('Cardiovascular-Kidney-Metabolic Overlap in Patients Hospitalized for Heart Failure.', summary), '队列研究')

    def test_prior_design_in_background_is_not_this_jama_study(self):
        summary = ('IMPORTANCE: Previous retrospective cohort studies and randomized clinical trials informed care. '
                   'DESIGN, SETTING, AND PARTICIPANTS: This study evaluated the treatment mechanism. '
                   'RESULTS: The background cohort provided context. CONCLUSIONS AND RELEVANCE: More work is needed.')
        self.assertEqual(classify_study_design('Treatment mechanisms', summary), '研究类型待核验')

    def test_integer_thousands_separators_preserve_entire_patient_count(self):
        for token in ('725 205', '725,205', '725\u00a0205', '725\u202f205', '1 725 205', '1,725,205'):
            with self.subTest(token=token):
                actual = extract_quantitative_metrics('', 'Among ' + token + ' patients, outcomes were assessed.')
                expected = 'n = 1,725,205' if token.startswith('1') else 'n = 725,205'
                self.assertEqual(actual['sampleSize'], expected)

    def test_actual_ckm_count_is_main_cohort_and_not_final_group_or_sum(self):
        summary = ('RESULTS: This study included 725 205 patients hospitalized for HF between 2019 and 2025 '
                   'and 123 271 Medicare beneficiaries hospitalized for HF between 2019 and 2023. '
                   'Among 725 205 patients hospitalized for HF, 521 739 had overlapping CKM conditions.')
        self.assertEqual(extract_quantitative_metrics('', summary)['sampleSize'], 'n = 725,205')

    def test_actual_swedegraft_randomized_count_is_not_mitt_or_calendar_year(self):
        # DOI 10.1001/jamacardio.2026.4222; do not derive a total or silently switch denominators.
        summary = ('The study was conducted between April 20, 2018, and June 3, 2020. '
                   'RESULTS: A total of 902 patients were randomized; 900 were included in the modified intention-to-treat population. '
                   'Among 900 patients, 454 were assigned to no-touch harvesting and 446 to conventional harvesting.')
        self.assertEqual(extract_quantitative_metrics('', summary)['sampleSize'], 'n = 902')

    def test_decimal_scientific_and_range_suffixes_are_not_patient_counts(self):
        for value in ('72.5', '725.205', '1.205', '.205', '1e3', '10-50', '-100'):
            with self.subTest(value=value):
                self.assertNotIn('sampleSize', extract_quantitative_metrics('', value + ' patients were described.'))

    def test_malformed_grouping_is_not_truncated_to_its_final_segment(self):
        for token in ('725 20', '725,20', '1234 567', '1,23,456'):
            with self.subTest(token=token):
                self.assertNotIn('sampleSize', extract_quantitative_metrics('', token + ' patients were described.'))

    def test_calendar_context_excluded_but_real_four_digit_counts_preserved(self):
        for text in ('In 2020 patients were screened.', 'During 2019 patients were evaluated.',
                     'Between 2019 and 2025 patients were screened.', '2019–2025 patients were screened.'):
            with self.subTest(text=text):
                self.assertNotIn('sampleSize', extract_quantitative_metrics('', text))
        self.assertEqual(extract_quantitative_metrics('', 'Among 2,020 patients, outcomes were evaluated.')['sampleSize'], 'n = 2,020')
        self.assertEqual(extract_quantitative_metrics('', 'A total of 2025 patients were enrolled.')['sampleSize'], 'n = 2,025')

    def test_existing_followup_and_registration_metadata_preserved(self):
        values = extract_quantitative_metrics('', 'Among 725 205 patients, follow-up was 7 years. ClinicalTrials.gov: NCT03501303.')
        self.assertEqual(values['followUp'], '7 years')
        self.assertEqual(values['trialId'], 'NCT03501303')


class ReviewJournalFallbackAndAliasTests(unittest.TestCase):
    def assert_both_routes(self, paper, expected_design, expected_clean_journal=None):
        enriched = enrich_paper(dict(paper))
        annotated = annotate_publication(dict(paper))
        self.assertEqual(enriched['studyDesign'], expected_design)
        self.assertEqual(annotated['studyDesign'], expected_design)
        self.assertEqual(enriched['studyDesign'], annotated['studyDesign'])
        if expected_clean_journal is not None:
            self.assertEqual(enriched['cleanJournal'], expected_clean_journal)
        return enriched, annotated

    def test_full_review_journals_fallback_only_when_no_direct_evidence(self):
        title = 'Putting lipids in the diabetes spotlight.'
        for journal in ('Nature Reviews Cardiology', 'Nature Reviews Neurology', 'Nature reviews. Bioengineering'):
            with self.subTest(journal=journal):
                self.assertEqual(classify_study_design(title, '', ['Journal Article'], journal=journal), '叙述综述')
                self.assert_both_routes({'title': title, 'journal': journal, 'pubTypes': ['Journal Article']}, '叙述综述')
        # Non-review journals remain unverified for the exact same neutral title.
        for journal in ('Circulation', 'Nature', 'Nature Medicine', 'Nature Cardiovascular Research', None):
            with self.subTest(journal=journal):
                self.assertEqual(classify_study_design(title, '', ['Journal Article'], journal=journal), '研究类型待核验')
                if journal:
                    self.assert_both_routes({'title': title, 'journal': journal, 'pubTypes': ['Journal Article']}, '研究类型待核验')

    def test_pcvd_and_trends_are_excluded_from_review_fallback(self):
        review_style_titles = (
            'After CARDIO-TTRansform: Rethinking disease-modifying therapy in transthyretin amyloid cardiomyopathy',
            'Evolving paradigms in mechanical circulatory support',
            'Trialogue on cardiac imaging',
            'An analysis of readmissions in heart failure',
            'The atherosclerotic cardiovascular-kidney-liver-metabolic burden in the Asia-Pacific, 1990-2050: A global burden of disease 2023 analysis',
            'Prevalence of atrial fibrillation in older adults',
            'A nationwide survey of cardiology care',
            'Association of air pollution with heart failure',
            'Clinical outcomes of transcatheter valve repair',
            'A non-randomized trial of structured exercise',
            'A registry-based randomized trial of care',
            'Cohorts in cardiovascular medicine',
        )
        for title in review_style_titles:
            for journal in ('Progress in Cardiovascular Diseases', 'Progress in Cardio Dis', 'Trends in Cardiovascular Medicine'):
                with self.subTest(journal=journal, title=title):
                    self.assertEqual(classify_study_design(title, '', ['Journal Article'], journal=journal), '研究类型待核验')
                    self.assert_both_routes({'title': title, 'journal': journal, 'pubTypes': ['Journal Article']}, '研究类型待核验')

        # Explicit Review in title or pubTypes still classifies as 叙述综述 on PCVD/Trends.
        self.assert_both_routes(
            {'title': 'Heart failure management: a review', 'journal': 'Progress in Cardio Dis', 'pubTypes': ['Journal Article']},
            '叙述综述',
            expected_clean_journal='Progress in Cardiovascular Diseases',
        )
        self.assert_both_routes(
            {'title': 'Evolving paradigms in mechanical circulatory support', 'journal': 'Trends in Cardiovascular Medicine', 'pubTypes': ['Journal Article', 'Review']},
            '叙述综述',
        )
        # Direct cohort/observational signal on PCVD resolves as 队列研究.
        self.assert_both_routes(
            {
                'title': 'Integrating polygenic and classical risk factors in a polish primary-care cohort',
                'journal': 'Progress in Cardiovascular Diseases',
                'pubTypes': ['Journal Article'],
            },
            '队列研究',
        )

    def test_pcvd_007_and_clinical_trial_pubtypes_never_become_review(self):
        title_007 = 'Psychological distress and vascular reactivity to mental stress as determinants of outcomes in coronary artery disease'
        abstract_007 = (
            'Background Psychological stress and abnormal cardiovascular reactivity to mental stress are both associated with '
            'adverse outcomes in coronary artery disease (CAD), but their independent and combined prognostic significance remains unclear. '
            'Methods We studied 648 participants with stable CAD from two prospective cohorts. '
            'Conclusions In stable CAD, psychological distress and maladaptive cardiovascular reactivity were independent determinants of incident MACE.'
        )
        # DOI 10.1016/j.pcad.2026.11.007: title-only and title + methods abstract both stay conservative (never 叙述综述).
        for journal in ('Progress in Cardio Dis', 'Progress in Cardiovascular Diseases'):
            with self.subTest(case='title-only', journal=journal):
                self.assert_both_routes(
                    {'doi': '10.1016/j.pcad.2026.11.007', 'title': title_007, 'journal': journal, 'pubTypes': ['Journal Article']},
                    '研究类型待核验',
                    expected_clean_journal='Progress in Cardiovascular Diseases',
                )
            with self.subTest(case='with-abstract', journal=journal):
                self.assert_both_routes(
                    {'doi': '10.1016/j.pcad.2026.11.007', 'title': title_007, 'summary': abstract_007, 'journal': journal, 'pubTypes': ['Journal Article']},
                    '研究类型待核验',
                    expected_clean_journal='Progress in Cardiovascular Diseases',
                )

        # Even on Nature Reviews *, original research clues in summary block fallback.
        for summary in (
            abstract_007,
            'Methods We enrolled 120 participants in a prospective study.',
            'This retrospective cohort evaluated hospitalized patients.',
            'Participants were randomized to intervention or control.',
            'We randomly assigned 120 patients to treatment or placebo and measured their blood pressure at six months.',
            'Patients were followed for 12 months and we measured blood pressure.',
            'Subjects were assigned to placebo and recruited at three clinics.',
        ):
            with self.subTest(summary=summary):
                self.assert_both_routes(
                    {'title': 'Putting lipids in the diabetes spotlight.', 'summary': summary, 'journal': 'Nature Reviews Cardiology', 'pubTypes': ['Journal Article']},
                    '研究类型待核验',
                )
        # Direct cohort design in structured DESIGN section still resolves as 队列研究.
        self.assert_both_routes(
            {
                'title': 'Putting lipids in the diabetes spotlight.',
                'summary': 'DESIGN: Retrospective cohort of hospitalized patients.',
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article'],
            },
            '队列研究',
        )

        # Non-review study publication types with neutral title must never fall back to 叙述综述.
        neutral_title = 'Cardiovascular biomarker modulation in stable patients'
        for pub_type in (
            'Clinical Trial', 'Clinical Trial, Phase II', 'Randomized Controlled Trial',
            'Observational Study', 'Validation Study', 'Twin Study',
            'Multicenter Study', 'Comparative Study', 'Evaluation Study', 'Case Reports',
        ):
            for journal in ('Progress in Cardiovascular Diseases', 'Trends in Cardiovascular Medicine', 'Nature Reviews Cardiology'):
                if pub_type == 'Observational Study':
                    expected = '队列研究'
                elif pub_type == 'Randomized Controlled Trial':
                    expected = 'RCT'
                elif pub_type == 'Case Reports':
                    expected = '病例报告'
                else:
                    expected = '研究类型待核验'
                with self.subTest(pub_type=pub_type, journal=journal):
                    self.assert_both_routes(
                        {'title': neutral_title, 'journal': journal, 'pubTypes': ['Journal Article', pub_type]},
                        expected,
                    )

    def test_nature_reviews_fallback_blocks_original_evidence_and_allows_neutral_pubtypes(self):
        neutral_title = 'Putting lipids in the diabetes spotlight.'
        self.assert_both_routes(
            {'title': neutral_title, 'journal': 'Nature Reviews Cardiology', 'pubTypes': ['Twin Study']},
            '研究类型待核验',
        )
        self.assert_both_routes(
            {
                'title': neutral_title,
                'summary': 'We randomly assigned 120 patients to treatment or placebo and measured their blood pressure at six months.',
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article'],
            },
            '研究类型待核验',
        )
        # Codex round-3 counterexamples A, B, and Interview pubType must never fall back to 叙述综述.
        self.assert_both_routes(
            {
                'title': neutral_title,
                'summary': 'We assigned 120 adults at random to receive either aspirin or placebo.',
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article'],
            },
            '研究类型待核验',
        )
        self.assert_both_routes(
            {
                'title': 'Treatment of hypertension: a phase II clinical trial',
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article'],
            },
            '研究类型待核验',
        )
        for trial_title, expected in (
            ('Registry-based outcomes of aortic valve replacement', '队列研究'),
            ('A pilot study of structured exercise in heart failure', '研究类型待核验'),
            ('Prospective study of atrial fibrillation screening', '研究类型待核验'),
            ('Retrospective evaluation of anticoagulation therapy', '研究类型待核验'),
            ('Evaluation of a trial of telemonitoring', '研究类型待核验'),
        ):
            with self.subTest(trial_title=trial_title):
                self.assert_both_routes(
                    {'title': trial_title, 'journal': 'Nature Reviews Cardiology', 'pubTypes': ['Journal Article']},
                    expected,
                )
        for pub_type_list in (['Interview'], ['Journal Article', 'Interview']):
            with self.subTest(pub_types=pub_type_list):
                self.assert_both_routes(
                    {'title': neutral_title, 'journal': 'Nature Reviews Cardiology', 'pubTypes': pub_type_list},
                    '研究类型待核验',
                )
        # Neutral / funding / explicit Review / Comment / Editorial pubTypes keep expected labels.
        self.assert_both_routes(
            {
                'title': neutral_title,
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article', "Research Support, Non-U.S. Gov't"],
            },
            '叙述综述',
        )
        self.assert_both_routes(
            {
                'title': neutral_title,
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article', 'Review'],
            },
            '叙述综述',
        )
        self.assert_both_routes(
            {
                'title': neutral_title,
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Comment'],
            },
            '述评观点',
        )
        self.assert_both_routes(
            {
                'title': neutral_title,
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Editorial'],
            },
            '述评观点',
        )
        # PCVD / Trends stay unverified without direct clues.
        for journal in ('Progress in Cardiovascular Diseases', 'Trends in Cardiovascular Medicine'):
            with self.subTest(journal=journal):
                self.assert_both_routes(
                    {'title': neutral_title, 'journal': journal, 'pubTypes': ['Journal Article']},
                    '研究类型待核验',
                )

    def test_nature_reviews_fallback_blocks_case_and_first_in_human_evidence(self):
        # Real Case Study in Nature Reviews Cardiology (DOI 10.1038/nrcardio.2009.34, SECRITT I)
        secritt_title = 'First case of stenting of a vulnerable plaque in the SECRITT I trial—the dawn of a new era?'
        secritt_summary = (
            'Background. A 63-year-old man presented with class II anginal symptoms. '
            'Investigations. Cardiac catheterization, intravascular ultrasound (IVUS) virtual histology, '
            'optical coherence tomography and off-line palpography. '
            'Diagnosis. The patient was diagnosed as having a culprit lesion in the left circumflex artery '
            'and a vulnerable plaque in the left anterior descending artery. '
            'Management. The culprit lesion was treated with two overlapping drug-eluting stents. '
            'The vulnerable plaque was then treated with a self-expanding stent tailored to shield vulnerable plaques '
            '(vProtect® Luminal Shield). After dilatation of the stent with a low-pressure balloon, IVUS and optical '
            'coherence tomography showed excellent apposition of the stent to the vessel wall, with no signs of tissue '
            'prolapse or edge dissections. At the 6-month follow-up appointment, the stent showed complete tissue coverage '
            'without signs of in-stent restenosis. '
            'Conclusions. Six months of follow-up has demonstrated that a patient with an IVUS-derived, thin capped '
            'fibroatheroma was successfully treated with a stent tailored to shield vulnerable plaques.'
        )
        for pub_types in ([], ['Journal Article']):
            for summary in ('', secritt_summary):
                with self.subTest(pub_types=pub_types, has_summary=bool(summary)):
                    self.assert_both_routes(
                        {
                            'doi': '10.1038/nrcardio.2009.34',
                            'title': secritt_title,
                            'summary': summary,
                            'journal': 'Nature Reviews Cardiology',
                            'pubTypes': pub_types,
                        },
                        '研究类型待核验',
                    )
        self.assert_both_routes(
            {
                'doi': '10.1038/nrcardio.2009.34',
                'title': secritt_title,
                'summary': secritt_summary,
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Case Reports'],
            },
            '病例报告',
        )

        # Title-only case and first-in-human cues must block fallback when summary is empty.
        for case_title in (
            'Case of percutaneous mitral valve repair',
            'Coronary perforation during angioplasty: a case study',
            'Transcatheter valve-in-valve implantation: a case-report',
            'A case of spontaneous coronary artery dissection',
            'First-in-human implantation of a bioresorbable scaffold',
            'First in man experience with a novel left atrial appendage occluder',
            'First patient treated with a novel transcatheter device',
            'First-in-patient evaluation of a leadless pacemaker',
        ):
            for pub_types in ([], ['Journal Article']):
                with self.subTest(title=case_title, pub_types=pub_types):
                    self.assert_both_routes(
                        {
                            'title': case_title,
                            'summary': '',
                            'journal': 'Nature Reviews Cardiology',
                            'pubTypes': pub_types,
                        },
                        '研究类型待核验',
                    )

        # Explicit single-patient narrative in summary must block fallback even with neutral title.
        neutral_title = 'Putting lipids in the diabetes spotlight.'
        for case_summary in (
            'A 63-year-old man presented with exertional angina.',
            'An 80-year-old woman presented with syncope.',
            'The patient was diagnosed with severe aortic stenosis.',
            'The patient presented with acute dyspnea.',
            'The patient underwent transcatheter aortic valve replacement.',
            'A man was admitted with chest pain and ST-segment elevation.',
            'Case presentation: successful closure of a paravalvular leak.',
            'We describe the first patient treated with this catheter system.',
            'We describe a first-in-human procedure using intravascular imaging.',
        ):
            for pub_types in ([], ['Journal Article']):
                with self.subTest(summary=case_summary, pub_types=pub_types):
                    self.assert_both_routes(
                        {
                            'title': neutral_title,
                            'summary': case_summary,
                            'journal': 'Nature Reviews Cardiology',
                            'pubTypes': pub_types,
                        },
                        '研究类型待核验',
                    )

    def test_case_report_journal_fallback_stays_in_enrichment_only(self):
        # Public projection (annotate_publication) does not apply the case-report journal fallback;
        # enrichment (enrich_paper) preserves origin/main behavior while honoring cleanJournal > journal.
        neutral_title = 'Cardiovascular biomarker modulation in stable patients'
        phase2_case_journal = {
            'title': neutral_title,
            'journal': 'JACC: Case Reports',
            'pubTypes': ['Clinical Trial, Phase II'],
        }
        self.assertEqual(annotate_publication(dict(phase2_case_journal))['studyDesign'], '研究类型待核验')
        self.assertEqual(enrich_paper(dict(phase2_case_journal))['studyDesign'], '病例报告')

        registry_rct_case_journal = {
            'title': 'A registry-based randomized trial of care',
            'journal': 'JACC: Case Reports',
            'pubTypes': ['Journal Article'],
        }
        self.assertEqual(annotate_publication(dict(registry_rct_case_journal))['studyDesign'], '研究类型待核验')
        self.assertEqual(enrich_paper(dict(registry_rct_case_journal))['studyDesign'], '病例报告')

        registry_rct_general = {
            'title': 'A registry-based randomized trial of care',
            'journal': 'Circulation',
            'pubTypes': ['Journal Article'],
        }
        self.assertEqual(annotate_publication(dict(registry_rct_general))['studyDesign'], '研究类型待核验')
        self.assertEqual(enrich_paper(dict(registry_rct_general))['studyDesign'], '研究类型待核验')

        # cleanJournal overrides raw journal in both public projection and enrichment.
        override_to_circulation = {
            'title': neutral_title,
            'journal': 'JACC: Case Reports',
            'cleanJournal': 'Circulation',
            'pubTypes': ['Journal Article'],
        }
        self.assertEqual(annotate_publication(dict(override_to_circulation))['studyDesign'], '研究类型待核验')
        self.assertEqual(enrich_paper(dict(override_to_circulation))['studyDesign'], '研究类型待核验')

        override_to_case_journal = {
            'title': neutral_title,
            'journal': 'Circulation',
            'cleanJournal': 'JACC: Case Reports',
            'pubTypes': ['Journal Article'],
        }
        self.assertEqual(annotate_publication(dict(override_to_case_journal))['studyDesign'], '研究类型待核验')
        self.assertEqual(enrich_paper(dict(override_to_case_journal))['studyDesign'], '病例报告')

    def test_conflicting_journal_and_clean_journal_consistent_across_routes(self):
        # cleanJournal takes precedence over raw journal in both enrich_paper and annotate_publication.
        conflict_to_circulation = {
            'title': 'Putting lipids in the diabetes spotlight.',
            'journal': 'Nature Reviews Cardiology',
            'cleanJournal': 'Circulation',
            'pubTypes': ['Journal Article'],
        }
        self.assert_both_routes(conflict_to_circulation, '研究类型待核验', expected_clean_journal='Circulation')

        conflict_to_nrc = {
            'title': 'Putting lipids in the diabetes spotlight.',
            'journal': 'Circulation',
            'cleanJournal': 'Nature Reviews Cardiology',
            'pubTypes': ['Journal Article'],
        }
        self.assert_both_routes(conflict_to_nrc, '叙述综述', expected_clean_journal='Nature Reviews Cardiology')

    def test_direct_design_evidence_never_overridden_by_review_journal(self):
        self.assertEqual(
            classify_study_design('SGLT2 inhibitors in heart failure: a systematic review and meta-analysis', '', ['Journal Article'], journal='Nature Reviews Cardiology'),
            'Meta/综述',
        )
        self.assertEqual(
            classify_study_design('Cardiovascular research in China: pathways, incentives and editorial implications', '', ['Journal Article'], journal='Nature Reviews Cardiology'),
            '述评观点',
        )
        self.assertEqual(
            classify_study_design('Structured exercise in hypertension', '', ['Editorial'], journal='Trends in Cardiovascular Medicine'),
            '述评观点',
        )
        self.assertEqual(
            classify_study_design('An open-label randomized controlled trial of care', '', ['Journal Article'], journal='Progress in Cardiovascular Diseases'),
            'RCT',
        )

    def test_enrich_paper_canonicalizes_aliases_and_passes_journal_to_study_design(self):
        cases = [
            ('Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)', '中华心血管病杂志'),
            ('National Medical Journal of China (中华医学杂志)', '中华医学杂志'),
            ('Circulation: Population Health and Outcomes', 'Circulation: Cardiovascular Quality and Outcomes'),
            ('JACC: Asia', 'JACC Asia'),
            ('NPJ Digital Medicine', 'npj Digital Medicine'),
            ('HeartRhythm', 'Heart Rhythm'),
            ('CCI', 'Catheterization and Cardiovascular Interventions'),
            ('AJC', 'American Journal of Cardiology'),
        ]
        for raw, canonical in cases:
            with self.subTest(raw=raw):
                self.assertEqual(clean_journal_name(raw), canonical)

        self.assert_both_routes(
            {
                'title': 'Evolving paradigms in mechanical circulatory support',
                'journal': 'Progress in Cardio Dis',
                'pubTypes': ['Journal Article'],
            },
            '研究类型待核验',
            expected_clean_journal='Progress in Cardiovascular Diseases',
        )
        self.assert_both_routes(
            {
                'title': 'Putting lipids in the diabetes spotlight.',
                'journal': 'Nature Reviews Cardiology',
                'pubTypes': ['Journal Article'],
            },
            '叙述综述',
            expected_clean_journal='Nature Reviews Cardiology',
        )
        self.assert_both_routes(
            {
                'title': 'An analysis of readmissions in heart failure',
                'journal': 'Progress in Cardio Dis',
                'pubTypes': ['Journal Article'],
            },
            '研究类型待核验',
            expected_clean_journal='Progress in Cardiovascular Diseases',
        )


if __name__ == '__main__':
    unittest.main()
