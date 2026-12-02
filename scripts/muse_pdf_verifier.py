"""Verify a private intake original without altering bytes or using the network."""
import argparse
import base64
import hashlib
import html
import json
import re
import subprocess
import unicodedata
import zlib
from pathlib import Path

METHOD = 'dual_parser_all_pages_title_doi'
# A task released through POST /api/machine/hold-review may skip exactly one check, the DOI in the full text. Everything else stays.
RELEASE_METHOD = 'dual_parser_title_manual_release'
RELEASE_SKIPPED = ['doi_in_fulltext']


def normalized(value):
    return ''.join(c for c in unicodedata.normalize('NFKD', value).casefold() if c.isalnum())


def without_margin_numbers(runs, width):
    """Remove an independently detected 1..N line-number series in the left margin."""
    candidates = []
    for index, (text, x, top) in enumerate(runs):
        value = text.strip()
        if re.fullmatch(r'[0-9]{1,3}', value) and 0 <= x < width * .1 and 1 <= int(value) <= 200:
            candidates.append((top, index, int(value), x))
    candidates.sort()
    best = []
    for start, item in enumerate(candidates):
        if item[2] != 1:
            continue
        series, columns = [], []
        for expected, entry in enumerate(candidates[start:], 1):
            columns.append(entry[3])
            if entry[2] != expected or max(columns) - min(columns) > 16:
                break
            series.append(entry[1])
        if len(series) >= 4 and len(series) > len(best):
            best = series
    if not best:
        return None
    removed = set(best)
    return '\n'.join(text for index, (text, _, _) in enumerate(runs) if index not in removed)


MARKS = re.compile('[\u2122\u00ae]')
VERSUS = re.compile(r'(?<![^\W_])(?:versus|vs\.?|v\.)(?![^\W_])', re.IGNORECASE)
PROOF_STAGE = re.compile(r'[A-Z]{2,}[0-9]{2,}_proof(?![A-Za-z])|(?<![A-Za-z0-9])_proof(?![A-Za-z])|\bjournal\s+pre-?proof\b', re.IGNORECASE)
# pypdf prints a trademark glyph it cannot map as its Adobe glyph name ("CAD-RADS/C228 2.0"); only dropped when the title itself carries TM/R.
GLYPH_NAME = re.compile(r'/C[0-9]{2,3}(?![0-9])')
INSERT_MIN_LEN = 40
PROOF_MIN_QUERIES = 3
SECTION_LABEL = re.compile(r'^\s*\[[A-Za-z][A-Za-z ./-]{0,39}\]\s*')
TITLE_MARKUP = re.compile(r'</?(?:i|b|em|strong|sub|sup|sc|scp|u|italic|bold)\b[^<>]{0,80}>', re.I)
PAGE_ACRONYM = re.compile(r'([^\W\d_])[ \t\r\n]*\([A-Z]{2,8}\)')
REPOSITORY_FIELDS = re.compile(
    r'^\s*Title\s+([\s\S]{1,1200}?)\s+Authors?\s+[\s\S]{1,2400}?\s+Published\s+in\s+'
    r'[\s\S]{1,600}?\s+Publication\s+Date\s+[\s\S]{1,120}?\s+Link\s+https?://hdl\.handle\.net/'
    r'[^\s]+[\s\S]{0,240}?\s+Citation\b', re.I)


def variant_normalized(value, drop_glyph_names=False):
    """Same narrow variants as the upload Worker: whole-word versus/vs./v. become vs, TM and R signs are dropped."""
    if drop_glyph_names:
        value = GLYPH_NAME.sub('', value)
    return normalized(VERSUS.sub(' vs ', MARKS.sub('', value)))


