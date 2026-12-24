'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const { CACHE, SHA, JSON_LIMIT, TRACK_LIMIT, fields, equal, currentExpiry, collect, collectPolicy, budgets, evidenceIdentity,
  projectFile, read, fail, observeAuthorizations, protectProducerMetadata, protectProducerInventory,
  settleProducerControl } = require('./performance-pipeline.cjs');
const { MEDIA_STATE, locations, overlaps, verifyInferenceTool } = require('./performance-inference.cjs');
const nativePreparation = require('./performance-prepare-capture.cjs');

const backends = Object.freeze({ poses: 'gnm-head', capture: 'gnm-prediction' });
const ModelId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const SELECTION = 'hephaera-performance-gnm-selection/v1';
const CAPTURE = 'hephaera-performance-capture-preparation/v1';
const MB = 1024 * 1024;
const requestIdentity = /^perf-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const dispatchSchema = 'hephaera-performance-gnm-dispatch/v1';
const nativeTrackPath = /^\.hephaera\/\.cache\/tasks\/([a-z0-9][a-z0-9_-]{0,63})\/performance-inference\/gnm\/attempts\/([a-f0-9]{32})\/(track|worker-track)\.json$/i;
const nativeAttemptFile = /^\.hephaera\/\.cache\/tasks\/[a-z0-9][a-z0-9_-]{0,63}\/performance-inference\/gnm\/attempts\/[a-f0-9]{32}\//i;
const contextFile = /^(?:context\.json|bubo-host\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/host-context\.json)$/;
const proofName = 'gnm-provenance.json';
const originalTrackRequired = 'Use the original GNM track with its committed native provenance.';
const fixedPolicies = new Set(['STYLE.md', 'ENGINE.md', 'ARCHITECTURE.md']);

function isFixedPolicy(selected, name) {
  return fixedPolicies.has(name) || name === selected.taskRoot + '/TASK.md';
}

function physicalControl(stat) {
  if (!stat?.isFile() || stat.nlink !== 1n || !stat.ino) return undefined;
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size, stat.mode].map(String).join('/');
}

function installationDocument(root, ref, options) {
  return fields(read(root, ref, 8 * MB, options),
    ['schemaVersion', 'sourceRevision', 'target', 'backend', 'modelId', 'pythonVersion', 'toolRoot', 'python', 'sitePackages', 'notices', 'models', 'files'],
    ['glrPreset'], 'GNM installation');
}

function installation(root, supplied, capability, operation, add) {
  const ref = add(supplied.installation, 'input', 8 * MB);
  const install = installationDocument(root, ref);
  const { toolRoot } = install;
  if (install.schemaVersion !== 'bubo-gnm-installation/v1' || install.backend !== supplied.backend
      || !SHA40.test(install.sourceRevision || '') || install.sourceRevision !== capability.sourceRevision
      || install.target !== 'win-x64' || install.target !== capability.target || !ModelId.test(install.modelId || '')
      || !/^3\.12\.(0|[1-9][0-9]*)$/.test(install.pythonVersion || '') || typeof toolRoot !== 'string'
      || !Array.isArray(install.files) || install.files.length < 12 || install.files.length > 32768)
    fail('Select the exact pinned GNM backend and registered Windows x64 Python installation.');
  if ([CACHE + '/tasks', MEDIA_STATE].some(scope => overlaps(root, scope, toolRoot)))
    fail('The GNM installation overlaps task state or shared media state.');
  const entries = new Map();
  for (const file of install.files) {
    fields(file, ['path', 'sha256'], [], 'GNM installation inventory entry');
    if (typeof file.path !== 'string' || !file.path.startsWith(toolRoot + '/') || file.path.includes('\\') || file.path.includes('//')
        || !SHA.test(file.sha256 || '') || entries.has(file.path.toLowerCase()))
      fail('The GNM installation inventory contains repeated or out-of-root files.');
    runtime.syntax(file.path);
    entries.set(file.path.toLowerCase(), file);
  }
  function registered(value, suffix = '') {
    fields(value, ['path', 'sha256'], [], 'GNM installed file');
    if (typeof value.path !== 'string' || !value.path.endsWith(suffix) || !equal(value, entries.get(value.path.toLowerCase())))
      fail('The selected GNM executable, model or notices differ from the registered inventory.');
    projectFile(root, value.path);
  }
  registered(install.python, '/python.exe');
  registered(install.notices);
  fields(install.models, operation === 'poses' ? ['headBasis', 'mapper', 'decoder'] : ['headBasis', 'mapper', 'glr', 'gmr'], [], 'GNM installed model selection');
  registered(install.models.headBasis, '.npz');
  registered(install.models.mapper, '.tflite');
  if (operation === 'poses') {
    registered(install.models.decoder, '.npz');
    if (install.glrPreset !== undefined) fail('GNM Head does not select a capture preset.');
  } else {
    if (!['edge_xxs', 'vit_large'].includes(install.glrPreset)) fail('GNM Prediction requires a registered GLR preset.');
    for (const key of ['glr', 'gmr']) {
      const folder = install.models[key];
      if (typeof folder !== 'string' || !folder.startsWith(toolRoot + '/') || !entries.has((folder + '/metadata.json').toLowerCase()))
        fail('GNM Prediction needs separately inventoried GLR and GMR directories.');
      projectFile(root, folder);
    }
    if (install.models.glr.toLowerCase() === install.models.gmr.toLowerCase()) fail('GNM Prediction needs distinct GLR and GMR directories.');
  }
  const pythonHome = path.posix.dirname(install.python.path);
  if (typeof install.sitePackages !== 'string' || !install.sitePackages.startsWith(pythonHome + '/'))
    fail('GNM site packages must be inside the same standalone installation as Python.');
  projectFile(root, install.sitePackages);
  return { ref, install, toolRoot };
}

function currentTerms(root, terms, task, backend, modelId, registration, readOptions) {
  const covered = fields(read(root, terms, JSON_LIMIT, readOptions), ['schemaVersion', 'task', 'purpose', 'backend', 'modelId', 'installation', 'sharedState', 'expiresAt', 'authorized', 'maximumAttempts'],
    [], 'GNM installation terms');
  if (covered.schemaVersion !== 'bubo-gnm-terms/v1' || covered.task !== task || covered.purpose !== 'local-gnm-inference'
      || covered.backend !== backend || covered.modelId !== modelId || !equal(covered.installation, registration)
      || covered.sharedState !== MEDIA_STATE || covered.authorized !== true || !currentExpiry(covered.expiresAt)
      || !Number.isInteger(covered.maximumAttempts) || covered.maximumAttempts < 1 || covered.maximumAttempts > 16)
    fail('Current GNM terms must bind the exact local installation, shared state, task, and finite attempt allowance.');
  return covered.expiresAt;
}

function installedGnm(root, selected, value, capability, operation, add) {
  const admitted = installation(root, value, capability, operation, add);
  const terms = add(value.terms, 'rights');
  const expiresAt = currentTerms(root, terms, selected.task, value.backend, admitted.install.modelId, admitted.ref);
  const { python } = admitted.install;
  protectProducerInventory(root, admitted.install.files,
    { gnmInstallation: { reference: admitted.ref, files: admitted.install.files } });
  const tool = verifyInferenceTool(root, { path: projectFile(root, python.path), sha256: python.sha256, kind: 'python' });
  return { ...admitted, tool, terms, expiresAt };
}

