'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const maintenance = require('./installation-maintenance.cjs');
const modelReview = require('./model-review.cjs');
const voiceHandoff = require('./performance-voice-handoff.cjs');
const { releaseDiscoveryGuard } = require('./performance-contact-qa.cjs');
const { readSettledInitialization, requireSettledStage, readSettledStage } = require('./performance-ownership.cjs');
const { BINARY_LIMIT, CALIBRATED_CONTACT, JSON_LIMIT, SHA, currentExpiry, equal, evidenceIdentity, fail, fields, identity, locationFromManifest, persistedIdentity,
  projectFile, read, rootDirectory, write, writeReleaseClaim, finishReleaseClaim, observeFiles, protectProducerMetadata, withContactReadGuard } = require('./performance-pipeline.cjs');

const portableNames = ['bindings.json', 'package.json', 'performance.glb'];
const candidateKinds = ['inputs', 'performance'];
const reviewKinds = ['rig', ...candidateKinds, 'final-model'];
const checkNames = ['actualEngine', 'normalSpeed', 'closeUp', 'gameplayCamera', 'bodyOwnership', 'pause', 'seek',
  'interrupt', 'cleanup', 'twoActors', 'audioSync'];
const artifactNames = ['closeUp', 'gameplay', 'playbackLog', 'profile'];
const speechContactKinds = new Set(['lip-contact', 'lip-tooth-contact']);
const singleLink = { singleLink: true };
const readOnlyMetadata = { readOnly: true };
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const ownerEntryName = new RegExp('^' + uuid + '\\.json$');
const moveEntryName = new RegExp('^' + uuid + '\\.move\\.json$');

function taskEvidencePath(selected, value) {
  const name = typeof value === 'string' ? value : value?.path;
  if (!name?.startsWith(selected.taskRoot + '/')) fail('Review and publication evidence must remain inside the active task.');
  return name;
}

function guardTaskFile(root, selected, value) {
  taskEvidencePath(selected, value);
  protectProducerMetadata(root, value, undefined, readOnlyMetadata);
}

function readReviewInput(root, selected, reference, discoveryCheck) {
  // Check file roles before reading the input. Optional diagnostic descriptors
  // apply to that input, while the role inventory remains independently verified.
  const file = projectFile(root, taskEvidencePath(selected, reference));
  const expectedFile = fs.lstatSync(file, { bigint: true });
  guardTaskFile(root, selected, reference);
  const issued = issuedRead(discoveryCheck, reference);
  const options = { ...issued, expectedFile: issued.expectedFile ?? expectedFile };
  const ref = identity(root, reference, undefined, options);
  return { ref, value: read(root, ref, undefined, options) };
}

function taskFile(root, selected, value, limit) {
  guardTaskFile(root, selected, value);
  return identity(root, value, limit, singleLink);
}

function issuedRead(checkContactIssuance, ref) {
  if (!checkContactIssuance) return singleLink;
  const assertReadAuthority = () => checkContactIssuance(ref);
  return { ...singleLink, expectedFile: assertReadAuthority(), assertReadAuthority };
}

function retainedTaskFile(root, selected, value, limit, checkContactIssuance) {
  if (!value?.path?.startsWith(selected.taskRoot + '/'))
    fail('Review and publication evidence must remain inside the active task.');
  voiceHandoff.assertNoProtectedVoiceReference(root, value);
  return persistedIdentity(root, value, limit, issuedRead(checkContactIssuance, value));
}

function stagingFile(root, selected, value, limit, checkContactIssuance) {
  if (typeof value?.path !== 'string' || !value.path.startsWith(selected.staging + '/'))
    fail('Verified performance evidence must belong to this candidate staging root.');
  voiceHandoff.assertNoProtectedVoiceReference(root, value);
  return persistedIdentity(root, value, limit, issuedRead(checkContactIssuance, value));
}

function requireNonAudioReference(value, ...audio) {
  const name = typeof value === 'string' ? value : value?.path;
  if (audio.some(file => typeof name === 'string' && typeof file?.path === 'string' && runtime.samePath(name, file.path)
      || typeof file?.sha256 === 'string' && value?.sha256 === file.sha256))
    fail('Dialogue bytes cannot serve as review or promotion metadata.');
}

function portable(root, selected, approved, checkContactIssuance) {
  if (typeof approved.package?.path !== 'string' || !approved.package.path.startsWith(selected.staging + '/')
      || path.posix.basename(approved.package.path) !== 'package.json')
    fail('A verified portable package must belong to this candidate version.');
  const folder = path.posix.dirname(approved.package.path);
  const recheck = rememberEvidence(root, [folder, ...portableNames.map(name => folder + '/' + name)],
    'The verified portable candidate changed during publication checks.');
  const ref = stagingFile(root, selected, approved.package, undefined, checkContactIssuance);
  const packet = fields(read(root, ref, undefined, issuedRead(checkContactIssuance, ref)),
    ['schemaVersion', 'rigFingerprint', 'clip', 'clock', 'channels', 'glb', 'bindings'], ['audio'], 'portable package');
  if (packet.schemaVersion !== 'hephaera-performance-package/v1' || !SHA.test(packet.rigFingerprint || '')
      || packet.clip !== 'PerformanceFace' || !Number.isSafeInteger(packet.clock?.rate) || packet.clock.rate < 1
      || typeof packet.clock?.length !== 'string' || !/^[1-9][0-9]{0,18}$/.test(packet.clock.length)) fail('Portable performance identity differs.');
  function artifact(value, expected) {
    fields(value, ['path', 'sha256', 'bytes'], [], 'portable asset');
    if (value.path !== expected || !Number.isSafeInteger(value.bytes) || value.bytes < 1) fail('Invalid portable asset name or size.');
    const asset = { path: folder + '/' + expected, sha256: value.sha256 };
    const ref = stagingFile(root, selected, asset, BINARY_LIMIT, checkContactIssuance);
    if (fs.statSync(projectFile(root, ref.path)).size !== value.bytes) fail('The portable asset length changed.');
    return ref;
  }
  const inventory = fs.readdirSync(projectFile(root, folder)).sort();
  if (!equal(inventory, portableNames)) fail('The candidate contains an unexpected or missing portable file.');
  const items = [ref, artifact(packet.glb, 'performance.glb'), artifact(packet.bindings, 'bindings.json')];
  recheck();
  return { ref, packet, items, recheck };
}

function selectRuntimeContact(selected, value, sourceAudio, runtimeAudio) {
  if (value === undefined) return undefined;
  const selection = fields(value, ['measurement'], ['timing'], 'runtime contact evidence');
  for (const ref of Object.values(selection)) {
    fields(ref, ['path', 'sha256'], [], 'retained contact receipt identity');
    if (typeof ref.path !== 'string' || !SHA.test(ref.sha256 || '')) fail('Runtime contact requires an exact retained receipt identity.');
    requireNonAudioReference(ref, sourceAudio, runtimeAudio);
    if (!ref.path.startsWith(selected.taskRoot + '/')) fail('Contact evidence must remain inside the active task.');
  }
  return selection;
}

function observedContact(selection, native) {
  if (!selection) return undefined;
  if (typeof native.verifyReleaseContact !== 'function') fail('The verified runtime cannot recheck retained contact evidence.');
  const verified = native.verifyReleaseContact(selection);
  const evidence = verified?.evidence;
  if (!equal(evidence?.measurement, selection.measurement) || !equal(evidence?.timing, selection.timing)
      || typeof evidence.measurementPassed !== 'boolean' || !Array.isArray(evidence.measurementKinds)
      || !Array.isArray(evidence.measurementCoverage)
      || (selection.timing && (typeof evidence.timingPassed !== 'boolean' || !Array.isArray(evidence.timingCoverage)))
      || !SHA.test(evidence.observationsFingerprint || '') || typeof verified.recheck !== 'function')
    fail('Runtime contact verification did not bind the selected receipts and observed results.');
  return verified;
}

function readRuntimeEvidence(root, selected, evidence, sourceAudio, discoveryCheck) {
  const files = observeFiles(root, 'Runtime observation evidence changed during review commitment:');
  requireNonAudioReference(evidence, sourceAudio);
  files.observe(evidence);
  files.verify();
  const input = readReviewInput(root, selected, evidence, discoveryCheck);
  const value = fields(input.value, ['schemaVersion', 'qualification', 'manifest', 'package', 'clip', 'clock',
    'engine', 'build', 'device', 'checks', 'timing', 'artifacts'], ['audio', 'audioFile', 'contact'], 'runtime evidence');
  if (value.schemaVersion !== 'hephaera-performance-runtime/v1' || !['production', 'fixture'].includes(value.qualification))
    fail('Runtime evidence requires the supported schema and an explicit production or fixture qualification.');
  const selection = selectRuntimeContact(selected, value.contact, sourceAudio, value.audioFile);
  return { ref: input.ref, value, files, selection };
}

function runtimePlaybackCustody(root, selected, value, brief) {
  const sourceAudio = brief.audio?.output;
  if (!SHA.test(value.audioFile?.sha256 || '') || value.audioFile.sha256 !== sourceAudio?.sha256)
    fail('Runtime evidence used different audio bytes from the reviewed take.');
  const voiceState = brief.audio?.kind === 'VOICE' ? brief.audio.state : undefined;
  return voiceHandoff.observePlaybackVoiceCustody(root, sourceAudio, value.audioFile, {
    voiceState, requirePublication: value.qualification === 'production',
    dialogue: { selection: brief.audio, task: selected.task, purpose: brief.purpose }
  });
}

function observedRuntime(root, selected, evidence, candidate, native, state, brief, playbackCustody) {
  const { ref, value, files, selection } = evidence;
  const sourceAudio = brief.audio?.output;
  const engine = state.policy.engine;
  const selectedEngine = { id: engine.effectiveEngine, contractSha256: engine.contractSha256,
    definitionSha256: engine.definitionSha256, registrySha256: engine.registrySha256 };
  if (!equal(value.engine, selectedEngine) || !equal(value.manifest, native.manifest) || !equal(value.package, candidate.ref)
      || value.clip !== candidate.packet.clip || !equal(value.clock, candidate.packet.clock)
      || !equal(value.audio ?? null, candidate.packet.audio ?? null)
      || typeof value.device !== 'string' || !value.device.trim() || value.device.length > 256)
    fail('Runtime evidence must bind the current engine, package, clip, audio interval and exact clock.');
  fields(value.checks, checkNames, [], 'runtime checks');
  if (checkNames.some(name => typeof value.checks[name] !== 'boolean')) fail('Each runtime check needs an observed boolean result.');
  const timing = fields(value.timing, ['maxDriftSamples', 'displayFramesPerSecond', 'observedFrames'], [], 'runtime timing');
  if (!Number.isSafeInteger(timing.maxDriftSamples) || timing.maxDriftSamples < 0
      || !Number.isSafeInteger(timing.observedFrames) || timing.observedFrames < 1
      || !Number.isFinite(timing.displayFramesPerSecond) || timing.displayFramesPerSecond <= 0 || timing.displayFramesPerSecond > 1000)
    fail('Runtime timing requires measured drift, refresh rate and observation count.');
  fields(value.artifacts, artifactNames, [], 'runtime artifacts');
  for (const file of [value.build, ...Object.values(value.artifacts)]) {
    requireNonAudioReference(file, sourceAudio, value.audioFile);
    protectProducerMetadata(root, file, sourceAudio, readOnlyMetadata);
    files.observe(file);
  }
  const artifacts = artifactNames.map(name => retainedTaskFile(root, selected, value.artifacts[name], BINARY_LIMIT));
  const build = retainedTaskFile(root, selected, value.build);
  const evidenceFiles = [ref, build, ...artifacts].map(file => fileStat(projectFile(root, file.path)));
  if (evidenceFiles.some(stat => !stat?.isFile() || stat.ino === 0n || stat.nlink !== 1n)
      || new Set(evidenceFiles.map(stat => String(stat.dev) + ':' + stat.ino)).size !== evidenceFiles.length)
    fail('Runtime evidence requires distinct build, playback and profiling artifacts.');
  const maxDrift = value.clock.rate / timing.displayFramesPerSecond;
  let audioFile, verifyAudio, cloneDistribution;
  if (candidate.packet.audio) {
    const verifyCustody = playbackCustody ?? runtimePlaybackCustody(root, selected, value, brief);
    const dialogue = native.dialogueRead;
    if (!equal(dialogue?.output, sourceAudio) || typeof dialogue?.assertReadAuthority !== 'function')
      fail('Runtime evidence requires current read authority for the exact reviewed dialogue.');
    const voiceState = brief.audio?.kind === 'VOICE' ? brief.audio.state : undefined;
    if (!equal(dialogue.voiceState, voiceState))
      fail('Runtime evidence requires the exact VOICE take state verified with this performance.');
    if (voiceState && value.qualification === 'production') playbackCustody = verifyCustody;
    dialogue.assertReadAuthority();
    files.observe(value.audioFile);
    cloneDistribution = verifyCustody.cloneDistribution;
    verifyAudio = () => {
      dialogue.assertReadAuthority();
      verifyCustody();
    };
    audioFile = persistedIdentity(root, value.audioFile, BINARY_LIMIT, { ...singleLink, assertReadAuthority: verifyAudio });
  } else if (value.audioFile) fail('Silent performance evidence cannot claim another audio file.');
  const verifiedContact = observedContact(selection, native);
  const contact = verifiedContact?.evidence;
  const contactPassed = !contact || contact.measurementPassed && (!contact.timing || contact.timingPassed);
  const speechQualityPassed = brief.speechQuality !== CALIBRATED_CONTACT
    || Boolean(contact?.timing && contact.measurementKinds.some(kind => speechContactKinds.has(kind)));
  function recheck() {
    verifyAudio?.();
    verifiedContact?.recheck();
    files.verify();
  }
  recheck();
  return { ref, value, passed: checkNames.every(name => value.checks[name] || name === 'audioSync' && !candidate.packet.audio)
    && timing.maxDriftSamples <= maxDrift && contactPassed && speechQualityPassed,
    contact, audioFile, verifyAudio, playbackCustody, cloneDistribution, recheck };
}

function observationFingerprint(packageSha256, observation, contact) {
  // Build and profile artifacts establish device observations. Free-text device labels can change without a new run.
  const checks = checkNames.filter(name => name !== 'audioSync' || observation.audio);
  const content = {
    packageSha256, engine: observation.engine, build: observation.build.sha256,
    checks: Object.fromEntries(checks.map(name => [name, observation.checks[name]])), timing: observation.timing,
    artifacts: Object.fromEntries(artifactNames.map(name => [name, observation.artifacts[name].sha256])),
    audio: observation.audioFile?.sha256 ?? null,
    ...(contact && { contact: contact.observationsFingerprint })
  };
  return crypto.createHash('sha256').update(JSON.stringify(runtime.canonical(content))).digest('hex');
}

function priorObservationFingerprint(root, selected, packet) {
  const ref = retainedTaskFile(root, selected, packet.evidence);
  return observationFingerprint(packet.package.sha256, read(root, ref, undefined, singleLink), packet.contact);
}

function rigObservationFingerprint(root, selected, sha256) {
  const rig = readSettledStage(root, selected, 'rig');
  if (rig.inspection?.sha256 !== sha256 || !rig.inspection?.path?.startsWith(selected.staging + '/'))
    fail('The retained rig review differs from its version inspection.');
  const inspection = read(root, stagingFile(root, selected, rig.inspection));
  if (inspection.schemaVersion !== 'bubo-performance-blender-inspection/v1') return sha256;
  if (!SHA.test(inspection.rigFingerprint || '') || !SHA.test(inspection.input?.sha256 || ''))
    fail('The retained rig inspection lacks its source and rig fingerprints.');
  return crypto.createHash('sha256').update(inspection.rigFingerprint + '/' + inspection.input.sha256).digest('hex');
}

