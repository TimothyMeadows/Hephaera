'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { admitBrief, collect, identity, observeAuthorizations, projectFile, read } = require('../commands/lib/performance-pipeline.cjs');
const { createAdapter, requireCapability } = require('../commands/lib/bubo-performance-adapter.cjs');
const { MEDIA_STATE, readVerifiedSpeechReceipt } = require('../commands/lib/performance-inference.cjs');
const { assertCommandRoot, parse, run } = require('../commands/lib/model-to-performance-command.cjs');
const runtime = require('../commands/lib/bubo-runtime.cjs');
const providerRegistration = require('../commands/lib/performance-registration.cjs');
const bufferedPlayback = require('../commands/lib/performance-stream.cjs');
const { monitorPathReads, observeMethod } = require('./lib/path-read-monitor.cjs');
const { reviewedLocalPreset } = require('./lib/performance-inferred-live-voice-fixture.cjs');

const task = 'context-test', asset = 'actor';
const clock = { rate: 24000, length: '24000' };
const purpose = 'Synthetic context fixture';
const media = '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
  + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance', 'Review And Promotion']
    .map(heading => '## ' + heading + '\n').join('\n')
  + 'Image, music, sound-effect SFX and voice are separately declared. Require the user to choose a provider. Never switch or fall back between providers silently.\n';

function fixture(t) {
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'hephaera-performance-context-'));
  t.after(() => {
    assert.equal(path.dirname(root), temporaryRoot);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const save = (name, value) => {
    const file = projectFile(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    return identity(root, name);
  };
  generate(root, 'THREEJS', { inline: true });
  const style = save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md'), 'utf8'));
  const model = save('inputs/model.glb', 'synthetic model');
  const evidence = save('inputs/rights.txt', 'Original test source.');
  const rights = save('inputs/rights.json', { schemaVersion: 'hephaera-performance-model-use/v1', task, asset, purpose,
    model, allowed: true, evidence });
  const reviewer = { id: 'context-reviewer', model: 'test', mode: 'adversarial', effort: 'medium' };
  const acceptance = save('inputs/acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1', kind: 'source-model',
    source: model, decision: 'approved', human: false, reviewer: reviewer.id, reason: 'Original fixture only.', modelReview: {
      schemaVersion: 'hephaera-model-review/v1', subject: 'source-model/' + model.sha256,
      workers: [{ id: 'context-worker', model: 'test', effort: 'medium' }], reviewer, verdict: 'pass', summary: 'Fixture approval.', findings: []
    } });
  const track = save('inputs/track.json', { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock, channels: [] });
  const rig = save('inputs/rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: 'a'.repeat(64), channels: [] });
  const recipe = save('inputs/recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'directed', rig, clock,
    frameRate: { numerator: 60, denominator: 1 }, sources: [{ track }] });
  const brief = { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', recipe, model, rights, purpose, acceptance: { model: acceptance },
    budgets: { timeoutSeconds: 30, maxLogBytes: 32768 }, providers: { poses: 'gnm-head' } };
  const selectLocal = { schemaVersion: 1, pipeline: 'LOCAL', fallbackPolicy: 'stop', styleContract: 'STYLE.md',
    styleSha256: style.sha256, selectionSource: 'prompt' };
  const putBrief = changes => save('inputs/brief.json', { ...brief, ...changes });
  const admit = (ref, operation = 'init') => admitBrief(root, ref, { task, asset }, operation);
  return { root, save, selectLocal, putBrief, admit };
}

function observeProtectedReads(t, watch, onEvent = () => {}, limit = () => undefined) {
  const { openSync, readSync, readFileSync, closeSync } = fs;
  const descriptors = new Map(), events = [];
  function record(file, kind, count) {
    const event = { file, kind, count };
    events.push(event);
    onEvent(event);
  }
  function watched(name) {
    return typeof name === 'string' && watch.has(path.resolve(name)) ? path.resolve(name) : descriptors.get(name);
  }
  observeMethod(t, fs, 'openSync', (name, flags, ...args) => {
    const reading = typeof flags === 'number' ? (flags & fs.constants.O_WRONLY) === 0
      : (flags ?? 'r').startsWith('r') || flags?.includes('+');
    const fd = openSync(name, flags, ...args);
    const file = reading && watched(name);
    if (file) {
      descriptors.set(fd, file);
      record(file, 'open');
    }
    return fd;
  });
  observeMethod(t, fs, 'readSync', (fd, bytes, offset, length, position) => {
    const file = watched(fd);
    const count = readSync(fd, bytes, offset, file ? Math.min(length, limit(file) ?? length) : length, position);
    if (file) record(file, 'readSync', count);
    return count;
  });
  observeMethod(t, fs, 'readFileSync', (name, ...args) => {
    const result = readFileSync(name, ...args);
    const file = watched(name);
    if (file) record(file, 'readFileSync', Buffer.byteLength(result));
    return result;
  });
  observeMethod(t, fs, 'closeSync', fd => {
    descriptors.delete(fd);
    return closeSync(fd);
  });
  return events;
}

function recordedPcm(length, rate) {
  const wav = Buffer.alloc(44 + length * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  wav.writeInt16LE(4000, 44);
  return wav;
}

test('LOCAL selection applies only to admitted inference and binds current media and task policy', t => {
  const { save, selectLocal, putBrief, admit } = fixture(t);
  const selected = admit(putBrief());
  assert.equal(selected.policy.pipeline, 'PROOF_TO_MODEL');
  assert.equal(selected.policy.engine.effectiveEngine, 'THREEJS');
  assert.equal(selected.policy.media, undefined);
  assert.throws(() => admit(putBrief(), 'poses'), /explicit task-local LOCAL selection/);
  let selection = save('.hephaera/.cache/tasks/other-task/local.json', selectLocal);
  assert.throws(() => admit(putBrief({ selection }), 'poses'), /mismatched task-local LOCAL selection/);
  selection = save('.hephaera/.cache/tasks/' + task + '/local.json', selectLocal);
  const policyBrief = putBrief({ selection });
  assert.throws(() => admit(policyBrief, 'poses'), /MEDIA.md/);
  const observedMedia = save('MEDIA.md', media);
  const scoped = admit(policyBrief, 'poses');
  assert.deepEqual(scoped.policy.media, observedMedia);
  assert.equal(scoped.policy.pipeline, 'LOCAL');
  assert.equal(scoped.provider, 'gnm-head');
  assert.equal(admit(policyBrief).policy.pipeline, 'PROOF_TO_MODEL');
});

test('paths, budgets and live capability schemas fail before native admission', t => {
  const { root, save, putBrief, admit } = fixture(t);
  assert.throws(() => projectFile(root, 'inputs/../STYLE.md'), /canonical project-relative paths/);
  assert.throws(() => projectFile(root, 'https://example.invalid/source'), /canonical project-relative paths/);
  assert.throws(() => projectFile(root, 'inputs\\track.json'), /canonical project-relative paths/);
  assert.throws(() => admit(putBrief({ budgets: { timeoutSeconds: 0, maxLogBytes: 32768 } })), /finite performance budget/);
  const good = putBrief();
  save(good.path, '{"mode":"directed","mode":"captured"}');
  assert.throws(() => admit(good.path), /duplicate/i);
  const info = { pinned: { apiVersion: 2 }, capability: { apiVersions: [2], performance: {
    schemaVersions: { request: 'bubo-performance-request/v0' }, operations: ['compose'], backends: []
  } } };
  assert.throws(() => requireCapability(info, 'compose'), /lacks MODEL_TO_PERFORMANCE/);
  info.capability.performance.schemaVersions.request = 'bubo-performance-request/v1';
  assert.throws(() => requireCapability(info, 'capture'), /does not advertise/);
  assert.throws(() => requireCapability(info, 'compose', 'gnm-head'), /provider is unavailable/);
  const audio = 'audio2face-3d-regression', performance = info.capability.performance;
  performance.operations.push('speech');
  for (const entry of [audio, { id: audio }, { id: audio, operation: 'poses' }]) {
    performance.backends = [entry];
    assert.throws(() => requireCapability(info, 'speech', audio), /provider is unavailable/);
  }
  performance.backends = [{ id: audio, operation: 'speech', qualified: false }];
  assert.equal(requireCapability(info, 'speech', audio), performance);
});

test('an installed performance command accepts only the direct host root', t => {
  const { root } = fixture(t);
  const installed = path.join(root, '.hephaera'), other = path.join(root, 'different-project');
  fs.mkdirSync(installed);
  fs.mkdirSync(other);
  assert.doesNotThrow(() => assertCommandRoot(root, installed, ''));
  assert.throws(() => assertCommandRoot(other, installed, ''), /Explicit --root must match/);
  assert.throws(() => assertCommandRoot(root, installed, other), /HEPHAERA_PROJECT_ROOT must match/);
});

test('offline registration uses task and selection while preserving diagnostic setup', t => {
  const { root } = fixture(t);
  assert.equal(parse(['setup', '--root', root, '--brief', 'inputs/brief.json']).options.brief, 'inputs/brief.json');
  assert.deepEqual(parse(['provision', '--root', root, '--task', task, '--selection', 'inputs/provider.json', '--execute']).options,
    {root, task, selection:'inputs/provider.json', execute:true});
  assert.throws(() => parse(['setup', '--root', root, '--task', task]), /--task and --selection together/);
  assert.throws(() => parse(['setup', '--root', root, '--task', task, '--selection', 'provider.json', '--brief', 'brief.json']), /Choose a brief/);
  assert.throws(() => parse(['setup', '--root', root, '--execute']), /protected performance option/);
  assert.throws(() => parse(['provision', '--root', root, '--manifest', 'manifest.json']), /protected performance option/);
  assert.throws(() => parse(['provision', '--root', root, '--task', task, '--selection', 'provider.json', '--host-context', 'hidden.json']),
    /protected performance option/);
});

function registrationFixture(t, kind = 'gnm-head',
  { modelAsNotice = false, copyModelAsNotice = false, identicalNotices = false, beforeLaunch, workerBytes } = {}) {
  const { root, save, selectLocal } = fixture(t);
  const selected = providerRegistration.locations(task);
  save(selected.taskRoot + '/TASK.md', '# Synthetic provider registration');
  save('MEDIA.md', media);
  const localSelection = save(selected.taskRoot + '/local.json', selectLocal);
  const diffusion = kind === 'audio2face-3d-diffusion';
  const audio = diffusion || kind === 'audio2face-3d-regression';
  const modelId = 'fixture-package', toolRoot = 'tools/' + kind;
  const revision = audio ? '1ca0f02535ed774f5dbcd724a31cd486368dc783' : 'c665e65c75c016c48e118fa160d2d3db5fcf3de4';
  const workerContents = workerBytes ?? 'Fixture executable identity. Registration must never start this file.';
  let notices;
  let install, worker, sdk;
  if (audio) {
    worker = save(toolRoot + '/bubo-audio2face', workerContents);
    sdk = save(toolRoot + '/libaudio2x.so', 'Synthetic SDK identity');
    const weight = save(toolRoot + '/synthetic-artifact.bin', 'Fixture identity. No model weights.');
    const name = path.posix.basename(weight.path);
    const modelNoticePath = toolRoot + '/notices/model-license.txt';
    const descriptor = { networkInfoPath:name, networkPath:name, emotionDatabasePath:name,
      modelConfigPath:name, modelDataPath:name, blendshapePaths:{ skin:{ config:name, data:name }, tongue:{ config:name, data:name } } };
    const model = save(modelAsNotice ? modelNoticePath : toolRoot + '/model.json', descriptor);
    const sdkNotice = 'Synthetic SDK notice.';
    const modelNotice = copyModelAsNotice ? descriptor : identicalNotices ? sdkNotice : 'Synthetic model notice.';
    notices = [save(toolRoot + '/notices/sdk-license.txt', sdkNotice),
      modelAsNotice ? model : save(modelNoticePath, modelNotice)];
    install = { schemaVersion:'bubo-audio2face-installation/v1', sdkRevision:revision, target:'linux-x64',
      profile:diffusion ? 'diffusion' : 'regression', toolRoot, modelId, worker, model,
      files:[worker, sdk, ...notices, weight, ...(modelAsNotice ? [] : [model])], samplingRate:16000,
      ...(diffusion && { identityIndex: 2, cadence: { numerator: 30000, denominator: 1001 } }) };
  } else {
    notices = [save(toolRoot + '/NOTICE', 'Synthetic notices for this fixture.')];
    const home = toolRoot + '/runtime', sitePackages = home + '/Lib/site-packages';
    worker = save(home + '/python.exe', workerContents);
    const models = { headBasis: save(toolRoot + '/head.npz', 'fixture basis'), mapper: save(toolRoot + '/mapper.tflite', 'fixture mapper'),
      decoder: save(toolRoot + '/decoder.npz', 'fixture decoder') };
    const dependencies = [home + '/python312.dll', home + '/python312.zip', sitePackages + '/gnm/gnm_specs.py',
      sitePackages + '/numpy/__init__.py', sitePackages + '/jax/__init__.py', sitePackages + '/ai_edge_litert/__init__.py', toolRoot + '/metadata.json']
      .map(name => save(name, 'Synthetic inventory fixture'));
    install = { schemaVersion:'bubo-gnm-installation/v1', sourceRevision:revision, target:'win-x64', backend:kind,
      modelId, pythonVersion:'3.12.1', toolRoot, python:worker, sitePackages, notices:notices[0], models,
      files:[worker, ...notices, ...Object.values(models), ...dependencies] };
  }
  const installation = save('inputs/provider-installation.json', install);
  const expiresAt = '2099-01-01T00:00:00Z';
  const termsValue = { schemaVersion:audio ? 'bubo-audio2face-terms/v1' : 'bubo-gnm-terms/v1', task, modelId, installation,
    purpose:audio ? 'local-audio2face-inference' : 'local-gnm-inference', expiresAt, authorized:true, maximumAttempts:1,
    ...(!audio && { backend:kind, sharedState:MEDIA_STATE }) };
  const terms = save('inputs/provider-terms.json', termsValue);
  const evidence = save('inputs/registration-authority.txt', 'Fixture authorization evidence.');
  const authorizationValue = { schemaVersion:'hephaera-performance-registration-authorization/v1', task,
    purpose:'verify-existing-local', backend:kind, installation, terms, notices, authorized:true, expiresAt, evidence };
  const authorization = save('inputs/provider-authorization.json', authorizationValue);
  const selection = changes => save('inputs/registration-selection.json', { schemaVersion:'hephaera-performance-registration-selection/v1',
    backend:kind, installation, terms, budgets:{timeoutSeconds:30, maxLogBytes:32768}, localSelection, ...(audio && {notices}), ...changes });
  const capability = { apiVersions:[2], build:{cliSha256:'a'.repeat(64), resourceCatalogSha256:'b'.repeat(64)}, performance:{
    schemaVersions:{request:'bubo-performance-request/v1'}, operations:['setup', 'provision', 'speech', 'poses'],
    providerRegistration:{operation:'provision', mode:'verify-existing-local', canDownload:false, canInstall:false, permitsInference:false},
    backends: audio ? [{id:kind, operation:'speech'}] : [{id:kind, operation:'poses', sourceRevision:revision, target:'win-x64', sharedMediaState:MEDIA_STATE}]
  }};
  const pinned = {apiVersion:2, revision:'c'.repeat(40), resourceCatalogSha256:'b'.repeat(64)};
  const calls = [];
  let mutate;
  const adapter = createAdapter({lease:(_root, work) => work(), metadata:{verified:() => ({pinned, capability})},
    execute:async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
      const { context, stateRoot, requestRef } = prepared;
      const request = read(root, requestRef), execute = flags.get('execute') === 'true';
      const protectedContext = save(stateRoot + '/context.json', context);
      beforeLaunch?.();
      hooks.beforeLaunch({contextFile:protectedContext.path, hostContextSha256:protectedContext.sha256});
      calls.push({workflow, operation, request, context, execute, flags, stateRoot, requestRef, protectedContext});
      const inventory = {backend:kind, target:install.target, modelId, sourceRevision:revision, installation,
        terms:request.registration.terms, notices, termsExpiresAt:read(root, request.registration.terms).expiresAt,
        closedBytesVerified:true, smokeTested:false, qualified:false};
      const data = {operation, stage:execute ? 'installation-registered' : 'registration-plan', mode:'verify-existing-local', inventory};
      const receiptValue = {schemaVersion:'bubo-performance-provider-registration/v1', mode:data.mode, task, request:requestRef,
        hostContextSha256:protectedContext.sha256, runtimeBuildSha256:crypto.createHash('sha256').update(JSON.stringify(capability.build)).digest('hex'),
        inventory, recordedAt:new Date().toISOString()};
      if (mutate) mutate({data, receiptValue, prepared});
      if (execute && !data.receipt) data.receipt = save(selected.output + '/provider-registrations/' + kind + '/' + requestRef.sha256 + '/receipt.json', receiptValue);
      return {schemaVersion:'bubo-execution-result/v1', apiVersion:2, workflow, operation, status:'succeeded', requestId:request.requestId,
        requestSha256:requestRef.sha256, hostContextSha256:protectedContext.sha256, data};
    }});
  const invoke = (operation, ref, ...flags) => run([operation, '--root', root, '--task', task, '--selection', ref.path, ...flags], adapter);
  return {root, save, selected, worker, notice:notices[0], notices, sdk, installation, terms, termsValue, authorization, authorizationValue,
    selection, capability, pinned, invoke, calls, setMutation: action => { mutate = action; }};
}

test('protected setup and provision verify a local GNM inventory with a separate exact execution grant', async t => {
  const f = registrationFixture(t);
  const plan = f.selection();
  assert.equal((await f.invoke('setup', plan)).stage, 'registration-plan');
  assert.equal((await f.invoke('provision', plan)).stage, 'registration-plan');
  assert.ok(!fs.existsSync(path.join(f.root, f.selected.output)));
  await assert.rejects(f.invoke('provision', plan, '--execute'), /separate current provider registration authorization/);
  const exact = f.selection({authorization:f.authorization});
  const registered = await f.invoke('provision', exact, '--execute');
  assert.equal(registered.inventory.qualified, false);
  assert.match(registered.receipt.path, /performance-provider-registration\/provider-registrations\/gnm-head\/[a-f0-9]{64}\/receipt.json$/);
  assert.deepEqual(f.calls.map(call => call.execute), [false, false, true]);
  for (const call of f.calls) {
    assert.deepEqual(call.context.permissions, {provisioning:call.execute, promotion:false});
    assert.equal(call.context.policy.pipeline, 'LOCAL');
    assert.equal(call.context.policy.engine.effectiveEngine, 'THREEJS');
    assert.equal(call.context.roots.mediaState, MEDIA_STATE);
    assert.deepEqual(call.request.registration, {backend:'gnm-head', installation:f.installation, terms:f.terms});
    assert.ok(call.context.references.some(ref => ref.path === f.notice.path && ref.sha256 === f.notice.sha256));
    assert.deepEqual(call.context.tools, [{path:projectFile(f.root, f.worker.path), sha256:f.worker.sha256, kind:'python'}]);
  }
  assert.equal(identity(f.root, f.worker).sha256, f.worker.sha256);
});

test('registration rejects substituted scope, rights and native receipts before retaining eligibility', async t => {
  const f = registrationFixture(t, 'audio2face-3d-regression');
  let ref = f.selection({hostContext:'caller.json'});
  await assert.rejects(f.invoke('setup', ref), /registration selection fields/);
  const outsiders = f.save('inputs/notice-other.txt', 'Different notice');
  await assert.rejects(f.invoke('setup', f.selection({notices:[f.notice]})), /requires both the exact SDK and model notices/);
  for (const substitute of [outsiders, f.sdk, f.notice])
    await assert.rejects(f.invoke('setup', f.selection({notices:[f.notice, substitute]})), /exact inventoried SDK and model license files/);
  const expired = f.save('inputs/terms-expired.json', {...f.termsValue, expiresAt:'2000-01-01T00:00:00Z'});
  await assert.rejects(f.invoke('setup', f.selection({terms:expired})), /installation terms must authorize/i);
  const unbound = f.save('inputs/setup-unbound.json', {...f.authorizationValue, task:'different-task'});
  await assert.rejects(f.invoke('provision', f.selection({authorization:unbound}), '--execute'), /authorization must bind/);
  assert.equal(f.calls.length, 0);
  const approved = f.selection({authorization:f.authorization});
  f.setMutation(({receiptValue}) => { receiptValue.runtimeBuildSha256 = '1'.repeat(64); });
  await assert.rejects(f.invoke('provision', approved, '--execute'), /receipt does not bind/);
  f.setMutation(({data}) => { data.inventory = {...data.inventory, smokeTested:true}; });
  await assert.rejects(f.invoke('setup', approved), /result differs from the exact admitted/);
  f.setMutation(({data}) => { data.receipt = outsiders; });
  await assert.rejects(f.invoke('provision', approved, '--execute'), /receipt escaped its exact request scope/);
  f.setMutation(({prepared}) => fs.writeFileSync(projectFile(f.root, prepared.registration.authorization.path), '{}'));
  await assert.rejects(f.invoke('provision', approved, '--execute'), /Performance source authorization changed/);
  assert.ok(fs.readdirSync(path.join(f.root, f.selected.host, 'dispatch')).every(name =>
    !fs.existsSync(path.join(f.root, f.selected.host, 'dispatch', name, 'registration-result.json'))));
});

test('provision refuses a deadline reached during final provider inventory verification', async t => {
  for (const authority of ['registration authorization', 'provider terms']) await t.test(authority, async checkpoint => {
    let checking = false, expired = false;
    const f = registrationFixture(checkpoint, 'gnm-head', {beforeLaunch() { checking = true; }});
    const deadline = Date.now() + 300_000, expiresAt = new Date(deadline).toISOString();
    const terms = authority === 'provider terms' ? f.save('inputs/expiring-terms.json', {...f.termsValue, expiresAt}) : f.terms;
    const grant = f.save('inputs/admitted-authorization.json', {...f.authorizationValue, terms,
      ...(authority === 'registration authorization' && {expiresAt})});
    const workerPath = projectFile(f.root, f.worker.path), now = Date.now, open = fs.openSync;
    checkpoint.mock.method(Date, 'now', () => expired ? deadline + 1 : now());
    checkpoint.mock.method(fs, 'openSync', (file, ...args) => {
      if (checking && file === workerPath) expired = true;
      return open(file, ...args);
    });
    await assert.rejects(f.invoke('provision', f.selection({terms, authorization:grant}), '--execute'), /source authorization expired/);
    assert.equal(expired, true);
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(projectFile(f.root, f.selected.output)), false);
  });
});

