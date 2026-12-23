'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const transport = require('./bubo-host-adapter.cjs');
const maintenance = require('./installation-maintenance.cjs');
const pipeline = require('./performance-pipeline.cjs');
const nativeOwnership = require('./performance-ownership.cjs');
const initialization = require('./performance-init.cjs');
const localInference = require('./performance-inference.cjs');
const gnmInference = require('./performance-gnm-inference.cjs');
const providerRegistration = require('./performance-registration.cjs');
const providerBundle = require('./performance-bundle-provision.cjs');
const bufferedPlayback = require('./performance-stream.cjs');
const inferredLive = require('./performance-inferred-live.cjs');
const { assertNoProtectedVoiceReference, assertNoProtectedVoiceDigest, assertDialogueMetadata } = require('./performance-voice-handoff.cjs');
const calibration = require('./performance-calibration.cjs');
const rigCopy = require('./performance-rig-copy.cjs');
const contactQa = require('./performance-contact-qa.cjs');
const capturePreparation = require('./performance-prepare-capture.cjs');
const contactTiming = require('./performance-contact-timing.cjs');
const modelReview = require('./model-review.cjs');
const transition = require('./state-transition.cjs');

const WORKFLOW = 'model-to-performance';
const REQUEST = 'bubo-performance-request/v1';
const HOST = 'hephaera-performance-host/v1';
const ID_PATTERN = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const STAGE_REQUEST = new RegExp('^perf-' + ID_PATTERN + '/request\\.json$');
const STAGE_CONTEXT = new RegExp('^/bubo-host/' + ID_PATTERN + '/host-context\\.json$');
const COMPOSITION_LIMIT = 65536;
const { JSON_LIMIT, TRACK_LIMIT, fail, equal, persistedIdentity, evidenceIdentity, read, readEvidence, write,
  projectFile, rootDirectory, locations, locationFromManifest, ident, admitBrief, EXPRESSION_RECIPE, EXPRESSION_PROFILE } = pipeline;
const plain = ({ path: file, sha256 }) => ({ path: file, sha256 });
const nativeOperations = new Set(['inspect', 'prepare-rig', 'calibrate', 'compose',
  'bake', 'export', 'review', 'validate', 'verify-package', 'contact-qa', contactTiming.OPERATION, 'record', 'status', 'provision', 'setup']);
const foundation = new Set(['init', 'inspect', 'prepare-rig', 'calibrate', 'compose', 'bake', 'export', 'status', 'validate', 'verify-package', 'contact-qa', contactTiming.OPERATION, 'doctor', 'setup']);
const authoringOperations = new Set(['prepare-rig', 'calibrate', 'bake', 'export', 'verify-package', 'contact-qa', contactTiming.OPERATION]);

const advertisedBackend = (capability, operation, provider) =>
  capability.backends.find(item => item?.id === provider && item.operation === operation);

function requireCapability(info, operation, provider) {
  const capability = info.capability?.performance;
  if (info.pinned?.apiVersion !== 2 || !info.capability?.apiVersions?.includes(2)
      || capability?.schemaVersions?.request !== REQUEST
      || !Array.isArray(capability.operations) || !Array.isArray(capability.backends)) {
    fail('Pinned Bubo lacks MODEL_TO_PERFORMANCE API 2. Use an independently reviewed compatible revision.');
  }
  if (!capability.operations.includes(operation)) fail('Pinned Bubo does not advertise performance ' + operation + '.');
  if (operation === 'calibrate' && capability.schemaVersions.calibration !== calibration.PLAN)
    fail('Pinned Bubo lacks the supported rig calibration plan schema.');
  if (operation === capturePreparation.OPERATION && capability.schemaVersions.captureSelection !== capturePreparation.SELECTION)
    fail('Pinned Bubo lacks the supported capture preparation selection schema.');
  if (operation === contactTiming.OPERATION && (capability.schemaVersions.contactTimingAnnotations !== contactTiming.ANNOTATIONS
      || capability.schemaVersions.contactTiming !== contactTiming.REPORT || capability.platformLimits?.contactTimingPublication !== true))
    fail('Pinned Bubo lacks the supported contact timing schemas or protected receipt publication on this platform.');
  if (operation === rigCopy.OPERATION) rigCopy.requireProfile(capability);
  if (provider && !advertisedBackend(capability, operation, provider))
    fail('Selected performance provider is unavailable: ' + provider + '.');
  return capability;
}

function requireRecipeCapability(capability, schemaVersion) {
  if (schemaVersion === EXPRESSION_RECIPE && (capability?.schemaVersions?.recipeExpressionResidual !== EXPRESSION_RECIPE
      || capability?.schemaVersions?.expressionResidual !== EXPRESSION_PROFILE))
    fail('Pinned Bubo does not advertise the v2 calibrated expression residual. Use a verified compatible revision.');
}

function diagnosticIdentity(info) {
  return { revision: info.pinned.revision, apiVersion: info.pinned.apiVersion,
    resourceCatalogSha256: info.pinned.resourceCatalogSha256 };
}

function contactReadOptions(reference, checkContactIssuance, priorAuthority) {
  if (!checkContactIssuance) return { assertReadAuthority: priorAuthority };
  const expectedFile = checkContactIssuance(reference);
  function assertReadAuthority() {
    checkContactIssuance(reference);
    priorAuthority?.();
    checkContactIssuance(reference);
  }
  return { expectedFile, assertReadAuthority };
}

function activeReadOptions(checkContactIssuance) {
  return checkContactIssuance && ((reference, priorAuthority) => contactReadOptions(reference, checkContactIssuance, priorAuthority));
}

function admittedInitialization(root, selected, recipe, expectedManifest, expectedResult, observe,
  { reconcileFinished, checkContactIssuance } = {}) {
  const resultPath = selected.host + '/init-result.json';
  observe?.(resultPath);
  if (expectedResult !== undefined && expectedResult?.path !== resultPath)
    fail('The exact performance initialization result did not bind this version.');
  const { reference: result, value: pin } = nativeOwnership.readSettledInitialization(root, selected, { reconcileFinished });
  if (expectedResult !== undefined && !equal(expectedResult, result)) fail('Performance input changed: ' + resultPath);
  if (pin.manifest?.path !== selected.manifest) fail('Native performance manifest ownership changed.');
  if (expectedManifest !== undefined && !equal(pin.manifest, expectedManifest))
    fail('The exact verified performance manifest changed before receipt commitment.');
  observe?.(pin.manifest);
  const readOptions = contactReadOptions(pin.manifest, checkContactIssuance);
  const manifest = evidenceIdentity(root, pin.manifest, JSON_LIMIT, false, readOptions);
  const nativeRecipe = initialization.boundRecipe(root, selected, recipe, pin.reservation, manifest, observe, readOptions);
  return { result, manifest, nativeRecipe };
}

function stateDetail(root, selected) {
  const statePath = selected.host + '/state.json';
  if (!fs.existsSync(projectFile(root, statePath))) return { stage: 'uninitialized', manifest: selected.manifest };
  const record = read(root, statePath);
  if (record.schemaVersion !== HOST || record.task !== selected.task || record.asset !== selected.asset || record.version !== selected.version)
    fail('Performance host state belongs to another task, asset or version.');
  const initPath = selected.host + '/init-result.json';
  const status = { stage: 'initialization-incomplete', manifest: selected.manifest, mode: record.mode, pinned: record.pinned };
  const nativeOperation = nativeOwnership.describe(root, selected);
  if (nativeOperation) status.nativeOperation = nativeOperation;
  const init = fs.lstatSync(projectFile(root, initPath), { throwIfNoEntry: false });
  if (!init) return status;
  try {
    if (nativeOwnership.unsettledInitialization(root, selected, init)) {
      status.reason = 'Retry init with the exact retained inputs to recover the interrupted receipt.';
      return status;
    }
    const { value: pin } = nativeOwnership.readSettledInitialization(root, selected);
    const retained = pin.manifest;
    if (retained?.path !== selected.manifest) fail('Performance host state points at another native manifest.');
    status.manifest = evidenceIdentity(root, retained, JSON_LIMIT);
    const admitted = admitBrief(root, record.brief, selected, 'status');
    if (!equal(record.policy, admitted.policy)) fail('Performance style or engine policy changed. Initialize a new version.');
    initialization.boundRecipe(root, selected, admitted.recipe, pin.reservation, status.manifest);
    status.stage = 'initialized';
    const composition = stageReceipt(root, selected, 'composition');
    if (composition) {
      Object.assign(status, compositionEvidence(root, selected, composition));
      status.stage = 'composed';
    }
    const rig = stageReceipt(root, selected, 'rig');
    if (rig) status.rig = rigEvidence(root, selected, rig);
    const baked = stageReceipt(root, selected, 'bake');
    if (baked) {
      const verified = bakedInventory(root, selected, baked);
      status.package = verified.package;
      status.bakeReceipt = verified.receipt;
      status.stage = 'baked';
    }
    const { latest } = require('./performance-release.cjs');
    for (const kind of ['inputs', 'rig', 'performance', 'final-model']) {
      const decision = latest(root, selected, kind);
      if (decision) (status.reviews ??= {})[kind] = { decision: decision.ref, recordedVerdict: decision.value.verdict,
        subject: decision.value.subject, status: 'historical' };
    }
  } catch (error) { status.stage = 'stale'; status.reason = error.message; }
  return status;
}

function retainedState(root, selected, info, observe, initialization) {
  const statePath = selected.host + '/state.json';
  observe?.(statePath);
  let stateRef = statePath;
  if (initialization?.reservation) {
    if (initialization.reservation.path !== selected.host + '/init-reservation.json')
      fail('The initialized performance reservation belongs to another version.');
    const reservation = read(root, initialization.reservation);
    if (reservation.hostState?.path !== statePath) fail('The initialized performance state belongs to another version.');
    stateRef = reservation.hostState;
  }
  const record = read(root, stateRef);
  if (record.schemaVersion !== HOST || record.task !== selected.task || record.asset !== selected.asset || record.version !== selected.version)
    fail('Performance manifest and host version ownership differ.');
  if (!equal(record.pinned, diagnosticIdentity(info))) fail('This performance version was admitted against another Bubo revision. Retain historical ancestry.');
  if (initialization) {
    // The settled result seals this projection. A mutable or historical raw state cannot supply it.
    const { audioOutput, ...state } = record;
    return Object.hasOwn(initialization, 'audioOutput') ? { ...state, audioOutput: initialization.audioOutput } : state;
  }
  return record;
}

function nextState(root, selected, info, operation, observe, options, record = retainedState(root, selected, info, observe)) {
  const checkContactIssuance = options.contactTimingAdmission?.custody.check ?? options.checkContactIssuance;
  const admitted = admitBrief(root, record.brief, selected, operation, observe,
    schema => requireRecipeCapability(info.capability?.performance, schema), activeReadOptions(checkContactIssuance), options.checkPlayback);
  if (!equal(record.policy, admitted.policy)) fail('Performance style or engine policy changed. Initialize a new version.');
  if (options.contactTimingAdmission) {
    const { custody } = options.contactTimingAdmission;
    custody.bindAuthority(admitted.brief.audio?.output, admitted.revalidateRights);
    custody.recheck();
  }
  const resultPath = selected.host + '/init-result.json';
  if (!fs.existsSync(projectFile(root, resultPath)))
    fail('Performance initialization is incomplete. Retry init with the exact retained brief, actor and parent.');
  const { manifest, nativeRecipe } = admittedInitialization(root, selected, admitted.recipe, undefined, undefined, observe,
    { reconcileFinished: true, checkContactIssuance });
  admitted.nativeRecipe = nativeRecipe;
  return { admitted, manifest };
}

function stageReceipt(root, selected, name, observe) {
  observe?.(selected.host + '/' + name + '-result.json');
  const stage = nativeOwnership.requireSettledStage(root, selected, name);
  if (!stage.exists) return null;
  const reference = observe && typeof stage.reference === 'string'
    ? evidenceIdentity(root, stage.reference, JSON_LIMIT, true) : stage.reference;
  observe?.(reference, JSON_LIMIT, typeof stage.reference === 'string');
  return stage.value ?? read(root, reference);
}

function rigEvidence(root, selected, { inspection, receipt }, bind = ref => evidenceIdentity(root, ref)) {
  if (typeof inspection?.path !== 'string' || !inspection.path.startsWith(selected.staging + '/')
      || receipt?.path !== selected.output + '/rig-receipt.json') fail('Native rig evidence differs from the allocated version.');
  return { inspection: bind(inspection), receipt: bind(receipt) };
}