def proof_marker_matches(text, title):
    """Elsevier pre-proof: author-query markers (Q1, Q12) printed inside the title, at most two, between words.
    Needs proof-stage evidence on the page and a query list: at least 3 distinct Q-numbers printed, including every inserted marker."""
    if not PROOF_STAGE.search(text):
        return False
    words = [word for word in (variant_normalized(part) for part in title.split()) if word]
    if len(words) < 2 or len(''.join(words)) < INSERT_MIN_LEN:
        return False
    pattern = re.escape(words[0]) + ''.join('(?P<m%d>q[0-9]{1,2})?' % index + re.escape(word) for index, word in enumerate(words[1:]))
    page = variant_normalized(text)
    numbers = set(re.findall(r'(?<![A-Za-z0-9])Q\s*([0-9]{1,2})(?![0-9])', text))
    for match in re.finditer(pattern, page):
        markers = [value for value in match.groupdict().values() if value]
        if not markers or len(markers) > 2:
            continue
        if len(numbers) >= PROOF_MIN_QUERIES and all(marker[1:] in numbers for marker in markers):
            return True
    return False


# Strict first-page title match, with no spelling or marker variants. The only comparison a manually released file may use.
def exact_title_matches(text, title, cleaned=None):
    if normalized(title) in normalized(text):
        return True
    # Only the accepted-manuscript layout has this geometric cleanup fallback.
    return 'accepted manuscript' in text.casefold() and cleaned is not None and normalized(title) in normalized(cleaned)


def title_matches(text, title, cleaned=None):
    if normalized(title) in normalized(text):
        return True
    # Only the accepted-manuscript layout has this geometric cleanup fallback.
    if 'accepted manuscript' in text.casefold() and cleaned is not None and normalized(title) in normalized(cleaned):
        return True
    # Fallbacks: spelling variants, then proof-stage query markers. Both only matter because the DOI is checked separately.
    expected = variant_normalized(title)
    glyphs = bool(MARKS.search(title))
    if len(expected) >= 5 and (expected in variant_normalized(text, glyphs)
                               or (cleaned is not None and 'accepted manuscript' in text.casefold() and expected in variant_normalized(cleaned, glyphs))):
        return True
    return proof_marker_matches(text, title)


def page_has_doi(text, pattern):
    return bool(re.search(pattern, text.casefold()))


def catalog_title_variant(text, title):
    """A registered year is missing, or 2–8 uppercase letters in parentheses follow a printed word."""
    def words(value):
        value = unicodedata.normalize('NFKD', value).lower()
        value = re.sub(r'[\u0300-\u036f]', '', value)
        return ' '.join(''.join(c if unicodedata.category(c)[0] in 'LN' or c == '\ufffd' else ' '
                                for c in value).split())

    def matches(source, expected, year_dropped=False):
        year_guard = r'(?<!\b[0-9]{4} )' if year_dropped else ''
        return bool(expected and re.search(r'(?:^| )' + year_guard + re.escape(expected) + r'(?: |$)', source))

    full = words(title)
    dropped = full[5:] if re.match(r'^\s*[0-9]{4}\s+', title) else ''
    page = words(text)
    if matches(page, dropped, year_dropped=True):
        return True
    cleaned = words(PAGE_ACRONYM.sub(lambda m: m[1] if m[1].isalpha() else m[0], text))
    return ((matches(cleaned, full) and not matches(page, full))
            or matches(cleaned, dropped, year_dropped=True))


def repository_cover_title(text):
    heading = re.search(r'\buniversity\s+repository\b', text[:240], re.I)
    if heading:
        fields = REPOSITORY_FIELDS.match(text[heading.end():heading.end() + 3600])
        if fields:
            return fields[1]
    return None


def metadata_text(reader):
    # Same Info fields and XMP text as the upload check. Unreadable metadata is empty, not an error.
    try:
        info = reader.metadata or {}
        parts = [info[key] for key in ('/Subject', '/Keywords', '/Title', '/Author', '/doi', '/DOI')
                 if isinstance(info.get(key), str)]
        packet = reader.trailer['/Root'].get('/Metadata')
        if packet is not None:
            xml = packet.get_object().get_data()[:400000].decode('utf-8', errors='replace')
            parts.append(html.unescape(re.sub(r'<[^>]*>', ' ', xml)))
        return '\n'.join(parts)
    except Exception:
        return ''


