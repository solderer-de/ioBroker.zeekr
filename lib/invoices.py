"""Universal charging-invoice parsing and optional IMAP delivery.

Pure standard library for text parsing; pypdf is imported lazily only when a
PDF has to be extracted. Provider-specific profiles (Electra first) refine
known layouts, the generic extractor handles other providers and returns a
confidence/warnings so the adapter can ask for review instead of guessing.
"""

from __future__ import annotations

import base64
import email
import email.policy
import hashlib
import html
import imaplib
import io
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo


class InvoiceError(Exception):
    pass


def normalize_text(text):
    text = str(text or '')
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    text = text.replace('\u00a0', ' ').replace('\u202f', ' ').replace('\u2009', ' ')
    lines = [re.sub(r'[ \t]+', ' ', line).strip() for line in text.split('\n')]
    return '\n'.join(lines).strip()


def parse_number(raw, german=None):
    s = str(raw or '').strip().replace(' ', '').replace('\u00a0', '')
    negative = s.startswith('-')
    s = re.sub(r'[^\d.,]', '', s)
    if not s:
        return None
    if '.' in s and ',' in s:
        if s.rfind(',') > s.rfind('.'):
            s = s.replace('.', '').replace(',', '.')
        else:
            s = s.replace(',', '')
    elif ',' in s:
        if s.count(',') > 1:
            # 1,234,567 or 1,23,456: thousands separators; last part is decimal only if short
            parts = s.split(',')
            if len(parts[-1]) in (1, 2):
                s = ''.join(parts[:-1]) + '.' + parts[-1]
            else:
                s = ''.join(parts)
        elif german is False and re.fullmatch(r'\d{1,3},\d{3}', s):
            s = s.replace(',', '')
        else:
            s = s.replace(',', '.')
    elif '.' in s:
        if s.count('.') > 1:
            s = s.replace('.', '')
        elif german is True and re.fullmatch(r'\d{1,3}\.\d{3}', s):
            s = s.replace('.', '')
    try:
        value = float(s)
    except ValueError:
        return None
    return -value if negative else value


def to_iso(dt):
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def get_zone(name):
    try:
        return ZoneInfo(str(name or 'Europe/Berlin'))
    except Exception:
        return ZoneInfo('Europe/Berlin')


def _is_german(text):
    return bool(
        re.search(
            r'Gesamtbetrag|Rechnungsnummer|Rechnungsdatum|MwSt|Stückpreis|Gesamtenergie|'
            r'Gebühr|Bruttobetrag|Endbetrag|Rechnungsbetrag|Ladevorgang|Ladedauer|Betrag',
            text,
            re.I,
        )
    )


def _sender_parts(sender):
    sender = str(sender or '')
    match = re.match(r'^\s*"?([^"<]+?)"?\s*<([^>]+)>', sender)
    if match:
        return match.group(1).strip(), match.group(2).strip().lower()
    if '@' in sender:
        return '', sender.strip().lower()
    return sender.strip(), ''


def provider_name(text, sender='', subject=''):
    display, address = _sender_parts(sender)
    domain = address.split('@')[-1] if address else ''
    combined = f'{sender}\n{subject or ""}'
    if re.search(r'electra|go-electra\.com', f'{combined}\n{text[:800]}', re.I):
        return 'Electra'
    if display and len(display) <= 60 and not re.search(
        r'^(no-?reply|noreply|info|service|support|rechnung|billing|invoice|mail)$', display, re.I
    ):
        return display
    if domain:
        host = domain.removeprefix('www.')
        parts = host.split('.')
        if len(parts) >= 3 and parts[-2] in ('co', 'com', 'org', 'net'):
            base = parts[-3]
        elif len(parts) >= 2:
            base = parts[-2]
        else:
            base = host
        return base.replace('-', ' ').replace('_', ' ').title()[:60]
    for line in text.splitlines()[:25]:
        clean = line.strip()
        if 2 <= len(clean) <= 80 and re.search(
            r'(GmbH|AG|SE|KG|OHG|e\.V\.|Energy|Energie|Charging|Mobility|Stadtwerke|Electra|Ionity|EnBW|Tesla)',
            clean,
            re.I,
        ):
            return clean[:60]
    return 'unknown'


