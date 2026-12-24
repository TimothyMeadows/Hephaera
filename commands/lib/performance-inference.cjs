'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const { CACHE, SHA, JSON_LIMIT, TRACK_LIMIT, collect, collectPolicy, budgets, fields, equal, evidenceIdentity, projectFile, currentExpiry,
  read, fail, admitDialogue, dialogueMetadataGuard, protectProducerMetadata, protectProducerInventory,
  observeAuthorizations, settleProducerControl } = require('./performance-pipeline.cjs');
const { assertNoProtectedVoiceReferences, assertDialogueMetadata, validatePlayableClock } = require('./performance-voice-handoff.cjs');

const SPEECH_BACKEND = 'audio2face-3d-regression';
const DIFFUSION_BACKEND = 'audio2face-3d-diffusion';
const CONDITIONING_PROFILE = 'audio2emotion-v2.2';
const CONDITIONING_RELEASE = 'ce1358310179ed7f6b6ea63fe4fa9de5694c1b87';
const CONDITIONING_SOURCE = '92eab06c234b78ee3d5efe4762d0ac198cf39e085f942fe8e1065120e3d411b7';
// The audited Audio2Face worker and conditioning installation schema share this SDK revision.
const AUDIO2FACE_SDK = '1ca0f02535ed774f5dbcd724a31cd486368dc783';
const CONDITIONING_FILE_LIMIT = 8 * 1024 * 1024 * 1024;
const CONDITIONING_DESCRIPTOR_LIMIT = 65_536;
const CONDITIONING_INSTALLATION = 'bubo-audio2emotion-installation/v1';
const CONDITIONING_TERMS = 'bubo-audio2emotion-terms/v1';
const speechProfiles = new Map([[SPEECH_BACKEND, 'regression'], [DIFFUSION_BACKEND, 'diffusion']]);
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

function verifyInferenceTool(root, tool, inventoryFiles) {
  if (inventoryFiles) assertNoProtectedVoiceReferences(root, inventoryFiles);
  const relative = path.relative(root, tool.path).split(path.sep).join('/');
  evidenceIdentity(root, { path: relative, sha256: tool.sha256 }, WORKER_LIMIT);
  return tool;
}

function isSpeechBackend(backend) {
  return speechProfiles.has(backend);
}

function supportedCadence(cadence) {
  const { numerator, denominator } = cadence ?? {};
  return Number.isInteger(numerator) && Number.isInteger(denominator) && denominator >= 1 && denominator <= 1001
    && numerator >= denominator && numerator <= 240000 && numerator <= 60 * denominator;
}

function diffusionIdentity(identityIndex) {
  return Number.isInteger(identityIndex) && identityIndex >= 0 && identityIndex <= 2;
}

function requireConditioningCapability(capability) {
  const declared = capability?.audio2FaceConditioning, schemas = capability?.schemaVersions;
  if (declared?.profile !== CONDITIONING_PROFILE || declared.operation !== 'speech' || declared.optIn !== true
      || declared.releaseRevision !== CONDITIONING_RELEASE || schemas?.audio2EmotionInstallation !== CONDITIONING_INSTALLATION
      || schemas?.audio2EmotionTerms !== CONDITIONING_TERMS)
    fail('The verified runtime does not advertise the exact optional offline Audio2Emotion v2.2 conditioning capability.');
}

function admitConditioning(root, selected, input, candidate, face, add, rights, historicalContext, { readOnly } = {}) {
  fields(candidate, ['profile', 'installation', 'terms'], [], 'offline Audio2Emotion selection');
  if (candidate.profile !== CONDITIONING_PROFILE) fail('Select the exact offline Audio2Emotion v2.2 profile.');
  fields(input.wav, ['path', 'sha256'], [], 'Audio2Emotion approved WAV identity');
  const validEnd = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
  if (!SHA.test(input.wav.sha256 || '') || input.playableStart !== '0' || input.playableEnd !== undefined && !validEnd(input.playableEnd))
    fail('Audio2Emotion requires the exact selected WAV and bounded playable sample interval.');
  const options = { assertReadAuthority: rights.verify };
  for (const [ref, kind] of [[candidate.installation, 'input'], [candidate.terms, 'rights']]) {
    fields(ref, ['path', 'sha256'], [], 'Audio2Emotion ' + kind + ' reference');
    protectProducerMetadata(root, ref, input.wav, { readOnly });
    if (historicalContext) {
      const matches = historicalContext.references.filter(item => item?.path === ref.path);
      if (matches.length !== 1 || !equal(matches[0], { ...ref, kind }))
        fail('Conditioning ancestry differs from its original protected ' + kind + ' reference.');
    }
    rights.observe(ref);
  }
  const terms = add(candidate.terms, 'rights', 65_536, false, options);
  const grant = fields(read(root, terms, 65_536, options), ['schemaVersion', 'task', 'purpose', 'releaseRevision', 'installation',
    'conditioningInstallation', 'model', 'sourceNetwork', 'license', 'wav', 'playableStart', 'playableEnd', 'expiresAt', 'authorized'],
  [], 'Audio2Emotion terms');
  if (grant.schemaVersion !== CONDITIONING_TERMS || grant.task !== selected.task || grant.purpose !== 'offline-audio2face-internal-conditioning'
      || grant.releaseRevision !== CONDITIONING_RELEASE || !equal(grant.installation, input.installation)
      || !equal(grant.conditioningInstallation, candidate.installation) || !equal(grant.wav, input.wav)
      || grant.playableStart !== input.playableStart || !validEnd(grant.playableEnd)
      || input.playableEnd !== undefined && grant.playableEnd !== input.playableEnd
      || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Current Audio2Emotion terms must bind the exact installations, WAV and playable interval for offline facial animation.');
  rights.deadline(terms, grant.expiresAt);
  const installation = add(candidate.installation, 'input', JSON_LIMIT, false, options);
  const model = fields(read(root, installation, JSON_LIMIT, options), ['schemaVersion', 'releaseRevision', 'sdkRevision',
    'target', 'toolRoot', 'model', 'sourceNetwork', 'license', 'files'], [], 'Audio2Emotion installation');
  if (model.schemaVersion !== CONDITIONING_INSTALLATION || model.releaseRevision !== CONDITIONING_RELEASE
      || model.sdkRevision !== AUDIO2FACE_SDK || model.sdkRevision !== face.sdkRevision
      || model.target !== face.target || !['win-x64', 'linux-x64'].includes(model.target) || typeof model.toolRoot !== 'string'
      || [face.toolRoot, selected.taskRoot, MEDIA_STATE, input.wav.path].some(folder => overlaps(root, folder, model.toolRoot))
      || historicalContext && !historicalContext.roots?.tools?.includes(model.toolRoot)
      || !equal(model.model, grant.model) || !equal(model.sourceNetwork, grant.sourceNetwork) || !equal(model.license, grant.license))
    fail('Audio2Emotion v2.2 requires its own exact closed model, installation and license.');
  const names = new Set(['LICENSE', 'model.json', 'model_config.json', 'network_info.json', 'network.onnx', 'network.trt']
    .map(name => model.toolRoot + '/' + name));
  if (!Array.isArray(model.files) || model.files.length !== names.size) fail('Audio2Emotion requires its exact six-file installation.');
  const inventory = new Map();
  for (const entry of model.files) {
    fields(entry, ['path', 'sha256'], [], 'Audio2Emotion installed file');
    if (!names.delete(entry.path) || !SHA.test(entry.sha256 || '')) fail('Audio2Emotion requires its exact six-file installation.');
    inventory.set(entry.path, entry);
  }
  if (!equal(model.model, inventory.get(model.toolRoot + '/model.json'))
      || !equal(model.license, inventory.get(model.toolRoot + '/LICENSE'))
      || !equal(model.sourceNetwork, inventory.get(model.toolRoot + '/network.onnx')) || model.sourceNetwork.sha256 !== CONDITIONING_SOURCE)
    fail('Audio2Emotion requires the exact v2.2 source network, local model and license.');
  rights.verify();
  rights.observe(model.toolRoot);
  const directory = fs.opendirSync(projectFile(root, model.toolRoot));
  try {
    let count = 0;
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      rights.verify();
      if (++count > inventory.size || !entry.isFile() || !inventory.has(model.toolRoot + '/' + entry.name))
        fail('Audio2Emotion conditioning contains an unexpected directory entry.');
    }
    if (count !== inventory.size) fail('Audio2Emotion conditioning is missing an exact required file.');
  } finally { directory.closeSync(); }
  for (const entry of model.files) rights.observe(entry);
  rights.verify();
  protectProducerInventory(root, model.files, { dialogue: input.wav, readOnly });
  rights.verify();
  for (const entry of model.files) {
    const limit = entry.path === model.model.path ? CONDITIONING_DESCRIPTOR_LIMIT : CONDITIONING_FILE_LIMIT;
    evidenceIdentity(root, entry, limit, false, options);
  }
  rights.verify();
  const selection = { profile: CONDITIONING_PROFILE, installation, terms };
  return { selection, model, playableEnd: grant.playableEnd, receipt: { ...selection, releaseRevision: CONDITIONING_RELEASE,
    model: model.model, sourceNetwork: model.sourceNetwork } };
}