def metadata_has_doi(reader, pattern):
    return page_has_doi(metadata_text(reader), pattern)


# Version is recorded and never used as a reason to reject. Official articles stay "published" (no reader-facing label).
VERSION_PREPRINT = re.compile(r'(?:medrxiv|biorxiv)\s+preprint|\bthis\s+(?:article\s+is\s+a\s+)?preprint\b', re.I)
VERSION_PROOF_EXTRA = re.compile(r'\buncorrected\s+proof\b|\bauthors?\'?s?\s+proof\b', re.I)
PAYWALL = re.compile(
    r'(?:sign\s+in|log\s+in|login\s+to|subscribe\s+to\s+(?:access|read|this)|purchase\s+(?:this|access)|'
    r'access\s+denied|institutional\s+(?:login|access)|buy\s+this\s+article|cookies?\s+(?:are\s+)?required)',
    re.I)
ANY_DOI = re.compile(r'(?<![0-9A-Za-z])10\.\d{4,9}\s*/\s*[^\s]')


def publication_version(page_text):
    """Watermarks on the first page only. A later mention of a preprint does not relabel the file."""
    head = (page_text or '')[:800]
    if PROOF_STAGE.search(head) or VERSION_PROOF_EXTRA.search(head):
        return 'proof'
    if VERSION_PREPRINT.search(head):
        return 'preprint'
    if 'accepted manuscript' in head.casefold():
        return 'accepted'
    return 'published'


def claimed_pattern(doi, strict=False):
    wrapped = r'\s*'.join(re.escape(c) for c in doi)
    if strict:
        return (r'''(?:^|(?<=[\s(:'"<\[{])|(?<=\bdoi\.org/))''' + wrapped
                + r'''(?=$|\s|[.,;:)\]}'">]+(?=\s|$))''')
    return r'(?<![a-z0-9])' + wrapped + r'(?![a-z0-9])'


def readable_page(text):
    shown = re.sub(r'\s+', '', text or '')
    letters = len(re.sub(r'[^A-Za-z]', '', shown))
    return letters >= 20 and letters * 2 >= len(shown)


def direct_title_on_page(text, title, cleaned=None):
    """Title as the upload check's direct match: exact text, a dropped section label, or ß read as fl. Not a spelling variant."""
    if exact_title_matches(text, title, cleaned):
        return True
    plain = TITLE_MARKUP.sub('', title or '')
    if '\u00df' in (text or '') and exact_title_matches(text.replace('\u00df', 'fl'), plain, None):
        return True
    stripped = SECTION_LABEL.sub('', plain)
    if stripped != plain and len(normalized(stripped)) >= 5:
        return exact_title_matches(text, stripped, cleaned) or (
            '\u00df' in (text or '') and exact_title_matches(text.replace('\u00df', 'fl'), stripped, None))
    return False


def title_signal(text, title, cleaned, doi_confirmed):
    if direct_title_on_page(text, title, cleaned) or title_matches(text, title, cleaned):
        return True
    if not doi_confirmed or re.search(r'\bmedical\s+news\s+in\s+brief\b', text or '', re.I):
        return False
    plain = TITLE_MARKUP.sub('', title or '')
    return any(catalog_title_variant(text, candidate) for candidate in (plain, SECTION_LABEL.sub('', plain)))


def later_page_doi(texts, doi):
    """Claimed DOI on a page after the first, skipping a references page that also carries several other DOIs."""
    pattern = claimed_pattern(doi)
    target = doi.lower()
    for text in texts[1:]:
        if not page_has_doi(text, pattern):
            continue
        others = set()
        for match in re.finditer(r'10\.\d{4,9}/[^\s"<>()\[\],;]+', text, re.I):
            token = match.group(0).lower().rstrip('.')
            if not token or token.endswith('/') or target.startswith(token) or token.startswith(target):
                continue
            others.add(token)
        if len(others) <= 1:
            return True
    return False


