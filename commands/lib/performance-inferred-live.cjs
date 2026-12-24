'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const speech = require('./performance-inference.cjs');
const { SHA, collect, currentExpiry, equal, evidenceIdentity, fail, fields, observeAuthorizations, projectFile,
  protectProducerMetadata, readEvidence } =
  require('./performance-pipeline.cjs');
const { assertDialogueMetadata, assertNoProtectedVoiceReference } = require('./performance-voice-handoff.cjs');

const PROFILE = speech.SPEECH_BACKEND;
const PURPOSE = 'model-to-performance-audio2face-live';
const OPEN = 'bubo-audio2face-live-open/v1';
const ADMISSION = 'bubo-audio2face-live-admission/v1';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TICK = /^(0|[1-9][0-9]{0,18})$/;
const ATTEMPT = /^[a-f0-9]{32}$/;
const CLAIM = /^claim-([a-f0-9]{32})\.json$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const CLAIM_LIMIT = 65_536;
const LEDGER_SCAN_LIMIT = 128;
const completedReservations = new Map();
const physical = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sameFile = (first, second) => !!first?.ino && first.ino === second?.ino && first.dev === second.dev;
const sameAllocation = (first, second) => sameFile(first, second) && first.birthtimeNs === second.birthtimeNs;
const sameSnapshot = (first, second) => sameAllocation(first, second)
  && ['mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(key => first[key] === second[key]);
const boundedClaim = snapshot => snapshot?.isFile() && snapshot.ino && snapshot.nlink === 1n
  && snapshot.size >= 2n && snapshot.size <= BigInt(CLAIM_LIMIT);

function reservationInventory(root, directory) {
  const entries = new Map();
  let ledger;
  try { ledger = fs.opendirSync(projectFile(root, directory)); }
  catch (error) {
    if (error.code === 'ENOENT') return entries;
    throw error;
  }
  try {
    let observed = 0;
    for (let entry = ledger.readSync(); entry; entry = ledger.readSync()) {
      if (++observed > LEDGER_SCAN_LIMIT) fail('The Audio2Face reservation ledger exceeds its entry bound.');
      const canonical = entry.name.toLowerCase();
      if (!CLAIM.test(canonical)) continue;
      const snapshot = physical(projectFile(root, directory + '/' + entry.name));
      // Case rules belong to the directory. Keep distinct alternate names
      // in the bounded inventory and use the canonical name for real aliases.
      const name = canonical !== entry.name && sameFile(snapshot, physical(projectFile(root, directory + '/' + canonical)))
        ? canonical : entry.name;
      if (!snapshot?.isFile() || !snapshot.ino || entries.size >= 16 || entries.has(name))
        fail('The Audio2Face reservation ledger has an invalid physical inventory.');
      entries.set(name, snapshot);
    }
    return entries;
  } finally { ledger.closeSync(); }
}

function cachedReservation(root, reference, snapshot) {
  const previous = completedReservations.get(projectFile(root, reference.path));
  return previous && sameSnapshot(previous.snapshot, snapshot) ? previous.requestId : undefined;
}

function rememberReservation(root, reference, snapshot, requestId) {
  const key = projectFile(root, reference.path);
  if (!sameSnapshot(snapshot, physical(key)))
    fail('The Audio2Face reservation changed during live closure verification.');
  completedReservations.delete(key);
  completedReservations.set(key, { snapshot, requestId });
  if (completedReservations.size > LEDGER_SCAN_LIMIT)
    completedReservations.delete(completedReservations.keys().next().value);
}

function admit(root, selected, selection, provider, runtimeRoots = []) {
  if (process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)
      || provider?.profile !== PROFILE || provider.operation !== 'stream' || provider.transport !== 'local-named-pipe'
      || provider.input !== 'authorized-completed-mono-wav' || typeof provider.endpointPrefix !== 'string'
      || !/^[a-z][a-z0-9-]{1,15}-$/.test(provider.endpointPrefix) || !provider.platformSupported)
    fail('The verified runtime lacks the local x64 Audio2Face live transport for this host.');

  const scope = new Map(), add = collect(root, scope), rights = observeAuthorizations(root);
  const authority = { assertReadAuthority: rights.verify };
  function addMetadata(ref, dialogue, kind = 'input', discovered = false) {
    protectProducerMetadata(root, ref, dialogue);
    rights.observe(ref);
    return add(ref, kind, undefined, discovered, authority);
  }
  const supplied = fields(readEvidence(root, addMetadata(selection, undefined, 'input', true), undefined, authority),
    ['schemaVersion', 'open', 'speechSelection'], [], 'incremental Audio2Face selection');
  if (supplied.schemaVersion !== 'hephaera-performance-inferred-live-selection/v1')
    fail('Select the versioned incremental Audio2Face profile.');

  const open = addMetadata(supplied.open);
  const value = fields(readEvidence(root, open, undefined, authority),
    ['schemaVersion', 'optIn', 'ticket', 'speech', 'rig', 'admission', 'limits'], [], 'Audio2Face live open');
  const ticket = fields(value.ticket, ['session', 'generation'], [], 'Audio2Face live ticket');
  if (value.schemaVersion !== OPEN || value.optIn !== true || !UUID.test(ticket.session ?? '')
      || ticket.session === '00000000-0000-0000-0000-000000000000' || !Number.isSafeInteger(ticket.generation) || ticket.generation < 1)
    fail('Use a fresh opted-in Audio2Face actor session.');
  if (value.speech?.backend !== undefined && value.speech.backend !== PROFILE)
    fail('Incremental Audio2Face requires the regression backend.');
  if (value.speech?.conditioning !== undefined)
    fail('Internal Audio2Emotion conditioning is only available for offline speech.');
  const openingSpeech = speech.requireLiveSpeech(value.speech);
  const admission = addMetadata(value.admission, openingSpeech.wav, 'rights');
  const grant = fields(readEvidence(root, admission, undefined, authority),
    ['schemaVersion', 'task', 'purpose', 'authorized', 'expiresAt', 'speech', 'rig'], [], 'Audio2Face live grant');
  if (grant.schemaVersion !== ADMISSION || grant.task !== selected.task || grant.purpose !== PURPOSE || grant.authorized !== true
      || !currentExpiry(grant.expiresAt) || !equal(grant.speech, openingSpeech) || !equal(grant.rig, value.rig))
    fail('Incremental Audio2Face requires a current grant binding the exact speech selection and rig.');
  rights.deadline(admission, grant.expiresAt);

  if (value.limits?.rate !== openingSpeech.clock.rate || value.limits?.audioChannels !== 1)
    fail('Incremental Audio2Face requires the exact authorized mono take and a bounded live session.');
  addMetadata(value.rig, openingSpeech.wav);
  const admitted = speech.admitSpeech(root, selected, { selection: supplied.speechSelection, purpose: PURPOSE,
    assertLiveAuthority: rights.verify, expectedLiveSpeech: openingSpeech, liveScope: scope, runtimeRoots });
  function revalidateRights() {
    rights.verify();
    admitted.revalidateRights();
  }
  function revalidateVoice() {
    revalidateRights();
    const verify = admitted.revalidateVoice();
    return () => {
      revalidateRights();
      verify?.();
    };
  }
  revalidateRights();
  const terminalClaim = provider.terminalClaim === true;
  const sourceFile = projectFile(root, admitted.speech.wav.path);
  const sourceIdentity = physical(sourceFile);
  if (!sourceIdentity?.isFile() || !sourceIdentity.ino || sourceIdentity.nlink !== 1n)
    fail('Incremental Audio2Face requires an exact physical WAV before recording the reservation boundary.');
  const reservationDirectory = speech.MEDIA_STATE + '/model-to-performance/audio2face/' + admitted.speech.wav.sha256;
  const priorReservations = terminalClaim ? reservationInventory(root, reservationDirectory) : undefined;
  revalidateRights();
  return { ...admitted, revalidateRights, revalidateVoice, ticket, terminalClaim, sourceFile, sourceIdentity,
    cooperativeStopEvidence: provider.cooperativeStopEvidence === true, reservationDirectory, priorReservations,
    intervalLength: admitted.speech.clock.length,
    request: { optIn: true, open, endpoint: provider.endpointPrefix + ticket.session.replaceAll('-', ''), profile: PROFILE } };
}

