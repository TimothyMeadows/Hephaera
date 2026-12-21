'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { admit, assertNoProtectedVoiceReference } = require('../commands/lib/performance-voice-handoff.cjs');
const { admitBrief } = require('../commands/lib/performance-pipeline.cjs');
const { mediaEvidence, modelReceipt } = require('./lib/model-review-fixture.cjs');

const task = 'voice-fixture', performance = 'performance-fixture', purpose = 'Synthetic dialogue-use checks';
const clock = { rate: 24000, length: '24' };
const managed = /VOICE-managed input requires the exact VOICE asset/;
const protectedVoice = /protected VOICE cloning reference/;
const metadataOnly = { unavailable: true, reason: 'Synthetic lifecycle fixture only.' };

function wav(sample) {
  const result = Buffer.alloc(44 + 24 * 4);
  result.write('RIFF'); result.writeUInt32LE(result.length - 8, 4); result.write('WAVEfmt ', 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(3, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(24000, 24); result.writeUInt32LE(96000, 28); result.writeUInt16LE(4, 32);
  result.writeUInt16LE(32, 34); result.write('data', 36); result.writeUInt32LE(result.length - 44, 40);
  result.writeFloatLE(sample, 44);
  return result;
}

function fixture(t) {
  const baseline = path.resolve(__dirname, '..');
  const cache = path.join(baseline, path.basename(baseline) === '.hephaera' ? '.cache' : '.hephaera/.cache');
  const directory = path.join(cache, 'tasks/model-to-performance/voice-owned');
  fs.mkdirSync(directory, { recursive: true });
  const root = fs.mkdtempSync(path.join(directory, 'owned-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(directory));
    fs.rmSync(root, { recursive: true });
  });
  const install = path.join(root, '.hephaera');
  fs.mkdirSync(install);
  for (const name of ['commands', '.media', '.styles', '.engine'])
    fs.cpSync(path.join(baseline, name), path.join(install, name), { recursive: true });
  const lib = name => require(path.join(install, 'commands/lib', name + '.cjs'));
  const lifecycle = lib('media-pipeline-state'), contracts = lib('media-pipeline-contract');
  const coordinator = lib('media-pipeline-command'), engine = lib('engine-contract');
  const voice = lib('voice-pipeline'), promotion = lib('media-pipeline-promotion'), adapter = lib('bubo-media-adapter');
  function save(name, contents) {
    const filename = path.join(root, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, Buffer.isBuffer(contents) || typeof contents === 'string' ? contents : JSON.stringify(contents));
    return lifecycle.identity(root, name);
  }
  save('MEDIA.md', '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
    + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance',
      'Review And Promotion'].map(value => '## ' + value + '\n').join('\n')
    + 'Image, music, sound-effect SFX and voice are independent. Require the user to choose a provider. Never switch or fall back between providers silently.\n');
  const taskFolder = '.hephaera/.cache/tasks/' + task;
  save(taskFolder + '/TASK.md', '# Synthetic VOICE fixture');
  contracts.generate({ root, domain: 'VOICE', inline: true });
  engine.generate(root, 'THREEJS', { inline: true });
  const rights = save('voice-admin/prompt-rights.json', { schemaVersion: 'bubo-media-rights/v1', task,
    owner: 'Synthetic fixture', promptRightsConfirmed: true, generationAllowed: false });
  const evidence = save('recordings/use-evidence.txt', 'Source-backed assertion fixture. No real rights granted.');
  let grantNumber = 0;
  function selection(kind, output, state, selectedEvidence = evidence) {
    const take = kind === 'VOICE' ? { state, output } : { output, language: 'english', playable: clock };
    return { kind, ...take, authorization: save('recordings/authorization-' + (++grantNumber) + '.json', {
      schemaVersion: 'hephaera-performance-dialogue-use/v1', task: performance, purpose, take,
      allowed: true, evidence: selectedEvidence
    }) };
  }
  function cloneReferences(shared) {
    const audio = shared.audio ?? save('sealed/reference.wav', wav(.75));
    const transcript = shared.transcript ?? save('sealed/transcript.txt', 'Fictional reference transcript.');
    const sourceEvidence = save('sealed/source-evidence.json', { synthetic: true });
    const recordingRights = save('sealed/rights.json', { schemaVersion: 'bubo-voice-reference-rights/v1', task,
      owner: 'Fixture voice', audio, transcript, recordingRightsConfirmed: true });
    const consent = save('sealed/consent.json', { schemaVersion: 'bubo-voice-consent/v1', task,
      speaker: 'Fixture voice', audio, transcript, speakerRightsConfirmed: true, consentGranted: true,
      scope: 'local-voice-cloning', sourceEvidence });
    return { audio, transcript, rights: recordingRights, consent };
  }
  async function makeCandidate(kind, name, sample, shared = {}) {
    const cloned = kind === 'consented-cloning';
    const local = cloned || shared.native;
    const reference = cloned ? cloneReferences(shared) : null;
    const backend = cloned ? 'qwen3-tts-base' : local ? 'qwen3-tts-customvoice' : 'fixture-preset';
    const provider = local ? 'LOCAL' : 'CLOUD';
    const budget = { maximumOutputs: 1, maximumBytesPerOutput: 4096, maximumTotalBytes: 4096, maximumAudioSeconds: 10 };
    const speech = { language: 'english', preset: cloned ? null : local ? 'aiden' : 'fixture', expression: '' };
    let extra = {};
    if (local) {
      const license = save('voice-admin/license.json', { schemaVersion: 'bubo-media-license-evidence/v1',
        accepted: true, backends: [backend], licenseIds: ['fixture-only'] });
      const installation = save('voice-admin/installation.json', { schemaVersion: 'bubo-media-installation/v1',
        backend, licenses: [license] });
      extra = { installation, settings: { device: 'cuda:0', precision: 'bfloat16', offload: 'none' } };
      budget.maximumPixels = 4096;
      speech.reference = reference;
      speech.sampling = { maximumNewTokens: 64, doSample: true, temperature: .9, topK: 50, topP: 1, repetitionPenalty: 1,
        subtalkerDoSample: true, subtalkerTemperature: .9, subtalkerTopK: 50, subtalkerTopP: 1 };
    }
    const item = { id: 'line', prompt: 'Fictional synthetic fixture.', voice: speech,
      ...(local ? { negativePrompt: '', seed: 4, loopCandidate: false } : {}) };
    const localUse = cloned ? save('voice-admin/local-use.json', { schemaVersion: 'hephaera-voice-local-use/v1',
      task, purpose, scope: 'local-voice-cloning', references: [{ itemId: item.id, ...reference }],
      generationAllowed: false, sourceEvidence: evidence }) : undefined;
    const selectedRights = shared.native ? save('voice-admin/native-fixture-rights.json', { schemaVersion: 'bubo-media-rights/v1',
      task, owner: 'Synthetic fixture', promptRightsConfirmed: true, generationAllowed: true }) : rights;
    const brief = save('voice-admin/' + name + '-brief.json', { schemaVersion: 'hephaera-voice-brief/v1',
      kind, purpose, provider, spatialization: '2d', loopIntent: false, ...(cloned ? { localUse } : {}),
      request: { rights: selectedRights, budget, items: [item], ...extra },
      technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 }
    });
    const staging = shared.staging ?? '.art-staging/custom-takes/' + name;
    const initialized = await coordinator.run(voice, ['init', '--root', root, '--task', task, '--asset', name,
      '--version', 'v1', '--brief', brief.path, '--staging-root', staging]);
    if (shared.pending) return { stateFile: initialized.stateFile, brief, staging };
    const output = save(staging + '/dialogue.wav', wav(sample));
    const manifest = save('voice-admin/' + name + '-manifest.json', { schemaVersion: 1, modality: 'voice',
      runId: name + '-fixture', createdAt: new Date().toISOString(),
      backend: { kind: cloned ? 'local' : 'cloud-session', provider: 'Fixture', capability: backend, toolVersion: metadataOnly },
      model: { name: backend, revision: metadataOnly, digest: metadataOnly, license: metadataOnly },
      workflow: { name: 'Synthetic fixture', revision: metadataOnly, digest: metadataOnly },
      generation: { prompt: item.prompt, negativePrompt: metadataOnly, parameters: {}, seed: metadataOnly },
      inputs: [{ description: 'Synthetic metadata', source: 'fixture', rights: 'fixture only', consent: 'not-applicable' }],
      outputs: [{ stagedPath: output.path, sha256: output.sha256, status: 'staged', runtimeTarget: metadataOnly }],
      runtime: { destination: metadataOnly, budgets: budget },
      review: { status: 'pending', reviewer: metadataOnly, reviewedAt: metadataOnly, notes: 'Fixture only' }
    });
    const stateFile = initialized.stateFile;
    lifecycle.recordCandidate({ root, stateFile, provider, manifest: manifest.path, origin: 'external-import' });
    return { output, reference, stateFile, state: lifecycle.identity(root, stateFile), brief, manifest };
  }
  function review(candidate, kind, verdict, target) {
    const status = lifecycle.status({ root, stateFile: candidate.stateFile });
    const filename = 'voice-admin/review-' + kind + '-' + verdict + '.json';
    const base = { schemaVersion: 'hephaera-media-review/v2', kind, verdict, assetSha256: status.assetSha256,
      outputs: [candidate.output], reviewer: 'fixture-reviewer', reason: 'Synthetic lifecycle decision', criteria: {},
      ...(target ? { target, engine: lifecycle.engineIdentity(root) } : {}) };
    const file = save(filename, mediaEvidence(root, filename, 'VOICE', base));
    lifecycle.recordReview({ root, stateFile: candidate.stateFile, review: file.path });
  }
  async function interrupt(candidate, workspace, bytes) {
    let output;
    t.mock.method(adapter, 'invoke', async (operation, options) => {
      assert.equal(operation, 'generate');
      const request = JSON.parse(fs.readFileSync(path.join(root, options.get('manifest')), 'utf8'));
      assert.equal(request.outputDirectory, candidate.staging);
      output = save(`${request.outputDirectory}/${request.requestId}/native/000.wav`, bytes);
      throw new Error('Synthetic provider interrupted before publishing its candidate.');
    });
    await assert.rejects(coordinator.run(voice, ['generate', '--root', root, '--state', candidate.stateFile, '--provider', 'LOCAL',
      '--workspace', workspace, '--media-state', '.hephaera/.cache/voice-shared']), /Synthetic provider interrupted/);
    return output;
  }
  return { root, save, evidence, selection, makeCandidate, review, lifecycle, promotion, interrupt };
}

