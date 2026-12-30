<div align="center">

<img src="apps/id7_cockpit_plus/icon.png" width="76" alt="Cockpit+">

# Cockpit+ for BMW iDrive 7

**Bring CarPlay / Android Auto maps, junction views, and key vehicle telemetry to the stock KOMBI4 cluster and HUD**

[![Version](https://img.shields.io/badge/version-v0.10.10-2b7fff?style=flat-square)](docs/releases/v0.10.10.md)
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
- **Right-side BC widget**: Split into a lightweight backdrop layer and per-page foreground layers for instant `0 B` hot switching and dirty-rect updates; displays media artwork and multi-language lyrics, trip/efficiency (including BEV/PHEV support), 4-wheel TPMS alerts, and PHEV charging finish estimate. Stalk detection responds strictly to the true BC button signal to prevent false triggers from high-beam flash or turn signals.
- **Outer vehicle vitals & M-cluster adaptation**: Auto-detects BEV, PHEV, or ICE drivetrains and common cluster variants for oil/coolant temperatures, cabin temperature, brake/regen bar, and 12V/HV battery readouts. Built-in M-cluster adaptation (`mClusterMode`) offers a 3-choice Sport/M policy with normal and bracket wing contours (plus optional Comfort+ trigger for aftermarket modules). Non-M bottom gear digits are baseline-aligned and remain off by default.
- **HUD guidance overlay**: Adds HUD Live Map projection (`1.0–1.5×` zoom, default `1.33×`) with Visual Purity Filter v5.1 (day/night hysteresis, 2D green-road retention, night sky dimming) alongside OEM-turn + lane-coexist mode, road name and exit badge, 3-line telemetry, lead-vehicle headway, and junction views. Yields automatically to stock BMW junction mini-maps.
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
- **Document baseline**: Written for the latest release **`v0.10.10`**; primary feed points to the official repository below.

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
- **Keep component versions matched**: Do not mix builds across releases. `v0.10.10` expects `cockpit-fullview 1.2.24`, `waze-on-cluster 2.9.19`, and `cluster-render 2.9.13`.
- **Upgrading from `v0.9.x`**: Ensure **`mgu-deploy >= 0.7.0`** is installed, keep only one feed carrying these components, update all four packages together (`cluster-render 2.9.13`, `waze-on-cluster 2.9.19`, `cockpit-fullview 1.2.24`, `id7_cockpit_plus 0.10.10`) while parked, and reboot iDrive once by holding the volume knob for ~**30 seconds**. `gearDisplay` and `brakeIndicator` remain off by default.
- **Parked adjustment**: Adjust map modes, widget positions, HUD calibration, and log exports only while parked.
- **Free & open source / third-party notice**: Cockpit+ is 100% free and open source, and voluntary donations never restrict features. Any third-party fees or installation services are handled solely by the seller; the author offers no commercial warranty or after-sales commitment.

---

## Known Issues & Verification Status

Status below reflects **`v0.10.10`** (with `cockpit-fullview 1.2.24`, `waze-on-cluster 2.9.19`, `cluster-render 2.9.13`), clearly separating local simulation from real-vehicle confirmation. See [v0.10.10 release notes](docs/releases/v0.10.10.md) for details.

| Item | Status | Details & Workaround |
| :--- | :--- | :--- |
| **Fast right-wing BC switching & GPU offload** | `Single-car road-tested / ongoing` | `v0.10.10` isolates BC persistence (`bc_last_page.json`) and splits backdrop/foreground layers, cutting same-sequence upload bytes by ~69.3% with `0 B` hot flips and zero re-entrancy; cold TPMS first-draw (~300–370 ms) and intermittent >500 ms main-thread stalls under menu/load are scheduled for targeted profiling next release. |
| **HUD Live Map projection & Visual Purity v5.1** | `Local/WSL verified / ongoing road test` | Supports `1.0–1.5×` HUD map zoom (default `1.33×`), millisecond day/night hysteresis suppressing daytime 3D white flashes, Amap 2D green-road vs. park separation, and Night 3D sky dimming; real-car feedback across phone/map themes and bright sunlight remains welcome. |
| **M-cluster / coded M-skin / bracket layout** | `Built-in 3-choice mode / contour tuning ongoing` | `v0.10.10` adds built-in **M-cluster adaptation** (`bracket_sport` default, `bracket_comfort_plus`, or `yield_panel`) with normal and bracket wing contours plus live `cockpit_layout.json` overrides; see **FAQ #3** if any bottom black box still appears. |
| **BEV / PHEV auto-detection & trip consumption** | `Known boundary (planned next release)` | Manual vehicle selection (BEV / PHEV / ICE) works reliably; auto-detection on some BEVs can still be pulled toward PHEV by single-speed `gear=1`, placeholder `0°C` oil temp, or generic range signals, and trip eDrive/average-consumption sources when stock ResetLogic period is missing are scheduled for refactoring next release. |
| **Dark CarPlay split-screen arrows & expressway banner false junctions** | `Known boundary (planned next release)` | Very low-opacity gray lane arrows over dark CarPlay wallpapers can occasionally trip the color cutout guard, and two-tile Amap expressway exit/service-area strips can occasionally trigger false junction candidates; both are reproduced locally and queued for next release's vision update. |
| **Amap OEM 3D lane injection** | `Experimental` | CarPlay sends periodic ~1 Hz empty lane clears. Rate-limited re-assertion and fallback are active, but flicker may still occur. Keep the default **Redrawn lanes** mode for daily driving. |
| **Shared OAP memory pool & long-drive stability** | `Ongoing optimization` | Real-car `v0.10.10` logs still show RSS occasionally reaching 180–184 MB under heavy load on some vehicles with high system OAP cgroup pressure; memory-pressure telemetry, idle buffer reclaim, and `cluster-render` session reply matching are active while further reductions continue. |
| **Android Auto / Bluetooth switching & Hangul fonts** | `Known limitation` | CarPlay fast-skip and dual-phone artwork tracking were strengthened in `v0.10.8–v0.10.9`; missing Android Auto cover art, retained previous Bluetooth album tags when omitted, and firmware-dependent stock Hangul fonts remain known limits. Chinese and English rendering take priority. |
| **Overnight deep sleep & additional vehicles** | `More samples needed` | Sleep-stop logic and event-driven wake remain active; overnight `>=8 h` `uptime`/12V reports, Android Auto road tests, 12.3" CID screens, more G-series models (G30/G05, etc.), and China-region Baidu / Apple Maps junction captures are still welcome. |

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
2. **Built-in M-cluster / coded M-skin / bracket-module guide (`v0.10.10`)**:
   - Open **Cockpit+ → Cluster**: enable **M-cluster adaptation** (`mClusterMode`) to automatically lift bottom widgets clear of the `y >= 646` safety band, and pick the matching policy:
     - **Bracket adapt (Sport/M)** *(default)*: shifts right-wing widgets and adds high-opacity backing to fit M Sport/bracket gauges;
     - **Bracket adapt (+Comfort+)**: for aftermarket modules that also activate bracket gauges in Comfort+ (never affects standard Comfort);
     - **Yield panel in Sport/M**: yields the right-side panel in Sport/M on firmware sensitive to bracket-area pixels while HUD keeps running.
   - Keep **Gear display** set to **Off** on M clusters (on standard non-M clusters, `v0.10.10` aligns the bottom gear digit baseline with stock `D`).
   - **Clearing an already-latched black box**: Once KOMBI4 latches a safety black box, toggling settings alone will not clear it immediately—after changing the options above, **park, switch off ignition, and open a door** (or let the cluster redraw) to clear it.
3. Temporarily switch to Center Small Map or Pure Stock and export full diagnostic logs (with cluster photos) if the issue persists.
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

### Components (`v0.10.10`)

| Component | Kind | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **`id7_cockpit_plus`** | App | `0.10.10` | Main app: cluster & HUD rendering, graphical menu, media/nav/vitals trackers, `zh-CN`/`zh-TW`/`en`, QR UI |
| **`cockpit-fullview`** | Tool | `1.2.24` | Slot configuration maintenance plus on-demand C++ CID vision daemon (`cockpit-cid-vision` with `stb_image` cover-decode offload), Amap OEM lane injector, calibration web UI, and log export service |
| **`waze-on-cluster`** | Tool | `2.9.19` | FullView CarPlay / Android Auto decoder (`1632×720`, centered `0x100` zoom crop, HUD v2 adjustable `1.0–1.5×` crop & Visual Purity v5.1) |
| **`cluster-render`** | Tool | `2.9.13` | RAMSES 19 + Dcsm2 compositor with `host_layers`, native GPU text layers, and transparency-feathered bezel mask |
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
