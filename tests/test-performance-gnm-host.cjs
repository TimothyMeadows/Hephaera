'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { parse, run } = require('../commands/lib/model-to-performance-command.cjs');
const { MEDIA_STATE, locations } = require('../commands/lib/performance-inference.cjs');
const { admitGnm, checkGnmResult, gnmDispatchBinding, installedGnm, rejectCopiedNativeTrack, rejectPrivateProducerMetadata,
  rejectPrivateProducerInventory } = require('../commands/lib/performance-gnm-inference.cjs');
const { admitBrief, identity, read, protectProducerInventory, locations: performanceLocations } = require('../commands/lib/performance-pipeline.cjs');
const providerBundle = require('../commands/lib/performance-bundle-provision.cjs');
const providerRegistration = require('../commands/lib/performance-registration.cjs');
const { modelReceipt } = require('./lib/model-review-fixture.cjs');
const { monitorDescriptorReads, monitorPathReads, observeMethod } = require('./lib/path-read-monitor.cjs');
const preparation = require('../commands/lib/performance-prepare-capture.cjs');
const runtime = require('../commands/lib/bubo-runtime.cjs');

const windowsX64Dispatch = process.platform === 'win32' && process.arch === 'x64';
const dispatchSkip = windowsX64Dispatch ? false : 'GNM adapter dispatch requires Windows x64. The callback fixtures remain available.';

const task = 'gnm-fixture', version = '2'.repeat(40), sourceRevision = '3'.repeat(40), clock = { rate: 1000, length: '100' };
const requestId = 'perf-73dbd1b6-868d-47b0-be75-1375ce8cf7ff';
const media = '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
  + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance', 'Review And Promotion']
    .map(heading => '## ' + heading + '\n').join('\n')
  + 'Image, music, sound-effect SFX and voice are separately declared. Require the user to choose a provider. Never switch or fall back between providers silently.\n';

function fixture(t, operation, { omitWorkerIdentity = false, beforeLaunch, beforeResult } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hephaera-protected-gnm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const save = (name, body) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    return identity(root, name);
  };
  const isCapture = operation === 'capture', backendId = isCapture ? 'gnm-prediction' : 'gnm-head';
  const selected = locations(task);
  generate(root, 'THREEJS', { inline: true });
  save(selected.taskRoot + '/TASK.md', '# Original synthetic GNM fixture');
  const style = save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md'), 'utf8'));
  const localSelection = save(selected.taskRoot + '/local.json', { schemaVersion: 1, pipeline: 'LOCAL', fallbackPolicy: 'stop',
    styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
  save('MEDIA.md', media);
  const toolRoot = 'tools/gnm', pythonHome = toolRoot + '/python';
  const python = save(pythonHome + '/python.exe', 'synthetic tool identity, never executed');
  const headBasis = save(toolRoot + '/head.npz', 'synthetic model identity');
  const mapper = save(toolRoot + '/map.tflite', 'synthetic model identity');
  const mapperMetadata = save(toolRoot + '/metadata.json', {});
  const notices = save(toolRoot + '/NOTICE', 'synthetic notices');
  const glr = toolRoot + '/glr', gmr = toolRoot + '/gmr';
  const decoder = save(toolRoot + '/decoder.npz', 'synthetic model identity');
  const stdlib = [python, notices, headBasis, mapper, mapperMetadata, decoder,
    ...['Lib/os.py', 'Lib/encodings/__init__.py', 'Lib/site-packages/gnm/gnm_specs.py', 'Lib/site-packages/numpy/__init__.py',
      'Lib/site-packages/jax/__init__.py', 'python312.dll'].map(name => save(pythonHome + '/' + name, 'synthetic dependency'))];
  const captureModels = [glr, gmr].flatMap(folder => [save(folder + '/metadata.json', {}), save(folder + '/weights.tflite', 'synthetic checkpoint')]);
  const installValue = { schemaVersion: 'bubo-gnm-installation/v1', sourceRevision, target: 'win-x64', backend: backendId, modelId: 'fixture',
    pythonVersion: '3.12.1', toolRoot, python, sitePackages: pythonHome + '/Lib/site-packages', notices,
    models: isCapture ? { headBasis, mapper, glr, gmr } : { headBasis, mapper, decoder },
    files: isCapture ? [...stdlib, ...captureModels] : stdlib, ...(isCapture ? { glrPreset: 'edge_xxs' } : {}) };
  const installation = save('inputs/installation.json', installValue);
  const termsValue = { schemaVersion: 'bubo-gnm-terms/v1', task, purpose: 'local-gnm-inference', backend: backendId, modelId: 'fixture',
    installation, sharedState: MEDIA_STATE, expiresAt: '2099-01-01T00:00:00Z', authorized: true, maximumAttempts: 2 };
  const terms = save('inputs/terms.json', termsValue);
  const original = save('private/original.mp4', 'synthetic original video bytes');
  const rgb = save('private/prepared.npy', 'synthetic prepared RGB bytes');
  const timeline = save('private/timeline.json', { fixture: 'prepared timeline' });
  const performer = 'fixture-performer';
  const capture = { original, rgb, timeline, performer, accelerator: 'cpu', preset: 'edge_xxs', minimumLandmarks: 450, captureEyes: true, maximumGapMs: 80 };
  const pose = { label: 'WINK_LEFT', seed: '23', cue: [{ tick: '0', value: 0 }, { tick: '100', value: 0 }] };
  const source = save('inputs/source.json', { schemaVersion: 'bubo-gnm-source/v1', clock,
    bindings: [{ providerName: 'eyes_closed_l', semanticId: 'blink.left', neutral: 0 }], ...(isCapture ? { capture } : { pose }) });
  const grant = { schemaVersion: 'bubo-gnm-source-authorization/v1', task, purpose: 'model-to-performance', scope: isCapture ? 'gnm-capture' : 'gnm-pose',
    source, expiresAt: '2099-01-01T00:00:00Z', authorized: true, ...(isCapture ? { original, performer } : {}) };
  const authorization = save('inputs/authorization.json', grant);
  const report = save('private/prep-method.txt', 'Mock fixture preparation.');
  const prep = { schemaVersion: 'hephaera-performance-capture-preparation/v1', task, source, original, rgb, timeline, performer,
    decoder: 'Synthetic timing fixture', evidence: report };
  const capturePreparation = isCapture ? save('private/prep.json', prep) : undefined;
  const value = { schemaVersion: 'hephaera-performance-gnm-selection/v1', backend: backendId, installation, terms, source, authorization,
    localSelection, capturePreparation, budgets: { timeoutSeconds: 30, maxLogBytes: 32768, maxPrivateBytes: 268435456 } };
  const config = (changes = {}) => ({ root, task, selection: save('inputs/selection.json', { ...value, ...changes }).path });
  const backend = { id: backendId, operation, qualified: false, sourceRevision, target: 'win-x64', sharedMediaState: MEDIA_STATE };
  const calls = [];
  function claim(attempt, admitted, producer = task) {
    const id = path.posix.basename(attempt);
    const authorization = producer === task ? admitted.gnm.authorization
      : save('inputs/producer-source-grant.json', { ...grant, task: producer });
    const terms = producer === task ? admitted.gnm.terms
      : save('inputs/producer-terms-grant.json', { ...termsValue, task: producer });
    return save(MEDIA_STATE + '/model-to-performance/gnm/' + admitted.gnm.backend + '/' + admitted.original.sha256 + '/claim-' + id + '.json',
      { ...admitted.gnm, task: producer, attempt, requestId, original: admitted.original, authorization, terms,
        runtimeBuildSha256: 'c'.repeat(64), reservedAt: '2026-01-01T00:00:00Z' });
  }
  function result(admitted, changes = {}) {
    const attempt = selected.output + '/gnm/attempts/' + 'a'.repeat(32);
    claim(attempt, admitted);
    const trackValue = { schemaVersion: 'bubo-face-track/v1', kind: isCapture ? 'capture' : 'authored', clock,
      channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: 0.7 }] }] };
    const track = save(attempt + '/track.json', trackValue);
    const workerTrack = omitWorkerIdentity ? undefined : save(attempt + '/worker-track.json', JSON.stringify(trackValue, null, 2) + '\n');
    const observations = save(attempt + '/worker-evidence.json', { fixture: true, workerTrackSha256: workerTrack?.sha256 });
    const evidence = save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-gnm/v1', ...admitted.gnm,
      operation, sourceRevision, original: admitted.original, track, clock, observations, workerTrack, ...changes });
    return { operation, stage: 'inferred-track', track, evidence, qualified: false };
  }
  const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
    pinned: { apiVersion: 2, revision: version, resourceCatalogSha256: 'd'.repeat(64) }, capability: { apiVersions: [2], performance: {
      schemaVersions: { request: 'bubo-performance-request/v1' }, operations: [operation], backends: [backend]
    } } }) }, execute: async (workflow, op, flags, prepared, _info, _emit, hooks) => {
    const request = read(root, flags.get('request'));
    calls.push({ workflow, request, context: prepared.context, dispatch: prepared.stateRoot });
    const context = save(prepared.stateRoot + '/context.json', prepared.context);
    beforeLaunch?.();
    hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
    const data = result(prepared.inference);
    beforeResult?.();
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation: op, requestId: request.requestId,
      requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256, data };
  } });
  return { root, file, save, selected, backend, config, calls, grant, prep, capturePreparation, original, source, python, termsValue, installValue, result, claim,
    admit: (changes = {}) => admitGnm(root, selected, config(changes), operation, backend), run: changes => adapter.run(operation, config(changes)) };
}

function artBriefDocuments(f, operation, track, trackScope, selectedRig, { receiver = task, direction, authorization } = {}) {
  const asset = 'actor', purpose = 'Animate the synthetic character.';
  const model = f.save('inputs/actor.glb', 'Synthetic accepted actor.');
  const evidence = f.save('inputs/actor-rights-evidence.json', { syntheticOnly: true });
  const rights = f.save('inputs/actor-rights.json', { schemaVersion: 'hephaera-performance-model-use/v1',
    task: receiver, asset, purpose, model, allowed: true, evidence });
  const reviewer = 'character-reviewer';
  const accepted = f.save('inputs/actor-review.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer, reason: 'Synthetic test approval.',
    modelReview: modelReceipt('source-model/' + model.sha256, reviewer, true) });
  const rig = selectedRig ?? f.save('inputs/actor-rig.json', { schemaVersion: 'bubo-face-rig/v1', channels: [] });
  const mode = operation === 'poses' ? 'directed' : 'captured';
  const grant = f.save('inputs/retarget.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task: receiver, purpose: 'model-to-performance', scope: trackScope ?? 'capture-retarget', source: track, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const recipe = f.save('inputs/performance-recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode, rig, clock,
    frameRate: { numerator: 60, denominator: 1 },
    sources: [{ track, ...((trackScope || operation === 'capture' || authorization) && { authorization: authorization ?? grant }) }] });
  const brief = f.save('inputs/performance-brief.json', { schemaVersion: 'hephaera-performance-brief/v1', mode,
    recipe, model, rights, purpose, acceptance: { model: accepted }, direction, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
  return { root: f.root, brief, task: receiver, asset };
}

function artBrief(...args) {
  const { root, brief, task, asset } = artBriefDocuments(...args);
  return () => admitBrief(root, brief, { task, asset }, 'init');
}

function retainOlderDispatch(f, operation, changes) {
  const admitted = f.admit(changes), data = f.result(admitted);
  const directory = f.selected.host + '/dispatch/' + requestId;
  const pinned = { apiVersion: 2, revision: version, resourceCatalogSha256: 'd'.repeat(64) };
  const request = f.save(directory + '/request.json', { schemaVersion: 'bubo-performance-request/v1', operation, requestId, gnm: admitted.gnm });
  const contextValue = { schemaVersion: 'bubo-host-context/v1', projectRoot: f.root, task,
    roots: { state: f.selected.output, mediaState: MEDIA_STATE }, policy: { pipeline: 'LOCAL' },
    references: [...[...admitted.scope.values()].map(({ path, sha256, kind }) => ({ path, sha256, kind })), { ...request, kind: 'input' }] };
  const context = f.save(directory + '/context.json', contextValue);
  const output = { ...data, requestId, pinned };
  const outcome = f.save(directory + '/' + operation + '-result.json', output);
  const proofPath = directory + '/gnm-provenance.json';
  const proof = { schemaVersion: 'hephaera-performance-verified-gnm/v1', requestId, pinned, request, context,
    result: outcome, track: data.track, evidence: data.evidence, capturePreparation: admitted.preparation };
  f.save(proofPath, proof);
  return { admitted, data, contextValue, context, outcome, output, proof, proofPath };
}

test('public GNM routes select private pre-init requests with no protected options', () => {
  for (const operation of ['poses', 'prepare-capture', 'capture']) {
    assert.deepEqual(parse([operation, '--root', 'project', '--task', 'gnm', '--selection', 'selection.json']).options,
      { root: 'project', task: 'gnm', selection: 'selection.json' });
    assert.throws(() => parse([operation, '--root', 'project', '--manifest', 'bad']), /protected/);
    assert.throws(() => parse([operation, '--root', 'project', '--execute']), /protected/);
  }
});

test('GNM preflight protects selection and supporting metadata while allowing the exact provider roles', t => {
  const f = fixture(t, 'capture');
  const { admitted, data } = retainOlderDispatch(f, 'capture');
  const admit = options => admitGnm(f.root, f.selected, options, 'capture', f.backend);
  const originalOptions = f.config();
  const actualSelection = fs.readFileSync(f.file(originalOptions.selection), 'utf8');
  const worker = read(f.root, data.evidence).workerTrack;
  const copy = (name, ref) => f.save('inputs/' + name, fs.readFileSync(f.file(ref.path), 'utf8'));
  const copiedSelection = copy('copied-private-selection.json', f.original);
  const copiedWorker = copy('copied-private-worker.json', worker);
  const copiedSource = copy('copied-source-as-terms.json', f.source);
  const discovered = f.save('discovered/package.json', fs.readFileSync(f.file(f.original.path), 'utf8'));
  const access = [];
  monitorPathReads(t, file => access.push(file));
  const deny = (options, ref) => {
    access.length = 0;
    assert.throws(() => admit(options), /Private GNM producer data cannot supply performance metadata/);
    assert.ok(!access.includes(f.file(ref.path)), 'denied role is never opened: ' + ref.path);
    assert.deepEqual(f.calls, []);
  };
  const originals = [f.original, f.source, worker, ...[copiedSelection, copiedWorker, copiedSource, discovered]];
  for (const ref of originals) assert.ok(fs.readFileSync(f.file(ref.path), 'utf8').length > 0);
  assert.ok(originals.every(ref => access.includes(f.file(ref.path))), 'the monitor sees real reads in every tested role');
  deny({ ...originalOptions, selection: copiedSelection.path }, copiedSelection);
  fs.unlinkSync(f.file(discovered.path));
  deny(f.config({ authorization: copiedWorker }), copiedWorker);
  deny(f.config({ terms: copiedSource }), copiedSource);
  deny(f.config({ localSelection: f.original }), f.original);
  deny(f.config({ capturePreparation: f.source }), f.source);
  const normal = f.save(originalOptions.selection, actualSelection);
  assert.equal(normal.sha256, admitted.scope.get(originalOptions.selection).sha256);
  f.save(discovered.path, fs.readFileSync(f.file(f.original.path), 'utf8'));
  deny(originalOptions, discovered);
  fs.unlinkSync(f.file(discovered.path));
  access.length = 0;
  assert.deepEqual(admit(originalOptions).gnm, admitted.gnm);
  for (const ref of [admitted.gnm.authorization, admitted.gnm.terms, admitted.gnm.installation, f.source, f.original, f.capturePreparation])
    assert.ok(access.includes(f.file(ref.path)), 'the authorized role is physically read: ' + ref.path);
  assert.deepEqual(f.calls, []);
});

test('path-only GNM preflight refuses an unresolved archived canonical or worker artifact before hashing', async t => {
  for (const role of ['canonical', 'worker']) await t.test(role, phase => {
    const f = fixture(phase, 'poses');
    const admitted = f.admit();
    const data = f.result(admitted);
    const receipt = read(f.root, data.evidence), target = role === 'canonical' ? data.track : receipt.workerTrack;
    const copy = f.save('inputs/archived-copy.json', fs.readFileSync(f.file(target.path), 'utf8'));
    assert.equal(copy.sha256, target.sha256);
    const tracked = new Set([f.file(copy.path), f.file(data.evidence.path), f.file(receipt.observations.path)]);
    const access = [];
    monitorPathReads(phase, file => { if (tracked.has(file)) access.push(file); });
    for (const file of tracked) assert.ok(fs.readFileSync(file, 'utf8').length > 0);
    assert.deepEqual(new Set(access), tracked);
    fs.unlinkSync(f.file(target.path));
    access.length = 0;
    assert.throws(() => admitGnm(f.root, f.selected, { root: f.root, task, selection: copy.path }, 'poses', f.backend),
      /Restore the original GNM artifact or its authenticated host declaration before using a path-only input/);
    assert.deepEqual(access, [], 'unknown path and private fallback records stay unread');
    assert.deepEqual(f.calls, []);
  });
});

function captureNpy(frames, width, height, { dtype = '|u1', order = 'False', shape = [frames, height, width, 3], excess = 0 } = {}) {
  const header = `{'descr': '${dtype}', 'fortran_order': ${order}, 'shape': (${shape.join(', ')}), }`;
  const padding = (64 - (10 + header.length + 1) % 64) % 64;
  const bytes = Buffer.from(header + ' '.repeat(padding) + '\n', 'ascii');
  const prefix = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, 0, 0]);
  prefix.writeUInt16LE(bytes.length, 8);
  const frameBytes = width * height * 3;
  const payload = Buffer.concat(Array.from({ length: frames }, (_, index) => Buffer.alloc(frameBytes, 1 + index)));
  return Buffer.concat([prefix, bytes, payload], prefix.length + bytes.length + payload.length + excess);
}