function monitorProtectedReads(t, root, references) {
  const paths = new Set(references.map(ref => path.resolve(root, ref.path)));
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const reading = typeof flags === 'number' ? !(flags & fs.constants.O_WRONLY) : !['w', 'wx'].includes(flags);
    if (reading && paths.has(path.resolve(file))) {
      opened.push(file);
      throw new Error('Synthetic clone source access attempted.');
    }
    return open(file, flags, ...args);
  });
  return opened;
}

test('rejected and stale VOICE candidates retain ownership at custom source paths and byte-identical copies', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'rejected', .25);
  const status = () => f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile });
  f.review(candidate, 'content', 'rejected');
  assert.equal(status().contentReview, 'rejected');
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', candidate.output)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('VOICE', candidate.output, candidate.state)), /Current VOICE technical and independent content/);
  const copy = f.save('recordings/copied-voice.wav', wav(.25));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  const mutated = f.save(candidate.output.path, wav(.5));
  assert.ok(status().stale.includes('candidate-or-provenance-changed'));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', mutated)), managed);
  const modifiedCopy = f.save('recordings/copied-modified-voice.wav', wav(.5));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', modifiedCopy)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('VOICE', mutated, candidate.state)), /stale evidence/);
  const unrelated = f.save('recordings/approved.wav', wav(.125));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated)).output, unrelated);
});

