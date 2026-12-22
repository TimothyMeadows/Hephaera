'use strict';

const { requireSettledStage } = require('./performance-ownership.cjs');
const { BINARY_LIMIT, JSON_LIMIT, TRACK_LIMIT, SHA, equal, fail, fields, evidenceIdentity, readEvidence, write,
  admitAtCommit } = require('./performance-pipeline.cjs');

const PLAN = 'bubo-performance-calibration-plan/v1';
const STAGE = 'rig-calibration-verified';
const CLIP = 'PerformanceFace';
const ATTEMPT = /^calibrate-[a-f0-9]{32}$/;
const RIG_ATTEMPT = /^rig-[a-f0-9]{32}$/;
const TICK = /^(0|[1-9][0-9]{0,18})$/;
const ARTIFACTS = {
  curves: ['calibration-curves.json', TRACK_LIMIT], blend: ['bake/performance.blend', BINARY_LIMIT],
  diagnosticGlb: ['bake/performance.glb', BINARY_LIMIT], bindings: ['bake/bindings.json', JSON_LIMIT],
  verification: ['verify/verification.json', JSON_LIMIT]
};

function admit(root, selected, admitted, manifest, rig, tool, planPath, add, catalog) {
  if (!rig) fail('Run prepare-rig before calibrating the exact retained inspection.');
  const { reference } = requireSettledStage(root, selected, 'rig');
  const retained = add(reference, 'input', JSON_LIMIT, typeof reference === 'string');
  if (!equal(readEvidence(root, retained), rig) || rig.receipt?.path !== selected.output + '/rig-receipt.json'
      || !rig.inspection?.path?.startsWith(selected.staging + '/')) fail('Calibration requires the exact retained rig and inspection.');
  const rigReceipt = add(rig.receipt), inspection = add(rig.inspection);
  const prepared = readEvidence(root, rigReceipt);
  const { source, authorization } = admitted.authoring;
  const rigMap = readEvidence(root, readEvidence(root, admitted.recipe).rig);
  const build = readEvidence(root, manifest).runtimeBuildSha256;
  const rigPrefix = selected.staging + '/';
  const rigAttempt = typeof prepared.attempt === 'string' && prepared.attempt.startsWith(rigPrefix)
    ? prepared.attempt.slice(rigPrefix.length) : '';
  if (prepared.schemaVersion !== 'bubo-performance-rig-receipt/v1' || !equal(prepared.manifest, manifest)
      || !equal(prepared.inspection, inspection) || !equal(prepared.source, source) || !equal(prepared.authorization, authorization)
      || !RIG_ATTEMPT.test(rigAttempt) || inspection.path !== prepared.attempt + '/inspect/inspection.json'
      || prepared.blender !== tool.path || prepared.blenderSha256 !== tool.sha256 || prepared.resourceCatalogSha256 !== catalog
      || prepared.rigFingerprint !== rigMap.rigFingerprint || !SHA.test(build || '') || !SHA.test(rigMap.rigFingerprint || '')
      || !Array.isArray(rigMap.channels)) fail('Calibration requires the retained rig, current authoring grant and verified Blender.');
  const calibration = add(planPath, 'input', 65536, true);
  const plan = fields(readEvidence(root, calibration, 65536), ['schemaVersion', 'rigReceipt', 'inspection', 'peaks', 'pairs'], [], 'calibration plan');
  if (plan.schemaVersion !== PLAN || !equal(plan.rigReceipt, rigReceipt) || !equal(plan.inspection, inspection)
      || !Array.isArray(plan.peaks) || plan.peaks.length < 1 || plan.peaks.length > 16
      || !Array.isArray(plan.pairs) || plan.pairs.length > 16) fail('Calibration plan must bind the exact retained rig and inspection and declare bounded poses.');

  const peaks = new Map(), poses = [{ id: 'neutral', kind: 'neutral', controls: [] }];
  const controls = new Map(rigMap.channels.map(channel => [channel.id, channel]));
  for (const peak of plan.peaks) {
    fields(peak, ['channel', 'value'], [], 'calibration peak');
    const channel = controls.get(peak.channel);
    if (!channel || peaks.has(peak.channel) || !Number.isFinite(peak.value) || peak.value === channel.neutral
        || peak.value < channel.minimum || peak.value > channel.maximum) fail('Calibration peaks need unique mapped controls and in-range non-neutral values.');
    peaks.set(peak.channel, peak);
    poses.push({ id: 'peak/' + peak.channel, kind: 'isolated-peak', controls: [peak] });
  }
  const pairIds = new Set(), pairs = new Set();
  for (const pair of plan.pairs) {
    fields(pair, ['id', 'channels'], [], 'calibration pair');
    const signature = Array.isArray(pair.channels) && pair.channels.length === 2 && pair.channels.every(channel => peaks.has(channel))
      ? [...pair.channels].sort().join('/') : null;
    if (typeof pair.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(pair.id) || pairIds.has(pair.id) || !signature
        || pairs.has(signature) || pair.channels[0] === pair.channels[1]) fail('Calibration pairs need distinct declared isolated peaks and unique IDs.');
    pairIds.add(pair.id);
    pairs.add(signature);
    poses.push({ id: 'pair/' + pair.id, kind: 'pair', controls: pair.channels.map(channel => peaks.get(channel)) });
  }
  const controlCoverage = rigMap.channels.map(({ id, region, target, neutral, minimum, maximum }) => ({ id, region, target, neutral, minimum, maximum,
    status: peaks.has(id) ? 'neutral-and-peak-verified' : 'inspection-only' }));
  return { manifest, mode: admitted.brief.mode, stage: STAGE, calibration, rigReceipt, inspection,
    source, build, rigFingerprint: rigMap.rigFingerprint, clip: CLIP, controlCoverage, poses, peaks };
}