function compositionEvidence(root, selected, { curves, composition }, observe, checkContactIssuance) {
  if (curves?.path !== selected.output + '/composition/curves.json'
      || composition?.path !== selected.output + '/composition/receipt.json')
    fail('Native composition files escaped their allocated output.');
  observe?.(curves, TRACK_LIMIT);
  observe?.(composition, JSON_LIMIT);
  return { curves: evidenceIdentity(root, curves, TRACK_LIMIT, false, contactReadOptions(curves, checkContactIssuance)),
    composition: evidenceIdentity(root, composition, JSON_LIMIT, false, contactReadOptions(composition, checkContactIssuance)) };
}

function bakedInventory(root, selected, baked, observe, expectedRig, checkContactIssuance) {
  if (baked.receipt?.path !== selected.output + '/bake-receipt.json')
    fail('The bake receipt escaped its allocated version.');
  function bind(reference, limit) {
    observe?.(reference, limit);
    return evidenceIdentity(root, reference, limit, false, contactReadOptions(reference, checkContactIssuance));
  }
  const receipt = bind(baked.receipt);
  const value = read(root, receipt, JSON_LIMIT, contactReadOptions(receipt, checkContactIssuance));
  if (value.schemaVersion !== 'bubo-performance-bake-receipt/v1' || value.manifest?.path !== selected.manifest
      || !equal(value.blend, baked.blend) || !equal(value.package, baked.package)
      || baked.verification && !equal(value.verification, baked.verification))
    fail('The baked inventory differs from the original native receipt.');
  const artifacts = [[value.blend, pipeline.BINARY_LIMIT], [value.authoredGlb, pipeline.BINARY_LIMIT],
    [value.authoredBindings, JSON_LIMIT], [value.verification, JSON_LIMIT]];
  if (artifacts.some(([artifact]) => typeof artifact?.path !== 'string' || !artifact.path.startsWith(selected.staging + '/')))
    fail('The baked artifact escaped its staging version.');
  if (expectedRig) {
    if (!equal(value.rigReceipt, expectedRig.receipt) || !equal(value.rigReview, expectedRig.review)
        || value.curves?.path !== selected.output + '/composition/curves.json')
      fail('The baked inventory differs from the exact rig approval or composition.');
    bind(value.rigReceipt);
    bind(value.rigReview);
    bind(value.curves, TRACK_LIMIT);
  }
  bind(value.manifest);
  for (const [artifact, limit] of artifacts) bind(artifact, limit);
  const candidate = require('./performance-release.cjs').portable(root, selected, baked, checkContactIssuance);
  return { receipt, package: candidate.ref, blend: value.blend, verification: value.verification,
    manifest: value.manifest, curves: value.curves,
    items: candidate.items, recheck: candidate.recheck };
}

function admitBakeComposition(root, selected, manifest, observe, expected, required, checkContactIssuance) {
  const directory = selected.output + '/composition', compositionPath = directory + '/receipt.json';
  if (expected) {
    pipeline.fields(expected, ['receipt', 'curves', 'host'], [], 'retained bake composition witness');
    if (!expected.receipt || !expected.curves) fail('The retained bake composition witness is incomplete.');
  }
  let host = null;
  const composed = stageReceipt(root, selected, 'composition', (reference, limit) => {
    if (typeof reference !== 'string') host = reference;
    observe?.(reference, limit);
  });
  const pathToComposition = projectFile(root, directory), inventory = [];
  const hasComposition = fs.existsSync(pathToComposition);
  if (hasComposition) {
    observe?.(directory);
    const entries = fs.opendirSync(pathToComposition);
    try {
      for (let entry; inventory.length < 3 && (entry = entries.readSync());) inventory.push(entry.name);
    } finally { entries.closeSync(); }
  }
  if (!composed && !expected && !required && !hasComposition) return;
  if (!equal(inventory.sort(), ['curves.json', 'receipt.json'])) fail('The native composition inventory is incomplete or unexpected.');
  const hosted = composed && compositionEvidence(root, selected, composed, observe, checkContactIssuance);
  if (expected && !equal(host, expected.host)) fail('The exact host composition receipt changed before baking.');
  const reference = expected?.receipt ?? hosted?.composition;
  if (reference && reference.path !== compositionPath || hosted && !equal(reference, hosted.composition))
    fail('The bake differs from its exact host composition evidence.');
  observe?.(compositionPath);
  const receipt = evidenceIdentity(root, reference ?? compositionPath, COMPOSITION_LIMIT, !reference,
    contactReadOptions(reference ?? compositionPath, checkContactIssuance));
  observe?.(receipt, COMPOSITION_LIMIT);
  const value = readEvidence(root, receipt, COMPOSITION_LIMIT, contactReadOptions(receipt, checkContactIssuance));
  if (value.schemaVersion !== 'bubo-performance-composition/v1' || !equal(value.manifest, manifest)
      || value.curves?.path !== selected.output + '/composition/curves.json'
      || hosted && !equal(value.curves, hosted.curves) || expected?.curves && !equal(value.curves, expected.curves))
    fail('The composition receipt differs from the exact bake manifest or curves.');
  observe?.(value.curves, TRACK_LIMIT);
  return { receipt, curves: evidenceIdentity(root, value.curves, TRACK_LIMIT, false,
    contactReadOptions(value.curves, checkContactIssuance)), host };
}

function verifyRetainedBake(root, selected, baked, approval, retained, observe, expectedComposition, checkContactIssuance) {
  const custody = pipeline.observeReceiptEvidence(root, 'Retained bake evidence changed during native verification:');
  const files = new Map();
  function retainFile(ref, maximumBytes = JSON_LIMIT) {
    custody.observe(ref);
    const name = typeof ref === 'string' ? ref : ref.path;
    if (!files.has(name)) files.set(name, { physical: fs.lstatSync(projectFile(root, name), { bigint: true, throwIfNoEntry: false }) });
    if (typeof ref !== 'string') {
      const file = files.get(name);
      if (!file.physical?.isFile() || typeof file.physical.ino !== 'bigint' || !file.physical.ino || file.physical.nlink !== 1n)
        fail('A retained bake file has no original single-link identity: ' + name);
      if (file.ref && !equal(file.ref, ref)) fail('Conflicting retained bake evidence: ' + name);
      file.ref = ref;
      file.maximumBytes = Math.min(file.maximumBytes ?? maximumBytes, maximumBytes);
    }
  }
  if (retained && !equal(stageReceipt(root, selected, 'bake', retainFile), baked))
    fail('The retained bake changed before native verification.');
  const rig = stageReceipt(root, selected, 'rig', retainFile);
  if (!equal(rig?.inspection, approval.inspection) || !equal(rig?.receipt, approval.receipt))
    fail('The retained rig changed before native verification.');
  custody.observe(selected.host + '/decisions/rig');
  const release = require('./performance-release.cjs');
  function verifyCurrentRig() {
    const current = release.latest(root, selected, 'rig');
    if (!equal(current?.ref ?? null, approval.decision)) fail('The latest rig review changed before native verification.');
    if (!current) release.assertRigRevision(root, selected, approval.inspection.sha256);
    return current;
  }
  const latest = verifyCurrentRig();
  if (latest) {
    retainFile(latest.ref);
    retainFile(latest.value.evidence);
    if (!equal(latest.value.evidence, approval.review)) evidenceIdentity(root, latest.value.evidence, JSON_LIMIT, false,
      contactReadOptions(latest.value.evidence, checkContactIssuance));
  }
  rigEvidence(root, selected, approval, ref => {
    retainFile(ref);
    return evidenceIdentity(root, ref, JSON_LIMIT, false, contactReadOptions(ref, checkContactIssuance));
  });
  retainFile(approval.review);
  requireRigDecision(root, selected, approval.review, approval.inspection.sha256);
  const inventory = bakedInventory(root, selected, baked, retainFile, approval, checkContactIssuance);
  custody.observe(selected.output + '/composition');
  const composition = admitBakeComposition(root, selected, inventory.manifest, (reference, limit) => {
    retainFile(reference, limit);
    observe?.(reference, limit);
  }, expectedComposition, true, checkContactIssuance);
  if (!equal(composition.curves, inventory.curves)) fail('The composition differs from the exact baked curves.');
  for (const item of inventory.items) retainFile(item, item.path === inventory.package.path ? JSON_LIMIT : pipeline.BINARY_LIMIT);
  function recheck() {
    const settled = custody.verify();
    function verify() {
      inventory.recheck();
      settled();
      verifyCurrentRig();
      settled();
    }
    verify();
    return verify;
  }
  function rehash() {
    recheck();
    for (const { ref, physical, maximumBytes } of files.values()) {
      if (!ref) continue;
      const assertReadAuthority = () => {
        checkContactIssuance?.(ref);
        assertNoProtectedVoiceReference(root, ref);
        checkContactIssuance?.(ref);
      };
      const observed = runtime.hash(projectFile(root, ref.path), {
        singleLink: true, maximumBytes, expectedFile: checkContactIssuance?.(ref) ?? physical, assertReadAuthority
      });
      if (observed !== ref.sha256) fail('Retained bake input changed: ' + ref.path);
    }
    recheck();
  }
  recheck();
  return { composition, recheck, rehash };
}

function verifyBlender(root, selection, dialogue, assertReadAuthority, { readOnly } = {}) {
  const executable = path.resolve(runtime.native(selection.path));
  runtime.syntax(executable);
  runtime.components(executable);
  const projectLocal = runtime.within(root, executable);
  assertDialogueMetadata({ path: executable, sha256: selection.sha256 }, dialogue);
  if (projectLocal) {
    const relative = path.relative(root, executable).split(path.sep).join('/');
    const reference = { path: relative, sha256: selection.sha256 };
    assertNoProtectedVoiceReference(root, reference);
    pipeline.protectProducerMetadata(root, reference, dialogue, { readOnly });
  } else {
    if (fs.lstatSync(executable).nlink !== 1) fail('Expected a single-link file before reading.');
    assertNoProtectedVoiceDigest(root, selection.sha256);
  }
  if (!fs.lstatSync(executable).isFile() || runtime.hash(executable, { singleLink: true, assertReadAuthority }) !== selection.sha256)
    fail('Selected Blender executable changed. Use the exact verified Blender selection.');
  return { path: executable, sha256: selection.sha256, kind: 'blender' };
}

function verifyProtectedTool(root, selected, { tool, inference, registration, stream, rigCopy, protectedDialogue, readOnly }) {
  if (tool?.kind === 'blender') verifyBlender(root, tool, protectedDialogue, rigCopy?.admitted.revalidateReadAuthority, { readOnly });
  if (tool?.kind === 'audio2face' || tool?.kind === 'python')
    localInference.verifyInferenceTool(root, tool, inference?.inventoryFiles ?? registration?.inventoryFiles ?? stream?.inventoryFiles);
  if (tool?.kind === 'ffmpeg') capturePreparation.verifyTool(root, selected, tool);
}

function requireRigDecision(root, selected, ref, fingerprint) {
  const decision = readEvidence(root, ref);
  if (decision.kind !== 'rig' || decision.human !== false || decision.fingerprint !== fingerprint
      || decision.decision !== 'approved' || typeof decision.reviewer !== 'string') fail('The rig review must approve the exact current inspection.');
  modelReview.requirePass(decision.modelReview, 'rig/' + fingerprint, undefined, decision.reviewer);
  require('./performance-release.cjs').assertRigRevision(root, selected, fingerprint);
}

function admitRigApproval(root, selected, { rig, baked, explicit, baking = false }, add) {
  if (!rig) fail('Run prepare-rig and obtain an independent review of its exact inspection before baking.');
  const { inspection, receipt } = rigEvidence(root, selected, rig, add);
  const retained = require('./performance-release.cjs').latest(root, selected, 'rig');
  if (retained && (retained.value.verdict !== 'pass' || retained.value.subject !== 'rig/' + inspection.sha256))
    fail('The latest rig review requires a revision or differs from the current inspection.');
  const addReview = (value, discovered = false) => {
    const name = typeof value === 'string' ? value : value?.path;
    if (typeof name !== 'string' || !name.startsWith(selected.taskRoot + '/'))
      fail('A passing rig review must be retained inside the active task.');
    return add(value, 'review', JSON_LIMIT, discovered, { protectedEvidence: true });
  };
  if (retained) requireRigDecision(root, selected, addReview(retained.value.evidence), inspection.sha256);
  let review;
  if (baking) {
    const selectedReview = retained?.value.evidence || explicit;
    if (!selectedReview) fail('Record a passing independent rig review or pass its exact file with --rig-review.');
    review = addReview(selectedReview, !retained);
    if (explicit && review.path !== explicit) fail('The explicit file differs from the current retained rig review.');
  } else {
    if (!baked) fail('Bake the current composition before verifying the portable package.');
    review = addReview(baked.rigReview);
  }
  requireRigDecision(root, selected, review, inspection.sha256);
  return { inspection, receipt, review, decision: retained?.ref ?? null };
}

