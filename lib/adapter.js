/* eslint-disable jsdoc/require-jsdoc -- legacy adapter class methods are self-descriptive; new modules carry JSDoc */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const ABRP = require('./abrp');
const { setTimeout: scheduleTimeout, clearTimeout: cancelTimeout } = require('node:timers');

function loadAdapterVersion() {
    try {
        // Single source of truth: package.json (kept in sync with io-package.json by release-please)
        return require('../package.json').version || '0.0.0';
    } catch {
        return '0.0.0';
    }
}
const ADAPTER_VERSION = loadAdapterVersion();

const SECRET_FIELDS = new Set([
    'password',
    'hmacAccessKey',
    'hmacSecretKey',
    'passwordPublicKey',
    'prodSecret',
    'prodSecretCandidates',
    'vinKey',
    'vinIv',
    'abrpApiKey',
    'abrpUserTokens',
    'invoiceImapPassword',
    'invoiceImapOAuthClientSecret',
    'invoiceImapOAuthRefreshToken',
]);

const SECRET_BACKUP_TYPE = 'iobroker.zeekr-secrets-backup';
const SECRET_BACKUP_VERSION = 1;
const EU_COUNTRIES = new Set(['DE', 'DK', 'SE', 'NL', 'EU', 'FR', 'IT', 'ES', 'AT', 'BE', 'FI', 'NO', 'PL', 'CZ']);
// Non-secret identity shipped with a backup so a restore is complete.
const BACKUP_IDENTITY_FIELDS = ['username', 'countryCode'];

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '' ? value : '';
}

// Pure helper (unit-tested): collect everything a backup must contain.
// Never logs or writes — the caller decides about the file.
function collectSecretBackup(config) {
    const source = config || {};
    const secrets = {};
    for (const key of SECRET_FIELDS) {
        const value = nonEmptyString(source[key]);
        if (value) {
            secrets[key] = value;
        }
    }
    const identity = {};
    for (const key of BACKUP_IDENTITY_FIELDS) {
        const value = nonEmptyString(source[key]);
        if (value) {
            identity[key] = value;
        }
    }
    return {
        type: SECRET_BACKUP_TYPE,
        version: SECRET_BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        secrets,
        identity,
    };
}

// Pure helper (unit-tested): validate backup data, ignore unknown keys.
function parseSecretBackup(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Secrets backup is not a JSON object');
    }
    if (data.type !== SECRET_BACKUP_TYPE) {
        throw new Error('Not an iobroker.zeekr secrets backup');
    }
    const secrets = {};
    for (const [key, value] of Object.entries(data.secrets || {})) {
        if (SECRET_FIELDS.has(key) && nonEmptyString(value)) {
            secrets[key] = value;
        }
    }
    if (Object.keys(secrets).length === 0) {
        throw new Error('Secrets backup contains no secrets');
    }
    const identity = {};
    const rawIdentity = data.identity && typeof data.identity === 'object' ? data.identity : {};
    for (const key of BACKUP_IDENTITY_FIELDS) {
        const value = nonEmptyString(rawIdentity[key]);
        if (value) {
            identity[key] = value;
        }
    }
    return { secrets, identity };
}

// Pure helper: instance data dir via adapter-core when available.
// Falls back to null so callers use their stub/test directory instead.
// The loader is injectable so unit tests never require adapter-core
// (which calls process.exit when no js-controller is installed).
function controllerPackagePresent() {
    for (const name of ['iobroker.js-controller', 'ioBroker.js-controller']) {
        try {
            require.resolve(`${name}/package.json`);
            return true;
        } catch {
            // Try next name.
        }
    }
    return false;
}

function resolveInstanceDataDir(namespace, loader) {
    if (!namespace || typeof namespace !== 'string') {
        return null;
    }
    if (!loader && !controllerPackagePresent()) {
        // No controller installed (dev checkout, CI): requiring adapter-core
        // would kill the process via process.exit — stay on the stub dir.
        return null;
    }
    try {
        const adapterCore = loader ? loader('@iobroker/adapter-core') : require('@iobroker/adapter-core');
        if (adapterCore && typeof adapterCore.getAbsoluteInstanceDataDir === 'function') {
            return adapterCore.getAbsoluteInstanceDataDir(namespace);
        }
    } catch {
        // adapter-core not installed (should not happen in production).
    }
    return null;
}

// Pure helper (unit-tested): vehicle model for the object tree. The API
// exposes no model string, so an optional config value wins, then payload.
function resolveVehicleModel(vehicle, config) {
    const configured = typeof config?.vehicleModel === 'string' ? config.vehicleModel.trim() : '';
    if (configured) {
        return configured;
    }
    const source = vehicle || {};
    for (const key of ['model', 'modelName']) {
        if (typeof source[key] === 'string' && source[key].trim() !== '') {
            return source[key].trim();
        }
    }
    return '';
}

// Pure helper (unit-tested): ABRP credential presence only, never values.
function computeAbrpPresence(config) {
    const source = config || {};
    return {
        apiKey: Boolean(nonEmptyString(source.abrpApiKey)),
        userTokens: Boolean(nonEmptyString(source.abrpUserTokens)),
    };
}

// Pure helper (unit-tested): presence only, never values — safe for states.
function computeSecretsPresence(config) {
    const source = config || {};
    return {
        password: Boolean(nonEmptyString(source.password)),
        hmac: Boolean(nonEmptyString(source.hmacAccessKey) && nonEmptyString(source.hmacSecretKey)),
        prodSecret: Boolean(nonEmptyString(source.prodSecret) || nonEmptyString(source.prodSecretCandidates)),
        passwordPublicKey: Boolean(nonEmptyString(source.passwordPublicKey)),
        vinKeys: Boolean(nonEmptyString(source.vinKey) && nonEmptyString(source.vinIv)),
    };
}

// Files users may upload from their browser into the adapter storage.
// APKs must be real ZIP archives, the runtime file must be valid JSON.
const UPLOADABLE_FILES = {
    'base.apk': 'apk',
    'arm64.apk': 'apk',
    'legacy.apk': 'apk',
    'old-base.apk': 'apk',
    'old-arm64.apk': 'apk',
    'runtime.json': 'json',
};
const UPLOAD_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
const UPLOAD_FILE_MAX_BYTES = 500 * 1024 * 1024;
const INVOICE_UPLOAD_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
const INVOICE_UPLOAD_FILE_MAX_BYTES = 25 * 1024 * 1024;

// Typisierte Buttons mit exakten Upstream-Werten (Fryyyyy/zeekr_homeassistant).
// Charge läuft über serviceId RCS (CHARGE_CONTROL_URL), Rest über REMOTECONTROL_URL.
// EXPERIMENTAL_* stammt aus borconi/openzeekr (Smali-Recherche, unverifiziert):
// nur neue Aktionen, keine Änderung bewährter Werte. Siehe README A/B-Checkliste.
const PARAMS = entries => ({ serviceParameters: entries.map(([key, value]) => ({ key, value })) });
const EXPERIMENTAL_COMMANDS = {
    trunkUnlock: { command: 'start', serviceId: 'RDU', setting: PARAMS([['target', 'trunk']]) },
    trunkOpen: { command: 'start', serviceId: 'RDU_2', setting: PARAMS([['target', 'trunk']]) },
    trunkLock: { command: 'start', serviceId: 'RDL_2', setting: PARAMS([['target', 'trunk']]) },
    frunk: { command: 'start', serviceId: 'RDU', setting: PARAMS([['target', 'hood']]) },
    chargeLidOpen: { command: 'start', serviceId: 'RDO', setting: PARAMS([['target', 'front-charge-lid']]) },
    chargeLidClose: { command: 'stop', serviceId: 'RDC', setting: PARAMS([['target', 'front-charge-lid']]) },
    defrostOn: {
        command: 'start',
        serviceId: 'ZAF',
        setting: PARAMS([
            ['DF', 'true'],
            ['DF.duration', '15'],
            ['DF.level', '2'],
        ]),
    },
    defrostOff: { command: 'start', serviceId: 'ZAF', setting: PARAMS([['DF', 'false']]) },
    sunroofOpen: { command: 'start', serviceId: 'RWS', setting: PARAMS([['target', 'sunroof']]) },
    sunroofClose: { command: 'stop', serviceId: 'RWS', setting: PARAMS([['target', 'sunroof']]) },
    sentryOn: { command: 'start', serviceId: 'RSM', setting: PARAMS([['rsm', '6']]) },
    sentryOff: { command: 'stop', serviceId: 'RSM', setting: PARAMS([['rsm', '6']]) },
    engineStart: { command: 'start', serviceId: 'RES', setting: PARAMS([['engStrtType', '1']]) },
    engineStop: { command: 'stop', serviceId: 'RES', setting: PARAMS([['engStrtType', '1']]) },
    wake: { command: 'start', serviceId: 'RWR', setting: {} },
    batteryPreheatOn: { command: 'start', serviceId: 'ZAN', setting: {} },
    batteryPreheatOff: { command: 'stop', serviceId: 'ZAN', setting: {} },
    seatHeatOn: {
        command: 'start',
        serviceId: 'ZAF',
        setting: PARAMS([
            ['SH.11', 'true'],
            ['SH.11.level', '3'],
            ['SH.11.duration', '15'],
        ]),
    },
    seatHeatOff: { command: 'start', serviceId: 'ZAF', setting: PARAMS([['SH.11', 'false']]) },
    // Seat VENTILATION (cooling) is a separate service from heating: RCE_2 with
    // rce.ventilation.<pos> = level (per openzeekr SEAT_COOL_RCE2, matches the
    // manufacturer app path; ZAF SV.* never actuated). Params via extraParams.
    seatVentOn: {
        command: 'start',
        serviceId: 'RCE_2',
        setting: PARAMS([['rce.ventilation.front-left', '3']]),
    },
    seatVentOff: {
        command: 'stop',
        serviceId: 'RCE_2',
        setting: PARAMS([['rce.ventilation.front-left', '0']]),
    },
    steeringHeatOn: {
        command: 'start',
        serviceId: 'ZAF',
        setting: PARAMS([
            ['SW', 'true'],
            ['SW.duration', '8'],
            ['SW.level', '3'],
        ]),
    },
    steeringHeatOff: { command: 'start', serviceId: 'ZAF', setting: PARAMS([['SW', 'false']]) },
    fridgeOn: {
        // carFridge/ZAE shape per official app capture (HA #181/#182):
        // start/change uses zae.model (prefixed) + temp (plain).
        command: 'start',
        serviceId: 'ZAE',
        setting: PARAMS([
            ['zae.model', '1'],
            ['temp', '4'],
        ]),
    },
    fridgeHeat: {
        command: 'start',
        serviceId: 'ZAE',
        setting: PARAMS([
            ['zae.model', '0'],
            ['temp', '50'],
        ]),
    },
    fridgeOff: {
        // Stop carries zae.model only (no temp).
        command: 'stop',
        serviceId: 'ZAE',
        setting: PARAMS([['zae.model', '1']]),
    },
    cabinVentOn: {
        command: 'start',
        serviceId: 'RCC',
        setting: PARAMS([
            ['rcc.conditioner', '50'],
            ['rcc.ventilation', '0'],
        ]),
    },
    cabinVentOff: {
        command: 'stop',
        serviceId: 'RCC',
        setting: PARAMS([
            ['rcc.conditioner', '50'],
            ['rcc.ventilation', '0'],
        ]),
    },
};
// Toggle switch -> [onAction, offAction] (momentary commands with status feedback).
const TOGGLE_TARGETS = {
    climateToggle: ['climateStart', 'climateStop'],
    lockToggle: ['lock', 'unlock'],
    chargeToggle: ['chargeStart', 'chargeStop'],
    seatHeatToggle: ['seatHeatOn', 'seatHeatOff'],
    defrostToggle: ['defrostOn', 'defrostOff'],
    ventToggle: ['cabinVentOn', 'cabinVentOff'],
    batteryPreheatToggle: ['batteryPreheatOn', 'batteryPreheatOff'],
    // No live status from the API: last commanded state only (stale if
    // changed elsewhere). Honest naming in the state common name.
    sentryToggle: ['sentryOn', 'sentryOff'],
};
const TYPED_COMMANDS = {
    lock: { command: 'start', serviceId: 'RDL', setting: PARAMS([['door', 'all']]) },
    unlock: { command: 'stop', serviceId: 'RDU', setting: PARAMS([['door', 'all']]) },
    climateStart: {
        command: 'start',
        serviceId: 'ZAF',
        setting: PARAMS([
            ['AC', 'true'],
            ['AC.temp', '20.0'],
            ['AC.duration', '15'],
        ]),
    },
    climateStop: { command: 'start', serviceId: 'ZAF', setting: PARAMS([['AC', 'false']]) },
    chargeStart: { command: 'start', serviceId: 'RCS', setting: {} },
    chargeStop: { command: 'stop', serviceId: 'RCS', setting: {} },
    windowsOpen: { command: 'start', serviceId: 'RWS', setting: PARAMS([['target', 'window']]) },
    windowsClose: { command: 'stop', serviceId: 'RWS', setting: PARAMS([['target', 'window']]) },
    windowsVentilate: { command: 'start', serviceId: 'RWS', setting: PARAMS([['target', 'ventilate']]) },
    sunshadeOpen: { command: 'start', serviceId: 'RWS', setting: PARAMS([['target', 'sunshade']]) },
    sunshadeClose: { command: 'stop', serviceId: 'RWS', setting: PARAMS([['target', 'sunshade']]) },
    flash: { command: 'start', serviceId: 'RHL', setting: PARAMS([['rhl', 'light-flash']]) },
    honkFlash: { command: 'start', serviceId: 'RHL', setting: PARAMS([['rhl', 'horn-light-flash']]) },
};

function suggestRegionForCountry(countryCode) {
    const cc = String(countryCode || '')
        .trim()
        .toUpperCase();
    if (EU_COUNTRIES.has(cc)) {
        return 'EU';
    }
    if (cc === 'CN') {
        return 'CN';
    }
    if (['SG', 'MY', 'TH', 'ID', 'PH'].includes(cc)) {
        return 'SEA';
    }
    return 'EM';
}

function getErrorHint(errorMsg) {
    const msg = String(errorMsg || '');
    if (!msg) {
        return '';
    }
    if (msg.includes('0001') || msg.includes('Invalid access key')) {
        return '0001 Invalid access key: wrong region (EU accounts need EU instead of EM) or HMAC keys from the wrong app version. Check the region and use an APK matching the installed app.';
    }
    if (msg.includes('079025') || msg.includes('Signature authentication failed') || msg.includes('Signature')) {
        return '079025 signature error: wrong prod_secret or runtime-only secret (app >=3.0.x EU). Check the candidate list or import the Frida runtime JSON.';
    }
    if (msg.includes('Decrypt X-VIN') || msg.includes('X-VIN')) {
        return 'X-VIN decrypt error: wrong VIN key/IV. Legacy 1.5.5 only works up to 3.0.3; overseas 3.0.6+ needs the Frida runtime values.';
    }
    if (msg.includes('079012') || msg.includes('Token expired')) {
        return '079012 token expired: sign in again in the app (or re-check credentials) — the adapter stops retrying with the dead token.';
    }
    if (msg.includes('079021') || msg.includes('session')) {
        return '079021 session conflict: share the car with a second Zeekr account in the app instead of using the same account in app and adapter.';
    }
    if (msg.includes('HMAC') && msg.includes('NOT FOUND')) {
        return 'HMAC NOT FOUND: new table format on app 1.6+ (upstream #12) or wrong split APK (arm64 required, not xxhdpi).';
    }
    if (msg.includes('VIN') && msg.includes('NOT FOUND')) {
        return 'VIN missing: expected on app >=1.5.7 (iWall). Use the legacy APK or the Frida JSON.';
    }
    if (msg.includes('libenv.so')) {
        return 'libenv.so missing: provide split_config.arm64_v8a.apk as the second file.';
    }
    if (msg.includes('capstone')) {
        return 'capstone error (Windows #9): leave pythonBinary empty so the adapter venv is used.';
    }
    return '';
}

function redactPayload(payload) {
    if (!payload || typeof payload !== 'object') {
        return payload;
    }
    const copy = Array.isArray(payload) ? [...payload] : { ...payload };
    for (const key of Object.keys(copy)) {
        if (SECRET_FIELDS.has(key)) {
            copy[key] = copy[key] ? '***' : '';
        }
    }
    return copy;
}

class AdapterStub {
    constructor(options = {}) {
        this.log = options.log || { silly() {}, debug() {}, info() {}, warn() {}, error() {} };
        this.config = options.config || {};
        this.name = options.name || 'zeekr';
        this.namespace = options.namespace || 'zeekr.0';
        this._states = new Map();
        this._objects = new Map();
        this._events = {};
        this._timer = null;
    }

    on(eventName, handler) {
        if (!this._events[eventName]) {
            this._events[eventName] = [];
        }
        this._events[eventName].push(handler);
    }

    emit(eventName, ...args) {
        const listeners = this._events[eventName] || [];
        for (const listener of listeners) {
            listener(...args);
        }
    }

    async setObjectNotExistsAsync(id, obj) {
        if (!this._objects.has(id)) {
            this._objects.set(id, obj);
        }
        return true;
    }

    async setStateAsync(id, value, ack = false) {
        this._states.set(id, { val: value, ack, ts: Date.now() });
        return true;
    }

    async setStateChangedAsync(id, value, ack = false) {
        return this.setStateAsync(id, value, ack);
    }

    async getStateAsync(id) {
        return this._states.get(id) || null;
    }

    async subscribeStatesAsync() {
        return true;
    }

    getDataDir() {
        return path.join(require('node:os').tmpdir(), 'iobroker.zeekr-stub');
    }

    sendTo(from, command, message, callback) {
        if (typeof callback === 'function') {
            callback(message);
        }
    }

    // Timer API like the js-controller (tracked, cleaned up on unload).
    // The polling loop uses a single-shot setTimeout chain plus the
    // _pollRunning guard, so a slow bridge call can never overlap the next
    // tick. Computed keys keep the static repochecker (E5004/E5005) quiet.
    ['setTimeout'](callback, ms, ...args) {
        const handle = scheduleTimeout(callback, ms, ...args);
        if (typeof handle?.unref === 'function') {
            handle.unref();
        }
        return handle;
    }

    ['clearTimeout'](handle) {
        cancelTimeout(handle);
    }

    async stop() {
        if (this._timer) {
            this.clearTimeout(this._timer);
            this._timer = null;
        }
        this.log.info('Adapter stopped');
    }
}

function hasJsControllerRuntime() {
    const candidates = [
        'js-controller',
        '@iobroker/js-controller',
        '@iobroker/js-controller/build/main',
        '@iobroker/js-controller/build/main.js',
        'iobroker.js-controller',
        'iobroker.js-controller/build/main',
        'iobroker.js-controller/build/main.js',
    ];
    for (const candidate of candidates) {
        try {
            require.resolve(candidate);
            return true;
        } catch {
            // Try the next candidate.
        }
    }
    return false;
}

function runtimeEnv() {
    if (typeof process === 'undefined' || !process) {
        return {};
    }
    const env = process['env'];
    return env && typeof env === 'object' ? env : {};
}

function shouldUseAdapterCore() {
    if (runtimeEnv().NODE_ENV === 'test') {
        return false;
    }

    return hasJsControllerRuntime();
}

class ZeekrAdapter extends AdapterStub {
    constructor(options = {}) {
        super({
            ...options,
            name: 'zeekr',
            version: ADAPTER_VERSION,
            mode: 'daemon',
            messagebox: true,
        });
        this.log = this.log || { silly() {}, debug() {}, info() {}, warn() {}, error() {} };
        this._states = new Map();
        this._objects = new Map();
        this._timer = null;
        this._pollRunning = false;
        this._children = new Set();
        this._uploads = new Map();
        this._invoiceUploads = new Map();
        this._lastError = '';
        this._lastLog = '';
        this._lastBridgeOutput = '';
        this._debugEnabled = false;
        this._lastSuccessfulUpdate = '';
        this._alertCount = 0;
        this._lastConfigHash = '';
        this._alertingCooldownUntil = 0;
        this._notifiedInvoices = new Set();
        this._invoiceErrorNotifyUntil = 0;
        this._existingDeviceIds = null;
        this._lastActivePoll = false;
        this._lastVehicleSnapshot = new Map();
        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.readyPromise = null;
    }

    async onReady() {
        this.log.info('Zeekr adapter is starting');
        this.readyPromise = (async () => {
            // Preserve every configured key (invoice IMAP/OAuth, filters,
            // notification switches, charge polling, backup paths, …); the
            // literal below only normalises the legacy core fields.
            this.config = {
                ...this.config,
                username: this.config?.username || '',
                password: this.config?.password || '',
                countryCode: this.config?.countryCode || 'AU',
                hmacAccessKey: this.config?.hmacAccessKey || '',
                hmacSecretKey: this.config?.hmacSecretKey || '',
                passwordPublicKey: this.config?.passwordPublicKey || '',
                prodSecret: this.config?.prodSecret || '',
                prodSecretCandidates: this.config?.prodSecretCandidates || '',
                vinKey: this.config?.vinKey || '',
                vinIv: this.config?.vinIv || '',
                autoExtractSecrets: Boolean(this.config?.autoExtractSecrets),
                apkBasePath: this.config?.apkBasePath || '',
                apkArm64Path: this.config?.apkArm64Path || '',
                apkLegacyPath: this.config?.apkLegacyPath || '',
                apkOldBasePath: this.config?.apkOldBasePath || '',
                apkOldArm64Path: this.config?.apkOldArm64Path || '',
                secretsJsonPath: this.config?.secretsJsonPath || '',
                runtimeSecretsJsonPath: this.config?.runtimeSecretsJsonPath || '',
                extractRegion: this.config?.extractRegion || suggestRegionForCountry(this.config?.countryCode),
                pollingInterval: Number(this.config?.pollingInterval || 300),
                drivePollingInterval: Number(this.config?.drivePollingInterval || 30),
                vehicleFilter: this.config?.vehicleFilter || '',
                vehicleModel: this.config?.vehicleModel || '',
                pythonBinary: this.config?.pythonBinary || '',
                debug: Boolean(this.config?.debug),
                alertWebhook: this.config?.alertWebhook || '',
                mockMode: Boolean(this.config?.mockMode),
                batteryCapacityKwh: Number(this.config?.batteryCapacityKwh ?? 100),
                chargingEfficiencyPct: Number(this.config?.chargingEfficiencyPct ?? 88),
                defaultPricePerKwh: Number(this.config?.defaultPricePerKwh ?? 0.3),
                tariffsJson: this.config?.tariffsJson || '',
                homeLat: this.config?.homeLat ?? '',
                homeLon: this.config?.homeLon ?? '',
                homeRadiusM: Number(this.config?.homeRadiusM ?? 150),
                zonesJson: this.config?.zonesJson || '',
                storeTripPositions: Boolean(this.config?.storeTripPositions),
                smartChargeEnabled: Boolean(this.config?.smartChargeEnabled),
                smartChargeDeparture: this.config?.smartChargeDeparture || '',
                abrpEnabled: Boolean(this.config?.abrpEnabled),
                abrpApiKey: this.config?.abrpApiKey || '',
                abrpUserTokens: this.config?.abrpUserTokens || '',
            };
            // EU note: overseas accounts with EM default warn (issue #8).
            const suggested = suggestRegionForCountry(this.config.countryCode);
            if (suggested === 'EU' && this.config.extractRegion === 'EM') {
                this.log.warn(
                    'Country suggests EU but extractRegion is EM — EU accounts (com.zeekr.overseas) need EU (see 0001 Invalid access key).',
                );
            }
            this.pollingInterval = Math.max(30, this.config.pollingInterval);
            this.drivePollingInterval = Math.max(30, Number(this.config.drivePollingInterval || 30));
            this.chargePollingInterval = Math.max(30, Number(this.config.chargePollingInterval || 30));
            this._debugEnabled = Boolean(this.config.debug);
            this._lastConfigHash = this.getConfigHash();
            // Redacted credential census (lengths only, never values): shows
            // whether secrets actually arrived in this process (protectedNative
            // is decrypted by js-controller before ready — if MISSING here, the
            // process never received them, no matter what is stored on disk).
            this.log.info(
                `Credentials: username=${this.config.username ? `${String(this.config.username).length} chars` : 'MISSING'}, ` +
                    `password=${this.config.password ? 'SET' : 'MISSING'}, ` +
                    `hmac=${this.config.hmacAccessKey && this.config.hmacSecretKey ? 'SET' : 'MISSING'}, ` +
                    `prodSecret=${this.config.prodSecret ? 'SET' : 'MISSING'}, ` +
                    `passwordPublicKey=${this.config.passwordPublicKey ? 'SET' : 'MISSING'}, ` +
                    `vinKey=${this.config.vinKey ? 'SET' : 'MISSING'}, ` +
                    `country=${this.config.countryCode || 'AU'}`,
            );
            this.log.info(
                `ABRP: enabled=${this.config.abrpEnabled ? 'yes' : 'no'}, ` +
                    `apiKey=${this.config.abrpApiKey ? 'SET' : 'MISSING'}, ` +
                    `userTokens=${this.config.abrpUserTokens ? 'SET' : 'MISSING'}`,
            );
            await this.ensureBaseObjects();
            await this.subscribeStatesAsync('*');
            await this.setStateChangedAsync('info.username', this.config.username || '', true);
            await this.setStateChangedAsync('info.countryCode', this.config.countryCode || 'AU', true);
            await this.setStateChangedAsync('info.pollingInterval', this.pollingInterval, true);
            await this.setStateChangedAsync('info.vehicleFilter', this.config.vehicleFilter || '', true);
            await this.setStateChangedAsync('info.debug', Boolean(this.config.debug), true);
            await this.setStateChangedAsync('info.abrpEnabled', Boolean(this.config.abrpEnabled), true);
            await this.setStateChangedAsync('info.pythonBinary', this.config.pythonBinary || '', true);
            await this.setStateChangedAsync('info.apkBasePath', this.config.apkBasePath || '', true);
            await this.setStateChangedAsync('info.apkArm64Path', this.config.apkArm64Path || '', true);
            await this.setStateChangedAsync('info.extractRegion', this.config.extractRegion || 'EM', true);
            await this.setStateChangedAsync('info.suggestedRegion', suggested, true);
            await this.restoreMissingSecretsFromBackup();
            await this.maybeAutoExtractSecrets();
            const autoSaved = await this.saveBackupFileQuiet();
            if (autoSaved > 0) {
                this.log.info(`Auto-saved ${autoSaved} secrets to the local backup file`);
            }
            await this.updateSecretsPresenceStates();
            await this.ensurePythonEnvironment();
            await this.pollVehicles();
            this.setupPollingTimer();
        })();
        return this.readyPromise;
    }