function readReservation(root, stream, reference, expectedFile, observe) {
  const assertReadAuthority = () => {
    stream.revalidateRights();
    const metadata = reference.sha256 ? reference : reference.path;
    assertDialogueMetadata(metadata, stream.speech.wav);
    assertNoProtectedVoiceReference(root, metadata);
    if (sameFile(expectedFile, stream.sourceIdentity) || sameFile(expectedFile, physical(stream.sourceFile)))
      fail('Incremental Audio2Face reservation aliases its selected WAV.');
    // A reported digest describes past bytes. Check current extent before
    // opening even an explicitly reported reference.
    if (expectedFile?.size === stream.sourceIdentity.size)
      fail('Selected dialogue audio cannot supply Audio2Face reservation metadata.');
  };
  assertReadAuthority();
  if (!boundedClaim(expectedFile))
    fail('Incremental Audio2Face reservation requires its bounded single-link document.');
  observe?.(reference);
  const file = projectFile(root, reference.path);
  let snapshot;
  try {
    snapshot = runtime.jsonWithIdentity(file, CLAIM_LIMIT, { singleLink: true, expectedFile, assertReadAuthority, maximumBytes: CLAIM_LIMIT });
  } catch (error) {
    if (error instanceof SyntaxError) fail('The Audio2Face reservation is incomplete or invalid.');
    throw error;
  }
  assertReadAuthority();
  if (reference.sha256 && snapshot.sha256 !== reference.sha256) fail('Incremental Audio2Face reservation changed after native closure.');
  if (!reference.sha256) {
    const identity = { path: reference.path, sha256: snapshot.sha256 };
    assertDialogueMetadata(identity, stream.speech.wav);
    assertNoProtectedVoiceReference(root, identity);
  }
  return fields(snapshot.value, ['task', 'attempt', 'requestId', 'wav', 'installation', 'terms', 'runtimeBuildSha256', 'reservedAt'],
    ['conditioning'], 'incremental Audio2Face reservation');
}