async function rigReview(root, selected, native, decisionEvidence) {
  initializedManifest(root, selected);
  const files = observeFiles(root, 'Rig review evidence changed during commitment:');
  if (decisionEvidence) {
    guardTaskFile(root, selected, decisionEvidence);
    files.observe(decisionEvidence);
  }
  files.observe(selected.host + '/rig-result.json');
  const rig = readSettledStage(root, selected, 'rig');
  const inspection = stagingFile(root, selected, rig.inspection);
  const verified = await native.run('prepare-rig', { root, manifest: selected.manifest, forReview: true });
  if (!equal(verified.inspection, inspection) || !equal(verified.rigReceipt, rig.receipt))
    fail('The prepared rig evidence changed before review.');
  function recheck() {
    files.verify();
    verified.revalidateSource?.();
    files.verify();
  }
  recheck();
  files.observe(inspection);
  files.observe(rig.receipt);
  evidenceIdentity(root, rig.receipt);
  const subject = { kind: 'rig', fingerprint: inspection.sha256, subject: 'rig/' + inspection.sha256, inspection,
    observationsFingerprint: rigObservationFingerprint(root, selected, inspection.sha256) };
  recheck();
  return { subject, recheck };
}

function releaseState(root, selected, initialization) {
  const statePath = selected.host + '/state.json';
  if (!initialization.reservation) return read(root, statePath);
  if (initialization.reservation.path !== selected.host + '/init-reservation.json')
    fail('Retained performance initialization refers to another reservation.');
  const binding = read(root, retainedTaskFile(root, selected, initialization.reservation), undefined, singleLink);
  if (binding.hostState?.path !== statePath) fail('Retained performance reservation refers to another host state.');
  const state = read(root, retainedTaskFile(root, selected, binding.hostState), undefined, singleLink);
  return Object.hasOwn(initialization, 'audioOutput') ? { ...state, audioOutput: initialization.audioOutput } : state;
}

function retainedBrief(root, state, checkContactIssuance) {
  const reference = fields(state.brief, ['path', 'sha256'], [], 'retained performance brief identity');
  const brief = read(root, reference, undefined, issuedRead(checkContactIssuance, reference));
  if (Object.hasOwn(state, 'audioOutput') && !equal(state.audioOutput, brief.audio?.output ?? null))
    fail('The reserved dialogue identity differs from the retained performance brief.');
  return brief;
}

function discoveryAudioOutput(root, selected, initialization, discovery) {
  if (Object.hasOwn(initialization, 'audioOutput')) return initialization.audioOutput;
  if (discovery.audioOutput !== undefined) return discovery.audioOutput;
  const state = releaseState(root, selected, initialization);
  if (Object.hasOwn(state, 'audioOutput')) return state.audioOutput;
  return retainedBrief(root, state).audio?.output;
}

async function runtimeSubject(root, selected, nativeAdapter, evidence, { requireProduction = false } = {}) {
  const files = observeFiles(root, 'Retained runtime review evidence changed during commitment:');
  files.observe(selected.host + '/init-result.json');
  const { reference: initialization, value: init } = readSettledInitialization(root, selected);
  const { manifest: initializedManifest } = init;
  if (initializedManifest?.path !== selected.manifest)
    fail('Retained performance initialization refers to another version.');
  files.observe(selected.host + '/state.json');
  const discovery = releaseDiscoveryGuard(root, selected);
  const sourceAudio = discoveryAudioOutput(root, selected, init, discovery);
  const observation = readRuntimeEvidence(root, selected, evidence, sourceAudio, discovery.check);
  if (requireProduction && observation.value.qualification !== 'production')
    fail('Promotion requires current exact production engine evidence.');
  let checkContactIssuance;
  if (observation.selection) {
    if (typeof nativeAdapter.preflightReleaseContact !== 'function') fail('The verified runtime cannot recheck retained contact evidence.');
    checkContactIssuance = nativeAdapter.preflightReleaseContact(root, selected, observation.selection, sourceAudio);
    if (typeof checkContactIssuance !== 'function') fail('Runtime contact requires original issued evidence.');
    checkContactIssuance();
  }
  return withContactReadGuard(root, checkContactIssuance, async () => {
    guardTaskFile(root, selected, observation.ref);
    const state = releaseState(root, selected, init);
    files.observe(state.brief);
    const brief = retainedBrief(root, state, checkContactIssuance);
    if (!equal(brief.audio?.output ?? null, sourceAudio ?? null))
      fail('The discovered dialogue differs from the retained performance brief.');
    // Verify published VOICE playback before the native validator can read the
    // same path as a source WAV authorized for private facial work.
    const playbackCustody = brief.audio?.kind === 'VOICE' && observation.value.qualification === 'production'
      ? runtimePlaybackCustody(root, selected, observation.value, brief) : undefined;
    files.observe(initializedManifest);
    const manifest = retainedTaskFile(root, selected, initializedManifest, undefined, checkContactIssuance);
    requireSettledStage(root, selected, 'bake');
    const native = await nativeAdapter.run('verify-package', { root, manifest: selected.manifest, forPublication: true,
      ...(checkContactIssuance && { checkContactIssuance }), ...(playbackCustody && { checkPlayback: playbackCustody }) });
    if (native.valid !== true) fail('Native verification must pass before runtime review.');
    if (!equal(native.manifest, manifest)) fail('Native verification differs from the exact initialized performance manifest.');
    if (!equal(readSettledInitialization(root, selected).reference, initialization))
      fail('Performance input changed: ' + initialization.path);
    requireSettledStage(root, selected, 'bake');
    files.verify();
    checkContactIssuance?.();
    files.observe(native.verification);
    const verification = stagingFile(root, selected, native.verification);
    const candidate = portable(root, selected, native, checkContactIssuance);
    if (Boolean(brief.audio) !== Boolean(candidate.packet.audio)
        || brief.audio && !equal(brief.authoring?.audio, candidate.packet.audio))
      fail('The exported audio binding differs from the exact approved dialogue interval.');
    const observed = observedRuntime(root, selected, observation, candidate, native, state, brief, playbackCustody);
    const approvals = observation.value.qualification === 'production' && (native.reviewInputs || state.schemaVersion === 'hephaera-performance-host/v1')
      ? approvedCandidates(root, selected, native, files) : undefined;
    const packet = { schemaVersion: 'hephaera-performance-runtime-review/v1', manifest, package: candidate.ref,
      ...(approvals && { approvals }),
      verification, evidence: observed.ref, qualification: observed.value.qualification, observedChecksPassed: observed.passed,
      ...(brief.speechQuality && { speechQuality: brief.speechQuality }), ...(observed.contact && { contact: observed.contact }) };
    function recheck() {
      return withContactReadGuard(root, checkContactIssuance, () => {
        checkContactIssuance?.();
        native.revalidateSource?.();
        observed.recheck();
        files.verify();
        candidate.recheck();
      });
    }
    return { native, candidate, observed, packet, state, initialization, recheck, checkContactIssuance };
  });
}

function packetReference(selected, packet, folder) {
  const sha256 = crypto.createHash('sha256').update(JSON.stringify(packet, null, 2) + '\n').digest('hex');
  return { path:selected.host + '/' + folder + '/' + sha256 + '.json', sha256 };
}

function putPacket(root, selected, packet, recheck, folder = 'runtime-review') {
  const { path:name, sha256 } = packetReference(selected, packet, folder);
  if (folder === 'candidate-review') guardTaskFile(root, selected, { path:name, sha256 });
  recheck();
  if (!fs.existsSync(projectFile(root, name))) return write(root, name, packet, () => recheck);
  const retained = retainedTaskFile(root, selected, { path: name, sha256 });
  recheck();
  return retained;
}

// Version-specific packets seal all exact identities. Revision checks separately
// compare the underlying take or motion, so a new manifest alone cannot clear findings.
function candidateFingerprint(packet) {
  const content = packet.kind === 'inputs' ? packet.inputs.material
    : { curves:packet.composition.curves.sha256, package:packet.package.sha256 };
  return crypto.createHash('sha256').update(JSON.stringify(runtime.canonical(content),
    (_key, value) => value?.path && SHA.test(value.sha256 ?? '') ? value.sha256 : value)).digest('hex');
}

function candidatePacket(root, selected, kind, digest) {
  const ref = { path:selected.host + '/candidate-review/' + digest + '.json', sha256:digest };
  const { value } = readReviewInput(root, selected, ref);
  if (value.schemaVersion !== 'hephaera-performance-candidate-review/v1' || value.kind !== kind
      || value.manifest?.path !== selected.manifest) fail('The reviewed candidate belongs to another version or stage.');
  return value;
}

function candidateSubject(root, selected, native, kind, files) {
  if (!native.reviewInputs?.material || native.manifest?.path !== selected.manifest || native.valid !== true)
    fail('Candidate review requires the exact validated performance inputs.');
  const packet = { schemaVersion:'hephaera-performance-candidate-review/v1', kind, manifest:native.manifest,
    inputs:native.reviewInputs };
  if (kind === 'performance') {
    if (!native.composition?.curves || !native.bakedRig?.review || !native.bakeReceipt || !native.package
        || !native.blend || !native.verification) fail('Performance review requires the verified composition and baked package.');
    Object.assign(packet, { inputsDecision:approvedCandidate(root, selected, native, 'inputs', files).ref,
      composition:native.composition, bakedRig:native.bakedRig, bakeReceipt:native.bakeReceipt,
      blend:native.blend, package:native.package, verification:native.verification });
  }
  return packet;
}

function approvedCandidate(root, selected, native, kind, files) {
  const packet = candidateSubject(root, selected, native, kind, files);
  const ref = packetReference(selected, packet, 'candidate-review');
  const folder = selected.host + '/decisions/' + kind;
  for (const name of [folder, folder + '-bindings', ref]) files.observe(name);
  const history = decisions(root, selected, kind, undefined, undefined, files.observe);
  const current = history.at(-1);
  if (history.some(item => item.pending) || current?.value.verdict !== 'pass'
      || current.value.subject !== kind + '/' + ref.sha256)
    fail('A current independent ' + kind + ' review must pass for this exact candidate.');
  requireRevisedContent(root, selected, current.subject, history, undefined, files.observe);
  files.verify();
  return { ref:current.ref, packet };
}

function approvedCandidates(root, selected, native, files) {
  const { ref, packet } = approvedCandidate(root, selected, native, 'performance', files);
  return { performance:ref, inputs:packet.inputsDecision };
}

async function reviewCandidate(root, selected, kind, adapter, decisionEvidence) {
  const files = observeFiles(root, 'Candidate review evidence changed during commitment:');
  if (decisionEvidence) {
    guardTaskFile(root, selected, decisionEvidence);
    files.observe(decisionEvidence);
  }
  const manifest = initializedManifest(root, selected, undefined, files.observe);
  const verified = kind === 'inputs'
    ? await adapter.run('validate', { root, manifest:selected.manifest, forInputReview:true })
    : await adapter.run('verify-package', { root, manifest:selected.manifest, forPublication:true });
  if (!equal(verified.manifest, manifest) || typeof verified.revalidateSource !== 'function')
    fail('Candidate review requires verification of the exact initialized version.');
  const packet = candidateSubject(root, selected, verified, kind, files);
  function recheck() {
    verified.revalidateSource();
    files.verify();
  }
  const ref = putPacket(root, selected, packet, recheck, 'candidate-review');
  files.observe(ref);
  return { subject:{ kind, fingerprint:ref.sha256, subject:kind + '/' + ref.sha256,
    reviewedCandidatePath:ref.path, observationsFingerprint:candidateFingerprint(packet), candidate:packet },
    recheck, observe:files.observe };
}

function runtimeReviewPacket(root, selected, reviewedRuntimePath, discoveryCheck) {
  const prefix = selected.host + '/runtime-review/';
  const name = typeof reviewedRuntimePath === 'string' && reviewedRuntimePath.startsWith(prefix)
    ? reviewedRuntimePath.slice(prefix.length) : '';
  if (!/^[a-f0-9]{64}\.json$/.test(name)) fail('The reviewed runtime packet must use its canonical digest-named path.');
  const ref = { path: reviewedRuntimePath, sha256: name.slice(0, -5) };
  const packet = discoveryCheck ? readReviewInput(root, selected, ref, discoveryCheck).value
    : read(root, retainedTaskFile(root, selected, ref), undefined, singleLink);
  if (packet.schemaVersion !== 'hephaera-performance-runtime-review/v1' || packet.manifest?.path !== selected.manifest)
    fail('The reviewed runtime packet is stale or belongs to another version.');
  return { ref, packet };
}

function decision(root, selected, options, subject, discoveryCheck) {
  const input = readReviewInput(root, selected, options.evidence, discoveryCheck);
  const value = fields(input.value, ['kind', 'human', 'decision', 'reviewer', 'fingerprint', 'reason', 'modelReview'],
    ['reviewedRuntimePath'], 'review decision');
  if (!reviewKinds.includes(value.kind) || value.kind !== subject.kind || value.reviewer !== options.reviewer
      || value.human !== false || value.fingerprint !== subject.fingerprint || typeof value.reason !== 'string'
      || value.reason.trim().length < 8 || !['approved', 'rejected'].includes(value.decision)
      || value.reviewedRuntimePath !== subject.reviewedRuntimePath) fail('The decision must bind the current independent model review subject.');
  modelReview.validateReview(value.modelReview, subject.subject);
  if (value.modelReview.reviewer.id !== value.reviewer || (value.decision === 'approved') !== (value.modelReview.verdict === 'pass'))
    fail('The decision differs from its independent model invocation or verdict.');
  return { evidence: input.ref, value };
}

const decisionName = /^[0-9]{6}\.json$/;
const decisionPendingName = new RegExp('^([0-9]{6}\\.json)\\.(' + uuid + ')\\.pending$');
const abandonedDecisionBinding = new RegExp('^[a-f0-9]{64}\\.abandoned\\.' + uuid + '$');
const preparedDecisionBinding = new RegExp('^[a-f0-9]{64}\\.allocation\\.' + uuid + '$');
const decisionWitnessName = new RegExp('^pending\\.(' + uuid + ')\\.([0-9]{1,24})\\.([0-9]{1,24})\\.(-?[0-9]{1,24})$');

function activeDecisionBinding(root, folder, name, directory, digest) {
  const relative = directory + '/' + digest;
  const file = projectFile(root, relative);
  const changed = () => fail('Retained performance decision bindings changed.');
  let snapshot = fileStat(file);
  if (!snapshot?.isDirectory()) changed();
  const entries = fs.readdirSync(file, { withFileTypes: true });
  if (entries.length > 2 || entries.some(entry => !entry.isDirectory()
      || entry.name !== 'committed' && entry.name !== 'aborted' && !decisionWitnessName.test(entry.name))) changed();
  const markers = new Set(entries.map(entry => entry.name));
  const witnesses = entries.filter(entry => decisionWitnessName.test(entry.name));
  if (witnesses.length > 1 || markers.has('committed') && markers.has('aborted')) changed();
  const witness = witnesses.length ? decisionWitnessName.exec(witnesses[0].name) : undefined;
  const pendingWitness = witness && { path: folder + '/' + name + '.' + witness[1] + '.pending',
    owner: { dev: witness[2], ino: witness[3], birthtimeNs: witness[4] } };

  function recheck() {
    if (!sameChangeState(fileStat(projectFile(root, relative)), snapshot)) changed();
  }
  function mark(marker) {
    recheck();
    if (markers.has(marker)) return;
    fs.mkdirSync(projectFile(root, relative + '/' + marker), { mode: 0o700 });
    const updated = fileStat(file);
    markers.add(marker);
    if (!sameEntry(updated, snapshot) || !equal(fs.readdirSync(file).sort(), [...markers].sort())) changed();
    snapshot = updated;
  }
  function assertUncommitted() {
    recheck();
    if (!markers.has('committed')) {
      if (markers.has('aborted')) return;
      if (pendingWitness) {
        // The pending name is only a recovery witness. Its bytes are never read here.
        const pending = fileStat(projectFile(root, pendingWitness.path));
        if (pending?.isFile() && pending.nlink === 1n && owns(pending, pendingWitness.owner)) return;
      }
    }
    fail('Performance review history is missing a committed or unwitnessed decision: ' + name);
  }
  return { sha256: digest, recheck, assertUncommitted, commit: () => mark('committed'), abort: () => mark('aborted'),
    readablePending(entry) {
      recheck();
      if (markers.has('aborted')) changed();
      if (markers.has('committed') && entry.nlink === 1n) return undefined;
      if (!markers.size && entry.nlink === 1n) return { legacy: true };
      if (!pendingWitness || markers.has('committed') || !owns(entry, pendingWitness.owner))
        fail('An interrupted performance review record needs its original uncommitted pending witness: ' + name);
      return { path: pendingWitness.path };
    }
  };
}