function prepareFixture(t, native = {}) {
  const f = fixture(t, 'capture');
  const selected = preparation.locations(task);
  const ffmpeg = native.ffmpeg ?? f.file('tools/movie/' + (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
  if (!native.ffmpeg) f.save(path.relative(f.root, ffmpeg).split(path.sep).join('/'), 'synthetic executable, never launched');
  let original = f.original;
  if (native.ffmpeg) {
    // Three source timestamps at 0, 100 and 250 ms, with a real audio stream deliberately left untouched by preparation.
    const generate = (...args) => {
      const result = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args],
        { cwd: f.root, encoding: 'utf8', timeout: 20000 });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
    };
    generate('-f', 'lavfi', '-i', 'testsrc2=size=8x6:rate=20:duration=0.35', '-f', 'lavfi', '-i',
      'sine=frequency=440:sample_rate=24000:duration=0.35', '-map', '0:v:0', '-map', '1:a:0',
      '-vf', "select='eq(n,0)+eq(n,2)+eq(n,5)'", '-fps_mode', 'passthrough', '-c:v', 'png', '-threads:v', '1',
      '-c:a', 'pcm_s16le', '-video_track_timescale', '1000', 'private/vfr.mov');
    original = identity(f.root, 'private/vfr.mov');
  }
  const decoder = { path: ffmpeg, sha256: runtime.hash(ffmpeg) };
  const master = { rate: 24000, length: '24000' };
  const pts = native.signed ? ['-1200', '-1100', '-950'] : ['0', '100', '250'];
  const frames = [{ pts: pts[0], shot: 'first', roi: [1, 0, 6, 5] }, { pts: pts[1], shot: 'first', roi: null },
    { pts: pts[2], shot: 'reaction', roi: [2, 1, 8, 6] }];
  const layout = { schemaVersion: preparation.SELECTION, original, performer: f.prep.performer, videoStream: 0, width: 8, height: 6,
    timebase: { numerator: 1, denominator: 1000 }, origin: native.signed ? '-1200' : '0', offset: native.signed ? '120' : '0',
    clock: master, mirrored: false,
    frames: [frames[2], frames[0], frames[1]] };
  const captureSelection = f.save('inputs/roi.json', layout);
  const consent = { schemaVersion: 'bubo-performance-capture-preparation-consent/v1', task, purpose: 'model-to-performance',
    scope: 'prepare-gnm-capture', original, selection: captureSelection, performer: layout.performer, decoderSha256: decoder.sha256,
    expiresAt: '2099-01-01T00:00:00Z', authorized: true };
  const value = { schemaVersion: 'hephaera-performance-prepare-capture-selection/v1', original, captureSelection,
    authorization: f.save('inputs/decode-consent.json', consent), ffmpeg: decoder, budgets: { timeoutSeconds: 30, maxLogBytes: 32768 } };
  const build = { fixture: 'CPU capture dispatch' };
  const buildHash = createHash('sha256').update(JSON.stringify(build)).digest('hex');
  const pinned = { apiVersion: 2, revision: version, resourceCatalogSha256: 'd'.repeat(64) };
  const calls = [];
  const expectTimeline = { schemaVersion: 'bubo-gnm-prepared-timeline/v1', timebase: layout.timebase, origin: layout.origin,
    offset: layout.offset, mirrored: layout.mirrored, frames };
  const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => native.info ?? ({
    pinned, capability: { apiVersions: [2], build, performance: {
      schemaVersions: { request: 'bubo-performance-request/v1', captureSelection: preparation.SELECTION },
      operations: native.oldPin ? [] : [preparation.OPERATION], backends: []
    } }
  }) }, ...(native.info ? {} : { execute: async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
    const request = read(f.root, flags.get('request'));
    const context = f.save(prepared.stateRoot + '/bubo-host/73dbd1b6-868d-47b0-be75-1375ce8cf7ff/host-context.json', prepared.context);
    native.beforeLaunch?.(decoder, { request: prepared.requestRef, context });
    hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
    calls.push({ request, context: prepared.context, dispatch: prepared.stateRoot, requestRef: prepared.requestRef, protectedContext: context });
    const attempt = selected.output + '/attempts/' + prepared.requestId;
    const rgb = f.save(native.outsideAttempt ? 'private/other-attempt.npy' : attempt + '/capture.npy',
      captureNpy(frames.length, layout.width, layout.height, native.npy));
    const timeline = f.save(attempt + '/timeline.json', native.changeTimeline ? { ...expectTimeline, mirrored: true } : expectTimeline);
    const rows = (native.decodedPts ?? pts).map((timestamp, index) =>
      `${index} ${index} ${timestamp} 1/1000 ${layout.width * layout.height * 3}\n`);
    const trace = rows.join('');
    const nativeTimeline = f.save(attempt + '/decoded-timestamps.txt', native.changeTrace ? native.changeTrace(trace) : trace);
    const { ffmpeg: _tool, ...input } = request.prepareCapture;
    const claimed = f.save(attempt + '/request-receipt.json', { request: prepared.requestRef, task, ...input,
      decoderSha256: decoder.sha256, hostContextSha256: context.sha256,
      runtimeBuildSha256: native.changeClaim ? 'a'.repeat(64) : buildHash });
    const evidence = f.save(attempt + '/completed.json', { schemaVersion: 'bubo-performance-prepared-capture/v1',
      claimed, ...input, performer: layout.performer, videoStream: layout.videoStream, clock: master, width: layout.width, height: layout.height,
      decoderSha256: decoder.sha256, decoderProfile: 'ffmpeg-rgb24-autorotate-letterbox-pts/v1', frameCount: 3, rgb, timeline,
      nativeTimeline, audioExtracted: false });
    if (native.replaceOriginal) f.save(original.path, 'changed during the native attempt');
    native.afterLaunch?.(decoder);
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
      requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
      data: { operation, stage: 'prepared-capture', rgb, timeline, evidence } };
  } }) });
  const prepare = (overrides = {}) => run([preparation.OPERATION, '--root', f.root, '--task', task, '--selection',
    f.save('inputs/decode-command.json', { ...value, ...overrides }).path], adapter);
  function forward(output, changed = {}) {
    const capture = { ...read(f.root, f.source).capture, original, rgb: output.rgb, timeline: output.timeline, ...changed };
    const source = f.save('inputs/received-source.json', { ...read(f.root, f.source), clock: master, capture });
    const authorization = f.save('inputs/received-consent.json', { ...f.grant, source, original: capture.original, performer: capture.performer });
    return f.config({ source, authorization, capturePreparation: output.capturePreparation });
  }
  return { ...f, prepare, forward, calls, pinned, decoder, original, consent, layout, captureSelection, expectTimeline };
}

test('capture preparation requires capability, current separate consent and bounded selected ROI', async t => {
  const old = prepareFixture(t, { oldPin: true });
  await assert.rejects(old.prepare(), /does not advertise performance prepare-capture/);
  assert.equal(old.calls.length, 0);
  const f = prepareFixture(t);
  const invalid = f.save('inputs/inference-only.json', { ...f.consent, scope: 'gnm-capture' });
  fs.unlinkSync(f.file(f.original.path));
  await assert.rejects(f.prepare({ authorization: invalid }), /Current capture preparation consent/);
  await assert.rejects(f.prepare({ budgets: { timeoutSeconds: 901, maxLogBytes: 1024 } }), /timeout of at most 900/);
  const invalidRoi = f.save('inputs/bad-roi.json', { ...f.layout, frames: [{ ...f.layout.frames[1], roi: [0, 0, 10, 8] }] });
  const validGrant = f.save('inputs/invalid-roi-consent.json', { ...f.consent, selection: invalidRoi });
  await assert.rejects(f.prepare({ captureSelection: invalidRoi, authorization: validGrant }), /in-raster ROI/);
  assert.equal(f.calls.length, 0);
});

test('protected CPU preparation binds the original and its dispatch before GNM can receive its exact pair', async t => {
  const f = prepareFixture(t);
  const result = await f.prepare();
  const [{ request, context }] = f.calls;
  assert.equal(request.operation, 'prepare-capture');
  assert.deepEqual(request.prepareCapture.original, f.original);
  assert.equal(request.prepareCapture.ffmpeg, f.decoder.path);
  assert.deepEqual(context.tools, [{ ...f.decoder, kind: 'ffmpeg' }]);
  assert.equal(context.roots.state, preparation.locations(task).output);
  assert.equal(context.roots.mediaState, undefined);
  assert.deepEqual(context.permissions, { provisioning: false, promotion: false });
  assert.equal(context.references.find(ref => ref.path === request.prepareCapture.authorization.path).kind, 'consent');
  assert(context.references.every(ref => Object.keys(ref).sort().join(',') === 'kind,path,sha256'));
  assert.deepEqual(read(f.root, result.timeline), f.expectTimeline);
  assert.deepEqual(read(f.root, result.capturePreparation).result.evidence, result.evidence);
  const admitted = admitGnm(f.root, f.selected, f.forward(result), 'capture', f.backend, f.pinned);
  assert.deepEqual(admitted.original, f.original);
  assert.deepEqual(admitted.preparation, result.capturePreparation);
  const substituted = f.save('private/another-track.npy', 'a different RGB identity');
  assert.throws(() => admitGnm(f.root, f.selected, f.forward(result, { rgb: substituted }), 'capture', f.backend, f.pinned),
    /exact consented source, selected person, clock and prepared pair/);
  fs.writeFileSync(f.file(result.timeline.path), '{}');
  assert.throws(() => admitGnm(f.root, f.selected, f.forward(result), 'capture', f.backend, f.pinned), /Performance input changed/);
});

test('capture preparation rejects substituted inputs, outputs and claims before recording a handoff', async t => {
  for (const [changes, error] of [[{ changeClaim: true }, /claim differs from its exact protected dispatch/],
    [{ changeTimeline: true }, /differs from the authorized PTS/], [{ outsideAttempt: true }, /escaped its reserved attempt/],
    [{ replaceOriginal: true }, /Performance input changed/]]) {
    const f = prepareFixture(t, changes);
    await assert.rejects(f.prepare(), error);
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
  }
});

test('prepared capture rejects rehashed malformed NPY and decoder timing artifacts', async t => {
  const cases = [
    ['dtype', { npy: { dtype: '|i1' } }, /NPY dtype, order or shape/],
    ['shape', { npy: { shape: [3, 8, 6, 3] } }, /NPY dtype, order or shape/],
    ['order', { npy: { order: 'True' } }, /NPY dtype, order or shape/],
    ['truncated', { npy: { excess: -1 } }, /NPY RGB byte count/],
    ['excess', { npy: { excess: 1 } }, /NPY RGB byte count/],
    ['PTS substitution', { decodedPts: ['0', '100', '249'] }, /Raw decoded capture timestamps differ/],
    ['duplicated PTS', { decodedPts: ['0', '100', '100'] }, /Raw decoded capture timestamps differ/],
    ['timebase', { changeTrace: trace => trace.replace('1/1000', '1/1001') }, /Raw decoded capture timestamps differ/],
    ['raster size', { changeTrace: trace => trace.replace(' 144\n', ' 143\n') }, /Raw decoded capture timestamps differ/],
    ['missing frame', { changeTrace: trace => trace.split('\n').slice(0, 2).join('\n') + '\n' }, /Raw decoded capture timestamps do not cover/]
  ];
  for (const [label, mutation, expected] of cases) await t.test(label, async sub => {
    const f = prepareFixture(sub, mutation);
    await assert.rejects(f.prepare(), expected);
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
  });
});

test('prepared capture and managed receiving preserve signed PTS, a nonzero offset and distinct frames', async t => {
  const f = prepareFixture(t, { signed: true, decodedPts: ['-950', '-1200', '-1100'] });
  const outside = f.save('inputs/outside-clock-roi.json', { ...f.layout, offset: '-1' });
  const outsideGrant = f.save('inputs/outside-clock-consent.json', { ...f.consent, selection: outside });
  await assert.rejects(f.prepare({ captureSelection: outside, authorization: outsideGrant }), /leave the playable clock/);
  assert.equal(f.calls.length, 0);
  const result = await f.prepare();
  const timeline = read(f.root, result.timeline);
  assert.equal(timeline.origin, '-1200');
  assert.equal(timeline.offset, '120');
  assert.deepEqual(timeline.frames.map(frame => frame.pts), ['-1200', '-1100', '-950']);
  const bytes = fs.readFileSync(f.file(result.rgb.path));
  const payload = bytes.subarray(10 + bytes.readUInt16LE(8));
  assert.deepEqual([payload[0], payload[144], payload[288]], [1, 2, 3]);
  assert.deepEqual(admitGnm(f.root, f.selected, f.forward(result), 'capture', f.backend, f.pinned).preparation, result.capturePreparation);

  const receipt = read(f.root, result.evidence);
  const nativeTimeline = f.save(receipt.nativeTimeline.path, '0 0 -1200 1/1000 144\n1 1 -1000 1/1000 144\n2 2 -950 1/1000 144\n');
  const evidence = f.save(result.evidence.path, { ...receipt, nativeTimeline });
  const retained = read(f.root, result.capturePreparation);
  const capturePreparation = f.save(result.capturePreparation.path, { ...retained, result: { ...retained.result, evidence } });
  assert.throws(() => admitGnm(f.root, f.selected, f.forward({ ...result, evidence, capturePreparation }), 'capture', f.backend, f.pinned),
    /Raw decoded capture timestamps differ/);
});

test('capture preparation rechecks bound consent at receipt commitment', async t => {
  for (const mutation of ['expire', 'edit']) await t.test(mutation, async sub => {
    const f = prepareFixture(sub);
    const realNow = Date.now, deadline = realNow() + 300_000;
    let changed = false;
    sub.mock.method(Date, 'now', () => changed && mutation === 'expire' ? deadline + 1 : realNow());
    const grant = f.save('inputs/receipt-consent.json', { ...f.consent, expiresAt: new Date(deadline).toISOString() });
    const open = fs.openSync, sync = fs.fsyncSync;
    let pending;
    sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (typeof file === 'string' && flags === 'wx+' && path.basename(file).startsWith('verified-preparation.json.'))
        pending = fd;
      return fd;
    });
    sub.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      if (!changed && fd === pending) {
        changed = true;
        if (mutation === 'edit') fs.appendFileSync(f.file(grant.path), ' ');
      }
    });
    await assert.rejects(f.prepare({ authorization: grant }), /source authorization (?:changed|expired)/i);
    assert.equal(changed, true);
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
  });
});

test('capture preparation checks exact dispatch and output bytes through handoff commitment', async t => {
  for (const filename of ['capture.npy', 'timeline.json', 'completed.json', 'request.json', 'host-context.json']) {
    for (const boundary of ['final original read', 'handoff fsync', 'handoff link']) await t.test(`${filename} at ${boundary}`, async checkpoint => {
      let nativeComplete = false, originalReads = 0, pending, changed;
      const f = prepareFixture(checkpoint, { afterLaunch() { nativeComplete = true; } });
      const original = f.file(f.original.path);
      function replaceOutput() {
        const { request, requestRef, protectedContext } = f.calls[0];
        const attempt = preparation.locations(task).output + '/attempts/' + request.requestId;
        changed = f.file(filename === 'request.json' ? requestRef.path : filename === 'host-context.json'
          ? protectedContext.path : attempt + '/' + filename);
        const bytes = fs.readFileSync(changed);
        fs.unlinkSync(changed);
        fs.writeFileSync(changed, Buffer.concat([bytes, Buffer.from(' ')]));
      }
      const open = fs.openSync, sync = fs.fsyncSync, link = fs.linkSync;
      checkpoint.mock.method(fs, 'openSync', (file, flags, ...args) => {
        const fd = open(file, flags, ...args);
        if (typeof file === 'string' && flags === 'wx+' && path.basename(file).startsWith('verified-preparation.json.')) pending = fd;
        if (boundary === 'final original read' && nativeComplete && file === original && ++originalReads === 2) replaceOutput();
        return fd;
      });
      checkpoint.mock.method(fs, 'fsyncSync', fd => {
        sync(fd);
        if (boundary === 'handoff fsync' && fd === pending) replaceOutput();
      });
      checkpoint.mock.method(fs, 'linkSync', (pendingFile, file) => {
        link(pendingFile, file);
        if (boundary === 'handoff link' && path.basename(file) === 'verified-preparation.json') replaceOutput();
      });
      await assert.rejects(f.prepare(), /Prepared capture outputs changed during result commitment/);
      assert.ok(changed && fs.existsSync(changed));
      const files = fs.readdirSync(f.file(f.calls[0].dispatch));
      assert.ok(!files.some(name => name.startsWith('verified-preparation.json')));
    });
  }
});

test('capture preparation rejects video aliases in control references before opening the original', async t => {
  const f = prepareFixture(t);
  const original = f.file(f.original.path), alias = f.file('inputs/video-as-consent.json');
  fs.linkSync(original, alias);
  let opens = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if ([original, alias].includes(file)) opens++;
    return open(file, ...args);
  });
  assert.throws(() => preparation.admit(f.root, preparation.locations(task), f.original.path), /JSON capture preparation dispatch/);
  for (const options of [{ authorization: f.original }, { captureSelection: f.original },
    { authorization: { path: 'inputs/video-as-consent.json', sha256: '3'.repeat(64) } }]) {
    await assert.rejects(f.prepare(options), /controls must be distinct from the private original video/);
  }
  assert.equal(opens, 0);
  assert.equal(f.calls.length, 0);
});

test('capture preparation verifies current consent at both ROI descriptor boundaries', async t => {
  const boundaries = [
    ['ROI hash expiry', 1, false], ['ROI JSON expiry', 2, false],
    ['ROI hash consent change', 1, true], ['ROI JSON consent change', 2, true],
    ['decoder expiry', null, false], ['decoder consent change', null, true]
  ];
  for (const [label, roiOpenBoundary, replaced] of boundaries) await t.test(label, async sub => {
    const f = prepareFixture(sub);
    const realNow = Date.now();
    const expiry = realNow + 60000;
    const authorization = f.save('inputs/expiring-consent.json', { ...f.consent, expiresAt: new Date(expiry).toISOString() });
    const roi = f.file(f.captureSelection.path), original = f.file(f.original.path);
    const roiIdentity = fs.statSync(roi, { bigint: true });
    let changed = false, opens = 0, roiOpens = 0, privateReads = 0, admittedRoiReads = 0;
    sub.mock.method(Date, 'now', () => changed && !replaced ? expiry : realNow);
    const open = fs.openSync;
    observeMethod(sub, fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === roi) roiOpens++;
      if (!changed && (roiOpenBoundary ? file === roi && roiOpens === roiOpenBoundary : file === f.decoder.path)) {
        changed = true;
        if (replaced) fs.appendFileSync(f.file(authorization.path), ' ');
      }
      if (file === original) opens++;
      return fd;
    });
    monitorDescriptorReads(sub, fd => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev !== roiIdentity.dev || stat.ino !== roiIdentity.ino) return;
      if (changed) privateReads++;
      else admittedRoiReads++;
    });
    await assert.rejects(f.prepare({ authorization }), replaced ? /source authorization changed/ : /source authorization expired/);
    assert.equal(changed, true);
    assert.equal(privateReads, 0);
    assert.equal(admittedRoiReads > 0, roiOpenBoundary !== 1);
    assert.equal(opens, 0);
    assert.equal(f.calls.length, 0);
  });
});

test('capture inference retains the native preparation consent across its own admission', async t => {
  const f = prepareFixture(t);
  const result = await f.prepare();
  const admitted = admitGnm(f.root, f.selected, f.forward(result), 'capture', f.backend, f.pinned);
  const grant = f.calls[0].request.prepareCapture.authorization;
  assert.doesNotThrow(admitted.revalidateRights);
  fs.appendFileSync(f.file(grant.path), ' ');
  assert.throws(admitted.revalidateRights, /source authorization changed/i);
  assert.throws(() => admitGnm(f.root, f.selected, f.forward(result), 'capture', f.backend, f.pinned), /Performance input changed/);
});

test('retained capture read authority is checked after reopening the original at both native boundaries', async t => {
  for (const boundary of ['beforeLaunch', 'afterLaunch']) await t.test(boundary, async sub => {
    let checking = false, expired = false;
    const f = prepareFixture(sub, { [boundary]() { checking = true; } });
    const original = f.file(f.original.path), now = Date.now(), expiry = now + 60000;
    const authorization = f.save('inputs/native-boundary-consent.json', { ...f.consent, expiresAt: new Date(expiry).toISOString() });
    sub.mock.method(Date, 'now', () => expired ? expiry : now);
    const open = fs.openSync, readSync = fs.readSync;
    let watched, reads = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (checking && !expired && file === original) {
        watched = fd;
        expired = true;
      }
      return fd;
    });
    sub.mock.method(fs, 'readSync', (fd, ...args) => {
      if (fd === watched && expired) reads++;
      return readSync(fd, ...args);
    });
    const close = fs.closeSync;
    sub.mock.method(fs, 'closeSync', fd => {
      if (fd === watched) watched = undefined;
      return close(fd);
    });
    await assert.rejects(f.prepare({ authorization }), /source authorization expired/);
    assert.equal(expired, true);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, boundary === 'beforeLaunch' ? 0 : 1);
    for (const call of f.calls) {
      const originalRef = call.context.references.find(ref => ref.path === f.original.path);
      assert.deepEqual(originalRef, { ...f.original, kind: 'input' });
      assert.equal(fs.existsSync(f.file(call.dispatch + '/verified-preparation.json')), false);
    }
  });
});

