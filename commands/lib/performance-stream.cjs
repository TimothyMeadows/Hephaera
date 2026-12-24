'use strict';

const path = require('node:path');
const { CACHE, SHA, projectFile, collect, collectPolicy, budgets, fields, equal, evidenceIdentity, currentExpiry, read, readEvidence, fail, admitDialogue,
  dialogueMetadataGuard, observeFiles, protectProducerMetadata } =
  require('./performance-pipeline.cjs');
const { assertDialogueMetadata } = require('./performance-voice-handoff.cjs');

const PURPOSE = 'model-to-performance-buffered-live';
const OPEN = 'bubo-buffered-live-open/v1';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SAMPLE = /^(0|[1-9][0-9]{0,18})$/;
const VOICE_LIMIT = 80 * 1024 * 1024;
const FACE_LIMIT = 16 * 1024 * 1024;

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + task;
  return { task, taskRoot, output: taskRoot + '/performance-stream', staging: taskRoot + '/performance-stream-staging',
    host: taskRoot + '/performance-stream-host' };
}

function admit(root, selected, selection, profile) {
  if (profile?.transport !== 'local-named-pipe' || typeof profile.endpointPrefix !== 'string'
      || !/^[a-z][a-z0-9-]{1,15}-$/.test(profile.endpointPrefix))
    fail('The verified runtime lacks the supported local prepared playback transport.');
  const scope = new Map(), add = collect(root, scope);
  protectProducerMetadata(root, selection);
  const selectionRef = add(selection, 'input', undefined, true);
  const supplied = fields(read(root, selectionRef), ['schemaVersion', 'open', 'audio', 'budgets'], ['engine'], 'buffered playback selection');
  if (supplied.schemaVersion !== 'hephaera-performance-buffered-selection/v1') fail('Select the versioned buffered playback profile.');
  const bounds = budgets(supplied.budgets);
  if (bounds.timeoutSeconds > 900) fail('Buffered playback is limited to a fifteen-minute host session.');
  protectProducerMetadata(root, supplied.open, supplied.audio?.output);
  const sessionFiles = observeFiles(root, 'Buffered playback session-open or admission evidence changed during dialogue admission.');
  sessionFiles.observe(supplied.open);
  const open = add(supplied.open);
  const value = fields(read(root, open), ['schemaVersion', 'optIn', 'ticket', 'wav', 'face', 'admission', 'playableStart', 'playableEnd', 'limits'],
    [], 'buffered playback open');
  const ticket = fields(value.ticket, ['session', 'generation'], [], 'buffered playback ticket');
  if (value.schemaVersion !== OPEN || value.optIn !== true || !UUID.test(ticket.session ?? '')
      || ticket.session === '00000000-0000-0000-0000-000000000000' || !Number.isSafeInteger(ticket.generation) || ticket.generation < 1
      || ![value.playableStart, value.playableEnd].every(position => typeof position === 'string' && SAMPLE.test(position))
      || BigInt(value.playableEnd) <= BigInt(value.playableStart))
    fail('Use an opted-in buffered take with a fresh session UUID and exact playable interval.');
  if (!equal(supplied.audio?.output, value.wav))
    fail('The buffered interval must belong to the selected authorized dialogue take.');
  for (const ref of [value.admission, value.face]) assertDialogueMetadata(ref, value.wav);
  const face = fields(value.face, ['path', 'sha256'], [], 'prepared face identity');
  projectFile(root, face.path);
  if (typeof face.sha256 !== 'string' || !SHA.test(face.sha256)) fail('A SHA-256 prepared face identity is required.');
  function guardMetadata(ref) {
    const name = typeof ref === 'string' ? ref : ref?.path;
    const physical = file => process.platform === 'win32' && typeof file === 'string' ? file.toLowerCase() : file;
    if (physical(name) === physical(face.path) || ref?.sha256 === face.sha256)
      fail('Prepared face data cannot supply buffered playback authorization or supporting metadata.');
  }
  guardMetadata(value.admission);
  guardMetadata(supplied.audio?.output);
  protectProducerMetadata(root, value.admission, value.wav);
  sessionFiles.observe(value.admission);
  const admission = add(value.admission, 'rights');
  const rejectAdmission = () => fail('Buffered playback needs a current grant for the exact face, WAV and playback interval.');
  function verifyAdmission(opened) {
    protectProducerMetadata(root, admission, value.wav);
    const grant = fields(read(root, admission), ['schemaVersion', 'task', 'purpose', 'authorized', 'expiresAt', 'wav', 'face', 'playableStart', 'playableEnd'],
      [], 'buffered playback authorization');
    if (grant.schemaVersion !== 'bubo-buffered-live-admission/v1' || grant.task !== selected.task || grant.purpose !== PURPOSE
        || grant.authorized !== true || !currentExpiry(grant.expiresAt) || !equal(grant.wav, opened.wav) || !equal(grant.face, opened.face)
        || grant.playableStart !== opened.playableStart || grant.playableEnd !== opened.playableEnd)
      rejectAdmission();
    return grant.expiresAt;
  }
  const initialExpiry = verifyAdmission(value);
  function assertSessionAuthority() {
    sessionFiles.verify();
    if (!currentExpiry(initialExpiry)) rejectAdmission();
  }
  const guardDialogue = dialogueMetadataGuard(root, value.wav);
  const dialogue = admitDialogue(root, selected.task, PURPOSE, supplied.audio, VOICE_LIMIT, assertSessionAuthority,
    ref => { guardMetadata(ref); guardDialogue(ref); });
  const { handoff } = dialogue;
  if (!equal(handoff.output, value.wav) || BigInt(value.playableEnd) > BigInt(handoff.playable.length))
    fail('The buffered interval must belong to the selected authorized dialogue take.');
  const { assertReadAuthority } = dialogue;
  function protectMetadata(ref) {
    guardMetadata(ref);
    protectProducerMetadata(root, ref, value.wav);
  }
  function addMetadata(ref, kind, limit, discovered) {
    assertReadAuthority();
    protectMetadata(ref);
    const identity = add(ref, kind, limit, discovered, { assertReadAuthority });
    protectMetadata(identity);
    assertReadAuthority();
    return identity;
  }
  const policy = collectPolicy(root, selected.task, supplied, null, addMetadata, protectMetadata,
    { assertReadAuthority, beforeDiscoveredRead: protectMetadata, checkDiscovered: protectMetadata });
  addMetadata(selected.taskRoot + '/TASK.md', 'policy', undefined, true);
  protectProducerMetadata(root, face, value.wav);
  add(face, 'input', FACE_LIMIT, false, { assertReadAuthority });
  dialogue.registerReferences((ref, ...args) => (equal(ref, handoff.output) ? add : addMetadata)(ref, ...args));
  assertSessionAuthority();
  function revalidateVoice() {
    protectProducerMetadata(root, open, value.wav);
    const expiresAt = verifyAdmission(read(root, open));
    dialogue.revalidateVoice();
    sessionFiles.verify();
    if (!currentExpiry(expiresAt)) rejectAdmission();
  }
  return { scope, policy, bounds, ticket, revalidateVoice, intervalLength: BigInt(value.playableEnd) - BigInt(value.playableStart),
    request: { optIn: true, open, endpoint: profile.endpointPrefix + ticket.session.replaceAll('-', '') } };
}