function decisionBinding(root, folder, name, expected, staged) {
  const directory = folder + '-bindings/' + name.slice(0, -5);
  const file = projectFile(root, directory);
  const entries = fs.existsSync(file) ? fs.readdirSync(file, { withFileTypes: true }) : [];
  const digestName = value => value.length === 64 && SHA.test(value);
  if (entries.length > 512 || entries.some(entry => !entry.isDirectory()
      || !digestName(entry.name) && !abandonedDecisionBinding.test(entry.name) && !preparedDecisionBinding.test(entry.name)))
    fail('Retained performance decision bindings changed.');
  const active = entries.filter(entry => digestName(entry.name));
  if (active.length > 1) fail('A performance review record has conflicting decision bindings.');
  const digest = active[0]?.name;
  const binding = digest ? activeDecisionBinding(root, folder, name, directory, digest) : null;
  if (expected === undefined) return binding;
  if (fileStat(projectFile(root, folder + '/' + name))) fail('The existing decision cannot acquire a new content binding.');
  const match = decisionPendingName.exec(staged.pending.slice(folder.length + 1));
  const { device, inode, birthtimeNs } = staged.physical;
  const marker = 'pending.' + match?.[2] + '.' + device + '.' + inode + '.' + birthtimeNs;
  const changed = () => fail('Retained performance decision bindings changed.');
  if (staged.sha256 !== expected || !staged.pending.startsWith(folder + '/') || match?.[1] !== name
      || !decisionWitnessName.test(marker)) changed();
  if (binding) {
    binding.assertUncommitted();
    const relative = directory + '/' + digest;
    fs.renameSync(projectFile(root, relative), projectFile(root, relative + '.abandoned.' + crypto.randomUUID()));
  }
  fs.mkdirSync(file, { recursive: true, mode: 0o700 });
  // Only a directory containing its original pending-owner witness becomes
  // active. A stopped preparer can leave a private directory without blocking a retry.
  const prepared = projectFile(root, directory + '/' + expected + '.allocation.' + crypto.randomUUID());
  const activeFile = projectFile(root, directory + '/' + expected);
  fs.mkdirSync(prepared, { mode: 0o700 });
  const owner = fileStat(prepared);
  fs.mkdirSync(path.join(prepared, marker), { mode: 0o700 });
  if (!sameEntry(fileStat(prepared), owner) || !equal(fs.readdirSync(prepared), [marker]) || fileStat(activeFile)) changed();
  fs.renameSync(prepared, activeFile);
  if (!sameEntry(fileStat(activeFile), owner) || !equal(fs.readdirSync(activeFile), [marker])) changed();
  return activeDecisionBinding(root, folder, name, directory, expected);
}

function retireDecisions(recovery, recheck) {
  for (const record of recovery.values()) record.recheck();
  for (const record of recovery.values()) record.retire(recheck);
}

function decisions(root, selected, kind, recovery, discoveryCheck, observe) {
  const folder = selected.host + '/decisions/' + kind;
  const directory = projectFile(root, folder);
  const entries = fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
  const names = entries.filter(name => decisionName.test(name));
  if (names.length > 512 || entries.length > 1536) fail('This version exceeded its retained review bound.');
  const bindings = projectFile(root, folder + '-bindings');
  const allocated = fileStat(bindings) ? fs.readdirSync(bindings, { withFileTypes: true }) : [];
  if (allocated.length > 512) fail('This version exceeded its retained review bound.');
  for (const slot of allocated) {
    if (!slot.isDirectory() || !/^[0-9]{6}$/.test(slot.name) || Number(slot.name) < 1
        || Number(slot.name) > Math.min(names.length + 1, 512)) fail('Performance review history has a gap or unknown decision binding.');
    const name = slot.name + '.json';
    if (!names.includes(name)) {
      const directory = folder + '-bindings/' + slot.name;
      if (!recovery) observe?.(directory);
      const binding = decisionBinding(root, folder, name);
      if (binding && !recovery) observe?.(directory + '/' + binding.sha256);
      binding?.assertUncommitted();
    }
  }
  const pending = new Map();
  for (const name of entries) {
    if (decisionName.test(name)) continue;
    const canonical = decisionPendingName.exec(name)?.[1];
    if (!canonical) fail('Performance review history has a gap or unknown entry.');
    if (!pending.has(canonical)) pending.set(canonical, []);
    pending.get(canonical).push(name);
  }
  let previous = null;
  return names.map((item, index) => {
    if (item !== String(index + 1).padStart(6, '0') + '.json') fail('Performance review history has a gap or unknown entry.');
    // Retiring an interrupted writer removes its hard link under the writer's
    // own identity checks. All other decision files must remain unchanged.
    if (!recovery || !pending.has(item)) observe?.(folder + '/' + item);
    observe?.(folder + '-bindings/' + item.slice(0, -5));
    const binding = decisionBinding(root, folder, item);
    if (binding) observe?.(folder + '-bindings/' + item.slice(0, -5) + '/' + binding.sha256);
    const recordPath = folder + '/' + item;
    const recordDiscovery = discoveryCheck && (reference => {
      const name = typeof reference === 'string' ? reference : reference?.path;
      if (typeof name === 'string' && runtime.samePath(name, recordPath)) return discoveryCheck(reference);
    });
    const record = withContactReadGuard(root, recordDiscovery, () =>
      readReleaseRecord(root, folder, item, pending, 'review record', undefined, binding));
    const { ref } = record;
    const value = fields(record.value, ['previous', 'evidence', 'subject', 'reviewer', 'verdict'], [], 'retained performance review');
    const digest = typeof value.subject === 'string' ? value.subject.slice(kind.length + 1) : '';
    if (!equal(value.previous, previous) || value.subject !== kind + '/' + digest || !SHA.test(digest || '')
        || !['pass', 'revise'].includes(value.verdict)) fail('Performance review history changed.');
    const reviewedRuntimePath = kind === 'final-model' ? selected.host + '/runtime-review/' + digest + '.json' : undefined;
    const packet = reviewedRuntimePath ? runtimeReviewPacket(root, selected, reviewedRuntimePath, discoveryCheck).packet : undefined;
    const subject = { kind, subject: value.subject, fingerprint: packet?.package?.sha256 ?? digest, reviewedRuntimePath, contact: packet?.contact };
    if (candidateKinds.includes(kind)) {
      observe?.(selected.host + '/candidate-review/' + digest + '.json');
      subject.observationsFingerprint = candidateFingerprint(candidatePacket(root, selected, kind, digest));
    }
    fields(value.evidence, ['path', 'sha256'], [], 'retained performance evidence identity');
    if (observe) observe(taskEvidencePath(selected, value.evidence));
    const { value: recorded } = decision(root, selected, { reviewer: value.reviewer, evidence: value.evidence }, subject, discoveryCheck);
    verifyRetainedDecision({ value }, subject, recorded);
    // An older digest-only rejection still constrains revisions. Only a fresh
    // verification of a digest-only latest pass can authorize its use.
    const pendingCommit = Boolean(record.retire) && (!record.legacy || index === names.length - 1 && value.verdict === 'pass');
    if (pendingCommit) {
      record.recheck();
      recovery?.set(ref.path, record);
    }
    previous = ref;
    return { ref, value, subject, packet, pending: pendingCommit };
  });
}

function initializedManifest(root, selected, checkContactIssuance, observe) {
  observe?.(selected.host + '/init-result.json');
  observe?.(selected.manifest);
  const { value: { manifest } } = readSettledInitialization(root, selected);
  if (manifest?.path !== selected.manifest) fail('Retained performance initialization refers to another version.');
  return retainedTaskFile(root, selected, manifest, undefined, checkContactIssuance);
}

function* reviewAncestors(root, selected, checkContactIssuance, observe) {
  let child = initializedManifest(root, selected, checkContactIssuance, observe);
  const visited = new Set([child.path]);
  while (true) {
    const parent = read(root, child, undefined, issuedRead(checkContactIssuance, child)).parentManifest;
    if (!parent) return;
    const scope = locationFromManifest(parent.path);
    if (scope.task !== selected.task || scope.asset !== selected.asset || visited.has(scope.manifest))
      fail('Performance review ancestry changed or escaped the original task and asset.');
    if (visited.size >= 512) fail('This performance version exceeded its retained ancestry bound.');
    child = initializedManifest(root, scope, undefined, observe);
    if (!equal(child, parent)) fail('Retained performance parent manifest identity changed.');
    visited.add(child.path);
    yield scope;
  }
}

function requireContactRevision(previous, current) {
  const contact = previous.contact;
  if (!contact || previous.fingerprint !== current.fingerprint) return;
  const revised = current.contact;
  const keepsCoverage = (prior, next) => prior.every(item => next?.includes(item));
  if (!revised || contact.timing && !revised.timing
      || !keepsCoverage(contact.measurementCoverage, revised.measurementCoverage)
      || contact.timing && !keepsCoverage(contact.timingCoverage, revised.timingCoverage))
    fail('A revision of the same portable candidate must retain its selected contact evidence and measurement coverage.');
}

function requireRevisedContent(root, selected, subject, history, checkContactIssuance, observe) {
  function requireChange(scope, entries) {
    for (const item of entries) {
      if (item.value.verdict !== 'revise') continue;
      if (item.value.subject === subject.subject) fail('An independent revision verdict requires review of a changed exact subject.');
      requireContactRevision(item.subject, subject);
      const prior = item.subject.observationsFingerprint ?? (item.packet ? priorObservationFingerprint(root, scope, item.packet)
        : rigObservationFingerprint(root, scope, item.subject.fingerprint));
      if (prior === subject.observationsFingerprint)
        fail('An independent revision verdict requires changed candidate bytes or runtime observations.');
    }
  }
  function checkVersion(scope, sibling) {
    const folder = scope.host + '/decisions/' + subject.kind;
    // Absence matters too. An unreviewed sibling must not acquire a conflicting
    // verdict between the history scan and the link publishing this approval.
    observe?.(folder);
    observe?.(folder + '-bindings');
    if (sibling) {
      if (!fs.existsSync(projectFile(root, folder)) && !fs.existsSync(projectFile(root, folder + '-bindings'))) return;
      initializedManifest(root, scope, undefined, observe);
    }
    requireChange(scope, decisions(root, scope, subject.kind, undefined, undefined, observe));
  }
  requireChange(selected, history);
  const checked = new Set([selected.version]);
  const versions = path.posix.dirname(selected.host);
  observe?.(versions);
  for (const scope of reviewAncestors(root, selected, checkContactIssuance, observe)) {
    checkVersion(scope, false);
    checked.add(scope.version);
  }
  const siblings = fs.readdirSync(projectFile(root, versions), { withFileTypes: true });
  for (const entry of siblings) {
    if (!entry.isDirectory() || checked.has(entry.name)) continue;
    const scope = locationFromManifest(path.posix.dirname(selected.output) + '/' + entry.name + '/manifest.json');
    checkVersion(scope, true);
  }
}

const releaseLockName = /^[0-9]{8}(?:\.done)?\.json$/;
const releaseLockPendingName = new RegExp('^([0-9]{8}(?:\\.done)?\\.json)\\.' + uuid + '\\.pending$');
const releaseLockSlot = index => String(index).padStart(8, '0');

function readReleaseRecord(root, folder, name, pending, label, expected, binding) {
  const record = folder + '/' + name;
  const file = projectFile(root, record);
  const entry = fileStat(file);
  const changed = () => fail('Performance ' + label + ' changed: ' + name);
  if (!entry?.isFile() || entry.nlink !== 1n && entry.nlink !== 2n) changed();
  const witnessed = binding?.readablePending(entry);
  if (entry.nlink === 1n) {
    const guard = () => {
      binding?.recheck();
      if (!sameChangeState(fileStat(file), entry) || witnessed?.path && fileStat(projectFile(root, witnessed.path))) changed();
    };
    const options = { assertReadAuthority: guard };
    const ref = evidenceIdentity(root, binding ? { path: record, sha256: binding.sha256 } : record, undefined, true, options);
    const value = read(root, ref, undefined, options);
    guard();
    return witnessed ? { ref, value, legacy: witnessed.legacy, recheck: guard, retire(revalidate) {
      guard();
      revalidate();
      guard();
      binding.commit();
    } } : { ref, value };
  }
  if (binding === null) fail('An interrupted performance review record needs its original expected content binding.');
  const aliases = binding ? [witnessed.path] : (pending.get(name) ?? []).map(candidate => folder + '/' + candidate)
    .filter(candidate => sameChangeState(fileStat(path.join(root, candidate)), entry));
  if (aliases.length !== 1) changed();
  const alias = aliases[0], aliasFile = projectFile(root, alias);
  const current = () => {
    binding?.recheck();
    return sameChangeState(fileStat(file), entry) && sameChangeState(fileStat(aliasFile), entry);
  };
  const guard = digest => {
    binding?.recheck();
    voiceHandoff.assertNoProtectedVoiceIdentity(root, digest ? { path: record, sha256: digest } : record);
    voiceHandoff.assertNoProtectedVoiceIdentity(root, digest ? { path: alias, sha256: digest } : alias);
  };
  const serialized = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const expectedDigest = binding?.sha256 ?? (expected ? digest(serialized(expected)) : undefined);
  guard(expectedDigest);
  if (!current() || entry.size < 1n || entry.size > BigInt(JSON_LIMIT)) changed();
  const bytes = runtime.regularFile(file, (fd, size) => {
    const currentDescriptor = () => sameChangeState(fs.fstatSync(fd, { bigint: true }), entry) && current();
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      if (!currentDescriptor()) changed();
      const count = fs.readSync(fd, bytes, offset, size - offset, null);
      if (!count) changed();
      offset += count;
    }
    if (!currentDescriptor()) changed();
    return bytes;
  }, { maximumBytes: JSON_LIMIT });
  const sha256 = digest(bytes);
  if (expectedDigest && sha256 !== expectedDigest) changed();
  guard(sha256);
  const value = JSON.parse(bytes.toString('utf8'));
  if (!bytes.equals(serialized(expected ?? value)) || !current()) changed();
  return { ref: { path: record, sha256 }, value, recheck() {
    guard(sha256);
    if (!current()) changed();
  }, retire(revalidate) {
    guard(sha256);
    if (current()) fs.unlinkSync(aliasFile);
    else if (binding) changed();
    const committed = fileStat(file);
    if (!sameEntry(committed, entry) || committed.nlink !== 1n || committed.size !== entry.size
        || committed.mtimeNs !== entry.mtimeNs || committed.mode !== entry.mode) changed();
    if (binding) {
      const verifySettled = () => {
        guard(sha256);
        if (!sameChangeState(fileStat(file), committed) || fileStat(aliasFile)) changed();
      };
      revalidate();
      verifySettled();
      evidenceIdentity(root, { path: record, sha256 }, undefined, true, { assertReadAuthority: verifySettled });
      revalidate();
      verifySettled();
      binding.commit();
    }
  } };
}

function releaseLockOwner(value, folder, index) {
  const owner = fields(value, ['schemaVersion', 'host', 'pid', 'token', 'previous'], [], 'performance release owner');
  if (owner.schemaVersion !== 'hephaera-performance-release-lock/v1' || typeof owner.host !== 'string' || !owner.host
      || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 2147483647 || typeof owner.token !== 'string' || !owner.token)
    fail('The previous performance release owner cannot be verified locally.');
  if (index === 1) {
    if (owner.previous !== null) fail('The first performance release lock has a predecessor.');
  } else {
    const previous = fields(owner.previous, ['path', 'sha256'], [], 'performance release lock predecessor');
    if (previous.path !== folder + '/' + releaseLockSlot(index - 1) + '.json' || !SHA.test(previous.sha256))
      fail('Performance release lock predecessor changed.');
  }
  return owner;
}

