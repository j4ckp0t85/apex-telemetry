const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (process.platform === 'linux') {
  const root = path.join(__dirname, '..');
  const outputDir = path.join(root, 'native', 'bin');
  const outputBin = path.join(outputDir, 'MtpReader');
  const sourceFile = path.join(root, 'native', 'MtpReader.c');
  fs.mkdirSync(outputDir, { recursive: true });

  const compilers = [process.env.CC, 'gcc', 'cc', 'clang'].filter(Boolean);
  let compiler = null;
  for (const candidate of compilers) {
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore' });
    if (!probe.error && probe.status === 0) {
      compiler = candidate;
      break;
    }
  }
  if (!compiler) {
    throw new Error('No C compiler found (tried CC, gcc, cc, clang). Install build-essential / gcc to build the Linux MTP helper.');
  }

  let pkgFlags;
  try {
    pkgFlags = execFileSync('pkg-config', ['--cflags', '--libs', 'gio-2.0'], { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  } catch (error) {
    throw new Error(`pkg-config failed for gio-2.0 (${error.message}). Install pkg-config and libglib2.0-dev.`);
  }

  const args = [
    '-O2',
    '-Wall',
    '-Wextra',
    '-std=gnu11',
    sourceFile,
    ...pkgFlags,
    '-ldl',
    '-o',
    outputBin
  ];

  const result = spawnSync(compiler, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
  } else {
    fs.chmodSync(outputBin, 0o755);
  }
}