test('the actual VOICE lifecycle retains unrecorded producer WAV ownership after interruption', async t => {
  const f = fixture(t);
  const workspace = '.hephaera/.cache/custom-voice-workspace';
  const staging = workspace + '/staging/voice';
  const candidate = await f.makeCandidate('preset-speech', 'interrupted', .375, { native: true, pending: true, staging });
  const leftover = await f.interrupt(candidate, workspace, wav(.375));
  assert.deepEqual(f.lifecycle.load({ root: f.root, stateFile: candidate.stateFile }).events.map(event => event.kind),
    ['dispatch-started', 'dispatch-failed']);
  const copy = f.save('recordings/copied-interrupted.wav', wav(.375));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', leftover)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  const unrelated = f.save('recordings/unrelated.wav', wav(.125));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated)).output, unrelated);
});

test('pending external VOICE staging protects unrecorded output without opening a cloning reference', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'pending-external', .375, { pending: true });
  const recording = f.save(candidate.staging + '/nested/approved.wav', wav(.375));
  const copy = f.save('recordings/copied-pending.wav', wav(.375));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  const clone = await f.makeCandidate('consented-cloning', 'uses-pending-wav', .5, { audio: recording });
  const unrelated = f.save('recordings/unrelated.wav', wav(.125));
  const opened = monitorProtectedReads(t, f.root, Object.values(clone.reference));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', unrelated)), /unrecorded VOICE output is a protected cloning reference/);
  assert.deepEqual(opened, []);
});

