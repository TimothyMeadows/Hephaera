'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { boundedBytes } = require('./bubo-splat-adapter.cjs');
const { canonical } = require('./bubo-runtime.cjs');
const { assertNoProtectedVoiceReference } = require('./performance-voice-handoff.cjs');
const { SHA, equal, fail, fields, write, projectFile, evidenceIdentity, readEvidence, observeReceiptEvidence,
  reconcileInterruptedWrite } = require('./performance-pipeline.cjs');

const RESERVATION = 'hephaera-performance-initialization/v1';
const MANIFEST = 'bubo-performance-manifest/v1';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RECIPE_LIMIT = 262144;
const MANIFEST_LIMIT = 65536;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function entry(root, name) {
  return fs.lstatSync(projectFile(root, name), { throwIfNoEntry: false });
}

function validateReservation(selected, value) {
  fields(value, ['schemaVersion', 'hostState', 'nativeRecipe', 'scopeSha256', 'buildSha256'], [], 'initialization reservation');
  const prefix = selected.host + '/init-input-';
  const recipePath = value.nativeRecipe?.path;
  if (value.schemaVersion !== RESERVATION || value.hostState?.path !== selected.host + '/state.json'
      || typeof recipePath !== 'string' || !recipePath.startsWith(prefix) || !recipePath.endsWith('/recipe.json')
      || !UUID.test(recipePath.slice(prefix.length, -'/recipe.json'.length))
      || !SHA.test(value.scopeSha256 || '') || !SHA.test(value.buildSha256 || ''))
    fail('The initialization reservation does not identify the exact task version.');
  return value;
}

function readReservation(root, selected, name) {
  return validateReservation(selected, readEvidence(root, name));
}

function boundRecipe(root, selected, originalRecipe, expected, manifest, observe, manifestReadOptions) {
  const name = selected.host + '/init-reservation.json';
  observe?.(name);
  let exact = originalRecipe;
  if (expected !== undefined || entry(root, name)) {
    if (expected?.path !== name) fail('Initialized performance has no matching protected recipe reservation.');
    const reservation = readReservation(root, selected, expected);
    observe?.(reservation.hostState);
    observe?.(reservation.nativeRecipe);
    evidenceIdentity(root, reservation.hostState);
    if (reservation.nativeRecipe.sha256 !== originalRecipe.sha256) fail('The reserved native recipe differs from the approved input.');
    exact = evidenceIdentity(root, reservation.nativeRecipe, RECIPE_LIMIT);
  }
  if (manifest?.path !== selected.manifest) fail('Native performance manifest ownership changed.');
  const native = readEvidence(root, manifest, MANIFEST_LIMIT, manifestReadOptions);
  if (native.schemaVersion !== MANIFEST || !equal(native.recipe, exact))
    fail('The native performance manifest does not bind the exact admitted recipe.');
  return exact;
}

function snapshotRecipe(root, selected, source) {
  assertNoProtectedVoiceReference(root, source);
  const bytes = boundedBytes(projectFile(root, source.path), RECIPE_LIMIT, source.sha256, { singleLink: true });
  const directory = selected.host + '/init-input-' + crypto.randomUUID();
  fs.mkdirSync(projectFile(root, directory), { mode: 0o700 });
  const name = directory + '/recipe.json', file = projectFile(root, name);
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  return evidenceIdentity(root, { path: name, sha256: source.sha256 }, RECIPE_LIMIT);
}

function binding(state, basis, info) {
  const build = info.capability?.build;
  if (!build || !SHA.test(build.cliSha256 || '')) fail('An exact Bubo build is required to reserve initialization.');
  const scopeSha256 = digest(canonical(basis)), buildSha256 = digest(build);
  return { scopeSha256, buildSha256, initializationSha256: digest(canonical({ state, scopeSha256, buildSha256 })) };
}

