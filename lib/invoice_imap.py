"""IMAP delivery for invoice parsing (stdlib only).

The adapter calls `invoice_fetch` for UNSEEN messages in the configured
folder, imports/queues them, then calls `invoice_mark` to move handled
messages to a processed/error folder (or just mark them seen).
"""

from __future__ import annotations

import base64
import email
import email.policy
import html
import imaplib
import json
import re
import ssl
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime

from invoices import InvoiceError, parse_invoice_image, parse_invoice_pdf, parse_invoice_text


def _cfg(payload):
    cfg = (payload or {}).get('invoiceImap') or {}
    host = str(cfg.get('host') or '').strip()
    user = str(cfg.get('user') or '').strip()
    password = str(cfg.get('password') or '')
    auth = str(cfg.get('auth') or 'password').strip().lower()
    oauth_refresh = str(cfg.get('oauthRefreshToken') or '')
    oauth_client_id = str(cfg.get('oauthClientId') or '')
    oauth_client_secret = str(cfg.get('oauthClientSecret') or '')
    oauth_token_url = str(cfg.get('oauthTokenUrl') or '').strip()
    if not host or not user:
        raise InvoiceError('IMAP host and user are required')
    if auth == 'oauth2':
        if not (oauth_refresh and oauth_client_id and oauth_client_secret and oauth_token_url):
            raise InvoiceError('OAuth2 requires token URL, client id/secret and refresh token')
    elif not password:
        raise InvoiceError('IMAP password is required')
    port = int(cfg.get('port') or (993 if cfg.get('secure', True) else 143))
    return {
        'host': host,
        'port': port,
        'secure': bool(cfg.get('secure', True)),
        'auth': auth,
        'user': user,
        'password': password,
        'oauthRefreshToken': oauth_refresh,
        'oauthClientId': oauth_client_id,
        'oauthClientSecret': oauth_client_secret,
        'oauthTokenUrl': oauth_token_url,
        'folder': str(cfg.get('folder') or 'Rechnungen'),
        'processedFolder': str(cfg.get('processedFolder') or ''),
        'errorFolder': str(cfg.get('errorFolder') or ''),
        'timezone': str(cfg.get('timezone') or payload.get('timezone') or 'Europe/Berlin'),
        'timeout': int(cfg.get('timeout') or 30),
        'limit': max(1, min(100, int(cfg.get('limit') or 50))),
        'ocr': cfg.get('ocr', payload.get('ocr', True)) is not False,
        'filters': _parse_filters(cfg.get('filter')),
    }


def _parse_filters(value):
    """Comma/semicolon/newline separated From/Subject keywords (case-insensitive)."""
    if isinstance(value, (list, tuple)):
        raw = [str(item) for item in value]
    else:
        raw = re.split(r'[,;\n]+', str(value or ''))
    return [item.strip().lower() for item in raw if item and item.strip()]


def _message_matches_filter(raw, filters):
    if not filters:
        return True
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    haystack = f"{msg.get('From') or ''}\n{msg.get('Subject') or ''}".lower()
    return any(term in haystack for term in filters)


def _imap_utf7_encode(value):
    """RFC 3501 modified UTF-7 folder name encoding (needed for umlauts)."""
    out = []
    pending = []

    def flush():
        if pending:
            raw = ''.join(pending).encode('utf-16-be')
            encoded = base64.b64encode(raw).decode('ascii').rstrip('=').replace('/', ',')
            out.append('&' + encoded + '-')
            pending.clear()

    for ch in str(value or ''):
        if 0x20 <= ord(ch) <= 0x7E:
            flush()
            out.append('&-' if ch == '&' else ch)
        else:
            pending.append(ch)
    flush()
    return ''.join(out)


def _quote_mailbox(name):
    name = _imap_utf7_encode(str(name or ''))
    if not name:
        return '""'
    if re.search(r'[\s"\\()]', name):
        return '"' + name.replace('\\', '\\\\').replace('"', '\\"') + '"'
    return name