def worker_level(texts, cleaned, reader, doi, title):
    """Upload-precheck decision on one parser's text. Empty string means this reading is not enough to accept.
    A different article's DOI is not accepted. DOI and title that exist only in file metadata are not enough."""
    page = texts[0] if texts else ''
    pattern = claimed_pattern(doi)
    doi_page = page_has_doi(page, pattern)
    doi_in_pages = doi_page or any(page_has_doi(text, pattern) for text in texts)
    later = (not doi_page) and later_page_doi(texts, doi)
    meta_blob = metadata_text(reader) if reader is not None else ''
    meta = page_has_doi(meta_blob, pattern)
    doi_confirmed = doi_in_pages or later or meta
    title_direct = direct_title_on_page(page, title, cleaned)
    title_ok = title_signal(page, title, cleaned, doi_confirmed)
    page_foreign = ANY_DOI.search(page or '') and not doi_page and not any(page_has_doi(text, pattern) for text in texts)
    meta_foreign = ANY_DOI.search(meta_blob) and not meta and not doi_in_pages
    if page_foreign or (meta_foreign and title_ok):
        return ''
    # A login or paywall page may repeat the title and keep the DOI in metadata only. Without the DOI in the
    # page text, that page is not the article.
    if PAYWALL.search('\n'.join(texts[:3])) and not doi_in_pages:
        return ''
    if doi_page and title_ok:
        return 'full'
    if title_ok and meta and not doi_in_pages:
        return 'metadata_doi'
    if title_ok and later:
        return 'doi_later_page'
    if title_ok and doi_in_pages:
        return 'full'
    matched = TITLE_MARKUP.sub('', title or '')
    stripped = SECTION_LABEL.sub('', matched)
    matched_len = len(normalized(stripped if stripped != matched and direct_title_on_page(page, stripped, cleaned) else matched))
    if title_direct and not doi_confirmed and not page_foreign and not ANY_DOI.search(meta_blob) and matched_len >= 20:
        return 'title_only'
    if not readable_page(page) and doi_page:
        expected = normalized(title)
        meta_title = False
        for part in (meta_blob or '').split('\n'):
            value = normalized(part)
            if len(value) >= 10 and (expected in value or (value in expected and len(value) >= len(expected) * 0.8)):
                meta_title = True
                break
        return 'metadata_title' if meta_title else 'doi_only'
    return ''


def clearly_other_article(texts, doi, title, cleaned):
    """Readable first page of a different paper: its own DOI, not this title and not this DOI."""
    page = texts[0] if texts else ''
    if not readable_page(page):
        return False
    pattern = claimed_pattern(doi)
    if any(page_has_doi(text, pattern) for text in texts):
        return False
    if direct_title_on_page(page, title, cleaned) or title_matches(page, title, cleaned):
        return False
    return bool(ANY_DOI.search(page))


def relaxed_identity(pairs, reader, doi, title):
    """Second-pass identity at the same bar as the upload precheck. One parser's reading is enough when the other
    did not extract a different article. Both still have to open every page; that check happens before this."""
    if any(repository_cover_title(texts[0] if texts else '') is not None for texts, _cleaned in pairs):
        return False
    if any(clearly_other_article(texts, doi, title, cleaned) for texts, cleaned in pairs):
        return False
    if any(document_identity_matches([(texts, cleaned)], reader, doi, title) for texts, cleaned in pairs):
        return True
    return any(worker_level(texts, cleaned, reader, doi, title) for texts, cleaned in pairs)


CFF_FONT_BYTES = 256 * 1024
CFF_PAGE_BYTES = 1024 * 1024
CFF_PAGE_FONTS = 24
CFF_DECODER = r"""
const fs = require('node:fs'), vm = require('node:vm');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), context);
const readFont = vm.runInContext('machineCffFont', context);
const codeMap = vm.runInContext('machineSimpleCodeMap', context);
const fonts = JSON.parse(fs.readFileSync(0, 'utf8'));
const maps = fonts.map(({data, base, differences}) => {
    const font = readFont(Buffer.from(data, 'base64'));
    return font ? Object.fromEntries(codeMap(font, base, new Map(differences))) : {};
});
process.stdout.write(JSON.stringify(maps));
"""