function reserve(root, selected, state, sourceRecipe, binding, owner, { revalidateAdmission, admittedInputs, revalidatePolicy }) {
  const statePath = selected.host + '/state.json', name = selected.host + '/init-reservation.json';
  const currentInputs = () => {
    const verifyPolicy = revalidatePolicy?.();
    const verifyAdmission = revalidateAdmission?.();
    const verifyInputs = admittedInputs.verify();
    verifyAdmission?.();
    verifyPolicy?.();
    verifyInputs();
  };
  const writeRecord = (location, event, value) => write(root, location, value, publication => {
    currentInputs();
    const verifyOwner = owner.retainInitRecord(event, publication, value);
    return () => { currentInputs(); verifyOwner(); };
  });
  function recoverRecord(location, event, validate) {
    if (entry(root, location)?.nlink !== 2) return;
    currentInputs();
    const witness = owner.previousInitRecord(event);
    const verify = () => {
      currentInputs();
      witness.verify();
      validate(witness.value);
      witness.verify();
    };
    verify();
    reconcileInterruptedWrite(root, location, witness, witness.value, verify);
  }
  const verifyState = value => {
    if (!equal(value, state))
      fail('Retry initialization with the exact retained brief, actor, parent, engine and Bubo revision.');
  };
  const initiated = entry(root, statePath);
  const prior = owner.predecessor;
  if (entry(root, selected.host + '/init-result.json')) fail('Native performance version already exists.');
  if (initiated) {
    if (prior?.operation !== 'init' || prior.observation === 'completed')
      fail('The unfinished performance initialization has no recoverable operation claim.');
    recoverRecord(statePath, 'init-state-publication', verifyState);
    verifyState(readEvidence(root, statePath));
  } else {
    if (entry(root, selected.output) || entry(root, name)) fail('An unowned native performance version already exists.');
    writeRecord(statePath, 'init-state-publication', state);
  }
  const expected = {
    schemaVersion: RESERVATION, hostState: evidenceIdentity(root, statePath, undefined, true),
    scopeSha256: binding.scopeSha256, buildSha256: binding.buildSha256
  };
  if (entry(root, name)) {
    const verifyReservation = value => {
      const { nativeRecipe, ...retained } = validateReservation(selected, value);
      if (!equal(retained, expected) || nativeRecipe.sha256 !== sourceRecipe.sha256)
        fail('The protected initialization inputs, scope or exact native build changed. Retain this reservation.');
      evidenceIdentity(root, nativeRecipe, RECIPE_LIMIT);
    };
    recoverRecord(name, 'init-reservation-publication', verifyReservation);
    const reference = evidenceIdentity(root, name, undefined, true);
    const reservation = readEvidence(root, reference);
    verifyReservation(reservation);
    owner.retainInitReservation(reference);
    return { ...reservation, reference };
  }
  if (entry(root, selected.output)) fail('An unowned native performance version already exists.');
  const reservation = { ...expected, nativeRecipe: snapshotRecipe(root, selected, sourceRecipe) };
  const reference = writeRecord(name, 'init-reservation-publication', reservation);
  owner.retainInitReservation(reference);
  return { ...reservation, reference };
}

function matchingInitLaunch(root, selected, parentManifest, reservation, launch, contextForRequest) {
  const requestName = launch.request?.path, contextName = launch.context?.path;
  const prefix = selected.host + '/dispatch/perf-';
  if (typeof requestName !== 'string' || !requestName.startsWith(prefix) || !requestName.endsWith('/request.json')
      || !UUID.test(requestName.slice(prefix.length, -'/request.json'.length))
      || typeof contextName !== 'string' || !contextName.startsWith(path.posix.dirname(requestName) + '/'))
    fail('An earlier initialization launch escaped its exact dispatch.');
  const request = readEvidence(root, evidenceIdentity(root, launch.request));
  if (request.operation !== 'init') return false;
  const expectedRequest = { schemaVersion: 'bubo-performance-request/v1', operation: 'init',
    requestId: path.posix.basename(path.posix.dirname(requestName)), output: selected.output,
    recipe: reservation.nativeRecipe, ...(parentManifest && { parentManifest }) };
  const context = readEvidence(root, evidenceIdentity(root, launch.context));
  return equal(request, expectedRequest) && equal(context, contextForRequest(launch.request, reservation.nativeRecipe));
}

function pendingManifest(root, selected, admitted, parentManifest, reservation, owner, contextForRequest, observe) {
  const native = entry(root, selected.output);
  if (!native) return null;
  if (!native.isDirectory()) fail('The reserved native initialization path is occupied by a foreign file.');
  let approved;
  for (const launch of owner.initLaunches(reservation.reference)) {
    if (matchingInitLaunch(root, selected, parentManifest, reservation, launch, contextForRequest)) {
      approved = launch;
      break;
    }
  }
  if (!approved) fail('The native initialization output has no matching retired launch for this exact reservation.');
  const contents = fs.opendirSync(projectFile(root, selected.output));
  let count = 0;
  try {
    for (let child; (child = contents.readSync()) !== null;) {
      if (++count > 8192 || !child.isFile() || child.name !== 'manifest.json' && !/^\.init-[a-f0-9]{32}\.json$/.test(child.name))
        fail('The reserved native initialization directory contains unexpected entries.');
    }
  } finally { contents.closeSync(); }
  if (!entry(root, selected.manifest)) return null;

  const manifest = evidenceIdentity(root, selected.manifest, MANIFEST_LIMIT, true);
  validateManifest(root, selected, manifest, admitted.brief.mode, parentManifest, reservation);
  for (const ref of [approved.request, approved.context]) {
    observe(ref);
    evidenceIdentity(root, ref);
  }
  return { manifest, launch: approved };
}