test('case-distinct managed output paths both protect their current bytes on a case-sensitive filesystem', async t => {
  const f = fixture(t);
  f.save('case-probe/Upper', 'case sensitivity');
  if (fs.existsSync(path.join(f.root, 'case-probe/upper'))) { t.skip('The fixture filesystem folds path case.'); return; }
  const first = await f.makeCandidate('preset-speech', 'Case', .125);
  const second = await f.makeCandidate('preset-speech', 'case', .25);
  f.save(first.output.path, wav(.5));
  f.save(second.output.path, wav(.75));
  for (const [index, sample] of [.5, .75].entries()) {
    const copied = f.save(`recordings/copy-${index}.wav`, wav(sample));
    assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copied)), managed);
  }
});

test('clone output and cloning source are refused before reference files are opened', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('consented-cloning', 'clone', .375);
  const standalone = f.save('recordings/approved.wav', wav(.125));
  const requests = [
    [f.selection('recording', candidate.output), managed],
    [f.selection('VOICE', candidate.output, candidate.state, candidate.reference.transcript), /admits reviewed preset speech/],
    [f.selection('recording', candidate.reference.audio), managed],
    [f.selection('recording', standalone, undefined, candidate.reference.transcript), managed]
  ];
  const opened = monitorProtectedReads(t, f.root, Object.values(candidate.reference));
  for (const [request, expected] of requests)
    assert.throws(() => admit(f.root, performance, purpose, request), expected);
  assert.deepEqual(opened, []);
});

test('preset handoff rejects output and nested VOICE provenance shared with a clone before reading them', async t => {
  const f = fixture(t);
  const sharedOutput = await f.makeCandidate('preset-speech', 'preset-audio', .25);
  const sharedSource = await f.makeCandidate('preset-speech', 'preset-provenance', .5);
  await f.makeCandidate('consented-cloning', 'shares-preset', .375,
    { audio: sharedOutput.output, transcript: sharedSource.manifest });
  const selectOutput = f.selection('VOICE', sharedOutput.output, sharedOutput.state);
  const selectSource = f.selection('VOICE', sharedSource.output, sharedSource.state);
  const approved = f.save('recordings/approved-unrelated.wav', wav(.125));
  const selectApproved = f.selection('recording', approved);
  const opened = monitorProtectedReads(t, f.root, [sharedOutput.output, sharedSource.manifest]);
  assert.throws(() => admit(f.root, performance, purpose, selectOutput), protectedVoice);
  assert.throws(() => admit(f.root, performance, purpose, selectSource), protectedVoice);
  assert.deepEqual(admit(f.root, performance, purpose, selectApproved).output, approved);
  fs.writeFileSync(path.join(f.root, sharedOutput.output.path), wav(.875));
  const alteredCopy = f.save('recordings/copied-modified-protected.wav', wav(.875));
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', alteredCopy)),
    /Cannot establish recording ownership while a managed VOICE output has changed/);
  assert.deepEqual(opened, []);
});