async function claimReleaseLock(root, folder, work) {
  const directory = projectFile(root, folder);
  const entries = fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
  const claimNames = entries.filter(name => /^[0-9]{8}\.json$/.test(name));
  if (claimNames.length >= 16384 || entries.length > 49152)
    fail('Unexpected or excessive performance release lock history.');
  if (claimNames.some((name, index) => name !== releaseLockSlot(index + 1) + '.json'))
    fail('Performance release lock history has a gap.');
  const claimed = new Set(claimNames);
  const pending = new Map();
  for (const name of entries) {
    if (releaseLockName.test(name)) {
      if (name.endsWith('.done.json') && !claimed.has(name.replace(/\.done\.json$/, '.json')))
        fail('A performance release lock completion has no claim.');
      continue;
    }
    const key = releaseLockPendingName.exec(name)?.[1];
    if (!key) fail('Unexpected or excessive performance release lock history.');
    // A temporary file without a known canonical link cannot assert or release ownership.
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key).push(name);
  }
  let prior = null;
  if (claimNames.length) {
    const head = releaseLockSlot(claimNames.length);
    const claim = readReleaseRecord(root, folder, head + '.json', pending, 'release lock record');
    prior = claim.ref;
    const owner = releaseLockOwner(claim.value, folder, claimNames.length);
    const done = head + '.done.json';
    const expected = { owner: prior };
    const completion = fileStat(projectFile(root, folder + '/' + done))
      ? readReleaseRecord(root, folder, done, pending, 'release lock record', expected) : null;
    if (completion && !equal(completion.value, expected)) fail('Performance release lock completion changed.');
    if (!completion || claim.retire || completion.retire) {
      if (owner.host !== os.hostname()) {
        if (!completion) fail('The previous performance release owner cannot be verified locally.');
      } else {
        let exited = false;
        try { process.kill(owner.pid, 0); }
        catch (error) {
          if (error.code !== 'ESRCH') throw error;
          exited = true;
        }
        if (!completion && !exited) fail('Another performance release operation is active.');
        if (exited) {
          claim.retire?.();
          completion?.retire?.();
        }
      }
    }
  }
  const head = folder + '/' + releaseLockSlot(claimNames.length + 1);
  const owner = writeReleaseClaim(root, head + '.json', prior);
  try { return await work(); }
  finally { finishReleaseClaim(root, owner); }
}

function withReleaseLock(root, selected, work) {
  const assetLock = selected.taskRoot + '/performance-release-locks/' + selected.asset;
  return maintenance.run(root, () => claimReleaseLock(root, assetLock,
    () => claimReleaseLock(root, selected.host + '/release-lock', work)));
}

async function runtimeReview(root, selected, evidence, native) {
  const { candidate, observed, packet, recheck, checkContactIssuance } = await runtimeSubject(root, selected, native, evidence);
  const reviewed = withContactReadGuard(root, checkContactIssuance, () => putPacket(root, selected, packet, recheck));
  const subject = { kind: 'final-model', fingerprint: candidate.ref.sha256, subject: 'final-model/' + reviewed.sha256,
    reviewedRuntimePath: reviewed.path, observationsFingerprint: observationFingerprint(candidate.ref.sha256, observed.value, packet.contact),
    evidence: packet.evidence, qualification: packet.qualification, observedChecksPassed: packet.observedChecksPassed,
    ...(packet.speechQuality && { speechQuality: packet.speechQuality }), ...(packet.contact && { contact: packet.contact }) };
  return { subject, recheck, checkContactIssuance };
}

async function review(root, selected, options, native) {
  if (candidateKinds.includes(options.kind)) return (await reviewCandidate(root, selected, options.kind, native)).subject;
  if (!options['runtime-evidence']) return (await rigReview(root, selected, native)).subject;
  return (await runtimeReview(root, selected, options['runtime-evidence'], native)).subject;
}

async function record(root, selected, options, native) {
  if (!reviewKinds.includes(options.kind)) fail('Record the inputs, rig, performance or final-model review kind.');
  let subject, recheck, checkContactIssuance, observe;
  if (options.kind === 'rig') ({ subject, recheck } = await rigReview(root, selected, native, options.evidence));
  else if (candidateKinds.includes(options.kind))
    ({ subject, recheck, observe } = await reviewCandidate(root, selected, options.kind, native, options.evidence));
  else {
    requireSettledStage(root, selected, 'bake');
    const files = observeFiles(root, 'Final performance decision evidence changed during commitment:');
    const discovery = releaseDiscoveryGuard(root, selected);
    const initialization = readSettledInitialization(root, selected).value;
    const sourceAudio = discoveryAudioOutput(root, selected, initialization, discovery);
    requireNonAudioReference(options.evidence, sourceAudio);
    files.observe(options.evidence);
    const supplied = readReviewInput(root, selected, options.evidence, discovery.check).value;
    const { ref: packetRef, packet } = runtimeReviewPacket(root, selected, supplied.reviewedRuntimePath, discovery.check);
    files.observe(packetRef);
    const verified = await runtimeReview(root, selected, packet.evidence, native);
    subject = verified.subject;
    checkContactIssuance = verified.checkContactIssuance;
    if (subject.reviewedRuntimePath !== packetRef.path) fail('The reviewed runtime packet is stale or belongs to another version.');
    recheck = () => {
      verified.recheck();
      files.verify();
    };
  }
  return withContactReadGuard(root, checkContactIssuance, () => {
    const { evidence, value } = decision(root, selected, options, subject);
    if (options.kind === 'final-model' && value.decision === 'approved' && !subject.observedChecksPassed)
      fail('A final pass requires successful runtime checks and any declared speech quality evidence.');
    const recovery = new Map();
    const history = decisions(root, selected, options.kind, recovery, undefined, observe);
    if (value.decision === 'approved') requireRevisedContent(root, selected, subject, history, checkContactIssuance, observe);
    const retained = history.find(item => equal(item.value.evidence, evidence));
    if (recovery.size && (recovery.size !== 1 || !retained || !recovery.has(retained.ref.path)
        || !equal(history.at(-1)?.ref, retained.ref))) fail('Retry the exact interrupted performance decision before recording another review.');
    if (retained) {
      verifyRetainedDecision(retained, subject, value);
      recheck?.();
      retireDecisions(recovery, () => {
        const current = decision(root, selected, options, subject);
        if (!equal(current.evidence, evidence)) fail('The interrupted performance decision evidence changed.');
        verifyRetainedDecision(retained, subject, current.value);
        const reread = decisions(root, selected, options.kind, undefined, undefined, observe);
        if (!equal(reread.map(item => item.ref), history.map(item => item.ref))) fail('Performance review history changed.');
        if (value.decision === 'approved') requireRevisedContent(root, selected, subject, reread, checkContactIssuance, observe);
        recheck?.();
      });
      return { decision: retained.ref, subject: subject.subject, verdict: value.modelReview.verdict };
    }
    if (history.length >= 512) fail('This version reached its retained review bound.');
    if (history.some(item => item.value.subject === subject.subject && item.value.verdict === 'revise'))
      fail('An independent revision verdict requires review of a changed exact subject.');
    if (history.some(item => item.value.reviewer === value.reviewer)) fail('Each review update requires a new independent invocation.');
    const name = String(history.length + 1).padStart(6, '0') + '.json';
    const folder = selected.host + '/decisions/' + options.kind;
    const retainedValue = { previous: history.at(-1)?.ref ?? null, evidence, subject: subject.subject,
      reviewer: value.reviewer, verdict: value.modelReview.verdict };
    const expected = crypto.createHash('sha256').update(JSON.stringify(retainedValue, null, 2) + '\n').digest('hex');
    let binding, ref;
    try {
      ref = write(root, folder + '/' + name, retainedValue, staged => {
        recheck?.();
        binding = decisionBinding(root, folder, name, expected, staged);
        return () => {
          binding.recheck();
          recheck?.();
        };
      });
    } catch (error) {
      if (binding && !fileStat(projectFile(root, folder + '/' + name))) binding.abort();
      throw error;
    }
    binding.commit();
    return { decision: ref, subject: subject.subject, verdict: value.modelReview.verdict };
  });
}

function verifyRetainedDecision(retained, subject, value) {
  if (retained.value.subject !== subject.subject || retained.value.reviewer !== value.reviewer
      || retained.value.verdict !== value.modelReview.verdict)
    fail('The retained performance review disagrees with its current independent decision.');
}

function promotionGrant(root, selected, authorization, destination, current, last) {
  return withContactReadGuard(root, current.checkContactIssuance, () => {
    const { native, candidate, observed } = current;
    const sourceAudio = native.dialogueRead?.output;
    requireNonAudioReference(authorization, sourceAudio, observed.audioFile);
    const checkGrant = rememberEvidence(root, [typeof authorization === 'string' ? { path: authorization } : authorization]);
    const ref = taskFile(root, selected, authorization);
    const grant = fields(read(root, ref, undefined, singleLink), ['schemaVersion', 'task', 'manifest', 'package', 'decision', 'destination',
      'authorized', 'expiresAt', 'evidence'], ['audioDistribution'], 'promotion authorization');
    if (grant.schemaVersion !== 'hephaera-performance-promotion-authorization/v1' || grant.task !== selected.task
        || grant.destination !== destination || grant.authorized !== true || !equal(grant.manifest, native.manifest)
        || !equal(grant.package, candidate.ref) || !equal(grant.decision, last.ref)
        || !currentExpiry(grant.expiresAt) || grant.evidence?.path === ref.path) fail('Promotion authorization is stale or differs from the exact candidate and destination.');
    const checkLinked = rememberEvidence(root, [grant.evidence, grant.audioDistribution?.publishedFile, grant.audioDistribution?.rights]);
    requireNonAudioReference(grant.evidence, sourceAudio, observed.audioFile);
    protectProducerMetadata(root, grant.evidence, sourceAudio, readOnlyMetadata);
    retainedTaskFile(root, selected, grant.evidence);
    if (candidate.packet.audio) {
      const audio = fields(grant.audioDistribution, ['assetId', 'publishedFile', 'rights'], [], 'audio distribution authorization');
      if (audio.assetId !== candidate.packet.audio.assetId || !audio.publishedFile?.path?.startsWith('assets/')
          || !equal(audio.publishedFile, observed.audioFile))
        fail('Dialogue requires a separately authorized published audio asset.');
      if (observed.cloneDistribution && !equal(audio.rights, observed.cloneDistribution))
        fail('Promotion must retain the exact downstream clone distribution authorization.');
      requireNonAudioReference(audio.rights, sourceAudio, observed.audioFile);
      protectProducerMetadata(root, audio.rights, sourceAudio, readOnlyMetadata);
      retainedTaskFile(root, selected, audio.rights);
      persistedIdentity(root, audio.publishedFile, BINARY_LIMIT, { ...singleLink, assertReadAuthority: recheck });
    } else if (grant.audioDistribution) fail('Silent performance cannot publish unrelated dialogue.');
    function recheck() {
      checkGrant();
      checkLinked();
      if (!currentExpiry(grant.expiresAt)) fail('Promotion authorization is stale after verifying the publication inputs.');
      observed.verifyAudio?.();
    }
    recheck();
    return { ref, recheck };
  });
}

function fileStat(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function sameEntry(actual, expected) {
  return actual && expected && actual.ino !== 0n && actual.ino === expected.ino && actual.dev === expected.dev
    && actual.birthtimeNs === expected.birthtimeNs;
}

function sameChangeState(actual, expected) {
  return sameEntry(actual, expected) && actual.size === expected.size && actual.mtimeNs === expected.mtimeNs
    && actual.ctimeNs === expected.ctimeNs && actual.mode === expected.mode && actual.nlink === expected.nlink;
}

function fileOwner(stat) {
  if (!stat || stat.ino === 0n) fail('The filesystem could not identify the owned publication entry.');
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs), size: String(stat.size) };
}

function owns(stat, owner) {
  return stat && owner && stat.ino !== 0n && String(stat.dev) === owner.dev && String(stat.ino) === owner.ino
    && String(stat.birthtimeNs) === owner.birthtimeNs;
}

function checkInventory(root, folder, output, message, ownership, requireSingleLink = false) {
  const directory = projectFile(root, folder);
  const before = fileStat(directory);
  const names = output.map(file => path.posix.basename(file.path)).sort();
  if (!before?.isDirectory() || ownership && !owns(before, ownership.directory)) fail(message);
  if (!equal(fs.readdirSync(directory).sort(), names)) fail(message);
  const files = output.map(file => [file.path, fileStat(projectFile(root, file.path))]);
  if (files.some(([file, stat]) => !stat?.isFile() || requireSingleLink && stat.nlink !== 1n
      || ownership && !owns(stat, ownership.files[path.posix.basename(file)]))) fail(message);
  voiceHandoff.assertNoProtectedVoiceReferences(root, output);
  for (const file of output) identity(root, file, BINARY_LIMIT, { singleLink: requireSingleLink });
  function checkSnapshot() {
    if (!sameChangeState(fileStat(projectFile(root, folder)), before)
        || !equal(fs.readdirSync(projectFile(root, folder)).sort(), names)
        || files.some(([file, stat]) => !sameChangeState(fileStat(projectFile(root, file)), stat))) fail(message);
  }
  checkSnapshot();
  return checkSnapshot;
}

function copyVerifiedSource(root, source, destination, stageOwner, markOwned, checkContactIssuance) {
  const sourceFile = projectFile(root, source.path);
  const target = projectFile(root, destination);
  voiceHandoff.assertNoProtectedVoiceReference(root, source);
  const sourceRead = issuedRead(checkContactIssuance, source);
  runtime.regularFile(sourceFile, (input, size) => {
    const parent = path.dirname(target);
    if (!owns(fileStat(parent), stageOwner)) fail('The private performance staging directory changed before the copy.');
    const output = fs.openSync(target, 'wx', 0o600);
    const digest = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
    let finished = false;
    try {
      for (let offset = 0; offset < size;) {
        sourceRead.assertReadAuthority?.();
        const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (count < 1) fail('The portable source was truncated during staging.');
        digest.update(buffer.subarray(0, count));
        for (let written = 0; written < count;) {
          const bytes = fs.writeSync(output, buffer, written, count - written);
          if (bytes < 1) fail('Could not finish writing the private performance copy.');
          written += bytes;
        }
        offset += count;
      }
      if (size < 1 || digest.digest('hex') !== source.sha256) fail('Performance input changed: ' + source.path);
      fs.fsyncSync(output);
      finished = true;
    } finally {
      const snapshot = fs.fstatSync(output, { bigint: true });
      fs.closeSync(output);
      if (finished) markOwned(fileOwner(snapshot));
      else if (owns(fileStat(parent), stageOwner) && sameChangeState(fileStat(target), snapshot)) fs.unlinkSync(target);
    }
  }, { ...sourceRead, maximumBytes: BINARY_LIMIT });
}

function rememberEvidence(root, refs, message = 'Runtime review evidence changed during final publication checks.') {
  const snapshots = observeFiles(root, message);
  for (const ref of refs.filter(Boolean)) snapshots.observe(ref);
  return snapshots.verify;
}

function cleanOwned(root, folder, directoryOwner, fileOwners, output) {
  const directory = projectFile(root, folder);
  if (!owns(fileStat(directory), directoryOwner)) return;
  for (const { path: original, sha256 } of output) {
    const name = path.posix.basename(original), owner = fileOwners[name];
    const relative = folder + '/' + name;
    const file = path.join(directory, name);
    const current = fileStat(file);
    if (!owns(current, owner) || String(current.size) !== owner.size || current.nlink !== 1n) continue;
    const admitted = projectFile(root, relative);
    voiceHandoff.assertNoProtectedVoiceIdentity(root, { path: original, sha256 });
    voiceHandoff.assertNoProtectedVoiceReference(root, { path: relative, sha256 });
    if (runtime.hash(admitted, singleLink) === sha256 && owns(fileStat(directory), directoryOwner)
      && sameChangeState(fileStat(admitted), current)) fs.unlinkSync(admitted);
  }
  if (owns(fileStat(directory), directoryOwner) && !fs.readdirSync(directory).length) fs.rmdirSync(directory);
}

function moveRequest(action, source, destination, owner) {
  const { dev:device, ino:inode, birthtimeNs:birthtimeUnixNanoseconds } = owner;
  return { action, source, destination, identity: { device, inode, birthtimeUnixNanoseconds } };
}

function moveEvidencePath(owner) {
  return owner.ref.path.replace(/\.json$/, '.move.json');
}