function nativeAuthoring(root, selected, operation, admitted, options, add, request, info, observe,
  { recovery, recoveredBake, retainedHostBake, expectedComposition, scope }) {
  if (!authoringOperations.has(operation) && operation !== 'validate') return {};
  let baked = recoveredBake;
  if (!baked && !['calibrate', 'prepare-rig'].includes(operation) && !(recovery && operation === 'bake'))
    baked = retainedHostBake === undefined ? stageReceipt(root, selected, 'bake') : retainedHostBake;
  const rig = operation === 'prepare-rig' ? null : stageReceipt(root, selected, 'rig', operation === 'bake' ? observe : undefined);
  if (!authoringOperations.has(operation) && !(operation === 'validate' && (rig || baked))) return {};
  if (!admitted.authoring) fail('The immutable brief must name an authorized editable source and Blender executable.');
  const { source, blender, authorization, bodyClip, audio } = admitted.authoring;
  const tool = verifyBlender(root, blender, admitted.brief.audio?.output, undefined,
    { readOnly: pipeline.readOnlyProducerOperation(operation) });
  if (operation === 'calibrate') {
    const diagnostic = calibration.admit(root, selected, admitted, request.manifest, rig, tool,
      options.calibration, add, info.pinned.resourceCatalogSha256);
    request.calibration = diagnostic.calibration;
    return { tool, diagnostic };
  }
  if (operation === 'prepare-rig' || operation === 'bake') Object.assign(request, { source, blender: tool.path, authorization });
  if (baked && ['bake', 'export', 'verify-package', 'validate', 'contact-qa', contactTiming.OPERATION].includes(operation)) {
    if (baked.receipt?.path !== selected.output + '/bake-receipt.json')
      fail('The retained bake receipt belongs to another performance version.');
    request.bakeReceipt = add(baked.receipt);
  }
  if (operation === 'prepare-rig' || operation === 'validate' && !baked) return { tool };
  if (operation === 'bake') observe?.(selected.host + '/decisions/rig');
  const rigApproval = admitRigApproval(root, selected, { rig, baked, explicit: options['rig-review'], baking: operation === 'bake' }, add);
  if (rigApproval.decision) observe?.(rigApproval.decision);
  const { inspection, review } = rigApproval;
  if (operation === 'bake') Object.assign(request, { rigReview: review, bodyClip, audio });
  const retainedBake = request.bakeReceipt && baked;
  if (retainedBake) admitted.revalidateRights();
  const contactReadGuard = options.contactTimingAdmission?.custody.check ?? options.checkContactIssuance;
  const retained = retainedBake
    ? verifyRetainedBake(root, selected, retainedBake, rigApproval, !recoveredBake, observe, expectedComposition, contactReadGuard)
    : undefined;
  let retainedComposition = retained?.composition ?? expectedComposition;
  const revalidateRetainedBake = retained ? () => {
    admitted.revalidateRights();
    retained.rehash();
  } : operation === 'bake' ? () => {
    retainedComposition = admitBakeComposition(root, selected, request.manifest, observe, retainedComposition, false);
  } : undefined;
  if (!retained) revalidateRetainedBake?.();
  const recheckRetainedBake = retained ? permission => {
    const verify = retained.recheck();
    (permission ?? admitted.revalidateRights)();
    verify();
  } : undefined;
  const recheckFirstBakeRig = operation === 'bake' && !retained ? () => {
    const current = require('./performance-release.cjs').latest(root, selected, 'rig');
    if (!equal(current?.ref ?? null, rigApproval.decision)) fail('The latest rig review changed during execution.');
    requireRigDecision(root, selected, review, inspection.sha256);
  } : undefined;
  const candidate = { baked, rig, inspection, review, manifest: request.manifest, bakeReceipt: request.bakeReceipt };
  const contact = operation === 'contact-qa' ? contactQa.admit(root, selected, admitted.brief.mode,
    candidate, options.probes, add, info.capability.performance) : undefined;
  if (contact) request.contactProbes = contact.probes;
  let timing;
  if (operation === contactTiming.OPERATION) {
    const { custody, measurement } = options.contactTimingAdmission;
    const protect = measurement.nativeResult ? custody.protect : custody.protectLegacy;
    const measurementGuards = { protectMetadata: protect, readGuard: protect,
      add(value, kind, limit, discovered, settings) {
        protect(value);
        return add(value, kind, limit, discovered, { ...settings, assertReadAuthority: () => protect(value) });
      } };
    timing = contactTiming.admit(root, selected, admitted.brief.mode, candidate, { ...options, measurement: measurement.reference },
      add, info, diagnosticIdentity(info), performanceContext(root, selected, admitted, info, scope, tool),
      custody.authority, custody.authority, measurement.nativeResult ? () => measurement.nativeResult : undefined, measurementGuards);
    custody.recheck();
  }
  if (timing) request.contactTiming = { report: timing.contactReport, probes: timing.probes, annotations: timing.annotations };
  const verifyReleaseContact = operation === 'verify-package' && options.forPublication === true
    ? releaseContactVerifier(root, selected, admitted, candidate, info, performanceContext(root, selected, admitted, info, scope, tool))
    : undefined;
  return { tool, rigApproval, contact, timing, verifyReleaseContact, retainedBake, retainedComposition,
    recheckRetainedBake, recheckFirstBakeRig, revalidateRetainedBake };
}

function contactCustody(root, dialogue, revalidateRights) {
  const files = pipeline.observeFiles(root, 'Retained contact review evidence changed:');
  const observed = new Map(), issuedFiles = new Map(), bootstrapFiles = new Map(), primed = new Set();
  const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  function prime(value, allowLegacy = false) {
    const name = typeof value === 'string' ? value : value.path;
    if (primed.has(name)) return;
    const sidecar = name + '.issuance.json';
    files.observe(name + '.issuance');
    files.observe(sidecar);
    const inventory = contactQa.readBootstrap(root, name);
    if (!inventory) {
      if (allowLegacy && !fs.lstatSync(projectFile(root, sidecar), { throwIfNoEntry: false })) return;
      fail('Runtime release requires a fresh issued contact receipt. Rerun the applicable contact operation.');
    }
    for (const [file, physical] of inventory) {
      const prior = bootstrapFiles.get(key(file));
      if (prior && !equal(prior.physical, physical)) fail('Conflicting original physical contact issuance: ' + file);
      bootstrapFiles.set(key(file), { reference: { path: file }, physical });
    }
    primed.add(name);
  }
  function register(reference, physical) {
    if (!equal(bootstrapFiles.get(key(reference.path))?.physical, physical))
      fail('The contact issuance does not match its physical bootstrap inventory: ' + reference.path);
    const expectedFile = contactQa.protectIssuedFile(root, reference, physical);
    const entry = { reference, physical }, prior = issuedFiles.get(reference.path);
    if (prior && !equal(prior, entry)) fail('Conflicting original physical contact issuance: ' + reference.path);
    issuedFiles.set(reference.path, entry);
    return expectedFile;
  }
  function checkIssued(ref) {
    const name = typeof ref === 'string' ? ref : ref?.path, entry = issuedFiles.get(name);
    if (!entry || typeof ref !== 'string' && !equal(entry.reference, ref))
      fail('The exact file is missing from its original contact issuance: ' + name);
    return contactQa.protectIssuedFile(root, entry.reference, entry.physical);
  }
  function authority(ref) {
    pipeline.withContactReadGuard(root, physicalCheck, () => {
      revalidateRights?.();
      pipeline.protectProducerMetadata(root, ref, dialogue, { readOnly: true });
    });
  }
  function protect(ref) {
    checkIssued(ref);
    const name = typeof ref === 'string' ? ref : ref?.path;
    files.observe(ref);
    if (typeof ref !== 'string' || !observed.has(name)) observed.set(name, ref);
    authority(ref);
    files.verify();
    return { expectedFile: checkIssued(ref) };
  }
  function add(value, _kind, limit, discovered) {
    protect(value);
    const expectedFile = checkIssued(value);
    const name = typeof value === 'string' ? value : value.path;
    const known = issuedFiles.get(name).reference;
    if (runtime.hash(projectFile(root, name), { maximumBytes: limit ?? JSON_LIMIT, singleLink: true, expectedFile,
      assertReadAuthority: () => protect(value) }) !== known.sha256)
      fail('An original issued contact digest changed: ' + name);
    const ref = known;
    protect(ref);
    return ref;
  }
  function protectBootstrap(reference) {
    const name = typeof reference === 'string' ? reference : reference.path;
    physicalCheck(name);
    files.observe(name);
    if (!observed.has(name)) observed.set(name, name);
    authority(name);
    if (typeof reference !== 'string') authority(reference);
    files.verify();
    return { expectedFile: physicalCheck(name) };
  }
  function bootstrap(name) {
    const { expectedFile } = protectBootstrap(name);
    return evidenceIdentity(root, name, JSON_LIMIT, true, { expectedFile, assertReadAuthority: () => protectBootstrap(name) });
  }
  function open(value, allowLegacy = false, beforeLegacyRead) {
    const name = typeof value === 'string' ? value : value.path;
    prime(value, allowLegacy);
    const issuancePath = name + '.issuance.json';
    files.observe(issuancePath);
    if (allowLegacy && !fs.lstatSync(projectFile(root, issuancePath), { throwIfNoEntry: false })) {
      beforeLegacyRead?.();
      const reference = typeof value === 'string' ? bootstrap(name) : value;
      const legacy = contactQa.readContact(root, reference, JSON_LIMIT, protectBootstrap);
      if (Object.hasOwn(legacy, 'issuanceDigest'))
        fail('The issued contact measurement is missing its original publication. Rerun contact measurement.');
      files.verify();
      return { reference, value: legacy };
    }
    return contactQa.openIssuance(root, value, bootstrap, register, protect, protectBootstrap);
  }
  function physicalCheck(reference) {
    const name = typeof reference === 'string' ? reference : reference?.path;
    const original = bootstrapFiles.get(key(name));
    if (original) return contactQa.protectIssuedFile(root, original.reference, original.physical);
  }
  function check(reference) {
    if (reference !== undefined) {
      const name = typeof reference === 'string' ? reference : reference?.path;
      if (issuedFiles.has(name)) return checkIssued(reference);
      return physicalCheck(reference);
    }
    for (const { reference: issued, physical } of issuedFiles.values()) contactQa.protectIssuedFile(root, issued, physical);
    files.verify();
  }
  function recheck() {
    check();
    revalidateRights?.();
    for (const ref of observed.values()) authority(ref);
    check();
  }
  function bindAuthority(selectedDialogue, verifyRights) {
    if (dialogue && !equal(dialogue, selectedDialogue)) fail('The exact dialogue changed during contact evidence admission.');
    dialogue = selectedDialogue;
    revalidateRights = verifyRights;
  }
  return { authority, protect, protectLegacy: protectBootstrap, add, open, recheck, check, prime, bindAuthority };
}

function earlyTimingAdmission(root, selected, state, value, custody) {
  let briefRead = false, dialogue;
  if (Object.hasOwn(state, 'audioOutput')) custody.bindAuthority(state.audioOutput ?? undefined);
  function bindBrief(requireOriginal) {
    if (briefRead) return;
    custody.authority(state.brief);
    const options = contactReadOptions(state.brief, custody.check);
    if (requireOriginal && !options.expectedFile) fail('Retained contact measurement does not bind the immutable performance brief.');
    dialogue = read(root, state.brief, JSON_LIMIT, options).audio?.output;
    if (Object.hasOwn(state, 'audioOutput') && !equal(state.audioOutput, dialogue ?? null))
      fail('The exact dialogue changed during contact evidence admission.');
    custody.bindAuthority(dialogue);
    briefRead = true;
  }
  if (custody.check(state.brief)) bindBrief(true);
  const measurement = contactTiming.preflight(root, selected, { measurement: value }, {
    open: (ref, allowLegacy) => custody.open(ref, allowLegacy, () => bindBrief(false)), protect: custody.protect, prime: custody.prime
  }, { allowLegacy: true });
  custody.check();
  bindBrief(Boolean(measurement.nativeResult));
  custody.recheck();
  return { custody, measurement, dialogue };
}

function preflightReleaseContact(root, selected, selection, dialogue) {
  const custody = contactCustody(root, dialogue);
  pipeline.withContactReadGuard(root, custody.check, () => {
    contactTiming.preflight(root, selected, selection, custody);
    custody.recheck();
  });
  return reference => reference === undefined ? custody.recheck() : custody.check(reference);
}

