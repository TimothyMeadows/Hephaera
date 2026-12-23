'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const runtime = require('./bubo-runtime.cjs');
const { requireSettledStage } = require('./performance-ownership.cjs');
const { BINARY_LIMIT, JSON_LIMIT, TRACK_LIMIT, SHA, equal, fail, fields, projectFile, readEvidence, write, admitAtCommit } = require('./performance-pipeline.cjs');

const PROBES = 'bubo-performance-contact-probes/v1';
const REPORT = 'bubo-performance-contact-qa/v1';
const LIP_TOOTH = 'lip-tooth-contact';
const CLIP = 'PerformanceFace';
const REPORT_LIMIT = 2 * JSON_LIMIT;
const TICK = /^(?:0|[1-9][0-9]{0,18})(?![\s\S])/;
const PROBE_ID = /^[a-z0-9][a-z0-9_.-]{0,63}(?![\s\S])/;
const ISSUANCE = 'hephaera-performance-contact-issuance/v1';
const PHYSICAL = ['dev', 'ino', 'birthtimeNs'];
const WRITTEN = [...PHYSICAL, 'mtimeNs', 'size', 'mode'];
const STATE = [...PHYSICAL, 'mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'];
const MAX_ISSUED_FILES = 1024;

function fileState(root, name) {
  return fs.lstatSync(projectFile(root, name), { bigint: true, throwIfNoEntry: false });
}

function stamp(stat, keys) {
  return Object.fromEntries(keys.map(key => [key, String(stat[key])]));
}

function protectIssuedFile(root, reference, expected, keys = STATE) {
  const actual = fileState(root, reference.path);
  if (!actual?.isFile() || !actual.ino || actual.nlink !== 1n || !equal(stamp(actual, keys), expected))
    fail('The originally issued contact file physical identity changed: ' + reference.path);
  return actual;
}

function issueInventory(root) {
  const files = new Map();
  function observe(value) {
    const name = typeof value === 'string' ? value : value?.path;
    if (!files.has(name)) {
      const entry = fileState(root, name);
      if (entry?.isFile()) files.set(name, stamp(entry, STATE));
    }
  }
  return {
    observe,
    retained(reference) {
      const physical = files.get(reference.path);
      protectIssuedFile(root, reference, physical);
      return { reference, physical };
    }
  };
}

function issuanceName(name) { return name + '.issuance.json'; }

// Producer discovery itself reads retained controls. Bootstrap the physical inventory
// from directory entries so checking it never opens a potentially protected body.
function bootstrapName(name) { return name + '.issuance'; }
const CHUNK = 160;
const MAX_CHUNKS = Math.ceil(JSON_LIMIT * 2 / CHUNK);
function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function sealBootstrap(directory, entries, dialogue) {
  const inventory = entries.map(({ reference, physical }) => [reference.path, digest(JSON.stringify(runtime.canonical(physical)))]);
  const bytes = Buffer.from(JSON.stringify({ inventory, audioOutput: dialogue ?? null }));
  if (bytes.length > JSON_LIMIT) fail('The original contact dispatch exceeds its bootstrap inventory bound.');
  const encoded = zlib.deflateRawSync(bytes).toString('base64url');
  for (let i = 0; i * CHUNK < encoded.length; i++)
    fs.mkdirSync(path.join(directory, i + '.' + encoded.slice(i * CHUNK, (i + 1) * CHUNK)));
  fs.mkdirSync(path.join(directory, 'ready-' + digest(encoded)));
}