test('provision binds current authority, dispatch and verified installation across host result commitment', async t => {
  for (const [boundary, source] of [['fsync', 'authorization expiry'], ['fsync', 'edited evidence'],
    ['fsync', 'terms expiry'], ['link', 'terms expiry'], ['link', 'removed evidence'],
    ['link', 'native receipt'], ['fsync', 'native context'], ['link', 'native context'],
    ['fsync', 'native request'], ['link', 'native request'], ['link', 'installation descriptor'],
    ['link', 'registered worker'], ['link', 'inventory member'], ['unlink', 'registered worker'],
    ['final inventory scan', 'authorization expiry'],
    ['final inventory scan', 'installation descriptor'],
    ['final inventory scan', 'registered worker']]) await t.test(`${source} at ${boundary}`, async checkpoint => {
    const f = registrationFixture(checkpoint);
    const now = Date.now, deadline = now() + 300_000, expiresAt = new Date(deadline).toISOString();
    const terms = source === 'terms expiry' ? f.save('inputs/commit-terms.json', {...f.termsValue, expiresAt}) : f.terms;
    const grant = f.save('inputs/commit-authorization.json', {...f.authorizationValue, terms,
      ...(source === 'authorization expiry' && {expiresAt})});
    const inventoryPath = projectFile(f.root, 'tools/gnm-head/metadata.json');
    let pending, changed = false, unlinked = false;
    function change() {
      changed = true;
      const evidence = projectFile(f.root, f.authorizationValue.evidence.path);
      if (source === 'edited evidence') fs.appendFileSync(evidence, ' ');
      if (source === 'removed evidence') fs.unlinkSync(evidence);
      if (source === 'native receipt') fs.appendFileSync(projectFile(f.root, f.selected.output + '/provider-registrations/gnm-head/'
        + f.calls[0].requestRef.sha256 + '/receipt.json'), ' ');
      if (source === 'native context') fs.appendFileSync(projectFile(f.root, f.calls[0].protectedContext.path), ' ');
      if (source === 'native request') fs.appendFileSync(projectFile(f.root, f.calls[0].requestRef.path), ' ');
      if (source === 'installation descriptor') fs.appendFileSync(projectFile(f.root, f.installation.path), ' ');
      if (source === 'registered worker') fs.appendFileSync(projectFile(f.root, f.worker.path), ' ');
      if (source === 'inventory member') fs.appendFileSync(inventoryPath, ' ');
    }
    const open = fs.openSync, sync = fs.fsyncSync, link = fs.linkSync, unlink = fs.unlinkSync, stat = fs.lstatSync;
    checkpoint.mock.method(Date, 'now', () => changed && source.endsWith('expiry') ? deadline + 1 : now());
    checkpoint.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (typeof file === 'string' && flags === 'wx+' && path.basename(file).startsWith('registration-result.json.')) pending = fd;
      return fd;
    });
    checkpoint.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      if (boundary === 'fsync' && fd === pending) change();
    });
    checkpoint.mock.method(fs, 'linkSync', (privateFile, file) => {
      link(privateFile, file);
      if (boundary === 'link' && path.basename(file) === 'registration-result.json') change();
    });
    checkpoint.mock.method(fs, 'unlinkSync', file => {
      unlink(file);
      if (path.basename(file).startsWith('registration-result.json.')) {
        unlinked = true;
        if (boundary === 'unlink' && !changed) change();
      }
    });
    checkpoint.mock.method(fs, 'lstatSync', (file, ...options) => {
      const result = stat(file, ...options);
      if (boundary === 'final inventory scan' && unlinked && file === inventoryPath && !changed) change();
      return result;
    });
    await assert.rejects(f.invoke('provision', f.selection({terms, authorization:grant}), '--execute'),
      /source authorization (?:changed|expired)|(?:receipt|inventory) changed during host commitment/);
    assert.equal(changed, true);
    assert.equal(f.calls.length, 1);
    const files = fs.readdirSync(projectFile(f.root, f.calls[0].stateRoot));
    assert.ok(!files.some(name => name.startsWith('registration-result.json')));
  });
});

