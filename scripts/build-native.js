const { execFileSync } = require('node:child_process');
const path = require('node:path');

if (process.platform === 'win32') {
  require('./build-wpd.js');
} else if (process.platform === 'darwin') {
  // Bundled libmtp/libusb are cached in native/bin/lib, so this is a no-op after the first build.
  execFileSync(process.execPath, [path.join(__dirname, 'build-libmtp-mac.js')], { stdio: 'inherit' });
  require('./build-mtp.js');
} else if (process.platform === 'linux') {
  require('./build-mtp.js');
}