def extract_invoice_number(text):
    patterns = [
        r'(?im)^[ \t]*(?:Rechnungsnummer|Rechnungs-Nr\.?|Rechnung\s+Nr\.?|Rechnungsnr\.?|'
        r'Belegnummer|Beleg-Nr\.?|Invoice\s*(?:number|no\.?|#)?|Receipt\s*(?:number|no\.?|#)?)'
        r'[ \t]*[:\-]?[ \t]*(?:\n[ \t]*)?([A-Za-z0-9][A-Za-z0-9._/\-]{2,})',
        r'(?i)(?:Rechnungsnummer|Rechnungs-Nr\.?|Belegnummer|Invoice\s*(?:number|no\.?|#))\s*[:\-]?\s*'
        r'([A-Za-z0-9][A-Za-z0-9._/\-]{2,})',
    ]
    for pattern in patterns:
        for match in re.finditer(pattern, text):
            value = match.group(1).strip().rstrip('.,;:')
            if 3 <= len(value) <= 64 and any(ch.isdigit() for ch in value) and not re.fullmatch(
                r'\d{1,2}[./]\d{1,2}[./]\d{2,4}', value
            ):
                return value
    return ''


def _date_from_match(day, month, year):
    try:
        return datetime(int(year), int(month), int(day))
    except ValueError:
        return None


def _parse_electra(text, tz):
    if not re.search(r'electra', text, re.I):
        return None
    inv_match = re.search(r'Rechnungsnummer\s*\n?\s*([A-Za-z0-9][A-Za-z0-9._/\-]+)', text)
    invoice = inv_match.group(1).strip() if inv_match else ''
    energy = re.search(
        r'Gesamtenergie[^\n]*?([0-9][0-9.,]*)\s*kWh\s+([0-9][0-9.,]*)\s*€\s*/\s*kWh\s+'
        r'([0-9][0-9.,]*)\s*€\s+([0-9][0-9.,]*)\s*€\s+([0-9][0-9.,]*)\s*€',
        text,
        re.I,
    )
    if not energy:
        return None
    kwh = parse_number(energy.group(1), True)
    price = parse_number(energy.group(2), True)
    gross = parse_number(energy.group(5), True)
    if not kwh or gross is None:
        return None
    charge = re.search(
        r'(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,3})\s*Min\.?\s*(?:(\d{1,2})\s*Sek\.?)?',
        text,
        re.I,
    )
    start = end = None
    location = ''
    precision = 'range'
    warnings = []
    if charge:
        day, month, year = charge.group(1), charge.group(2), charge.group(3)
        start_local = datetime(
            int(year), int(month), int(day), int(charge.group(4)), int(charge.group(5)), tzinfo=tz
        )
        end_local = start_local + timedelta(minutes=int(charge.group(6)), seconds=int(charge.group(7) or 0))
        start = to_iso(start_local)
        end = to_iso(end_local)
        rest = [line.strip() for line in text[charge.end() :].split('\n') if line.strip()]
        for line in rest:
            if re.search(r'^(Zeekr|Bezahlt|Paid|Invoice|SAS\s+Electra)', line, re.I):
                continue
            if len(line) <= 100 and not line.isdigit():
                location = line
                break
    else:
        warnings.append('no charge time range found')
        precision = 'none'
    date_match = re.search(r'Rechnungsdatum\s+(\d{2})\.(\d{2})\.(\d{4})', text)
    inv_date = None
    if date_match:
        dt = _date_from_match(date_match.group(1), date_match.group(2), date_match.group(3))
        if dt:
            inv_date = dt.date().isoformat()
    return {
        'invoice': invoice,
        'provider': 'Electra',
        'kwh': round(kwh, 3),
        'cost': round(gross, 2),
        'pricePerKwh': round(price, 3) if price is not None else round(gross / kwh, 3),
        'currency': 'EUR',
        'start': start,
        'end': end,
        'date': inv_date or (start[:10] if start else None),
        'location': location,
        'precision': precision,
        'confidence': 0.97 if start and end else 0.75,
        'warnings': warnings,
        'profile': 'electra',
    }


def _extract_kwh_generic(text, german):
    candidates = []
    for line in text.splitlines():
        for match in re.finditer(r'(?<![\d.,])(\d{1,5}(?:[.,]\d{1,3})?)\s*kWh\b(?!\s*/)', line, re.I):
            prefix = line[max(0, match.start() - 10) : match.start()]
            if re.search(r'(?:€|EUR)\s*$', prefix, re.I):
                continue
            value = parse_number(match.group(1), german)
            if value is None or not (0.01 < value < 5000):
                continue
            score = 0
            if re.search(
                r'ges(?:amt)?|summe|total|verbrauch|menge|energie|energy|geladen|charged|charge', line, re.I
            ):
                score += 2
            if re.search(r'€\s*/\s*kWh|eur\s*/\s*kWh', line, re.I):
                score -= 1
            candidates.append((score, value))
    if not candidates:
        return None, []
    best_score = max(score for score, _ in candidates)
    best = [value for score, value in candidates if score == best_score]
    top = max(best)
    warnings = []
    values = sorted({round(value, 3) for score, value in candidates if score == best_score})
    if len(values) > 1 and (max(values) - min(values)) > max(0.05, top * 0.02):
        warnings.append('ambiguous kWh values')
    if best_score <= 0:
        warnings.append('kWh value not labelled as total')
    return top, warnings