test('a model descriptor and its exact copy cannot double as Audio2Face notice evidence', async t => {
  for (const [options, refusal] of [
    [{modelAsNotice:true}, /exact Audio2Face model and worker/],
    [{copyModelAsNotice:true}, /worker and model files cannot serve as provider registration notices/]
  ]) {
    const f = registrationFixture(t, 'audio2face-3d-regression', options);
    await assert.rejects(f.invoke('setup', f.selection()), refusal);
    assert.equal(f.calls.length, 0);
  }
});

test('canonical notice paths cannot assign identical contents to both Audio2Face notice roles', async t => {
  const f = registrationFixture(t, 'audio2face-3d-regression', {identicalNotices:true});
  await assert.rejects(f.invoke('setup', f.selection()), /requires distinct SDK and model notice contents/);
  assert.equal(f.calls.length, 0);
});

test('protected offline registration requires an advertised diffusion inventory and exact setup grant', async t => {
  const backend = 'audio2face-3d-diffusion';
  const f = registrationFixture(t, backend);
  const selection = f.selection({ authorization: f.authorization });
  const advertised = f.capability.performance.backends;
  f.capability.performance.backends = [{ id: 'audio2face-3d-regression', operation: 'speech' }];
  await assert.rejects(f.invoke('setup', selection), /advertised offline performance registration backend/);
  assert.equal(f.calls.length, 0);
  f.capability.performance.backends = advertised;

  const plan = await f.invoke('setup', selection);
  const registered = await f.invoke('provision', selection, '--execute');
  assert.equal(plan.inventory.backend, backend);
  assert.equal(registered.inventory.backend, backend);
  assert.equal(registered.inventory.qualified, false);
  assert.match(registered.receipt.path, /provider-registrations\/audio2face-3d-diffusion\//);
  for (const { request } of f.calls)
    assert.deepEqual(request.registration, { backend, installation: f.installation, terms: f.terms, notices: f.notices });
});

function registrationWorkerSentinel(t) {
  if (process.platform !== 'win32') return Buffer.from('#!/bin/sh\nprintf launched > "$0.launched"\n');

  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'hephaera-registration-sentinel-'));
  t.after(() => fs.rmSync(build, {recursive:true, force:true}));
  const output = path.join(build, 'sentinel.exe');
  const script = `
Add-Type -OutputAssembly $env:HEPHAERA_TEST_SENTINEL_OUTPUT -OutputType ConsoleApplication -ErrorAction Stop -TypeDefinition @'
public static class RegistrationSentinel
{
    public static void Main()
    {
        var program = System.Reflection.Assembly.GetExecutingAssembly().Location;
        System.IO.File.WriteAllText(program + ".launched", "launched");
    }
}
'@
`;
  const compile = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    {encoding:'utf8', timeout:30000, windowsHide:true, env:{...process.env, HEPHAERA_TEST_SENTINEL_OUTPUT:output}});
  assert.equal(compile.status, 0, compile.error?.message || compile.stderr);
  return fs.readFileSync(output);
}

const registrationCli = process.env.HEPHAERA_TEST_REGISTRATION_BUBO;
test('real Bubo registers the closed synthetic provider inventory without launching the worker', {skip:!registrationCli}, async t => {
  const result = spawnSync(registrationCli, ['capabilities', '--api-version', '2'], {encoding:'utf8'});
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const capability = JSON.parse(result.stdout);
  const launchableBackend = process.platform === 'win32' ? 'gnm-head' : 'audio2face-3d-regression';
  for (const backend of ['gnm-head', 'audio2face-3d-regression']) await t.test(backend, async provider => {
    const launchable = backend === launchableBackend;
    const f = registrationFixture(provider, backend, {workerBytes:launchable ? registrationWorkerSentinel(provider) : undefined});
    const workerPath = projectFile(f.root, f.worker.path);
    const marker = workerPath + '.launched';
    if (launchable) {
      if (process.platform !== 'win32') fs.chmodSync(workerPath, 0o700);
      const directLaunch = spawnSync(workerPath, [], {encoding:'utf8', timeout:10000, windowsHide:true});
      assert.equal(directLaunch.status, 0, directLaunch.error?.message || directLaunch.stderr);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'launched', 'direct launch writes the worker marker');
      fs.unlinkSync(marker);
    }
    const adapter = createAdapter({metadata:{verified:() => ({pinned:f.pinned, capability, executable:registrationCli})}});
    const selection = f.selection({authorization:f.authorization});
    const options = {root:f.root, task, selection:selection.path};
    assert.equal(fs.existsSync(marker), false, 'the worker marker is absent before setup');
    assert.equal((await adapter.run('setup', options)).stage, 'registration-plan');
    assert.equal(fs.existsSync(marker), false, 'setup never launches the registered worker');
    const registered = await adapter.run('provision', {...options, execute:true});
    assert.equal(fs.existsSync(marker), false, 'provision --execute never launches the registered worker');
    assert.equal(registered.stage, 'installation-registered');
    assert.equal(read(f.root, registered.receipt).inventory.closedBytesVerified, true);
    assert.equal(identity(f.root, f.worker).sha256, f.worker.sha256);
  });
});