test('capture preparation output reads honor consent during result verification and after opening descriptors', async t => {
  for (const boundary of ['decoder read', 'RGB descriptor', 'completed receipt descriptor', 'timeline descriptor'])
    await t.test(boundary, async sub => {
      let accepting = false, expired = false, checkpointReached = false, checkpointOpens = 0;
      const f = prepareFixture(sub, { afterLaunch() { accepting = true; } });
      const now = Date.now(), expiry = now + 60000;
      const authorization = f.save('inputs/result-consent.json', { ...f.consent, expiresAt: new Date(expiry).toISOString() });
      sub.mock.method(Date, 'now', () => expired ? expiry : now);
      const privateOutputs = new Set(['completed.json', 'request-receipt.json', 'decoded-timestamps.txt', 'capture.npy', 'timeline.json']);
      const queued = new Map(), reopened = [], consumed = [], observed = new Set();
      const descriptorTarget = {
        'RGB descriptor': 'capture.npy', 'completed receipt descriptor': 'completed.json', 'timeline descriptor': 'timeline.json'
      }[boundary];
      // JSON outputs first undergo a hash check, then open again for strict parsing.
      const desiredOpen = boundary === 'RGB descriptor' ? 1 : 2;
      const { openSync, readSync, closeSync } = fs;
      sub.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = openSync(file, ...args);
        if (!accepting || typeof file !== 'string') return fd;
        const filename = path.basename(file);
        if (file === f.decoder.path) queued.set(fd, 'decoder');
        if (privateOutputs.has(filename) && file.includes('performance-capture')) {
          if (expired) reopened.push(filename);
          queued.set(fd, filename);
          if (filename === descriptorTarget && ++checkpointOpens === desiredOpen) checkpointReached = expired = true;
        }
        return fd;
      });
      sub.mock.method(fs, 'readSync', (fd, ...args) => {
        const length = readSync(fd, ...args), filename = queued.get(fd);
        if (length > 0 && filename) {
          if (expired && privateOutputs.has(filename)) consumed.push(filename);
          observed.add(filename);
          if (boundary === 'decoder read' && filename === 'decoder') checkpointReached = expired = true;
        }
        return length;
      });
      sub.mock.method(fs, 'closeSync', fd => {
        queued.delete(fd);
        return closeSync(fd);
      });
      await assert.rejects(f.prepare({ authorization }), /source authorization expired/);
      assert.equal(f.calls.length, 1);
      assert.ok(checkpointReached && observed.has('decoder'), 'the native result reached renewed decoder verification');
      if (desiredOpen === 2 && descriptorTarget)
        assert.ok(observed.has(descriptorTarget), 'the output was read under current consent before reopening for JSON parsing');
      assert.deepEqual(reopened, [], 'no subsequent private capture output may open after expiry');
      assert.deepEqual(consumed, [], 'an open descriptor must not provide bytes after consent expiry');
      assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
    });
});

test('managed capture pairs cannot use the independent preparation route', async t => {
  const f = prepareFixture(t);
  const result = await f.prepare();
  let opened = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === f.file(result.rgb.path) || file === f.file(result.timeline.path)) opened++;
    return open(file, ...args);
  });
  for (const pair of [{}, { timeline: f.prep.timeline }, { rgb: f.prep.rgb }]) {
    const native = read(f.root, f.forward(result, pair).selection);
    const source = read(f.root, native.source);
    const bypass = f.save('private/claimed-independent.json', { ...f.prep, source: native.source, original: source.capture.original,
      rgb: source.capture.rgb, timeline: source.capture.timeline });
    for (const capturePreparation of [undefined, bypass, result.timeline, result.rgb]) {
      const selection = f.config({ ...native, capturePreparation });
      assert.throws(() => admitGnm(f.root, f.selected, selection, 'capture', f.backend, f.pinned),
        /Managed capture inputs require their verified native preparation and current separate consent/);
    }
  }
  assert.equal(opened, 0);
});

test('native preparation refuses retained context from another project with the same relative paths', async t => {
  const f = prepareFixture(t);
  const result = await f.prepare();
  const receipt = read(f.root, result.capturePreparation);
  const host = read(f.root, receipt.context);
  const context = f.save(receipt.context.path, { ...host, projectRoot: path.join(f.root, 'foreign') });
  const capturePreparation = f.save(result.capturePreparation.path, { ...receipt, context });
  assert.throws(() => admitGnm(f.root, f.selected, f.forward({ ...result, capturePreparation }), 'capture', f.backend, f.pinned),
    /Capture preparation context differs from its protected inputs/);
});

test('native GNM authority cannot outlast capture preparation consent while queued', async t => {
  const f = prepareFixture(t);
  const base = Date.now();
  const moment = new Date(base + 300_000);
  moment.setUTCMilliseconds(123);
  const expiry = moment.toISOString().replace('.123Z', '.1234567Z');
  const after = expiry.replace('4567Z', '4568Z');
  const long = new Date(moment.getTime() + 5000).toISOString();
  const preparationGrant = f.save('inputs/short-preparation.json', { ...f.consent, expiresAt: expiry });
  const result = await f.prepare({ authorization: preparationGrant });
  const original = read(f.root, f.forward(result).selection);
  const source = read(f.root, original.authorization);
  function admit(sourceExpiry, termsExpiry) {
    const authorization = f.save('inputs/bounded-gnm.json', { ...source, expiresAt: sourceExpiry });
    const terms = f.save('inputs/bounded-terms.json', { ...f.termsValue, expiresAt: termsExpiry });
    return admitGnm(f.root, f.selected, f.config({ ...original, authorization, terms }), 'capture', f.backend, f.pinned);
  }
  assert.throws(() => admit(long, long), /native GNM authority deadline.*capture preparation expiry/);
  assert.throws(() => admit(after, long), /native GNM authority deadline.*capture preparation expiry/);
  assert.doesNotThrow(() => admit(long, expiry));
  const admitted = admit(expiry, long);
  const boundAuthorization = read(f.root, admitted.gnm.authorization);
  assert.equal(boundAuthorization.expiresAt, expiry);
  assert.ok(admitted.scope.has(preparationGrant.path));
  assert.doesNotThrow(admitted.revalidateRights);
  t.mock.method(Date, 'now', () => moment.getTime() + 1);
  assert.throws(admitted.revalidateRights, /source authorization expired/i);
  assert.throws(() => admit(long, long), /Current capture preparation consent/);
});

test('capture preparation rechecks the selected FFmpeg descriptor at both dispatch boundaries', async t => {
  for (const hook of ['beforeLaunch', 'afterLaunch']) await t.test(hook, async checkpoint => {
    let attemptedOpens = 0;
    const f = prepareFixture(checkpoint, { [hook](decoder) {
      const alias = f.file('private/unrelated-recording');
      fs.writeFileSync(alias, 'Synthetic file that must stay unopened.');
      fs.unlinkSync(decoder.path);
      fs.linkSync(alias, decoder.path);
      const open = fs.openSync;
      checkpoint.mock.method(fs, 'openSync', (file, ...args) => {
        if (file === decoder.path || file === alias) attemptedOpens++;
        return open(file, ...args);
      });
    } });
    await assert.rejects(f.prepare(), /single-link file/);
    assert.equal(attemptedOpens, 0);
    if (hook === 'afterLaunch') assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
    else assert.equal(f.calls.length, 0);
  });
});

test('capture preparation verifies the selected controls before opening its original at admission and launch', async t => {
  for (const boundary of ['ROI during decoder admission', 'original during decoder admission', 'request at launch', 'context at launch'])
    await t.test(boundary, async sub => {
      let changed = false, originalOpened = false;
      const mutate = file => {
        fs.appendFileSync(file, ' ');
        changed = true;
      };
      const f = prepareFixture(sub, { beforeLaunch(_decoder, dispatch) {
        if (boundary === 'request at launch') mutate(f.file(dispatch.request.path));
        if (boundary === 'context at launch') mutate(f.file(dispatch.context.path));
      } });
      const open = fs.openSync;
      sub.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = open(file, ...args);
        if (boundary.endsWith('decoder admission') && file === f.decoder.path && !changed)
          mutate(f.file(boundary.startsWith('ROI') ? f.captureSelection.path : f.original.path));
        if (changed && file === f.file(f.original.path)) originalOpened = true;
        return fd;
      });
      await assert.rejects(f.prepare(), boundary !== 'request at launch'
        ? /Performance input changed/ : /Prepared capture outputs changed during result commitment/);
      assert.ok(changed);
      assert.equal(originalOpened, false);
      assert.equal(f.calls.length, 0);
    });
});

test('capture output descriptors recheck the original, decoder and protected dispatch before consuming bytes', async t => {
  for (const input of ['original', 'decoder', 'request', 'context']) await t.test(input, async sub => {
    let accepting = false, changed = false, protectedFd, reads = 0;
    const f = prepareFixture(sub, { afterLaunch() { accepting = true; } });
    const { openSync, readSync, closeSync } = fs;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = openSync(file, ...args);
      if (accepting && !changed && typeof file === 'string' && path.basename(file) === 'capture.npy') {
        const call = f.calls[0], source = { original: f.file(f.original.path), decoder: f.decoder.path,
          request: f.file(call.requestRef.path), context: f.file(call.protectedContext.path) };
        fs.appendFileSync(source[input], ' ');
        protectedFd = fd;
        changed = true;
      }
      return fd;
    });
    sub.mock.method(fs, 'readSync', (fd, ...args) => {
      const bytes = readSync(fd, ...args);
      if (fd === protectedFd && bytes > 0) reads += bytes;
      return bytes;
    });
    sub.mock.method(fs, 'closeSync', fd => {
      if (fd === protectedFd) protectedFd = undefined;
      return closeSync(fd);
    });
    await assert.rejects(f.prepare(), /Performance input changed|Selected FFmpeg executable changed|Prepared capture outputs changed during result commitment/i);
    assert.ok(changed, 'the result reached the selected protected descriptor');
    assert.equal(reads, 0);
    assert.equal(fs.existsSync(f.file(f.calls[0].dispatch + '/verified-preparation.json')), false);
  });
});

test('managed capture receive verifies the original before opening native results', async t => {
  const f = prepareFixture(t), result = await f.prepare(), config = f.forward(result);
  const native = read(f.root, result.evidence);
  const paths = new Set([result.rgb, result.timeline, result.evidence, native.claimed, native.nativeTimeline].map(ref => f.file(ref.path)));
  const opened = [];
  monitorPathReads(t, file => { if (paths.has(file)) opened.push(file); });
  fs.appendFileSync(f.file(f.original.path), ' ');
  assert.throws(() => admitGnm(f.root, f.selected, config, 'capture', f.backend, f.pinned), /Performance input changed.*original/);
  assert.deepEqual(opened, []);
});

test('capture preparation accepts an exact external FFmpeg identity and rejects its hard-link alias before hashing', async t => {
  const f = prepareFixture(t);
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'hephaera-external-ffmpeg-'));
  const executable = path.join(external, path.basename(f.decoder.path));
  t.after(() => { fs.unlinkSync(executable); fs.rmdirSync(external); });
  fs.copyFileSync(f.decoder.path, executable);
  const result = await f.prepare({ ffmpeg: { ...f.decoder, path: executable } });
  assert.equal(result.stage, 'prepared-capture');
  fs.unlinkSync(executable);
  fs.linkSync(f.decoder.path, executable);
  let opened = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === executable) opened++;
    return open(file, ...args);
  });
  await assert.rejects(f.prepare({ ffmpeg: { ...f.decoder, path: executable } }), /single-link file/);
  assert.equal(opened, 0);
  assert.equal(f.calls.length, 1);
});

const captureCli = process.env.HEPHAERA_TEST_PREPARE_CAPTURE_BUBO;
const captureFfmpeg = process.env.HEPHAERA_TEST_PREPARE_CAPTURE_FFMPEG;
const captureRevision = process.env.HEPHAERA_TEST_PREPARE_CAPTURE_REVISION;
test('developer Bubo and FFmpeg produce an exact VFR capture handoff without launching GNM',
  { skip: !(captureCli && captureFfmpeg && captureRevision) }, async t => {
    const result = spawnSync(captureCli, ['capabilities', '--api-version', '2'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const capability = JSON.parse(result.stdout);
    assert.match(captureRevision, /^[a-f0-9]{40}$/);
    const pinned = { revision: captureRevision, apiVersion: 2, resourceCatalogSha256: capability.build.resourceCatalogSha256 };
    const f = prepareFixture(t, { ffmpeg: captureFfmpeg, info: { executable: captureCli, capability, pinned } });
    const decoded = await f.prepare();
    assert.deepEqual(read(f.root, decoded.timeline), f.expectTimeline);
    assert.equal(read(f.root, decoded.evidence).audioExtracted, false);
    const npy = fs.readFileSync(f.file(decoded.rgb.path));
    assert(npy.subarray(0, 8).equals(Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0])));
    assert.equal(npy.length - 10 - npy.readUInt16LE(8), 3 * 8 * 6 * 3);
    assert.deepEqual(identity(f.root, f.original.path), f.original);
    assert.deepEqual(admitGnm(f.root, f.selected, f.forward(decoded), 'capture', f.backend, pinned).preparation, decoded.capturePreparation);
  });

test('protected capture checks the exact original, prepared provenance and consent before reading media', t => {
  const f = fixture(t, 'capture');
  const ready = f.admit();
  assert.equal(ready.scope.get(ready.gnm.authorization.path).kind, 'consent');
  assert.deepEqual(ready.original, f.original);
  const alternate = {
    original: f.save('private/other-original.mp4', 'different original video bytes'),
    rgb: f.save('private/other-prepared.npy', 'different prepared RGB bytes'),
    timeline: f.save('private/other-timeline.json', { fixture: 'different prepared timeline' }),
  };
  const substitutions = Object.entries(alternate).map(([field, ref]) => [field,
    f.save(`private/prep-swapped-${field}.json`, { ...f.prep, [field]: ref }),
  ]);
  const expired = f.save('inputs/expired.json', { ...f.grant, expiresAt: '2000-01-01T00:00:00Z' });
  const protectedInputs = [f.original, f.prep.rgb, f.prep.timeline, ...Object.values(alternate)];
  assert.equal(new Set(protectedInputs.map(ref => ref.sha256)).size, protectedInputs.length);
  const protectedPaths = new Set(protectedInputs.map(ref => f.file(ref.path)));
  const descriptors = new Map();
  const opens = [], descriptorReads = [], directPathReads = [];
  const open = fs.openSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (protectedPaths.has(file)) opens.push(file);
    const fd = open(file, ...args);
    if (protectedPaths.has(file)) descriptors.set(fd, file);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    descriptors.delete(fd);
    return close(fd);
  });
  monitorDescriptorReads(t, fd => {
    if (descriptors.has(fd)) descriptorReads.push(descriptors.get(fd));
  }, file => {
    if (protectedPaths.has(file)) directPathReads.push(file);
  });

  for (const file of protectedPaths) fs.readFileSync(file, 'utf8');
  assert.deepEqual(new Set(directPathReads), protectedPaths, 'positive control for protected direct path reads');
  opens.length = descriptorReads.length = directPathReads.length = 0;
  for (const file of protectedPaths) {
    const fd = fs.openSync(file, 'r');
    try {
      assert.equal(fs.readSync(fd, Buffer.alloc(1)), 1);
    } finally {
      fs.closeSync(fd);
    }
  }
  assert.deepEqual(new Set(opens), protectedPaths, 'positive control for protected path opens');
  assert.deepEqual(new Set(descriptorReads), protectedPaths, 'positive control for protected descriptor reads');
  opens.length = descriptorReads.length = directPathReads.length = 0;

  for (const [label, changes, expected] of [
    ...substitutions.map(([field, preparation]) => [
      `mismatched ${field} preparation`, { capturePreparation: preparation }, /consented original, performer and decoding evidence/,
    ]),
    ['expired consent', { authorization: expired }, /GNM source authority/],
  ]) {
    for (const file of protectedPaths) assert.ok(fs.lstatSync(file).isFile(), `${label} needs a present capture file`);
    assert.throws(() => f.admit(changes), expected);
    assert.deepEqual(opens, [], `${label} must reject before opening capture files`);
    assert.deepEqual(descriptorReads, [], `${label} must reject before reading capture descriptors`);
    assert.deepEqual(directPathReads, [], `${label} must reject before direct reads of capture files`);
  }
});

test('capture checks current consent and terms after verifying the installation and before opening private inputs', async t => {
  for (const role of ['authorization', 'terms']) await t.test(role, phase => {
    const f = fixture(phase, 'capture');
    const expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
    const expiring = f.save('inputs/short-' + role + '.json', { ...(role === 'authorization' ? f.grant : f.termsValue), expiresAt });
    let now = expiry - 1, reachedTool = false;
    phase.mock.method(Date, 'now', () => now);
    const protectedFiles = new Set([f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence]
      .map(ref => f.file(ref.path)));
    const accesses = [];
    monitorPathReads(phase, file => {
      if (file === f.file(f.python.path)) {
        reachedTool = true;
        now = expiry + 1;
      }
      if (protectedFiles.has(file)) accesses.push(file);
    });
    for (const file of protectedFiles) fs.readFileSync(file);
    assert.deepEqual(new Set(accesses), protectedFiles, 'positive control for private input reads');
    accesses.length = 0;
    assert.throws(() => f.admit({ [role]: expiring }), new RegExp('source authorization expired.*short-' + role));
    assert.ok(reachedTool, 'the deadline is reached while verifying the installed executable');
    assert.deepEqual(accesses, [], 'source, preparation evidence and capture media must stay unopened after expiry');
  });
});

test('capture preparation stays unopened after either grant changes during the first read', async t => {
  for (const kind of ['authorization', 'terms']) for (const mutation of ['expiration', 'revocation']) await t.test(`${kind} ${mutation}`, sub => {
    const f = fixture(sub, 'capture');
    const expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
    const grant = { ...(kind === 'terms' ? f.termsValue : f.grant), expiresAt };
    const reference = f.save(`inputs/preparation-${kind}.json`, grant);
    const prepFile = f.file(f.capturePreparation.path);
    const sourceFile = f.file(f.source.path);
    const otherInputs = [f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence].map(ref => f.file(ref.path));
    const observed = monitorCaptureResultReads(sub, new Set([sourceFile, prepFile, ...otherInputs]), prepFile, () => true);
    let revoked = false;
    if (mutation === 'expiration') sub.mock.method(Date, 'now', () => observed.originalBytes > 0 ? expiry + 1 : expiry - 1);
    else {
      const readSync = fs.readSync;
      sub.mock.method(fs, 'readSync', (fd, ...args) => {
        const bytes = readSync(fd, ...args);
        if (observed.originalBytes > 0 && !revoked) {
          revoked = true;
          fs.writeFileSync(f.file(reference.path), JSON.stringify({ ...grant, authorized: false }));
        }
        return bytes;
      });
    }
    assert.throws(() => f.admit({ [kind]: reference }),
      new RegExp(`source authorization ${mutation === 'expiration' ? 'expired' : 'changed'}.*preparation-${kind}`, 'i'));
    assert.ok(observed.originalBytes > 0 && (mutation === 'expiration' || revoked), 'the first preparation read yielded physical bytes');
    assert.deepEqual([...observed.openedWhileCurrent], [sourceFile, prepFile]);
    assert.deepEqual(observed.reopenedAfterExpiry, [], 'the source, preparation and other capture inputs stay closed after authority loss');
    assert.deepEqual(observed.attemptsAfterExpiry, [], 'no read is attempted against a protected input after authority loss');
    assert.deepEqual(observed.readsAfterExpiry, [], 'no more protected bytes can reach a parser after authority loss');
  });
});