function releaseContactVerifier(root, selected, admitted, candidate, info, expectedContext) {
  return selection => {
    requireCapability(info, 'contact-qa');
    if (selection.timing) requireCapability(info, contactTiming.OPERATION);
    const custody = contactCustody(root, admitted.brief.audio?.output, admitted.revalidateRights);
    return pipeline.withContactReadGuard(root, custody.check, () => {
      contactTiming.primeSelection(selected, selection, custody.prime);
      const evidence = contactTiming.verifyReleaseContact(root, selected, admitted.brief.mode, candidate, selection, custody.add, info,
        diagnosticIdentity(info), expectedContext, custody.protect, receipt => custody.open(receipt).nativeResult);
      custody.recheck();
      return { evidence, recheck: custody.recheck };
    });
  };
}

function protectedScope(root, selected, admitted, manifest, parentManifest, observe, { readOnly, checkContactIssuance } = {}) {
  const scope = new Map(admitted.references);
  const collect = pipeline.collect(root, scope);
  function add(value, kind, limit, discovered, options) {
    observe?.(value);
    if (!checkContactIssuance) return collect(value, kind, limit, discovered, options);
    const name = typeof value === 'string' ? value : value?.path;
    const key = process.platform === 'win32' && typeof name === 'string' ? name.toLowerCase() : name;
    const priorAuthority = options?.assertReadAuthority ?? scope.get(key)?.assertReadAuthority;
    return collect(value, kind, limit, discovered, contactReadOptions(value, checkContactIssuance, priorAuthority));
  }
  if (manifest) add(manifest);
  const taskPolicy = selected.taskRoot + '/TASK.md';
  pipeline.protectProducerMetadata(root, taskPolicy, admitted.brief.audio?.output, { readOnly });
  add(taskPolicy, 'policy', JSON_LIMIT, true);
  if (admitted.nativeRecipe && !equal(admitted.recipe, admitted.nativeRecipe)) add(admitted.nativeRecipe);
  if (parentManifest) add(parentManifest);
  return { scope, add };
}

function performanceContext(root, selected, admitted, info, scope, tool) {
  const inputs = info.folder && runtime.within(root, info.folder)
    ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
  return { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
    roots: { state: selected.output, staging: selected.staging, tools: [], inputs, outputs: [] },
    policy: admitted.policy, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })), tools: tool ? [tool] : [],
    budgets: admitted.budgets, permissions: { provisioning: false, promotion: false } };
}

function verifyAdmission(admitted, dialogue = admitted.revalidateVoice) {
  if (!dialogue && !admitted.revalidateRights) return undefined;
  return () => {
    const verifyDialogue = dialogue?.();
    const verify = () => {
      verifyDialogue?.();
      admitted.revalidateRights?.();
    };
    verify();
    return verify;
  };
}

function prepare(root, selected, operation, admitted, manifest, parentManifest, info, command, stageEvidence, stageOptions = {}) {
  const readOnly = pipeline.readOnlyProducerOperation(operation);
  const checkContactIssuance = command.contactTimingAdmission?.custody.check ?? command.checkContactIssuance;
  checkContactIssuance?.();
  const contactIssuance = operation === 'contact-qa' || operation === contactTiming.OPERATION ? contactQa.issueInventory(root) : undefined;
  for (const ref of contactIssuance ? admitted.references.values() : []) contactIssuance.observe(ref);
  const observe = contactIssuance ? contactIssuance.observe : stageEvidence?.observe;
  const { recovery, recoveredBake, retiredBake } = stageOptions;
  const { scope, add } = protectedScope(root, selected, admitted, manifest, parentManifest, observe, { readOnly, checkContactIssuance });
  let original, dispatch, requestId;
  if (recovery) {
    const prefix = selected.host + '/dispatch/';
    const requestPath = recovery.launch.request?.path, contextPath = recovery.launch.context?.path;
    if (typeof requestPath !== 'string' || !requestPath.startsWith(prefix) || !STAGE_REQUEST.test(requestPath.slice(prefix.length)))
      fail('The interrupted stage request escaped its original dispatch.');
    dispatch = path.posix.dirname(requestPath);
    if (typeof contextPath !== 'string' || !contextPath.startsWith(dispatch) || !STAGE_CONTEXT.test(contextPath.slice(dispatch.length)))
      fail('The interrupted stage context escaped its original dispatch.');
    observe(recovery.launch.request);
    original = readEvidence(root, recovery.launch.request);
    requestId = path.posix.basename(dispatch);
    if (operation === 'bake' && command['rig-review'] === undefined)
      command = { ...command, 'rig-review': original.rigReview?.path };
  } else {
    requestId = 'perf-' + crypto.randomUUID();
    dispatch = selected.host + '/dispatch/' + requestId;
    if (recoveredBake && command['rig-review'] === undefined)
      command = { ...command, 'rig-review': recoveredBake.rigReview?.path };
  }
  for (const key of ['calibration', 'probes', 'rig-review'])
    pipeline.protectProducerMetadata(root, command[key], admitted.brief.audio?.output, { readOnly });
  const request = { schemaVersion: REQUEST, requestId, operation };
  if (operation === 'init') {
    Object.assign(request, { recipe: admitted.nativeRecipe, output: selected.output });
    if (parentManifest) request.parentManifest = parentManifest;
  }
  else request.manifest = manifest;
  const verifiedReplay = original?.bakeReceipt && operation === 'bake' ? {
    receipt: original.bakeReceipt, rigReview: original.rigReview, package: recovery.envelope.data?.package,
    blend: recovery.envelope.data?.blend, verification: recovery.envelope.data?.verification
  } : undefined;
  const origin = retiredBake && { owner: retiredBake.owner, launch: retiredBake.launchRef, close: retiredBake.closed };
  const expectedComposition = recovery?.bakeEvidence?.composition;
  if (verifiedReplay && (!expectedComposition?.receipt || !equal(recovery.bakeEvidence.origin, origin)))
    fail('The interrupted verify-only bake differs from its retained original owner, launch or composition witness.');
  const authoring = { ...stageOptions, expectedComposition, scope, ...(verifiedReplay && { recoveredBake: verifiedReplay }) };
  const { tool, rigApproval, contact, timing, verifyReleaseContact, retainedBake, retainedComposition, diagnostic,
    revalidateRetainedBake, recheckRetainedBake, recheckFirstBakeRig } =
    nativeAuthoring(root, selected, operation, admitted, command, add, request, info, observe, authoring);
  checkContactIssuance?.();
  if (recovery && !equal(original, request)) fail('The interrupted stage differs from the exact current request.');
  const requestRef = recovery?.launch.request ?? write(root, dispatch + '/request.json', request);
  add(requestRef);
  const options = new Map([['root', root], ['request', requestRef.path]]);
  const context = performanceContext(root, selected, admitted, info, scope, tool);
  const stageBuild = stageEvidence && crypto.createHash('sha256').update(JSON.stringify(info.capability.build ?? null)).digest('hex');
  if (recovery) {
    observe(recovery.launch.context);
    if (stageBuild !== recovery.build || !equal(readEvidence(root, recovery.launch.context), context))
      fail('The interrupted stage differs from the exact current context or runtime build.');
  }
  const checkAdmission = verifyAdmission(admitted);
  return { root, task: selected.task, stateRoot: dispatch, context, options, scope, requestRef, requestId, tool, rigApproval,
     protectedDialogue: admitted.brief.audio?.output, contactIssuance, readOnly, checkContactIssuance,
     protectContactMetadata: contactIssuance && (ref => pipeline.protectProducerMetadata(root, ref, admitted.brief.audio?.output, { readOnly })),
     bakeReceipt: request.bakeReceipt, contact, timing, verifyReleaseContact, retainedBake, retainedComposition, diagnostic, stageEvidence, stageBuild,
    priorStage: stageOptions.priorStage, priorStageReference: stageOptions.priorStageReference,
    bakeEvidence: operation === 'bake' && retainedComposition ? { origin, composition: retainedComposition } : undefined,
    retiredBakeEvidence: retiredBake && [retiredBake.launchRef, retiredBake.closed, retiredBake.launch.request, retiredBake.launch.context],
    revalidateRetiredBake: retiredBake?.verify, revalidateAdmission: checkContactIssuance ? () => {
      checkContactIssuance();
      const verify = checkAdmission?.();
      return () => { checkContactIssuance(); verify?.(); };
    } : checkAdmission,
    revalidateRetainedBake, recheckRetainedBake, recheckFirstBakeRig };
}

function checkedResult(prepared, selected, operation, result, launched) {
  const { root, requestRef, requestId } = prepared;
  const checkContactIssuance = prepared.checkContactIssuance;
  const verifyLiveRights = prepared.stream?.request.profile === inferredLive.PROFILE ? prepared.stream.revalidateRights : undefined;
  const verifyCapturedInputs = prepared.verifyCapturedInputs;
  const verifySourceAuthority = prepared.inference?.revalidateRights ?? verifyLiveRights ?? verifyCapturedInputs;
  const sourceReadOptions = { assertReadAuthority: verifySourceAuthority };
  const custody = prepared.receiptEvidence ?? (prepared.stageEvidence || prepared.inference || prepared.diagnostic || prepared.contact || prepared.timing
    || prepared.stream?.request.profile === inferredLive.PROFILE
    ? pipeline.observeReceiptEvidence(root, prepared.timing ? 'Contact timing evidence changed during receipt commitment:' : undefined) : undefined);
  if (prepared.priorStageReference) custody.observe(prepared.priorStageReference);
  const observe = prepared.stageEvidence || prepared.contactIssuance ? ref => {
    prepared.stageEvidence?.observe(ref);
    prepared.contactIssuance?.observe(ref);
    custody.observe(ref);
  } : custody?.observe;
  function bind(ref, limit) {
    observe?.(ref);
    return evidenceIdentity(root, ref, limit, false, contactReadOptions(ref, checkContactIssuance, verifySourceAuthority));
  }
  if (result?.schemaVersion !== 'bubo-execution-result/v1' || result.apiVersion !== 2 || result.workflow !== WORKFLOW
      || result.operation !== operation || result.requestId !== requestId || result.requestSha256 !== requestRef.sha256
      || result.status !== 'succeeded' || !launched || result.hostContextSha256 !== launched.hostContextSha256) {
    fail('Native performance result does not bind the exact workflow, operation, request and context.');
  }
  checkContactIssuance?.();
  prepared.recheckRetainedBake?.();
  prepared.recheckFirstBakeRig?.();
  const verifyRigAuthority = prepared.rigCopy?.admitted.revalidateRights;
  verifySourceAuthority?.();
  verifyRigAuthority?.();
  bind({ path: launched.contextFile, sha256: launched.hostContextSha256 });
  for (const ref of prepared.scope.values()) {
    verifySourceAuthority?.();
    verifyRigAuthority?.();
    const reference = plain(ref);
    observe?.(reference);
    const assertReadAuthority = verifySourceAuthority && ref.assertReadAuthority ? () => {
      verifySourceAuthority();
      ref.assertReadAuthority();
    } : verifySourceAuthority ?? ref.assertReadAuthority;
    const readOptions = contactReadOptions(reference, checkContactIssuance, assertReadAuthority);
    if (ref.protectedEvidence) evidenceIdentity(root, reference, ref.limit, false, readOptions);
    else persistedIdentity(root, reference, ref.limit, readOptions);
  }
  prepared.revalidateRetiredBake?.();
  for (const ref of prepared.retiredBakeEvidence ?? []) bind(ref);
  if (prepared.retainedComposition) {
    const { receipt, curves, host } = prepared.retainedComposition;
    bind(receipt, COMPOSITION_LIMIT);
    bind(curves, TRACK_LIMIT);
    if (host) bind(host);
  }
  prepared.receiptEvidence = custody;
  verifySourceAuthority?.();
  verifyRigAuthority?.();
  verifyProtectedTool(root, selected, prepared);
  if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) fail('Native performance data envelope is missing.');
  if (prepared.rigCopy) return rigCopy.checkedResult(root, selected, prepared.rigCopy.staging, prepared.rigCopy.admitted, result.data,
    { request: requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 },
      resourceCatalogSha256: prepared.rigCopy.catalog, runtimeBuildSha256: prepared.rigCopy.build }, observe);
  if (prepared.registration)
    return prepared.registrationHandler.checkedResult(root, selected, result.data, operation, prepared.registration,
      requestRef, launched.hostContextSha256, prepared.build, prepared.observeRegistrationReceipt);
  if (prepared.stream?.request.profile === inferredLive.PROFILE) {
    const { data, commitReservation } = inferredLive.checkedResult(root, selected, result.data, prepared.stream, requestRef, launched.hostContextSha256,
      prepared.runtimeBuildSha256, observe, requestId);
    prepared.commitReservation = commitReservation;
    return data;
  }
  if (prepared.stream)
    return bufferedPlayback.checkedResult(root, selected, result.data, prepared.stream, requestRef,
      launched.hostContextSha256, prepared.runtimeBuildSha256);
  if (prepared.capturePreparation) {
    const admitted = prepared.capturePreparation;
    const collectOutput = pipeline.collect(root, new Map());
    return capturePreparation.verifyResult(root, selected, requestId, admitted.request, admitted.layout, admitted.tool.sha256,
      result.data, requestRef, launched.hostContextSha256, prepared.runtimeBuildSha256, (file, kind, limit, discovered, options) => {
        observe(file);
        return collectOutput(file, kind, limit, discovered, options);
      }, verifyCapturedInputs);
  }
  if (prepared.inference) {
    if (operation === 'speech') return localInference.checkSpeechResult(root, selected, result.data, prepared.inference.speech,
      { observe, ...sourceReadOptions, install: prepared.inference.install, conditioning: prepared.inference.conditioning,
        mapping: prepared.inference.mapping });
    const { workerTrack } = gnmInference.gnmResultEvidence(root, selected, operation, result.data, prepared.inference, prepared.backend, { observe });
    prepared.gnmWorkerTrack = workerTrack;
    return result.data;
  }
  if (prepared.diagnostic) return calibration.checkedResult(root, selected, prepared.diagnostic, result.data, observe);
  if (prepared.contact) return contactQa.checkedResult(root, selected, prepared.contact, result.data, observe);
  if (prepared.timing) return contactTiming.checkedResult(root, selected, prepared.timing, result.data, observe);
  if (['init', 'compose'].includes(operation) || result.data.manifest) {
    if (result.data.manifest?.path !== selected.manifest) fail('Native result references a different performance manifest.');
    bind(result.data.manifest);
  }
  if (operation === 'compose') {
    compositionEvidence(root, selected, result.data, observe);
  }
  if (operation === 'prepare-rig') {
    const { inspection } = rigEvidence(root, selected, { inspection: result.data.inspection, receipt: result.data.rigReceipt }, bind);
    if (result.data.review?.subject !== 'rig/' + inspection.sha256)
      fail('Native rig evidence differs from the allocated version or review subject.');
  }
  if (['bake', 'export', 'verify-package'].includes(operation) || operation === 'validate' && prepared.bakeReceipt) {
    if (result.data.valid !== true) fail('Native verification did not validate the candidate.');
    if (!result.data.verification) fail('Native verification omitted the exact verification artifact identity.');
    const received = { receipt: result.data.bakeReceipt, package: result.data.package, blend: result.data.blend,
      verification: result.data.verification };
    if (prepared.bakeReceipt && !equal(prepared.bakeReceipt, received.receipt))
      fail('Native verification returned a different bake receipt from the previously admitted result.');
    if (prepared.retainedBake && (!equal(prepared.retainedBake.package, received.package)
        || !equal(prepared.retainedBake.blend, received.blend)
        || prepared.retainedBake.verification && !equal(prepared.retainedBake.verification, received.verification)))
      fail('Native verification substituted a retained package, editable source or verification artifact.');
    const inventory = bakedInventory(root, selected, received, observe, prepared.rigApproval, checkContactIssuance);
    if (operation === 'bake' && !prepared.retainedComposition) {
      const composition = admitBakeComposition(root, selected, inventory.manifest, observe, undefined, true);
      prepared.retainedComposition = composition;
      prepared.bakeEvidence = { composition };
    }
    if (prepared.retainedComposition && !equal(inventory.curves, prepared.retainedComposition.curves))
      fail('Native bake returned a different composition from the admitted curves.');
    if (prepared.stageEvidence) {
      for (const item of inventory.items) observe(item);
      prepared.recheckStagePackage = inventory.recheck;
    }
  }
  prepared.recheckFirstBakeRig?.();
  return result.data;
}