def bounded_cff_bytes(font_file, limit):
    # Bypass pypdf's unbounded get_data() for this optional decoding pass.
    raw = font_file._data
    filters = font_file.get('/Filter')
    if len(raw) > limit:
        return None
    if filters is None:
        return raw
    if filters in ('/FlateDecode', '/Fl') or filters in (['/FlateDecode'], ['/Fl']):
        if font_file.get('/DecodeParms'):
            return None
        inflater = zlib.decompressobj()
        decoded = inflater.decompress(raw, limit + 1)
        if inflater.eof and len(decoded) <= limit:
            return decoded
    return None


def cff_pdf_encoding(font):
    encoding = font.get('/Encoding')
    if encoding is None:
        return '', []
    encoding = encoding.get_object()
    if isinstance(encoding, str):
        return encoding.removeprefix('/'), []
    differences = []
    code = -1
    for entry in encoding.get('/Differences', ()):
        if isinstance(entry, int) and 0 <= entry <= 255:
            code = entry
        elif isinstance(entry, str) and entry.startswith('/') and 0 <= code <= 255 and len(entry) <= 128:
            differences.append((code, entry[1:]))
            code += 1
        else:
            raise ValueError('Invalid simple-font encoding')
        if len(differences) > 256:
            raise ValueError('Too many simple-font differences')
    return encoding.get('/BaseEncoding', '').removeprefix('/'), differences


def read_cff_pages_with_pypdf(reader, identity_pages):
    """Supply glyph maps to pypdf when a Type 1C font lacks ToUnicode. MuPDF reads the original independently."""
    from pypdf.generic import DecodedStreamObject, NameObject

    fonts, inputs, seen = [], [], set()
    for page in reader.pages[:identity_pages]:
        resources = page.get('/Resources')
        table = resources and resources.get_object().get('/Font')
        if not table:
            continue
        remaining, attempts = CFF_PAGE_BYTES, 0
        for reference in table.get_object().values():
            if not remaining or attempts >= CFF_PAGE_FONTS:
                break
            try:
                font = reference.get_object()
                if id(font) in seen or font.get('/Subtype') != '/Type1' or '/ToUnicode' in font:
                    continue
                seen.add(id(font))
                descriptor = font.get('/FontDescriptor')
                stream = descriptor and descriptor.get_object().get('/FontFile3')
                if not stream:
                    continue
                stream = stream.get_object()
                if stream.get('/Subtype') != '/Type1C':
                    continue
                attempts += 1
                limit = min(CFF_FONT_BYTES, remaining)
                data = bounded_cff_bytes(stream, limit)
                remaining -= len(data) if data else limit
                if not data:
                    continue
                base, differences = cff_pdf_encoding(font)
                inputs.append({'data': base64.b64encode(data).decode('ascii'), 'base': base, 'differences': differences})
                fonts.append(font)
            except (AttributeError, TypeError, ValueError, zlib.error):
                continue
    if not fonts:
        return None
    worker_source = Path(__file__).resolve().parents[1] / 'edge/src/04a-machine-pdf.js'
    result = subprocess.run(['node', '-e', CFF_DECODER, str(worker_source)], input=json.dumps(inputs),
                            text=True, capture_output=True, timeout=8, check=True)
    added = []
    try:
        for font, mapping in zip(fonts, json.loads(result.stdout)):
            if not mapping:
                continue
            cmap = DecodedStreamObject()
            pairs = [f'<{code:02X}> <{mapping.get(str(code), chr(0xFFFD)).encode("utf-16-be").hex()}>'
                     for code in range(256)]
            cmap.set_data(('1 begincodespacerange\n<00> <FF>\nendcodespacerange\n'
                           + ''.join(f'{len(pairs[at:at + 64])} beginbfchar\n'
                                     + '\n'.join(pairs[at:at + 64]) + '\nendbfchar\n'
                                     for at in range(0, len(pairs), 64))).encode('ascii'))
            font[NameObject('/ToUnicode')] = cmap
            added.append(font)
        return [page.extract_text() or '' for page in reader.pages[:identity_pages]] if added else None
    finally:
        for font in added:
            del font['/ToUnicode']


