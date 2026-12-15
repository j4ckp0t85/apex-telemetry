# Third-party notices

## Leaflet 1.9.4

The local route iframe uses [Leaflet](https://leafletjs.com/), distributed under BSD-2-Clause. The complete notice is bundled at [`src/vendor/leaflet/LICENSE`](src/vendor/leaflet/LICENSE). These third-party components retain their own license terms.

Vendored release files, retrieved without modification from the pinned npm release:

| File | Source | SHA-256 |
| --- | --- | --- |
| `leaflet.js` | `https://unpkg.com/leaflet@1.9.4/dist/leaflet.js` | `db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a` |
| `leaflet.css` | `https://unpkg.com/leaflet@1.9.4/dist/leaflet.css` | `a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6` |

The app uses vector circle markers and the standard zoom/scale controls, so Leaflet's optional marker/layer images are not needed. Scripts and styles load locally, including in packaged builds through the existing `src/**/*` inclusion.

## libmtp 1.1.23 and libusb 1.0.30 (macOS builds only)

The macOS DMGs bundle [libmtp](https://github.com/libmtp/libmtp) and [libusb](https://github.com/libusb/libusb), both licensed under the GNU Lesser General Public License, version 2.1 or later. They are used by the read-only `MtpReader` helper for USB phone sync and are not part of the Windows or Linux packages (Linux uses the system's GIO/GVFS or `libmtp`).

| Library | Source | SHA-256 |
| --- | --- | --- |
| libusb 1.0.30 | `https://github.com/libusb/libusb/releases/download/v1.0.30/libusb-1.0.30.tar.bz2` | `fea36f34f9156400209595e300840767ab1a385ede1dc7ee893015aea9c6dbaf` |
| libmtp 1.1.23 | `https://github.com/libmtp/libmtp/releases/download/v1.1.23/libmtp-1.1.23.tar.gz` | `74a2b6e8cb4a0304e95b995496ea3ac644c29371649b892b856e22f12a0bdeed` |

The sources are unmodified; [`scripts/build-libmtp-mac.js`](scripts/build-libmtp-mac.js) reproduces the build (only a pre-generated Linux header, `src/gphoto2-endian.h`, is deleted so `configure` regenerates it for macOS). The libraries are shared libraries in `Apex Telemetry.app/Contents/Resources/mtp/lib/` that `MtpReader` loads at run time, so they can be replaced with a compatible modified version (re-sign the app afterwards with `codesign --force --deep --sign - "Apex Telemetry.app"`). The license texts and source references are bundled next to them in `mtp/lib/licenses/`.

## OpenStreetMap

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the Open Database License. Visible attribution is included in the map, including fullscreen.

Standard raster tiles use `https://tile.openstreetmap.org/{z}/{x}/{y}.png`. They require no API key or account, but usage must comply with the [OSMF tile policy](https://operations.osmfoundation.org/policies/tiles/). This shared service has no availability guarantee. The app loads only viewed tiles, uses Chromium's HTTP cache, identifies itself as ApexTelemetry, and does not implement tile prefetch or offline downloads. Automated UI tests intercept all tile requests and use local fixture images.

The map background can be disabled without disabling the local route overlay. See [PRIVACY.md](PRIVACY.md) for network disclosures.

## Open-Meteo Elevation & Copernicus DEM

Optional GPS elevation enrichment in **Evaluate my riding with AI** queries the non-commercial [Open-Meteo Elevation API](https://open-meteo.com/en/docs/elevation-api) backed by Copernicus DEM data (CC BY 4.0). Optional place names and road surface classifications query [OpenStreetMap](https://www.openstreetmap.org/copyright) Nominatim and Overpass APIs under the Open Database License (ODbL). Both lookups can be disabled in the AI evaluation dialog.
