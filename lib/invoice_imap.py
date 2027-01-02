"""IMAP delivery for invoice parsing (stdlib only).

The adapter calls `invoice_fetch` for UNSEEN messages in the configured
folder, imports/queues them, then calls `invoice_mark` to move handled
messages to a processed/error folder (or just mark them seen).
"""

from __future__ import annotations

import email
import email.policy
import html
import imaplib
import re
import ssl
from email.utils import parsedate_to_datetime

from invoices import InvoiceError, parse_invoice_pdf, parse_invoice_text


def _cfg(payload):
    cfg = (payload or {}).get('invoiceImap') or {}
    host = str(cfg.get('host') or '').strip()
    user = str(cfg.get('user') or '').strip()
    password = str(cfg.get('password') or '')
    if not host or not user or not password:
        raise InvoiceError('IMAP host, user and password are required')
    port = int(cfg.get('port') or (993 if cfg.get('secure', True) else 143))
    return {
        'host': host,
        'port': port,
        'secure': bool(cfg.get('secure', True)),
        'user': user,
        'password': password,
        'folder': str(cfg.get('folder') or 'Rechnungen'),
        'processedFolder': str(cfg.get('processedFolder') or ''),
        'errorFolder': str(cfg.get('errorFolder') or ''),
        'timezone': str(cfg.get('timezone') or payload.get('timezone') or 'Europe/Berlin'),
        'timeout': int(cfg.get('timeout') or 30),
        'limit': max(1, min(100, int(cfg.get('limit') or 50))),
        'ocr': cfg.get('ocr', payload.get('ocr', True)) is not False,
    }


def _quote_mailbox(name):
    name = str(name or '')
    if not name:
        return '""'
    if re.search(r'[\s"\\()]', name):
        return '"' + name.replace('\\', '\\\\').replace('"', '\\"') + '"'
    return name


def _connect(cfg):
    if cfg['secure']:
        client = imaplib.IMAP4_SSL(
            cfg['host'], cfg['port'], timeout=cfg['timeout'], ssl_context=ssl.create_default_context()
        )
    else:
        client = imaplib.IMAP4(cfg['host'], cfg['port'], timeout=cfg['timeout'])
        client.starttls(ssl_context=ssl.create_default_context())
    client.login(cfg['user'], cfg['password'])
    return client


def _html_to_text(value):
    value = re.sub(r'(?is)<(script|style)[^>]*>.*?</\1>', ' ', value)
    value = re.sub(r'(?i)<br\s*/?>|</p>|</div>|</tr>|</li>', '\n', value)
    value = re.sub(r'<[^>]+>', ' ', value)
    return html.unescape(value)


def _extract_message_parts(msg):
    attachments = []
    bodies = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = (part.get_content_type() or '').lower()
        disposition = (part.get_content_disposition() or '').lower()
        filename = part.get_filename() or ''
        payload = part.get_payload(decode=True) or b''
        if ctype == 'application/pdf' or filename.lower().endswith('.pdf'):
            attachments.append((filename or 'invoice.pdf', payload))
            continue
        if disposition == 'attachment':
            continue
        if ctype in ('text/plain', 'text/html') and payload:
            charset = part.get_content_charset() or 'utf-8'
            try:
                text = payload.decode(charset, errors='replace')
            except LookupError:
                text = payload.decode('utf-8', errors='replace')
            if ctype == 'text/html':
                text = _html_to_text(text)
            if text.strip():
                bodies.append(text)
    return attachments, bodies


def _parse_message(uid, raw, timezone_name, ocr=True):
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    subject = str(msg.get('Subject') or '')
    sender = str(msg.get('From') or '')
    date_header = str(msg.get('Date') or '')
    try:
        date = parsedate_to_datetime(date_header).isoformat()
    except Exception:
        date = date_header
    attachments, bodies = _extract_message_parts(msg)
    invoices = []
    errors = []
    filenames = []
    for filename, data in attachments:
        filenames.append(filename)
        try:
            if not data:
                raise InvoiceError('empty PDF attachment')
            parsed = parse_invoice_pdf(
                data,
                sender=sender,
                subject=subject,
                filename=filename,
                timezone_name=timezone_name,
                ocr=ocr,
            )
            parsed['source'] = 'pdf-ocr' if parsed.get('ocr') else 'pdf'
            parsed['filename'] = filename
            invoices.append(parsed)
        except Exception as exc:  # keep processing other attachments
            errors.append(f'{filename}: {exc}')
    if not invoices and bodies:
        body_text = '\n'.join(bodies)
        try:
            parsed = parse_invoice_text(
                body_text, sender=sender, subject=subject, filename='', timezone_name=timezone_name
            )
            if parsed.get('kwh') is not None and parsed.get('cost') is not None:
                parsed['source'] = 'email-body'
                parsed['filename'] = ''
                invoices.append(parsed)
            else:
                errors.append('no usable invoice data in email body')
        except Exception as exc:
            errors.append(f'email body: {exc}')
    if not attachments and not bodies:
        errors.append('no PDF attachment or text body')
    return {
        'uid': str(uid),
        'from': sender,
        'subject': subject,
        'date': date,
        'attachments': filenames,
        'invoices': invoices,
        'errors': errors,
    }