test('initial GNM capture checks both grants during its separate source and preparation JSON decode', async t => {
  for (const packet of ['source', 'preparation']) {
    const cases = [{ label: 'current grants' }];
    for (const role of ['authorization', 'terms']) for (const change of ['expiry', 'revocation'])
      for (const boundary of ['descriptor open', 'first byte', 'before EOF'])
        cases.push({ label: `${role} ${change} at ${boundary}`, role, change, boundary });
    for (const { label, role, change, boundary } of cases) await t.test(`${packet} ${label}`, sub => {
      const f = fixture(sub, 'capture');
      const source = f.file(f.source.path), preparation = f.file(f.capturePreparation.path);
      const target = packet === 'source' ? source : preparation;
      const size = fs.statSync(target).size;
      const protectedFiles = new Set([f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence]
        .map(ref => f.file(ref.path)));
      const expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
      const grant = { ...(role === 'terms' ? f.termsValue : f.grant), expiresAt };
      const ref = role && f.save(`inputs/decode-${role}.json`, grant);
      let invalidated = false;
      if (role) sub.mock.method(Date, 'now', () => invalidated && change === 'expiry' ? expiry : expiry - 1);
      function invalidate() {
        invalidated = true;
        if (change === 'revocation') fs.writeFileSync(f.file(ref.path), JSON.stringify({ ...grant, authorized: false }));
      }
      const observed = monitorCaptureResultReads(sub, protectedFiles, target, () => true, () => invalidated);
      const { openSync, readSync, closeSync } = fs;
      const passes = [];
      let opened;
      sub.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = openSync(file, ...args);
        if (file === target) {
          opened = { fd, reads: [], closed: false };
          passes.push(opened);
          if (passes.length === 2 && boundary === 'descriptor open') invalidate();
        }
        return fd;
      });
      sub.mock.method(fs, 'readSync', (fd, ...args) => {
        const pass = opened?.fd === fd ? opened : undefined;
        const interruptedDecode = pass && passes.length === 2 && boundary !== 'descriptor open' && role && !invalidated;
        if (interruptedDecode && boundary === 'first byte') args[2] = 1;
        const bytes = readSync(fd, ...args);
        if (pass) pass.reads.push(bytes);
        if (interruptedDecode && bytes > 0) invalidate();
        return bytes;
      });
      sub.mock.method(fs, 'closeSync', fd => {
        closeSync(fd);
        if (opened?.fd === fd) {
          opened.closed = true;
          opened = undefined;
        }
      });
      if (role) {
        const reason = change === 'expiry' ? 'expired' : 'changed';
        assert.throws(() => f.admit({ [role]: ref }), new RegExp(`source authorization ${reason}.*decode-${role}`));
        assert.ok(invalidated, 'the actual second descriptor reached the requested loss of authority');
        assert.deepEqual([...observed.openedWhileCurrent], packet === 'source' ? [source] : [source, preparation]);
        assert.deepEqual(observed.reopenedAfterExpiry, [], 'no capture input is opened following authority loss');
        assert.deepEqual(observed.attemptsAfterExpiry, [], 'no protected read or EOF probe is attempted following authority loss');
        assert.deepEqual(observed.readsAfterExpiry, [], 'no further protected bytes are read following authority loss');
      } else {
        const admitted = f.admit();
        assert.deepEqual(admitted.gnm.source, f.source);
        assert.deepEqual(admitted.preparation, f.capturePreparation);
        assert.deepEqual(observed.openedWhileCurrent, protectedFiles);
      }
      assert.equal(passes.length, 2, 'the verified hash is followed by a separate JSON decode descriptor');
      assert.deepEqual(passes[0].reads, [size, 0], 'the first descriptor hashes the complete file through EOF with current grants');
      const expectedDecodeReads = !role ? [size, 0] : { 'descriptor open': [], 'first byte': [1], 'before EOF': [size] }[boundary];
      assert.deepEqual(passes[1].reads, expectedDecodeReads, 'the JSON decode reads only while both grants are current');
      assert.ok(passes.every(pass => pass.closed), 'both physical descriptors are closed');
    });
  }
});

test('capture checks current consent and terms before protected launch hashing', { skip: dispatchSkip }, async t => {
  for (const role of ['authorization', 'terms']) await t.test(role, async phase => {
    const expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
    let now = expiry - 1, reachedLaunch = false;
    const f = fixture(phase, 'capture', { beforeLaunch() {
      reachedLaunch = true;
      now = expiry + 1;
    } });
    const expiring = f.save('inputs/launch-' + role + '.json', { ...(role === 'authorization' ? f.grant : f.termsValue), expiresAt });
    phase.mock.method(Date, 'now', () => now);
    const protectedFiles = new Set([f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence]
      .map(ref => f.file(ref.path)));
    const before = new Set(), after = [];
    monitorPathReads(phase, file => {
      if (!protectedFiles.has(file)) return;
      if (reachedLaunch) after.push(file);
      else before.add(file);
    });
    await assert.rejects(f.run({ [role]: expiring }), new RegExp('source authorization expired.*launch-' + role));
    assert.ok(reachedLaunch, 'the initially admitted input reaches the launch boundary');
    assert.deepEqual(before, protectedFiles, 'positive control for reads with current authority');
    assert.deepEqual(after, [], 'the launch boundary must not reopen a private input after expiry');
    assert.ok(!fs.existsSync(f.file(f.selected.output + '/gnm/attempts')));
  });
});

function monitorCaptureResultReads(t, protectedFiles, original, accepting, invalidated) {
  const observed = { originalBytes: 0, openedWhileCurrent: new Set(), readWhileCurrent: new Set(),
    reopenedAfterExpiry: [], readsAfterExpiry: [], attemptsAfterExpiry: [] };
  const afterBoundary = invalidated ?? (() => observed.originalBytes > 0);
  const descriptors = new Map();
  function attempt(file, method) {
    if (accepting() && protectedFiles.has(file) && afterBoundary()) observed.attemptsAfterExpiry.push({ file, method });
  }
  function successfulRead(file, bytes, method) {
    if (!accepting() || !protectedFiles.has(file) || bytes <= 0) return;
    if (afterBoundary()) observed.readsAfterExpiry.push({ file, method });
    else {
      observed.readWhileCurrent.add(file);
      if (file === original) observed.originalBytes += bytes;
    }
  }
  monitorPathReads(t, file => {
    if (!accepting() || !protectedFiles.has(file)) return;
    if (afterBoundary()) observed.reopenedAfterExpiry.push(file);
    else observed.openedWhileCurrent.add(file);
  });
  const { openSync, closeSync, readSync, readFileSync } = fs;
  observeMethod(t, fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (protectedFiles.has(file)) descriptors.set(fd, file);
    return fd;
  });
  observeMethod(t, fs, 'readSync', (fd, ...args) => {
    attempt(descriptors.get(fd), 'readSync');
    const bytes = readSync(fd, ...args);
    successfulRead(descriptors.get(fd), bytes, 'readSync');
    return bytes;
  });
  observeMethod(t, fs, 'readFileSync', (file, ...args) => {
    const descriptor = typeof file === 'number';
    const path = descriptor ? descriptors.get(file) : file;
    const method = descriptor ? 'readFileSync(fd)' : 'readFileSync(path)';
    attempt(path, method);
    const contents = readFileSync(file, ...args);
    successfulRead(path, Buffer.byteLength(contents), method);
    return contents;
  });
  observeMethod(t, fs, 'closeSync', fd => {
    closeSync(fd);
    descriptors.delete(fd);
  });
  return observed;
}

test('capture result monitoring detects optimized reads on descriptors opened before result acceptance', t => {
  const f = fixture(t, 'capture');
  const original = f.file(f.original.path), timeline = f.file(f.prep.timeline.path);
  let accepting = false;
  const observed = monitorCaptureResultReads(t, new Set([original, timeline]), original, () => accepting);
  const retained = fs.openSync(timeline, 'r'), video = fs.openSync(original, 'r');
  try {
    accepting = true;
    assert.equal(fs.readSync(video, Buffer.alloc(1), 0, 1, 0), 1);
    assert.equal(observed.originalBytes, 1, 'expiration follows a positive original video read');
    assert.equal(fs.readSync(retained, Buffer.alloc(1), 0, 1, 0), 1);
    const contents = fs.readFileSync(retained, 'utf8');
    assert.equal(JSON.parse(contents).fixture, 'prepared timeline');
    assert.equal(fs.readSync(retained, Buffer.alloc(1), 0, 1, fs.fstatSync(retained).size), 0);
    assert.deepEqual(observed.reopenedAfterExpiry, [], 'the positive descriptor controls reuse an earlier open');
    assert.deepEqual(observed.attemptsAfterExpiry, [
      { file: timeline, method: 'readSync' }, { file: timeline, method: 'readFileSync(fd)' }, { file: timeline, method: 'readSync' }
    ], 'an EOF read is still a protected access attempt even when it returns zero bytes');
    assert.ok(observed.readsAfterExpiry.some(read => read.file === timeline && read.method === 'readSync'));
    assert.ok(observed.readsAfterExpiry.some(read => read.file === timeline && read.method === 'readFileSync(fd)'));
    assert.equal(fs.readFileSync(timeline, 'utf8'), contents);
    assert.ok(observed.reopenedAfterExpiry.includes(timeline));
    assert.ok(observed.readsAfterExpiry.some(read => read.file === timeline && read.method === 'readFileSync(path)'));
  } finally {
    fs.closeSync(video);
    fs.closeSync(retained);
  }
});

test('capture stops opening protected inputs when consent or terms expire during native result admission',
  { skip: dispatchSkip }, async t => {
    for (const role of ['authorization', 'terms']) await t.test(role, async phase => {
      const expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
      let accepting = false;
      const f = fixture(phase, 'capture', { beforeResult() { accepting = true; } });
      const expiring = f.save('inputs/result-' + role + '.json', { ...(role === 'authorization' ? f.grant : f.termsValue), expiresAt });
      const original = f.file(f.original.path);
      const protectedFiles = new Set([f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence]
        .map(ref => f.file(ref.path)));
      const observed = monitorCaptureResultReads(phase, protectedFiles, original, () => accepting);
      phase.mock.method(Date, 'now', () => observed.originalBytes > 0 ? expiry + 1 : expiry - 1);
      await assert.rejects(f.run({ [role]: expiring }), new RegExp('source authorization expired.*result-' + role));
      assert.ok(accepting && observed.originalBytes > 0, 'the exact fixture video yielded real bytes during result verification');
      assert.ok(observed.openedWhileCurrent.has(original) && observed.openedWhileCurrent.has(f.file(f.capturePreparation.path)));
      assert.deepEqual(observed.reopenedAfterExpiry, [], 'no protected capture input may open or read by path after expiry');
      assert.deepEqual(observed.readsAfterExpiry, [], 'no protected descriptor or direct path may yield input bytes after expiry');
      assert.deepEqual(observed.attemptsAfterExpiry, [], 'read attempts are also forbidden once producer authority expires');
      const { dispatch } = f.calls[0];
      for (const receipt of ['capture-result.json', 'gnm-provenance.json'])
        assert.equal(fs.existsSync(f.file(dispatch + '/' + receipt)), false);
    });
  });

test('GNM host refuses stale shared terms, alternate model closure, and mismatched returned ancestry', t => {
  const f = fixture(t, 'poses');
  const admitted = f.admit();
  const movedTerms = f.save('inputs/other-terms.json', { ...f.termsValue, sharedState: MEDIA_STATE + '-new' });
  assert.throws(() => f.admit({ terms: movedTerms }), /must bind the exact local installation/);
  const escaped = f.save('inputs/other-installation.json', { ...f.installValue,
    files: [...f.installValue.files, { path: f.installValue.toolRoot + '/../rogue.py', sha256: 'a'.repeat(64) }] });
  assert.throws(() => f.admit({ installation: escaped }), /Traversal/);
  const valid = f.result(admitted);
  assert.equal(checkGnmResult(f.root, f.selected, 'poses', valid, admitted, f.backend).qualified, false);
  const bad = f.result(admitted, { original: f.original });
  assert.throws(() => checkGnmResult(f.root, f.selected, 'poses', bad, admitted, f.backend), /does not bind the selected source/);
});

test('GNM capture provenance requires the original protected review identity', t => {
  const f = fixture(t, 'capture');
  const { data, proof, proofPath } = retainOlderDispatch(f, 'capture');
  const admit = artBrief(f, 'capture', data.track);
  assert.doesNotThrow(admit);
  const substituted = f.save('private/substituted-preparation.json', { ...f.prep, decoder: 'Another preparation of the same fixture' });
  f.save(proofPath, { ...proof, capturePreparation: substituted });
  assert.throws(admit, /original protected review reference/);
  f.save(proofPath, { ...proof, capturePreparation: f.prep.evidence });
  assert.throws(admit, /original protected selection/);
});

test('historical GNM reuse requires current producer authorization and terms before opening private inputs', async t => {
  for (const operation of ['poses', 'capture']) for (const role of ['authorization', 'terms'])
    for (const mutation of ['expiry', 'revocation']) await t.test(`${operation} ${role} ${mutation}`, sub => {
      const f = fixture(sub, operation), expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
      const grant = { ...(role === 'terms' ? f.termsValue : f.grant), expiresAt };
      const binding = f.save('inputs/producer-' + role + '.json', grant);
      const { data } = retainOlderDispatch(f, operation, { [role]: binding });
      const { observations } = read(f.root, data.evidence);
      const admit = artBrief(f, operation, data.track);
      const readable = [f.source, f.capturePreparation, data.track, data.evidence, observations].filter(Boolean);
      const privateCapture = operation === 'capture' ? [f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence] : [];
      const protectedFiles = new Set([...readable, ...privateCapture].map(ref => f.file(ref.path)));
      let invalidated = false;
      const observed = monitorCaptureResultReads(sub, protectedFiles, f.file(f.source.path), () => true, () => invalidated);
      const current = admit();
      assert.deepEqual(observed.openedWhileCurrent, new Set(readable.map(ref => f.file(ref.path))),
        'current producer rights permit only the receiving subset of exact historical inputs');
      const dispatched = [...current.references.values()];
      for (const historical of [f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence].filter(Boolean))
        assert.ok(!dispatched.some(ref => ref.path === historical.path), 'the receiving dispatch never registers ' + historical.path);
      const derived = [data.track, data.evidence, observations].map(expected => {
        const registered = dispatched.find(ref => ref.path === expected.path);
        assert.equal(registered?.sha256, expected.sha256, 'receiving dispatch registers the exact protected bytes of ' + expected.path);
        assert.equal(typeof registered.assertReadAuthority, 'function', 'derived rehash retains producer authority for ' + expected.path);
        assert.doesNotThrow(registered.assertReadAuthority);
        return registered;
      });
      invalidated = true;
      if (mutation === 'expiry') sub.mock.method(Date, 'now', () => expiry);
      else fs.writeFileSync(f.file(binding.path), JSON.stringify({ ...grant, authorized: false }));
      assert.throws(current.revalidateRights, /source authorization (expired|changed)/);
      for (const registered of derived) assert.throws(registered.assertReadAuthority, /source authorization (expired|changed)/);
      assert.throws(admit, /Current GNM (source authority|terms)|Performance input changed/);
      assert.deepEqual(observed.reopenedAfterExpiry, [], 'an invalid producer grant prevents reopening any protected input');
      assert.deepEqual(observed.attemptsAfterExpiry, [], 'an invalid producer grant prevents attempted descriptor and direct reads');
      assert.deepEqual(observed.readsAfterExpiry, [], 'an invalid producer grant prevents receiving protected bytes');
    });
});

test('historical GNM reuse stops after a positive source read when original authority or terms change', async t => {
  for (const operation of ['poses', 'capture']) for (const role of ['authorization', 'terms']) for (const mutation of ['expiry', 'revocation'])
    await t.test(`${operation} ${role} ${mutation}`, sub => {
      const f = fixture(sub, operation), expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
      const grant = { ...(role === 'terms' ? f.termsValue : f.grant), expiresAt };
      const binding = f.save('inputs/changing-producer-' + role + '.json', grant);
      const { data } = retainOlderDispatch(f, operation, { [role]: binding });
      const { observations } = read(f.root, data.evidence);
      const admit = artBrief(f, operation, data.track);
      const source = f.file(f.source.path);
      const privateCapture = operation === 'capture' ? [f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence] : [];
      const protectedFiles = new Set([f.source, f.capturePreparation, data.track, data.evidence, observations, ...privateCapture]
        .filter(Boolean).map(ref => f.file(ref.path)));
      const seen = monitorCaptureResultReads(sub, protectedFiles, source, () => true);
      let revoked = false;
      if (mutation === 'expiry') sub.mock.method(Date, 'now', () => seen.originalBytes ? expiry : expiry - 1);
      else {
        const readSync = fs.readSync;
        sub.mock.method(fs, 'readSync', (fd, ...args) => {
          const count = readSync(fd, ...args);
          if (seen.originalBytes && !revoked) {
            revoked = true;
            fs.writeFileSync(f.file(binding.path), JSON.stringify({ ...grant, authorized: false }));
          }
          return count;
        });
      }
      const changed = mutation === 'expiry' ? 'expired' : 'changed';
      assert.throws(admit, new RegExp('source authorization ' + changed + '.*changing-producer-' + role));
      assert.ok(seen.originalBytes > 0 && (mutation === 'expiry' || revoked), 'the historical source yielded positive bytes before invalidation');
      assert.deepEqual([...seen.openedWhileCurrent], [source]);
      assert.deepEqual(seen.reopenedAfterExpiry, []);
      assert.deepEqual(seen.attemptsAfterExpiry, []);
      assert.deepEqual(seen.readsAfterExpiry, []);
    });
});

test('historical GNM capture checks producer authority again on the open preparation descriptor', async t => {
  for (const role of ['authorization', 'terms']) for (const mutation of ['expiry', 'revocation'])
    await t.test(`${role} ${mutation}`, sub => {
      const f = fixture(sub, 'capture'), expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
      const grant = { ...(role === 'terms' ? f.termsValue : f.grant), expiresAt };
      const binding = f.save(`inputs/descriptor-producer-${role}.json`, grant);
      const { data } = retainOlderDispatch(f, 'capture', { [role]: binding });
      const { observations } = read(f.root, data.evidence);
      const admit = artBrief(f, 'capture', data.track), preparation = f.file(f.capturePreparation.path);
      const protectedFiles = new Set([f.source, f.capturePreparation, f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence,
        data.track, data.evidence, observations].map(ref => f.file(ref.path)));
      let invalidated = false;
      const observed = monitorCaptureResultReads(sub, protectedFiles, preparation, () => true, () => invalidated);
      if (mutation === 'expiry') sub.mock.method(Date, 'now', () => invalidated ? expiry : expiry - 1);
      const open = fs.openSync;
      sub.mock.method(fs, 'openSync', (file, ...args) => {
        const descriptor = open(file, ...args);
        if (file === preparation && !invalidated) {
          invalidated = true;
          if (mutation === 'revocation') fs.writeFileSync(f.file(binding.path), JSON.stringify({ ...grant, authorized: false }));
        }
        return descriptor;
      });
      const changed = mutation === 'expiry' ? 'expired' : 'changed';
      assert.throws(admit, new RegExp(`source authorization ${changed}.*descriptor-producer-${role}`));
      assert.ok(invalidated, 'the first physical preparation descriptor reached the mutation boundary');
      assert.deepEqual([...observed.openedWhileCurrent], [f.file(f.source.path), preparation]);
      assert.equal(observed.originalBytes, 0);
      assert.deepEqual(observed.reopenedAfterExpiry, [], 'no private file reopens after invalidation at the descriptor boundary');
      assert.deepEqual(observed.attemptsAfterExpiry, [], 'no protected read is attempted after invalidation at the descriptor boundary');
      assert.deepEqual(observed.readsAfterExpiry, [], 'the opened descriptor and other protected files yield zero bytes');
    });
});

