'use strict';

const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const voice = require('./performance-voice-handoff.cjs');
const { CACHE, SHA, JSON_LIMIT, TRACK_LIMIT, collect, collectPolicy, budgets, fields, equal, persistedIdentity, projectFile, currentExpiry,
  read, fail } = require('./performance-pipeline.cjs');

const SPEECH_BACKEND = 'audio2face-3d-regression';
const SDK_REVISION = '1ca0f02535ed774f5dbcd724a31cd486368dc783';
const MEDIA_STATE = CACHE + '/local-media/shared-state';
const WORKER_LIMIT = 256 * 1024 * 1024;
const WAV_LIMIT = 80 * 1024 * 1024;

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + task;
  return { task, taskRoot, output: taskRoot + '/performance-inference', staging: taskRoot + '/performance-inference-staging',
    host: taskRoot + '/performance-inference-host' };
}

function overlaps(root, left, right) {
  const a = projectFile(root, left), b = projectFile(root, right);
  return runtime.within(a, b) || runtime.within(b, a);
}

function installedSpeech(root, installation, selected, supplied, add) {
  const value = fields(read(root, installation), ['schemaVersion', 'sdkRevision', 'target', 'profile', 'modelId', 'toolRoot',
    'worker', 'model', 'files', 'samplingRate'], [], 'Audio2Face installation');
  const target = { win32: 'win-x64', linux: 'linux-x64' }[process.platform];
  if (value.schemaVersion !== 'bubo-audio2face-installation/v1' || value.sdkRevision !== SDK_REVISION || value.profile !== 'regression'
      || value.target !== target || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value.modelId || '')
      || !Number.isInteger(value.samplingRate) || value.samplingRate < 8000 || value.samplingRate > 96000
      || typeof value.toolRoot !== 'string' || !Array.isArray(value.files) || value.files.length < 4 || value.files.length > 256)
    fail('Select an exact local installation of the pinned Audio2Face regression worker for this platform.');
  for (const scope of [selected.taskRoot, MEDIA_STATE]) {
    if (overlaps(root, value.toolRoot, scope)) fail('The Audio2Face installation overlaps a private task or shared state root.');
  }
  const refs = new Map();
  const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  for (const entry of value.files) {
    fields(entry, ['path', 'sha256'], [], 'Audio2Face inventory entry');
    if (typeof entry.path !== 'string' || !entry.path.startsWith(value.toolRoot + '/') || !SHA.test(entry.sha256 || '') || refs.has(key(entry.path)))
      fail('The Audio2Face installation inventory contains repeated or out-of-root files.');
    projectFile(root, entry.path);
    refs.set(key(entry.path), entry);
  }
  const worker = persistedIdentity(root, value.worker, WORKER_LIMIT);
  fields(value.model, ['path', 'sha256'], [], 'Audio2Face model identity');
  const filename = process.platform === 'win32' ? 'bubo-audio2face.exe' : 'bubo-audio2face';
  if (path.posix.basename(worker.path) !== filename || !value.model.path?.endsWith('/model.json')
      || !equal(worker, refs.get(key(worker.path))) || !equal(value.model, refs.get(key(value.model.path))))
    fail('The exact Audio2Face model and worker must belong to the installed inventory.');
  const terms = add(supplied.terms, 'rights');
  const grant = fields(read(root, terms), ['schemaVersion', 'task', 'purpose', 'installation', 'modelId', 'expiresAt', 'authorized',
    'maximumAttempts'], [], 'Audio2Face terms');
  if (grant.schemaVersion !== 'bubo-audio2face-terms/v1' || grant.task !== selected.task || grant.purpose !== 'local-audio2face-inference'
      || !equal(grant.installation, installation) || grant.modelId !== value.modelId || grant.authorized !== true
      || !currentExpiry(grant.expiresAt) || !Number.isInteger(grant.maximumAttempts) || grant.maximumAttempts < 1 || grant.maximumAttempts > 16)
    fail('The installation terms must authorize this task, model, exact installation and finite attempt allowance.');
  return { terms, tool: { path: projectFile(root, worker.path), sha256: worker.sha256, kind: 'audio2face' }, toolRoot: value.toolRoot };
}