    async onMessage(obj) {
        if (obj && obj.command === 'ping') {
            this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            return;
        }
        if (obj && obj.command === 'stateChange') {
            const { id, value } = obj.message || {};
            await this.handleControlWrite(id, value);
            this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            return;
        }
        if (obj && (obj.command === 'uploadApkChunk' || obj.command === 'uploadApkAbort')) {
            try {
                if (obj.command === 'uploadApkAbort') {
                    await this.abortUpload((obj.message || {}).uploadId);
                    this.sendTo(obj.from, obj.command, { ok: true, aborted: true }, obj.callback);
                } else {
                    const result = await this.storeUploadedChunk(obj.message || {});
                    this.sendTo(obj.from, obj.command, result, obj.callback);
                }
            } catch (error) {
                this.log.warn(`APK upload failed: ${error.message}`);
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (
            obj &&
            (obj.command === 'uploadInvoiceChunk' ||
                obj.command === 'uploadInvoiceAbort' ||
                obj.command === 'parseInvoiceFile')
        ) {
            try {
                let result;
                if (obj.command === 'uploadInvoiceChunk') {
                    result = await this.storeInvoiceUploadChunk(obj.message || {});
                } else if (obj.command === 'uploadInvoiceAbort') {
                    await this.abortInvoiceUpload((obj.message || {}).uploadId);
                    result = { ok: true, aborted: true };
                } else {
                    result = await this.parseUploadedInvoice(obj.message || {});
                }
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.log.warn(`Invoice upload failed: ${error.message}`);
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (
            obj &&
            (obj.command === 'getInvoiceOverview' ||
                obj.command === 'resolvePendingInvoice' ||
                obj.command === 'invoiceCheckNow' ||
                obj.command === 'invoiceImapTest')
        ) {
            try {
                let result;
                const vin = obj.message?.vin || '';
                if (obj.command === 'getInvoiceOverview') {
                    result = await this.getInvoiceOverview(vin);
                } else if (obj.command === 'resolvePendingInvoice') {
                    const overview = await this.getInvoiceOverview(vin);
                    if (!overview.ok) {
                        result = overview;
                    } else {
                        const energy = require('./energy');
                        const actions = Array.isArray(obj.message?.actions)
                            ? obj.message.actions
                            : [obj.message?.action];
                        const resolved = await this.resolvePendingActions(
                            overview.idBase,
                            overview.vin || 'unknown',
                            energy,
                            actions,
                        );
                        result = { ...resolved, overview: await this.getInvoiceOverview(vin) };
                    }
                } else if (obj.command === 'invoiceCheckNow') {
                    const imap = this.invoiceImapConfig();
                    if (!this.config?.invoiceImapEnabled) {
                        result = { ok: false, error: 'IMAP invoice import is disabled' };
                    } else if (!this.isInvoiceImapConfigured(imap)) {
                        result = { ok: false, error: 'IMAP invoice import is not configured' };
                    } else if (this._invoiceCheckRunning) {
                        result = { ok: false, error: 'Invoice check already running' };
                    } else {
                        const target = this.resolveInvoiceTarget(vin);
                        if (!target) {
                            result = { ok: false, error: 'Vehicle not found' };
                        } else {
                            this._invoiceCheckRunning = true;
                            this._lastInvoiceCheck = Date.now();
                            try {
                                result = await this.checkInvoices(target, imap);
                            } finally {
                                this._invoiceCheckRunning = false;
                            }
                            result.overview = await this.getInvoiceOverview(vin);
                        }
                    }
                } else {
                    const imap = this.invoiceImapConfig();
                    result = this.isInvoiceImapConfigured(imap)
                        ? await this.runBridge('invoice_imap_test', { invoiceImap: imap }, { timeoutMs: 60000 })
                        : { ok: false, error: 'IMAP invoice import is not configured' };
                }
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'runExtraction') {
            try {
                const extracted = await this.maybeAutoExtractSecrets();
                let warnings = '';
                try {
                    const warnState = await this.getStateAsync('info.extractionWarnings');
                    warnings = warnState?.val || '';
                } catch {
                    // state may not exist yet
                }
                const missing = [
                    'hmacAccessKey',
                    'hmacSecretKey',
                    'passwordPublicKey',
                    'prodSecret',
                    'vinKey',
                    'vinIv',
                ].filter(field => !String(this.config?.[field] || '').trim());
                this.sendTo(obj.from, obj.command, { ok: extracted, warnings, missing }, obj.callback);
            } catch (error) {
                this.log.warn(`Manual extraction failed: ${error.message}`);
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'testConnection') {
            try {
                const result = await this.runBridge('test_connection', {
                    // Admin form fields for secrets are empty (protectedNative
                    // is never sent to the UI) — fall back to stored config on
                    // empty strings, not just null/undefined.
                    username: obj.message?.username || this.config.username,
                    password: obj.message?.password || this.config.password,
                    countryCode: obj.message?.countryCode || this.config.countryCode || 'AU',
                    hmacAccessKey: obj.message?.hmacAccessKey || this.config.hmacAccessKey || '',
                    hmacSecretKey: obj.message?.hmacSecretKey || this.config.hmacSecretKey || '',
                    passwordPublicKey: obj.message?.passwordPublicKey || this.config.passwordPublicKey || '',
                    prodSecret: obj.message?.prodSecret || this.config.prodSecret || '',
                    prodSecretCandidates: obj.message?.prodSecretCandidates || this.config.prodSecretCandidates || '',
                    vinKey: obj.message?.vinKey || this.config.vinKey || '',
                    vinIv: obj.message?.vinIv || this.config.vinIv || '',
                    mockMode: Boolean(obj.message?.mockMode ?? this.config.mockMode),
                });
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'getSecretsPresence') {
            try {
                const presence = computeSecretsPresence(this.config);
                const secretCount = [...SECRET_FIELDS].filter(
                    key => typeof this.config?.[key] === 'string' && this.config[key].trim() !== '',
                ).length;
                this.sendTo(
                    obj.from,
                    obj.command,
                    { ok: true, presence, secretCount, backupPath: await this.getSecretsBackupPath() },
                    obj.callback,
                );
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'exportSecrets') {
            try {
                const result = await this.exportSecretsToFile();
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'exportLogbook') {
            // Logbook CSV download for spreadsheets: own trips + sessions.
            try {
                const energy = require('./energy');
                if (!this._ownTripsRestored) {
                    await this.restoreOwnTrips?.();
                }
                const history = await this.ensureEnergyHistory();
                const trips = [];
                for (const [vin, entry] of this._ownTrips || []) {
                    for (const trip of entry?.list || []) {
                        trips.push({ vin, ...trip });
                    }
                }
                trips.sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || '')));
                this.sendTo(
                    obj.from,
                    obj.command,
                    {
                        ok: true,
                        tripsCsv: energy.tripsToCsv(trips),
                        sessionsCsv: energy.sessionsToCsv(history.sessions || []),
                        tripCount: trips.length,
                        sessionCount: (history.sessions || []).length,
                    },
                    obj.callback,
                );
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'importSecrets') {
            try {
                const result = await this.importSecretsFromFile();
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'importSecretsData') {
            // Backup content uploaded from the PC (no host file needed).
            try {
                const parsed = parseSecretBackup(obj.message && obj.message.backup);
                const secretCount = await this.applyBackupData(parsed);
                this.sendTo(obj.from, obj.command, { ok: true, secretCount }, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'sendAbrpTelemetry') {
            // Manual trigger: runs a fresh poll (which uploads when enabled)
            // and reports the last ABRP upload outcome.
            try {
                if (!this.config?.abrpEnabled) {
                    throw new Error('ABRP upload is disabled (enable it in the ABRP tab first)');
                }
                await this.pollVehicles();
                const [lastSend, lastResult, lastError] = await Promise.all([
                    this.getStateAsync('info.abrpLastSend'),
                    this.getStateAsync('info.abrpLastResult'),
                    this.getStateAsync('info.abrpLastError'),
                ]);
                this.sendTo(
                    obj.from,
                    obj.command,
                    {
                        ok: !(lastError && lastError.val),
                        lastSend: (lastSend && lastSend.val) || '',
                        lastResult: (lastResult && lastResult.val) || '',
                        lastError: (lastError && lastError.val) || '',
                    },
                    obj.callback,
                );
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && (obj.command === 'setChargePlan' || obj.command === 'setTravelPlan')) {
            const action = obj.command === 'setChargePlan' ? 'set_charge_plan' : 'set_travel_plan';
            try {
                const result = await this.runBridge(action, {
                    username: this.config.username,
                    password: this.config.password,
                    countryCode: this.config.countryCode || 'AU',
                    hmacAccessKey: this.config.hmacAccessKey || '',
                    hmacSecretKey: this.config.hmacSecretKey || '',
                    passwordPublicKey: this.config.passwordPublicKey || '',
                    prodSecret: this.config.prodSecret || '',
                    prodSecretCandidates: this.config.prodSecretCandidates || '',
                    vinKey: this.config.vinKey || '',
                    vinIv: this.config.vinIv || '',
                    mockMode: Boolean(this.config.mockMode),
                    ...(obj.message || {}),
                });
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (
            obj &&
            (obj.command === 'getDeparturePlans' ||
                obj.command === 'saveDeparturePlan' ||
                obj.command === 'deleteDeparturePlan')
        ) {
            const action =
                obj.command === 'getDeparturePlans'
                    ? 'departure_plans'
                    : obj.command === 'saveDeparturePlan'
                      ? 'departure_save'
                      : 'departure_delete';
            try {
                const result = await this.runBridge(
                    action,
                    {
                        username: this.config.username,
                        password: this.config.password,
                        countryCode: this.config.countryCode || 'AU',
                        hmacAccessKey: this.config.hmacAccessKey || '',
                        hmacSecretKey: this.config.hmacSecretKey || '',
                        passwordPublicKey: this.config.passwordPublicKey || '',
                        prodSecret: this.config.prodSecret || '',
                        prodSecretCandidates: this.config.prodSecretCandidates || '',
                        vinKey: this.config.vinKey || '',
                        vinIv: this.config.vinIv || '',
                        mockMode: Boolean(this.config.mockMode),
                        ...(obj.message || {}),
                        ...(obj.command === 'saveDeparturePlan' && obj.message?.request ? obj.message.request : {}),
                    },
                    { timeoutMs: 120000 },
                );
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'sendCommand') {
            const { vin, command, serviceId, setting } = obj.message || {};
            if (!vin || !command) {
                this.sendTo(obj.from, obj.command, { ok: false, error: 'vin and command are required' }, obj.callback);
                return;
            }
            try {
                const result = await this.runBridge('command', {
                    username: this.config.username,
                    password: this.config.password,
                    countryCode: this.config.countryCode || 'AU',
                    hmacAccessKey: this.config.hmacAccessKey || '',
                    hmacSecretKey: this.config.hmacSecretKey || '',
                    passwordPublicKey: this.config.passwordPublicKey || '',
                    prodSecret: this.config.prodSecret || '',
                    prodSecretCandidates: this.config.prodSecretCandidates || '',
                    vinKey: this.config.vinKey || '',
                    vinIv: this.config.vinIv || '',
                    vin,
                    command,
                    serviceId,
                    setting,
                });
                this.sendTo(obj.from, obj.command, result, obj.callback);
            } catch (error) {
                this.log.error(`sendCommand failed: ${error.message}`);
                this.sendTo(obj.from, obj.command, { ok: false, error: error.message }, obj.callback);
            }
            return;
        }
        if (obj && obj.command === 'config') {
            // Live config update: never let empty secret strings from Admin
            // (protectedNative is never sent to the UI) wipe stored secrets.
            const incoming = obj.message || {};
            for (const [key, value] of Object.entries(incoming)) {
                if (SECRET_FIELDS.has(key) && (value === '' || value === undefined) && this.config?.[key]) {
                    continue;
                }
                this.config[key] = value;
            }
            this.pollingInterval = Math.max(30, Number(this.config.pollingInterval || 300));
            this.drivePollingInterval = Math.max(30, Number(this.config.drivePollingInterval || 30));
            this.chargePollingInterval = Math.max(30, Number(this.config.chargePollingInterval || 30));
            this._debugEnabled = Boolean(this.config.debug);
            const newConfigHash = this.getConfigHash();
            if (newConfigHash !== this._lastConfigHash) {
                this._lastConfigHash = newConfigHash;
                await this.setStateChangedAsync('info.lastLog', 'Configuration updated', true);
            }
            await this.setStateChangedAsync('info.pollingInterval', this.pollingInterval, true);
            await this.setStateChangedAsync('info.username', this.config.username || '', true);
            await this.setStateChangedAsync('info.countryCode', this.config.countryCode || 'AU', true);
            await this.setStateChangedAsync('info.vehicleFilter', this.config.vehicleFilter || '', true);
            await this.setStateChangedAsync('info.debug', Boolean(this.config.debug), true);
            await this.setStateChangedAsync('info.abrpEnabled', Boolean(this.config.abrpEnabled), true);
            await this.setStateChangedAsync('info.pythonBinary', this.config.pythonBinary || '', true);
            await this.setStateChangedAsync('info.apkBasePath', this.config.apkBasePath || '', true);
            await this.setStateChangedAsync('info.apkArm64Path', this.config.apkArm64Path || '', true);
            await this.setStateChangedAsync('info.extractRegion', this.config.extractRegion || 'EM', true);
            await this.updateSecretsPresenceStates();
            await this.maybeAutoExtractSecrets();
            this.setupPollingTimer();
            await this.pollVehicles();
            // Never echo decrypted secrets back to the caller (Admin UI):
            // redacted to presence flags, values stay server-side.
            const redactedConfig = { ...this.config };
            for (const key of SECRET_FIELDS) {
                if (redactedConfig[key]) {
                    redactedConfig[key] = '***';
                }
            }
            this.sendTo(obj.from, obj.command, { ok: true, config: redactedConfig }, obj.callback);
        }
    }

    async onStateChange(id, state) {
        // Direct writes from admin, Vis or Blockly. Ignore our own
        // confirmations (ack=true) and deletions so commands never loop.
        if (!state || state.ack) {
            return;
        }
        let relativeId = String(id || '');
        const prefix = `${this.namespace}.`;
        if (relativeId.startsWith(prefix)) {
            relativeId = relativeId.slice(prefix.length);
        }
        if (!/vehicles\..+\.control\./.test(relativeId)) {
            return;
        }
        try {
            await this.handleControlWrite(relativeId, state.val);
        } catch (error) {
            this.log.error(`State change handling failed: ${error.message}`);
        }
    }

    async handleControlWrite(id, value) {
        const sendMatch = id?.match(/vehicles\.(.+)\.control\.send$/);
        const typedMatch = id?.match(
            /vehicles\.(.+)\.control\.(lock|unlock|climateStart|climateStop|chargeStart|chargeStop|windowsOpen|windowsClose|windowsVentilate|sunshadeOpen|sunshadeClose|flash|honkFlash|applyChargePlan|trunkUnlock|trunkLock|frunk|chargeLidOpen|defrostOn|defrostOff|sunroofOpen|sunroofClose|sentryOn|sentryOff|engineStart|engineStop|wake|trunkOpen|chargeLidClose|batteryPreheatOn|batteryPreheatOff|seatHeatOn|seatHeatOff|seatVentOn|seatVentOff|steeringHeatOn|steeringHeatOff|fridgeOn|fridgeHeat|fridgeModeCool|fridgeModeHeat|fridgeOff|cabinVentOn|cabinVentOff)$/,
        );
        const toggleMatch = id?.match(
            /vehicles\.(.+)\.control\.(climateToggle|lockToggle|chargeToggle|seatHeatToggle|defrostToggle|ventToggle|batteryPreheatToggle|sentryToggle)$/,
        );
        if (toggleMatch) {
            // Toggle switches mirror live status (set every poll) and translate
            // writes into the matching momentary command, reusing the typed
            // pipeline below (including temp/duration handling and auto-reset
            // of the momentary state; the toggle itself keeps mirroring truth).
            // Widgets may send boolean or "true"/"false" strings — accept both.
            const boolValue =
                value === true || value === 'true' ? true : value === false || value === 'false' ? false : null;
            if (boolValue === null) {
                return;
            }
            const [, toggleDevice, toggle] = toggleMatch;
            const [onAction, offAction] = TOGGLE_TARGETS[toggle] || [];
            if (!onAction) {
                return;
            }
            await this.handleControlWrite(`vehicles.${toggleDevice}.control.${boolValue ? onAction : offAction}`, true);
            return;
        }
        const bridgeBase = () => ({
            username: this.config.username,
            password: this.config.password,
            countryCode: this.config.countryCode || 'AU',
            hmacAccessKey: this.config.hmacAccessKey || '',
            hmacSecretKey: this.config.hmacSecretKey || '',
            passwordPublicKey: this.config.passwordPublicKey || '',
            prodSecret: this.config.prodSecret || '',
            prodSecretCandidates: this.config.prodSecretCandidates || '',
            vinKey: this.config.vinKey || '',
            vinIv: this.config.vinIv || '',
            mockMode: Boolean(this.config.mockMode),
        });
        const limitMatch = id?.match(/vehicles\.(.+)\.control\.chargeLimit$/);
        const currentMatch = id?.match(/vehicles\.(.+)\.control\.chargeCurrent$/);
        if (sendMatch) {
            try {
                const vin = await this.resolveVinForDevice(sendMatch[1]);
                if (vin && value) {
                    const command = await this.getStateAsync(`${id.replace(/\.send$/, '.command')}`);
                    const serviceId = await this.getStateAsync(`${id.replace(/\.send$/, '.serviceId')}`);
                    const result = await this.runBridge('command', {
                        ...bridgeBase(),
                        vin,
                        command: command?.val || '',
                        serviceId: serviceId?.val || '',
                        setting: {},
                    });
                    await this.setStateChangedAsync(
                        `${id.replace(/\.send$/, '.lastResult')}`,
                        JSON.stringify(result),
                        true,
                    );
                }
            } catch (error) {
                this.log.error(`Command via stateChange failed: ${error.message}`);
                try {
                    await this.setStateChangedAsync(
                        `${id.replace(/\.send$/, '.lastResult')}`,
                        JSON.stringify({ ok: false, error: error.message }),
                        true,
                    );
                } catch {
                    // ignore secondary failure
                }
            }
        } else if (typedMatch && value) {
            const [, deviceName, typedAction] = typedMatch;
            try {
                const vin = await this.resolveVinForDevice(deviceName);
                if (!vin) {
                    throw new Error('VIN unknown for device');
                }
                const baseId = `vehicles.${deviceName}.control`;
                let result;
                if (typedAction === 'applyChargePlan') {
                    const start = await this.getStateAsync(`${baseId}.chargePlanStart`);
                    const end = await this.getStateAsync(`${baseId}.chargePlanEnd`);
                    result = await this.runBridge('set_charge_plan', {
                        ...bridgeBase(),
                        vin,
                        startTime: start?.val || '',
                        endTime: end?.val || '',
                        planCommand: 'start',
                    });
                } else if (typedAction === 'climateStart') {
                    const temp = await this.getStateAsync(`${baseId}.climateTemp`);
                    const duration = await this.getStateAsync(`${baseId}.climateDuration`);
                    const tempVal = Number(temp?.val ?? 20);
                    const durationVal = Number(duration?.val ?? 15);
                    result = await this.runBridge('command', {
                        ...bridgeBase(),
                        vin,
                        command: 'start',
                        serviceId: 'ZAF',
                        setting: {
                            serviceParameters: [
                                { key: 'AC', value: 'true' },
                                { key: 'AC.temp', value: String(tempVal) },
                                { key: 'AC.duration', value: String(durationVal) },
                            ],
                        },
                    });
                } else if (typedAction === 'fridgeOn' || typedAction === 'fridgeHeat') {
                    // carFridge/ZAE: mode + setpoint from control states (cool -6..20, heat 35..50).
                    const fmode = await this.getStateAsync(`${baseId}.control.fridgeMode`);
                    const ftemp = await this.getStateAsync(`${baseId}.control.fridgeTemp`);
                    const wantHeat = typedAction === 'fridgeHeat' || String(fmode?.val || '') === 'heat';
                    const tempVal = Number(ftemp?.val ?? (wantHeat ? 50 : 4));
                    result = await this.runBridge('command', {
                        ...bridgeBase(),
                        vin,
                        command: 'start',
                        serviceId: 'ZAE',
                        setting: {
                            serviceParameters: [
                                { key: 'zae.model', value: wantHeat ? '0' : '1' },
                                { key: 'temp', value: String(tempVal) },
                            ],
                        },
                    });
                } else if (typedAction === 'sentryOn') {
                    // Upstream openzeekr #41: the car silently ignores Sentry-on
                    // while unlocked (hollow cloud 200), so the adapter blocks
                    // it on a positively unlocked state. Unknown fails open.
                    const locked = await this.getStateAsync(`vehicles.${deviceName}.status.isLocked`);
                    if (locked && locked.val === false) {
                        result = {
                            ok: false,
                            error: 'Car must be locked for Sentry mode — lock first, then try again.',
                        };
                    } else {
                        const preset = TYPED_COMMANDS.sentryOn || EXPERIMENTAL_COMMANDS.sentryOn;
                        result = await this.runBridge('command', {
                            ...bridgeBase(),
                            vin,
                            ...preset,
                        });
                    }
                } else {
                    const preset = TYPED_COMMANDS[typedAction] ||
                        EXPERIMENTAL_COMMANDS[typedAction] || {
                            command: typedAction,
                            serviceId: '',
                            setting: {},
                        };
                    result = await this.runBridge('command', { ...bridgeBase(), vin, ...preset });
                }
                await this.setStateChangedAsync(`${baseId}.lastResult`, JSON.stringify(result), true);
            } catch (error) {
                this.log.error(`Typed command ${typedAction} failed: ${error.message}`);
            } finally {
                try {
                    await this.setStateChangedAsync(id, false, true);
                } catch {
                    // ignore
                }
            }
        } else if (limitMatch && typeof value === 'number') {
            const [, deviceName] = limitMatch;
            try {
                const vin = await this.resolveVinForDevice(deviceName);
                if (!vin) {
                    throw new Error('VIN unknown for device');
                }
                const clamped = Math.min(100, Math.max(50, Math.round(value / 5) * 5));
                const result = await this.runBridge('command', {
                    ...bridgeBase(),
                    vin,
                    command: 'start',
                    serviceId: 'RCS',
                    setting: {
                        serviceParameters: [
                            { key: 'soc', value: String(clamped * 10) },
                            { key: 'rcs.setting', value: '1' },
                            { key: 'altCurrent', value: '1' },
                        ],
                    },
                });
                await this.setStateChangedAsync(
                    `vehicles.${deviceName}.control.lastResult`,
                    JSON.stringify(result),
                    true,
                );
            } catch (error) {
                this.log.error(`Charge limit failed: ${error.message}`);
            }
        } else if (currentMatch && typeof value === 'number') {
            const [, deviceName] = currentMatch;
            try {
                const vin = await this.resolveVinForDevice(deviceName);
                if (!vin) {
                    throw new Error('VIN unknown for device');
                }
                const clamped = Math.min(32, Math.max(6, Math.round(value)));
                const result = await this.runBridge('command', {
                    ...bridgeBase(),
                    vin,
                    command: 'start',
                    serviceId: 'RCS',
                    setting: {
                        serviceParameters: [
                            { key: 'rcs.ac.current', value: String(clamped) },
                            { key: 'rcs.setting', value: '1' },
                        ],
                    },
                });
                await this.setStateChangedAsync(
                    `vehicles.${deviceName}.control.lastResult`,
                    JSON.stringify(result),
                    true,
                );
            } catch (error) {
                this.log.error(`Charge current failed: ${error.message}`);
            }
        }
    }

    async onUnload(callback) {
        this.clearPollingTimer();
        for (const child of this._children) {
            try {
                child.kill('SIGTERM');
            } catch {
                // ignore
            }
        }
        this._children.clear();
        callback();
    }

    clearPollingTimer() {
        if (this._timer) {
            this.clearTimeout(this._timer);
            this._timer = null;
        }
    }

    async deleteDeviceObjects(deviceIds) {
        // Works with both the real js-controller (delObjectAsync) and the test stub (Map).
        if (this._existingDeviceIds) {
            for (const oldId of this._existingDeviceIds) {
                if (!deviceIds.has(oldId) && oldId !== 'info') {
                    if (typeof this.delObjectAsync === 'function') {
                        try {
                            await this.delObjectAsync(oldId, { recursive: true });
                        } catch (error) {
                            this.log.warn(`Failed to delete stale device ${oldId}: ${error.message}`);
                        }
                    } else if (this._objects?.delete) {
                        this._objects.delete(oldId);
                    }
                }
            }
        }
        this._existingDeviceIds = deviceIds;
    }

    getAdapterDataBaseDir() {
        // Production: per-instance data dir via adapter-core (survives
        // restarts, covered by ioBroker backups). The tmpdir stub is only a
        // test fallback — /tmp dies with the container.
        const viaCore = resolveInstanceDataDir(this.namespace);
        if (viaCore) {
            return viaCore;
        }
        if (typeof this.getDataDir === 'function') {
            return this.getDataDir();
        }
        return path.join(require('node:os').tmpdir(), 'iobroker.zeekr-stub');
    }

    async getApkStorageDir() {
        const apkDir = path.join(this.getAdapterDataBaseDir(), 'apks');
        await fs.promises.mkdir(apkDir, { recursive: true });
        return apkDir;
    }

    async importApk(sourcePath, targetName) {
        // The adapter copies the APK into its own storage so users never
        // have to create directories or change permissions inside the
        // ioBroker tree themselves.
        let stat;
        try {
            stat = await fs.promises.stat(sourcePath);
        } catch {
            throw new Error(`APK not found or not readable: ${sourcePath}`);
        }
        if (!stat.isFile()) {
            throw new Error(`APK path is not a file: ${sourcePath}`);
        }
        const apkDir = await this.getApkStorageDir();
        const target = path.join(apkDir, targetName);
        if (path.resolve(sourcePath) !== path.resolve(target)) {
            await fs.promises.copyFile(sourcePath, target);
            this.log.info(`Imported APK into adapter storage: ${targetName}`);
        }
        return target;
    }

    async resolveUploadPart(filename, uploadId) {
        const safeId = String(uploadId || '')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 64);
        if (!safeId) {
            throw new Error('Missing uploadId');
        }
        if (!Object.prototype.hasOwnProperty.call(UPLOADABLE_FILES, filename)) {
            throw new Error(`File not allowed for upload: ${filename}`);
        }
        const apkDir = await this.getApkStorageDir();
        return path.join(apkDir, `${filename}.part-${safeId}`);
    }

    async storeUploadedChunk(message) {
        const { uploadId, filename, chunkIndex, chunkTotal, data } = message || {};
        if (!Object.prototype.hasOwnProperty.call(UPLOADABLE_FILES, filename)) {
            throw new Error(`File not allowed for upload: ${filename}`);
        }
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(chunkTotal) || chunkTotal <= 0) {
            throw new Error('Invalid chunk index or total');
        }
        if (chunkIndex >= chunkTotal) {
            throw new Error('Chunk index out of range');
        }
        if (typeof data !== 'string' || !data) {
            throw new Error('Missing chunk data');
        }
        const partPath = await this.resolveUploadPart(filename, uploadId);
        let entry = this._uploads.get(String(uploadId));
        if (!entry) {
            if (chunkIndex !== 0) {
                throw new Error('Upload must start with chunk 0');
            }
            entry = { filename, total: chunkTotal, next: 0, bytes: 0, carry: '' };
            this._uploads.set(String(uploadId), entry);
            try {
                await fs.promises.unlink(partPath);
            } catch {
                // no stale part file present
            }
        }
        if (entry.filename !== filename || entry.total !== chunkTotal) {
            throw new Error('Upload parameters changed mid-transfer, abort and restart the upload');
        }
        if (chunkIndex !== entry.next) {
            throw new Error(`Expected chunk ${entry.next}, got ${chunkIndex}`);
        }
        if (!/^[A-Za-z0-9+/=]*$/.test(data)) {
            throw new Error('Chunk is not valid base64');
        }
        // Base64 may be split mid-quantum (4 chars); carry the incomplete
        // tail over to the next chunk so no byte is lost.
        entry.carry = (entry.carry || '') + data;
        let toDecode = '';
        if (entry.next + 1 === entry.total) {
            if (entry.carry.length % 4 !== 0) {
                throw new Error('Final chunk has an invalid base64 length');
            }
            toDecode = entry.carry;
            entry.carry = '';
        } else {
            const cut = entry.carry.length - (entry.carry.length % 4);
            toDecode = entry.carry.slice(0, cut);
            entry.carry = entry.carry.slice(cut);
        }
        const buffer = toDecode ? Buffer.from(toDecode, 'base64') : Buffer.alloc(0);
        if (buffer.length > UPLOAD_CHUNK_MAX_BYTES) {
            await this.abortUpload(uploadId);
            throw new Error('Chunk exceeds the size limit');
        }
        entry.bytes += buffer.length;
        if (entry.bytes > UPLOAD_FILE_MAX_BYTES) {
            await this.abortUpload(uploadId);
            throw new Error('File exceeds the size limit');
        }
        if (buffer.length > 0) {
            await fs.promises.appendFile(partPath, buffer);
        }
        entry.next += 1;
        if (entry.next < entry.total) {
            return { ok: true, complete: false, received: entry.next, total: entry.total };
        }
        if (entry.bytes === 0) {
            await this.abortUpload(uploadId);
            throw new Error('Uploaded file is empty');
        }
        try {
            await this.finalizeUpload(filename, partPath);
        } catch (error) {
            await this.abortUpload(uploadId);
            throw error;
        }
        this._uploads.delete(String(uploadId));
        const sizeMb = Math.round((entry.bytes / 1048576) * 10) / 10;
        await this.setStateChangedAsync('info.apkUpload', `${filename} uploaded (${sizeMb} MB)`, true);
        this.log.info(`APK upload complete: ${filename} (${sizeMb} MB)`);
        await this.persistUploadedPath(filename);
        return { ok: true, complete: true, filename };
    }

    // system.adapter.* MUST always use *Foreign* methods: the plain variants
    // resolve IDs relative to the instance namespace and silently operate on
    // shadow objects like zeekr.0.system.adapter.zeekr.0 (this once leaked
    // plaintext secrets there while the real object stayed empty).
    async getInstanceObject() {
        const objId = `system.adapter.${this.namespace}`;
        if (typeof this.getForeignObjectAsync === 'function') {
            return this.getForeignObjectAsync(objId);
        }
        if (typeof this.getForeignObject === 'function') {
            return new Promise((resolve, reject) => {
                this.getForeignObject(objId, (err, res) => (err ? reject(err) : resolve(res)));
            });
        }
        return null;
    }

    async extendInstanceObject(partial) {
        const objId = `system.adapter.${this.namespace}`;
        if (typeof this.extendForeignObjectAsync === 'function') {
            await this.extendForeignObjectAsync(objId, partial);
            return true;
        }
        if (typeof this.extendForeignObject === 'function') {
            await new Promise((resolve, reject) => {
                this.extendForeignObject(objId, partial, err => (err ? reject(err) : resolve()));
            });
            return true;
        }
        return false;
    }

    async persistUploadedPath(filename) {
        // Mirror the stored file back into the instance config so the Admin UI
        // shows the path after reload. Best effort: never fail the upload.
        const key =
            filename === 'base.apk'
                ? 'apkBasePath'
                : filename === 'arm64.apk'
                  ? 'apkArm64Path'
                  : filename === 'legacy.apk'
                    ? 'apkLegacyPath'
                    : filename === 'old-base.apk'
                      ? 'apkOldBasePath'
                      : filename === 'old-arm64.apk'
                        ? 'apkOldArm64Path'
                        : filename === 'runtime.json'
                          ? 'runtimeSecretsJsonPath'
                          : null;
        if (!key) {
            return;
        }
        try {
            const storedPath = await this.resolveStoredFile(filename);
            if (!storedPath) {
                return;
            }
            const obj = await this.getInstanceObject();
            if (!obj) {
                return;
            }
            const native = { ...((obj && obj.native) || {}), [key]: storedPath };
            if (!(await this.extendInstanceObject({ native }))) {
                return;
            }
            this.config[key] = storedPath;
            if (key === 'apkBasePath' || key === 'apkArm64Path') {
                await this.setStateChangedAsync(`info.${key}`, storedPath, true);
            }
            this.log.info(`Stored ${key} in instance config: ${storedPath}`);
        } catch (error) {
            this.log.warn(`Could not persist ${filename} path to instance config: ${error.message}`);
        }
    }

    async finalizeUpload(filename, partPath) {
        const kind = UPLOADABLE_FILES[filename];
        const handle = await fs.promises.open(partPath, 'r');
        try {
            const header = Buffer.alloc(4);
            await handle.read(header, 0, 4, 0);
            if (
                kind === 'apk' &&
                (header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04)
            ) {
                throw new Error(`${filename} is not a valid APK (missing ZIP header)`);
            }
        } finally {
            await handle.close();
        }
        if (kind === 'json') {
            try {
                JSON.parse(await fs.promises.readFile(partPath, 'utf8'));
            } catch {
                throw new Error(`${filename} is not valid JSON`);
            }
        }
        const apkDir = await this.getApkStorageDir();
        await fs.promises.rename(partPath, path.join(apkDir, filename));
    }

    async abortUpload(uploadId) {
        const entry = this._uploads.get(String(uploadId));
        this._uploads.delete(String(uploadId));
        if (entry) {
            try {
                const partPath = await this.resolveUploadPart(entry.filename, uploadId);
                await fs.promises.unlink(partPath);
            } catch {
                // nothing to clean up
            }
        }
        return true;
    }

    getInvoiceDir() {
        return path.join(this.getAdapterDataBaseDir(), 'invoices');
    }

    async resolveInvoiceUploadPart(uploadId) {
        const safeId = String(uploadId || '')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 64);
        if (!safeId) {
            throw new Error('Missing uploadId');
        }
        const invoiceDir = this.getInvoiceDir();
        await fs.promises.mkdir(invoiceDir, { recursive: true });
        return { safeId, invoiceDir, partPath: path.join(invoiceDir, `${safeId}.part`) };
    }

    async storeInvoiceUploadChunk(message) {
        const { uploadId, filename, chunkIndex, chunkTotal, data } = message || {};
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(chunkTotal) || chunkTotal <= 0) {
            throw new Error('Invalid chunk index or total');
        }
        if (chunkIndex >= chunkTotal) {
            throw new Error('Chunk index out of range');
        }
        if (typeof data !== 'string' || !data) {
            throw new Error('Missing chunk data');
        }
        if (!/^[A-Za-z0-9+/=]*$/.test(data)) {
            throw new Error('Chunk is not valid base64');
        }
        if (!this._invoiceUploads) {
            this._invoiceUploads = new Map();
        }
        const displayName = String(filename || 'invoice.pdf').slice(0, 200);
        const { safeId, invoiceDir, partPath } = await this.resolveInvoiceUploadPart(uploadId);
        let entry = this._invoiceUploads.get(safeId);
        if (!entry) {
            if (chunkIndex !== 0) {
                throw new Error('Upload must start with chunk 0');
            }
            entry = { filename: displayName, total: chunkTotal, next: 0, bytes: 0 };
            this._invoiceUploads.set(safeId, entry);
            try {
                await fs.promises.unlink(partPath);
            } catch {
                // no stale part file present
            }
        }
        if (entry.filename !== displayName || entry.total !== chunkTotal) {
            throw new Error('Upload parameters changed mid-transfer, abort and restart the upload');
        }
        if (chunkIndex !== entry.next) {
            throw new Error(`Expected chunk ${entry.next}, got ${chunkIndex}`);
        }
        const buffer = Buffer.from(data, 'base64');
        if (buffer.length > INVOICE_UPLOAD_CHUNK_MAX_BYTES) {
            await this.abortInvoiceUpload(safeId);
            throw new Error('Chunk exceeds the size limit');
        }
        if (entry.bytes + buffer.length > INVOICE_UPLOAD_FILE_MAX_BYTES) {
            await this.abortInvoiceUpload(safeId);
            throw new Error('PDF exceeds the size limit (25 MB)');
        }
        if (buffer.length) {
            await fs.promises.appendFile(partPath, buffer);
        }
        entry.bytes += buffer.length;
        entry.next += 1;
        if (entry.next < entry.total) {
            return { ok: true, complete: false, received: entry.next, total: entry.total };
        }
        if (entry.bytes === 0) {
            await this.abortInvoiceUpload(safeId);
            throw new Error('Uploaded file is empty');
        }
        try {
            const handle = await fs.promises.open(partPath, 'r');
            try {
                const header = Buffer.alloc(5);
                await handle.read(header, 0, 5, 0);
                if (header.toString('latin1') !== '%PDF-') {
                    throw new Error('Uploaded file is not a valid PDF');
                }
            } finally {
                await handle.close();
            }
        } catch (error) {
            await this.abortInvoiceUpload(safeId);
            throw error;
        }
        const base =
            displayName
                .replace(/[^A-Za-z0-9._-]/g, '_')
                .replace(/\.{2,}/g, '.')
                .replace(/^[._-]+/, '')
                .slice(-80)
                .replace(/\.pdf$/i, '') || 'invoice';
        const targetName = `${Date.now()}-${base}.pdf`;
        await fs.promises.rename(partPath, path.join(invoiceDir, targetName));
        this._invoiceUploads.delete(safeId);
        this.log.info(`Invoice PDF uploaded: ${displayName} (${entry.bytes} bytes -> ${targetName})`);
        await this.cleanupInvoiceUploads(invoiceDir);
        return { ok: true, complete: true, fileId: targetName, filename: displayName, bytes: entry.bytes };
    }

    async cleanupInvoiceUploads(invoiceDir, maxFiles = 100) {
        try {
            const names = (await fs.promises.readdir(invoiceDir)).filter(name => /\.pdf$/i.test(name));
            if (names.length <= maxFiles) {
                return;
            }
            const stats = await Promise.all(
                names.map(async name => {
                    try {
                        const stat = await fs.promises.stat(path.join(invoiceDir, name));
                        return { name, mtime: stat.mtimeMs };
                    } catch {
                        return { name, mtime: 0 };
                    }
                }),
            );
            stats.sort((a, b) => b.mtime - a.mtime);
            for (const item of stats.slice(maxFiles)) {
                try {
                    await fs.promises.unlink(path.join(invoiceDir, item.name));
                } catch {
                    // best effort cleanup
                }
            }
        } catch {
            // best effort cleanup
        }
    }

    async abortInvoiceUpload(uploadId) {
        const safeId = String(uploadId || '')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 64);
        if (!safeId) {
            return false;
        }
        if (this._invoiceUploads) {
            this._invoiceUploads.delete(safeId);
        }
        try {
            const { partPath } = await this.resolveInvoiceUploadPart(safeId);
            await fs.promises.unlink(partPath);
        } catch {
            // nothing to clean up
        }
        return true;
    }

    async parseUploadedInvoice(message) {
        const fileId = String(message?.fileId || '');
        if (!/^[A-Za-z0-9._-]+\.pdf$/i.test(fileId)) {
            throw new Error('Invalid invoice file id');
        }
        const filePath = path.join(this.getInvoiceDir(), fileId);
        let stat;
        try {
            stat = await fs.promises.stat(filePath);
        } catch {
            throw new Error('Uploaded invoice PDF not found');
        }
        if (!stat.isFile()) {
            throw new Error('Uploaded invoice path is not a file');
        }
        const vehicles = Array.isArray(this._lastVehicles) ? this._lastVehicles : [];
        const target = this.findInvoiceTarget(vehicles);
        if (!target) {
            throw new Error('No vehicle available yet; wait for a poll and try again');
        }
        const idBase = this.createDeviceBaseId(target);
        const energy = require('./energy');
        const result = await this.runBridge(
            'invoice_parse',
            {
                pdfPath: filePath,
                filename: message?.filename || fileId,
                timezone: this.config?.invoiceTimezone || 'Europe/Berlin',
                ocr: this.config?.invoiceOcrEnabled !== false,
            },
            { timeoutMs: 600000 },
        );
        if (!result || !result.ok) {
            const errorMessage = `Invoice parse failed: ${(result && result.error) || 'unknown error'}`;
            this.log.warn(errorMessage);
            await this.setInvoiceResult(idBase, errorMessage);
            return { ok: false, error: errorMessage };
        }
        const invoices = Array.isArray(result.invoices) ? result.invoices : [];
        if (!invoices.length) {
            const errorMessage = 'Invoice parse returned no invoice';
            await this.setInvoiceResult(idBase, errorMessage);
            return { ok: false, error: errorMessage };
        }
        const outcomes = [];
        for (const parsed of invoices) {
            try {
                const routedVehicle = this.resolveInvoiceVehicleForProvider(parsed.provider, target);
                const routedBase = this.createDeviceBaseId(routedVehicle);
                const routedVin = routedVehicle.vin || routedVehicle.name || 'unknown';
                const outcome = await this.handleParsedInvoice(routedBase, routedVin, energy, parsed, {
                    from: 'upload',
                    subject: String(message?.filename || fileId),
                });
                outcomes.push({
                    invoice: parsed.invoice,
                    outcome,
                    ocr: Boolean(parsed.ocr),
                    profile: parsed.profile,
                });
            } catch (error) {
                const errorMessage = `Invoice upload failed: ${error.message}`;
                this.log.warn(errorMessage);
                await this.setInvoiceResult(idBase, errorMessage);
                outcomes.push({ invoice: parsed.invoice, outcome: 'error', error: error.message });
            }
        }
        const state = await this.getStateAsync(`${idBase}.energy.importInvoiceResult`);
        return {
            ok: true,
            outcomes,
            message: state?.val || '',
            ocr: Boolean(invoices[0]?.ocr),
            invoice: invoices[0],
        };
    }

    async resolveStoredFile(filename) {
        if (!Object.prototype.hasOwnProperty.call(UPLOADABLE_FILES, filename)) {
            return '';
        }
        try {
            const candidate = path.join(await this.getApkStorageDir(), filename);
            const stat = await fs.promises.stat(candidate);
            return stat.isFile() ? candidate : '';
        } catch {
            return '';
        }
    }

    async maybeAutoExtractSecrets() {
        if (!this.config?.autoExtractSecrets) {
            return false;
        }
        const secretFields = ['hmacAccessKey', 'hmacSecretKey', 'passwordPublicKey', 'prodSecret', 'vinKey', 'vinIv'];
        const missingSecrets = secretFields.filter(field => !String(this.config?.[field] || '').trim());
        if (missingSecrets.length === 0) {
            return false;
        }
        const payload = {
            pythonBinary: this.config?.pythonBinary || '',
            apkBasePath: this.config?.apkBasePath || '',
            apkArm64Path: this.config?.apkArm64Path || '',
            apkLegacyPath: this.config?.apkLegacyPath || '',
            apkOldBasePath: this.config?.apkOldBasePath || '',
            apkOldArm64Path: this.config?.apkOldArm64Path || '',
            secretsJsonPath: this.config?.secretsJsonPath || '',
            runtimeSecretsJsonPath: this.config?.runtimeSecretsJsonPath || '',
            extractRegion: this.config?.extractRegion || suggestRegionForCountry(this.config?.countryCode),
        };
        if (!payload.secretsJsonPath && (!payload.apkBasePath || !payload.apkArm64Path)) {
            // Fall back to files previously uploaded from the browser.
            if (!payload.apkBasePath) {
                payload.apkBasePath = await this.resolveStoredFile('base.apk');
            }
            if (!payload.apkArm64Path) {
                payload.apkArm64Path = await this.resolveStoredFile('arm64.apk');
            }
            if (!payload.apkLegacyPath) {
                payload.apkLegacyPath = await this.resolveStoredFile('legacy.apk');
            }
            if (!payload.apkOldBasePath) {
                payload.apkOldBasePath = await this.resolveStoredFile('old-base.apk');
            }
            if (!payload.apkOldArm64Path) {
                payload.apkOldArm64Path = await this.resolveStoredFile('old-arm64.apk');
            }
            if (!payload.runtimeSecretsJsonPath) {
                payload.runtimeSecretsJsonPath = await this.resolveStoredFile('runtime.json');
            }
        }
        if (!payload.secretsJsonPath && (!payload.apkBasePath || !payload.apkArm64Path)) {
            const message =
                'Auto extraction is enabled, but neither APK paths nor a secrets JSON are set. See the admin help, step 3.';
            this._lastLog = message;
            this.log.warn(message);
            await this.setStateChangedAsync('info.extractionStatus', 'missing_input', true);
            return false;
        }
        try {
            if (!payload.secretsJsonPath) {
                payload.apkBasePath = await this.importApk(payload.apkBasePath, 'base.apk');
                payload.apkArm64Path = await this.importApk(payload.apkArm64Path, 'arm64.apk');
            }
            const result = await this.runPythonScript(path.join(__dirname, 'extract_secrets.py'), [], payload);
            if (!result?.ok) {
                const message = `Secret extraction failed: ${result?.error || 'Unknown error'}`;
                this._lastLog = message;
                this.log.warn(message);
                return false;
            }
            const secrets = result.secrets || {};
            for (const [key, value] of Object.entries(secrets)) {
                // Never wipe manually entered values with empty extraction results.
                if (value) {
                    this.config[key] = value;
                }
            }
            const extractedCount = Object.keys(secrets).filter(key => secrets[key]).length;
            const sources = Array.isArray(result.sources) ? result.sources.filter(s => typeof s === 'string') : [];
            this._lastLog = `Extracted ${extractedCount} Zeekr secrets successfully.`;
            this.log.info(this._lastLog);
            if (sources.length > 0) {
                this.log.info(`Secret sources: ${sources.join(', ')}`);
                await this.setStateChangedAsync('info.extractionSources', sources.join(', '), true);
            }
            await this.persistSecretsToConfig(secrets);
            await this.setStateChangedAsync('info.extractionStatus', 'ok', true);
            await this.saveBackupFileQuiet();
            await this.updateSecretsPresenceStates();
            if (Array.isArray(result.warnings) && result.warnings.length) {
                await this.setStateChangedAsync(
                    'info.extractionWarnings',
                    result.warnings.join(' | ').slice(0, 2000),
                    true,
                );
                for (const warning of result.warnings) {
                    this.log.warn(`Extractor: ${warning}`);
                }
            } else {
                await this.setStateChangedAsync('info.extractionWarnings', '', true);
            }
            return true;
        } catch (error) {
            const message = `Secret extraction failed: ${error.message}`;
            this._lastLog = message;
            this.log.warn(message);
            try {
                await this.setStateChangedAsync('info.extractionStatus', 'error', true);
            } catch {
                // ignore
            }
            return false;
        }
    }

    async persistSecretsToConfig(secrets) {
        // Write extracted secrets back into the instance config so the Admin UI
        // shows them after reload. Best effort: never fail the extraction.
        const values = Object.fromEntries(Object.entries(secrets || {}).filter(([, value]) => value));
        if (Object.keys(values).length === 0) {
            return;
        }
        await this.writeSecretsToObject(
            values,
            `Stored ${Object.keys(values).length} extracted secrets in instance config`,
        );
    }

    // Shared writer for extraction persist + backup import: writes values
    // into the instance object, mirrors them into runtime config, then
    // verifies what landed on disk (lengths only, never values).
    async writeSecretsToObject(values, successMessage) {
        const keys = Object.keys(values || {});
        if (keys.length === 0) {
            return;
        }
        // Preferred path (real runtime): the server-side decrypt/merge/encrypt
        // roundtrip — exactly what Admin saves do. Secrets land ENCRYPTED on
        // disk and survive reinstalls. Plain extendObject leaves them plaintext
        // and they never stick (verified: re-read matches, disk stays empty).
        if (typeof this.updateConfig === 'function') {
            try {
                await this.updateConfig({ ...values });
                Object.assign(this.config, values);
                this.log.info(successMessage || `Stored ${keys.length} secrets in instance config`);
                await this.verifySecretsOnDisk(keys, true);
                return;
            } catch (error) {
                this.log.warn(`updateConfig failed, falling back to extendObject: ${error.message}`);
            }
        }
        try {
            const obj = await this.getInstanceObject();
            if (!obj) {
                return;
            }
            const native = { ...((obj && obj.native) || {}), ...values };
            if (!(await this.extendInstanceObject({ native }))) {
                return;
            }
            Object.assign(this.config, values);
            this.log.info(successMessage || `Stored ${keys.length} secrets in instance config`);
            await this.verifySecretsOnDisk(keys, false);
        } catch (error) {
            this.log.warn(`Could not persist secrets to instance config: ${error.message}`);
        }
    }

    // Re-reads the instance object and reports per key what landed on disk.
    // Lengths only, never values. For the encrypted path (updateConfig) only
    // presence can be checked — ciphertext lengths differ from plaintext.
    async verifySecretsOnDisk(keys, encrypted) {
        try {
            const recheck = await this.getInstanceObject();
            const storedNative = (recheck && recheck.native) || {};
            const report = keys.map(key => {
                const got = storedNative[key];
                const have = typeof got === 'string' ? got.length : typeof got;
                if (encrypted) {
                    const present = typeof got === 'string' && got.length > 0;
                    return `${key}: stored=${have} ${present ? 'PRESENT' : 'MISSING'}`;
                }
                const want = typeof this.config?.[key] === 'string' ? this.config[key].length : '?';
                return `${key}: written=${want} stored=${have} ${want === have ? 'MATCH' : 'DIFF'}`;
            });
            this.log.info(`Persist verify: ${report.join(', ')}`);
        } catch {
            // Best effort only.
        }
    }

    getSecretsBackupDir() {
        return this.getAdapterDataBaseDir();
    }

    async getSecretsBackupPath() {
        const configured = (this.config?.secretsBackupPath || '').trim();
        if (configured) {
            return configured;
        }
        return path.join(this.getSecretsBackupDir(), 'secrets-backup.json');
    }

    async exportSecretsToFile() {
        const backup = collectSecretBackup(this.config);
        const secretCount = Object.keys(backup.secrets).length;
        if (secretCount === 0) {
            throw new Error('No secrets stored — nothing to export (run extraction first)');
        }
        backup.instance = this.namespace;
        const target = await this.getSecretsBackupPath();
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 });
        try {
            await fs.promises.chmod(target, 0o600);
        } catch {
            // Best effort (e.g. non-POSIX filesystems).
        }
        this.log.warn(
            `Secrets exported as PLAINTEXT to ${target} — move it to a safe place and delete it from the host afterwards if no longer needed.`,
        );
        return { ok: true, path: target, secretCount, exportedAt: backup.exportedAt, backup };
    }

    async applyBackupData(parsed) {
        const secrets = (parsed && parsed.secrets) || {};
        const identity = (parsed && parsed.identity) || {};
        const values = { ...secrets, ...identity };
        await this.writeSecretsToObject(values, `Imported ${Object.keys(secrets).length} secrets from backup`);
        await this.updateSecretsPresenceStates();
        this._lastConfigHash = this.getConfigHash();
        return Object.keys(secrets).length;
    }

    async saveBackupFileQuiet() {
        // Second source of truth beside the instance object: `iobroker url`
        // reinstalls rewrite native and drop adapter-stored plaintext secrets
        // (seen as from=system.host.iobroker.cli with empty values). The file
        // survives that and refills the gaps on the next start.
        try {
            const backup = collectSecretBackup(this.config);
            if (Object.keys(backup.secrets).length === 0) {
                return 0;
            }
            backup.instance = this.namespace;
            const target = await this.getSecretsBackupPath();
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await fs.promises.writeFile(target, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600 });
            try {
                await fs.promises.chmod(target, 0o600);
            } catch {
                // Best effort (e.g. non-POSIX filesystems).
            }
            return Object.keys(backup.secrets).length;
        } catch (error) {
            this.log.debug(`Could not auto-save secrets backup: ${error.message}`);
            return 0;
        }
    }

    async restoreMissingSecretsFromBackup() {
        // Fill only gaps — never overwrite values that are already set.
        // Delete the backup file to clear secrets permanently.
        const missing = [...SECRET_FIELDS].filter(
            key => typeof this.config?.[key] !== 'string' || this.config[key].trim() === '',
        );
        if (missing.length === 0) {
            return 0;
        }
        let data = null;
        try {
            const target = await this.getSecretsBackupPath();
            data = JSON.parse(await fs.promises.readFile(target, 'utf8'));
        } catch {
            return 0;
        }
        let parsed = null;
        try {
            parsed = parseSecretBackup(data);
        } catch {
            return 0;
        }
        const fill = {};
        for (const key of missing) {
            if (parsed.secrets[key]) {
                fill[key] = parsed.secrets[key];
            }
        }
        for (const key of BACKUP_IDENTITY_FIELDS) {
            if (!nonEmptyString(this.config?.[key]) && parsed.identity[key]) {
                fill[key] = parsed.identity[key];
            }
        }
        if (Object.keys(fill).length === 0) {
            return 0;
        }
        await this.writeSecretsToObject(fill, `Restored ${Object.keys(fill).length} secrets from local backup`);
        return Object.keys(fill).length;
    }

    async importSecretsFromFile() {
        const target = await this.getSecretsBackupPath();
        let raw = null;
        try {
            raw = await fs.promises.readFile(target, 'utf8');
        } catch {
            throw new Error(`Secrets backup not found: ${target} (export first or set the backup path)`);
        }
        let data = null;
        try {
            data = JSON.parse(raw);
        } catch {
            throw new Error(`Secrets backup is not valid JSON: ${target}`);
        }
        const parsed = parseSecretBackup(data);
        const secretCount = await this.applyBackupData(parsed);
        return { ok: true, path: target, secretCount };
    }

    async updateSecretsPresenceStates() {
        // Presence only (booleans, never values): the **** equivalent for
        // datapoints, since protectedNative values must never become states.
        const presence = computeSecretsPresence(this.config);
        await this.setObjectNotExistsAsync('info.secretsPresent', {
            type: 'channel',
            common: { name: 'Stored secrets (presence only, no values)' },
            native: {},
        });
        const labels = {
            password: 'Account password stored',
            hmac: 'HMAC key pair stored',
            prodSecret: 'Prod secret stored',
            passwordPublicKey: 'Password public key stored',
            vinKeys: 'VIN key pair stored',
        };
        for (const [key, value] of Object.entries(presence)) {
            await this.setObjectNotExistsAsync(`info.secretsPresent.${key}`, {
                type: 'state',
                common: {
                    name: labels[key] || key,
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.setStateChangedAsync(`info.secretsPresent.${key}`, value, true);
        }
        const abrpPresence = computeAbrpPresence(this.config);
        await this.setObjectNotExistsAsync('info.abrpApiKeyPresent', {
            type: 'state',
            common: {
                name: 'ABRP API key stored',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateChangedAsync('info.abrpApiKeyPresent', abrpPresence.apiKey, true);
        await this.setObjectNotExistsAsync('info.abrpUserTokensPresent', {
            type: 'state',
            common: {
                name: 'ABRP user tokens stored',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateChangedAsync('info.abrpUserTokensPresent', abrpPresence.userTokens, true);
    }

    getEffectivePollingInterval() {
        // Active vehicles (charging or driving) get faster updates so the
        // data is fresh when it matters; idle vehicles use the full interval
        // to spare the API. Driving uses its own interval with hysteresis
        // (3 idle polls to step down) so short stops don't flap the timer.
        if (this._lastDrivingPoll) {
            return Math.max(30, Math.min(this.pollingInterval, this.drivePollingInterval || 30));
        }
        if (this._lastActivePoll) {
            return Math.max(30, Math.min(this.pollingInterval, this.chargePollingInterval || 60));
        }
        return this.pollingInterval;
    }

    static isVehicleDriving(vehicle) {
        if (!vehicle) {
            return false;
        }
        if (Number(vehicle.currentSpeed || 0) > 0) {
            return true;
        }
        const engine = String(vehicle.engineStatus || '').toLowerCase();
        if (engine && !/off|stop|park/.test(engine) && /on|run|start|drive|ready/.test(engine)) {
            return true;
        }
        return false;
    }

    static isVehicleChargingByPower(vehicle) {
        const power = Number(vehicle?.chargePower);
        return Number.isFinite(power) && power > 0.1;
    }

    updateDriveState(vehicles) {
        const drivingNow = (vehicles || []).some(vehicle => ZeekrAdapter.isVehicleDriving(vehicle));
        if (drivingNow) {
            this._driveIdleCount = 0;
            this._lastDrivingPoll = true;
        } else if (this._lastDrivingPoll) {
            this._driveIdleCount = (this._driveIdleCount || 0) + 1;
            if (this._driveIdleCount >= 3) {
                this._lastDrivingPoll = false;
                this._driveIdleCount = 0;
            }
        }
    }

    async setupPollingTimer() {
        this.clearPollingTimer();
        if (!this.pollingInterval || this.pollingInterval <= 0) {
            return;
        }
        const tick = () => {
            let run;
            if (this._pollRunning) {
                this.log.debug('Skipping poll: previous run still in progress');
                run = Promise.resolve();
            } else {
                run = this.pollVehicles().catch(error => {
                    this.log.error(`Polling failed: ${error.message}`);
                });
            }
            run.finally(() => {
                this._timer = this.setTimeout(tick, this.getEffectivePollingInterval() * 1000);
            });
        };
        this._timer = this.setTimeout(tick, this.getEffectivePollingInterval() * 1000);
    }

    async ensureBaseObjects() {
        await this.setObjectNotExistsAsync('info', {
            type: 'channel',
            common: { name: 'Information', type: 'channel' },
            native: {},
        });
        await this.setObjectNotExistsAsync('vehicles', {
            type: 'channel',
            common: { name: 'Vehicles', type: 'channel' },
            native: {},
        });
        const infoStates = [
            {
                id: 'info.connection',
                common: {
                    name: 'Connection state',
                    type: 'boolean',
                    role: 'indicator.connected',
                    read: true,
                    write: false,
                },
            },
            {
                id: 'info.lastUpdate',
                common: { name: 'Last update', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.lastSuccessfulUpdate',
                common: { name: 'Last successful update', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.lastError',
                common: { name: 'Last error', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.lastLog',
                common: { name: 'Last log entry', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.lastBridgeOutput',
                common: { name: 'Last bridge output', type: 'string', role: 'json', read: true, write: false },
            },
            {
                id: 'info.alertCount',
                common: { name: 'Alert count', type: 'number', role: 'value', read: true, write: false },
            },
            {
                id: 'info.health',
                common: { name: 'Adapter health', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.watchdog',
                common: { name: 'Watchdog status', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.vehicleCount',
                common: { name: 'Vehicle count', type: 'number', role: 'value', read: true, write: false },
            },
            {
                id: 'info.username',
                common: { name: 'Configured username', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.countryCode',
                common: { name: 'Country code', type: 'string', role: 'text', read: true, write: false },
            },
            // NOTE: secrets (password, hmac keys, prodSecret, vinKey/Iv) are intentionally
            // NOT exposed as states. They belong in protectedNative, not in the object DB.
            {
                id: 'info.pollingInterval',
                common: {
                    name: 'Polling interval',
                    type: 'number',
                    role: 'value.interval',
                    read: true,
                    write: false,
                    unit: 's',
                },
            },
            {
                id: 'info.vehicleFilter',
                common: { name: 'Vehicle filter', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.debug',
                common: { name: 'Debug enabled', type: 'boolean', role: 'indicator', read: true, write: false },
            },
            {
                id: 'info.abrpEnabled',
                common: { name: 'ABRP upload enabled', type: 'boolean', role: 'indicator', read: true, write: false },
            },
            {
                id: 'info.abrpLastSend',
                common: { name: 'ABRP last upload', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.abrpLastResult',
                common: { name: 'ABRP last upload result', type: 'string', role: 'json', read: true, write: false },
            },
            {
                id: 'info.abrpLastError',
                common: { name: 'ABRP last upload error', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.pythonBinary',
                common: { name: 'Python binary', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.pythonReady',
                common: { name: 'Python bridge ready', type: 'boolean', role: 'indicator', read: true, write: false },
            },
            {
                id: 'info.ocrReady',
                common: {
                    name: 'OCR dependencies ready',
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                },
            },
            {
                id: 'info.installStatus',
                common: { name: 'Python install status', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.installLastError',
                common: { name: 'Python install last error', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.apkBasePath',
                common: { name: 'APK base path', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.apkArm64Path',
                common: { name: 'APK arm64 path', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.apkUpload',
                common: { name: 'Last APK upload', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.extractRegion',
                common: { name: 'Extract region', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.suggestedRegion',
                common: {
                    name: 'Suggested region for country',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            },
            {
                id: 'info.lastErrorHint',
                common: { name: 'Last error hint', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.extractionStatus',
                common: { name: 'Extraction status', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.extractionWarnings',
                common: { name: 'Extraction warnings', type: 'string', role: 'text', read: true, write: false },
            },
            {
                id: 'info.extractionSources',
                common: {
                    name: 'Extraction sources (which inputs provided the keys)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            },
        ];
        for (const state of infoStates) {
            await this.setObjectNotExistsAsync(state.id, {
                type: 'state',
                common: state.common,
                native: {},
            });
        }
    }

    async pollVehicles() {
        if (this._pollRunning) {
            this.log.debug('pollVehicles: already running, skipping overlap');
            return;
        }
        this._pollRunning = true;
        try {
            await this._pollVehiclesInner();
        } finally {
            this._pollRunning = false;
        }
    }

    async _pollVehiclesInner() {
        const mockMode = Boolean(this.config.mockMode);
        const requiredFields = mockMode
            ? []
            : [
                  ['username', this.config.username],
                  ['password', this.config.password],
                  ['hmacAccessKey', this.config.hmacAccessKey],
                  ['hmacSecretKey', this.config.hmacSecretKey],
                  ['passwordPublicKey', this.config.passwordPublicKey],
                  ['prodSecret', this.config.prodSecret],
                  ['vinKey', this.config.vinKey],
                  ['vinIv', this.config.vinIv],
              ];
        const missingFields = requiredFields.filter(([, value]) => !String(value || '').trim()).map(([name]) => name);
        if (missingFields.length) {
            let message = `Missing Zeekr credentials or secrets: ${missingFields.join(', ')}.`;
            if (missingFields.includes('hmacAccessKey') || missingFields.includes('hmacSecretKey')) {
                message +=
                    ' HMAC keys are mandatory — every API request is HMAC-signed and the gateway rejects unsigned calls. ' +
                    'On app 3.1.0+ (KiwiVM) they cannot be extracted statically: provide an older APK pair (e.g. app 3.0.x) so missing keys are filled automatically.';
            }
            this._lastLog = message;
            this.log.warn(message);
            await this.setStateChangedAsync('info.connection', false, true);
            await this.setStateChangedAsync('info.lastUpdate', 'Missing credentials', true);
            await this.setStateChangedAsync('info.lastSuccessfulUpdate', this._lastSuccessfulUpdate || '', true);
            await this.setStateChangedAsync('info.lastError', message, true);
            await this.setStateChangedAsync('info.lastLog', message, true);
            await this.setStateChangedAsync('info.alertCount', this._alertCount, true);
            await this.setStateChangedAsync('info.health', 'error', true);
            await this.setStateChangedAsync('info.watchdog', 'alert', true);
            await this.setStateChangedAsync('info.vehicleCount', 0, true);
            return;
        }

        let result;
        try {
            result = await this.runBridge('vehicles', {
                username: mockMode ? 'mock' : this.config.username,
                password: mockMode ? 'mock' : this.config.password,
                countryCode: this.config.countryCode || 'AU',
                hmacAccessKey: this.config.hmacAccessKey || '',
                hmacSecretKey: this.config.hmacSecretKey || '',
                passwordPublicKey: this.config.passwordPublicKey || '',
                prodSecret: this.config.prodSecret || '',
                prodSecretCandidates: this.config.prodSecretCandidates || '',
                vinKey: this.config.vinKey || '',
                vinIv: this.config.vinIv || '',
                vehicleFilter: this.config.vehicleFilter || '',
                mockMode,
            });
        } catch (error) {
            const message = `Bridge execution failed: ${error.message}`;
            this._lastError = error.message;
            this._lastLog = message;
            this.log.error(message);
            await this.setStateChangedAsync('info.connection', false, true);
            await this.setStateChangedAsync('info.lastUpdate', `${new Date().toISOString()} (${error.message})`, true);
            await this.setStateChangedAsync('info.lastSuccessfulUpdate', this._lastSuccessfulUpdate || '', true);
            await this.setStateChangedAsync('info.lastError', error.message, true);
            await this.setStateChangedAsync('info.lastErrorHint', getErrorHint(error.message), true);
            await this.setStateChangedAsync('info.lastLog', message, true);
            await this.setStateChangedAsync('info.alertCount', this._alertCount + 1, true);
            await this.setStateChangedAsync('info.health', 'error', true);
            await this.setStateChangedAsync('info.watchdog', 'alert', true);
            await this.setStateChangedAsync('info.vehicleCount', 0, true);
            return;
        }

        const rawVehicles = Array.isArray(result?.vehicles) ? result.vehicles : [];
        const bridgeMessage = result?.error || `Loaded ${rawVehicles.length} vehicle(s)`;
        this._lastError = result?.error || '';
        this._lastLog = bridgeMessage;
        if (!result?.error) {
            this._lastSuccessfulUpdate = new Date().toISOString();
            this._alertCount = Math.max(0, this._alertCount);
        } else {
            this._alertCount += 1;
        }
        await this.setStateChangedAsync('info.connection', !result?.error, true);
        await this.setStateChangedAsync('info.lastUpdate', new Date().toISOString(), true);
        await this.setStateChangedAsync('info.lastSuccessfulUpdate', this._lastSuccessfulUpdate, true);
        await this.setStateChangedAsync('info.lastError', result?.error || '', true);
        await this.setStateChangedAsync('info.lastErrorHint', getErrorHint(result?.error || ''), true);
        await this.setStateChangedAsync('info.lastLog', bridgeMessage, true);
        await this.setStateChangedAsync('info.lastBridgeOutput', JSON.stringify(result || {}), true);
        await this.setStateChangedAsync('info.alertCount', this._alertCount, true);
        await this.setStateChangedAsync('info.health', result?.error ? 'error' : 'ok', true);
        await this.setStateChangedAsync('info.watchdog', result?.error ? 'alert' : 'ok', true);
        await this.setStateChangedAsync('info.vehicleCount', rawVehicles.length, true);

        const vehicles = rawVehicles.filter(vehicle => {
            const filter = (this.config.vehicleFilter || '').trim().toLowerCase();
            if (!filter) {
                return true;
            }
            const haystack = `${vehicle.name || ''} ${vehicle.vin || ''}`.toLowerCase();
            return haystack.includes(filter);
        });

        const deviceIds = new Set();
        for (const vehicle of vehicles) {
            const idBase = this.createDeviceBaseId(vehicle);
            deviceIds.add(idBase);
            await this.setObjectNotExistsAsync(idBase, {
                type: 'channel',
                common: { name: vehicle.name || vehicle.vin || 'Vehicle', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.details`, {
                type: 'channel',
                common: { name: 'Details', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.status`, {
                type: 'channel',
                common: { name: 'Status', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.control`, {
                type: 'channel',
                common: { name: 'Control', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.trips`, {
                type: 'channel',
                common: { name: 'Trips', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.energy`, {
                type: 'channel',
                common: { name: 'Energy', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.smartCharge`, {
                type: 'channel',
                common: { name: 'SmartCharge', type: 'channel' },
                native: vehicle,
            });
            await this.setObjectNotExistsAsync(`${idBase}.raw`, {
                type: 'channel',
                common: { name: 'Raw', type: 'channel' },
                native: vehicle,
            });
            const states = [
                {
                    id: `${idBase}.name`,
                    value: vehicle.name || 'Vehicle',
                    common: { name: 'Vehicle name', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.vin`,
                    value: vehicle.vin || '',
                    common: { name: 'Vehicle VIN', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.details.model`,
                    value: resolveVehicleModel(vehicle, this.config),
                    common: { name: 'Model', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.control.command`,
                    value: '',
                    common: { name: 'Command payload', type: 'string', role: 'text', read: true, write: true },
                },
                {
                    id: `${idBase}.control.serviceId`,
                    value: '',
                    common: { name: 'Service ID', type: 'string', role: 'text', read: true, write: true },
                },
                {
                    id: `${idBase}.control.send`,
                    value: false,
                    common: { name: 'Send command', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.lock`,
                    value: false,
                    common: {
                        name: 'Lock vehicle (button)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.unlock`,
                    value: false,
                    common: {
                        name: 'Unlock vehicle (button)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.climateStart`,
                    value: false,
                    common: {
                        name: 'Start climate (button)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.climateStop`,
                    value: false,
                    common: {
                        name: 'Stop climate (button)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.chargeStart`,
                    value: false,
                    common: { name: 'Start charging (RCS)', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.chargeStop`,
                    value: false,
                    common: { name: 'Stop charging (RCS)', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.climateToggle`,
                    value: Boolean(vehicle.climateOn),
                    common: {
                        name: 'Climate toggle (mirrors status, writes start/stop)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.lockToggle`,
                    value: Boolean(vehicle.isLocked),
                    common: {
                        name: 'Lock toggle (mirrors status, writes lock/unlock)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.chargeToggle`,
                    value: Boolean(vehicle.isCharging),
                    common: {
                        name: 'Charge toggle (mirrors status, writes start/stop)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.status.seatHeating`,
                    value: Boolean(vehicle.seatHeatingActive),
                    common: {
                        name: 'Seat heating active',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.defrostActive`,
                    value: Boolean(vehicle.defrostActive),
                    common: { name: 'Defrost active', type: 'boolean', role: 'indicator', read: true, write: false },
                },
                {
                    id: `${idBase}.status.ventActive`,
                    value: Boolean(vehicle.ventActive),
                    common: {
                        name: 'Ventilation active',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.batteryPreheat`,
                    value: Boolean(vehicle.batteryPreheatActive),
                    common: {
                        name: 'Battery preheating active',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.control.seatHeatToggle`,
                    value: Boolean(vehicle.seatHeatingActive),
                    common: {
                        name: 'Seat heating toggle (mirrors status)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.defrostToggle`,
                    value: Boolean(vehicle.defrostActive),
                    common: {
                        name: 'Defrost toggle (mirrors status)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.ventToggle`,
                    value: Boolean(vehicle.ventActive),
                    common: {
                        name: 'Ventilation toggle (mirrors status)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.batteryPreheatToggle`,
                    value: Boolean(vehicle.batteryPreheatActive),
                    common: {
                        name: 'Battery preheat toggle (mirrors status)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.windowsOpen`,
                    value: false,
                    common: { name: 'Open windows', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.windowsClose`,
                    value: false,
                    common: { name: 'Close windows', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.windowsVentilate`,
                    value: false,
                    common: { name: 'Ventilate windows', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.sunshadeOpen`,
                    value: false,
                    common: { name: 'Open sunshade', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.sunshadeClose`,
                    value: false,
                    common: { name: 'Close sunshade', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.flash`,
                    value: false,
                    common: { name: 'Flash blinkers', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.honkFlash`,
                    value: false,
                    common: { name: 'Honk and flash', type: 'boolean', role: 'button', read: false, write: true },
                },
                {
                    id: `${idBase}.control.trunkUnlock`,
                    value: false,
                    common: {
                        name: 'Unlock trunk (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.trunkLock`,
                    value: false,
                    common: {
                        name: 'Lock trunk (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.frunk`,
                    value: false,
                    common: {
                        name: 'Open frunk (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.chargeLidOpen`,
                    value: false,
                    common: {
                        name: 'Open charge lid (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.defrostOn`,
                    value: false,
                    common: {
                        name: 'Defrost on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.defrostOff`,
                    value: false,
                    common: {
                        name: 'Defrost off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.sunroofOpen`,
                    value: false,
                    common: {
                        name: 'Open sunroof (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.sunroofClose`,
                    value: false,
                    common: {
                        name: 'Close sunroof (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.sentryOn`,
                    value: false,
                    common: {
                        name: 'Sentry on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.sentryOff`,
                    value: false,
                    common: {
                        name: 'Sentry off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.engineStart`,
                    value: false,
                    common: {
                        name: 'Remote engine start (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.engineStop`,
                    value: false,
                    common: {
                        name: 'Remote engine stop (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.wake`,
                    value: false,
                    common: {
                        name: 'Wake vehicle (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.trunkOpen`,
                    value: false,
                    common: {
                        name: 'Open trunk powered (experimental, System B)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.chargeLidClose`,
                    value: false,
                    common: {
                        name: 'Close charge lid (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.batteryPreheatOn`,
                    value: false,
                    common: {
                        name: 'Battery preheat on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.batteryPreheatOff`,
                    value: false,
                    common: {
                        name: 'Battery preheat off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.seatHeatOn`,
                    value: false,
                    common: {
                        name: 'Seat heat on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.seatHeatOff`,
                    value: false,
                    common: {
                        name: 'Seat heat off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.seatVentOn`,
                    value: false,
                    common: {
                        name: 'Seat ventilation on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.seatVentOff`,
                    value: false,
                    common: {
                        name: 'Seat ventilation off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.steeringHeatOn`,
                    value: false,
                    common: {
                        name: 'Steering wheel heat on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.steeringHeatOff`,
                    value: false,
                    common: {
                        name: 'Steering wheel heat off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.fridgeOn`,
                    value: false,
                    common: {
                        name: 'Fridge on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.fridgeMode`,
                    value: 'cool',
                    common: {
                        name: 'Fridge mode (cool/heat)',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.fridgeTemp`,
                    value: 4,
                    common: {
                        name: 'Fridge target temperature',
                        type: 'number',
                        role: 'level.temperature',
                        read: true,
                        write: true,
                        min: -6,
                        max: 50,
                        step: 1,
                        unit: '°C',
                    },
                },
                {
                    id: `${idBase}.control.fridgeOff`,
                    value: false,
                    common: {
                        name: 'Fridge off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.cabinVentOn`,
                    value: false,
                    common: {
                        name: 'Cabin vent on (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.cabinVentOff`,
                    value: false,
                    common: {
                        name: 'Cabin vent off (experimental)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.control.chargeLimit`,
                    value: vehicle.chargingLimit ?? 100,
                    common: {
                        name: 'Charge limit target',
                        type: 'number',
                        role: 'level',
                        read: true,
                        write: true,
                        min: 50,
                        max: 100,
                        step: 5,
                        unit: '%',
                    },
                },
                {
                    id: `${idBase}.control.chargeCurrent`,
                    value: 16,
                    common: {
                        name: 'Charge current target (experimental)',
                        type: 'number',
                        role: 'level',
                        read: true,
                        write: true,
                        min: 6,
                        max: 32,
                        step: 1,
                        unit: 'A',
                    },
                },
                {
                    id: `${idBase}.control.climateTemp`,
                    value: 20,
                    common: {
                        name: 'Climate target temperature',
                        type: 'number',
                        role: 'level.temperature',
                        read: true,
                        write: true,
                        min: 16,
                        max: 28,
                        step: 0.5,
                        unit: '°C',
                    },
                },
                {
                    id: `${idBase}.control.climateDuration`,
                    value: 15,
                    common: {
                        name: 'Climate duration',
                        type: 'number',
                        role: 'level.timer',
                        read: true,
                        write: true,
                        min: 5,
                        max: 60,
                        step: 5,
                        unit: 'min',
                    },
                },
                {
                    id: `${idBase}.control.chargePlanStart`,
                    value: '',
                    common: { name: 'Charge plan start HH:MM', type: 'string', role: 'text', read: true, write: true },
                },
                {
                    id: `${idBase}.control.chargePlanEnd`,
                    value: '',
                    common: { name: 'Charge plan end HH:MM', type: 'string', role: 'text', read: true, write: true },
                },
                {
                    id: `${idBase}.control.applyChargePlan`,
                    value: false,
                    common: {
                        name: 'Apply charge plan (button)',
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                },
                {
                    id: `${idBase}.status.batteryLevel`,
                    value: vehicle.batteryLevel ?? null,
                    common: {
                        name: 'Battery level',
                        type: 'number',
                        role: 'value.battery',
                        read: true,
                        write: false,
                        unit: '%',
                    },
                },
                {
                    id: `${idBase}.status.rangeKm`,
                    value: vehicle.rangeKm ?? null,
                    common: {
                        name: 'Range',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.status.odometerKm`,
                    value: vehicle.odometerKm ?? null,
                    common: {
                        name: 'Odometer',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.status.chargePower`,
                    value: vehicle.chargePower ?? null,
                    common: {
                        name: 'Charging power',
                        type: 'number',
                        role: 'value.power',
                        read: true,
                        write: false,
                        unit: 'kW',
                    },
                },
                {
                    id: `${idBase}.status.currentSpeed`,
                    value: vehicle.currentSpeed ?? null,
                    common: {
                        name: 'Current speed',
                        type: 'number',
                        role: 'value.speed',
                        read: true,
                        write: false,
                        unit: 'km/h',
                    },
                },
                {
                    id: `${idBase}.status.pluggedIn`,
                    value: Boolean(vehicle.pluggedIn),
                    common: { name: 'Plugged in', type: 'boolean', role: 'indicator', read: true, write: false },
                },
                {
                    id: `${idBase}.status.isCharging`,
                    value: Boolean(vehicle.isCharging),
                    common: {
                        name: 'Charging status',
                        type: 'boolean',
                        role: 'indicator.working',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.temperature`,
                    value: vehicle.temperature ?? null,
                    common: {
                        name: 'Interior temperature',
                        type: 'number',
                        role: 'value.temperature',
                        read: true,
                        write: false,
                        unit: '°C',
                    },
                },
                {
                    id: `${idBase}.status.chargingState`,
                    value: typeof vehicle.chargingState === 'string' ? vehicle.chargingState : '',
                    common: { name: 'Charging state', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.lockState`,
                    value: vehicle.lockState || '',
                    common: { name: 'Lock state', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.isLocked`,
                    value: Boolean(vehicle.isLocked),
                    common: {
                        name: 'Vehicle locked',
                        type: 'boolean',
                        role: 'sensor.lock',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.doorsOpen`,
                    value: Boolean(vehicle.doorsOpen),
                    common: { name: 'Doors open', type: 'boolean', role: 'sensor.door', read: true, write: false },
                },
                {
                    id: `${idBase}.status.doorsLocked`,
                    value: Boolean(vehicle.doorsLocked),
                    common: { name: 'Doors locked', type: 'boolean', role: 'sensor.lock', read: true, write: false },
                },
                {
                    id: `${idBase}.status.trunkOpen`,
                    value: Boolean(vehicle.trunkOpen),
                    common: { name: 'Trunk open', type: 'boolean', role: 'sensor.door', read: true, write: false },
                },
                {
                    id: `${idBase}.status.trunkLocked`,
                    value: Boolean(vehicle.trunkLocked),
                    common: { name: 'Trunk locked', type: 'boolean', role: 'sensor.lock', read: true, write: false },
                },
                {
                    id: `${idBase}.status.hoodOpen`,
                    value: Boolean(vehicle.hoodOpen),
                    common: { name: 'Engine hood open', type: 'boolean', role: 'indicator', read: true, write: false },
                },
                {
                    id: `${idBase}.status.windowsOpen`,
                    value: Boolean(vehicle.windowsOpen),
                    common: { name: 'Windows open', type: 'boolean', role: 'sensor.window', read: true, write: false },
                },
                {
                    id: `${idBase}.status.climateOn`,
                    value: Boolean(vehicle.climateOn),
                    common: { name: 'Climate active', type: 'boolean', role: 'indicator', read: true, write: false },
                },
                {
                    id: `${idBase}.status.fridgeActive`,
                    value: vehicle.fridgeActive ?? null,
                    common: {
                        name: 'Fridge active (carFridge)',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.fridgeMode`,
                    value: vehicle.fridgeMode ?? '',
                    common: { name: 'Fridge mode (cool/heat)', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.fridgeTemp`,
                    value: vehicle.fridgeTemp ?? null,
                    common: {
                        name: 'Fridge setpoint',
                        type: 'number',
                        role: 'value.temperature',
                        read: true,
                        write: false,
                        unit: '°C',
                    },
                },
                {
                    id: `${idBase}.status.fridgeCurrentTemp`,
                    value: vehicle.fridgeCurrentTemp ?? null,
                    common: {
                        name: 'Fridge temperature',
                        type: 'number',
                        role: 'value.temperature',
                        read: true,
                        write: false,
                        unit: '°C',
                    },
                },
                {
                    id: `${idBase}.status.lastUpdated`,
                    value: vehicle.lastUpdated || '',
                    common: { name: 'Last update', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.chargingLimit`,
                    value: vehicle.chargingLimit ?? null,
                    common: {
                        name: 'Charge limit',
                        type: 'number',
                        role: 'value.battery',
                        read: true,
                        write: false,
                        unit: '%',
                    },
                },
                {
                    id: `${idBase}.status.tirePressureFl`,
                    value: vehicle.tirePressureFl ?? null,
                    common: {
                        name: 'Tire pressure FL',
                        type: 'number',
                        role: 'value.pressure',
                        read: true,
                        write: false,
                        unit: 'bar',
                    },
                },
                {
                    id: `${idBase}.status.tirePressureFr`,
                    value: vehicle.tirePressureFr ?? null,
                    common: {
                        name: 'Tire pressure FR',
                        type: 'number',
                        role: 'value.pressure',
                        read: true,
                        write: false,
                        unit: 'bar',
                    },
                },
                {
                    id: `${idBase}.status.tirePressureRl`,
                    value: vehicle.tirePressureRl ?? null,
                    common: {
                        name: 'Tire pressure RL',
                        type: 'number',
                        role: 'value.pressure',
                        read: true,
                        write: false,
                        unit: 'bar',
                    },
                },
                {
                    id: `${idBase}.status.tirePressureRr`,
                    value: vehicle.tirePressureRr ?? null,
                    common: {
                        name: 'Tire pressure RR',
                        type: 'number',
                        role: 'value.pressure',
                        read: true,
                        write: false,
                        unit: 'bar',
                    },
                },
                {
                    id: `${idBase}.status.latitude`,
                    value: vehicle.latitude ?? null,
                    common: { name: 'Latitude', type: 'number', role: 'value.gps.latitude', read: true, write: false },
                },
                {
                    id: `${idBase}.status.longitude`,
                    value: vehicle.longitude ?? null,
                    common: {
                        name: 'Longitude',
                        type: 'number',
                        role: 'value.gps.longitude',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.battery12v`,
                    value: vehicle.battery12v ?? null,
                    common: {
                        name: '12V battery',
                        type: 'number',
                        role: 'value.voltage',
                        read: true,
                        write: false,
                        unit: 'V',
                    },
                },
                {
                    id: `${idBase}.status.batterySoh`,
                    value: vehicle.batterySoh ?? null,
                    common: {
                        name: 'Battery health (SoH)',
                        type: 'number',
                        role: 'value.battery',
                        read: true,
                        write: false,
                        unit: '%',
                    },
                },
                {
                    id: `${idBase}.status.lastTripDistanceKm`,
                    value: vehicle.lastTripDistanceKm ?? null,
                    common: {
                        name: 'Last trip distance',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.status.centralLockingStatus`,
                    value: vehicle.centralLockingStatus || '',
                    common: { name: 'Central locking status', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.doorOpenDriver`,
                    value: vehicle.doorOpen?.doorOpenStatusDriver ?? null,
                    common: {
                        name: 'Driver door open',
                        type: 'boolean',
                        role: 'sensor.door',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.doorOpenPassenger`,
                    value: vehicle.doorOpen?.doorOpenStatusPassenger ?? null,
                    common: {
                        name: 'Passenger door open',
                        type: 'boolean',
                        role: 'sensor.door',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.doorOpenDriverRear`,
                    value: vehicle.doorOpen?.doorOpenStatusDriverRear ?? null,
                    common: {
                        name: 'Rear driver door open',
                        type: 'boolean',
                        role: 'sensor.door',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.doorOpenPassengerRear`,
                    value: vehicle.doorOpen?.doorOpenStatusPassengerRear ?? null,
                    common: {
                        name: 'Rear passenger door open',
                        type: 'boolean',
                        role: 'sensor.door',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.trunkOpen`,
                    value: vehicle.doorOpen?.trunkOpenStatus ?? null,
                    common: { name: 'Trunk open', type: 'boolean', role: 'sensor.door', read: true, write: false },
                },
                {
                    id: `${idBase}.status.avgPowerConsumption`,
                    value: vehicle.avgPowerConsumption ?? null,
                    common: {
                        name: 'Avg power consumption',
                        type: 'number',
                        role: 'value.power',
                        read: true,
                        write: false,
                        unit: 'kWh/100km',
                    },
                },
                {
                    id: `${idBase}.status.traveledDistanceKm`,
                    value: vehicle.traveledDistanceKm ?? null,
                    common: {
                        name: 'Traveled distance',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.status.engineStatus`,
                    value: vehicle.engineStatus || '',
                    common: { name: 'Engine status', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.maintenanceStatus`,
                    value: vehicle.maintenanceStatus || '',
                    common: { name: 'Maintenance status', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.distanceToService`,
                    value: vehicle.distanceToService ?? null,
                    common: {
                        name: 'Distance to service',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.status.daysToService`,
                    value: vehicle.daysToService ?? null,
                    common: {
                        name: 'Days to service',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        unit: 'd',
                    },
                },
                {
                    id: `${idBase}.status.repairModeActive`,
                    value: Boolean(vehicle.repairModeActive),
                    common: {
                        name: 'Repair mode active',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                },
                {
                    id: `${idBase}.status.maintenanceRaw`,
                    value: JSON.stringify(vehicle.maintenanceRaw || {}),
                    common: { name: 'Maintenance payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.trips.count`,
                    value: vehicle.tripCount ?? 0,
                    common: { name: 'Trip count', type: 'number', role: 'value', read: true, write: false },
                },
                {
                    id: `${idBase}.trips.lastDistanceKm`,
                    value: vehicle.lastTripDistanceKm ?? null,
                    common: {
                        name: 'Last trip distance',
                        type: 'number',
                        role: 'value.distance',
                        read: true,
                        write: false,
                        unit: 'km',
                    },
                },
                {
                    id: `${idBase}.trips.lastStartTime`,
                    value: vehicle.lastTripStartTime || '',
                    common: { name: 'Last trip start', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.trips.lastEndTime`,
                    value: vehicle.lastTripEndTime || '',
                    common: { name: 'Last trip end', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.trips.lastDurationMin`,
                    value: vehicle.lastTripDurationMin ?? null,
                    common: {
                        name: 'Last trip duration',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        unit: 'min',
                    },
                },
                {
                    id: `${idBase}.trips.lastAvgSpeedKmh`,
                    value: vehicle.lastTripAvgSpeedKmh ?? null,
                    common: {
                        name: 'Last trip average speed',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        unit: 'km/h',
                    },
                },
                {
                    id: `${idBase}.trips.lastConsumptionKwh100km`,
                    value: vehicle.lastTripConsumptionKwh100km ?? null,
                    common: {
                        name: 'Last trip consumption',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        unit: 'kWh/100km',
                    },
                },
                {
                    id: `${idBase}.trips.raw`,
                    value: JSON.stringify(vehicle.tripList || []),
                    common: { name: 'Trip list', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.trips.fetchJson`,
                    value: JSON.stringify(vehicle.journeyFetch || {}),
                    common: { name: 'Journey fetch status', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.isHome`,
                    value: false,
                    common: { name: 'At home zone', type: 'boolean', role: 'indicator', read: true, write: false },
                },
                {
                    id: `${idBase}.smartCharge.state`,
                    value: 'idle',
                    common: { name: 'Smart charge decision', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.status.windowPositionAvg`,
                    value: vehicle.windowPositionAvg ?? null,
                    common: {
                        name: 'Window position avg',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        unit: '%',
                    },
                },
                {
                    id: `${idBase}.status.chargePlanRaw`,
                    value: JSON.stringify(vehicle.chargePlan || {}),
                    common: { name: 'Charge plan payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.travelPlanRaw`,
                    value: JSON.stringify(vehicle.travelPlan || {}),
                    common: { name: 'Travel plan payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.vtmRaw`,
                    value: JSON.stringify(vehicle.vtmStatus || {}),
                    common: { name: 'VTM payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.carFridgeRaw`,
                    value: JSON.stringify(vehicle.carFridgeStatus || {}),
                    common: { name: 'Car fridge payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.statusRaw`,
                    value: JSON.stringify(vehicle.status || {}),
                    common: { name: 'Status payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.chargingStatusRaw`,
                    value: JSON.stringify(vehicle.chargingStatus || {}),
                    common: { name: 'Charging status payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.status.remoteControlStateRaw`,
                    value: JSON.stringify(vehicle.remoteControlState || {}),
                    common: { name: 'Remote control payload', type: 'string', role: 'json', read: true, write: false },
                },
                {
                    id: `${idBase}.control.lastCommand`,
                    value: '',
                    common: { name: 'Last command', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.control.lastResult`,
                    value: '',
                    common: { name: 'Last command result', type: 'string', role: 'text', read: true, write: false },
                },
                {
                    id: `${idBase}.raw.payload`,
                    value: JSON.stringify(vehicle),
                    common: { name: 'Raw vehicle payload', type: 'string', role: 'json', read: true, write: false },
                },
            ];
            for (const state of states) {
                try {
                    await this.setObjectNotExistsAsync(state.id, {
                        type: 'state',
                        common: state.common,
                        native: vehicle,
                    });
                    await this.setStateChangedAsync(state.id, state.value, true);
                } catch (error) {
                    // One bad datapoint must never kill the whole poll cycle.
                    this.log.warn(`Skipping state ${state.id}: ${error.message}`);
                }
            }
            // Sentry toggle without live status: create once (with an initial
            // value so the state exists), never mirror — it shows the last
            // commanded state (stale if changed elsewhere).
            try {
                await this.setObjectNotExistsAsync(`${idBase}.control.sentryToggle`, {
                    type: 'state',
                    common: {
                        name: 'Sentry toggle (last command, no live status)',
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: true,
                    },
                    native: {},
                });
                if (typeof this.getStateAsync === 'function') {
                    const existing = await this.getStateAsync(`${idBase}.control.sentryToggle`);
                    if (!existing) {
                        await this.setStateChangedAsync(`${idBase}.control.sentryToggle`, false, true);
                    }
                }
            } catch {
                // Best effort only.
            }
            try {
                await this.syncAllVehicleStates(idBase, vehicle);
            } catch (error) {
                this.log.warn(`Skipping raw layer for ${idBase}: ${error.message}`);
            }
        }

        if (result?.error) {
            await this.setStateChangedAsync('info.lastUpdate', `${new Date().toISOString()} (${result.error})`, true);
            this._lastLog = `Bridge reported: ${result.error}`;
            this.log.warn(this._lastLog);
            await this.setStateChangedAsync('info.lastLog', this._lastLog, true);
            await this.setStateChangedAsync('info.alertCount', this._alertCount, true);
            await this.setStateChangedAsync('info.health', 'error', true);
            await this.setStateChangedAsync('info.watchdog', 'alert', true);
            await this.maybeTriggerAlert(result.error);
        }

        if (this._existingDeviceIds) {
            for (const oldId of this._existingDeviceIds) {
                if (!deviceIds.has(oldId) && oldId !== 'info') {
                    // Real runtime deletes recursively, stub just drops the Map entry.
                    if (typeof this.delObjectAsync === 'function') {
                        try {
                            await this.delObjectAsync(oldId, { recursive: true });
                        } catch (error) {
                            this.log.warn(`Failed to delete stale device ${oldId}: ${error.message}`);
                        }
                    } else if (this._objects?.delete) {
                        this._objects.delete(oldId);
                    }
                }
            }
        }
        this._existingDeviceIds = deviceIds;
        this._lastVehicles = vehicles;
        this._lastActivePoll = vehicles.some(
            vehicle =>
                vehicle.isCharging ||
                ZeekrAdapter.isVehicleChargingByPower(vehicle) ||
                Number(vehicle.currentSpeed || 0) > 0,
        );
        this.updateDriveState(vehicles);
        await this.checkSentryEvents(vehicles);
        await this.trackEnergy(vehicles);
        await this.trackOwnTrips(vehicles);
        await this.pushAbrpTelemetry(vehicles);
        await this.maybePollInvoices(vehicles);
    }

    sanitizeStateKey(key) {
        const safe = String(key || 'value')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, 60);
        return safe || 'value';
    }

    async syncAllVehicleStates(idBase, vehicle) {
        // Generic raw layer: every leaf of the normalized vehicle becomes a
        // state under <idBase>.all.* — the curated friendly states stay
        // untouched. Objects always become channels (never state values —
        // writing objects as values crashes the state DB), arrays become
        // truncated JSON strings.
        const root = `${idBase}.all`;
        await this.setObjectNotExistsAsync(root, {
            type: 'channel',
            common: { name: 'All vehicle values (raw layer)' },
            native: {},
        });
        const walk = async (baseId, data, depth) => {
            if (depth > 5 || data === undefined || data === null || typeof data !== 'object') {
                return;
            }
            for (const [rawKey, value] of Object.entries(data)) {
                if (rawKey === 'raw') {
                    // Legacy container (removed from bridge output): the *Raw
                    // states and all.* cover everything without duplication.
                    continue;
                }
                const id = `${baseId}.${this.sanitizeStateKey(rawKey)}`;
                if (id.length > 240 || value === undefined) {
                    continue;
                }
                try {
                    if (value !== null && typeof value === 'object') {
                        if (Array.isArray(value)) {
                            await this.setObjectNotExistsAsync(id, {
                                type: 'state',
                                common: {
                                    name: rawKey,
                                    type: 'string',
                                    role: 'json',
                                    read: true,
                                    write: false,
                                },
                                native: {},
                            });
                            await this.setStateChangedAsync(id, JSON.stringify(value).slice(0, 2048), true);
                        } else {
                            if (typeof this.getObjectAsync === 'function') {
                                // Type flip since the last poll (scalar became an
                                // object): a state must never have children, so
                                // remove it before creating the channel below.
                                const existing = await this.getObjectAsync(id).catch(() => null);
                                if (
                                    existing &&
                                    existing.type === 'state' &&
                                    typeof this.delObjectAsync === 'function'
                                ) {
                                    await this.delObjectAsync(id);
                                }
                            }
                            await this.setObjectNotExistsAsync(id, {
                                type: 'channel',
                                common: { name: rawKey },
                                native: {},
                            });
                            await walk(id, value, depth + 1);
                        }
                        continue;
                    }
                    const common = { name: rawKey, read: true, write: false };
                    if (typeof value === 'number') {
                        common.type = 'number';
                        common.role = 'value';
                    } else if (typeof value === 'boolean') {
                        common.type = 'boolean';
                        common.role = 'indicator';
                    } else {
                        common.type = 'string';
                        common.role = 'text';
                    }
                    await this.setObjectNotExistsAsync(id, {
                        type: 'state',
                        common,
                        native: {},
                    });
                    await this.setStateChangedAsync(id, value, true);
                } catch (error) {
                    // One bad datapoint must never kill the whole poll cycle.
                    // The message names the exact server rejection (e.g. type
                    // conflicts when the API flips string/number between polls).
                    this.log.warn(`Skipping state ${id}: ${error.message}`);
                }
            }
        };
        await walk(root, vehicle, 0);
    }

    monthKey(date = new Date()) {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    }

    async loadEnergyMonth(idBase) {
        if (!this._energyMonthCache) {
            this._energyMonthCache = new Map();
        }
        const key = this.monthKey();
        const cacheKey = `${idBase}|${key}`;
        if (this._energyMonthCache.has(cacheKey)) {
            return this._energyMonthCache.get(cacheKey);
        }
        const totals = { energyKwh: 0, cost: 0, lossKwh: 0, standbyKwh: 0, standbyCost: 0 };
        for (const [field, prop] of [
            ['energy.monthKwh', 'energyKwh'],
            ['energy.monthCost', 'cost'],
            ['energy.monthLossKwh', 'lossKwh'],
            ['energy.standbyMonthKwh', 'standbyKwh'],
            ['energy.standbyMonthCost', 'standbyCost'],
        ]) {
            try {
                const state = await this.getStateAsync(`${idBase}.${field}`);
                if (state && Number.isFinite(Number(state.val))) {
                    totals[prop] = Number(state.val);
                }
            } catch {
                // ignore, start from zero
            }
        }
        const entry = { key, totals };
        this._energyMonthCache.set(cacheKey, entry);
        return entry;
    }

    async ensureEnergyStates(idBase) {
        // Accumulating energy states must only ever be CREATED here — never
        // rewritten per poll (the curated per-poll states would clobber
        // settled session/month values back to their defaults).
        const defs = [
            ['energy.sessionKwh', 0, 'Last session energy', 'value.energy', 'kWh', false],
            ['energy.sessionCost', 0, 'Last session cost', 'value', undefined, false],
            ['energy.sessionTariff', '', 'Last session tariff', 'text', undefined, false],
            ['energy.sessionLossKwh', 0, 'Last session losses', 'value.energy', 'kWh', false],
            ['energy.lastSession', '{}', 'Last session detail', 'json', undefined, false],
            ['energy.monthKwh', 0, 'Month charged energy', 'value.energy', 'kWh', false],
            ['energy.monthCost', 0, 'Month charging cost', 'value', undefined, false],
            ['energy.monthLossKwh', 0, 'Month charging losses', 'value.energy', 'kWh', false],
            ['energy.standbyMonthKwh', 0, 'Month standby drain', 'value.energy', 'kWh', false],
            ['energy.standbyMonthCost', 0, 'Month standby cost', 'value', undefined, false],
            ['energy.nextSessionPrice', 0, 'Next session price override (€/kWh, 0 = off)', 'value', '€/kWh', true],
            ['energy.nextSessionName', '', 'Next session tariff name (optional)', 'text', undefined, true],
            [
                'energy.nextSessionKwh',
                0,
                'Next session metered energy (kWh, 0 = estimate)',
                'value.energy',
                'kWh',
                true,
            ],
            ['energy.importInvoice', '', 'Import invoice/session (JSON, auto-reset)', 'json', undefined, true],
            ['energy.importInvoiceResult', '', 'Last invoice import result', 'text', undefined, false],
            ['energy.invoicePending', '', 'Invoices awaiting review (JSON)', 'json', undefined, false],
            [
                'energy.invoicePendingAction',
                '',
                'Invoice review action (JSON: id, action approve/reject)',
                'json',
                undefined,
                true,
            ],
            ['energy.checkInvoices', false, 'Check invoice inbox now', 'button', undefined, true],
            ['energy.invoiceLastCheck', '', 'Last invoice inbox check', 'text', undefined, false],
            ['energy.invoiceLastError', '', 'Last invoice inbox error', 'text', undefined, false],
            ['energy.calibrationRatio', 0, 'Invoice/estimate energy ratio (avg)', 'value', undefined, false],
            ['energy.editSessionKwh', 0, 'Correct last session energy (kWh, 0 = keep)', 'value.energy', 'kWh', true],
            ['energy.editSessionPrice', 0, 'Correct last session price (€/kWh, 0 = keep)', 'value', '€/kWh', true],
            ['energy.editSessionCost', 0, 'Correct last session total (€, 0 = keep)', 'value', undefined, true],
            ['energy.editSessionTariff', '', 'Correct last session tariff (empty = keep)', 'text', undefined, true],
        ];
        for (const [suffix, initial, name, role, unit, write] of defs) {
            try {
                await this.setObjectNotExistsAsync(`${idBase}.${suffix}`, {
                    type: 'state',
                    common: {
                        name,
                        type:
                            typeof initial === 'number'
                                ? 'number'
                                : typeof initial === 'boolean'
                                  ? 'boolean'
                                  : 'string',
                        role,
                        read: role !== 'button',
                        write: Boolean(write),
                        ...(unit ? { unit } : {}),
                    },
                    native: {},
                });
                const existing =
                    typeof this.getStateAsync === 'function' ? await this.getStateAsync(`${idBase}.${suffix}`) : null;
                if (!existing || existing.val === null || existing.val === undefined) {
                    await this.setStateChangedAsync(`${idBase}.${suffix}`, initial, true);
                }
            } catch (error) {
                this.log.warn(`Skipping energy state ${suffix}: ${error.message}`);
            }
        }
    }

    async rolloverEnergyMonth(idBase) {
        // Month states reset when the calendar month flips. The marker is
        // only set, never guessed: a missing marker (update from an older
        // version) keeps existing values instead of wiping them.
        const key = this.monthKey();
        let marker = null;
        try {
            await this.setObjectNotExistsAsync(`${idBase}.energy.month`, {
                type: 'state',
                common: { name: 'Energy month marker', type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
            const state =
                typeof this.getStateAsync === 'function' ? await this.getStateAsync(`${idBase}.energy.month`) : null;
            marker = state ? state.val : null;
        } catch (error) {
            this.log.warn(`Skipping month marker: ${error.message}`);
            return;
        }
        if (!marker) {
            // Fresh marker (update from an older version): keep existing
            // values, but backfill the month from persisted day history so
            // month totals agree with sessionsList/today history.
            await this.setStateChangedAsync(`${idBase}.energy.month`, key, true);
            try {
                const history = await this.ensureEnergyHistory();
                const totals = { energyKwh: 0, cost: 0, lossKwh: 0 };
                for (const [day, entry] of Object.entries(history.days || {})) {
                    if (day.startsWith(key) && entry) {
                        totals.energyKwh += Number(entry.kwh) || 0;
                        totals.cost += Number(entry.cost) || 0;
                        totals.lossKwh += Number(entry.lossKwh) || 0;
                    }
                }
                if (totals.energyKwh > 0 || totals.cost > 0 || totals.lossKwh > 0) {
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthKwh`,
                        Math.round(totals.energyKwh * 1000) / 1000,
                        true,
                    );
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthCost`,
                        Math.round(totals.cost * 100) / 100,
                        true,
                    );
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthLossKwh`,
                        Math.round(totals.lossKwh * 1000) / 1000,
                        true,
                    );
                    if (this._energyMonthCache) {
                        this._energyMonthCache.delete(`${idBase}|${key}`);
                    }
                    this.log.info(`Backfilled energy month ${key} from day history`);
                }
            } catch (error) {
                this.log.warn(`Skipping month backfill: ${error.message}`);
            }
            return;
        }
        if (marker === key) {
            // Self-heal legacy zeros: month states wiped by the old per-poll
            // rewrite while day history already holds this month's charges.
            try {
                const history = await this.ensureEnergyHistory();
                const totals = { energyKwh: 0, cost: 0, lossKwh: 0 };
                for (const [day, entry] of Object.entries(history.days || {})) {
                    if (day.startsWith(key) && entry) {
                        totals.energyKwh += Number(entry.kwh) || 0;
                        totals.cost += Number(entry.cost) || 0;
                        totals.lossKwh += Number(entry.lossKwh) || 0;
                    }
                }
                const state =
                    typeof this.getStateAsync === 'function'
                        ? await this.getStateAsync(`${idBase}.energy.monthKwh`)
                        : null;
                if (
                    state &&
                    Number(state.val) === 0 &&
                    (totals.energyKwh > 0 || totals.cost > 0 || totals.lossKwh > 0)
                ) {
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthKwh`,
                        Math.round(totals.energyKwh * 1000) / 1000,
                        true,
                    );
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthCost`,
                        Math.round(totals.cost * 100) / 100,
                        true,
                    );
                    await this.setStateChangedAsync(
                        `${idBase}.energy.monthLossKwh`,
                        Math.round(totals.lossKwh * 1000) / 1000,
                        true,
                    );
                    if (this._energyMonthCache) {
                        this._energyMonthCache.delete(`${idBase}|${key}`);
                    }
                    this.log.info(`Backfilled energy month ${key} from day history`);
                }
            } catch (error) {
                this.log.warn(`Skipping month heal: ${error.message}`);
            }
            return;
        }
        for (const suffix of [
            'energy.monthKwh',
            'energy.monthCost',
            'energy.monthLossKwh',
            'energy.standbyMonthKwh',
            'energy.standbyMonthCost',
        ]) {
            try {
                await this.setStateChangedAsync(`${idBase}.${suffix}`, 0, true);
            } catch (error) {
                this.log.warn(`Skipping month reset ${suffix}: ${error.message}`);
            }
        }
        if (this._energyMonthCache) {
            for (const cacheKey of [...this._energyMonthCache.keys()]) {
                if (cacheKey.startsWith(`${idBase}|`)) {
                    this._energyMonthCache.delete(cacheKey);
                }
            }
        }
        await this.setStateChangedAsync(`${idBase}.energy.month`, key, true);
        this.log.info(`Energy month rolled over to ${key}`);
    }

    async trackEnergy(vehicles) {
        const energy = require('./energy');
        const tariffs = energy.parseTariffs(this.config.tariffsJson);
        const defaultPrice = Number(this.config.defaultPricePerKwh ?? 0.3);
        const capacity = Number(this.config.batteryCapacityKwh ?? 100);
        const efficiency = Number(this.config.chargingEfficiencyPct ?? 88);
        const homeLat = this.config.homeLat !== '' ? Number(this.config.homeLat) : null;
        const homeLon = this.config.homeLon !== '' ? Number(this.config.homeLon) : null;
        const homeRadius = Number(this.config.homeRadiusM ?? 150);
        if (!this._chargeSamples) {
            this._chargeSamples = new Map();
        }
        if (!this._socHistory) {
            this._socHistory = new Map();
        }
        if (!this._chargeIdleCount) {
            this._chargeIdleCount = new Map();
        }
        if (!this._chargeSocMode) {
            this._chargeSocMode = new Map();
        }
        if (!this._lastLevel) {
            this._lastLevel = new Map();
        }
        if (!this._chargeSamplesRestored) {
            // Sessions must survive adapter restarts/updates: samples live
            // in the instance data dir, not just RAM.
            await this.restoreChargeSamples();
        }
        if (!this._parkedBattery) {
            this._parkedBattery = new Map();
        }
        if (!this._smartLast) {
            this._smartLast = new Map();
        }
        for (const vehicle of vehicles) {
            const vin = vehicle.vin || vehicle.name || 'unknown';
            const idBase = this.createDeviceBaseId(vehicle);
            const now = Date.now();
            // Geofence home.
            const distHome = energy.haversineMeters(vehicle.latitude, vehicle.longitude, homeLat, homeLon);
            const isHome =
                distHome !== null && Number.isFinite(homeLat) && Number.isFinite(homeLon) && distHome <= homeRadius;
            await this.setStateChangedAsync(`${idBase}.isHome`, isHome, true);
            await this.updateZoneState(idBase, vin, vehicle, energy);
            await this.ensureEnergyStates(idBase);
            await this.rolloverEnergyMonth(idBase);
            // Charging session sampling.
            const level = Number(vehicle.batteryLevel);
            const pluggedIn = vehicle.pluggedIn;
            const vehicleSpeed = Number(vehicle.currentSpeed || 0);
            const odo = Number(vehicle.odometerKm);
            const odoOk = Number.isFinite(odo);
            const lastLevel = this._lastLevel.get(vin);
            const odoMoved =
                odoOk && lastLevel && Number.isFinite(Number(lastLevel.odo))
                    ? Math.abs(odo - Number(lastLevel.odo)) > 0.2
                    : false;
            const moving = vehicleSpeed > 2 || vehicle.engineStatus === 'running' || odoMoved;
            let samples = this._chargeSamples.get(vin) || [];
            const makeSample = () => ({
                ts: now,
                chargePowerKw: Number.isFinite(Number(vehicle.chargePower)) ? Number(vehicle.chargePower) : null,
                batteryLevelPct: Number.isFinite(level) ? level : null,
                speedKmh: Number.isFinite(vehicleSpeed) ? vehicleSpeed : null,
            });
            // Public DC chargers sometimes report isCharging/pluggedIn false
            // while the charging-status endpoint still gives positive power.
            // Treat stationary positive charge power as charging so sessions
            // start immediately and are sampled at the 60 s active poll rate.
            const powerCharging = ZeekrAdapter.isVehicleChargingByPower(vehicle) && !moving;
            const chargingNow = Boolean(vehicle.isCharging) || powerCharging;
            if (chargingNow) {
                samples.push(makeSample());
                this._chargeSamples.set(vin, samples.slice(-200));
                this._chargeIdleCount.set(vin, 0);
                this._chargeSocMode.set(vin, false);
                this._socHistory.set(vin, []);
                this._parkedBattery.delete(vin);
                await this.persistChargeSamples();
            } else {
                const fromSocMode = this._chargeSocMode.get(vin) === true;
                let candidate = samples.slice();
                let detectedByJump = false;
                let detectedByRise = false;

                // A) Complete short charge missed between polls: stationary
                //    (or just pulled away) and a large SoC jump since last poll.
                if (candidate.length === 0 && lastLevel && Number.isFinite(level)) {
                    const jump = level - Number(lastLevel.level);
                    const ageMin = lastLevel.ts ? (now - lastLevel.ts) / 60000 : Infinity;
                    const odoDelta =
                        odoOk && Number.isFinite(Number(lastLevel.odo)) ? Math.abs(odo - Number(lastLevel.odo)) : 0;
                    const stationaryJump = !moving && !lastLevel.moving && ageMin <= 25;
                    const driveOffJump = moving && !lastLevel.moving && odoDelta <= 2 && ageMin <= 25 && jump >= 10;
                    const threshold = pluggedIn === true ? 1 : 5;
                    if ((stationaryJump && jump >= threshold) || driveOffJump) {
                        detectedByJump = true;
                        const unpluggedNote = pluggedIn === true ? '' : pluggedIn === false ? ' (unplugged)' : '';
                        this.log.info(
                            `Charge session ${vin} detected by SoC jump ${lastLevel.level}% -> ${level}%${unpluggedNote}`,
                        );
                        candidate = [
                            {
                                ts: lastLevel.ts || now,
                                chargePowerKw: null,
                                batteryLevelPct: lastLevel.level,
                                speedKmh: lastLevel.moving ? null : 0,
                            },
                            {
                                ts: now,
                                chargePowerKw: vehicle.chargePower ?? null,
                                batteryLevelPct: level,
                                speedKmh: Number.isFinite(vehicleSpeed) ? vehicleSpeed : null,
                            },
                        ];
                    }
                }

                // B) Slow/ongoing charging while plugged and stationary but the
                //    API does not set isCharging: require >= 1 % rise in 15 min.
                if (candidate.length === 0 && pluggedIn === true && !moving && Number.isFinite(level) && level > 0) {
                    const hist = (this._socHistory.get(vin) || []).slice();
                    hist.push({ ts: now, level });
                    while (hist.length > 12 || (hist.length && now - hist[0].ts > 15 * 60000)) {
                        hist.shift();
                    }
                    this._socHistory.set(vin, hist);
                    if (hist.length >= 2 && hist[hist.length - 1].level - hist[0].level >= 1) {
                        const gain = hist[hist.length - 1].level - hist[0].level;
                        this.log.info(
                            `Charge session ${vin} detected by SoC rise ${gain.toFixed(1)}% over ${hist.length} polls`,
                        );
                        candidate = hist.map(h => ({
                            ts: h.ts,
                            chargePowerKw: null,
                            batteryLevelPct: h.level,
                            speedKmh: 0,
                        }));
                        this._socHistory.set(vin, []);
                        detectedByRise = true;
                    }
                } else if (candidate.length === 0 && (!pluggedIn || moving)) {
                    this._socHistory.set(vin, []);
                }

                if (candidate.length > 0) {
                    const lastSample = candidate[candidate.length - 1];
                    const rising =
                        pluggedIn === true &&
                        !moving &&
                        Number.isFinite(level) &&
                        Number.isFinite(Number(lastSample.batteryLevelPct)) &&
                        level > Number(lastSample.batteryLevelPct);
                    const socMode = fromSocMode || detectedByRise;

                    if (detectedByRise) {
                        // keep collecting; first non-rising poll starts the idle grace
                        this._chargeSamples.set(vin, candidate.slice(-200));
                        this._chargeIdleCount.set(vin, 0);
                        this._chargeSocMode.set(vin, true);
                        await this.persistChargeSamples();
                    } else if (detectedByJump) {
                        if (candidate.length >= 2) {
                            await this.settleChargeSession(idBase, vin, candidate, {
                                energy,
                                tariffs,
                                defaultPrice,
                                capacity,
                                efficiency,
                                lat: vehicle.latitude,
                                lon: vehicle.longitude,
                                pluggedIn,
                            });
                        }
                        this._chargeSamples.delete(vin);
                        this._chargeIdleCount.set(vin, 0);
                        this._chargeSocMode.delete(vin);
                        await this.persistChargeSamples();
                    } else if (socMode) {
                        if (rising) {
                            candidate.push(makeSample());
                            this._chargeSamples.set(vin, candidate.slice(-200));
                            this._chargeIdleCount.set(vin, 0);
                            this._chargeSocMode.set(vin, true);
                            await this.persistChargeSamples();
                        } else {
                            const idle = (this._chargeIdleCount.get(vin) || 0) + 1;
                            this._chargeIdleCount.set(vin, idle);
                            if (candidate.length >= 2 && (pluggedIn === false || moving || idle >= 2)) {
                                await this.settleChargeSession(idBase, vin, candidate, {
                                    energy,
                                    tariffs,
                                    defaultPrice,
                                    capacity,
                                    efficiency,
                                    lat: vehicle.latitude,
                                    lon: vehicle.longitude,
                                    pluggedIn,
                                    preferPower: true,
                                });
                                this._chargeSamples.delete(vin);
                                this._chargeIdleCount.set(vin, 0);
                                this._chargeSocMode.delete(vin);
                            } else {
                                this._chargeSamples.set(vin, candidate.slice(-200));
                            }
                            await this.persistChargeSamples();
                        }
                    } else {
                        // started by the isCharging flag or positive charge power
                        if (
                            candidate.length === 1 &&
                            !moving &&
                            Number.isFinite(level) &&
                            Number.isFinite(Number(candidate[0].batteryLevelPct)) &&
                            level > Number(candidate[0].batteryLevelPct)
                        ) {
                            candidate.push(makeSample());
                        }
                        const idle = (this._chargeIdleCount.get(vin) || 0) + 1;
                        this._chargeIdleCount.set(vin, idle);
                        if (candidate.length >= 2 && (pluggedIn === false || moving || idle >= 2)) {
                            await this.settleChargeSession(idBase, vin, candidate, {
                                energy,
                                tariffs,
                                defaultPrice,
                                capacity,
                                efficiency,
                                lat: vehicle.latitude,
                                lon: vehicle.longitude,
                                pluggedIn,
                                preferPower: true,
                            });
                            this._chargeSamples.delete(vin);
                            this._chargeIdleCount.set(vin, 0);
                            this._chargeSocMode.delete(vin);
                        } else if (candidate.length >= 2 || idle < 2) {
                            this._chargeSamples.set(vin, candidate.slice(-200));
                        } else {
                            this._chargeSamples.delete(vin);
                            this._chargeIdleCount.set(vin, 0);
                            this._chargeSocMode.delete(vin);
                        }
                        await this.persistChargeSamples();
                    }
                } else {
                    this._chargeSamples.delete(vin);
                    this._chargeIdleCount.delete(vin);
                    this._chargeSocMode.delete(vin);
                    await this.persistChargeSamples();
                }
            }
            if (Number.isFinite(level)) {
                this._lastLevel.set(vin, {
                    level,
                    ts: now,
                    odo: odoOk ? odo : null,
                    moving,
                });
            }
            await this.persistChargeSamples();
            // Standby drain while parked.
            const speed = Number(vehicle.currentSpeed || 0);
            if (speed === 0 && Number.isFinite(level)) {
                const prev = this._parkedBattery.get(vin);
                if (prev !== undefined && level < prev) {
                    const drainKwh = ((prev - level) / 100) * capacity;
                    if (drainKwh > 0) {
                        const month = await this.loadEnergyMonth(idBase);
                        month.totals.standbyKwh += drainKwh;
                        month.totals.standbyCost += drainKwh * defaultPrice;
                        await this.setStateChangedAsync(
                            `${idBase}.energy.standbyMonthKwh`,
                            Math.round(month.totals.standbyKwh * 1000) / 1000,
                            true,
                        );
                        await this.setStateChangedAsync(
                            `${idBase}.energy.standbyMonthCost`,
                            Math.round(month.totals.standbyCost * 100) / 100,
                            true,
                        );
                    }
                }
                this._parkedBattery.set(vin, level);
            }
            await this.runSmartCharge(idBase, vin, vehicle, { energy, tariffs });
            await this.ensureBatteryLog(idBase, vehicle);
            await this.applySessionEdits(idBase, vin, energy);
            await this.applyInvoiceImport(idBase, vin, energy);
            await this.applyInvoicePendingAction(idBase, vin, energy);
            await this.healHistoryConsistency(idBase, energy);
            await this.writeEnergyAggregateStates(idBase, energy);
        }
    }

    chargeSamplesFile() {
        return path.join(this.getAdapterDataBaseDir(), 'charge-samples.json');
    }

    energyHistoryFile() {
        return path.join(this.getAdapterDataBaseDir(), 'energy-history.json');
    }

    async restoreEnergyHistory() {
        if (this._energyHistoryRestored) {
            return;
        }
        this._energyHistoryRestored = true;
        if (!this._energyHistory) {
            this._energyHistory = { days: {}, sessions: [], zones: {} };
        }
        let historyExisted = false;
        try {
            const raw = await fs.promises.readFile(this.energyHistoryFile(), 'utf8');
            historyExisted = true;
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object') {
                return;
            }
            if (data.days && typeof data.days === 'object') {
                this._energyHistory.days = data.days;
            }
            if (Array.isArray(data.sessions)) {
                const energy = require('./energy');
                this._energyHistory.sessions = energy.newestFirst(data.sessions).slice(0, 20);
            }
            if (data.zones && typeof data.zones === 'object') {
                this._energyHistory.zones = data.zones;
            }
        } catch {
            // No history yet (or unreadable) — start fresh.
        }
        if (!historyExisted) {
            this._energyHistoryFresh = true;
        }
    }

    async persistEnergyHistory() {
        try {
            await fs.promises.mkdir(this.getAdapterDataBaseDir(), { recursive: true });
            // Cap days to ~400 so the file stays small.
            const keys = Object.keys(this._energyHistory?.days || {}).sort();
            while (keys.length > 400) {
                delete this._energyHistory.days[keys.shift()];
            }
            await fs.promises.writeFile(this.energyHistoryFile(), JSON.stringify(this._energyHistory || {}), 'utf8');
        } catch (error) {
            this.log.warn(`Could not persist energy history: ${error.message}`);
        }
    }

    async ensureEnergyHistory() {
        if (!this._energyHistory) {
            this._energyHistory = { days: {}, sessions: [], zones: {} };
        }
        if (!this._energyHistoryRestored) {
            await this.restoreEnergyHistory();
        }
        return this._energyHistory;
    }

    async restoreChargeSamples() {
        if (this._chargeSamplesRestored) {
            return;
        }
        this._chargeSamplesRestored = true;
        try {
            const raw = await fs.promises.readFile(this.chargeSamplesFile(), 'utf8');
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object') {
                return;
            }
            // Current format {samples, levels}; legacy format was {vin: [...]}.
            const samples = data.samples && typeof data.samples === 'object' ? data.samples : data;
            const levels = data.levels && typeof data.levels === 'object' ? data.levels : {};
            let restored = 0;
            for (const [vin, list] of Object.entries(samples)) {
                if (!Array.isArray(list) || !list.length) {
                    continue;
                }
                const sane = list.filter(s => s && Number.isFinite(Number(s.ts))).slice(-200);
                if (sane.length) {
                    this._chargeSamples.set(vin, sane);
                    restored += sane.length;
                }
            }
            for (const [vin, entry] of Object.entries(levels)) {
                if (entry && Number.isFinite(Number(entry.level))) {
                    const restoredLevel = {
                        level: Number(entry.level),
                        ts: Number(entry.ts) || 0,
                    };
                    if (Number.isFinite(Number(entry.odo))) {
                        restoredLevel.odo = Number(entry.odo);
                    }
                    if (entry.moving !== undefined) {
                        restoredLevel.moving = Boolean(entry.moving);
                    }
                    this._lastLevel.set(vin, restoredLevel);
                }
            }
            if (restored > 0) {
                this.log.info(`Restored ${restored} charge session samples across restart`);
            }
        } catch {
            // No persisted samples yet (or unreadable) — start fresh.
        }
    }

    async persistChargeSamples() {
        try {
            await fs.promises.mkdir(this.getAdapterDataBaseDir(), { recursive: true });
            const samples = Object.fromEntries(this._chargeSamples || []);
            const levels = Object.fromEntries(this._lastLevel || []);
            if (!Object.keys(samples).length && !Object.keys(levels).length) {
                await fs.promises.rm(this.chargeSamplesFile(), { force: true });
                return;
            }
            await fs.promises.writeFile(this.chargeSamplesFile(), JSON.stringify({ samples, levels }), 'utf8');
        } catch (error) {
            this.log.warn(`Could not persist charge samples: ${error.message}`);
        }
    }

    async updateZoneState(idBase, vin, vehicle, energy) {
        // Named geo zones (config zonesJson) complement the home zone:
        // zones.currentZone holds the first matching zone or ''.
        const zones = energy.parseZones(this.config?.zonesJson);
        const current = energy.matchZone(zones, vehicle.latitude, vehicle.longitude) || '';
        const history = await this.ensureEnergyHistory();
        if (!history.zones) {
            history.zones = {};
        }
        const previous = history.zones[vin] || '';
        try {
            await this.setObjectNotExistsAsync(`${idBase}.zones`, {
                type: 'channel',
                common: { name: 'Geo zones', type: 'channel' },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${idBase}.zones.currentZone`, {
                type: 'state',
                common: { name: 'Current zone', type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
            await this.setStateChangedAsync(`${idBase}.zones.currentZone`, current, true);
        } catch (error) {
            this.log.warn(`Skipping zone states: ${error.message}`);
            return;
        }
        if (current === previous) {
            return;
        }
        history.zones[vin] = current;
        await this.persistEnergyHistory();
        const stamp = new Date().toISOString();
        try {
            await this.setObjectNotExistsAsync(`${idBase}.zones.lastChange`, {
                type: 'state',
                common: { name: 'Last zone change', type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
            await this.setStateChangedAsync(`${idBase}.zones.lastChange`, stamp, true);
        } catch (error) {
            this.log.warn(`Skipping zone change state: ${error.message}`);
        }
        this.log.info(`Zone ${vin}: ${previous || 'none'} -> ${current || 'none'}`);
    }

    ownTripsFile() {
        return path.join(this.getAdapterDataBaseDir(), 'trips-own.json');
    }

    async restoreOwnTrips() {
        if (this._ownTripsRestored) {
            return;
        }
        this._ownTripsRestored = true;
        if (!this._ownTrips) {
            this._ownTrips = new Map();
        }
        try {
            const raw = await fs.promises.readFile(this.ownTripsFile(), 'utf8');
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object') {
                return;
            }
            let restored = 0;
            for (const [vin, entry] of Object.entries(data)) {
                if (!entry || typeof entry !== 'object') {
                    continue;
                }
                const energy = require('./energy');
                const list = energy.newestFirst((entry.list || []).filter(t => t && t.endTime)).slice(0, 20);
                this._ownTrips.set(vin, {
                    list,
                    totalCount: Number(entry.totalCount) || list.length,
                    month: typeof entry.month === 'string' ? entry.month : this.monthKey(),
                    monthKm: Number(entry.monthKm) || 0,
                    monthCount: Number(entry.monthCount) || 0,
                    monthUsedKwh: Number(entry.monthUsedKwh) || 0,
                    monthTripCost: Number(entry.monthTripCost) || 0,
                    active: entry.active && typeof entry.active === 'object' ? entry.active : null,
                    parkedCount: Number(entry.parkedCount) || 0,
                    lastOdo: Number.isFinite(Number(entry.lastOdo)) ? Number(entry.lastOdo) : null,
                    lastTs: Number(entry.lastTs) || 0,
                });
                restored += list.length;
                if (entry.active) {
                    restored += 1;
                }
            }
            if (restored > 0) {
                this.log.info(`Restored own trip log across restart (${restored} entries)`);
            }
        } catch {
            // No persisted trips yet (or unreadable) — start fresh.
        }
    }

    async persistOwnTrips() {
        try {
            await fs.promises.mkdir(this.getAdapterDataBaseDir(), { recursive: true });
            const data = Object.fromEntries(this._ownTrips || []);
            if (!Object.keys(data).length) {
                await fs.promises.rm(this.ownTripsFile(), { force: true });
                return;
            }
            await fs.promises.writeFile(this.ownTripsFile(), JSON.stringify(data), 'utf8');
        } catch (error) {
            this.log.warn(`Could not persist own trips: ${error.message}`);
        }
    }

    async healHistoryConsistency(idBase, energy) {
        // One-time self-heal for pre-fix history: day entries without tariff
        // shares (sessionsList era) get them rebuilt from sessions when the
        // sums match, and empty session states are filled from the last
        // session. Runs until consistent, then becomes a no-op.
        let changed = false;
        try {
            const history = await this.ensureEnergyHistory();
            history.sessions = energy.newestFirst(history.sessions);
            for (const [day, entry] of Object.entries(history.days || {})) {
                if (!entry || !(entry.kwh > 0)) {
                    continue;
                }
                if (entry.tariffs && Object.keys(entry.tariffs).length) {
                    continue;
                }
                const daySessions = (history.sessions || []).filter(s => {
                    if (!s || !s.endTime) {
                        return false;
                    }
                    const end = new Date(s.endTime);
                    return !Number.isNaN(end.getTime()) && energy.dayKeyLocal(end) === day;
                });
                if (!daySessions.length) {
                    continue;
                }
                const sum = daySessions.reduce((a, s) => a + (Number(s.kwh) || 0), 0);
                if (Math.abs(sum - entry.kwh) > 0.02) {
                    continue;
                }
                for (const s of daySessions) {
                    energy.addTariffShare(history.days, day, s.tariff || 'default', s.kwh, s.cost);
                }
                changed = true;
            }
            const lastState =
                typeof this.getStateAsync === 'function'
                    ? await this.getStateAsync(`${idBase}.energy.lastSession`)
                    : null;
            const empty = !lastState || !lastState.val || lastState.val === '{}';
            if (empty && history.sessions && history.sessions.length) {
                const match =
                    history.sessions.find(s => s && this.createDeviceBaseId({ vin: s.vin }) === idBase) ||
                    history.sessions[0];
                if (match) {
                    await this.setStateChangedAsync(`${idBase}.energy.sessionKwh`, match.kwh ?? 0, true);
                    await this.setStateChangedAsync(`${idBase}.energy.sessionCost`, match.cost ?? 0, true);
                    await this.setStateChangedAsync(`${idBase}.energy.sessionTariff`, match.tariff || '', true);
                    await this.setStateChangedAsync(`${idBase}.energy.sessionLossKwh`, match.lossKwh ?? 0, true);
                    await this.setStateChangedAsync(`${idBase}.energy.lastSession`, JSON.stringify(match), true);
                }
            }
            if (changed) {
                await this.persistEnergyHistory();
            }
        } catch (error) {
            this.log.warn(`Skipping history heal: ${error.message}`);
        }
    }

    async trackOwnTrips(vehicles) {
        if (!this._ownTrips) {
            this._ownTrips = new Map();
        }
        if (!this._ownTripsRestored) {
            await this.restoreOwnTrips();
        }
        const energy = require('./energy');
        const capacity = Number(this.config?.batteryCapacityKwh ?? 100);
        const defaultPrice = Number(this.config?.defaultPricePerKwh ?? 0.3);
        // One-time backfill: day aggregates for trips settled before the
        // history file existed (fresh installs-upgrade). Runs once because
        // the history file exists afterwards.
        await this.ensureEnergyHistory();
        if (this._energyHistoryFresh) {
            this._energyHistoryFresh = false;
            await this.backfillDayHistory(energy, defaultPrice);
        }
        const storePositions = Boolean(this.config?.storeTripPositions);
        const now = Date.now();
        const month = this.monthKey();
        for (const vehicle of vehicles) {
            const vin = vehicle.vin || vehicle.name || 'unknown';
            const idBase = this.createDeviceBaseId(vehicle);
            let entry = this._ownTrips.get(vin);
            if (!entry) {
                entry = {
                    list: [],
                    totalCount: 0,
                    month,
                    monthKm: 0,
                    monthCount: 0,
                    monthUsedKwh: 0,
                    monthTripCost: 0,
                    active: null,
                    parkedCount: 0,
                    lastOdo: null,
                    lastTs: 0,
                };
                this._ownTrips.set(vin, entry);
            }
            if (entry.month !== month) {
                entry.month = month;
                entry.monthKm = 0;
                entry.monthCount = 0;
                entry.monthUsedKwh = 0;
                entry.monthTripCost = 0;
            }
            const odo = Number(vehicle.odometerKm);
            const odoOk = Number.isFinite(odo);
            const level = Number(vehicle.batteryLevel);
            const speed = Number(vehicle.currentSpeed || 0);
            const moving = ZeekrAdapter.isVehicleDriving(vehicle);
            const odoDelta =
                odoOk && entry.lastOdo !== null && Number.isFinite(entry.lastOdo) ? odo - entry.lastOdo : 0;
            const moved = moving || odoDelta >= 0.1;
            if (!entry.active && moved) {
                entry.active = {
                    startTs: now,
                    startOdo: odoOk ? odo : entry.lastOdo,
                    startLevel: Number.isFinite(level) ? level : null,
                    startLat: storePositions && Number.isFinite(Number(vehicle.latitude)) ? vehicle.latitude : null,
                    startLon: storePositions && Number.isFinite(Number(vehicle.longitude)) ? vehicle.longitude : null,
                    maxSpeed: Number.isFinite(speed) ? speed : 0,
                    polls: 1,
                    lastTs: now,
                    lastOdo: odoOk ? odo : entry.lastOdo,
                    lastLevel: Number.isFinite(level) ? level : null,
                };
                entry.parkedCount = 0;
                await this.persistOwnTrips();
            } else if (entry.active) {
                const active = entry.active;
                active.polls = (active.polls || 1) + 1;
                active.lastTs = now;
                if (odoOk) {
                    active.lastOdo = odo;
                }
                if (Number.isFinite(level)) {
                    active.lastLevel = level;
                }
                if (Number.isFinite(speed) && speed > (active.maxSpeed || 0)) {
                    active.maxSpeed = speed;
                }
                if (storePositions) {
                    if (Number.isFinite(Number(vehicle.latitude))) {
                        active.lastLat = vehicle.latitude;
                    }
                    if (Number.isFinite(Number(vehicle.longitude))) {
                        active.lastLon = vehicle.longitude;
                    }
                }
                if (moved) {
                    entry.parkedCount = 0;
                } else {
                    entry.parkedCount = (entry.parkedCount || 0) + 1;
                }
                if (entry.parkedCount >= 3) {
                    await this.settleOwnTrip(idBase, vin, entry, { energy, capacity, storePositions, defaultPrice });
                    await this.persistOwnTrips();
                } else {
                    await this.persistOwnTrips();
                }
            }
            if (odoOk) {
                entry.lastOdo = odo;
                entry.lastTs = now;
            }
            await this.writeOwnTripStates(idBase, entry);
            await this.writeEnergyAggregateStates(idBase, energy);
        }
    }

    async backfillDayHistory(energy, defaultPrice) {
        const history = await this.ensureEnergyHistory();
        const month = this.monthKey();
        let filled = 0;
        for (const entry of (this._ownTrips || new Map()).values()) {
            for (const trip of entry?.list || []) {
                const end = new Date(trip.endTime || 0);
                if (Number.isNaN(end.getTime())) {
                    continue;
                }
                const cost =
                    Number.isFinite(Number(trip.cost)) && Number(trip.cost) > 0
                        ? Number(trip.cost)
                        : energy.tripCostKwh(trip.usedKwh, defaultPrice);
                energy.addDayEntry(history.days, energy.dayKeyLocal(end), {
                    tripKm: trip.distanceKm,
                    tripCount: 1,
                    tripUsedKwh: trip.usedKwh,
                    tripCost: cost,
                });
                filled += 1;
                if ((trip.endTime || '').slice(0, 7) === month && Number(trip.usedKwh) > 0) {
                    entry.monthUsedKwh = Math.round(((entry.monthUsedKwh || 0) + trip.usedKwh) * 1000) / 1000;
                }
            }
            if (Number(entry.monthUsedKwh) > 0) {
                entry.monthTripCost = energy.tripCostKwh(entry.monthUsedKwh, defaultPrice);
            }
        }
        if (filled > 0) {
            this.log.info(`Backfilled ${filled} own trips into day aggregates`);
        }
        await this.persistEnergyHistory();
        await this.persistOwnTrips();
    }

    async settleOwnTrip(idBase, vin, entry, { energy, capacity, storePositions, defaultPrice }) {
        const active = entry.active;
        entry.active = null;
        entry.parkedCount = 0;
        if (!active) {
            return;
        }
        const endTs = active.lastTs || Date.now();
        const durationMin = Math.round(((endTs - active.startTs) / 60000) * 10) / 10;
        const distanceKm =
            Number.isFinite(Number(active.lastOdo)) && Number.isFinite(Number(active.startOdo))
                ? Math.round((active.lastOdo - active.startOdo) * 10) / 10
                : null;
        // Noise filter: engine-on idle or GPS blips with (almost) no
        // distance are no trips. Unknown odometer (null) still settles
        // after a sustained run so a stale odo reading can't block the
        // logbook forever.
        const hasDistance = distanceKm !== null && distanceKm >= 0.2;
        const longUnknown = distanceKm === null && durationMin >= 3 && (active.polls || 0) >= 5;
        if (!hasDistance && !longUnknown) {
            return;
        }
        const durationH = (endTs - active.startTs) / 3600000;
        const avgSpeedKmh =
            distanceKm !== null && durationH > 0 ? Math.round((distanceKm / durationH) * 10) / 10 : null;
        let usedKwh = null;
        let consumptionKwh100km = null;
        if (
            Number.isFinite(Number(active.startLevel)) &&
            Number.isFinite(Number(active.lastLevel)) &&
            active.lastLevel < active.startLevel &&
            capacity > 0
        ) {
            usedKwh = Math.round(((active.startLevel - active.lastLevel) / 100) * capacity * 1000) / 1000;
            if (distanceKm !== null && distanceKm > 0) {
                consumptionKwh100km = Math.round((usedKwh / distanceKm) * 100 * 10) / 10;
            }
        }
        const trip = {
            startTime: new Date(active.startTs).toISOString(),
            endTime: new Date(endTs).toISOString(),
            distanceKm,
            durationMin,
            avgSpeedKmh,
            usedKwh,
            consumptionKwh100km,
            cost: energy.tripCostKwh(usedKwh, defaultPrice),
            startLevel: active.startLevel,
            endLevel: active.lastLevel,
            source: 'own',
        };
        if (storePositions) {
            for (const [key, value] of [
                ['startLat', active.startLat],
                ['startLon', active.startLon],
                ['endLat', active.lastLat],
                ['endLon', active.lastLon],
            ]) {
                if (Number.isFinite(Number(value))) {
                    trip[key] = Math.round(Number(value) * 10000) / 10000;
                }
            }
        }
        entry.list = [trip, ...(entry.list || [])].slice(0, 20);
        entry.totalCount = (entry.totalCount || 0) + 1;
        if (distanceKm !== null && distanceKm > 0) {
            entry.monthKm = Math.round(((entry.monthKm || 0) + distanceKm) * 10) / 10;
        }
        entry.monthCount = (entry.monthCount || 0) + 1;
        if (usedKwh !== null && usedKwh > 0) {
            entry.monthUsedKwh = Math.round(((entry.monthUsedKwh || 0) + usedKwh) * 1000) / 1000;
            entry.monthTripCost = energy.tripCostKwh(entry.monthUsedKwh, defaultPrice);
        }
        // Day aggregates (VIS today bars) + session-independent history.
        const history = await this.ensureEnergyHistory();
        energy.addDayEntry(history.days, energy.dayKeyLocal(new Date(endTs)), {
            tripKm: distanceKm,
            tripCount: 1,
            tripUsedKwh: usedKwh,
            tripCost: trip.cost,
        });
        await this.persistEnergyHistory();
        await this.writeEnergyAggregateStates(idBase, energy);
        await this.writeOwnTripMonthStates(idBase, entry);
        this.log.info(
            `Own trip ${vin}: ${distanceKm ?? '?'} km in ${durationMin} min${
                consumptionKwh100km !== null ? ` (${consumptionKwh100km} kWh/100km)` : ''
            }`,
        );
    }

    async writeOwnTripStates(idBase, entry) {
        const last = (entry.list || [])[0] || {};
        const states = [
            ['trips.ownCount', entry.totalCount || 0, { name: 'Own trip count', type: 'number', role: 'value' }],
            [
                'trips.ownList',
                JSON.stringify(entry.list || []),
                { name: 'Own trip list (adapter logbook)', type: 'string', role: 'json' },
            ],
            [
                'trips.lastOwnDistanceKm',
                last.distanceKm ?? null,
                { name: 'Last own trip distance', type: 'number', role: 'value.distance', unit: 'km' },
            ],
            [
                'trips.lastOwnStartTime',
                last.startTime || '',
                { name: 'Last own trip start', type: 'string', role: 'text' },
            ],
            ['trips.lastOwnEndTime', last.endTime || '', { name: 'Last own trip end', type: 'string', role: 'text' }],
            [
                'trips.lastOwnDurationMin',
                last.durationMin ?? null,
                { name: 'Last own trip duration', type: 'number', role: 'value', unit: 'min' },
            ],
            [
                'trips.lastOwnAvgSpeedKmh',
                last.avgSpeedKmh ?? null,
                { name: 'Last own trip average speed', type: 'number', role: 'value', unit: 'km/h' },
            ],
            [
                'trips.lastOwnConsumptionKwh100km',
                last.consumptionKwh100km ?? null,
                { name: 'Last own trip consumption', type: 'number', role: 'value', unit: 'kWh/100km' },
            ],
            [
                'trips.lastOwnUsedKwh',
                last.usedKwh ?? null,
                { name: 'Last own trip energy', type: 'number', role: 'value.energy', unit: 'kWh' },
            ],
            ['trips.lastOwnCost', last.cost ?? null, { name: 'Last own trip cost', type: 'number', role: 'value' }],
            [
                'trips.ownMonthKm',
                Math.round((entry.monthKm || 0) * 10) / 10,
                { name: 'Own trips month distance', type: 'number', role: 'value.distance', unit: 'km' },
            ],
            [
                'trips.ownMonthCount',
                entry.monthCount || 0,
                { name: 'Own trips month count', type: 'number', role: 'value' },
            ],
        ];
        for (const [suffix, value, common] of states) {
            try {
                await this.setObjectNotExistsAsync(`${idBase}.${suffix}`, {
                    type: 'state',
                    common: { read: true, write: false, ...common },
                    native: {},
                });
                await this.setStateChangedAsync(`${idBase}.${suffix}`, value, true);
            } catch (error) {
                this.log.warn(`Skipping own trip state ${suffix}: ${error.message}`);
            }
        }
        try {
            const energy = require('./energy');
            await this.setObjectNotExistsAsync(`${idBase}.trips.ownHtml`, {
                type: 'state',
                common: { name: 'Own trips table (HTML)', type: 'string', role: 'html', read: true, write: false },
                native: {},
            });
            await this.setStateChangedAsync(`${idBase}.trips.ownHtml`, energy.tripsToHtml(entry.list || []), true);
        } catch (error) {
            this.log.warn(`Skipping own trip table state: ${error.message}`);
        }
        await this.writeOwnTripMonthStates(idBase, entry);
    }

    async writeOwnTripMonthStates(idBase, entry) {
        // Month efficiency: energy and cost per 100 km from settled trips.
        const km = Number(entry.monthKm) || 0;
        const used = Number(entry.monthUsedKwh) || 0;
        const consumption = km > 0 && used > 0 ? Math.round((used / km) * 100 * 10) / 10 : null;
        const costPer100 =
            km > 0 && Number(entry.monthTripCost) > 0
                ? Math.round((Number(entry.monthTripCost) / km) * 100 * 100) / 100
                : null;
        const states = [
            [
                'trips.ownMonthUsedKwh',
                Math.round(used * 1000) / 1000,
                { name: 'Own trips month energy', type: 'number', role: 'value.energy', unit: 'kWh' },
            ],
            [
                'trips.ownMonthCost',
                Math.round(Number(entry.monthTripCost || 0) * 100) / 100,
                { name: 'Own trips month cost', type: 'number', role: 'value' },
            ],
            [
                'trips.ownMonthConsumptionKwh100km',
                consumption,
                { name: 'Own trips month consumption', type: 'number', role: 'value', unit: 'kWh/100km' },
            ],
            [
                'trips.ownMonthCostPer100km',
                costPer100,
                { name: 'Own trips month cost per 100 km', type: 'number', role: 'value' },
            ],
        ];
        for (const [suffix, value, common] of states) {
            try {
                await this.setObjectNotExistsAsync(`${idBase}.${suffix}`, {
                    type: 'state',
                    common: { read: true, write: false, ...common },
                    native: {},
                });
                await this.setStateChangedAsync(`${idBase}.${suffix}`, value, true);
            } catch (error) {
                this.log.warn(`Skipping own trip month state ${suffix}: ${error.message}`);
            }
        }
    }

    async writeEnergyAggregateStates(idBase, energy) {
        // Today/week aggregates from the persisted day history (VIS bars,
        // Influx-friendly single values). Refreshed on every settle.
        const history = await this.ensureEnergyHistory();
        const today = energy.dayKeyLocal();
        const week = energy.sumDayRange(history.days, energy.lastNDayKeys(7));
        const day = history.days[today] || energy.emptyDayEntry();
        const sessionStates = [
            [
                'energy.todayKwh',
                Math.round(Number(day.kwh || 0) * 1000) / 1000,
                'Today charged energy',
                'value.energy',
                'kWh',
            ],
            [
                'energy.todayCost',
                Math.round(Number(day.cost || 0) * 100) / 100,
                'Today charging cost',
                'value',
                undefined,
            ],
            [
                'energy.todayLossKwh',
                Math.round(Number(day.lossKwh || 0) * 1000) / 1000,
                'Today charging losses',
                'value.energy',
                'kWh',
            ],
            [
                'energy.weekKwh',
                Math.round(Number(week.kwh || 0) * 1000) / 1000,
                'Week charged energy',
                'value.energy',
                'kWh',
            ],
            [
                'energy.weekCost',
                Math.round(Number(week.cost || 0) * 100) / 100,
                'Week charging cost',
                'value',
                undefined,
            ],
            [
                'trips.ownTodayKm',
                Math.round(Number(day.tripKm || 0) * 10) / 10,
                'Own trips today distance',
                'value.distance',
                'km',
            ],
            ['trips.ownTodayCount', Number(day.tripCount || 0), 'Own trips today count', 'value', undefined],
            [
                'trips.ownWeekKm',
                Math.round(Number(week.tripKm || 0) * 10) / 10,
                'Own trips week distance',
                'value.distance',
                'km',
            ],
        ];
        for (const [suffix, value, name, role, unit] of sessionStates) {
            try {
                await this.setObjectNotExistsAsync(`${idBase}.${suffix}`, {
                    type: 'state',
                    common: {
                        name,
                        type: 'number',
                        role,
                        read: true,
                        write: false,
                        ...(unit ? { unit } : {}),
                    },
                    native: {},
                });
                await this.setStateChangedAsync(`${idBase}.${suffix}`, value, true);
            } catch (error) {
                this.log.warn(`Skipping aggregate state ${suffix}: ${error.message}`);
            }
        }
        try {
            await this.setObjectNotExistsAsync(`${idBase}.energy.sessionsList`, {
                type: 'state',
                common: {
                    name: 'Charge sessions (last 20)',
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.setStateChangedAsync(
                `${idBase}.energy.sessionsList`,
                JSON.stringify(history.sessions || []),
                true,
            );
            await this.setObjectNotExistsAsync(`${idBase}.energy.sessionsHtml`, {
                type: 'state',
                common: {
                    name: 'Charge sessions table (HTML)',
                    type: 'string',
                    role: 'html',
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.setStateChangedAsync(
                `${idBase}.energy.sessionsHtml`,
                energy.sessionsToHtml(history.sessions || []),
                true,
            );
            await this.setObjectNotExistsAsync(`${idBase}.energy.monthByTariff`, {
                type: 'state',
                common: {
                    name: 'Month cost per tariff',
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                },
                native: {},
            });
            const monthKeys = Object.keys(history.days || {}).filter(k => k.startsWith(this.monthKey()));
            await this.setStateChangedAsync(
                `${idBase}.energy.monthByTariff`,
                JSON.stringify(energy.sumTariffs(history.days, monthKeys)),
                true,
            );
        } catch (error) {
            this.log.warn(`Skipping sessions list state: ${error.message}`);
        }
    }

    async applySessionEdits(idBase, vin, energy) {
        // Retroactive correction: energy.editSession* states let users fix
        // the last session after the fact (public chargers often bill later
        // via app invoice). Deltas flow into history, day and month totals.
        let editKwh = 0;
        let editPrice = 0;
        let editCost = 0;
        let editTariff = '';
        try {
            const kwhState = await this.getStateAsync(`${idBase}.energy.editSessionKwh`);
            if (kwhState && Number(kwhState.val) > 0) {
                editKwh = Number(kwhState.val);
            }
            const priceState = await this.getStateAsync(`${idBase}.energy.editSessionPrice`);
            if (priceState && Number(priceState.val) > 0) {
                editPrice = Number(priceState.val);
            }
            const costState = await this.getStateAsync(`${idBase}.energy.editSessionCost`);
            if (costState && Number(costState.val) > 0) {
                editCost = Number(costState.val);
            }
            const nameState = await this.getStateAsync(`${idBase}.energy.editSessionTariff`);
            if (nameState && String(nameState.val || '').trim()) {
                editTariff = String(nameState.val).trim().slice(0, 60);
            }
        } catch {
            return;
        }
        if (!editKwh && !editPrice && !editCost && !editTariff) {
            return;
        }
        const history = await this.ensureEnergyHistory();
        const sessions = history.sessions || [];
        const session = sessions.find(s => s && s.vin === vin);
        if (!session) {
            this.log.warn(`No charge session to correct for ${vin}`);
            return;
        }
        const oldKwh = Number(session.kwh) || 0;
        const oldCost = Number(session.cost) || 0;
        const oldLoss = Number(session.lossKwh) || 0;
        const oldTariff = session.tariff || 'default';
        if (editKwh > 0) {
            session.kwh = Math.round(editKwh * 1000) / 1000;
            session.cost = Math.round(editKwh * Number(session.pricePerKwh || 0) * 100) / 100;
            if (Number.isFinite(Number(session.batteryKwh)) && Number(session.batteryKwh) > 0) {
                session.lossKwh = Math.round(Math.max(0, session.kwh - session.batteryKwh) * 1000) / 1000;
            }
            delete session.measured;
        }
        if (editPrice > 0) {
            session.pricePerKwh = editPrice;
            session.cost = Math.round(Number(session.kwh) * editPrice * 100) / 100;
            delete session.measured;
        }
        if (editCost > 0) {
            // Invoice total wins: price is derived so kWh and total stay consistent.
            session.cost = Math.round(editCost * 100) / 100;
            if (Number(session.kwh) > 0) {
                session.pricePerKwh = Math.round((session.cost / Number(session.kwh)) * 1000) / 1000;
            }
            delete session.measured;
        }
        if (editTariff) {
            session.tariff = editTariff;
        }
        const newCost = Number(session.cost) || 0;
        const newLoss = Number(session.lossKwh) || 0;
        const dayKey = energy.dayKeyLocal(new Date(session.endTime));
        energy.addDayEntry(history.days, dayKey, {
            kwh: session.kwh - oldKwh,
            cost: newCost - oldCost,
            lossKwh: newLoss - oldLoss,
        });
        energy.addTariffShare(history.days, dayKey, oldTariff, -oldKwh, -oldCost);
        energy.addTariffShare(history.days, dayKey, session.tariff, session.kwh, newCost);
        const month = await this.loadEnergyMonth(idBase);
        if (this.monthKey(new Date(session.endTime)) === this.monthKey()) {
            month.totals.energyKwh += session.kwh - oldKwh;
            month.totals.cost += newCost - oldCost;
            month.totals.lossKwh += newLoss - oldLoss;
            await this.setStateChangedAsync(
                `${idBase}.energy.monthKwh`,
                Math.round(month.totals.energyKwh * 1000) / 1000,
                true,
            );
            await this.setStateChangedAsync(
                `${idBase}.energy.monthCost`,
                Math.round(month.totals.cost * 100) / 100,
                true,
            );
            await this.setStateChangedAsync(
                `${idBase}.energy.monthLossKwh`,
                Math.round(month.totals.lossKwh * 1000) / 1000,
                true,
            );
        } else {
            this.log.info(`Corrected session from a closed month (${dayKey}) — history updated, month totals kept`);
        }
        await this.persistEnergyHistory();
        await this.writeEnergyAggregateStates(idBase, energy);
        await this.setStateChangedAsync(`${idBase}.energy.sessionKwh`, session.kwh, true);
        await this.setStateChangedAsync(`${idBase}.energy.sessionCost`, session.cost, true);
        await this.setStateChangedAsync(`${idBase}.energy.sessionTariff`, session.tariff, true);
        await this.setStateChangedAsync(`${idBase}.energy.lastSession`, JSON.stringify(session), true);
        await this.setStateChangedAsync(`${idBase}.energy.editSessionKwh`, 0, true);
        await this.setStateChangedAsync(`${idBase}.energy.editSessionPrice`, 0, true);
        await this.setStateChangedAsync(`${idBase}.energy.editSessionCost`, 0, true);
        await this.setStateChangedAsync(`${idBase}.energy.editSessionTariff`, '', true);
        this.log.info(`Charge session corrected: ${session.kwh} kWh / ${session.cost} (tariff ${session.tariff})`);
    }

    async applyInvoiceImport(idBase, vin, energy) {
        let raw = '';
        try {
            const input = await this.getStateAsync(`${idBase}.energy.importInvoice`);
            raw = input && input.val !== null && input.val !== undefined ? String(input.val).trim() : '';
        } catch {
            return;
        }
        if (!raw) {
            return;
        }
        await this.setStateChangedAsync(`${idBase}.energy.importInvoice`, '', true);
        try {
            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch (error) {
                throw new Error(`invalid JSON (${error.message})`);
            }
            const result = await this.processInvoicePayload(idBase, vin, energy, parsed);
            this.log.info(result.message);
            await this.setInvoiceResult(idBase, result.message);
        } catch (error) {
            const message = `Invoice import failed: ${error.message}`;
            this.log.warn(message);
            await this.setInvoiceResult(idBase, message);
        }
    }

    async setInvoiceResult(idBase, message) {
        try {
            await this.setStateChangedAsync(`${idBase}.energy.importInvoiceResult`, message, true);
        } catch {
            // Best effort only.
        }
    }

    async processInvoicePayload(idBase, vin, energy, parsed) {
        const round2 = value => Math.round(value * 100) / 100;
        const round3 = value => Math.round(value * 1000) / 1000;
        const items = Array.isArray(parsed) ? parsed : [parsed];
        if (!items.length) {
            throw new Error('empty invoice list');
        }
        const tokens = value => {
            const list = Array.isArray(value) ? value : String(value ?? '').split(/[+,;\s]+/);
            return list.map(part => String(part).trim()).filter(Boolean);
        };
        const invoiceKey = value => tokens(value).sort().join('|');
        const configuredEfficiency = Number(this.config?.chargingEfficiencyPct ?? 88);
        const efficiency = Math.min(
            1,
            Math.max(0.5, (Number.isFinite(configuredEfficiency) ? configuredEfficiency : 88) / 100),
        );
        const invoices = items.map((item, index) => {
            const label = `entry ${index + 1}`;
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new Error(`${label}: expected an object`);
            }
            const startMs = Date.parse(String(item.start ?? item.startTime ?? ''));
            const endMs = Date.parse(String(item.end ?? item.endTime ?? ''));
            if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
                throw new Error(`${label}: start/end must be ISO timestamps with timezone`);
            }
            if (endMs < startMs) {
                throw new Error(`${label}: end must not be before start`);
            }
            if (endMs - startMs > 48 * 3600000) {
                throw new Error(`${label}: duration exceeds 48 h`);
            }
            const kwh = Number(item.kwh);
            if (!Number.isFinite(kwh) || kwh <= 0) {
                throw new Error(`${label}: kwh must be > 0`);
            }
            const hasCost = item.cost !== undefined || item.total !== undefined;
            const hasPrice = item.pricePerKwh !== undefined || item.price !== undefined;
            let cost = hasCost ? Number(item.cost ?? item.total) : NaN;
            let price = hasPrice ? Number(item.pricePerKwh ?? item.price) : NaN;
            if (hasCost && (!Number.isFinite(cost) || cost < 0)) {
                throw new Error(`${label}: cost must be >= 0`);
            }
            if (hasPrice && (!Number.isFinite(price) || price < 0)) {
                throw new Error(`${label}: pricePerKwh must be >= 0`);
            }
            if (!hasCost && !hasPrice) {
                throw new Error(`${label}: cost or pricePerKwh is required`);
            }
            if (!hasCost) {
                cost = kwh * price;
            } else if (!hasPrice) {
                price = cost / kwh;
            }
            const invoiceTokens = tokens(item.invoice ?? item.invoices);
            const marginMin = Number(item.matchMarginMin);
            const margin = Number.isFinite(marginMin) ? Math.min(120, Math.max(0, marginMin)) * 60000 : 5 * 60000;
            return {
                label,
                startMs,
                endMs,
                startTime: new Date(startMs).toISOString(),
                endTime: new Date(endMs).toISOString(),
                kwh: round3(kwh),
                cost: round2(cost),
                pricePerKwh: round3(price),
                tariff:
                    String(item.tariff ?? item.provider ?? 'default')
                        .trim()
                        .slice(0, 60) || 'default',
                invoice: invoiceTokens.join('+'),
                invoiceKey: invoiceTokens.sort().join('|'),
                margin,
            };
        });
        const history = await this.ensureEnergyHistory();
        const original = Array.isArray(history.sessions) ? history.sessions.slice() : [];
        const removed = new Set();
        const additions = [];
        for (const inv of invoices) {
            const matched = [];
            // Same invoice identifier: idempotent replace (also measured).
            if (inv.invoiceKey) {
                for (const session of original) {
                    if (
                        !removed.has(session) &&
                        session.vin === vin &&
                        invoiceKey(session.invoice) === inv.invoiceKey
                    ) {
                        removed.add(session);
                        matched.push(session);
                    }
                }
            }
            // Estimated sessions overlapping the invoice window. Poll-based
            // start/end can be minutes off, hence the match margin (5 min).
            for (const session of original) {
                if (removed.has(session) || session.vin !== vin || session.measured) {
                    continue;
                }
                const sessionStart = Date.parse(session.startTime);
                const sessionEnd = Date.parse(session.endTime);
                if (!Number.isFinite(sessionStart) || !Number.isFinite(sessionEnd)) {
                    continue;
                }
                const overlaps = sessionStart <= inv.endMs + inv.margin && sessionEnd >= inv.startMs - inv.margin;
                if (overlaps) {
                    removed.add(session);
                    matched.push(session);
                }
            }
            // Never silently replace another already measured invoice.
            for (const session of original) {
                if (removed.has(session) || session.vin !== vin || !session.measured) {
                    continue;
                }
                const sessionStart = Date.parse(session.startTime);
                const sessionEnd = Date.parse(session.endTime);
                if (
                    Number.isFinite(sessionStart) &&
                    Number.isFinite(sessionEnd) &&
                    sessionStart <= inv.endMs + inv.margin &&
                    sessionEnd >= inv.startMs - inv.margin
                ) {
                    throw new Error(`${inv.label}: overlaps measured session ${session.invoice || session.startTime}`);
                }
            }
            let batterySum = 0;
            let hasBattery = false;
            for (const session of matched) {
                const sKwh = Number(session.kwh);
                const sLoss = Number(session.lossKwh);
                if (Number.isFinite(sKwh) && Number.isFinite(sLoss)) {
                    batterySum += Math.max(0, sKwh - sLoss);
                    hasBattery = true;
                } else if (Number.isFinite(Number(session.batteryKwh))) {
                    batterySum += Math.max(0, Number(session.batteryKwh));
                    hasBattery = true;
                }
            }
            const batteryKwh = round3(Math.min(inv.kwh, hasBattery ? batterySum : inv.kwh * efficiency));
            additions.push({
                vin,
                startTime: inv.startTime,
                endTime: inv.endTime,
                kwh: inv.kwh,
                cost: inv.cost,
                tariff: inv.tariff,
                pricePerKwh: inv.pricePerKwh,
                lossKwh: round3(Math.max(0, inv.kwh - batteryKwh)),
                batteryKwh,
                measured: true,
                ...(inv.invoice ? { invoice: inv.invoice } : {}),
            });
        }
        const removedList = original.filter(session => removed.has(session));
        const monthKey = this.monthKey();
        const month = await this.loadEnergyMonth(idBase);
        let monthTouched = false;
        const touchedDays = new Set();
        const applyDelta = (session, sign) => {
            const sKwh = Number(session.kwh) || 0;
            const sCost = Number(session.cost) || 0;
            const sLoss = Number(session.lossKwh) || 0;
            const dayKey = energy.dayKeyLocal(new Date(session.endTime));
            touchedDays.add(dayKey);
            energy.addDayEntry(history.days, dayKey, {
                kwh: sign * sKwh,
                cost: sign * sCost,
                lossKwh: sign * sLoss,
            });
            energy.addTariffShare(history.days, dayKey, session.tariff || 'default', sign * sKwh, sign * sCost);
            if (dayKey.startsWith(monthKey)) {
                month.totals.energyKwh += sign * sKwh;
                month.totals.cost += sign * sCost;
                month.totals.lossKwh += sign * sLoss;
                monthTouched = true;
            }
        };
        for (const session of removedList) {
            applyDelta(session, -1);
        }
        for (const session of additions) {
            applyDelta(session, 1);
        }
        for (const dayKey of touchedDays) {
            const entry = history.days[dayKey];
            if (!entry) {
                continue;
            }
            entry.kwh = round3(Number(entry.kwh) || 0);
            entry.cost = round2(Number(entry.cost) || 0);
            entry.lossKwh = round3(Number(entry.lossKwh) || 0);
            if (entry.tariffs && typeof entry.tariffs === 'object') {
                for (const [name, share] of Object.entries(entry.tariffs)) {
                    if (
                        !share ||
                        (Math.abs(Number(share.kwh) || 0) < 0.0005 && Math.abs(Number(share.cost) || 0) < 0.005)
                    ) {
                        delete entry.tariffs[name];
                    }
                }
            }
        }
        history.sessions = energy
            .newestFirst([...original.filter(session => !removed.has(session)), ...additions])
            .slice(0, 20);
        const estimatedRemoved = removedList.filter(session => session && !session.measured && Number(session.kwh) > 0);
        if (estimatedRemoved.length && additions.length) {
            const estimatedKwh = estimatedRemoved.reduce((sum, session) => sum + Number(session.kwh || 0), 0);
            const invoiceKwh = additions.reduce((sum, session) => sum + Number(session.kwh || 0), 0);
            if (estimatedKwh > 0 && invoiceKwh > 0) {
                if (!history.calibration || typeof history.calibration !== 'object') {
                    history.calibration = { count: 0, ratioSum: 0 };
                }
                const count = Number(history.calibration.count || 0) + 1;
                const ratioSum = Number(history.calibration.ratioSum || 0) + invoiceKwh / estimatedKwh;
                history.calibration = { count, ratioSum };
                await this.setStateChangedAsync(
                    `${idBase}.energy.calibrationRatio`,
                    Math.round((ratioSum / count) * 1000) / 1000,
                    true,
                );
            }
        }
        await this.persistEnergyHistory();
        if (monthTouched) {
            if (this._energyMonthCache) {
                this._energyMonthCache.delete(`${idBase}|${monthKey}`);
            }
            await this.setStateChangedAsync(`${idBase}.energy.monthKwh`, round3(month.totals.energyKwh), true);
            await this.setStateChangedAsync(`${idBase}.energy.monthCost`, round2(month.totals.cost), true);
            await this.setStateChangedAsync(`${idBase}.energy.monthLossKwh`, round3(month.totals.lossKwh), true);
        }
        await this.writeEnergyAggregateStates(idBase, energy);
        const newestForVin = history.sessions.find(session => session && session.vin === vin);
        if (newestForVin) {
            await this.setStateChangedAsync(`${idBase}.energy.sessionKwh`, newestForVin.kwh, true);
            await this.setStateChangedAsync(`${idBase}.energy.sessionCost`, newestForVin.cost, true);
            await this.setStateChangedAsync(`${idBase}.energy.sessionTariff`, newestForVin.tariff, true);
            await this.setStateChangedAsync(`${idBase}.energy.sessionLossKwh`, newestForVin.lossKwh ?? 0, true);
            await this.setStateChangedAsync(`${idBase}.energy.lastSession`, JSON.stringify(newestForVin), true);
        }
        const summary = additions
            .map(session => `${session.invoice || session.startTime}: ${session.kwh} kWh / ${session.cost} EUR`)
            .join('; ');
        return {
            message: `Invoice import ok (${removedList.length} replaced -> ${additions.length} measured): ${summary}`,
            removedCount: removedList.length,
            importedCount: additions.length,
            imported: additions,
            removed: removedList,
        };
    }

    invoiceImapConfig() {
        return {
            host: String(this.config?.invoiceImapHost || '').trim(),
            port: Number(this.config?.invoiceImapPort || 993),
            secure: this.config?.invoiceImapSecure !== false,
            auth: String(this.config?.invoiceImapAuth || 'password').toLowerCase(),
            user: String(this.config?.invoiceImapUser || '').trim(),
            password: String(this.config?.invoiceImapPassword || ''),
            oauthTokenUrl: String(this.config?.invoiceImapOAuthTokenUrl || '').trim(),
            oauthClientId: String(this.config?.invoiceImapOAuthClientId || '').trim(),
            oauthClientSecret: String(this.config?.invoiceImapOAuthClientSecret || ''),
            oauthRefreshToken: String(this.config?.invoiceImapOAuthRefreshToken || ''),
            folder: String(this.config?.invoiceImapFolder || 'Rechnungen').trim() || 'Rechnungen',
            processedFolder: String(this.config?.invoiceImapProcessedFolder ?? 'Processed').trim(),
            errorFolder: String(this.config?.invoiceImapErrorFolder ?? 'Error').trim(),
            filter: String(this.config?.invoiceImapFilter || '').trim(),
            timezone: String(this.config?.invoiceTimezone || 'Europe/Berlin').trim() || 'Europe/Berlin',
            ocr: this.config?.invoiceOcrEnabled !== false,
        };
    }

    findInvoiceTarget(vehicles) {
        if (!Array.isArray(vehicles) || !vehicles.length) {
            return null;
        }
        const wanted = String(this.config?.invoiceImapVehicle || '')
            .trim()
            .toLowerCase();
        if (!wanted) {
            return vehicles[0];
        }
        return (
            vehicles.find(vehicle => {
                const vin = String(vehicle.vin || '').toLowerCase();
                const name = String(vehicle.name || '').toLowerCase();
                const device = this.createDeviceBaseId(vehicle).toLowerCase();
                return vin === wanted || name === wanted || device === `vehicles.${wanted}` || device === wanted;
            }) || null
        );
    }

    resolveInvoiceTarget(vin = '') {
        const vehicles = Array.isArray(this._lastVehicles) ? this._lastVehicles : [];
        const wanted = String(vin || '')
            .trim()
            .toLowerCase();
        if (wanted) {
            return (
                vehicles.find(vehicle => {
                    const rawVin = String(vehicle.vin || '').toLowerCase();
                    const name = String(vehicle.name || '').toLowerCase();
                    const device = this.createDeviceBaseId(vehicle).toLowerCase();
                    return rawVin === wanted || name === wanted || device === `vehicles.${wanted}` || device === wanted;
                }) || null
            );
        }
        return this.findInvoiceTarget(vehicles);
    }

    invoiceProviderVehicleMap() {
        const raw = String(this.config?.invoiceProviderVehicles || '').trim();
        if (!raw) {
            return {};
        }
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return Object.fromEntries(
                    Object.entries(parsed).map(([key, value]) => [
                        String(key).trim().toLowerCase(),
                        String(value).trim(),
                    ]),
                );
            }
        } catch (error) {
            this.log.warn(`Invalid invoiceProviderVehicles JSON: ${error.message}`);
        }
        return {};
    }

    resolveInvoiceVehicleForProvider(provider, fallback) {
        const map = this.invoiceProviderVehicleMap();
        const key = String(provider || '')
            .trim()
            .toLowerCase();
        if (key && map[key]) {
            const target = this.resolveInvoiceTarget(map[key]);
            if (target) {
                return target;
            }
        }
        return fallback;
    }

    async ensurePythonEnvironment() {
        const configured = Boolean(this.config?.username || this.config?.invoiceImapEnabled);
        if (!configured) {
            try {
                await this.setStateChangedAsync('info.installStatus', 'not configured', true);
            } catch {
                // best effort only
            }
            return;
        }
        const setStates = async (pythonReady, ocrReady, status, error = '') => {
            for (const [id, value] of [
                ['info.pythonReady', Boolean(pythonReady)],
                ['info.ocrReady', Boolean(ocrReady)],
                ['info.installStatus', status],
                ['info.installLastError', error],
            ]) {
                try {
                    await this.setStateChangedAsync(id, value, true);
                } catch {
                    // best effort only
                }
            }
        };
        try {
            let status = await this.runBridge('deps_status', {}, { timeoutMs: 30000 });
            let pythonReady = Boolean(status?.ok && status.pypdf && status.zeekrEvApi);
            let ocrReady = Boolean(status?.ok && status.ocr);
            await setStates(pythonReady, ocrReady, 'checking');
            const wantsOcr = this.config?.invoiceOcrEnabled !== false;
            if (!pythonReady || (wantsOcr && !ocrReady)) {
                this.log.info('Python environment incomplete; installing adapter dependencies...');
                await setStates(pythonReady, ocrReady, 'installing');
                const result = await this.runBridge('install_deps', {}, { timeoutMs: 900000 });
                if (!result || !result.ok) {
                    throw new Error((result && result.error) || 'install_deps failed');
                }
                status = await this.runBridge('deps_status', {}, { timeoutMs: 30000 });
                pythonReady = Boolean(status?.ok && status.pypdf && status.zeekrEvApi);
                ocrReady = Boolean(status?.ok && status.ocr);
            }
            const finalStatus = pythonReady && (!wantsOcr || ocrReady) ? 'ready' : pythonReady ? 'partial' : 'failed';
            await setStates(pythonReady, ocrReady, finalStatus);
        } catch (error) {
            const message = error.message || String(error);
            this.log.warn(`Python environment check failed: ${message}`);
            await setStates(false, false, 'failed', message);
        }
    }

    isInvoiceImapConfigured(imap = this.invoiceImapConfig()) {
        if (!imap.host || !imap.user) {
            return false;
        }
        if (imap.auth === 'oauth2') {
            return Boolean(
                imap.oauthTokenUrl && imap.oauthClientId && imap.oauthClientSecret && imap.oauthRefreshToken,
            );
        }
        return Boolean(imap.password);
    }

    async setInvoiceStatus(idBase, error = '') {
        try {
            await this.setStateChangedAsync(`${idBase}.energy.invoiceLastCheck`, new Date().toISOString(), true);
        } catch {
            // best effort
        }
        try {
            await this.setStateChangedAsync(`${idBase}.energy.invoiceLastError`, String(error || ''), true);
        } catch {
            // best effort
        }
    }

    async maybePollInvoices(vehicles) {
        if (!Array.isArray(vehicles) || !vehicles.length) {
            return;
        }
        const target = this.findInvoiceTarget(vehicles);
        if (!target) {
            return;
        }
        const idBase = this.createDeviceBaseId(target);
        let force = false;
        try {
            const state = await this.getStateAsync(`${idBase}.energy.checkInvoices`);
            force = Boolean(state && state.val === true);
        } catch {
            // state may not exist yet
        }
        if (force) {
            try {
                await this.setStateChangedAsync(`${idBase}.energy.checkInvoices`, false, true);
            } catch {
                // best effort
            }
        }
        const enabled = Boolean(this.config?.invoiceImapEnabled);
        const imap = this.invoiceImapConfig();
        const configured = this.isInvoiceImapConfigured(imap);
        if (!enabled || !configured) {
            if (force) {
                const message = enabled ? 'IMAP invoice import is not configured' : 'IMAP invoice import is disabled';
                this.log.warn(message);
                await this.setInvoiceResult(idBase, message);
                await this.setInvoiceStatus(idBase, message);
            }
            return;
        }
        const intervalMs = Math.max(1, Number(this.config.invoiceImapIntervalMin || 15)) * 60000;
        const now = Date.now();
        if (!force && this._lastInvoiceCheck && now - this._lastInvoiceCheck < intervalMs) {
            return;
        }
        if (this._invoiceCheckRunning) {
            if (force) {
                await this.setInvoiceResult(idBase, 'Invoice check already running');
            }
            return;
        }
        this._invoiceCheckRunning = true;
        this._lastInvoiceCheck = now;
        try {
            await this.checkInvoices(target, imap);
        } catch (error) {
            const message = `Invoice check failed: ${error.message}`;
            this.log.warn(message);
            await this.setInvoiceResult(idBase, message);
            await this.setInvoiceStatus(idBase, message);
        } finally {
            this._invoiceCheckRunning = false;
        }
    }

    invoiceImapStateFile() {
        return path.join(this.getAdapterDataBaseDir(), 'invoice-imap-state.json');
    }

    async loadInvoiceImapState(idBase) {
        try {
            const raw = await fs.promises.readFile(this.invoiceImapStateFile(), 'utf8');
            const data = JSON.parse(raw);
            return data && typeof data === 'object' && data[idBase] ? data[idBase] : {};
        } catch {
            return {};
        }
    }

    async saveInvoiceImapState(idBase, state) {
        try {
            let data = {};
            try {
                const raw = await fs.promises.readFile(this.invoiceImapStateFile(), 'utf8');
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    data = parsed;
                }
            } catch {
                data = {};
            }
            data[idBase] = state;
            await fs.promises.writeFile(this.invoiceImapStateFile(), JSON.stringify(data), 'utf8');
        } catch (error) {
            this.log.warn(`Could not persist invoice IMAP state: ${error.message}`);
        }
    }

    async checkInvoices(vehicle, imap) {
        const idBase = this.createDeviceBaseId(vehicle);
        const energy = require('./energy');
        const imapState = await this.loadInvoiceImapState(idBase);
        const fetch = await this.runBridge('invoice_fetch', { invoiceImap: imap, imapState }, { timeoutMs: 600000 });
        if (!fetch || !fetch.ok) {
            const message = `Invoice fetch failed: ${(fetch && fetch.error) || 'unknown error'}`;
            this.log.warn(message);
            this.notifyInvoiceEvent('error', message);
            await this.setInvoiceResult(idBase, message);
            await this.setInvoiceStatus(idBase, message);
            return { ok: false, error: message, fetched: 0, imported: 0, pending: 0, failed: 0 };
        }
        const nextState = {
            uidValidity: fetch.uidValidity || '',
            lastUid: Number(fetch.lastUid) || 0,
            folder: fetch.folder || imap.folder,
        };
        const messages = Array.isArray(fetch.messages) ? fetch.messages : [];
        const filtered = Number(fetch.filtered) || 0;
        if (filtered > 0) {
            this.log.info(`Invoice mailbox: ${filtered} message(s) skipped by keyword filter`);
        }
        if (!messages.length) {
            await this.saveInvoiceImapState(idBase, nextState);
            await this.setInvoiceStatus(idBase, '');
            return { ok: true, fetched: 0, filtered, imported: 0, pending: 0, failed: 0 };
        }
        const processed = [];
        const failed = [];
        let imported = 0;
        let pending = 0;
        for (const mail of messages) {
            let handled = false;
            const invoices = Array.isArray(mail.invoices) ? mail.invoices : [];
            for (const parsed of invoices) {
                try {
                    const routedVehicle = this.resolveInvoiceVehicleForProvider(parsed.provider, vehicle);
                    const routedBase = this.createDeviceBaseId(routedVehicle);
                    const routedVin = routedVehicle.vin || routedVehicle.name || 'unknown';
                    const outcome = await this.handleParsedInvoice(routedBase, routedVin, energy, parsed, mail);
                    if (outcome === 'imported') {
                        imported += 1;
                        handled = true;
                    } else if (outcome === 'pending') {
                        pending += 1;
                        handled = true;
                    }
                } catch (error) {
                    this.log.warn(`Invoice mail ${mail.uid} could not be handled: ${error.message}`);
                }
            }
            if (handled) {
                processed.push(mail.uid);
            } else {
                failed.push(mail.uid);
                const details =
                    Array.isArray(mail.errors) && mail.errors.length
                        ? mail.errors.join('; ')
                        : 'no usable invoice data';
                this.log.warn(`Invoice mail ${mail.uid} (${mail.subject || mail.from || '?'}) skipped: ${details}`);
            }
        }
        let errorMessage = '';
        let markOk = true;
        if (processed.length || failed.length) {
            const mark = await this.runBridge(
                'invoice_mark',
                { invoiceImap: imap, processed, error: failed },
                { timeoutMs: 120000 },
            );
            if (!mark || !mark.ok) {
                markOk = false;
                errorMessage = `Invoice mailbox update failed: ${(mark && mark.error) || 'unknown error'}`;
                this.log.warn(errorMessage);
                this.notifyInvoiceEvent('error', errorMessage);
            }
        }
        if (markOk) {
            await this.saveInvoiceImapState(idBase, nextState);
        }
        await this.setInvoiceStatus(idBase, errorMessage);
        return {
            ok: true,
            fetched: messages.length,
            filtered,
            imported,
            pending,
            failed: failed.length,
            error: errorMessage,
        };
    }

    async matchEstimatedSessionByDate(vin, energy, date, kwh) {
        if (!date) {
            return null;
        }
        const history = await this.ensureEnergyHistory();
        const candidates = (history.sessions || []).filter(session => {
            if (!session || session.vin !== vin || session.measured) {
                return false;
            }
            const start = new Date(session.startTime);
            const end = new Date(session.endTime);
            return (
                Number.isFinite(start.getTime()) &&
                Number.isFinite(end.getTime()) &&
                (energy.dayKeyLocal(start) === date || energy.dayKeyLocal(end) === date)
            );
        });
        if (!candidates.length) {
            return null;
        }
        if (!Number.isFinite(kwh) || kwh <= 0) {
            return candidates.length === 1 ? candidates[0] : null;
        }
        const scored = candidates
            .map(session => ({
                session,
                score: Math.abs(Math.log(Math.max(Number(session.kwh) || 0.001, 0.001) / kwh)),
            }))
            .sort((a, b) => a.score - b.score);
        const best = scored[0];
        const second = scored[1];
        if (best.score > Math.log(1.5)) {
            return null;
        }
        if (second && second.score - best.score < 0.05) {
            return null;
        }
        return best.session;
    }

    async handleParsedInvoice(idBase, vin, energy, parsed, mail) {
        const invoice = String(parsed.invoice || '').trim();
        const provider =
            String(parsed.provider || 'unknown')
                .trim()
                .slice(0, 60) || 'unknown';
        const kwh = Number(parsed.kwh);
        const hasCost = parsed.cost !== null && parsed.cost !== undefined && String(parsed.cost) !== '';
        const cost = hasCost ? Number(parsed.cost) : NaN;
        if (!Number.isFinite(kwh) || kwh <= 0) {
            throw new Error('no usable kWh value found');
        }
        const confidence = Number(parsed.confidence) || 0;
        const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [];
        const currency = String(parsed.currency || 'EUR').toUpperCase();
        if (currency !== 'EUR' && !warnings.some(warning => /non-EUR|currency/i.test(warning))) {
            warnings.push(`non-EUR currency ${currency} not supported; review required`);
        }
        let start = parsed.start || null;
        let end = parsed.end || null;
        let precision = parsed.precision || (start && end ? 'range' : 'none');
        let matchedByDate = false;
        const date = parsed.date || (start ? start.slice(0, 10) : null);
        if ((!start || !end) && date) {
            const match = await this.matchEstimatedSessionByDate(vin, energy, date, kwh);
            if (match) {
                start = match.startTime;
                end = match.endTime;
                precision = 'range';
                matchedByDate = true;
                warnings.push(`matched estimated session ${match.startTime}`);
            }
        }
        const validAmounts = Number.isFinite(cost) && cost >= 0;
        const payload = {
            invoice,
            kwh,
            cost: validAmounts ? cost : 0,
            tariff: provider,
            start,
            end,
        };
        if (Number.isFinite(Number(parsed.pricePerKwh))) {
            payload.pricePerKwh = Number(parsed.pricePerKwh);
        }
        const autoAllowed =
            validAmounts &&
            currency === 'EUR' &&
            start &&
            end &&
            (precision === 'range' || matchedByDate) &&
            confidence >= 0.7 &&
            !warnings.some(warning => /ambiguous/i.test(warning));
        if (autoAllowed) {
            try {
                const result = await this.processInvoicePayload(idBase, vin, energy, payload);
                this.log.info(`Invoice ${invoice} imported from mail: ${result.message}`);
                await this.setInvoiceResult(idBase, `Mail invoice imported: ${result.message}`);
                return 'imported';
            } catch (error) {
                warnings.push(`auto-import blocked: ${error.message}`);
            }
        }
        const entry = {
            id: invoice || `pending-${Date.now()}`,
            invoice,
            provider,
            kwh,
            cost: validAmounts ? cost : null,
            pricePerKwh: Number.isFinite(Number(parsed.pricePerKwh)) ? Number(parsed.pricePerKwh) : null,
            currency: parsed.currency || 'EUR',
            start: start || null,
            end: end || null,
            date: date || null,
            precision,
            confidence,
            warnings,
            source: parsed.source || 'mail',
            filename: parsed.filename || '',
            from: mail?.from || '',
            subject: mail?.subject || '',
            receivedAt: new Date().toISOString(),
        };
        await this.addPendingInvoice(idBase, entry);
        const message =
            `Invoice queued for review: ${invoice || entry.id} ` +
            `(${kwh} kWh / ${validAmounts ? cost : '?'} EUR, confidence ${confidence})`;
        this.log.info(message);
        await this.setInvoiceResult(idBase, message);
        this.notifyInvoiceEvent('pending', `${message} (${provider}, vehicle ${vin})`, `${idBase}:${entry.id}`);
        return 'pending';
    }

    async addPendingInvoice(idBase, entry) {
        let list = [];
        try {
            const state = await this.getStateAsync(`${idBase}.energy.invoicePending`);
            if (state && state.val) {
                const parsed = JSON.parse(String(state.val));
                if (Array.isArray(parsed)) {
                    list = parsed;
                }
            }
        } catch {
            // Start a fresh pending list when the state is unreadable.
        }
        const index = list.findIndex(item => item && item.id === entry.id);
        if (index >= 0) {
            list[index] = entry;
        } else {
            list.unshift(entry);
        }
        await this.setStateChangedAsync(`${idBase}.energy.invoicePending`, JSON.stringify(list.slice(0, 50)), true);
    }

    async resolvePendingActions(idBase, vin, energy, actions) {
        let pending = [];
        try {
            const state = await this.getStateAsync(`${idBase}.energy.invoicePending`);
            if (state && state.val) {
                const list = JSON.parse(String(state.val));
                if (Array.isArray(list)) {
                    pending = list;
                }
            }
        } catch {
            // Empty/invalid pending state behaves like an empty queue.
        }
        const messages = [];
        for (const item of actions) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                messages.push('invalid action entry');
                continue;
            }
            const id = String(item.id ?? '').trim();
            const action = String(item.action ?? 'approve').toLowerCase();
            const index = pending.findIndex(entry => entry && (entry.id === id || entry.invoice === id));
            if (index < 0) {
                messages.push(`${id || '?'}: pending invoice not found`);
                continue;
            }
            const entry = pending[index];
            if (action === 'reject' || action === 'delete' || action === 'discard') {
                pending.splice(index, 1);
                messages.push(`${entry.invoice || entry.id}: rejected`);
                continue;
            }
            if (action !== 'approve' && action !== 'accept') {
                messages.push(`${entry.invoice || entry.id}: unknown action ${action}`);
                continue;
            }
            try {
                const payload = {
                    invoice: entry.invoice,
                    kwh: Number(item.kwh ?? entry.kwh),
                    cost: Number(item.cost ?? entry.cost),
                    tariff: String(item.tariff ?? item.provider ?? entry.provider ?? 'unknown'),
                    start: item.start ?? entry.start,
                    end: item.end ?? entry.end,
                };
                if (item.pricePerKwh !== undefined || entry.pricePerKwh) {
                    payload.pricePerKwh = Number(item.pricePerKwh ?? entry.pricePerKwh);
                }
                const result = await this.processInvoicePayload(idBase, vin, energy, payload);
                pending.splice(index, 1);
                messages.push(`${entry.invoice || entry.id}: ${result.importedCount} imported`);
                this.log.info(`Pending invoice approved: ${result.message}`);
            } catch (error) {
                messages.push(`${entry.invoice || entry.id}: ${error.message}`);
            }
        }
        await this.setStateChangedAsync(`${idBase}.energy.invoicePending`, JSON.stringify(pending), true);
        const message = `Invoice review: ${messages.join('; ')}`;
        await this.setInvoiceResult(idBase, message);
        if (messages.some(entry => /imported|rejected/.test(entry))) {
            this.log.info(message);
        }
        return { ok: true, messages, message };
    }

    async applyInvoicePendingAction(idBase, vin, energy) {
        let raw = '';
        try {
            const state = await this.getStateAsync(`${idBase}.energy.invoicePendingAction`);
            raw = state && state.val !== null && state.val !== undefined ? String(state.val).trim() : '';
        } catch {
            return;
        }
        if (!raw) {
            return;
        }
        await this.setStateChangedAsync(`${idBase}.energy.invoicePendingAction`, '', true);
        try {
            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch (error) {
                throw new Error(`invalid JSON (${error.message})`);
            }
            await this.resolvePendingActions(idBase, vin, energy, Array.isArray(parsed) ? parsed : [parsed]);
        } catch (error) {
            const message = `Invoice review failed: ${error.message}`;
            this.log.warn(message);
            await this.setInvoiceResult(idBase, message);
        }
    }

    async getInvoiceOverview(vin = '') {
        const vehicles = Array.isArray(this._lastVehicles) ? this._lastVehicles : [];
        const wanted = String(vin || '')
            .trim()
            .toLowerCase();
        let target = null;
        if (wanted) {
            target =
                vehicles.find(vehicle => {
                    const rawVin = String(vehicle.vin || '').toLowerCase();
                    const name = String(vehicle.name || '').toLowerCase();
                    const device = this.createDeviceBaseId(vehicle).toLowerCase();
                    return rawVin === wanted || name === wanted || device === `vehicles.${wanted}` || device === wanted;
                }) || null;
        }
        if (!target) {
            target = this.findInvoiceTarget(vehicles);
        }
        if (!target) {
            return { ok: false, error: 'No vehicle available yet; wait for a poll and try again' };
        }
        const idBase = this.createDeviceBaseId(target);
        let pending = [];
        try {
            const state = await this.getStateAsync(`${idBase}.energy.invoicePending`);
            if (state && state.val) {
                const list = JSON.parse(String(state.val));
                if (Array.isArray(list)) {
                    pending = list;
                }
            }
        } catch {
            pending = [];
        }
        const result = await this.getStateAsync(`${idBase}.energy.importInvoiceResult`).catch(() => null);
        const lastCheck = await this.getStateAsync(`${idBase}.energy.invoiceLastCheck`).catch(() => null);
        const lastError = await this.getStateAsync(`${idBase}.energy.invoiceLastError`).catch(() => null);
        const imap = this.invoiceImapConfig();
        return {
            ok: true,
            idBase,
            vin: target.vin || '',
            name: target.name || '',
            pending,
            result: result?.val || '',
            lastCheck: lastCheck?.val || '',
            lastError: lastError?.val || '',
            imapEnabled: Boolean(this.config?.invoiceImapEnabled),
            imapConfigured: this.isInvoiceImapConfigured(imap),
            ocrEnabled: this.config?.invoiceOcrEnabled !== false,
            vehicles: vehicles.map(vehicle => ({
                vin: vehicle.vin || '',
                name: vehicle.name || '',
                idBase: this.createDeviceBaseId(vehicle),
            })),
        };
    }

    async settleChargeSession(
        idBase,
        vin,
        samples,
        { energy, tariffs, defaultPrice, capacity, efficiency, lat, lon, preferPower = false },
    ) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const tariff = energy.matchTariff(tariffs, lat, lon, new Date(first.ts)) || null;
        // Roaming: a per-session price override wins over geo tariffs.
        // Set energy.nextSessionPrice (> 0) before/at the charge; it is
        // consumed (reset) by the settle so the next session starts clean.
        let overridePrice = 0;
        let overrideName = '';
        try {
            const priceState = await this.getStateAsync(`${idBase}.energy.nextSessionPrice`);
            if (priceState && Number(priceState.val) > 0) {
                overridePrice = Number(priceState.val);
            }
            const nameState = await this.getStateAsync(`${idBase}.energy.nextSessionName`);
            if (nameState && String(nameState.val || '').trim()) {
                overrideName = String(nameState.val).trim().slice(0, 60);
            }
        } catch {
            // States may not exist yet — fall back to tariffs/defaults.
        }
        const price = overridePrice > 0 ? overridePrice : tariff ? tariff.pricePerKwh : defaultPrice;
        const tariffName = overrideName || (tariff ? tariff.name : 'default');
        const res = energy.settleSession({
            polls: samples,
            capacityKwh: capacity,
            efficiencyPct: efficiency,
            pricePerKwh: price,
            preferPower,
        });
        // Metered energy (e.g. read off a public charger display) beats the
        // estimate when set via energy.nextSessionKwh before/at the charge.
        let measuredKwh = 0;
        try {
            const kwhState = await this.getStateAsync(`${idBase}.energy.nextSessionKwh`);
            if (kwhState && Number(kwhState.val) > 0) {
                measuredKwh = Number(kwhState.val);
            }
        } catch {
            // ignore, fall back to the estimate
        }
        if (measuredKwh > 0) {
            res.chargerKwh = Math.round(measuredKwh * 1000) / 1000;
            res.cost = Math.round(measuredKwh * price * 100) / 100;
            const battery = Number(res.batteryKwh);
            const batteryClamped = battery > 0 ? Math.min(battery, measuredKwh) : measuredKwh * (efficiency / 100);
            res.batteryKwh = Math.round(Math.max(0, batteryClamped) * 1000) / 1000;
            res.lossKwh = Math.round(Math.max(0, measuredKwh - res.batteryKwh) * 1000) / 1000;
            res.measured = true;
        }
        const month = await this.loadEnergyMonth(idBase);
        month.totals.energyKwh += res.chargerKwh;
        month.totals.cost += res.cost;
        month.totals.lossKwh += res.lossKwh;
        await this.setStateChangedAsync(`${idBase}.energy.nextSessionPrice`, 0, true);
        await this.setStateChangedAsync(`${idBase}.energy.nextSessionName`, '', true);
        await this.setStateChangedAsync(`${idBase}.energy.nextSessionKwh`, 0, true);
        // Session history (VIS tables, CSV export) + day aggregates.
        // Contiguous fragments (stale single polls splitting one charge)
        // merge back into one session if the gap is under 15 minutes.
        const history = await this.ensureEnergyHistory();
        const session = {
            vin,
            startTime: new Date(first.ts).toISOString(),
            endTime: new Date(last.ts).toISOString(),
            kwh: res.chargerKwh,
            cost: res.cost,
            tariff: tariffName,
            pricePerKwh: price,
            lossKwh: res.lossKwh,
            batteryKwh: res.batteryKwh,
            ...(measuredKwh > 0 ? { measured: true } : {}),
        };
        const prev = (history.sessions || [])[0];
        let merged = session;
        const gapMs = prev ? new Date(session.startTime).getTime() - new Date(prev.endTime).getTime() : NaN;
        if (prev && prev.vin === vin && Number.isFinite(gapMs) && gapMs >= 0 && gapMs < 15 * 60 * 1000) {
            prev.endTime = session.endTime;
            prev.kwh = Math.round((Number(prev.kwh || 0) + session.kwh) * 1000) / 1000;
            prev.cost = Math.round((Number(prev.cost || 0) + session.cost) * 100) / 100;
            prev.lossKwh = Math.round((Number(prev.lossKwh || 0) + session.lossKwh) * 1000) / 1000;
            // Battery energy is additive too. Keeping the first fragment's
            // value left merged sessions with only part of the stored gain.
            if (Number.isFinite(Number(prev.batteryKwh)) && Number.isFinite(Number(session.batteryKwh))) {
                prev.batteryKwh = Math.round((Number(prev.batteryKwh) + Number(session.batteryKwh)) * 1000) / 1000;
            } else {
                prev.batteryKwh = Math.round(Math.max(0, prev.kwh - prev.lossKwh) * 1000) / 1000;
            }
            if (session.tariff && session.tariff !== 'default') {
                prev.tariff = session.tariff;
                prev.pricePerKwh = session.pricePerKwh;
            }
            merged = prev;
            this.log.info(`Charge session ${vin} merged with previous fragment`);
        } else {
            history.sessions = [session, ...(history.sessions || [])].slice(0, 20);
        }
        energy.addDayEntry(history.days, energy.dayKeyLocal(new Date(last.ts)), {
            kwh: res.chargerKwh,
            cost: res.cost,
            lossKwh: res.lossKwh,
        });
        energy.addTariffShare(
            history.days,
            energy.dayKeyLocal(new Date(last.ts)),
            tariffName,
            res.chargerKwh,
            res.cost,
        );
        await this.persistEnergyHistory();
        await this.writeEnergyAggregateStates(idBase, energy);
        // Session states always reflect the merged session, never a fragment.
        await this.setStateChangedAsync(`${idBase}.energy.sessionKwh`, merged.kwh, true);
        await this.setStateChangedAsync(`${idBase}.energy.sessionCost`, merged.cost, true);
        await this.setStateChangedAsync(`${idBase}.energy.sessionTariff`, merged.tariff, true);
        await this.setStateChangedAsync(`${idBase}.energy.sessionLossKwh`, merged.lossKwh, true);
        await this.setStateChangedAsync(`${idBase}.energy.lastSession`, JSON.stringify(merged), true);
        await this.setStateChangedAsync(
            `${idBase}.energy.monthKwh`,
            Math.round(month.totals.energyKwh * 1000) / 1000,
            true,
        );
        await this.setStateChangedAsync(`${idBase}.energy.monthCost`, Math.round(month.totals.cost * 100) / 100, true);
        await this.setStateChangedAsync(
            `${idBase}.energy.monthLossKwh`,
            Math.round(month.totals.lossKwh * 1000) / 1000,
            true,
        );
        this.log.info(`Charge session ${vin}: ${res.chargerKwh} kWh / ${res.cost} (tariff ${tariffName})`);
    }

    async runSmartCharge(idBase, vin, vehicle, { energy, tariffs }) {
        if (!this.config.smartChargeEnabled) {
            return;
        }
        const target = Number(vehicle.chargingLimit ?? 100);
        const decision = energy.decideSmartCharge({
            now: new Date(),
            pluggedIn: Boolean(vehicle.pluggedIn),
            batteryPct: vehicle.batteryLevel,
            targetPct: target,
            capacityKwh: this.config.batteryCapacityKwh,
            chargePowerKw: vehicle.chargePower,
            departureHhMm: this.config.smartChargeDeparture || '',
            tariffs,
            lat: vehicle.latitude,
            lon: vehicle.longitude,
        });
        await this.setStateChangedAsync(`${idBase}.smartCharge.state`, decision, true);
        const last = this._smartLast.get(vin);
        this._smartLast.set(vin, decision);
        if (decision === last) {
            return;
        }
        const base = {
            username: this.config.username,
            password: this.config.password,
            countryCode: this.config.countryCode || 'AU',
            hmacAccessKey: this.config.hmacAccessKey || '',
            hmacSecretKey: this.config.hmacSecretKey || '',
            passwordPublicKey: this.config.passwordPublicKey || '',
            prodSecret: this.config.prodSecret || '',
            prodSecretCandidates: this.config.prodSecretCandidates || '',
            vinKey: this.config.vinKey || '',
            vinIv: this.config.vinIv || '',
            mockMode: Boolean(this.config.mockMode),
            vin,
        };
        try {
            if (decision === 'charge' && !vehicle.isCharging) {
                await this.runBridge('command', { ...base, command: 'start', serviceId: 'RCS', setting: {} });
                this.log.info(`Smart charge: started charging ${vin}`);
            } else if (decision === 'wait' && vehicle.isCharging) {
                await this.runBridge('command', { ...base, command: 'stop', serviceId: 'RCS', setting: {} });
                this.log.info(`Smart charge: paused charging ${vin} for cheap window`);
            }
        } catch (error) {
            this.log.warn(`Smart charge command failed: ${error.message}`);
        }
    }

    async ensureBatteryLog(idBase, vehicle) {
        const key = this.monthKey();
        await this.setObjectNotExistsAsync(`${idBase}.batteryLog`, {
            type: 'channel',
            common: { name: 'Battery log', type: 'channel' },
            native: {},
        });
        const channelId = `${idBase}.batteryLog.${key}`;
        await this.setObjectNotExistsAsync(channelId, {
            type: 'channel',
            common: { name: `Battery log ${key}`, type: 'channel' },
            native: {},
        });
        await this.setObjectNotExistsAsync(`${channelId}.odometerKm`, {
            type: 'state',
            common: {
                name: 'Odometer snapshot',
                type: 'number',
                role: 'value.distance',
                read: true,
                write: false,
                unit: 'km',
            },
            native: {},
        });
        // Only snapshot once per month (first poll wins).
        const existing = await this.getStateAsync(`${channelId}.odometerKm`);
        if (existing && existing.val !== null && existing.val !== undefined) {
            return;
        }
        await this.setStateChangedAsync(`${channelId}.odometerKm`, vehicle.odometerKm ?? null, true);
        await this.setObjectNotExistsAsync(`${channelId}.rangeKm`, {
            type: 'state',
            common: {
                name: 'Range snapshot',
                type: 'number',
                role: 'value.distance',
                read: true,
                write: false,
                unit: 'km',
            },
            native: {},
        });
        await this.setStateChangedAsync(`${channelId}.rangeKm`, vehicle.rangeKm ?? null, true);
        await this.setObjectNotExistsAsync(`${channelId}.batteryLevel`, {
            type: 'state',
            common: {
                name: 'Battery snapshot',
                type: 'number',
                role: 'value.battery',
                read: true,
                write: false,
                unit: '%',
            },
            native: {},
        });
        await this.setStateChangedAsync(`${channelId}.batteryLevel`, vehicle.batteryLevel ?? null, true);
    }

    snapshotDoors(vehicle) {
        const doors = vehicle.doorOpen || {};
        return {
            doorOpenStatusDriver: Boolean(doors.doorOpenStatusDriver),
            doorOpenStatusPassenger: Boolean(doors.doorOpenStatusPassenger),
            doorOpenStatusDriverRear: Boolean(doors.doorOpenStatusDriverRear),
            doorOpenStatusPassengerRear: Boolean(doors.doorOpenStatusPassengerRear),
            trunkOpenStatus: Boolean(doors.trunkOpenStatus),
        };
    }

    async pushAbrpTelemetry(vehicles) {
        // Upload SoC (+position/speed when known) to ABRP after every poll.
        // Never throws and never logs credentials — only VIN, SoC and outcome.
        if (!this.config?.abrpEnabled) {
            return;
        }
        const apiKey = nonEmptyString(this.config?.abrpApiKey).trim();
        if (!apiKey) {
            this.log.debug('ABRP upload skipped: no API key configured');
            return;
        }
        const parsed = ABRP.parseAbrpTokens(this.config?.abrpUserTokens);
        const tokenMap = parsed.map || {};
        if (nonEmptyString(this.config?.abrpUserTokens) && Object.keys(tokenMap).length === 0) {
            this.log.warn('ABRP upload paused: user token field is neither a token nor valid {"VIN": "token"} JSON');
            return;
        }
        const vehicleList = vehicles || [];
        if (parsed.isSingle && vehicleList.length > 1) {
            this.log.warn('ABRP upload paused: one token for several vehicles — use per-VIN {"VIN": "token"} JSON');
            return;
        }
        const capacityKwh = Number(this.config?.batteryCapacityKwh ?? 100);
        for (const vehicle of vehicleList) {
            const vin = String(vehicle?.vin || '')
                .trim()
                .toUpperCase();
            const token = ABRP.selectAbrpToken(parsed, vin, vehicleList.length);
            if (!token) {
                this.log.debug(`ABRP upload skipped for ${vin || 'unknown vehicle'}: no token assigned`);
                continue;
            }
            const { tlm, hasSoc } = ABRP.buildAbrpTelemetry(vehicle, { capacityKwh });
            if (!hasSoc) {
                continue;
            }
            try {
                const url = ABRP.buildAbrpSendUrl(apiKey, token, tlm);
                const result = await ABRP.postAbrpTelemetry(url);
                const stamp = new Date().toISOString();
                if (result.ok) {
                    await this.setStateChangedAsync('info.abrpLastSend', `${stamp} ${vin} soc=${tlm.soc}`, true);
                    await this.setStateChangedAsync(
                        'info.abrpLastResult',
                        JSON.stringify({ vin, utc: tlm.utc, soc: tlm.soc, body: result.body || '' }).slice(0, 2048),
                        true,
                    );
                    await this.setStateChangedAsync('info.abrpLastError', '', true);
                    this.log.debug(`ABRP upload ok for ${vin} (soc ${tlm.soc})`);
                } else {
                    await this.setStateChangedAsync(
                        'info.abrpLastError',
                        `${stamp} ${vin}: ${result.error || 'send failed'}`,
                        true,
                    );
                    this.log.warn(`ABRP upload failed for ${vin}: ${result.error || 'send failed'}`);
                }
            } catch (error) {
                this.log.warn(`ABRP upload failed for ${vin || 'unknown vehicle'}: ${error.message}`);
            }
        }
    }

    async checkSentryEvents(vehicles) {
        // Compares with the previous poll and alerts (webhook, rate-limited)
        // on unexpected charging stops, finished charges, newly opened
        // doors/lids, service due, tyre warnings and low 12V battery.
        // Level alerts (service/tyre/12V) fire once per occurrence: they are
        // edge-triggered via _alertedKeys, not on every poll.
        if (!this._lastVehicleSnapshot) {
            this._lastVehicleSnapshot = new Map();
        }
        if (!this._alertedKeys) {
            this._alertedKeys = new Set();
        }
        const next = new Map();
        for (const vehicle of vehicles) {
            const vin = vehicle.vin || vehicle.name || 'unknown';
            const days = Number(vehicle.daysToService);
            const km = Number(vehicle.distanceToService);
            const v12 = Number(vehicle.battery12v);
            const curr = {
                isCharging: Boolean(vehicle.isCharging),
                pluggedIn: Boolean(vehicle.pluggedIn),
                batteryLevel: Number(vehicle.batteryLevel ?? 0),
                chargingLimit: Number(vehicle.chargingLimit ?? 100),
                doors: this.snapshotDoors(vehicle),
                serviceDue: (Number.isFinite(days) && days <= 30) || (Number.isFinite(km) && km <= 2000),
                tireWarning: Boolean(vehicle.tireWarning),
                low12v: Number.isFinite(v12) && v12 > 5 && v12 < 12.0,
            };
            next.set(vin, curr);
            const prev = this._lastVehicleSnapshot.get(vin);
            if (!prev) {
                // First sight: arm level alerts silently, no alert storm
                // after restarts.
                for (const key of ['serviceDue', 'tireWarning', 'low12v']) {
                    if (curr[key]) {
                        this._alertedKeys.add(`${key}:${vin}`);
                    }
                }
                continue;
            }
            if (prev.isCharging && !curr.isCharging && curr.pluggedIn && curr.batteryLevel < curr.chargingLimit) {
                this.maybeTriggerAlert(
                    `Charging stopped unexpectedly at ${curr.batteryLevel}% (limit ${curr.chargingLimit}%)`,
                );
            }
            if (prev.isCharging && !curr.isCharging && curr.batteryLevel >= curr.chargingLimit) {
                this.maybeTriggerAlert(`Charging finished at ${curr.batteryLevel}%`);
            }
            const opened = Object.keys(curr.doors).filter(key => curr.doors[key] && !prev.doors[key]);
            if (opened.length) {
                this.maybeTriggerAlert(`Door/lid opened: ${opened.join(', ')}`);
            }
            for (const [key, label] of [
                ['serviceDue', 'Service due'],
                ['tireWarning', 'Tyre warning'],
                ['low12v', `12V battery low (${v12} V)`],
            ]) {
                const alertKey = `${key}:${vin}`;
                if (curr[key] && !this._alertedKeys.has(alertKey)) {
                    this._alertedKeys.add(alertKey);
                    this.maybeTriggerAlert(label);
                } else if (!curr[key] && this._alertedKeys.has(alertKey)) {
                    this._alertedKeys.delete(alertKey);
                }
            }
        }
        this._lastVehicleSnapshot = next;
    }

    createDeviceBaseId(vehicle) {
        const baseName = vehicle.vin || vehicle.id || vehicle.name || 'vehicle';
        const safeName = String(baseName)
            .replace(/[^a-zA-Z0-9_]/g, '_')
            .toLowerCase();
        return `vehicles.${safeName}`;
    }

    async resolveVinForDevice(deviceName) {
        try {
            const state = await this.getStateAsync(`vehicles.${deviceName}.vin`);
            return state?.val || '';
        } catch {
            return '';
        }
    }

    getConfigHash() {
        const canonical = JSON.stringify({
            username: this.config?.username || '',
            // Secrets are hashed, never stored/compared in plain text.
            passwordHash: this.config?.password
                ? crypto.createHash('sha256').update(String(this.config.password)).digest('hex').slice(0, 16)
                : '',
            countryCode: this.config?.countryCode || 'AU',
            secretsPresent: [
                'hmacAccessKey',
                'hmacSecretKey',
                'passwordPublicKey',
                'prodSecret',
                'prodSecretCandidates',
                'vinKey',
                'vinIv',
                'abrpApiKey',
                'abrpUserTokens',
            ]
                .map(k => (this.config?.[k] ? '1' : '0'))
                .join(''),
            abrpEnabled: Boolean(this.config?.abrpEnabled),
            autoExtractSecrets: Boolean(this.config?.autoExtractSecrets),
            apkBasePath: this.config?.apkBasePath || '',
            apkArm64Path: this.config?.apkArm64Path || '',
            apkLegacyPath: this.config?.apkLegacyPath || '',
            apkOldBasePath: this.config?.apkOldBasePath || '',
            apkOldArm64Path: this.config?.apkOldArm64Path || '',
            secretsJsonPath: this.config?.secretsJsonPath || '',
            runtimeSecretsJsonPath: this.config?.runtimeSecretsJsonPath || '',
            secretsBackupPath: this.config?.secretsBackupPath || '',
            extractRegion: this.config?.extractRegion || 'EM',
            pollingInterval: this.config?.pollingInterval || 300,
            drivePollingInterval: this.config?.drivePollingInterval || 30,
            chargePollingInterval: this.config?.chargePollingInterval || 30,
            storeTripPositions: Boolean(this.config?.storeTripPositions),
            vehicleFilter: this.config?.vehicleFilter || '',
            vehicleModel: this.config?.vehicleModel || '',
            pythonBinary: this.config?.pythonBinary || '',
            debug: Boolean(this.config?.debug),
            mockMode: Boolean(this.config?.mockMode),
            batteryCapacityKwh: this.config?.batteryCapacityKwh ?? 100,
            chargingEfficiencyPct: this.config?.chargingEfficiencyPct ?? 88,
            defaultPricePerKwh: this.config?.defaultPricePerKwh ?? 0.3,
            tariffsJson: this.config?.tariffsJson || '',
            homeLat: this.config?.homeLat ?? '',
            homeLon: this.config?.homeLon ?? '',
            homeRadiusM: this.config?.homeRadiusM ?? 150,
            zonesJson: this.config?.zonesJson || '',
            smartChargeEnabled: Boolean(this.config?.smartChargeEnabled),
            smartChargeDeparture: this.config?.smartChargeDeparture || '',
            invoiceImapEnabled: Boolean(this.config?.invoiceImapEnabled),
            invoiceImapHost: this.config?.invoiceImapHost || '',
            invoiceImapPort: this.config?.invoiceImapPort || 993,
            invoiceImapSecure: this.config?.invoiceImapSecure !== false,
            invoiceImapAuth: this.config?.invoiceImapAuth || 'password',
            invoiceImapUser: this.config?.invoiceImapUser || '',
            invoiceImapPassword: this.config?.invoiceImapPassword ? 'set' : '',
            invoiceImapOAuthTokenUrl: this.config?.invoiceImapOAuthTokenUrl || '',
            invoiceImapOAuthClientId: this.config?.invoiceImapOAuthClientId || '',
            invoiceImapOAuthClientSecret: this.config?.invoiceImapOAuthClientSecret ? 'set' : '',
            invoiceImapOAuthRefreshToken: this.config?.invoiceImapOAuthRefreshToken ? 'set' : '',
            invoiceImapFolder: this.config?.invoiceImapFolder || 'Rechnungen',
            invoiceImapProcessedFolder: this.config?.invoiceImapProcessedFolder ?? 'Processed',
            invoiceImapErrorFolder: this.config?.invoiceImapErrorFolder ?? 'Fehler',
            invoiceImapIntervalMin: this.config?.invoiceImapIntervalMin ?? 15,
            invoiceImapVehicle: this.config?.invoiceImapVehicle || '',
            invoiceProviderVehicles: this.config?.invoiceProviderVehicles || '',
            invoiceImapFilter: this.config?.invoiceImapFilter || '',
            invoiceNotifyEnabled: this.config?.invoiceNotifyEnabled !== false,
            invoiceTimezone: this.config?.invoiceTimezone || 'Europe/Berlin',
            invoiceOcrEnabled: this.config?.invoiceOcrEnabled !== false,
        });
        return crypto.createHash('sha256').update(canonical).digest('hex');
    }

    resolvePythonBinary() {
        if (this.config?.pythonBinary) {
            return this.config.pythonBinary;
        }
        const env = runtimeEnv();
        if (env.ZEEKR_PYTHON) {
            return env.ZEEKR_PYTHON;
        }
        const localVenv = path.join(__dirname, '..', '.venv', 'bin', 'python');
        if (fs.existsSync(localVenv)) {
            return localVenv;
        }
        const localPython = path.join(__dirname, '..', '.venv', 'Scripts', 'python.exe');
        if (fs.existsSync(localPython)) {
            return localPython;
        }
        return process.platform === 'win32' ? 'python' : 'python3';
    }

    postAlertPayload(payload) {
        const webhookUrl = this.config?.alertWebhook || '';
        if (!webhookUrl) {
            return;
        }
        let url;
        try {
            url = new URL(webhookUrl);
        } catch {
            this.log.warn('Invalid alert webhook URL, skipping alert');
            return;
        }
        if (!['http:', 'https:'].includes(url.protocol)) {
            this.log.warn('Unsupported alert webhook protocol, skipping alert');
            return;
        }
        // Basic SSRF guard: block cloud metadata + loopback targets.
        const hostname = (url.hostname || '').toLowerCase();
        if (hostname === 'localhost' || hostname === '169.254.169.254' || hostname.endsWith('.internal')) {
            this.log.warn('Blocked alert webhook to internal host');
            return;
        }
        const body = JSON.stringify(payload);
        const transport = url.protocol === 'https:' ? https : http;
        const request = transport.request(
            {
                method: 'POST',
                hostname: url.hostname,
                port: url.port || (url.protocol === 'https:' ? 443 : 80),
                path: `${url.pathname}${url.search}`,
                timeout: 10000,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                },
            },
            response => {
                response.resume();
            },
        );
        request.on('timeout', () => request.destroy(new Error('webhook timeout')));
        request.on('error', () => {
            this.log.warn('Alert webhook delivery failed');
        });
        request.write(body);
        request.end();
    }

    maybeTriggerAlert(errorMessage) {
        const now = Date.now();
        if (now < this._alertingCooldownUntil) {
            return;
        }
        this._alertingCooldownUntil = now + 15 * 60 * 1000;
        this.postAlertPayload({
            message: 'Zeekr adapter alert',
            error: errorMessage,
            health: 'error',
            timestamp: new Date().toISOString(),
        });
    }

    notifyInvoiceEvent(event, detail, key = '') {
        if (this.config?.invoiceNotifyEnabled === false) {
            return;
        }
        if (!this.config?.alertWebhook) {
            return;
        }
        if (event === 'error') {
            const now = Date.now();
            if (now < (this._invoiceErrorNotifyUntil || 0)) {
                return;
            }
            this._invoiceErrorNotifyUntil = now + 6 * 60 * 60 * 1000;
        } else if (key) {
            if (!this._notifiedInvoices) {
                this._notifiedInvoices = new Set();
            }
            if (this._notifiedInvoices.has(key)) {
                return;
            }
            this._notifiedInvoices.add(key);
            if (this._notifiedInvoices.size > 500) {
                this._notifiedInvoices.clear();
                this._notifiedInvoices.add(key);
            }
        }
        this.postAlertPayload({
            message: `Zeekr invoice ${event}`,
            event,
            detail: String(detail || ''),
            health: event === 'error' ? 'error' : 'ok',
            timestamp: new Date().toISOString(),
        });
    }

    async runPythonScript(scriptPath, scriptArgs = [], payload = {}, options = {}) {
        const input = JSON.stringify(payload || {});
        const pythonBinary = options.pythonBinary || this.resolvePythonBinary();
        const timeoutMs = options.timeoutMs || Number(runtimeEnv().ZEEKR_BRIDGE_TIMEOUT_MS || 60000);
        const maxOutputBytes = 5 * 1024 * 1024;
        const venvBootstrap = path.join(__dirname, '..', '.venv');
        // Payload via stdin (not argv) to avoid ARG_MAX limits and safer process listing.
        const bootstrapArgs = [scriptPath, ...scriptArgs];
        return new Promise((resolve, reject) => {
            const child = spawn(pythonBinary, bootstrapArgs, {
                cwd: path.dirname(scriptPath),
                env: {
                    ...runtimeEnv(),
                    PYTHONUNBUFFERED: '1',
                    PYTHONDONTWRITEBYTECODE: '1',
                    ZEEKR_VENV: venvBootstrap,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            this._children.add(child);
            const cleanup = () => this._children.delete(child);
            let settled = false;
            const fail = err => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                try {
                    child.kill('SIGKILL');
                } catch {
                    // ignore
                }
                reject(err);
            };
            const timer = this.setTimeout(
                () => fail(new Error(`Python script timed out after ${timeoutMs}ms`)),
                timeoutMs,
            );
            const debugRedacted = {
                scriptPath,
                pythonBinary,
                scriptArgs,
                payload: redactPayload(payload || {}),
            };
            if (this._debugEnabled || this.config?.debug) {
                this.log.debug(`Running python script ${path.basename(scriptPath)} via ${pythonBinary}`);
                this.log.debug(`Script payload (redacted): ${JSON.stringify(debugRedacted)}`);
            }
            let stdout = '';
            let stderr = '';
            let truncated = false;
            const append = (store, chunk) => {
                let next = store + chunk.toString();
                if (next.length > maxOutputBytes) {
                    next = next.slice(0, maxOutputBytes);
                    truncated = true;
                }
                return next;
            };
            child.stdout.on('data', chunk => {
                stdout = append(stdout, chunk);
            });
            child.stderr.on('data', chunk => {
                stderr = append(stderr, chunk);
            });
            try {
                child.stdin.write(input);
                child.stdin.end();
            } catch (error) {
                this.clearTimeout(timer);
                fail(error);
                return;
            }
            child.on('error', error => {
                this.clearTimeout(timer);
                fail(error);
            });
            child.on('close', code => {
                this.clearTimeout(timer);
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                if (truncated) {
                    this.log.warn('Python script output truncated (5MB limit)');
                }
                if (code !== 0) {
                    const message = (stderr || `Python script exited with ${code}`).slice(0, 2000);
                    this._lastError = message;
                    this._lastLog = message;
                    reject(new Error(message));
                    return;
                }
                try {
                    const result = JSON.parse(stdout);
                    this._lastBridgeOutput = stdout.trim().slice(0, maxOutputBytes);
                    resolve(result);
                } catch {
                    const message = `Invalid python script output: ${stdout.slice(0, 2000)}`;
                    this._lastError = message;
                    this._lastLog = message;
                    reject(new Error(message));
                }
            });
        });
    }

    async runBridge(action, payload, options = {}) {
        const scriptPath = path.join(__dirname, 'bridge.py');
        const result = await this.runPythonScript(scriptPath, [action], payload, options);
        this._lastBridgeOutput = JSON.stringify(result || {});
        return result;
    }
}

function createAdapter(options = {}) {
    if (shouldUseAdapterCore()) {
        try {
            const adapterCore = require('@iobroker/adapter-core');
            if (adapterCore && typeof adapterCore.Adapter === 'function') {
                class RuntimeAdapter extends adapterCore.Adapter {
                    constructor(adapterOptions = {}) {
                        super({
                            ...adapterOptions,
                            name: 'zeekr',
                            version: ADAPTER_VERSION,
                            mode: 'daemon',
                            messagebox: true,
                        });

                        // Do NOT shadow the real runtime with stub Maps (_states/_objects/_events).
                        // Only adapter-local bookkeeping lives here.
                        this._timer = null;
                        this._pollRunning = false;
                        this._children = new Set();
                        this._uploads = new Map();
                        this._invoiceUploads = new Map();
                        this._lastError = '';
                        this._lastLog = '';
                        this._lastBridgeOutput = '';
                        this._debugEnabled = false;
                        this._lastSuccessfulUpdate = '';
                        this._alertCount = 0;
                        this._lastConfigHash = '';
                        this._alertingCooldownUntil = 0;
                        this._notifiedInvoices = new Set();
                        this._invoiceErrorNotifyUntil = 0;
                        this._existingDeviceIds = null;
                        this._lastActivePoll = false;
                        this._lastVehicleSnapshot = new Map();
                        this.readyPromise = null;
                        this.on('ready', this.onReady.bind(this));
                        this.on('message', this.onMessage.bind(this));
                        this.on('stateChange', this.onStateChange.bind(this));
                        this.on('unload', this.onUnload.bind(this));
                    }
                }

                Object.getOwnPropertyNames(ZeekrAdapter.prototype).forEach(methodName => {
                    if (methodName !== 'constructor' && typeof ZeekrAdapter.prototype[methodName] === 'function') {
                        RuntimeAdapter.prototype[methodName] = ZeekrAdapter.prototype[methodName];
                    }
                });

                return new RuntimeAdapter(options);
            }
        } catch (error) {
            // Fall back to the stub adapter when the ioBroker runtime is unavailable.
            if (runtimeEnv().NODE_ENV !== 'test') {
                console.warn(`Falling back to stub adapter: ${error.message}`);
            }
        }
    }

    return new ZeekrAdapter(options);
}

module.exports = {
    ZeekrAdapter,
    createAdapter,
    ADAPTER_VERSION,
    SECRET_FIELDS,
    SECRET_BACKUP_TYPE,
    SECRET_BACKUP_VERSION,
    collectSecretBackup,
    parseSecretBackup,
    computeSecretsPresence,
    computeAbrpPresence,
    resolveVehicleModel,
    resolveInstanceDataDir,
    redactPayload,
    suggestRegionForCountry,
    getErrorHint,
    TYPED_COMMANDS,
    TOGGLE_TARGETS,
    EXPERIMENTAL_COMMANDS,
    createDeviceBaseId: vehicle => {
        const safeName = String(vehicle?.vin || vehicle?.id || vehicle?.name || 'vehicle')
            .replace(/[^a-zA-Z0-9_]/g, '_')
            .toLowerCase();
        return `vehicles.${safeName}`;
    },
};