function requireCompletedReservation(root, stream, id, value) {
  const identity = ref => {
    fields(ref, ['path', 'sha256'], [], 'Audio2Face reservation reference');
    projectFile(root, ref.path);
    return typeof ref.sha256 === 'string' && SHA.test(ref.sha256);
  };
  if (typeof value.task !== 'string' || !ID.test(value.task) || typeof value.requestId !== 'string' || !ID.test(value.requestId)
      || typeof value.runtimeBuildSha256 !== 'string' || !SHA.test(value.runtimeBuildSha256)
      || typeof value.reservedAt !== 'string' || !Number.isFinite(Date.parse(value.reservedAt))
      || typeof value.attempt !== 'string' || !value.attempt.endsWith('/' + id)
      || !identity(value.wav) || value.wav.sha256 !== stream.speech.wav.sha256
      || !identity(value.installation) || !identity(value.terms))
    fail('A concurrent Audio2Face reservation differs from its take ledger identity.');
  projectFile(root, value.attempt);
  if (Object.hasOwn(value, 'conditioning')) {
    const conditioning = fields(value.conditioning, ['profile', 'installation', 'terms'], [], 'offline Audio2Face conditioning');
    if (conditioning.profile !== 'audio2emotion-v2.2' || !identity(conditioning.installation) || !identity(conditioning.terms))
      fail('A concurrent Audio2Face reservation has invalid offline conditioning.');
  }
}

