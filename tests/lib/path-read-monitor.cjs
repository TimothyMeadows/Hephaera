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

function monitorReadFileCalls(t, observePathRead, observeDescriptor) {
  const read = fs.readFileSync;
  const method = t.mock.method(fs, 'readFileSync', (file, options) => {
    if (typeof file === 'number') observeDescriptor?.(file);
    else if (observePathRead) observePath(observePathRead, file, options?.flag);
    return read(file, options);
  });
  return () => method.mock.restore();
}

function monitorDirectPathReads(t, observe) {
  return monitorReadFileCalls(t, observe);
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

function monitorDescriptorReads(t, observe, observePathRead) {
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    observe(fd);
    return read(fd, ...args);
  });
  monitorReadFileCalls(t, observePathRead, observe);
}

module.exports = { monitorPathReads, monitorDirectPathReads, monitorDescriptorReads };