def _ensure_folder(client, name):
    if not name:
        return
    try:
        client.create(_quote_mailbox(name))
    except Exception:
        # Folder may already exist or server may not allow CREATE; moving will
        # surface a real problem if the target is unusable.
        pass


def _move_uid(client, uid, target):
    quoted = _quote_mailbox(target)
    try:
        status, _ = client.uid('MOVE', str(uid), quoted)
        if status == 'OK':
            return True
    except Exception:
        pass
    status, _ = client.uid('COPY', str(uid), quoted)
    if status != 'OK':
        return False
    client.uid('STORE', str(uid), '+FLAGS', '(\\Deleted)')
    client.expunge()
    return True


def _invoice_fetch(payload, cfg):
    client = None
    try:
        client = _connect(cfg)
        status, _ = client.select(_quote_mailbox(cfg['folder']), readonly=False)
        if status != 'OK':
            raise InvoiceError(f'cannot select folder {cfg["folder"]}')
        status, data = client.uid('SEARCH', None, 'UNSEEN')
        if status != 'OK':
            raise InvoiceError('IMAP search failed')
        uids = (data[0] or b'').split()[: cfg['limit']]
        messages = []
        for uid in uids:
            status, msg_data = client.uid('FETCH', uid, '(BODY.PEEK[])')
            if status != 'OK':
                messages.append(
                    {'uid': uid.decode(), 'from': '', 'subject': '', 'date': '', 'attachments': [], 'invoices': [], 'errors': ['IMAP fetch failed']}
                )
                continue
            raw = b''
            for item in msg_data or []:
                if isinstance(item, tuple) and len(item) >= 2 and isinstance(item[1], (bytes, bytearray)):
                    raw = bytes(item[1])
                    break
            if not raw:
                messages.append(
                    {'uid': uid.decode(), 'from': '', 'subject': '', 'date': '', 'attachments': [], 'invoices': [], 'errors': ['empty message']}
                )
                continue
            messages.append(_parse_message(uid.decode(), raw, cfg['timezone'], ocr=cfg['ocr']))
        return {'ok': True, 'messages': messages}
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass


def _invoice_mark(payload, cfg):
    processed = [str(uid) for uid in ((payload or {}).get('processed') or [])]
    failed = [str(uid) for uid in ((payload or {}).get('error') or [])]
    if not processed and not failed:
        return {'ok': True, 'processed': 0, 'moved': 0, 'failed': []}
    client = None
    moved = 0
    mark_failed = []
    try:
        client = _connect(cfg)
        status, _ = client.select(_quote_mailbox(cfg['folder']), readonly=False)
        if status != 'OK':
            raise InvoiceError(f'cannot select folder {cfg["folder"]}')
        if cfg['processedFolder']:
            _ensure_folder(client, cfg['processedFolder'])
        if cfg['errorFolder']:
            _ensure_folder(client, cfg['errorFolder'])
        for uid, target in [(uid, cfg['processedFolder']) for uid in processed] + [
            (uid, cfg['errorFolder']) for uid in failed
        ]:
            ok = _move_uid(client, uid, target) if target else False
            if not ok:
                # No target folder configured or move failed: mark seen so the
                # message is not processed again; report the fallback.
                try:
                    status, _ = client.uid('STORE', uid, '+FLAGS', '(\\Seen)')
                    if status == 'OK' and not target:
                        moved += 1
                    else:
                        mark_failed.append(uid)
                except Exception:
                    mark_failed.append(uid)
            else:
                moved += 1
        return {'ok': True, 'processed': moved, 'failed': mark_failed}
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass


def handle_imap_action(action, payload):
    try:
        cfg = _cfg(payload)
        if action == 'invoice_fetch':
            return _invoice_fetch(payload, cfg)
        if action == 'invoice_mark':
            return _invoice_mark(payload, cfg)
        raise InvoiceError(f'unknown IMAP action: {action}')
    except InvoiceError as exc:
        return {'ok': False, 'error': str(exc)}
    except Exception as exc:
        return {'ok': False, 'error': f'{exc.__class__.__name__}: {exc}'}
