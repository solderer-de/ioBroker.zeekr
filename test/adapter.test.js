const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { createDeviceBaseId, ZeekrAdapter, suggestRegionForCountry, getErrorHint } = require('../lib/adapter');
const ABRP = require('../lib/abrp');
const {
    collectSecretBackup,
    parseSecretBackup,
    computeSecretsPresence,
    computeAbrpPresence,
    resolveVehicleModel,
    resolveInstanceDataDir,
    SECRET_BACKUP_TYPE,
} = require('../lib/adapter');

// Windows runners provide `python`, not `python3`.
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function createMainAdapterFactory() {
    return require('../main');
}

test('createDeviceBaseId sanitizes VIN identifiers', () => {
    assert.equal(createDeviceBaseId({ vin: 'ABC-123/XYZ' }), 'vehicles.abc_123_xyz');
});

test('createDeviceBaseId falls back to the vehicle name', () => {
    assert.equal(createDeviceBaseId({ name: 'My Car' }), 'vehicles.my_car');
});

test('bridge normalization exposes common vehicle fields', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vehicleName': 'My Car', 'vin': 'ABC123'},
    {'batteryLevel': 82, 'rangeKm': 410, 'odometer': 1234},
    {'pluggedIn': True, 'isCharging': True, 'chargingPower': 11},
    {'lockState': 'locked'}
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.batteryLevel, 82);
    assert.equal(payload.chargePower, 11);
    assert.equal(payload.isCharging, true);
    assert.equal(payload.isLocked, true);
    assert.equal(payload.lockState, 'locked');
});

test('bridge normalization reads EU overseas nested fields', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vehicleName': 'Vehicle', 'vin': 'L6TZC2S57TN148853'},
    {'basicVehicleStatus': {'position': {'latitude': '51.3429106', 'longitude': '12.3867253'}, 'speed': 0, 'engineStatus': 'engine-off'},
     'additionalVehicleStatus': {'electricVehicleStatus': {'chargeLevel': '97.0', 'distanceToEmptyOnBatteryOnly': '648', 'isCharging': False}}},
    {},
    {}
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.batteryLevel, 97);
    assert.equal(payload.rangeKm, 648);
    assert.equal(payload.latitude, 51.3429106);
    assert.equal(payload.longitude, 12.3867253);
    assert.equal(payload.engineStatus, 'engine-off');
    assert.ok(!('raw' in payload), 'no duplicated raw container');
});

test('bridge normalization reads odometer, tyre kPa and cabin temp', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vehicleName': 'Vehicle', 'vin': 'L6TZC2S57TN148853'},
    {'additionalVehicleStatus': {
        'maintenanceStatus': {'odometer': 32, 'tyreStatusDriver': 275, 'tyreStatusPassenger': 286, 'tyreStatusDriverRear': 282, 'tyreStatusPassengerRear': 282,
                              'mainBatteryStatus': {'voltage': 14.325}, 'distanceToService': 32000, 'daysToService': 701,
                              'repairModeActive': True},
        'climateStatus': {'interiorTemp': 15.3, 'exteriorTemp': 9.1}}},
    {},
    {}
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.odometerKm, 32);
    assert.equal(payload.tirePressureFl, 2.75);
    assert.equal(payload.tirePressureFr, 2.86);
    assert.equal(payload.tirePressureRl, 2.82);
    assert.equal(payload.tirePressureRr, 2.82);
    assert.equal(payload.temperature, 15.3);
    assert.equal(payload.battery12v, 14.325);
    assert.equal(payload.distanceToService, 32000);
    assert.equal(payload.daysToService, 701);
    assert.equal(payload.repairModeActive, true);
});

test('bridge normalizes comfort active flags', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vin': 'V1'},
    {'additionalVehicleStatus': {
        'maintenanceStatus': {},
        'climateStatus': {'drvHeatSts': 0, 'steerWhlHeatingSts': '2', 'defrost': '0', 'ventilateStatus': ''}}},
    {},
    {}
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.seatHeatingActive, false);
    assert.equal(payload.defrostActive, false);
    assert.equal(payload.ventActive, false);
    assert.equal(payload.batteryPreheatActive, false);
    assert.ok(!('steeringHeatingActive' in payload), 'no unreliable steering flag');
});

test('bridge maps nested preClimateActive to climateOn', () => {
    const run = status => {
        const result = spawnSync(
            PYTHON,
            [
                '-c',
                `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle({'vin': 'V1'}, ${status}, {}, {})
print(json.dumps(payload))
`,
            ],
            { cwd: path.join(__dirname, '..') },
        );
        assert.equal(result.status, 0, result.stderr.toString());
        return JSON.parse(result.stdout.toString());
    };

    const on = run(`{'additionalVehicleStatus': {'climateStatus': {'preClimateActive': True}}}`);
    assert.equal(on.climateOn, true);
    const off = run(`{'additionalVehicleStatus': {'climateStatus': {'preClimateActive': False}}}`);
    assert.equal(off.climateOn, false);
    const missing = run(`{'additionalVehicleStatus': {'climateStatus': {}}}`);
    assert.equal(missing.climateOn, false);
});

test('bridge derives door/window booleans from safety fields', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vehicleName': 'Vehicle', 'vin': 'V1'},
    {'additionalVehicleStatus': {
        'drivingSafetyStatus': {'doorOpenStatusDriver': 0, 'doorOpenStatusPassenger': '1', 'doorOpenStatusDriverRear': 0, 'doorOpenStatusPassengerRear': 0,
                                'doorLockStatusDriver': 1, 'doorLockStatusPassenger': 1, 'doorLockStatusDriverRear': 1, 'doorLockStatusPassengerRear': 1,
                                'trunkOpenStatus': 0, 'trunkLockStatus': 1, 'engineHoodOpenStatus': 0},
        'climateStatus': {'winPosDriver': 0, 'winPosPassenger': 10, 'winPosDriverRear': 0, 'winPosPassengerRear': 0}}},
    {},
    {}
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.doorsOpen, true);
    assert.equal(payload.doorsLocked, true);
    assert.equal(payload.trunkOpen, false);
    assert.equal(payload.trunkLocked, true);
    assert.equal(payload.hoodOpen, false);
    assert.equal(payload.windowsOpen, true);
    assert.equal(payload.doorOpen.doorOpenStatusPassenger, true);
    assert.equal(payload.doorOpen.trunkOpenStatus, false);
    assert.equal(payload.isLocked, true);
});

test('bridge isLocked prefers explicit flag, falls back to locks then central', () => {
    const run = status => {
        const result = spawnSync(
            PYTHON,
            [
                '-c',
                `import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps(module.normalize_vehicle({'vin': 'V1'}, ${status}, {}, {})))`,
            ],
            { cwd: path.join(__dirname, '..') },
        );
        assert.equal(result.status, 0, result.stderr.toString());
        return JSON.parse(result.stdout.toString());
    };
    // Explicit flag wins over open doors.
    assert.equal(
        run(`{"isLocked": False, "additionalVehicleStatus": {"drivingSafetyStatus": {"doorLockStatusDriver": 1}}}`)
            .isLocked,
        false,
    );
    // Central locking alone locks.
    assert.equal(
        run(`{"additionalVehicleStatus": {"drivingSafetyStatus": {"centralLockingStatus": "1"}}}`).isLocked,
        true,
    );
    // Nothing known stays unlocked, never crashes.
    assert.equal(run(`{}`).isLocked, false);
});

test('ensureBaseObjects creates the root info and vehicles channels', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.ensureBaseObjects();
    assert.ok(adapter._objects.has('info'));
    assert.ok(adapter._objects.has('vehicles'));
});

test('config hashes do not leak secrets in plain text', () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        username: 'demo',
        password: 'super-secret-password',
        countryCode: 'DE',
        hmacAccessKey: 'hmac',
        hmacSecretKey: 'secret-key',
        passwordPublicKey: 'pub',
        prodSecret: 'prod',
        vinKey: 'vin-key',
        vinIv: 'vin-iv',
    };
    const hash = adapter.getConfigHash();
    assert.equal(typeof hash, 'string');
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(hash, /super-secret-password/);
    assert.doesNotMatch(hash, /secret-key/);
});

test('redactPayload hides secret fields', () => {
    const { redactPayload } = require('../lib/adapter');
    const out = redactPayload({ username: 'a', password: 'b', hmacSecretKey: 'c', other: 'd' });
    assert.equal(out.password, '***');
    assert.equal(out.hmacSecretKey, '***');
    assert.equal(out.username, 'a');
    assert.equal(out.other, 'd');
});

test('ensureBaseObjects does not expose secrets as states', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.ensureBaseObjects();
    for (const secretId of [
        'info.hmacAccessKey',
        'info.hmacSecretKey',
        'info.prodSecret',
        'info.vinKey',
        'info.vinIv',
    ]) {
        assert.ok(!adapter._objects.has(secretId), `${secretId} must not exist`);
    }
    assert.ok(adapter._objects.has('info.connection'));
});

test('resolveVinForDevice reads via getStateAsync', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    assert.equal(await adapter.resolveVinForDevice('my_car'), 'VIN123');
});

test('sendCommand validates vin/command', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    let sent = null;
    adapter.sendTo = (from, cmd, msg, cb) => {
        sent = msg;
        if (typeof cb === 'function') {
            cb(msg);
        }
    };
    await adapter.onMessage({ command: 'sendCommand', message: {}, from: 'test', callback: () => {} });
    assert.equal(sent.ok, false);
});

test('suggestRegion maps EU countries to EU', () => {
    assert.equal(suggestRegionForCountry('DE'), 'EU');
    assert.equal(suggestRegionForCountry('DK'), 'EU');
    assert.equal(suggestRegionForCountry('AU'), 'EM');
    assert.equal(suggestRegionForCountry('CN'), 'CN');
});

test('getErrorHint maps known Zeekr errors to German hints', () => {
    assert.match(getErrorHint('0001 Invalid access key'), /region/i);
    assert.match(getErrorHint('079025 Signature authentication failed'), /prod_secret/);
    assert.match(getErrorHint('Decrypt X-VIN failed'), /VIN/);
    assert.match(getErrorHint('079021 session'), /second.*account/i);
    assert.match(getErrorHint('079012 Token expired'), /sign in again/i);
});

test('jsonConfig parses and covers every native key', () => {
    const fs = require('node:fs');
    const ioPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'io-package.json'), 'utf8'));
    const jsonConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf8'));
    const seen = new Set();
    const walk = node => {
        if (!node || typeof node !== 'object') {
            return;
        }
        if (node.items && typeof node.items === 'object') {
            for (const [key, item] of Object.entries(node.items)) {
                seen.add(key);
                walk(item);
            }
        }
    };
    walk(jsonConfig);
    for (const key of Object.keys(ioPkg.native)) {
        assert.ok(seen.has(key), `native key missing in jsonConfig: ${key}`);
    }
    for (const secret of ioPkg.protectedNative) {
        assert.ok(seen.has(secret), `protected key missing in jsonConfig: ${secret}`);
    }
});

test('typed commands cover lock/climate/charge', () => {
    const { TYPED_COMMANDS } = require('../lib/adapter');
    for (const key of [
        'lock',
        'unlock',
        'climateStart',
        'climateStop',
        'chargeStart',
        'chargeStop',
        'windowsOpen',
        'windowsClose',
        'windowsVentilate',
        'sunshadeOpen',
        'sunshadeClose',
        'flash',
        'honkFlash',
    ]) {
        assert.ok(TYPED_COMMANDS[key], key);
        assert.equal(typeof TYPED_COMMANDS[key].command, 'string');
    }
    assert.equal(TYPED_COMMANDS.chargeStart.serviceId, 'RCS');
});

test('typed commands match upstream values (Fryyyyy/zeekr_homeassistant)', () => {
    const { TYPED_COMMANDS } = require('../lib/adapter');
    assert.deepEqual(TYPED_COMMANDS.lock, {
        command: 'start',
        serviceId: 'RDL',
        setting: { serviceParameters: [{ key: 'door', value: 'all' }] },
    });
    assert.deepEqual(TYPED_COMMANDS.unlock, {
        command: 'stop',
        serviceId: 'RDU',
        setting: { serviceParameters: [{ key: 'door', value: 'all' }] },
    });
    assert.deepEqual(TYPED_COMMANDS.windowsVentilate, {
        command: 'start',
        serviceId: 'RWS',
        setting: { serviceParameters: [{ key: 'target', value: 'ventilate' }] },
    });
    assert.deepEqual(TYPED_COMMANDS.flash, {
        command: 'start',
        serviceId: 'RHL',
        setting: { serviceParameters: [{ key: 'rhl', value: 'light-flash' }] },
    });
    assert.equal(TYPED_COMMANDS.climateStart.serviceId, 'ZAF');
    assert.equal(TYPED_COMMANDS.climateStop.serviceId, 'ZAF');
});

test('bridge mock mode returns fixture vehicles', () => {
    const result = spawnSync(PYTHON, ['lib/bridge.py', 'vehicles'], {
        input: JSON.stringify({ username: 'mock', password: 'mock' }),
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.ok(Array.isArray(payload.vehicles) && payload.vehicles.length >= 1);
    assert.equal(payload.vehicles[0].vin, 'MOCKVIN1234567890');
    assert.equal(typeof payload.vehicles[0].chargingLimit, 'number');
});

test('bridge mock test_connection works', () => {
    const result = spawnSync(PYTHON, ['lib/bridge.py', 'test_connection'], {
        input: JSON.stringify({ username: 'mock', password: 'mock' }),
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
});

test('bridge extended normalization keeps new fields', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
p = m.normalize_vehicle({'vin': 'X'}, {'batteryLevel': 80}, {}, {}, {'tirePressureFl': 2.5, 'latitude': 52.5}, {'chargingLimit': 90}, {'enabled': True}, {}, {'lastTripDistanceKm': 12})
print(json.dumps(p))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const p = JSON.parse(result.stdout.toString());
    assert.equal(p.chargingLimit, 90);
    assert.equal(p.tirePressureFl, 2.5);
    assert.equal(p.lastTripDistanceKm, 12);
});

test('bridge reads nested additionalVehicleStatus', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
p = m.normalize_vehicle(
    {'vin': 'X'},
    {'additionalVehicleStatus': {'drivingSafetyStatus': {'centralLockingStatus': 'locked'},
     'climateStatus': {'winPosDriver': 0, 'winPosPassenger': 50}}},
    {}, {})
print(json.dumps(p))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const p = JSON.parse(result.stdout.toString());
    assert.equal(p.centralLockingStatus, 'locked');
    assert.equal(p.windowPositionAvg, 25);
});

test('main entrypoint exports an adapter factory', () => {
    const factory = createMainAdapterFactory();
    const adapter = factory({ name: 'zeekr' });
    assert.equal(typeof adapter.on, 'function');
    assert.equal(typeof adapter.emit, 'function');
});

test('adapter falls back to the stub when no ioBroker runtime is present', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalIobDataDir = process.env.IOB_DATA_DIR;
    const originalIoBrokerDataDir = process.env.IOBROKER_DATA_DIR;
    const originalIoBrokerHost = process.env.IOBROKER_HOST;
    const originalObjdbType = process.env.OBJDB_TYPE;

    delete process.env.NODE_ENV;
    delete process.env.IOB_DATA_DIR;
    delete process.env.IOBROKER_DATA_DIR;
    delete process.env.IOBROKER_HOST;
    delete process.env.OBJDB_TYPE;
    delete require.cache[require.resolve('../lib/adapter')];

    try {
        const { createAdapter } = require('../lib/adapter');
        const adapter = createAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        const grandParent = Object.getPrototypeOf(Object.getPrototypeOf(adapter));
        assert.equal(grandParent.constructor.name, 'AdapterStub');
    } finally {
        if (originalNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = originalNodeEnv;
        }
        if (originalIobDataDir === undefined) {
            delete process.env.IOB_DATA_DIR;
        } else {
            process.env.IOB_DATA_DIR = originalIobDataDir;
        }
        if (originalIoBrokerDataDir === undefined) {
            delete process.env.IOBROKER_DATA_DIR;
        } else {
            process.env.IOBROKER_DATA_DIR = originalIoBrokerDataDir;
        }
        if (originalIoBrokerHost === undefined) {
            delete process.env.IOBROKER_HOST;
        } else {
            process.env.IOBROKER_HOST = originalIoBrokerHost;
        }
        if (originalObjdbType === undefined) {
            delete process.env.OBJDB_TYPE;
        } else {
            process.env.OBJDB_TYPE = originalObjdbType;
        }
        delete require.cache[require.resolve('../lib/adapter')];
    }
});

test('adapter ignores a missing ioBroker config file even if the env var is set', () => {
    const originalIoBrokerDataDir = process.env.IOBROKER_DATA_DIR;
    process.env.IOBROKER_DATA_DIR = '/tmp/definitely-missing-iobroker-config';
    delete require.cache[require.resolve('../lib/adapter')];

    try {
        const { createAdapter } = require('../lib/adapter');
        const adapter = createAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        const grandParent = Object.getPrototypeOf(Object.getPrototypeOf(adapter));
        assert.equal(grandParent.constructor.name, 'AdapterStub');
    } finally {
        if (originalIoBrokerDataDir === undefined) {
            delete process.env.IOBROKER_DATA_DIR;
        } else {
            process.env.IOBROKER_DATA_DIR = originalIoBrokerDataDir;
        }
        delete require.cache[require.resolve('../lib/adapter')];
    }
});

test('main entrypoint exports an adapter factory when required', () => {
    delete require.cache[require.resolve('../main')];

    try {
        const factory = require('../main');
        assert.equal(typeof factory, 'function');
    } finally {
        delete require.cache[require.resolve('../main')];
    }
});

test('importApk copies APKs into adapter storage', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apk-src-')), 'base.apk');
    fs.writeFileSync(src, 'fake-apk');
    const target = await adapter.importApk(src, 'base.apk');
    assert.ok(target.endsWith(path.join('apks', 'base.apk')));
    assert.equal(fs.readFileSync(target, 'utf8'), 'fake-apk');
});

