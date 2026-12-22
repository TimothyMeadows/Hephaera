'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const modelReview = require('./model-review.cjs');
const { BINARY_LIMIT, CACHE, JSON_LIMIT, SHA, budgets, collect, collectPolicy, currentExpiry, equal, evidenceIdentity, fail,
  fields, observeAuthorizations, observeFiles, projectFile, readEvidence } = require('./performance-pipeline.cjs');
const { overlaps } = require('./performance-inference.cjs');

const OPERATION = 'prepare-rig-copy';
const PLAN = 'bubo-performance-rig-preparation/v1';
const SELECTION = 'hephaera-performance-rig-copy-selection/v1';
const HOST_RECEIPT = 'hephaera-performance-verified-rig-copy/v1';
const INPUT_LIMIT = 65_536;
const VERTEX_LIMIT = 16_384;
const ATTEMPT = /^rig-copy-[a-f0-9]{32}$/;

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + task;
  return { task, taskRoot, state: taskRoot + '/performance-rig-copy', host: taskRoot + '/performance-rig-copy-host',
    staging: '.art-staging/model-to-performance/' + task + '/rig-copies' };
}

function requireProfile(capability) {
  if (capability.schemaVersions.rigPreparation !== PLAN || capability.platformLimits?.rigCopyMaxVertices !== VERTEX_LIMIT
      || capability.platformLimits?.rigCopyCompletionSupported !== true)
    fail('Pinned Bubo lacks the supported rig-copy recipe or physical completion profile on this platform.');
}

function exactPath(base, file, suffix) {
  if (file?.path !== base + '/' + suffix) fail('Native rig-copy evidence escaped its exact allocated attempt.');
  return file;
}

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name === name.trim()
    && Buffer.byteLength(name) <= 63 && !/\p{Cc}/u.test(name);
}

function digest(value) {
  return typeof value === 'string' && SHA.test(value);
}

