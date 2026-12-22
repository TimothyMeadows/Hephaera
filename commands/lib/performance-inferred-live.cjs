'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const speech = require('./performance-inference.cjs');
const { SHA, collect, currentExpiry, equal, evidenceIdentity, fail, fields, observeAuthorizations, projectFile, read, readEvidence } =
  require('./performance-pipeline.cjs');
const { assertNoProtectedVoiceReference } = require('./performance-voice-handoff.cjs');

const PROFILE = speech.SPEECH_BACKEND;
const PURPOSE = 'model-to-performance-audio2face-live';
const OPEN = 'bubo-audio2face-live-open/v1';
const ADMISSION = 'bubo-audio2face-live-admission/v1';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TICK = /^(0|[1-9][0-9]{0,18})$/;
const ATTEMPT = /^[a-f0-9]{32}$/;
const CLAIM_LIMIT = 65_536;
const physical = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sameFile = (first, second) => !!first?.ino && first.ino === second?.ino && first.dev === second.dev;

function admit(root, selected, selection, provider) {
  if (process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)
      || provider?.profile !== PROFILE || provider.operation !== 'stream' || provider.transport !== 'local-named-pipe'
      || provider.input !== 'authorized-completed-mono-wav' || typeof provider.endpointPrefix !== 'string'
      || !/^[a-z][a-z0-9-]{1,15}-$/.test(provider.endpointPrefix) || !provider.platformSupported)
    fail('The verified runtime lacks the local x64 Audio2Face live transport for this host.');

  const scope = new Map(), add = collect(root, scope), rights = observeAuthorizations(root);
  const supplied = fields(read(root, add(selection, 'input', undefined, true)),
    ['schemaVersion', 'open', 'speechSelection'], [], 'incremental Audio2Face selection');
  if (supplied.schemaVersion !== 'hephaera-performance-inferred-live-selection/v1')
    fail('Select the versioned incremental Audio2Face profile.');

  rights.observe(supplied.open);
  const open = add(supplied.open);
  const value = fields(read(root, open), ['schemaVersion', 'optIn', 'ticket', 'speech', 'rig', 'admission', 'limits'], [], 'Audio2Face live open');
  const ticket = fields(value.ticket, ['session', 'generation'], [], 'Audio2Face live ticket');
  if (value.schemaVersion !== OPEN || value.optIn !== true || !UUID.test(ticket.session ?? '')
      || ticket.session === '00000000-0000-0000-0000-000000000000' || !Number.isSafeInteger(ticket.generation) || ticket.generation < 1)
    fail('Use a fresh opted-in Audio2Face actor session.');
  rights.observe(value.admission);
  const admission = add(value.admission, 'rights');
  const grant = fields(read(root, admission), ['schemaVersion', 'task', 'purpose', 'authorized', 'expiresAt', 'speech', 'rig'], [], 'Audio2Face live grant');
  if (grant.schemaVersion !== ADMISSION || grant.task !== selected.task || grant.purpose !== PURPOSE || grant.authorized !== true
      || !currentExpiry(grant.expiresAt) || !equal(grant.speech, value.speech) || !equal(grant.rig, value.rig))
    fail('Incremental Audio2Face requires a current grant binding the exact speech selection and rig.');
  rights.deadline(admission, grant.expiresAt);
  add(value.rig, 'input', 1048576, false, { assertReadAuthority: rights.verify });
  rights.verify();

  const admitted = speech.admitSpeech(root, selected, { selection: supplied.speechSelection, purpose: PURPOSE,
    assertLiveAuthority: rights.verify });
  for (const ref of scope.values()) {
    if ([selected.output, selected.host, selected.staging, speech.MEDIA_STATE, admitted.toolRoot]
      .some(folder => speech.overlaps(root, folder, ref.path))) fail('Live inputs overlap mutable execution or installation roots.');
  }
  if (!equal(admitted.speech, value.speech) || value.limits?.rate !== admitted.speech.clock.rate || value.limits.audioChannels !== 1
      || admitted.bounds.timeoutSeconds > 900) fail('Incremental Audio2Face requires the exact authorized mono take and a bounded live session.');
  const merge = collect(root, admitted.scope);
  for (const { path: file, sha256, kind, limit } of scope.values()) {
    merge({ path: file, sha256 }, kind, limit, false, { assertReadAuthority: rights.verify });
  }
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
  const sourceIdentity = terminalClaim ? physical(sourceFile) : undefined;
  if (terminalClaim && (!sourceIdentity?.isFile() || !sourceIdentity.ino || sourceIdentity.nlink !== 1n))
    fail('Incremental Audio2Face requires an exact physical WAV before recording the reservation boundary.');
  return { ...admitted, revalidateRights, revalidateVoice, ticket, terminalClaim, sourceFile, sourceIdentity,
    intervalLength: admitted.speech.clock.length,
    request: { optIn: true, open, endpoint: provider.endpointPrefix + ticket.session.replaceAll('-', ''), profile: PROFILE } };
}