function bootstrapFingerprints(root, name, discovering = false) {
  const dir = projectFile(root, bootstrapName(name));
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return undefined;
  const invalid = () => fail('The issued contact measurement is missing its original publication. Rerun the applicable contact operation.');
  if (!fileState(root, issuanceName(name))?.isFile()) {
    if (discovering) return undefined;
    invalid();
  }
  const chunks = [];
  let seal, count = 0;
  const handle = fs.opendirSync(dir);
  try {
    for (let entry; (entry = handle.readSync());) {
      if (!entry.isDirectory() || ++count > MAX_CHUNKS + 1) invalid();
      if (/^ready-[a-f0-9]{64}$/.test(entry.name) && !seal) { seal = entry.name.slice(6); continue; }
      const match = /^(0|[1-9][0-9]{0,4})\.([A-Za-z0-9_-]{1,160})$/.exec(entry.name);
      if (!match || Number(match[1]) >= MAX_CHUNKS || chunks[Number(match[1])] !== undefined) invalid();
      chunks[Number(match[1])] = match[2];
    }
  } finally { handle.closeSync(); }
  const encoded = chunks.join('');
  if (!seal && discovering) return undefined;
  if (!seal || count !== chunks.length + 1 || seal !== digest(encoded)) invalid();
  const decoded = JSON.parse(zlib.inflateRawSync(Buffer.from(encoded, 'base64url'), { maxOutputLength: JSON_LIMIT }).toString('utf8'));
  const rowSet = Array.isArray(decoded) ? { inventory:decoded } : fields(decoded, ['inventory', 'audioOutput'], [], 'contact bootstrap');
  const { inventory: rows, audioOutput } = rowSet;
  if (audioOutput != null) {
    fields(audioOutput, ['path', 'sha256'], [], 'contact bootstrap dialogue identity');
    if (typeof audioOutput.path !== 'string' || !SHA.test(audioOutput.sha256 || '')) invalid();
  }
  if (!Array.isArray(rows) || rows.length < 3 || rows.length > MAX_ISSUED_FILES + 3) invalid();
  const original = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !SHA.test(row[1]) || original.has(row[0])) invalid();
    original.set(...row);
  }
  if (!original.has(name) || !original.has(issuanceName(name))) invalid();
  return { original, audioOutput };
}

function bootstrapStat(root, name, expected) {
  const stat = fileState(root, name);
  if (!stat?.isFile() || !stat.ino || stat.nlink !== 1n) fail('The originally issued contact file physical identity changed: ' + name);
  const physical = stamp(stat, STATE);
  const fingerprint = digest(JSON.stringify(runtime.canonical(physical)));
  if (!expected.has(fingerprint)) fail('The originally issued contact file physical identity changed: ' + name);
  return { stat, physical };
}

function readBootstrap(root, name) {
  const bootstrap = bootstrapFingerprints(root, name);
  return bootstrap && new Map([...bootstrap.original].map(([file, fingerprint]) =>
    [file, bootstrapStat(root, file, new Set([fingerprint])).physical]));
}

function releaseDiscoveryGuard(root, selected) {
  const dispatch = selected.host + '/dispatch';
  const directory = projectFile(root, dispatch);
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return {};
  const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  const inventory = new Map();
  let audioOutput;
  let conflictingAudio = false;
  const rows = fs.opendirSync(directory, { bufferSize: 32 });
  try {
    for (let entry; (entry = rows.readSync()) !== null;) {
      if (!entry.isDirectory() || !/^perf-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(entry.name)) continue;
      const measurement = dispatch + '/' + entry.name + '/contact-qa-result.json';
      let bootstrap;
      try { bootstrap = bootstrapFingerprints(root, measurement, true); }
      catch {
        // Discovery is advisory. The selected receipt still requires its full
        // original bootstrap during preflight.
        continue;
      }
      if (!bootstrap) continue;
      if (bootstrap.audioOutput !== undefined) {
        if (audioOutput !== undefined && !equal(audioOutput, bootstrap.audioOutput))
          conflictingAudio = true;
        audioOutput = bootstrap.audioOutput;
      }
      for (const [file, fingerprint] of bootstrap.original) {
        const name = key(file);
        if (!inventory.has(name)) inventory.set(name, new Set());
        inventory.get(name).add(fingerprint);
      }
    }
  } finally { rows.closeSync(); }
  function check(reference) {
    const file = typeof reference === 'string' ? reference : reference?.path;
    const fingerprints = file && inventory.get(key(file));
    if (fingerprints) return bootstrapStat(root, file, fingerprints).stat;
  }
  return { check, audioOutput: conflictingAudio ? undefined : audioOutput };
}

function issuanceFingerprint(nativeResult, files) {
  return crypto.createHash('sha256').update(JSON.stringify(runtime.canonical({ nativeResult, files }))).digest('hex');
}

function verifyNativeResult(root, reference, operation, requestId, request, context, data, protectMetadata) {
  const envelope = readContact(root, reference, undefined, protectMetadata);
  if (envelope.schemaVersion !== 'bubo-execution-result/v1' || envelope.apiVersion !== 2 || envelope.workflow !== 'model-to-performance'
      || envelope.status !== 'succeeded' || envelope.operation !== operation || envelope.requestId !== requestId
      || envelope.requestSha256 !== request.sha256 || envelope.hostContextSha256 !== context.sha256 || !equal(envelope.data, data))
    fail('The native contact result does not bind this exact dispatch, evidence and verdict.');
}

