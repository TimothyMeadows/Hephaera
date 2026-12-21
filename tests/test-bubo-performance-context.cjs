'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { admitBrief, collect, identity, projectFile, read } = require('../commands/lib/performance-pipeline.cjs');
const { createAdapter, requireCapability } = require('../commands/lib/bubo-performance-adapter.cjs');
const { MEDIA_STATE, verifySpeechProof } = require('../commands/lib/performance-inference.cjs');
const { assertCommandRoot } = require('../commands/lib/model-to-performance-command.cjs');

const task = 'context-test', asset = 'actor';
const clock = { rate: 24000, length: '24000' };
const purpose = 'Synthetic context fixture';
const media = '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
  + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance', 'Review And Promotion']
    .map(heading => '## ' + heading + '\n').join('\n')
  + 'Image, music, sound-effect SFX and voice are separately declared. Require the user to choose a provider. Never switch or fall back between providers silently.\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hephaera-performance-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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

test('pre-init speech registers exact takes and tools under shared state without authorizing setup', async t => {
  const { root, save, selectLocal } = fixture(t);
  const taskRoot = '.hephaera/.cache/tasks/' + task;
  save(taskRoot + '/TASK.md', '# Synthetic speech admission');
  save('MEDIA.md', media);
  const localSelection = save(taskRoot + '/local.json', selectLocal);
  const wav = Buffer.alloc(44 + Number(clock.length) * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(clock.rate, 24); wav.writeUInt32LE(clock.rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  wav.writeInt16LE(4000, 44);
  const output = save('inputs/approved.wav', wav);
  const take = { output, language: 'english', playable: clock };
  const rights = save('inputs/audio-evidence.txt', 'Original synthetic fixture.');
  const dialogueUse = save('inputs/dialogue-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
    task, purpose, take, allowed: true, evidence: rights });
  const authorization = save('inputs/speech-analysis.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'speech-analysis', source: output, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const toolRoot = 'tools/audio2face-regression';
  const windows = process.platform === 'win32';
  const worker = save(toolRoot + (windows ? '/bubo-audio2face.exe' : '/bubo-audio2face'), 'isolated fixture transport does not execute this');
  const model = save(toolRoot + '/model.json', { fixture: true });
  const sdk = save(toolRoot + (windows ? '/audio2x.dll' : '/libaudio2x.so'), 'fixture sdk');
  const notices = save(toolRoot + '/NOTICE', 'fixture notice');
  const installation = save('inputs/installation.json', { schemaVersion: 'bubo-audio2face-installation/v1',
    sdkRevision: '1'.repeat(40), target: windows ? 'win-x64' : 'linux-x64',
    profile: 'regression', modelId: 'fixture', toolRoot, worker, model, files: [worker, model, sdk, notices], samplingRate: 16000 });
  const termsValue = { schemaVersion: 'bubo-audio2face-terms/v1', task, purpose: 'local-audio2face-inference',
    installation, modelId: 'fixture', expiresAt: '2000-01-01T00:00:00Z', authorized: true, maximumAttempts: 2 };
  let terms = save('inputs/terms.json', termsValue);
  const map = save('inputs/a2f-map.json', { schemaVersion: 'bubo-audio2face-map/v1',
    bindings: [{ group: 'skin', name: 'jaw', channel: 'jaw', neutral: 0 }] });
  const config = () => save('inputs/speech.json', { schemaVersion: 'hephaera-performance-speech-selection/v1', backend: 'audio2face-3d-regression',
    audio: { kind: 'recording', ...take, authorization: dialogueUse }, authorization, installation, terms, map, localSelection,
    budgets: { timeoutSeconds: 30, maxLogBytes: 32768 } });
  const calls = [];
  const adapter = createAdapter({ lease: (_root, run) => run(), metadata: { verified: () => ({
    pinned: { apiVersion: 2, revision: '1'.repeat(40), resourceCatalogSha256: '2'.repeat(64) }, capability: { apiVersions: [2], performance: {
      schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['speech'],
      backends: [{ id: 'audio2face-3d-regression', operation: 'speech', qualified: false }]
    } } }) }, execute: async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
    const request = read(root, flags.get('request')), context = prepared.context;
    calls.push({ request, context });
    const protectedContext = save(prepared.stateRoot + '/context.json', context);
    hooks.beforeLaunch({ hostContextSha256: protectedContext.sha256, contextFile: protectedContext.path });
    const attempt = context.roots.state + '/audio2face/attempts/' + 'a'.repeat(32);
    const track = save(attempt + '/speech-track.json', { schemaVersion: 'bubo-face-track/v1', kind: 'speech', clock, channels: [] });
    const evidence = save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-speech/v1', backend: 'audio2face-3d-regression',
      track, original: output, clock, installation, map, playableStart: '0', playableEnd: clock.length });
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
      requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: protectedContext.sha256,
      data: { operation: 'speech', stage: 'inferred-track', qualified: false, track, evidence } };
  } });
  const speech = () => adapter.run('speech', { root, task, purpose, selection: config().path });
  if (!windows && process.platform !== 'linux') {
    await assert.rejects(speech(), /supported Windows or Linux x64 host/);
    assert.equal(calls.length, 0);
    return;
  }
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
  const original = read(root, result.evidence);
  assert.doesNotThrow(() => verifySpeechProof(root, collect(root, new Map()), result.evidence, original));
  const replacement = save(result.evidence.path, { ...original, forged: true });
  assert.throws(() => verifySpeechProof(root, collect(root, new Map()), replacement, read(root, replacement)), /retained verified speech dispatch/);
});