function preparedCapture(root, selected, ref, capture, preparation, preset, clock, pinned, add, rights) {
  fields(capture, ['original', 'rgb', 'timeline', 'performer', 'accelerator', 'preset', 'minimumLandmarks', 'captureEyes', 'maximumGapMs'], [], 'prepared GNM capture');
  if (capture.preset !== preset || !['edge_xxs', 'vit_large'].includes(preset) || !ModelId.test(capture.performer || '')
      || !['cpu', 'gpu'].includes(capture.accelerator) || !Number.isInteger(capture.minimumLandmarks)
      || capture.minimumLandmarks < 364 || capture.minimumLandmarks > 729 || typeof capture.captureEyes !== 'boolean'
      || !Number.isInteger(capture.maximumGapMs) || capture.maximumGapMs < 0 || capture.maximumGapMs > 80)
    fail('Select one consented performer and the registered GNM capture preset and device.');
  const managed = [capture.rgb, capture.timeline].some(nativePreparation.ownsPath);
  if (managed && !nativePreparation.ownsHandoffPath(selected.task, preparation))
    fail('Managed capture inputs require their verified native preparation and current separate consent.');
  const prep = add(preparation, 'review', JSON_LIMIT, 'preparation');
  rights.verify();
  const evidence = read(root, prep, JSON_LIMIT, { assertReadAuthority: rights.verify });
  let original, expiresAt;
  if (evidence.schemaVersion === nativePreparation.HOST_RECEIPT) {
    const addManaged = (reference, kind, limit, _discovered, options) => add(reference, kind, limit, 'managedPreparation', options);
    expiresAt = nativePreparation.receive(root, selected.task, prep, evidence, capture, clock, pinned, addManaged, rights);
    original = addManaged(capture.original, 'input', 2 * 1024 * MB);
  } else {
    if (managed) fail('Managed capture inputs require their verified native preparation and current separate consent.');
    fields(evidence, ['schemaVersion', 'task', 'source', 'original', 'rgb', 'timeline', 'performer', 'decoder', 'evidence'],
      [], 'capture preparation evidence');
    if (evidence.schemaVersion !== CAPTURE || evidence.task !== selected.task || !equal(evidence.source, ref)
        || !equal(evidence.original, capture.original) || !equal(evidence.rgb, capture.rgb) || !equal(evidence.timeline, capture.timeline)
        || evidence.performer !== capture.performer || typeof evidence.decoder !== 'string' || !evidence.decoder.trim() || evidence.decoder.length > 256)
      fail('Prepared RGB and timeline must bind the consented original, performer and decoding evidence.');
    add(evidence.evidence, 'review', JSON_LIMIT, 'preparationEvidence');
    original = add(capture.original, 'input', 2 * 1024 * MB, 'original');
    add(capture.rgb, 'input', 512 * MB + 4096, 'rgb');
    add(capture.timeline, 'input', 2 * MB, 'timeline');
  }
  if (new Set([original.path, capture.rgb.path, capture.timeline.path].map(file => file.toLowerCase())).size !== 3
      || !['.mp4', '.mov', '.webm', '.mkv'].includes(path.posix.extname(original.path).toLowerCase())
      || !capture.rgb.path.endsWith('.npy') || !capture.timeline.path.endsWith('.json')) fail('Capture needs distinct approved video, RGB and timeline files.');
  return { reference: prep, expiresAt };
}

function noLaterThan(expiry, maximum) {
  const milliseconds = Date.parse(expiry) - Date.parse(maximum);
  if (milliseconds !== 0) return milliseconds < 0;
  // Bubo's DateTimeOffset can retain seven fractional digits. Preserve sub-millisecond ordering.
  const fraction = value => (value.match(/\.(\d{1,7})/)?.[1] ?? '').padEnd(7, '0');
  return fraction(expiry) <= fraction(maximum);
}

function sourcePacket(root, source, poses, readOptions) {
  const packet = fields(read(root, source, JSON_LIMIT, readOptions),
    ['schemaVersion', 'clock', 'bindings', poses ? 'pose' : 'capture'], [], 'GNM source');
  if (packet.schemaVersion !== 'bubo-gnm-source/v1' || !Array.isArray(packet.bindings) || packet.bindings.length < 1
      || packet.bindings.length > 68) fail('Select a versioned GNM source with a bounded semantic mapping.');
  fields(packet.clock, ['rate', 'length'], [], 'GNM clock');
  if (!Number.isInteger(packet.clock.rate) || packet.clock.rate < 1 || packet.clock.rate > 1_000_000_000
      || typeof packet.clock.length !== 'string' || !/^[1-9][0-9]{0,12}$/.test(packet.clock.length)
      || BigInt(packet.clock.length) > BigInt(packet.clock.rate) * 3600n) fail('Select the exact bounded GNM clock.');
  return packet;
}

function sourceGrant(root, authorization, task, poses, source, readOptions) {
  const grant = fields(read(root, authorization, JSON_LIMIT, readOptions), ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'],
    ['original', 'performer'], 'GNM source authority');
  if (grant.schemaVersion !== 'bubo-gnm-source-authorization/v1' || grant.task !== task || grant.purpose !== 'model-to-performance'
      || grant.scope !== (poses ? 'gnm-pose' : 'gnm-capture') || !equal(grant.source, source) || grant.authorized !== true)
    fail('GNM source authority must bind the exact task, scope and source.');
  return grant;
}

function assertCaptureGrant(grant, packet) {
  if (!equal(grant.original ?? null, packet.capture?.original ?? null) || !equal(grant.performer ?? null, packet.capture?.performer ?? null))
    fail('GNM consent does not cover the exact original or selected performer.');
}