def _extract_cost_generic(text, german):
    candidates = []
    for line in text.splitlines():
        for match in re.finditer(
            r'([0-9][0-9.,]*)\s*(?:€|EUR(?![A-Za-z]))|(?:€|EUR(?![A-Za-z]))\s*([0-9][0-9.,]*)',
            line,
            re.I,
        ):
            raw = match.group(1) or match.group(2)
            after = line[match.end() : match.end() + 12]
            if re.search(r'^\s*/\s*kWh', after, re.I):
                continue
            before = line[max(0, match.start() - 12) : match.start()]
            if re.search(r'/\s*$', before):
                continue
            value = parse_number(raw, german)
            if value is None or not (0 <= value < 100000):
                continue
            score = 0
            if re.search(
                r'\bgesamtbetrag\b|\brechnungsbetrag\b|\bendbetrag\b|\bgesamtpreis\b|\bbrutto\b|'
                r'\bamount\s+due\b|\bzu\s+zahlen\b|\bzahlbetrag\b|\btotal\b|\bsumme\b|'
                r'\binkl\.?\s*(?:mwst|steuer|tax)\b',
                line,
                re.I,
            ):
                score += 3
            if (
                re.search(r'zwischensumme|subtotal|\bnetto\b|\bnet\b|\bmwst\b|\bvat\b|\bsteuer\b|\btax\b', line, re.I)
                and score == 0
            ):
                score -= 1
            candidates.append((score, value, line))
    if not candidates:
        return None, []
    positive = [c for c in candidates if c[0] > 0]
    pool = positive or candidates
    best_score = max(score for score, _, _ in pool)
    best = [c for c in pool if c[0] == best_score]
    chosen = max(best, key=lambda c: c[1])
    value = chosen[1]
    warnings = []
    if best_score <= 0:
        warnings.append('total amount not labelled; took largest amount')
    values = sorted({round(c[1], 2) for c in best})
    if len(values) > 1:
        warnings.append('multiple total amounts on invoice')
    return value, warnings


def _extract_dates_generic(text, tz):
    date_tokens = r'(?:\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}/\d{4})'
    start = end = None
    precision = 'none'
    warnings = []

    def parse_dt(token, time_part=None):
        if '.' in token:
            day, month, year = token.split('.')
            dt = _date_from_match(day, month, year)
        elif '/' in token:
            parts = token.split('/')
            if len(parts[0]) == 4:
                year, month, day = parts
            else:
                day, month, year = parts
            dt = _date_from_match(day, month, year)
        else:
            year, month, day = token.split('-')
            dt = _date_from_match(day, month, year)
        if dt is None:
            return None
        if time_part:
            hm = re.match(r'(\d{1,2}):(\d{2})(?::(\d{2}))?', time_part)
            if not hm:
                return None
            dt = dt.replace(hour=int(hm.group(1)), minute=int(hm.group(2)), second=int(hm.group(3) or 0))
        return dt.replace(tzinfo=tz)

    # Full date/time range on the same or two dates.
    range_re = re.compile(
        rf'({date_tokens})(?:\s+(\d{{1,2}}:\d{{2}}(?::\d{{2}})?))?\s*(?:-|–|—|bis|to)\s*'
        rf'(?:({date_tokens})\s+)?(\d{{1,2}}:\d{{2}}(?::\d{{2}})?)',
        re.I,
    )
    for match in range_re.finditer(text):
        if not match.group(2):
            continue
        start_dt = parse_dt(match.group(1), match.group(2))
        end_token = match.group(3) or match.group(1)
        end_dt = parse_dt(end_token, match.group(4))
        if start_dt and end_dt and end_dt > start_dt:
            start, end, precision = to_iso(start_dt), to_iso(end_dt), 'range'
            break
        if start_dt and end_dt and end_dt < start_dt and not match.group(3):
            # A range crossing midnight (23:00 - 01:00).
            end_dt += timedelta(days=1)
            start, end, precision = to_iso(start_dt), to_iso(end_dt), 'range'
            break

    if not start:
        dt_re = re.compile(rf'({date_tokens})(?:\s+(\d{{1,2}}:\d{{2}}(?::\d{{2}})?))?')
        found = None
        for match in dt_re.finditer(text):
            dt = parse_dt(match.group(1), match.group(2))
            if dt:
                found = (dt, match.group(2), match)
                break
        if found:
            dt, time_part, match = found
            if time_part:
                start = to_iso(dt)
                precision = 'datetime'
                dur_re = re.compile(
                    r'(?:Dauer|Ladedauer|duration)[^\d]{0,20}(\d{1,3})\s*(?:Min|minutes?|min\b)\.?'
                    r'(?:\s*(\d{1,2})\s*(?:Sek|sec))?',
                    re.I,
                )
                dur = dur_re.search(text) or re.search(
                    r'(\d{1,3})\s*Min\.?\s*(?:(\d{1,2})\s*Sek\.?)?', text[match.end() : match.end() + 60], re.I
                )
                if dur:
                    end = to_iso(dt + timedelta(minutes=int(dur.group(1)), seconds=int(dur.group(2) or 0)))
                    precision = 'range'
                else:
                    warnings.append('end time missing')
            else:
                date_only = dt.date().isoformat()
                start = end = to_iso(dt.replace(hour=12, minute=0, second=0))
                precision = 'date'
                warnings.append('only date found; noon placeholder used')
                return start, end, precision, date_only, warnings
    if not start:
        warnings.append('no date found')
    date_only = start[:10] if start else None
    return start, end, precision, date_only, warnings


