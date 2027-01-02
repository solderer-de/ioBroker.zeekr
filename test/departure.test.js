'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function runPython(script, input) {
    const result = spawnSync(PYTHON, ['-c', script], {
        input: input ? JSON.stringify(input) : undefined,
        encoding: 'utf8',
        env: {
            ...process.env,
            PYTHONPATH: path.join(__dirname, '..', 'lib'),
            PYTHONDONTWRITEBYTECODE: '1',
        },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

test('departure preset builds cycle/once plans with PR #104 defaults', () => {
    const data = runPython(`
import datetime, json
import departure as d
now = datetime.datetime(2027, 1, 2, 12, 0, 0)  # Saturday
summer = d.build_departure_plan({"name": "Sommer", "time": "08:30", "repeatDays": [1, 3, 5], "preset": "summer"}, now=now, slot=2)
winter = d.build_departure_plan({
    "name": "Winter", "time": "07:15", "preset": "winter",
    "equipment": {"heatedSeats": ["front-left", "rear-left"], "ventilatedSeats": [], "steeringHeat": True, "climate": True},
}, now=now)
print(json.dumps({"summer": summer, "winter": winter}))
`);
    const summer = data.summer;
    assert.equal(summer.btId, 2);
    assert.equal(summer.bookingType, 0);
    assert.equal(summer.temporaryTime, '2027:01:04:08:30:00');
    assert.equal(summer.csSetting.sts, 1);
    assert.equal(summer.csSetting.temp, '22.5');
    assert.equal(summer.ventiSettings.filter(s => s.sts === 1).length, 2);
    assert.equal(summer.whlSetting.sts, 0);
    const winter = data.winter;
    assert.equal(winter.bookingType, 1);
    assert.equal(winter.temporaryTime, '2027:01:03:07:15:00');
    assert.deepEqual(
        winter.heatSettings.filter(s => s.sts === 1).map(s => s.location),
        [1, 3],
    );
    assert.equal(winter.ventiSettings.filter(s => s.sts === 1).length, 0);
    assert.equal(winter.whlSetting.sts, 1);
});

test('departure slots keep disabled plans and only reuse deleted slots', () => {
    const data = runPython(`
import json
import departure as d
plans = [{"btId": 1, "displaySts": 1, "sts": 0}, {"btId": 2, "displaySts": 1, "sts": 1}, {"btId": 3, "displaySts": 0}]
print(json.dumps({
    "slot": d.next_departure_slot(plans),
    "pending": d.next_departure_slot(plans, [3]),
    "full": d.next_departure_slot([{"btId": i, "displaySts": 1} for i in range(1, 6)]),
    "visible": [p["btId"] for p in d.filter_visible_plans(plans)],
}))
`);
    assert.equal(data.slot, 3);
    assert.equal(data.pending, 4);
    assert.equal(data.full, null);
    assert.deepEqual(data.visible, [1, 2]);
});

test('departure validation rejects bad temperature, seats and missing comfort', () => {
    const data = runPython(`
import datetime, json
import departure as d
now = datetime.datetime(2027, 1, 2, 12, 0, 0)
out = {}
for name, req in {
    "temp": {"time": "10:00", "climate": True, "temperature": 30},
    "comfort": {"time": "10:00"},
    "seat": {"time": "10:00", "climate": True, "seatHeating": {"unknowable": 2}},
    "level": {"time": "10:00", "climate": True, "seatHeating": {"front-left": 9}},
    "day": {"time": "10:00", "climate": True, "repeatDays": [0]},
}.items():
    try:
        d.build_departure_plan(req, now=now)
        out[name] = "ok"
    except d.DepartureError as exc:
        out[name] = str(exc)
print(json.dumps(out))
`);
    assert.match(data.temp, /16\.0\.\.28\.0/);
    assert.match(data.comfort, /at least one comfort/);
    assert.match(data.seat, /unknown seat/);
    assert.match(data.level, /0\.\.3/);
    assert.match(data.day, /1\.\.7/);
});

test('departure edit preserves timing and re-enables an expired once plan', () => {
    const data = runPython(`
import datetime, json
import departure as d
now = datetime.datetime(2027, 1, 2, 12, 0, 0)
existing = {
    "btId": 4, "name": "Winter", "sts": 0, "displaySts": 1, "bookingType": 1,
    "temporaryTime": "2027:01:01:07:15:00",
    "cycleTimes": [{"day": i, "sts": 0, "time": "07:15:00"} for i in range(1, 8)],
    "preHeatSts": 1,
    "csSetting": {"duration": 10, "sts": 1, "temp": "22.5"},
    "ventiSettings": [{"duration": 10, "level": 10, "location": 1, "sts": 0}],
    "heatSettings": [{"duration": 10, "level": 3, "location": 1, "sts": 1}],
    "whlSetting": {"duration": 10, "level": 2, "sts": 1},
}
enabled = d.build_departure_plan({"enabled": True}, existing=existing, now=now)
edited = d.build_departure_plan({"temperature": 21.5}, existing=enabled, now=now)
print(json.dumps({"enabled": enabled, "edited": edited}))
`);
    assert.equal(data.enabled.sts, 1);
    assert.equal(data.enabled.temporaryTime, '2027:01:03:07:15:00');
    assert.equal(data.edited.temporaryTime, data.enabled.temporaryTime);
    assert.equal(data.edited.csSetting.temp, '21.5');
    assert.equal(data.edited.preHeatSts, 1);
    assert.equal(data.edited.whlSetting.sts, 1);
});

test('departure bridge assigns slots and sends start/edit/stop commands', () => {
    const data = runPython(`
import datetime, json
import departure as d
plans = [{"btId": 1, "displaySts": 1, "sts": 1, "name": "A", "bookingType": 1, "temporaryTime": "2027:01:03:08:00:00", "cycleTimes": []}]
sent = []
def fake_get(client, vin):
    return [dict(p) for p in plans]
def fake_set(client, vin, command, setting):
    sent.append({"command": command, "setting": setting})
    return {"sessionId": "s1"}
d.api_get_plans = fake_get
d.api_set_plan = fake_set
now = datetime.datetime(2027, 1, 2, 12, 0, 0)
created = d.save_departure(None, "VIN", {"name": "Neu", "time": "08:00", "preset": "summer"}, now=now)
edited = d.save_departure(None, "VIN", {"btId": 1, "temperature": 21.0}, now=now)
deleted = d.save_departure(None, "VIN", {"btId": 1, "command": "stop"}, now=now)
print(json.dumps({"created": created, "edited": edited, "deleted": deleted, "sent": sent}))
`);
    assert.equal(data.created.slot, 2);
    assert.equal(data.sent[0].command, 'start');
    assert.equal(data.sent[0].setting.btId, 2);
    assert.equal(data.sent[1].command, 'edit');
    assert.equal(data.sent[1].setting.csSetting.temp, '21.0');
    assert.equal(data.sent[2].command, 'stop');
    assert.equal(data.sent[2].setting.sts, 0);
    assert.equal(data.sent[2].setting.displaySts, 0);
});