function fileState(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function sameEntry(first, second) {
  return Boolean(first?.ino && second?.ino && first.ino === second.ino && first.dev === second.dev);
}

function aliases(first, second) {
  return first.sha256 === second.sha256 || runtime.samePath(first.file, second.file) || sameEntry(first.entry, second.entry);
}

function observeTool(file, before) {
  if (!before?.isFile() || before.nlink !== 1n || !before.ino)
    fail('Select a stable, single-link Blender executable.');
  return () => {
    runtime.components(file);
    const after = fileState(file);
    if (!sameEntry(before, after) || ['birthtimeNs', 'mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'].some(key => before[key] !== after[key]))
      fail('Selected Blender executable changed during rig-copy commitment.');
  };
}

function admit(root, selected, staging, selectionPath, verifyBlender) {
  if (typeof selectionPath !== 'string' || path.posix.extname(selectionPath).toLowerCase() !== '.json')
    fail('Select a JSON rig-copy dispatch file. Open the editable source only through its authorized source reference.');
  const scope = new Map(), register = collect(root, scope);
  const observed = observeFiles(root, 'Rig-copy input or policy changed:');
  const rights = observeAuthorizations(root);
  let assertControl;
  function outsideOutput(name) {
    if ([selected.state, selected.host, staging].some(folder => overlaps(root, folder, name)))
      fail('Rig-copy inputs overlap the allocated private state or output.');
  }
  function add(value, kind, limit, discovered, options) {
    const name = typeof value === 'string' ? value : value?.path;
    outsideOutput(name);
    assertControl?.(projectFile(root, name), value?.sha256);
    observed.observe(value);
    return register(value, kind, limit, discovered, options);
  }
  const selection = add(selectionPath, 'input', INPUT_LIMIT, true);
  const value = fields(readEvidence(root, selection, INPUT_LIMIT), ['schemaVersion', 'source', 'plan', 'review', 'authorization', 'blender', 'budgets'],
    ['engine'], 'rig-copy selection');
  if (value.schemaVersion !== SELECTION || value.engine !== undefined && typeof value.engine !== 'string')
    fail('Select a versioned rig-copy dispatch and the current engine.');
  const bounds = budgets(value.budgets);
  const sourceSpec = fields(value.source, ['path', 'sha256'], [], 'rig-copy source');
  if (typeof sourceSpec.path !== 'string' || path.posix.extname(sourceSpec.path).toLowerCase() !== '.blend' || !digest(sourceSpec.sha256))
    fail('Rig-copy preparation requires an exact editable .blend source.');
  outsideOutput(sourceSpec.path);
  function physical(file, sha256) { return { file, sha256, entry: fileState(file) }; }
  const original = physical(projectFile(root, sourceSpec.path), sourceSpec.sha256);
  observed.observe(sourceSpec);

  const toolSpec = fields(value.blender, ['path', 'sha256'], [], 'Blender executable');
  if (typeof toolSpec.path !== 'string' || !path.isAbsolute(runtime.native(toolSpec.path)) || !digest(toolSpec.sha256))
    fail('Select an exact absolute Blender executable and its SHA-256.');
  const executable = path.resolve(runtime.native(toolSpec.path));
  runtime.syntax(executable);
  runtime.components(executable);
  const executableIdentity = physical(executable, toolSpec.sha256);
  if (aliases(original, executableIdentity)) fail('Rig-copy executable aliases the protected editable source.');
  assertControl = (file, sha256) => {
    const control = physical(file, sha256);
    if (aliases(original, control)) fail('Rig-copy control evidence aliases the protected editable source.');
    if (aliases(executableIdentity, control)) fail('Rig-copy control evidence aliases the selected Blender executable.');
  };
  assertControl(projectFile(root, selection.path), selection.sha256);

  const distinct = [physical(projectFile(root, selection.path), selection.sha256)];
  for (const name of ['authorization', 'plan', 'review']) {
    const ref = fields(value[name], ['path', 'sha256'], [], 'rig-copy ' + name + ' reference');
    if (!digest(ref.sha256)) fail('A SHA-256 file identity is required.');
    const input = physical(projectFile(root, ref.path), ref.sha256);
    if (distinct.some(prior => aliases(prior, input))) fail('Rig-copy selection, authorization, plan and review require distinct JSON control files.');
    distinct.push(input);
    observed.observe(ref);
  }

  const revalidateTool = observeTool(executable, executableIdentity.entry);
  const revalidateRights = () => { observed.verify(); rights.verify(); };
  const revalidateReadAuthority = () => { revalidateRights(); revalidateTool(); };
  function readControl(ref, kind) {
    const file = projectFile(root, ref.path);
    if (path.posix.extname(ref.path).toLowerCase() !== '.json') {
      assertControl(file, ref.sha256);
      fail('Rig-copy authorization, plan and review require JSON control files.');
    }
    const readAuthority = { assertReadAuthority() {
      revalidateReadAuthority();
      assertControl(file, ref.sha256);
    } };
    const admitted = add(ref, kind, INPUT_LIMIT, false, readAuthority);
    return { ref: admitted, body: readEvidence(root, admitted, INPUT_LIMIT, readAuthority) };
  }

  rights.observe(value.authorization);
  const { ref: authorization, body: grantBody } = readControl(value.authorization, 'rights');
  const grant = fields(grantBody, ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'],
    [], 'rig authoring grant');
  if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== selected.task || grant.purpose !== 'model-to-performance'
      || grant.scope !== 'rig-authoring' || !equal(grant.source, sourceSpec) || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Rig-copy preparation needs current rig-authoring rights for the exact editable source.');
  rights.deadline(authorization, grant.expiresAt);

  const { ref: planRef, body: planBody } = readControl(value.plan, 'input');
  const plan = fields(planBody, ['schemaVersion', 'source', 'rigFingerprint', 'mesh', 'armature', 'modifier', 'bone',
    'mask', 'vertexCount'], [], 'rig preparation plan');
  if (plan.schemaVersion !== PLAN || !equal(plan.source, sourceSpec) || !digest(plan.rigFingerprint)
      || ![plan.mesh, plan.armature, plan.modifier, plan.bone, plan.mask].every(validName) || plan.mask === plan.bone
      || !Number.isInteger(plan.vertexCount) || plan.vertexCount < 3 || plan.vertexCount > VERTEX_LIMIT)
    fail('Rig preparation requires the exact source fingerprint and a bounded mesh, armature, modifier, bone and mask.');
  const { ref: review, body: decisionBody } = readControl(value.review, 'review');
  const decision = fields(decisionBody, ['kind', 'human', 'decision', 'reviewer', 'fingerprint', 'reason', 'modelReview'],
    [], 'rig preparation decision');
  if (decision.kind !== 'rig-preparation' || decision.human !== false || decision.decision !== 'approved' || decision.fingerprint !== planRef.sha256
      || typeof decision.reviewer !== 'string' || !decision.reviewer.trim() || typeof decision.reason !== 'string' || decision.reason.trim().length < 8)
    fail('An independent model decision must approve the exact rig preparation recipe.');
  modelReview.requirePass(decision.modelReview, 'rig-preparation/' + planRef.sha256, undefined, decision.reviewer);

  revalidateReadAuthority();
  const tool = verifyBlender(root, toolSpec, revalidateReadAuthority);
  revalidateReadAuthority();
  const policy = collectPolicy(root, selected.task, { engine: value.engine }, null, add, observed.observe);
  add(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  revalidateReadAuthority();
  const source = register(sourceSpec, 'input', BINARY_LIMIT, false, { assertReadAuthority: revalidateReadAuthority });
  revalidateReadAuthority();
  return { scope, selection, policy, bounds, tool, plan, revalidateRights, revalidateTool, revalidateReadAuthority,
    request: { source, blender: tool.path, authorization, rigPreparation: planRef, rigReview: review } };
}

function checkedResult(root, selected, staging, admitted, exposed, dispatch, observe) {
  fields(exposed, ['operation', 'stage', 'candidate', 'inspection', 'verification', 'rigFingerprint', 'evidence'], [], 'native rig-copy result');
  const prefix = staging + '/';
  const folder = typeof exposed.evidence?.path === 'string' ? path.posix.dirname(exposed.evidence.path) : '';
  if (exposed.operation !== OPERATION || exposed.stage !== 'rig-copy-verified' || !folder.startsWith(prefix)
      || !ATTEMPT.test(folder.slice(prefix.length)) || !digest(exposed.rigFingerprint)
      || exposed.rigFingerprint === admitted.plan.rigFingerprint || exposed.candidate?.sha256 === admitted.request.source.sha256)
    fail('Native rig-copy result differs from its fresh protected staging attempt.');

  const paths = { candidate: 'prepare-rig-copy/prepared-rig.blend', inspection: 'verify-rig-copy/inspection.json',
    verification: 'verify-rig-copy/verification.json', evidence: 'completed.json' };
  for (const [key, leaf] of Object.entries(paths)) exactPath(folder, exposed[key], leaf);
  const { revalidateReadAuthority: verifyReadAuthority } = admitted;
  const readAuthority = { assertReadAuthority: verifyReadAuthority };
  function artifact(value, leaf, limit) {
    observe(exactPath(folder, value, leaf));
    verifyReadAuthority();
    return evidenceIdentity(root, value, limit, false, readAuthority);
  }
  function readArtifact(value, limit) {
    verifyReadAuthority();
    return readEvidence(root, value, limit, readAuthority);
  }
  const evidence = artifact(exposed.evidence, paths.evidence, INPUT_LIMIT);
  const native = fields(readArtifact(evidence, INPUT_LIMIT), ['schemaVersion', 'task', 'request', 'hostContext', 'source', 'plan', 'review',
    'authorization', 'blenderSha256', 'resourceCatalogSha256', 'runtimeBuildSha256', 'candidate', 'rigFingerprint', 'preparation', 'verification',
    'inspection'], [], 'native rig-copy completion');
  const expected = { schemaVersion: 'bubo-performance-rig-preparation-receipt/v1', task: selected.task, request: dispatch.request,
    hostContext: dispatch.context, source: admitted.request.source, plan: admitted.request.rigPreparation, review: admitted.request.rigReview,
    authorization: admitted.request.authorization, blenderSha256: admitted.tool.sha256, resourceCatalogSha256: dispatch.resourceCatalogSha256,
    runtimeBuildSha256: dispatch.runtimeBuildSha256, candidate: exposed.candidate, rigFingerprint: exposed.rigFingerprint,
    verification: exposed.verification, inspection: exposed.inspection };
  if (!Object.entries(expected).every(([key, value]) => equal(native[key], value)))
    fail('Native rig-copy completion differs from its exact protected request, tool, authority or result.');

  const candidate = artifact(exposed.candidate, paths.candidate, BINARY_LIMIT);
  const inspection = artifact(exposed.inspection, paths.inspection, 1_048_576);
  const verification = artifact(exposed.verification, paths.verification, INPUT_LIMIT);
  const preparation = artifact(native.preparation, 'prepare-rig-copy/preparation.json', INPUT_LIMIT);
  const authored = fields(readArtifact(preparation, INPUT_LIMIT), ['schemaVersion', 'blenderVersion', 'input', 'rigPreparation',
    'originalFingerprint', 'rigFingerprint', 'candidate'], [], 'rig-copy authoring report');
  const checked = fields(readArtifact(verification, INPUT_LIMIT), [...Object.keys(authored), 'inspection', 'freshImport', 'vertices',
    'preservedSceneSha256', 'maxRestError', 'maxPoseError', 'maxPoseTravel'], [], 'rig-copy verification report');
  const inspected = fields(readArtifact(inspection, 1_048_576), ['schemaVersion', 'input', 'blenderVersion', 'rigFingerprint', 'targets', 'objects'],
    [], 'rig-copy inspection report');
  const { schemaVersion: _schema, ...common } = authored;
  if (authored.schemaVersion !== 'bubo-performance-blender-rig-preparation/v1'
      || checked.schemaVersion !== 'bubo-performance-blender-rig-preparation-verification/v1'
      || inspected.schemaVersion !== 'bubo-performance-blender-inspection/v1' || typeof authored.blenderVersion !== 'string'
      || !authored.blenderVersion.startsWith('4.5.')
      || inspected.blenderVersion !== authored.blenderVersion || !Object.entries(common).every(([key, value]) => equal(checked[key], value))
      || !equal(authored.input, expected.source) || !equal(authored.rigPreparation, expected.plan) || !equal(authored.candidate, candidate)
      || authored.originalFingerprint !== admitted.plan.rigFingerprint || authored.rigFingerprint !== exposed.rigFingerprint
      || !equal(checked.inspection, inspection) || checked.freshImport !== true || checked.vertices !== admitted.plan.vertexCount
      || !digest(checked.preservedSceneSha256) || !measured(checked.maxRestError, 0, 0.00001)
      || !measured(checked.maxPoseError, 0, 0.00001) || !measured(checked.maxPoseTravel, 0.0001, Number.MAX_VALUE)
      || !equal(inspected.input, candidate) || inspected.rigFingerprint !== exposed.rigFingerprint
      || !Number.isInteger(inspected.objects) || inspected.objects < 1 || inspected.objects > 256
      || !Array.isArray(inspected.targets) || inspected.targets.length > VERTEX_LIMIT
      || inspected.targets.filter(target => target?.kind === 'boneRotation' && target.object === admitted.plan.armature
        && target.name === admitted.plan.bone).length !== 1)
    fail('Fresh Blender reports do not verify the exact rig copy, inspection and bounded local motion.');
  return exposed;
}

function measured(value, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

module.exports = { OPERATION, PLAN, SELECTION, HOST_RECEIPT, locations, requireProfile, admit, checkedResult };