test('receiving dispatch stops protected GNM reads at launch and result acceptance', async t => {
  const { execute } = require('../commands/lib/bubo-host-adapter.cjs');
  const processes = require('node:child_process');
  const build = { cliSha256: 'e'.repeat(64), resourceCatalogSha256: 'd'.repeat(64) };
  const buildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
  const childScript = `
const assert = require('node:assert/strict'), fs = require('node:fs'), crypto = require('node:crypto');
const [operation, ...args] = process.argv.slice(2);
assert.equal(operation, 'init');
const flags = Object.fromEntries(Array.from({length: args.length / 2}, (_, index) => args.slice(index * 2, index * 2 + 2)));
const requestBytes = fs.readFileSync(flags['--request']), contextBytes = fs.readFileSync(flags['--host-context']);
const request = JSON.parse(requestBytes), context = JSON.parse(contextBytes);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const mode = JSON.parse(fs.readFileSync(request.recipe.path)).mode;
const manifest = request.output + '/manifest.json';
fs.mkdirSync(request.output, { recursive: true });
const bytes = JSON.stringify({ schemaVersion: 'bubo-performance-manifest/v1', task: context.task, directory: request.output,
  mode, hostPolicySha256: 'a'.repeat(64), runtimeBuildSha256: ${JSON.stringify(buildSha256)}, recipe: request.recipe });
fs.writeFileSync(manifest, bytes, { flag: 'wx' });
fs.writeFileSync('receiving-child.json', JSON.stringify({ pid: process.pid, requestId: request.requestId }), { flag: 'wx' });
process.stdout.write(JSON.stringify({ schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow: 'model-to-performance',
  operation, requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(contextBytes), status: 'succeeded',
  data: { stage: 'initialized', mode, manifest: { path: manifest, sha256: hash(bytes) } } }));
`;
  for (const record of ['legacy', 'current']) for (const [target, operation, timing, role, change, phase = 'launch'] of [
    ['track', 'poses', 'open', 'authorization', 'expiry'],
    ['track', 'capture', 'read', 'terms', 'revocation'],
    ['receipt', 'capture', 'open', 'authorization', 'revocation'],
    ['receipt', 'poses', 'read', 'terms', 'expiry'],
    ['observations', 'poses', 'open', 'terms', 'revocation'],
    ['observations', 'capture', 'read', 'authorization', 'expiry'],
    ['receipt', 'capture', 'read', 'terms', 'revocation', 'result'],
    ['observations', 'poses', 'open', 'authorization', 'expiry', 'result']
  ]) await t.test(`${record} ${operation} ${target} ${role} ${change} at ${phase} ${timing}`, async sub => {
    const f = fixture(sub, operation), expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
    const grant = { ...(role === 'terms' ? f.termsValue : f.grant), expiresAt };
    const authority = f.save(`inputs/receiving-${role}.json`, grant);
    const originalGrant = fs.readFileSync(f.file(authority.path));
    const { data, output, proof, proofPath } = retainOlderDispatch(f, operation, { [role]: authority });
    const { observations, workerTrack } = read(f.root, data.evidence);
    assert.ok(fs.statSync(f.file(workerTrack.path)).isFile());
    assert.notEqual(workerTrack.sha256, data.track.sha256, 'raw worker output represents a distinct retained artifact');
    if (record === 'current') {
      const result = f.save(proof.result.path, { ...output, workerTrack });
      assert.notEqual(result.sha256, proof.result.sha256, 'current provenance binds the changed host outcome bytes');
      f.save(proofPath, { ...proof, result, workerTrack });
    }
    const refs = { track: data.track, receipt: data.evidence, observations };
    const targetFile = f.file(refs[target].path);
    const privateCapture = operation === 'capture' ? [f.original, f.prep.rgb, f.prep.timeline, f.prep.evidence] : [];
    const historical = [f.source, f.capturePreparation, ...privateCapture, workerTrack].filter(Boolean);
    const protectedFiles = new Set([...Object.values(refs), ...historical].map(item => f.file(item.path)));
    const current = artBrief(f, operation, data.track)();
    f.save('model-to-performance', childScript);
    let activePhase, invalidated = false, inject = true;
    const isBoundary = () => inject && activePhase === phase;
    const observed = monitorCaptureResultReads(sub, protectedFiles, targetFile, () => isBoundary() || invalidated, () => invalidated);
    if (change === 'expiry') observeMethod(sub, Date, 'now', () => invalidated ? expiry : expiry - 1);
    const invalidate = () => {
      invalidated = true;
      if (change === 'revocation') fs.writeFileSync(f.file(authority.path), JSON.stringify({ ...grant, authorized: false }));
    };
    if (timing === 'open') {
      const open = fs.openSync;
      observeMethod(sub, fs, 'openSync', (file, ...args) => {
        const descriptor = open(file, ...args);
        if (isBoundary() && file === targetFile && !invalidated) invalidate();
        return descriptor;
      });
    } else {
      const readSync = fs.readSync;
      observeMethod(sub, fs, 'readSync', (fd, ...args) => {
        const count = readSync(fd, ...args);
        if (isBoundary() && observed.originalBytes > 0 && !invalidated) invalidate();
        return count;
      });
    }
    const native = createAdapter({ metadata: { verified: () => ({
      executable: process.execPath, pinned: { apiVersion: 2, revision: version, resourceCatalogSha256: build.resourceCatalogSha256 },
      capability: { apiVersions: [2], build, performance: {
        schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['init'], backends: []
      } }
    }) }, async execute(workflow, operation, flags, prepared, info, emit, hooks) {
      for (const reference of Object.values(refs)) {
        const registered = prepared.scope.get(reference.path);
        assert.equal(registered?.sha256, reference.sha256);
        assert.equal(typeof registered.assertReadAuthority, 'function');
      }
      for (const reference of historical)
        assert.equal(prepared.scope.has(reference.path), false, 'receiving scope excludes ' + reference.path);
      const result = await execute(workflow, operation, flags, prepared, info, emit, {
        ...hooks,
        beforeLaunch(ownership) {
          const context = read(f.root, ownership.contextFile);
          for (const reference of Object.values(refs))
            assert.deepEqual(context.references.find(item => item.path === reference.path), {
              ...reference, kind: reference.path === data.track.path ? 'input' : 'review'
            });
          for (const reference of historical)
            assert.ok(!context.references.some(item => item.path === reference.path), 'persisted receiving context excludes ' + reference.path);
          activePhase = 'launch';
          try { hooks.beforeLaunch(ownership); } finally { activePhase = undefined; }
        }
      });
      activePhase = 'result';
      return result;
    } });
    const spawned = [], spawn = processes.spawn, childEvidence = f.file('receiving-child.json');
    sub.mock.method(processes, 'spawn', (...args) => {
      const entry = { args };
      spawned.push(entry);
      const child = spawn(...args);
      entry.pid = child.pid;
      return child;
    });
    const receive = () => native.run('init', { root: f.root, task, asset: 'actor', version: 'receive',
      actor: 'actor', brief: current.briefRef.path });
    try {
      const verb = change === 'expiry' ? 'expired' : 'changed';
      await assert.rejects(receive(), new RegExp(`source authorization ${verb}.*receiving-${role}`));
      assert.ok(invalidated && observed.openedWhileCurrent.has(targetFile), 'the real transport opened the exact derived file');
      if (timing === 'open') assert.equal(observed.originalBytes, 0);
      else assert.ok(observed.originalBytes > 0, 'the derived file yielded physical bytes while both grants were current');
      assert.deepEqual(observed.reopenedAfterExpiry, []);
      assert.deepEqual(observed.attemptsAfterExpiry, []);
      assert.deepEqual(observed.readsAfterExpiry, []);
      assert.equal(spawned.length, phase === 'result' ? 1 : 0);
      assert.equal(fs.existsSync(childEvidence), phase === 'result');
      const receivingHost = performanceLocations(task, 'actor', 'receive').host;
      assert.equal(fs.existsSync(f.file(receivingHost + '/init-result.json')), false, 'failure never publishes a receiving result');
    } finally {
      inject = false;
      if (change === 'revocation' && invalidated) fs.writeFileSync(f.file(authority.path), originalGrant);
      invalidated = false;
    }
    if (target === 'track') {
      assert.equal((await receive()).stage, 'initialized');
      assert.equal(spawned.length, 1, 'unchanged valid authority permits exactly one actual receiver launch');
      const { args: [exe, args, options], pid } = spawned[0];
      assert.equal(exe, process.execPath);
      assert.equal(options.cwd, f.root);
      assert.deepEqual(args.slice(0, 2), ['model-to-performance', 'init']);
      const request = JSON.parse(fs.readFileSync(path.resolve(f.root, args[args.indexOf('--request') + 1]), 'utf8'));
      assert.deepEqual(JSON.parse(fs.readFileSync(childEvidence, 'utf8')), { pid, requestId: request.requestId });
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
    }
  });
});

function receivingAdapter(f, receiver) {
  const receivingVersion = 'receive';
  const selected = performanceLocations(receiver, 'actor', receivingVersion);
  const policy = '# Independent receiving fixture\n\nExercise receiving-task policy and reuse of an authorized capture without invoking its producer.\n';
  assert.notEqual(Buffer.byteLength(policy), fs.statSync(f.file(f.prep.timeline.path)).size,
    'the bare task policy has a distinct size from the private capture timeline');
  f.save(selected.taskRoot + '/TASK.md', policy);
  const build = { cliSha256: 'e'.repeat(64), resourceCatalogSha256: 'd'.repeat(64) };
  const runtimeBuildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
  const calls = [];
  const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
    pinned: { apiVersion: 2, revision: version, resourceCatalogSha256: build.resourceCatalogSha256 },
    capability: { apiVersions: [2], build, performance: {
      schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['init'], backends: []
    } }
  }) }, async execute(workflow, operation, flags, prepared, _info, _emit, hooks) {
    const request = read(f.root, flags.get('request'));
    assert.equal(prepared.context.task, receiver);
    const call = { request, references: prepared.context.references, launched: false };
    calls.push(call);
    const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
    hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
    call.launched = true;
    const mode = read(f.root, request.recipe).mode;
    const manifest = f.save(request.output + '/manifest.json', {
      schemaVersion: 'bubo-performance-manifest/v1', task: receiver, directory: request.output,
      mode, hostPolicySha256: 'a'.repeat(64), runtimeBuildSha256, recipe: request.recipe
    });
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation,
      requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
      status: 'succeeded', data: { stage: 'initialized', mode, manifest } };
  } });
  return { calls, resultFile: f.file(selected.host + '/init-result.json'), run(documents) {
    return adapter.run('init', { ...documents, brief: documents.brief.path, actor: 'actor', version: receivingVersion });
  } };
}

function privateCaptureFiles(f, data) {
  const { observations, workerTrack } = read(f.root, data.evidence);
  const files = [data.track, data.evidence, observations, workerTrack, f.source, f.capturePreparation, f.original,
    f.prep.rgb, f.prep.timeline, f.prep.evidence, ...f.installValue.files].map(ref => f.file(ref.path));
  return { files, observations, workerTrack };
}

function assertProtectedFixtureUntouched(observed) {
  assert.deepEqual(observed.reopenedAfterExpiry, [], 'no protected path opens');
  assert.deepEqual(observed.attemptsAfterExpiry, [], 'no protected descriptor or direct path read attempts');
  assert.deepEqual(observed.readsAfterExpiry, [], 'no protected bytes read');
}

function verifyPrivateReadMonitor(files, observed) {
  for (const file of files) {
    const fd = fs.openSync(file, 'r');
    try { assert.equal(fs.readSync(fd, Buffer.alloc(1), 0, 1, 0), 1); } finally { fs.closeSync(fd); }
    assert.ok(fs.readFileSync(file).length > 0);
  }
  assert.deepEqual(new Set(observed.reopenedAfterExpiry), new Set(files), 'the monitor detects every physical protected open');
  for (const method of ['readSync', 'readFileSync(path)']) {
    const successful = observed.readsAfterExpiry.filter(event => event.method === method);
    assert.deepEqual(new Set(successful.map(event => event.file)), new Set(files), `the monitor detects actual ${method} reads`);
  }
  observed.reopenedAfterExpiry.length = observed.attemptsAfterExpiry.length = observed.readsAfterExpiry.length = 0;
}

test('a different receiving task cannot open GNM inputs without both original producer grants', async t => {
  const receiver = 'capture-receiver';
  const expiry = Date.parse('2044-01-01T00:00:00Z');
  const contexts = ['verified original', 'native-only custody'];
  for (const context of contexts) for (const role of ['authorization', 'terms']) for (const change of ['missing', 'expired', 'changed'])
    await t.test(`${context} / ${role} ${change}`, async sub => {
      const f = fixture(sub, 'capture');
      const grant = { ...(role === 'authorization' ? f.grant : f.termsValue), expiresAt: new Date(expiry).toISOString() };
      const binding = f.save('inputs/restricted-producer-' + role + '.json', grant);
      const { data, contextValue, outcome, proofPath } = retainOlderDispatch(f, 'capture', { [role]: binding });
      assert.equal(contextValue.task, task);
      assert.notEqual(receiver, task);
      let track = data.track;
      if (context === 'native-only custody') {
        const captured = read(f.root, data.track);
        track = f.save('inputs/independent-receiving-capture.json', { ...captured,
          channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .4 }] }] });
        assert.notEqual(track.sha256, data.track.sha256);
        assert.equal(fs.statSync(f.file(track.path)).size, fs.statSync(f.file(data.track.path)).size);
        fs.unlinkSync(f.file(outcome.path));
        fs.unlinkSync(f.file(proofPath));
      }
      const documents = artBriefDocuments(f, 'capture', track, undefined, undefined, { receiver });
      const [source] = read(f.root, read(f.root, documents.brief).recipe).sources;
      assert.equal(read(f.root, source.authorization).task, receiver);
      const native = receivingAdapter(f, receiver);
      const { files, observations, workerTrack } = privateCaptureFiles(f, data);
      let denying = true;
      observeMethod(sub, Date, 'now', () => denying && change === 'expired' ? expiry : expiry - 1);
      const observed = monitorCaptureResultReads(sub, new Set(files), f.file(f.source.path), () => true, () => denying);
      verifyPrivateReadMonitor(files, observed);
      if (change === 'missing') fs.unlinkSync(f.file(binding.path));
      if (change === 'changed') fs.writeFileSync(f.file(binding.path), JSON.stringify({ ...grant, authorized: false }));

      const diagnostic = {
        missing: /ENOENT|Missing.*performance input/,
        expired: /Current GNM (source authority|terms)/,
        changed: context === 'native-only custody' ? /JSON identity changed/ : /Performance input changed/
      }[change];
      await assert.rejects(native.run(documents), diagnostic);
      assertProtectedFixtureUntouched(observed);
      assert.deepEqual(native.calls, [], 'the receiving adapter never dispatches after a producer grant fails');
      assert.deepEqual(f.calls, [], 'the producer worker is never called');
      assert.equal(fs.existsSync(native.resultFile), false);

      if (change !== 'expired') fs.writeFileSync(f.file(binding.path), JSON.stringify(grant));
      denying = false;
      assert.equal((await native.run(documents)).stage, 'initialized');
      assert.deepEqual(native.calls.map(call => call.launched), [true]);
      assert.deepEqual(native.calls[0].references.find(ref => ref.path === track.path), { ...track, kind: 'input' });
      assert.ok(fs.existsSync(native.resultFile));
      const requiredReads = context === 'native-only custody' ? [data.evidence, observations]
        : [data.track, data.evidence, observations, f.source, f.capturePreparation];
      for (const ref of requiredReads)
        assert.ok(observed.readWhileCurrent.has(f.file(ref.path)), `current grants permit actual bytes from ${ref.path}`);
      const privateBodies = [workerTrack, f.original, f.prep.rgb, f.prep.timeline, ...f.installValue.files];
      if (context === 'native-only custody') privateBodies.push(data.track, f.source, f.capturePreparation);
      for (const ref of privateBodies)
        assert.ok(!observed.openedWhileCurrent.has(f.file(ref.path)), `historical receive does not reopen ${ref.path}`);
      assert.deepEqual(f.calls, [], 'historical receive reuses the existing capture');
    });
});

test('captured GNM track copies cannot supply direction or a different track-use grant', async t => {
  const f = fixture(t, 'capture'), receiver = 'metadata-receiver';
  const { data, output, proof, outcome, proofPath } = retainOlderDispatch(f, 'capture');
  const { files, workerTrack } = privateCaptureFiles(f, data);
  const currentOutcome = f.save(outcome.path, { ...output, workerTrack });
  f.save(proofPath, { ...proof, result: currentOutcome, workerTrack });
  const originals = [data.track, workerTrack];
  const copies = originals.map((ref, index) => {
    const copy = f.save('inputs/copied-producer-track-' + index + '.json', fs.readFileSync(f.file(ref.path), 'utf8'));
    assert.equal(copy.sha256, ref.sha256);
    return copy;
  });
  const captured = read(f.root, data.track);
  const independent = f.save('inputs/receiver-authored-capture.json', { ...captured,
    channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .4 }] }] });
  assert.ok(originals.every(ref => ref.sha256 !== independent.sha256 && fs.existsSync(f.file(ref.path))));
  const direction = f.save('inputs/receiver-direction.json', { clock, cues: [] });
  const native = receivingAdapter(f, receiver);
  const monitored = [...files, ...copies.map(ref => f.file(ref.path))];
  const observed = monitorCaptureResultReads(t, new Set(monitored), f.file(data.track.path), () => true, () => true);
  verifyPrivateReadMonitor(monitored, observed);
  for (const copy of copies) for (const role of ['direction', 'authorization']) {
    const bad = artBriefDocuments(f, 'capture', independent, undefined, undefined, { receiver, direction, [role]: copy });
    await assert.rejects(native.run(bad),
      /original GNM track with its committed native provenance|private native track cannot serve|Private GNM producer data cannot supply performance metadata/);
    assertProtectedFixtureUntouched(observed);
    assert.deepEqual(native.calls, []);
    assert.equal(fs.existsSync(native.resultFile), false);
  }
  const clean = artBriefDocuments(f, 'capture', independent, undefined, undefined, { receiver, direction });
  const { recipe } = read(f.root, clean.brief);
  const [source] = read(f.root, recipe).sources;
  assert.equal((await native.run(clean)).stage, 'initialized');
  assert.deepEqual(native.calls.map(call => call.launched), [true]);
  for (const ref of [independent, direction, source.authorization])
    assert.deepEqual(native.calls[0].references.find(item => item.path === ref.path), {
      ...ref, kind: ref === source.authorization ? 'consent' : 'input'
    });
  assertProtectedFixtureUntouched(observed);
  assert.deepEqual(f.calls, [], 'none of the receiving requests launches a producer worker');
});

test('damaged GNM host outcomes cannot clear held equal-size capture custody', async t => {
  const f = fixture(t, 'capture'), receiver = 'custody-receiver';
  const { data, output, proof, outcome, proofPath } = retainOlderDispatch(f, 'capture');
  const { files, workerTrack } = privateCaptureFiles(f, data);
  const complete = { ...output, workerTrack };
  const verifiedOutcome = f.save(outcome.path, complete);
  const verified = { ...proof, result: verifiedOutcome, workerTrack };
  f.save(proofPath, verified);
  const captured = read(f.root, data.track);
  const independent = f.save('inputs/independent-equal-size-capture.json', { ...captured,
    channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .4 }] }] });
  assert.notEqual(independent.sha256, data.track.sha256);
  assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(data.track.path)).size);
  const copy = f.save('inputs/renamed-original-capture.json', fs.readFileSync(f.file(data.track.path), 'utf8'));
  assert.equal(copy.sha256, data.track.sha256);
  const monitored = [...files, f.file(copy.path)];
  const observed = monitorCaptureResultReads(t, new Set(monitored), f.file(data.track.path), () => true, () => true);
  verifyPrivateReadMonitor(monitored, observed);
  const native = receivingAdapter(f, receiver);
  const damaged = { ...complete, track: { ...data.track, sha256: '1'.repeat(64) },
    workerTrack: { ...workerTrack, sha256: '2'.repeat(64) } };
  const substituted = f.save(outcome.path, damaged);
  const badLink = { ...verified, track: damaged.track, workerTrack: damaged.workerTrack, result: substituted,
    request: { ...verified.request, sha256: '3'.repeat(64) } };
  fs.unlinkSync(f.file(proofPath));
  for (const proofValue of [undefined, badLink]) {
    if (proofValue) f.save(proofPath, proofValue);
    for (const candidate of [copy, independent]) {
      const documents = artBriefDocuments(f, 'capture', candidate, undefined, undefined, { receiver });
      await assert.rejects(native.run(documents), /original GNM track with its committed native provenance/);
      assertProtectedFixtureUntouched(observed);
      assert.deepEqual(native.calls, []);
      assert.equal(fs.existsSync(native.resultFile), false);
    }
  }
  f.save(outcome.path, complete);
  f.save(proofPath, verified);
  const clean = artBriefDocuments(f, 'capture', independent, undefined, undefined, { receiver });
  assert.equal((await native.run(clean)).stage, 'initialized');
  assert.deepEqual(native.calls.map(call => call.launched), [true]);
  assertProtectedFixtureUntouched(observed);
});

