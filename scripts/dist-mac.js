// Builds the macOS DMGs:
//   release/ApexTelemetry-<version>-macOS-{x64,arm64}.dmg          current Electron, macOS 13 Ventura or later
//   release/macos12/ApexTelemetry-<version>-macOS12-{x64,arm64}.dmg  last Electron line supporting macOS 12 Monterey
// Usage: node scripts/dist-mac.js [--modern-only|--legacy-only] [extra electron-builder args, e.g. --publish never]
const { execFileSync } = require('node:child_process');
const path = require('node:path');

if (process.platform !== 'darwin') {
  console.error('macOS DMGs must be built on macOS (codesign, hdiutil and lipo are required).');
  process.exit(1);
}

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const args = process.argv.slice(2);
const modern = !args.includes('--legacy-only');
const legacy = !args.includes('--modern-only');
const passthrough = args.filter(arg => arg !== '--legacy-only' && arg !== '--modern-only');

const run = (script, extra = []) => execFileSync(process.execPath, [script, ...extra], { cwd: root, stdio: 'inherit' });
const builder = require.resolve('electron-builder/cli.js', { paths: [root] });
// No Developer ID is used: electron-builder signs ad hoc ("-") and must not pick a random keychain identity.
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';

run(path.join(__dirname, 'build-native.js'));
run(path.join(__dirname, 'build-icons.js'));

if (modern) run(builder, ['--mac', 'dmg', '--x64', '--arm64', ...passthrough]);
if (legacy) {
  const { electronVersion, minimumSystemVersion } = pkg.macLegacy;
  run(builder, [
    '--mac', 'dmg', '--x64', '--arm64',
    `-c.electronVersion=${electronVersion}`,
    `-c.mac.minimumSystemVersion=${minimumSystemVersion}`,
    '-c.mac.artifactName=ApexTelemetry-${version}-macOS12-${arch}.${ext}',
    '-c.directories.output=release/macos12',
    ...passthrough
  ]);
}