def document_identity_matches(first_pages, reader, doi, title):
    wrapped_doi = r'\s*'.join(re.escape(c) for c in doi)
    pattern = r'(?<![a-z0-9])' + wrapped_doi + r'(?![a-z0-9])'
    strict_pattern = (r'''(?:^|(?<=[\s(:'"<\[{])|(?<=\bdoi\.org/))''' + wrapped_doi
                      + r'''(?=$|\s|[.,;:)\]}'">]+(?=\s|$))''')
    if not all(any(page_has_doi(text, pattern) for text in texts) for texts, _ in first_pages):
        return False
    covers = [repository_cover_title(texts[0]) for texts, _ in first_pages]
    if any(cover is not None for cover in covers):
        expected = normalized(TITLE_MARKUP.sub('', title))
        return all(cover is not None and normalized(cover) == expected and len(texts) >= 2
                   and expected in normalized(texts[1]) and page_has_doi(texts[1], strict_pattern)
                   for (texts, _), cover in zip(first_pages, covers))
    unmatched = [texts[0] for texts, clean in first_pages if not title_matches(texts[0], title, clean)]
    if not unmatched:
        return True
    if any(re.search(r'\bmedical\s+news\s+in\s+brief\b', texts[0], re.I) for texts, _ in first_pages):
        return False
    plain_title = TITLE_MARKUP.sub('', title)
    candidates = (plain_title, SECTION_LABEL.sub('', plain_title))
    return (all(any(catalog_title_variant(text, candidate) for candidate in candidates) for text in unmatched)
            and (all(page_has_doi(text, strict_pattern) for text in unmatched)
                 or (metadata_has_doi(reader, strict_pattern)
                     and all(any(page_has_doi(text, strict_pattern) for text in texts) for texts, _ in first_pages))))