function admitGnm(root, selected, options, operation, capability, pinned, priorControls = []) {
  const refs = new Map(), collectReference = collect(root, refs), controls = new Map();
  const protect = (reference, role, bindControl) => protectProducerMetadata(root, reference, undefined,
    role && { gnmRole: { role, task: selected.task, operation, bindControl } });
  const controlIdentity = name => physicalControl(fs.lstatSync(projectFile(root, name), { bigint: true, throwIfNoEntry: false }));
  function verifyControl(name, expected) {
    if (controlIdentity(name) !== expected) fail('The GNM dispatch control changed: ' + name);
  }
  function verifyControls() {
    for (const [name, control] of controls) verifyControl(name, control.physical);
  }
  function add(reference, kind, limit, discovered, role, readOptions) {
    const name = typeof reference === 'string' ? reference : reference?.path;
    const controlRole = role === 'selection' ? role : kind === 'policy' && isFixedPolicy(selected, name) ? 'policy' : undefined;
    const state = controlRole && controlIdentity(name);
    if (!state) {
      protect(reference, role);
      return collectReference(reference, kind, limit, discovered, readOptions);
    }
    const prior = priorControls.find(control => control.reference.path === name && control.physical === state);
    let input = prior && typeof reference === 'string' ? prior.reference : reference;
    protect(input, controlRole, expected => {
      if (typeof input !== 'string' && !equal(input, expected)) fail('The retained GNM control identities disagree: ' + name);
      input = expected;
    });
    const ref = collectReference(input, kind, limit, discovered, { assertReadAuthority: () => {
      readOptions?.assertReadAuthority?.();
      verifyControl(name, state);
    } });
    controls.set(name, { reference: ref, physical: state });
    return ref;
  }
  const selection = add(options.selection, 'input', JSON_LIMIT, true, 'selection');
  const value = fields(read(root, selection, JSON_LIMIT, { assertReadAuthority: verifyControls }),
    ['schemaVersion', 'backend', 'installation', 'terms', 'source', 'authorization', 'budgets'],
    ['localSelection', 'engine', 'capturePreparation'], 'GNM inference selection');
  if (value.schemaVersion !== SELECTION || value.backend !== backends[operation] || capability?.id !== value.backend
      || capability.operation !== operation || capability.sharedMediaState !== MEDIA_STATE)
    fail('Select the advertised GNM backend, operation and canonical shared media state.');
  const bounds = budgets(value.budgets);
  if (!bounds.maxPrivateBytes || bounds.maxLogBytes < 1024) fail('GNM needs a finite private-memory ceiling and at least 1024 log bytes.');
  const policy = collectPolicy(root, selected.task, { selection: value.localSelection, engine: value.engine }, value.backend, add,
    undefined, { beforeDiscoveredRead: protect, assertReadAuthority: verifyControls });
  add(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  const poses = operation === 'poses';
  const rights = observeAuthorizations(root);
  protect(value.authorization, 'authorization');
  rights.observe(value.authorization);
  const authorization = collectReference(value.authorization, poses ? 'rights' : 'consent');
  const grant = sourceGrant(root, authorization, selected.task, poses, value.source);
  if (!currentExpiry(grant.expiresAt)) fail('Current GNM source authority must bind the exact task, scope and source.');
  rights.deadline(authorization, grant.expiresAt);
  protect(value.terms, 'terms');
  rights.observe(value.terms);
  const addInstallation = (reference, kind, limit) => add(reference, kind, limit, false, kind === 'rights' ? 'terms' : 'installation');
  const { ref: registration, install, tool, toolRoot, terms, expiresAt } = installedGnm(root, selected, value, capability, operation, addInstallation);
  rights.deadline(terms, expiresAt);
  if (value.capturePreparation !== undefined) {
    if (poses) fail('GNM Head does not accept capture evidence.');
    protect(value.capturePreparation, 'preparation');
  }
  function addAuthorized(reference, kind, limit, role, options) {
    rights.verify();
    const specific = options?.assertReadAuthority;
    const assertReadAuthority = specific && specific !== rights.verify ? () => {
      rights.verify();
      specific();
    } : rights.verify;
    return add(reference, kind, limit, false, role, { ...options, assertReadAuthority });
  }
  const source = addAuthorized(value.source, 'input', JSON_LIMIT, 'source');
  rights.verify();
  const packet = sourcePacket(root, source, poses, { assertReadAuthority: rights.verify });
  assertCaptureGrant(grant, packet);
  const preparation = poses ? undefined : preparedCapture(root, selected, source, packet.capture, value.capturePreparation,
    install.glrPreset, packet.clock, pinned, addAuthorized, rights);
  if (preparation?.expiresAt && ![grant.expiresAt, expiresAt].some(deadline => noLaterThan(deadline, preparation.expiresAt)))
    fail('The native GNM authority deadline must be no later than the approved capture preparation expiry.');
  for (const item of refs.values()) {
    if ([selected.output, selected.host, selected.staging, MEDIA_STATE, toolRoot].some(scope => overlaps(root, scope, item.path)))
      fail('Inference inputs overlap mutable execution state or the immutable installation.');
  }
  return { scope: refs, policy, bounds, tool, toolRoot, inventoryFiles: install.files, preparation: preparation?.reference, revalidateRights: rights.verify,
    controls: [...controls.values()], verifyControls,
    clock: packet.clock, original: poses ? source : packet.capture.original,
    gnm: { backend: value.backend, installation: registration, terms, source, authorization } };
}

function gnmResultEvidence(root, selected, operation, data, admitted, capability, { historical = false, observe } = {}) {
  fields(data, ['operation', 'stage', 'track', 'evidence', 'qualified'], [], 'GNM result');
  const prefix = selected.output + '/gnm/attempts/';
  const attempt = typeof data.track?.path === 'string' ? path.posix.dirname(data.track.path) : '';
  if (data.operation !== operation || data.stage !== 'inferred-track' || data.qualified !== false || !attempt.startsWith(prefix)
      || !/^[a-f0-9]{32}$/.test(attempt.slice(prefix.length)) || data.track.path !== attempt + '/track.json' || data.evidence?.path !== attempt + '/receipt.json')
    fail('The GNM result differs from its allocated private attempt.');
  observe?.(data.track);
  observe?.(data.evidence);
  const verifyRights = admitted.revalidateRights;
  const readOptions = { assertReadAuthority: verifyRights };
  const track = evidenceIdentity(root, data.track, TRACK_LIMIT, false, readOptions);
  const evidence = evidenceIdentity(root, data.evidence, JSON_LIMIT, false, readOptions);
  const receipt = read(root, evidence, JSON_LIMIT, readOptions);
  const canonical = read(root, track, TRACK_LIMIT, readOptions), request = admitted.gnm;
  if (canonical.schemaVersion !== 'bubo-face-track/v1' || canonical.kind !== (operation === 'poses' ? 'authored' : 'capture')
      || !equal(canonical.clock, admitted.clock) || receipt.schemaVersion !== 'bubo-performance-gnm/v1'
      || receipt.backend !== request.backend || receipt.sourceRevision !== capability.sourceRevision || receipt.operation !== operation
      || !equal(receipt.original, admitted.original) || !equal(receipt.track, track) || !equal(receipt.clock, admitted.clock)
      || !['source', 'installation', 'terms', 'authorization'].every(name => equal(receipt[name], request[name]))
      || !exactRef(receipt.observations, attempt + '/worker-evidence.json')) fail('The GNM result does not bind the selected source, model and protected request.');
  observe?.(receipt.observations);
  const observations = evidenceIdentity(root, receipt.observations, 2 * MB, false, readOptions);
  const workerTrack = receipt.workerTrack;
  const observedWorker = read(root, observations, 2 * MB, readOptions).workerTrackSha256;
  if (!exactRef(workerTrack, attempt + '/worker-track.json') || observedWorker !== workerTrack.sha256)
    fail('The GNM worker track differs from its retained native observations.');
  if (!historical) {
    observe?.(workerTrack);
    evidenceIdentity(root, workerTrack, TRACK_LIMIT, false, readOptions);
  }
  return { workerTrack, observations };
}

function checkGnmResult(root, selected, operation, data, admitted, capability) {
  gnmResultEvidence(root, selected, operation, data, admitted, capability);
  return data;
}

function* boundedEntries(root, name, budget) {
  const folder = projectFile(root, name);
  if (!fs.existsSync(folder)) return;
  const entries = fs.opendirSync(folder, { bufferSize: 32 });
  try {
    let count = 0;
    for (let entry; (entry = entries.readSync()) !== null;) {
      if (++count > 4096 || budget && --budget.entries < 0) fail('Retained GNM attempt or dispatch history exceeds its bound.');
      yield entry;
    }
  } finally { entries.closeSync(); }
}

function rejectWorkerTrack(ref) {
  if (nativeTrackPath.exec(ref?.path)?.[3].toLowerCase() === 'worker-track')
    fail('Private GNM worker output requires its canonical track and committed native provenance.');
}

function isNativeGnmTrackPath(name) {
  return typeof name === 'string' && nativeTrackPath.test(name);
}

function exactRef(ref, name) {
  return Boolean(ref) && typeof name === 'string' && ref.path === name
    && typeof ref.sha256 === 'string' && SHA.test(ref.sha256) && Object.keys(ref).length === 2;
}

function readControl(root, ref, optional = false, { readOnly } = {}) {
  const file = typeof ref === 'string' ? ref : ref.path;
  settleProducerControl(root, file, { readOnly });
  const stat = fs.lstatSync(projectFile(root, file), { throwIfNoEntry: false });
  if (!stat && optional) return undefined;
  if (!stat?.isFile() || stat.nlink !== 1) fail('Retained GNM control metadata needs an independent file.');
  return read(root, ref);
}

function* retainedHostDispatches(root, producer, budget, options) {
  const dispatch = producer.host + '/dispatch';
  for (const entry of boundedEntries(root, dispatch, budget)) {
    if (!entry.isDirectory() || !requestIdentity.test(entry.name)) continue;
    const directory = dispatch + '/' + entry.name;
    const outcomes = Object.fromEntries(Object.keys(backends).map(operation =>
      [operation, readControl(root, directory + '/' + operation + '-result.json', true, options)]));
    yield { directory, id: entry.name, proof: readControl(root, directory + '/' + proofName, true, options), outcomes };
  }
}

function validPinned(pinned) {
  return pinned?.apiVersion === 2 && typeof pinned.revision === 'string' && SHA40.test(pinned.revision)
    && typeof pinned.resourceCatalogSha256 === 'string' && SHA.test(pinned.resourceCatalogSha256);
}

function gnmDispatchBinding(request, context, capturePreparation, controls) {
  return { schemaVersion: dispatchSchema, request, context, ...(capturePreparation && { capturePreparation }),
    ...(controls?.length && { controls }) };
}

function authenticatedDispatch(root, producer, { directory, id, proof, outcomes }, report = () => {}, options) {
  const retainedOutcomes = Object.entries(outcomes).filter(([, value]) => value !== undefined);
  const interrupted = proof === undefined && retainedOutcomes.length === 1 ? retainedOutcomes[0] : undefined;
  const operation = interrupted?.[0] ?? Object.keys(backends).find(op => proof?.result?.path === directory + '/' + op + '-result.json');
  const declaration = interrupted?.[1] ?? proof;
  const binding = interrupted ? declaration?.dispatch : proof;
  const attempt = typeof declaration?.track?.path === 'string' && path.posix.dirname(declaration.track.path);
  if (proof && !validPinned(proof.pinned)) {
    report('The native GNM track differs from its retained verified dispatch.');
    return;
  }
  if (!operation || !binding || declaration?.requestId !== id || !validPinned(declaration.pinned)
      || !isNativeGnmTrackPath(declaration.track?.path)
      || !attempt.startsWith(producer.output + '/gnm/attempts/') || !exactRef(declaration.track, attempt + '/track.json')
      || !exactRef(declaration.evidence, attempt + '/receipt.json')
      || declaration.workerTrack !== undefined && !exactRef(declaration.workerTrack, attempt + '/worker-track.json')
      || Boolean(binding.capturePreparation) !== (operation === 'capture')
      || !exactRef(binding.request, directory + '/request.json')
      || !exactRef(binding.context, binding.context?.path) || !binding.context.path.startsWith(directory + '/')
      || !contextFile.test(binding.context.path.slice(directory.length + 1))) return;
  const controls = outcomes[operation]?.dispatch?.controls;
  const dispatch = gnmDispatchBinding(binding.request, binding.context, binding.capturePreparation, controls);
  if (interrupted && !equal(binding, dispatch)) return;
  if (!interrupted && (proof.schemaVersion !== 'hephaera-performance-verified-gnm/v1'
      || !exactRef(proof.result, directory + '/' + operation + '-result.json'))) return;
  let request, context, outcome;
  try {
    request = readControl(root, binding.request, false, options);
    context = readControl(root, binding.context, false, options);
    outcome = interrupted ? declaration : readControl(root, proof.result, false, options);
  } catch {
    return;
  }
  if (!equal(outcome, outcomes[operation]) || outcome.operation !== operation || outcome.stage !== 'inferred-track'
      || outcome.qualified !== false || outcome.requestId !== id || !equal(outcome.pinned, declaration.pinned)
      || outcome.dispatch !== undefined && !equal(outcome.dispatch, dispatch)
      || !['track', 'workerTrack', 'evidence'].every(role => equal(outcome[role], declaration[role]))
      || request.schemaVersion !== 'bubo-performance-request/v1' || request.operation !== operation || request.requestId !== id
      || request.gnm?.backend !== backends[operation]
      || context.schemaVersion !== 'bubo-host-context/v1' || context.projectRoot !== root || context.task !== producer.task
      || context.roots?.state !== producer.output || context.roots?.mediaState !== MEDIA_STATE || context.policy?.pipeline !== 'LOCAL'
      || !Array.isArray(context.references) || context.references.length > 65536) return;
  const { installation, terms, source, authorization } = request.gnm;
  const references = context.references;
  const registered = (ref, kind) => exactRef(ref, ref?.path) && references.filter(item => item?.path === ref.path).length === 1
    && references.some(item => item?.path === ref.path && item.kind === kind && item.sha256 === ref.sha256);
  const roles = [[binding.request, 'input'], [source, 'input'], [installation, 'input'], [terms, 'rights'],
    [authorization, operation === 'capture' ? 'consent' : 'rights']];
  if (operation === 'capture') roles.push([binding.capturePreparation, 'review']);
  const missing = roles.find(([ref, kind]) => !registered(ref, kind));
  if (missing) {
    report('The native GNM track differs from its original protected ' + missing[1] + ' reference.');
    return;
  }
  const inputRoles = new Map([[installation.path, 'installation'], [terms.path, 'terms'],
    [source.path, 'source'], [authorization.path, 'authorization']]);
  if (references[0]?.kind === 'input' && references[0].path !== binding.request.path
      && !inputRoles.has(references[0].path)) inputRoles.set(references[0].path, 'selection');
  if (controls !== undefined && (!Array.isArray(controls) || !controls.length || controls.length > fixedPolicies.size + 2
      || new Set(controls.map(control => control?.reference?.path)).size !== controls.length
      || controls.some(control => !control || Object.keys(control).length !== 2
          || typeof control.physical !== 'string' || control.physical.length > 192
          || !/^-?[0-9]+(?:\/-?[0-9]+){6}$/.test(control.physical)
          || !(inputRoles.get(control.reference?.path) === 'selection' && registered(control.reference, 'input')
            || isFixedPolicy(producer, control.reference?.path) && registered(control.reference, 'policy'))))) return;
  if (operation === 'capture') {
    const start = references.findIndex(item => item?.path === binding.capturePreparation.path);
    inputRoles.set(binding.capturePreparation.path, 'preparation');
    if (nativePreparation.ownsHandoffPath(producer.task, binding.capturePreparation)) {
      for (const item of references.slice(start + 1)) {
        if (['review', 'consent', 'input'].includes(item?.kind) && !inputRoles.has(item.path) && item.path !== binding.request.path)
          inputRoles.set(item.path, 'managedPreparation');
      }
    } else {
      // Independent preparation appends its decoder evidence, original, RGB and timeline in order.
      const prepared = references.slice(start + 1, start + 5);
      const kinds = ['review', 'input', 'input', 'input'];
      const expected = ['preparationEvidence', 'original', 'rgb', 'timeline'];
      if (prepared.length === kinds.length && prepared.every((item, index) => item?.kind === kinds[index]
          && !inputRoles.has(item.path) && item.path !== binding.request.path)) {
        for (const [index, item] of prepared.entries()) inputRoles.set(item.path, expected[index]);
      }
    }
  }
  return { proof: declaration, request: binding.request, references, installation, attempt, operation, inputRoles, controls };
}

function checkRetainedHostTracks(root, producer, matchesDigest, budget, reject, { onRecord, onUnresolvedRecord, onAuthenticated, readOnly } = {}) {
  const identities = new Map(), unresolved = new Map();
  for (const dispatch of retainedHostDispatches(root, producer, budget, { readOnly })) {
    const records = [dispatch.proof, ...Object.values(dispatch.outcomes)].filter(Boolean);
    for (const record of records) {
      onRecord?.(record);
      for (const ref of [record.track, record.workerTrack]) {
        // Damaged control metadata can reserve an exact digest, but cannot
        // establish that another digest is unrelated to a private attempt.
        if (matchesDigest(ref?.sha256)) reject();
      }
    }
    let reason;
    const admitted = authenticatedDispatch(root, producer, dispatch, message => { reason = message; }, { readOnly });
    const authenticatedOutcome = admitted && dispatch.outcomes[admitted.operation];
    for (const record of records) {
      if (admitted && (record === admitted.proof || record === authenticatedOutcome)) continue;
      onUnresolvedRecord?.(record);
      if (record.dispatch !== undefined) unresolved.set(dispatch.directory, reason);
      for (const ref of [record.track, record.workerTrack, record.evidence]) {
        if (typeof ref?.path === 'string' && nativeAttemptFile.test(ref.path)
            && ref.path.startsWith(producer.output + '/gnm/attempts/')) unresolved.set(path.posix.dirname(ref.path), reason);
      }
    }
    if (!admitted) continue;
    onAuthenticated?.(admitted);
    for (const ref of [admitted.proof.track, admitted.proof.workerTrack].filter(Boolean)) {
      if (identities.has(ref.path) && identities.get(ref.path) !== ref.sha256) unresolved.set(admitted.attempt, undefined);
      else identities.set(ref.path, ref.sha256);
    }
  }
  return { identities, unresolved };
}

function knownPendingTrack(receipt, folder) {
  return receipt?.schemaVersion === 'bubo-performance-gnm/v1' && Object.hasOwn(backends, receipt.operation)
    && receipt.backend === backends[receipt.operation] && receipt.qualification === 'needs-native-and-runtime-qualification'
    && typeof receipt.sourceRevision === 'string' && SHA40.test(receipt.sourceRevision)
    && typeof receipt.runtimeBuildSha256 === 'string' && SHA.test(receipt.runtimeBuildSha256)
    && exactRef(receipt.track, folder + '/track.json') && exactRef(receipt.workerTrack, folder + '/worker-track.json')
    && exactRef(receipt.workerRequest, folder + '/worker-request.json') && exactRef(receipt.observations, folder + '/worker-evidence.json');
}

function retainedAttemptClaim(root, producer, attempt, id, budget, reject) {
  const prefix = MEDIA_STATE + '/model-to-performance/gnm';
  let retained;
  for (const backend of Object.values(backends)) {
    const parent = prefix + '/' + backend;
    for (const entry of boundedEntries(root, parent, budget)) {
      if (!entry.isDirectory() || !SHA.test(entry.name)) continue;
      const file = parent + '/' + entry.name + '/claim-' + id + '.json';
      if (!fs.existsSync(projectFile(root, file))) continue;
      if (retained) reject();
      const rights = observeAuthorizations(root);
      rights.observe(file);
      const options = { assertReadAuthority: rights.verify };
      const stat = fs.lstatSync(projectFile(root, file), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) reject();
      const claim = read(root, file, JSON_LIMIT, options);
      if (claim.attempt !== attempt || claim.task !== producer.task || claim.backend !== backend
          || !requestIdentity.test(claim.requestId ?? '') || !SHA.test(claim.runtimeBuildSha256 ?? '')
          || !exactRef(claim.original, claim.original?.path) || claim.original.sha256 !== entry.name
          || ![claim.source, claim.authorization, claim.terms, claim.installation].every(ref => exactRef(ref, ref?.path)
              && !ref.path.startsWith(producer.output + '/gnm/attempts/')))
        reject();
      retained = { claim, options, rights };
    }
  }
  return retained;
}

function authenticateRetainedAttempt(root, producer, retained, reject) {
  if (!retained) reject();
  const { claim, options, rights } = retained;
  const poses = claim.backend === backends.poses;
  rights.observe(claim.authorization);
  const grant = sourceGrant(root, claim.authorization, producer.task, poses, claim.source, options);
  if (!currentExpiry(grant.expiresAt) || !equal(poses ? claim.source : grant.original, claim.original)
      || !poses && !ModelId.test(grant.performer ?? ''))
    fail('Current GNM source authority must bind the exact task, scope and source.');
  rights.deadline(claim.authorization, grant.expiresAt);
  rights.observe(claim.installation);
  const install = installationDocument(root, claim.installation, options);
  if (install.schemaVersion !== 'bubo-gnm-installation/v1' || install.backend !== claim.backend
      || !ModelId.test(install.modelId ?? ''))
    reject();
  rights.observe(claim.terms);
  rights.deadline(claim.terms, currentTerms(root, claim.terms, producer.task, claim.backend, install.modelId, claim.installation, options));
  rights.verify();
  return { claim, options };
}

function nativeTrackCustody(root, base) {
  const trackPath = base + '/track.json', workerPath = base + '/worker-track.json';
  const receiptPath = base + '/receipt.json', pendingPath = base + '/receipt.pending.json', observation = base + '/worker-evidence.json';
  const exists = name => fs.existsSync(projectFile(root, name));
  const completed = exists(receiptPath), pending = !completed && exists(pendingPath), hasObservation = exists(observation);
  return { trackPath, workerPath, receiptPath, pendingPath, observation, completed, pending, hasObservation,
    trackCustody: completed || pending, workerCustody: completed || pending || hasObservation };
}

function readNativeTrackCustody(root, producer, retained, files, identities, matchesDigest, reject) {
  const { claim, options } = authenticateRetainedAttempt(root, producer, retained, reject);
  const { trackPath, workerPath, receiptPath, pendingPath, observation, completed, pending, hasObservation } = files;
  function matchesClaim(record) {
    return record?.backend === claim.backend
      && ['original', 'source', 'installation', 'authorization', 'terms'].every(key => equal(record[key], claim[key]));
  }
  let custody;
  if (completed) {
    custody = read(root, receiptPath, JSON_LIMIT, options);
    if (custody?.schemaVersion !== 'bubo-performance-gnm/v1' || !exactRef(custody.track, trackPath))
      fail('Retained GNM provenance is invalid.');
    if (!matchesClaim(custody))
      fail('Retained GNM provenance does not bind the selected source, model and protected request.');
    if (custody.workerTrack && !exactRef(custody.workerTrack, workerPath))
      fail('Retained GNM worker provenance is invalid.');
  } else if (pending) {
    // An incomplete declaration can reserve an exact matching digest. Only
    // a bound, complete declaration can exclude another artifact.
    const record = read(root, pendingPath, JSON_LIMIT, options);
    if (matchesDigest(record?.track?.sha256) || matchesDigest(record?.workerTrack?.sha256)) reject();
    if (knownPendingTrack(record, path.posix.dirname(trackPath)) && matchesClaim(record)) custody = record;
  }
  const trackDigest = custody?.track.sha256 ?? identities.get(trackPath);
  const workerDigest = custody?.workerTrack?.sha256 ?? identities.get(workerPath);
  const observationReference = exactRef(custody?.observations, observation) ? custody.observations : observation;
  const observed = hasObservation ? read(root, observationReference, 2 * MB, options)?.workerTrackSha256 : undefined;
  const observedDigest = typeof observed === 'string' && SHA.test(observed) ? observed : undefined;
  if ([trackDigest, workerDigest, observedDigest].some(matchesDigest)) reject();
  const confirmedWorker = workerDigest && observedDigest && workerDigest !== observedDigest ? undefined : workerDigest ?? observedDigest;
  return { trackDigest, confirmedWorker };
}

const physicalKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

function rejectPrivateProducerMetadata(root, reference, allowed, { readOnly } = {}) {
  const ref = typeof reference === 'string' ? { path: reference } : reference;
  const file = projectFile(root, ref.path);
  const candidate = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  const reject = () => fail('Private GNM producer data cannot supply performance metadata.');
  if (nativeAttemptFile.test(ref.path) || candidate?.nlink > 1n) reject();
  let retainedControl, possibleTypedCopy = false;
  const earlierDigests = new Set();
  const canBindControl = !ref.sha256 && typeof allowed?.bindControl === 'function';
  const matchesDigest = digest => {
    const known = ref.sha256 ?? retainedControl?.sha256;
    if (known) return digest === known;
    if (canBindControl && digest) earlierDigests.add(digest);
    return false;
  };
  function observeDispatch(producer, { controls, operation, inputRoles }) {
    if (ref.sha256 || allowed?.task !== producer.task || allowed.operation !== operation) return;
    const role = inputRoles.get(ref.path) === 'selection' ? 'selection' : isFixedPolicy(producer, ref.path) ? 'policy' : undefined;
    if (!role || role !== allowed.role) return;
    const known = controls?.find(control => control.reference.path === ref.path);
    if (canBindControl && known && known.physical === physicalControl(candidate)) {
      if (earlierDigests.has(known.reference.sha256)) reject();
      allowed.bindControl(known.reference);
      retainedControl = known.reference;
    }
  }
  function reserve(artifact, producer, operation, role) {
    // Admit only the same protected input in its declared role. A copy at a
    // different path, or reuse as grant, selection or other metadata, is denied.
    if (role && allowed?.role === role && allowed.operation === operation
        && (allowed.task === producer.task || role === 'installation')
        && artifact.path === ref.path
        && (ref.sha256 === artifact.sha256 || role === 'selection' && !ref.sha256)) return;
    if (physicalKey(artifact.path) === physicalKey(ref.path) || matchesDigest(artifact.sha256)) reject();
    // Without both byte identities, an equal-size file could be a renamed
    // copy. Check the filesystem identity and size without opening either body.
    if (!candidate || (ref.sha256 || retainedControl) && artifact.sha256) return;
    const owned = fs.lstatSync(projectFile(root, artifact.path), { throwIfNoEntry: false, bigint: true });
    if (!owned?.isFile()) return;
    if (candidate.dev === owned.dev && candidate.ino === owned.ino) reject();
    if (candidate.size === owned.size) {
      if (!canBindControl || !artifact.sha256) reject();
      possibleTypedCopy = true;
    }
  }
  checkProtectedInputs(root, { reject, reserve, matchesDigest, pathOnly: !ref.sha256, readOnly,
    matchesSize: size => candidate?.size === size,
    observeDispatch,
    reserveInventory(_registration, files) { for (const file of files) reserve(file); } });
  if (possibleTypedCopy && !retainedControl) reject();
}

function rejectPrivateProducerInventory(root, references, allowedInstallation, { readOnly, providerBundle } = {}) {
  if (!references.length) return;
  const reject = () => fail('Private GNM producer data cannot supply a provider inventory entry.');
  const paths = new Set(), digests = new Set(), sizes = new Set();
  const candidates = references.map(ref => {
    if (!exactRef(ref, ref?.path) || nativeAttemptFile.test(ref.path)) reject();
    const stat = fs.lstatSync(projectFile(root, ref.path), { throwIfNoEntry: false, bigint: true });
    if (stat?.nlink > 1n) reject();
    paths.add(physicalKey(ref.path));
    digests.add(ref.sha256);
    if (stat?.isFile()) sizes.add(stat.size);
    return { ref, size: stat?.isFile() ? stat.size : undefined };
  });
  const matchesDigest = digest => digests.has(digest);
  const unresolvedSizes = new Set(), approved = new Set();
  const bundle = readOnly && providerBundle?.files === references && Object.values(backends).includes(providerBundle.backend);
  const proposed = new Map((bundle ? references : allowedInstallation?.files ?? []).map(file => [physicalKey(file.path), file]));
  const allowed = allowedInstallation?.reference ?? allowedInstallation;
  function reserve(artifact) {
    if (paths.has(physicalKey(artifact.path)) || matchesDigest(artifact.sha256)) reject();
    if (artifact.sha256) return;
    const owned = fs.lstatSync(projectFile(root, artifact.path), { throwIfNoEntry: false, bigint: true });
    if (owned?.isFile() && sizes.has(owned.size)) unresolvedSizes.add(owned.size);
  }
  function reserveInventory(registration, files, backend) {
    const sameInstallation = equal(registration, allowed);
    if (!sameInstallation && (!proposed.size || bundle && !Object.values(backends).includes(backend))) {
      for (const file of files) reserve(file);
      return;
    }
    const installed = new Map(files.map(file => [physicalKey(file.path), file]));
    const installedDigests = new Set(files.map(file => file.sha256));
    for (const { ref } of candidates) {
      const key = physicalKey(ref.path), owned = installed.get(key);
      if (owned && !equal(owned, ref)) reject();
      if (!owned && !installedDigests.has(ref.sha256)) continue;
      // Only a declared GNM installation or authorized GNM bundle may share
      // inventory bytes. A new bundle cannot disambiguate legacy private files by size.
      if (!(sameInstallation && owned) && !equal(proposed.get(key), ref)) reject();
      if (!bundle) approved.add(ref);
    }
  }
  // Each retained producer and installation is scanned once for the whole inventory.
  checkProtectedInputs(root, { reject, reserve, matchesDigest, matchesSize: size => sizes.has(size), reserveInventory, readOnly });
  for (const { ref, size } of candidates) if (unresolvedSizes.has(size) && !approved.has(ref)) reject();
}

function checkProtectedInputs(root, { reject, reserve, matchesDigest, matchesSize, pathOnly, reserveInventory, observeDispatch, readOnly }) {
  const budget = { entries: 65536 };
  const installations = new Map();
  for (const task of boundedEntries(root, CACHE + '/tasks', budget)) {
    if (!task.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(task.name)) continue;
    const producer = locations(task.name), declared = new Map();
    const { identities, unresolved } = checkRetainedHostTracks(root, producer, matchesDigest, budget, reject, { readOnly,
      onRecord(record) {
        for (const artifact of [record.track, record.workerTrack, record.evidence]) {
          if (exactRef(artifact, artifact?.path) && matchesDigest(artifact.sha256)) reject();
        }
      },
      onUnresolvedRecord(record) {
        const capturePreparation = record.capturePreparation ?? record.dispatch?.capturePreparation;
        if (exactRef(capturePreparation, capturePreparation?.path)) reserve(capturePreparation);
      },
      onAuthenticated(bound) {
        const { proof, request, installation, references, operation, inputRoles } = bound;
        observeDispatch?.(producer, bound);
        for (const artifact of [proof.track, proof.workerTrack, proof.evidence].filter(Boolean)) {
          reserve(artifact);
          declared.set(artifact.path, artifact);
        }
        for (const item of references) {
          if (['input', 'review', 'consent', 'rights'].includes(item?.kind) && item.path !== request.path
              && exactRef({ path: item.path, sha256: item.sha256 }, item.path))
            reserve(item, producer, operation, inputRoles.get(item.path));
        }
        installations.set(installation.path + ':' + installation.sha256, installation);
      }
    });
    if (unresolved.size) fail(unresolved.values().next().value ?? originalTrackRequired);
    const attempts = producer.output + '/gnm/attempts';
    for (const attempt of boundedEntries(root, attempts, budget)) {
      if (!attempt.isDirectory() || !/^[a-f0-9]{32}$/.test(attempt.name)) continue;
      const base = attempts + '/' + attempt.name;
      for (const name of ['receipt.json', 'receipt.pending.json', 'worker-request.json', 'worker-evidence.json']) {
        const privatePath = base + '/' + name;
        reserve(declared.get(privatePath) ?? { path: privatePath });
      }
      const files = nativeTrackCustody(root, base);
      function needsLegacyDigest(name, custody) {
        const artifact = declared.get(name);
        const owned = custody && !artifact && fs.lstatSync(projectFile(root, name), { throwIfNoEntry: false, bigint: true });
        if (custody && !artifact && (!owned?.isFile() || matchesSize(owned.size))) {
          // A path alone cannot exclude a copy of a surviving private archive.
          if (pathOnly) {
            if (owned?.isFile()) reject();
            fail('Private GNM producer data cannot supply performance metadata. Restore the original GNM artifact or its authenticated host declaration before using a path-only input.');
          }
          return true;
        }
        reserve(artifact ?? { path: name });
        return false;
      }
      const unknownTrackDigest = needsLegacyDigest(files.trackPath, files.trackCustody);
      const unknownWorkerDigest = needsLegacyDigest(files.workerPath, files.workerCustody);
      if (declared.has(files.trackPath) && !unknownWorkerDigest) continue;
      const retained = retainedAttemptClaim(root, producer, base, attempt.name, budget, reject);
      if (unknownTrackDigest || unknownWorkerDigest) {
        // Recover typed copy custody under the original current producer grants
        // without opening either the committed native track or the worker track.
        const { trackDigest, confirmedWorker } = readNativeTrackCustody(root, producer, retained, files, identities, matchesDigest, reject);
        if (unknownTrackDigest && !trackDigest || unknownWorkerDigest && !confirmedWorker) reject();
      }
      if (!retained) continue;
      const { original, source, authorization, terms, installation } = retained.claim;
      const operation = retained.claim.backend === backends.poses ? 'poses' : 'capture';
      const inputs = { source, authorization, terms, installation, ...(!equal(original, source) && { original }) };
      for (const [role, artifact] of Object.entries(inputs)) reserve(artifact, producer, operation, role);
      installations.set(installation.path + ':' + installation.sha256, installation);
    }
  }
  for (const registration of installations.values()) {
    const stat = fs.lstatSync(projectFile(root, registration.path), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) reject();
    const install = installationDocument(root, registration);
    if (install.schemaVersion !== 'bubo-gnm-installation/v1' || !Array.isArray(install.files)
        || install.files.length < 12 || install.files.length > 32768) reject();
    for (const artifact of install.files) {
      if (!exactRef(artifact, artifact?.path) || typeof install.toolRoot !== 'string' || !artifact.path.startsWith(install.toolRoot + '/')) reject();
    }
    reserveInventory(registration, install.files, install.backend);
  }
}

function rejectCopiedNativeTrack(root, ref, options) {
  const size = fs.statSync(projectFile(root, ref.path)).size;
  const budget = { entries: 65536 };
  const reject = reason => fail(reason ?? originalTrackRequired);
  const matchesDigest = digest => Boolean(ref.sha256 && digest === ref.sha256);
  for (const task of boundedEntries(root, CACHE + '/tasks', budget)) {
    if (!task.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(task.name)) continue;
    const producer = locations(task.name);
    const { identities, unresolved } = checkRetainedHostTracks(root, producer, matchesDigest, budget, reject, options);
    if (unresolved.size) reject(unresolved.values().next().value);
    const attempts = producer.output + '/gnm/attempts';
    for (const attempt of boundedEntries(root, attempts, budget)) {
      if (!attempt.isDirectory() || !/^[a-f0-9]{32}$/.test(attempt.name)) continue;
      const base = attempts + '/' + attempt.name;
      const files = nativeTrackCustody(root, base);
      const { trackPath, workerPath, trackCustody, workerCustody } = files;
      const ownedTrack = identities.get(trackPath), ownedWorker = identities.get(workerPath);
      if (ownedTrack && ownedWorker) continue;
      const ambiguous = (relative, digest, hasCustody) => {
        if (digest) return false;
        const stat = fs.lstatSync(projectFile(root, relative), { throwIfNoEntry: false });
        return stat ? stat.size === size : hasCustody;
      };
      const nativeOnly = !ownedTrack && !ownedWorker && workerCustody;
      if (!nativeOnly && !ambiguous(trackPath, ownedTrack, trackCustody)
          && !ambiguous(workerPath, ownedWorker, workerCustody)) continue;
      if (!workerCustody) reject();
      const retained = retainedAttemptClaim(root, producer, base, attempt.name, budget, reject);
      const { trackDigest, confirmedWorker } = readNativeTrackCustody(root, producer, retained, files, identities, matchesDigest, reject);
      // Exact digests exclude unrelated native files. An equal-size body without
      // an established identity is ambiguous and stays unread.
      if (ambiguous(trackPath, trackDigest, trackCustody) || ambiguous(workerPath, confirmedWorker, workerCustody))
        reject();
    }
  }
}

function requireGnmProvenance(root, ref, kind, add, rights, { readOnly } = {}) {
  rejectWorkerTrack(ref);
  const match = nativeTrackPath.exec(ref.path);
  if (!match) return rejectCopiedNativeTrack(root, ref, { readOnly });
  const producer = locations(match[1]);
  const operation = { authored: 'poses', capture: 'capture' }[kind];
  const dispatchRoot = producer.host + '/dispatch';
  const evidencePath = path.posix.dirname(ref.path) + '/receipt.json';
  let retained;
  for (const entry of boundedEntries(root, dispatchRoot)) {
    if (!entry.isDirectory() || !requestIdentity.test(entry.name)) continue;
    const directory = dispatchRoot + '/' + entry.name;
    const file = directory + '/' + proofName;
    if (!fs.existsSync(projectFile(root, file))) continue;
    settleProducerControl(root, file, { readOnly });
    const proofRef = evidenceIdentity(root, file, JSON_LIMIT, true), proof = read(root, proofRef);
    if (proof.track?.path !== ref.path) continue;
    if (retained) fail('Multiple native GNM dispatches claim the same track.');
    retained = { proof, proofRef, directory, id: entry.name };
  }
  if (!retained) fail('The native GNM track requires its committed native provenance.');
  const { proof, proofRef, directory, id } = retained;
  fields(proof, ['schemaVersion', 'requestId', 'pinned', 'request', 'context', 'result', 'track', 'evidence'],
    ['capturePreparation', 'workerTrack'], 'verified GNM dispatch');
  if (!operation || proof.schemaVersion !== 'hephaera-performance-verified-gnm/v1' || proof.requestId !== id
      || !equal(proof.track, ref) || proof.evidence?.path !== evidencePath
      || proof.request?.path !== directory + '/request.json' || !proof.context?.path?.startsWith(directory + '/')
      || proof.result?.path !== directory + '/' + operation + '-result.json'
      || Boolean(proof.capturePreparation) !== (operation === 'capture')
      || !validPinned(proof.pinned))
    fail('The native GNM track differs from its retained verified dispatch.');
  add(proofRef, 'review');
  const request = read(root, add(proof.request, 'review'));
  const context = read(root, add(proof.context, 'review'));
  if (request.schemaVersion !== 'bubo-performance-request/v1' || request.operation !== operation || request.requestId !== id
      || request.gnm?.backend !== backends[operation]
      || context.schemaVersion !== 'bubo-host-context/v1' || context.projectRoot !== root || context.task !== producer.task
      || context.roots?.state !== producer.output || context.roots?.mediaState !== MEDIA_STATE || context.policy?.pipeline !== 'LOCAL'
      || !Array.isArray(context.references))
    fail('The native GNM track differs from its verified request, context or result.');
  const gnm = fields(request.gnm, ['backend', 'installation', 'terms', 'source', 'authorization'], [], 'protected GNM request');
  const poses = operation === 'poses', grantRole = poses ? 'rights' : 'consent';
  function requireRole(file, kind) {
    const roles = context.references.filter(item => item?.path === file?.path);
    if (!exactRef(file, file?.path) || roles.length !== 1 || roles[0].sha256 !== file.sha256 || roles[0].kind !== kind)
      fail('The native GNM track differs from its original protected ' + kind + ' reference.');
  }
  for (const file of [proof.request, gnm.installation, gnm.source]) requireRole(file, 'input');
  requireRole(gnm.terms, 'rights');
  requireRole(gnm.authorization, grantRole);
  if (!poses) requireRole(proof.capturePreparation, 'review');
  // GNM admission registers the exact selection before its supporting references.
  const selection = { path: context.references[0]?.path, sha256: context.references[0]?.sha256 };
  requireRole(selection, 'input');
  const original = fields(read(root, add(selection, 'input')), ['schemaVersion', 'backend', 'installation', 'terms', 'source', 'authorization', 'budgets'],
    ['localSelection', 'engine', 'capturePreparation'], 'original GNM selection');
  if (original.schemaVersion !== SELECTION || !Object.keys(gnm).every(key => equal(original[key], gnm[key]))
      || !equal(original.capturePreparation, proof.capturePreparation))
    fail('The native GNM track differs from its original protected selection.');
  const install = installationDocument(root, add(gnm.installation, 'input', 8 * MB));
  if (install.schemaVersion !== 'bubo-gnm-installation/v1' || install.backend !== gnm.backend
      || install.target !== 'win-x64' || !SHA40.test(install.sourceRevision || '') || !ModelId.test(install.modelId || ''))
    fail('The native GNM track differs from its original protected installation.');
  const readOptions = { assertReadAuthority: rights.verify };
  const addAuthorized = (value, role, limit = JSON_LIMIT) => add(value, role, limit, false, readOptions);
  rights.observe(gnm.authorization);
  const authorization = addAuthorized(gnm.authorization, grantRole);
  const grant = sourceGrant(root, authorization, producer.task, poses, gnm.source, readOptions);
  if (!currentExpiry(grant.expiresAt)) fail('Current GNM source authority must bind the exact task, scope and source.');
  rights.deadline(authorization, grant.expiresAt);
  rights.observe(gnm.terms);
  const terms = addAuthorized(gnm.terms, 'rights');
  rights.deadline(terms, currentTerms(root, terms, producer.task, gnm.backend, install.modelId, gnm.installation, readOptions));

  // Confirm the historical source and preparation here. A receiving operation
  // uses the derived track and must not reopen either private source reference.
  const packet = sourcePacket(root, gnm.source, poses, readOptions);
  assertCaptureGrant(grant, packet);
  if (!poses) {
    for (const file of [packet.capture.original, packet.capture.rgb, packet.capture.timeline]) requireRole(file, 'input');
    evidenceIdentity(root, proof.capturePreparation, JSON_LIMIT, false, readOptions);
  }
  const output = read(root, addAuthorized(proof.result, 'review'), JSON_LIMIT, readOptions);
  const evidence = addAuthorized(proof.evidence, 'review');
  if (output.requestId !== id || !equal(output.pinned, proof.pinned) || !equal(output.track, ref) || !equal(output.evidence, evidence)
      || output.dispatch !== undefined
        && !equal(output.dispatch, gnmDispatchBinding(proof.request, proof.context, proof.capturePreparation, output.dispatch.controls)))
    fail('The native GNM track differs from its verified request, context or result.');
  const { requestId, pinned, workerTrack, dispatch, ...nativeOutput } = output;
  const retainedEvidence = gnmResultEvidence(root, producer, operation, nativeOutput,
    { gnm, clock: packet.clock, original: poses ? gnm.source : packet.capture.original, revalidateRights: rights.verify },
    { sourceRevision: install.sourceRevision }, { historical: true });
  if ((workerTrack !== undefined || proof.workerTrack !== undefined)
      && (!equal(retainedEvidence.workerTrack, workerTrack) || !equal(retainedEvidence.workerTrack, proof.workerTrack)))
    fail('The verified GNM dispatch differs from its native worker track.');
  addAuthorized(retainedEvidence.observations, 'review', 2 * MB);
  return readOptions;
}

module.exports = { backends, installedGnm, admitGnm, checkGnmResult, gnmResultEvidence, gnmDispatchBinding, rejectWorkerTrack, rejectCopiedNativeTrack, rejectPrivateProducerMetadata,
  rejectPrivateProducerInventory, isNativeGnmTrackPath, requireGnmProvenance };