function verifyUncharged(root, stream, outcome, attempt, requestId, observe) {
  const terminal = outcome.terminal === 'canceled' ? 'cancellation' : 'disconnection';
  const charged = () => fail('Charged incremental Audio2Face ' + terminal + ' requires its original reservation.');
  if (outcome.progress.handedToPlayback !== '0') charged();
  stream.revalidateRights();
  observe?.(stream.reservationDirectory);
  function requireAbsentAttempt() {
    if (attempt === undefined) return;
    const expected = stream.reservationDirectory + '/claim-' + attempt + '.json';
    observe?.(expected);
    if (physical(projectFile(root, expected))) charged();
  }
  requireAbsentAttempt();
  const current = reservationInventory(root, stream.reservationDirectory);
  for (const [name, previous] of stream.priorReservations) {
    const observed = current.get(name);
    // A different request can finish writing its already allocated claim
    // while this session starts. Its physical allocation must stay present.
    if (!sameAllocation(previous, observed))
      fail('The previous Audio2Face reservation inventory changed during live execution.');
  }
  // Bubo assigns a worker ID after the pipe opens. The shared take ledger
  // binds that ID to the exact protected request even if the outcome omits it.
  for (const [name, snapshot] of current) {
    const reference = { path: stream.reservationDirectory + '/' + name };
    observe?.(reference.path);
    // Bubo creates a claim path before completing its write. Only skip an
    // unchanged predecessor that this host already read as a complete claim.
    const known = cachedReservation(root, reference, snapshot);
    if (known !== undefined) {
      if (known === requestId) charged();
      continue;
    }
    const value = readReservation(root, stream, reference, snapshot);
    if (value.requestId === requestId) charged();
    requireCompletedReservation(root, stream, CLAIM.exec(name.toLowerCase())[1], value);
  }
  const confirmed = reservationInventory(root, stream.reservationDirectory);
  if (confirmed.size !== current.size || [...current].some(([name, prior]) => !sameSnapshot(prior, confirmed.get(name))))
    fail('The Audio2Face reservation inventory changed during live closure verification.');
  requireAbsentAttempt();
  stream.revalidateRights();
}

function verifyClaim(root, selected, stream, outcome, attempt, buildSha256, requestId, observe) {
  const { wav, installation, terms } = stream.speech;
  const expected = stream.reservationDirectory + '/claim-' + attempt + '.json';
  if (!Object.hasOwn(outcome, 'claim')) {
    if (stream.terminalClaim) {
      if (outcome.terminal === 'closed') fail('Incremental Audio2Face closure requires its original reservation.');
      verifyUncharged(root, stream, outcome, attempt, requestId, observe);
    }
    return;
  }
  const claim = fields(outcome.claim, ['path', 'sha256'], [], 'incremental Audio2Face reservation identity');
  if (attempt === undefined || claim.path !== expected || typeof claim.sha256 !== 'string'
      || !SHA.test(claim.sha256) || claim.sha256 === wav.sha256)
    fail('Incremental Audio2Face closure does not bind its exact reserved attempt.');

  stream.revalidateRights();
  const snapshot = physical(projectFile(root, expected));
  const value = readReservation(root, stream, claim, snapshot, observe);
  if (value.task !== selected.task || value.attempt !== outcome.workerAttempt || value.requestId !== requestId
      || !equal(value.wav, wav) || !equal(value.installation, installation) || !equal(value.terms, terms)
      || value.runtimeBuildSha256 !== buildSha256 || Object.hasOwn(value, 'conditioning'))
    fail('Incremental Audio2Face reservation differs from the protected attempt and speech selection.');
  requireCompletedReservation(root, stream, attempt, value);
  return () => rememberReservation(root, claim, snapshot, value.requestId);
}