function stageCommitCheck(prepared, admitted) {
  const observed = prepared.stageEvidence;
  return pipeline.admitAtCommit(prepared.revalidateAdmission, () => {
    prepared.revalidateRetiredBake?.();
    prepared.recheckRetainedBake?.();
    prepared.recheckFirstBakeRig?.();
    observed.verify();
    const verifyCustody = prepared.receiptEvidence.verify();
    const verifyDiscovery = admitted.revalidatePolicy();
    return () => {
      verifyDiscovery();
      prepared.recheckStagePackage?.();
      verifyCustody();
      prepared.revalidateRetiredBake?.();
      observed.verify();
      prepared.recheckRetainedBake?.();
      prepared.recheckFirstBakeRig?.();
    };
  });
}

function stageResult(stage, prepared, data) {
  if (stage === 'composition') return { curves: data.curves, composition: data.composition };
  if (stage === 'rig') return { inspection: data.inspection, receipt: data.rigReceipt };
  return { rigReview: prepared.rigApproval.review, blend: data.blend, package: data.package,
    verification: data.verification, receipt: data.bakeReceipt };
}

function retainStage(root, selected, name, data, envelope, prepared, admitted, owner) {
  const destination = selected.host + '/' + name + '-result.json';
  const result = stageResult(name, prepared, data);
  const beforeCommit = stageCommitCheck(prepared, admitted);
  const prior = prepared.priorStage;
  if (!prior && fs.existsSync(projectFile(root, destination)))
    fail('The host ' + name + ' receipt appeared during native execution.');
  if (!prior) write(root, destination, result, publication => {
    owner.retainStagePublication(publication, result, envelope, prepared.stageBuild, prepared.bakeEvidence);
    return beforeCommit();
  });
  else {
    const retained = name === 'bake' && prior.verification === undefined
      ? { ...prior, verification: bakedInventory(root, selected, prior).verification } : prior;
    if (!equal(retained, result)) fail('The immutable ' + name + ' identities changed.');
    beforeCommit()();
  }
}

function recoverStage(root, selected, operation, stage, prepared, admitted, witness) {
  const context = witness.launch.context;
  const data = checkedResult(prepared, selected, operation, witness.envelope, { contextFile: context.path, hostContextSha256: context.sha256 });
  const result = stageResult(stage, prepared, data);
  if (!equal(result, witness.result)) fail('The interrupted stage result differs from its verified native evidence.');
  const verifyCommit = stageCommitCheck(prepared, admitted)();
  pipeline.reconcileInterruptedWrite(root, selected.host + '/' + stage + '-result.json', witness, result, () => {
    witness.verify();
    verifyCommit();
  });
  return data;
}

function verifyRetiredBake(selected, prepared, admitted, witness) {
  const context = witness.launch.context;
  const data = checkedResult(prepared, selected, 'bake', witness.envelope, { contextFile: context.path, hostContextSha256: context.sha256 });
  stageCommitCheck(prepared, admitted)()();
  return stageResult('bake', prepared, data);
}

