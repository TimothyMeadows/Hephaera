'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { admit } = require('../commands/lib/performance-voice-handoff.cjs');
const { mediaEvidence } = require('./lib/model-review-fixture.cjs');

const task = 'voice-fixture', performance = 'performance-fixture', purpose = 'Synthetic dialogue-use checks';
const clock = { rate: 24000, length: '24' };
const managed = /VOICE-managed input requires the exact VOICE asset/;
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
  const voice = lib('voice-pipeline'), promotion = lib('media-pipeline-promotion');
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
  function cloneReferences() {
    const audio = save('sealed/reference.wav', wav(.75));
    const transcript = save('sealed/transcript.txt', 'Fictional reference transcript.');
    const sourceEvidence = save('sealed/source-evidence.json', { synthetic: true });
    const recordingRights = save('sealed/rights.json', { schemaVersion: 'bubo-voice-reference-rights/v1', task,
      owner: 'Fixture voice', audio, transcript, recordingRightsConfirmed: true });
    const consent = save('sealed/consent.json', { schemaVersion: 'bubo-voice-consent/v1', task,
      speaker: 'Fixture voice', audio, transcript, speakerRightsConfirmed: true, consentGranted: true,
      scope: 'local-voice-cloning', sourceEvidence });
    return { audio, transcript, rights: recordingRights, consent };
  }
  async function makeCandidate(kind, name, sample) {
    const cloned = kind === 'consented-cloning';
    const reference = cloned ? cloneReferences() : null;
    const backend = cloned ? 'qwen3-tts-base' : 'fixture-preset';
    const provider = cloned ? 'LOCAL' : 'CLOUD';
    const budget = { maximumOutputs: 1, maximumBytesPerOutput: 4096, maximumTotalBytes: 4096, maximumAudioSeconds: 10 };
    const speech = { language: 'english', preset: cloned ? null : 'fixture', expression: '' };
    let extra = {};
    if (cloned) {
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
      ...(cloned ? { negativePrompt: '', seed: 4, loopCandidate: false } : {}) };
    const localUse = cloned ? save('voice-admin/local-use.json', { schemaVersion: 'hephaera-voice-local-use/v1',
      task, purpose, scope: 'local-voice-cloning', references: [{ itemId: item.id, ...reference }],
      generationAllowed: false, sourceEvidence: evidence }) : undefined;
    const brief = save('voice-admin/' + name + '-brief.json', { schemaVersion: 'hephaera-voice-brief/v1',
      kind, purpose, provider, spatialization: '2d', loopIntent: false, ...(cloned ? { localUse } : {}),
      request: { rights, budget, items: [item], ...extra },
      technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 }
    });
    const staging = '.art-staging/custom-takes/' + name;
    const initialized = await coordinator.run(voice, ['init', '--root', root, '--task', task, '--asset', name,
      '--version', 'v1', '--brief', brief.path, '--staging-root', staging]);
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
  return { root, save, evidence, selection, makeCandidate, review, lifecycle, promotion };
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
  assert.throws(() => admit(f.root, performance, purpose, f.selection('VOICE', mutated, candidate.state)), /stale evidence/);
  const unrelated = f.save('recordings/approved.wav', wav(.125));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated)).output, unrelated);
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
  const protectedPaths = new Set(Object.values(candidate.reference).map(ref => path.resolve(f.root, ref.path)));
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (protectedPaths.has(path.resolve(file))) {
      opened.push(file);
      throw new Error('Synthetic clone source access attempted.');
    }
    return open(file, ...args);
  });
  for (const [request, expected] of requests)
    assert.throws(() => admit(f.root, performance, purpose, request), expected);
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
