# ioBroker Zeekr Adapter

<p align="center">
  <img src="admin/zeekr.svg" alt="Zeekr logo" width="160" height="160" />
</p>

This repository contains an ioBroker adapter for [Zeekr electric vehicles](https://www.zeekr.com). It follows the standard ioBroker adapter structure and exposes vehicle state data as datapoints.

## Features

- Standard ioBroker adapter layout with a configuration UI
- Zeekr username/password plus the Zeekr-specific secrets required by the upstream zeekr_ev_api client are configurable in the ioBroker admin interface
- Optional automatic secret extraction from a `zeekr_secrets.json` file or directly from the Zeekr APKs on the ioBroker host
- Vehicle discovery and status polling via a Python bridge that uses the Zeekr API client
- Datapoints for vehicle identity, battery level, range, odometer, charging state, lock state, climate state, and raw payloads
- Adapter-side driving logbook (`trips.own*`, works with shared accounts), charge session evaluation with roaming tariffs (`energy.*`), day/week/month aggregates and CSV export for VIS and spreadsheets
- Named geo zones, adaptive polling (fast while driving), and webhook alerts (charge finished/interrupted, service due, tyre warning, low 12V)
- Health and alert states such as `info.health`, `info.alertCount`, and `info.lastSuccessfulUpdate`; installation diagnostics in `info.pythonReady`, `info.ocrReady`, `info.installStatus` and `info.installLastError`
- Automatic install-time setup of the local Python runtime, Zeekr API client, PDF parser and pinned OCR stack (no manual pip or admin step); startup check repairs a skipped install hook
- Universal charging-invoice import: optional IMAP mailbox (password/app password or OAuth2, UID tracking, UTF-7 folders) or PDF upload with OCR for scans/images, generic parser plus provider profiles (Electra first), automatic session matching, provider→vehicle routing and full review UI — all parsing runs locally

## Requirements

- Node.js 22+ (matches `engines` in `package.json`)
- Python 3 with the `venv` module

**No manual setup is required.** The adapter installation (`common.install` / `node main.js --install`) creates its Python virtual environment in `.venv` and installs all Python requirements — including the OCR stack (`requirements-ocr.txt`) — automatically. After installation the adapter is ready; no pip command, extra download or admin step is needed.

On Debian/Ubuntu systems `common.osDependencies` additionally declares `python3` and `python3-venv`, so the ioBroker installation mechanism installs missing OS packages during adapter installation (this needs the usual sudo setup; in hardened mode without sudo the administrator installs them once). On Windows/macOS Python 3 has to be present as a system prerequisite.

The runtime bridge remains self-healing as a fallback (for manual code uploads or an interrupted install): it bootstraps pip from the vendored `lib/get-pip.py` and installs missing Python requirements into the adapter `.venv` on first use. All parsing, OCR and statistics run locally. If the OCR dependency download fails offline, text PDFs still work and scanned PDFs report a clear error; `tesseract` on the host is used automatically if installed.

## Development

Run the test suite locally:

```bash
npm test
```

## Installation

Install the adapter from the ioBroker repositories: open the Admin UI, go to Adapters, search for `Zeekr` and install it. Afterwards create a new instance and configure it (see below).

During installation the ioBroker installer runs the adapter's install hook (`common.install` → `node main.js --install`): it creates the local Python venv and installs all Python/OCR requirements automatically. On Debian/Ubuntu, `common.osDependencies` lets the ioBroker installer add missing `python3`/`python3-venv` OS packages when sudo is available. No manual `pip install`, OCR setup or upload step is needed before using invoices.

If the adapter misbehaves after an update, run `iobroker fix` on the host.

## Configure the instance

Open the ioBroker Admin UI, create a new instance of the `Zeekr` adapter, and configure:

- username: your Zeekr account email or login name
- password: your Zeekr account password
- countryCode: ISO country code used by the upstream Zeekr API client (defaults to `AU`)
- hmacAccessKey: HMAC access key required by the upstream client
- hmacSecretKey: HMAC secret key required by the upstream client
- passwordPublicKey: password encryption public key required by the upstream client
- prodSecret: production secret required by the upstream client
- vinKey: VIN encryption key required by the upstream client
- vinIv: VIN encryption IV required by the upstream client
- polling interval: refresh interval in seconds
- vehicle filter: optional substring filter for one or more vehicles; it only decides which vehicles are exposed as datapoints
- pythonBinary: optional override for the Python executable used by the adapter bridge and secret extractor
- autoExtractSecrets: if enabled, the adapter will try to extract missing secrets from the APKs or from a `zeekr_secrets.json` file when the adapter starts
- apkBasePath/apkArm64Path: optional paths to the Zeekr APK files for automated extraction
- secretsJsonPath: optional path to a `zeekr_secrets.json` created by the extractor
- extractRegion: region used by the upstream extractor (`EM`, `SEA`, `EU`, `CN`)
- debug: enable verbose bridge logging

## Automatic secret extraction

The adapter can automate the extraction flow from the upstream `zeekr_key_extractor` tool. For this to work, you need either:

- the full Zeekr base APK and the matching ARM64 split APK on the ioBroker host, or
- a pre-generated `zeekr_secrets.json` file.

The extractor script is bundled with the adapter at a pinned, reviewed upstream commit (`lib/extractor/`, MIT) — nothing is cloned or downloaded at runtime. Current pin covers app ≥ 1.6.8 / EU ≥ 3.1.2 (LCG-generated HMAC keys via Unicorn emulation); older app generations keep working unchanged.

### How to obtain the APKs from a phone or emulator

Mandatory preparation on your own device — the adapter cannot do this for you:

1. On the Android phone or emulator, install the Zeekr app from the Play Store.
2. On your PC, install `adb` (Android platform tools) and enable USB debugging on the device, then verify the connection:
   - `adb devices` (your device must be listed)
3. Find the exact package paths (use `com.zeekr.overseas` for EU accounts, `com.zeekr.global` otherwise):
   - `adb shell pm path com.zeekr.overseas`
4. Pull exactly these two files (the `arm64_v8a` split is mandatory — `xxhdpi` or language splits do **not** work):
   - `adb pull /data/app/<...>/base.apk base.apk`
   - `adb pull /data/app/<...>/split_config.arm64_v8a.apk arm64.apk`
5. Upload the two files from your PC: in the adapter settings (Access tab) click “Upload APKs from this PC” and select `base.apk` plus the ARM64 split APK. Extraction starts automatically; afterwards restart the instance so polling starts with the new secrets. (Alternatively, put the files anywhere the `iobroker` user can read and enter the paths in `apkBasePath`/`apkArm64Path`.)
6. Set `extractRegion` to the region that matches your Zeekr account (`EU` for `com.zeekr.overseas`, otherwise `EM`, `SEA`, or `CN`).
7. Verify with the `testConnection` message (or check `info.connection`): on success you are done. On missing keys, see below.

### App 3.1.0 and newer (KiwiVM)

On app 3.1.0 and newer, static extraction is severely limited: the HMAC keys cannot be recovered statically (KiwiVM obfuscation, upstream issue #14), and VIN key/IV plus `prod_secret` are runtime-only (iWall). If extraction reports missing keys, provide an **older APK pair** (e.g. overseas 3.0.x) via the upload page or `apkOldBasePath`/`apkOldArm64Path` — missing secrets are filled from it automatically (verify with `testConnection`, keys can differ between versions). Whatever remains must come from a Frida dump:

### Runtime keys via Frida (step by step, one-time job)

> **Not needed for app 2.x:** overseas 2.x APKs (e.g. 2.9.9) still contain all keys statically — upload the pair and you are done, no Frida, no root, no second device. The steps below are only for app 3.1.0+ where static extraction cannot recover everything.

`prod_secret`, `vin_key` and `vin_iv` only exist decrypted inside the running app (iWall/`libiwallca.so`), so no static tool can read them. You dump them once from a rooted device; afterwards the rooted device is never needed again. Based on [mescon/zeekr-7x-home-assistant](https://github.com/mescon/zeekr-7x-home-assistant) (QUICKSTART + EMULATOR guides).

**You need:** a rooted arm64 Android (cheap second-hand phone with Magisk, or a rooted emulator — see below), a PC with Python + `adb`, and a second Zeekr account with the car shared to it (create/share it in your normal app; never use your daily account for extraction).

1. **Emulator (if no spare phone):** Android Studio → Device Manager → Pixel phone → **arm64-v8a**, API 33/34, **Google APIs** image (has Play Services and is rootable; the **Google Play** image cannot be rooted). Launch it once. Root with [rootAVD](https://github.com/newbit1/rootAVD): `git clone https://github.com/newbit1/rootAVD && cd rootAVD && ./rootAVD.sh ListAllAVDs`, then `./rootAVD.sh <that/ramdisk.img path>`. Confirm root in the Magisk app (`adb root` alone is not enough). On Intel/AMD PCs use an x86_64 image instead — if the app crashes at login (arm translation vs. white-box crypto), fall back to a physical arm phone.
2. **Frida 16.x (not 17 — v17 removed the Java bridge):** on the PC `pip install "frida-tools==16.7.19"`. Download `frida-server-16.7.19-android-<arch>.xz` from [frida releases](https://github.com/frida/frida/releases) (arch matches the **device**: arm64, or x86_64 for an Intel emulator), unpack and push it:
   - `adb push frida-server-16.7.19-android-<arch> /data/local/tmp/frida-server`
   - `adb shell "su -c 'chmod 755 /data/local/tmp/frida-server && /data/local/tmp/frida-server &'"`
   - verify with `frida-ps -U` (must list processes).
   - **App 3.1.0 note:** it detects a running Frida server and refuses to start. Hide it: rename the binary to something neutral (not `frida-server`), listen on a custom port (`/data/local/tmp/<name> -l 127.0.0.1:<port>` and point the tools at it), and put the Zeekr app on the Magisk deny list (Shamiko). If it still refuses, use `frida-gadget` (`objection patchapk`) instead of a server — there is then no server process to detect.
3. **Install the Zeekr app** (`com.zeekr.overseas`, current **v3.0.x** from [APKPure](https://apkpure.com/zeekr/com.zeekr.overseas) — the `.xapk` is a zip: unzip, then `adb install-multiple base.apk split_config.arm64_v8a.apk split_config.xxhdpi.apk`). Open it and **log in with the second account** — the values only exist after the first signed request, merely opening the app is not enough.
4. **Dump the keys:**
   - `git clone https://github.com/mescon/zeekr-7x-home-assistant && cd zeekr-7x-home-assistant/tools`
   - `bash check.sh` (confirms frida + device + running app; the app shows up as **`ZEEKR`**)
   - `python3 extract_runtime_keys.py` — prints `prod_secret`, `vin_key`, `vin_iv`.
   - If it reports the getter failed (newer build moved the classes): `jadx` the base APK, open `xn/a.java`, copy the three base64 strings of fields `c` (`prod_secret`), `a` (`vin_key`), `l` (`vin_iv`) into the `PROD`/`VKEY`/`VIV` placeholders in `tools/dump.js`, and re-run.
5. **Into the adapter:** paste the three values into the Keys tab (`prodSecret`, `vinKey`, `vinIv`) — or save `{"prod_secret": "...", "vin_key": "...", "vin_iv": "..."}` as JSON and set `runtimeSecretsJsonPath`. Verify with `testConnection`.
6. **Cleanup:** uninstall the app from the extraction device (otherwise two sessions fight over the second account) and stop/remove `frida-server`.

### Alternative: use a secrets JSON file

If you already have a `zeekr_secrets.json` from the extractor, you can skip the APK step completely and provide its absolute path in `secretsJsonPath`.

This removes the need to copy the six secrets manually into the admin page once the APKs or the JSON file are available on the host.

### Secrets backup and restore

Protected config values (`password`, HMAC keys, prod secret, VIN keys) are never shown in Admin — ioBroker hides them on purpose. Presence is visible without values:

- states `zeekr.0.info.secretsPresent.*` (`true`/`false` per secret group),
- the `Credentials:` line in the adapter log at startup.

To secure the secrets outside ioBroker (migration, reinstall, safekeeping):

1. Open the APK page (`Upload APKs from this PC`), section 4: **Export secrets backup**.
2. The backup downloads directly to your PC as `zeekr-secrets-backup.json` and is additionally stored on the host (default: `secrets-backup.json` in the instance data folder, e.g. `/opt/iobroker/iobroker-data/zeekr.0/`, configurable via `secretsBackupPath`). **The file is PLAINTEXT** — store it safely and delete it from the host when no longer needed.
3. **Import secrets backup** reads the backup back: pick the file on your PC (no host access needed) or leave the picker empty to use the host file (e.g. after an instance move). Restart the instance afterwards.

Uploaded APKs live in the same instance data folder (`apks/` subdirectory) and survive adapter updates and restarts (they used to sit in the container temp dir — if yours are missing after this change, upload once more).

The backup file is never committed (see `.gitignore`) and is never uploaded anywhere by the adapter.

The adapter additionally auto-saves the backup file on every start (whenever secrets are present) and refills gaps from it: reinstalling the adapter rewrites the instance object and drops adapter-stored secrets (visible as `from: system.host.iobroker.cli` with empty values) — the next start restores them automatically. Only empty fields are ever refilled; to clear secrets permanently, delete the backup file too.

## Configuration

The adapter exposes the following configuration fields:

- `username`
- `password`
- `countryCode`
- `hmacAccessKey`
- `hmacSecretKey`
- `passwordPublicKey`
- `prodSecret`
- `vinKey`
- `vinIv`
- `pollingInterval`
- `drivePollingInterval` (seconds, min 30 — fast poll while the car moves)
- `storeTripPositions` (boolean, opt-in: start/end coordinates in the own logbook, rounded; default off)
- `zonesJson` (optional list like `[{"name":"Office","lat":52.5,"lon":13.4,"radiusM":200}]` — shown as `zones.currentZone`)
- `tariffsJson` (optional charger/time tariffs for session pricing, see “Energy” below)
- `homeLat` / `homeLon` / `homeRadiusM` (home zone for `isHome` and tariff matching)
- `batteryCapacityKwh` (default 100 — set your real net capacity), `chargingEfficiencyPct` (default 88), `defaultPricePerKwh` (default 0.3)
- `smartChargeEnabled`, `smartChargeDeparture` (charge in the cheapest window before departure)
- `vehicleFilter`
- `vehicleModel` (optional, shown as `details.model` — the API exposes no model name)
- `abrpEnabled`, `abrpApiKey`, `abrpUserTokens` (see “ABRP upload” below)
- `mockMode` (boolean, connection test without a real account)
- `alertWebhook` (optional, error alerts)
- `pythonBinary` (optional)
- `autoExtractSecrets` (boolean)
- `apkBasePath` / `apkArm64Path` (optional)
- `secretsJsonPath` (optional)
- `secretsBackupPath` (optional, empty = `secrets-backup.json` in the instance data folder)
- `extractRegion`
- `debug` (boolean)
- `chargePollingInterval` (seconds while charging, default 30, min 30 — faster power sampling for accurate DC session estimates)
- `invoiceImapEnabled`, `invoiceImapHost`, `invoiceImapPort`, `invoiceImapSecure`, `invoiceImapAuth` (`password` or `oauth2`), `invoiceImapUser`, `invoiceImapPassword` (protected/encrypted app password), `invoiceImapOAuthTokenUrl`, `invoiceImapOAuthClientId`, `invoiceImapOAuthClientSecret` (protected/encrypted), `invoiceImapOAuthRefreshToken` (protected/encrypted), `invoiceImapFolder`, `invoiceImapProcessedFolder`, `invoiceImapErrorFolder`, `invoiceImapIntervalMin`, `invoiceImapVehicle`, `invoiceProviderVehicles` (optional JSON map `{"Provider":"VIN"}`, e.g. `{"Electra":"L6T..."}`), `invoiceImapFilter` (optional comma-separated From/Subject keywords), `invoiceNotifyEnabled` (webhook notifications for pending invoices/errors, default on), `invoiceOcrEnabled`, `invoiceTimezone` — optional invoice import settings, see [Invoice import](#invoice-import-imap)

### Shared account trade-off

Using a second (shared) account for the adapter avoids 079021 session fights with the app — recommended. But the server restricts some endpoints to the owner account. Concretely:

| Function | Owner account | Shared (2nd) account |
|---|---|---|
| Live status, SoC, GPS, odometer, charging state | yes | yes |
| Charging/plans/remote commands | yes | yes |
| API journey log (`trips.*`, trackpoints, `ms-vehicle-trail`) | yes | **no** — stays empty/`total: 0` (`trips.fetchJson`) even when the app shows drives |
| Own logbook (`trips.own*`, adapter-side) | yes | yes |
| Charge sessions (`energy.*`, adapter-side) | yes | yes |

If `trips.count` stays 0 while the app shows drives, that is the probable cause (owner-only endpoint), not a mapping bug.

## Datapoints

The adapter creates a vehicle channel for each discovered vehicle with the following subchannels:

- `status`: battery, range, odometer, charging power, speed, plug state, charging state, lock state, climate state, charge limit, tire pressures, GPS, 12V battery, central locking, doors/trunk open states, consumption, engine/maintenance states, and timestamps
- `control`: command payload, service ID, send button, typed buttons (lock, climate, charge, windows, sunshade, lights), writable charge limit, climate temp/duration, charge/travel plan inputs, last command, and last result
- `trips`: API trip count, last trip distance/start/end/duration/average speed/consumption, recent trip list (logbook, last 5 without coordinates), fetch status (`trips.fetchJson`: ok/total/payload keys — empty when the server sends nothing, e.g. on shared accounts, see above), plus the adapter-side logbook below
- `energy`: last session, running month totals, standby drain, day/week aggregates, charge session history (`sessionsList`), per-session price override inputs (`nextSessionPrice`/`nextSessionName`, auto-reset after settle), metered-energy input (`nextSessionKwh`), retroactive correction inputs (`editSessionKwh`/`editSessionPrice`/`editSessionCost`/`editSessionTariff`), invoice/session import (`importInvoice` JSON, auto-reset, result in `importInvoiceResult`), review queue (`invoicePending`, actions via `invoicePendingAction`), inbox controls/status (`checkInvoices`, `invoiceLastCheck`, `invoiceLastError`), calibration ratio (`calibrationRatio`), month cost split by tariff (`monthByTariff`)
- `smartCharge`: cheapest-window decision state
- `zones`: current named geo zone (`currentZone`) and last change time; `isHome` reflects the configured home zone
- `batteryLog`: monthly odometer/range/SoC snapshots
- `raw`: raw payloads from the bridge
- `details`: additional metadata; `details.model` shows the configured vehicle model (Advanced tab) because the API exposes no model name

Polling is adaptive: driving vehicles use `drivePollingInterval` (default 30s, min 30s, with hysteresis so short stops don't flap the timer), charging vehicles (`isCharging` or stationary positive `chargePower`) use `chargePollingInterval` (default 30s, min 30s), idle ones at the configured interval. The alert webhook (rate-limited, 15 min cooldown, edge-triggered) fires on unexpected charging stops, finished charges, newly opened doors/lids, service due (≤ 30 days or ≤ 2000 km), tyre warnings and low 12V battery (< 12.0 V). With `invoiceNotifyEnabled` (default on) the same webhook additionally receives one notification per queued pending invoice and throttled error reports (max one every 6 h) when the IMAP check fails.

### Own logbook (works with any account)

The API journey log is owner-only, so the adapter keeps its own logbook from poll data (`trips.own*`) — independent of `trips.*`:

- Trip start on movement (`currentSpeed > 0`, running engine, or odometer jump ≥ 0.1 km); trip end after 3 parked polls. Engine-on idle without distance (< 0.2 km) is discarded, not logged.
- `trips.ownList` (last 20, newest first), `trips.ownCount`, last-trip distance/start/end/duration/avg speed/consumption/energy/cost, `trips.ownMonthKm`/`trips.ownMonthCount`/`trips.ownMonthUsedKwh`/`trips.ownMonthCost`, month consumption and cost per 100 km. Survives restarts (instance data dir).
- No coordinates by default; enable `storeTripPositions` to also store rounded start/end positions.
- Consumption/energy come from SoC delta × `batteryCapacityKwh` — set your real **net** capacity, otherwise energy figures are wrong. Reference (usable kWh per openzeekr energy profiles): 7GT AWD/RWD 100, 7GT RWD 75, 7X 100, 001 RWD/AWD/FR 100, 009 116/140, X 66 (default 100 fits 7GT AWD, 7X and 001).

### Display in VIS (and other visualisations)

All display values are plain states — no VIS widgets are shipped (the adapter stays view-agnostic):

- **Today/week at a glance:** `energy.todayKwh`/`todayCost`/`todayLossKwh`, `energy.weekKwh`/`weekCost`, `trips.ownTodayKm`/`ownTodayCount`, `trips.ownWeekKm`. Single numbers, ideal for info widgets or ECharts bars.
- **Month:** `energy.monthKwh`/`monthCost`/`monthLossKwh`, `trips.ownMonthKm`/`ownMonthCount`/`ownMonthUsedKwh`/`ownMonthCost`, `trips.ownMonthConsumptionKwh100km`, `trips.ownMonthCostPer100km`.
- **Tables:** `trips.ownList` and `energy.sessionsList` are JSON arrays (last 20, newest first) for table widgets (e.g. vis-inventwo table, Jarvis, or ECharts dataset). Trip entries carry start/end, distance, duration, energy, consumption and cost; sessions carry kWh, cost, tariff and price. `energy.monthByTariff` gives the current month per provider as JSON object. No extra adapter needed: `energy.sessionsHtml` and `trips.ownHtml` carry the same lists pre-rendered as HTML tables (last 10, newest first).
- **History:** log `status.batteryLevel`, `all.chargePower`, `status.isCharging`, `status.pluggedIn` (already history-enabled on typical installs) for charge curves; `status.batterySoh` appears once the API delivers a plausible value (0 = unsupported, shown as empty).
- **CSV export:** the APK page (“6. Download logbook CSV”) downloads `zeekr-trips.csv` + `zeekr-sessions.csv` for spreadsheets — same content as the JSON lists, semicolon-separated.

### VIS recipe (no extra adapters needed)

Minimal dashboard with stock VIS widgets (`<id>` = device path, e.g. `zeekr.0.vehicles.<vin>`):

1. Numbers: `basic - Number` widgets bound to `<id>.energy.monthKwh` (unit kWh), `<id>.energy.monthCost` (€), `<id>.trips.ownMonthKm`, `<id>.trips.lastOwnDistanceKm`, `<id>.status.batteryLevel`, `<id>.status.rangeKm`.
2. Tables: `basic - String (unescaped)` widgets bound to `<id>.energy.sessionsHtml` and `<id>.trips.ownHtml` — pre-rendered, update on every settle. For sortable/filterable tables use `vis-inventwo - JSON table` on `energy.sessionsList` / `trips.ownList` instead.
3. Corrections: `basic - Input` widgets (write) bound to `<id>.energy.editSessionPrice` / `editSessionKwh` / `editSessionCost` / `editSessionTariff` for the last session, or `<id>.energy.importInvoice` (JSON) for any invoice/session — set the value after the invoice arrives; the adapter applies it on the next poll, resets the input and reports the outcome in `energy.importInvoiceResult`.
4. Geo: `basic - ValueList HTML style` or map widget on `<id>.zones.currentZone`, numbers for `status.latitude` / `status.longitude`.

## Energy, costs and smart charging

Each vehicle has an `energy` channel:

- `sessionKwh`/`sessionCost`/`sessionTariff`/`sessionLossKwh`: last finished charging session. Charger-side energy covers battery gain **plus losses**: with charge-power samples at the active poll rate the trapezoidal power integral is authoritative (at least the battery gain); without power data it falls back to `max(integrated power, gain / efficiency)`.
- `monthKwh`/`monthCost`/`monthLossKwh`: running month totals (survive restarts, reset each month).
- `standbyMonthKwh`/`standbyMonthCost`: vampire drain while parked, priced at the default tariff.
- `lastSession`: full detail as JSON.

Tariffs in the `tariffsJson` config decide the price per session by **location and time**, e.g. home night rate vs. public charger:

```json
[{"name":"home-night","lat":52.52,"lon":13.405,"radiusM":200,"pricePerKwh":0.25,"from":"22:00","to":"06:00"}]
```

Entries without location match everywhere; entries without `from`/`to` match any time. Without a match the default price applies. Set `batteryCapacityKwh` (default 100) and `chargingEfficiencyPct` (default 88) for correct loss math.

For one-off roaming prices, write `energy.nextSessionPrice` (€/kWh) and optionally `energy.nextSessionName` before/during the charge (VIS, script or Admin): the next settle uses the override instead of geo tariff/default and resets all three override states (`nextSessionPrice`, `nextSessionName`, `nextSessionKwh`) afterwards. The used price is stored per session in `lastSession`/`sessionsList`.

Measured beats estimated: if you read the metered kWh off a public charger display (or the invoice later), write it to `energy.nextSessionKwh` — the settle uses it as charger energy instead of the reconstructed value (losses are recomputed from the stored battery gain when available). Without it the adapter integrates charge power over polls (trapezoidal, primary when power samples exist at charging poll rate), or falls back to SoC gain ÷ efficiency.

Corrections after the fact: `energy.editSessionKwh` / `editSessionPrice` / `editSessionCost` (invoice total wins and derives the unit price) / `editSessionTariff` correct the **last** session — the adapter applies them and recalculates history, day and (current-)month totals, then resets the edit states. Sessions from closed months update history only.

For any invoice/session (older sessions too, multiple invoices, pillar changes): write JSON to `energy.importInvoice` (object or array):

```json
{"invoice":["UN20270101-007422","UN20270101-007774"],"start":"2027-01-01T11:06:00Z","end":"2027-01-01T11:27:01Z","kwh":44.61,"cost":15.17,"pricePerKwh":0.34,"tariff":"Electra"}
```

- `start`/`end` are ISO timestamps with timezone; `kwh` is required, provide `cost` (or `total`) and optionally `pricePerKwh` (derived from cost/kWh when omitted); `tariff`/`provider` names the provider and becomes the tariff label.
- Estimated sessions overlapping the invoice window (±5 minutes default, `matchMarginMin` 0–120) are replaced by one `measured` session with exact times, kWh and cost. Re-importing the same invoice number updates the existing session instead of duplicating it; already measured sessions with other invoices are never overwritten (the import fails with a message).
- A pillar switch within one charging session: pass both invoice numbers as an array/`+`-joined and the summed kWh/cost — it stays one session.
- Day, week, (current) month totals, `monthByTariff`, `sessionsList` and the session/HTML states update in the same poll; the input resets to empty and the outcome is written to `energy.importInvoiceResult`.

`energy.monthByTariff` breaks the current month down per tariff/provider (`{"EnBW": {"kWh": …, "cost": …}}`) — the roaming overview without spreadsheet.

Robustness rules: a session starts via the `isCharging` flag, via stationary positive `chargePower` (public DC chargers sometimes keep `isCharging`/`pluggedIn` false; this also switches polling to `chargePollingInterval`, default 30 s), or is reconstructed from a stationary SoC jump (>=1% while plugged, >=5% while unplugged, or >=10% on immediate drive-off) when power is missing; charging while plugged without the flag is detected after a >=1% rise within 15 min. A session settles after two idle polls, as soon as the car is unplugged, or when it drives off (public chargers often unplug right after charging). Small SoC drift while parked unplugged is ignored. Power samples recorded while the car moves are excluded from the energy integration (plug power cannot flow while driving — such readings are stale API values); implausible power spikes above 500 kW are ignored; among parked samples the trapezoidal power integral is used. Fragments less than 15 minutes apart merge back into one session record (e.g. switching pillars mid-session); energy, losses, battery energy and cost (kept in euro cents) are summed. SoC-based estimates cannot replace metered invoices — use `importInvoice` for the billed values and `editSession*`/`nextSessionKwh` for quick corrections; each invoice that replaces an estimated session updates `energy.calibrationRatio` (rolling average of invoice kWh ÷ estimated kWh) as a calibration hint without changing the configured capacity/efficiency automatically. Month totals reset automatically when the calendar month flips. One-time self-heal on update: tariff shares for legacy days are rebuilt from sessions when the sums match, and empty session states are filled from the last session.

`isHome` reflects the configured home zone. With `smartChargeEnabled` and a departure time, the adapter starts/pauses charging via `RCS` so the car charges in the cheapest matching window before departure (`smartCharge.state` shows `charge`/`wait`/`idle`).

## Invoice import (IMAP / upload / OCR)

The optional **Invoices** tab manages the complete workflow: IMAP mailbox import, PDF upload, OCR for scanned invoices and a review UI for uncertain results. No own mail server or open inbound port is required; any existing IMAP mailbox works (Gmail, web.de, GMX, mailbox.org, …). Users with their own mail server or a dedicated inbox simply point the adapter at that mailbox (`folder` = `INBOX`).

### One-time setup
1. Create a folder `Rechnungen` in the mailbox (or use a dedicated inbox) and add a mail rule that moves charging invoices there. Messages may be unread or already opened — the adapter tracks processed UIDs and handles both.
2. Open the ioBroker Admin **Invoices** tab and configure:
   - **IMAP**: host, port, SSL/TLS, username and authentication:
     - **Password / app password** (`invoiceImapAuth=password`): stored as protected/encrypted secret; recommended for Gmail, web.de, GMX, mailbox.org, Fastmail and own servers.
     - **OAuth2** (`invoiceImapAuth=oauth2`): token URL, client ID, client secret and refresh token (all secrets protected/encrypted). The bridge exchanges the refresh token for an XOAUTH2 access token at connect time — suitable for Outlook/Microsoft 365 or OAuth-only providers.
   - Source folder (`Rechnungen`), processed folder (`Processed`), error folder (`Error`), check interval (default 15 min), timezone (default `Europe/Berlin`), optional target VIN (empty = first vehicle), optional provider → VIN map (e.g. `{"Electra":"VIN1","EnBW":"VIN2"}` for multi-car setups) and the **OCR for scanned PDFs** switch (default on).
3. Optional: open **Invoices: upload, review & status** (`/adapter/zeekr/invoices.html`). This page combines PDF upload, the pending-invoice review table and IMAP actions (**Check invoice inbox now**, **Test IMAP connection**) with live status.

### Processing rules
- The adapter polls the folder independently of the car API. IMAP fetching uses `UIDVALIDITY` + `lastUid` persisted in the instance data dir (`invoice-imap-state.json`): every new message in the source folder is processed regardless of its `\Seen` flag; a changed `UIDVALIDITY` resets the cursor automatically. Non-ASCII folder names are encoded as IMAP modified UTF-7.
- Parse sources: PDF text via `pypdf`, scanned/image-only PDFs via OCR (`pypdfium2` renders up to 3 pages at 300 dpi grayscale + autocontrast; system `tesseract` is used if installed, otherwise local RapidOCR with bundled ONNX models), image email attachments (JPG/PNG/WebP) via OCR, and plain-text/HTML email bodies. Encrypted/password-protected PDFs are rejected with a clear error.
- Generic extraction reads invoice number (including OCR-tolerant fallback IDs such as `UN…`/`RE…`), provider, total kWh, gross total in EUR, charge start/end (or date), currency `EUR` — German and English number/date formats are supported. The built-in Electra profile additionally reads location and charge period; other providers work through the generic parser. Provider profiles are isolated refinements without changing the core.
- High-confidence invoices are imported automatically as `measured` sessions: overlapping estimated sessions (±5 min) are replaced, or for date-only invoices a matching estimated session on that date (kWh within tolerance) supplies the times. Unknown invoices without a match are never guessed into statistics.
- Uncertain or incomplete results are queued in `<vehicle>.energy.invoicePending` (JSON array). The **Invoices** page shows them in an editable table (kWh, cost, tariff, start, end) with **Approve** / **Reject** buttons; programmatic clients can write `{"id":"<invoice>","action":"approve"|"reject"}` (with optional `kwh`, `cost`, `tariff`, `start`, `end` overrides) to `<vehicle>.energy.invoicePendingAction`, or send the `resolvePendingInvoice` message.
- Provider routing: if `<vehicle>.energy.invoicePending` belongs to a different vehicle according to `invoiceProviderVehicles`, the result is written to that vehicle's states. The target device can also be selected on the Invoices page.
- Optional keyword filter: `invoiceImapFilter` (comma/semicolon separated, e.g. `Electra, Rechnung, EnBW`) only processes messages whose From or Subject contains one of the terms (case-insensitive). Non-matching messages stay untouched in the mailbox and are **not** moved; the UID cursor still advances past them, so filter changes apply to newly arriving mail only. Leave empty to process every message.
- Notifications: with `invoiceNotifyEnabled` (default on) the alert webhook from the advanced settings receives one notification per pending invoice queued for review and throttled error reports when the mailbox fetch/folder update fails. Without a webhook the review queue and `invoiceLastError` remain the only signals.
- Immediate actions: writing `true` to `<vehicle>.energy.checkInvoices` (auto-resets) or sending the `invoiceCheckNow` message polls the mailbox immediately; `invoiceImapTest` tests login/folder access. `energy.invoiceLastCheck`, `energy.invoiceLastError` and `energy.importInvoiceResult` show the latest status.
- Handled messages move to the processed folder; unparseable messages move to the error folder (or are only marked seen when no folder is configured). Nothing is deleted from the mailbox.
- Duplicate delivery is idempotent via invoice number; an existing measured invoice with a different invoice number is never overwritten (the result is queued for review instead). Each replaced estimate updates `<vehicle>.energy.calibrationRatio` (rolling mean invoice kWh ÷ estimate kWh) as a diagnostic hint — the configured capacity/efficiency is not changed automatically.
- Upload without IMAP: select one or more PDFs from PC or phone (chunked upload, **max 25 MB per file**, `%PDF-` header checked). Files are stored in the instance `invoices/` folder (newest 100 uploads are kept automatically), parsed with the same parser/OCR and fed into the same import/review queue.
- Manual fallback: `energy.importInvoice` accepts the JSON form documented below; `editSession*` inputs correct the last session. The bridge action `invoice_parse` accepts `text`, `pdfBase64` or `pdfPath` (plus optional `ocr: false`) for custom frontends.

### Installation & dependencies
- `requirements.txt` contains `zeekr-ev-api` and `pypdf`. `requirements-ocr.txt` pins `pypdfium2`, `pillow`, `rapidocr_onnxruntime`, headless OpenCV and all transitive versions. `pypdfium2` is BSD-3-Clause/Apache-2.0 (no AGPL dependency).
- During adapter installation the `common.install` hook (`node main.js --install`) creates the local Python venv in `.venv` and installs both requirement files automatically. `common.osDependencies` declares `python3`/`python3-venv` on Linux. After start, `info.pythonReady`, `info.ocrReady`, `info.installStatus` and `info.installLastError` report the environment; if the hook was skipped (e.g. manual CLI upload) the adapter checks/repairs the environment once at start and keeps the on-demand bridge fallback as a last resort.
- All parsing, OCR, matching and statistics run locally inside the adapter. No cloud OCR, LLM or other processing service is called; no invoice data is uploaded. Only the configured IMAP server is contacted for delivery, and Python packages are fetched from PyPI during installation (fallback on demand if installation was interrupted).

### Manual import JSON schema

For any invoice/session (older sessions too, multiple invoices, pillar changes): write JSON to `energy.importInvoice` (object or array):

```json
{"invoice":["UN20270101-007422","UN20270101-007774"],"start":"2027-01-01T11:06:00Z","end":"2027-01-01T11:27:01Z","kwh":44.61,"cost":15.17,"pricePerKwh":0.34,"tariff":"Electra"}
```

- `start`/`end` are ISO timestamps with timezone; `kwh` is required, provide `cost` (or `total`) and optionally `pricePerKwh` (derived from cost/kWh when omitted); `tariff`/`provider` names the provider and becomes the tariff label. A pillar switch within one charging session stays one session by passing both invoice numbers as an array/`+`-joined and the summed kWh/cost.
- Matching replaces estimated sessions overlapping the invoice window (±5 minutes default, `matchMarginMin` 0–120) and includes exact/partial invoice updates. Day, week, (current) month totals, `monthByTariff`, `sessionsList` and session/HTML states update in the same poll.

### Limitations
- OCR quality depends on scan resolution/language (only the first 3 pages are OCRed); scanned German umlauts may be misread, so invoice-number fallbacks exist.
- EUR invoices only; one invoice per PDF/email body; monthly aggregate bills with multiple charge lines may need review or a provider profile.
- OAuth2 requires a refresh token/client registration created with the mail provider (the adapter never opens a browser login).
- Provider-specific refinements are added as profiles without changing the generic extractor.

## ABRP upload

The adapter can push the battery SoC (plus position, speed and range when known) to [A Better Routeplanner](https://abetterrouteplanner.com) after every poll, using the Iternio telemetry endpoint `https://api.iternio.com/1/tlm/send`.

### Setup step by step

1. ABRP app: create one user token per car (Settings → live data → Generic). Copy the token.
2. Browser: open `abetterrouteplanner.com/resources/api` → “Manage your telemetry API keys” → create a free telemetry key. Copy the key.
3. ioBroker Admin → Instances → `zeekr.0` → ABRP tab:
   - Enable “Enable ABRP upload”.
   - “ABRP API key”: paste the telemetry key from step 2.
   - “User token from ABRP app”: paste exactly the token from step 1 — nothing else, no VIN (the adapter knows its vehicles). Only with several cars use a per-VIN map instead: `{"VIN": "token", ...}`.
   - Save. Both keys land in `protectedNative` (never in states or logs).
4. Wait for the next poll (at most one polling interval) or trigger an immediate upload with a `sendAbrpTelemetry` message to `zeekr.0`.
5. Verify: `info.abrpLastSend` shows timestamp, VIN and SoC; `info.abrpLastResult` shows the server answer (`{"status":"ok",...}` — a `missing: ...` hint only lists optional fields and is normal); `info.abrpLastError` must stay empty.

### Troubleshooting

- No `abrpLast*` states appear at all: upload disabled, API key empty, or the tokens field is not valid JSON / has no entry for this VIN — the adapter then skips silently (debug log only).
- Server error or HTTP 401: API key or user token wrong — recreate both and re-paste them.
- ABRP shows stale data: telemetry older than a few minutes counts as stale; while driving the adapter polls every `drivePollingInterval` (default 30s) automatically.
- Privacy: while enabled, SoC, position and speed go to the ABRP cloud on every poll.

Sent payload details: `utc`, `soc`, `power` (negative while charging), `speed`, `lat`/`lon`, `is_charging`, `is_parked`, `odometer`, `est_battery_range`, `capacity`. Diagnosis via `info.abrpLastSend`, `info.abrpLastResult`, `info.abrpLastError`; a `sendAbrpTelemetry` message triggers an immediate upload.

## History recommendation

Log these states in InfluxDB/SQL for charts and long-term statistics: `status.batteryLevel`, `status.rangeKm`, `status.odometerKm`, `status.chargePower`, `status.isCharging`, `status.pluggedIn`, `energy.monthKwh`, `energy.monthCost`, `trips.ownTodayKm`, `trips.count`, `status.batterySoh` (once the API delivers it).

The adapter also exposes root states under `info` for connection status, health, errors, logs, and the last successful update.

## Commands

The adapter accepts a lightweight `sendCommand` message with:

- `vin`: target vehicle VIN
- `command`: remote-control command (for example `start` or `stop`, depending on the target action)
- `serviceId`: Zeekr service identifier (for example `RCS` for charge control or other remote-control services)
- `setting`: payload object forwarded to the Zeekr API

The command is routed through the Python bridge and forwarded to the underlying `zeekr_ev_api` client.

Plan messages are available as well:
- `sendTo('zeekr.0', 'setChargePlan', { vin, startTime, endTime, planCommand, bcCycleActive, bcTempActive })`
- `sendTo('zeekr.0', 'setTravelPlan', { vin, command, startTime, scheduledTime, acPreconditioning, steeringWheelHeating, scheduleList, timerId })` — legacy v1 departure/preconditioning call; `scheduleList` and `timerId` (default `4`) are forwarded to `zeekr_ev_api`.
- **Departure schedules (openzeekr PR #104 features):** 
  - `sendTo('zeekr.0', 'getDeparturePlans', { vin })` returns the visible V2 travel plan list (`plans`, `active`, `freeSlot`). Uses `POST /ms-charge-manage/api/v2.0/charge/getTravelPlan`.
  - `sendTo('zeekr.0', 'saveDeparturePlan', { vin, request })` creates/edits/disables a plan via the V2 API. `request` supports `btId` (edit/delete), `command` (`start`/`edit`/`stop`), `name`, `time` (`HH:MM`), `repeatDays` (`[1..7]`, Monday..Sunday; empty = Once), `preset` (`summer`/`winter`/`custom`), `climate`/`climateEnabled`, `temperature` (16–28 °C, default 22.0, presets 22.5), `steeringHeat`, `batteryMaintenance`, `seatHeating` and `seatVentilation` maps (`{"front-left": 3, "rear-left": 2}`; levels 0–3; seat names `front-left`, `front-right`, `rear-left`, `rear-right`, `third-left`, `third-right`; `rightHandDrive` swaps front seats), `enabled`, and optional `equipment` (`climate`, `steeringHeat`, `rightHandDrive`, `heatedSeats`, `ventilatedSeats` lists) to limit seat/comfort blocks to the car's equipment. A new plan requires at least one comfort option. Creates automatically take the first free slot 1–5 (disabled plans keep their slot, only deleted plans free one); edits preserve timing and unedited comfort blocks; re-enabling an expired Once plan moves it to its next occurrence; a real upcoming anchor date is written to `temporaryTime`.
  - `sendTo('zeekr.0', 'deleteDeparturePlan', { vin, btId })` sends `stop` with `sts=0`/`displaySts=0`, which frees the slot.
  - All three use the same `serviceId=ZAO` V2 payload shape as openzeekr; equipment capabilities are not queried automatically (pass `equipment` if the car lacks rear seat heating/ventilation or steering-wheel heat).

Writable control states react to direct writes: set a button state (for example `vehicles.<id>.control.lock`) to `true` with `ack: false` from the admin UI, Vis, Blockly (`setState`) or scripts, and the adapter executes the command and resets the button. Direct state writes and `sendTo(instance, 'stateChange', { id, value })` messages share the same handler.

### Experimental commands (borconi/openzeekr research)

Additional buttons marked `(experimental)` come from Smali research in [borconi/openzeekr](https://github.com/borconi/openzeekr) and are **unverified**: trunk/frunk, charge lid, defrost, sunroof, sentry mode, remote engine start/stop, wake, battery preheat, seat/steering-wheel heat, seat ventilation, fridge, cabin vent. They only add new actions; proven defaults are unchanged.

Confirmed since the last update (openzeekr moved to the same values, conflicts resolved):

- windows/sunshade: `RWS` + lowercase targets (`window`, `ventilate`, `sunshade`, `sunroof`) — our values were correct
- trunk unlock: `start`/`RDU`/`target=trunk` (upstream #162, live-tested on 7X — our `stop` corrected)
- climate/comfort: unified `ZAF` service (`AC`, `DF`, `SH.11`, `SW`) — our values were correct
- flash/honk: lowercase `rhl` key — our values were correct
- seat ventilation (cooling) is a separate service from heating: `RCE_2` + `rce.ventilation.<pos>` = level (openzeekr 0.3.2, matches the manufacturer app path; `ZAF SV.*` never actuated) — added as `seatVentOn`/`seatVentOff`, heating untouched
- fridge (ZAE/carFridge): payload shape per official app capture (upstream ev-api#50, HA #181/#182) — start/change sends `zae.model` (`1` = cool, `0` = heat) + plain `temp`, stop sends only `zae.model`. Status comes from `/status/carFridge` (`status.fridgeActive/fridgeMode/fridgeTemp/fridgeCurrentTemp`, raw in `status.carFridgeRaw`); VTM-only cars are unaffected. Control via `control.fridgeOn/fridgeHeat/fridgeOff` plus `control.fridgeMode` (`cool`/`heat`) and `control.fridgeTemp` (-6…20 cool, 35…50 heat). Requires zeekr-ev-api with `get_car_fridge_status` (falls back gracefully on older versions). Verified on Zeekr X (MY26, upstream); **7GT has no factory fridge** — `carFridgeRaw` stays empty there and the buttons have no effect.

Known caveats:

- powered tailgate open/close (`RDU_2`/`RDL_2`) need the ecarx telematics transport (`PUT /remote-control/vehicle/telematics/{vin}`), which the `zeekr_ev_api` client does not speak — expect no effect via this adapter. Plain trunk unlock (`RDU`) uses the standard transport.
- sentry mode needs the lowercase `rsm` key (uppercase is ignored by the car). The car must also be **locked** for Sentry-on (openzeekr #41: unlocked = silent no-op despite cloud 200) — the adapter refuses `sentryOn` while positively unlocked and reports it in `control.lastResult`.
- glovebox/visitor/locker commands need a physical PIN (`0000` placeholder) and are intentionally **not** exposed as one-click buttons.
- charge current (`control.chargeCurrent`, 6–32 A via `RCS`/`rcs.ac.current`) is experimental.

### Live A/B checklist (for the real car)

For each open pair, try the listed variant and report whether the car executes it (check `control.lastResult` plus the car itself):

1. Trunk unlock: `start`/`RDU`/`target=trunk`
2. Frunk: `start`/`RDU`/`target=hood`
3. Battery preheat: `start`/`ZAN`
4. Charge current 16 A: `start`/`RCS`/`rcs.ac.current=16`

## Release and Maintenance

- The repository includes GitHub Actions for CI and release creation.
- Releases are automated with `release-please`; publishing a release triggers the asset build workflow.
- The release workflow builds a tar archive and attaches it to the GitHub release automatically.
- npm publishing needs no local token: pushing a version tag (`vX.Y.Z`) runs the Test-and-Release deploy job, which publishes to npm via trusted publishing. Never `npm publish` manually, never commit tokens.
- `common.news` keeps at most 7 entries (repository bot truncates, E1032): on release, drop the oldest entries — full history stays in the changelog below.
- CI tests run on Linux and Windows (Node 22/24/26); macOS hosted runners are intentionally omitted because they are repeatedly dropped from the GitHub queue and caused false red builds (repo checker 5.24.5 no longer requires macOS).
- A scheduled upstream sync workflow checks the reference repository for new commits and opens a tracking issue when changes are detected.
- Older changelog entries are archived in [CHANGELOG_OLD.md](CHANGELOG_OLD.md) to keep the README changelog small.

## Roadmap

- [x] extended datapoints (VTM/tire pressure/GPS/12V, charge limit, charge/travel plans, recent trips)
- [x] typed controls (lock/unlock, climate start/stop, charge start/stop via RCS, charge/travel plan)
- [x] live validation without account (mock mode + `testConnection` message)
- [x] adapter-side driving logbook with trip costs (works with shared accounts)
- [x] charge session evaluation with roaming tariffs and day/week/month aggregates
- [x] alerting (charge finished/interrupted, service, tyre, 12V) and named geo zones
- [ ] live validation against a real account (verify command defaults per model)
- [ ] more datapoints as needed

## Live validation with a real car (checklist)

1. Turn off mock mode, enter account + keys, check the `testConnection` message (`ok: true`).
2. Verify readings: battery, range, doors/trunk (test open/close), GPS, charge limit.
3. Toggle each button once and check `control.lastResult`: lock/unlock, climate start/stop, charge start/stop, windows, sunshade, lights/horn.
4. Set the charge limit to e.g. 80 and cross-check `status.chargingLimit`.
5. Report results as an issue (model, app version, region) so defaults can be refined.

### Object dump for repository review

The repochecker object-structure check accepts only a plain JSON **object** at root: `{ "<id>": { "_id": "<id>", ... }, ... }` — every value must carry `_id` identical to its key (an array or missing `_id` fails with E3001/E3002). Redact before attaching: VIN (upper- and lowercase device IDs), account email (`username`), home coordinates (`homeLat`/`homeLon`) and all `protectedNative` secret values (password, HMAC, prodSecret, VIN key/IV, ABRP keys) — structure only, never values.

## Disclaimer

Unofficial community project. Not affiliated with Zeekr or Geely.

- Personal and educational use only, at your own risk.
- The adapter talks to undocumented Zeekr APIs and derives keys from the official Android app (see `wysie/zeekr_key_extractor`). Reverse engineering and API use may violate Zeekr's terms and local law; check before use.
- Never commit APKs, `zeekr_secrets.json`, credentials, or tokens. Secrets belong in ioBroker `protectedNative`, never in git, logs, or states (enforced by CI secret scan).
- No APKs or keys are shipped in this repository.

## Credits

- [Fryyyyy](https://github.com/Fryyyyy) for the [Zeekr EV API](https://github.com/Fryyyyy/zeekr_ev_api) and the [Zeekr Home Assistant integration](https://github.com/Fryyyyy/zeekr_homeassistant)
- [wysie](https://github.com/wysie) for the [Zeekr key extractor](https://github.com/wysie/zeekr_key_extractor)

## Changelog

### 1.0.0

- Invoices admin tab is now a complete workflow page: IMAP/upload/review/status, pending table with editable kWh/cost/tariff/start/end and Approve/Reject, "Check inbox now", "Test IMAP" and vehicle selection
- Universal IMAP invoice import: UIDVALIDITY + lastUid tracking (processes read and unread messages, resets on UIDVALIDITY change), OAuth2/XOAUTH2 (token URL, client id/secret, refresh token), modified UTF-7 folder encoding, optional From/Subject keyword filter, webhook notifications for pending invoices and throttled errors, image attachments (JPG/PNG/WebP) via OCR, provider → VIN routing
- Invoice parsing/OCR hardening: replaced AGPL PyMuPDF with permissive `pypdfium2` (300 dpi, grayscale + autocontrast, up to 3 pages), pinned all OCR/transitive versions in `requirements-ocr.txt`, clear error for password-protected PDFs, OCR-tolerant invoice-number fallback (including Electra), non-EUR invoices are flagged and queued for review instead of being treated as euro, upload folder retention (newest 100 PDFs)
- Installation: `deps_status` and `info.pythonReady`/`info.ocrReady`/`info.installStatus`/`info.installLastError`; startup check repairs a skipped install hook; `onReady` now preserves all invoice/OAuth/filter settings (previously dropped during config normalisation)
- Charging: configurable `chargePollingInterval` (default 30 s while charging), 500 kW power-spike guard, rolling `energy.calibrationRatio` (invoice kWh ÷ estimated kWh), provider → vehicle mapping for invoice routing
- Departure schedules (openzeekr PR #104 features): new messages `getDeparturePlans`, `saveDeparturePlan`, `deleteDeparturePlan` using the V2 travel-plan API — presets Summer/Winter/Custom, 16–28 °C cabin range, per-seat heating/ventilation levels 0–3, steering-wheel heat, battery maintenance, Once/Cycle with weekday selection, real upcoming anchor dates, five departure slots (disabled plans keep their slot), validation; legacy `setTravelPlan` now forwards `scheduleList`/`timerId`
- Tooling/cleanup: CI matrix Linux + Windows only (no dropped macOS runners), all lint warnings resolved, copyright 2026-2027, README changelog trimmed and moved to `CHANGELOG_OLD.md`, new departure/unit tests (164 total)

### 0.1.85

- Charge detection overhaul: stationary positive `chargePower` starts a session and switches polling to 60 s even when `isCharging`/`pluggedIn` stay false; power samples are integrated trapezoidally (SoC gain only as lower bound) with SoC/efficiency fallback; missed short DC charges are reconstructed from SoC jumps; sessions settle on unplug/drive-off; small stationary SoC drift creates no phantom sessions
- Merged charge fragments now add battery energy correctly and keep session costs rounded to euro cents
- Universal invoice import (`energy.importInvoice`): exact invoice kWh/cost/price/tariff/start/end for any session, idempotent by invoice number, overlap or date+kWh matching against estimated sessions, review queue (`energy.invoicePending`/`invoicePendingAction`), automatic day/week/month and `monthByTariff` updates
- Optional IMAP invoice import (Invoices admin tab): watches an existing mailbox folder or dedicated inbox via IMAP SSL, parses PDF attachments or email bodies, generic extractor for arbitrary providers (German/English numbers and dates) plus Electra profile (location, charge period, pillar-change sessions), moves handled mail to processed/error folders or marks it seen
- Invoice upload page (`/adapter/zeekr/invoices.html`): select one or more PDFs from PC or phone (chunked, max 25 MB each, PDF validation), same parser/OCR/review queue, stored in the instance `invoices/` folder
- OCR for scanned/image-only PDFs: `pypdfium2` page rendering (300 dpi, grayscale/autocontrast) plus local RapidOCR (models bundled) or system `tesseract`; up to 3 pages, no cloud service; pinned `requirements-ocr.txt` (no AGPL dependencies)
- Zero-effort installation: `common.install` hook preinstalls the Python venv, `zeekr-ev-api`, `pypdf` and OCR packages at adapter installation; `common.osDependencies` declares `python3`/`python3-venv` on Linux; the npm package ships all scripts and requirements; requires Node.js 22+ (`@iobroker/adapter-core` 4.0.0)
- Admin/i18n and README updated for the Invoices tab, upload page and all new states/settings

### 0.1.84

- Public charging package: metered kWh override, retroactive invoice correction (kWh/price/total), month cost by provider; logbook newest-first with migration; pre-rendered VIS tables plus recipe; charge integration ignores power while driving; history self-heal; requires zeekr-ev-api 0.1.16 (gateway fingerprint fix)

### 0.1.83

- Month totals also heal when day history already holds charges but month states read 0 (update path from versions with per-poll resets)

### 0.1.82

- Fix: charge sessions merge only with forward time gaps (no merging of out-of-order records)

Older entries moved to [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

See [GitHub releases](https://github.com/solderer-de/ioBroker.zeekr/releases) for the full history. Releases are created automatically with release-please.

## License

Copyright (c) 2026-2027 solderer-de <hagen_sc@web.de>

MIT — see [LICENSE](LICENSE). This is an unofficial community project, not affiliated with Zeekr or Geely.