function admitSpeech(root, selected, options) {
  if (typeof options.purpose !== 'string' || !options.purpose.trim() || options.purpose.length > 256 || options.purpose.includes('\0'))
    fail('Speech inference requires the approved bounded dialogue use purpose.');
  const references = new Map(), add = collect(root, references);
  const selection = add(options.selection, 'input', JSON_LIMIT, true);
  const supplied = fields(read(root, selection), ['schemaVersion', 'backend', 'audio', 'authorization', 'installation', 'terms', 'map', 'budgets'],
    ['localSelection', 'engine'], 'speech inference selection');
  if (supplied.schemaVersion !== 'hephaera-performance-speech-selection/v1' || supplied.backend !== SPEECH_BACKEND)
    fail('Explicitly select the versioned Audio2Face regression speech route.');
  const bounds = budgets(supplied.budgets);
  const policy = collectPolicy(root, selected.task, { selection: supplied.localSelection, engine: supplied.engine }, supplied.backend, add);
  add(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  const authorization = add(supplied.authorization, 'rights');
  const grant = fields(read(root, authorization), ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'], [], 'speech analysis grant');
  if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== selected.task || grant.purpose !== 'model-to-performance'
      || grant.scope !== 'speech-analysis' || !equal(grant.source, supplied.audio?.output) || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Speech analysis requires a current grant for the exact authorized WAV take.');
  const installation = add(supplied.installation);
  const { terms, tool, toolRoot } = installedSpeech(root, installation, selected, supplied, add);
  const map = add(supplied.map);
  const mapping = fields(read(root, map), ['schemaVersion', 'bindings'], [], 'Audio2Face channel mapping');
  if (mapping.schemaVersion !== 'bubo-audio2face-map/v1' || !Array.isArray(mapping.bindings) || !mapping.bindings.length || mapping.bindings.length > 512)
    fail('A bounded explicit Audio2Face channel mapping is required.');
  const handoff = voice.admit(root, selected.task, options.purpose, supplied.audio, WAV_LIMIT);
  for (const ref of handoff.references) add(ref.file, ref.kind, ref.limit);
  for (const item of references.values()) {
    if ([selected.output, selected.host, selected.staging, MEDIA_STATE, toolRoot].some(scope => overlaps(root, scope, item.path)))
      fail('Inference inputs overlap mutable execution state or the immutable installation.');
  }
  const { output: wav, playable: clock } = handoff;
  return { scope: references, policy, bounds, tool, toolRoot,
    speech: { wav, authorization, installation, terms, map, clock, playableStart: '0', playableEnd: clock.length } };
}

function checkSpeechResult(root, selected, data, input) {
  fields(data, ['operation', 'stage', 'track', 'evidence', 'qualified'], [], 'Audio2Face result');
  const trackRef = persistedIdentity(root, data.track, TRACK_LIMIT), evidence = persistedIdentity(root, data.evidence);
  const prefix = selected.output + '/audio2face/attempts/';
  const attempt = path.posix.dirname(trackRef.path);
  if (data.operation !== 'speech' || data.stage !== 'inferred-track' || data.qualified !== false || !attempt.startsWith(prefix)
      || !/^[a-f0-9]{32}$/.test(attempt.slice(prefix.length)) || trackRef.path !== attempt + '/speech-track.json'
      || evidence.path !== attempt + '/receipt.json') fail('The Audio2Face result differs from its private attempt allocation.');
  const track = read(root, trackRef, TRACK_LIMIT), receipt = read(root, evidence);
  if (track.schemaVersion !== 'bubo-face-track/v1' || track.kind !== 'speech' || !equal(track.clock, input.clock)
      || receipt.schemaVersion !== 'bubo-performance-speech/v1' || receipt.backend !== SPEECH_BACKEND
      || !equal(receipt.track, trackRef) || !equal(receipt.original, input.wav) || !equal(receipt.clock, input.clock)
      || !equal(receipt.installation, input.installation) || !equal(receipt.map, input.map)
      || receipt.playableStart !== input.playableStart || receipt.playableEnd !== input.playableEnd)
    fail('The inferred track and receipt do not bind the approved take and complete selection.');
  return data;
}

module.exports = { MEDIA_STATE, SPEECH_BACKEND, locations, admitSpeech, checkSpeechResult };