function retainIssued(root, name, value, prepared, envelope, requirePersistedResult) {
  const commit = measurementCommitCheck(prepared);
  const { context } = value;
  const nativePath = path.posix.dirname(context.path) + '/result.json';
  const written = prepared.contactResult;
  if (!written && !requirePersistedResult && !fileState(root, nativePath)) return write(root, name, value, commit);
  const nativeState = written?.physical;
  if (written?.path !== nativePath || !nativeState?.isFile() || !nativeState.ino || nativeState.nlink !== 1n)
    fail('The original native contact result writer identity is unavailable for protected issuance.');
  const expectedBytes = JSON.stringify(envelope, null, 2) + '\n';
  const nativeResult = { path: nativePath, sha256: crypto.createHash('sha256').update(expectedBytes).digest('hex') };
  const nativePhysical = stamp(nativeState, STATE);
  protectIssuedFile(root, nativeResult, nativePhysical);
  function nativeAuthority() {
    protectIssuedFile(root, nativeResult, nativePhysical);
    prepared.protectContactMetadata(nativePath);
    protectIssuedFile(root, nativeResult, nativePhysical);
  }
  const file = projectFile(root, nativePath);
  if (runtime.hash(file, { expectedFile: nativeState, maximumBytes: JSON_LIMIT, singleLink: true, assertReadAuthority: nativeAuthority }) !== nativeResult.sha256)
    fail('The persisted native contact result differs from its successful transport envelope.');
  const refs = new Map([...prepared.scope.values()].map(({ path, sha256 }) => [path, { path, sha256 }]));
  for (const ref of [context, value.evidence]) refs.set(ref.path, ref);
  const retained = [...refs.values()].map(ref => prepared.contactIssuance.retained(ref));
  if (retained.length > MAX_ISSUED_FILES) fail('The original contact dispatch exceeds its issuance inventory.');
  retained.push({ reference: nativeResult, physical: nativePhysical });
  const issuanceDigest = issuanceFingerprint(nativeResult, retained);
  function guard() {
    for (const item of retained) protectIssuedFile(root, item.reference, item.physical);
  }
  // Once this exclusive intent exists, an interrupted receipt can never take the legacy branch.
  const bootstrap = projectFile(root, bootstrapName(name));
  fs.mkdirSync(bootstrap);
  function pendingStamp(publication) {
    const { device, inode, birthtimeNs } = publication.physical;
    return stamp(protectIssuedFile(root, { path: publication.pending }, { dev: device, ino: inode, birthtimeNs }, PHYSICAL), WRITTEN);
  }
  let stampedPending;
  const receipt = write(root, name, { ...value, issuanceDigest }, publication => {
    const verifyCommit = commit();
    stampedPending = pendingStamp(publication);
    guard();
    return () => {
      verifyCommit();
      guard();
    };
  });
  const receiptPhysical = stamp(protectIssuedFile(root, receipt, stampedPending, WRITTEN), STATE);
  const sidecar = write(root, issuanceName(name), { schemaVersion: ISSUANCE, receipt, receiptPhysical, nativeResult, files: retained }, publication => {
    stampedPending = pendingStamp(publication);
    const verifyCommit = commit();
    return () => {
      verifyCommit();
      protectIssuedFile(root, receipt, receiptPhysical);
      guard();
    };
  });
  const sidecarPhysical = stamp(protectIssuedFile(root, sidecar, stampedPending, WRITTEN), STATE);
  sealBootstrap(bootstrap, [...retained, { reference: receipt, physical: receiptPhysical },
    { reference: sidecar, physical: sidecarPhysical }], prepared.protectedDialogue);
  return receipt;
}