def parse_invoice_text(text, sender='', subject='', filename='', timezone_name='Europe/Berlin'):
    text = normalize_text(text)
    if not text:
        raise InvoiceError('empty invoice text')
    tz = get_zone(timezone_name)
    profile = _parse_electra(text, tz)
    if profile and profile.get('invoice'):
        return profile
    german = _is_german(text)
    kwh, warnings_kwh = _extract_kwh_generic(text, german)
    cost, warnings_cost = _extract_cost_generic(text, german)
    start, end, precision, date_only, warnings_date = _extract_dates_generic(text, tz)
    warnings = warnings_kwh + warnings_cost + warnings_date
    invoice = extract_invoice_number(text)
    if not invoice:
        digest = hashlib.sha1(text.encode('utf-8')).hexdigest()[:12]
        invoice = f'pdf-{digest}'
    provider = provider_name(text, sender, subject)
    confidence = 0.45
    if kwh is not None and cost is not None:
        confidence = 0.35
        if not warnings_kwh and not warnings_cost:
            confidence += 0.25
        if start and end and precision == 'range' and not warnings_date:
            confidence += 0.25
        elif precision == 'date':
            confidence += 0.05
        if invoice and not invoice.startswith('pdf-'):
            confidence += 0.1
        if provider != 'unknown':
            confidence += 0.05
    confidence = max(0.05, min(0.95, round(confidence, 2)))
    return {
        'invoice': invoice,
        'provider': provider,
        'kwh': round(kwh, 3) if kwh is not None else None,
        'cost': round(cost, 2) if cost is not None else None,
        'pricePerKwh': round(cost / kwh, 3) if kwh and cost is not None else None,
        'currency': 'EUR',
        'start': start,
        'end': end,
        'date': date_only,
        'location': '',
        'precision': precision,
        'confidence': confidence,
        'warnings': warnings,
        'profile': 'generic',
    }


def extract_pdf_text(data):
    try:
        from pypdf import PdfReader  # type: ignore
    except ImportError as exc:  # pragma: no cover - exercised only without dependency
        raise InvoiceError('pypdf is not installed (pip install -r requirements.txt)') from exc
    reader = PdfReader(io.BytesIO(data))
    return '\n'.join((page.extract_text() or '') for page in reader.pages)


def parse_invoice_pdf(data, sender='', subject='', filename='', timezone_name='Europe/Berlin'):
    return parse_invoice_text(
        extract_pdf_text(data), sender=sender, subject=subject, filename=filename, timezone_name=timezone_name
    )


def parse_invoice_action(action, payload):
    payload = payload or {}
    timezone_name = payload.get('timezone') or 'Europe/Berlin'
    sender = payload.get('from') or payload.get('sender') or ''
    subject = payload.get('subject') or ''
    filename = payload.get('filename') or ''
    if action == 'invoice_parse':
        pdf_b64 = payload.get('pdfBase64')
        if pdf_b64:
            raw = base64.b64decode(pdf_b64)
            parsed = parse_invoice_pdf(raw, sender, subject, filename, timezone_name)
            parsed['source'] = 'pdf'
        else:
            parsed = parse_invoice_text(payload.get('text') or '', sender, subject, filename, timezone_name)
            parsed['source'] = 'text'
        return {'ok': True, 'invoices': [parsed]}
    if action in ('invoice_fetch', 'invoice_mark'):
        from invoice_imap import handle_imap_action

        return handle_imap_action(action, payload)
    raise InvoiceError(f'unknown invoice action: {action}')