test('pre-init speech registers exact takes and tools under shared state without authorizing setup', async t => {
  const { root, save, selectLocal, putBrief, admit } = fixture(t);
  const clock = { rate: 24000, length: '120000' };
  const taskRoot = '.hephaera/.cache/tasks/' + task;
  save(taskRoot + '/TASK.md', '# Synthetic speech admission');
  save('MEDIA.md', media);
  const localSelection = save(taskRoot + '/local.json', selectLocal);
  const wav = recordedPcm(Number(clock.length), clock.rate);
  const output = save('inputs/approved.wav', wav);
  const take = { output, language: 'english', playable: clock };
  const rights = save('inputs/audio-evidence.txt', 'Original synthetic fixture.');
  const dialogueUse = save('inputs/dialogue-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
    task, purpose, take, allowed: true, evidence: rights });
  const authorizationValue = { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'speech-analysis', source: output, expiresAt: '2099-01-01T00:00:00Z', authorized: true };
  let authorization = save('inputs/speech-analysis.json', authorizationValue);
  const toolRoot = 'tools/audio2face-regression';
  const windows = process.platform === 'win32';
  const worker = save(toolRoot + (windows ? '/bubo-audio2face.exe' : '/bubo-audio2face'), 'isolated fixture transport does not execute this');
  const model = save(toolRoot + '/model.json', { fixture: true });
  const sdk = save(toolRoot + (windows ? '/audio2x.dll' : '/libaudio2x.so'), 'fixture sdk');
  const notices = save(toolRoot + '/NOTICE', 'fixture notice');
  const regressionInstallation = { schemaVersion: 'bubo-audio2face-installation/v1',
    sdkRevision: '1'.repeat(40), target: windows ? 'win-x64' : 'linux-x64',
    profile: 'regression', modelId: 'fixture', toolRoot, worker, model, files: [worker, model, sdk, notices], samplingRate: 16000 };
  let installation = save('inputs/installation.json', regressionInstallation);
  const termsValue = { schemaVersion: 'bubo-audio2face-terms/v1', task, purpose: 'local-audio2face-inference',
    installation, modelId: 'fixture', expiresAt: '2000-01-01T00:00:00Z', authorized: true, maximumAttempts: 2 };
  let terms = save('inputs/terms.json', termsValue);
  const map = save('inputs/a2f-map.json', { schemaVersion: 'bubo-audio2face-map/v1',
    bindings: [{ group: 'skin', name: 'jaw', channel: 'jaw', neutral: 0 }] });
  const regression = 'audio2face-3d-regression', diffusion = 'audio2face-3d-diffusion';
  const config = changes => save('inputs/speech.json', { schemaVersion: 'hephaera-performance-speech-selection/v1', backend: regression,
    audio: { kind: 'recording', ...take, authorization: dialogueUse }, authorization, installation, terms, map, localSelection,
    budgets: { timeoutSeconds: 30, maxLogBytes: 32768 }, ...changes });
  let receiptOverrides, trackOverrides, runtimeFolder, optionalCallbackFixture;
  const calls = [];
  let advertised = ['audio2face-3d-regression'];
  let atLaunch, afterLaunch, afterResult, resultSubstitution, launches = 0;
  let conditioningCapability;
  const adapter = createAdapter({ lease: (_root, run) => run(), metadata: { verified: () => ({
    folder: runtimeFolder,
    pinned: { apiVersion: 2, revision: '1'.repeat(40), resourceCatalogSha256: '2'.repeat(64) }, capability: { apiVersions: [2], performance: {
      schemaVersions: { request: 'bubo-performance-request/v1', ...(conditioningCapability && {
        audio2EmotionInstallation: 'bubo-audio2emotion-installation/v1', audio2EmotionTerms: 'bubo-audio2emotion-terms/v1'
      }) }, operations: ['speech'],
      backends: advertised, audio2FaceConditioning: conditioningCapability
    } } }) }, execute: async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
    const request = read(root, flags.get('request')), context = prepared.context;
    const protectedContext = save(prepared.stateRoot + '/bubo-host/12345678-1234-4234-a234-123456789abc/host-context.json', context);
    calls.push({ request, context, protectedContext, dispatch: prepared.stateRoot });
    atLaunch?.();
    hooks.beforeLaunch({ hostContextSha256: protectedContext.sha256, contextFile: protectedContext.path });
    launches++;
    afterLaunch?.();
    const attempt = context.roots.state + '/audio2face/attempts/' + request.requestId.slice(5).replaceAll('-', '');
    const sampleClock = request.speech.clock;
    const backend = request.speech.backend ?? regression;
    const profile = read(root, request.speech.installation);
    const selection = request.speech.conditioning;
    const conditioned = selection && read(root, selection.installation);
    const optional = backend === diffusion || conditioned, channels = [];
    let timing;
    if (optional) {
      const providerRate = profile.samplingRate, frameRate = profile.cadence ?? { numerator: 60, denominator: 1 };
      const end = Math.ceil(Number(sampleClock.length) * providerRate / sampleClock.rate);
      const { first = 0, phase = 0, trailing = 0 } = optionalCallbackFixture ?? {};
      const stride = providerRate * frameRate.denominator;
      const sample = index => first + Math.floor((index * stride + phase) / frameRate.numerator);
      const toMaster = position => Math.sign(position) * Math.round(Math.abs(position) * sampleClock.rate / providerRate);
      let frameCount = 0;
      while (sample(frameCount) < end) frameCount++;
      frameCount += trailing;
      const keys = [];
      for (let index = 0; index < frameCount && toMaster(sample(index)) <= Number(sampleClock.length); index++)
        keys.push({ tick: String(toMaster(sample(index))), value: index % 2 === 0 ? 0.25 : 0.5 });
      const covered = Math.min(Number(sampleClock.length), toMaster(sample(keys.length)));
      if (Number(keys.at(-1).tick) < covered) keys.push({ tick: String(covered), value: keys.at(-1).value });
      channels.push({ id: 'jaw', neutral: 0, keys });
      timing = { providerRate, frameRate, frameCount, firstCallback: String(first), finalCallbackEnd: String(sample(frameCount)), unmappedNames: [],
        resampler: 'centered-hann-sinc-v1', filterDelay: '0', timingQualification: 'needs-reviewed-visible-event-measurement',
        sdkRevision: profile.sdkRevision, runtimeBuildSha256: 'b'.repeat(64), claim: {
          path: MEDIA_STATE + '/model-to-performance/audio2face/' + request.speech.wav.sha256 + '/claim-' + path.posix.basename(attempt) + '.json',
          sha256: '4'.repeat(64)
        } };
    }
    const trackValue = { schemaVersion: 'bubo-face-track/v1', kind: 'speech', clock: sampleClock, channels };
    const track = save(attempt + '/speech-track.json', trackOverrides?.(trackValue) ?? trackValue);
    const evidence = save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-speech/v1',
      backend: resultSubstitution?.backend ?? backend,
      track, original: request.speech.wav, clock: sampleClock, installation: request.speech.installation, map,
      authorization: request.speech.authorization, terms: request.speech.terms, playableStart: '0', playableEnd: sampleClock.length,
      ...(backend === diffusion && { model: profile.model, sdkRevision: profile.sdkRevision, identityIndex: profile.identityIndex, frameRate: profile.cadence }),
      ...(conditioned && { model: profile.model, sdkRevision: profile.sdkRevision, conditioning: {
        ...selection, releaseRevision: conditioned.releaseRevision, model: conditioned.model, sourceNetwork: conditioned.sourceNetwork
      } }),
      ...timing,
      ...receiptOverrides });
    afterResult?.({ track, evidence, dispatch: prepared.stateRoot });
    const data = { operation: 'speech', stage: 'inferred-track', qualified: false, track, evidence };
    if (resultSubstitution && Object.hasOwn(resultSubstitution, 'qualified')) {
      if (resultSubstitution.qualified === undefined) delete data.qualified;
      else data.qualified = resultSubstitution.qualified;
    }
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
      requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: protectedContext.sha256,
      data };
  } });
  const speech = changes => adapter.run('speech', { root, task, purpose, selection: config(changes).path });
  await assert.rejects(speech(), /provider is unavailable/);
  assert.equal(calls.length, 0);
  advertised = [{ id: 'audio2face-3d-regression', operation: 'speech', qualified: false }];
  if (!windows && process.platform !== 'linux') {
    await assert.rejects(speech(), /supported Windows or Linux x64 host/);
    assert.equal(calls.length, 0);
    return;
  }
  const architecture = Object.getOwnPropertyDescriptor(process, 'arch');
  t.after(() => Object.defineProperty(process, 'arch', architecture));
  Object.defineProperty(process, 'arch', { ...architecture, value:'arm64' });
  await assert.rejects(speech(), /supported Windows or Linux x64 host/);
  assert.equal(calls.length, 0);
  Object.defineProperty(process, 'arch', { ...architecture, value:'x64' });
  await assert.rejects(speech(), /installation terms must authorize/);
  assert.equal(calls.length, 0);
  terms = save(terms.path, { ...termsValue, expiresAt: '2099-01-01T00:00:00Z' });
  const result = await speech();
  assert.equal(result.qualified, false);
  assert.equal(calls[0].context.policy.pipeline, 'LOCAL');
  assert.equal(calls[0].context.roots.mediaState, MEDIA_STATE);
  assert.equal(calls[0].context.permissions.provisioning, false);
  assert.deepEqual(calls[0].request.speech.wav, output);
  assert.deepEqual(calls[0].request.speech.authorization, authorization);
  assert.equal(calls[0].request.manifest, undefined);
  assert.equal(calls[0].context.tools[0].sha256, worker.sha256);
  const verifiedReceipt = ({ evidence, track }) =>
    readVerifiedSpeechReceipt(root, collect(root, new Map()), evidence, track, observeAuthorizations(root));
  const original = verifiedReceipt(result);
  assert.deepEqual(original.track, result.track);

  await t.test('fresh speech dispatch cannot retain a different backend or claim qualification', async sub => {
    for (const [name, substitution, diagnostic] of [
      ['different backend', { backend: 'audio2face-3d-diffusion' }, /complete selection/],
      ['qualified result', { qualified: true }, /private attempt allocation/],
      ['omitted qualification', { qualified: undefined }, /Audio2Face result fields/]
    ]) await sub.test(name, async trial => {
      let attempt;
      afterResult = ({ track, dispatch }) => { attempt = { track, dispatch }; };
      resultSubstitution = substitution;
      trial.after(() => { resultSubstitution = afterResult = undefined; });
      const before = launches;
      await assert.rejects(speech(), diagnostic);
      assert.equal(launches, before + 1);
      assert.ok(attempt && fs.existsSync(projectFile(root, attempt.track.path)));
      const producerHost = path.posix.dirname(path.posix.dirname(attempt.dispatch));
      const attemptId = path.posix.basename(path.posix.dirname(attempt.track.path));
      assert.equal(fs.existsSync(projectFile(root, attempt.dispatch + '/speech-result.json')), false);
      assert.equal(fs.existsSync(projectFile(root, producerHost + '/verified-speech/' + attemptId + '.json')), false);
    });
  });

  function receivingBrief({ track, evidence }) {
    const grant = save('inputs/reuse-speech.json', { ...authorizationValue, scope: 'speech-animation', source: track });
    const recipe = save('inputs/reuse-recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'generated', clock,
      frameRate: { numerator: 60, denominator: 1 }, rig: identity(root, 'inputs/rig.json'), sources: [{ track, authorization: grant }] });
    return putBrief({ mode: 'generated', recipe, audio: { kind: 'recording', ...take, authorization: dialogueUse },
      speechAncestry: [evidence] });
  }

  await t.test('a retained speech track rechecks its complete producer proof through actual reads', async sub => {
    const track = result.track, brief = receivingBrief(result);
    const dispatch = calls[0].dispatch;
    const verified = dispatch.split('/dispatch/')[0] + '/verified-speech/' + path.posix.basename(path.posix.dirname(track.path)) + '.json';
    const trackPath = projectFile(root, track.path);
    const records = [calls[0].protectedContext.path, verified, dispatch + '/request.json', dispatch + '/speech-result.json', result.evidence.path];
    for (const [index, record] of records.entries()) await sub.test(record.split('/').at(-1), trial => {
      const producer = projectFile(root, record);
      const bytes = fs.readFileSync(producer);
      trial.after(() => fs.writeFileSync(producer, bytes));
      let armed = false, withdrawal;
      const boundary = index === 0 ? 'open' : 'readSync';
      const events = observeProtectedReads(trial, new Set([trackPath]), event => {
        if (armed && !withdrawal && event.kind === boundary && (boundary === 'open' || event.count > 0)) {
          withdrawal = event;
          fs.appendFileSync(producer, ' ');
        }
      }, () => 32);
      assert.equal(admit(brief).brief.mode, 'generated');
      assert.ok(events.some(event => event.kind === 'readSync' && event.count === 32));
      events.length = 0;
      armed = true;
      assert.throws(() => admit(brief), error => {
        assert.match(error.message, /Performance source authorization changed/);
        assert.ok(error.message.endsWith(record));
        return true;
      });
      assert.ok(withdrawal);
      assert.equal(events.at(-1), withdrawal, 'no new track read or reopen follows lost producer proof');
      assert.deepEqual(events.map(event => event.kind), boundary === 'open' ? ['open'] : ['open', 'readSync']);
      if (boundary === 'readSync') assert.equal(withdrawal.count, 32);
    });
  });

  await t.test('fresh audio-to-face results enforce the analysis grant and model terms during physical reads', async sub => {
    const boundaries = [
      ['analysis', 'track', 'open', 1], ['analysis', 'receipt', 'readSync', 1],
      ['terms', 'track', 'readSync', 2], ['terms', 'receipt', 'readSync', 2]
    ];
    for (const [kind, member, edge, opening] of boundaries) await sub.test(`${member} ${edge} at descriptor ${opening}`, async trial => {
      const originalTerms = terms, expiry = '2098-01-01T00:00:00Z';
      const policy = kind === 'terms' ? terms : authorization;
      const grant = projectFile(root, policy.path), originalGrant = fs.readFileSync(grant);
      const watch = new Set();
      let armed = false, interrupted;
      let target, dispatch, proof, targetOpens = 0;
      const now = Date.now;
      if (kind === 'terms') {
        terms = save(terms.path, { ...termsValue, expiresAt: expiry });
        trial.mock.method(Date, 'now', () => interrupted ? Date.parse(expiry) : now());
      }
      afterResult = ({ track, evidence, dispatch: state }) => {
        const trackFile = projectFile(root, track.path), receiptFile = projectFile(root, evidence.path);
        watch.clear(); watch.add(trackFile); watch.add(receiptFile);
        target = member === 'receipt' ? receiptFile : trackFile;
        dispatch = state;
        const attemptId = path.posix.basename(path.posix.dirname(track.path));
        proof = path.posix.dirname(path.posix.dirname(dispatch)) + '/verified-speech/' + attemptId + '.json';
        targetOpens = 0;
      };
      trial.after(() => {
        afterResult = undefined;
        terms = originalTerms;
        fs.writeFileSync(grant, originalGrant);
      });
      const events = observeProtectedReads(trial, watch, event => {
        if (event.file !== target) return;
        if (event.kind === 'open') targetOpens++;
        if (!armed || interrupted) return;
        if (targetOpens === opening && event.kind === edge && (edge === 'open' || event.count > 0)) {
          interrupted = event;
          if (kind === 'analysis') fs.appendFileSync(grant, ' ');
        }
      }, file => file === target ? 64 : undefined);
      assert.equal((await speech()).stage, 'inferred-track');
      assert.equal(fs.existsSync(projectFile(root, dispatch + '/speech-result.json')), true);
      assert.equal(fs.existsSync(projectFile(root, proof)), true);
      assert.ok(events.some(event => event.file === target && event.count === 64));
      assert.ok(targetOpens >= 2, 'the current result is hashed and parsed');
      events.length = 0;
      armed = true;
      await assert.rejects(speech(), error => {
        assert.match(error.message, kind === 'analysis' ? /Performance source authorization changed/ : /source authorization expired/);
        assert.ok(error.message.endsWith(policy.path));
        return true;
      });
      assert.ok(interrupted);
      assert.equal(events.at(-1), interrupted, 'no result body or reopen follows authorization loss');
      if (edge === 'open') assert.deepEqual(events.map(event => event.kind), ['open']);
      else assert.equal(interrupted.count, 64, 'withdrawal follows a positive partial read of the selected descriptor');
      assert.equal(fs.existsSync(projectFile(root, dispatch + '/speech-result.json')), false);
      assert.equal(fs.existsSync(projectFile(root, proof)), false);
    });
  });

  const replacement = save(result.evidence.path, { ...original, forged: true });
  assert.throws(() => verifiedReceipt({ ...result, evidence: replacement }), /retained verified speech dispatch/);

  await t.test('speech admission refuses selected audio as metadata before a WAV or copy open', async sub => {
    const copy = save('inputs/wave-copy.json', wav);
    const paths = new Set([output, copy].map(ref => projectFile(root, ref.path)));
    let privateOpens = 0;
    const open = fs.openSync, readFile = fs.readFileSync;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (typeof file === 'string' && paths.has(path.resolve(file))) privateOpens++;
      return open(file, ...args);
    });
    sub.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (typeof file === 'string' && paths.has(path.resolve(file))) privateOpens++;
      return readFile(file, ...args);
    });
    for (const role of ['authorization', 'installation', 'terms', 'map']) {
      for (const ref of [output, copy]) await assert.rejects(speech({ [role]: ref }), /Dialogue audio cannot supply/);
    }
    assert.equal(privateOpens, 0);
    assert.equal((await speech()).stage, 'inferred-track');
    assert.ok(privateOpens > 0, 'the identical current take opens with its actual registered roles');
  });

  const expiryChecks = ['analysis', 'terms'].flatMap(role =>
    ['open', 'between blocks', 'before EOF'].map(boundary => ['launch', role, boundary, true]));
  const withdrawals = [['admission', 'analysis', 'between blocks'], ['launch', 'terms', 'before EOF'],
    ['result', 'analysis', 'between blocks']];
  for (const [phase, role, boundary, expired] of [...withdrawals, ...expiryChecks]) {
    const kind = role === 'terms' ? 'model terms' : 'analysis authority';
    await t.test('speech ' + phase + ' catches ' + (expired ? 'expiry of ' : 'withdrawal of ') + kind + ' at ' + boundary, async sub => {
      const expiry = '2098-01-01T00:00:00Z', remaining = '2099-01-01T00:00:00Z';
      authorization = save(authorization.path, { ...authorizationValue, expiresAt: role === 'analysis' ? expiry : remaining });
      terms = save(terms.path, { ...termsValue, expiresAt: role === 'terms' ? expiry : remaining });
      const scope = role === 'terms' ? terms : authorization;
      const file = projectFile(root, scope.path), originalGrant = fs.readFileSync(file);
      const approvedWav = projectFile(root, output.path);
      const stat = fs.statSync(approvedWav, { bigint: true });
      const selectedPath = name => typeof name === 'string' && path.resolve(name) === approvedWav;
      const selectedDescriptor = fd => {
        if (typeof fd !== 'number') return false;
        const opened = fs.fstatSync(fd, { bigint: true });
        return opened.ino === stat.ino && opened.dev === stat.dev;
      };
      const { closeSync, openSync, readFileSync, readSync } = fs;
      const openedPaths = [], readEvents = [], afterEnd = [], physicalReads = [];
      const positions = new Map();
      let armed = phase === 'admission', interrupt = false, ended = false;
      const now = Date.now;
      if (expired) sub.mock.method(Date, 'now', () => ended ? Date.parse(expiry) : now());
      function endAuthority() {
        if (!expired) fs.appendFileSync(file, ' ');
        ended = true;
      }
      atLaunch = () => { if (phase === 'launch') armed = true; };
      afterLaunch = () => { if (phase === 'result') armed = true; };
      sub.after(() => {
        fs.writeFileSync(file, originalGrant);
        atLaunch = afterLaunch = undefined;
      });
      sub.mock.method(fs, 'openSync', (name, ...args) => {
        const selected = armed && selectedPath(name);
        if (selected) {
          openedPaths.push(name);
          if (ended) afterEnd.push('open');
        }
        const fd = openSync(name, ...args);
        if (selected && interrupt && !ended && boundary === 'open') endAuthority();
        return fd;
      });
      sub.mock.method(fs, 'closeSync', fd => {
        positions.delete(fd);
        return closeSync(fd);
      });
      sub.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (armed && (selectedPath(file) || selectedDescriptor(file))) {
          const kind = typeof file === 'number' ? 'descriptor readFileSync' : 'path readFileSync';
          readEvents.push(kind);
          if (ended) afterEnd.push(kind);
        }
        return readFileSync(file, ...args);
      });
      sub.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
        if (!armed || !selectedDescriptor(fd)) return readSync(fd, bytes, offset, length, position);
        readEvents.push('readSync');
        if (ended) afterEnd.push('readSync');
        const start = position ?? (positions.get(fd) ?? 0);
        const count = readSync(fd, bytes, offset, length, position);
        if (position == null) positions.set(fd, start + count);
        if (count > 0) {
          physicalReads.push({ start, count });
          const target = boundary === 'before EOF' ? wav.length : 2 * 65536;
          if (interrupt && !ended && start + count === target) endAuthority();
        }
        return count;
      });
      assert.equal((await speech()).stage, 'inferred-track');
      assert.ok(openedPaths.length > 0 && readEvents.includes('readSync'), 'current authority reaches this physical read boundary');
      const descriptor = fs.openSync(approvedWav, 'r');
      try { assert.deepEqual(fs.readFileSync(approvedWav), fs.readFileSync(descriptor)); }
      finally { fs.closeSync(descriptor); }
      assert.ok(readEvents.includes('path readFileSync') && readEvents.includes('descriptor readFileSync'));
      interrupt = true;
      armed = phase === 'admission';
      const priorLaunches = launches;
      openedPaths.length = readEvents.length = physicalReads.length = 0;
      await assert.rejects(speech(), error => {
        assert.match(error.message, expired ? /performance source authorization expired/ : /Performance source authorization changed/);
        assert.ok(error.message.endsWith(scope.path), 'the selected grant triggered the rejection while the other grant stayed current');
        return true;
      });
      assert.ok(ended);
      assert.deepEqual(afterEnd, []);
      assert.ok(openedPaths.length > 0);
      const wanted = boundary === 'open' ? [] : boundary === 'between blocks' ? [65536, 65536]
        : [65536, 65536, 65536, wav.length - 3 * 65536];
      assert.deepEqual(physicalReads.map(read => read.count), wanted);
      assert.equal(readEvents.length, wanted.length);
      assert.equal(launches - priorLaunches, phase === 'result' ? 1 : 0);
    });
  }

  const defaulted = await speech({ backend: undefined });
  assert.equal(calls.at(-1).request.speech.backend, undefined);
  assert.equal(read(root, defaulted.evidence).backend, regression);
  const previousCalls = calls.length;
  const sdkRevision = '1ca0f02535ed774f5dbcd724a31cd486368dc783';
  function diffusionFixture(directory) {
    const fixtureRoot = 'tools/' + directory;
    const files = regressionInstallation.files.map(ref => {
      const name = path.posix.basename(ref.path);
      return save(fixtureRoot + '/' + name, { fixture: directory, name });
    });
    return { ...regressionInstallation, profile: 'diffusion', sdkRevision, toolRoot: fixtureRoot,
      worker: files[0], model: files[1], files, identityIndex: 1, cadence: { numerator: 30000, denominator: 1001 } };
  }
  const diffusionInstallation = diffusionFixture('audio2face-diffusion');
  const pendingInstallation = save('inputs/unadvertised-diffusion-installation.json', diffusionInstallation);
  const pendingTerms = save('inputs/unadvertised-diffusion-terms.json', { ...termsValue, installation: pendingInstallation,
    expiresAt: '2099-01-01T00:00:00Z' });
  const pendingSelection = { backend: diffusion, installation: pendingInstallation, terms: pendingTerms };
  const privateReads = [];
  const watched = new Set([output, pendingInstallation, pendingTerms, ...regressionInstallation.files, ...diffusionInstallation.files]
    .map(ref => projectFile(root, ref.path)));
  const monitor = monitorPathReads(t, file => {
    if (watched.has(file)) privateReads.push(file);
  });
  try {
    for (const file of watched) assert.ok(fs.readFileSync(file).length > 0);
    assert.deepEqual(new Set(privateReads), watched);
    privateReads.length = 0;
    await assert.rejects(speech(pendingSelection), /provider is unavailable: audio2face-3d-diffusion/);
    advertised.push({ id: diffusion, operation: 'stream' });
    await assert.rejects(speech(pendingSelection), /provider is unavailable: audio2face-3d-diffusion/);
    assert.deepEqual(privateReads, []);
  } finally { monitor(); }
  advertised = [{ id: regression, operation: 'speech' }, { id: diffusion, operation: 'speech' }];
  await assert.rejects(speech({ backend: diffusion }), /pinned Audio2Face diffusion worker/);

  const install = (value, bindTerms = true, label = 'diffusion') => {
    installation = save('inputs/' + label + '-installation.json', value);
    if (bindTerms) terms = save('inputs/' + label + '-terms.json', { ...termsValue, installation, expiresAt: '2099-01-01T00:00:00Z' });
  };
  install({ ...diffusionInstallation, sdkRevision: regressionInstallation.sdkRevision }, true, 'unexpected-sdk');
  const waveFile = projectFile(root, output.path);
  const unexpectedSdkReads = [];
  const monitorSdk = monitorPathReads(t, file => { if (file === waveFile) unexpectedSdkReads.push(file); });
  try {
    assert.ok(fs.readFileSync(waveFile).length > 0);
    assert.ok(unexpectedSdkReads.length > 0);
    unexpectedSdkReads.length = 0;
    await assert.rejects(speech({ backend: diffusion }), /requires the pinned SDK revision/);
    assert.deepEqual(unexpectedSdkReads, []);
    assert.equal(calls.length, previousCalls);
  } finally { monitorSdk(); }
  install(diffusionInstallation);
  await assert.rejects(speech({ backend: undefined }), /pinned Audio2Face regression worker/);
  await assert.rejects(speech(), /pinned Audio2Face regression worker/);
  await assert.rejects(speech({ backend: null }), /supported versioned Audio2Face speech route/);
  install({ ...diffusionInstallation, identityIndex: 3 });
  await assert.rejects(speech({ backend: diffusion }), /selected identity and exact provider cadence/);
  install({ ...diffusionInstallation, cadence: { numerator: 61, denominator: 1 } });
  await assert.rejects(speech({ backend: diffusion }), /selected identity and exact provider cadence/);
  install({ ...diffusionInstallation, cadence: undefined });
  await assert.rejects(speech({ backend: diffusion }), /selected identity and exact provider cadence/);
  install(diffusionInstallation);
  install({ ...diffusionInstallation, identityIndex: 2 }, false);
  await assert.rejects(speech({ backend: diffusion }), /terms must authorize .*exact installation/);
  assert.equal(calls.length, previousCalls);

  install(diffusionInstallation);
  const accepted = await speech({ backend: diffusion });
  const acceptedReceipt = read(root, accepted.evidence);
  assert.deepEqual(calls.at(-1).request.speech, { wav: output, authorization, installation, terms, map, clock,
    playableStart: '0', playableEnd: clock.length, backend: diffusion });
  assert.ok(calls.at(-1).context.references.some(ref => ref.path === terms.path && ref.sha256 === terms.sha256 && ref.kind === 'rights'));
  assert.equal(acceptedReceipt.identityIndex, 1);
  assert.deepEqual(verifiedReceipt(accepted), acceptedReceipt);
  const changedCadence = save(accepted.evidence.path, { ...acceptedReceipt, frameRate: { numerator: 30, denominator: 1 } });
  assert.throws(() => verifiedReceipt({ ...accepted, evidence: changedCadence }), /retained verified speech dispatch/);
  assert.deepEqual(save(accepted.evidence.path, acceptedReceipt), accepted.evidence);
  assert.equal(admit(receivingBrief(accepted)).brief.mode, 'generated');

  for (const [override, pattern] of [
    [{ backend: regression }, /do not bind the approved take/],
    [{ identityIndex: 0 }, /differs from the selected identity/],
    [{ sdkRevision: regressionInstallation.sdkRevision }, /differs from the selected identity, SDK/],
    [{ frameRate: { numerator: 30, denominator: 1 } }, /differs from the selected identity/]
  ]) {
    receiptOverrides = override;
    await assert.rejects(speech({ backend: diffusion }), pattern);
  }

  receiptOverrides = undefined;
  const a2eProfile = 'audio2emotion-v2.2';
  const releaseRevision = 'ce1358310179ed7f6b6ea63fe4fa9de5694c1b87';
  const conditionedSpeechInstallation = diffusionFixture('audio2face-conditioned-diffusion');
  install(conditionedSpeechInstallation, true, 'conditioned-speech');
  const conditioningRoot = 'tools/voice-conditioning';
  const conditioningModel = save(conditioningRoot + '/model.json', {
    networkInfoPath: 'network_info.json', networkPath: 'network.trt', modelConfigPath: 'model_config.json'
  });
  const fixtureNetwork = save(conditioningRoot + '/network.onnx', 'Synthetic published source network stand-in.');
  const sourceNetwork = { ...fixtureNetwork, sha256: '92eab06c234b78ee3d5efe4762d0ac198cf39e085f942fe8e1065120e3d411b7' };
  const fixtureNetworkPath = projectFile(root, fixtureNetwork.path);
  const physicalHash = runtime.hash;
  // Hash the actual synthetic file with ordinary production custody. Substitute
  // the gated vendor catalogue identity only for its exact known fixture bytes.
  observeMethod(t, runtime, 'hash', (file, options) => {
    const digest = physicalHash(file, options);
    return file === fixtureNetworkPath && digest === fixtureNetwork.sha256 ? sourceNetwork.sha256 : digest;
  });
  const license = save(conditioningRoot + '/LICENSE', 'Synthetic test-only license fixture.');
  const networkInfo = save(conditioningRoot + '/network_info.json', { fixture: 'network metadata' });
  const modelConfig = save(conditioningRoot + '/model_config.json', { fixture: 'conditioning model configuration' });
  const modelPlan = save(conditioningRoot + '/network.trt', 'Synthetic local solver plan.');
  const conditioningInstallation = save('inputs/conditioning-installation.json', {
    schemaVersion: 'bubo-audio2emotion-installation/v1', releaseRevision, sdkRevision, target: diffusionInstallation.target,
    toolRoot: conditioningRoot, model: conditioningModel, sourceNetwork, license,
    files: [conditioningModel, sourceNetwork, license, networkInfo, modelConfig, modelPlan]
  });
  const conditioningGrant = { schemaVersion: 'bubo-audio2emotion-terms/v1', task, purpose: 'offline-audio2face-internal-conditioning',
    releaseRevision, installation, conditioningInstallation, model: conditioningModel, sourceNetwork, license, wav: output,
    playableStart: '0', playableEnd: clock.length, expiresAt: '2099-01-01T00:00:00Z', authorized: true };
  const conditioningTerms = save('inputs/conditioning-terms.json', conditioningGrant);
  const conditioning = { profile: a2eProfile, installation: conditioningInstallation, terms: conditioningTerms };
  const beforeConditioning = calls.length;
  const renamedWav = save('inputs/conditioning-audio-copy.json', wav);
  const protectedFiles = new Set([output, renamedWav, conditioningInstallation, conditioningTerms, conditioningModel].map(ref => projectFile(root, ref.path)));
  let reads = [];
  const monitorConditioning = monitorPathReads(t, filename => {
    if (protectedFiles.has(filename)) reads.push(filename);
  });
  try {
    await assert.rejects(speech({ backend: diffusion, conditioning }), /does not advertise the exact optional offline Audio2Emotion/);
    assert.equal(calls.length, beforeConditioning);
    assert.deepEqual(reads, [], 'an older pin cannot open any conditioned source or terms');
    conditioningCapability = { operation: 'speech', profile: a2eProfile, releaseRevision, optIn: true, qualified: false };
    for (const role of ['installation', 'terms']) for (const alias of [output, renamedWav]) {
      await assert.rejects(speech({ backend: diffusion, conditioning: { ...conditioning, [role]: alias } }), /Dialogue audio cannot supply/);
    }
    assert.deepEqual(reads, [], 'optional metadata aliases cannot open the selected WAV or its byte-identical copy');
    for (const changed of [{ authorized: false }, { expiresAt: '2000-01-01T00:00:00Z' }, { playableEnd: '1' }]) {
      reads = [];
      const rejected = save('inputs/conditioning-rejected.json', { ...conditioningGrant, ...changed });
      await assert.rejects(speech({ backend: diffusion, conditioning: { ...conditioning, terms: rejected } }), /Current Audio2Emotion terms/);
      assert.ok(!reads.includes(projectFile(root, output.path)), 'ineligible conditioning does not open the approved WAV');
    }
  } finally { monitorConditioning(); }

  await t.test('conditioning verifies the bounded physical inventory before opening dialogue', async sub => {
    const errors = [
      { ref: modelPlan, body: undefined, error: /missing an exact required file/ },
      { ref: sourceNetwork, body: Buffer.from('Changed synthetic source network'), error: /Performance input changed: .*network\.onnx/ },
      { ref: conditioningModel, body: Buffer.alloc(65_537), error: /oversized performance input: .*model\.json/ },
    ];
    const wavOpens = [];
    const artifacts = new Set([conditioningModel, sourceNetwork, license, networkInfo, modelConfig, modelPlan]
      .map(ref => projectFile(root, ref.path)));
    const opened = new Set();
    const stop = monitorPathReads(sub, file => {
      if (file === waveFile) wavOpens.push(file);
      if (artifacts.has(file)) opened.add(file);
    });
    try {
      for (const { ref, body, error } of errors) {
        const file = projectFile(root, ref.path), original = fs.readFileSync(file);
        wavOpens.length = 0;
        const priorLaunches = launches;
        if (body === undefined) fs.unlinkSync(file);
        else fs.writeFileSync(file, body);
        try {
          await assert.rejects(speech({ backend: diffusion, conditioning }), error);
          assert.deepEqual(wavOpens, []);
          assert.equal(launches, priorLaunches);
        } finally { fs.writeFileSync(file, original); }
      }
      opened.clear();
      assert.equal((await speech({ backend: diffusion, conditioning })).stage, 'inferred-track');
      assert.deepEqual(opened, artifacts);
      assert.ok(wavOpens.length > 0);
    } finally { stop(); }
  });
  await t.test('conditioner inventory rejects a retained private track copy before opening it', async sub => {
    const original = projectFile(root, accepted.track.path);
    const copied = projectFile(root, modelConfig.path);
    const priorConfig = fs.readFileSync(copied);
    const priorInstallation = read(root, conditioningInstallation);
    const events = observeProtectedReads(sub, new Set([original, copied, waveFile]));
    const priorLaunches = launches;
    try {
      const privateBytes = fs.readFileSync(original);
      const copy = save(modelConfig.path, privateBytes);
      assert.equal(copy.sha256, accepted.track.sha256);
      assert.deepEqual(fs.readFileSync(copied), privateBytes);
      const source = fs.statSync(original, { bigint: true }), target = fs.statSync(copied, { bigint: true });
      assert.equal(target.nlink, 1n);
      assert.notDeepEqual([source.dev, source.ino], [target.dev, target.ino]);
      assert.ok(events.some(event => event.file === copied), 'the monitor observes a normal read of the exact copy');
      events.length = 0;
      const rejectedInstallation = save('inputs/conditioner-private-track-installation.json', {
        ...priorInstallation, files: priorInstallation.files.map(ref => ref.path === modelConfig.path ? copy : ref)
      });
      const rejectedTerms = save('inputs/conditioner-private-track-terms.json', {
        ...conditioningGrant, conditioningInstallation: rejectedInstallation
      });
      await assert.rejects(speech({ backend: diffusion, conditioning: {
        ...conditioning, installation: rejectedInstallation, terms: rejectedTerms
      } }), /private native Audio2Face artifact cannot serve as a provider inventory file/);
      assert.deepEqual(events, [], 'the original, copy and selected WAV stay unopened');
      assert.equal(launches, priorLaunches);
    } finally { fs.writeFileSync(copied, priorConfig); }
  });
  const selectedResult = await speech({ backend: diffusion, conditioning });
  const selectedDispatch = calls.at(-1);
  assert.deepEqual(calls.at(-1).request.speech.conditioning, conditioning);
  assert.deepEqual(calls.at(-1).context.roots.tools, [conditionedSpeechInstallation.toolRoot, conditioningRoot]);
  assert.ok(calls.at(-1).context.references.some(ref => ref.path === conditioningTerms.path && ref.sha256 === conditioningTerms.sha256
    && ref.kind === 'rights'));
  assert.ok(calls.at(-1).context.references.some(ref => ref.path === conditioningInstallation.path && ref.sha256 === conditioningInstallation.sha256
    && ref.kind === 'input'));
  assert.ok(!calls.at(-1).context.references.some(ref => ref.path === conditioningModel.path || ref.path === sourceNetwork.path));

  async function assertDisjointRuntime(sub, selection, selectedOutput, folders) {
    const wavPath = projectFile(root, selectedOutput.path);
    const events = observeProtectedReads(sub, new Set([wavPath]));
    const before = launches;
    sub.after(() => { runtimeFolder = undefined; });
    for (const folder of folders) {
      runtimeFolder = projectFile(root, folder);
      await assert.rejects(speech(selection), /local inference roots overlap the verified Bubo dependency/);
    }
    assert.deepEqual(events, [], 'overlap rejection occurs before opening or reading the selected WAV');
    assert.equal(launches, before);
    runtimeFolder = undefined;
    const accepted = await speech(selection);
    assert.equal(accepted.stage, 'inferred-track');
    assert.ok(events.some(event => event.kind === 'readSync' && event.count > 0));
    assert.equal(launches, before + 1);
    return accepted;
  }
  await t.test('optional recording intake rejects overlapping verified runtime and both tool roots', sub =>
    assertDisjointRuntime(sub, { backend: diffusion, conditioning }, output, [conditionedSpeechInstallation.toolRoot, conditioningRoot]));

  await t.test('optional installation and terms reject original and copied retained tracks before a descriptor opens', async sub => {
    const original = projectFile(root, selectedResult.track.path);
    const copy = save('inputs/conditioning-private-track-alias.json', fs.readFileSync(original));
    const copied = projectFile(root, copy.path), wavPath = projectFile(root, output.path);
    assert.equal(copy.sha256, selectedResult.track.sha256);
    assert.notEqual(fs.statSync(copied).ino, fs.statSync(original).ino);
    const events = observeProtectedReads(sub, new Set([original, copied, wavPath]));
    const before = launches;
    for (const role of ['installation', 'terms']) {
      for (const ref of [selectedResult.track, copy])
        await assert.rejects(speech({ backend: diffusion, conditioning: { ...conditioning, [role]: ref } }), /private native track cannot serve/);
    }
    assert.deepEqual(events, [], 'neither private track copy nor the authorized WAV opened');
    assert.equal(launches, before);
    assert.equal((await speech({ backend: diffusion, conditioning })).stage, 'inferred-track');
    assert.ok(events.some(event => event.kind === 'readSync' && event.count > 0));
  });
  const conditionedReceipt = read(root, selectedResult.evidence);
  const ancestry = new Map();
  assert.deepEqual(readVerifiedSpeechReceipt(root, collect(root, ancestry), selectedResult.evidence,
    selectedResult.track, observeAuthorizations(root)), conditionedReceipt);
  assert.equal(typeof ancestry.get(conditioningTerms.path).assertReadAuthority, 'function');
  fs.writeFileSync(projectFile(root, conditioningTerms.path), JSON.stringify({ ...conditioningGrant, authorized: false }));
  assert.throws(ancestry.get(conditioningTerms.path).assertReadAuthority, /source authorization changed/);
  assert.throws(() => verifiedReceipt(selectedResult), /Performance input changed/);
  assert.deepEqual(save(conditioningTerms.path, conditioningGrant), conditioningTerms);

  await t.test('retained optional terms require the original protected rights role', sub => {
    const brief = receivingBrief(selectedResult);
    assert.equal(admit(brief).brief.mode, 'generated');
    const { protectedContext, dispatch, context } = selectedDispatch;
    const attempt = path.posix.basename(path.posix.dirname(selectedResult.evidence.path));
    const verified = dispatch.split('/dispatch/')[0] + '/verified-speech/' + attempt + '.json';
    const proof = read(root, verified);
    sub.after(() => { save(protectedContext.path, context); save(verified, proof); });
    const wrongRole = save(protectedContext.path, { ...context, references: context.references.map(ref =>
      ref.path === conditioningTerms.path ? { ...ref, kind: 'input' } : ref) });
    save(verified, { ...proof, context: wrongRole });
    const watched = new Set([conditioningTerms, selectedResult.track].map(ref => projectFile(root, ref.path)));
    const events = observeProtectedReads(sub, watched);
    assert.throws(() => admit(brief), /Conditioning ancestry differs from its original protected rights reference/);
    assert.deepEqual(events, [], 'a non-rights role does not open the optional terms or private track');
  });

  await t.test('conditioned reviewed VOICE uses the technical clock before reading samples', async sub => {
    const voice = await reviewedLocalPreset(root, save);
    const voiceTake = { state: voice.state, output: voice.output };
    const voiceUse = save('inputs/conditioning-voice-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
      task, purpose, take: voiceTake, allowed: true, evidence: rights });
    const audio = { kind: 'VOICE', ...voiceTake, authorization: voiceUse };
    const voiceAnalysis = save('inputs/conditioning-voice-analysis.json', { ...authorizationValue, source: voice.output });
    const voiceTerms = playableEnd => save('inputs/conditioning-voice-terms-' + playableEnd + '.json',
      { ...conditioningGrant, wav: voice.output, playableEnd });
    const invalid = voiceTerms('1'), valid = voiceTerms(voice.clock.length);
    const file = projectFile(root, voice.output.path);
    const events = observeProtectedReads(sub, new Set([file]));
    await assert.rejects(speech({ backend: diffusion, audio, authorization: voiceAnalysis, conditioning: { ...conditioning, terms: invalid } }),
      /selected dialogue differs from the authorized Audio2Emotion playable take/);
    assert.deepEqual(events, [], 'a mismatched optional interval never opens the reviewed VOICE WAV');
    const accepted = await assertDisjointRuntime(sub, {
      backend: diffusion, audio, authorization: voiceAnalysis, conditioning: { ...conditioning, terms: valid }
    }, voice.output, [conditionedSpeechInstallation.toolRoot, conditioningRoot]);
    assert.ok(events.some(event => event.count > 0));
    assert.deepEqual(calls.at(-1).request.speech.clock, voice.clock);
    const receipt = read(root, accepted.evidence);
    assert.deepEqual(receipt.original, voice.output);
    assert.deepEqual(receipt.conditioning.terms, valid);
    assert.deepEqual(verifiedReceipt(accepted), receipt);
  });

  for (const badConditioning of [undefined, { ...conditionedReceipt.conditioning, releaseRevision: '9'.repeat(40) },
    { ...conditionedReceipt.conditioning, unexpected: 'unregistered output' }]) {
    receiptOverrides = { conditioning: badConditioning };
    await assert.rejects(speech({ backend: diffusion, conditioning }), /differs from its exact offline Audio2Emotion conditioning selection/);
  }
  receiptOverrides = { conditioning: conditionedReceipt.conditioning };
  await assert.rejects(speech({ backend: diffusion }), /differs from its exact offline Audio2Emotion conditioning selection/);

  receiptOverrides = undefined;

  await t.test('optional output drops unapproved receipt data and malformed timing or channel keys before retention', async sub => {
    const options = { backend: diffusion, conditioning };
    const cases = [
      ['receipt scores', { emotionScores: [0.75] }, undefined, /optional Audio2Face speech receipt fields/],
      ['nested receipt scores', { frameRate: { ...conditionedReceipt.frameRate, emotionScores: [0.75] } }, undefined, /optional Audio2Face cadence fields/],
      ['receipt clock', { finalCallbackEnd: '0' }, undefined, /invalid signed callback timing/],
      ['inflated receipt count and twice-cadence output', { frameCount: 2 * conditionedReceipt.frameCount }, track => ({
        ...track, channels: track.channels.map(channel => ({ ...channel, keys: channel.keys.flatMap((key, index, all) => {
          const next = all[index + 1];
          return next ? [key, { ...key, tick: String(Math.floor((Number(key.tick) + Number(next.tick)) / 2)) }] : [key];
        }) }))
      }), /frame count differs from the signed callback span and cadence/],
      ['track scores', undefined, track => ({ ...track, emotionScores: [0.75] }), /optional Audio2Face track fields/],
      ['track clock', undefined, track => ({ ...track, clock: { ...track.clock, length: '1' } }), /complete selection/],
      ['track kind', undefined, track => ({ ...track, kind: 'capture' }), /complete selection/],
      ['empty channels', undefined, track => ({ ...track, channels: [] }), /nonempty mapped channels/],
      ['unmapped channel', undefined, track => ({ ...track, channels: [{ ...track.channels[0], id: 'unregistered' }] }), /unique bounded named channels/],
      ['duplicate keys', undefined, track => ({
        ...track, channels: [{ ...track.channels[0],
          keys: [track.channels[0].keys[0], track.channels[0].keys[0], ...track.channels[0].keys.slice(2)] }]
      }), /clock and cadence/],
      ['missing cadence frame', undefined, track => ({
        ...track, channels: [{ ...track.channels[0], keys: track.channels[0].keys.filter((_, index) => index !== 1) }]
      }), /clock and cadence/],
      ['shifted interior key with unchanged callback span', undefined, track => ({
        ...track, channels: [{ ...track.channels[0], keys: track.channels[0].keys.map((key, index) =>
          index === 1 ? { ...key, tick: String(Number(key.tick) - 4) } : key) }]
      }), /clock and cadence/]
    ];
    for (const [name, receipt, transform, diagnostic] of cases) await sub.test(name, async trial => {
      let candidate;
      receiptOverrides = receipt;
      trackOverrides = transform;
      afterResult = refs => { candidate = refs; };
      trial.after(() => { receiptOverrides = trackOverrides = afterResult = undefined; });
      const before = launches;
      await assert.rejects(speech(options), diagnostic);
      assert.equal(launches, before + 1);
      assert.ok(candidate);
      assert.equal(fs.existsSync(projectFile(root, candidate.dispatch + '/speech-result.json')), false);
      const id = path.posix.basename(path.posix.dirname(candidate.track.path));
      const producerHost = path.posix.dirname(path.posix.dirname(candidate.dispatch));
      assert.equal(fs.existsSync(projectFile(root, producerHost + '/verified-speech/' + id + '.json')), false);
    });
    const accepted = await speech(options);
    assert.equal(verifiedReceipt(accepted).backend, diffusion);
  });
  await t.test('optional timing accepts signed fractional cadence and both native endpoint forms', async sub => {
    sub.after(() => { optionalCallbackFixture = undefined; });
    const options = { backend: diffusion, conditioning };
    optionalCallbackFixture = { first: -267, phase: 11309, trailing: 1 };
    const held = await speech(options);
    const heldTrack = read(root, held.track).channels[0].keys;
    assert.ok(Number(heldTrack[0].tick) < 0);
    assert.equal(heldTrack.at(-1).tick, clock.length);
    assert.equal(heldTrack.at(-1).value, heldTrack.at(-2).value);
    assert.ok(verifiedReceipt(held).frameCount > heldTrack.length - 1);

    optionalCallbackFixture = { first: -80, trailing: 1 };
    const sampled = await speech(options);
    const sampledTrack = read(root, sampled.track).channels[0].keys;
    assert.equal(sampledTrack.at(-1).tick, clock.length);
    assert.notEqual(sampledTrack.at(-1).value, sampledTrack.at(-2).value);
    assert.equal(verifiedReceipt(sampled).frameCount, sampledTrack.length);
  });
  await t.test('retained optional speech revalidates an otherwise linked channel document', async sub => {
    const accepted = await speech({ backend: diffusion, conditioning });
    const dispatch = calls.at(-1).dispatch;
    const id = path.posix.basename(path.posix.dirname(accepted.track.path));
    const provenance = path.posix.dirname(path.posix.dirname(dispatch)) + '/verified-speech/' + id + '.json';
    const proof = read(root, provenance), originalOutcome = read(root, proof.result);
    const originalTrack = read(root, accepted.track), originalReceipt = verifiedReceipt(accepted);
    sub.after(() => {
      save(accepted.track.path, originalTrack);
      save(accepted.evidence.path, originalReceipt);
      save(proof.result.path, originalOutcome);
      save(provenance, proof);
    });
    const doubledClock = { rate: 2 * clock.rate, length: String(2 * Number(clock.length)) };
    const doubledTicks = originalTrack.channels.map(channel => ({ ...channel, keys: channel.keys.map(key =>
      ({ ...key, tick: String(2 * Number(key.tick)) })) }));
    for (const [change, diagnostic] of [[{ channels: [] }, /nonempty mapped channels/],
      [{ kind: 'capture' }, /retained Audio2Face track schema, kind or clock/i],
      [{ schemaVersion: 'bubo-face-track/v2' }, /retained Audio2Face track schema, kind or clock/i],
      [{ clock: doubledClock, channels: doubledTicks }, /retained Audio2Face track schema, kind or clock/i]]) {
      const track = save(accepted.track.path, { ...originalTrack, ...change });
      const evidence = save(accepted.evidence.path, { ...originalReceipt, track });
      const result = save(proof.result.path, { ...originalOutcome, track, evidence });
      save(provenance, { ...proof, track, evidence, result });
      assert.throws(() => verifiedReceipt({ evidence, track }), diagnostic);
    }
  });
  const expiry = Date.parse('2044-01-01T00:00:00Z');
  const expiringTerms = save('inputs/expiring-conditioner-terms.json', { ...conditioningGrant, expiresAt: new Date(expiry).toISOString() });
  const expiresDuringRead = { backend: diffusion, conditioning: { ...conditioning, terms: expiringTerms } };
  await t.test('optional producer expiry stops a partly read retained track', async sub => {
    const result = await speech(expiresDuringRead);
    const brief = receivingBrief(result), file = projectFile(root, result.track.path);
    let armed = false, interruption;
    observeMethod(sub, Date, 'now', () => interruption ? expiry : expiry - 1);
    const events = observeProtectedReads(sub, new Set([file]), event => {
      if (armed && event.count > 0 && !interruption) interruption = event;
    }, () => 32);
    assert.equal(admit(brief).brief.mode, 'generated');
    assert.ok(events.some(event => event.count === 32));
    events.length = 0;
    armed = true;
    assert.throws(() => admit(brief), /source authorization expired.*expiring-conditioner-terms\.json/);
    assert.deepEqual(events.map(event => event.kind), ['open', 'readSync']);
    assert.equal(events.at(-1), interruption);
    assert.equal(interruption.count, 32);
  });
  await t.test('optional producer expiry interrupts the fresh native receipt body', async sub => {
    const watch = new Set();
    let target, dispatch, opens, armed = false, interruption;
    afterResult = result => {
      watch.clear();
      watch.add(projectFile(root, result.track.path));
      target = projectFile(root, result.evidence.path);
      watch.add(target);
      dispatch = result.dispatch;
      opens = 0;
    };
    sub.after(() => { afterResult = undefined; });
    observeMethod(sub, Date, 'now', () => interruption ? expiry : expiry - 1);
    const events = observeProtectedReads(sub, watch, event => {
      if (event.file !== target) return;
      if (event.kind === 'open') opens++;
      if (armed && opens === 2 && event.count > 0 && !interruption) interruption = event;
    }, () => 32);
    assert.equal((await speech(expiresDuringRead)).stage, 'inferred-track');
    assert.ok(opens >= 2 && events.some(event => event.file === target && event.count === 32));
    events.length = 0;
    armed = true;
    await assert.rejects(speech(expiresDuringRead), /source authorization expired.*expiring-conditioner-terms\.json/);
    assert.equal(events.at(-1), interruption);
    assert.equal(interruption.count, 32);
    assert.equal(fs.existsSync(projectFile(root, dispatch + '/speech-result.json')), false);
  });
  let reply, reachedWav = false, wavBytes = 0;
  const descriptors = new Set(), nativeOpens = [];
  const filename = projectFile(root, output.path);
  const { openSync, readSync, closeSync } = fs;
  afterResult = refs => { reply = refs; };
  observeMethod(t, Date, 'now', () => reachedWav ? expiry : expiry - 1);
  observeMethod(t, fs, 'openSync', (file, ...args) => {
    const descriptor = openSync(file, ...args);
    if (reply && file === filename) {
      reachedWav = true;
      descriptors.add(descriptor);
    }
    if (reply && [reply.track, reply.evidence].some(ref => file === projectFile(root, ref.path))) nativeOpens.push(file);
    return descriptor;
  });
  observeMethod(t, fs, 'readSync', (descriptor, ...args) => {
    const count = readSync(descriptor, ...args);
    if (descriptors.has(descriptor)) wavBytes += count;
    return count;
  });
  observeMethod(t, fs, 'closeSync', descriptor => {
    closeSync(descriptor);
    descriptors.delete(descriptor);
  });
  await assert.rejects(speech({ backend: diffusion, conditioning: { ...conditioning, terms: expiringTerms } }),
    /source authorization expired.*expiring-conditioner-terms/);
  assert.ok(reply && reachedWav, 'the original WAV descriptor really opened during protected result revalidation');
  assert.equal(wavBytes, 0, 'the expired conditioning grant stops the WAV read on the already opened descriptor');
  assert.deepEqual(nativeOpens, [], 'the derived candidate and receipt remain unopened after authority expires');
});