test('importApk rejects missing files', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await assert.rejects(
        adapter.importApk('/tmp/definitely-missing-zeekr.apk', 'base.apk'),
        /not found or not readable/,
    );
});

test('chargeLimit write clamps and sends RCS soc command', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.onMessage({
        command: 'stateChange',
        message: { id: 'vehicles.my_car.control.chargeLimit', value: 87 },
        from: 'test',
        callback: () => {},
    });
    assert.equal(bridged.action, 'command');
    assert.equal(bridged.payload.serviceId, 'RCS');
    assert.deepEqual(bridged.payload.setting.serviceParameters[0], { key: 'soc', value: '850' });
});

test('climateStart uses temp and duration states', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    await adapter.setStateAsync('vehicles.my_car.control.climateTemp', 22, true);
    await adapter.setStateAsync('vehicles.my_car.control.climateDuration', 30, true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.onMessage({
        command: 'stateChange',
        message: { id: 'vehicles.my_car.control.climateStart', value: true },
        from: 'test',
        callback: () => {},
    });
    assert.equal(bridged.payload.serviceId, 'ZAF');
    const params = Object.fromEntries(bridged.payload.setting.serviceParameters.map(p => [p.key, p.value]));
    assert.equal(params['AC.temp'], '22');
    assert.equal(params['AC.duration'], '30');
});

test('adaptive polling is faster when active', () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.pollingInterval = 300;
    adapter._lastActivePoll = false;
    assert.equal(adapter.getEffectivePollingInterval(), 300);
    adapter._lastActivePoll = true;
    assert.equal(adapter.getEffectivePollingInterval(), 60);
    adapter.pollingInterval = 45;
    assert.equal(adapter.getEffectivePollingInterval(), 45);
});

test('sentry alerts on charge stop and open doors', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const alerts = [];
    adapter.maybeTriggerAlert = msg => alerts.push(msg);
    adapter._lastVehicleSnapshot = new Map([
        [
            'VIN1',
            {
                isCharging: true,
                pluggedIn: true,
                batteryLevel: 50,
                chargingLimit: 90,
                doors: {
                    doorOpenStatusDriver: false,
                    doorOpenStatusPassenger: false,
                    doorOpenStatusDriverRear: false,
                    doorOpenStatusPassengerRear: false,
                    trunkOpenStatus: false,
                },
            },
        ],
    ]);
    await adapter.checkSentryEvents([
        {
            vin: 'VIN1',
            isCharging: false,
            pluggedIn: true,
            batteryLevel: 51,
            chargingLimit: 90,
            doorOpen: { trunkOpenStatus: true },
        },
    ]);
    assert.equal(alerts.length, 2);
    assert.match(alerts[0], /Charging stopped/);
    assert.match(alerts[1], /trunkOpenStatus/);
});

test('bridge scales soc charging limit and parses doors', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
p = m.normalize_vehicle({'vin': 'X'}, {'additionalVehicleStatus': {'drivingSafetyStatus': {'doorOpenStatusDriver': '1', 'trunkOpenStatus': '0'}}}, {'isCharging': False}, {}, {}, {'soc': 800}, {}, {}, {'trips': [{'distance': 10}], 'total': 3})
print(json.dumps(p))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const p = JSON.parse(result.stdout.toString());
    assert.equal(p.chargingLimit, 80);
    assert.equal(p.doorOpen.doorOpenStatusDriver, true);
    assert.equal(p.doorOpen.trunkOpenStatus, false);
    assert.equal(p.tripCount, 3);
});

test('trackEnergy settles session with tariff cost and losses', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-tariff-'));
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        tariffsJson: JSON.stringify([{ name: 'home', pricePerKwh: 0.3 }]),
        defaultPricePerKwh: 0.3,
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        homeLat: '',
        homeLon: '',
        homeRadiusM: 150,
        smartChargeEnabled: false,
        smartChargeDeparture: '',
    };
    const base = { vin: 'VIN9', name: 'Car', chargingLimit: 90, latitude: null, longitude: null, currentSpeed: 0 };
    await adapter.trackEnergy([{ ...base, isCharging: true, pluggedIn: true, batteryLevel: 50, chargePower: 11 }]);
    await adapter.trackEnergy([{ ...base, isCharging: true, pluggedIn: true, batteryLevel: 55, chargePower: 11 }]);
    await adapter.trackEnergy([{ ...base, isCharging: false, pluggedIn: true, batteryLevel: 55, chargePower: 0 }]);
    await adapter.trackEnergy([{ ...base, isCharging: false, pluggedIn: true, batteryLevel: 55, chargePower: 0 }]);
    const idBase = 'vehicles.vin9';
    const kwh = await adapter.getStateAsync(`${idBase}.energy.sessionKwh`);
    assert.ok(kwh.val > 0, JSON.stringify(kwh));
    const tariff = await adapter.getStateAsync(`${idBase}.energy.sessionTariff`);
    assert.equal(tariff.val, 'home');
    const month = await adapter.getStateAsync(`${idBase}.energy.monthKwh`);
    assert.equal(month.val, kwh.val);
    const loss = await adapter.getStateAsync(`${idBase}.energy.sessionLossKwh`);
    assert.ok(loss.val >= 0);
});

test('trackEnergy records standby drain while parked', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        tariffsJson: '',
        defaultPricePerKwh: 0.4,
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        homeLat: '',
        homeLon: '',
        homeRadiusM: 150,
        smartChargeEnabled: false,
        smartChargeDeparture: '',
    };
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-standby-'));
    adapter.getAdapterDataBaseDir = () => tmp;
    const base = { vin: 'VIN8', name: 'Car', isCharging: false, pluggedIn: false, currentSpeed: 0, chargePower: 0 };
    await adapter.trackEnergy([{ ...base, batteryLevel: 60 }]);
    await adapter.trackEnergy([{ ...base, batteryLevel: 59 }]);
    const standby = await adapter.getStateAsync('vehicles.vin8.energy.standbyMonthKwh');
    assert.equal(standby.val, 1);
});

test('smart charge starts and pauses via RCS', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-smart-'));
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        tariffsJson: JSON.stringify([
            { name: 'night', pricePerKwh: 0.2, from: '22:00', to: '06:00' },
            { name: 'day', pricePerKwh: 0.5 },
        ]),
        defaultPricePerKwh: 0.5,
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        homeLat: '',
        homeLon: '',
        homeRadiusM: 150,
        smartChargeEnabled: true,
        smartChargeDeparture: '07:00',
        username: 'u',
        password: 'p',
        countryCode: 'DE',
        mockMode: false,
    };
    const calls = [];
    adapter.runBridge = async (action, payload) => {
        calls.push({ action, command: payload.command, serviceId: payload.serviceId });
        return { ok: true };
    };
    const RealDate = Date;
    const at = h => new RealDate(2026, 0, 1, h, 0);
    global.Date = class extends RealDate {
        constructor(...a) {
            super(...(a.length ? a : [at(12, 0)]));
        }
        static now() {
            return at(12, 0).getTime();
        }
    };
    try {
        await adapter.trackEnergy([
            {
                vin: 'VIN7',
                name: 'Car',
                isCharging: false,
                pluggedIn: true,
                batteryLevel: 50,
                chargingLimit: 90,
                chargePower: 11,
            },
        ]);
        const state = await adapter.getStateAsync('vehicles.vin7.smartCharge.state');
        assert.equal(state.val, 'wait');
        assert.equal(calls.length, 0);
    } finally {
        global.Date = RealDate;
    }
});

test('mock object tree has no missing parents and valid button roles (E1008/E3009)', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { mockMode: true, pollingInterval: 3600, countryCode: 'DE' };
    await adapter.onReady();
    await adapter.readyPromise;
    await adapter.onUnload(() => {});
    const ids = new Set(adapter._objects.keys());
    const missing = [];
    for (const id of ids) {
        const parts = id.split('.');
        for (let i = 2; i < parts.length; i++) {
            const parent = parts.slice(0, i).join('.');
            if (!ids.has(parent)) {
                missing.push(`${id} misses ${parent}`);
            }
        }
    }
    assert.deepEqual(missing, []);
    const badButtons = [];
    for (const [id, obj] of adapter._objects) {
        if (obj.type === 'state' && obj.common && obj.common.role === 'button' && obj.common.read !== false) {
            badButtons.push(id);
        }
    }
    assert.deepEqual(badButtons, []);
});

test('experimental commands exist for new openzeekr actions', () => {
    const { EXPERIMENTAL_COMMANDS } = require('../lib/adapter');
    assert.deepEqual(EXPERIMENTAL_COMMANDS.trunkUnlock, {
        command: 'start',
        serviceId: 'RDU',
        setting: { serviceParameters: [{ key: 'target', value: 'trunk' }] },
    });
    assert.deepEqual(EXPERIMENTAL_COMMANDS.sentryOn, {
        command: 'start',
        serviceId: 'RSM',
        setting: { serviceParameters: [{ key: 'rsm', value: '6' }] },
    });
    for (const key of [
        'trunkUnlock',
        'trunkLock',
        'frunk',
        'chargeLidOpen',
        'defrostOn',
        'defrostOff',
        'sunroofOpen',
        'sunroofClose',
        'sentryOn',
        'sentryOff',
        'engineStart',
        'engineStop',
        'wake',
    ]) {
        assert.ok(EXPERIMENTAL_COMMANDS[key], key);
    }
});

test('experimental button triggers bridge with preset', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.onMessage({
        command: 'stateChange',
        message: { id: 'vehicles.my_car.control.sentryOn', value: true },
        from: 'test',
        callback: () => {},
    });
    assert.equal(bridged.payload.serviceId, 'RSM');
    assert.equal(bridged.payload.command, 'start');
});

test('onStateChange triggers typed command on direct write', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.onStateChange('zeekr.0.vehicles.my_car.control.lock', { val: true, ack: false });
    assert.ok(bridged, 'bridge was called');
    assert.equal(bridged.payload.serviceId, 'RDL');
});

test('onStateChange ignores ack confirmations', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    let bridged = 0;
    adapter.runBridge = async () => {
        bridged += 1;
        return { ok: true };
    };
    await adapter.onStateChange('zeekr.0.vehicles.my_car.control.lock', { val: true, ack: true });
    await adapter.onStateChange('zeekr.0.vehicles.my_car.control.lock', null);
    await adapter.onStateChange('zeekr.0.info.connection', { val: false, ack: false });
    assert.equal(bridged, 0);
});

test('experimental presets match verified openzeekr values', () => {
    const { EXPERIMENTAL_COMMANDS } = require('../lib/adapter');
    assert.deepEqual(EXPERIMENTAL_COMMANDS.sentryOn, {
        command: 'start',
        serviceId: 'RSM',
        setting: { serviceParameters: [{ key: 'rsm', value: '6' }] },
    });
    assert.deepEqual(EXPERIMENTAL_COMMANDS.trunkLock, {
        command: 'start',
        serviceId: 'RDL_2',
        setting: { serviceParameters: [{ key: 'target', value: 'trunk' }] },
    });
    assert.deepEqual(EXPERIMENTAL_COMMANDS.frunk, {
        command: 'start',
        serviceId: 'RDU',
        setting: { serviceParameters: [{ key: 'target', value: 'hood' }] },
    });
    assert.deepEqual(EXPERIMENTAL_COMMANDS.engineStart, {
        command: 'start',
        serviceId: 'RES',
        setting: { serviceParameters: [{ key: 'engStrtType', value: '1' }] },
    });
    for (const key of [
        'trunkOpen',
        'chargeLidClose',
        'batteryPreheatOn',
        'batteryPreheatOff',
        'seatHeatOn',
        'seatHeatOff',
        'seatVentOn',
        'seatVentOff',
        'steeringHeatOn',
        'steeringHeatOff',
        'fridgeOn',
        'fridgeOff',
        'cabinVentOn',
        'cabinVentOff',
    ]) {
        assert.ok(EXPERIMENTAL_COMMANDS[key], key);
    }
});

test('chargeCurrent write sends RCS current command', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN123', true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.onStateChange('zeekr.0.vehicles.my_car.control.chargeCurrent', { val: 20, ack: false });
    assert.equal(bridged.payload.serviceId, 'RCS');
    assert.deepEqual(bridged.payload.setting.serviceParameters[0], { key: 'rcs.ac.current', value: '20' });
});

test('browser upload reassembles chunks into adapter storage', async () => {
    const fs = require('node:fs');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const payload = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(300000, 0x41), Buffer.alloc(100000, 0x42)]);
    const b64 = payload.toString('base64');
    const mid = Math.ceil(b64.length / 2);
    const upId = 'test-upload-reassemble';
    await adapter.abortUpload(upId);
    const r1 = await adapter.storeUploadedChunk({
        uploadId: upId,
        filename: 'base.apk',
        chunkIndex: 0,
        chunkTotal: 2,
        data: b64.slice(0, mid),
    });
    assert.equal(r1.complete, false);
    const r2 = await adapter.storeUploadedChunk({
        uploadId: upId,
        filename: 'base.apk',
        chunkIndex: 1,
        chunkTotal: 2,
        data: b64.slice(mid),
    });
    assert.equal(r2.complete, true);
    const stored = await adapter.resolveStoredFile('base.apk');
    assert.ok(stored);
    const storedBytes = fs.readFileSync(stored);
    assert.equal(storedBytes.length, payload.length);
    assert.ok(storedBytes.equals(payload));
    const state = await adapter.getStateAsync('info.apkUpload');
    assert.match(state.val, /base\.apk uploaded/);
    await fs.promises.unlink(stored);
});

test('browser upload rejects bad filenames, order and magic', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await assert.rejects(
        adapter.storeUploadedChunk({
            uploadId: 'x1',
            filename: 'evil.exe',
            chunkIndex: 0,
            chunkTotal: 1,
            data: 'eA==',
        }),
        /not allowed/,
    );
    await assert.rejects(
        adapter.storeUploadedChunk({
            uploadId: 'x2',
            filename: 'arm64.apk',
            chunkIndex: 1,
            chunkTotal: 2,
            data: 'eA==',
        }),
        /must start with chunk 0/,
    );
    await assert.rejects(
        adapter.storeUploadedChunk({
            uploadId: 'x3',
            filename: 'arm64.apk',
            chunkIndex: 0,
            chunkTotal: 1,
            data: Buffer.from('not a zip').toString('base64'),
        }),
        /not a valid APK/,
    );
});

test('auto extraction falls back to uploaded files', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        autoExtractSecrets: true,
        hmacAccessKey: '',
        hmacSecretKey: '',
        passwordPublicKey: '',
        prodSecret: '',
        vinKey: '',
        vinIv: '',
        apkBasePath: '',
        apkArm64Path: '',
        apkLegacyPath: '',
        secretsJsonPath: '',
        runtimeSecretsJsonPath: '',
        extractRegion: 'EU',
    };
    const dir = await adapter.getApkStorageDir();
    const header = Buffer.from('PK\x03\x04');
    await fs.promises.writeFile(path.join(dir, 'base.apk'), Buffer.concat([header, Buffer.from('b')]));
    await fs.promises.writeFile(path.join(dir, 'arm64.apk'), Buffer.concat([header, Buffer.from('a')]));
    let seen = null;
    adapter.runPythonScript = async (_script, _args, payload) => {
        seen = payload;
        return { ok: true, secrets: { hmacAccessKey: 'k' } };
    };
    const ok = await adapter.maybeAutoExtractSecrets();
    assert.equal(ok, true);
    assert.ok(seen.apkBasePath.endsWith(path.join('apks', 'base.apk')));
    assert.ok(seen.apkArm64Path.endsWith(path.join('apks', 'arm64.apk')));
    await fs.promises.unlink(path.join(dir, 'base.apk'));
    await fs.promises.unlink(path.join(dir, 'arm64.apk'));
});

test('uploadApkChunk message forwards result via sendTo', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    let sent = null;
    adapter.sendTo = (from, command, message, callback) => {
        sent = message;
        if (callback) {
            callback(message);
        }
    };
    const data = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('z')]).toString('base64');
    await adapter.onMessage({
        command: 'uploadApkChunk',
        message: { uploadId: 'test-msg-upload', filename: 'legacy.apk', chunkIndex: 0, chunkTotal: 1, data },
        from: 'test',
        callback: () => {},
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.complete, true);
    const stored = await adapter.resolveStoredFile('legacy.apk');
    await require('node:fs').promises.unlink(stored);
});

test('completed upload persists path into instance config', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {};
    const written = {};
    adapter.getForeignObjectAsync = async () => ({ native: { username: 'u' } });
    adapter.extendForeignObjectAsync = async (_id, obj) => {
        Object.assign(written, obj.native);
        return true;
    };
    const data = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('q')]).toString('base64');
    const res = await adapter.storeUploadedChunk({
        uploadId: 'test-persist-path',
        filename: 'arm64.apk',
        chunkIndex: 0,
        chunkTotal: 1,
        data,
    });
    assert.equal(res.complete, true);
    assert.match(written.apkArm64Path || '', /arm64\.apk$/);
    assert.match(adapter.config.apkArm64Path || '', /arm64\.apk$/);
    const stored = await adapter.resolveStoredFile('arm64.apk');
    await require('node:fs').promises.unlink(stored);
});

test('runExtraction message triggers secret extraction', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const secretsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zeekr-secrets-')), 'zeekr_secrets.json');
    fs.writeFileSync(secretsFile, JSON.stringify({ hmac_access_key: 'k', hmac_secret_key: 's' }));
    adapter.config = {
        autoExtractSecrets: true,
        hmacAccessKey: '',
        hmacSecretKey: '',
        passwordPublicKey: 'p',
        prodSecret: 'p',
        vinKey: 'v',
        vinIv: 'i',
        apkBasePath: '',
        apkArm64Path: '',
        apkLegacyPath: '',
        secretsJsonPath: secretsFile,
        runtimeSecretsJsonPath: '',
        extractRegion: 'EU',
    };
    let sent = null;
    adapter.sendTo = (from, command, message, callback) => {
        sent = message;
        if (callback) {
            callback(message);
        }
    };
    await adapter.onMessage({ command: 'runExtraction', message: {}, from: 'test', callback: () => {} });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.missing, []);
    fs.rmSync(path.dirname(secretsFile), { recursive: true, force: true });
});