function verifyMoveEvidence(root, selected, intent, owner, launch) {
  fields(launch, ['ownership', 'request', 'context'], [], 'publication dispatch evidence');
  if (!equal(launch.ownership, owner.ref)) fail('The native publication evidence names another physical owner.');
  const recheck = rememberEvidence(root, [launch.request, launch.context],
    'The original publication dispatch changed during publication checks.');
  const request = retainedTaskFile(root, selected, launch.request);
  const prefix = selected.host + '/promotion-native/';
  const relative = request.path.startsWith(prefix) ? request.path.slice(prefix.length) : '';
  if (!new RegExp('^perf-' + uuid + '/request\\.json$').test(relative)
      || !launch.context?.path?.startsWith(path.posix.dirname(request.path) + '/'))
    fail('Native publication evidence must bind its exact protected dispatch directory.');
  const context = read(root, retainedTaskFile(root, selected, launch.context));
  const payload = read(root, request);
  const expected = moveRequest('publish', owner.stagePath, intent.destination, owner.directory);
  if (payload.schemaVersion !== 'bubo-performance-request/v1' || payload.operation !== 'move-directory'
      || payload.requestId !== path.posix.basename(path.posix.dirname(request.path)) || !equal(payload.directoryMove, expected)
      || context.schemaVersion !== 'bubo-host-context/v1' || context.projectRoot !== root || context.task !== selected.task
      || context.roots?.state !== path.posix.dirname(request.path) || !equal(context.roots?.outputs, ['assets/models'])
      || context.permissions?.promotion !== true || !Array.isArray(context.references)
      || ![[request, 'input'], [owner.ref, 'input'], [intent.authorization, 'rights']].every(([ref, kind]) =>
        context.references.some(item => equal(item, { ...ref, kind }))))
    fail('Native publication evidence differs from the exact owned move.');
  recheck();
  return { recheck, originalMove:expected, engine:context.policy?.engine };
}

function publicationOwner(root, ref) {
  const value = fields(read(root, ref),
    ['schemaVersion', 'intent', 'directory', 'stagePath', 'stageOwner', 'files'],
    ['initialization', 'rigApproval', 'dispatchBound'], 'performance publication ownership');
  if (!['hephaera-performance-publication-ownership/v1', 'hephaera-performance-publication-ownership/v2'].includes(value.schemaVersion))
    fail('Unsupported publication ownership record.');
  if (value.dispatchBound !== undefined && value.dispatchBound !== true) fail('Invalid publication dispatch binding.');
  return { ...value, ref };
}

function verifyPublicationOwner(owner, intentRef, intent) {
  if (!equal(owner.intent, intentRef) || path.posix.dirname(owner.stagePath) !== path.posix.dirname(intent.destination)
      || !/^\.performance-[a-f0-9-]{36}$/.test(path.posix.basename(owner.stagePath)))
    fail('Retained performance publication ownership changed.');
  fields(owner.files, portableNames, [], 'performance publication file ownership');
  if (owner.schemaVersion === 'hephaera-performance-publication-ownership/v2' && !equal(owner.directory, owner.stageOwner))
    fail('The retained publication directory differs from its staged physical owner.');
}

function possiblePublicationOwner(root, selected, value) {
  try {
    return publicationOwner(root, typeof value === 'string' ? taskFile(root, selected, value) : retainedTaskFile(root, selected, value));
  } catch {
    // An unreadable or changed historical record conveys no withdrawal authority.
    return null;
  }
}

function retainedPublicationOwner(root, ownershipFolder, intentRef, intent, target) {
  const folder = projectFile(root, ownershipFolder);
  let requiresPhysicalOwner = intent.ownershipVersion === 2;
  if (!fileStat(folder)) return { owner: null, requiresPhysicalOwner };
  const entries = fs.readdirSync(folder);
  if (entries.length > 1024) fail('The performance publication ownership history exceeded its bound.');
  const matches = [];
  for (const name of entries) {
    if (moveEntryName.test(name)) continue;
    if (!ownerEntryName.test(name)) fail('Unexpected performance publication ownership entry.');
    const ref = evidenceIdentity(root, ownershipFolder + '/' + name, undefined, true);
    const owner = publicationOwner(root, ref);
    verifyPublicationOwner(owner, intentRef, intent);
    if (owner.schemaVersion === 'hephaera-performance-publication-ownership/v2') requiresPhysicalOwner = true;
    if (owns(target, owner.directory)) matches.push(owner);
  }
  const eligible = requiresPhysicalOwner
    ? matches.filter(value => value.schemaVersion === 'hephaera-performance-publication-ownership/v2') : matches;
  if (eligible.length > 1) fail('Multiple ownership records claim this runtime destination.');
  return { owner: eligible[0] ?? null, requiresPhysicalOwner };
}

function setRuntimeDirectoryMode(root, stagePath, owner) {
  if (process.platform === 'win32') return;
  const directory = projectFile(root, stagePath);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isDirectory() || !owns(stat, owner)) fail('The sealed stage changed before setting runtime directory permissions.');
    fs.fchmodSync(fd, 0o755);
    if ((fs.fstatSync(fd, { bigint: true }).mode & 0o777n) !== 0o755n)
      fail('The sealed stage could not admit runtime directory permissions.');
  } finally { fs.closeSync(fd); }
}

async function withdrawOwned(root, intent, owner, checkLocation, move) {
  const target = projectFile(root, intent.destination);
  if (!owns(fileStat(target), owner.directory)) return;
  const folder = path.posix.dirname(intent.destination) + '/.performance-recovery-' + crypto.randomUUID();
  const recovery = projectFile(root, folder);
  checkLocation(recovery);
  fs.mkdirSync(recovery, { mode: 0o700 });
  const recoveryOwner = fileStat(recovery);
  const withdrawn = folder + '/output';
  const movedPath = projectFile(root, withdrawn);
  let withdrawalError;
  try {
    if (await move('withdraw', intent.destination, withdrawn, owner.directory) === 'destination-exists')
      fail('The private withdrawal path is occupied.');
  } catch (error) { withdrawalError = error; }
  const moved = fileStat(movedPath);
  if (owns(moved, owner.directory) && sameEntry(fileStat(recovery), recoveryOwner)) {
    cleanOwned(root, withdrawn, owner.directory, owner.files, intent.output);
  } else {
    if (sameEntry(fileStat(recovery), recoveryOwner) && !fs.readdirSync(recovery).length) fs.rmdirSync(recovery);
    if (withdrawalError)
      throw new Error('Inspect the private withdrawal path at ' + withdrawn + '. ' + withdrawalError.message,
        { cause: withdrawalError });
    fail('The directory changed during withdrawal. The replacement is preserved at ' + withdrawn);
  }
  if (sameEntry(fileStat(recovery), recoveryOwner) && !fs.readdirSync(recovery).length) fs.rmdirSync(recovery);
}

function expectedPublicationReceipt(selected, intent) {
  return { path: selected.host + '/promotion/' + intent.transaction + '-published.json',
    sha256: crypto.createHash('sha256').update(JSON.stringify(intent, null, 2) + '\n').digest('hex') };
}

function observePublicationReceipts(root, selected) {
  const receipts = new Map(), witnessed = new Set(), folder = selected.host + '/promotion';
  const directory = projectFile(root, folder);
  if (!fileStat(directory)) return { receipts, witnessed };
  const entries = fs.opendirSync(directory);
  const witness = new RegExp('^([a-f0-9]{64}-published\\.json)-' + uuid + '\\.pending\\.witness\\.json$');
  try {
    let count = 0;
    for (let entry; (entry = entries.readSync()) !== null;) {
      if (++count > 4096) fail('Performance publication history exceeds its recovery bound.');
      const match = witness.exec(entry.name);
      if (match) witnessed.add(folder + '/' + match[1]);
      if (!/^[a-f0-9]{64}-published\.json$/.test(entry.name)) continue;
      const name = folder + '/' + entry.name, snapshot = fileStat(projectFile(root, name));
      if (snapshot) receipts.set(name, snapshot);
    }
  } finally { entries.closeSync(); }
  return { receipts, witnessed };
}

function publicationCompletion(root, file, intentRef, allowInterrupted = false) {
  const snapshot = fileStat(projectFile(root, file));
  if (!snapshot) return null;
  if (allowInterrupted && snapshot.nlink === 2n) {
    const alias = pendingReceiptAlias(root, { path: file }, snapshot, '.');
    if (alias && fileStat(projectFile(root, alias + '.witness.json'))) return null;
  }
  const completion = fields(read(root, file, undefined, singleLink),
    ['schemaVersion', 'intent', 'ownership', 'receipt'], [], 'performance publication completion');
  if (completion.schemaVersion !== 'hephaera-performance-publication-completion/v1' || !equal(completion.intent, intentRef))
    fail('Retained performance publication completion changed.');
  return completion;
}

function publicationTransaction(value) {
  return { ...value, transaction: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex') };
}

function checkLibraryOverlap(file, policy) {
  for (const library of policy.libraries ?? []) {
    const libraryRoot = runtime.native(library.root);
    if (runtime.within(file, libraryRoot) || runtime.within(libraryRoot, file))
      fail('Performance publication must stay outside configured read-only asset libraries.');
  }
}

function matchesPendingReceipt(file, alias, snapshot, digest, recheck) {
  if (snapshot.size < 1n || snapshot.size > 1048576n) return false;
  const stat = fd => fs.fstatSync(fd, { bigint: true });
  const current = () => sameChangeState(fileStat(file), snapshot) && sameChangeState(fileStat(alias), snapshot);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  recheck?.();
  const fd = fs.openSync(file, flags);
  try {
    if (!sameChangeState(stat(fd), snapshot) || !current()) return false;
    const bytes = Buffer.alloc(Number(snapshot.size));
    let offset = 0;
    while (offset < bytes.length) {
      recheck?.();
      const size = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!size) return false;
      offset += size;
    }
    return sameChangeState(stat(fd), snapshot) && current() && crypto.createHash('sha256').update(bytes).digest('hex') === digest;
  } finally { fs.closeSync(fd); }
}

function pendingReceiptAlias(root, expected, snapshot, separator = '-') {
  const receipt = projectFile(root, expected.path);
  const prefix = path.basename(receipt) + separator;
  const folder = path.dirname(receipt);
  const alias = fs.readdirSync(folder).find(name => name.startsWith(prefix)
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pending$/.test(name.slice(prefix.length))
    && sameChangeState(fileStat(path.join(folder, name)), snapshot));
  return alias ? path.posix.dirname(expected.path) + '/' + alias : null;
}

function publicationLinkWitness(transaction, owner, expected, pending, snapshot) {
  return { schemaVersion: 'hephaera-performance-publication-receipt-link/v1', transaction,
    intent: owner.intent, ownership: owner.ref, receipt: expected, pending, physical: fileOwner(snapshot) };
}

function publicationPreparation(intent, owner, expected, pending, snapshot) {
  return { ...publicationLinkWitness(intent.transaction, owner, expected, pending, snapshot),
    schemaVersion: 'hephaera-performance-publication-receipt-preparation/v1' };
}