def _oauth_access_token(cfg):
    data = urllib.parse.urlencode(
        {
            'grant_type': 'refresh_token',
            'refresh_token': cfg['oauthRefreshToken'],
            'client_id': cfg['oauthClientId'],
            'client_secret': cfg['oauthClientSecret'],
        }
    ).encode('utf-8')
    request = urllib.request.Request(
        cfg['oauthTokenUrl'],
        data=data,
        method='POST',
        headers={'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            payload = json.loads(response.read().decode('utf-8'))
    except Exception as exc:
        raise InvoiceError(f'OAuth2 token request failed: {exc}') from exc
    token = str(payload.get('access_token') or '')
    if not token:
        error = str(payload.get('error_description') or payload.get('error') or 'no access_token')
        raise InvoiceError(f'OAuth2 token request failed: {error[:200]}')
    return token


def _connect(cfg):
    if cfg['secure']:
        client = imaplib.IMAP4_SSL(
            cfg['host'], cfg['port'], timeout=cfg['timeout'], ssl_context=ssl.create_default_context()
        )
    else:
        client = imaplib.IMAP4(cfg['host'], cfg['port'], timeout=cfg['timeout'])
        client.starttls(ssl_context=ssl.create_default_context())
    if cfg['auth'] == 'oauth2':
        token = _oauth_access_token(cfg)
        auth_string = f"user={cfg['user']}\x01auth=Bearer {token}\x01\x01".encode('utf-8')
        try:
            status, _ = client.authenticate('XOAUTH2', lambda _: auth_string)
            if status != 'OK':
                raise InvoiceError('XOAUTH2 authentication failed')
        except imaplib.IMAP4.error as exc:
            raise InvoiceError(f'XOAUTH2 authentication failed: {str(exc)[:160]}') from exc
    else:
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
            attachments.append((filename or 'invoice.pdf', payload, 'pdf'))
            continue
        if ctype in ('image/jpeg', 'image/png', 'image/webp') or filename.lower().endswith(
            ('.jpg', '.jpeg', '.png', '.webp')
        ):
            attachments.append((filename or 'invoice-image', payload, 'image'))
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
    for filename, data, kind in attachments:
        filenames.append(filename)
        try:
            if not data:
                raise InvoiceError('empty attachment')
            if kind == 'image':
                parsed = parse_invoice_image(
                    data, sender=sender, subject=subject, filename=filename, timezone_name=timezone_name
                )
            else:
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


def _uid_validity(client):
    try:
        typ, data = client.response('UIDVALIDITY')
        if typ == 'UIDVALIDITY' and data and data[0]:
            return data[0].decode() if isinstance(data[0], bytes) else str(data[0])
    except Exception:
        pass
    return ''


def _invoice_fetch(payload, cfg):
    client = None
    try:
        client = _connect(cfg)
        status, _ = client.select(_quote_mailbox(cfg['folder']), readonly=False)
        if status != 'OK':
            raise InvoiceError(f'cannot select folder {cfg["folder"]}')
        uid_validity = _uid_validity(client)
        state = (payload or {}).get('imapState') or {}
        last_uid = 0
        if state and str(state.get('uidValidity') or '') == uid_validity:
            if not state.get('folder') or str(state.get('folder')) == cfg['folder']:
                try:
                    last_uid = max(0, int(state.get('lastUid') or 0))
                except (TypeError, ValueError):
                    last_uid = 0
        # Track processed UIDs instead of relying on UNSEEN: already opened
        # invoice mails must be processed too. UIDVALIDITY resets the cursor.
        status, data = client.uid('SEARCH', None, 'ALL')
        if status != 'OK':
            raise InvoiceError('IMAP search failed')
        all_uids = []
        for token in (data[0] or b'').split():
            try:
                value = int(token)
            except (TypeError, ValueError):
                continue
            if value > last_uid:
                all_uids.append(value)
        all_uids.sort()
        uids = [str(uid).encode() for uid in all_uids[: cfg['limit']]]
        messages = []
        filtered = 0
        for uid in uids:
            uid_text = uid.decode()
            status, msg_data = client.uid('FETCH', uid, '(BODY.PEEK[])')
            if status != 'OK':
                messages.append(
                    {'uid': uid_text, 'from': '', 'subject': '', 'date': '', 'attachments': [], 'invoices': [], 'errors': ['IMAP fetch failed']}
                )
                continue
            raw = b''
            for item in msg_data or []:
                if isinstance(item, tuple) and len(item) >= 2 and isinstance(item[1], (bytes, bytearray)):
                    raw = bytes(item[1])
                    break
            if not raw:
                messages.append(
                    {'uid': uid_text, 'from': '', 'subject': '', 'date': '', 'attachments': [], 'invoices': [], 'errors': ['empty message']}
                )
                continue
            if not _message_matches_filter(raw, cfg['filters']):
                # Keyword filter (From/Subject): leave the message untouched in
                # the mailbox, but advance the UID cursor so it is not fetched
                # again on every poll.
                filtered += 1
                continue
            messages.append(_parse_message(uid_text, raw, cfg['timezone'], ocr=cfg['ocr']))
        return {
            'ok': True,
            'messages': messages,
            'filtered': filtered,
            'uidValidity': uid_validity,
            'lastUid': max(all_uids) if all_uids else last_uid,
            'folder': cfg['folder'],
        }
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


def _invoice_test(payload, cfg):
    client = None
    try:
        client = _connect(cfg)
        status, _ = client.select(_quote_mailbox(cfg['folder']), readonly=True)
        if status != 'OK':
            raise InvoiceError(f'cannot select folder {cfg["folder"]}')
        uid_validity = ''
        try:
            typ, data = client.response('UIDVALIDITY')
            if typ == 'UIDVALIDITY' and data and data[0]:
                uid_validity = data[0].decode() if isinstance(data[0], bytes) else str(data[0])
        except Exception:
            uid_validity = ''
        return {'ok': True, 'folder': cfg['folder'], 'uidValidity': uid_validity}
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
        if action == 'invoice_imap_test':
            return _invoice_test(payload, cfg)
        raise InvoiceError(f'unknown IMAP action: {action}')
    except InvoiceError as exc:
        return {'ok': False, 'error': str(exc)}
    except Exception as exc:
        return {'ok': False, 'error': f'{exc.__class__.__name__}: {exc}'}