test('extract_secrets user strings are English-only', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'extract_secrets.py'), 'utf8');
    const warnings = [...src.matchAll(/warnings\.append\((['"])((?:\\\1|(?!\1).)*)\1\)/g)].map(m => m[2]);
    assert.ok(warnings.length > 0, 'expected warning literals');
    for (const text of warnings) {
        assert.ok(!/[äöüÄÖÜß]/.test(text), `German text in warning: ${text.slice(0, 60)}`);
    }
});

test('old APK pair paths are passed to the extractor', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeekr-oldapk-'));
    const baseApk = path.join(tmp, 'base.apk');
    const arm64Apk = path.join(tmp, 'arm64.apk');
    fs.writeFileSync(baseApk, 'fake');
    fs.writeFileSync(arm64Apk, 'fake');
    adapter.config = {
        autoExtractSecrets: true,
        hmacAccessKey: '',
        hmacSecretKey: '',
        passwordPublicKey: 'p',
        prodSecret: 'p',
        vinKey: '',
        vinIv: '',
        apkBasePath: baseApk,
        apkArm64Path: arm64Apk,
        apkLegacyPath: '',
        apkOldBasePath: '/tmp/old-base.apk',
        apkOldArm64Path: '/tmp/old-arm64.apk',
        secretsJsonPath: '',
        runtimeSecretsJsonPath: '',
        extractRegion: 'EU',
    };
    let seen = null;
    adapter.runPythonScript = async (_script, _args, payload) => {
        seen = payload;
        return { ok: true, secrets: {}, warnings: [] };
    };
    await adapter.maybeAutoExtractSecrets();
    assert.equal(seen.apkOldBasePath, '/tmp/old-base.apk');
    assert.equal(seen.apkOldArm64Path, '/tmp/old-arm64.apk');
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('extract_secrets merge fills only missing keys', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('extract_secrets', pathlib.Path('lib/extract_secrets.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
base = {'hmacAccessKey': 'new-hmac', 'hmacSecretKey': '', 'passwordPublicKey': 'rsa', 'prodSecret': '', 'vinKey': '', 'vinIv': ''}
old = {'hmacAccessKey': 'old-hmac', 'hmacSecretKey': 'old-secret', 'prodSecret': 'old-prod', 'vinKey': 'old-key', 'vinIv': 'old-iv'}
missing = m._missing_secret_keys(base)
assert missing == ['hmacSecretKey', 'prodSecret', 'vinKey', 'vinIv'], missing
merged = m._merge_secrets(base, old, only_keys=missing)
assert merged['hmacAccessKey'] == 'new-hmac'
assert merged['hmacSecretKey'] == 'old-secret'
assert merged['prodSecret'] == 'old-prod'
assert m._missing_secret_keys(merged) == []
print('merge-ok')
`,
        ],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /merge-ok/);
});

test('missing HMAC hint mentions mandatory signing and older APK', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        username: 'u',
        password: 'p',
        hmacAccessKey: '',
        hmacSecretKey: '',
        passwordPublicKey: 'p',
        prodSecret: 'p',
        vinKey: 'v',
        vinIv: 'i',
    };
    await adapter.pollVehicles();
    const state = await adapter.getStateAsync('info.lastError');
    assert.match(state.val, /HMAC keys are mandatory/);
    assert.match(state.val, /older APK pair/);
});

test('extract_secrets inspects APK version, package and libenv', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util, io, json, pathlib, struct, zipfile
spec = importlib.util.spec_from_file_location('extract_secrets', pathlib.Path('lib/extract_secrets.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def utf16(s):
    return struct.pack('<H', len(s)) + s.encode('utf-16-le')

def build_manifest(package, version):
    strings = [package, version, 'manifest', 'package', 'versionName']
    pool_data = b''.join(utf16(s) for s in strings)
    offsets = []
    off = 0
    for s in strings:
        offsets.append(off)
        off += 2 + len(s.encode('utf-16-le'))
    n = len(strings)
    pool = struct.pack('<HHI', 0x0001, 28 + 4 * n, 28 + 4 * n + len(pool_data))
    pool += struct.pack('<IIIII', n, 0, 0, 28 + 4 * n, 0)
    pool += struct.pack(f'<{n}I', *offsets) + pool_data
    # root <manifest> start element with package + versionName attributes
    attrs = b''
    for name_i, val in ((3, 0), (4, 1)):
        attrs += struct.pack('<iiihBBi', -1, name_i, -1, 8, 0, 0x03, val)
    elem = struct.pack('<HHI', 0x0102, 28, 28 + len(attrs))
    elem += struct.pack('<iiHHHHHH', -1, 2, 20, 20, 2, 0xFFFF, 0xFFFF, 0xFFFF) + attrs
    header = struct.pack('<HHI', 0x0003, 8, 8 + len(pool) + len(elem))
    return header + pool + elem

pkg, ver = m._read_axml_info(build_manifest('com.zeekr.overseas', '3.1.0'))
assert (pkg, ver) == ('com.zeekr.overseas', '3.1.0'), (pkg, ver)
assert m._read_axml_info(b'garbage') == ('', '')
assert m._version_at_least('3.1.0', 3, 1) is True
assert m._version_at_least('3.0.9', 3, 1) is False
assert m._version_at_least('', 3, 1) is False
assert m._version_at_least('2.9.9', 3, 1) is False

import tempfile, os
tmp = tempfile.mkdtemp()
base = os.path.join(tmp, 'base.apk')
arm64 = os.path.join(tmp, 'arm64.apk')
with zipfile.ZipFile(base, 'w') as z:
    z.writestr('AndroidManifest.xml', build_manifest('com.zeekr.global', '1.5.5'))
with zipfile.ZipFile(arm64, 'w') as z:
    z.writestr('lib/arm64-v8a/libenv.so', b'x')
info = m._inspect_apk(pathlib.Path(base), pathlib.Path(arm64))
assert info == {'package': 'com.zeekr.global', 'version': '1.5.5', 'hasLibenv': True}, info
with zipfile.ZipFile(arm64, 'w') as z:
    z.writestr('lib/xxhdpi/nothing.so', b'x')
info = m._inspect_apk(pathlib.Path(base), pathlib.Path(arm64))
assert info['hasLibenv'] is False, info
print('inspect-ok')
`,
        ],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /inspect-ok/);
});

test('extracted secrets are persisted into instance config', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        autoExtractSecrets: true,
        hmacAccessKey: '',
        hmacSecretKey: '',
        passwordPublicKey: '',
        prodSecret: 'manual-prod',
        vinKey: '',
        vinIv: '',
        apkBasePath: '',
        apkArm64Path: '',
        apkLegacyPath: '',
        secretsJsonPath: '',
        runtimeSecretsJsonPath: '',
        extractRegion: 'EU',
    };
    let stored = null;
    adapter.getForeignObjectAsync = async () => ({ native: { username: 'u', prodSecret: 'manual-prod' } });
    adapter.extendForeignObjectAsync = async (_id, obj) => {
        stored = obj.native;
        return true;
    };
    adapter.runPythonScript = async () => ({
        ok: true,
        secrets: { hmacAccessKey: 'k', hmacSecretKey: '' },
        warnings: [],
    });
    const ok = await adapter.maybeAutoExtractSecrets();
    assert.equal(ok, true);
    assert.equal(stored.hmacAccessKey, 'k');
    assert.equal(stored.username, 'u');
    assert.equal(stored.prodSecret, 'manual-prod');
    assert.equal(adapter.config.hmacAccessKey, 'k');
});

test('persist uses callback-style object API as fallback', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {};
    let stored = null;
    const seen = [];
    adapter.getForeignObject = (id, callback) => {
        seen.push(id);
        callback(null, { native: { username: 'u' } });
    };
    adapter.extendForeignObject = (id, obj, callback) => {
        seen.push(id);
        stored = obj.native;
        callback(null);
    };
    await adapter.persistSecretsToConfig({ hmacAccessKey: 'k', hmacSecretKey: '' });
    assert.deepEqual(seen, ['system.adapter.zeekr.0', 'system.adapter.zeekr.0', 'system.adapter.zeekr.0']);
    assert.equal(stored.hmacAccessKey, 'k');
    assert.equal(stored.username, 'u');
    assert.equal(adapter.config.hmacAccessKey, 'k');
});
test('empty chargingState never writes objects as state values', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { mockMode: true, countryCode: 'DE' };
    const chargingStatus = {
        chargerState: 'idle',
        chargeVoltage: 0,
        chargeCurrent: 0,
        chargeSpeed: 0,
        chargePower: 0,
        dcChargePowerLimitSts: 0,
        updateTime: '2026-10-07',
    };
    adapter.runBridge = async () => ({
        vehicles: [
            {
                name: 'Car',
                vin: 'VIN1',
                chargingState: '',
                chargingStatus,
                status: {},
                remoteControlState: {},
            },
        ],
    });
    await adapter.pollVehicles();
    const state = await adapter.getStateAsync('vehicles.vin1.status.chargingState');
    assert.equal(state.val, '');
    const raw = await adapter.getStateAsync('vehicles.vin1.status.chargingStatusRaw');
    assert.equal(typeof raw.val, 'string');
});

test('collectSecretBackup gathers secrets and identity without values leaking elsewhere', () => {
    const backup = collectSecretBackup({
        username: 'user@example.com',
        password: 's3cret',
        hmacAccessKey: 'ak',
        hmacSecretKey: '',
        countryCode: 'DE',
        pollingInterval: 300,
    });
    assert.equal(backup.type, SECRET_BACKUP_TYPE);
    assert.deepEqual(backup.secrets, { password: 's3cret', hmacAccessKey: 'ak' });
    assert.deepEqual(backup.identity, { username: 'user@example.com', countryCode: 'DE' });
});

test('parseSecretBackup validates type and drops unknown keys', () => {
    const { secrets, identity } = parseSecretBackup({
        type: SECRET_BACKUP_TYPE,
        version: 1,
        secrets: { password: 's3cret', evil: 'x', hmacAccessKey: '' },
        identity: { username: 'user@example.com', other: 'y' },
    });
    assert.deepEqual(secrets, { password: 's3cret' });
    assert.deepEqual(identity, { username: 'user@example.com' });
    assert.throws(() => parseSecretBackup({ type: 'nope', secrets: {} }), /Not an iobroker.zeekr secrets backup/);
    assert.throws(() => parseSecretBackup({ type: SECRET_BACKUP_TYPE, secrets: {} }), /no secrets/);
    assert.throws(() => parseSecretBackup('junk'), /not a JSON object/);
});

test('computeSecretsPresence reports groups without values', () => {
    assert.deepEqual(computeSecretsPresence({}), {
        password: false,
        hmac: false,
        prodSecret: false,
        passwordPublicKey: false,
        vinKeys: false,
    });
    const presence = computeSecretsPresence({
        password: 's3cret',
        hmacAccessKey: 'ak',
        hmacSecretKey: 'sk',
        prodSecretCandidates: 'a,b',
        vinKey: 'k',
        vinIv: '',
    });
    assert.deepEqual(presence, {
        password: true,
        hmac: true,
        prodSecret: true,
        passwordPublicKey: false,
        vinKeys: false,
    });
});

test('resolveInstanceDataDir prefers the real instance dir, rejects junk', () => {
    const path = require('node:path');
    const fakeLoader = () => ({
        getAbsoluteInstanceDataDir: namespace => path.join('/data', namespace),
    });
    const dir = resolveInstanceDataDir('zeekr.0', fakeLoader);
    assert.ok(dir && path.isAbsolute(dir), `expected absolute dir, got ${dir}`);
    assert.ok(dir.endsWith('zeekr.0'), `expected namespace suffix, got ${dir}`);
    assert.equal(resolveInstanceDataDir(), null);
    assert.equal(resolveInstanceDataDir(''), null);
    assert.equal(resolveInstanceDataDir(123), null);
    assert.equal(
        resolveInstanceDataDir('zeekr.0', () => {
            throw new Error('no core');
        }),
        null,
    );
});

test('applyBackupData restores secrets into config and presence states', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { username: '', password: '', countryCode: 'AU' };
    let written = null;
    adapter.getForeignObjectAsync = async () => ({ native: { username: '', password: '' } });
    adapter.extendForeignObjectAsync = async (id, obj) => {
        written = obj.native;
    };
    const count = await adapter.applyBackupData(
        parseSecretBackup({
            type: SECRET_BACKUP_TYPE,
            version: 1,
            secrets: { password: 's3cret', hmacAccessKey: 'ak', hmacSecretKey: 'sk' },
            identity: { username: 'user@example.com', countryCode: 'DE' },
        }),
    );
    assert.equal(count, 3);
    assert.equal(adapter.config.password, 's3cret');
    assert.equal(adapter.config.countryCode, 'DE');
    assert.equal(written.hmacAccessKey, 'ak');
    const hmac = await adapter.getStateAsync('info.secretsPresent.hmac');
    assert.equal(hmac.val, true);
    const vin = await adapter.getStateAsync('info.secretsPresent.vinKeys');
    assert.equal(vin.val, false);
});

test('saveBackupFileQuiet and restoreMissingSecretsFromBackup roundtrip gaps', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const target = require('node:path').join(
        fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-backup-')),
        'secrets-backup.json',
    );
    const makeAdapter = config => {
        const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        adapter.config = { ...config, secretsBackupPath: target };
        adapter.getForeignObjectAsync = async () => ({ native: {} });
        adapter.extendForeignObjectAsync = async () => {};
        return adapter;
    };
    const full = makeAdapter({
        username: 'user@example.com',
        password: 's3cret',
        countryCode: 'DE',
        hmacAccessKey: 'ak',
        hmacSecretKey: 'sk',
        prodSecret: 'ps',
    });
    assert.equal(await full.saveBackupFileQuiet(), 4);
    assert.ok(fs.existsSync(target));
    const wiped = makeAdapter({ username: '', password: '', countryCode: 'AU' });
    assert.equal(await wiped.restoreMissingSecretsFromBackup(), 5);
    assert.equal(wiped.config.password, 's3cret');
    assert.equal(wiped.config.hmacAccessKey, 'ak');
    assert.equal(wiped.config.countryCode, 'AU');
    // Nothing missing anymore — second run restores nothing.
    assert.equal(await wiped.restoreMissingSecretsFromBackup(), 0);
    // Empty config + no file → 0, no crash.
    fs.rmSync(target);
    const empty = makeAdapter({});
    assert.equal(await empty.saveBackupFileQuiet(), 0);
    assert.equal(await empty.restoreMissingSecretsFromBackup(), 0);
});

test('toggle switches translate into momentary commands and mirror status', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { username: 'u', password: 'p', countryCode: 'DE' };
    await adapter.setStateChangedAsync('vehicles.car1.vin', 'VIN1', true);
    const calls = [];
    adapter.runBridge = async (action, payload) => {
        calls.push({ action, ...payload });
        return { ok: true };
    };
    await adapter.handleControlWrite('zeekr.0.vehicles.car1.control.climateToggle', true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'start');
    assert.equal(calls[0].serviceId, 'ZAF');
    await adapter.handleControlWrite('zeekr.0.vehicles.car1.control.lockToggle', false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].command, 'stop');
    await adapter.handleControlWrite('zeekr.0.vehicles.car1.control.seatHeatToggle', true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].serviceId, 'ZAF');
    await adapter.handleControlWrite('zeekr.0.vehicles.car1.control.sentryToggle', true);
    assert.equal(calls.length, 4);
    assert.equal(calls[3].serviceId, 'RSM');
    // Mirror: poll writes toggle states from live status.
    adapter.runBridge = async () => ({
        vehicles: [{ name: 'Car', vin: 'VIN1', climateOn: true, isLocked: false, isCharging: false }],
    });
    adapter.config.mockMode = true;
    await adapter.pollVehicles();
    assert.equal((await adapter.getStateAsync('vehicles.vin1.control.climateToggle')).val, true);
    assert.equal((await adapter.getStateAsync('vehicles.vin1.control.lockToggle')).val, false);
});