function verifyClaim(root, selected, stream, outcome, attempt, buildSha256, requestId, observe) {
  const { wav, installation, terms } = stream.speech;
  const expected = speech.MEDIA_STATE + '/model-to-performance/audio2face/' + wav.sha256 + '/claim-' + attempt + '.json';
  if (!Object.hasOwn(outcome, 'claim')) {
    if (stream.terminalClaim && attempt !== undefined && ['canceled', 'disconnected'].includes(outcome.terminal)) {
      stream.revalidateRights();
      if (outcome.progress.handedToPlayback !== '0' || physical(projectFile(root, expected))) {
        const terminal = outcome.terminal === 'canceled' ? 'cancellation' : 'disconnection';
        fail('Charged incremental Audio2Face ' + terminal + ' requires its original reservation.');
      }
    }
    if (stream.terminalClaim && outcome.terminal === 'closed') fail('Incremental Audio2Face closure requires its original reservation.');
    return;
  }
  const claim = fields(outcome.claim, ['path', 'sha256'], [], 'incremental Audio2Face reservation identity');
  if (attempt === undefined || claim.path !== expected || typeof claim.sha256 !== 'string'
      || !SHA.test(claim.sha256) || claim.sha256 === wav.sha256)
    fail('Incremental Audio2Face closure does not bind its exact reserved attempt.');

  stream.revalidateRights();
  const file = projectFile(root, expected), expectedFile = physical(file);
  const assertReadAuthority = () => {
    stream.revalidateRights();
    assertNoProtectedVoiceReference(root, claim);
    if (sameFile(expectedFile, stream.sourceIdentity) || sameFile(expectedFile, physical(stream.sourceFile)))
      fail('Incremental Audio2Face reservation aliases its selected WAV.');
  };
  assertReadAuthority();
  if (!expectedFile?.isFile() || !expectedFile.ino || expectedFile.nlink !== 1n
      || expectedFile.size < 2n || expectedFile.size > BigInt(CLAIM_LIMIT))
    fail('Incremental Audio2Face reservation requires its bounded single-link document.');
  observe?.(claim);
  const snapshot = runtime.jsonWithIdentity(file, CLAIM_LIMIT, { singleLink: true, expectedFile, assertReadAuthority, maximumBytes: CLAIM_LIMIT });
  assertReadAuthority();
  if (snapshot.sha256 !== claim.sha256) fail('Incremental Audio2Face reservation changed after native closure.');
  const value = fields(snapshot.value, ['task', 'attempt', 'requestId', 'wav', 'installation', 'terms', 'runtimeBuildSha256', 'reservedAt'],
    [], 'incremental Audio2Face reservation');
  if (value.task !== selected.task || value.attempt !== outcome.workerAttempt || value.requestId !== requestId
      || !equal(value.wav, wav) || !equal(value.installation, installation) || !equal(value.terms, terms)
      || value.runtimeBuildSha256 !== buildSha256)
    fail('Incremental Audio2Face reservation differs from the protected attempt and speech selection.');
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
    ['workerAttempt', 'claim'], 'incremental Audio2Face outcome');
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
  verifyClaim(root, selected, stream, outcome, outcome.workerAttempt?.slice(attempts.length), buildSha256, requestId, observe);
  return data;
}

module.exports = { PROFILE, admit, checkedResult };