function checkedResult(root, selected, data, stream, request, contextSha256, buildSha256, observe, requestId) {
  fields(data, ['stage', 'profile', 'terminal', 'ticket', 'progress', 'evidence', 'qualified'], [], 'incremental Audio2Face result');
  const name = data.evidence?.path;
  const folder = typeof name === 'string' ? path.posix.dirname(name) : '';
  const prefix = selected.output + '/audio2face/live/';
  if (data.stage !== 'inferred-session-ended' || data.profile !== PROFILE || data.qualified !== false
      || !['closed', 'canceled', 'disconnected'].includes(data.terminal) || !equal(data.ticket, stream.ticket)
      || !folder.startsWith(prefix) || !ATTEMPT.test(folder.slice(prefix.length)) || name !== folder + '/outcome.json')
    fail('Incremental Audio2Face returned a different session or private evidence location.');
  const progress = fields(data.progress, ['queued', 'handedToPlayback', 'presented'], [], 'incremental playback progress');
  const positions = [progress.presented, progress.handedToPlayback, progress.queued, stream.intervalLength];
  if (!positions.every((position, index) => typeof position === 'string' && TICK.test(position)
      && (index === 0 || BigInt(positions[index - 1]) <= BigInt(position)))
      || data.terminal === 'closed' && progress.presented !== stream.intervalLength)
    fail('Incremental Audio2Face returned invalid sample progress.');
  const authority = { assertReadAuthority: stream.revalidateRights };
  observe?.(data.evidence);
  const evidence = evidenceIdentity(root, data.evidence, undefined, false, authority);
  const outcome = fields(readEvidence(root, evidence, undefined, authority), ['schemaVersion', 'started', 'terminal', 'ticket', 'progress', 'finishedAt'],
    ['workerAttempt', 'claim', 'nativeStop'], 'incremental Audio2Face outcome');
  const attempts = selected.output + '/audio2face/attempts/';
  const hasWorker = typeof outcome.workerAttempt === 'string' && outcome.workerAttempt.startsWith(attempts)
    && ATTEMPT.test(outcome.workerAttempt.slice(attempts.length));
  if (outcome.schemaVersion !== 'bubo-audio2face-live-outcome/v1' || outcome.terminal !== data.terminal
      || !equal(outcome.ticket, stream.ticket) || !equal(outcome.progress, data.progress)
      || outcome.started?.path !== folder + '/started.json'
      || !hasWorker && (outcome.workerAttempt !== undefined || data.terminal !== 'disconnected' || progress.queued !== '0'))
    fail('Incremental Audio2Face closure does not bind the exact authorized session and worker attempt.');
  observe?.(outcome.started);
  const started = readEvidence(root, evidenceIdentity(root, outcome.started, undefined, false, authority), undefined, authority);
  if (started.schemaVersion !== 'bubo-audio2face-live-attempt/v1' || !equal(started.request, request)
      || !equal(started.open, stream.request.open) || !equal(started.ticket, stream.ticket)
      || started.hostContextSha256 !== contextSha256 || started.runtimeBuildSha256 !== buildSha256)
    fail('Incremental Audio2Face closure does not bind the exact protected request and runtime build.');
  if (Object.hasOwn(outcome, 'nativeStop')) {
    const stop = fields(outcome.nativeStop, ['guardianJobId', 'disposition'], [], 'incremental Audio2Face native stop');
    if (!stream.cooperativeStopEvidence || data.terminal !== 'canceled' || !hasWorker || !outcome.claim
        || typeof stop.guardianJobId !== 'string' || !ATTEMPT.test(stop.guardianJobId)
        || !['cooperative', 'forced-retirement'].includes(stop.disposition))
      fail('Incremental Audio2Face native stop does not bind an eligible charged cancellation.');
  }
  const commitReservation = verifyClaim(root, selected, stream, outcome, outcome.workerAttempt?.slice(attempts.length),
    buildSha256, requestId, observe);
  return { data, commitReservation };
}

module.exports = { PROFILE, admit, checkedResult };