test('audit: every payload leaf lands in datapoints with correct value and type', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { mockMode: true, countryCode: 'DE' };
    const vehicle = {
        name: 'Audit Car',
        vin: 'AUDITVIN123456789',
        batteryLevel: 97,
        rangeKm: 648,
        odometerKm: 32,
        chargePower: 0,
        currentSpeed: 0,
        pluggedIn: false,
        isCharging: false,
        temperature: 15.3,
        chargingState: { chargerState: '0', nested: { deep: 'x' } },
        lockState: '',
        isLocked: true,
        climateOn: false,
        lastUpdated: '2026-10-08',
        chargingLimit: 84,
        tirePressureFl: 2.75,
        latitude: 51.3429106,
        longitude: 12.3867253,
        battery12v: null,
        chargePlan: { vin: 'AUDITVIN123456789', timerId: '2', command: 'stop' },
        travelPlan: { timerId: '4', scheduleList: [] },
        lastTripDistanceKm: null,
        centralLockingStatus: '1',
        windowPositionAvg: 0,
        doorOpen: { doorOpenStatusDriver: false, trunkOpenStatus: false },
        avgPowerConsumption: 19.2,
        traveledDistanceKm: null,
        engineStatus: 'engine-off',
        maintenanceStatus: '',
        maintenanceRaw: {},
        tripCount: 0,
        tripList: [{ distance: 12 }],
        status: {
            basicVehicleStatus: { speed: 0 },
            additionalVehicleStatus: {
                electricVehicleStatus: { chargeLevel: '97.0', dcChargeIAct: '-1638.0' },
                climateStatus: { interiorTemp: 15.3, winPosDriver: 0 },
            },
        },
        chargingStatus: { chargeCurrent: 0 },
        remoteControlState: { privacyMode: '0', campingModeState: '1' },
        vtmStatus: {},
        chargingLimitRaw: { soc: 84 },
        chargePlanRaw: {},
        travelPlanRaw: {},
        journeySummary: {},
    };
    adapter.runBridge = async () => ({ vehicles: [vehicle] });
    await adapter.pollVehicles();
    const base = 'vehicles.auditvin123456789';
    const get = async id => (await adapter.getStateAsync(id))?.val;
    // Curated layer carries the mapped values.
    assert.equal(await get(`${base}.status.batteryLevel`), 97);
    assert.equal(await get(`${base}.status.rangeKm`), 648);
    assert.equal(await get(`${base}.status.odometerKm`), 32);
    assert.equal(await get(`${base}.status.tirePressureFl`), 2.75);
    assert.equal(await get(`${base}.status.temperature`), 15.3);
    assert.equal(await get(`${base}.status.latitude`), 51.3429106);
    // Raw layer mirrors every leaf 1:1.
    assert.equal(await get(`${base}.all.batteryLevel`), 97);
    assert.equal(await get(`${base}.all.status.additionalVehicleStatus.electricVehicleStatus.chargeLevel`), '97.0');
    assert.equal(await get(`${base}.all.status.additionalVehicleStatus.electricVehicleStatus.dcChargeIAct`), '-1638.0');
    assert.equal(await get(`${base}.all.status.additionalVehicleStatus.climateStatus.interiorTemp`), 15.3);
    assert.equal(await get(`${base}.all.chargePlan.timerId`), '2');
    assert.equal(await get(`${base}.all.remoteControlState.privacyMode`), '0');
    assert.equal(await get(`${base}.all.chargingLimitRaw.soc`), 84);
    assert.match(await get(`${base}.all.tripList`), /"distance":12/);
    // Invariant: no state ever holds a plain object as value.
    for (const [id, state] of adapter._states) {
        assert.ok(
            state.val === null || ['string', 'number', 'boolean'].includes(typeof state.val),
            `${id} holds forbidden value type ${typeof state.val}`,
        );
    }
});

test('syncAllVehicleStates exposes every leaf, objects become channels', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    await adapter.syncAllVehicleStates('vehicles.car1', {
        batteryLevel: 97,
        isCharging: false,
        name: 'Car',
        chargingState: { chargerState: '0', nested: { deep: 1 } },
        tripList: [{ distance: 12 }],
        missing: null,
    });
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.batteryLevel')).val, 97);
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.isCharging')).val, false);
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.name')).val, 'Car');
    // Objects must never become state values (state-DB crash class).
    assert.equal(await adapter.getStateAsync('vehicles.car1.all.chargingState'), null);
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.chargingState.chargerState')).val, '0');
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.chargingState.nested.deep')).val, 1);
    // Arrays become JSON strings, nulls stay visible.
    assert.match((await adapter.getStateAsync('vehicles.car1.all.tripList')).val, /"distance":12/);
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.missing')).val, null);
});

test('syncAllVehicleStates removes a stale state before creating a channel', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getObjectAsync = async id => adapter._objects.get(id) || null;
    adapter.delObjectAsync = async id => {
        adapter._objects.delete(id);
        adapter._states.delete(id);
    };
    // First poll: scalar -> plain state.
    await adapter.syncAllVehicleStates('vehicles.car1', { flip: 'x' });
    assert.equal((await adapter.getObjectAsync('vehicles.car1.all.flip')).type, 'state');
    // API flips to object: state must go, channel plus children take over.
    await adapter.syncAllVehicleStates('vehicles.car1', { flip: { sub: 1 } });
    assert.equal((await adapter.getObjectAsync('vehicles.car1.all.flip')).type, 'channel');
    assert.equal((await adapter.getStateAsync('vehicles.car1.all.flip.sub')).val, 1);
    // Invariant: no state object ever has children.
    for (const [id, obj] of adapter._objects) {
        if (obj && obj.type === 'state') {
            const hasChild = [...adapter._objects.keys()].some(key => key !== id && key.startsWith(`${id}.`));
            assert.ok(!hasChild, `${id} is a state with children`);
        }
    }
});

test('writeSecretsToObject prefers updateConfig (encrypted server roundtrip)', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {};
    let captured = null;
    adapter.updateConfig = async cfg => {
        captured = cfg;
    };
    let extended = 0;
    adapter.extendForeignObjectAsync = async () => {
        extended += 1;
    };
    await adapter.writeSecretsToObject({ hmacAccessKey: 'ak', prodSecret: 'ps' }, 'stored');
    assert.deepEqual(captured, { hmacAccessKey: 'ak', prodSecret: 'ps' });
    assert.equal(extended, 0);
    assert.equal(adapter.config.hmacAccessKey, 'ak');
});

test('instance object access always uses absolute Foreign IDs (no shadow objects)', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {};
    const calls = [];
    // Both variants exist: only Foreign (absolute) may be used.
    adapter.getObjectAsync = async id => {
        calls.push(['relative-get', id]);
        return { native: {} };
    };
    adapter.extendObjectAsync = async id => {
        calls.push(['relative-extend', id]);
    };
    adapter.getForeignObjectAsync = async id => {
        calls.push(['foreign-get', id]);
        return { native: {} };
    };
    adapter.extendForeignObjectAsync = async id => {
        calls.push(['foreign-extend', id]);
    };
    await adapter.writeSecretsToObject({ hmacAccessKey: 'ak' }, 'stored');
    // get (read) + extend (write) + get (verify) — all absolute Foreign IDs.
    assert.deepEqual(calls, [
        ['foreign-get', 'system.adapter.zeekr.0'],
        ['foreign-extend', 'system.adapter.zeekr.0'],
        ['foreign-get', 'system.adapter.zeekr.0'],
    ]);
});

test('ABRP parses token field tolerantly', () => {
    assert.deepEqual(ABRP.parseAbrpTokens(''), { map: {}, isSingle: false });
    assert.deepEqual(ABRP.parseAbrpTokens('not json'), { map: { '*': 'not json' }, isSingle: true });
    assert.deepEqual(ABRP.parseAbrpTokens('[1,2]'), { map: {}, isSingle: false });
    assert.deepEqual(ABRP.parseAbrpTokens('{"a": 1}'), { map: {}, isSingle: false });
    assert.deepEqual(ABRP.parseAbrpTokens('{" vin1 ": " tok ", "VIN2": 5}'), {
        map: { VIN1: 'tok' },
        isSingle: false,
    });
    // Broken maps must not silently become a single token.
    assert.deepEqual(ABRP.parseAbrpTokens('{"VIN1": "tok",}'), { map: {}, isSingle: false });
    assert.deepEqual(ABRP.parseAbrpTokens('VIN1: tok'), { map: {}, isSingle: false });
});

test('ABRP assigns tokens without VIN typing for a single car', () => {
    const single = ABRP.parseAbrpTokens('tok-from-app');
    assert.equal(ABRP.selectAbrpToken(single, 'vin1', 1), 'tok-from-app');
    assert.equal(ABRP.selectAbrpToken(single, 'vin1', 2), '');
    const map = ABRP.parseAbrpTokens('{"VIN1": "tok1"}');
    assert.equal(ABRP.selectAbrpToken(map, 'vin1', 1), 'tok1');
    assert.equal(ABRP.selectAbrpToken(map, 'vin1', 3), 'tok1');
    assert.equal(ABRP.selectAbrpToken(map, 'other', 1), '');
});

test('ABRP builds telemetry with ABRP sign conventions', () => {
    const { tlm, hasSoc } = ABRP.buildAbrpTelemetry(
        {
            batteryLevel: 64,
            isCharging: true,
            chargePower: 11,
            currentSpeed: 0,
            latitude: 51.3,
            longitude: 12.38,
            odometerKm: 32,
            rangeKm: 420,
            lastUpdated: '1791561735134',
        },
        { capacityKwh: 100, nowMs: 1791561735134 },
    );
    assert.equal(hasSoc, true);
    assert.equal(tlm.utc, 1791561735);
    assert.equal(tlm.soc, 64);
    assert.equal(tlm.power, -11);
    assert.equal(tlm.is_charging, 1);
    assert.equal(tlm.is_parked, 1);
    assert.equal(tlm.lat, 51.3);
    assert.equal(tlm.est_battery_range, 420);
    assert.equal(tlm.capacity, 100);
});

test('ABRP omits unknown values instead of faking them', () => {
    const { tlm, hasSoc } = ABRP.buildAbrpTelemetry({ batteryLevel: null }, { nowMs: 1000 });
    assert.equal(hasSoc, false);
    assert.ok(!('soc' in tlm));
    assert.ok(!('power' in tlm));
    assert.ok(!('lat' in tlm));
    assert.ok(!('is_parked' in tlm));
    assert.equal(tlm.is_charging, 0);
    assert.equal(tlm.utc, 1);
});

test('ABRP send URL carries key, token and encoded payload', () => {
    const url = ABRP.buildAbrpSendUrl('AK', 'TOK', { utc: 1, soc: 64 });
    const parsed = new URL(url);
    assert.equal(`${parsed.protocol}//${parsed.hostname}${parsed.pathname}`, 'https://api.iternio.com/1/tlm/send');
    assert.equal(parsed.searchParams.get('api_key'), 'AK');
    assert.equal(parsed.searchParams.get('token'), 'TOK');
    assert.deepEqual(JSON.parse(parsed.searchParams.get('tlm')), { utc: 1, soc: 64 });
});

test('ABRP post resolves injected transport and catches throws', async () => {
    const ok = await ABRP.postAbrpTelemetry('https://x', async () => ({
        ok: true,
        status: 200,
        body: '{"status":"ok"}',
    }));
    assert.equal(ok.ok, true);
    const failed = await ABRP.postAbrpTelemetry('https://x', async () => {
        throw new Error('boom');
    });
    assert.equal(failed.ok, false);
});

test('ABRP presence helper never exposes values', () => {
    assert.deepEqual(computeAbrpPresence({}), { apiKey: false, userTokens: false });
    assert.deepEqual(computeAbrpPresence({ abrpApiKey: 'k', abrpUserTokens: '{"V":"t"}' }), {
        apiKey: true,
        userTokens: true,
    });
    assert.deepEqual(computeAbrpPresence({ abrpApiKey: '  ' }), { apiKey: false, userTokens: false });
});

test('ABRP push skips silently without enable/key/token', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const writes = [];
    adapter.setStateChangedAsync = async (id, value) => {
        writes.push([id, value]);
    };
    adapter.config = { abrpEnabled: false, abrpApiKey: 'k', abrpUserTokens: '{"V":"t"}' };
    await adapter.pushAbrpTelemetry([{ vin: 'V', batteryLevel: 50 }]);
    adapter.config = { abrpEnabled: true, abrpApiKey: '', abrpUserTokens: '{"V":"t"}' };
    await adapter.pushAbrpTelemetry([{ vin: 'V', batteryLevel: 50 }]);
    adapter.config = { abrpEnabled: true, abrpApiKey: 'k', abrpUserTokens: '{"OTHER":"t"}' };
    await adapter.pushAbrpTelemetry([{ vin: 'V', batteryLevel: 50 }]);
    assert.deepEqual(writes, []);
});

test('ABRP push warns on invalid token JSON instead of failing silently', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const warnings = [];
    adapter.log.warn = message => {
        warnings.push(message);
    };
    adapter.setStateChangedAsync = async () => {};
    adapter.config = { abrpEnabled: true, abrpApiKey: 'k', abrpUserTokens: '{"broken":}' };
    await adapter.pushAbrpTelemetry([{ vin: 'V', batteryLevel: 50 }]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /neither a token nor valid/);
});

test('ABRP push trims pasted API key whitespace', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.setStateChangedAsync = async () => {};
    adapter.config = { abrpEnabled: true, abrpApiKey: '  key-with-space  ', abrpUserTokens: 'tok' };
    const realPost = ABRP.postAbrpTelemetry;
    let seenUrl = '';
    ABRP.postAbrpTelemetry = async url => {
        seenUrl = url;
        return { ok: true, status: 200, body: '{"status":"ok"}' };
    };
    try {
        await adapter.pushAbrpTelemetry([{ vin: 'V', batteryLevel: 50 }]);
    } finally {
        ABRP.postAbrpTelemetry = realPost;
    }
    assert.match(seenUrl, /api_key=key-with-space(&|$)/);
});

test('io-package news stays within the bot gates', () => {
    const fs = require('node:fs');
    const ioPkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'io-package.json'), 'utf8'));
    const entries = Object.keys(ioPkg.common.news || {});
    // CI schema allows 20, the repository bot truncates at 7 (E1032).
    assert.ok(entries.length <= 7, `news has ${entries.length} entries, bot allows 7`);
});

test('bridge maps journey list shape to recent trips without coordinates', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = module.normalize_vehicle(
    {'vin': 'V1'},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {'total': 2, 'list': [
        {'tripId': 1, 'startTime': 1791000000000, 'endTime': 1791000900000,
         'traveledDistance': 12.5, 'duration': 900, 'avgSpeed': 50,
         'electricConsumption': 18.2, 'startLatitude': 51.0, 'startLongitude': 12.0},
        {'tripId': 2, 'startTime': 1791100000000, 'endTime': 1791100600000,
         'distance': 7.0, 'duration': 600, 'avgSpeed': 42,
         'energyConsumption': 17.5, 'endLatitude': 51.1, 'endLongitude': 12.1},
    ]},
)
print(json.dumps(payload))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );

    assert.equal(result.status, 0, result.stderr.toString());
    const payload = JSON.parse(result.stdout.toString());
    assert.equal(payload.tripCount, 2);
    assert.equal(payload.tripList.length, 2);
    // Newest first regardless of API order.
    assert.equal(payload.tripList[0].tripId, 2);
    assert.equal(payload.tripList[0].distanceKm, 7.0);
    assert.ok(!('startLatitude' in payload.tripList[0]), 'no coordinates in curated trips');
    assert.ok(!('endLongitude' in payload.tripList[1]), 'no coordinates in curated trips');
    assert.equal(payload.lastTripDistanceKm, 7.0);
    assert.equal(payload.lastTripDurationMin, 10.0);
    assert.equal(payload.lastTripAvgSpeedKmh, 42);
    assert.equal(payload.lastTripConsumptionKwh100km, 17.5);
    assert.match(payload.lastTripStartTime, /^2026-/);
});

test('bridge tolerates empty and legacy journey shapes', () => {
    const run = journey => {
        const result = spawnSync(
            PYTHON,
            [
                '-c',
                `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps(module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {}, ${journey})))
`,
            ],
            { cwd: path.join(__dirname, '..') },
        );
        assert.equal(result.status, 0, result.stderr.toString());
        return JSON.parse(result.stdout.toString());
    };
    const empty = run('{}');
    assert.equal(empty.tripCount, 0);
    assert.deepEqual(empty.tripList, []);
    assert.equal(empty.lastTripDistanceKm, null);
    const legacy = run("{'trips': [{'distance': 10}], 'total': 3}");
    assert.equal(legacy.tripCount, 3);
    assert.equal(legacy.lastTripDistanceKm, 10);
});

test('resolveVehicleModel prefers config over payload', () => {
    assert.equal(resolveVehicleModel({}, { vehicleModel: ' 7GT ' }), '7GT');
    assert.equal(resolveVehicleModel({ modelName: 'X' }, { vehicleModel: '' }), 'X');
    assert.equal(resolveVehicleModel({}, {}), '');
});

test('bridge reports journey fetch status without sensitive values', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
full = module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {},
    {'total': 1, 'list': [{'startTime': 1}], 'debugInfo': 'x'})
empty = module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {}, {})
print(json.dumps({'full': full['journeyFetch'], 'empty': empty['journeyFetch']}))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const out = JSON.parse(result.stdout.toString());
    assert.equal(out.full.ok, true);
    assert.equal(out.full.total, 1);
    assert.deepEqual(out.full.keys, ['debugInfo', 'list', 'total']);
    assert.equal(out.empty.ok, false);
});

test('bridge surfaces journey errors for diagnosis (truncated, no crash)', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
err = module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {}, {}, '401 denied ' + 'x' * 500)
print(json.dumps(err['journeyFetch']))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const fetch = JSON.parse(result.stdout.toString());
    assert.equal(fetch.ok, false);
    assert.match(fetch.error, /^401 denied/);
    assert.ok(fetch.error.length <= 160);
});

test('bridge venv bootstrap needs no system pip and no download', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import os
import pathlib
import sys
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
report = {}
report['noEnvIsNoop'] = module.ensure_runtime_dependencies() if 'ZEEKR_VENV' not in os.environ else 'skipped-has-venv'
report['earlyReturn'] = module._bootstrap_venv_pip(sys.executable) is None
module._vendored_get_pip_path, real_path = (lambda: '/nonexistent/get-pip.py'), module._vendored_get_pip_path
try:
    module._bootstrap_venv_pip('/nonexistent/python')
    report['missingVendored'] = 'no-raise'
except RuntimeError as exc:
    report['missingVendored'] = str(exc)[:60]
finally:
    module._vendored_get_pip_path = real_path
report['vendoredSize'] = os.path.getsize(os.path.join('lib', 'get-pip.py'))
src = open(pathlib.Path('lib', 'bridge.py'), encoding='utf-8').read()
report['noDownload'] = 'urlopen' not in src and 'bootstrap.pypa.io' not in src
print(json.dumps(report))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const report = JSON.parse(result.stdout.toString());
    assert.equal(report.noEnvIsNoop, null);
    assert.equal(report.earlyReturn, true);
    assert.match(report.missingVendored, /not shipped/);
    assert.ok(report.vendoredSize > 1000000, 'vendored get-pip.py must be complete');
    assert.equal(report.noDownload, true);
});