function openIssuance(root, selection, bootstrap, register, protect, protectBootstrap) {
  const receiptPath = typeof selection === 'string' ? selection : selection.path;
  const name = issuanceName(receiptPath);
  if (!fileState(root, name)?.isFile()) fail('Runtime release requires a fresh issued contact receipt. Rerun the applicable contact operation.');
  const issued = bootstrap(name);
  const record = fields(readContact(root, issued, undefined, protectBootstrap),
    ['schemaVersion', 'receipt', 'receiptPhysical', 'nativeResult', 'files'], [], 'contact issuance');
  const receipt = fields(record.receipt, ['path', 'sha256'], [], 'issued contact receipt');
  if (record.schemaVersion !== ISSUANCE || receipt.path !== receiptPath || !SHA.test(receipt.sha256 || '')
      || typeof selection !== 'string' && !equal(selection, receipt) || !Array.isArray(record.files)
      || record.files.length < 1 || record.files.length > MAX_ISSUED_FILES + 1)
    fail('The retained contact issuance does not bind the exact selected receipt.');
  const expectedFile = register(receipt, record.receiptPhysical);
  const original = readContact(root, receipt, undefined, protect, expectedFile);
  if (original.issuanceDigest !== issuanceFingerprint(record.nativeResult, record.files))
    fail('The original native result and contact issuance inventory differ from the selected receipt.');
  const paths = new Set();
  for (const entry of record.files) {
    const { reference, physical } = fields(entry, ['reference', 'physical'], [], 'issued contact file');
    fields(reference, ['path', 'sha256'], [], 'issued contact reference');
    if (!SHA.test(reference.sha256 || '') || paths.has(reference.path)) fail('The retained contact issuance repeats or omits an exact file identity.');
    paths.add(reference.path);
    register(reference, physical);
  }
  return { reference: receipt, value: original, nativeResult: record.nativeResult };
}

function timingTick(position) {
  if (typeof position !== 'string' || !TICK.test(position))
    fail('Contact timing requires canonical sample ticks.');
  const tick = BigInt(position);
  if (tick > 9223372036854775807n) fail('Contact timing requires canonical sample ticks.');
  return tick;
}

// Blender and Bubo interpret these weights as binary64. Express each stored
// value in subnormal units, then compare the exact nonzero normalized ratios.
function exactWeight(weight) {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(weight);
  const bits = bytes.readBigUInt64LE();
  const leadingBit = 1n << 52n;
  const exponent = (bits >> 52n) & 0x7ffn;
  const fraction = bits & (leadingBit - 1n);
  return exponent === 0n ? fraction : (fraction | leadingBit) << (exponent - 1n);
}

function roundedWeightSum(sum) {
  const shift = BigInt(Math.max(0, sum.toString(2).length - 53));
  let significand = sum >> shift;
  if (shift > 0n) {
    const remainder = sum - (significand << shift);
    const halfway = 1n << (shift - 1n);
    if (remainder > halfway || (remainder === halfway && significand % 2n !== 0n)) significand++;
  }
  return Number(significand) * 2 ** (Number(shift) - 1074);
}

function greatestCommonDivisor(left, right) {
  while (right !== 0n) [left, right] = [right, left % right];
  return left;
}

function physicalPoint(point, evaluated = false) {
  const node = point?.mesh?.node;
  if (!Number.isInteger(node) || node < 0 || node >= 4096
      || !Array.isArray(point.vertices) || point.vertices.length !== 3
      || !Array.isArray(point.weights) || point.weights.length !== 3)
    fail('A measured lip-contact point requires an exact mesh vertex basis.');
  const terms = point.vertices.map((vertex, index) => {
    const weight = point.weights[index];
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= 100000 || !Number.isFinite(weight) || weight < 0 || weight > 1)
      fail('A measured lip-contact point has an invalid vertex or barycentric weight.');
    return [vertex, weight];
  }).sort(([left], [right]) => left - right);
  const sum = terms.reduce((total, [, weight]) => total + exactWeight(weight), 0n);
  if (terms[0][0] === terms[1][0] || terms[1][0] === terms[2][0] || Math.abs(roundedWeightSum(sum) - 1) > 1e-8)
    fail('A measured lip-contact point needs distinct vertices and normalized barycentric weights.');
  const basis = terms.map(([vertex, weight]) => [vertex, exactWeight(evaluated ? Math.fround(weight) : weight)]);
  const divisor = basis.reduce((common, [, weight]) => greatestCommonDivisor(common, weight), 0n);
  return JSON.stringify([node, basis.filter(([, weight]) => weight !== 0n)
    .map(([vertex, weight]) => [vertex, String(weight / divisor)])]);
}