test('buffered metadata rejects selected WAV and face aliases before reading either protected body', t => {
  const { root, save } = fixture(t);
  const selected = bufferedPlayback.locations(task), purpose = 'model-to-performance-buffered-live';
  const wav = recordedPcm(Number(clock.length), clock.rate), output = save('inputs/buffered.wav', wav);
  const copy = save('inputs/copied-wav.json', wav);
  assert.equal(copy.sha256, output.sha256);
  save(selected.taskRoot + '/TASK.md', '# Synthetic buffered playback fixture');
  const take = { output, language: 'english', playable: clock };
  const dialogueGrant = { schemaVersion: 'hephaera-performance-dialogue-use/v1', task,
    purpose, take, allowed: true, evidence: save('inputs/buffered-dialogue.txt', 'Original synthetic fixture.') };
  const authorization = save('inputs/buffered-dialogue.json', dialogueGrant);
  const faceValues = { schemaVersion: 'bubo-buffered-face-take/v1', rigFingerprint: 'a'.repeat(64),
    clock, channels: ['jaw-open'], neutral: [.1], frames: [{ at: '0', values: [.1] }, { at: clock.length, values: [.7] }] };
  const face = save('inputs/buffered-face.json', faceValues), copiedFace = save('inputs/renamed-face.json', faceValues);
  assert.equal(face.sha256, copiedFace.sha256);
  const playableStart = '0', playableEnd = clock.length;
  const admission = save('inputs/buffered-admission.json', { schemaVersion: 'bubo-buffered-live-admission/v1',
    task, purpose, wav: output, face, playableStart, playableEnd, authorized: true, expiresAt: '2099-01-01T00:00:00Z' });
  const ticket = { session: '7d68baa9-1263-4030-ba58-121703508ddb', generation: 1 };
  const open = changes => save('inputs/buffered-open.json', { schemaVersion: 'bubo-buffered-live-open/v1', optIn: true,
    ticket, wav: output, admission, face, playableStart, playableEnd, limits: { audioChannels: 1 }, ...changes });
  const config = (ref, useGrant = authorization) => save('inputs/buffered-selection.json', { schemaVersion: 'hephaera-performance-buffered-selection/v1',
    open: ref, audio: { kind: 'recording', ...take, authorization: useGrant }, budgets: { timeoutSeconds: 30, maxLogBytes: 32768 } });
  const admit = ref => bufferedPlayback.admit(root, selected, ref.path, { transport: 'local-named-pipe', endpointPrefix: 'bubo-face-' });
  const protectedFiles = new Set([output, copy, face, copiedFace].map(ref => projectFile(root, ref.path)));
  const events = observeProtectedReads(t, protectedFiles);
  const outputFile = projectFile(root, output.path);
  const descriptor = fs.openSync(outputFile, fs.constants.O_RDWR);
  try {
    const signature = Buffer.alloc(4);
    assert.equal(fs.readSync(descriptor, signature, 0, signature.length, 0), signature.length);
    assert.equal(signature.toString('ascii'), 'RIFF');
    assert.deepEqual(fs.readFileSync(descriptor), wav);
  } finally {
    fs.closeSync(descriptor);
  }
  assert.ok(events.some(event => event.file === outputFile && event.kind === 'open'));
  assert.ok(events.some(event => event.file === outputFile && event.kind === 'readSync' && event.count === 4));
  assert.ok(events.some(event => event.file === outputFile && event.kind === 'readFileSync' && event.count === wav.length));
  events.length = 0;
  const refused = /Dialogue audio cannot supply authorization or supporting metadata/;
  assert.throws(() => admit(output), refused);
  for (const ref of [output, copy]) {
    assert.throws(() => admit(config(ref)), refused);
    for (const role of ['admission', 'face']) assert.throws(() => admit(config(open({ [role]: ref }))), refused);
  }
  const refusedFace = /Prepared face data cannot supply buffered playback authorization or supporting metadata/;
  for (const ref of [face, copiedFace]) {
    assert.throws(() => admit(config(open({ admission: ref }))), refusedFace);
    assert.throws(() => admit(config(open(), ref)), refusedFace);
    const disguisedEvidence = save('inputs/disguised-evidence-grant.json', { ...dialogueGrant, evidence: ref });
    assert.throws(() => admit(config(open(), disguisedEvidence)), refusedFace);
  }
  assert.deepEqual(events, [], 'metadata aliases never open or read either protected body or its renamed copy');
  assert.deepEqual(admit(config(open())).ticket, ticket);
  assert.ok(events.some(event => event.file === projectFile(root, output.path) && event.count > 0),
    'the same current take is read with its authorized dialogue role');
  assert.ok(events.some(event => event.file === projectFile(root, face.path) && event.count > 0),
    'matching grants admit real reads of the selected face');
  assert.ok(events.every(event => ![copy, copiedFace].some(ref => event.file === projectFile(root, ref.path))));
});

