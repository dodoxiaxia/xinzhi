"""Lane and cross-AI hints that match src/app/02-lanes.js while abstracts are still deferred.

The client recomputes the same lane once summary text arrives. Hints exist only so the
first paint classifies a paper the way the full text will, and they are stripped before
the published records are reconstituted.
"""
import re

CARDIO_TIERS = {
    '心血管旗舰顶刊', '心律失常与电生理', '心衰与重症心肌', '冠脉介入与结构',
    '心血管影像与表型', '脑血管与高血压', '心血管综合与其他', '定向专病与团队',
}
# JavaScript `\b` / `\w` are ASCII here (the source regexes are not unicode-aware).
AI_RE = re.compile(
    r'artificial intelligence|machine learning|deep learning|neural network|language model|\bLLMs?\b|\bAI\b|'
    r'foundation model|generative (?:AI|model)|ChatGPT|\bGPT-?\d|transformer|federated learning|convolutional|'
    r'natural language processing|computer[- ]aided|radiomics',
    re.I | re.ASCII,
)
CARDIO_RE = re.compile(
    r'\bcardi[a-z]*|\bheart\b|atrial|ventric|coronary|myocard|arrhythm|\bECG\b|\bEKG\b|electrocardio|aort|'
    r'hypertens|stroke|vascular|angio|valv|thrombo|anticoag|lipoprotein|cholesterol|statin|pacemaker|defibrill|'
    r'tachycardia|fibrillation',
    re.I | re.ASCII,
)
MEDICAL_RE = re.compile(
    r'patient|clinic|medical|medicine|health|diagnos|treatment|hospital|disease|drug|surgery|radiolog',
    re.I | re.ASCII,
)


def _text(paper, full):
    parts = [paper.get('title') or '']
    if full:
        summary = paper.get('summary')
        if isinstance(summary, str) and summary:
            parts.append(summary)
        for section in paper.get('abstractSections') or []:
            if isinstance(section, dict) and section.get('text'):
                parts.append(section['text'])
    return ' '.join(part for part in parts if part)


def lane_of(paper, full=True):
    if not isinstance(paper, dict):
        return 'general'
    if paper.get('clinicalTier') == '前沿大模型与科技':
        return 'aitech'
    title = paper.get('title') or ''
    if paper.get('clinicalTier') in CARDIO_TIERS or CARDIO_RE.search(title):
        return 'cardio'
    if paper.get('clinicalTier') == 'AI医疗与数字医学':
        return 'aimed'
    if AI_RE.search(_text(paper, full)):
        return 'aimed' if MEDICAL_RE.search(title) else 'aitech'
    return 'general'


def cross_ai(paper, full=True):
    title = paper.get('title') or '' if isinstance(paper, dict) else ''
    return bool(AI_RE.search(_text(paper, full)) and (lane_of(paper, full) == 'cardio' or CARDIO_RE.search(title)))


def lane_hints(paper):
    """Return lh/xh only when the full text classifies differently from the title alone."""
    if not isinstance(paper, dict):
        return {}
    hints = {}
    full_lane, title_lane = lane_of(paper, True), lane_of(paper, False)
    if full_lane != title_lane:
        hints['lh'] = full_lane
    if cross_ai(paper, True) and not cross_ai(paper, False):
        hints['xh'] = 1
    return hints
