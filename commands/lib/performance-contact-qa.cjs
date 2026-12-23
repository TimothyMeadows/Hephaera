'use strict';

const path = require('node:path');
const { requireSettledStage } = require('./performance-ownership.cjs');
const { BINARY_LIMIT, JSON_LIMIT, TRACK_LIMIT, equal, fail, fields, readEvidence, write, admitAtCommit } = require('./performance-pipeline.cjs');

const PROBES = 'bubo-performance-contact-probes/v1';
const REPORT = 'bubo-performance-contact-qa/v1';
const LIP_TOOTH = 'lip-tooth-contact';
const CLIP = 'PerformanceFace';
const REPORT_LIMIT = 2 * JSON_LIMIT;
const TICK = /^(?:0|[1-9][0-9]{0,18})(?![\s\S])/;
const PROBE_ID = /^[a-z0-9][a-z0-9_.-]{0,63}(?![\s\S])/;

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

function physicalPoint(point) {
  const node = point?.mesh?.node;
  if (!Number.isInteger(node) || node < 0 || node >= 4096
      || !Array.isArray(point.vertices) || point.vertices.length !== 3
      || !Array.isArray(point.weights) || point.weights.length !== 3)
    fail('A measured lip-contact point requires an exact mesh vertex basis.');
  const terms = point.vertices.map((vertex, index) => {
    const weight = point.weights[index];
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= 100000 || !Number.isFinite(weight) || weight < 0 || weight > 1)
      fail('A measured lip-contact point has an invalid vertex or barycentric weight.');
    return [vertex, exactWeight(weight)];
  }).sort(([left], [right]) => left - right);
  const sum = terms.reduce((total, [, weight]) => total + weight, 0n);
  if (terms[0][0] === terms[1][0] || terms[1][0] === terms[2][0] || Math.abs(roundedWeightSum(sum) - 1) > 1e-8)
    fail('A measured lip-contact point needs distinct vertices and normalized barycentric weights.');
  const divisor = terms.reduce((common, [, weight]) => greatestCommonDivisor(common, weight), 0n);
  return JSON.stringify([node, terms.filter(([, weight]) => weight !== 0n)
    .map(([vertex, weight]) => [vertex, String(weight / divisor)])]);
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

function admit(root, selected, mode, { baked, rig, inspection, review, manifest, bakeReceipt }, probe, add, capability) {
  const staging = selected.staging + '/';
  const packagePath = baked.package?.path;
  if (typeof packagePath !== 'string' || !packagePath.startsWith(staging)
      || !/^bake-[a-f0-9]{32}\/portable\/package\.json$/.test(packagePath.slice(staging.length)))
    fail('Contact package escaped its allocated bake staging path.');
  const bindStage = stage => {
    const { reference } = requireSettledStage(root, selected, stage);
    return add(reference, 'input', JSON_LIMIT, typeof reference === 'string');
  };
  const hostBake = bindStage('bake'), hostRig = bindStage('rig');
  if (!equal(readEvidence(root, hostBake), baked) || !equal(readEvidence(root, hostRig), rig))
    fail('The retained performance bake or rig changed during contact admission.');
  const rigReceipt = add(rig.receipt);
  add(inspection);
  const packet = readEvidence(root, bakeReceipt);
  if (packet.schemaVersion !== 'bubo-performance-bake-receipt/v1' || !equal(packet.manifest, manifest)
      || !equal(packet.package, baked.package) || !equal(packet.rigReceipt, rigReceipt) || !equal(packet.rigReview, review))
    fail('Contact measurement requires the retained exact manifest, bake package and calibrated rig.');
  if (typeof packet.attempt !== 'string' || packagePath !== packet.attempt + '/portable/package.json')
    fail('Contact package escaped its retained bake attempt.');
  if (packet.curves?.path !== selected.output + '/composition/curves.json')
    fail('Contact curves escaped the canonical composition path for this version.');
  const packageRef = add(baked.package);
  const curves = add(packet.curves, 'input', TRACK_LIMIT);
  const pkg = readEvidence(root, packageRef);
  const dir = path.posix.dirname(packageRef.path);
  if (pkg.schemaVersion !== 'hephaera-performance-package/v1' || pkg.clip !== CLIP
      || pkg.glb?.path !== 'performance.glb' || pkg.bindings?.path !== 'bindings.json')
    fail('Contact measurement requires the exact verified portable face clip and inventory.');
  const glb = add({ path: dir + '/performance.glb', sha256: pkg.glb.sha256 }, 'input', BINARY_LIMIT);
  const bindings = add({ path: dir + '/bindings.json', sha256: pkg.bindings.sha256 });
  const probes = add(probe, 'input', JSON_LIMIT, typeof probe === 'string', { protectedEvidence: true });
  const spec = fields(readEvidence(root, probes), ['schemaVersion', 'glb', 'clock', 'clip', 'units', 'probes', 'windows'], [], 'contact probe');
  if (spec.schemaVersion !== PROBES || !equal(spec.glb, glb) || !equal(spec.clock, pkg.clock)
      || spec.clip !== CLIP || spec.units !== 'meters')
    fail('Calibrated probes must bind the exact portable GLB, face clip and master clock in meters.');
  return { mode, manifest, bakeReceipt, package: packageRef, probes, glb, bindings, curves, clock: pkg.clock,
    calibration: { rigReceipt, inspection, review }, signedSchedule: signedSchedule(spec, capability) };
}

function checkedResult(root, selected, admitted, data, observe) {
  const keys = ['manifest', 'bakeReceipt', 'package', 'glb', 'probes'];
  if (data.stage !== 'contact-measured' || data.mode !== admitted.mode || keys.some(key => !equal(data[key], admitted[key])))
    fail('Native contact measurement does not identify the exact admitted candidate and probes.');
  const evidence = data.evidence;
  const prefix = selected.output + '/contact-qa/';
  if (typeof evidence?.path !== 'string' || !evidence.path.startsWith(prefix)
      || !/^[a-f0-9]{32}\/contact-qa\/contact-qa\.json$/.test(evidence.path.slice(prefix.length)))
    fail('Native contact report escaped its allocated private attempt path.');
  observe?.(evidence);
  const report = readEvidence(root, evidence, REPORT_LIMIT);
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

function retain(root, prepared, launched, pinned, data) {
  return write(root, prepared.stateRoot + '/contact-qa-result.json', {
    schemaVersion: 'hephaera-performance-contact-measurement/v1', requestId: prepared.requestId, pinned,
    request: prepared.requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 },
    calibration: prepared.contact.calibration, ...data
  }, measurementCommitCheck(prepared));
}

module.exports = { LIP_TOOTH, timingTick, physicalPoint, lipToothBand, matchesSignedBand, admit, checkedResult, retain, measurementCommitCheck };