test('extractor is vendored, pinned and staged without network', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
import tempfile
spec = importlib.util.spec_from_file_location('extract_secrets', pathlib.Path('lib/extract_secrets.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
report = {}
report['version'] = module.EXTRACTOR_VERSION
with tempfile.TemporaryDirectory() as tmp:
    module._provide_extractor(tmp)
    staged = pathlib.Path(tmp, 'zeekr_extract_secrets.py')
    report['staged'] = staged.exists()
    with open(pathlib.Path('lib', 'extractor', 'zeekr_extract_secrets.py'), 'rb') as src:
        report['identical'] = staged.read_bytes() == src.read()
    staged.write_bytes(b'stale')
    module._provide_extractor(tmp)
    with open(pathlib.Path('lib', 'extractor', 'zeekr_extract_secrets.py'), 'rb') as src:
        report['replaced'] = staged.read_bytes() == src.read()
src = open(pathlib.Path('lib', 'extract_secrets.py'), encoding='utf-8').read()
report['noGitClone'] = "'git', 'clone'" not in src and 'EXTRACTOR_REPO' not in src
print(json.dumps(report))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const report = JSON.parse(result.stdout.toString());
    assert.match(report.version, /^[0-9a-f]{40}$/);
    assert.equal(report.staged, true);
    assert.equal(report.identical, true);
    assert.equal(report.replaced, true);
    assert.equal(report.noGitClone, true);
});

test('charge samples survive restarts via the instance data dir', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-samples-'));
    const makeAdapter = () => {
        const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        adapter.getAdapterDataBaseDir = () => tmp;
        adapter._chargeSamples = new Map();
        adapter._lastLevel = new Map();
        adapter._chargeSamplesRestored = false;
        return adapter;
    };
    const samples = [
        { ts: 1000, chargePowerKw: 11, batteryLevelPct: 50 },
        { ts: 2000, chargePowerKw: 11, batteryLevelPct: 55 },
    ];
    const first = makeAdapter();
    first._chargeSamples.set('VIN1', samples);
    first._lastLevel.set('VIN1', { level: 55, ts: 2000 });
    await first.persistChargeSamples();
    assert.ok(fs.existsSync(require('node:path').join(tmp, 'charge-samples.json')));
    // Fresh instance (e.g. after update/restart) restores the running session.
    const second = makeAdapter();
    await second.restoreChargeSamples();
    assert.deepEqual(second._chargeSamples.get('VIN1'), samples);
    assert.deepEqual(second._lastLevel.get('VIN1'), { level: 55, ts: 2000 });
    // Legacy format ({vin: [...]}) still restores.
    fs.writeFileSync(require('node:path').join(tmp, 'charge-samples.json'), JSON.stringify({ VIN9: samples }));
    const legacy = makeAdapter();
    await legacy.restoreChargeSamples();
    assert.deepEqual(legacy._chargeSamples.get('VIN9'), samples);
    // Second restore is a no-op (flag), settled sessions clear the file.
    await second.restoreChargeSamples();
    second._chargeSamples.delete('VIN1');
    second._lastLevel.delete('VIN1');
    await second.persistChargeSamples();
    assert.equal(fs.existsSync(require('node:path').join(tmp, 'charge-samples.json')), false);
    // Corrupt file never crashes, just starts fresh.
    fs.writeFileSync(require('node:path').join(tmp, 'charge-samples.json'), 'not-json{');
    const third = makeAdapter();
    await third.restoreChargeSamples();
    assert.equal(third._chargeSamples.size, 0);
});

test('missed short charges settle from the SoC jump', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-jump-'));
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    const car = batteryLevel => ({
        vin: 'VJUMP',
        name: 'Car',
        batteryLevel,
        isCharging: false,
        chargePower: 0,
        currentSpeed: 0,
        latitude: 51.3,
        longitude: 12.38,
        pluggedIn: true,
        chargingLimit: 100,
    });
    await adapter.trackEnergy([car(50)]);
    // No session settled yet — state exists (created upfront) but is still 0.
    assert.equal(adapter._states.get('vehicles.vjump.energy.sessionKwh').val, 0);
    // Charge fully missed between polls: +8 % SoC reconstructs a session
    // (second idle poll settles — grace against single stale polls).
    await adapter.trackEnergy([car(58)]);
    const kwh = adapter._states.get('vehicles.vjump.energy.sessionKwh').val;
    // 8 % of 100 kWh through 88 % efficiency.
    assert.ok(kwh > 9 && kwh < 9.2, kwh);
    assert.equal(adapter._states.get('vehicles.vjump.energy.sessionTariff').val, 'default');
});

test('per-session price override wins over tariffs and resets', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-override-'));
    const E = require('../lib/energy');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.getStateAsync = async id => {
        if (id.endsWith('energy.nextSessionPrice')) {
            return { val: 0.5 };
        }
        if (id.endsWith('energy.nextSessionName')) {
            return { val: 'EnBW' };
        }
        return null;
    };
    const writes = {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const samples = [
        { ts: 1000, chargePowerKw: 11, batteryLevelPct: 50 },
        { ts: 2000, chargePowerKw: 11, batteryLevelPct: 55 },
    ];
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
    });
    assert.equal(writes['vehicles.v1.energy.sessionTariff'], 'EnBW');
    // 5 % gain through 88 % efficiency at the 0.50 override price, in cents.
    assert.equal(writes['vehicles.v1.energy.sessionCost'], 2.84);
    assert.equal(JSON.parse(writes['vehicles.v1.energy.lastSession']).pricePerKwh, 0.5);
    assert.equal(writes['vehicles.v1.energy.nextSessionPrice'], 0);
    assert.equal(writes['vehicles.v1.energy.nextSessionName'], '');
});

test('driving detection uses speed or running engine', () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    assert.equal(ZeekrAdapter.isVehicleDriving({ currentSpeed: 12 }), true);
    assert.equal(ZeekrAdapter.isVehicleDriving({ currentSpeed: 0, engineStatus: 'engine-off' }), false);
    assert.equal(ZeekrAdapter.isVehicleDriving({ currentSpeed: 0, engineStatus: 'running' }), true);
    assert.equal(ZeekrAdapter.isVehicleDriving({}), false);
    assert.equal(ZeekrAdapter.isVehicleDriving(null), false);
});

test('drive polling is fast with hysteresis, charge uses configured interval', () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.pollingInterval = 300;
    adapter.drivePollingInterval = 30;
    assert.equal(adapter.getEffectivePollingInterval(), 300);
    adapter._lastActivePoll = true;
    assert.equal(adapter.getEffectivePollingInterval(), 60);
    adapter.chargePollingInterval = 30;
    assert.equal(adapter.getEffectivePollingInterval(), 30);
    adapter.updateDriveState([{ currentSpeed: 50 }]);
    assert.equal(adapter._lastDrivingPoll, true);
    assert.equal(adapter.getEffectivePollingInterval(), 30);
    // Short stops do not flap: 2 idle polls keep fast mode.
    adapter.updateDriveState([{ currentSpeed: 0, engineStatus: 'engine-off' }]);
    adapter.updateDriveState([{ currentSpeed: 0, engineStatus: 'engine-off' }]);
    assert.equal(adapter._lastDrivingPoll, true);
    adapter.updateDriveState([{ currentSpeed: 0, engineStatus: 'engine-off' }]);
    assert.equal(adapter._lastDrivingPoll, false);
    assert.equal(adapter.getEffectivePollingInterval(), 30);
});

test('own logbook settles trips from odometer movement', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-own-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (odo, speed, level) => ({
        vin: 'VOWN',
        name: 'Car',
        odometerKm: odo,
        currentSpeed: speed,
        batteryLevel: level,
        engineStatus: 'engine-off',
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackOwnTrips([car(100, 0, 80)]);
    assert.equal(adapter._states.get('vehicles.vown.trips.ownCount').val, 0);
    await adapter.trackOwnTrips([car(100.5, 40, 80)]);
    await adapter.trackOwnTrips([car(105, 50, 79)]);
    // Parked: 3 polls close the trip.
    await adapter.trackOwnTrips([car(105, 0, 79)]);
    await adapter.trackOwnTrips([car(105, 0, 79)]);
    await adapter.trackOwnTrips([car(105, 0, 79)]);
    assert.equal(adapter._states.get('vehicles.vown.trips.ownCount').val, 1);
    assert.equal(adapter._states.get('vehicles.vown.trips.lastOwnDistanceKm').val, 4.5);
    assert.equal(adapter._states.get('vehicles.vown.trips.lastOwnUsedKwh').val, 1);
    assert.equal(adapter._states.get('vehicles.vown.trips.ownMonthKm').val, 4.5);
    assert.equal(adapter._states.get('vehicles.vown.trips.ownMonthCount').val, 1);
    const list = JSON.parse(adapter._states.get('vehicles.vown.trips.ownList').val);
    assert.equal(list.length, 1);
    assert.equal(list[0].source, 'own');
    assert.ok(!('startLat' in list[0]), 'no positions without opt-in');
    // Restart restores month totals and the trip list.
    const second = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    second.getAdapterDataBaseDir = () => tmp;
    second.config = { batteryCapacityKwh: 100 };
    await second.trackOwnTrips([car(105, 0, 79)]);
    assert.equal(second._states.get('vehicles.vown.trips.ownCount').val, 1);
    assert.equal(second._states.get('vehicles.vown.trips.ownMonthKm').val, 4.5);
});

test('own logbook stores positions only with opt-in', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-ownpos-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, storeTripPositions: true };
    const car = (odo, speed) => ({
        vin: 'VPOS',
        name: 'Car',
        odometerKm: odo,
        currentSpeed: speed,
        batteryLevel: 80,
        engineStatus: 'engine-off',
        latitude: 51.345678,
        longitude: 12.381234,
    });
    await adapter.trackOwnTrips([car(10, 30)]);
    await adapter.trackOwnTrips([car(12, 30)]);
    await adapter.trackOwnTrips([car(12, 0)]);
    await adapter.trackOwnTrips([car(12, 0)]);
    await adapter.trackOwnTrips([car(12, 0)]);
    const list = JSON.parse(adapter._states.get('vehicles.vpos.trips.ownList').val);
    assert.equal(list.length, 1);
    assert.equal(list[0].startLat, 51.3457);
    assert.equal(list[0].endLon, 12.3812);
});

test('own logbook discards engine-on idle without distance', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-ownidle-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (odo, speed) => ({
        vin: 'VIDLE',
        name: 'Car',
        odometerKm: odo,
        currentSpeed: speed,
        batteryLevel: 80,
        engineStatus: 'running',
        latitude: 51.3,
        longitude: 12.38,
    });
    // Engine on, car never moves: 2 min idle must not become a trip.
    await adapter.trackOwnTrips([car(200, 0)]);
    await adapter.trackOwnTrips([car(200, 0)]);
    await adapter.trackOwnTrips([car(200, 0)]);
    await adapter.trackOwnTrips([car(200, 0)]);
    await adapter.trackOwnTrips([car(200, 0)]);
    assert.equal(adapter._states.get('vehicles.vidle.trips.ownCount').val, 0);
    assert.equal(adapter._states.get('vehicles.vidle.trips.ownMonthCount').val, 0);
    assert.equal(adapter._states.get('vehicles.vidle.trips.ownMonthKm').val, 0);
    const list = JSON.parse(adapter._states.get('vehicles.vidle.trips.ownList').val);
    assert.deepEqual(list, []);
});

test('alerts fire on charge finish, service, tyre and 12V edges only', async () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    const alerts = [];
    adapter.maybeTriggerAlert = msg => {
        alerts.push(msg);
    };
    const car = overrides => ({
        vin: 'VAL',
        name: 'Car',
        isCharging: false,
        pluggedIn: true,
        batteryLevel: 80,
        chargingLimit: 100,
        daysToService: 669,
        distanceToService: 32000,
        battery12v: 13,
        tireWarning: false,
        doorOpen: {},
        ...overrides,
    });
    await adapter.checkSentryEvents([car({ isCharging: true })]);
    assert.deepEqual(alerts, []);
    // Unexpected stop still alerts.
    await adapter.checkSentryEvents([car({})]);
    assert.match(alerts[alerts.length - 1], /unexpectedly/);
    // Charge finished.
    await adapter.checkSentryEvents([car({ isCharging: true, batteryLevel: 79 })]);
    await adapter.checkSentryEvents([car({ batteryLevel: 100 })]);
    assert.match(alerts[alerts.length - 1], /finished/);
    // Service due fires once, re-arms after recovery.
    const n = alerts.length;
    await adapter.checkSentryEvents([car({ daysToService: 10 })]);
    assert.equal(alerts.length, n + 1);
    assert.match(alerts[alerts.length - 1], /Service due/);
    await adapter.checkSentryEvents([car({ daysToService: 10 })]);
    assert.equal(alerts.length, n + 1);
    await adapter.checkSentryEvents([car({ daysToService: 400, distanceToService: 40000 })]);
    await adapter.checkSentryEvents([car({ distanceToService: 1500 })]);
    assert.equal(alerts.length, n + 2);
    // Tyre + 12V, each once.
    await adapter.checkSentryEvents([car({ tireWarning: true, battery12v: 11.5 })]);
    assert.equal(alerts.length, n + 4);
    await adapter.checkSentryEvents([car({ tireWarning: true, battery12v: 11.5 })]);
    assert.equal(alerts.length, n + 4);
});

test('charge sessions build a capped history plus day aggregates', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-hist-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.getStateAsync = async () => null;
    const writes = {};
    adapter.setObjectNotExistsAsync = async () => {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const t0 = Date.now() - 3600000;
    const samples = [0, 1].map(i => ({ ts: t0 + i * 3600000, chargePowerKw: 11, batteryLevelPct: 50 + i * 5 }));
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
    });
    const sessions = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].kwh, writes['vehicles.v1.energy.sessionKwh']);
    assert.equal(writes['vehicles.v1.energy.todayKwh'], writes['vehicles.v1.energy.sessionKwh']);
    assert.equal(writes['vehicles.v1.energy.weekKwh'], writes['vehicles.v1.energy.sessionKwh']);
    // History survives restarts.
    const second = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    second.getAdapterDataBaseDir = () => tmp;
    const history = await second.ensureEnergyHistory();
    assert.equal(history.sessions.length, 1);
});

test('zones track current zone and change time', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-zone-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { zonesJson: '[{"name":"Office","lat":52.5,"lon":13.4,"radiusM":500}]' };
    const writes = {};
    adapter.setObjectNotExistsAsync = async () => {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const E = require('../lib/energy');
    await adapter.updateZoneState('vehicles.v1', 'V1', { latitude: 52.5001, longitude: 13.4001 }, E);
    assert.equal(writes['vehicles.v1.zones.currentZone'], 'Office');
    assert.match(writes['vehicles.v1.zones.lastChange'], /^\d{4}-/);
    delete writes['vehicles.v1.zones.lastChange'];
    await adapter.updateZoneState('vehicles.v1', 'V1', { latitude: 52.5001, longitude: 13.4001 }, E);
    assert.equal(writes['vehicles.v1.zones.lastChange'], undefined);
    await adapter.updateZoneState('vehicles.v1', 'V1', { latitude: 48, longitude: 11 }, E);
    assert.equal(writes['vehicles.v1.zones.currentZone'], '');
});

test('exportLogbook returns trips and sessions CSV', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-export-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (odo, speed) => ({
        vin: 'VEXP',
        name: 'Car',
        odometerKm: odo,
        currentSpeed: speed,
        batteryLevel: 80,
        engineStatus: 'engine-off',
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackOwnTrips([car(10, 0)]);
    await adapter.trackOwnTrips([car(12, 30)]);
    await adapter.trackOwnTrips([car(14, 30)]);
    await adapter.trackOwnTrips([car(14, 0)]);
    await adapter.trackOwnTrips([car(14, 0)]);
    await adapter.trackOwnTrips([car(14, 0)]);
    let sent = null;
    adapter.sendTo = (from, command, message) => {
        sent = { command, message };
    };
    await adapter.onMessage({ command: 'exportLogbook', from: 'test', callback: 1 });
    assert.equal(sent.command, 'exportLogbook');
    assert.equal(sent.message.ok, true);
    assert.equal(sent.message.tripCount, 1);
    assert.match(sent.message.tripsCsv, /^vin;startTime;endTime;distanceKm/);
    assert.match(sent.message.sessionsCsv, /^vin;startTime;endTime;kwh/);
});

test('bridge curates battery SoH plausibly and flags tyre warnings', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
def norm(status, maintenance):
    payload = module.normalize_vehicle(
        {'vin': 'V1'}, {'additionalVehicleStatus': {'maintenanceStatus': maintenance}},
        {}, {'additionalVehicleStatus': {'maintenanceStatus': maintenance}},
        {}, {}, {}, {}, {})
    return payload['batterySoh'], payload['tireWarning']
ok_soh, _ = norm({}, {'mainBatteryStatus': {'stateOfHealth': 95}})
zero_soh, _ = norm({}, {'mainBatteryStatus': {'stateOfHealth': 0}})
_, warn = norm({}, {'tyrePreWarningDriver': 1, 'mainBatteryStatus': {}})
_, calm = norm({}, {'tyrePreWarningDriver': 0, 'mainBatteryStatus': {}})
print(json.dumps({'ok': ok_soh, 'zero': zero_soh, 'warn': warn, 'calm': calm}))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const out = JSON.parse(result.stdout.toString());
    assert.equal(out.ok, 95);
    assert.equal(out.zero, null);
    assert.equal(out.warn, true);
    assert.equal(out.calm, false);
});

