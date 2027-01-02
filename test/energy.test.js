const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/energy');

// Windows runners provide `python`, not `python3`.
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

test('haversine Berlin-Mitte ~1km', () => {
    const d = E.haversineMeters(52.52, 13.405, 52.529, 13.405);
    assert.ok(d > 900 && d < 1100, d);
});

test('tariff matching by place and time', () => {
    const tariffs = E.parseTariffs([
        { name: 'home-night', lat: 52.52, lon: 13.405, radiusM: 200, pricePerKwh: 0.25, from: '22:00', to: '06:00' },
        { name: 'home-day', lat: 52.52, lon: 13.405, radiusM: 200, pricePerKwh: 0.35 },
        { name: 'ionity', lat: 51.0, lon: 13.7, radiusM: 200, pricePerKwh: 0.79 },
    ]);
    assert.equal(tariffs.length, 3);
    const night = new Date(2026, 0, 1, 23, 30);
    assert.equal(E.matchTariff(tariffs, 52.52, 13.405, night).name, 'home-night');
    const noon = new Date(2026, 0, 1, 12, 0);
    assert.equal(E.matchTariff(tariffs, 52.52, 13.405, noon).name, 'home-day');
    assert.equal(E.matchTariff(tariffs, 51.0, 13.7, noon).name, 'ionity');
    assert.equal(E.matchTariff(tariffs, 48.0, 11.0, noon), null);
});

test('session settle splits charger energy, battery gain and losses', () => {
    const t0 = Date.UTC(2026, 0, 1, 22, 0);
    const polls = [0, 1, 2].map(i => ({ ts: t0 + i * 3600000, chargePowerKw: 11, batteryLevelPct: 50 + i * 5 }));
    const res = E.settleSession({ polls, capacityKwh: 100, efficiencyPct: 88, pricePerKwh: 0.25 });
    assert.equal(res.gainPct, 10);
    assert.ok(res.chargerKwh >= 22 && res.chargerKwh < 24, res.chargerKwh);
    assert.equal(res.batteryKwh, 10);
    assert.ok(res.lossKwh > 0);
    assert.equal(res.cost, Math.round(res.chargerKwh * 0.25 * 1000) / 1000);
});

test('power integration is trapezoidal and trusted when preferPower is set', () => {
    const t0 = Date.UTC(2026, 0, 1, 12, 0);
    const ramp = [
        { ts: t0, chargePowerKw: 0, batteryLevelPct: 20 },
        { ts: t0 + 60000, chargePowerKw: 120, batteryLevelPct: 20.1 },
        { ts: t0 + 120000, chargePowerKw: 60, batteryLevelPct: 20.2 },
    ];
    const integrated = E.integrateSession(ramp);
    // Intervals: avg(0,120)=60 kW for 1 min + avg(120,60)=90 kW for 1 min = 2.5 kWh.
    assert.ok(Math.abs(integrated.energyKwh - 2.5) < 1e-9, String(integrated.energyKwh));
    const trusted = E.settleSession({
        polls: ramp,
        capacityKwh: 100,
        efficiencyPct: 88,
        pricePerKwh: 0.34,
        preferPower: true,
    });
    assert.equal(trusted.chargerKwh, 2.5);
    assert.equal(trusted.batteryKwh, 0.2);
    assert.equal(trusted.lossKwh, 2.3);
    assert.equal(trusted.cost, 0.85);

    // Power integral below the SoC gain is lifted to the battery gain (loss 0),
    // not to gain / efficiency; fallback keeps gain / efficiency.
    const short = [
        { ts: t0, chargePowerKw: 120, batteryLevelPct: 20 },
        { ts: t0 + 60000, chargePowerKw: 120, batteryLevelPct: 23 },
    ];
    const trustedShort = E.settleSession({
        polls: short,
        capacityKwh: 100,
        efficiencyPct: 88,
        pricePerKwh: 0.34,
        preferPower: true,
    });
    assert.equal(trustedShort.chargerKwh, 3);
    assert.equal(trustedShort.lossKwh, 0);
    assert.equal(trustedShort.cost, 1.02);
    const fallback = E.settleSession({ polls: short, capacityKwh: 100, efficiencyPct: 88, pricePerKwh: 0.34 });
    assert.equal(fallback.chargerKwh, 3.409);
    assert.equal(fallback.cost, 1.16);
});