function createAdapter({ metadata = runtime, execute = transport.execute, lease = maintenance.run } = {}) {
  async function dispatch(root, selected, operation, prepared, info, owner) {
    let launched;
    prepared.checkContactIssuance?.();
    prepared.recheckMoveAuthority?.();
    const result = await execute(WORKFLOW, operation, prepared.options, prepared, info, false, {
      beforeLaunch(ownership) {
        prepared.checkContactIssuance?.();
        const verifyRigAuthority = prepared.rigCopy?.admitted.revalidateRights;
        const verifyConditioning = prepared.inference?.conditioning ? prepared.inference.revalidateRights : undefined;
        const verifySourceAuthority = prepared.inference?.gnm ? prepared.inference.revalidateRights
          : prepared.stream?.revalidateRights ?? prepared.verifyCapturedInputs ?? verifyConditioning;
        prepared.bindCaptureDispatch?.(ownership);
        verifySourceAuthority?.();
        for (const ref of prepared.scope.values()) {
          verifyRigAuthority?.();
          if (ref.protectedEvidence) {
            verifySourceAuthority?.();
            evidenceIdentity(root, plain(ref), ref.limit, false,
              { assertReadAuthority: prepared.verifyCapturedInputs ?? verifyConditioning ?? ref.assertReadAuthority });
          }
        }
        verifyRigAuthority?.();
        verifyProtectedTool(root, selected, prepared);
        prepared.rigCopy?.admitted.revalidateTool();
        prepared.contactIssuance?.observe(ownership.contextFile);
        prepared.auditLaunch?.({ request: prepared.requestRef,
          context: { path: ownership.contextFile, sha256: ownership.hostContextSha256 } });
        owner?.beforeLaunch(ownership, prepared.requestRef, prepared.stateRoot, prepared.stageBuild);
        try {
          const permission = prepared.revalidateAdmission?.();
          prepared.revalidateRetainedBake?.();
          prepared.revalidateRetiredBake?.();
          const verifyLaunchEvidence = () => {
            if (prepared.revalidateRetainedBake) permission?.();
            prepared.recheckBakeAdmission?.();
            if (prepared.priorStageReference) assertNoProtectedVoiceReference(root, prepared.priorStageReference);
            if (operation === 'bake' || prepared.retainedComposition || prepared.priorStage) prepared.stageEvidence?.verify();
          };
          if (prepared.recheckRetainedBake) prepared.recheckRetainedBake(verifyLaunchEvidence);
          else verifyLaunchEvidence();
          if (prepared.recheckFirstBakeRig) {
            prepared.recheckFirstBakeRig();
            permission?.();
          }
          prepared.checkContactIssuance?.();
          prepared.recheckMoveAuthority?.();
        } catch (error) {
          // The transport has not reached spawn. Close the retained launch
          // intent through the same no-child path as a synchronous spawn failure.
          owner?.closed({ pid: null, launchState: 'spawn-failed', spawned: false, status: null, signal: null });
          throw error;
        }
        launched = ownership;
      },
      ...(owner && { spawned: owner.spawned, closed: owner.closed }),
      ...(prepared.contactIssuance && { resultWritten({ resultFile, resultPhysical }) {
        if (!launched || resultFile !== path.posix.dirname(launched.contextFile) + '/result.json' || prepared.contactResult)
          fail('Native contact result custody does not bind the original dispatch writer.');
        prepared.contactResult = { path: resultFile, physical: resultPhysical };
      } })
    });
    owner?.returned();
    prepared.revalidateAdmission?.();
    const data = checkedResult(prepared, selected, operation, result, launched);
    prepared.revalidateAdmission?.();
    return { data, launched, envelope: result };
  }

  async function inference(root, operation, options) {
    const selected = localInference.locations(ident(options.task, 'task'));
    return lease(root, async () => {
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified();
      const speech = operation === 'speech';
      const provider = gnmInference.backends[operation];
      const capability = requireCapability(info, operation, provider);
      const backend = speech ? undefined : advertisedBackend(capability, operation, provider);
      if (!speech && process.platform !== 'win32') fail('GNM requires its registered Windows x64 Python and owned memory profile.');
      const inputs = info.folder && runtime.within(root, info.folder)
        ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
      const admit = controls => speech ? localInference.admitSpeech(root, selected, { ...options, runtimeRoots: inputs }, (selectedBackend, conditioning) => {
        const advertised = requireCapability(info, operation, selectedBackend);
        if (conditioning !== undefined) localInference.requireConditioningCapability(advertised);
      })
        : gnmInference.admitGnm(root, selected, options, operation, backend, diagnosticIdentity(info), controls);
      const admitted = admit();
      const { tool, toolRoot } = admitted, scope = new Map(admitted.scope);
      const toolRoots = admitted.toolRoots ?? [toolRoot];
      const key = speech ? 'speech' : 'gnm';
      const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/dispatch/' + requestId;
      if (!speech && inputs.some(folder => [selected.output, selected.staging, localInference.MEDIA_STATE, ...toolRoots]
        .some(candidate => localInference.overlaps(root, folder, candidate))))
        fail('The local inference roots overlap the verified Bubo dependency.');
      const requestRef = write(root, stateRoot + '/request.json', { schemaVersion: REQUEST, requestId, operation, [key]: admitted[key] });
      pipeline.collect(root, scope)(requestRef);
      const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
        roots: { state: selected.output, staging: selected.staging, tools: toolRoots, inputs, outputs: [], mediaState: localInference.MEDIA_STATE },
        policy: admitted.policy, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })), tools: [tool],
        budgets: admitted.bounds, permissions: { provisioning: false, promotion: false } };
      const nativeOptions = new Map([['root', root], ['request', requestRef.path]]);
      const revalidate = verifyAdmission(admitted);
      const prepared = { root, task: selected.task, stateRoot, context, options: nativeOptions, scope, requestRef, requestId, tool,
        inference: admitted, backend, revalidateAdmission() {
          admitted.verifyControls?.();
          return revalidate();
        } };
      const { data, launched } = await dispatch(root, selected, operation, prepared, info);
      const fresh = admit(admitted.controls);
      if (!equal(fresh[key], admitted[key]) || !equal(fresh.policy, admitted.policy) || !equal(fresh.tool, tool)
          || !equal(fresh.controls, admitted.controls)
          || !equal([...fresh.scope.values()], [...admitted.scope.values()])) fail('The inference selection changed during execution.');
      const pinned = diagnosticIdentity(info);
      const verifyCommit = pipeline.admitAtCommit(prepared.revalidateAdmission, prepared.receiptEvidence?.verify);
      const writeResult = (resultRoot, name, value) => pipeline.writeProducerControl(resultRoot, name, value, verifyCommit);
      const workerEvidence = prepared.gnmWorkerTrack ? { workerTrack: prepared.gnmWorkerTrack } : {};
      const contextRef = { path: launched.contextFile, sha256: launched.hostContextSha256 };
      // The outcome remains a custody record if the host stops before publishing provenance.
      const dispatchEvidence = speech
        ? { speechDispatch: { request: requestRef, context: contextRef } }
        : { dispatch: gnmInference.gnmDispatchBinding(requestRef, contextRef, admitted.preparation, admitted.controls) };
      const outcome = writeResult(root, stateRoot + '/' + operation + '-result.json',
        { ...data, pinned, requestId, ...workerEvidence, ...dispatchEvidence });
      prepared.receiptEvidence?.observe(outcome);
      if (speech) localInference.retainSpeech(writeResult, root, data, prepared, launched, pinned, outcome);
      else writeResult(root, stateRoot + '/gnm-provenance.json', { schemaVersion: 'hephaera-performance-verified-gnm/v1', requestId, pinned,
        request: requestRef, context: contextRef, result: outcome,
        capturePreparation: admitted.preparation, track: data.track, evidence: data.evidence, ...workerEvidence });
      return data;
    });
  }

  async function stream(root, options) {
    const selected = bufferedPlayback.locations(ident(options.task, 'task'));
    const operation = 'stream';
    return lease(root, async () => {
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified();
      const capability = requireCapability(info, operation);
      const build = info.capability.build;
      if (!build) fail('Performance streaming requires an exact verified Bubo build.');
      const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex');
      if (options.profile !== undefined && options.profile !== inferredLive.PROFILE) fail('Select a declared performance stream profile.');
      const nativeProvider = options.profile === inferredLive.PROFILE;
      const inputs = info.folder && runtime.within(root, info.folder)
        ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
      const admitted = nativeProvider ? inferredLive.admit(root, selected, options.selection, capability.audio2FaceLive, inputs)
        : bufferedPlayback.admit(root, selected, options.selection, capability.bufferedPlayback);
      const scope = new Map(admitted.scope);
      const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/dispatch/' + requestId;
      const requestRef = write(root, stateRoot + '/request.json', { schemaVersion: REQUEST, requestId, operation, stream: admitted.request });
      pipeline.collect(root, scope)(requestRef);
      const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
        roots: { state: selected.output, staging: selected.staging, tools: nativeProvider ? [admitted.toolRoot] : [], inputs, outputs: [],
          ...(nativeProvider && { mediaState: localInference.MEDIA_STATE }) },
        policy: admitted.policy, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })),
        tools: nativeProvider ? [admitted.tool] : [],
        budgets: admitted.bounds, permissions: { provisioning: false, promotion: false } };
      const nativeOptions = new Map([['root', root], ['request', requestRef.path]]);
      const prepared = { root, task: selected.task, stateRoot, context, options: nativeOptions, scope,
        requestRef, requestId, stream: admitted, tool: admitted.tool, runtimeBuildSha256,
        revalidateAdmission: nativeProvider ? verifyAdmission(admitted) : admitted.revalidateVoice };
      const { data } = await dispatch(root, selected, operation, prepared, info);
      if (nativeProvider) {
        pipeline.admitAtCommit(prepared.revalidateAdmission, prepared.receiptEvidence.verify)()();
        prepared.commitReservation?.();
      }
      return data;
    });
  }

  async function prepareCapture(root, options) {
    const operation = capturePreparation.OPERATION;
    const selected = capturePreparation.locations(ident(options.task, 'task'));
    return lease(root, async () => {
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified();
      requireCapability(info, operation);
      if (!info.capability.build) fail('Capture preparation requires an exact verified Bubo build.');
      const admitted = capturePreparation.admit(root, selected, options.selection);
      const { tool } = admitted, scope = new Map(admitted.scope);
      const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/dispatch/' + requestId;
      const inputs = info.folder && runtime.within(root, info.folder)
        ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
      if (inputs.some(folder => [selected.output, selected.staging, selected.host]
          .some(name => localInference.overlaps(root, folder, name)))) fail('Capture preparation overlaps the verified Bubo dependency.');
      const requestRef = write(root, stateRoot + '/request.json', {
        schemaVersion: REQUEST, requestId, operation, prepareCapture: admitted.request
      });
      pipeline.collect(root, scope)(requestRef);
      const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
        roots: { state: selected.output, staging: selected.staging, tools: [], inputs, outputs: [] },
        policy: admitted.policy, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })), tools: [tool],
        budgets: admitted.bounds, permissions: { provisioning: false, promotion: false } };
      const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(info.capability.build)).digest('hex');
      const receiptEvidence = pipeline.observeReceiptEvidence(root, 'Prepared capture outputs changed during result commitment:');
      const dispatchFiles = pipeline.observeFiles(root, 'Prepared capture outputs changed during result commitment:');
      receiptEvidence.observe(requestRef);
      dispatchFiles.observe(requestRef);
      function verifyCapturedInputs() {
        admitted.revalidateRights();
        dispatchFiles.verify();
      }
      function bindCaptureDispatch({ contextFile, hostContextSha256 }) {
        const ref = { path: contextFile, sha256: hostContextSha256 };
        dispatchFiles.observe(ref);
        evidenceIdentity(root, ref, undefined, false, { assertReadAuthority: verifyCapturedInputs });
        receiptEvidence.observe(ref);
      }
      const prepared = { root, task: selected.task, stateRoot, context, scope, requestRef, requestId, runtimeBuildSha256, tool,
        options: new Map([['root', root], ['request', requestRef.path]]), capturePreparation: admitted,
        receiptEvidence, bindCaptureDispatch, verifyCapturedInputs,
        revalidateAdmission() { verifyCapturedInputs(); return verifyCapturedInputs; } };
      const { data, launched } = await dispatch(root, selected, operation, prepared, info);
      const fresh = capturePreparation.admit(root, selected, options.selection, verifyCapturedInputs);
      if (!equal(fresh, admitted) || !equal([...fresh.scope.values()], [...admitted.scope.values()]))
        fail('The capture preparation selection changed during decoding.');
      const verifyCommit = pipeline.admitAtCommit(prepared.revalidateAdmission, receiptEvidence.verify);
      const handoff = write(root, capturePreparation.handoffPath(selected, requestId), {
        schemaVersion: capturePreparation.HOST_RECEIPT, task: selected.task, requestId, pinned: diagnosticIdentity(info),
        runtimeBuildSha256, request: requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 }, result: data
      }, verifyCommit);
      return { ...data, capturePreparation: handoff };
    });
  }

  async function registerProvider(root, operation, options) {
    const bundle = options.bundle === true;
    const handler = bundle ? providerBundle : providerRegistration;
    const selected = handler.locations(ident(options.task, 'task'));
    if (options.manifest || options.brief || !options.selection || options.bundle !== undefined && !bundle
        || options.execute !== undefined && (options.execute !== true || operation !== 'provision'))
      fail('Provider setup needs an exact task and selection. Execute is valid on provision only.');
    return lease(root, async () => {
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified(), capability = requireCapability(info, operation);
      if (!info.capability.build) fail('Provider setup requires the exact verified Bubo build.');
      const executeRegistration = options.execute === true;
      const runtimeRoots = info.folder && runtime.within(root, info.folder)
        ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
      const admit = () => handler.admit(root, selected, options.selection, capability, executeRegistration, runtimeRoots);
      const admitted = admit();
      const { tool, toolRoot } = admitted, scope = new Map(admitted.scope);
      const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/dispatch/' + requestId;
      const inputs = [...runtimeRoots, ...(admitted.inputs ?? [])];
      if (runtimeRoots.some(folder => [selected.output, selected.staging, selected.host, toolRoot, localInference.MEDIA_STATE]
          .some(name => localInference.overlaps(root, folder, name)))) fail('Provider setup overlaps the verified Bubo dependency.');
      const requestRef = write(root, stateRoot + '/request.json', { schemaVersion: REQUEST, requestId, operation,
        ...(bundle ? { bundleProvision: admitted.request } : { registration: admitted.request }) });
      pipeline.collect(root, scope)(requestRef);
      const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
        roots: { state: selected.output, staging: selected.staging, tools: [admitted.toolsRoot ?? toolRoot],
          inputs, outputs: [], mediaState: localInference.MEDIA_STATE },
        policy: admitted.policy, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })),
        tools: tool ? [tool] : [],
        budgets: admitted.bounds, permissions: { provisioning: executeRegistration, promotion: false } };
      const flags = new Map([['root', root], ['request', requestRef.path]]);
      if (executeRegistration) flags.set('execute', 'true');
      const resultEvidence = pipeline.observeFiles(root, 'Provider registration dispatch, installation or receipt changed during host commitment:');
      const inventory = pipeline.observeFiles(root, 'Provider registration inventory changed during host commitment:');
      resultEvidence.observe(requestRef);
      if (executeRegistration && !bundle) {
        resultEvidence.observe(admitted.request.installation);
        for (const file of admitted.inventoryFiles) inventory.observe(file);
      }
      const prepared = { root, task: selected.task, stateRoot, context, options: flags, scope, requestRef, requestId,
        tool, registration: admitted, registrationHandler: handler, build: info.capability.build,
        observeRegistrationReceipt: resultEvidence.observe,
        auditLaunch({ context: dispatched }) { resultEvidence.observe(dispatched); },
        revalidateAdmission: verifyAdmission(admitted) };
      const { data, launched } = await dispatch(root, selected, operation, prepared, info);
      const fresh = admit();
      if (!equal(fresh, admitted) || !equal([...fresh.scope.values()], [...admitted.scope.values()]))
        fail('Provider setup authority or selection changed during inventory verification.');
      if (executeRegistration) write(root, stateRoot + (bundle ? '/bundle-result.json' : '/registration-result.json'), {
        schemaVersion: bundle ? 'hephaera-performance-verified-bundle/v1' : 'hephaera-performance-verified-registration/v1',
        request: requestRef,
        context: { path: launched.contextFile, sha256: launched.hostContextSha256 }, pinned: diagnosticIdentity(info),
        authorization: admitted.authorization, receipt: data.receipt
      }, () => {
        const verifyAuthority = prepared.revalidateAdmission();
        const verify = () => {
          inventory.verify();
          resultEvidence.verify();
          // Recheck files observed early in the scan and the descriptor that defines their closure.
          inventory.verify();
          resultEvidence.verify();
          verifyAuthority();
        };
        verify();
        return verify;
      });
      return data;
    });
  }

  async function prepareRigCopy(root, options) {
    const operation = rigCopy.OPERATION, selected = rigCopy.locations(ident(options.task, 'task'));
    return lease(root, async () => {
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified();
      requireCapability(info, operation);
      const catalog = info.pinned.resourceCatalogSha256, build = info.capability.build;
      if (!build || build.resourceCatalogSha256 !== catalog || !pipeline.SHA.test(catalog || ''))
        fail('Rig-copy preparation requires an exact verified Bubo build and resource catalogue.');
      const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex');
      const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/dispatch/' + requestId;
      const staging = selected.staging + '/' + requestId, state = selected.state + '/' + requestId;
      const inputs = info.folder && runtime.within(root, info.folder)
        ? [path.relative(root, info.folder).split(path.sep).join('/')] : [];
      if (inputs.some(folder => [stateRoot, state, staging].some(output => localInference.overlaps(root, folder, output))))
        fail('Rig-copy preparation overlaps the verified Bubo dependency.');
      const admitted = rigCopy.admit(root, selected, staging, options.selection,
        (projectRoot, selection, assertReadAuthority) => verifyBlender(projectRoot, selection, undefined, assertReadAuthority));
      const scope = new Map(admitted.scope);
      if (admitted.policy.libraries.some(({ root: library }) => [stateRoot, state, staging].some(name => {
        const output = projectFile(root, name), directory = runtime.native(library);
        return runtime.within(directory, output) || runtime.within(output, directory);
      }))) fail('Rig-copy preparation overlaps a configured read-only asset library.');
      const requestRef = write(root, stateRoot + '/request.json', { schemaVersion: REQUEST, requestId, operation, ...admitted.request });
      pipeline.collect(root, scope)(requestRef);
      const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
        roots: { state, staging, tools: [], inputs, outputs: [] }, policy: admitted.policy,
        references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })),
        tools: [admitted.tool], budgets: admitted.bounds, permissions: { provisioning: false, promotion: false } };
      const custody = pipeline.observeReceiptEvidence(root, 'Rig-copy dispatch or output changed during commitment:');
      custody.observe(requestRef);
      const prepared = { root, task: selected.task, stateRoot, requestRef, requestId, context, scope, tool: admitted.tool,
        options: new Map([['root', root], ['request', requestRef.path]]), revalidateAdmission: verifyAdmission(admitted),
        receiptEvidence: custody,
        auditLaunch({ context: file }) { custody.observe(file); },
        rigCopy: { admitted, staging, catalog, build: runtimeBuildSha256 } };
      const { data, launched } = await dispatch(root, selected, operation, prepared, info);
      const verifyCommit = pipeline.admitAtCommit(prepared.revalidateAdmission, () => {
        const settle = custody.verify();
        admitted.revalidateTool();
        return () => { settle(); admitted.revalidateTool(); };
      });
      const handoff = write(root, stateRoot + '/verified-rig-copy.json', {
        schemaVersion: rigCopy.HOST_RECEIPT, requestId, task: selected.task, pinned: diagnosticIdentity(info),
        selection: admitted.selection, request: requestRef, context: { path: launched.contextFile, sha256: launched.hostContextSha256 },
        runtimeBuildSha256, result: data
      }, () => {
        admitted.revalidateRights();
        verifyBlender(root, admitted.tool, undefined, admitted.revalidateReadAuthority);
        return verifyCommit();
      });
      return { ...data, rigCopy: handoff };
    });
  }

  async function doctor(options, operation = 'doctor') {
    const root = rootDirectory(options.root);
    let dependency = null, capability = null, blocker = null;
    try {
      const info = metadata.dependency();
      dependency = diagnosticIdentity(info);
      capability = await lease(root, () => requireCapability(metadata.verified(), operation));
    } catch (error) { blocker = error.message; }
    let subject = null, authoring, protectedDialogue;
    if (options.manifest) subject = stateDetail(root, locationFromManifest(options.manifest));
    if (options.brief) {
      pipeline.protectProducerMetadata(root, options.brief);
      const brief = read(root, options.brief);
      pipeline.protectProducerMetadata(root, brief.rights, brief.audio?.output);
      const rights = readEvidence(root, brief.rights);
      const task = ident(rights.task, 'task'), asset = ident(rights.asset, 'asset');
      const admitted = admitBrief(root, options.brief, { task, asset }, operation);
      try { requireRecipeCapability(capability, admitted.recipeSchema); }
      catch (error) { blocker ??= error.message; }
      subject = { brief: admitted.briefRef, mode: admitted.brief.mode, task, asset, engine: admitted.policy.engine.effectiveEngine };
      authoring = admitted.authoring;
      protectedDialogue = admitted.brief.audio?.output;
    }
    if (operation === 'setup') {
      const prerequisites = [{ stage: 'runtime', status: blocker ? 'blocked' : 'capability-verified', ...(blocker ? { reason: blocker } : {}) }];
      if (authoring) {
        try { verifyBlender(root, authoring.blender, protectedDialogue); prerequisites.push({ stage: 'blender', status: 'executable-identity-verified' }); }
        catch (error) { prerequisites.push({ stage: 'blender', status: 'blocked', reason: error.message }); blocker ??= error.message; }
      }
      return { schemaVersion: 'hephaera-performance-setup/v1', workflow: WORKFLOW, subject, dependency, capability, blocker,
        prerequisites, installation: false, gpuProbed: false };
    }
    return { schemaVersion: 'hephaera-performance-doctor/v1', workflow: WORKFLOW, subject,
      dependency, capability, blocker, scope: 'verified runtime metadata', installation: false, gpuProbed: false };
  }

  async function moveDirectory(root, selected, move, policy, grant, publication, original) {
    const operation = 'move-directory';
    const info = metadata.verified();
    const capability = requireCapability(info, operation).directoryMove;
    if (capability?.operation !== operation || capability.mode !== 'atomic-no-replace'
        || capability.scope !== 'performance-publication' || capability.platformSupported !== true)
      fail('The pinned runtime lacks a native atomic no-replace move for this host.');
    const publishing = move.action === 'publish';
    const scope = new Map(), collect = pipeline.collect(root, scope);
    const checkContactIssuance = publishing ? publication?.checkContactIssuance : undefined;
    const scopedReadOptions = activeReadOptions(checkContactIssuance);
    const add = (reference, kind, limit, discovered, readOptions) => collect(reference, kind, limit, discovered,
      scopedReadOptions ? scopedReadOptions(reference, readOptions?.assertReadAuthority) : readOptions);
    if (!publishing && original && (!equal(original.ref, grant)
        || move.source !== original.originalMove?.destination || !equal(move.identity, original.originalMove.identity)))
      fail('Withdrawal requires the exact original native publication and physical directory owner.');
    const withdrawal = publishing ? undefined : admitWithdrawalPolicy(root, selected, original, add);
    const current = publishing
      ? pipeline.withContactReadGuard(root, checkContactIssuance, () =>
        pipeline.collectPolicy(root, selected.task, { engine: policy.engine.effectiveEngine }, null, add, undefined,
          { scopedReadOptions, checkPlayback: publication?.checkPlayback }))
      : withdrawal.policy;
    if (publishing && !equal(current, policy)) fail('The protected publication policy changed before the directory move.');
    for (const relative of [move.source, move.destination]) {
      const file = projectFile(root, relative);
      if (current.libraries.some(item => {
        const library = runtime.native(item.root);
        return runtime.within(file, library) || runtime.within(library, file);
      })) fail('Performance directory moves must stay outside current read-only asset libraries.');
    }
    add(grant, 'rights');
    if (publication) add(publication.ownership, 'input');
    const requestId = 'perf-' + crypto.randomUUID(), stateRoot = selected.host + '/promotion-native/' + requestId;
    const requestRef = write(root, stateRoot + '/request.json', { schemaVersion: REQUEST, requestId, operation, directoryMove: move });
    add(requestRef);
    const options = new Map([['root', root], ['request', requestRef.path]]);
    const context = { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task: selected.task,
      roots: { state: stateRoot, staging: selected.staging, tools: [], inputs: [], outputs: ['assets/models'] },
      policy: current, references: [...scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })), tools: [],
      budgets: { timeoutSeconds: 30, maxLogBytes: 8192 }, permissions: { provisioning: false, promotion: true } };
    const prepared = { root, task: selected.task, stateRoot, context, options, scope, requestRef, requestId,
      auditLaunch: publication?.record };
    if (withdrawal) prepared.recheckMoveAuthority = () => {
      withdrawal.recheck();
      if (!original) return;
      const stat = fs.lstatSync(projectFile(root, move.source), { bigint:true, throwIfNoEntry:false });
      const { device, inode, birthtimeUnixNanoseconds } = move.identity;
      if (!stat?.isDirectory() || String(stat.dev) !== device || String(stat.ino) !== inode
          || String(stat.birthtimeNs) !== birthtimeUnixNanoseconds)
        fail('The original owned directory changed before withdrawal.');
    };
    const checkMove = publishing ? checkContactIssuance : withdrawal.check;
    const { data } = await pipeline.withContactReadGuard(root, checkMove, () =>
      dispatch(root, selected, operation, prepared, info));
    const { status, ...observed } = data;
    if (!['moved', 'destination-exists'].includes(status) || !equal(observed, move))
      fail('Native directory move returned a different request or ownership identity.');
    return status;
  }
  function revalidatePublication(root, selected, state, expectedManifest, expectedResult, expectedRigApproval, priorDialogue,
    checkContactIssuance, checkPlayback) {
    checkContactIssuance?.();
    const evidence = pipeline.observeReceiptEvidence(root, 'Source or rig evidence changed during final publication checks.');
    const taskPolicy = selected.taskRoot + '/TASK.md';
    evidence.observe(taskPolicy);
    evidenceIdentity(root, taskPolicy, JSON_LIMIT, true, contactReadOptions(taskPolicy, checkContactIssuance));
    const admitted = admitBrief(root, state.brief, selected, 'verify-package', evidence.observe, undefined,
      activeReadOptions(checkContactIssuance), checkPlayback);
    if (!equal(admitted.policy, state.policy)) fail('The exact performance source policy changed before receipt commitment.');
    if (expectedManifest?.path !== selected.manifest)
      fail('Publication requires the exact verified performance manifest.');
    const init = admittedInitialization(root, selected, admitted.recipe, expectedManifest, expectedResult, evidence.observe, { checkContactIssuance }).result;
    let retainedBake;
    if (expectedRigApproval) {
      for (const name of ['bake-result.json', 'rig-result.json', 'decisions/rig']) evidence.observe(selected.host + '/' + name);
      if (expectedRigApproval.decision) evidence.observe(expectedRigApproval.decision);
      const baked = stageReceipt(root, selected, 'bake');
      if (!baked || !equal(baked.receipt, expectedRigApproval.bakeReceipt))
        fail('The bake receipt differs from the exact verified package.');
      const rig = stageReceipt(root, selected, 'rig');
      const approval = admitRigApproval(root, selected, { rig, baked }, (value, _kind, limit) => {
        evidence.observe(value);
        return evidenceIdentity(root, value, limit, false, contactReadOptions(value, checkContactIssuance));
      });
      if (!equal({ ...approval, bakeReceipt: baked.receipt }, expectedRigApproval))
        fail('The exact performance rig approval changed before receipt commitment.');
      retainedBake = bakedInventory(root, selected, baked, evidence.observe, approval, checkContactIssuance);
      for (const item of retainedBake.items) evidence.observe(item);
    }
    const revalidateDialogue = priorDialogue ?? admitted.revalidateVoice;
    const revalidateAdmission = verifyAdmission(admitted, revalidateDialogue);
    function prepareRecheck() {
      checkContactIssuance?.();
      const permission = revalidateAdmission?.();
      return () => {
        checkContactIssuance?.();
        retainedBake?.recheck();
        const verifyEvidence = evidence.verify();
        const verifyDiscovery = admitted.revalidatePolicy?.();
        const currentDialogue = revalidateDialogue?.();
        permission?.();
        currentDialogue?.();
        verifyDiscovery?.();
        retainedBake?.recheck();
        verifyEvidence();
        checkContactIssuance?.();
      };
    }
    evidence.verify();
    return { initialization: init, prepareRecheck, recheck: () => prepareRecheck()(), revalidateDialogue };
  }
  function admitWithdrawalPolicy(root, selected, original, collect = pipeline.collect(root, new Map())) {
    // Ownership authorizes recovery independently of the earlier promotion grant.
    // Use the original engine receipt when available and inspect current library boundaries.
    const roles = { readOnly: true }, snapshots = new Map(), references = new Map();
    const observation = pipeline.observeFiles(root, 'Withdrawal policy file changed:');
    const nameOf = reference => typeof reference === 'string' ? reference : reference?.path;
    function checkDiscovered(ref) {
      pipeline.protectProducerMetadata(root, ref, undefined, roles);
      if (typeof ref !== 'string') references.set(ref.path, ref);
    }
    function check(reference) {
      const stamp = snapshots.get(nameOf(reference));
      if (stamp) observation.verify();
      return stamp;
    }
    function scopedReadOptions(reference) {
      const name = nameOf(reference);
      checkDiscovered(reference);
      observation.observe(name);
      if (!snapshots.has(name)) snapshots.set(name, fs.lstatSync(projectFile(root, name), { bigint: true }));
      return { expectedFile: check(reference), assertReadAuthority() {
        checkDiscovered(reference);
        observation.verify();
      } };
    }
    function add(reference, kind, limit, discovered) {
      const ref = collect(reference, kind, limit, discovered, scopedReadOptions(reference));
      checkDiscovered(ref);
      return ref;
    }
    function recheck() {
      original?.recheck();
      observation.verify();
      pipeline.protectProducerInventory(root, [...references.values()], roles);
      observation.verify();
    }
    original?.recheck();
    const policy = pipeline.collectPolicy(root, selected.task, {}, null, add, observation.observe,
      { withdrawal: true, withdrawalEngine: original?.engine, checkDiscovered, scopedReadOptions });
    recheck();
    return { policy, recheck, check };
  }
  function withdrawalPolicy(root, selected, original) {
    return admitWithdrawalPolicy(root, selected, original).policy;
  }
  async function run(operation, options) {
    const root = rootDirectory(options.root);
    if (operation === 'provision' || operation === 'setup' && options.selection) return registerProvider(root, operation, options);
    if (operation === 'doctor' || operation === 'setup') return doctor(options, operation);
    if (operation === capturePreparation.OPERATION) return prepareCapture(root, options);
    if (operation === rigCopy.OPERATION) return prepareRigCopy(root, options);
    if (operation === 'speech' || Object.hasOwn(gnmInference.backends, operation)) return inference(root, operation, options);
    if (operation === 'stream') return stream(root, options);
    let selected;
    if (operation === 'init') {
      const task = ident(options.task, 'task'), asset = ident(options.asset, 'asset'), version = ident(options.version, 'version');
      selected = { task, asset, version, ...locations(task, asset, version) };
      ident(options.actor, 'actor');
    } else {
      if (!nativeOperations.has(operation)) fail('Unknown performance operation.');
      selected = locationFromManifest(options.manifest);
    }
    if (operation === 'status') return stateDetail(root, selected);
    let issuedReadGuard = options.checkContactIssuance;
    return lease(root, () => pipeline.withContactReadGuard(root, ref => issuedReadGuard?.(ref), async () => {
      options.checkContactIssuance?.();
      transition.assertProductionAllowed(root, WORKFLOW + ' ' + operation);
      const info = metadata.verified();
      const capability = requireCapability(info, operation);
      // Later workers can add grants and DTOs for those operations. The host
      // must never forward a newly advertised operation through a prior schema.
      if (!foundation.has(operation)) fail('The current host does not admit performance ' + operation + '.');
      const initInputs = operation === 'init'
        ? pipeline.observeReceiptEvidence(root, 'The interrupted initialization input changed:')
        : undefined;
      const stage = nativeOwnership.stageName(operation);
      const forPublication = operation === 'verify-package' && options.forPublication === true;
      const forInputReview = operation === 'validate' && options.forInputReview === true;
      const stageEvidence = stage || forPublication || forInputReview
        ? pipeline.observeFiles(root, 'Performance stage evidence changed during receipt commitment:')
        : undefined;
      let timingState;
      if (operation === contactTiming.OPERATION) {
        const custody = contactCustody(root);
        contactTiming.primeSelection(selected, { measurement: options.measurement }, custody.prime, true);
        issuedReadGuard = custody.check;
        const initialization = nativeOwnership.readSettledInitialization(root, selected).value;
        timingState = retainedState(root, selected, info, stageEvidence?.observe, initialization);
        const contactTimingAdmission = earlyTimingAdmission(root, selected, timingState, options.measurement, custody);
        options = { ...options, contactTimingAdmission };
      }
      const checkContactIssuance = options.contactTimingAdmission?.custody.check ?? options.checkContactIssuance;
      const taskPolicy = selected.taskRoot + '/TASK.md';
      const readOnly = pipeline.readOnlyProducerOperation(operation);
      pipeline.protectProducerMetadata(root, taskPolicy, options.contactTimingAdmission?.dialogue, { readOnly });
      initInputs?.observe(taskPolicy);
      stageEvidence?.observe(taskPolicy);
      evidenceIdentity(root, taskPolicy, JSON_LIMIT, true, contactReadOptions(taskPolicy, checkContactIssuance));
      let admitted, manifest, parentManifest, state, initBinding;
      function contextForInit(request, nativeRecipe) {
        const original = { ...admitted, nativeRecipe };
        const { scope, add } = protectedScope(root, selected, original, null, parentManifest);
        add(request);
        return performanceContext(root, selected, original, info, scope);
      }
      if (operation === 'init') {
        const existing = fs.lstatSync(projectFile(root, selected.host + '/init-result.json'), { throwIfNoEntry: false });
        const interruptedResult = existing?.isFile()
          && (existing.nlink === 2 || existing.nlink === 1 && nativeOwnership.canReconcileInitResult(root, selected));
        if (existing && !interruptedResult) {
          if (nativeOwnership.unsettledInitialization(root, selected, existing))
            fail('Performance initialization is incomplete and its exact retired publication witness is unavailable. Preserve its files.');
          fail('Native performance version already exists.');
        }
        admitted = admitBrief(root, options.brief, selected, operation, initInputs.observe,
          schema => requireRecipeCapability(capability, schema));
        if (options['parent-manifest']) {
          const parent = locationFromManifest(options['parent-manifest']);
          if (parent.task !== selected.task || parent.asset !== selected.asset || parent.version === selected.version)
            fail('A performance revision requires a different version of the same task and asset.');
          initInputs.observe(parent.host + '/init-result.json');
          const { value: { manifest: previous } } = nativeOwnership.readSettledInitialization(root, parent, { reconcileFinished: true });
          if (previous?.path !== parent.manifest) fail('Retained parent manifest identity changed.');
          initInputs.observe(previous);
          parentManifest = evidenceIdentity(root, previous, JSON_LIMIT);
        }
        state = { schemaVersion: HOST, task: selected.task, asset: selected.asset, version: selected.version,
          actor: options.actor, mode: admitted.brief.mode, brief: admitted.briefRef, parentManifest,
          policy: admitted.policy, pinned: diagnosticIdentity(info) };
        const basis = protectedScope(root, selected, admitted, null, parentManifest).scope;
        for (const value of basis.values()) initInputs.observe(value);
        initBinding = initialization.binding(state, performanceContext(root, selected, admitted, info, basis), info);
        if (interruptedResult) {
          return nativeOwnership.run(root, selected, operation, owner =>
            initialization.recoverResult(root, selected, state, admitted.recipe, initBinding, owner,
              verifyAdmission(admitted), initInputs, admitted.revalidatePolicy, contextForInit),
          initBinding.initializationSha256, { recoverInitResult: true });
        }
      } else ({ admitted, manifest } = nextState(root, selected, info, operation, stageEvidence?.observe, options, timingState));
      function forRigReview(data, prepared) {
        if (operation !== 'prepare-rig' || options.forReview !== true) return data;
        return { ...data, revalidateSource: stageCommitCheck(prepared, admitted)() };
      }
      return nativeOwnership.run(root, selected, operation, async owner => {
        const recovery = stage && owner.previousStagePublication();
        if (recovery) {
          const retiredBake = operation === 'bake' ? owner.previousBakeCompletion({ recoverStage: true }) : undefined;
          const prepared = prepare(root, selected, operation, admitted, manifest, parentManifest, info, options, stageEvidence, { recovery, retiredBake });
          return forRigReview(recoverStage(root, selected, operation, stage, prepared, admitted, recovery), prepared);
        }
        const bakeAdmission = operation === 'bake'
          ? pipeline.observeFiles(root, 'The host bake receipt changed before native launch:') : undefined;
        let priorStage, priorStageReference;
        if (stage) {
          const stagePath = selected.host + '/' + stage + '-result.json';
          bakeAdmission?.observe(stagePath);
          if (fs.existsSync(projectFile(root, stagePath))) {
            let legacy;
            priorStage = stageReceipt(root, selected, stage, (ref, _limit, legacyReceipt) => {
              stageEvidence.observe(ref);
              if (typeof ref !== 'string') {
                priorStageReference = ref;
                legacy = legacyReceipt;
              }
            });
            if (!priorStage) fail('The existing host ' + stage + ' receipt changed before native launch.');
            if (legacy) owner.retainStageAdmission(priorStageReference, stageEvidence.verify);
          } else if (nativeOwnership.requireSettledStage(root, selected, stage).exists) {
            fail('The host ' + stage + ' receipt appeared before native launch.');
          }
        }
        const retainedHostBake = operation === 'bake' ? priorStage ?? null : undefined;
        const retiredBake = operation === 'bake' && !retainedHostBake ? owner.previousBakeCompletion() : undefined;
        const recoveredBake = retiredBake && verifyRetiredBake(selected,
          prepare(root, selected, operation, admitted, manifest, parentManifest, info, options, stageEvidence,
            { recovery: retiredBake, retiredBake }),
          admitted, retiredBake);
        let resumed, reservation;
        if (operation === 'init') {
          reservation = initialization.reserve(root, selected, state, admitted.recipe, initBinding, owner, {
            revalidateAdmission: verifyAdmission(admitted), admittedInputs: initInputs, revalidatePolicy: admitted.revalidatePolicy
          });
          admitted.nativeRecipe = reservation.nativeRecipe;
          resumed = initialization.pendingManifest(root, selected, admitted, parentManifest, reservation, owner, contextForInit, initInputs.observe);
          if (resumed) requireCapability(info, 'validate');
        }
        const nativeOperation = resumed ? 'validate' : operation;
        const prepared = prepare(root, selected, nativeOperation, admitted, resumed?.manifest ?? manifest, parentManifest, info, options,
          stageEvidence, { recoveredBake, retiredBake, retainedHostBake, priorStage, priorStageReference });
        prepared.recheckBakeAdmission = bakeAdmission?.verify;
        if (initInputs) {
          for (const ref of prepared.scope.values()) initInputs.observe(ref);
          prepared.auditLaunch = ({ context }) => initInputs.observe(context);
        }
        const { data, launched, envelope } = await dispatch(root, selected, nativeOperation, prepared, info, owner);
        checkContactIssuance?.();
        const fresh = admitBrief(root, admitted.briefRef, selected, operation, undefined, undefined,
          activeReadOptions(checkContactIssuance), options.checkPlayback);
        if (!equal(fresh.policy, admitted.policy) || !equal([...fresh.references.values()], [...admitted.references.values()]))
          fail('Performance source policy or evidence changed during execution.');
        if (operation === 'init') {
          if (resumed && (data.valid !== true || data.stage !== 'initialized' || data.mode !== admitted.brief.mode
              || !equal(data.manifest, resumed.manifest))) fail('Native validation did not accept the exact initialized manifest.');
          initInputs.observe(data.manifest);
          initInputs.observe(reservation.reference);
          initialization.boundRecipe(root, selected, admitted.recipe, reservation.reference, data.manifest, initInputs.observe);
          const result = { manifest: data.manifest, requestId: prepared.requestId, reservation: reservation.reference,
            audioOutput: admitted.brief.audio?.output ?? null,
            ...(resumed && { recoveredFrom: resumed.launch.request, recoveredContext: resumed.launch.context }) };
          write(root, selected.host + '/init-result.json', result, publication => {
            const recheck = prepared.revalidateAdmission?.();
            owner.retainInitPublication(publication, result);
            return () => {
              const verifyDiscovery = admitted.revalidatePolicy?.();
              const verifyInputs = initInputs.verify();
              recheck?.();
              prepared.revalidateAdmission?.();
              verifyDiscovery?.();
              verifyInputs();
            };
          });
          return resumed ? { manifest: data.manifest, mode: data.mode, stage: data.stage } : data;
        }
        if (stage) {
          retainStage(root, selected, stage, data, envelope, prepared, admitted, owner);
        } else if (prepared.diagnostic) {
          const receipt = calibration.retain(root, prepared, launched, diagnosticIdentity(info), data);
          return { ...data, receipt };
        } else if (prepared.contact) {
          const receipt = contactQa.retain(root, prepared, launched, diagnosticIdentity(info), data, envelope, execute === transport.execute);
          return { ...data, receipt };
        } else if (prepared.timing) {
          const receipt = contactTiming.retain(root, prepared, launched, diagnosticIdentity(info), data, envelope, execute === transport.execute);
          return { ...data, receipt };
        } else {
          const permission = prepared.revalidateAdmission?.();
          prepared.recheckRetainedBake?.(permission);
        }
        if (forInputReview || forPublication) {
          const reviewInputs = { brief:admitted.briefRef, recipe:admitted.recipe, nativeRecipe:admitted.nativeRecipe,
            material:admitted.reviewInputs };
          if (forInputReview)
            return { ...data, reviewInputs, revalidateSource:stageCommitCheck(prepared, admitted)() };
          const output = admitted.brief.audio?.output;
          const reference = output && [...prepared.scope.values()].find(ref => ref.path === output.path);
          if (output && (reference?.sha256 !== output.sha256 || typeof reference.assertReadAuthority !== 'function'))
            fail('Publication requires the exact registered dialogue read authority.');
          const voiceState = admitted.brief.audio?.kind === 'VOICE' ? admitted.brief.audio.state : undefined;
          const dialogueRead = output && { output, assertReadAuthority: reference.assertReadAuthority,
            ...(voiceState && { voiceState }) };
          const { inspection, receipt, review } = prepared.rigApproval;
          return { ...data, reviewInputs, composition:prepared.retainedComposition, bakedRig:{ inspection, receipt, review },
            rigApproval: { ...prepared.rigApproval, bakeReceipt: prepared.bakeReceipt }, dialogueRead,
            verifyReleaseContact: prepared.verifyReleaseContact,
            revalidateSource: stageCommitCheck(prepared, admitted)(), rebindMovedRuntimeFile: stageEvidence.rebindMovedFile };
        }
        return forRigReview(data, prepared);
      }, initBinding?.initializationSha256);
    }));
  }
  return { doctor, run, moveDirectory, revalidatePublication, withdrawalPolicy, preflightReleaseContact };
}

module.exports = { requireCapability, createAdapter, ...createAdapter() };
