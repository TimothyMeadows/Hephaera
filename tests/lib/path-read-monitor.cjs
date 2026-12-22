'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function observePath(observe, file, flags) {
  if (typeof flags === 'number' && (flags & fs.constants.O_WRONLY)) return;
  if (typeof flags === 'string' && /^[aw]/.test(flags) && !flags.includes('+')) return;
  if (file instanceof URL) file = fileURLToPath(file);
  if (Buffer.isBuffer(file)) file = file.toString();
  if (typeof file === 'string') observe(path.resolve(file));
}

function monitorDirectPathReads(t, observe) {
  const read = fs.readFileSync;
  const method = t.mock.method(fs, 'readFileSync', (file, options) => {
    observePath(observe, file, options?.flag);
    return read(file, options);
  });
  return () => method.mock.restore();
}

function monitorPathReads(t, observe) {
  const open = fs.openSync;
  const method = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    observePath(observe, file, flags);
    return open(file, flags, ...args);
  });
  const restoreDirect = monitorDirectPathReads(t, observe);
  return () => {
    restoreDirect();
    method.mock.restore();
  };
}

function monitorDescriptorReads(t, observe) {
  const read = fs.readSync, readFile = fs.readFileSync;
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    observe(fd);
    return read(fd, ...args);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'number') observe(file);
    return readFile(file, ...args);
  });
}

module.exports = { monitorPathReads, monitorDirectPathReads, monitorDescriptorReads };