function evaluatedPoint(point) {
  physicalPoint(point);
  // Blender evaluates the original weights in the source triangle order.
  return [point.mesh.node, point.triangle, point.vertices, point.weights];
}

function meshNode(mesh) {
  fields(mesh, ['node', 'name'], [], 'lip-tooth mesh reference');
  if (!Number.isInteger(mesh.node) || mesh.node < 0 || mesh.node >= 4096 || typeof mesh.name !== 'string'
      || mesh.name.length < 1 || mesh.name.length > 512 || [...mesh.name].length > 256 || /[\u0000-\u001f]/.test(mesh.name))
    fail('Lip-tooth contact requires a bounded GLB node index and mesh name.');
  return mesh.node;
}

function lipToothBand(probe) {
  fields(probe, ['id', 'kind', 'first', 'teeth', 'minimumClearance', 'maximumGap'], [], 'lip-tooth-contact probe');
  const { id, first, teeth, minimumClearance: minimum, maximumGap: maximum } = probe;
  if (typeof id !== 'string' || !PROBE_ID.test(id) || !Number.isFinite(minimum) || minimum < -.01 || minimum > 0
      || !Number.isFinite(maximum) || maximum < 0 || maximum > 10)
    fail('Lip-tooth contact needs calibrated signed thresholds within the supported contact band.');
  fields(first, ['mesh', 'triangle', 'vertices', 'weights'], [], 'lip-tooth contact point');
  const surface = meshNode(teeth);
  if (meshNode(first.mesh) === surface || !Number.isInteger(first.triangle) || first.triangle < 0 || first.triangle >= 200000)
    fail('Lip-tooth contact requires an exact lip triangle and a distinct tooth surface mesh.');
  return { minimum, maximum, point: physicalPoint(first), surface };
}

function signedSchedule(spec, capability) {
  const measured = Array.isArray(spec.probes) ? spec.probes.filter(probe => probe?.kind === LIP_TOOTH) : [];
  if (measured.length === 0) return undefined;
  if (!Array.isArray(capability?.contactProbeKinds) || !capability.contactProbeKinds.includes(LIP_TOOTH))
    fail('Pinned Bubo does not advertise the lip-tooth-contact probe. Use a verified compatible revision.');
  if (spec.probes.length > 32 || !Array.isArray(spec.windows) || spec.windows.length < 1 || spec.windows.length > 48)
    fail('Lip-tooth contact exceeds its bounded probe or window inventory.');
  const bands = new Map(measured.map(probe => [probe.id, lipToothBand(probe)]));
  if (new Set(spec.probes.map(probe => probe?.id)).size !== spec.probes.length
      || new Set(spec.windows.map(window => window?.id)).size !== spec.windows.length)
    fail('Lip-tooth contact requires unique probe and window identities.');
  const samples = new Map(), used = new Set(), last = timingTick(spec.clock.length);
  for (const window of spec.windows) {
    const ids = Array.isArray(window?.probes) ? window.probes.filter(id => bands.has(id)) : [];
    if (ids.length === 0) continue;
    if (typeof window.id !== 'string' || !PROBE_ID.test(window.id) || window.probes.length > 32 || new Set(ids).size !== ids.length)
      fail('Lip-tooth contact requires unique calibrated window and probe identities.');
    const [start, end, step] = [window.startTick, window.endTick, window.stepTicks].map(timingTick);
    if (start > end || end > last || step < 1n || step > last || (end - start + step - 1n) / step + 1n > 240n)
      fail('Lip-tooth contact requires a bounded exact measurement schedule.');
    for (const id of ids) {
      used.add(id);
      const add = tick => samples.set(JSON.stringify([window.id, id, String(tick)]), bands.get(id));
      for (let tick = start; tick < end; tick += step) add(tick);
      add(end);
    }
    if (samples.size > 1024) fail('Lip-tooth contact exceeds its measurement budget.');
  }
  if (used.size !== bands.size) fail('Each lip-tooth contact probe requires a calibrated measurement window.');
  return { bands, samples };
}

function matchesSignedBand(sample, minimum, maximum) {
  return sample.kind === LIP_TOOTH && sample.minimum === minimum && sample.maximum === maximum
    && Number.isFinite(sample.value) && Number.isFinite(sample.error)
    && sample.error === Math.max(0, minimum - sample.value, sample.value - maximum)
    && sample.passed === (minimum <= sample.value && sample.value <= maximum);
}

