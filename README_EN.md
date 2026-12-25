<div align="center">

<img src="apps/id7_cockpit_plus/icon.png" width="76" alt="Cockpit+">

# Cockpit+ for BMW iDrive 7

**Bring CarPlay / Android Auto maps, junction views, and key vehicle telemetry to the stock KOMBI4 cluster and HUD**

[![Version](https://img.shields.io/badge/version-v0.10.6-2b7fff?style=flat-square)](docs/releases/v0.10.6.md)
[![Platform](https://img.shields.io/badge/BMW%20iDrive%207-MGU%20%7C%20KOMBI4%20%7C%20HUD-1e293b?style=flat-square)](#compatibility)
[![Steering](https://img.shields.io/badge/Vehicles-LHD%20%26%20RHD-1e293b?style=flat-square)](#compatibility)
[![License](https://img.shields.io/badge/license-GPL--3.0-475569?style=flat-square)](LICENSE)
[![Support](https://img.shields.io/badge/Support-WeChat%20%7C%20Alipay%20%7C%20PayPal-2563eb?style=flat-square)](https://hyperionism.github.io/cockpit-plus-donate/)

[简体中文](README.md) · [English](README_EN.md)

[Overview](#features) · [Modes & HUD](#cluster-modes--navigation-compatibility) · [In-Car UI](#in-car-menu-interface) · [Install](#installation--first-time-setup) · [Known Issues](#known-issues--verification-status) · [Support](#support-the-project)

</div>

---

## Introduction

**Cockpit+** is an open-source display enhancement suite for **BMW iDrive 7 (MGU head unit + KOMBI4 digital cluster)**. Installed via **MGU Store**, it displays CarPlay or Android Auto maps inside the stock instrument cluster (full-width or centered window) together with digital speed, turn guidance, lane hints, right-side BC widgets, and HUD overlays.

| Principle | Details |
| :--- | :--- |
| **Read-only telemetry** | Reads vehicle bus and navigation states for display only. Does not code ECUs or send driving control commands. |
| **Stock-friendly layout** | Preserves native dial bezels, scales, and safety clearance areas. You can switch back to the pure stock cluster at any time. |
| **Sleep protection** | Pauses polling, vision processing, and diagnostic recording automatically when the vehicle locks and enters sleep. |
| **Open source & i18n** | Includes Simplified Chinese, Traditional Chinese, and English UI. Licensed under GPL-3.0 with no feature paywalls. |

---

## Features

![Cockpit+ FullView cluster layout overview](docs/images/hero-overview-en.png)

- **Cluster navigation widgets**: Top-center turn card (distance, road name, and exit badge), bottom-center lane guidance directly above the ETA pill (`312×72` default redrawn base), and bottom ETA pill. Sizes, backdrop plates, and positions are independently adjustable.
- **Low-latency digital speedometer**: Available in FullView mode with Sport or OEM font styles, 4 size scales, and optional speed display offset compensation.
- **Right-side BC widget**: Media card with album art and multi-language lyrics, trip/efficiency view, 4-wheel TPMS alerts, and PHEV charging finish estimate. Stalk detection responds strictly to the true BC button signal to prevent false triggers from high-beam flash or turn signals.
- **Outer vehicle vitals**: Auto-detects BEV, PHEV, or ICE drivetrains and common cluster variants for oil/coolant temperatures, cabin temperature, brake/regen bar, and 12V/HV battery readouts. Gear digits remain off by default to avoid hardware black-box overlap.
- **HUD guidance overlay**: Road name and exit badge, 3-line vehicle telemetry, lead-vehicle headway and relative speed, turn arrow, lane guidance, and junction views. Yields automatically to stock BMW junction mini-maps.
- **Graphical in-car menu & phone tools**: Opens into the graphical menu by default, featuring widget position adjustment, HUD calibration, live sensor detail pages, and QR-based diagnostic log export.

### Real-Vehicle Reference Photos

![BMW iDrive 7 real-vehicle cluster and HUD reference](docs/images/real-car-showcase-en.png)

---

## Cluster Modes & Navigation Compatibility

![Comparison of three cluster map modes and HUD layout](docs/images/map-modes-compare-en.png)

### Choosing a Cluster Mode

| Mode | Behavior | Best For |
| :--- | :--- | :--- |
| **FullView Map (default)** | Wide map softly feathered into the stock dial bezels; enables digital speed, right BC card, turn card, and ETA | Maximum map visibility with integrated telemetry |
| **Center Small Map** | Returns the map to BMW's native trapezoid slot with OEM speed readout while keeping Cockpit+ BC card, turn card, and outer vitals | Keeping stock dial/speed aesthetics with enhanced cards |
| **Pure Stock Map** | Releases the cluster overlay completely for stock map (mildly zoomed crop) and stock BC card; HUD remains active | Users who only want HUD enhancements |

### Navigation App Support

| App | Lane Guidance | Standard Junction | Real-View (2D/3D) | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Amap (CarPlay)** | Redrawn (default)<br>OEM inject (experimental) | Supported | Supported | OEM injection can still flicker due to ~1 Hz CarPlay clears; redrawn mode is recommended |
| **Baidu Maps (CarPlay)** | Native | Supported | Supported | Additional real-car junction captures welcome for tuning |
| **Apple Maps** | Native | Supported | Not enabled | Dedicated map-only adaptation keeps only the route and Cockpit+ turn guidance for a cleaner layout |
| **Google Maps** | Native | Supported | Auto-paused | Low-power mode: pauses CID vision analysis while native lanes are active to reduce head-unit load |
| **Android Auto / Waze** | Basic support | Pending road test | Not enabled | Real-vehicle logs and screenshots welcome |

> - **Standard junction view (HUD only)**: Zero-extra-decode crop from the projection stream, shown on the HUD only across common CarPlay maps.
> - **Real-view junction (HUD + cluster BC panel)**: 2D/3D diagram detected from the center screen and displayed on both the HUD and the right-side cluster BC panel.
> - HUD guidance mode can be set to Cockpit+, OEM original, or mixed. Default junction trigger distance is `350 m` and can be customized.

![Standard vs real-view junction in-car comparison](docs/images/junction-types-en.png)

---

## In-Car Menu Interface

![Cockpit+ graphical in-car menu showcase](docs/images/ui-showcase-en.png)

- **Graphical menu (default entry)**: Works with both the iDrive rotary controller and touch screen. The right-side panel displays the active version, key temperatures, recording status, and concise guidance alongside the menu.
- **Core sections**: Cluster & map settings, HUD options, single-page widget position editor (`2 / 10 / 30 px` steps), HUD alignment & parked demo replay, grouped live sensor details, Diagnostics & logs (clearly separating Basic vs Full logs with QR download), and Support & About.
- **Fallback & back-row handling**: A "Classic menu" entry remains under System settings. On head units where hardware left-tilt exits the app directly, submenus append a trailing `< Back to previous menu` row.

---

## Compatibility

- **Supported head unit**: BMW iDrive 7 (MGU + KOMBI4 digital cluster), both LHD and RHD vehicles.
- **Prerequisites**: **MGU Store** with **`mgu-deploy >= 0.7.0`** installed and working on the head unit.
- **Document baseline**: Written for the latest release **`v0.10.6`**; primary feed points to the official repository below.

---

## Installation & First-Time Setup

![MGU Store installation and first-time setup flow](docs/images/install-flow-en.png)

### Installation Steps

1. Connect the head unit to Wi-Fi or a phone hotspot and open **MGU Store → Sources**.
2. If you previously added another source providing `cluster-render` or `waze-on-cluster`, **remove it temporarily** before installing or updating to prevent version conflicts.
3. Add a **Releases** source pointing to the official repository:
   ```text
   Hyperionism/idrive7-cockpit-plus
   ```
   > Test feed note: To try upcoming test candidates and help with road-test feedback, use `Hyperionism/idrive7-cockpit-plus-test` instead (do not keep both feeds enabled at the same time).
4. Refresh and install **`Cockpit+` (`id7_cockpit_plus`)** (auto-resolves `cluster-render`, `waze-on-cluster`, and `cockpit-fullview`), then install **`Maps on cluster` (`robertn_waze_cluster`)**.
5. Hold the center volume knob for approximately **30 seconds** to perform a full iDrive restart.

### First-Time Setup (While Parked)

1. Open **`Maps on cluster`** and confirm the projection patch status is active.
2. Open **`Cockpit+`** graphical menu to verify language, vehicle powertrain type, and cluster map mode.
3. On head units where hardware left-tilt exits directly to BMW HMI, submenus append a trailing `< Back to previous menu` row; turn one click counter-clockwise and press to return.

### Important Precautions

- **Never uninstall `mgu-store` or `mgu-deploy`**: Removing these base components removes the store interface and requires recovery over SSH or USB.
- **Avoid competing overlay plugins**: Do not install other cluster/HUD map overlay or card enhancement plugins alongside Cockpit+. Multiple tools sharing the same display slot can cause ghost artifacts, flicker, or layout conflicts.
- **Keep component versions matched**: Do not mix builds across releases. `v0.10.6` expects `cockpit-fullview 1.2.24`, `waze-on-cluster 2.9.15`, and `cluster-render 2.9.12`.
- **Upgrading from `v0.9.x`**: Ensure **`mgu-deploy >= 0.7.0`** is installed, keep only one feed carrying these components, update all four packages together (`cluster-render 2.9.12`, `waze-on-cluster 2.9.15`, `cockpit-fullview 1.2.24`, `id7_cockpit_plus 0.10.6`) while parked, and reboot iDrive once by holding the volume knob for ~**30 seconds**. `gearDisplay` and `brakeIndicator` remain off by default.
- **Parked adjustment**: Adjust map modes, widget positions, HUD calibration, and log exports only while parked.
- **Free & open source / third-party notice**: Cockpit+ is 100% free and open source, and voluntary donations never restrict features. Any third-party fees or installation services are handled solely by the seller; the author offers no commercial warranty or after-sales commitment.

---

## Known Issues & Verification Status

Status below reflects **`v0.10.6`** (with `cockpit-fullview 1.2.24`), clearly separating local simulation from real-vehicle confirmation. See [v0.10.6 release notes](docs/releases/v0.10.6.md) for details.

| Item | Status | Details & Workaround |
| :--- | :--- | :--- |
| **Amap OEM 3D lane injection** | `Experimental` | CarPlay sends periodic ~1 Hz empty lane clears. Rate-limited re-assertion and fallback are active, but flicker may still occur. Keep the default **Redrawn lanes** mode for daily driving. |
| **Daytime light CarPlay split-screen Amap lanes** | `Pending road test` | Fixed light split-screen card polarity and dual-light boundary fallback with original-frame replay; awaiting real-car checks across dark-Amap + light-Dashboard, dual-light, night, and RHD transitions. |
| **Amap two-line junction & U-turn edge cases** | `Known observation (deferred)` | Occasional two-line junction cards may slightly clip redrawn lane arrows, or a leftmost U-turn lane may classify as straight+U-turn on HUD; real-car samples are logged and vision core remains frozen for release stability. |
| **BC media GPU marquee & OAP memory stability** | `Single-car initial pass / ongoing` | A 12.8 min `v0.10.5` road test observed 5/5 C++ cover decodes (`jsFallback=0`), zero marquee CPU fallback, lower cover refetch churn, and working current-boot forensics; `v0.10.6` adds severe-spike escalation, an 8 KB legacy CJK index, and close-time dedupe buffer cleanup, while cross-boot tracing and anonymous RSS spike attribution remain ongoing. |
| **v0.10.6 Support/License UI & lightweight memory polish** | `Local & Node 8 verified / pending road test` | Graphical Support/License trilingual layout, close-time `STUDIO_GFX.lastPx` cleanup, severe RSS spike escalation, and the 8 KB legacy CJK index passed local & official Node 8.16.2 gates; real-car 10.25"/12.3" QR scan and road-test feedback welcome. |
| **Amap cruise-mode HUD flicker** | `Pending road test` | Fixed empty poll clearing of active intersections and abnormal distance placeholders in local simulation; awaiting real-vehicle confirmation. |
| **Dual-phone (CarPlay + Bluetooth) call recovery** | `Pending road test` | Added active call-state reconciliation and throttled host recovery after hangup. Verified in local simulation; awaiting real-car confirmation. |
| **Android Auto / Bluetooth media switching** | `Known limitation (deferred)` | Existing Android Auto missing cover art and AA → CarPlay lag-until-next-track behavior remain unchanged; when Bluetooth has no local artwork and emits rapid repeated `PLAYING` events, cover refetch may be delayed ~1–1.5 s, and missing Bluetooth album tags may retain the previous album string. |
| **Hangul lyrics font fallback** | `Known limitation` | Relies on stock head-unit fonts; path permissions or font container formats vary across firmware. Chinese and English rendering take priority. |
| **Overnight deep sleep & resting draw** | `Pending feedback` | Sleep-stop logic and event-driven wake are implemented; overnight `>=8 h` `uptime` and 12V resting voltage reports are still welcome. |
| **Additional ecosystems & vehicles** | `More samples needed` | Real-world reports for Android Auto, 12.3" CID screens, more G-series models (G30/G05, etc.), and China-region Baidu / Apple Maps junctions are still being collected. |

---

## FAQ

<details>
<summary><b>1. Install or update fails with missing dependencies, version conflicts, or stuck older versions</b></summary>

This usually happens when MGU Store still has another source enabled that also provides `cluster-render` or `waze-on-cluster`, causing the store to resolve an older or mismatched package version.

How to fix:
1. Open **MGU Store → Sources**.
2. Temporarily remove or disable any other source providing those same components, keeping only `Hyperionism/idrive7-cockpit-plus` (or `Hyperionism/idrive7-cockpit-plus-test` for test builds — do not keep both enabled).
3. Refresh the store, update `cluster-render`, `waze-on-cluster`, and `cockpit-fullview` first, then install or update `Cockpit+`.
4. Hold the volume knob for ~30 seconds to reboot iDrive once.
</details>

<details>
<summary><b>2. Upgrade fails with <code>cockpit-cid-vision.service is not healthy</code></b></summary>

This affected earlier test releases (`v0.9.37–v0.9.38`) due to dynamic linker and systemd group configuration, and has been fixed in newer builds. Keep only the current repository source, update to the latest version, and reboot iDrive once.
</details>

<details>
<summary><b>3. Black box or ghost text/images appear at the bottom of the cluster</b></summary>

1. Confirm no other cluster/HUD map overlay or card enhancement plugins are installed; remove conflicting plugins and reboot.
2. If you enabled optional gear digits, turn that option off (it is off by default) to check for hardware window overlap.
3. Temporarily switch to Center Small Map or Pure Stock mode and export diagnostic logs if the issue persists.
</details>

<details>
<summary><b>4. How to record and export diagnostic logs</b></summary>

1. While parked, open **Cockpit+ → Diagnostics & logs**.
2. Choose **Full diagnostic logs** (not Basic logs) when reporting navigation flicker, vision recognition, or memory issues.
3. Stop recording, export the archive, and scan the on-screen QR code with your phone to download.
4. The export server shuts down automatically ~15 minutes after the last head-unit export (phone visits do not extend it). Storage retains up to 5 archives (~16 MB cleanup target, always keeping the newest).
</details>

<details>
<summary><b>5. How to revert to stock or uninstall safely</b></summary>

- **Temporary revert**: Set cluster map mode to Pure Stock and HUD navigation mode to OEM original.
- **Uninstall**: You may remove `id7_cockpit_plus`, `cockpit-fullview`, `waze-on-cluster`, and `cluster-render` in MGU Store, but **never remove `mgu-store` or `mgu-deploy`**.
</details>

<details>
<summary><b>6. Cockpit+ occasionally exits and recovers after a few seconds — is that a crash?</b></summary>

Not necessarily. On some MGU firmware builds, installed OAP apps share an ~**1 GB** `cgroup` memory pool; running multiple large third-party OAP apps concurrently (such as diagnostic scanners) under high head-unit load may increase system reclaim risk. A clean `MainApp` shutdown (`exit code 0`) followed by `AUTOSTART` recovery within a few seconds is a normal host reclaim/restart cycle rather than a JavaScript crash. Consider removing unused background third-party OAP apps and exporting **Full diagnostic logs** when reporting issues.
</details>

---

## Developer & Build Information

<details>
<summary><b>Expand component versions, runtime notes, and local build commands</b></summary>

### Components (`v0.10.6`)

| Component | Kind | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **`id7_cockpit_plus`** | App | `0.10.6` | Main app: cluster & HUD rendering, graphical menu, media/nav/vitals trackers, `zh-CN`/`zh-TW`/`en`, QR UI |
| **`cockpit-fullview`** | Tool | `1.2.24` | Slot configuration maintenance plus on-demand C++ CID vision daemon (`cockpit-cid-vision` with `stb_image` cover-decode offload), Amap OEM lane injector, calibration web UI, and log export service |
| **`waze-on-cluster`** | Tool | `2.9.15` | FullView CarPlay / Android Auto decoder (`1632×720`, centered `0x100` zoom crop, HUD junction crop) |
| **`cluster-render`** | Tool | `2.9.12` | RAMSES 19 + Dcsm2 compositor with `host_layers`, native GPU text layers, and transparency-feathered bezel mask |
| **`robertn_waze_cluster`** | App | `0.7.1` | *Maps on cluster* UI recognizing `1632×720` FullView patching |

### Runtime Constraints

- Head-unit JavaScript targets **Node 8.16.2**; avoid newer syntax and runtime APIs.
- Keep OAP RSS below the `180 MB` budget; vision and log services stay event-driven and sleep on vehicle lock.
- Keep `cockpit-cid-vision` linked against `/lib/ld-linux-x86-64.so.2` with supplementary group `tm_oap_app`.

### Local Build, Test & Simulator

```sh
python3 vendor/cauliflowermossgrape-idrive7-apps/kit/tools/build.py --app-root . --stub-sdk id7_cockpit_plus
REQUIRE_DIST=1 node test/run_tests.js
node test/fullview_companion_test.js
npm run bench
```

</details>

---

## Support the Project

> **Voluntarily support Cockpit+ development and real-vehicle testing**
>
> Cockpit+ is open source and all features remain available regardless of donations. If the project is useful to you, voluntary contributions help fund real-vehicle testing, maintenance, and ongoing compatibility work.
>
> [![Support Cockpit+](https://img.shields.io/badge/Support%20Cockpit%2B-WeChat%20Pay%20%7C%20Alipay%20%7C%20PayPal-2b7fff?style=for-the-badge)](https://hyperionism.github.io/cockpit-plus-donate/)
>
> Support page: [hyperionism.github.io/cockpit-plus-donate](https://hyperionism.github.io/cockpit-plus-donate/) (WeChat Pay, Alipay, PayPal)

---

## Acknowledgements & License

- **Community testers**: Special thanks to **David Leung** and all other owners who contributed real-vehicle road tests, diagnostic logs, screenshots, and bug reports. Many layout refinements, vision edge fixes, dual-phone call recovery improvements, and compatibility updates came directly from their real-world feedback.
- **Author & official repository**: Copyright (C) 2026 **Hyperionism (国境线)** — [`Hyperionism/idrive7-cockpit-plus`](https://github.com/Hyperionism/idrive7-cockpit-plus)
- **Licenses**:
  - `id7_cockpit_plus`, `waze-on-cluster`, `robertn_waze_cluster`: **GPL-3.0-only / GPL-3.0-or-later** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
  - `cluster-render` client/protocol/kit: **MPL-2.0**; service: **GPL-3.0-or-later**.
- **Attribution & notice requirements (GPL-3.0 Sections 7(b), 7(c), 7(e) & 5(d))**: Any redistribution, commercial installation, or modified build must retain author attribution (`Hyperionism / 国境线`), `LICENSE` / `NOTICE`, and the in-app **Support & About** legal notice, clearly mark modifications, and provide or offer Corresponding Source Code per GPL-3.0 Section 6.
- **Upstream credits**: Built upon [`chyiz/idrive7-cluster-plus`](https://github.com/chyiz/idrive7-cluster-plus), [`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps), and [`robertnisipeanu/idrive-apps`](https://github.com/robertnisipeanu/idrive-apps). Font and third-party notices are listed in [`NOTICE`](NOTICE).