test('buffered face descriptors enforce both grants at intake, launch, and result acceptance', async t => {
  const phases = ['intake', 'launch', 'result'];
  const grants = ['session grant', 'dialogue-use grant'];
  for (const [phase, authority] of phases.flatMap(step => grants.map(grant => [step, grant]))) {
    for (const change of ['expires', 'withdrawn']) {
      for (const boundary of ['open', 'first chunk']) await t.test(`${phase} ${authority} ${change} at ${boundary}`, async sub => {
        const { root, save } = fixture(sub);
        const selected = bufferedPlayback.locations(task), purpose = 'model-to-performance-buffered-live';
        save(selected.taskRoot + '/TASK.md', '# Synthetic prepared face authority fixture');
        const audioClock = { rate: 24000, length: '20' }, faceClock = { rate: 24000, length: '12' };
        const wav = save('inputs/approved-take.wav', recordedPcm(Number(audioClock.length), audioClock.rate));
        const face = save('inputs/prepared-face.json', { schemaVersion: 'bubo-buffered-face-take/v1', rigFingerprint: 'a'.repeat(64),
          clock: faceClock, channels: ['jaw-open'], neutral: [.1], frames: [.1, .4, .8, .7, .5, .3, .1]
            .map((value, index) => ({ at: String(index * 2), values: [value] })) });
        const take = { output: wav, language: 'english', playable: audioClock };
        const playableStart = '2', playableEnd = '14', now = Date.now(), expiry = now + 300000;
        const expiresAt = name => new Date(expiry + (name === authority ? 0 : 60000)).toISOString();
        const dialogueGrant = { schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose, take, allowed: true,
          expiresAt: expiresAt('dialogue-use grant'), evidence: save('inputs/approved-take-evidence.txt', 'Original synthetic PCM fixture.') };
        const authorization = save('inputs/approved-take-use.json', dialogueGrant);
        const grant = { schemaVersion: 'bubo-buffered-live-admission/v1', task, purpose, wav, face,
          playableStart, playableEnd, authorized: true, expiresAt: expiresAt('session grant') };
        const admission = save('inputs/session-grant.json', grant);
        const dialogueAuthority = authority === 'dialogue-use grant';
        const revoked = dialogueAuthority ? authorization : admission;
        const independent = dialogueAuthority ? admission : authorization;
        const withdrawal = dialogueAuthority ? { ...dialogueGrant, allowed: false } : { ...grant, authorized: false };
        const limits = { rate: 24000, audioChannels: 1, capacity: 8, maximumBlock: 4, facialCapacity: 4, minimumFaceInterval: 2,
          lookAhead: 2, hold: 1, release: 2, maximumFrames: 20, lifetime: '00:00:10', underrun: 'holdThenRelease' };
        const progress = { queued: faceClock.length, handedToPlayback: faceClock.length, presented: faceClock.length };
        const faceFile = projectFile(root, face.path), wavFile = projectFile(root, wav.path);
        const monitored = new Set([faceFile, wavFile]);
        let step, interrupt = false, lostAuthority, outcome;
        let entries = 0, launches = 0, nativeReplies = 0, hostResults = 0;
        sub.mock.method(Date, 'now', () => change === 'expires' && lostAuthority ? expiry : now);
        const events = observeProtectedReads(sub, monitored, event => {
          event.phase = step;
          const boundaryReached = boundary === 'open' ? event.kind === 'open' : event.kind === 'readSync' && event.count > 0;
          if (interrupt && !lostAuthority && event.file === faceFile && step === phase && boundaryReached) {
            lostAuthority = event;
            if (change === 'withdrawn') fs.writeFileSync(projectFile(root, revoked.path), JSON.stringify(withdrawal));
          }
        }, file => file === faceFile ? 32 : undefined);
        const build = { cliSha256: 'a'.repeat(64), resourceCatalogSha256: 'b'.repeat(64) };
        const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex');
        const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
          pinned: { apiVersion: 2 }, capability: { apiVersions: [2], build, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
            operations: ['stream'], backends: [], bufferedPlayback: { transport: 'local-named-pipe', endpointPrefix: 'bubo-face-' } } }
        }) }, async execute(workflow, operation, flags, prepared, _info, _provisioning, hooks) {
          entries++;
          step = 'launch';
          const request = read(root, flags.get('request'));
          const opened = read(root, request.stream.open), ticket = opened.ticket;
          assert.deepEqual(opened.face, face);
          assert.deepEqual(prepared.context.references.find(ref => ref.path === face.path), { ...face, kind: 'input' });
          assert.deepEqual(prepared.context.references.find(ref => ref.path === admission.path), { ...admission, kind: 'rights' });
          const context = save(prepared.stateRoot + '/context.json', prepared.context);
          hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
          // Only the native execute boundary is substituted. The real adapter decides whether it may be reached.
          launches++;
          step = 'reply fixture';
          const folder = selected.output + '/buffered-live/' + ticket.session.replaceAll('-', '');
          const started = save(folder + '/started.json', { schemaVersion: 'bubo-buffered-live-attempt/v1', request: prepared.requestRef,
            open: request.stream.open, ticket, hostContextSha256: context.sha256, runtimeBuildSha256 });
          const evidence = save(folder + '/outcome.json', { schemaVersion: 'bubo-buffered-live-outcome/v1', started,
            terminal: 'closed', outcome: { terminal: 'closed', ticket, progress } });
          outcome = projectFile(root, evidence.path);
          monitored.add(outcome);
          monitored.add(projectFile(root, started.path));
          nativeReplies++;
          step = 'result';
          return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation,
            requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
            status: 'succeeded', data: { stage: 'buffered-session-ended', profile: 'prepared-mono-pcm', terminal: 'closed',
              ticket, progress, evidence } };
        } });
        async function stream(useGrant = authorization) {
          step = 'intake';
          const ticket = { session: crypto.randomUUID(), generation: 1 };
          const open = save('inputs/session-open.json', { schemaVersion: 'bubo-buffered-live-open/v1', optIn: true, ticket,
            wav, face, admission, playableStart, playableEnd, limits });
          const selection = save('inputs/session-selection.json', { schemaVersion: 'hephaera-performance-buffered-selection/v1',
            open, audio: { kind: 'recording', ...take, authorization: useGrant }, budgets: { timeoutSeconds: 30, maxLogBytes: 32768 } });
          const result = await run(['stream', '--root', root, '--task', task, '--selection', selection.path], adapter);
          hostResults++;
          assert.deepEqual(result.ticket, ticket);
          return result;
        }

        assert.equal((await stream()).terminal, 'closed');
        assert.deepEqual([entries, launches, nativeReplies, hostResults], [1, 1, 1, 1]);
        for (const activePhase of phases)
          assert.ok(events.some(event => event.file === faceFile && event.phase === activePhase && event.count === 32),
            `current session authority reaches a real ${activePhase} face chunk`);
        assert.ok(events.some(event => event.file === outcome && event.count > 0), 'the current result reaches closure admission');

        if (phase === 'intake' && dialogueAuthority && change === 'expires' && boundary === 'open') {
          events.length = entries = launches = nativeReplies = hostResults = 0;
          for (const invalid of [{ ...dialogueGrant, allowed: false },
            { ...dialogueGrant, take: { ...take, language: 'french' } }]) {
            const deniedGrant = save('inputs/denied-dialogue-use.json', invalid);
            await assert.rejects(stream(deniedGrant), /Dialogue-use grant must be current and name the exact performance task, purpose and take/);
          }
          assert.deepEqual(events, [], 'an initially denied or mismatched dialogue grant allows zero face and WAV opens or reads');
          assert.deepEqual([entries, launches, nativeReplies, hostResults], [0, 0, 0, 0]);
          assert.deepEqual(identity(root, admission.path), admission, 'the session grant remains current and byte-identical');
        }
        interrupt = true;
        outcome = undefined;
        events.length = entries = launches = nativeReplies = hostResults = 0;
        const denied = dialogueAuthority ? {
          expires: /Dialogue-use grant expired during handoff/,
          withdrawn: /Dialogue-use authorization or supporting evidence changed.*approved-take-use\.json/,
        } : {
          expires: /needs a current grant for the exact face/,
          withdrawn: /session-open or admission evidence changed.*session-grant\.json/,
        };
        await assert.rejects(stream(), denied[change]);
        assert.ok(lostAuthority, 'the authorization change followed the selected physical boundary');
        const affectedReads = events.filter(event => event.file === faceFile && event.phase === phase);
        assert.deepEqual(affectedReads.map(event => event.kind), boundary === 'open' ? ['open'] : ['open', 'readSync']);
        if (boundary === 'first chunk') assert.equal(lostAuthority.count, 32, 'the real first chunk is shorter than the face document');
        assert.equal(events.at(-1), lostAuthority, 'no protected body read, descriptor reopen, or closure admission follows lost authority');
        assert.deepEqual([entries, launches, nativeReplies, hostResults], phase === 'intake' ? [0, 0, 0, 0]
          : phase === 'launch' ? [1, 0, 0, 0] : [1, 1, 1, 0]);
        assert.equal(Boolean(outcome && fs.existsSync(outcome)), phase === 'result', 'only a previously launched native fixture can leave a reply');
        assert.deepEqual(identity(root, independent.path), independent, 'the other grant retains its approved bytes');
        assert.ok(Date.parse(read(root, independent).expiresAt) > Date.now(), 'the other grant remains current');
      });
    }
  }
});
