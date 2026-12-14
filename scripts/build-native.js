if (process.platform === 'win32') {
  require('./build-wpd.js');
} else if (process.platform === 'linux') {
  require('./build-mtp.js');
}