test('smart charge waits for cheap window, charges when forced', () => {
    const tariffs = E.parseTariffs([
        { name: 'night', pricePerKwh: 0.2, from: '22:00', to: '06:00' },
        { name: 'day', pricePerKwh: 0.4 },
    ]);
    const base = {
        pluggedIn: true,
        batteryPct: 50,
        targetPct: 90,
        capacityKwh: 100,
        chargePowerKw: 11,
        tariffs,
        lat: null,
        lon: null,
    };
    assert.equal(E.decideSmartCharge({ ...base, now: new Date(2026, 0, 1, 12, 0), departureHhMm: '07:00' }), 'wait');
    assert.equal(E.decideSmartCharge({ ...base, now: new Date(2026, 0, 1, 23, 0), departureHhMm: '07:00' }), 'charge');
    assert.equal(E.decideSmartCharge({ ...base, now: new Date(2026, 0, 1, 23, 30), departureHhMm: '' }), 'charge');
    assert.equal(E.decideSmartCharge({ ...base, pluggedIn: false, now: new Date() }), 'idle');
    assert.equal(E.decideSmartCharge({ ...base, batteryPct: 95, targetPct: 90, now: new Date() }), 'idle');
});

test('bridge mock works with pip-less venv (no traceback, exit 0)', () => {
    const { spawnSync, execFileSync } = require('node:child_process');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const venvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brokenvenv-'));
    try {
        execFileSync(PYTHON, ['-m', 'venv', '--without-pip', venvDir], { stdio: 'ignore' });
    } catch {
        return;
    }
    const result = spawnSync(PYTHON, ['lib/bridge.py', 'vehicles'], {
        input: JSON.stringify({ username: 'mock', password: 'mock' }),
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
        env: { ...process.env, ZEEKR_VENV: venvDir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).mock, true);
});

test('day entries accumulate and sum over ranges', () => {
    const days = {};
    E.addDayEntry(days, '2026-11-08', { kwh: 10.5, cost: 3.15, tripKm: 163, tripCount: 1 });
    E.addDayEntry(days, '2026-11-08', { kwh: 2, bogus: 99 });
    assert.equal(days['2026-11-08'].kwh, 12.5);
    assert.equal(days['2026-11-08'].tripKm, 163);
    assert.equal(days['2026-11-08'].bogus, undefined);
    const week = E.sumDayRange(days, ['2026-11-02', '2026-11-08']);
    assert.equal(week.kwh, 12.5);
    assert.equal(week.tripCount, 1);
    assert.match(E.dayKeyLocal(new Date(2026, 10, 9)), /^2026-11-09$/);
    assert.equal(E.lastNDayKeys(3, new Date(2026, 10, 9)).length, 3);
});

test('zones parse and match first hit', () => {
    const zones = E.parseZones('[{"name":"Office","lat":52.5,"lon":13.4},{"name":"Bad"}]');
    assert.equal(zones.length, 1);
    assert.equal(zones[0].radiusM, 150);
    assert.equal(E.matchZone(zones, 52.5005, 13.4005), 'Office');
    assert.equal(E.matchZone(zones, 48, 11), null);
    assert.equal(E.matchZone(zones, null, 13), null);
    assert.deepEqual(E.parseZones('broken'), []);
});

test('trip cost and CSV builders quote delimiters', () => {
    assert.equal(E.tripCostKwh(38, 0.3), 11.4);
    assert.equal(E.tripCostKwh(null, 0.3), 0);
    assert.equal(E.tripCostKwh(5, null), 0);
    const csv = E.sessionsToCsv([
        { vin: 'V', startTime: 'a', endTime: 'b', kwh: 10, cost: 3, tariff: 'A;B', pricePerKwh: 0.3, lossKwh: 1 },
    ]);
    const lines = csv.split('\n');
    assert.equal(lines[0], 'vin;startTime;endTime;kwh;cost;tariff;pricePerKwh;lossKwh');
    assert.match(lines[1], /"A;B"/);
    const trips = E.tripsToCsv([
        {
            vin: 'V',
            startTime: 'a',
            endTime: 'b',
            distanceKm: 4,
            durationMin: 13,
            avgSpeedKmh: 17,
            usedKwh: 1,
            consumptionKwh100km: 25,
            cost: 0.3,
            startLevel: 83,
            endLevel: 82,
        },
    ]);
    assert.match(trips.split('\n')[0], /^vin;startTime;endTime;distanceKm/);
});

test('tariff shares accumulate and sum per month', () => {
    const days = {};
    E.addTariffShare(days, '2026-11-18', 'EnBW', 20, 15.9);
    E.addTariffShare(days, '2026-11-18', 'EnBW', 2.5, 1.99);
    E.addTariffShare(days, '2026-11-19', 'Ionity', 10, 7.9);
    assert.deepEqual(days['2026-11-18'].tariffs, { EnBW: { kwh: 22.5, cost: 17.89 } });
    const month = E.sumTariffs(days, ['2026-11-01', '2026-11-18', '2026-11-19']);
    assert.deepEqual(month, { EnBW: { kwh: 22.5, cost: 17.89 }, Ionity: { kwh: 10, cost: 7.9 } });
    assert.deepEqual(E.sumTariffs({}, ['2026-11-18']), {});
});

test('html tables escape and cap at 10 rows', () => {
    const trips = Array.from({ length: 12 }, (_, i) => ({
        startTime: `2026-11-${String(12 - i).padStart(2, '0')}T10:00:00.000Z`,
        distanceKm: 111 - i,
        durationMin: 10,
        consumptionKwh100km: 20,
        cost: 1,
    }));
    const html = E.tripsToHtml(trips);
    assert.equal((html.match(/<tr><td>/g) || []).length, 10);
    // Newest first (111), oldest two cut off (no 100/101).
    assert.ok(html.includes('>111<'), html.slice(0, 300));
    assert.ok(!html.includes('>100<') && !html.includes('>101<'));
    const sess = E.sessionsToHtml([{ startTime: '2026-11-18T16:30:00.000Z', kwh: 1, cost: 2, tariff: 'A<B' }]);
    assert.ok(sess.includes('A&lt;B'), sess);
    assert.ok(sess.includes('<table>'), sess);
});

test('power while driving is excluded from integration', () => {
    const t0 = Date.UTC(2026, 0, 1, 10, 0);
    const driving = [0, 1, 2, 3].map(i => ({
        ts: t0 + i * 600000,
        chargePowerKw: 60,
        batteryLevelPct: 50,
        speedKmh: i === 2 ? 60 : 0,
    }));
    // Intervals touching the moving poll are skipped: only 10 of 30 min integrate.
    const res = E.integrateSession(driving);
    assert.equal(res.energyKwh, 10);
    const parked = [0, 1, 2].map(i => ({
        ts: t0 + i * 600000,
        chargePowerKw: 50,
        batteryLevelPct: 50,
        speedKmh: 0,
    }));
    assert.ok(Math.abs(E.integrateSession(parked).energyKwh - 50 / 3) < 1e-9);
    // Missing speed (old samples) fails open.
    const legacy = [0, 1].map(i => ({ ts: t0 + i * 600000, chargePowerKw: 11, batteryLevelPct: 50 }));
    assert.ok(Math.abs(E.integrateSession(legacy).energyKwh - 11 / 6) < 1e-9);
});

test('newestFirst sorts by startTime descending', () => {
    const asc = [
        { startTime: '2026-11-05T10:00:00.000Z', kwh: 1 },
        { startTime: '2026-11-08T10:00:00.000Z', kwh: 3 },
        { startTime: '2026-11-18T10:00:00.000Z', kwh: 2 },
    ];
    const sorted = E.newestFirst(asc);
    assert.deepEqual(
        sorted.map(s => s.kwh),
        [2, 3, 1],
    );
    assert.deepEqual(
        asc.map(s => s.kwh),
        [1, 3, 2],
        'input untouched',
    );
});