test('day history backfills from restored own trips once', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-backfill-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const mk = () => {
        const a = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        a.getAdapterDataBaseDir = () => tmp;
        a.config = { batteryCapacityKwh: 100, defaultPricePerKwh: 0.3 };
        return a;
    };
    const first = mk();
    first._ownTrips = new Map();
    first._ownTrips.set('V1', {
        list: [
            {
                startTime: new Date(Date.now() - 7200000).toISOString(),
                endTime: new Date(Date.now() - 3600000).toISOString(),
                distanceKm: 10,
                durationMin: 30,
                usedKwh: 2,
            },
        ],
        totalCount: 1,
        month: first.monthKey(),
        monthKm: 10,
        monthCount: 1,
        monthUsedKwh: 0,
        monthTripCost: 0,
        active: null,
        parkedCount: 0,
        lastOdo: 100,
        lastTs: Date.now(),
    });
    first._ownTripsRestored = true;
    await first.persistOwnTrips();
    const second = mk();
    const car = {
        vin: 'V1',
        name: 'Car',
        odometerKm: 110,
        currentSpeed: 0,
        batteryLevel: 78,
        engineStatus: 'engine-off',
        latitude: 51.3,
        longitude: 12.38,
    };
    await second.trackOwnTrips([car]);
    const history = await second.ensureEnergyHistory();
    const E = require('../lib/energy');
    const today = history.days[E.dayKeyLocal()];
    assert.ok(today && today.tripKm === 10 && today.tripCount === 1);
    // Second poll must not double-count.
    await second.trackOwnTrips([car]);
    const again = (await second.ensureEnergyHistory()).days[E.dayKeyLocal()];
    assert.equal(again.tripKm, 10);
});

test('sentry-on is blocked while positively unlocked (openzeekr #41)', async () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const mk = () => {
        const a = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
        a.config = { username: 'u', password: 'p', countryCode: 'DE' };
        return a;
    };
    // Unlocked: bridge must not run, lastResult explains why.
    const unlocked = mk();
    let bridged = 0;
    unlocked.runBridge = async () => {
        bridged += 1;
        return { ok: true };
    };
    unlocked.resolveVinForDevice = async () => 'VIN1';
    await unlocked.setStateChangedAsync('vehicles.car1.status.isLocked', false, true);
    await unlocked.handleControlWrite('zeekr.0.vehicles.car1.control.sentryOn', true);
    assert.equal(bridged, 0);
    assert.match((await unlocked.getStateAsync('vehicles.car1.control.lastResult')).val, /must be locked/);
    // Locked: passes through.
    const locked = mk();
    locked.runBridge = async () => {
        bridged += 1;
        return { ok: true };
    };
    locked.resolveVinForDevice = async () => 'VIN1';
    await locked.setStateChangedAsync('vehicles.car1.status.isLocked', true, true);
    await locked.handleControlWrite('zeekr.0.vehicles.car1.control.sentryOn', true);
    assert.equal(bridged, 1);
    // Unknown lock state fails open.
    const unknown = mk();
    unknown.runBridge = async () => {
        bridged += 1;
        return { ok: true };
    };
    unknown.resolveVinForDevice = async () => 'VIN1';
    await unknown.handleControlWrite('zeekr.0.vehicles.car1.control.sentryOn', true);
    assert.equal(bridged, 2);
});

test('settle waits for a second idle poll (grace against stale polls)', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-grace-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (charging, level) => ({
        vin: 'VGRACE',
        name: 'Car',
        batteryLevel: level,
        isCharging: charging,
        pluggedIn: true,
        chargePower: charging ? 11 : 0,
        currentSpeed: 0,
        latitude: 0,
        longitude: 0,
    });
    await adapter.trackEnergy([car(true, 50)]);
    await adapter.trackEnergy([car(true, 55)]);
    // First idle poll: flicker tolerated, nothing settled yet.
    await adapter.trackEnergy([car(false, 55)]);
    assert.equal(adapter._states.get('vehicles.vgrace.energy.sessionKwh').val, 0);
    // Second idle poll settles.
    await adapter.trackEnergy([car(false, 55)]);
    assert.ok(adapter._states.get('vehicles.vgrace.energy.sessionKwh').val > 0);
});

test('unplugged SoC jumps never become sessions', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-unplug-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = level => ({
        vin: 'VUNPLUG',
        name: 'Car',
        batteryLevel: level,
        isCharging: false,
        pluggedIn: false,
        chargePower: 0,
        currentSpeed: 40,
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackEnergy([car(50)]);
    await adapter.trackEnergy([car(51)]);
    await adapter.trackEnergy([car(51)]);
    assert.equal(adapter._states.get('vehicles.vunplug.energy.sessionKwh').val, 0);
    const history = await adapter.ensureEnergyHistory();
    assert.deepEqual(history.sessions, []);
});

test('contiguous charge fragments merge into one session', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-merge-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.getStateAsync = async () => null;
    adapter.setObjectNotExistsAsync = async () => {};
    const writes = {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const base = Date.now() - 3600000;
    const mk = (t0, l0, l1) =>
        [0, 1].map(i => ({ ts: t0 + i * 60000, chargePowerKw: 11, batteryLevelPct: l0 + i * (l1 - l0) }));
    const args = {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
        pluggedIn: true,
    };
    await adapter.settleChargeSession('vehicles.v1', 'V1', mk(base, 50, 51), args);
    // Second fragment starts where the first ended (5 min gap).
    await adapter.settleChargeSession('vehicles.v1', 'V1', mk(base + 6 * 60000, 51, 52), args);
    const sessions = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(sessions.length, 1);
    assert.ok(sessions[0].kwh > 2 && sessions[0].kwh < 2.4, String(sessions[0].kwh));
    assert.equal(writes['vehicles.v1.energy.sessionKwh'], sessions[0].kwh);
    // Both 1% gains add up: battery energy must not stay at the first fragment's value.
    assert.ok(Math.abs(sessions[0].batteryKwh - 2) < 0.01, JSON.stringify(sessions[0]));
    assert.equal(sessions[0].cost, 0.68, JSON.stringify(sessions[0]));
    // A session 30 min later stays separate.
    await adapter.settleChargeSession('vehicles.v1', 'V1', mk(base + 40 * 60000, 60, 61), args);
    assert.equal(JSON.parse(writes['vehicles.v1.energy.sessionsList']).length, 2);
});

test('settled session survives later polls (no per-poll clobber)', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-clobber-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, mockMode: true };
    const base = {
        name: 'Car',
        vin: 'VCLOB',
        isCharging: false,
        pluggedIn: true,
        batteryLevel: 55,
        chargePower: 0,
        currentSpeed: 0,
        chargingLimit: 90,
        latitude: null,
        longitude: null,
        doorOpen: {},
    };
    adapter.runBridge = async () => ({ vehicles: [{ ...base }] });
    const charging = { ...base, isCharging: true, chargePower: 11, batteryLevel: 50 };
    adapter.runBridge = async () => ({ vehicles: [charging] });
    await adapter.pollVehicles();
    adapter.runBridge = async () => ({ vehicles: [{ ...base }] });
    await adapter.pollVehicles();
    await adapter.pollVehicles();
    const kwh = await adapter.getStateAsync('vehicles.vclob.energy.sessionKwh');
    assert.ok(kwh && kwh.val > 0, JSON.stringify(kwh));
    const month = await adapter.getStateAsync('vehicles.vclob.energy.monthKwh');
    assert.equal(month.val, kwh.val);
    // Two more idle polls must not wipe the settled values.
    await adapter.pollVehicles();
    await adapter.pollVehicles();
    assert.equal((await adapter.getStateAsync('vehicles.vclob.energy.sessionKwh')).val, kwh.val);
    assert.equal((await adapter.getStateAsync('vehicles.vclob.energy.monthKwh')).val, month.val);
});

test('month rollover resets totals only with a known marker', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-roll-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    // Marker from last month: reset to zero.
    await adapter.setObjectNotExistsAsync('vehicles.v1.energy.monthKwh', { type: 'state', common: {}, native: {} });
    await adapter.setStateChangedAsync('vehicles.v1.energy.monthKwh', 42, true);
    await adapter.setObjectNotExistsAsync('vehicles.v1.energy.month', { type: 'state', common: {}, native: {} });
    await adapter.setStateChangedAsync('vehicles.v1.energy.month', '2000-01', true);
    await adapter.rolloverEnergyMonth('vehicles.v1');
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.monthKwh')).val, 0);
    // Missing marker (update from older version): keep values, just stamp.
    const fresh = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    fresh.getAdapterDataBaseDir = () => tmp;
    fresh.config = {};
    await fresh.setObjectNotExistsAsync('vehicles.v1.energy.monthKwh', { type: 'state', common: {}, native: {} });
    await fresh.setStateChangedAsync('vehicles.v1.energy.monthKwh', 7, true);
    await fresh.rolloverEnergyMonth('vehicles.v1');
    assert.equal((await fresh.getStateAsync('vehicles.v1.energy.monthKwh')).val, 7);
    assert.equal((await fresh.getStateAsync('vehicles.v1.energy.month')).val, E.dayKeyLocal().slice(0, 7));
});

test('month backfills from day history when marker is missing', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-mback-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    const history = await adapter.ensureEnergyHistory();
    const today = E.dayKeyLocal();
    E.addDayEntry(history.days, today, { kwh: 12.5, cost: 3.75, lossKwh: 1 });
    await adapter.persistEnergyHistory();
    await adapter.rolloverEnergyMonth('vehicles.v1');
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.monthKwh')).val, 12.5);
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.monthCost')).val, 3.75);
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.month')).val, today.slice(0, 7));
});

test('month heals legacy zeros from day history', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-mheal-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    const history = await adapter.ensureEnergyHistory();
    const today = E.dayKeyLocal();
    E.addDayEntry(history.days, today, { kwh: 94.971, cost: 28.49, lossKwh: 5 });
    await adapter.persistEnergyHistory();
    await adapter.setObjectNotExistsAsync('vehicles.v1.energy.month', { type: 'state', common: {}, native: {} });
    await adapter.setStateChangedAsync('vehicles.v1.energy.month', today.slice(0, 7), true);
    await adapter.setObjectNotExistsAsync('vehicles.v1.energy.monthKwh', { type: 'state', common: {}, native: {} });
    await adapter.setStateChangedAsync('vehicles.v1.energy.monthKwh', 0, true);
    // Marker current, totals zeroed by the old per-poll rewrite: heal.
    await adapter.rolloverEnergyMonth('vehicles.v1');
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.monthKwh')).val, 94.971);
    // Second run is a no-op (no longer zero).
    E.addDayEntry(history.days, today, { kwh: 1 });
    await adapter.persistEnergyHistory();
    await adapter.rolloverEnergyMonth('vehicles.v1');
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.monthKwh')).val, 94.971);
});

test('metered session energy wins over the estimate', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-metered-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    const writes = {};
    adapter.getStateAsync = async id => {
        if (id.endsWith('energy.nextSessionKwh')) {
            return { val: 63.5 };
        }
        return null;
    };
    adapter.setObjectNotExistsAsync = async () => {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const t0 = Date.now() - 3600000;
    const samples = [0, 1].map(i => ({ ts: t0 + i * 1800000, chargePowerKw: 11, batteryLevelPct: 50 + i * 2 }));
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
        pluggedIn: true,
    });
    // Measured 63.5 kWh beats the ~4 kWh estimate; cost follows the meter.
    assert.equal(writes['vehicles.v1.energy.sessionKwh'], 63.5);
    assert.equal(writes['vehicles.v1.energy.sessionCost'], 19.05);
    assert.equal(writes['vehicles.v1.energy.nextSessionKwh'], 0);
    const sessions = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(sessions[0].measured, true);
});

test('retroactive session correction updates history, day and month', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-edit-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.setObjectNotExistsAsync = async () => {};
    const states = {};
    adapter.getStateAsync = async id => {
        if (id.endsWith('energy.editSessionPrice')) {
            return { val: states.editPrice || 0 };
        }
        if (id.endsWith('energy.editSessionKwh')) {
            return { val: states.editKwh || 0 };
        }
        if (id.endsWith('energy.editSessionTariff')) {
            return { val: states.editTariff || '' };
        }
        if (id.endsWith('energy.month')) {
            return { val: E.dayKeyLocal().slice(0, 7) };
        }
        const m = id.match(/energy\.(monthKwh|monthCost|monthLossKwh)$/);
        if (m) {
            return { val: states[m[1]] || 0 };
        }
        return null;
    };
    const writes = {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const t0 = Date.now() - 3600000;
    const samples = [0, 1].map(i => ({ ts: t0 + i * 1800000, chargePowerKw: 11, batteryLevelPct: 50 + i * 5 }));
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
        pluggedIn: true,
    });
    const before = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(before.length, 1);
    const monthBefore = writes['vehicles.v1.energy.monthCost'];
    // Invoice arrived: 0.79/kWh at Ionity instead of 0.30 default.
    states.editPrice = 0.79;
    states.editTariff = 'Ionity';
    await adapter.applySessionEdits('vehicles.v1', 'V1', E);
    const after = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(after[0].pricePerKwh, 0.79);
    assert.equal(after[0].tariff, 'Ionity');
    assert.ok(after[0].cost > before[0].cost, `${after[0].cost} vs ${before[0].cost}`);
    assert.ok(
        Math.abs(writes['vehicles.v1.energy.monthCost'] - (monthBefore - before[0].cost + after[0].cost)) < 0.011,
        JSON.stringify(writes['vehicles.v1.energy.monthCost']),
    );
    // Edit states reset.
    assert.equal(writes['vehicles.v1.energy.editSessionPrice'], 0);
    assert.equal(writes['vehicles.v1.energy.editSessionTariff'], '');
    // monthByTariff follows the correction.
    const byTariff = JSON.parse(writes['vehicles.v1.energy.monthByTariff']);
    assert.ok(byTariff.Ionity && byTariff.Ionity.cost === after[0].cost, JSON.stringify(byTariff));
    assert.ok(!byTariff.default || byTariff.default.kwh === 0, JSON.stringify(byTariff));
});

test('retroactive correction accepts an invoice total', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-edittotal-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.setObjectNotExistsAsync = async () => {};
    const states = {};
    adapter.getStateAsync = async id => {
        if (id.endsWith('energy.editSessionKwh')) {
            return { val: states.editKwh || 0 };
        }
        if (id.endsWith('energy.editSessionPrice')) {
            return { val: states.editPrice || 0 };
        }
        if (id.endsWith('energy.editSessionCost')) {
            return { val: states.editCost || 0 };
        }
        if (id.endsWith('energy.editSessionTariff')) {
            return { val: states.editTariff || '' };
        }
        return null;
    };
    const writes = {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    const t0 = Date.now() - 3600000;
    const samples = [0, 1].map(i => ({ ts: t0 + i * 1800000, chargePowerKw: 11, batteryLevelPct: 50 + i * 5 }));
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacity: 100,
        efficiency: 88,
        lat: 0,
        lon: 0,
        pluggedIn: true,
    });
    // Invoice total only: 25.90 EUR for the session.
    states.editCost = 25.9;
    states.editTariff = 'Electra';
    await adapter.applySessionEdits('vehicles.v1', 'V1', E);
    const after = JSON.parse(writes['vehicles.v1.energy.sessionsList']);
    assert.equal(after[0].cost, 25.9);
    assert.equal(after[0].tariff, 'Electra');
    assert.ok(Math.abs(after[0].pricePerKwh - 25.9 / after[0].kwh) < 0.001, JSON.stringify(after[0]));
    assert.equal(writes['vehicles.v1.energy.editSessionCost'], 0);
    assert.equal(writes['vehicles.v1.energy.sessionCost'], 25.9);
});

test('history heal rebuilds tariff shares and fills empty session states', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-heal-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    const history = await adapter.ensureEnergyHistory();
    E.addDayEntry(history.days, '2030-01-15', { kwh: 90.427, cost: 27.13, lossKwh: 22.427 });
    history.sessions = [
        {
            vin: 'V1',
            startTime: '2030-01-15T16:30:00.000Z',
            endTime: '2030-01-15T16:35:00.000Z',
            kwh: 25.654,
            cost: 7.696,
            tariff: 'default',
            pricePerKwh: 0.3,
            lossKwh: 14.654,
        },
        {
            vin: 'V1',
            startTime: '2030-01-15T16:35:00.000Z',
            endTime: '2030-01-15T16:40:00.000Z',
            kwh: 64.773,
            cost: 19.434,
            tariff: 'default',
            pricePerKwh: 0.3,
            lossKwh: 7.773,
        },
    ];
    await adapter.persistEnergyHistory();
    // Legacy states: empty session detail, no tariff shares.
    await adapter.setObjectNotExistsAsync('vehicles.v1.energy.lastSession', { type: 'state', common: {}, native: {} });
    await adapter.setStateChangedAsync('vehicles.v1.energy.lastSession', '{}', true);
    await adapter.healHistoryConsistency('vehicles.v1', E);
    const after = JSON.parse((await adapter.getStateAsync('vehicles.v1.energy.lastSession')).val);
    assert.equal(after.kwh, 64.773);
    assert.equal(
        await adapter.getStateAsync('vehicles.v1.energy.lastSession').then(s => JSON.parse(s.val).cost),
        19.434,
    );
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.sessionKwh')).val, 64.773);
    const reloaded = await adapter.ensureEnergyHistory();
    assert.deepEqual(reloaded.days['2030-01-15'].tariffs, { default: { kwh: 90.427, cost: 27.13 } });
    // Second run is a no-op (already consistent).
    await adapter.setStateChangedAsync('vehicles.v1.energy.sessionKwh', 1, true);
    await adapter.healHistoryConsistency('vehicles.v1', E);
    assert.equal((await adapter.getStateAsync('vehicles.v1.energy.sessionKwh')).val, 1);
});