function verifySignedObservations(observations, schedule) {
  const seen = new Set();
  for (const sample of observations) {
    if (sample.kind !== LIP_TOOTH && !schedule?.bands.has(sample.probe)) continue;
    const key = JSON.stringify([sample.window, sample.probe, sample.tick]);
    const band = schedule?.samples.get(key);
    if (!band || seen.has(key) || !matchesSignedBand(sample, band.minimum, band.maximum))
      fail('Native lip-tooth contact observations differ from the calibrated signed band or sample schedule.');
    seen.add(key);
  }
  if (schedule && seen.size !== schedule.samples.size)
    fail('Native lip-tooth contact observations are missing calibrated samples.');
}

function readContact(root, ref, limit, protectMetadata, expectedFile) {
  const assertReadAuthority = protectMetadata && (() => protectMetadata(ref));
  const custody = assertReadAuthority?.();
  return readEvidence(root, ref, limit, { assertReadAuthority, expectedFile: expectedFile ?? custody?.expectedFile });
}

function probeCalibration(probe) {
  const { kind } = probe;
  if (kind === LIP_TOOTH) {
    const { minimum, maximum, surface } = lipToothBand(probe);
    return { kind, minimum, maximum, geometry: [evaluatedPoint(probe.first), surface] };
  }
  let minimum, maximum, geometry;
  if (kind === 'tooth-clearance') {
    fields(probe, ['id', 'kind', 'first', 'teeth', 'minimumClearance'], [], 'tooth clearance probe');
    minimum = probe.minimumClearance;
    maximum = null;
    geometry = [evaluatedPoint(probe.first), meshNode(probe.teeth)];
  } else if (kind === 'lip-contact' || kind === 'deformation') {
    const thresholds = kind === 'lip-contact' ? ['maximumGap'] : ['minimumDistance', 'maximumDistance'];
    fields(probe, ['id', 'kind', 'first', 'second', ...thresholds], [], 'bounded distance probe');
    minimum = kind === 'lip-contact' ? 0 : probe.minimumDistance;
    maximum = kind === 'lip-contact' ? probe.maximumGap : probe.maximumDistance;
    if (kind === 'lip-contact' && (physicalPoint(probe.first) === physicalPoint(probe.second)
        || physicalPoint(probe.first, true) === physicalPoint(probe.second, true)))
      fail('Lip-contact evidence requires two distinct calibrated lip points.');
    geometry = [JSON.stringify(evaluatedPoint(probe.first)), JSON.stringify(evaluatedPoint(probe.second))].sort();
  } else fail('Retained contact evidence uses an unknown calibrated probe kind.');
  if (!Number.isFinite(minimum) || minimum < (kind === 'tooth-clearance' ? -.01 : 0) || minimum > 10
      || maximum !== null && (!Number.isFinite(maximum) || maximum < minimum || maximum > 10))
    fail('Retained contact evidence has invalid calibrated distance limits.');
  return { kind, minimum, maximum, geometry };
}