test('GNM metadata custody rejects held producer files and renamed copies before private reads', t => {
  const f = fixture(t, 'capture');
  const { data, output, proof, outcome, proofPath } = retainOlderDispatch(f, 'capture');
  const { files, observations, workerTrack } = privateCaptureFiles(f, data);
  const currentOutcome = f.save(outcome.path, { ...output, workerTrack });
  f.save(proofPath, { ...proof, result: currentOutcome, workerTrack });
  const model = f.installValue.models.headBasis;
  const protectedRefs = [data.track, data.evidence, observations, workerTrack, f.source, f.capturePreparation, f.original,
    f.prep.rgb, f.prep.timeline, model];
  const copies = protectedRefs.map((ref, index) => {
    const copy = f.save('inputs/metadata-copy-' + index + '.json', fs.readFileSync(f.file(ref.path), 'utf8'));
    assert.equal(copy.sha256, ref.sha256);
    return copy;
  });
  const linked = 'inputs/held-original-alias.json';
  fs.linkSync(f.file(f.original.path), f.file(linked));
  const independent = f.save('inputs/other-metadata.json', 'x'.repeat(fs.statSync(f.file(f.original.path)).size));
  const monitored = [...files, ...copies.map(ref => f.file(ref.path)), f.file(linked)];
  const observed = monitorCaptureResultReads(t, new Set(monitored), f.file(data.track.path), () => true, () => true);
  verifyPrivateReadMonitor(monitored, observed);
  for (const ref of [...protectedRefs, ...copies, linked]) {
    assert.throws(() => rejectPrivateProducerMetadata(f.root, ref), /Private GNM producer data cannot supply performance metadata/);
  }
  for (const copy of copies) {
    assert.throws(() => rejectPrivateProducerMetadata(f.root, copy.path), /Private GNM producer data cannot supply performance metadata/);
  }
  assert.doesNotThrow(() => rejectPrivateProducerMetadata(f.root, independent));
  assertProtectedFixtureUntouched(observed);
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} checks the required worker identity in the result callback`, t => {
  const f = fixture(t, operation, { omitWorkerIdentity: true });
  const admitted = f.admit(), result = f.result(admitted);
  const reason = /differs from its retained native observations/;
  assert.throws(() => checkGnmResult(f.root, f.selected, operation, result, admitted, f.backend), reason);
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} retains no adapter result without the worker identity`, { skip: dispatchSkip }, async t => {
  const f = fixture(t, operation, { omitWorkerIdentity: true });
  await assert.rejects(f.run(), /differs from its retained native observations/);
  const { dispatch } = f.calls[0];
  for (const name of [operation + '-result.json', 'gnm-provenance.json'])
    assert.equal(fs.existsSync(f.file(dispatch + '/' + name)), false);
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} independently verifies original ancestry and registered source revision`, t => {
  const f = fixture(t, operation);
  const { admitted, data, contextValue, context, outcome, output, proof, proofPath } = retainOlderDispatch(f, operation);
  const nativeReceipt = read(f.root, data.evidence);
  const stripped = f.save(data.evidence.path, { ...nativeReceipt, workerTrack: undefined });
  assert.throws(() => checkGnmResult(f.root, f.selected, operation, { ...data, evidence: stripped }, admitted, f.backend),
    /differs from its retained native observations/);
  f.save(data.evidence.path, nativeReceipt);
  // Earlier complete records did not repeat the worker digest in host state.
  // The physical worker is still present for path-only custody checks.
  const admit = artBrief(f, operation, data.track);
  assert.doesNotThrow(admit);
  const observations = read(f.root, nativeReceipt.observations);
  fs.unlinkSync(f.file(nativeReceipt.observations.path));
  assert.throws(admit, /ENOENT/);
  f.save(nativeReceipt.observations.path, observations);
  const changedContext = f.save(context.path, { ...contextValue, references: contextValue.references.map(ref =>
    ref.path === admitted.gnm.authorization.path ? { ...ref, kind: 'input' } : ref) });
  f.save(proofPath, { ...proof, context: changedContext });
  assert.throws(admit, /original protected (rights|consent) reference/);
  f.save(context.path, contextValue);

  const unrelatedOriginal = f.save('private/unrelated-original.mp4', 'Different owned source bytes.');
  for (const correction of [{ original: unrelatedOriginal }, { sourceRevision: 'e'.repeat(40) }]) {
    const evidence = f.save(data.evidence.path, { ...nativeReceipt, ...correction });
    const changedOutcome = f.save(outcome.path, { ...output, evidence });
    f.save(proofPath, { ...proof, result: changedOutcome, evidence });
    assert.throws(admit, /does not bind the selected source, model and protected request/);
  }
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} rejects adapter dispatch outside Windows`, {
  skip: process.platform === 'win32' ? 'This fixture exercises the non-Windows platform rejection.' : false
}, async t => {
  const f = fixture(t, operation);
  await assert.rejects(f.run(), /Windows x64/);
  assert.equal(f.calls.length, 0);
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} uses the shared native context and retains fixture provenance`, { skip: dispatchSkip }, async t => {
  const f = fixture(t, operation);
  const data = await f.run();
  assert.equal(data.qualified, false);
  const { request, context, dispatch } = f.calls[0];
  assert.equal(request.operation, operation);
  assert.equal(request.manifest, undefined);
  assert.deepEqual(request.gnm.source, f.source);
  assert.equal(context.policy.pipeline, 'LOCAL');
  assert.equal(context.roots.mediaState, MEDIA_STATE);
  assert.deepEqual(context.permissions, { provisioning: false, promotion: false });
  assert.deepEqual(context.tools, [{ path: f.file(f.python.path), sha256: f.python.sha256, kind: 'python' }]);
  const retained = read(f.root, dispatch + '/gnm-provenance.json');
  assert.deepEqual(retained.track, data.track);
  assert.deepEqual(retained.evidence, data.evidence);
  assert.equal(Boolean(retained.capturePreparation), operation === 'capture');
  const nativeWorker = read(f.root, data.evidence).workerTrack;
  assert.notEqual(nativeWorker.sha256, data.track.sha256);
  assert.deepEqual(retained.workerTrack, nativeWorker);
  assert.deepEqual(read(f.root, retained.result).workerTrack, nativeWorker);
  assert.equal(data.workerTrack, undefined);
  const admit = artBrief(f, operation, data.track);
  const references = admit().references;
  assert.deepEqual(references.get(dispatch + '/gnm-provenance.json').sha256,
    identity(f.root, dispatch + '/gnm-provenance.json').sha256);
  fs.unlinkSync(f.file(dispatch + '/gnm-provenance.json'));
  assert.throws(admit, /requires its committed native provenance/);
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} revalidates source and provider deadlines through the host callback`, async t => {
  for (const role of ['authorization', 'terms']) await t.test(role, phase => {
    const f = fixture(phase, operation), expiresAt = '2044-01-01T00:00:00Z';
    const expiring = f.save('inputs/callback-' + role + '.json', {
      ...(role === 'authorization' ? f.grant : f.termsValue), expiresAt
    });
    const admitted = f.admit({ [role]: expiring });
    assert.doesNotThrow(admitted.revalidateRights);
    phase.mock.method(Date, 'now', () => Date.parse(expiresAt) + 1);
    assert.throws(admitted.revalidateRights, new RegExp('source authorization expired.*callback-' + role));
    assert.equal(f.calls.length, 0);
  });
});

for (const operation of ['poses', 'capture']) test(`GNM ${operation} enforces authority during adapter result commitment`, {
  skip: dispatchSkip
}, async t => {
  for (const role of ['source', 'terms']) await t.test(role, async phase => {
    const f = fixture(phase, operation), expiresAt = '2044-01-01T00:00:00Z';
    const branch = role === 'source' ? 'authorization' : 'terms';
    const expiring = f.save('inputs/expiring-' + branch + '.json', {
      ...(role === 'source' ? f.grant : f.termsValue), expiresAt
    });
    const expected = new RegExp('source authorization expired.*expiring-' + branch);
    const name = role === 'source' ? operation + '-result.json' : 'gnm-provenance.json';
    const open = fs.openSync, sync = fs.fsyncSync;
    let pending, clockMock, expired = false;
    phase.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (typeof file === 'string' && flags === 'wx+' && path.basename(file).startsWith(name + '.')
          && file.endsWith('.pending')) pending = fd;
      return fd;
    });
    phase.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      if (fd === pending && !expired) {
        expired = true;
        clockMock = phase.mock.method(Date, 'now', () => Date.parse(expiresAt) + 1);
      }
    });
    await assert.rejects(f.run({ [branch]: expiring }), expected);
    assert.ok(expired);
    clockMock.mock.restore();
    const { dispatch } = f.calls[0];
    assert.equal(fs.existsSync(f.file(dispatch + '/' + operation + '-result.json')), role === 'terms');
    assert.ok(!fs.existsSync(f.file(dispatch + '/gnm-provenance.json')));
    const trackPath = f.selected.output + '/gnm/attempts/' + 'a'.repeat(32) + '/track.json';
    const originalTrack = identity(f.root, trackPath);
    assert.throws(artBrief(f, operation, originalTrack), /requires its committed native provenance/);
    const copy = f.save('inputs/copied-gnm-track.json', fs.readFileSync(f.file(trackPath), 'utf8'));
    assert.equal(copy.sha256, originalTrack.sha256);
    const rejectCopy = /original GNM track with its committed native provenance|Private GNM producer data cannot supply performance metadata/;
    function rejectBeforeRead(ref) {
      const file = f.file(ref.path), accessed = [];
      const restore = monitorPathReads(phase, candidate => { if (candidate === file) accessed.push(candidate); });
      try {
        assert.throws(artBrief(f, operation, ref), rejectCopy);
        assert.deepEqual(accessed, []);
      } finally { restore(); }
    }
    rejectBeforeRead(copy);
    if (role === 'terms') {
      const nativeReceipt = read(f.root, path.posix.dirname(trackPath) + '/receipt.json');
      const worker = nativeReceipt.workerTrack;
      const workerCopy = f.save('inputs/copied-gnm-worker.json', fs.readFileSync(f.file(worker.path), 'utf8'));
      assert.equal(workerCopy.sha256, worker.sha256);
      assert.notEqual(workerCopy.sha256, originalTrack.sha256);
      assert.deepEqual(read(f.root, dispatch + '/' + operation + '-result.json').workerTrack, worker);
      removeAttemptFiles(f, path.posix.dirname(trackPath));
      rejectBeforeRead(copy);
      rejectBeforeRead(workerCopy);
    }
  });
});

test('a canonical GNM capture track stays unopened with a missing or mismatched receiving grant', t => {
  const f = fixture(t, 'capture'), expiresAt = '2044-01-01T00:00:00Z', expiry = Date.parse(expiresAt);
  const producer = f.save('inputs/native-capture-consent.json', { ...f.grant, expiresAt });
  const { data } = retainOlderDispatch(f, 'capture', { authorization: producer });
  const admit = artBrief(f, 'capture', data.track);
  const base = read(f.root, 'inputs/performance-brief.json'), recipe = read(f.root, base.recipe);
  const capture = recipe.sources[0].authorization;
  const speech = f.save('inputs/mismatched-native-capture-grant.json', {
    ...read(f.root, capture), scope: 'speech-animation'
  });
  const trackFile = f.file(data.track.path), physical = fs.statSync(trackFile, { bigint: true });
  const opened = [], directReads = [], decoded = [];
  monitorPathReads(t, file => { if (file === trackFile) opened.push(file); });
  monitorDescriptorReads(t, fd => {
    const state = fs.fstatSync(fd, { bigint: true });
    if (state.dev === physical.dev && state.ino === physical.ino) decoded.push(fd);
  }, file => { if (file === trackFile) directReads.push(file); });
  let expired = false;
  t.mock.method(Date, 'now', () => expired ? expiry : expiry - 1);
  assert.equal(admit().references.get(data.track.path).sha256, data.track.sha256);
  assert.ok(opened.length > 0 && decoded.length > 0);
  assert.equal(identity(f.root, data.track).sha256, data.track.sha256);
  assert.ok(fs.readFileSync(trackFile, 'utf8').length > 0 && directReads.length > 0);
  function configured(authorization) {
    const selected = f.save('inputs/alternate-native-capture-recipe.json', { ...recipe, sources: [{ track: data.track, authorization }] });
    const brief = f.save('inputs/alternate-native-capture-brief.json', { ...base, recipe: selected });
    return () => admitBrief(f.root, brief, { task, asset: 'actor' }, 'init');
  }
  function rejectUnread(authorization, diagnostic) {
    opened.length = directReads.length = decoded.length = 0;
    assert.throws(configured(authorization), diagnostic);
    assert.deepEqual(opened, [], 'rejected grant must stay unopened');
    assert.deepEqual(directReads, [], 'rejected grant must yield no direct path reads');
    assert.deepEqual(decoded, [], 'rejected grant must yield no descriptor reads');
  }
  rejectUnread(undefined, /differs from its retained verified dispatch/);
  rejectUnread(speech, /native GNM track requires its original producer authority and a matching track-use grant/);
  rejectUnread(data.track, /A private native track cannot serve as a track-use grant/);
  assert.equal(configured(capture)().references.get(data.track.path).sha256, data.track.sha256);
  assert.ok(opened.length > 0 && decoded.length > 0, 'the producer proof remains current after all receiving grant failures');
  expired = true;
  rejectUnread(capture, /Current GNM source authority/);
});

test('native track receipts without verified host provenance cannot enter an authored brief', t => {
  const f = fixture(t, 'poses');
  const result = f.result(f.admit());
  assert.throws(artBrief(f, 'poses', result.track), /requires its committed native provenance/);
});

test('worker-only output from an interrupted native pose cannot enter an authored brief', t => {
  const f = fixture(t, 'poses');
  const folder = f.selected.output + '/gnm/attempts/' + 'a'.repeat(32);
  const contents = { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock, channels: [] };
  const worker = f.save(folder + '/worker-track.json', contents);
  const copy = f.save('inputs/copied-worker-track.json', contents);
  assert.equal(copy.sha256, worker.sha256);
  const direct = artBrief(f, 'poses', worker);
  const workerFile = f.file(worker.path), accesses = [];
  const restore = monitorPathReads(t, file => {
    if (file === workerFile) accesses.push(file);
  });
  fs.readFileSync(workerFile, 'utf8');
  assert.ok(accesses.length > 0, 'positive control for direct UTF-8 worker reads');
  accesses.length = 0;
  assert.throws(direct, /Private GNM worker output requires its canonical track/);
  assert.deepEqual(accesses, [], 'the raw worker track must be rejected before opening or reading');
  assert.throws(artBrief(f, 'poses', copy), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(accesses, [], 'an unowned equal-size worker makes ownership uncertain without reading the private body');
  restore();
  fs.unlinkSync(f.file(worker.path));
  f.claim(folder, f.admit());
  f.save(folder + '/worker-evidence.json', { workerTrackSha256: worker.sha256 });
  assert.throws(artBrief(f, 'poses', copy), /Private GNM producer data cannot supply performance metadata/);
});

test('worker observations identify a raw copy after cleanup leaves an incomplete native receipt', t => {
  const f = fixture(t, 'poses'), result = f.result(f.admit());
  const receipt = read(f.root, result.evidence);
  const rawWorker = fs.readFileSync(f.file(receipt.workerTrack.path), 'utf8');
  const rawCopy = f.save('inputs/pre-cleanup-copy.json', rawWorker);
  const independent = f.save('inputs/unrelated-track.json', rawWorker.replace('"value": 0.7', '"value": 0.2'));
  assert.equal(rawCopy.sha256, receipt.workerTrack.sha256);
  assert.notEqual(rawCopy.sha256, result.track.sha256);
  assert.notEqual(independent.sha256, rawCopy.sha256);
  assert.notEqual(independent.sha256, result.track.sha256);
  assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(rawCopy.path)).size);
  const protectedFiles = [result.track, receipt.workerTrack, rawCopy, independent].map(ref => f.file(ref.path));
  const observed = monitorCaptureResultReads(t, new Set(protectedFiles), undefined, () => true, () => true);
  verifyPrivateReadMonitor(protectedFiles, observed);
  f.save(result.evidence.path, { ...receipt, workerTrack: undefined });
  fs.unlinkSync(f.file(receipt.workerTrack.path));
  fs.unlinkSync(f.file(result.track.path));
  assert.throws(() => rejectPrivateProducerMetadata(f.root, rawCopy), /Private GNM producer data cannot supply performance metadata/,
    'the typed copy matches the worker observation after cleanup');
  assert.doesNotThrow(() => rejectPrivateProducerMetadata(f.root, independent),
    'the equal-sized typed independent track has a different identity than both archived native tracks');
  assertProtectedFixtureUntouched(observed);
  assert.throws(artBrief(f, 'poses', rawCopy), /Private GNM producer data cannot supply performance metadata/);
  assert.throws(artBrief(f, 'poses', independent), /Private GNM producer data cannot supply performance metadata/,
    'the brief still has path-only inputs and the removed track has no public declaration');
});

test('native-only GNM custody stops at expired terms and checks authority on the actual private descriptor', async t => {
  for (const kind of ['receipt', 'pending', 'observations']) await t.test(kind, sub => {
    const f = fixture(sub, 'poses'), expiry = Date.parse('2044-01-01T00:00:00Z');
    const terms = f.save('inputs/custody-terms.json', { ...f.termsValue, expiresAt: new Date(expiry).toISOString() });
    const data = f.result(f.admit({ terms })), job = read(f.root, data.evidence);
    const folder = path.posix.dirname(data.track.path), pendingName = folder + '/receipt.pending.json';
    let target = data.evidence;
    if (kind === 'pending') {
      target = f.save(pendingName, { ...job, runtimeBuildSha256: 'c'.repeat(64),
        qualification: 'needs-native-and-runtime-qualification',
        workerRequest: { path: folder + '/worker-request.json', sha256: 'b'.repeat(64) } });
      fs.unlinkSync(f.file(data.evidence.path));
    } else if (kind === 'observations') {
      f.save(data.evidence.path, { ...job, workerTrack: undefined });
      target = job.observations;
    }
    const raw = f.save('inputs/hidden-native-copy.json', fs.readFileSync(f.file(job.workerTrack.path), 'utf8'));
    assert.equal(raw.sha256, job.workerTrack.sha256);
    const independent = f.save('inputs/independent-poses.json', { ...read(f.root, data.track), channels: [] });
    fs.unlinkSync(f.file(data.track.path));
    fs.unlinkSync(f.file(job.workerTrack.path));
    if (kind !== 'observations') fs.unlinkSync(f.file(job.observations.path));
    const admitIndependent = () => rejectPrivateProducerMetadata(f.root, independent);
    const protectedFiles = new Set([target, data.evidence, job.observations, data.track, job.workerTrack, raw].map(ref => f.file(ref.path)));
    let invalidated = false;
    observeMethod(sub, Date, 'now', () => invalidated ? expiry : expiry - 1);
    const targetFile = f.file(target.path);
    const evidenceReads = monitorCaptureResultReads(sub, protectedFiles, targetFile, () => true, () => invalidated);
    assert.doesNotThrow(admitIndependent);
    assert.ok(evidenceReads.originalBytes > 0, 'the admitted producer reservation reaches an actual private custody body');
    assert.throws(artBrief(f, 'poses', independent, undefined, raw), /Private GNM producer data cannot supply performance metadata/);
    assert.ok(!evidenceReads.openedWhileCurrent.has(f.file(raw.path)), 'the copied worker bytes are rejected without opening them');
    invalidated = true;
    assert.throws(admitIndependent, /Current GNM terms/);
    assert.deepEqual(evidenceReads.reopenedAfterExpiry, []);
    assert.deepEqual(evidenceReads.attemptsAfterExpiry, []);
    assert.deepEqual(evidenceReads.readsAfterExpiry, []);
    invalidated = false;
    const open = fs.openSync;
    observeMethod(sub, fs, 'openSync', (file, ...args) => {
      const descriptor = open(file, ...args);
      if (file === targetFile) invalidated = true;
      return descriptor;
    });
    const previous = evidenceReads.originalBytes;
    assert.throws(admitIndependent, /source authorization expired.*custody-terms/);
    assert.ok(invalidated && evidenceReads.originalBytes === previous, 'the open descriptor yields zero additional private bytes');
    assert.deepEqual(evidenceReads.reopenedAfterExpiry, []);
    assert.deepEqual(evidenceReads.attemptsAfterExpiry, []);
    assert.deepEqual(evidenceReads.readsAfterExpiry, []);
  });
});