test('html table states follow list states', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-html-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {};
    adapter.setObjectNotExistsAsync = async () => {};
    const writes = {};
    adapter.setStateChangedAsync = async (id, val) => {
        writes[id] = val;
    };
    adapter.getStateAsync = async () => null;
    const t0 = Date.now() - 3600000;
    const samples = [0, 1].map(i => ({ ts: t0 + i * 1800000, chargePowerKw: 11, batteryLevelPct: 50 + i * 5 }));
    await adapter.settleChargeSession('vehicles.v1', 'V1', samples, {
        energy: E,
        tariffs: [],
        defaultPrice: 0.3,
        capacityKwh: 100,
        efficiencyPct: 88,
        lat: 0,
        lon: 0,
    });
    assert.ok(writes['vehicles.v1.energy.sessionsHtml'].includes('<table>'));
    assert.ok(writes['vehicles.v1.energy.sessionsHtml'].includes(String(writes['vehicles.v1.energy.sessionKwh'])));
});

test('logbook lists are newest-first, legacy order migrates on restore', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-order-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (odo, speed, level) => ({
        vin: 'VORD',
        name: 'Car',
        odometerKm: odo,
        currentSpeed: speed,
        batteryLevel: level,
        engineStatus: 'engine-off',
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackOwnTrips([car(100, 0, 80)]);
    await adapter.trackOwnTrips([car(102, 30, 80)]);
    await adapter.trackOwnTrips([car(104, 30, 79)]);
    await adapter.trackOwnTrips([car(104, 0, 79)]);
    await adapter.trackOwnTrips([car(104, 0, 79)]);
    await adapter.trackOwnTrips([car(104, 0, 79)]);
    await adapter.trackOwnTrips([car(104, 0, 79)]);
    await new Promise(resolve => setTimeout(resolve, 2));
    await adapter.trackOwnTrips([car(110, 30, 78)]);
    await adapter.trackOwnTrips([car(116, 30, 77)]);
    await adapter.trackOwnTrips([car(116, 0, 77)]);
    await adapter.trackOwnTrips([car(116, 0, 77)]);
    await adapter.trackOwnTrips([car(116, 0, 77)]);
    const list = JSON.parse(adapter._states.get('vehicles.vord.trips.ownList').val);
    assert.equal(list.length, 2);
    assert.ok(new Date(list[0].startTime) > new Date(list[1].startTime), 'newest first');
    assert.equal(list[0].distanceKm, 6);
    assert.equal(list[1].distanceKm, 2);
    // Fresh instance restores the same order.
    const second = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    second.getAdapterDataBaseDir = () => tmp;
    second.config = { batteryCapacityKwh: 100 };
    await second.trackOwnTrips([car(116, 0, 77)]);
    const restored = JSON.parse(second._states.get('vehicles.vord.trips.ownList').val);
    assert.equal(restored.length, 2);
    assert.ok(new Date(restored[0].startTime) > new Date(restored[1].startTime), 'order survives restart');
});

test('carFridge payload normalizes cool/heat/off', () => {
    const result = spawnSync(
        PYTHON,
        [
            '-c',
            `
import importlib.util
import json
import pathlib
spec = importlib.util.spec_from_file_location('bridge', pathlib.Path('lib/bridge.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
cool = module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {}, {}, '', {
    'activeStatus': '1',
    'currentTemperature': '3',
    'fridgeModel': {'model': '1', 'setting': [{'model': '1', 'temp': '4', 'operation': '1'}]},
})
heat = module.normalize_vehicle({'vin': 'V1'}, {}, {}, {}, {}, {}, {}, {}, {}, '', {
    'activeStatus': '1',
    'currentTemperature': '48',
    'fridgeModel': {'model': '0', 'setting': [{'model': '0', 'temp': '50', 'operation': '1'}]},
})
empty = module.normalize_vehicle({'vin': 'V1'})
print(json.dumps({'cool': cool, 'heat': heat, 'empty': empty}))
`,
        ],
        { cwd: path.join(__dirname, '..') },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    const out = JSON.parse(result.stdout.toString());
    assert.equal(out.cool.fridgeActive, true);
    assert.equal(out.cool.fridgeMode, 'cool');
    assert.equal(out.cool.fridgeTemp, 4);
    assert.equal(out.cool.fridgeCurrentTemp, 3);
    assert.ok(out.cool.carFridgeStatus.fridgeModel);
    assert.equal(out.heat.fridgeMode, 'heat');
    assert.equal(out.heat.fridgeTemp, 50);
    assert.equal(out.empty.fridgeActive, null);
    assert.equal(out.empty.fridgeMode, null);
});

test('fridge commands use carFridge ZAE shape', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { username: 'u', password: 'p', countryCode: 'DE' };
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN1', true);
    await adapter.setStateChangedAsync('vehicles.my_car.control.fridgeTemp', 4, true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.handleControlWrite('zeekr.0.vehicles.my_car.control.fridgeOn', true);
    assert.equal(bridged.payload.serviceId, 'ZAE');
    const params = bridged.payload.setting.serviceParameters;
    assert.ok(
        params.some(p => p.key === 'zae.model' && p.value === '1'),
        JSON.stringify(params),
    );
    assert.ok(
        params.some(p => p.key === 'temp' && p.value === '4'),
        JSON.stringify(params),
    );
    assert.ok(!params.some(p => p.key === 'operation'), JSON.stringify(params));
    await adapter.setStateChangedAsync('vehicles.my_car.control.fridgeMode', 'heat', true);
    await adapter.setStateChangedAsync('vehicles.my_car.control.fridgeTemp', 50, true);
    await adapter.handleControlWrite('zeekr.0.vehicles.my_car.control.fridgeHeat', true);
    const heatParams = bridged.payload.setting.serviceParameters;
    assert.ok(
        heatParams.some(p => p.key === 'zae.model' && p.value === '0'),
        JSON.stringify(heatParams),
    );
    await adapter.handleControlWrite('zeekr.0.vehicles.my_car.control.fridgeOff', true);
    assert.equal(bridged.payload.command, 'stop');
    assert.ok(!bridged.payload.setting.serviceParameters.some(p => p.key === 'temp'), 'stop has no temp');
});

test('seat ventilation uses RCE_2 service, not ZAF heating', async () => {
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = { username: 'u', password: 'p', countryCode: 'DE' };
    await adapter.setStateAsync('vehicles.my_car.vin', 'VIN1', true);
    let bridged = null;
    adapter.runBridge = async (action, payload) => {
        bridged = { action, payload };
        return { ok: true };
    };
    await adapter.handleControlWrite('zeekr.0.vehicles.my_car.control.seatVentOn', true);
    assert.equal(bridged.payload.serviceId, 'RCE_2');
    const params = bridged.payload.setting.serviceParameters;
    assert.ok(
        params.some(p => p.key === 'rce.ventilation.front-left' && p.value === '3'),
        JSON.stringify(params),
    );
    assert.ok(!params.some(p => /^SH\./.test(p.key)), 'no heating keys in ventilation command');
    await adapter.handleControlWrite('zeekr.0.vehicles.my_car.control.seatVentOff', true);
    assert.equal(bridged.payload.command, 'stop');
    assert.equal(bridged.payload.serviceId, 'RCE_2');
});

test('robust charge detection via SoC rise without isCharging flag', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-robust-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, tariffsJson: '', defaultPricePerKwh: 0.3 };

    // Simuliere 3 Polls mit steigendem SoC, keine Bewegung, eingesteckt
    const car = (level, isCharging = false) => ({
        vin: 'VROBUST',
        name: 'Car',
        batteryLevel: level,
        isCharging: isCharging,
        pluggedIn: true,
        currentSpeed: 0,
        engineStatus: 'off',
        latitude: 51.3,
        longitude: 12.38,
        chargePower: isCharging ? 11 : 0,
    });

    await adapter.trackEnergy([car(50, false)]);
    await adapter.trackEnergy([car(50.5, false)]); // +0.5%
    await adapter.trackEnergy([car(51, false)]); // +1.0% total -> Session sollte starten
    await adapter.trackEnergy([car(51, false)]); // idle
    await adapter.trackEnergy([car(51, false)]); // idle -> Session settle

    const sessions = JSON.parse(adapter._states.get('vehicles.vrobust.energy.sessionsList').val);
    console.log('Sessions found:', sessions.length);
    assert.ok(sessions.length >= 1, 'Session should be detected via SoC rise');
    if (sessions.length > 0) {
        assert.ok(sessions[0].kwh > 0, 'Session should have kWh');
        console.log('Session kWh:', sessions[0].kwh);
    }
});

test('session settles immediately when unplugged right after charging', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-unplug-settle-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = (level, charging, plugged) => ({
        vin: 'VUNPLUG2',
        name: 'Car',
        batteryLevel: level,
        isCharging: charging,
        pluggedIn: plugged,
        chargePower: charging ? 11 : 0,
        currentSpeed: 0,
        engineStatus: 'off',
        odometerKm: 1000,
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackEnergy([car(50, true, true)]);
    await adapter.trackEnergy([car(52, true, true)]);
    // Car unplugged before the two idle grace polls (normal at public chargers).
    await adapter.trackEnergy([car(52, false, false)]);
    const sessions = JSON.parse(adapter._states.get('vehicles.vunplug2.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.ok(sessions[0].kwh > 0, JSON.stringify(sessions[0]));
});

test('missed short DC charge reconstructs from a large SoC jump while unplugged', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-jump-unplug-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = level => ({
        vin: 'VJUMP2',
        name: 'Car',
        batteryLevel: level,
        isCharging: false,
        pluggedIn: false,
        chargePower: 0,
        currentSpeed: 0,
        engineStatus: 'off',
        odometerKm: 500,
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackEnergy([car(40)]);
    await adapter.trackEnergy([car(65)]);
    const sessions = JSON.parse(adapter._states.get('vehicles.vjump2.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    // 25 % of 100 kWh through 88 % efficiency.
    assert.ok(sessions[0].kwh > 28 && sessions[0].kwh < 29, String(sessions[0].kwh));
});

test('small SoC drift while parked unplugged is not a phantom charge', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-drift-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100 };
    const car = level => ({
        vin: 'VDRIFT',
        name: 'Car',
        batteryLevel: level,
        isCharging: false,
        pluggedIn: false,
        chargePower: 0,
        currentSpeed: 0,
        engineStatus: 'off',
        odometerKm: 700,
        latitude: 51.3,
        longitude: 12.38,
    });
    for (const level of [50, 51, 52]) {
        await adapter.trackEnergy([car(level)]);
    }
    const sessions = JSON.parse(adapter._states.get('vehicles.vdrift.energy.sessionsList').val);
    assert.equal(sessions.length, 0, JSON.stringify(sessions));
});

test('positive chargePower starts a session even when isCharging and pluggedIn are false', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-power-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    assert.equal(ZeekrAdapter.isVehicleChargingByPower({ chargePower: 11 }), true);
    assert.equal(ZeekrAdapter.isVehicleChargingByPower({ chargePower: 0.05 }), false);
    assert.equal(ZeekrAdapter.isVehicleChargingByPower({ chargePower: null }), false);
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, defaultPricePerKwh: 0.34 };
    const car = (level, power) => ({
        vin: 'VPOWER',
        name: 'Car',
        batteryLevel: level,
        isCharging: false,
        pluggedIn: false,
        chargePower: power,
        currentSpeed: 0,
        engineStatus: 'off',
        odometerKm: 500,
        latitude: 51.3,
        longitude: 12.38,
    });
    await adapter.trackEnergy([car(20, 120)]);
    await adapter.trackEnergy([car(22, 120)]);
    // Power drops to 0 (still unplugged flag false) -> immediate settle.
    await adapter.trackEnergy([car(23, 0)]);
    const sessions = JSON.parse(adapter._states.get('vehicles.vpower.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.ok(sessions[0].kwh > 0, JSON.stringify(sessions[0]));
    assert.equal(sessions[0].tariff, 'default');
});

test('invoice import replaces overlapping estimated session and is idempotent', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-invoice-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const E = require('../lib/energy');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, chargingEfficiencyPct: 88 };
    const now = new Date();
    const localIso = (h, m) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0).toISOString();
    const auto = {
        vin: 'VIMP',
        startTime: localIso(10, 2),
        endTime: localIso(10, 23),
        kwh: 50.071,
        cost: 17.02,
        tariff: 'default',
        pricePerKwh: 0.34,
        lossKwh: 8.071,
        batteryKwh: 9.3,
    };
    const history = await adapter.ensureEnergyHistory();
    const dayKey = E.dayKeyLocal(new Date(auto.endTime));
    history.days[dayKey] = {
        kwh: 50.071,
        cost: 17.02,
        lossKwh: 8.071,
        tripKm: 123,
        tripCount: 2,
        tripUsedKwh: 10,
        tripCost: 3.4,
        tariffs: { default: { kwh: 50.071, cost: 17.02 } },
    };
    history.sessions = [auto];
    await adapter.persistEnergyHistory();
    await adapter.setStateAsync('vehicles.vimp.energy.monthKwh', 50.071, true);
    await adapter.setStateAsync('vehicles.vimp.energy.monthCost', 17.02, true);
    await adapter.setStateAsync('vehicles.vimp.energy.monthLossKwh', 8.071, true);
    const payload = {
        invoice: ['UN20270101-007422', 'UN20270101-007774'],
        start: localIso(10, 0),
        end: localIso(10, 21),
        kwh: 44.61,
        cost: 15.17,
        pricePerKwh: 0.34,
        tariff: 'Electra',
    };
    await adapter.setStateAsync('vehicles.vimp.energy.importInvoice', JSON.stringify(payload), false);
    await adapter.applyInvoiceImport('vehicles.vimp', 'VIMP', E);
    assert.equal(adapter._states.get('vehicles.vimp.energy.importInvoice').val, '');
    assert.match(adapter._states.get('vehicles.vimp.energy.importInvoiceResult').val, /Invoice import ok/);
    let sessions = JSON.parse(adapter._states.get('vehicles.vimp.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.equal(sessions[0].kwh, 44.61);
    assert.equal(sessions[0].cost, 15.17);
    assert.equal(sessions[0].tariff, 'Electra');
    assert.equal(sessions[0].pricePerKwh, 0.34);
    assert.equal(sessions[0].measured, true);
    assert.equal(sessions[0].invoice, 'UN20270101-007422+UN20270101-007774');
    assert.equal(sessions[0].startTime, payload.start);
    assert.equal(sessions[0].endTime, payload.end);
    // Battery energy comes from the replaced estimate (kwh - loss), clamped to invoice kWh.
    assert.equal(sessions[0].batteryKwh, 42);
    assert.equal(sessions[0].lossKwh, 2.61);
    const day = (await adapter.ensureEnergyHistory()).days[dayKey];
    assert.equal(day.kwh, 44.61);
    assert.equal(day.cost, 15.17);
    assert.equal(day.lossKwh, 2.61);
    assert.equal(day.tripKm, 123);
    assert.deepEqual(day.tariffs, { Electra: { kwh: 44.61, cost: 15.17 } });
    assert.equal(adapter._states.get('vehicles.vimp.energy.monthKwh').val, 44.61);
    assert.equal(adapter._states.get('vehicles.vimp.energy.monthCost').val, 15.17);
    assert.equal(adapter._states.get('vehicles.vimp.energy.monthLossKwh').val, 2.61);
    assert.deepEqual(JSON.parse(adapter._states.get('vehicles.vimp.energy.monthByTariff').val), {
        Electra: { kwh: 44.61, cost: 15.17 },
    });
    assert.equal(adapter._states.get('vehicles.vimp.energy.sessionKwh').val, 44.61);
    assert.equal(adapter._states.get('vehicles.vimp.energy.calibrationRatio').val, 0.891);

    // Re-importing the same invoice replaces it instead of duplicating.
    await adapter.setStateAsync('vehicles.vimp.energy.importInvoice', JSON.stringify(payload), false);
    await adapter.applyInvoiceImport('vehicles.vimp', 'VIMP', E);
    sessions = JSON.parse(adapter._states.get('vehicles.vimp.energy.sessionsList').val);
    assert.equal(sessions.length, 1);
    assert.equal((await adapter.ensureEnergyHistory()).days[dayKey].kwh, 44.61);
    assert.equal(adapter._states.get('vehicles.vimp.energy.monthKwh').val, 44.61);

    // Updated total for the same invoice flows into day/month totals.
    await adapter.setStateAsync('vehicles.vimp.energy.importInvoice', JSON.stringify({ ...payload, cost: 16 }), false);
    await adapter.applyInvoiceImport('vehicles.vimp', 'VIMP', E);
    sessions = JSON.parse(adapter._states.get('vehicles.vimp.energy.sessionsList').val);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].cost, 16);
    assert.equal((await adapter.ensureEnergyHistory()).days[dayKey].cost, 16);
    assert.equal(adapter._states.get('vehicles.vimp.energy.monthCost').val, 16);

    // Invalid JSON is rejected, resets the input and leaves history untouched.
    await adapter.setStateAsync('vehicles.vimp.energy.importInvoice', '{bad', false);
    await adapter.applyInvoiceImport('vehicles.vimp', 'VIMP', E);
    assert.match(adapter._states.get('vehicles.vimp.energy.importInvoiceResult').val, /Invoice import failed/);
    assert.equal(adapter._states.get('vehicles.vimp.energy.importInvoice').val, '');
    assert.equal(JSON.parse(adapter._states.get('vehicles.vimp.energy.sessionsList').val).length, 1);
});

test('IMAP invoice check auto-imports confident mail and moves message', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-imap-auto-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        invoiceImapEnabled: true,
        invoiceImapHost: 'imap.example.test',
        invoiceImapPort: 993,
        invoiceImapSecure: true,
        invoiceImapUser: 'u',
        invoiceImapPassword: 'p',
        invoiceImapFolder: 'Rechnungen',
        invoiceImapProcessedFolder: 'Processed',
        invoiceImapErrorFolder: 'Error',
        invoiceImapIntervalMin: 15,
        invoiceTimezone: 'Europe/Berlin',
    };
    const calls = [];
    adapter.runBridge = async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'invoice_fetch') {
            return {
                ok: true,
                messages: [
                    {
                        uid: '11',
                        from: 'Electra <help@go-electra.com>',
                        subject: 'Ihre Rechnung',
                        date: '2027-01-01T12:30:00Z',
                        invoices: [
                            {
                                invoice: 'UN-AUTO-1',
                                provider: 'Electra',
                                kwh: 44.61,
                                cost: 15.17,
                                pricePerKwh: 0.34,
                                currency: 'EUR',
                                start: '2027-01-01T11:06:00Z',
                                end: '2027-01-01T11:27:01Z',
                                date: '2027-01-01',
                                precision: 'range',
                                confidence: 0.97,
                                warnings: [],
                                source: 'pdf',
                                filename: 'UN-AUTO-1.pdf',
                            },
                        ],
                        errors: [],
                    },
                ],
            };
        }
        if (action === 'invoice_mark') {
            return { ok: true };
        }
        return { ok: false, error: `unexpected action ${action}` };
    };
    await adapter.maybePollInvoices([{ vin: 'VMAIL', name: 'Car' }]);
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0].action, 'invoice_fetch');
    assert.equal(calls[0].payload.invoiceImap.host, 'imap.example.test');
    assert.equal(calls[0].payload.invoiceImap.password, 'p');
    assert.equal(calls[1].action, 'invoice_mark');
    assert.deepEqual(calls[1].payload.processed, ['11']);
    assert.deepEqual(calls[1].payload.error, []);
    const sessions = JSON.parse(adapter._states.get('vehicles.vmail.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.equal(sessions[0].invoice, 'UN-AUTO-1');
    assert.equal(sessions[0].measured, true);
    assert.equal(sessions[0].kwh, 44.61);
    assert.equal(sessions[0].cost, 15.17);
    assert.equal(sessions[0].tariff, 'Electra');
    assert.match(adapter._states.get('vehicles.vmail.energy.importInvoiceResult').val, /Mail invoice imported/);
    // Interval throttle: a second immediate call does not hit IMAP again.
    await adapter.maybePollInvoices([{ vin: 'VMAIL', name: 'Car' }]);
    assert.equal(calls.length, 2);
});