function publicationPair(root, intent, owner, expected, snapshot, separator) {
  if (!owner?.ref || !owner.intent || snapshot?.nlink !== 2n) return null;
  const alias = pendingReceiptAlias(root, expected, snapshot, separator);
  if (!alias) return null;
  const witnessName = alias + '.witness.json';
  if (!fileStat(projectFile(root, witnessName))) return null;
  const pending = { path: alias, sha256: expected.sha256 };
  const value = publicationLinkWitness(intent.transaction, owner, expected, pending, snapshot);
  const witness = { path: witnessName, sha256: crypto.createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex') };
  const marker = projectFile(root, expected.path), file = projectFile(root, alias);
  const changed = () => fail('The retained publication link pair changed.');
  function verify() {
    voiceHandoff.assertNoProtectedVoiceIdentity(root, expected);
    voiceHandoff.assertNoProtectedVoiceIdentity(root, pending);
    evidenceIdentity(root, witness);
    if (!sameChangeState(fileStat(marker), snapshot) || !sameChangeState(fileStat(file), snapshot)) changed();
  }
  function matches() {
    const exact = matchesPendingReceipt(marker, file, snapshot, expected.sha256);
    if (!sameChangeState(fileStat(marker), snapshot) || !sameChangeState(fileStat(file), snapshot)) changed();
    return exact;
  }
  function settle() {
    verify();
    fs.unlinkSync(file);
    const committed = fileStat(marker);
    if (!sameEntry(committed, snapshot) || committed.nlink !== 1n || fileStat(file)) changed();
    return committed;
  }
  return { verify, matches, settle };
}

function publicationReceiptWitnesses(root, expected, phase = 'witness') {
  const receipt = projectFile(root, expected.path);
  const directory = path.dirname(receipt);
  if (!fileStat(directory)) return [];
  const prefix = path.posix.basename(expected.path) + '-';
  const suffix = new RegExp('^' + uuid + '\\.pending\\.' + phase + '\\.json$');
  const names = fs.readdirSync(directory)
    .filter(name => name.startsWith(prefix) && suffix.test(name.slice(prefix.length)));
  if (names.length > 512) fail('The publication receipt witness history exceeds its bound.');
  return names.map(name => path.posix.dirname(expected.path) + '/' + name);
}

function preparedPublicationReceipt(root, intent, owner, expected, paths) {
  if (!paths.length) return null;
  const changed = () => fail('The prepared publication receipt or its owner changed.');
  if (paths.length !== 1 || !owner?.ref || !owner.intent) changed();
  const pending = { path: paths[0].slice(0, -'.prepared.json'.length), sha256: expected.sha256 };
  const receipt = projectFile(root, expected.path), file = projectFile(root, pending.path);
  const marker = projectFile(root, paths[0]), snapshot = fileStat(file);
  let markerOwner = fileStat(marker);
  if (!snapshot?.isFile() || snapshot.nlink !== 1n || !markerOwner?.isFile()
      || markerOwner.nlink !== 1n && markerOwner.nlink !== 2n
      || snapshot.size !== BigInt(Buffer.byteLength(JSON.stringify(intent, null, 2) + '\n'))) changed();
  const value = publicationPreparation(intent, owner, expected, pending, snapshot);
  const ref = { path: paths[0], sha256: crypto.createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex') };
  let alias = markerOwner.nlink === 2n ? pendingReceiptAlias(root, ref, markerOwner, '.') : null;
  if (markerOwner.nlink === 2n && !alias) changed();
  const unchanged = () => {
    if (fileStat(receipt) || publicationReceiptWitnesses(root, expected).length
        || !sameChangeState(fileStat(file), snapshot) || !sameChangeState(fileStat(marker), markerOwner)
        || alias && !sameChangeState(fileStat(projectFile(root, alias)), markerOwner)) changed();
  };
  function verify() {
    unchanged();
    for (const item of [expected, pending, ref]) voiceHandoff.assertNoProtectedVoiceIdentity(root, item);
    if (alias) {
      voiceHandoff.assertNoProtectedVoiceIdentity(root, { path: alias, sha256: ref.sha256 });
      if (!matchesPendingReceipt(marker, projectFile(root, alias), markerOwner, ref.sha256, unchanged)) changed();
    } else evidenceIdentity(root, ref, JSON_LIMIT, true, { assertReadAuthority: unchanged });
    if (!matchesPendingReceipt(file, file, snapshot, expected.sha256, unchanged)) changed();
    unchanged();
  }
  function settle() {
    verify();
    if (alias) {
      const previous = markerOwner, temporary = projectFile(root, alias);
      fs.unlinkSync(temporary);
      markerOwner = fileStat(marker);
      if (!sameEntry(markerOwner, previous) || markerOwner.nlink !== 1n || fileStat(temporary)) changed();
      alias = null;
      unchanged();
    }
    return markerOwner;
  }
  function retire() {
    settle();
    const archived = projectFile(root, ref.path + '.abandoned');
    if (fileStat(archived)) changed();
    fs.renameSync(marker, archived);
    if (!sameEntry(fileStat(archived), markerOwner) || fileStat(marker) || fileStat(receipt)
        || publicationReceiptWitnesses(root, expected).length || !sameChangeState(fileStat(file), snapshot)) changed();
    fs.unlinkSync(file);
  }
  return { pending, snapshot, ref, verify, settle, retire };
}

function receiptLinkWitness(root, intent, owner, expected, snapshot, witnesses, { settled = true, issuedSize = snapshot?.size } = {}) {
  if (!snapshot?.isFile()) return undefined;
  if (!owner) return undefined;
  const receipt = projectFile(root, expected.path);
  const unchanged = () => {
    if (!sameChangeState(fileStat(receipt), snapshot)) fail('The retained publication receipt changed.');
  };
  for (const witnessPath of witnesses) {
    const pending = { path: witnessPath.slice(0, -'.witness.json'.length), sha256: expected.sha256 };
    if (settled && fileStat(projectFile(root, pending.path))) continue;
    const recheck = rememberEvidence(root, [witnessPath, pending.path], 'The retained publication link witness changed.');
    const witness = publicationLinkWitness(intent.transaction, owner, expected, pending, snapshot);
    witness.physical.size = String(issuedSize);
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(witness, null, 2) + '\n').digest('hex');
    const ref = evidenceIdentity(root, witnessPath, JSON_LIMIT, true, { assertReadAuthority: unchanged });
    recheck();
    if (ref.sha256 !== sha256 || settled && fileStat(projectFile(root, pending.path))) continue;
    return () => {
      unchanged();
      recheck();
    };
  }
}

function hasPublicationReceipt(root, expected, intent, owner) {
  const receipt = projectFile(root, expected.path);
  const snapshot = fileStat(receipt);
  if (!snapshot?.isFile()) return false;
  if (snapshot.nlink === 2n) {
    // A matching witness can prove an owned partial write has different bytes.
    // Preserve size-compatible, unproven pairs without opening either name.
    const alias = pendingReceiptAlias(root, expected, snapshot);
    if (!alias) return false;
    voiceHandoff.assertNoProtectedVoiceIdentity(root, expected);
    voiceHandoff.assertNoProtectedVoiceIdentity(root, { path: alias, sha256: expected.sha256 });
    const size = Buffer.byteLength(JSON.stringify(intent, null, 2) + '\n');
    if (snapshot.size !== BigInt(size)) return false;
    const pair = publicationPair(root, intent, owner, expected, snapshot);
    if (!pair) return true;
    pair.verify();
    return pair.matches();
  }
  if (snapshot.nlink !== 1n) return false;
  const witnesses = publicationReceiptWitnesses(root, expected);
  const recheck = receiptLinkWitness(root, intent, owner, expected, snapshot, witnesses);
  // An unproven but size-compatible public receipt may be a replacement.
  // Preserve it and its destination without treating it as accepted.
  if ((owner?.dispatchBound || witnesses.length) && !recheck)
    return snapshot.size === BigInt(Buffer.byteLength(JSON.stringify(intent, null, 2) + '\n'));
  voiceHandoff.assertNoProtectedVoiceReference(root, expected);
  try {
    return identity(root, expected.path, undefined, { ...singleLink, assertReadAuthority: recheck }).sha256 === expected.sha256;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function admittedMoveEvidence(root, selected, intent, owner, retained) {
  const file = moveEvidencePath(owner);
  if (owner.dispatchBound && !retained) fail('The original publication dispatch binding is missing.');
  if (retained && retained.path !== file) fail('The original publication dispatch evidence names another ownership allocation.');
  const checkAttempt = rememberEvidence(root, [{ path: file }], 'The original publication dispatch binding changed.');
  const ref = retained ? retainedTaskFile(root, selected, retained) : taskFile(root, selected, file);
  const dispatch = verifyMoveEvidence(root, selected, intent, owner, read(root, ref));
  function recheck() {
    checkAttempt();
    dispatch.recheck();
  }
  recheck();
  return { ref, recheck, originalMove:dispatch.originalMove, engine:dispatch.engine };
}

async function withdrawIncomplete(root, selected, intent, owner, native, originalMove, retainedReceipt, retainedWitness) {
  const target = projectFile(root, intent.destination);
  if (!owns(fileStat(target), owner.directory)) return;
  const receipt = expectedPublicationReceipt(selected, intent);
  let prepared;
  const preserveReceipt = () => {
    const snapshot = fileStat(projectFile(root, receipt.path));
    if (retainedReceipt && !sameChangeState(snapshot, retainedReceipt)) return true;
    const witnesses = publicationReceiptWitnesses(root, receipt);
    const preparations = publicationReceiptWitnesses(root, receipt, 'prepared');
    if (!retainedWitness && !witnesses.length && !preparations.length) return false;
    if (!snapshot && !retainedWitness && !witnesses.length && preparations.length) {
      prepared = preparedPublicationReceipt(root, intent, owner, receipt, preparations);
      prepared.verify();
      return false;
    }
    // A cold retry may clean up a proven damaged original. A witness with no
    // matching physical receipt makes ownership uncertain and leaves the output in place.
    const issuedSize = Buffer.byteLength(JSON.stringify(intent, null, 2) + '\n');
    return !receiptLinkWitness(root, intent, owner, receipt, snapshot, witnesses, { settled: false, issuedSize });
  };
  if (preserveReceipt()) return;
  const complete = publicationCompletion(root, receipt.path.replace(/-published\.json$/, '-complete.json'), owner.intent);
  if (complete && equal(complete.ownership, owner.ref) && equal(complete.receipt, receipt)) return;
  if (hasPublicationReceipt(root, receipt, intent, owner)) return;
  const attempt = admittedMoveEvidence(root, selected, intent, owner, originalMove);
  const policy = native.withdrawalPolicy(root, selected, attempt);
  checkLibraryOverlap(target, policy);
  if (preserveReceipt()) return;
  prepared?.retire();
  await withdrawOwned(root, intent, owner, file => checkLibraryOverlap(file, policy),
    (action, source, destination, physical) => native.moveDirectory(root, selected,
      moveRequest(action, source, destination, physical), policy, attempt.ref, undefined, attempt));
}

function destinationHistory(selected, destination) {
  return selected.host + '/promotion-destinations/' + path.posix.basename(destination);
}

function retainRecoveryIndex(root, selected, intent, owner, moveEvidence) {
  const folder = destinationHistory(selected, intent.destination);
  const directory = projectFile(root, folder);
  if (fileStat(directory) && fs.readdirSync(directory).length >= 1024)
    fail('Performance destination recovery history exceeds its bound.');
  write(root, recoveryIndexPath(selected, intent, owner), { intent: owner.intent, ownership: owner.ref, moveEvidence });
}

function readRecoveryIndex(root, file) {
  return fields(read(root, file), ['intent', 'ownership'], ['moveEvidence'], 'publication destination index');
}

function originalPublicationMove(root, selected, intent, owner) {
  // The independently recorded destination entry can identify a modern owner whose flags were removed.
  const file = recoveryIndexPath(selected, intent, owner);
  if (fileStat(projectFile(root, file))) {
    const entry = readRecoveryIndex(root, file);
    if (!equal(entry.intent, owner.intent) || !equal(entry.ownership, owner.ref))
      fail('The retained publication index differs from its exact physical owner.');
    if (entry.moveEvidence) {
      if (!owner.dispatchBound) fail('The retained publication owner lost its recorded dispatch binding.');
      return entry.moveEvidence;
    }
  }
  if (owner.dispatchBound) fail('The original publication dispatch binding is missing.');
  return fileStat(projectFile(root, moveEvidencePath(owner)))
    ? admittedMoveEvidence(root, selected, intent, owner).ref : undefined;
}

function recoveryIndexPath(selected, intent, owner) {
  return destinationHistory(selected, intent.destination) + '/' + path.posix.basename(owner.ref.path);
}

async function reconcilePublication(root, selected, destination, native, receiptsAtStart) {
  const target = fileStat(projectFile(root, destination));
  if (!target?.isDirectory()) return;
  const index = destinationHistory(selected, destination);
  const directory = projectFile(root, index);
  const entries = fileStat(directory) ? fs.readdirSync(directory) : [];
  if (entries.length > 1024 || entries.some(name => !ownerEntryName.test(name)))
    fail('Unexpected or excessive performance destination recovery evidence.');
  const history = selected.host + '/promotion/';
  const ownerPattern = new RegExp('^[a-f0-9]{64}-ownership/' + uuid + '\\.json$');
  const matches = [];
  const matchesLive = owner => owns(target, owner.directory) && owner.schemaVersion === 'hephaera-performance-publication-ownership/v2';
  for (const name of entries) {
    const record = readRecoveryIndex(root, index + '/' + name);
    const candidate = record.ownership?.path;
    if (typeof candidate !== 'string' || !candidate.startsWith(history) || !ownerPattern.test(candidate.slice(history.length))
        || path.posix.basename(candidate) !== name) fail('The publication destination index has an invalid ownership path.');
    const owner = possiblePublicationOwner(root, selected, record.ownership);
    if (owner && matchesLive(owner)) {
      if (!equal(record.intent, owner.intent)) fail('The publication destination index names a different intent.');
      matches.push(owner);
    }
  }
  const legacyDirectory = projectFile(root, history.slice(0, -1));
  if (!matches.length && fileStat(legacyDirectory)) {
    // An interrupted version can predate the destination index.
    const folders = fs.readdirSync(legacyDirectory);
    if (folders.length > 4096) fail('Performance publication history exceeds its legacy recovery bound.');
    for (const folder of folders.filter(name => /^[a-f0-9]{64}-ownership$/.test(name))) {
      const parent = history + folder;
      const names = fs.readdirSync(projectFile(root, parent));
      if (names.length > 1024) fail('Performance directory ownership history exceeds its recovery bound.');
      for (const name of names.filter(entry => ownerEntryName.test(entry))) {
        const owner = possiblePublicationOwner(root, selected, parent + '/' + name);
        if (owner && matchesLive(owner)) matches.push(owner);
      }
    }
  }
  if (matches.length > 1) fail('Multiple publication transactions claim the destination.');
  if (matches.length === 1) {
    const [owner] = matches;
    const ref = retainedTaskFile(root, selected, owner.intent);
    const intent = read(root, ref);
    const {transaction, ...intentFields} = intent;
    if (intent.ownershipVersion !== 2 || intent.destination !== destination || ref.path !== history + transaction + '-intent.json'
        || transaction !== publicationTransaction(intentFields).transaction
        || path.posix.dirname(owner.ref.path) !== history + transaction + '-ownership'
        || intent.manifest?.path !== selected.manifest || !Array.isArray(intent.output)
        || !equal(intent.output.map(item => item.path).sort(), portableNames.map(item => destination + '/' + item))
        || intent.output.some(item => !SHA.test(item.sha256 || '')))
      fail('Retained publication history is inconsistent with the owned destination.');
    verifyPublicationOwner(owner, ref, intent);
    const issued = expectedPublicationReceipt(selected, intent).path;
    await withdrawIncomplete(root, selected, intent, owner, native, originalPublicationMove(root, selected, intent, owner),
      receiptsAtStart.receipts.get(issued), receiptsAtStart.witnessed.has(issued));
  }
}

function publishedReceipt(root, selected, intent, owner, { recoverExistingOnly = false, resuming = false, retainedWitness = false,
  isCompleted = () => false, checkCommit = () => {}, checkLedger = () => {}, onNewReceipt, onReceiptWitness, retainedReceipt } = {}) {
  const failure = 'Published performance inventory changed.';
  const expected = expectedPublicationReceipt(selected, intent);
  const name = expected.path;
  const receipt = projectFile(root, name);
  const bytes = Buffer.from(JSON.stringify(intent, null, 2) + '\n');
  function verifyReceiptEvidence(checkCustody = () => voiceHandoff.assertNoProtectedVoiceReferences(root, [expected, ...intent.output])) {
    checkInventory(root, intent.destination, intent.output, failure, owner, true);
    const inventory = checkInventory(root, intent.destination, intent.output, failure, owner, true);
    const prepareEvidence = checkCommit();
    const ledger = checkLedger();
    const evidence = prepareEvidence?.();
    checkCustody();
    evidence?.();
    ledger?.();
    checkCustody();
    inventory();
  }
  function verifyReceipt(snapshot) {
    if (snapshot.nlink !== 1n) fail('The publication receipt must have a single link.');
    if (snapshot.size !== BigInt(bytes.length)) fail('Performance input changed: ' + expected.path);
    const witnesses = publicationReceiptWitnesses(root, expected);
    const recheck = receiptLinkWitness(root, intent, owner, expected, snapshot, witnesses);
    if ((owner?.dispatchBound || witnesses.length) && !recheck)
      fail('The retained publication receipt requires its original physical link witness.');
    const ref = evidenceIdentity(root, expected, JSON_LIMIT, false, { assertReadAuthority: recheck });
    verifyReceiptEvidence();
    recheck?.();
    if (!sameChangeState(fileStat(receipt), snapshot)) fail('The publication receipt changed during inventory verification.');
    return ref;
  }
  function reconcileReceipt(snapshot) {
    const unproven = () => fail('The publication receipt must have a single link or an exact retained link witness.');
    const pair = recoverExistingOnly ? null : publicationPair(root, intent, owner, expected, snapshot);
    if (!pair) unproven();
    const checkPairCustody = () => {
      voiceHandoff.assertNoProtectedVoiceReferences(root, intent.output);
      pair.verify();
    };
    pair.verify();
    verifyReceiptEvidence(checkPairCustody);
    pair.verify();
    if (!pair.matches()) unproven();
    verifyReceiptEvidence(checkPairCustody);
    return verifyReceipt(pair.settle());
  }
  const existing = fileStat(receipt);
  if (retainedReceipt && !sameChangeState(existing, retainedReceipt))
    fail('The retained publication receipt changed during recovery.');
  if (existing) return existing.nlink === 1n ? verifyReceipt(existing) : reconcileReceipt(existing);
  const issued = publicationReceiptWitnesses(root, expected);
  const preparations = publicationReceiptWitnesses(root, expected, 'prepared');
  if (retainedWitness || issued.length || recoverExistingOnly && preparations.length)
    fail('The retained publication receipt is missing despite its original physical link witness.');
  if (recoverExistingOnly) fail('The runtime destination already exists without a verified publication receipt or retained ownership.');
  if (!resuming && preparations.length) fail('The publication receipt has an unexpected prepared owner.');
  const prepared = preparedPublicationReceipt(root, intent, owner, expected, preparations);
  checkInventory(root, intent.destination, intent.output, failure, owner, true);
  checkCommit();

  const pending = prepared?.pending ?? { path: name + '-' + crypto.randomUUID() + '.pending', sha256: expected.sha256 };
  const pendingFile = projectFile(root, pending.path);
  if (bytes.length > JSON_LIMIT) fail('Performance metadata exceeds its byte bound.');
  function checkReceiptNames() {
    voiceHandoff.assertNoProtectedVoiceIdentity(root, expected);
    voiceHandoff.assertNoProtectedVoiceIdentity(root, pending);
  }
  let receiptOwner, witness, witnessOwner, pendingAtLink, ordinaryLinkFailure = false, linked = false;
  function inspectOwned(file) {
    const entry = fileStat(file);
    if (!entry?.isFile() || !sameEntry(entry, receiptOwner)
        || (entry.nlink !== 1n && !(linked && entry.nlink === 2n))) return null;
    const peer = entry.nlink === 1n ? file : (file === receipt ? pendingFile : receipt);
    const current = () => sameChangeState(fileStat(file), entry) && sameChangeState(fileStat(peer), entry);
    if (!current()) return null;
    // The temporary two-link state is allowed only for our exact pair of receipt names.
    checkReceiptNames();
    if (!current()) return null;
    // Its size already rules out the expected receipt. Recover the owned entry without opening it.
    if (entry.size > BigInt(JSON_LIMIT)) return { entry, matches: false };
    const digest = runtime.regularFile(file, (fd, size) => {
      const opened = () => sameChangeState(fs.fstatSync(fd, { bigint: true }), entry) && current();
      if (!opened()) return null;
      const actual = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        const count = fs.readSync(fd, actual, offset, size - offset, null);
        if (!count) return null;
        offset += count;
      }
      return opened() ? crypto.createHash('sha256').update(actual).digest('hex') : null;
    }, { singleLink: entry.nlink === 1n, maximumBytes: JSON_LIMIT });
    if (!digest || !current()) return null;
    const matches = digest === expected.sha256;
    if (!matches) voiceHandoff.assertNoProtectedVoiceDigest(root, digest);
    return current() ? { entry, matches } : null;
  }
  function retireOwned(file) {
    const inspected = inspectOwned(file);
    if (inspected?.matches) fs.unlinkSync(file);
    else return inspected;
  }
  function retireWitness() {
    if (!witness) return false;
    const preparedOnly = witness.path.endsWith('.prepared.json');
    const noReceiptLinks = () => {
      if (fileStat(receipt)) return false;
      const remaining = fileStat(pendingFile);
      return !remaining || preparedOnly && !sameEntry(remaining, receiptOwner)
        && !publicationReceiptWitnesses(root, expected).length;
    };
    if (!noReceiptLinks()) return false;
    const original = projectFile(root, witness.path), retired = projectFile(root, witness.path + '.abandoned');
    const unchanged = () => sameChangeState(fileStat(original), witnessOwner) && noReceiptLinks();
    if (!unchanged()) return false;
    evidenceIdentity(root, witness, JSON_LIMIT, true, { assertReadAuthority: () => {
      if (!unchanged()) fail('The unsuccessful publication receipt witness changed before retirement.');
    } });
    if (!unchanged()) return false;
    fs.linkSync(original, retired);
    const archived = fileStat(retired);
    if (!sameEntry(archived, witnessOwner) || archived.nlink !== 2n || !sameChangeState(fileStat(original), archived)
        || !noReceiptLinks()) return false;
    fs.unlinkSync(original);
    const settled = fileStat(retired);
    const archivedExactly = !fileStat(original) && sameEntry(settled, archived) && settled.nlink === 1n;
    if (archivedExactly) onReceiptWitness?.(false);
    return archivedExactly;
  }
  function discardReceipt() {
    if (!sameEntry(fileStat(receipt), receiptOwner)) return false;
    let changed = retireOwned(receipt);
    if (changed?.entry.nlink === 2n && sameChangeState(fileStat(pendingFile), changed.entry)
        && sameChangeState(fileStat(receipt), changed.entry)) {
      fs.unlinkSync(pendingFile);
      changed = inspectOwned(receipt);
    }
    if (changed?.entry.nlink === 1n && !changed.matches && sameChangeState(fileStat(receipt), changed.entry)) {
      const invalid = projectFile(root, name + '-' + crypto.randomUUID() + '.invalid');
      fs.linkSync(receipt, invalid);
      const saved = fileStat(invalid);
      if (saved?.nlink === 2n && sameEntry(saved, receiptOwner) && sameChangeState(fileStat(receipt), saved)) fs.unlinkSync(receipt);
    }
    retireOwned(pendingFile);
    return retireWitness();
  }
  try {
    checkReceiptNames();
    if (prepared) {
      witnessOwner = prepared.settle();
      receiptOwner = prepared.snapshot;
      witness = prepared.ref;
    } else {
      const fd = fs.openSync(pendingFile, 'wx', 0o600);
      try {
        receiptOwner = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    const checked = prepared ? { entry: prepared.snapshot, matches: true } : inspectOwned(pendingFile);
    if (!checked?.matches) fail('The pending performance publication receipt changed.');
    const initial = checked.entry;
    const verifyPending = () => {
      checkReceiptNames();
      if (!sameChangeState(fileStat(pendingFile), initial))
        fail('The pending performance publication receipt changed before linking.');
    };
    if (!prepared) {
      let plannedWitness;
      witness = write(root, pending.path + '.prepared.json',
        publicationPreparation(intent, owner, expected, pending, initial), ({ physical }) => {
          plannedWitness = { dev: physical.device, ino: physical.inode, birthtimeNs: physical.birthtimeNs };
          return verifyPending;
        });
      witnessOwner = fileStat(projectFile(root, witness.path));
      if (!owns(witnessOwner, plannedWitness)) fail('The publication receipt link witness changed.');
    }
    const verifyWitness = rememberEvidence(root, [witness], 'The publication receipt link witness changed.');
    const inventory = checkInventory(root, intent.destination, intent.output, failure, owner, true);
    const prepareEvidence = checkCommit();
    const ledger = checkLedger();
    const evidence = prepareEvidence?.();
    checkReceiptNames();
    voiceHandoff.assertNoProtectedVoiceReferences(root, intent.output);
    evidence?.();
    ledger?.();
    checkReceiptNames();
    voiceHandoff.assertNoProtectedVoiceReferences(root, intent.output);
    inventory();
    verifyWitness();
    verifyPending();
    // Retire the preparation after recording a distinct issuance witness.
    // A missing receipt can only adopt an allocation that never reached issuance.
    const preparedMarker = projectFile(root, witness.path);
    const preparedOwner = witnessOwner;
    let plannedIssuance;
    witness = write(root, pending.path + '.witness.json', publicationLinkWitness(intent.transaction, owner, expected, pending, initial),
      ({ physical }) => {
        plannedIssuance = { dev: physical.device, ino: physical.inode, birthtimeNs: physical.birthtimeNs };
        return () => {
          verifyPending();
          verifyWitness();
          if (fileStat(receipt)) fail('The publication receipt already exists.');
        };
      });
    witnessOwner = fileStat(projectFile(root, witness.path));
    if (!owns(witnessOwner, plannedIssuance) || !sameChangeState(fileStat(preparedMarker), preparedOwner))
      fail('The publication receipt link witness changed.');
    fs.unlinkSync(preparedMarker);
    evidence?.();
    ledger?.();
    checkReceiptNames();
    inventory();
    if (fileStat(preparedMarker) || fileStat(receipt) || !sameChangeState(fileStat(pendingFile), initial))
      fail('The publication receipt changed before issuing its exact pending allocation.');
    pendingAtLink = initial;
    onReceiptWitness?.(true);
    fs.linkSync(pendingFile, receipt);
    linked = true;
    if (!sameEntry(fileStat(receipt), receiptOwner)) fail('The publication receipt was replaced while committing.');
    retireOwned(pendingFile);
    const recorded = fileStat(receipt);
    if (!sameEntry(recorded, receiptOwner)) fail('The publication receipt was replaced while retiring its pending link.');
    const verified = verifyReceipt(recorded);
    onNewReceipt?.({
      snapshot: recorded,
      discard: discardReceipt,
      verify() {
        if (!sameChangeState(fileStat(receipt), recorded))
          fail('The new publication receipt changed before completion.');
      }
    });
    return verified;
  } catch (error) {
    if (linked && !isCompleted()) discardReceipt();
    // A normal link failure with both original names unchanged proves that
    // this witness was only prepared. An ambiguous outcome stays recoverable.
    ordinaryLinkFailure = Boolean(pendingAtLink && !linked && error?.syscall === 'link'
      && ['EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EXDEV', 'EMLINK', 'EROFS'].includes(error.code)
      && !fileStat(receipt) && sameChangeState(fileStat(pendingFile), pendingAtLink));
    throw error;
  } finally {
    retireOwned(pendingFile);
    if (!pendingAtLink || ordinaryLinkFailure) retireWitness();
  }
}

function completePublication(root, name, intent, owner, receipt, revalidate, onVerificationFailure) {
  const value = { schemaVersion: 'hephaera-performance-publication-completion/v1',
    intent: owner.intent, ownership: owner.ref, receipt };
  const expected = { path: name, sha256: crypto.createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex') };
  const marker = projectFile(root, name), existing = fileStat(marker);
  function verify(check) {
    try { return check(); }
    catch (error) { onVerificationFailure(); throw error; }
  }
  function writeCompletion(file, document, beforeCommit) {
    try { return write(root, file, document, beforeCommit); }
    catch (error) {
      // A writer-detected identity change is a rejection. Filesystem write
      // failures retain the already verified receipt for an interrupted retry.
      if (error.message === 'Pending or committed performance metadata changed: ' + file) onVerificationFailure();
      throw error;
    }
  }
  if (existing) return verify(() => {
    const pair = publicationPair(root, intent, owner, expected, existing, '.');
    if (!pair) fail('The completion marker must have a single link or an exact retained link witness.');
    pair.verify();
    if (!pair.matches()) fail('The retained publication completion marker changed.');
    revalidate();
    const committed = pair.settle();
    evidenceIdentity(root, expected);
    revalidate();
    if (!sameChangeState(fileStat(marker), committed)) fail('The retained publication completion marker changed.');
  });
  writeCompletion(name, value, staged => {
    const pending = { path: staged.pending, sha256: staged.sha256 };
    const file = projectFile(root, pending.path), snapshot = fileStat(file);
    verify(() => {
      if (pending.sha256 !== expected.sha256 || !snapshot?.isFile() || snapshot.nlink !== 1n
          || String(snapshot.dev) !== staged.physical.device || String(snapshot.ino) !== staged.physical.inode
          || String(snapshot.birthtimeNs) !== staged.physical.birthtimeNs)
        fail('The pending completion marker changed before recording its ownership.');
    });
    const verifyPending = () => verify(() => {
      voiceHandoff.assertNoProtectedVoiceIdentity(root, pending);
      if (!sameChangeState(fileStat(file), snapshot))
        fail('The pending completion marker changed before linking.');
    });
    const witness = writeCompletion(pending.path + '.witness.json',
      publicationLinkWitness(intent.transaction, owner, expected, pending, snapshot), () => verifyPending);
    const verifyWitness = rememberEvidence(root, [witness], 'The completion marker link witness changed.');
    return () => verify(() => {
      revalidate();
      verifyWitness();
    });
  });
}

async function promote(root, selected, options, nativeAdapter) {
  const destination = options.destination;
  if (!/^assets\/models\/[a-z0-9][a-z0-9_-]{0,63}$/.test(destination || ''))
    fail('Select a fresh destination in assets/models with a stable lowercase name.');
  const receiptsAtStart = observePublicationReceipts(root, selected);
  let active;
  try {
    return await publish(root, selected, options, nativeAdapter, receiptsAtStart, (intent, owner, moveEvidence, retainedReceipt, witnessed) => {
      active = { intent, owner, moveEvidence, retainedReceipt, witnessed };
    });
  } catch (error) {
    try {
      if (active) await withdrawIncomplete(root, selected, active.intent, active.owner, nativeAdapter,
        active.moveEvidence, active.retainedReceipt,
        active.witnessed || receiptsAtStart.witnessed.has(expectedPublicationReceipt(selected, active.intent).path));
      else await reconcilePublication(root, selected, destination, nativeAdapter, receiptsAtStart);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], error.message + ' Recovery also failed. ' + recoveryError.message);
    }
    throw error;
  }
}

async function publish(root, selected, options, nativeAdapter, receiptsAtStart, retainRecovery) {
  if (!fileStat(projectFile(root, selected.host + '/init-result.json')))
    fail('Initialize the performance version before recording or publishing its evidence.');
  const discoveryCheck = releaseDiscoveryGuard(root, selected).check;
  const last = decisions(root, selected, 'final-model', undefined, discoveryCheck).at(-1);
  if (last?.value.verdict !== 'pass') fail('Promotion requires the current passing final model review.');
  const { ref: reviewed, packet } = runtimeReviewPacket(root, selected, last.subject.reviewedRuntimePath, discoveryCheck);
  const current = await runtimeSubject(root, selected, nativeAdapter, packet.evidence, { requireProduction: true });
  return withContactReadGuard(root, current.checkContactIssuance, () =>
    publishAdmitted(root, selected, options, nativeAdapter, receiptsAtStart, retainRecovery, { last, reviewed, packet, current }));
}

async function publishAdmitted(root, selected, options, nativeAdapter, receiptsAtStart, retainRecovery,
  { last, reviewed, packet, current }) {
  const destination = options.destination;
  if (!equal(current.packet, packet) || current.observed.value.qualification !== 'production' || !current.observed.passed)
    fail('Promotion requires current exact production engine evidence.');
  const subject = { kind: 'final-model', fingerprint: current.candidate.ref.sha256, subject: 'final-model/' + reviewed.sha256,
    reviewedRuntimePath: reviewed.path,
    observationsFingerprint: observationFingerprint(current.candidate.ref.sha256, current.observed.value, current.packet.contact),
    contact: current.packet.contact };
  const accepted = withContactReadGuard(root, current.checkContactIssuance, () =>
    decision(root, selected, { reviewer: last.value.reviewer, evidence: last.value.evidence }, subject));
  verifyRetainedDecision(last, subject, accepted.value);
  if (accepted.value.decision !== 'approved' || accepted.value.modelReview.verdict !== 'pass')
    fail('Promotion requires an approved decision from a passing independent model review.');
  const approvalHistory = withContactReadGuard(root, current.checkContactIssuance, () => decisions(root, selected, 'final-model'));
  if (!equal(approvalHistory.at(-1)?.ref, last.ref) || approvalHistory.some(item => item.pending))
    fail('The current passing final model review changed.');
  requireRevisedContent(root, selected, subject, approvalHistory, current.checkContactIssuance);
  const { ref: grant } = promotionGrant(root, selected, options.authorization, destination, current, last);
  const target = projectFile(root, destination);
  checkLibraryOverlap(target, current.state.policy);
  const output = current.candidate.items.map(file => ({ path: destination + '/' + path.posix.basename(file.path), sha256: file.sha256 }));
  const publicationFields = { destination, authorization: grant, decision: last.ref, manifest: current.native.manifest, output };
  const modern = publicationTransaction({ ...publicationFields, ownershipVersion: 2 });
  const legacy = publicationTransaction(publicationFields);
  const history = selected.host + '/promotion/';
  const inHistory = (transaction, suffix) => fileStat(projectFile(root, history + transaction + suffix));
  const modernReceipt = expectedPublicationReceipt(selected, modern).path;
  const hasModernHistory = receiptsAtStart.receipts.has(modernReceipt) || receiptsAtStart.witnessed.has(modernReceipt)
    || ['-intent.json', '-ownership', '-published.json', '-complete.json'].some(suffix => inHistory(modern.transaction, suffix));
  const targetStat = fileStat(target);
  const legacyIntent = inHistory(legacy.transaction, '-intent.json');
  const legacyPath = expectedPublicationReceipt(selected, legacy).path;
  const legacyReceipt = receiptsAtStart.receipts.get(legacyPath) ?? inHistory(legacy.transaction, '-published.json');
  const legacyWitness = receiptsAtStart.witnessed.has(legacyPath);
  const legacyCompletion = inHistory(legacy.transaction, '-complete.json');
  if (!legacyIntent && (legacyReceipt || legacyWitness || legacyCompletion))
    fail('Legacy publication evidence is missing its original intent.');
  const resumeLegacy = !hasModernHistory && legacyIntent && (targetStat || legacyReceipt || legacyWitness || legacyCompletion);
  const intent = resumeLegacy ? legacy : modern;
  const transactionPath = history + intent.transaction;
  const intentPath = transactionPath + '-intent.json';
  const ownershipFolder = transactionPath + '-ownership';
  const completionPath = transactionPath + '-complete.json';
  const expectedReceipt = expectedPublicationReceipt(selected, intent);
  const receiptAtStart = receiptsAtStart.receipts.get(expectedReceipt.path);
  const witnessAtStart = receiptsAtStart.witnessed.has(expectedReceipt.path);
  const observedReceipt = fileStat(projectFile(root, expectedReceipt.path));
  if (receiptAtStart && !sameChangeState(observedReceipt, receiptAtStart))
    fail('The retained publication receipt changed during recovery.');
  const previouslyReceipted = receiptAtStart ?? observedReceipt;
  let intentRef = fileStat(projectFile(root, intentPath)) ? taskFile(root, selected, intentPath) : null;
  if (intentRef && !equal(read(root, intentRef, undefined, singleLink), intent)) fail('Retained performance publication intent changed.');
  const completion = publicationCompletion(root, completionPath, intentRef,
    Boolean(targetStat && intent.ownershipVersion === 2));

  function isCompleted(owner) {
    try {
      const live = publicationCompletion(root, completionPath, intentRef);
      if (live && equal(live.ownership, owner.ref) && equal(live.receipt, expectedReceipt)) {
        evidenceIdentity(root, expectedReceipt);
        retainedTaskFile(root, selected, intentRef);
        retainedTaskFile(root, selected, owner.ref);
        return true;
      }
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error;
    }
    return false;
  }

  let publicationDialogue;
  function publicationChecks(reverified, owner, moveEvidence) {
    const currentPlayback = current.observed.playbackCustody;
    if (reverified !== current) currentPlayback?.followEngineDiscovery?.(reverified.observed.playbackCustody);
    function recheckRuntimeSources() {
      current.recheck();
      if (reverified !== current) reverified.recheck();
    }
    recheckRuntimeSources();
    const original = nativeAdapter.revalidatePublication(root, selected, reverified.state, reverified.packet.manifest,
      current.initialization, current.native.rigApproval, publicationDialogue, reverified.checkContactIssuance,
      currentPlayback);
    publicationDialogue ??= original?.revalidateDialogue;
    let observedAtCommit;
    function checkCommit() {
      const observe = reverified.observed.value;
      const recheck = rememberEvidence(root, [last.ref, last.value.evidence, reviewed, packet.verification, packet.evidence,
        observe.build, ...Object.values(observe.artifacts), observe.audioFile,
        selected.host + '/decisions/final-model', selected.host + '/state.json']);
      const latestDecision = latestRetainedDecision(root, selected, 'final-model', reverified.checkContactIssuance);
      if (!equal(last.ref, latestDecision?.ref)) fail('Model review changed while publishing performance.');
      runtimeReviewPacket(root, selected, reviewed.path);
      stagingFile(root, selected, packet.verification);
      const stateAtCommit = releaseState(root, selected, readSettledInitialization(root, selected).value);
      if (!equal(stateAtCommit, reverified.state)) {
        fields(stateAtCommit.brief, ['path', 'sha256'], [], 'retained performance brief identity');
        fail('Host performance state changed while publishing performance.');
      }
      const brief = retainedBrief(root, stateAtCommit, reverified.checkContactIssuance);
      observedAtCommit = withContactReadGuard(root, reverified.checkContactIssuance, () => {
        const observation = readRuntimeEvidence(root, selected, packet.evidence, brief.audio?.output);
        return observedRuntime(root, selected, observation, reverified.candidate, reverified.native, reverified.state, brief,
          currentPlayback);
      });
      const source = nativeAdapter.revalidatePublication(root, selected, stateAtCommit, reverified.packet.manifest,
        current.initialization, current.native.rigApproval, publicationDialogue, reverified.checkContactIssuance,
        observedAtCommit.playbackCustody);
      return () => {
        const checkSource = source?.prepareRecheck ? source.prepareRecheck() : undefined;
        if (!source?.prepareRecheck) source?.recheck();
        return () => {
          checkSource?.();
          recheckRuntimeSources();
          recheck();
        };
      };
    }
    function checkLedger() {
      const checkRecords = rememberEvidence(root, [intentRef, owner?.ref, completion && completionPath,
        owner && { path: recoveryIndexPath(selected, intent, owner) }],
        'The original publication ledger changed during final publication checks.');
      retainedTaskFile(root, selected, intentRef);
      if (owner) retainedTaskFile(root, selected, owner.ref);
      if (completion && !equal(publicationCompletion(root, completionPath, intentRef), completion))
        fail('The completed publication evidence changed.');
      if (owner && !equal(originalPublicationMove(root, selected, intent, owner), moveEvidence))
        fail('The original publication dispatch binding changed.');
      const dispatch = moveEvidence ? admittedMoveEvidence(root, selected, intent, owner, moveEvidence) : undefined;
      const authority = promotionGrant(root, selected, grant, destination, { ...reverified, observed: observedAtCommit }, last);
      return () => {
        checkRecords();
        dispatch?.recheck();
        authority.recheck();
      };
    }
    return { checkCommit, checkLedger };
  }

  async function finish(owner, state, moveEvidence, resuming = false) {
    if (!equal(owner.initialization, current.initialization))
      fail('The retained publication belongs to a different performance initialization.');
    if (!equal(owner.rigApproval, current.native.rigApproval))
      fail('The retained publication belongs to a different performance rig approval.');
    checkLibraryOverlap(projectFile(root, owner.stagePath), state.policy);
    cleanOwned(root, owner.stagePath, owner.stageOwner, owner.files, output);
    const reverified = await runtimeSubject(root, selected, nativeAdapter, packet.evidence, { requireProduction: true });
    if (!equal(packet, reverified.packet) || !equal(current.candidate.items, reverified.candidate.items)
        || !equal(current.initialization, reverified.initialization)
        || !equal(current.native.rigApproval, reverified.native.rigApproval)
        || !equal(state.policy, reverified.state.policy)) fail('Candidate or policy changed while publishing performance.');
    let newReceipt, rejectedAtCompletion = false;
    const receipt = publishedReceipt(root, selected, intent, owner, {
      isCompleted: () => isCompleted(owner), ...publicationChecks(reverified, owner, moveEvidence),
      retainedReceipt: previouslyReceipted, resuming, retainedWitness: witnessAtStart,
      onReceiptWitness(witnessed) { retainRecovery(intent, owner, moveEvidence, previouslyReceipted, witnessed); },
      onNewReceipt(issued) {
        newReceipt = issued;
        retainRecovery(intent, owner, moveEvidence, issued.snapshot, true);
      }
    });
    try {
      completePublication(root, completionPath, intent, owner, receipt, () => {
        newReceipt?.verify();
        publishedReceipt(root, selected, intent, owner, {
          recoverExistingOnly: true, ...publicationChecks(reverified, owner, moveEvidence)
        });
        newReceipt?.verify();
      }, () => { rejectedAtCompletion = true; });
    } catch (error) {
      if (rejectedAtCompletion && newReceipt && !isCompleted(owner)) newReceipt.discard();
      throw error;
    }
    return { promoted: true, destination, output, receipt };
  }

  if (targetStat) {
    if (!intentRef) fail('The runtime destination already exists.');
    const { owner: retained, requiresPhysicalOwner } = retainedPublicationOwner(root, ownershipFolder, intentRef, intent, targetStat);
    if (!retained && requiresPhysicalOwner) fail('The runtime destination differs from its retained physical publication ownership.');
    const retainedMove = retained ? originalPublicationMove(root, selected, intent, retained) : undefined;
    const historicalReceipt = previouslyReceipted
      && (!retained?.initialization || (current.native.rigApproval && !retained.rigApproval));
    if (completion || !retained || historicalReceipt) {
      if (completion && !equal(completion.ownership, retained?.ref))
        fail('The completed runtime destination differs from its retained directory ownership.');
      if ((retained?.dispatchBound || retained?.initialization) && !equal(retained.initialization, current.initialization))
        fail('The retained publication belongs to a different performance initialization.');
      if ((retained?.dispatchBound || retained?.rigApproval)
          && !equal(retained.rigApproval ?? null, current.native.rigApproval ?? null))
        fail('The retained publication belongs to a different performance rig approval.');
      const receipt = publishedReceipt(root, selected, intent, retained, {
        recoverExistingOnly: true, ...publicationChecks(current, retained, retainedMove),
        retainedReceipt: previouslyReceipted, retainedWitness: witnessAtStart
      });
      if (completion && !equal(completion.receipt, receipt)) fail('The completed publication receipt changed.');
      return { promoted: true, destination, output, receipt };
    }
    const { ref: attempt } = admittedMoveEvidence(root, selected, intent, retained, retainedMove);
    retainRecovery(intent, retained, attempt, previouslyReceipted);
    return finish(retained, current.state, attempt, true);
  }
  if (completion) fail('The completed runtime destination is no longer present.');
  if (previouslyReceipted || witnessAtStart || publicationReceiptWitnesses(root, expectedReceipt).length)
    fail('The retained publication receipt requires its original runtime destination to be restored.');
  const stagePath = path.posix.dirname(destination) + '/.performance-' + crypto.randomUUID();
  const stage = projectFile(root, stagePath);
  checkLibraryOverlap(stage, current.state.policy);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(projectFile(root, stagePath), { mode: 0o700 });
  const stageOwner = fileOwner(fileStat(stage));
  const files = {};
  const stagedOutput = output.map(file => ({ path: stagePath + '/' + path.posix.basename(file.path), sha256: file.sha256 }));
  try {
    voiceHandoff.assertNoProtectedVoiceReferences(root, current.candidate.items);
    for (const file of current.candidate.items) {
      const name = path.posix.basename(file.path);
      copyVerifiedSource(root, file, stagePath + '/' + name, stageOwner, owner => { files[name] = owner; }, current.checkContactIssuance);
    }
    checkInventory(root, stagePath, stagedOutput, 'Staged performance inventory changed before publication.',
      { directory: stageOwner, files }, true);
    const renewed = await runtimeSubject(root, selected, nativeAdapter, packet.evidence, { requireProduction: true });
    if (!equal(packet, renewed.packet) || !equal(current.candidate.items, renewed.candidate.items)
        || !equal(current.initialization, renewed.initialization)
        || !equal(current.native.rigApproval, renewed.native.rigApproval)) fail('Candidate changed while staging promotion.');
    promotionGrant(root, selected, grant, destination, renewed, last);
    if (!equal(last.ref, latestRetainedDecision(root, selected, 'final-model', current.checkContactIssuance)?.ref))
      fail('Model review changed while staging promotion.');
    retainedTaskFile(root, selected, last.value.evidence);
    runtimeReviewPacket(root, selected, reviewed.path);
    checkLibraryOverlap(projectFile(root, destination), renewed.state.policy);
    checkLibraryOverlap(projectFile(root, stagePath), renewed.state.policy);
    if (!intentRef) intentRef = write(root, intentPath, intent);
    const owner = { schemaVersion: 'hephaera-performance-publication-ownership/v2', intent: intentRef,
      directory: stageOwner, stagePath, stageOwner, files, initialization: current.initialization,
      ...(current.native.rigApproval && { rigApproval: current.native.rigApproval }), dispatchBound: true };
    fs.mkdirSync(projectFile(root, ownershipFolder), { recursive: true });
    if (fs.readdirSync(projectFile(root, ownershipFolder)).filter(name => ownerEntryName.test(name)).length >= 512)
      fail('The performance publication ownership history exceeded its bound.');
    owner.ref = write(root, ownershipFolder + '/' + crypto.randomUUID() + '.json', owner);
    setRuntimeDirectoryMode(root, stagePath, stageOwner);
    const checkStaged = checkInventory(root, stagePath, stagedOutput, 'Staged performance inventory changed before publication.', owner, true);
    if (typeof nativeAdapter.moveDirectory !== 'function') fail('An atomic no-replace directory mover is required for performance publication.');
    let attempt;
    const moved = await nativeAdapter.moveDirectory(root, selected, moveRequest('publish', stagePath, destination, stageOwner),
      renewed.state.policy, grant, { ownership: owner.ref, checkContactIssuance: renewed.checkContactIssuance,
        checkPlayback: renewed.observed.playbackCustody, record(launch) {
        const evidence = { ownership: owner.ref, ...launch };
        verifyMoveEvidence(root, selected, intent, owner, evidence);
        attempt = write(root, moveEvidencePath(owner), evidence);
        retainRecoveryIndex(root, selected, intent, owner, attempt);
        retainRecovery(intent, owner, attempt);
        const { checkCommit, checkLedger } = publicationChecks(renewed, owner, attempt);
        const prepareEvidence = checkCommit();
        const ledger = checkLedger();
        const checkEvidence = prepareEvidence();
        voiceHandoff.assertNoProtectedVoiceReferences(root, stagedOutput);
        checkEvidence();
        checkStaged();
        ledger();
      } });
    if (moved === 'destination-exists') fail('The runtime destination appeared during promotion.');
    if (!attempt) fail('The exact publication dispatch was not retained before the directory move.');
    admittedMoveEvidence(root, selected, intent, owner, attempt);
    const checkMoved = checkInventory(root, destination, output, 'Published performance inventory changed.', owner, true);
    // Engine discovery may have observed the private copy's package.json. Its
    // existing snapshot follows only the verified no-replace publication move.
    for (const [index, file] of stagedOutput.entries()) current.native.rebindMovedRuntimeFile?.(file.path, output[index].path);
    checkMoved();
    return finish(owner, renewed.state, attempt);
  } finally {
    cleanOwned(root, stagePath, stageOwner, files, output);
  }
}

async function run(operation, options, native) {
  const root = rootDirectory(options.root), selected = locationFromManifest(options.manifest);
  const initialization = selected.host + '/init-result.json';
  if (operation === 'promote' && fileStat(projectFile(root, selected.host + '/promotion')))
    return withReleaseLock(root, selected, () => promote(root, selected, options, native));
  if (!fs.existsSync(projectFile(root, initialization))) fail('Initialize the performance version before recording or publishing its evidence.');
  return withReleaseLock(root, selected, () => {
    if (operation === 'review') return review(root, selected, options, native);
    if (operation === 'record') return record(root, selected, options, native);
    return promote(root, selected, options, native);
  });
}

function latestRetainedDecision(root, selected, kind, checkContactIssuance) {
  const history = decisions(root, selected, kind);
  const last = history.at(-1);
  if (last?.value.verdict === 'pass') {
    if (history.some(item => item.pending)) fail('Retry the exact interrupted performance decision before using a passing review.');
    const observationsFingerprint = last.subject.observationsFingerprint ?? (last.packet ? priorObservationFingerprint(root, selected, last.packet)
      : rigObservationFingerprint(root, selected, last.subject.fingerprint));
    requireRevisedContent(root, selected, { ...last.subject, observationsFingerprint }, history, checkContactIssuance);
  }
  return last && { ref: last.ref, value: last.value };
}

function latest(root, selected, kind) {
  return latestRetainedDecision(root, selected, kind);
}

function assertRigRevision(root, selected, fingerprint) {
  const subject = { kind: 'rig', fingerprint, subject: 'rig/' + fingerprint,
    observationsFingerprint: rigObservationFingerprint(root, selected, fingerprint) };
  requireRevisedContent(root, selected, subject, decisions(root, selected, 'rig'));
}

// The session provides trusted model and worker invocations. Command arguments
// never select a caller-supplied executable or fabricate a tool receipt.
async function runReviewLoop(rootValue, initial, native, session) {
  const root = rootDirectory(rootValue), initialScope = locationFromManifest(initial.manifest);
  async function load(input) {
    const selected = locationFromManifest(input.manifest);
    if (selected.task !== initialScope.task || selected.asset !== initialScope.asset)
      fail('A performance review loop must stay with its original task and asset.');
    const kind = input.kind ?? initial.kind;
    if (kind && (!reviewKinds.includes(kind) || (kind === 'final-model') !== Boolean(input.runtimeEvidence)))
      fail('Select exactly one performance review stage with its applicable evidence.');
    const packet = await run('review', { root, manifest: input.manifest, kind, 'runtime-evidence': input.runtimeEvidence }, native);
    return { ...input, ...packet, selected };
  }
  let current = await load(initial);
  return modelReview.runReviewLoop({
    signal: session.signal,
    availableReviewers: candidate => session.availableReviewers(candidate),
    review: (candidate, profile) => session.review(candidate, profile),
    async record(receipt) {
      const document = { kind: current.kind, human: false, decision: receipt.verdict === 'pass' ? 'approved' : 'rejected',
        reviewer: receipt.reviewer.id, fingerprint: current.fingerprint, reason: 'Independent review ' + receipt.summary,
        reviewedRuntimePath: current.reviewedRuntimePath, modelReview: receipt };
      const sha256 = crypto.createHash('sha256').update(JSON.stringify(document, null, 2) + '\n').digest('hex');
      const name = current.selected.host + '/model-receipts/' + sha256 + '.json';
      if (fs.existsSync(projectFile(root, name))) retainedTaskFile(root, current.selected, { path: name, sha256 });
      else write(root, name, document);
      await run('record', { root, manifest: current.manifest, kind: current.kind, reviewer: receipt.reviewer.id, evidence: name }, native);
    },
    async currentSubject() { return (await load(current)).subject; },
    async currentCandidate() { return load(current); },
    async revise(candidate, receipt) {
      const corrected = await session.revise(candidate, receipt);
      const prior = taskFile(root, current.selected, current.manifest);
      const replacement = read(root, corrected.manifest);
      if (!equal(replacement.parentManifest, prior)) fail('A correction must retain the exact previous performance manifest.');
      const next = await load(corrected);
      if (next.kind !== current.kind) fail('A revision cannot switch which quality decision it is resolving.');
      requireContactRevision(current, next);
      if ((next.kind === 'final-model' || candidateKinds.includes(next.kind))
          && next.observationsFingerprint === current.observationsFingerprint)
        fail('An independent revision verdict requires changed candidate bytes or runtime observations.');
      current = next;
      return current;
    }
  }, current);
}

module.exports = { run, latest, portable, assertRigRevision, runReviewLoop };
