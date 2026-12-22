'use strict';

const path = require('node:path');
const { requireSettledStage } = require('./performance-ownership.cjs');
const { BINARY_LIMIT, JSON_LIMIT, TRACK_LIMIT, equal, fail, fields, readEvidence, write, admitAtCommit } = require('./performance-pipeline.cjs');

const PROBES = 'bubo-performance-contact-probes/v1';
const REPORT = 'bubo-performance-contact-qa/v1';
const CLIP = 'PerformanceFace';
const REPORT_LIMIT = 2 * JSON_LIMIT;

function admit(root, selected, mode, { baked, rig, inspection, review, manifest, bakeReceipt }, probe, add) {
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
    calibration: { rigReceipt, inspection, review } };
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

module.exports = { admit, checkedResult, retain, measurementCommitCheck };