def verify(path, doi, title, release_sha256=None):
    """release_sha256: sha256 recorded when a maintainer released this exact file; only then is the DOI-in-full-text check skipped."""
    released = release_sha256 is not None
    result = {'verified': False, 'pages': 0, 'method': RELEASE_METHOD if released else METHOD, 'reason': 'invalid_pdf'}
    try:
        data = Path(path).read_bytes()
        result.update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        if released and (not re.fullmatch(r'[a-f0-9]{64}', str(release_sha256)) or result['sha256'] != release_sha256):
            result['reason'] = 'identity_mismatch'
            return result
        if not 51200 <= len(data) <= 20 * 1024 * 1024 or not data.startswith(b'%PDF-') or not re.search(rb'%%EOF\s*$', data[-1024:]):  # must match LIBRARY_MAX_PDF_BYTES
            return result
        if not re.fullmatch(r'10\.\d{4,9}/[^\s<>?#@\\]{1,200}', doi) or doi != doi.lower() or len(normalized(title)) < 5:
            result['reason'] = 'invalid_identity'
            return result
        import fitz
        from pypdf import PdfReader
        recovered = False
        try:
            reader = PdfReader(path, strict=True)
            pypdf_page_count = len(reader.pages)
        except Exception:
            recovered = True
            reader = PdfReader(path, strict=False)
            if reader.is_encrypted:
                return result
            pypdf_page_count = len(reader.pages)
        with fitz.open(path) as document:
            if document.needs_pass or not 1 <= pypdf_page_count <= 200 or document.page_count != pypdf_page_count:
                return result
            pypdf_texts, fitz_texts = [], []
            cleaned_pypdf = cleaned_fitz = None
            for number, page in enumerate(reader.pages):
                parsed = page.extract_text() or ''
                rendered_page = document.load_page(number)
                text = rendered_page.get_text('text') or ''
                pypdf_texts.append(parsed)
                fitz_texts.append(text)
                scale = min(1 / 3, 2000 / max(rendered_page.rect.width, rendered_page.rect.height, 1))
                pixels = rendered_page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                if pixels.width < 1 or pixels.height < 1 or not pixels.samples:
                    return result
                if number == 0:
                    if 'accepted manuscript' in parsed.casefold():
                        pypdf_runs = []
                        def visit(run, cm, tm, font, size):
                            x = tm[4] * cm[0] + tm[5] * cm[2] + cm[4]
                            y = tm[4] * cm[1] + tm[5] * cm[3] + cm[5]
                            pypdf_runs.append((run, x, rendered_page.rect.height - y))
                        page.extract_text(visitor_text=visit)
                        cleaned_pypdf = without_margin_numbers(pypdf_runs, rendered_page.rect.width)
                    if 'accepted manuscript' in text.casefold():
                        blocks = rendered_page.get_text('dict', flags=fitz.TEXTFLAGS_DICT & ~fitz.TEXT_PRESERVE_IMAGES)['blocks']
                        fitz_runs = [(span['text'], span['bbox'][0], span['bbox'][1])
                                     for block in blocks if block['type'] == 0
                                     for line in block['lines'] for span in line['spans']]
                        cleaned_fitz = without_margin_numbers(fitz_runs, rendered_page.rect.width)
            if recovered and not any(value.strip() for value in pypdf_texts):
                return result
            result['pages'] = pypdf_page_count
            result['version'] = publication_version((pypdf_texts[0] if pypdf_texts else '') + '\n' + (fitz_texts[0] if fitz_texts else ''))
        # Version is recorded above and is not an accept/reject input.
        # Identity matches the upload precheck: either parser may carry the evidence when the other did not
        # extract a different article. A file that is clearly another paper, or a login/paywall page, still fails.
        if released:
            if not (exact_title_matches(pypdf_texts[0], title, cleaned_pypdf)
                    and exact_title_matches(fitz_texts[0], title, cleaned_fitz)):
                result['reason'] = 'identity_mismatch'
                return result
        elif not document_identity_matches([(pypdf_texts, cleaned_pypdf), (fitz_texts, cleaned_fitz)], reader, doi, title):
            fitz_pages = (fitz_texts, cleaned_fitz)
            enhanced = None
            if (not re.search(r'\bmedical\s+news\s+in\s+brief\b', fitz_texts[0], re.I)
                    and document_identity_matches([fitz_pages], reader, doi, title)):
                identity_pages = 2 if repository_cover_title(fitz_texts[0]) is not None else 1
                try:
                    enhanced = read_cff_pages_with_pypdf(reader, identity_pages)
                except Exception:
                    pass  # Optional font recovery fails closed.
                if enhanced is not None:
                    enhanced.extend(pypdf_texts[identity_pages:])
            enhanced_pairs = [(enhanced, cleaned_pypdf), fitz_pages] if enhanced is not None else None
            if enhanced_pairs is not None and document_identity_matches(enhanced_pairs, reader, doi, title):
                pass
            elif not relaxed_identity(enhanced_pairs or [(pypdf_texts, cleaned_pypdf), fitz_pages], reader, doi, title):
                result['reason'] = 'identity_mismatch'
                return result
        result.update(verified=True, reason='verified', **({'skipped': list(RELEASE_SKIPPED)} if released else {}))
    except Exception:
        # No extracted text, file paths or parser exceptions leave the verifier.
        pass
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('path')
    parser.add_argument('--doi', required=True)
    parser.add_argument('--title', required=True)
    parser.add_argument('--released-sha256', default=None)
    args = parser.parse_args()
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024 * 1024,) * 2)
        resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    except (ImportError, ValueError):
        pass
    print(json.dumps(verify(args.path, args.doi, args.title, args.released_sha256)))


if __name__ == '__main__':
    main()