test('the protected VOICE hook refuses a private direction reference before the brief opens it', async t => {
  const f = fixture(t);
  const cloned = await f.makeCandidate('consented-cloning', 'direction-source', .375);
  const direction = cloned.reference.transcript;
  const model = f.save('model/actor.glb', 'Synthetic model');
  const fingerprint = '1'.repeat(64);
  const rig = f.save('model/rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: fingerprint, channels: [] });
  const track = f.save('model/authored.json', { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock,
    channels: [{ id: 'blink', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: '24', value: 1 }] }] });
  const recipe = f.save('model/recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'directed',
    rig, clock, frameRate: { numerator: 60, denominator: 1 }, sources: [{ track }] });
  const asset = 'actor';
  const rights = f.save('model/rights.json', { schemaVersion: 'hephaera-performance-model-use/v1', task: performance,
    asset, purpose, model, allowed: true, evidence: f.evidence });
  const reviewer = 'fixture-reviewer';
  const acceptance = f.save('model/acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer, reason: 'Synthetic',
    modelReview: modelReceipt('source-model/' + model.sha256, reviewer, true) });
  const brief = f.save('model/brief.json', { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed',
    purpose, model, rights, recipe, direction, acceptance: { model: acceptance }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
  const opened = monitorProtectedReads(t, f.root, [direction]);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, direction.path), protectedVoice);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, direction), protectedVoice);
  assert.throws(() => admitBrief(f.root, brief, { task: performance, asset, version: 'v1' }, 'init'), protectedVoice);
  assert.deepEqual(opened, []);
});

test('the protected VOICE hook rejects an actual hard link under a task-local observation name', async t => {
  const f = fixture(t);
  const cloned = await f.makeCandidate('consented-cloning', 'hard-link-source', .375);
  const transcript = cloned.reference.transcript;
  const alias = '.hephaera/.cache/tasks/' + performance + '/runtime-evidence/observations.json';
  fs.mkdirSync(path.dirname(path.join(f.root, alias)), { recursive: true });
  fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, alias));
  const opened = monitorProtectedReads(t, f.root, [transcript, { path: alias }]);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, alias), /requires a single-link file/);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, { path: alias, sha256: transcript.sha256 }), /private VOICE|protected VOICE/);
  assert.deepEqual(opened, []);
});

test('an actual VOICE lifecycle publication retains ownership at the renamed runtime path', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'published', .25);
  const stateOptions = { root: f.root, stateFile: candidate.stateFile };
  const state = f.lifecycle.status(stateOptions);
  const technical = f.save('voice-admin/technical.json', { schemaVersion: 'hephaera-media-technical/v1',
    status: 'passed', assetSha256: state.assetSha256, outputs: [candidate.output],
    checks: [{ id: 'fixture', status: 'passed', reason: 'Synthetic lifecycle fixture' }],
    measurements: [{ ...candidate.output, bytes: wav(.25).length, durationSeconds: .001, channels: 1, sampleRate: 24000 }] });
  f.lifecycle.recordTechnical({ ...stateOptions, report: technical.path });
  f.review(candidate, 'content', 'accepted');
  const target = { directory: 'assets/dialogue/example', codecs: ['wav'], sampleRates: [24000], channels: [1],
    maxOutputBytes: 4096, maxAudioSeconds: 10 };
  f.review(candidate, 'runtime', 'accepted', target);
  const authorization = f.save('voice-admin/publish.json', { schemaVersion: 'hephaera-media-promotion/v1', authorized: true,
    assetSha256: state.assetSha256, outputs: [candidate.output], target, authorizedBy: 'Fixture',
    reason: 'Synthetic lifecycle fixture', sourceEvidence: f.evidence });
  const result = f.promotion.promote({ ...stateOptions, authorization: authorization.path, validate: () => true });
  assert.equal(result.promotion, true);
  const [published] = result.runtimeOutputs;
  assert.equal(published.path, target.directory + '/000.wav');
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', published)), managed);
});

test('incomplete or malformed managed ownership fails closed for a direct recording', async t => {
  const f = fixture(t);
  const output = f.save('recordings/approved.wav', wav(.125));
  const selection = f.selection('recording', output);
  const state = f.lifecycle.statePath({ task, domain: 'VOICE', asset: 'incomplete', version: 'v1' });
  fs.mkdirSync(path.join(f.root, path.dirname(state)), { recursive: true });
  assert.throws(() => admit(f.root, performance, purpose, selection), /asset\.json|managed state/);
  f.save(state, { schemaVersion: 'broken' });
  assert.throws(() => admit(f.root, performance, purpose, selection), /asset identity|managed state/);
});
