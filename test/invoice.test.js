'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const BRIDGE = path.join(__dirname, '..', 'lib', 'bridge.py');

function parseInvoice(payload) {
    const result = spawnSync(PYTHON, [BRIDGE, 'invoice_parse'], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

test('generic German invoice text is parsed', () => {
    const result = parseInvoice({
        from: 'Stadtwerke Musterstadt <billing@stadtwerke.de>',
        subject: 'Rechnung',
        text: [
            'Stadtwerke Musterstadt GmbH',
            'Rechnungsnummer: RE-2027-0815',
            'Rechnungsdatum 03.01.2027',
            'Ladevorgang 02.01.2027 18:15 - 19:05',
            'Energie 32,45 kWh',
            'Preis 0,45 EUR/kWh',
            'Zwischensumme netto 13,09 €',
            'MwSt. 19% 2,49 €',
            'Gesamtbetrag inkl. MwSt. 15,58 €',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    const invoice = result.invoices[0];
    assert.equal(invoice.invoice, 'RE-2027-0815');
    assert.equal(invoice.provider, 'Stadtwerke Musterstadt');
    assert.equal(invoice.kwh, 32.45);
    assert.equal(invoice.cost, 15.58);
    assert.equal(invoice.start, '2027-01-02T17:15:00Z');
    assert.equal(invoice.end, '2027-01-02T18:05:00Z');
    assert.equal(invoice.precision, 'range');
    assert.equal(invoice.profile, 'generic');
    assert.ok(invoice.confidence >= 0.7, String(invoice.confidence));
});

test('generic English invoice text is parsed', () => {
    const result = parseInvoice({
        from: 'FastCharge Ltd <billing@fastcharge.example>',
        subject: 'Invoice FC-778899',
        text: [
            'FastCharge Ltd',
            'Invoice number FC-778899',
            'Date 2027-01-04',
            'Charging session 2027-01-04 08:10 - 08:42',
            'Energy 24.5 kWh',
            'Unit price 0.55 EUR/kWh',
            'Subtotal 11.35 EUR',
            'VAT 2.16 EUR',
            'Total amount 13.51 EUR',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    const invoice = result.invoices[0];
    assert.equal(invoice.invoice, 'FC-778899');
    assert.equal(invoice.kwh, 24.5);
    assert.equal(invoice.cost, 13.51);
    assert.equal(invoice.start, '2027-01-04T07:10:00Z');
    assert.equal(invoice.end, '2027-01-04T07:42:00Z');
    assert.equal(invoice.profile, 'generic');
    assert.equal(invoice.warnings.length, 0, JSON.stringify(invoice.warnings));
});

test('Electra profile extracts invoice, energy, total and charge time', () => {
    const result = parseInvoice({
        from: 'Electra <help@go-electra.com>',
        subject: 'Ihre Rechnung',
        filename: 'UN20261228-009018.pdf',
        text: [
            'Rechnungsnummer ',
            'UN20261228-009018',
            'Rechnungsdatum 28.12.2026',
            'Electra SAS',
            'Gesamtenergie 19 % 98,531 kWh 0,34 €/kWh 28,15 € 5,35 € 33,50 €',
            'Gesamtbetrag (exkl. Steuern)',
            '28,15 €',
            'MwSt. 19 %',
            '5,35 €',
            'Gesamtbetrag (inkl. Steuern)',
            '33,50 €',
            'Gebühr',
            'Charge',
            '28.12.2026 11:41 - 43 Min. 18 Sek.',
            'Butzbach - Gerhardt Bauzentrum',
            'Zeekr 7GT',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    const invoice = result.invoices[0];
    assert.equal(invoice.profile, 'electra');
    assert.equal(invoice.provider, 'Electra');
    assert.equal(invoice.invoice, 'UN20261228-009018');
    assert.equal(invoice.kwh, 98.531);
    assert.equal(invoice.cost, 33.5);
    assert.equal(invoice.pricePerKwh, 0.34);
    assert.equal(invoice.start, '2026-12-28T10:41:00Z');
    assert.equal(invoice.end, '2026-12-28T11:24:18Z');
    assert.equal(invoice.location, 'Butzbach - Gerhardt Bauzentrum');
});

test('date-only invoice gets lower precision and noon placeholder', () => {
    const result = parseInvoice({
        from: 'Stadtwerke <billing@stadtwerke.de>',
        text: ['Rechnungsnummer: RE-DATE-1', 'Datum 03.01.2027', 'Energie 20,0 kWh', 'Gesamtbetrag 10,00 €'].join('\n'),
    });
    const invoice = result.invoices[0];
    assert.equal(invoice.precision, 'date');
    assert.equal(invoice.date, '2027-01-03');
    assert.equal(invoice.start, '2027-01-03T11:00:00Z');
    assert.equal(invoice.end, '2027-01-03T11:00:00Z');
    assert.ok(invoice.warnings.some(warning => /noon placeholder/.test(warning)));
});

test('IMAP message parser reads invoice text from mail body without pypdf', () => {
    const raw = [
        'From: Stadtwerke <billing@stadtwerke.de>',
        'To: invoices@example.test',
        'Subject: Rechnung RE-2027-0815',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Rechnungsnummer: RE-2027-0815',
        'Datum 03.01.2027',
        'Energie 20,0 kWh',
        'Gesamtbetrag 10,00 EUR',
    ].join('\r\n');
    const script = [
        'import json, sys',
        'from invoice_imap import _parse_message',
        "print(json.dumps(_parse_message('7', sys.stdin.buffer.read(), 'Europe/Berlin')))",
    ].join('\n');
    const result = spawnSync(PYTHON, ['-c', script], {
        input: raw,
        encoding: 'utf8',
        env: {
            ...process.env,
            PYTHONPATH: path.join(__dirname, '..', 'lib'),
            PYTHONDONTWRITEBYTECODE: '1',
        },
    });
    assert.equal(result.status, 0, result.stderr);
    const message = JSON.parse(result.stdout);
    assert.equal(message.uid, '7');
    assert.equal(message.invoices.length, 1, JSON.stringify(message));
    assert.equal(message.invoices[0].invoice, 'RE-2027-0815');
    assert.equal(message.invoices[0].source, 'email-body');
    assert.equal(message.invoices[0].kwh, 20);
    assert.equal(message.invoices[0].cost, 10);
});

test('invoice number fallback recognises OCR-style IDs without label', () => {
    const result = parseInvoice({
        from: 'Example Energy <billing@example.test>',
        text: [
            'Ladevorgang 02.01.2027 10:00 - 10:30',
            'Energie 12,5 kWh',
            'Gesamtbetrag 4,50 EUR',
            'Beleg UN20270102-001234',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    assert.equal(result.invoices[0].invoice, 'UN20270102-001234');
    assert.equal(result.invoices[0].kwh, 12.5);
    assert.equal(result.invoices[0].cost, 4.5);
});

test('IMAP folder names use modified UTF-7 for non-ASCII names', () => {
    const script = [
        'import json, sys',
        'from invoice_imap import _imap_utf7_encode, _quote_mailbox',
        'print(json.dumps({"ascii": _imap_utf7_encode("Rechnungen"), "umlaut": _imap_utf7_encode("Rechnungen/Ümlaut"), "quote": _quote_mailbox("Mein Ordner")}))',
    ].join('\n');
    const result = spawnSync(PYTHON, ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: path.join(__dirname, '..', 'lib'), PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.ascii, 'Rechnungen');
    assert.match(data.umlaut, /^Rechnungen\/&.+mlaut$/);
    assert.equal(data.quote, '"Mein Ordner"');
});

test('Electra profile falls back to an unlabelled invoice ID from OCR', () => {
    const result = parseInvoice({
        from: 'Electra <help@go-electra.com>',
        subject: 'Ihre Rechnung',
        text: [
            'Rechnungsnummer',
            'Beleg UN20271231-1234',
            'Rechnungsdatum 31.12.2026',
            'Electra SAS',
            'Gesamtenergie 19 % 19,531 kWh 0,34 €/kWh 6,64 € 1,10 € 7,74 €',
            'Charge',
            '30.12.2026 11:41 - 30 Min.',
            'Butzbach - Gerhardt Bauzentrum',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    const invoice = result.invoices[0];
    assert.equal(invoice.profile, 'electra');
    assert.equal(invoice.invoice, 'UN20271231-1234');
    assert.equal(invoice.kwh, 19.531);
    assert.equal(invoice.cost, 7.74);
});

test('IMAP filter keywords match From/Subject case-insensitively', () => {
    const script = [
        'import json',
        'from invoice_imap import _parse_filters, _message_matches_filter',
        'raw = b"From: Electra <help@go-electra.com>\\r\\nSubject: Rechnung Q1\\r\\n\\r\\nbody"',
        'print(json.dumps({"filters": _parse_filters("Electra, Rechnung;\\nenbw"), "yes": _message_matches_filter(raw, ["electra"]), "no": _message_matches_filter(raw, ["enbw"])}))',
    ].join('\n');
    const result = spawnSync(PYTHON, ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: path.join(__dirname, '..', 'lib'), PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.deepEqual(data.filters, ['electra', 'rechnung', 'enbw']);
    assert.equal(data.yes, true);
    assert.equal(data.no, false);
});

test('IMAP message parser detects image attachments for OCR', () => {
    const script = [
        'import json, base64',
        'from invoice_imap import _extract_message_parts, _parse_message',
        'raw = (',
        '  "From: Electra <help@go-electra.com>\\r\\nSubject: Rechnung\\r\\nMIME-Version: 1.0\\r\\n"',
        '  "Content-Type: multipart/mixed; boundary=XX\\r\\n\\r\\n--XX\\r\\n"',
        '  "Content-Type: image/png; name=\\"scan.png\\"\\r\\nContent-Disposition: attachment; filename=\\"scan.png\\"\\r\\n"',
        '  "Content-Transfer-Encoding: base64\\r\\n\\r\\n" + base64.b64encode(b"fakepng").decode() + "\\r\\n--XX--\\r\\n"',
        ')',
        'import email, email.policy',
        'msg = email.message_from_bytes(raw.encode(), policy=email.policy.default)',
        'att, bodies = _extract_message_parts(msg)',
        'print(json.dumps({"kinds": [k for _, _, k in att], "names": [n for n, _, _ in att]}))',
    ].join('\n');
    const result = spawnSync(PYTHON, ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: path.join(__dirname, '..', 'lib'), PYTHONDONTWRITEBYTECODE: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.deepEqual(data.kinds, ['image']);
    assert.deepEqual(data.names, ['scan.png']);
});

test('non-EUR invoices are flagged for review instead of treated as euro', () => {
    const result = parseInvoice({
        from: 'FastCharge Inc <billing@fastcharge.example>',
        text: [
            'FastCharge Inc',
            'Invoice number FC-USD-42',
            'Date 2027-01-04',
            'Charging session 2027-01-04 08:10 - 08:42',
            'Energy 24.5 kWh',
            'Total amount 12.50 USD',
        ].join('\n'),
    });
    assert.equal(result.ok, true);
    const invoice = result.invoices[0];
    assert.equal(invoice.currency, 'USD');
    assert.equal(invoice.cost, null);
    assert.ok(
        invoice.warnings.some(warning => /non-EUR currency USD/.test(warning)),
        JSON.stringify(invoice.warnings),
    );
});