test('IMAP invoice check queues uncertain mail for review and applies pending action', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-imap-pending-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        invoiceImapEnabled: true,
        invoiceImapHost: 'imap.example.test',
        invoiceImapUser: 'u',
        invoiceImapPassword: 'p',
        invoiceImapFolder: 'Rechnungen',
        invoiceImapProcessedFolder: 'Processed',
        invoiceImapErrorFolder: 'Error',
        invoiceImapIntervalMin: 15,
        invoiceTimeout: undefined,
    };
    const calls = [];
    adapter.runBridge = async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'invoice_fetch') {
            return {
                ok: true,
                messages: [
                    {
                        uid: '20',
                        from: 'Some Provider <billing@some-provider.test>',
                        subject: 'Invoice UN-PENDING-1',
                        date: '2027-01-03T12:00:00Z',
                        invoices: [
                            {
                                invoice: 'UN-PENDING-1',
                                provider: 'Some Provider',
                                kwh: 20,
                                cost: 10,
                                pricePerKwh: 0.5,
                                currency: 'EUR',
                                start: '2027-01-03T11:00:00Z',
                                end: '2027-01-03T11:00:00Z',
                                date: '2027-01-03',
                                precision: 'date',
                                confidence: 0.8,
                                warnings: ['only date found; noon placeholder used'],
                                source: 'pdf',
                                filename: 'invoice.pdf',
                            },
                        ],
                        errors: [],
                    },
                    {
                        uid: '21',
                        from: 'Spam <x@example.test>',
                        subject: 'No invoice',
                        date: '',
                        invoices: [],
                        errors: ['no usable invoice data in email body'],
                    },
                ],
            };
        }
        if (action === 'invoice_mark') {
            return { ok: true };
        }
        return { ok: false, error: `unexpected action ${action}` };
    };
    await adapter.maybePollInvoices([{ vin: 'VPEND', name: 'Car' }]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].payload.processed, ['20']);
    assert.deepEqual(calls[1].payload.error, ['21']);
    const pending = JSON.parse(adapter._states.get('vehicles.vpend.energy.invoicePending').val);
    assert.equal(pending.length, 1, JSON.stringify(pending));
    assert.equal(pending[0].id, 'UN-PENDING-1');
    assert.equal(pending[0].kwh, 20);
    assert.equal(pending[0].cost, 10);
    assert.equal((await adapter.ensureEnergyHistory()).sessions.length, 0);
    // Approve the queued invoice via the review action state.
    await adapter.setStateAsync(
        'vehicles.vpend.energy.invoicePendingAction',
        JSON.stringify({ id: 'UN-PENDING-1', action: 'approve' }),
        false,
    );
    await adapter.applyInvoicePendingAction('vehicles.vpend', 'VPEND', E);
    assert.equal(adapter._states.get('vehicles.vpend.energy.invoicePendingAction').val, '');
    const sessions = JSON.parse(adapter._states.get('vehicles.vpend.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.equal(sessions[0].invoice, 'UN-PENDING-1');
    assert.equal(sessions[0].kwh, 20);
    assert.equal(sessions[0].cost, 10);
    assert.equal(sessions[0].tariff, 'Some Provider');
    assert.equal(sessions[0].measured, true);
    assert.deepEqual(JSON.parse(adapter._states.get('vehicles.vpend.energy.invoicePending').val), []);
    assert.match(adapter._states.get('vehicles.vpend.energy.importInvoiceResult').val, /Invoice review/);
});

test('invoice PDF upload stores chunks, rejects non-PDF and imports parsed invoice', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeekr-invoice-upload-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        invoiceTimezone: 'Europe/Berlin',
        invoiceOcrEnabled: true,
    };
    adapter._lastVehicles = [{ vin: 'VUPLOAD', name: 'Car' }];
    const raw = Buffer.from('%PDF-1.4\n% synthetic test pdf\n%%EOF\n');
    const split = Math.floor(raw.length / 2);
    const first = await adapter.storeInvoiceUploadChunk({
        uploadId: 'up1',
        filename: 'scan.pdf',
        chunkIndex: 0,
        chunkTotal: 2,
        data: raw.subarray(0, split).toString('base64'),
    });
    assert.equal(first.ok, true);
    assert.equal(first.complete, false);
    const second = await adapter.storeInvoiceUploadChunk({
        uploadId: 'up1',
        filename: 'scan.pdf',
        chunkIndex: 1,
        chunkTotal: 2,
        data: raw.subarray(split).toString('base64'),
    });
    assert.equal(second.ok, true);
    assert.equal(second.complete, true);
    assert.match(second.fileId, /\.pdf$/);
    const stored = path.join(tmp, 'invoices', second.fileId);
    assert.equal(fs.existsSync(stored), true);
    const calls = [];
    adapter.runBridge = async (action, payload, options) => {
        calls.push({ action, payload, options });
        if (action === 'invoice_parse') {
            return {
                ok: true,
                invoices: [
                    {
                        invoice: 'UN-UPLOAD-1',
                        provider: 'TestProvider',
                        kwh: 25,
                        cost: 8.5,
                        pricePerKwh: 0.34,
                        currency: 'EUR',
                        start: '2027-01-02T10:00:00Z',
                        end: '2027-01-02T10:30:00Z',
                        date: '2027-01-02',
                        precision: 'range',
                        confidence: 0.9,
                        warnings: [],
                        source: 'pdf-ocr',
                        ocr: true,
                        profile: 'generic',
                    },
                ],
            };
        }
        return { ok: false, error: 'unexpected' };
    };
    const parsed = await adapter.parseUploadedInvoice({ fileId: second.fileId, filename: 'scan.pdf' });
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.ocr, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'invoice_parse');
    assert.equal(calls[0].payload.pdfPath, stored);
    assert.equal(calls[0].payload.ocr, true);
    assert.equal(calls[0].payload.timezone, 'Europe/Berlin');
    const sessions = JSON.parse(adapter._states.get('vehicles.vupload.energy.sessionsList').val);
    assert.equal(sessions.length, 1, JSON.stringify(sessions));
    assert.equal(sessions[0].invoice, 'UN-UPLOAD-1');
    assert.equal(sessions[0].measured, true);
    assert.equal(sessions[0].kwh, 25);
    assert.equal(sessions[0].cost, 8.5);
    // Non-PDF payloads are rejected and cleaned up.
    await assert.rejects(
        () =>
            adapter.storeInvoiceUploadChunk({
                uploadId: 'bad1',
                filename: 'bad.pdf',
                chunkIndex: 0,
                chunkTotal: 1,
                data: Buffer.from('not a pdf').toString('base64'),
            }),
        /not a valid PDF/,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'invoices', 'bad1.part')), false);
});

test('invoice upload chunk rejects path tricks and oversized upload state', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeekr-invoice-upload-guard-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    await assert.rejects(() => adapter.parseUploadedInvoice({ fileId: '../secret.pdf' }), /Invalid invoice file id/);
    await assert.rejects(
        () =>
            adapter.storeInvoiceUploadChunk({
                uploadId: '',
                filename: 'x.pdf',
                chunkIndex: 0,
                chunkTotal: 1,
                data: 'JVBERi0=',
            }),
        /Missing uploadId/,
    );
    const saved = await adapter.storeInvoiceUploadChunk({
        uploadId: '../../evil',
        filename: '../../weird name.pdf',
        chunkIndex: 0,
        chunkTotal: 1,
        data: Buffer.from('%PDF-1.4 test').toString('base64'),
    });
    assert.equal(saved.complete, true);
    assert.equal(saved.fileId.includes('..'), false);
    assert.equal(fs.existsSync(path.join(tmp, 'invoices', saved.fileId)), true);
});

test('invoice review overview lists pending entries and resolves approve/reject', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'zeekr-review-'));
    const E = require('../lib/energy');
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = { batteryCapacityKwh: 100, chargingEfficiencyPct: 88 };
    adapter._lastVehicles = [
        { vin: 'VREV1', name: 'One' },
        { vin: 'VREV2', name: 'Two' },
    ];
    const pending = [
        {
            id: 'UN-REV-1',
            invoice: 'UN-REV-1',
            provider: 'Electra',
            kwh: 20,
            cost: 6.8,
            start: '2027-01-04T10:00:00Z',
            end: '2027-01-04T10:20:00Z',
            warnings: ['test'],
            confidence: 0.8,
        },
        {
            id: 'UN-REV-2',
            invoice: 'UN-REV-2',
            provider: 'Other',
            kwh: 10,
            cost: 4,
            start: '2027-01-04T12:00:00Z',
            end: '2027-01-04T12:10:00Z',
        },
    ];
    await adapter.setStateAsync('vehicles.vrev1.energy.invoicePending', JSON.stringify(pending), true);
    const overview = await adapter.getInvoiceOverview('VREV1');
    assert.equal(overview.ok, true);
    assert.equal(overview.idBase, 'vehicles.vrev1');
    assert.equal(overview.pending.length, 2);
    assert.equal(overview.vehicles.length, 2);
    const rejected = await adapter.resolvePendingActions('vehicles.vrev1', 'VREV1', E, [
        { id: 'UN-REV-2', action: 'reject' },
    ]);
    assert.match(rejected.message, /rejected/);
    const approved = await adapter.resolvePendingActions('vehicles.vrev1', 'VREV1', E, [
        { id: 'UN-REV-1', action: 'approve', cost: 6.9, tariff: 'Electra' },
    ]);
    assert.match(approved.message, /imported/);
    const after = await adapter.getInvoiceOverview('VREV1');
    assert.equal(after.pending.length, 0);
    const sessions = JSON.parse(adapter._states.get('vehicles.vrev1.energy.sessionsList').val);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].invoice, 'UN-REV-1');
    assert.equal(sessions[0].cost, 6.9);
    assert.equal(sessions[0].tariff, 'Electra');
});

test('IMAP check tracks UIDVALIDITY/lastUid and routes providers to mapped vehicles', async () => {
    const os = require('node:os');
    const fs = require('node:fs');
    const path = require('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeekr-uid-'));
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.getAdapterDataBaseDir = () => tmp;
    adapter.config = {
        batteryCapacityKwh: 100,
        chargingEfficiencyPct: 88,
        invoiceImapEnabled: true,
        invoiceImapHost: 'imap.example.test',
        invoiceImapUser: 'u',
        invoiceImapPassword: 'p',
        invoiceImapFolder: 'Rechnungen',
        invoiceImapProcessedFolder: 'Processed',
        invoiceImapErrorFolder: 'Error',
        invoiceProviderVehicles: JSON.stringify({ Electra: 'VROUTE2' }),
    };
    const carA = { vin: 'VROUTE1', name: 'Car A' };
    const carB = { vin: 'VROUTE2', name: 'Car B' };
    adapter._lastVehicles = [carA, carB];
    const calls = [];
    let fetchPayload;
    adapter.runBridge = async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'invoice_fetch') {
            fetchPayload = payload;
            if (calls.filter(c => c.action === 'invoice_fetch').length === 1) {
                return { ok: true, uidValidity: '77', lastUid: 5, folder: 'Rechnungen', messages: [] };
            }
            return {
                ok: true,
                uidValidity: '77',
                lastUid: 6,
                folder: 'Rechnungen',
                messages: [
                    {
                        uid: '6',
                        from: 'Electra <help@go-electra.com>',
                        subject: 'Rechnung',
                        invoices: [
                            {
                                invoice: 'UN-ROUTE-1',
                                provider: 'Electra',
                                kwh: 15,
                                cost: 5.1,
                                pricePerKwh: 0.34,
                                start: '2027-01-05T08:00:00Z',
                                end: '2027-01-05T08:15:00Z',
                                confidence: 0.98,
                                warnings: [],
                                precision: 'range',
                                source: 'pdf',
                            },
                        ],
                        errors: [],
                    },
                ],
            };
        }
        if (action === 'invoice_mark') {
            return { ok: true };
        }
        return { ok: false, error: `unexpected ${action}` };
    };
    const imap = adapter.invoiceImapConfig();
    const first = await adapter.checkInvoices(carA, imap);
    assert.equal(first.ok, true);
    assert.equal(first.fetched, 0);
    const stateFile = path.join(tmp, 'invoice-imap-state.json');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved['vehicles.vroute1'].uidValidity, '77');
    assert.equal(saved['vehicles.vroute1'].lastUid, 5);
    const second = await adapter.checkInvoices(carA, imap);
    assert.equal(second.ok, true);
    assert.equal(second.imported, 1);
    assert.equal(fetchPayload.imapState.lastUid, 5);
    assert.equal(fetchPayload.imapState.uidValidity, '77');
    const routedSessions = JSON.parse(adapter._states.get('vehicles.vroute2.energy.sessionsList').val);
    assert.equal(routedSessions.length, 1);
    assert.equal(routedSessions[0].invoice, 'UN-ROUTE-1');
    assert.equal(adapter._states.get('vehicles.vroute1.energy.sessionsList'), undefined);
    const savedAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(savedAfter['vehicles.vroute1'].lastUid, 6);
});

test('IMAP config supports OAuth2 required fields', () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({ log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} } });
    adapter.config = {
        invoiceImapHost: 'outlook.office365.com',
        invoiceImapUser: 'user@example.test',
        invoiceImapAuth: 'oauth2',
        invoiceImapOAuthTokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        invoiceImapOAuthClientId: 'cid',
        invoiceImapOAuthClientSecret: 'secret',
        invoiceImapOAuthRefreshToken: '',
    };
    assert.equal(adapter.isInvoiceImapConfigured(adapter.invoiceImapConfig()), false);
    adapter.config.invoiceImapOAuthRefreshToken = 'refresh';
    assert.equal(adapter.isInvoiceImapConfigured(adapter.invoiceImapConfig()), true);
    adapter.config.invoiceImapAuth = 'password';
    adapter.config.invoiceImapPassword = '';
    assert.equal(adapter.isInvoiceImapConfigured(adapter.invoiceImapConfig()), false);
});

test('onReady preserves invoice IMAP settings and checks the Python environment', async () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({
        log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} },
        config: {
            username: 'user@example.test',
            password: 'secret',
            invoiceImapEnabled: true,
            invoiceImapHost: 'imap.example.test',
            invoiceImapFilter: 'electra',
            invoiceNotifyEnabled: false,
            chargePollingInterval: 45,
        },
    });
    let pythonChecked = false;
    adapter.ensurePythonEnvironment = async () => {
        pythonChecked = true;
    };
    adapter.ensureBaseObjects = async () => {};
    adapter.restoreMissingSecretsFromBackup = async () => {};
    adapter.maybeAutoExtractSecrets = async () => {};
    adapter.saveBackupFileQuiet = async () => 0;
    adapter.updateSecretsPresenceStates = async () => {};
    adapter.pollVehicles = async () => {};
    adapter.setupPollingTimer = () => {};
    await adapter.onReady();
    assert.equal(pythonChecked, true);
    assert.equal(adapter.config.invoiceImapHost, 'imap.example.test');
    assert.equal(adapter.config.invoiceImapFilter, 'electra');
    assert.equal(adapter.config.invoiceNotifyEnabled, false);
    assert.equal(adapter.chargePollingInterval, 45);
});

test('invoice notifications post to webhook once per pending invoice and throttle errors', () => {
    const { ZeekrAdapter } = require('../lib/adapter');
    const adapter = new ZeekrAdapter({
        log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} },
    });
    adapter.config = { alertWebhook: 'https://example.test/hook', invoiceNotifyEnabled: true };
    const calls = [];
    adapter.postAlertPayload = payload => calls.push(payload);
    adapter.notifyInvoiceEvent('pending', 'invoice queued', 'vehicles.v1:UN-1');
    adapter.notifyInvoiceEvent('pending', 'invoice queued', 'vehicles.v1:UN-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].event, 'pending');
    adapter.notifyInvoiceEvent('error', 'fetch failed');
    adapter.notifyInvoiceEvent('error', 'fetch failed again');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].health, 'error');
    adapter.config.invoiceNotifyEnabled = false;
    adapter.notifyInvoiceEvent('pending', 'disabled', 'vehicles.v1:UN-2');
    assert.equal(calls.length, 2);
});
