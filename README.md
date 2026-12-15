![APEX TELEMETRY Banner](assets/apex_telemetry_banner.jpg)

# Apex Telemetry

<div align="center">

### Local Telemetry Cockpit, GPS Route Viewer & USB Sync for ApexDrive and ApexGo

[![Release](https://img.shields.io/badge/Release-v1.0.0-blue.svg)](https://github.com)
[![Platform](https://img.shields.io/badge/Platform-Windows%20(WPD)%20%7C%20macOS%20(MTP)%20%7C%20Linux%20(MTP)-0078D6.svg)](https://github.com)
[![License](https://img.shields.io/badge/License-Proprietary%20Freeware-red.svg)](LICENSE)
[![EU AI Act](https://img.shields.io/badge/EU%20AI%20Act-Article%2050%20Compliant-green.svg)](AI_DISCLOSURE.md)
[![Privacy](https://img.shields.io/badge/Privacy-Local%20CSV%20Processing-brightgreen.svg)](PRIVACY.md)

</div>

---

## ⚡ Overview

**Apex Telemetry** is a desktop cockpit and analysis dashboard built with Electron, tailored specifically for processing electric bicycle telemetry CSV files exported by **ApexDrive** and **ApexGo**. CSV analysis works locally and offline; the optional map background uses online OpenStreetMap tiles.

It provides deep-dive analytics for ride performance, motor wattage vs. bio-mechanical rider effort, battery discharge curves, thermal profiles, and assist mode distribution. In addition, it integrates a non-destructive, read-only direct USB phone sync engine built on top of the native Windows Portable Devices (WPD) API on Windows, GIO/GVFS + `libmtp` (`MtpReader`) on Linux and a bundled `libmtp` (`MtpReader`) on macOS—eliminating the need for ADB or developer mode.

---

## ☕ Support the Project

APEX TELEMETRY is provided **free of charge** (Freeware) for the e-bike community. There are no paywalls, in-app purchases, subscriptions, or ads.

If you enjoy the app and want to support ongoing development, optimizations, and new features, tips and donations are greatly appreciated!

| Platform | Link | Description |
| :--- | :--- | :--- |
| ☕ **Ko-fi** | [![Ko-fi](https://img.shields.io/badge/Support_via-Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white)](https://ko-fi.com/j4ckp0t85) | Send a one-time tip or buy a coffee via [ko-fi.com/j4ckp0t85](https://ko-fi.com/j4ckp0t85) |
| 💳 **PayPal** | [![PayPal](https://img.shields.io/badge/Donate_with-PayPal-00457C?style=for-the-badge&logo=paypal&logoColor=white)](https://www.paypal.com/donate/?business=ZDARGHTS7LUDA&no_recurring=1&currency_code=EUR) | Direct donation via [PayPal (EUR)](https://www.paypal.com/donate/?business=ZDARGHTS7LUDA&no_recurring=1&currency_code=EUR) |

---

## 🌟 Key Features

### 📊 Comprehensive Telemetry Analytics
Turn raw ride recordings into clear, actionable insights:
* **Interactive Dual Charts**: Synchronized crosshairs and inspectable data points for Speed vs. Motor Power and thermal behavior.
* **Dual Power Metrics**: Compare recorded motor and rider power values. Their provenance depends on the recording; rider power is an estimate, and controller electrical battery power is not mechanical motor output.
* **Battery Consumption**: Compare charge drops across selected sessions, reported in percentage points (pp). Sessions with charging or invalid battery readings are excluded and identified; the total can exceed 100 pp.
* **Single-Session Discharge Chart**: In a single-session view, inspect reported battery charge (%) over time when the session shows at least a 5 pp drop and has valid, uninterrupted readings.
* **Thermal Dynamics**: Monitor motor and controller operating temperatures throughout entire sessions.
* **Extended Controller Telemetry (31-Column CSV)**: Automatically detects ApexDrive and ApexGo extended hardware telemetry recordings (`Extended_Source`, `Extended_Age_ms`, `OSF_Riding_Mode`, `OSF_Flags`, `PWM_Duty_Pct`, `Motor_ERPS`, `Pedal_Torque_Delta`, `Controller_Wh_Session`, `Controller_Wh_Total`) and renders a dedicated **Controller hardware metrics** panel with electrical V/A bounds, drivetrain PWM/ERPS/torque averages and peaks, session/cumulative Wh, decoded OSF modes/flags, and live per-sample inspection while remaining completely hidden for 18-, 20-, and 22-column files.
* **Assist Mode Distribution**: Visual breakdown of assist mode usage across all your rides.
* **Flexible Filtering**: View aggregated data across all sessions, inspect custom date ranges, or zoom in on single rides.

### 🤖 AI Riding Evaluation (Free Cloud & Local AI)
Evaluate any active telemetry selection—**All sessions**, **Date range**, **Single session**, or **Example telemetry**—directly from the dashboard:
* **Focused Evaluation Modal**: Clicking **Evaluate my riding with AI** dims and blurs the workspace behind a focused dialog showing real-time multi-stage progress, elapsed time, streaming partial output, and cancellation support.
* **View-Specific Localized Prompts**: Uses view-specific prompts (`AI_PROMPT_SINGLE_SESSION` vs. `AI_PROMPT_AGGREGATE`) stored across all 30 interface dictionaries alongside a compact, bounded CSV payload (with an explicit toggle for GPS coordinates).
* **Free Providers & Local Runtimes**: Supports **Google Gemini** (free tier), **Groq** (free plan), and **OpenRouter** (`:free` models) with OS-encrypted personal API keys (`safeStorage`), private **Ollama** and **Local AI servers** (Foundry Local / LM Studio on `127.0.0.1` / `localhost`), plus a zero-setup **Copy prompt and CSV** button.
* **Model & Hardware Dependence**: Evaluation quality, analytical depth, language adherence, and response speed depend directly on the chosen AI model and—when using local runtimes—your computer's hardware (CPU/GPU, available RAM/VRAM, and context window). Larger cloud models or mid-sized local models generally produce more accurate telemetry and GPS cross-analysis than very small local models.

### 🗺️ GPS Route & Linked Sample Inspection
The route map and sample slider are available only in **Single session** view. **All sessions** and **Date range** hide the entire GPS panel, even when an aggregate filter matches only one session.

* **Interactive Route Map**: An embedded Leaflet/OpenStreetMap map draws the ride in blue, with drag/keyboard panning, zoom, fit route and fullscreen controls. No API key, account or paid subscription is needed. The public tile service is best-effort and subject to its [usage policy](https://operations.osmfoundation.org/policies/tiles/).
* **Shared Sample Focus**: Hover any time-series chart or near the blue route to inspect the same original CSV sample across the map, speed/power, temperatures and eligible battery-discharge chart. The matching assist level is highlighted. Hovering an assist-distribution bar selects its first matching sample unless the current sample already belongs to that level; a distribution bar is an aggregate, not a unique time sample.
* **Visible Sample Details**: A compact readout beside the map shows the sample's speed, motor/rider power, cadence, motor/controller temperatures, reported battery charge, voltage, distance and assist level. It works in fullscreen and keeps the last inspected values visible after the pointer leaves the route. Missing readings appear as `—`; estimated or unavailable GPS positions are labeled. On narrow windows the readout moves below the map.
* **Precise Selection**: The sample slider also supports arrow keys and reaches every original row, including stationary or overlapping GPS fixes and rows omitted from chart downsampling. Map hover at overlapping fixes prefers the occurrence closest to the current focus.
* **CSV Compatibility**: Legacy 18-column files, 20-column files with GPS, 22-column files with GPS and motor power provenance, and 31-column files with extended controller hardware telemetry import together and retain their telemetry charts. The map explains when valid coordinates are unavailable.
* **Conservative Off-Road Gaps**: Up to 10 missing samples are connected only when endpoints are within 15 seconds and 60 metres and movement is plausible. These straight-line estimates appear as dashed blue connections; focus labels identify estimated positions. Longer outages, implausible jumps and different sessions remain separate. Leading/trailing gaps are never extrapolated. This does not reconstruct the exact trail or snap rides to roads.
* **Offline Route Inspection**: Turn off **Online background** to keep inspecting local GPS geometry without tile requests. Missing or blocked tiles also leave the route and sample controls usable. The switch is retained for the current app window and defaults to enabled on the next launch; tiles are requested only when the selection has GPS.

Coordinate pairs containing empty cells, literal `null`, non-numeric/non-finite values or values outside latitude ±90° / longitude ±180° are treated as missing during folder import. A pair requires both values; valid zero coordinates are retained. USB sync accepts all four supported headers (18, 20, 22, and 31 columns), valid coordinates, null/empty GPS cells, provenance-age constraints, non-negative integer controller metrics, and Wh values `>= -1` (where `-1.0` marks unavailable energy frames), while rejecting corrupt values and incorrect column counts before publication.

New 22-column and 31-column recordings preserve `Motor_Power_Source` (`estimated`, `controller_electrical` or `unavailable`), `Motor_Power_Age_ms`, and (for 31 columns) `Extended_Source` (`estimated`, `controller_hardware`, or `unavailable`) plus `Extended_Age_ms`. The dashboard charts the recorded numeric `Motor_Watts` alongside the conditional **Controller hardware metrics** panel, which summarizes only `controller_hardware` samples (ignoring `unavailable` `0.0 V` / `-1.0 Wh` sentinel values). Inspect the CSV source columns when interpreting power or older 18/20-column files where provenance cannot be inferred. AI riding evaluation automatically includes extended controller columns and summaries when present while preserving the exact legacy CSV format for older sessions.

### 📱 Read-Only USB Phone Sync (No ADB Required)
* **Direct MTP / WPD Integration**: Discover and transfer ride CSV files directly from your connected Android phone via standard USB file transfer.
* **Non-Destructive & Safe**: Never modifies, overwrites, or deletes files on your phone or computer.
* **Duplicate Detection**: Only new, unimported sessions are transferred to your local telemetry workspace.

### 🌓 Clean, High-Contrast Cockpit Design
* **Adaptive Dark & Light Themes**: Seamlessly switch between dark and light themes with instant persistence.
* **Responsive Workspace**: Clean typography, status indicators, and drawer states with persisted window geometry.

### 🌍 Automatic Language Support
* **System Language**: 30 bundled dictionaries covering English, Italian, German, French, Spanish, Portuguese, Simplified and Traditional Chinese, Japanese, Korean, Hindi, Bengali, Tamil, Telugu, Marathi, Gujarati, Punjabi (Gurmukhi), Urdu, Arabic, Persian, Russian, Turkish, Indonesian, Malay, Vietnamese, Thai, Filipino, Swahili, Hausa and Amharic. The primary OS language selects the interface at startup, with English fallback for unavailable languages or scripts. Chinese regional variants select the appropriate script; Arabic, Persian and Urdu use a right-to-left workspace.
* **Local Dictionaries**: Dashboard text, USB sync guidance and known errors, native folder-dialog title, accessibility labels and the isolated GPS map use bundled dictionaries. No translation service or network connection is needed. Unknown operating-system diagnostics, filenames and CSV field names remain verbatim.
* **Source Meaning**: Dictionaries use stable `UPPER_SNAKE_CASE` labels (for example, `RIDE_OVERVIEW` and `SAMPLE_INDEX`); English dictionary values are the semantic reference. Values contain plain text and named interpolations, with grammatical plural forms. HTML, emphasis and decorative icons belong to the templates. Translations retain the distinction between reported charge and measured energy, recorded GPS and estimated positions, and percentage points (`pp`) versus percentages.
* **Release Checks**: `npm test` validates all 30 dictionaries, including plain text, coverage, placeholders, formatting and technical identifiers. `npm run test:ui` uses English for Electron integration checks, including language-loading fallback, sync, maps, themes and map-label fit. Both commands run in the Windows, macOS and Linux GitHub release workflows before packaging; fixture screenshots are uploaded as separate verification artifacts. Regional UI batches are available for optional manual translation review.

See [_INTERNALDOCS/multilanguage-support.md](_INTERNALDOCS/multilanguage-support.md) for the implementation batches and translation maintenance checklist.

---

## 🚀 Getting Started

### Installation
Official pre-compiled binaries are available under the repository's **Releases** tab:
* **Windows**:
  * `ApexTelemetry-Setup-<version>.exe`: Standard Windows installer (NSIS) with customizable destination directory.
  * `ApexTelemetry-Portable-<version>.exe`: Standalone portable executable requiring no installation.
* **Linux**:
  * `ApexTelemetry-<version>-x86_64.AppImage`: Portable Linux AppImage bundle.
  * `ApexTelemetry-<version>-amd64.deb`: Debian/Ubuntu/Linux Mint package.
* **macOS** (Intel and Apple silicon, including Hackintosh systems):
  * `ApexTelemetry-<version>-macOS-arm64.dmg` / `ApexTelemetry-<version>-macOS-x64.dmg`: macOS 13 Ventura or later (Sonoma, Sequoia, Tahoe). Use `arm64` on Apple silicon (M1 or later) and `x64` on Intel Macs and Hackintosh systems.
  * `ApexTelemetry-<version>-macOS12-arm64.dmg` / `ApexTelemetry-<version>-macOS12-x64.dmg`: macOS 12 Monterey build on the last Electron line that supports it. It also runs on newer macOS, but prefer the main DMG there.
  * Open the DMG and drag **Apex Telemetry** to **Applications**. The app is ad-hoc signed, not notarized by Apple, so the first launch is blocked by Gatekeeper: Control-click the app in **Applications** → **Open** → **Open** (macOS 12–14), or open it once and then choose **System Settings → Privacy & Security → Open Anyway** (macOS 15 and later). Alternatively run `xattr -dr com.apple.quarantine "/Applications/Apex Telemetry.app"`.
  * **Graphics safe mode (Hackintosh, unsupported GPUs, virtual machines)**: if the graphics process crashes, Apex Telemetry automatically restarts with hardware acceleration disabled and remembers it. If the window is blank or unresponsive without a crash, quit and launch with `APEX_TELEMETRY_DISABLE_GPU=1 "/Applications/Apex Telemetry.app/Contents/MacOS/Apex Telemetry"` to force safe mode. `APEX_TELEMETRY_DISABLE_GPU=0` turns the GPU back on and clears the saved safe mode.

### Quick Start
1. **Launch Apex Telemetry**: Open the application.
2. **Choose Telemetry Folder**: Navigate to **Import data** and choose a local folder where your ride CSV files are stored.
3. **Analyze Sessions**: Return to the **Overview** tab to explore aggregated statistics, metrics, and charts.
4. **Sync from Phone (Optional)**: Plug in your Android phone via USB, enable **File transfer (MTP)**, click **Find phone** under the USB sync panel, and press **Sync CSV files**.

### Example Telemetry

To explore the dashboard before importing your own rides, enable **Show example telemetry** under **Import data**, or use the same button on the empty Overview screen. The included CSV opens in the dedicated **Example telemetry** view, with charts, GPS route inspection and a visible example notice. No telemetry folder or phone is required.

The option is disabled by default and saved between launches. Once enabled, the **View** selector lets you switch between the example and your personal sessions. Turn the option off in **Import data** to hide the example and return to your personal view. The bundled example is never added to **All sessions**, date filters, personal session counts or USB sync destinations.

The example is the original recording `telemetry_session_20261010T121124177Z_d6959a1b-c6ae-46d0-8eca-1b3d34dea4f1.csv`, including its recorded GPS coordinates and missing first GPS fix. It is shipped with the app and read locally; the usual **Online background** map setting controls tile requests.

---

## 🔌 USB Phone Synchronization (Windows, macOS & Linux)

> **Platform Note:** Direct USB phone synchronization is implemented for **Windows** (using the native Windows Portable Devices / WPD API) and **Linux** (using GIO/GVFS with an automatic `libmtp` fallback for desktops without GVFS) and **macOS 12 Monterey or later** (using a `libmtp`/`libusb` build bundled inside the app; no Homebrew, Android File Transfer or drivers are needed). On any other system, users can import CSV files copied locally to their filesystem.

### Android Setup Steps
1. Connect your Android phone to your PC using a standard USB data cable.
2. Unlock the device and select **File transfer / Android Auto** in the USB connection notification.
   *(Note: Charging-only and Photo transfer (PTP) modes will not allow access to the telemetry folder).*
3. Verify that **Internal storage** appears in your system file manager (Windows File Explorer or Nemo/Files on Linux). macOS has no built-in MTP browser; Apex Telemetry reads the phone directly.
4. In Apex Telemetry, navigate to **Import data**, click **Find phone**, and then select **Sync CSV files**.

### Troubleshooting USB Connectivity
* **Windows — Device shows a yellow exclamation mark in Device Manager**:
  Right-click device $\rightarrow$ **Update driver** $\rightarrow$ **Browse my computer for drivers** $\rightarrow$ **Let me pick from a list of available drivers** $\rightarrow$ **Portable Devices** $\rightarrow$ select **MTP USB Device**.
* **Linux — Phone does not appear or storage is unavailable**:
  Ensure `gvfs-backends` (default on Linux Mint, Ubuntu, GNOME, MATE, and XFCE) or `libmtp` is installed, unlock the phone, and confirm **File transfer / Android Auto** is selected. On minimal/non-GVFS setups, ensure your user has USB `udev` access (`libmtp-common` rules).
* **macOS — "The phone is in use by another app"**:
  Only one app at a time can open an Android phone over MTP. Quit Android File Transfer, OpenMTP, Image Capture and Photos (and stop Image Capture/Photos from opening automatically when the phone connects), unplug and reconnect the phone, then run **Sync** again.
* **macOS — Phone does not appear**:
  Unlock the phone, select **File transfer / Android Auto**, and connect it directly to the Mac (USB-C adapters and docks may need a data-capable cable). On Hackintosh systems, the USB port must be correctly mapped (for example with USBToolBox/USBMap); ports that do not show the phone in **System Information → USB** cannot be used.
* **Device disconnects or doesn't appear**: Verify you are using a high-quality USB data cable and a direct USB port (avoid unpowered USB hubs).

---

## 🛠️ Development & Building

### Prerequisites
* **Node.js**: v22.12.0 or later (CI builds with Node 24)
* **Windows Build Tools**: Visual Studio / .NET Framework `csc.exe` (for compiling `native/WpdReader.cs` into `WpdReader.exe`)
* **Linux Build Tools**: `gcc` (or `clang`), `pkg-config`, and `libglib2.0-dev` (for compiling `native/MtpReader.c` into `MtpReader`)
* **macOS Build Tools**: Xcode Command Line Tools (`xcode-select --install`). The first `npm start`/`npm run build:native` downloads the pinned, checksum-verified `libusb` and `libmtp` sources, builds them as universal (x86_64 + arm64) libraries for macOS 12+, and compiles `native/MtpReaderMac.c` into a universal `MtpReader`; later runs reuse `native/bin/lib`. No Homebrew packages are required.

### Setup & Run
On Ubuntu, Debian or Linux Mint, run `./install-linux-deps.sh` to install the
Linux build and headless UI test packages used by the release workflow
(including `xvfb`, `openbox`, `xauth` and `dbus-x11`). The script requests your
sudo password through a secure desktop or terminal prompt; it never stores it.
An existing `SUDO_ASKPASS` program is respected.

```bash
# Install dependencies
npm install

# Build the native USB helper for the current OS and launch Electron
npm start
```

### Packaging Binaries
```bash
# Windows: build installer and portable executable
npm run dist:win

# Windows: installer only / portable only
npm run dist:win:installer
npm run dist:win:portable

# Linux: build AppImage and Debian (.deb) packages
npm run dist:linux

# macOS: build x64 + arm64 DMGs for macOS 13+ (release/) and macOS 12 (release/macos12/)
npm run dist:mac
npm run dist:mac -- --modern-only   # or --legacy-only

# macOS: check minimum OS, architectures, signatures, bundled MTP helper and locales of the DMGs
node scripts/verify-mac-dist.js --launch
```

---

## 🛡️ Privacy & Zero Data Collection

Apex Telemetry processes your telemetry locally:
* **No Developer Analytics**: The application does not contain remote analytics, error-reporting trackers, or remote telemetry collection.
* **Local CSV Processing**: Telemetry files, route geometry and sample values are not uploaded during dashboard use. Application preferences and optional encrypted AI API keys remain on your local machine.
* **On-Demand AI Evaluation**: Telemetry CSV is sent only when you press **Run AI evaluation**, either to your local AI runtime (`localhost` / `127.0.0.1`) or to your chosen free-tier cloud provider using your own key (with GPS coordinates optional).
* **Online Map Background**: When enabled, OpenStreetMap receives tile requests containing the viewed map area, your IP address and the application User-Agent. This can reveal the approximate ride location. Disable **Online background** to stop tile requests; local charts and route inspection continue to work.
* For full details, please refer to our [Privacy Policy](PRIVACY.md).

---

## 🤖 EU AI Act & Artificial Intelligence Transparency

In compliance with **Regulation (EU) 2024/1689 (European Union AI Act)**:
* **AI-Assisted Development**: Portions of the codebase, documentation, and structural optimizations for Apex Telemetry were developed with the assistance of Generative AI tools and LLMs under human review and testing.
* **Deterministic Core & Optional AI Evaluation**: Core telemetry analytics run deterministically without black-box models. The optional, user-initiated **Evaluate my riding with AI** feature clearly labels AI-generated coaching output in compliance with EU AI Act Article 50.
* For the full compliance statement and risk categorization, see [AI_DISCLOSURE.md](AI_DISCLOSURE.md).

---

## ⚖️ Legal Disclaimer & Terms of Use

* **"AS IS" Warranty**: This software is provided free of charge on an "AS IS" basis without warranties of any kind.
* **Hardware & Data Safety**: While the USB synchronization engine operates in a non-destructive, read-only mode, the author accepts no liability for device issues, driver conflicts, or data loss.
* For complete terms, liability limitations, and indemnification, please review [DISCLAIMER.md](DISCLAIMER.md).

---

## 📄 License & Distribution Terms

Apex Telemetry is distributed as **Proprietary Freeware (All Rights Reserved)**.
* **Official Binaries**: Releases are provided exclusively as official packages (Windows NSIS/Portable `.exe`, macOS `.dmg` and Linux `.AppImage`/`.deb`) via GitHub Releases.
* **Restrictions**: Reverse engineering, decompilation, unauthorized modification, or commercial monetization is strictly prohibited.
* For the complete End User License Agreement, see [LICENSE](LICENSE).
* Bundled Leaflet and OpenStreetMap attribution are documented in [Third-party notices](THIRD_PARTY_NOTICES.md).

---

## 🏷️ Keywords & Search Index

`#apexdrive` `#apexgo` `#apextelemetry` `#electron` `#ebike` `#ebike-telemetry` `#tongsheng` `#tsdz2` `#varstrom` `#ekd01` `#wpd` `#windows-portable-devices` `#mtp` `#desktop-dashboard` `#offline-analytics`