function releaseObservations(spec, observations) {
  if (!Array.isArray(spec.probes) || spec.probes.length < 1 || spec.probes.length > 32
      || !Array.isArray(spec.windows) || spec.windows.length < 1 || spec.windows.length > 48)
    fail('Retained contact evidence exceeds its bounded probe or window inventory.');
  const probes = new Map(), windows = new Set(), samples = new Map(), covered = new Set(), frames = new Set();
  const last = timingTick(spec.clock.length);
  for (const probe of spec.probes) {
    const id = probe?.id;
    if (typeof id !== 'string' || !PROBE_ID.test(id) || probes.has(id)) fail('Retained contact evidence requires unique probe identities.');
    probes.set(id, probeCalibration(probe));
  }
  for (const window of spec.windows) {
    fields(window, ['id', 'startTick', 'endTick', 'stepTicks', 'probes'], [], 'retained contact window');
    const { id, probes: ids } = window;
    if (typeof id !== 'string' || !PROBE_ID.test(id) || windows.has(id) || !Array.isArray(ids)
        || ids.length < 1 || ids.length > probes.size || new Set(ids).size !== ids.length || ids.some(probe => !probes.has(probe)))
      fail('Retained contact evidence requires unique windows with calibrated probe assignments.');
    windows.add(id);
    const [start, end, step] = [window.startTick, window.endTick, window.stepTicks].map(timingTick);
    if (start > end || end > last || step < 1n || step > last || (end - start + step - 1n) / step + 1n > 240n)
      fail('Retained contact evidence requires a bounded exact measurement schedule.');
    for (const probe of ids) covered.add(probe);
    for (let tick = start; ; tick += end - tick < step ? end - tick : step) {
      frames.add(tick);
      for (const probe of ids) samples.set(JSON.stringify([id, probe, String(tick)]), probes.get(probe));
      if (samples.size > 1024 || frames.size > 240) fail('Retained contact evidence exceeds its measurement budget.');
      if (tick === end) break;
    }
  }
  if (covered.size !== probes.size || observations.length !== samples.size)
    fail('Retained contact evidence does not cover the complete calibrated sample schedule.');
  const kinds = new Set(), semantic = new Set(), coverage = new Set();
  for (const sample of observations) {
    const key = JSON.stringify([sample.window, sample.probe, sample.tick]), calibration = samples.get(key);
    if (!calibration) fail('Retained contact evidence has a duplicate or uncalibrated sample.');
    const { kind, minimum, maximum } = calibration, value = sample.value;
    const error = Math.max(0, minimum - value, maximum === null ? 0 : value - maximum);
    if (sample.kind !== kind || sample.minimum !== minimum || sample.maximum !== maximum || !Number.isFinite(value)
        || (kind === 'lip-contact' || kind === 'deformation') && value < 0
        || !Number.isFinite(sample.error) || sample.error !== error || sample.passed !== (error === 0))
      fail('Retained contact evidence differs from the calibrated kind, thresholds or measured error.');
    samples.delete(key);
    kinds.add(kind);
    semantic.add(JSON.stringify([calibration, sample.tick, value]));
    coverage.add(crypto.createHash('sha256').update(JSON.stringify([calibration, sample.tick])).digest('hex'));
  }
  return { kinds: [...kinds].sort(), semantic: [...semantic].sort(), coverage: [...coverage].sort() };
}

function admit(root, selected, mode, { baked, rig, inspection, review, manifest, bakeReceipt }, probe, add, capability, protectMetadata) {
  const staging = selected.staging + '/';
  const packagePath = baked.package?.path;
  if (typeof packagePath !== 'string' || !packagePath.startsWith(staging)
      || !/^bake-[a-f0-9]{32}\/portable\/package\.json$/.test(packagePath.slice(staging.length)))
    fail('Contact package escaped its allocated bake staging path.');
  const bindStage = stage => {
    protectMetadata?.(selected.host + '/' + stage + '-result.json');
    const { reference } = requireSettledStage(root, selected, stage);
    return add(reference, 'input', JSON_LIMIT, typeof reference === 'string');
  };
  const hostBake = bindStage('bake'), hostRig = bindStage('rig');
  if (!equal(readContact(root, hostBake, undefined, protectMetadata), baked)
      || !equal(readContact(root, hostRig, undefined, protectMetadata), rig))
    fail('The retained performance bake or rig changed during contact admission.');
  const rigReceipt = add(rig.receipt);
  add(inspection);
  const packet = readContact(root, bakeReceipt, undefined, protectMetadata);
  if (packet.schemaVersion !== 'bubo-performance-bake-receipt/v1' || !equal(packet.manifest, manifest)
      || !equal(packet.package, baked.package) || !equal(packet.rigReceipt, rigReceipt) || !equal(packet.rigReview, review))
    fail('Contact measurement requires the retained exact manifest, bake package and calibrated rig.');
  if (typeof packet.attempt !== 'string' || packagePath !== packet.attempt + '/portable/package.json')
    fail('Contact package escaped its retained bake attempt.');
  if (packet.curves?.path !== selected.output + '/composition/curves.json')
    fail('Contact curves escaped the canonical composition path for this version.');
  const packageRef = add(baked.package);
  const curves = add(packet.curves, 'input', TRACK_LIMIT);
  const pkg = readContact(root, packageRef, undefined, protectMetadata);
  const dir = path.posix.dirname(packageRef.path);
  if (pkg.schemaVersion !== 'hephaera-performance-package/v1' || pkg.clip !== CLIP
      || pkg.glb?.path !== 'performance.glb' || pkg.bindings?.path !== 'bindings.json')
    fail('Contact measurement requires the exact verified portable face clip and inventory.');
  const glb = add({ path: dir + '/performance.glb', sha256: pkg.glb.sha256 }, 'input', BINARY_LIMIT);
  const bindings = add({ path: dir + '/bindings.json', sha256: pkg.bindings.sha256 });
  const probes = add(probe, 'input', JSON_LIMIT, typeof probe === 'string', { protectedEvidence: true });
  const spec = fields(readContact(root, probes, undefined, protectMetadata), ['schemaVersion', 'glb', 'clock', 'clip', 'units', 'probes', 'windows'], [], 'contact probe');
  if (spec.schemaVersion !== PROBES || !equal(spec.glb, glb) || !equal(spec.clock, pkg.clock)
      || spec.clip !== CLIP || spec.units !== 'meters')
    fail('Calibrated probes must bind the exact portable GLB, face clip and master clock in meters.');
  return { mode, manifest, bakeReceipt, package: packageRef, probes, glb, bindings, curves, clock: pkg.clock,
    calibration: { rigReceipt, inspection, review }, spec, signedSchedule: signedSchedule(spec, capability), protectMetadata };
}

