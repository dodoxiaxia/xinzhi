"""Verify production credential and publisher boundaries of the new jobs."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class MuseWorkflowBoundaries(unittest.TestCase):
    def test_import_has_no_schedule_or_private_credentials(self):
        text = (ROOT / '.github/workflows/fulltext-import.yml').read_text()
        self.assertNotIn('schedule:', text)
        self.assertIn("- 'editorial/fulltext-imports.json'", text)
        self.assertIn("- 'scripts/fulltext_import_runner.cjs'", text)
        self.check_worker(text)

    def test_verifier_schedules_uploaded_originals_only(self):
        text = (ROOT / '.github/workflows/muse-review.yml').read_text()
        self.assertEqual(re.findall(r"cron: '([^']+)'", text), ['23 * * * *'])
        self.check_worker(text)
        runner = (ROOT / 'scripts/muse_review_runner.cjs').read_text()
        self.assertNotRegex(runner, r'https://(?:api\.github\.com|[^/]*emedien|[^/]*sciencedirect|[^/]*unpaywall)')
        self.assertNotIn('MUSE_FULLTEXT_KEY', runner)
        self.assertIn('recheck_doi:', text)
        self.assertIn('MUSE_RECHECK_DOI:', text)
        self.assertIn("env.GITHUB_EVENT_NAME !== 'workflow_dispatch'", runner)
        self.assertIn("const limit = recheckDoi ? 1 : reviewLimit(env)", runner)
        self.assertIn("REVIEW_MAX_TASKS_DEFAULT = 20", runner)
        self.assertIn("CLAIM_BUDGET_MS = 360000", runner)
        timeout = int(re.search(r'timeout-minutes: (\d+)', text).group(1))
        # Claim budget + one slow original (90 s verifier timeout) + the index audit (up to ~8 min observed) must fit the job.
        self.assertLessEqual(360 + 90 + 8 * 60 + 60, timeout * 60)
        worker = (ROOT / 'edge/_worker.js').read_text()
        self.assertIn("events:['workflow_dispatch']", worker)

    def check_worker(self, text):
        self.assertIn("github.ref == 'refs/heads/main'", text)
        self.assertIn('id-token: write', text)
        self.assertIn('contents: read', text)
        self.assertIn('persist-credentials: false', text)
        self.assertNotIn('secrets.', text)
        self.assertNotRegex(text, r'contents: write|wrangler|pages deploy|runQueue|lit-download')


if __name__ == '__main__':
    unittest.main()