test('exact GNM ownership rules out unrelated equal-size private tracks without opening their bodies', t => {
  const f = fixture(t, 'poses');
  const producer = locations('unrelated-gnm-task');
  const attempt = producer.output + '/gnm/attempts/' + 'e'.repeat(32);
  const source = { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock,
    channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .2 }] }] };
  const track = f.save(attempt + '/track.json', source);
  const worker = f.save(attempt + '/worker-track.json', { ...source,
    channels: [{ ...source.channels[0], keys: [{ tick: '50', value: .3 }] }] });
  const independent = f.save('inputs/independent-equal-size.json', { ...source,
    channels: [{ ...source.channels[0], keys: [{ tick: '50', value: .7 }] }] });
  const copies = [track, worker].map((ref, index) => f.save('inputs/copied-other-track-' + index + '.json',
    fs.readFileSync(f.file(ref.path), 'utf8')));
  const selected = f.result(f.admit());
  const native = read(f.root, selected.evidence);
  removeAttemptFiles(f, path.posix.dirname(selected.track.path));
  const { terms, authorization } = read(f.root, f.claim(attempt, f.admit(), producer.task));
  const receipt = { ...native, terms, authorization, track, workerTrack: worker };
  f.save(attempt + '/receipt.json', receipt);
  const paths = new Set([f.file(track.path), f.file(worker.path)]);
  assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(track.path)).size);
  assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(worker.path)).size);
  assert.equal(new Set([independent, ...copies].map(ref => ref.sha256)).size, 3);
  const accesses = [];
  monitorPathReads(t, file => { if (paths.has(file)) accesses.push(file); });
  for (const file of paths) assert.ok(fs.readFileSync(file, 'utf8').length > 0);
  assert.deepEqual(new Set(accesses), paths, 'the monitor detects actual private track reads');
  accesses.length = 0;
  const admitIndependent = () => artBrief(f, 'poses', independent)();
  assert.doesNotThrow(admitIndependent, 'retained digests distinguish the independent track from equal-size native outputs');
  for (const copy of copies) assert.throws(artBrief(f, 'poses', copy), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(accesses, []);

  fs.unlinkSync(f.file(attempt + '/receipt.json'));
  const pending = { ...receipt, runtimeBuildSha256: 'c'.repeat(64), qualification: 'needs-native-and-runtime-qualification',
    observations: { path: attempt + '/worker-evidence.json', sha256: 'd'.repeat(64) },
    workerRequest: { path: attempt + '/worker-request.json', sha256: 'b'.repeat(64) } };
  f.save(attempt + '/receipt.pending.json', pending);
  assert.doesNotThrow(admitIndependent, 'a complete same-attempt pending receipt identifies both private bodies');
  for (const copy of copies) assert.throws(artBrief(f, 'poses', copy), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(accesses, []);

  f.save(attempt + '/receipt.pending.json', { ...pending, workerRequest: { ...pending.workerRequest, path: 'inputs/foreign-request.json' } });
  assert.throws(admitIndependent, /Private GNM producer data cannot supply performance metadata/);
  for (const copy of copies) assert.throws(artBrief(f, 'poses', copy), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(accesses, [], 'an unproven equal-size attempt forces rejection without opening native bodies');
  fs.unlinkSync(f.file(attempt + '/track.json'));
  f.save(attempt + '/worker-evidence.json', { workerTrackSha256: worker.sha256 });
  assert.throws(admitIndependent, /Private GNM producer data cannot supply performance metadata/,
    'the observation cannot clear the missing canonical track named by damaged pending custody');
  fs.unlinkSync(f.file(attempt + '/receipt.pending.json'));
  assert.doesNotThrow(admitIndependent, 'a retained observation identifies the only remaining private worker body');
  assert.throws(artBrief(f, 'poses', copies[1]), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(accesses, []);
});

test('an interrupted GNM result recovers exact copy custody from its dispatch without authorizing native-track reuse', async t => {
  for (const operation of ['poses', 'capture']) await t.test(operation, phase => {
    const f = fixture(phase, operation);
    const { data, output, proof, proofPath, outcome, context } = retainOlderDispatch(f, operation);
    const { workerTrack } = read(f.root, data.evidence);
    const canonical = fs.readFileSync(f.file(data.track.path), 'utf8');
    const copied = f.save('inputs/copied-canonical.json', canonical);
    const raw = f.save('inputs/copied-worker.json', fs.readFileSync(f.file(workerTrack.path), 'utf8'));
    const independent = f.save('inputs/unrelated-track.json', canonical.replace('0.7', '0.2'));
    assert.notEqual(independent.sha256, data.track.sha256);
    assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(data.track.path)).size);
    const relocated = f.save('inputs/foreign-context.json', fs.readFileSync(f.file(context.path), 'utf8'));
    assert.equal(relocated.sha256, context.sha256);
    const dispatch = gnmDispatchBinding(proof.request, context, proof.capturePreparation);
    const bound = { ...output, workerTrack, dispatch };
    fs.unlinkSync(f.file(proofPath));
    f.save(outcome.path, bound);
    assert.doesNotThrow(() => f.admit(), 'a fresh eligible inference remains available');

    const privateFiles = new Set([data.track, data.evidence, workerTrack, copied, raw, f.source,
      ...f.installValue.files].map(ref => f.file(ref.path)));
    const reads = monitorCaptureResultReads(phase, privateFiles, f.file(workerTrack.path), () => true, () => true);
    const independentBrief = () => artBrief(f, operation, independent)();
    const rejectCopy = /Private GNM producer data cannot supply performance metadata/;
    assert.doesNotThrow(independentBrief, 'an exact outcome and dispatched references prove the held track is unrelated');
    assert.throws(artBrief(f, operation, data.track), /requires its committed native provenance/);
    for (const copy of [copied, raw]) assert.throws(artBrief(f, operation, copy), rejectCopy);
    assertProtectedFixtureUntouched(reads);

    removeAttemptFiles(f, path.posix.dirname(data.track.path));
    assert.doesNotThrow(independentBrief);
    for (const copy of [copied, raw]) assert.throws(artBrief(f, operation, copy), rejectCopy);
    for (const changed of [{ ...dispatch, context: relocated }, { ...dispatch, request: { ...proof.request, sha256: '9'.repeat(64) } }]) {
      f.save(outcome.path, { ...bound, dispatch: changed });
      assert.throws(independentBrief, /original GNM track with its committed native provenance/);
    }
    f.save(outcome.path, bound);
    f.save(proofPath, { ...proof, pinned: 'invalid' });
    assert.throws(independentBrief, /differs from its retained verified dispatch/);
    fs.unlinkSync(f.file(proofPath));
    assert.doesNotThrow(independentBrief);
    assertProtectedFixtureUntouched(reads);
  });
});

test('the GNM adapter publishes a bound outcome before its provenance link', {
  skip: dispatchSkip
}, async t => {
  const f = fixture(t, 'capture');
  const link = fs.linkSync;
  observeMethod(t, fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'gnm-provenance.json') throw new Error('Interrupted after publishing the verified GNM outcome.');
    return link(from, to);
  });
  await assert.rejects(f.run(), /Interrupted after publishing the verified GNM outcome/);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  const result = read(f.root, call.dispatch + '/capture-result.json');
  assert.equal(result.qualified, false);
  assert.ok(result.dispatch.controls.some(control => control.reference.path === 'inputs/selection.json'));
  assert.deepEqual(result.dispatch, gnmDispatchBinding(identity(f.root, call.dispatch + '/request.json'),
    identity(f.root, call.dispatch + '/context.json'), f.capturePreparation, result.dispatch.controls));
  assert.equal(fs.existsSync(f.file(call.dispatch + '/gnm-provenance.json')), false);
  assert.doesNotThrow(() => f.admit());
  assert.throws(artBrief(f, 'capture', result.track), /requires its committed native provenance/);
});

test('repeat GNM dispatch admits unchanged controls against a large inventory with deliberate size conflicts', t => {
  const f = fixture(t, 'poses');
  const installationPath = 'inputs/bounded-large-installation.json', termsPath = 'inputs/bounded-large-terms.json';
  function padJson(value, size) {
    const bytes = JSON.stringify(value);
    assert.ok(size >= Buffer.byteLength(bytes));
    return bytes + ' '.repeat(size - Buffer.byteLength(bytes));
  }
  const styleBytes = fs.statSync(f.file('STYLE.md')).size;
  const source = f.save('inputs/same-size-source.json', padJson(read(f.root, f.source), styleBytes));
  const authorization = f.save('inputs/same-size-source-rights.json', { ...f.grant, source });
  const makeSelection = (files, size) => {
    const installation = f.save(installationPath, { ...f.installValue, files });
    const grant = { ...f.termsValue, installation };
    const terms = f.save(termsPath, size === undefined ? grant : padJson(grant, size));
    return { installation, terms, source, authorization };
  };
  const firstOptions = f.config(makeSelection(f.installValue.files));
  const controlPaths = [firstOptions.selection, 'STYLE.md', f.selected.taskRoot + '/TASK.md'];
  const lengths = controlPaths.map(name => fs.statSync(f.file(name)).size);
  const matchingSizes = lengths.map((size, index) => f.save(f.installValue.toolRoot + '/dependency-matching-' + index + '.py', 'x'.repeat(size)));
  const dependencies = Array.from({ length: 512 }, (_, index) =>
    f.save(f.installValue.toolRoot + '/validation/dependency-' + index + '.py', 'Synthetic dependency ' + index + '\n'));
  const settings = makeSelection([...f.installValue.files, ...matchingSizes, ...dependencies], lengths[0]);
  const { admitted, data, output, proof, proofPath, outcome, context } = retainOlderDispatch(f, 'poses', settings);
  assert.deepEqual(controlPaths.map(name => fs.statSync(f.file(name)).size), lengths, 'all three control sizes match real tool files');
  assert.equal(fs.statSync(f.file(settings.terms.path)).size, lengths[0], 'the retained terms match the selection length');
  assert.equal(fs.statSync(f.file(source.path)).size, lengths[1], 'the retained source matches the style length');
  assert.notEqual(settings.terms.sha256, identity(f.root, firstOptions.selection).sha256);
  assert.notEqual(source.sha256, identity(f.root, 'STYLE.md').sha256);
  assert.ok(admitted.scope.size > controlPaths.length);
  assert.ok(controlPaths.every(name => admitted.controls.some(control => control.reference.path === name)));
  const native = read(f.root, data.evidence);
  fs.unlinkSync(f.file(proofPath));
  fs.unlinkSync(f.file(outcome.path));
  const readSelection = controls => admitGnm(f.root, f.selected, firstOptions, 'poses', f.backend, undefined, controls);
  assert.deepEqual(readSelection(admitted.controls).gnm, admitted.gnm, 'the current dispatch can finish before its result binds the controls');

  const dispatch = gnmDispatchBinding(proof.request, context, undefined, admitted.controls);
  const completed = f.save(outcome.path, { ...output, workerTrack: native.workerTrack, dispatch });
  f.save(proofPath, { ...proof, result: completed, workerTrack: native.workerTrack });
  const controlReads = [];
  const toolReads = [];
  monitorPathReads(t, file => {
    if (controlPaths.some(name => f.file(name) === file)) controlReads.push(file);
    if (matchingSizes.some(ref => f.file(ref.path) === file)) toolReads.push(file);
  });
  assert.deepEqual(readSelection().gnm, admitted.gnm, 'an ordinary second full admission needs no internal prior-control argument');
  assert.deepEqual(new Set(controlReads), new Set(controlPaths.map(f.file)));
  assert.deepEqual(toolReads, [], 'matching tool files are never opened to compare their sizes or identities');

  const renamedTool = 'x'.repeat(lengths[0]);
  assert.equal(createHash('sha256').update(renamedTool).digest('hex'), matchingSizes[0].sha256);
  fs.writeFileSync(f.file(firstOptions.selection), renamedTool);
  controlReads.length = 0;
  assert.throws(() => readSelection(), /Private GNM producer data cannot supply performance metadata/);
  assert.deepEqual(controlReads, [], 'replacing an approved control with the same-size tool bytes never opens the replacement');
  fs.unlinkSync(f.file(firstOptions.selection));
  fs.linkSync(f.file(matchingSizes[0].path), f.file(firstOptions.selection));
  assert.throws(() => readSelection(), /single-link file/);
  assert.deepEqual(controlReads, [], 'a physical tool alias at the approved path also stays unopened');
  assert.deepEqual(toolReads, []);
});

test('separately authorized GNM Prediction shares only its declared Head dependencies', t => {
  const f = fixture(t, 'poses');
  const { data } = retainOlderDispatch(f, 'poses');
  const { workerTrack } = read(f.root, data.evidence);
  const captureTask = 'gnm-shared-prediction', selected = locations(captureTask), operation = 'capture';
  const backend = { ...f.backend, id: 'gnm-prediction', operation };
  const { toolRoot, python, models } = f.installValue;
  const { headBasis, mapper } = models;
  const glr = toolRoot + '/glr', gmr = toolRoot + '/gmr';
  const captureModels = [glr, gmr].flatMap(folder => ['metadata.json', 'weights.tflite']
    .map(name => identity(f.root, folder + '/' + name)));
  const copiedModel = f.save(toolRoot + '/prediction/shared-basis.npz', fs.readFileSync(f.file(headBasis.path), 'utf8'));
  assert.equal(copiedModel.sha256, headBasis.sha256);
  const prediction = { ...f.installValue, backend: backend.id, glrPreset: 'edge_xxs', modelId: 'fixture-prediction',
    models: { headBasis: copiedModel, mapper, glr, gmr }, files: [...f.installValue.files, ...captureModels, copiedModel] };
  f.save(selected.taskRoot + '/TASK.md', '# Separately authorized synthetic Prediction capture task');
  const localSelection = f.save(selected.taskRoot + '/local.json', read(f.root, f.selected.taskRoot + '/local.json'));
  const source = f.save('inputs/shared-capture-source.json', { ...read(f.root, f.source), pose: undefined,
    capture: { original: f.original, rgb: f.prep.rgb, timeline: f.prep.timeline, performer: f.prep.performer, accelerator: 'cpu',
      preset: 'edge_xxs', minimumLandmarks: 450, captureEyes: true, maximumGapMs: 80 } });
  const authorization = f.save('inputs/shared-capture-rights.json', { ...f.grant, task: captureTask, scope: 'gnm-capture',
    source, original: f.original, performer: f.prep.performer });
  const capturePreparation = f.save('inputs/shared-capture-preparation.json', { ...f.prep, task: captureTask, source });
  function select(installationDocument, name) {
    const installation = f.save('inputs/shared-' + name + '-installation.json', installationDocument);
    const terms = f.save('inputs/shared-' + name + '-terms.json', { ...f.termsValue, task: captureTask, backend: backend.id,
      modelId: prediction.modelId, installation });
    const selection = f.save('inputs/shared-' + name + '-selection.json', { schemaVersion: 'hephaera-performance-gnm-selection/v1',
      backend: backend.id, installation, terms, source, authorization, localSelection, capturePreparation,
      budgets: { timeoutSeconds: 30, maxLogBytes: 32768, maxPrivateBytes: 268435456 } });
    return { installation, terms, selection: selection.path };
  }
  const eligible = select(prediction, 'prediction');
  const rawCopy = f.save(toolRoot + '/prediction/private-worker-copy.npz', fs.readFileSync(f.file(workerTrack.path), 'utf8'));
  assert.equal(rawCopy.sha256, workerTrack.sha256);
  const ineligible = select({ ...prediction, files: [...prediction.files, rawCopy] }, 'private-worker');
  const files = [workerTrack, rawCopy, python, copiedModel].map(ref => f.file(ref.path));
  let deny = true;
  const observed = monitorCaptureResultReads(t, new Set(files), undefined, () => true, () => deny);
  verifyPrivateReadMonitor(files, observed);
  deny = false;
  const admitted = admitGnm(f.root, selected, eligible, operation, backend);
  assert.deepEqual(admitted.gnm, { backend: backend.id, installation: eligible.installation, terms: eligible.terms, source, authorization });
  assert.equal(admitted.inventoryFiles.find(ref => ref.path === python.path).sha256, python.sha256);
  assert.ok(admitted.inventoryFiles.some(ref => ref.path === copiedModel.path && ref.sha256 === headBasis.sha256));
  assert.deepEqual(observed.readWhileCurrent, new Set([f.file(python.path)]));
  const selection = f.save('inputs/shared-prediction-registration.json', {
    schemaVersion: 'hephaera-performance-registration-selection/v1', backend: backend.id,
    installation: eligible.installation, terms: eligible.terms, localSelection,
    budgets: { timeoutSeconds: 30, maxLogBytes: 32768, maxPrivateBytes: 268435456 } });
  const registration = providerRegistration.admit(f.root, providerRegistration.locations(captureTask), selection.path, {
    backends: [backend], operations: [operation], providerRegistration: { operation: 'provision', mode: 'verify-existing-local',
      canDownload: false, canInstall: false, permitsInference: false } }, false);
  assert.equal(registration.execute, false);
  assert.deepEqual(registration.request.installation, eligible.installation);
  assert.deepEqual(registration.expected.notices, [f.installValue.notices]);
  assert.deepEqual(observed.readWhileCurrent, new Set([f.file(python.path)]));
  deny = true;
  assert.throws(() => rejectPrivateProducerInventory(f.root, [copiedModel]), /Private GNM producer data cannot supply a provider inventory entry/,
    'unscoped inventory cannot reuse a known provider model');
  assert.throws(() => admitGnm(f.root, selected, ineligible, operation, backend), /Private GNM producer data cannot supply a provider inventory entry/,
    'an otherwise valid Prediction installation cannot repurpose the private worker bytes');
  assertProtectedFixtureUntouched(observed);
});

test('authorized GNM bundle reuses retained dependencies without admitting private producer files', t => {
  const f = fixture(t, 'poses');
  const { admitted, data, outcome, output, proofPath, proof } = retainOlderDispatch(f, 'poses');
  const { workerTrack } = read(f.root, data.evidence);
  const result = f.save(outcome.path, { ...output, workerTrack });
  f.save(proofPath, { ...proof, result, workerTrack });
  const selected = providerBundle.locations('bundle-fixture'), backend = 'gnm-prediction';
  const sourceRoot = 'offline/fixture', mode = 'materialize-local-bundle', expiresAt = '2099-01-01T00:00:00Z';
  const schemaVersions = { providerBundle: 'bubo-performance-provider-bundle/v1',
    providerBundleTerms: 'bubo-performance-provider-bundle-terms/v1',
    providerBundleAuthorization: 'bubo-performance-provider-bundle-authorization/v1' };
  const capabilities = { schemaVersions, providerBundleProvision: {
    operation: 'provision', mode, canDownload: false, canInstall: true, permitsInference: false } };
  f.save(selected.taskRoot + '/TASK.md', '# Bundle a separately authorized synthetic Prediction dependency');
  const localSelection = f.save(selected.taskRoot + '/local.json', read(f.root, f.selected.taskRoot + '/local.json'));
  const copy = (name, ref) => f.save(sourceRoot + '/' + name, fs.readFileSync(f.file(ref.path)));
  const notice = copy('NOTICE', f.installValue.notices), dependency = copy('library.py', f.installValue.files.at(-1));
  const protectedFiles = [data.track, workerTrack, data.evidence, f.source, admitted.gnm.authorization, admitted.gnm.terms];
  const copies = protectedFiles.map((item, index) => f.save('offline/private-' + index, fs.readFileSync(f.file(item.path))));
  const refs = [notice, dependency];
  const files = refs.map(ref => ({ path: path.posix.basename(ref.path), sha256: ref.sha256, bytes: fs.statSync(f.file(ref.path)).size }));
  const bundle = f.save('inputs/bundle.json', { schemaVersion: schemaVersions.providerBundle, backend, target: 'win-x64',
    sourceRevision: 'c665e65c75c016c48e118fa160d2d3db5fcf3de4', modelRevision: 'fixture', modelId: 'fixture', version: 'v1',
    sourceRoot, files, notices: ['NOTICE'], environment: { abi: 'fixture', toolchain: 'fixture', dependencies: [],
      buildSettings: [], cacheLayout: 'offline' } });
  const terms = f.save('inputs/bundle-terms.json', { schemaVersion: schemaVersions.providerBundleTerms, task: selected.task,
    bundle, accepted: true, expiresAt, notices: [{ path: 'NOTICE', sha256: notice.sha256 }] });
  const authorization = f.save('inputs/bundle-grant.json', { schemaVersion: schemaVersions.providerBundleAuthorization,
    task: selected.task, purpose: mode, bundle, terms, authorized: true, expiresAt,
    destination: '.hephaera/.cache/tools/model-to-performance/gnm-prediction/win-x64/v1',
    evidence: f.save('inputs/bundle-evidence.json', { syntheticBundleOnly: true }) });
  const selection = f.save('inputs/bundle-selection.json', { schemaVersion: providerBundle.SELECTION, bundle,
    authorization, localSelection, budgets: { timeoutSeconds: 30, maxLogBytes: 32768 } });
  const protectedPaths = new Set([...refs, ...copies, ...protectedFiles].map(item => f.file(item.path)));
  const opened = [];
  monitorPathReads(t, file => { if (protectedPaths.has(file)) opened.push(file); });
  assert.deepEqual(providerBundle.admit(f.root, selected, selection.path, capabilities, true).request, { bundle, authorization });
  const check = (entries, family = backend) => protectProducerInventory(f.root, entries,
    { readOnly: true, providerBundle: { backend: family, files: entries } });
  const denied = /Private GNM producer data cannot supply a provider inventory entry/;
  assert.doesNotThrow(() => check(refs));
  assert.throws(() => protectProducerInventory(f.root, refs), denied);
  assert.throws(() => check(refs, 'audio2face-3d-regression'), denied);
  assert.throws(() => protectProducerInventory(f.root, refs,
    { readOnly: true, providerBundle: { backend, files: [notice] } }), /exact declared inventory/);
  for (const item of copies) assert.throws(() => check([...refs, item]), denied);
  f.save(path.posix.dirname(data.track.path) + '/worker-request.json', 'x'.repeat(files[1].bytes));
  assert.throws(() => check(refs), denied, 'a shared dependency cannot clear an unresolved equal-size private entry');
  assert.deepEqual(opened, [], 'bundle custody uses declared identities without opening payload or private producer bytes');
});

