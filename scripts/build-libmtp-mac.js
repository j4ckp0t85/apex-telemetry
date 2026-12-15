// Builds the LGPL-2.1 libusb and libmtp dylibs bundled with the macOS MTP helper.
// Output: native/bin/lib/{libusb-1.0.0.dylib,libmtp.9.dylib} as universal (x86_64 + arm64)
// binaries targeting macOS 12, with @loader_path install names so they load from any location.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MIN_MACOS = '12.0';
const ARCHS = ['x86_64', 'arm64'];
const SOURCES = {
  libusb: {
    version: '1.0.30',
    url: 'https://github.com/libusb/libusb/releases/download/v1.0.30/libusb-1.0.30.tar.bz2',
    sha256: 'fea36f34f9156400209595e300840767ab1a385ede1dc7ee893015aea9c6dbaf'
  },
  libmtp: {
    version: '1.1.23',
    url: 'https://github.com/libmtp/libmtp/releases/download/v1.1.23/libmtp-1.1.23.tar.gz',
    sha256: '74a2b6e8cb4a0304e95b995496ea3ac644c29371649b892b856e22f12a0bdeed'
  }
};

const root = path.join(__dirname, '..');
const libDir = path.join(root, 'native', 'bin', 'lib');
const includeDir = path.join(root, 'native', 'bin', 'darwin-include');
const stampFile = path.join(libDir, '.versions');
const stamp = JSON.stringify({ libusb: SOURCES.libusb.version, libmtp: SOURCES.libmtp.version, minMacos: MIN_MACOS, archs: ARCHS });
const outputs = ['libusb-1.0.0.dylib', 'libmtp.9.dylib'].map(name => path.join(libDir, name));

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: options.quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit', ...options });
}

function upToDate() {
  try {
    return fs.readFileSync(stampFile, 'utf8') === stamp &&
      outputs.every(file => fs.existsSync(file)) &&
      fs.existsSync(path.join(includeDir, 'libmtp.h'));
  } catch { return false; }
}

async function download(source, directory) {
  const target = path.join(directory, path.basename(new URL(source.url).pathname));
  const response = await fetch(source.url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Download failed (${response.status}) for ${source.url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest !== source.sha256) throw new Error(`Checksum mismatch for ${source.url}: ${digest}`);
  fs.writeFileSync(target, bytes);
  run('tar', ['-xf', target, '-C', directory]);
  return target.replace(/\.tar\.(?:gz|bz2)$/, '');
}

function configureAndBuild({ sourceDir, buildDir, arch, prefix, extraArgs, env, makeDir }) {
  fs.mkdirSync(buildDir, { recursive: true });
  const host = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  const cc = `clang -arch ${arch} -mmacosx-version-min=${MIN_MACOS}`;
  const buildEnv = { ...process.env, CC: cc, MACOSX_DEPLOYMENT_TARGET: MIN_MACOS, ...env };
  run(path.join(sourceDir, 'configure'), [`--host=${host}`, `--prefix=${prefix}`, '--disable-static', '--enable-shared', ...extraArgs],
    { cwd: buildDir, env: buildEnv, quiet: true });
  const jobs = String(Math.max(1, os.availableParallelism?.() || os.cpus().length));
  const target = makeDir ? ['-C', makeDir] : [];
  run('make', [...target, '-j', jobs], { cwd: buildDir, env: buildEnv, quiet: true });
  run('make', [...target, 'install'], { cwd: buildDir, env: buildEnv, quiet: true });
}

async function main() {
  if (process.platform !== 'darwin') return;
  if (upToDate()) {
    console.log('Bundled libmtp/libusb dylibs are up to date.');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-libmtp-'));
  try {
    console.log(`Building libusb ${SOURCES.libusb.version} and libmtp ${SOURCES.libmtp.version} for ${ARCHS.join(' + ')} (macOS ${MIN_MACOS}+)...`);
    const libusbSource = await download(SOURCES.libusb, work);
    const libmtpSource = await download(SOURCES.libmtp, work);
    // The release tarball ships a byte-order header generated on Linux. Quoted includes resolve
    // against the source directory first, so it would shadow the macOS header made by configure.
    fs.rmSync(path.join(libmtpSource, 'src', 'gphoto2-endian.h'), { force: true });

    // libmtp only asks pkg-config for libusb, whose flags are provided explicitly. A stub keeps the
    // build deterministic and independent from Homebrew/MacPorts packages on the build machine.
    const pkgConfigStub = path.join(work, 'pkg-config-stub');
    fs.writeFileSync(pkgConfigStub, '#!/bin/sh\ncase "$1" in --version) echo 0.29.2;; --atleast-pkgconfig-version) ;; *) exit 1;; esac\n', { mode: 0o755 });

    const thin = {};
    for (const arch of ARCHS) {
      const prefix = path.join(work, `prefix-${arch}`);
      configureAndBuild({ sourceDir: libusbSource, buildDir: path.join(work, `build-libusb-${arch}`), arch, prefix, extraArgs: [] });
      configureAndBuild({
        sourceDir: libmtpSource, buildDir: path.join(work, `build-libmtp-${arch}`), arch, prefix, makeDir: 'src',
        extraArgs: ['--disable-mtpz', '--disable-doxygen'],
        env: {
          PKG_CONFIG: pkgConfigStub,
          LIBUSB_CFLAGS: `-I${path.join(prefix, 'include', 'libusb-1.0')}`,
          LIBUSB_LIBS: `-L${path.join(prefix, 'lib')} -lusb-1.0`
        }
      });
      const usb = path.join(prefix, 'lib', 'libusb-1.0.0.dylib');
      const mtp = path.join(prefix, 'lib', 'libmtp.9.dylib');
      run('install_name_tool', ['-id', '@loader_path/libusb-1.0.0.dylib', usb]);
      run('install_name_tool', ['-id', '@loader_path/libmtp.9.dylib', '-change', usb, '@loader_path/libusb-1.0.0.dylib', mtp]);
      thin[arch] = { usb, mtp, prefix };
    }

    fs.rmSync(libDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(libDir, 'licenses'), { recursive: true });
    run('lipo', ['-create', ...ARCHS.map(arch => thin[arch].usb), '-output', outputs[0]]);
    run('lipo', ['-create', ...ARCHS.map(arch => thin[arch].mtp), '-output', outputs[1]]);
    // arm64 requires a valid signature; release packaging re-signs the whole app bundle.
    for (const file of outputs) run('codesign', ['--force', '--sign', '-', file], { quiet: true });

    fs.copyFileSync(path.join(libusbSource, 'COPYING'), path.join(libDir, 'licenses', `libusb-${SOURCES.libusb.version}-COPYING.txt`));
    fs.copyFileSync(path.join(libmtpSource, 'COPYING'), path.join(libDir, 'licenses', `libmtp-${SOURCES.libmtp.version}-COPYING.txt`));
    fs.writeFileSync(path.join(libDir, 'licenses', 'SOURCES.txt'), Object.entries(SOURCES)
      .map(([name, source]) => `${name} ${source.version}: ${source.url} (sha256 ${source.sha256}), unmodified, built as a shared library.`)
      .join('\n') + '\n');

    fs.rmSync(includeDir, { recursive: true, force: true });
    fs.mkdirSync(includeDir, { recursive: true });
    fs.copyFileSync(path.join(thin[ARCHS[0]].prefix, 'include', 'libmtp.h'), path.join(includeDir, 'libmtp.h'));
    fs.writeFileSync(stampFile, stamp);
    console.log('Bundled libmtp/libusb dylibs written to native/bin/lib.');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