function checkedResult(root, selected, admitted, data, observe, observeReport) {
  const keys = ['manifest', 'bakeReceipt', 'package', 'glb', 'probes'];
  if (data.stage !== 'contact-measured' || data.mode !== admitted.mode || keys.some(key => !equal(data[key], admitted[key])))
    fail('Native contact measurement does not identify the exact admitted candidate and probes.');
  const evidence = data.evidence;
  const prefix = selected.output + '/contact-qa/';
  if (typeof evidence?.path !== 'string' || !evidence.path.startsWith(prefix)
      || !/^[a-f0-9]{32}\/contact-qa\/contact-qa\.json$/.test(evidence.path.slice(prefix.length)))
    fail('Native contact report escaped its allocated private attempt path.');
  observe?.(evidence);
  const report = readContact(root, evidence, REPORT_LIMIT, admitted.protectMetadata);
  if (report.schemaVersion !== REPORT || !/^4\.5\./.test(report.blenderVersion || '') || report.freshImport !== true
      || report.clip !== CLIP || report.units !== 'meters' || report.bodyLayer !== 'independent-face'
      || ['glb', 'bindings', 'curves', 'probes', 'clock'].some(key => !equal(report[key], admitted[key])))
    fail('Native contact report must bind the exact imported GLB, curves, probes, clip and clock.');
  const observations = report.metrics?.observations;
  if (!Array.isArray(observations) || observations.length < 1 || observations.length > 1024
      || observations.some(item => typeof item?.passed !== 'boolean'))
    fail('Native contact report is missing bounded measurement observations.');
  verifySignedObservations(observations, admitted.signedSchedule);
  const failureCount = observations.filter(item => !item.passed).length;
  const passed = failureCount === 0;
  if (report.metrics.passed !== passed || report.metrics.failureCount !== failureCount || data.passed !== passed || data.failureCount !== failureCount)
    fail('Native contact measurement verdict and failure count differ from the observations.');
  observeReport?.(report);
  const references = Object.fromEntries(keys.map(key => [key, admitted[key]]));
  return { mode: admitted.mode, stage: data.stage, ...references, evidence, passed, failureCount, passCount: observations.length - failureCount };
}

function measurementCommitCheck(prepared) {
  return admitAtCommit(prepared.revalidateAdmission, () => {
    const verifyReceipt = prepared.receiptEvidence?.verify();
    prepared.recheckRetainedBake?.();
    return () => {
      verifyReceipt?.();
      prepared.recheckRetainedBake?.();
    };
  });
}

function retain(root, prepared, launched, pinned, data, envelope, requirePersistedResult) {
  return retainIssued(root, prepared.stateRoot + '/contact-qa-result.json', {
    schemaVersion: 'hephaera-performance-contact-measurement/v1', requestId: prepared.requestId, pinned,
    request: prepared.requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 },
    calibration: prepared.contact.calibration, ...data
  }, prepared, envelope, requirePersistedResult);
}

module.exports = { LIP_TOOTH, timingTick, physicalPoint, lipToothBand, matchesSignedBand, readContact, probeCalibration, releaseObservations,
  admit, checkedResult, retain, issueInventory, retainIssued, openIssuance, readBootstrap, protectIssuedFile, verifyNativeResult,
  releaseDiscoveryGuard };