function validateManifest(root, selected, manifest, mode, parentManifest, reservation) {
  if (manifest.path !== selected.manifest) fail('Native performance manifest ownership changed.');
  const data = fields(readEvidence(root, manifest, MANIFEST_LIMIT),
    ['schemaVersion', 'task', 'directory', 'mode', 'hostPolicySha256', 'runtimeBuildSha256', 'recipe'],
    ['parentManifest'], 'recovered native manifest');
  if (data.schemaVersion !== MANIFEST || data.task !== selected.task || data.directory !== selected.output
      || data.mode !== mode || !SHA.test(data.hostPolicySha256 || '')
      || data.runtimeBuildSha256 !== reservation.buildSha256 || !equal(data.parentManifest, parentManifest)
      || !equal(data.recipe, reservation.nativeRecipe))
    fail('The existing native manifest differs from the exact protected initialization.');
}

function recoverResult(root, selected, state, recipe, binding, owner, revalidateAdmission, admittedInputs, revalidatePolicy, contextForRequest) {
  const witness = owner.previousInitPublication();
  const result = fields(witness.result, ['manifest', 'requestId', 'reservation'],
    ['audioOutput', 'recoveredFrom', 'recoveredContext'], 'interrupted initialization result');
  const invalid = () => fail('The interrupted result differs from the exact reserved initialization.');
  if (result.manifest?.path !== selected.manifest || !equal(result.reservation, witness.reservation)
      || result.reservation?.path !== selected.host + '/init-reservation.json'
      || typeof result.requestId !== 'string' || !result.requestId.startsWith('perf-') || !UUID.test(result.requestId.slice(5)))
    invalid();

  const dispatch = selected.host + '/dispatch/' + result.requestId;
  if (witness.launch.request?.path !== dispatch + '/request.json'
      || typeof witness.launch.context?.path !== 'string' || !witness.launch.context.path.startsWith(dispatch + '/'))
    invalid();
  const observation = observeReceiptEvidence(root, 'The interrupted initialization evidence changed:');
  const observe = observation.observe;
  observe(result.reservation);
  const reservation = readReservation(root, selected, result.reservation);
  if (reservation.scopeSha256 !== binding.scopeSha256 || reservation.buildSha256 !== binding.buildSha256) invalid();
  observe(reservation.hostState);
  if (!equal(readEvidence(root, reservation.hostState), state)) invalid();
  observe(witness.launch.request);
  observe(witness.launch.context);
  const launch = readEvidence(root, witness.launch.request), context = readEvidence(root, witness.launch.context);
  if (launch.requestId !== result.requestId || context.task !== selected.task || context.roots?.state !== selected.output
      || !Array.isArray(context.references) || !context.references.some(item => item.path === witness.launch.request.path
        && item.sha256 === witness.launch.request.sha256 && item.kind === 'input')) invalid();
  if (result.recoveredFrom
      ? launch.operation !== 'validate' || !equal(launch.manifest, result.manifest)
      : launch.operation !== 'init' || launch.output !== selected.output || !equal(launch.recipe, reservation.nativeRecipe)) invalid();
  if (result.recoveredFrom) {
    const original = [...owner.initLaunches(result.reservation)].find(candidate => equal(candidate.request, result.recoveredFrom));
    if (!original || result.recoveredContext && !equal(original.context, result.recoveredContext)) invalid();
    observe(original.request);
    observe(original.context);
    if (!matchingInitLaunch(root, selected, state.parentManifest, reservation, original, contextForRequest)) invalid();
  } else if (result.recoveredContext) invalid();
  observe(result.manifest);
  boundRecipe(root, selected, recipe, result.reservation, result.manifest, observe);
  validateManifest(root, selected, result.manifest, state.mode, state.parentManifest, reservation);
  reconcileInterruptedWrite(root, selected.host + '/init-result.json', witness, result, () => {
    witness.verify();
    const verifyDiscovery = revalidatePolicy?.();
    const verifyAdmission = revalidateAdmission?.();
    const verifyInputs = admittedInputs.verify();
    const verifyResult = observation.verify();
    verifyAdmission?.();
    verifyDiscovery?.();
    verifyInputs();
    verifyResult();
  });
  return { manifest: result.manifest, mode: state.mode, stage: 'initialized' };
}

module.exports = { binding, reserve, boundRecipe, pendingManifest, recoverResult };