function speechInventory(root, selected, backend, document, target) {
  const profile = speechProfiles.get(backend);
  const value = fields(document, ['schemaVersion', 'sdkRevision', 'target', 'profile', 'modelId', 'toolRoot',
    'worker', 'model', 'files', 'samplingRate'], ['identityIndex', 'cadence'], 'Audio2Face installation');
  // Bubo owns the specific SDK pin and verifies the byte inventory against it.
  if (value.schemaVersion !== 'bubo-audio2face-installation/v1' || !/^[a-f0-9]{40}$/.test(value.sdkRevision || '') || value.profile !== profile
      || !['win-x64', 'linux-x64'].includes(value.target) || target && value.target !== target
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value.modelId || '')
      || !Number.isInteger(value.samplingRate) || value.samplingRate < 8000 || value.samplingRate > 96000
      || typeof value.toolRoot !== 'string' || !Array.isArray(value.files) || value.files.length < 4 || value.files.length > 256)
    fail('Select an exact local installation of the pinned Audio2Face ' + profile + ' worker for this platform.');
  if (backend === DIFFUSION_BACKEND) {
    if (value.sdkRevision !== AUDIO2FACE_SDK) fail('Audio2Face diffusion requires the pinned SDK revision.');
    if (!diffusionIdentity(value.identityIndex) || !supportedCadence(value.cadence))
      fail('Audio2Face diffusion requires a selected identity and exact provider cadence.');
    fields(value.cadence, ['numerator', 'denominator'], [], 'Audio2Face diffusion cadence');
  } else if (value.identityIndex !== undefined || value.cadence !== undefined) {
    fail('Audio2Face regression uses its existing 60 Hz profile.');
  }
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
  const worker = fields(value.worker, ['path', 'sha256'], [], 'Audio2Face worker identity');
  const model = fields(value.model, ['path', 'sha256'], [], 'Audio2Face model identity');
  const filename = value.target === 'win-x64' ? 'bubo-audio2face.exe' : 'bubo-audio2face';
  if (typeof worker.path !== 'string' || path.posix.basename(worker.path) !== filename
      || typeof model.path !== 'string' || !model.path.endsWith('/model.json')
      || !equal(worker, refs.get(key(worker.path))) || !equal(model, refs.get(key(model.path))))
    fail('The exact Audio2Face model and worker must belong to the installed inventory.');
  return value;
}

function installedSpeech(root, installation, selected, supplied, add, { offline = false } = {}) {
  const backend = supplied.backend === undefined ? SPEECH_BACKEND : supplied.backend;
  if (!isSpeechBackend(backend)) fail('Select an explicitly supported Audio2Face speech backend.');
  const target = process.arch === 'x64' ? { win32: 'win-x64', linux: 'linux-x64' }[process.platform] : undefined;
  if (!offline && !target) fail('Audio2Face inference requires a supported Windows or Linux x64 host.');
  const value = speechInventory(root, selected, backend, read(root, installation), offline ? undefined : target);
  const { worker } = value;
  protectProducerInventory(root, value.files, { speechInstallation: installation, dialogue: supplied.audio?.output });
  const terms = add(supplied.terms, 'rights');
  const grant = fields(read(root, terms), ['schemaVersion', 'task', 'purpose', 'installation', 'modelId', 'expiresAt', 'authorized',
    'maximumAttempts'], [], 'Audio2Face terms');
  if (grant.schemaVersion !== 'bubo-audio2face-terms/v1' || grant.task !== selected.task || grant.purpose !== 'local-audio2face-inference'
      || !equal(grant.installation, installation) || grant.modelId !== value.modelId || grant.authorized !== true
      || !currentExpiry(grant.expiresAt) || !Number.isInteger(grant.maximumAttempts) || grant.maximumAttempts < 1 || grant.maximumAttempts > 16)
    fail('The installation terms must authorize this task, model, exact installation and finite attempt allowance.');
  const tool = verifyInferenceTool(root, { path: projectFile(root, worker.path), sha256: worker.sha256, kind: 'audio2face' });
  return { terms, expiresAt: grant.expiresAt, install: value, tool, toolRoot: value.toolRoot };
}

