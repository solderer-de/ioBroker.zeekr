'use strict';

// One-time adapter install hook (`main.js --install`, triggered by
// common.install in io-package.json). Prepares the local Python environment,
// including the optional OCR packages, so users do not have to install
// anything manually and no runtime download is needed during normal use.

const path = require('node:path');
const { spawnSync } = require('node:child_process');

function runtimeEnv() {
    if (typeof process === 'undefined' || !process) {
        return {};
    }
    const env = process['env'];
    return env && typeof env === 'object' ? env : {};
}

function findPython() {
    const candidates = [];
    const env = runtimeEnv();
    if (env.ZEEKR_PYTHON) {
        candidates.push(env.ZEEKR_PYTHON);
    }
    candidates.push(process.platform === 'win32' ? 'python' : 'python3');
    if (process.platform !== 'win32') {
        candidates.push('python');
    }
    for (const candidate of candidates) {
        const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 15000 });
        if (probe.status === 0) {
            return candidate;
        }
    }
    return '';
}

function runInstall() {
    const adapterDir = path.join(__dirname, '..');
    const bridge = path.join(__dirname, 'bridge.py');
    const python = findPython();
    if (!python) {
        console.error('Zeekr install: Python 3 not found; the adapter will retry on first use.');
        return Promise.resolve(false);
    }
    const venv = path.join(adapterDir, '.venv');
    console.log(`Zeekr install: preparing Python environment (${python})...`);
    const result = spawnSync(python, [bridge, 'install_deps'], {
        cwd: __dirname,
        input: JSON.stringify({}),
        encoding: 'utf8',
        env: {
            ...runtimeEnv(),
            ZEEKR_VENV: venv,
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONUNBUFFERED: '1',
        },
        timeout: 900000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
    });
    let parsed = null;
    try {
        const lines = String(result.stdout || '')
            .trim()
            .split('\n');
        parsed = JSON.parse(lines[lines.length - 1] || '');
    } catch {
        parsed = null;
    }
    if (result.status === 0 && parsed && parsed.ok) {
        console.log(`Zeekr install: dependencies ready (${parsed.python || python}).`);
        return Promise.resolve(true);
    }
    const detail =
        (parsed && parsed.error) ||
        result.stderr ||
        result.stdout ||
        (result.error && result.error.message) ||
        'unknown error';
    console.error(`Zeekr install: dependency setup failed: ${String(detail).slice(0, 1000)}`);
    return Promise.resolve(false);
}

module.exports = { findPython, runInstall };