test('GNM inventory custody admits exact retained inventory and inspects the task index only once for the batch', t => {
  const f = fixture(t, 'poses');
  const { admitted, data } = retainOlderDispatch(f, 'poses');
  const { workerTrack } = read(f.root, data.evidence);
  const copy = f.save('tools/unrelated/copied-worker.bin', fs.readFileSync(f.file(workerTrack.path), 'utf8'));
  const probe = Array.from({ length: 48 }, (_, index) => f.save('tools/probe/dependency-' + index, 'Independent dependency ' + index));
  const tasks = f.file('.hephaera/.cache/tasks');
  const opendir = fs.opendirSync;
  let scans = 0;
  observeMethod(t, fs, 'opendirSync', (file, ...args) => {
    if (file === tasks) {
      const caller = new Error().stack.split('\n').find(frame => /(?:performance-gnm-inference|bubo-runtime)\.cjs/.test(frame));
      if (caller?.includes('boundedEntries')) scans++;
    }
    return opendir(file, ...args);
  });
  const readFiles = new Set([workerTrack, copy, ...f.installValue.files, ...probe].map(ref => f.file(ref.path)));
  const accesses = [];
  monitorPathReads(t, file => { if (readFiles.has(file)) accesses.push(file); });
  for (const file of readFiles) assert.ok(fs.readFileSync(file).length > 0);
  assert.deepEqual(new Set(accesses), readFiles, 'the monitor sees actual reads of every watched inventory, track and copy');
  accesses.length = 0;
  assert.doesNotThrow(() => rejectPrivateProducerInventory(f.root, [...f.installValue.files, ...probe], admitted.gnm.installation));
  assert.equal(scans, 1);
  assert.deepEqual(accesses, []);
  assert.throws(() => rejectPrivateProducerInventory(f.root, [copy], admitted.gnm.installation), /Private GNM producer data/);
  assert.equal(scans, 2);
  assert.deepEqual(accesses, []);
  assert.deepEqual(f.admit().gnm, admitted.gnm);
  assert.ok(accesses.includes(f.file(f.python.path)), 'authorized reuse verifies the actual executable');
  assert.ok(accesses.every(file => file === f.file(f.python.path)), 'inventory reuse leaves the other watched bodies unread');
});

test('GNM installation refuses a copied native worker before hashing its proposed executable', t => {
  const f = fixture(t, 'poses');
  const { data } = retainOlderDispatch(f, 'poses');
  const { workerTrack } = read(f.root, data.evidence);
  const oldRoot = f.installValue.toolRoot, toolRoot = 'tools/alternate-gnm';
  function alternate(ref, bytes) {
    return f.save(ref.path.replace(oldRoot, toolRoot), bytes ?? 'Independent fixture: ' + ref.path);
  }
  const files = f.installValue.files.map(ref => alternate(ref));
  const byPath = new Map(files.map(ref => [ref.path, ref]));
  const map = ref => byPath.get(ref.path.replace(oldRoot, toolRoot));
  const normal = { ...f.installValue, toolRoot, python: map(f.installValue.python), notices: map(f.installValue.notices), files,
    sitePackages: f.installValue.sitePackages.replace(oldRoot, toolRoot),
    models: Object.fromEntries(Object.entries(f.installValue.models).map(([name, ref]) => [name, map(ref)])) };
  function verify(value, name) {
    const installation = f.save('inputs/' + name + '-installation.json', value);
    const terms = f.save('inputs/' + name + '-terms.json', { ...f.termsValue, installation });
    return installedGnm(f.root, f.selected, { backend: f.backend.id, installation, terms }, f.backend, 'poses',
      (ref, _kind, limit) => identity(f.root, ref, limit));
  }
  const target = f.file(normal.python.path), privateWorker = f.file(workerTrack.path);
  const reads = [];
  monitorPathReads(t, file => { if (file === target || file === privateWorker) reads.push(file); });
  assert.doesNotThrow(() => verify(normal, 'independent'));
  assert.ok(reads.includes(target));
  const copiedPython = alternate(f.installValue.python, fs.readFileSync(privateWorker, 'utf8'));
  assert.equal(copiedPython.sha256, workerTrack.sha256);
  const copied = { ...normal, python: copiedPython, files: normal.files.map(ref => ref.path === copiedPython.path ? copiedPython : ref) };
  reads.length = 0;
  assert.throws(() => verify(copied, 'copied-worker'), /Private GNM producer data cannot supply a provider inventory entry/);
  assert.deepEqual(reads, [], 'the private worker and its proposed executable copy remain unopened');
});

function removeAttemptFiles(f, relative) {
  const directory = f.file(relative);
  for (const name of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, name));
  fs.rmdirSync(directory);
  assert.equal(fs.existsSync(directory), false);
}

test('retained GNM host records identify exact copies after the native attempt is removed', async t => {
  for (const [operation, record] of [['poses', 'interrupted outcome'], ['capture', 'verified host record'], ['capture', 'damaged reserved outcome']]) {
    await t.test(record, phase => {
      const f = fixture(phase, operation);
      const { data, output, proof, proofPath, outcome } = retainOlderDispatch(f, operation);
      const copied = f.save('inputs/copied-retained-track.json', fs.readFileSync(f.file(data.track.path), 'utf8'));
      const { workerTrack } = read(f.root, data.evidence);
      const rawCopy = f.save('inputs/copied-retained-worker.json', fs.readFileSync(f.file(workerTrack.path), 'utf8'));
      assert.equal(copied.sha256, data.track.sha256);
      assert.equal(rawCopy.sha256, workerTrack.sha256);
      const outcomeValue = record === 'damaged reserved outcome'
        ? { track: { sha256: data.track.sha256 }, workerTrack: { sha256: workerTrack.sha256 }, pinned: 'damaged' }
        : { ...output, workerTrack };
      const result = f.save(outcome.path, outcomeValue);
      if (record === 'verified host record') f.save(proofPath, { ...proof, result, workerTrack });
      else fs.unlinkSync(f.file(proofPath));
      if (record === 'damaged reserved outcome')
        assert.throws(artBrief(f, operation, data.track), /requires its committed native provenance/);
      removeAttemptFiles(f, path.posix.dirname(data.track.path));
      const copyRejected = /Private GNM producer data cannot supply performance metadata|original GNM track with its committed native provenance/;
      assert.throws(artBrief(f, operation, copied), copyRejected);
      assert.throws(artBrief(f, operation, rawCopy), copyRejected);
      const independent = f.save('inputs/independent-track.json', { ...read(f.root, copied), channels: [] });
      if (record === 'interrupted outcome') {
        assert.throws(artBrief(f, operation, independent), /original GNM track with its committed native provenance/,
          'an unresolved typed declaration remains ambiguous after native cleanup');
        f.save(proofPath, { ...proof, result, workerTrack });
      }
      assert.doesNotThrow(artBrief(f, operation, independent));
    });
  }
});

test('damaged capture provenance alone reserves both exact track copies after native and outcome cleanup', t => {
  const f = fixture(t, 'capture');
  const { data, proof, proofPath, output, outcome } = retainOlderDispatch(f, 'capture');
  const { workerTrack } = read(f.root, data.evidence);
  const outcomeRef = f.save(outcome.path, { ...output, workerTrack });
  const intact = { ...proof, result: outcomeRef, workerTrack };
  f.save(proofPath, intact);
  const admitOriginal = artBrief(f, 'capture', data.track);
  assert.doesNotThrow(admitOriginal, 'the complete trusted fixture accepts the original capture track');
  const copies = [data.track, workerTrack].map((track, index) => {
    const copy = f.save('inputs/capture-copy-' + index + '.json', fs.readFileSync(f.file(track.path), 'utf8'));
    assert.equal(copy.sha256, track.sha256);
    return copy;
  });
  assert.notEqual(copies[0].sha256, copies[1].sha256);
  f.save(proofPath, { ...intact, pinned: { ...intact.pinned, resourceCatalogSha256: 'damaged' } });
  assert.throws(admitOriginal, /differs from its retained verified dispatch/);
  fs.unlinkSync(f.file(outcome.path));
  assert.equal(fs.existsSync(f.file(outcome.path)), false);
  removeAttemptFiles(f, path.posix.dirname(data.track.path));
  for (const copy of copies) {
    assert.throws(() => rejectCopiedNativeTrack(f.root, copy), /original GNM track with its committed native provenance/);
    assert.throws(artBrief(f, 'capture', copy), /differs from its retained verified dispatch/);
  }
  const independent = f.save('inputs/independent-capture.json', { ...read(f.root, copies[0]),
    channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .2 }] }] });
  assert.throws(artBrief(f, 'capture', independent), /differs from its retained verified dispatch/);
  f.save(outcome.path, { ...output, workerTrack });
  f.save(proofPath, intact);
  assert.doesNotThrow(artBrief(f, 'capture', independent));
  fs.unlinkSync(f.file(proofPath));
  fs.unlinkSync(f.file(outcome.path));
  for (const copy of copies)
    assert.doesNotThrow(artBrief(f, 'capture', copy), 'the synthetic copies have no other remaining custody source');
});

test('surviving pending native digests reserve the canonical and worker copies after cleanup', t => {
  const f = fixture(t, 'poses'), data = f.result(f.admit());
  const folder = path.posix.dirname(data.track.path), job = read(f.root, data.evidence);
  const pendingPath = folder + '/receipt.pending.json';
  const canonical = f.save('inputs/copied-pending-canonical.json', fs.readFileSync(f.file(data.track.path), 'utf8'));
  const canonicalAsRig = f.save('inputs/copied-pending-canonical-as-rig.json', fs.readFileSync(f.file(data.track.path), 'utf8'));
  const raw = f.save('inputs/copied-pending-worker.json', fs.readFileSync(f.file(job.workerTrack.path), 'utf8'));
  const independent = f.save('inputs/independent-pending-track.json', { ...read(f.root, canonical),
    channels: [{ id: 'blink.left', neutral: 0, keys: [{ tick: '50', value: .2 }] }] });
  assert.equal(canonical.sha256, data.track.sha256);
  assert.equal(raw.sha256, job.workerTrack.sha256);
  assert.notEqual(raw.sha256, canonical.sha256);
  const rejectCopy = /original GNM track with its committed native provenance|Private GNM producer data cannot supply performance metadata/;
  const original = artBrief(f, 'poses', data.track);
  const pending = { ...job, runtimeBuildSha256: 'c'.repeat(64), qualification: 'needs-native-and-runtime-qualification',
    workerRequest: { path: folder + '/worker-request.json', sha256: 'b'.repeat(64) } };
  fs.unlinkSync(f.file(data.evidence.path));
  f.save(pendingPath, pending);
  assert.throws(original, /requires its committed native provenance/, 'a pending receipt cannot authorize native track reuse');

  const ordinaryRig = f.save('inputs/ordinary-rig.json', { schemaVersion: 'bubo-face-rig/v1', channels: [] });
  const independentRigTrack = f.save('inputs/ordinary-rig-track.json', { ...read(f.root, canonical), channels: [] });
  const originals = new Set([data.track, job.workerTrack, job.observations].map(ref => f.file(ref.path)));
  const watched = new Set([...originals, ...[canonical, canonicalAsRig, raw].map(ref => f.file(ref.path))]);
  const signatures = [...watched].map(file => ({ file, physical: fs.statSync(file, { bigint: true }) }));
  const accesses = [], descriptorReads = [], directReads = [];
  let ordinaryRigReads = 0;
  let watching = true;
  monitorPathReads(t, file => {
    if (watching && watched.has(file)) accesses.push(file);
    if (file === f.file(ordinaryRig.path)) ordinaryRigReads++;
  });
  monitorDescriptorReads(t, fd => {
    if (!watching) return;
    const state = fs.fstatSync(fd, { bigint: true });
    const matched = signatures.find(({ physical }) => state.dev === physical.dev && state.ino === physical.ino);
    if (matched) descriptorReads.push(matched.file);
  }, file => { if (watching && watched.has(file)) directReads.push(file); });
  assert.doesNotThrow(artBrief(f, 'poses', independentRigTrack, undefined, ordinaryRig));
  assert.ok(ordinaryRigReads > 0, 'the same brief admits and opens an ordinary rig while the producer still holds its files');
  for (const rig of [canonical, canonicalAsRig, raw])
    assert.throws(artBrief(f, 'poses', independentRigTrack, undefined, rig), rejectCopy);
  for (const events of [accesses, descriptorReads, directReads]) {
    assert.ok(events.every(file => file === f.file(job.observations.path)),
      'current producer authority permits observation metadata while raw tracks and copies stay unread');
    events.length = 0;
  }

  for (const file of originals) fs.unlinkSync(file);
  assert.deepEqual(fs.readdirSync(f.file(folder)), ['receipt.pending.json']);
  const copiedCanonical = () => artBrief(f, 'poses', canonical)();
  const copiedWorker = () => artBrief(f, 'poses', raw)();
  assert.throws(copiedCanonical, rejectCopy);
  assert.throws(copiedWorker, rejectCopy);
  for (const copy of [canonical, raw]) assert.throws(artBrief(f, 'poses', copy, 'speech-animation'), rejectCopy);
  const verifyIndependent = () => rejectPrivateProducerMetadata(f.root, independent);
  assert.doesNotThrow(verifyIndependent);

  const damaged = { ...pending, workerRequest: { ...pending.workerRequest, path: 'inputs/unrelated.json' } };
  f.save(pendingPath, damaged);
  assert.throws(copiedCanonical, rejectCopy);
  assert.throws(copiedWorker, rejectCopy);
  f.save(pendingPath, { ...damaged, track: { sha256: canonical.sha256 }, workerTrack: undefined });
  assert.throws(copiedCanonical, rejectCopy, 'the canonical digest has independent custody');
  f.save(pendingPath, { ...damaged, track: undefined, workerTrack: { sha256: raw.sha256 } });
  assert.throws(copiedWorker, rejectCopy, 'the worker digest has independent custody');
  assert.throws(verifyIndependent, rejectCopy, 'the damaged pending declaration cannot clear an unrelated digest');
  f.save(pendingPath, pending);
  assert.doesNotThrow(verifyIndependent);
  assert.deepEqual(accesses, [], 'the retained GNM identities and their copies stay unread for all offered track roles');
  assert.deepEqual(descriptorReads, [], 'no protected GNM descriptor is read');
  assert.deepEqual(directReads, [], 'no protected GNM path is read directly');
  watching = false;

  fs.unlinkSync(f.file(pendingPath));
  assert.doesNotThrow(copiedCanonical, 'the synthetic canonical copy had no other custody source');
  assert.doesNotThrow(copiedWorker, 'the synthetic worker copy had no other custody source');
});

test('one unresolved GNM output still blocks an unrelated equal-size track until its identity is restored', async t => {
  for (const evidence of ['pending receipt', 'worker observation']) await t.test(evidence, phase => {
    const f = fixture(phase, 'poses'), data = f.result(f.admit()), job = read(f.root, data.evidence);
    const folder = path.posix.dirname(data.track.path);
    const missing = evidence === 'pending receipt' ? data.track : job.workerTrack;
    const raw = fs.readFileSync(f.file(missing.path), 'utf8');
    assert.match(raw, /0\.7/);
    const independent = f.save('inputs/unrelated-equal-size-track.json', raw.replace('0.7', '0.2'));
    assert.notEqual(independent.sha256, missing.sha256);
    assert.equal(fs.statSync(f.file(independent.path)).size, fs.statSync(f.file(missing.path)).size);
    const ordinaryBrief = artBrief(f, 'poses', independent);
    const fullObservation = read(f.root, job.observations);
    let restore;
    if (evidence === 'pending receipt') {
      const workerRequest = f.save(folder + '/worker-request.json', { fixture: 'protected worker request' });
      const pending = { ...job, runtimeBuildSha256: 'c'.repeat(64), qualification: 'needs-native-and-runtime-qualification', workerRequest };
      fs.unlinkSync(f.file(data.evidence.path));
      const name = folder + '/receipt.pending.json';
      assert.equal(fullObservation.workerTrackSha256, pending.workerTrack.sha256);
      f.save(name, { ...pending, track: { path: pending.track.path } });
      restore = () => f.save(name, pending);
    } else {
      const observation = f.save(job.observations.path, { ...fullObservation, workerTrackSha256: undefined });
      const receipt = { ...job, workerTrack: undefined, observations: observation };
      assert.deepEqual(receipt.track, data.track);
      f.save(data.evidence.path, receipt);
      restore = () => f.save(data.evidence.path, { ...receipt, observations: f.save(job.observations.path, fullObservation) });
    }
    const privateFiles = new Set([data.track, job.workerTrack, f.source, ...f.installValue.files].map(ref => f.file(ref.path)));
    const privateReads = monitorCaptureResultReads(phase, privateFiles, f.file(missing.path), () => true, () => true);
    const ordinaryReads = [];
    monitorPathReads(phase, file => { if (file === f.file(independent.path)) ordinaryReads.push(file); });
    assert.throws(ordinaryBrief, /Private GNM producer data cannot supply performance metadata/);
    assert.deepEqual(ordinaryReads, [], 'an unresolved equal-size native output blocks the proposed track before its first read');
    assertProtectedFixtureUntouched(privateReads);
    restore();
    assert.doesNotThrow(ordinaryBrief, 'restoring only the missing identity allows the same unrelated track');
    assert.ok(ordinaryReads.length > 0, 'the ordinary track reaches the real brief reader');
    assertProtectedFixtureUntouched(privateReads);
    assert.deepEqual(f.calls, []);
  });
});

test('a surviving native custody record with no usable digest cannot clear a missing track body', async t => {
  for (const evidence of ['pending receipt', 'worker observation']) await t.test(evidence, sub => {
    const f = fixture(sub, 'poses'), data = f.result(f.admit()), job = read(f.root, data.evidence);
    const folder = path.posix.dirname(data.track.path);
    const pending = folder + '/receipt.pending.json';
    const independent = f.save('inputs/independent-custody-control.json', { ...read(f.root, data.track), channels: [] });
    for (const ref of [data.evidence, data.track, job.workerTrack, job.observations]) fs.unlinkSync(f.file(ref.path));
    const observation = { fixture: true, workerTrackSha256: job.workerTrack.sha256 };
    const declaration = { ...job, runtimeBuildSha256: 'c'.repeat(64), qualification: 'needs-native-and-runtime-qualification',
      workerRequest: { path: folder + '/worker-request.json', sha256: 'b'.repeat(64) } };
    if (evidence === 'pending receipt') f.save(pending, { ...declaration, track: undefined, workerTrack: undefined });
    else f.save(job.observations.path, { fixture: true });
    const protectedFiles = new Set([data.track, job.workerTrack, f.source, ...f.installValue.files].map(ref => f.file(ref.path)));
    const observed = monitorCaptureResultReads(sub, protectedFiles, f.file(data.track.path), () => true, () => true);
    assert.throws(() => rejectCopiedNativeTrack(f.root, independent), /original GNM track with its committed native provenance/);
    assert.throws(() => rejectPrivateProducerMetadata(f.root, independent), /Private GNM producer data cannot supply performance metadata/);
    assertProtectedFixtureUntouched(observed);
    if (evidence === 'pending receipt') f.save(pending, declaration);
    else f.save(job.observations.path, observation);
    assert.doesNotThrow(() => rejectCopiedNativeTrack(f.root, independent));
    assert.doesNotThrow(() => rejectPrivateProducerMetadata(f.root, independent));
    assertProtectedFixtureUntouched(observed);
  });
});