function checkedResult(root, selected, admitted, data, observe) {
  const identityFields = ['manifest', 'mode', 'stage', 'calibration', 'rigReceipt', 'inspection', 'rigFingerprint', 'clip', 'controlCoverage'];
  fields(data, [...identityFields, 'clock', 'poses', ...Object.keys(ARTIFACTS), 'evidence'], [], 'native calibration result');
  if (identityFields.some(key => !equal(data[key], admitted[key]))) fail('Native calibration changed the exact admitted rig, plan or coverage.');
  const clock = fields(data.clock, ['rate', 'length'], [], 'calibration clock');
  if (!Number.isSafeInteger(clock.rate) || clock.rate < 1 || typeof clock.length !== 'string'
      || !TICK.test(clock.length) || BigInt(clock.length) > BigInt(clock.rate) * 600n
      || !Array.isArray(data.poses) || data.poses.length !== admitted.poses.length) fail('Invalid diagnostic calibration timeline.');
  let last = '0';
  for (const [index, pose] of data.poses.entries()) {
    fields(pose, ['id', 'kind', 'controls', 'startTick', 'holdStartTick', 'holdEndTick', 'endTick'], [], 'delivered calibration pose');
    const { id, kind, controls, startTick, holdStartTick, holdEndTick, endTick } = pose;
    const ticks = [startTick, holdStartTick, holdEndTick, endTick];
    if (!equal({ id, kind, controls }, admitted.poses[index]) || startTick !== last
        || !ticks.every((tick, position) => typeof tick === 'string' && TICK.test(tick) && (!position || BigInt(ticks[position - 1]) < BigInt(tick))))
      fail('Native calibration changed the declared poses or ordered hold windows.');
    last = endTick;
  }
  if (last !== clock.length) fail('Native calibration lost its terminal neutral endpoint.');

  const folder = selected.output + '/calibration/';
  const [attempt, leaf, trailing] = (data.evidence?.path?.startsWith(folder) ? data.evidence.path.slice(folder.length) : '').split('/');
  if (!ATTEMPT.test(attempt) || leaf !== 'receipt.json' || trailing !== undefined) fail('Native calibration receipt escaped its private attempt.');
  for (const [key, [leafPath, limit]] of Object.entries(ARTIFACTS)) {
    if (data[key]?.path !== `${selected.staging}/${attempt}/${leafPath}`) fail('Native calibration artifact escaped its allocated attempt: ' + key);
    observe?.(data[key]);
    evidenceIdentity(root, data[key], limit);
  }
  const curveData = readEvidence(root, data.curves, TRACK_LIMIT);
  if (curveData.schemaVersion !== 'bubo-performance-curves/v1' || !equal(curveData.clock, clock)
      || curveData.rigFingerprint !== data.rigFingerprint || !Array.isArray(curveData.channels)
      || !equal(curveData.channels.map(channel => channel.id), [...admitted.peaks.keys()]))
    fail('Delivered diagnostic curves do not bind the selected controls and clock.');
  const bindings = readEvidence(root, data.bindings);
  if (bindings.schemaVersion !== 'bubo-performance-blender-bindings/v1' || bindings.clip !== CLIP
      || bindings.rigFingerprint !== data.rigFingerprint || !equal(bindings.clock, clock) || bindings.bodyClip != null)
    fail('Native calibration bindings do not identify the verified diagnostic clip.');
  const verification = readEvidence(root, data.verification);
  const reimport = verification.metrics?.reimport;
  if (verification.schemaVersion !== 'bubo-performance-blender-verification/v1' || verification.freshImport !== true
      || !/^4\.5\./.test(verification.blenderVersion || '') || !equal(verification.glb, data.diagnosticGlb)
      || !equal(verification.bindings, data.bindings) || !equal(verification.curves, data.curves)
      || reimport?.sampledTargets !== admitted.peaks.size || !Number.isFinite(reimport.maxWeightError)
      || reimport.maxWeightError < 0 || reimport.maxWeightError > .001 || !Number.isFinite(reimport.maxRotationTravelErrorDegrees)
      || reimport.maxRotationTravelErrorDegrees < 0 || reimport.maxRotationTravelErrorDegrees > .25)
    fail('Calibration requires fresh Blender 4.5 verification of the exact diagnostic artifacts.');
  const { evidence, ...result } = data;
  observe?.(evidence);
  const receipt = readEvidence(root, evidence);
  if (receipt.schemaVersion !== 'bubo-performance-calibration-receipt/v1' || !equal(receipt.source, admitted.source)
      || receipt.runtimeBuildSha256 !== admitted.build || !equal(receipt.result, result))
    fail('Private calibration receipt does not bind the exact Blender source, build and result.');
  return data;
}

function retain(root, prepared, launched, pinned, data) {
  return write(root, prepared.stateRoot + '/calibration-result.json', {
    schemaVersion: 'hephaera-performance-rig-calibration/v1', requestId: prepared.requestId, pinned,
    request: prepared.requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 }, ...data
  }, admitAtCommit(prepared.revalidateAdmission, prepared.receiptEvidence?.verify));
}

module.exports = { PLAN, admit, checkedResult, retain };