function checkedResult(root, selected, data, stream, requestRef, contextSha256, buildSha256) {
  if (typeof buildSha256 !== 'string' || !SHA.test(buildSha256))
    fail('Buffered playback requires the exact verified runtime build identity.');
  fields(data, ['stage', 'profile', 'terminal', 'evidence'], ['ticket', 'progress'], 'buffered playback result');
  const evidencePath = data.evidence?.path;
  const folder = typeof evidencePath === 'string' ? path.posix.dirname(evidencePath) : '';
  const prefix = selected.output + '/buffered-live/';
  if (data.stage !== 'buffered-session-ended' || data.profile !== 'prepared-mono-pcm'
      || !['closed', 'canceled', 'disconnected'].includes(data.terminal) || !folder.startsWith(prefix)
      || !/^[a-f0-9]{32}$/.test(folder.slice(prefix.length)) || evidencePath !== folder + '/outcome.json'
      || (data.terminal !== 'disconnected' || data.ticket !== undefined) && !equal(data.ticket, stream.ticket))
    fail('Buffered playback returned a different session or private evidence location.');
  if (data.ticket !== undefined) {
    const progress = fields(data.progress, ['queued', 'handedToPlayback', 'presented'], [], 'buffered playback progress');
    const positions = [progress.presented, progress.handedToPlayback, progress.queued, String(stream.intervalLength)];
    if (!positions.every((position, index) => typeof position === 'string' && SAMPLE.test(position)
        && (index === 0 || BigInt(positions[index - 1]) <= BigInt(position))))
      fail('Buffered playback returned invalid sample progress.');
    if (data.terminal === 'closed' && progress.presented !== String(stream.intervalLength))
      fail('Buffered playback closed before the exact playable endpoint.');
  } else if (data.progress !== undefined) fail('Unconnected buffered playback cannot report presented samples.');
  const evidence = evidenceIdentity(root, data.evidence);
  const outcome = readEvidence(root, evidence);
  if (outcome.started?.path !== folder + '/started.json')
    fail('Buffered playback start receipt escaped its allocated private evidence location.');
  const started = evidenceIdentity(root, outcome.started);
  const intent = readEvidence(root, started);
  if (outcome.schemaVersion !== 'bubo-buffered-live-outcome/v1' || outcome.terminal !== data.terminal
      || outcome.outcome?.terminal !== data.terminal || !equal(outcome.outcome.ticket, data.ticket)
      || !equal(outcome.outcome.progress, data.progress)
      || intent.schemaVersion !== 'bubo-buffered-live-attempt/v1' || !equal(intent.request, requestRef)
      || !equal(intent.open, stream.request.open) || !equal(intent.ticket, stream.ticket)
      || intent.hostContextSha256 !== contextSha256 || intent.runtimeBuildSha256 !== buildSha256)
    fail('Buffered playback closure does not bind the exact request, admitted take, protected context and runtime build.');
  return data;
}

module.exports = { locations, admit, checkedResult };