function requireLiveSpeech(value) {
  const sources = ['wav', 'authorization', 'installation', 'terms', 'map'];
  fields(value, [...sources, 'clock', 'playableStart', 'playableEnd'], [], 'authorized live speech');
  for (const role of sources) {
    const ref = fields(value[role], ['path', 'sha256'], [], 'authorized live speech ' + role + ' identity');
    if (typeof ref.path !== 'string' || !ref.path || typeof ref.sha256 !== 'string' || !SHA.test(ref.sha256))
      fail('Incremental Audio2Face requires exact authorized speech input identities.');
  }
  const clock = validatePlayableClock(value.clock);
  if (value.playableStart !== '0' || value.playableEnd !== clock.length)
    fail('Incremental Audio2Face requires the exact authorized mono take and playable interval.');
  return value;
}

function admitSpeech(root, selected, options, validateBackend) {
  if (typeof options.purpose !== 'string' || !options.purpose.trim() || options.purpose.length > 256 || options.purpose.includes('\0'))
    fail('Speech inference requires the approved bounded dialogue use purpose.');
  options.assertLiveAuthority?.();
  const references = options.liveScope ?? new Map(), add = collect(root, references);
  const expected = options.assertLiveAuthority || Object.hasOwn(options, 'expectedLiveSpeech')
    ? requireLiveSpeech(options.expectedLiveSpeech) : undefined;
  const liveAuthority = { assertReadAuthority: options.assertLiveAuthority };
  protectProducerMetadata(root, options.selection, expected?.wav);
  const selection = add(options.selection, 'input', JSON_LIMIT, true, liveAuthority);
  const supplied = fields(read(root, selection, JSON_LIMIT, liveAuthority),
    ['schemaVersion', 'audio', 'authorization', 'installation', 'terms', 'map', 'budgets'],
    ['backend', 'conditioning', 'localSelection', 'engine'], 'speech inference selection');
  const backend = supplied.backend === undefined ? SPEECH_BACKEND : supplied.backend;
  if (supplied.schemaVersion !== 'hephaera-performance-speech-selection/v1' || !isSpeechBackend(backend))
    fail('Select a supported versioned Audio2Face speech route.');
  if (expected && backend !== SPEECH_BACKEND) fail('Incremental Audio2Face requires the regression backend.');
  if (expected && supplied.conditioning !== undefined)
    fail('Internal Audio2Emotion conditioning is only available for offline speech.');
  validateBackend?.(backend, supplied.conditioning);
  if (expected) {
    if (!equal(expected.wav, supplied.audio?.output)
        || !['authorization', 'installation', 'terms', 'map'].every(role => equal(expected[role], supplied[role])))
      fail('Incremental Audio2Face requires the exact authorized mono take and playable interval.');
  }
  for (const ref of [supplied.authorization, supplied.terms, supplied.installation, supplied.map, supplied.localSelection])
    assertDialogueMetadata(ref, supplied.audio?.output);
  function addMetadata(ref, ...args) {
    protectProducerMetadata(root, ref, supplied.audio?.output);
    return add(ref, ...args);
  }
  for (const role of ['authorization', 'terms', 'installation', 'map'])
    protectProducerMetadata(root, supplied[role], supplied.audio?.output, { speechRole: role });
  const bounds = budgets(supplied.budgets);
  if (expected && bounds.timeoutSeconds > 900) fail('Incremental Audio2Face requires a bounded live session.');
  const protectPolicy = ref => protectProducerMetadata(root, ref, supplied.audio?.output);
  const policy = collectPolicy(root, selected.task, { selection: supplied.localSelection, engine: supplied.engine },
    backend, addMetadata, undefined, { beforeDiscoveredRead: protectPolicy, checkDiscovered: protectPolicy });
  addMetadata(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  const rights = observeAuthorizations(root);
  rights.observe(supplied.authorization);
  const authorization = add(supplied.authorization, 'rights');
  const grant = fields(read(root, authorization), ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'], [], 'speech analysis grant');
  if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== selected.task || grant.purpose !== 'model-to-performance'
      || grant.scope !== 'speech-analysis' || !equal(grant.source, supplied.audio?.output) || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Speech analysis requires a current grant for the exact authorized WAV take.');
  rights.deadline(authorization, grant.expiresAt);
  rights.observe(supplied.terms);
  rights.observe(supplied.installation);
  const installation = add(supplied.installation);
  const { terms, tool, toolRoot, install, expiresAt } = installedSpeech(root, installation, selected, supplied, add);
  rights.deadline(terms, expiresAt);
  const conditioningInput = { installation, wav: supplied.audio.output, playableStart: '0',
    playableEnd: supplied.audio.kind === 'VOICE' ? undefined : supplied.audio.playable?.length ?? null };
  const conditioning = supplied.conditioning !== undefined
    ? admitConditioning(root, selected, conditioningInput, supplied.conditioning, install, add, rights) : undefined;
  const map = add(supplied.map);
  const mapping = fields(read(root, map), ['schemaVersion', 'bindings'], [], 'Audio2Face channel mapping');
  if (mapping.schemaVersion !== 'bubo-audio2face-map/v1' || !Array.isArray(mapping.bindings) || !mapping.bindings.length || mapping.bindings.length > 512)
    fail('A bounded explicit Audio2Face channel mapping is required.');
  function verifyAuthority() {
    options.assertLiveAuthority?.();
    rights.verify();
  }
  const toolRoots = [toolRoot, ...(conditioning ? [conditioning.model.toolRoot] : [])];
  const protectedRoots = [selected.output, selected.host, selected.staging, MEDIA_STATE, ...toolRoots];
  function verifyContainedInput(file) {
    if (protectedRoots.some(scope => overlaps(root, scope, file)))
      fail('Inference inputs overlap mutable execution state or the immutable installation.');
  }
  if (options.runtimeRoots?.some(folder => protectedRoots
    .some(name => overlaps(root, folder, name))))
    fail((options.liveScope ? 'The inferred stream' : 'The local inference') + ' roots overlap the verified Bubo dependency.');
  function preflightDialogue(incoming) {
    const declared = new Map(references);
    for (const { file, kind } of incoming) {
      verifyContainedInput(file.path);
      const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      const prior = declared.get(key);
      if (prior && (prior.path !== file.path || prior.sha256 !== file.sha256 || prior.kind !== kind))
        fail('Conflicting performance input identity: ' + file.path);
      declared.set(key, { ...file, kind });
    }
  }
  if (options.liveScope) {
    for (const ref of references.values()) verifyContainedInput(ref.path);
  }
  const verifyClock = expected ? clock => {
    if (!equal(clock, expected.clock)) fail('Incremental Audio2Face requires the exact authorized mono take and playable interval.');
  } : conditioning && (clock => {
    if (clock.length !== conditioning.playableEnd) fail('The selected dialogue differs from the authorized Audio2Emotion playable take.');
  });
  const dialogue = admitDialogue(root, selected.task, options.purpose, supplied.audio, WAV_LIMIT, verifyAuthority,
    dialogueMetadataGuard(root, supplied.audio.output), verifyClock, options.liveScope ? preflightDialogue : undefined);
  const { handoff, revalidateVoice } = dialogue;
  dialogue.registerReferences(add);
  const revalidateRights = options.assertLiveAuthority || conditioning ? dialogue.assertReadAuthority : rights.verify;
  for (const item of references.values()) verifyContainedInput(item.path);
  const { output: wav, playable: clock } = handoff;
  return { scope: references, policy, bounds, tool, toolRoot, toolRoots, install, conditioning, mapping,
    inventoryFiles: [...install.files, ...(conditioning?.model.files ?? [])], revalidateVoice, revalidateRights,
    speech: { wav, authorization, installation, terms, map, clock, playableStart: '0', playableEnd: clock.length,
      ...(backend === DIFFUSION_BACKEND && { backend }), ...(conditioning && { conditioning: conditioning.selection }) } };
}

function isUnqualifiedSpeechResult(data) {
  return data.operation === 'speech' && data.stage === 'inferred-track' && data.qualified === false;
}

function matchesSpeechReceipt(receipt, input, track) {
  return receipt?.schemaVersion === 'bubo-performance-speech/v1' && receipt.backend === (input?.backend ?? SPEECH_BACKEND)
    && equal(receipt.track, track) && equal(receipt.original, input?.wav) && equal(receipt.clock, input?.clock)
    && equal(receipt.authorization, input?.authorization) && equal(receipt.terms, input?.terms)
    && equal(receipt.installation, input?.installation) && equal(receipt.map, input?.map)
    && receipt.playableStart === input?.playableStart && receipt.playableEnd === input?.playableEnd;
}

function matchesSpeechTrack(track, input) {
  return track?.schemaVersion === 'bubo-face-track/v1' && track.kind === 'speech' && equal(track.clock, input.clock);
}

function checkSpeechResult(root, selected, data, input, { observe, assertReadAuthority, install, conditioning, mapping } = {}) {
  fields(data, ['operation', 'stage', 'track', 'evidence', 'qualified'], [], 'Audio2Face result');
  const prefix = selected.output + '/audio2face/attempts/';
  const attempt = typeof data.track?.path === 'string' ? path.posix.dirname(data.track.path) : '';
  if (!isUnqualifiedSpeechResult(data) || !attempt.startsWith(prefix)
      || !/^[a-f0-9]{32}$/.test(attempt.slice(prefix.length)) || data.track.path !== attempt + '/speech-track.json'
      || data.evidence?.path !== attempt + '/receipt.json') fail('The Audio2Face result differs from its private attempt allocation.');
  observe?.(data.track);
  observe?.(data.evidence);
  const readOptions = { assertReadAuthority };
  const trackRef = evidenceIdentity(root, data.track, TRACK_LIMIT, false, readOptions);
  const evidence = evidenceIdentity(root, data.evidence, JSON_LIMIT, false, readOptions);
  const track = read(root, trackRef, TRACK_LIMIT, readOptions), receipt = read(root, evidence, JSON_LIMIT, readOptions);
  const backend = input.backend ?? SPEECH_BACKEND;
  if (!matchesSpeechTrack(track, input) || !matchesSpeechReceipt(receipt, input, trackRef))
    fail('The inferred track and receipt do not bind the approved take and complete selection.');
  if (backend === DIFFUSION_BACKEND) checkDiffusionReceipt(receipt, install);
  checkConditioningReceipt(receipt, conditioning, install);
  if (backend === DIFFUSION_BACKEND || conditioning) checkOptionalSpeechOutput(receipt, track, install, mapping);
  return data;
}

function checkDiffusionReceipt(receipt, install) {
  const cadence = receipt.frameRate, expected = install?.cadence;
  if (!diffusionIdentity(receipt.identityIndex) || receipt.identityIndex !== install?.identityIndex
      || receipt.sdkRevision !== AUDIO2FACE_SDK || receipt.sdkRevision !== install?.sdkRevision
      || !equal(receipt.model, install?.model) || !supportedCadence(cadence) || !supportedCadence(expected)
      || cadence.numerator * expected.denominator !== expected.numerator * cadence.denominator)
    fail('The diffusion speech receipt differs from the selected identity, SDK, model, terms or provider cadence.');
}

function checkConditioningReceipt(receipt, conditioning, install) {
  if (!equal(receipt.conditioning, conditioning?.receipt) || conditioning
      && (!equal(receipt.model, install.model) || receipt.sdkRevision !== install.sdkRevision))
    fail('The speech receipt differs from its exact offline Audio2Emotion conditioning selection.');
}

function speechTick(value) {
  return typeof value === 'string' && /^(0|-?[1-9][0-9]{0,18})$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value) : NaN;
}

function verifyCallbackKeys(keys, mayHold, clock, timing) {
  const { first, last, count, provider, numerator, denominator } = timing;
  const end = speechTick(clock.length), stride = provider * denominator;
  // NVIDIA indexes the provider frames on a rational sample grid and truncates
  // each absolute position. The first callback retains its unknown grid phase.
  const phaseAtEnd = (last - first) * numerator - count * stride;
  const firstPhase = Math.max(0, phaseAtEnd);
  const lastPhase = Math.min(numerator - 1, phaseAtEnd + numerator - 1);
  if (firstPhase > lastPhase) fail('Optional Audio2Face frame count differs from the signed callback span and cadence.');
  const toMaster = sample => Math.sign(sample) * Math.round(Math.abs(sample) * clock.rate / provider);
  function matches(emitted) {
    if (emitted < 1 || emitted > count) return false;
    let low = firstPhase, high = lastPhase;
    function constrain(index, accepts) {
      const offset = index * stride;
      const sample = first + Math.floor(offset / numerator);
      const boundary = numerator - offset % numerator;
      if (!accepts(toMaster(sample))) low = Math.max(low, boundary);
      if (!accepts(toMaster(sample + 1))) high = Math.min(high, boundary - 1);
      return low <= high;
    }
    for (let index = 0; index < emitted; index++) {
      const tick = speechTick(keys[index].tick);
      if (!constrain(index, time => time === tick)) return false;
    }
    // Bubo keeps starts through the endpoint. It can add one held sample at
    // the covered end and omit provider callbacks starting after playback.
    const final = speechTick(keys.at(-1).tick);
    return constrain(emitted, next => (emitted === count || next > end) && Math.min(end, next) === final);
  }
  if (!matches(keys.length) && !(mayHold && matches(keys.length - 1)))
    fail('Optional Audio2Face track keys differ from the admitted clock and cadence.');
}

function checkOptionalSpeechOutput(receipt, track, install, mapping) {
  fields(receipt, ['schemaVersion', 'backend', 'track', 'original', 'clock', 'installation', 'model', 'sdkRevision',
    'map', 'authorization', 'terms', 'claim', 'runtimeBuildSha256', 'playableStart', 'playableEnd', 'providerRate',
    'frameCount', 'frameRate', 'firstCallback', 'finalCallbackEnd', 'unmappedNames', 'resampler', 'filterDelay', 'timingQualification',
    ...(receipt.backend === DIFFUSION_BACKEND ? ['identityIndex'] : []), ...(receipt.conditioning ? ['conditioning'] : [])],
  ['callbacks'], 'optional Audio2Face speech receipt');
  fields(receipt.frameRate, ['numerator', 'denominator'], [], 'optional Audio2Face cadence');
  const expected = install?.cadence ?? { numerator: 60, denominator: 1 };
  const { numerator, denominator } = receipt.frameRate, provider = receipt.providerRate;
  if (!supportedCadence(receipt.frameRate) || !supportedCadence(expected)
      || numerator * expected.denominator !== expected.numerator * denominator || provider !== install?.samplingRate
      || !Number.isSafeInteger(provider) || provider < 8000 || provider > 96000
      || !Number.isSafeInteger(receipt.frameCount) || receipt.frameCount < 1 || receipt.frameCount > 24004
      || receipt.resampler !== 'centered-hann-sinc-v1' || receipt.filterDelay !== '0'
      || receipt.timingQualification !== 'needs-reviewed-visible-event-measurement'
      || typeof receipt.runtimeBuildSha256 !== 'string' || !SHA.test(receipt.runtimeBuildSha256) || !Array.isArray(receipt.unmappedNames)
      || receipt.unmappedNames.length > 512 || new Set(receipt.unmappedNames).size !== receipt.unmappedNames.length
      || !receipt.unmappedNames.every(name => typeof name === 'string' && /^(skin|tongue)\/[^\x00-\x1f\x7f]{1,128}$/.test(name)))
    fail('Optional Audio2Face receipt has invalid timing or solver metadata.');
  for (const ref of [receipt.claim, ...(receipt.callbacks === undefined ? [] : [receipt.callbacks])]) {
    fields(ref, ['path', 'sha256'], [], 'optional Audio2Face receipt reference');
    if (typeof ref.path !== 'string' || !ref.path || typeof ref.sha256 !== 'string' || !SHA.test(ref.sha256))
      fail('Optional Audio2Face receipt has invalid private reference metadata.');
  }
  fields(track, ['schemaVersion', 'kind', 'clock', 'channels'], [], 'optional Audio2Face track');
  const clock = validatePlayableClock(track.clock), end = speechTick(clock.length);
  const providerEnd = Math.ceil(end * provider / clock.rate), callbackFirst = speechTick(receipt.firstCallback);
  const callbackEnd = speechTick(receipt.finalCallbackEnd), interval = Math.ceil(provider * denominator / numerator);
  if (!Number.isSafeInteger(end) || end > clock.rate * 3600
      || !Number.isSafeInteger(callbackFirst) || !Number.isSafeInteger(callbackEnd)
      || callbackFirst < -30 * provider || callbackFirst > interval || callbackEnd <= callbackFirst
      || callbackEnd < providerEnd - interval || callbackEnd > providerEnd + 2 * interval)
    fail('Optional Audio2Face receipt has invalid signed callback timing.');
  const bindings = mapping?.bindings;
  if (!Array.isArray(bindings) || bindings.length < 1 || bindings.length > 256 || !Array.isArray(track.channels)
      || track.channels.length !== bindings.length)
    fail('Optional Audio2Face track requires its nonempty mapped channels.');
  const mapped = new Map(bindings.map(binding => [binding?.channel, binding?.neutral]));
  const normalized = value => Number.isFinite(value) && Math.abs(value) <= 1;
  let masterKeys, mayHold = true, totalKeys = 0;
  for (const channel of track.channels) {
    fields(channel, ['id', 'neutral', 'keys'], [], 'optional Audio2Face track channel');
    if (typeof channel.id !== 'string' || !/^(?=.{1,64}$)[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*(?![\s\S])/.test(channel.id)
        || !mapped.has(channel.id) || !normalized(channel.neutral) || channel.neutral !== mapped.get(channel.id)
        || !Array.isArray(channel.keys) || channel.keys.length < 1 || channel.keys.length > receipt.frameCount + 1
        || (masterKeys && channel.keys.length !== masterKeys.length))
      fail('Optional Audio2Face track requires unique bounded named channels and keys.');
    totalKeys += channel.keys.length;
    if (totalKeys > 600000) fail('Optional Audio2Face track exceeds its source key budget.');
    mapped.delete(channel.id);
    let previous;
    for (const [index, key] of channel.keys.entries()) {
      fields(key, ['tick', 'value'], [], 'optional Audio2Face track key');
      const tick = speechTick(key.tick);
      if (!Number.isSafeInteger(tick) || tick > end || !normalized(key.value)
          || index > 0 && tick <= previous
          || masterKeys && key.tick !== masterKeys[index].tick)
        fail('Optional Audio2Face track keys differ from the admitted clock and cadence.');
      previous = tick;
    }
    mayHold &&= channel.keys.length > 1 && channel.keys.at(-1).value === channel.keys.at(-2).value;
    masterKeys ??= channel.keys;
  }
  verifyCallbackKeys(masterKeys, mayHold, clock, {
    first: callbackFirst, last: callbackEnd, count: receipt.frameCount, provider, numerator, denominator
  });
}

const nativeReceiptPath = /^\.hephaera\/\.cache\/tasks\/([a-z0-9][a-z0-9_-]{0,63})\/performance-inference\/audio2face\/attempts\/([a-f0-9]{32})\/receipt\.json$/;
const nativeTrackPath = /^\.hephaera\/\.cache\/tasks\/[a-z0-9][a-z0-9_-]{0,63}\/performance-inference\/audio2face\/attempts\/[a-f0-9]{32}\/speech-track\.json$/i;
const requestIdentity = /^perf-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function isNativeSpeechTrackPath(name) {
  return typeof name === 'string' && nativeTrackPath.test(name);
}

function isNativeSpeechReceiptPath(name) {
  return typeof name === 'string' && nativeReceiptPath.test(name.toLowerCase());
}

function nativeProofPath(receipt) {
  const match = nativeReceiptPath.exec(receipt.path);
  if (!match) fail('Native speech ancestry must use a retained verified speech dispatch.');
  return locations(match[1]).host + '/verified-speech/' + match[2] + '.json';
}

function retainSpeech(write, root, data, prepared, launched, pinned, result) {
  return write(root, nativeProofPath(data.evidence), {
    schemaVersion: 'hephaera-performance-verified-speech/v1', requestId: prepared.requestId,
    request: prepared.requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 },
    pinned, result, evidence: data.evidence, track: data.track
  });
}

function verifySpeechDispatch(root, receiptRef, track, value, readOriginal, observe, { readOnly } = {}) {
  const proof = fields(value,
    ['schemaVersion', 'requestId', 'request', 'context', 'pinned', 'result', 'evidence', 'track'], [], 'verified speech dispatch');
  const producer = locations(nativeReceiptPath.exec(receiptRef.path)[1]);
  if (proof.schemaVersion !== 'hephaera-performance-verified-speech/v1' || !requestIdentity.test(proof.requestId || '')
      || !equal(proof.evidence, receiptRef) || !equal(proof.track, track)
      || proof.pinned?.apiVersion !== 2 || !/^[a-f0-9]{40}$/.test(proof.pinned?.revision || '') || !SHA.test(proof.pinned?.resourceCatalogSha256 || ''))
    fail('Native speech ancestry differs from its retained verified speech dispatch.');
  const dispatch = producer.host + '/dispatch/' + proof.requestId;
  const context = proof.context?.path;
  const contextSuffix = typeof context === 'string' && context.startsWith(dispatch + '/') ? context.slice(dispatch.length) : '';
  if (proof.request?.path !== dispatch + '/request.json'
      || !/^\/(?:host-context\.json|bubo-host\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/host-context\.json)$/.test(contextSuffix)
      || proof.result?.path !== dispatch + '/speech-result.json')
    fail('Native speech evidence points outside its verified dispatch.');
  settleProducerControl(root, proof.result.path, { readOnly });
  for (const ref of [proof.request, proof.context, proof.result]) observe?.(ref);
  const request = readOriginal(proof.request, 'review');
  const protectedContext = readOriginal(proof.context, 'review');
  const output = readOriginal(proof.result, 'review');
  const backend = request.speech?.backend === undefined ? SPEECH_BACKEND : request.speech.backend;
  if (request.schemaVersion !== 'bubo-performance-request/v1' || request.operation !== 'speech' || request.requestId !== proof.requestId
      || !isSpeechBackend(backend)
      || protectedContext.schemaVersion !== 'bubo-host-context/v1' || protectedContext.projectRoot !== root
      || protectedContext.task !== producer.task || protectedContext.roots?.state !== producer.output
      || protectedContext.roots?.mediaState !== MEDIA_STATE || protectedContext.policy?.pipeline !== 'LOCAL'
      || !isUnqualifiedSpeechResult(output) || output.requestId !== proof.requestId
      || !equal(output.evidence, receiptRef) || !equal(output.track, proof.track) || !equal(output.pinned, proof.pinned)
      || !Array.isArray(protectedContext.references))
    fail('Native speech ancestry differs from the verified take, request or protected context.');
  const { wav, installation, map, authorization, terms } = fields(request.speech,
    ['wav', 'installation', 'map', 'authorization', 'terms', 'clock', 'playableStart', 'playableEnd'], ['backend', 'conditioning'],
    'original protected speech selection');
  for (const ref of [installation, map, authorization, terms]) assertDialogueMetadata(ref, wav);
  for (const [kind, refs] of [['input', [proof.request, wav, installation, map]], ['rights', [authorization, terms]]]) {
    for (const file of refs) {
      fields(file, ['path', 'sha256'], [], 'original protected speech reference');
      const registered = protectedContext.references.filter(item => item?.path === file.path);
      if (registered.length !== 1 || !equal(registered[0], { ...file, kind }))
        fail('Native speech ancestry differs from its original protected ' + kind + ' reference.');
    }
  }
  return { producer, speech: request.speech, context: protectedContext };
}

function verifySpeechProducer(root, add, receiptRef, track, rights, { readOnly } = {}) {
  const proofPath = nativeProofPath(receiptRef);
  const readOptions = { assertReadAuthority: rights.verify };
  function readOriginal(ref, kind, limit = JSON_LIMIT) {
    return read(root, add(ref, kind, limit, false, readOptions), limit, readOptions);
  }
  settleProducerControl(root, proofPath, { readOnly });
  rights.observe(proofPath);
  let proofRef;
  try { proofRef = add(proofPath, 'review', JSON_LIMIT, true, readOptions); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fail('Native speech ancestry has no retained verified speech dispatch.');
  }
  const proof = read(root, proofRef, JSON_LIMIT, readOptions);
  const { producer, speech, context } = verifySpeechDispatch(root, receiptRef, track, proof, readOriginal, rights.observe, { readOnly });
  const { wav, installation, authorization, terms, conditioning: choice } = speech;
  const backend = speech.backend ?? SPEECH_BACKEND;
  for (const ref of [authorization, terms, installation]) rights.observe(ref);
  const grant = fields(readOriginal(authorization, 'rights', 65536),
    ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'], [], 'original speech-analysis grant');
  if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== producer.task
      || grant.purpose !== 'model-to-performance' || grant.scope !== 'speech-analysis'
      || !equal(grant.source, wav) || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Current Audio2Face producer authority must bind the exact task and WAV.');
  rights.deadline(authorization, grant.expiresAt);
  const policy = fields(readOriginal(terms, 'rights', 65536),
    ['schemaVersion', 'task', 'purpose', 'installation', 'modelId', 'expiresAt', 'authorized', 'maximumAttempts'], [], 'original speech terms');
  if (policy.schemaVersion !== 'bubo-audio2face-terms/v1' || policy.task !== producer.task || policy.purpose !== 'local-audio2face-inference'
      || !equal(policy.installation, installation) || policy.authorized !== true || !currentExpiry(policy.expiresAt)
      || !Number.isInteger(policy.maximumAttempts) || policy.maximumAttempts < 1 || policy.maximumAttempts > 16)
    fail('Current Audio2Face producer terms must bind the exact task and installation.');
  rights.deadline(terms, policy.expiresAt);
  const install = readOriginal(installation, 'input', 1048576);
  if (install.schemaVersion !== 'bubo-audio2face-installation/v1' || install.profile !== speechProfiles.get(backend) || install.modelId !== policy.modelId)
    fail('Current Audio2Face producer terms must cover the exact installed model.');
  if (backend === DIFFUSION_BACKEND && install.sdkRevision !== AUDIO2FACE_SDK)
    fail('Audio2Face diffusion requires the pinned SDK revision.');
  const conditioning = choice === undefined ? undefined : admitConditioning(root, producer, speech, choice, install, add, rights, context, { readOnly });
  rights.verify();
  return { speech, install, conditioning };
}

function readVerifiedSpeechReceipt(root, add, receiptRef, track, rights, options) {
  const { speech, install, conditioning } = verifySpeechProducer(root, add, receiptRef, track, rights, options);
  const readOptions = { assertReadAuthority: rights.verify };
  rights.observe(receiptRef);
  const verified = add(receiptRef, 'review', JSON_LIMIT, false, readOptions);
  const receipt = read(root, verified, JSON_LIMIT, readOptions);
  if (!matchesSpeechReceipt(receipt, speech, track))
    fail('Native speech ancestry differs from the verified take, request or protected context.');
  if (speech.backend === DIFFUSION_BACKEND) checkDiffusionReceipt(receipt, install);
  checkConditioningReceipt(receipt, conditioning, install);
  if (speech.backend === DIFFUSION_BACKEND || conditioning) {
    const mapping = read(root, add(speech.map, 'input', JSON_LIMIT, false, readOptions), JSON_LIMIT, readOptions);
    const samples = read(root, add(track, 'input', TRACK_LIMIT, false, readOptions), TRACK_LIMIT, readOptions);
    if (!matchesSpeechTrack(samples, speech))
      fail('Retained Audio2Face track schema, kind or clock differs from the exact approved take.');
    checkOptionalSpeechOutput(receipt, samples, install, mapping);
  }
  rights.verify();
  return receipt;
}

function isNativeTrack(root, reference, metadata = false, role, allowedInstallation, { readOnly, providerBundle } = {}) {
  let remainingEntries = 65536;
  function* entries(relative) {
    const folder = projectFile(root, relative);
    if (!fs.existsSync(folder)) return;
    const dir = fs.opendirSync(folder, { bufferSize: 32 });
    try {
      let count = 0;
      for (let entry; (entry = dir.readSync()) !== null;) {
        if (++count > 4096 || --remainingEntries < 0) fail('Retained native speech history exceeds its bound.');
        yield entry;
      }
    } finally { dir.closeSync(); }
  }

  const files = Array.isArray(reference) ? reference : [reference];
  const bundle = readOnly && providerBundle?.files === files && isSpeechBackend(providerBundle.backend);
  const paths = new Map(), hashes = new Map(), objects = new Map(), sizes = new Set(), pathOnlySizes = new Set();
  const pathKey = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
  const objectKey = stat => stat.dev + ':' + stat.ino;
  function index(map, key, file) {
    const entries = map.get(key) ?? [];
    entries.push(file);
    map.set(key, entries);
  }
  for (const file of files) {
    if (isNativeSpeechTrackPath(file.path) || metadata && /^\.hephaera\/\.cache\/tasks\/[^/]+\/performance-inference\/audio2face\/attempts\/[a-f\d]{32}\//i.test(file.path))
      return true;
    const target = projectFile(root, file.path);
    index(paths, pathKey(target), file);
    if (typeof file.sha256 === 'string') index(hashes, file.sha256, file);
    const identity = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!identity) continue;
    sizes.add(identity.size);
    if (identity.ino) index(objects, objectKey(identity), file);
    if (!file.sha256) pathOnlySizes.add(identity.size);
  }
  function matchesPrivate(ref, reusable = false, shareDigest = false) {
    if (typeof ref?.path !== 'string') return false;
    const matches = candidates => candidates?.some(file => !reusable || !equal(file, ref));
    if (!shareDigest && matches(hashes.get(ref.sha256))) return true;
    const original = projectFile(root, ref.path);
    if (matches(paths.get(pathKey(original)))) return true;
    const physical = fs.lstatSync(original, { bigint: true, throwIfNoEntry: false });
    return Boolean(physical && (physical.ino && matches(objects.get(objectKey(physical))) || pathOnlySizes.has(physical.size)));
  }
  for (const task of entries(CACHE + '/tasks')) {
    if (!task.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(task.name)) continue;
    const location = locations(task.name);
    const attempts = location.output + '/audio2face/attempts';
    const verified = location.host + '/verified-speech';
    const dispatch = location.host + '/dispatch';
    // A committed outcome can outlive the native attempt and still claim the
    // track bytes. A damaged outcome cannot clear that claim. Only the full
    // producer provenance and native receipt can authorize reuse.
    const dispatchTracks = new Map();
    const dispatchCustody = new Map();
    const unresolvedAttempts = new Set();
    for (const entry of entries(dispatch)) {
      if (!entry.isDirectory() || !requestIdentity.test(entry.name)) continue;
      const outcomePath = dispatch + '/' + entry.name + '/speech-result.json';
      if (!fs.existsSync(projectFile(root, outcomePath))) continue;
      settleProducerControl(root, outcomePath, { readOnly });
      const outcome = read(root, outcomePath);
      if (hashes.has(outcome?.track?.sha256)) return true;
      const ref = outcome?.track;
      const evidencePath = outcome?.evidence?.path;
      const canonicalReceipt = typeof evidencePath === 'string' && evidencePath.startsWith(attempts + '/') && nativeReceiptPath.test(evidencePath);
      if (metadata && canonicalReceipt && matchesPrivate(outcome.evidence)) return true;
      const canonicalTrack = typeof ref?.path === 'string' && ref.path.startsWith(attempts + '/') && nativeTrackPath.test(ref.path);
      if (outcome?.operation !== 'speech' || outcome.stage !== 'inferred-track' || outcome.requestId !== entry.name
          || !canonicalTrack || !canonicalReceipt || typeof ref?.sha256 !== 'string' || !SHA.test(ref.sha256)
          || outcome.qualified !== false || outcome.pinned?.apiVersion !== 2
          || !/^[a-f0-9]{40}$/.test(outcome.pinned.revision || '') || !SHA.test(outcome.pinned.resourceCatalogSha256 || '')
          || evidencePath !== path.posix.dirname(ref.path) + '/receipt.json' || !SHA.test(outcome.evidence.sha256 || '')) {
        if (canonicalTrack) unresolvedAttempts.add(ref.path);
        if (canonicalReceipt) unresolvedAttempts.add(path.posix.dirname(evidencePath) + '/speech-track.json');
        continue;
      }
      const candidateDigests = dispatchTracks.get(ref.path) ?? new Set();
      candidateDigests.add(ref.sha256);
      dispatchTracks.set(ref.path, candidateDigests);
      if (outcome.speechDispatch && !dispatchCustody.has(ref.path))
        dispatchCustody.set(ref.path, { ...outcome.speechDispatch, requestId: outcome.requestId, pinned: outcome.pinned,
          track: ref, evidence: outcome.evidence, schemaVersion: 'hephaera-performance-verified-speech/v1', outcomePath });
    }
    // Detect copies even when a native worker published the original track
    // before any dispatch evidence could be committed.
    const ids = new Set();
    for (const entry of entries(attempts)) if (/^[a-f0-9]{32}$/.test(entry.name)) ids.add(entry.name);
    for (const entry of entries(verified)) if (/^[a-f0-9]{32}\.json$/.test(entry.name)) ids.add(entry.name.slice(0, -5));
    for (const track of dispatchTracks.keys()) ids.add(path.posix.basename(path.posix.dirname(track)));
    for (const track of unresolvedAttempts) ids.add(path.posix.basename(path.posix.dirname(track)));
    for (const id of ids) {
      const trackPath = attempts + '/' + id + '/speech-track.json';
      const candidateDigests = dispatchTracks.get(trackPath) ?? new Set();
      // The host dispatch identifies the reserved bytes without opening the
      // producer's private native receipt during unrelated file-role checks.
      const hostReceipt = verified + '/' + id + '.json';
      settleProducerControl(root, hostReceipt, { readOnly });
      const proof = fs.existsSync(projectFile(root, hostReceipt)) ? read(root, hostReceipt) : undefined;
      if (proof?.track?.path === trackPath && hashes.has(proof.track.sha256)) return true;
      const physical = fs.lstatSync(projectFile(root, trackPath), { bigint: true, throwIfNoEntry: false });
      const receiptPath = path.posix.dirname(trackPath) + '/receipt.json';
      if (metadata && [trackPath, receiptPath, path.posix.dirname(trackPath) + '/receipt.pending.json']
        .some(name => matchesPrivate({ path: name }))) return true;
      const unresolved = !physical && (proof || candidateDigests.size !== 0 || unresolvedAttempts.has(trackPath)
        || fs.existsSync(projectFile(root, receiptPath)));
      const ambiguous = sizes.size > 0 && (sizes.has(physical?.size) || unresolved);
      if (!ambiguous && !metadata) continue;
      if (physical && (!physical.isFile() || physical.nlink !== 1n)) fail('Retained native speech track requires a regular single-link file.');
      if (ambiguous && unresolvedAttempts.has(trackPath)) return true;
      let verifiedDispatch;
      if (candidateDigests.size === 1 && candidateDigests.has(proof?.track?.sha256)
          && proof?.track?.path === trackPath && proof?.evidence?.path === receiptPath) {
        try {
          verifiedDispatch = verifySpeechDispatch(root, proof.evidence, proof.track, proof, ref => read(root, ref), undefined, { readOnly });
        } catch {
          // An absent, altered, or unlinked host record cannot clear equal-size private bytes.
        }
      }
      const retained = dispatchCustody.get(trackPath);
      if (!verifiedDispatch && retained && candidateDigests.size === 1 && candidateDigests.has(retained.track.sha256)) {
        const { outcomePath, ...linked } = retained;
        try {
          const result = evidenceIdentity(root, outcomePath, JSON_LIMIT, true);
          verifiedDispatch = verifySpeechDispatch(root, linked.evidence, linked.track, { ...linked, result },
            ref => read(root, ref), undefined, { readOnly });
        } catch {
          // Incomplete dispatches keep their unresolved track scope.
        }
      }
      const speech = verifiedDispatch?.speech;
      if (!speech && ambiguous) return true;
      if (!metadata || !speech) continue;
      if ([proof?.evidence, retained?.evidence, speech.wav].some(ref => matchesPrivate(ref))
          || ['installation', 'map'].some(key => matchesPrivate(speech[key], key === role))) return true;
      if (providerBundle && verifiedDispatch.context.references.some(ref =>
        ['input', 'rights', 'consent', 'review'].includes(ref?.kind) && matchesPrivate(ref))) return true;
      const installation = read(root, speech.installation, 1048576);
      if (installation.schemaVersion !== 'bubo-audio2face-installation/v1' || !Array.isArray(installation.files)
          || installation.files.length > 256) continue;
      // Only a complete, dispatch-bound provider inventory can identify a dependency
      // copied to a new bundle path. No other producer role shares this exception.
      const share = bundle && installation.files.some(ref => hashes.has(ref?.sha256));
      if (share) {
        try { speechInventory(root, verifiedDispatch.producer, speech.backend ?? SPEECH_BACKEND, installation); }
        catch { return true; }
      }
      const reusable = share || equal(allowedInstallation, speech.installation);
      if (installation.files.some(ref => matchesPrivate(ref, reusable, share))) return true;
    }
  }
  return false;
}

function rejectPrivateProducerMetadata(root, reference, role, options) {
  const file = typeof reference === 'string' ? { path: reference } : reference;
  if (isNativeTrack(root, file, true, role, undefined, options)) fail('A private native track cannot serve as performance metadata. Native producer artifacts require their declared role.');
}

function rejectPrivateProducerInventory(root, refs, allowedInstallation, options) {
  if (isNativeTrack(root, refs, true, undefined, allowedInstallation, options))
    fail('A private native Audio2Face artifact cannot serve as a provider inventory file.');
}

module.exports = { MEDIA_STATE, SPEECH_BACKEND, isSpeechBackend, requireConditioningCapability, locations, overlaps,
  installedSpeech, verifyInferenceTool, requireLiveSpeech, admitSpeech, checkSpeechResult,
  retainSpeech, readVerifiedSpeechReceipt, isNativeSpeechReceiptPath, isNativeSpeechTrackPath, isNativeTrack,
  rejectPrivateProducerMetadata, rejectPrivateProducerInventory };
