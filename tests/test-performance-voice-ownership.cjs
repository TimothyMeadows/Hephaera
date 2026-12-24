'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { monitorPathReads, monitorDescriptorReads, observeMethod } = require('./lib/path-read-monitor.cjs');
const { admit, admitSnapshot, assertNoManagedVoiceMetadata, assertNoProtectedVoiceIdentity, assertNoProtectedVoiceReference,
  observePlaybackVoiceCustody } =
  require('../commands/lib/performance-voice-handoff.cjs');
const { admitBrief, admitDialogue, collect, collectPolicy, dialogueMetadataGuard, identity, importedSpeechSubject, locations,
  protectProducerMetadata, write: writePerformance } =
  require('../commands/lib/performance-pipeline.cjs');
const runtimeFiles = require('../commands/lib/bubo-runtime.cjs');
const { canonical } = runtimeFiles;
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const nativeOwnership = require('../commands/lib/performance-ownership.cjs');
const { checkSpeechResult, installedSpeech, isNativeTrack, retainSpeech, locations: inferenceLocations, MEDIA_STATE,
  SPEECH_BACKEND } = require('../commands/lib/performance-inference.cjs');
const { checkGnmResult, installedGnm } = require('../commands/lib/performance-gnm-inference.cjs');
const capturePreparation = require('../commands/lib/performance-prepare-capture.cjs');
const { latest } = require('../commands/lib/performance-release.cjs');
const { mediaEvidence, modelReceipt } = require('./lib/model-review-fixture.cjs');

const task = 'voice-fixture', performance = 'performance-fixture', purpose = 'Synthetic dialogue-use checks';
const clock = { rate: 24000, length: '24' };
const managed = /VOICE-managed input requires the exact VOICE asset/;
const protectedVoice = /protected VOICE cloning reference/;
const metadataOnly = { unavailable: true, reason: 'Synthetic lifecycle fixture only.' };

function wav(sample, frames = 24) {
  const result = Buffer.alloc(44 + frames * 4);
  result.write('RIFF'); result.writeUInt32LE(result.length - 8, 4); result.write('WAVEfmt ', 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(3, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(24000, 24); result.writeUInt32LE(96000, 28); result.writeUInt16LE(4, 32);
  result.writeUInt16LE(32, 34); result.write('data', 36); result.writeUInt32LE(result.length - 44, 40);
  result.writeFloatLE(sample, 44);
  return result;
}

// Domain-valid synthetic provenance exercises the actual read-only receiving path.
// These measurements describe the fixture samples and no provider was invoked.
function presetProvenance(root, save, prefix, selected, output, sample, frames, itemIndex = 0) {
  const { request } = selected;
  const item = request.items[itemIndex];
  const { voice } = item;
  const cloned = selected.kind === 'consented-cloning';
  const backend = cloned ? 'qwen3-tts-base' : 'qwen3-tts-customvoice';
  const sourceRevision = '1'.repeat(40), modelRevision = '2'.repeat(40);
  const files = ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors'].map((name, index) => ({
    path: name, sha256: String(index + 3).repeat(64), revision: modelRevision, license: 'fixture-only'
  }));
  const modelCatalog = save(prefix + '/catalog.json', { schemaVersion: 'bubo-media-catalog/v1',
    backends: [{ id: backend, files, source: { revision: sourceRevision, runtimeSourceFiles: [], adaptations: [] } }] });
  const sourceRequest = save(prefix + '/request.json', { schemaVersion: 'bubo-media-request/v1',
    backend, task, requestId: 'owned-preset-fixture', outputDirectory: path.posix.dirname(output.path), ...request });
  const media = { path: 'MEDIA.md', sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'MEDIA.md'))).digest('hex') };
  const hostContext = save(prefix + '/context.json', { schemaVersion: 'bubo-host-context/v1', projectRoot: root, task,
    policy: { purpose: 'local-media', pipeline: 'LOCAL', media } });
  const build = { sourceRevision, resourceCatalogSha256: '6'.repeat(64) };
  const measurements = { sampleRate: 24000, channels: 1, frames, peak: sample,
    rms: sample / Math.sqrt(frames), clippedFraction: 0, silentFraction: (frames - 1) / frames };
  const componentPrecisions = ['talker:bfloat16', 'speech-tokenizer:bfloat16', ...(cloned ? ['speaker-encoder:bfloat16'] : [])];
  const upstreamKeys = ['max_new_tokens', 'do_sample', 'temperature', 'top_k', 'top_p', 'repetition_penalty',
    'subtalker_dosample', 'subtalker_temperature', 'subtalker_top_k', 'subtalker_top_p'];
  const nativeSettings = save(prefix + '/settings.json', { protocol: 'bubo-voice-settings/v1', backend, sourceRevision,
    identities: { revision: modelRevision, modelType: cloned ? 'base' : 'custom_voice', modelSize: '1b7', configSha256: files[0].sha256,
      weightsSha256: files[1].sha256, speechTokenizerWeightsSha256: files[2].sha256,
      sourceRevision, sourceFiles: [], sourceAdaptations: [] },
    text: item.prompt, language: voice.language, preset: voice.preset, expression: voice.expression, sampling: voice.sampling,
    upstreamSampling: Object.fromEntries(Object.values(voice.sampling).map((value, index) => [upstreamKeys[index], value])),
    nonStreamingMode: true, attention: 'sdpa', normalization: false, actualOutputCount: 1, humanReview: 'pending', promotion: false,
    rng: { seed: item.seed, python: 'random.seed', numpy: 'numpy.random.seed', torch: 'torch.manual_seed',
      cuda: 'torch.cuda.manual_seed_all', torchInitialSeed: item.seed, cudaInitialSeeds: [item.seed],
      scope: 'per-item-process-rng', crossPlatformBitwiseReproducibility: false },
    termination: { reason: 'eos', eosObserved: true, eosTokenId: 2150, truncated: false, lengthCapReached: false,
      generatedTokens: 3, audioCodeFrames: 2, maximumNewTokens: voice.sampling.maximumNewTokens,
      observation: 'actual-talker-generate-sequences-before-wrapper-code-filter' },
    intrinsicDecoderClamp: { minimum: -1, maximum: 1, source: 'Qwen3TTSTokenizerV2Decoder.forward', preserved: true },
    componentPrecisions, measurements, reference: cloned ? {
      originalSha256: voice.reference.audio.sha256, transcriptSha256: voice.reference.transcript.sha256,
      rightsSha256: voice.reference.rights.sha256, consentSha256: voice.reference.consent.sha256,
      decoder: 'PyAV', decoderVersion: '19.0.2', externalDataReferences: false, denoise: false, trim: false,
      normalization: false, xVectorOnlyMode: false, sampleRate: 24000, channels: 1, sampleFormat: 'float32',
      sampleFormatConversion: 'libswresample planar float32 full-scale PCM conversion',
      downmix: 'arithmetic-mean-of-source-channels', resampling: 'libswresample-mono-float32-to24000Hz',
      decodedFile: 'reference-' + String(itemIndex).padStart(3, '0') + '.wav', decodedSha256: '8'.repeat(64), decodedPcmSha256: '9'.repeat(64),
      frames: 24000, sourceSampleRate: 24000, sourceChannels: 1, container: 'wav', codec: 'pcm_f32le',
      selfContainedDataReferences: 0, decoderLibraries: {} } : null,
    referencePrefixRemoval: cloned ? 'upstream-proportional-code-prefix' : null });
  const actual = { seed: item.seed, steps: null, guidance: null, scheduler: 'autoregressive-sampling', nativeMetadata: nativeSettings };
  const execution = { ...request.settings, componentPrecisions, modelVersion: modelRevision, linkedLibraryCommit: sourceRevision };
  const native = { schemaVersion: 'bubo-media-manifest/v1', status: 'generated-staged', backend, promotion: false,
    humanReview: 'pending', outputs: [{ id: item.id, ...output, bytes: wav(sample, frames).length,
      ...measurements, requested: item, actual }],
    hostContextSha256: hostContext.sha256, mediaPolicySha256: media.sha256, runtimeBuild: build,
    requestPath: sourceRequest.path, requestSha256: sourceRequest.sha256, requestedSettings: request.settings,
    actualSettings: execution, resourceCatalogSha256: build.resourceCatalogSha256, catalogSha256: modelCatalog.sha256,
    workerSourceSha256: '7'.repeat(64), unloaded: true, modelLoads: 1,
    cleanup: { mechanism: 'torch._C._cuda_clearCublasWorkspaces', allocatedBeforeWorkspaceClearBytes: 0,
      reservedBeforeWorkspaceClearBytes: 0, endingAllocatedBytes: 0, endingReservedBytes: 0 } };
  const nativeManifest = save(prefix + '/native.json', native);
  const nativeResult = save(prefix + '/result.json', { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2,
    status: 'succeeded', workflow: 'media', operation: 'generate', hostContextSha256: hostContext.sha256,
    runtime: build, data: native });
  const modelDigest = createHash('sha256').update(JSON.stringify(canonical(files.map(({ license, ...file }) => file)))).digest('hex');
  return {
    backend: { kind: 'local', provider: 'Fixture', capability: backend, toolVersion: sourceRevision },
    model: { name: backend, revision: modelRevision, digest: modelDigest, license: 'fixture-only' },
    workflow: { name: 'Synthetic fixture', revision: sourceRevision, digest: native.workerSourceSha256 },
    generation: { prompt: item.prompt, negativePrompt: metadataOnly, seed: item.seed, parameters: {
      nativeManifest, nativeResult, hostContext, sourceRequest, nativeSettings, modelCatalog,
      installation: request.installation, rights: request.rights, requested: item, actual, execution,
      runtime: { build, revision: sourceRevision, resourceCatalogSha256: build.resourceCatalogSha256 }
    } }
  };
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
  function selection(kind, output, state, selectedEvidence = evidence, playable = clock) {
    const take = kind === 'VOICE' ? { state, output } : { output, language: 'english', playable };
    return { kind, ...take, authorization: save('recordings/authorization-' + (++grantNumber) + '.json', {
      schemaVersion: 'hephaera-performance-dialogue-use/v1', task: performance, purpose, take,
      allowed: true, evidence: selectedEvidence
    }) };
  }
  function cloneReferences(shared) {
    const folder = shared.referenceFolder ?? 'sealed';
    function saveReference(name, value) {
      if (!shared.historicalRoot) return save(name, value);
      const { sha256 } = save(shared.historicalRoot + '/' + name, value);
      return { path: name, sha256 };
    }
    const audio = shared.audio ?? saveReference(folder + '/reference.wav', wav(.75));
    const transcript = shared.transcript ?? saveReference(folder + '/transcript.txt', 'Fictional reference transcript.');
    const sourceEvidence = shared.consentSource ?? saveReference(folder + '/source-evidence.json', { synthetic: true });
    const recordingRights = saveReference(folder + '/rights.json', { schemaVersion: 'bubo-voice-reference-rights/v1', task,
      owner: 'Fixture voice', audio, transcript, recordingRightsConfirmed: true });
    const consent = saveReference(folder + '/consent.json', { schemaVersion: 'bubo-voice-consent/v1', task,
      speaker: 'Fixture voice', audio, transcript, speakerRightsConfirmed: true, consentGranted: true,
      scope: 'local-voice-cloning', ...(!shared.anonymousConsent && { sourceEvidence }) });
    return { audio, transcript, rights: recordingRights, consent };
  }
  async function makeCandidate(kind, name, sample, shared = {}) {
    const cloned = kind === 'consented-cloning';
    const local = cloned || shared.native;
    const reference = cloned ? cloneReferences(shared) : null;
    const backend = cloned ? 'qwen3-tts-base' : local ? 'qwen3-tts-customvoice' : 'fixture-preset';
    const provider = local ? 'LOCAL' : 'CLOUD';
    const limit = shared.reviewable ? 64 * 1024 : 4096;
    const outputCount = shared.siblingSample === undefined ? 1 : 2;
    const budget = { maximumOutputs: outputCount, maximumBytesPerOutput: limit, maximumTotalBytes: outputCount * limit, maximumAudioSeconds: 10 };
    const speech = { language: shared.reviewable ? 'japanese' : 'english', preset: cloned ? null : local ? 'aiden' : 'fixture', expression: '' };
    let extra = {};
    if (local) {
      const licensePath = 'voice-admin/license.json';
      const licenseFile = save(shared.historicalRoot ? shared.historicalRoot + '/' + licensePath : licensePath,
        { schemaVersion: 'bubo-media-license-evidence/v1',
        accepted: true, backends: [backend], licenseIds: ['fixture-only'], ...shared.licenseDetails });
      const license = { path: licensePath, sha256: licenseFile.sha256 };
      const installation = shared.installation ?? save('voice-admin/installation.json', { schemaVersion: 'bubo-media-installation/v1',
        backend, licenses: [shared.license ?? license] });
      extra = { installation, settings: { device: 'cuda:0', precision: 'bfloat16', offload: 'none' } };
      if (shared.acceptanceApproval) extra.acceptance = { case: kind, kind: 'candidate', approval: shared.acceptanceApproval };
      budget.maximumPixels = 4096;
      speech.reference = reference;
      speech.sampling = { maximumNewTokens: 64, doSample: true, temperature: .9, topK: 50, topP: 1, repetitionPenalty: 1,
        subtalkerDoSample: true, subtalkerTemperature: .9, subtalkerTopK: 50, subtalkerTopP: 1 };
    }
    const item = { id: 'line', prompt: 'Fictional synthetic fixture.', voice: speech,
      ...(local ? { negativePrompt: '', seed: 4, loopCandidate: false } : {}) };
    const items = outputCount === 1 ? [item] : [item, { ...item, id: 'other-line', prompt: 'Independent synthetic line.', seed: 5 }];
    const localUse = cloned ? save(shared.localUsePath ?? ('voice-admin/' + name + '-local-use.json'), { schemaVersion: 'hephaera-voice-local-use/v1',
      task, purpose, scope: 'local-voice-cloning', references: items.map(item => ({ itemId: item.id, ...item.voice.reference })),
      generationAllowed: false, sourceEvidence: save('voice-admin/' + name + '-original-use-evidence.txt', 'Synthetic original-use evidence for ' + name) }) : undefined;
    const selectedRights = shared.native ? save('voice-admin/native-fixture-rights.json', { schemaVersion: 'bubo-media-rights/v1',
      task, owner: 'Synthetic fixture', promptRightsConfirmed: true, generationAllowed: true }) : rights;
    const selected = { schemaVersion: 'hephaera-voice-brief/v1',
      kind, purpose, provider, spatialization: '2d', loopIntent: false, ...(cloned ? { localUse } : {}),
      ...(shared.historicalRoot && { historicalRoot: shared.historicalRoot }),
      request: { rights: shared.promptRights ?? selectedRights, budget, items, ...extra },
      technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 }
    };
    const brief = save('voice-admin/' + name + '-brief.json', selected);
    const staging = shared.staging ?? '.art-staging/custom-takes/' + name;
    if (shared.legacyDeclaration) {
      // Reproduce retained state from before VOICE reserved lifecycle records.
      const { stateFile } = lifecycle.init({ root, task, domain: 'VOICE', modality: kind, asset: name, version: 'v1',
        brief: brief.path, stagingRoot: staging,
        referenceMapper: (ref, trail) => voice.mapReference(ref, trail, { document: 'brief', root, brief: selected }) });
      return { reference, stateFile, brief };
    }
    const initialized = await coordinator.run(voice, ['init', '--root', root, '--task', task, '--asset', name,
      '--version', 'v1', '--brief', brief.path, '--staging-root', staging]);
    if (shared.omitCloneProjection) {
      const { cloningUse, ...legacy } = lifecycle.loadHeader({ root, stateFile: initialized.stateFile }).asset;
      assert.ok(cloningUse);
      save(initialized.stateFile, legacy);
    }
    if (shared.pending) return { stateFile: initialized.stateFile, brief, staging };
    const frames = shared.reviewable ? 3840 : 24;
    const output = save(staging + '/dialogue.wav', wav(sample, frames));
    const neutral = { schemaVersion: 1, modality: 'voice',
      runId: name + '-fixture', createdAt: new Date().toISOString(),
      backend: { kind: cloned ? 'local' : 'cloud-session', provider: 'Fixture', capability: backend, toolVersion: metadataOnly },
      model: { name: backend, revision: metadataOnly, digest: metadataOnly, license: metadataOnly },
      workflow: { name: 'Synthetic fixture', revision: metadataOnly, digest: metadataOnly },
      generation: { prompt: item.prompt, negativePrompt: metadataOnly, parameters: {}, seed: metadataOnly },
      inputs: [{ description: 'Synthetic metadata', source: 'fixture', rights: 'fixture only', consent: 'not-applicable' }],
      outputs: [{ stagedPath: output.path, sha256: output.sha256, status: 'staged', runtimeTarget: metadataOnly }],
      runtime: { destination: metadataOnly, budgets: budget },
      review: { status: 'pending', reviewer: metadataOnly, reviewedAt: metadataOnly, notes: 'Fixture only' },
      ...(shared.reviewable ? presetProvenance(root, save, 'voice-admin/' + name, selected, output, sample, frames) : {})
    };
    const manifest = save('voice-admin/' + name + '-manifest.json', neutral);
    let sibling, siblingManifest;
    if (outputCount === 2) {
      sibling = save(staging + '/other-dialogue.wav', wav(shared.siblingSample, frames));
      siblingManifest = save('voice-admin/' + name + '-other-manifest.json', { ...neutral, runId: name + '-other-fixture',
        outputs: [{ ...neutral.outputs[0], stagedPath: sibling.path, sha256: sibling.sha256 }],
        ...presetProvenance(root, save, 'voice-admin/' + name + '-other', selected, sibling, shared.siblingSample, frames, 1) });
    }
    const stateFile = initialized.stateFile;
    lifecycle.recordCandidate({ root, stateFile, provider, origin: 'external-import',
      manifests: sibling ? [manifest.path, siblingManifest.path] : [manifest.path] });
    return { output, sibling, reference, stateFile, state: lifecycle.identity(root, stateFile), brief, manifest };
  }
  function review(candidate, kind, verdict, target) {
    const status = lifecycle.status({ root, stateFile: candidate.stateFile });
    const filename = 'voice-admin/review-' + kind + '-' + verdict + '.json';
    const base = { schemaVersion: 'hephaera-media-review/v2', kind, verdict, assetSha256: status.assetSha256,
      outputs: candidate.sibling ? [candidate.output, candidate.sibling] : [candidate.output],
      reviewer: 'fixture-reviewer', reason: 'Synthetic lifecycle decision', criteria: {},
      ...(target ? { target, engine: lifecycle.engineIdentity(root) } : {}) };
    const file = save(filename, mediaEvidence(root, filename, 'VOICE', base));
    lifecycle.recordReview({ root, stateFile: candidate.stateFile, review: file.path });
  }
  async function acceptPreset(candidate) {
    const options = ['--root', root, '--state', candidate.stateFile];
    const technical = await coordinator.run(voice, ['validate', ...options]);
    assert.equal(technical.status, 'passed');
    const base = { schemaVersion: 'hephaera-media-review/v2', kind: 'content', verdict: 'accepted',
      assetSha256: lifecycle.status({ root, stateFile: candidate.stateFile }).assetSha256,
      outputs: candidate.sibling ? [candidate.output, candidate.sibling] : [candidate.output],
      reviewer: 'fixture-reviewer', reason: 'Synthetic review decision for lifecycle verification',
      criteria: { listenedEntireOutput: true, spokenTextReviewed: true, pronunciationReviewed: true,
        artifactsAcceptable: true, presetOrReferenceMatchReviewed: true } };
    const reviewName = 'voice-admin/content-' + candidate.stateFile.split('/').slice(-3, -1).join('-') + '.json';
    const content = save(reviewName, mediaEvidence(root, reviewName, 'VOICE', base));
    const reviewed = await coordinator.run(voice, ['review', ...options, '--review', content.path]);
    assert.equal(reviewed.verdict, 'accepted');
    return { technical: technical.report, content };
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
  const revise = candidate => coordinator.run(voice, ['revise', '--root', root, '--state', candidate.stateFile,
    '--version', 'v2', '--brief', candidate.brief.path]);
  return { root, save, evidence, selection, makeCandidate, review, acceptPreset, lifecycle, promotion, interrupt, revise,
    runVoice: options => coordinator.run(voice, options) };
}

function monitorProtectedReads(t, root, references) {
  const paths = new Set(references.map(ref => path.resolve(root, ref.path)));
  const opened = [];
  monitorPathReads(t, file => {
    if (paths.has(file)) {
      opened.push(file);
      throw new Error('Synthetic clone source access attempted.');
    }
  });
  return opened;
}

for (const cloned of [false, true]) test(cloned
  ? 'issued clone output headers and provenance retain original descriptors without opening clone sources'
  : 'issued VOICE headers, lifecycle events and technical provenance retain their descriptors through performance admission', async t => {
  const { withContactReadGuard } = require('../commands/lib/performance-pipeline.cjs');
  const f = fixture(t);
  const candidate = await f.makeCandidate(cloned ? 'consented-cloning' : 'preset-speech',
    cloned ? 'issued-clone' : 'issued-preset', .25, { native:true, reviewable:true });
  const approved = await f.acceptPreset(candidate);
  const selection = f.selection('VOICE', candidate.output, candidate.state);
  const privateFiles = new Set();
  if (cloned) {
    const grant = JSON.parse(fs.readFileSync(path.join(f.root, selection.authorization.path)));
    selection.authorization = f.save(selection.authorization.path, { ...grant, scope: 'cloned-output-facial-performance',
      expiresAt: new Date(Date.now() + 900000).toISOString() });
    const { asset } = f.lifecycle.loadHeader({ root: f.root, stateFile: candidate.stateFile });
    for (const file of asset.cloningUse.files) privateFiles.add(path.join(f.root, file.path));
  }
  const neutral = JSON.parse(fs.readFileSync(path.join(f.root, candidate.manifest.path)));
  const inputs = ['VOICE.md', 'MEDIA.md', candidate.output.path, candidate.state.path, candidate.brief.path, candidate.manifest.path, neutral.generation.parameters.nativeManifest.path,
    approved.technical.path, path.posix.dirname(candidate.state.path) + '/events/000001.json'];
  const indexed = new Map(inputs.map(name => [name, fs.statSync(path.join(f.root, name), {bigint:true})]));
  const watched = new Map(inputs.map(name => [path.join(f.root, name), name]));
  const opened = new Map(), reads = new Set();
  const {openSync, fstatSync, readSync, readFileSync, closeSync} = fs;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    assert.ok(!privateFiles.has(file), 'Clone output admission cannot open any declared clone input.');
    const fd = openSync(file, ...args);
    if (watched.has(file)) opened.set(fd, {name:watched.get(file), verified:false});
    return fd;
  });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const stat = fstatSync(fd, options), item = opened.get(fd);
    if (item && options?.bigint) {
      const issued = indexed.get(item.name);
      for (const key of ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'])
        assert.equal(stat[key], issued[key]);
      item.verified = true;
    }
    return stat;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const item = opened.get(fd);
    if (item) {
      assert.ok(item.verified, 'Missing original VOICE descriptor before reading ' + item.name);
      reads.add(item.name);
    }
    return readSync(fd, ...args);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.ok(!privateFiles.has(file), 'Clone output admission cannot read any declared clone input.');
    assert.ok(!watched.has(file), 'Selected provenance requires its original descriptor on every body read.');
    return readFileSync(file, ...args);
  });
  t.mock.method(fs, 'closeSync', fd => { opened.delete(fd); return closeSync(fd); });
  const check = ref => indexed.get(typeof ref === 'string' ? ref : ref.path);
  const handoff = withContactReadGuard(f.root, check, () => admit(f.root, performance, purpose, selection));
  assert.deepEqual(handoff.output, candidate.output);
  assert.deepEqual(reads, new Set(inputs));
});

test('nested provenance scopes retain the outer descriptor only for its selected project file', () => {
  const {withEvidenceReadOptions, evidenceReadOptions} = require('../commands/lib/media-audio-evidence.cjs');
  const first = {expectedFile:{ino:1n}}, second = {expectedFile:{ino:2n}};
  const original = {singleLink:true};
  const scope = (file, selected) => (_root, ref, options) => ref === file ? selected : options;
  withEvidenceReadOptions('project-a', scope('asset.json', first), () =>
    withEvidenceReadOptions('project-a', scope('native.json', second), () => {
      assert.equal(evidenceReadOptions('project-a', 'asset.json', original), first);
      assert.equal(evidenceReadOptions('project-a', 'native.json', original), second);
      assert.equal(evidenceReadOptions('project-a', 'other.json', original), original);
      assert.equal(evidenceReadOptions('project-b', 'asset.json', original), original);
    }));
  assert.equal(evidenceReadOptions('project-a', 'asset.json', original), original);
});

test('a selected reviewed VOICE take is bounded before its WAV can be opened', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'bounded-reviewed-take', .25, { native: true, reviewable: true });
  await f.acceptPreset(candidate);
  const selection = f.selection('VOICE', candidate.output, candidate.state);
  const bytes = fs.statSync(path.join(f.root, candidate.output.path)).size;
  const opened = monitorProtectedReads(t, f.root, [candidate.output]);
  assert.throws(() => admit(f.root, performance, purpose, selection, bytes - 1), /VOICE WAV exceeds its byte bound/);
  assert.deepEqual(opened, []);
});

test('the private-input read monitor catches explicit opens and direct UTF-8 path reads', t => {
  const target = __filename;
  const opened = monitorProtectedReads(t, path.dirname(target), [{ path: path.basename(target) }]);
  assert.throws(() => fs.openSync(target, 'r'), /Synthetic clone source access attempted/);
  assert.throws(() => fs.readFileSync(target, 'utf8'), /Synthetic clone source access attempted/);
  assert.deepEqual(opened, [target, target]);
});

for (const selectedIndex of [0, 1]) test(`a reviewed VOICE batch hands off take ${selectedIndex + 1} without reading a sibling WAV or metadata copy`, async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'reviewed-take-batch', .25,
    { native: true, reviewable: true, siblingSample: .375 });
  const { output, sibling, state } = candidate;
  const inventory = [output, sibling];
  const selected = inventory[selectedIndex], unselected = inventory[1 - selectedIndex];
  const approved = await f.acceptPreset(candidate);
  const approvedTechnical = JSON.parse(fs.readFileSync(path.resolve(f.root, approved.technical.path)));
  const approvedContent = JSON.parse(fs.readFileSync(path.resolve(f.root, approved.content.path)));
  assert.deepEqual(approvedTechnical.outputs, inventory);
  assert.deepEqual(approvedContent.outputs, inventory);
  const lifecycle = f.lifecycle.load({ root: f.root, stateFile: candidate.stateFile });
  const [technicalEvent, contentEvent] = lifecycle.events.slice(-2);
  assert.equal(technicalEvent.kind, 'technical');
  assert.equal(contentEvent.kind, 'review');
  const eventPath = event => lifecycle.directory + '/events/' + String(event.sequence).padStart(6, '0') + '.json';
  const technicalPath = eventPath(technicalEvent), contentPath = eventPath(contentEvent);
  const eventFiles = [technicalPath, contentPath].map(file => path.resolve(f.root, file));
  const originalEvents = eventFiles.map(file => fs.readFileSync(file));
  const alias = f.save('recordings/unselected-output-metadata.json', wav(selectedIndex === 0 ? .375 : .25, 3840));
  assert.equal(alias.sha256, unselected.sha256);
  const siblingPaths = [unselected, alias].map(ref => path.resolve(f.root, ref.path));
  const siblingStats = siblingPaths.map(file => fs.statSync(file, { bigint: true }));
  const selectedPath = path.resolve(f.root, selected.path), selectedStat = fs.statSync(selectedPath, { bigint: true });
  const pathReads = [], descriptorReads = [];
  let selectedReads = 0;
  monitorPathReads(t, file => { if (siblingPaths.includes(file)) pathReads.push(file); });
  monitorDescriptorReads(t, fd => {
    const stat = fs.fstatSync(fd, { bigint: true });
    const matches = identity => identity.dev === stat.dev && identity.ino === stat.ino;
    if (siblingStats.some(matches)) descriptorReads.push(fd);
    if (matches(selectedStat)) selectedReads++;
  });
  const allowed = f.selection('VOICE', selected, state);
  const producer = inferenceLocations('earlier-speech');
  const attempt = producer.output + '/audio2face/attempts/' + '1'.repeat(32);
  const track = f.save(attempt + '/speech-track.json', { schemaVersion: 'bubo-face-track/v1', fixture: true });
  const nativeReceipt = f.save(attempt + '/receipt.json', { track, original: unselected });
  const speech = { wav: unselected, clock, playableStart: '0', playableEnd: clock.length,
    installation: f.save('tools/earlier-speech-install.json', { schemaVersion: 'bubo-audio2face-installation/v1', files: [] }),
    map: f.save('tools/earlier-speech-map.json', {}), authorization: f.save('test-performance/earlier-speech-use.json', {}),
    terms: f.save('test-performance/earlier-speech-policy.json', {}) };
  const requestId = 'perf-12345678-1234-4234-a234-123456789abc';
  const dispatch = producer.host + '/dispatch/' + requestId;
  const request = f.save(dispatch + '/request.json', { schemaVersion: 'bubo-performance-request/v1', operation: 'speech', requestId, speech });
  const protectedContext = f.save(dispatch + '/bubo-host/12345678-1234-4234-a234-123456789abc/host-context.json',
    { schemaVersion: 'bubo-host-context/v1', task: producer.task, projectRoot: f.root, policy: { pipeline: 'LOCAL' },
      roots: { state: producer.output, mediaState: MEDIA_STATE },
      references: [...[request, unselected, speech.installation, speech.map].map(ref => ({ ...ref, kind: 'input' })),
        ...[speech.authorization, speech.terms].map(ref => ({ ...ref, kind: 'rights' }))] });
  const pinned = { apiVersion: 2, revision: '2'.repeat(40), resourceCatalogSha256: '3'.repeat(64) };
  const result = f.save(dispatch + '/speech-result.json', { operation: 'speech', stage: 'inferred-track', requestId,
    evidence: nativeReceipt, track, pinned, qualified: false });
  retainSpeech((_root, name, value) => f.save(name, value), f.root, { evidence: nativeReceipt, track },
    { requestId, requestRef: request }, { contextFile: protectedContext.path, hostContextSha256: protectedContext.sha256 }, pinned, result);
  const first = admit(f.root, performance, purpose, allowed, undefined, dialogueMetadataGuard(f.root, selected));
  assert.deepEqual(first.output, selected);
  assert.deepEqual(first.references.filter(ref => ref.kind === 'review').map(ref => ref.file),
    [state, candidate.brief, approved.technical, approved.content, approvedContent.sourceEvidence]);
  assert.ok(selectedReads > 0, 'the granted output is verified through its actual descriptor');
  const grant = path.resolve(f.root, allowed.authorization.path);
  const selectedBytes = fs.readFileSync(selectedPath);
  const grantBytes = fs.readFileSync(grant);
  for (const [review, mutation] of [
    ['technical', 'omission'], ['technical', 'substitution'], ['content', 'omission'], ['content', 'substitution']
  ]) await t.test(review + ' sibling ' + mutation, () => {
    function changeSibling(items) {
      assert.deepEqual(items.map(({ path, sha256 }) => ({ path, sha256 })), inventory);
      if (mutation === 'omission') return items.filter(item => item.path !== unselected.path);
      assert.notEqual(selected.sha256, unselected.sha256);
      return items.map(item => item.path === unselected.path ? { ...item, sha256: selected.sha256 } : item);
    }
    const name = 'voice-admin/batch-' + review + '-' + mutation + '.json';
    try {
      if (review === 'technical') {
        const evidence = f.save(name, { ...approvedTechnical, measurements: changeSibling(approvedTechnical.measurements) });
        const event = f.save(technicalPath, { ...technicalEvent, data: { ...technicalEvent.data, evidence } });
        f.save(contentPath, { ...contentEvent, previousSha256: event.sha256 });
      } else {
        const altered = mediaEvidence(f.root, name, 'VOICE', { ...approvedContent, outputs: changeSibling(approvedContent.outputs) });
        const evidence = f.save(name, altered);
        const previousSource = contentEvent.data.sourceEvidence;
        const references = contentEvent.data.references.map(ref => ref.path === previousSource.path ? altered.sourceEvidence : ref);
        f.save(contentPath, { ...contentEvent, data: { ...contentEvent.data, evidence, sourceEvidence: altered.sourceEvidence, references } });
      }
      const rejected = review === 'technical' ? /Current VOICE technical report/ : /VOICE reviewed output set/;
      assert.throws(() => admit(f.root, performance, purpose, allowed), rejected);
      assert.deepEqual(pathReads, []);
      assert.deepEqual(descriptorReads, []);
      assert.deepEqual(fs.readFileSync(grant), grantBytes);
      assert.deepEqual(fs.readFileSync(selectedPath), selectedBytes);
    } finally {
      eventFiles.forEach((file, index) => fs.writeFileSync(file, originalEvents[index]));
    }
  });
  assert.deepEqual(admit(f.root, performance, purpose, allowed), first);
  assert.throws(() => admit(f.root, performance, purpose, { ...allowed, output: unselected }), /Dialogue-use grant/);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('VOICE', selected, state, alias)), /VOICE audio output cannot supply/);
  assert.throws(() => protectProducerMetadata(f.root, alias), /managed VOICE output/);
  assert.throws(() => protectProducerMetadata(f.root, alias.path), /path-only metadata input could be a managed VOICE output/);
  assert.doesNotThrow(() => protectProducerMetadata(f.root, candidate.brief.path));
  assert.deepEqual(eventFiles.map(file => fs.readFileSync(file)), originalEvents);
  assert.deepEqual(pathReads, []);
  assert.deepEqual(descriptorReads, []);
});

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
  const unrelated = f.save('recordings/approved.wav', wav(.125, 25));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated, undefined, undefined,
    { rate: 24000, length: '25' })).output, unrelated);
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
  const sameSize = f.save('recordings/same-size.wav', wav(.125));
  const unrelated = f.save('recordings/unrelated.wav', wav(.125, 25));
  const opened = monitorProtectedReads(t, f.root, [leftover]);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', leftover)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', sameSize)), managed);
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated, undefined, undefined,
    { rate: 24000, length: '25' })).output, unrelated);
  assert.deepEqual(opened, []);
});

test('a recorded VOICE output identity distinguishes unrelated same-size recordings without opening the producer WAV', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'identified-producer', .375);
  const copy = f.save('recordings/copied-producer.wav', wav(.375));
  const unrelated = f.save('recordings/same-size-independent.wav', wav(.125));
  assert.equal(copy.sha256, candidate.output.sha256);
  assert.equal(fs.statSync(path.join(f.root, unrelated.path)).size, fs.statSync(path.join(f.root, candidate.output.path)).size);
  const opened = monitorProtectedReads(t, f.root, [candidate.output]);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copy)), managed);
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated)).output, unrelated);
  assert.deepEqual(opened, []);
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

test('recorded dialogue requires exact WAV and chunk identifiers', t => {
  const f = fixture(t);
  const valid = f.save('recordings/valid-identifiers.wav', wav(.125));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', valid)).output, valid);
  for (const [id, offset, expected] of [
    ['riff', 0, /complete RIFF\/WAVE file/],
    ['wave', 8, /complete RIFF\/WAVE file/],
    ['fmt', 12, /WAV format must precede sample data/],
    ['data', 36, /missing a format or data chunk/]
  ]) {
    const malformed = wav(.125);
    malformed[offset] |= 0x80;
    const recording = f.save('recordings/invalid-' + id + '.wav', malformed);
    assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', recording)), expected, id);
  }
});

test('recorded PCM dialogue declares its format before sample data', t => {
  const f = fixture(t);
  const pcm = wav(0);
  pcm.writeUInt16LE(1, 20);
  pcm.writeInt32LE(0x40000000, 44);
  const ordered = f.save('recordings/ordered-pcm.wav', pcm);
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', ordered)).output, ordered);
  const swapped = Buffer.concat([pcm.subarray(0, 12), pcm.subarray(36), pcm.subarray(12, 36)]);
  const malformed = f.save('recordings/data-first-pcm.wav', swapped);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', malformed)),
    /WAV format must precede sample data/);
});

test('native cloning consent evidence, reference audio and their exact copies stay unopened', async t => {
  const f = fixture(t);
  const consentSource = f.save('sealed/consent-recording.wav', wav(.25));
  const clone = await f.makeCandidate('consented-cloning', 'consent-recording', .375, { consentSource });
  const consentCopy = f.save('recordings/copied-consent.wav', wav(.25));
  const audioCopy = f.save('recordings/copied-reference.wav', fs.readFileSync(path.join(f.root, clone.reference.audio.path)));
  assert.equal(consentCopy.sha256, consentSource.sha256);
  assert.equal(audioCopy.sha256, clone.reference.audio.sha256);
  const forbidden = [consentSource, consentCopy, clone.reference.audio, audioCopy];
  const opened = monitorProtectedReads(t, f.root, [...Object.values(clone.reference), ...forbidden]);
  for (const ref of forbidden) {
    const selection = f.selection('recording', ref);
    assert.throws(() => admit(f.root, performance, purpose, selection), managed);
  }
  const unrelated = f.save('recordings/independent.wav', wav(.125));
  assert.deepEqual(admit(f.root, performance, purpose, f.selection('recording', unrelated)).output, unrelated);
  assert.deepEqual(opened, []);
  const { asset } = f.lifecycle.load({ root: f.root, stateFile: clone.stateFile });
  assert.deepEqual(asset.cloningConsentSources, [{ itemId: 'line', consent: clone.reference.consent, sourceEvidence: consentSource }]);
  assert.ok(asset.references.some(ref => ref.path === consentSource.path && ref.sha256 === consentSource.sha256));
});

test('legacy consent recordings remain unopened until VOICE indexes its exact consent source', async t => {
  const f = fixture(t);
  const preset = await f.makeCandidate('preset-speech', 'index-recovery-preset', .625);
  const presetState = f.lifecycle.load({ root: f.root, stateFile: preset.stateFile });
  const event = f.lifecycle.identity(f.root, presetState.directory + '/events/000001.json');
  const target = 'assets/recordings/claimed-after-index';
  const claim = f.save('.hephaera/.cache/media-promotions/claims/' + 'b'.repeat(64) + '.json', {
    schemaVersion: 'hephaera-media-target-claim/v1', state: preset.state, target: { directory: target }
  });
  const claimed = f.selection('recording', f.save(target + '/recording.wav', wav(.875)));
  const source = f.save('sealed/legacy-consent.wav', wav(.25));
  const old = await f.makeCandidate('consented-cloning', 'legacy-consent-source', .375, { consentSource: source, legacyDeclaration: true });
  const original = f.lifecycle.load({ root: f.root, stateFile: old.stateFile });
  assert.equal(original.asset.cloningConsentSources, undefined);
  const copied = f.save('recordings/legacy-consent-copy.wav', wav(.25));
  const independent = f.save('recordings/independent-after-consent-index.wav', wav(.5));
  assert.equal(copied.sha256, source.sha256);
  const model = f.save('model/actor.glb', 'Synthetic model');
  const rights = f.save('model/use-rights.json', {
    schemaVersion: 'hephaera-performance-model-use/v1', task: performance, asset: 'actor',
    model, purpose, allowed: true, evidence: copied
  });
  const brief = f.save('model/brief.json', {
    schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', model, rights, purpose,
    recipe: model, acceptance: {}, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 }
  });
  const receive = () => admitBrief(f.root, brief, {task: performance, asset: 'actor', version: 'v1'}, 'init');
  const requests = [source, copied, independent].map(ref => f.selection('recording', ref));
  const monitored = [...Object.values(old.reference), source, copied, independent];
  const earlier = monitorProtectedReads(t, f.root, [...monitored, event, claim]);
  for (const request of requests)
    assert.throws(() => admit(f.root, performance, purpose, request), /Cannot establish recording ownership for retained VOICE consent evidence/);
  assert.throws(receive, /Cannot establish performance evidence ownership for retained VOICE consent evidence/);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, independent),
    /Cannot establish performance evidence ownership for retained VOICE consent evidence/);
  assert.deepEqual(earlier, []);
  t.mock.restoreAll();
  const indexed = await f.revise(old);
  const newState = f.lifecycle.load({ root: f.root, stateFile: indexed.stateFile });
  assert.deepEqual(newState.asset.parent, original.identity);
  assert.deepEqual(newState.asset.cloningConsentSources,
    [{ itemId: 'line', consent: old.reference.consent, sourceEvidence: source }]);
  assert.equal(f.lifecycle.identity(f.root, old.stateFile).sha256, original.identity.sha256);
  const later = monitorProtectedReads(t, f.root, monitored.slice(0, -1));
  for (const request of requests.slice(0, -1)) assert.throws(() => admit(f.root, performance, purpose, request), managed);
  assert.throws(receive, /Dialogue audio cannot supply authorization or supporting metadata/);
  assert.doesNotThrow(() => assertNoProtectedVoiceReference(f.root, independent));
  assert.deepEqual(admit(f.root, performance, purpose, requests.at(-1)).output, independent);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', preset.output)), managed);
  assert.throws(() => admit(f.root, performance, purpose, claimed), managed);
  assert.deepEqual(later, []);
});

test('unindexed consent blocks reads of lifecycle events and promotion claims in both intake modes', async t => {
  for (const role of ['event', 'claim']) await t.test(role, async phase => {
    const f = fixture(phase);
    const preset = await f.makeCandidate('preset-speech', 'retained-lifecycle', .25);
    const state = f.lifecycle.load({ root: f.root, stateFile: preset.stateFile });
    const event = f.lifecycle.identity(f.root, state.directory + '/events/000001.json');
    const claim = f.save('.hephaera/.cache/media-promotions/claims/' + 'a'.repeat(64) + '.json', {
      schemaVersion: 'hephaera-media-target-claim/v1', state: preset.state,
      target: { directory: 'assets/recordings/retained-lifecycle' }
    });
    const consentSource = role === 'event' ? event : claim;
    const previous = await f.makeCandidate('consented-cloning', 'legacy-consent-overlap', .375,
      { consentSource, legacyDeclaration: true });
    const historical = f.lifecycle.load({ root: f.root, stateFile: previous.stateFile });
    assert.equal(historical.asset.cloningConsentSources, undefined);
    assert.equal(fs.statSync(path.join(f.root, consentSource.path)).nlink, 1);
    const independent = f.save('recordings/unrelated-to-consent.wav', wav(.125));
    const request = f.selection('recording', independent);

    const monitored = new Set([event, claim].map(ref => path.join(f.root, ref.path)));
    const opened = [], read = [], direct = [], descriptors = new Set();
    const open = fs.openSync, close = fs.closeSync;
    phase.mock.method(fs, 'openSync', (filename, ...args) => {
      const fd = open(filename, ...args);
      if (typeof filename === 'string' && monitored.has(path.resolve(filename))) {
        descriptors.add(fd);
        opened.push(filename);
      }
      return fd;
    });
    phase.mock.method(fs, 'closeSync', fd => {
      close(fd);
      descriptors.delete(fd);
    });
    monitorDescriptorReads(phase, fd => {
      if (descriptors.has(fd)) read.push(fd);
    }, file => {
      if (monitored.has(file)) direct.push(file);
    });
    assert.throws(() => admit(f.root, performance, purpose, request),
      /Cannot establish recording ownership for retained VOICE consent evidence/);
    assert.throws(() => assertNoProtectedVoiceReference(f.root, independent),
      /Cannot establish performance evidence ownership for retained VOICE consent evidence/);
    assert.deepEqual({ opened, read, direct, boundDescriptors: descriptors.size },
      { opened: [], read: [], direct: [], boundDescriptors: 0 });
  });
});

test('anonymous, stale and linked legacy consent sources never open during receiving', async t => {
  for (const condition of ['anonymous source', 'missing source', 'stale source identity', 'changed consent document', 'hard-linked source']) {
    await t.test(condition, async sub => {
      const f = fixture(sub);
      const source = f.save('private/legacy-source.json', { synthetic: 'consent evidence' });
      const candidate = await f.makeCandidate('consented-cloning', 'legacy-consent', .375,
        { consentSource: source, legacyDeclaration: true, anonymousConsent: condition === 'anonymous source' });
      const independent = f.save('recordings/independent.wav', wav(.125));
      const fullPath = ref => path.join(f.root, ref.path);
      const consent = candidate.reference.consent;
      const monitored = [source, independent, ...Object.values(candidate.reference)];
      if (condition === 'anonymous source') {
        const physical = fs.readFileSync(fullPath(consent));
        const asset = f.lifecycle.load({ root: f.root, stateFile: candidate.stateFile }).asset;
        assert.equal(asset.references.find(ref => ref.path === consent.path).sha256, consent.sha256);
        assert.equal(createHash('sha256').update(physical).digest('hex'), consent.sha256);
        assert.equal(JSON.parse(physical).sourceEvidence, undefined);
      }
      if (condition === 'changed consent document') {
        const current = JSON.parse(fs.readFileSync(fullPath(consent), 'utf8'));
        current.scope = 'unrelated';
        fs.writeFileSync(fullPath(consent), JSON.stringify(current));
      }
      if (condition === 'missing source') {
        fs.unlinkSync(fullPath(source));
        assert.equal(fs.existsSync(fullPath(source)), false);
      }
      if (condition === 'stale source identity') fs.appendFileSync(fullPath(source), ' ');
      if (condition === 'hard-linked source') {
        const alias = { path: 'private/legacy-alias.json' };
        fs.linkSync(fullPath(source), fullPath(alias));
        assert.equal(fs.statSync(fullPath(source)).nlink, 2);
        monitored.push(alias);
      }
      const opened = monitorProtectedReads(sub, f.root, monitored);
      assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', independent)),
        /Cannot establish recording ownership for retained VOICE consent evidence/);
      assert.throws(() => assertNoProtectedVoiceReference(f.root, independent),
        /Cannot establish performance evidence ownership for retained VOICE consent evidence/);
      assert.deepEqual(opened, []);
    });
  }
});

test('case-distinct historical consent roots require separately indexed exact sources', async t => {
  const f = fixture(t);
  const firstRoot = 'historical/Take', secondRoot = 'historical/take';
  f.save(firstRoot + '/case-probe', 'case sensitivity');
  if (fs.existsSync(path.join(f.root, secondRoot, 'case-probe'))) {
    t.skip('The fixture filesystem folds path case.');
    return;
  }
  const previous = await f.makeCandidate('consented-cloning', 'historical-unindexed', .375,
    { historicalRoot: firstRoot, legacyDeclaration: true });
  const other = await f.makeCandidate('consented-cloning', 'historical-indexed-other', .375,
    { historicalRoot: secondRoot, pending: true });
  const otherState = f.lifecycle.load({ root: f.root, stateFile: other.stateFile });
  const otherConsent = otherState.asset.cloningConsentSources[0].consent;
  assert.equal(otherConsent.sha256, previous.reference.consent.sha256);
  assert.equal(otherConsent.path, secondRoot + '/' + previous.reference.consent.path);
  const unrelated = f.save('recordings/independent-case.wav', wav(.125));
  const request = f.selection('recording', unrelated);
  const opened = monitorProtectedReads(t, f.root, [unrelated]);
  assert.throws(() => admit(f.root, performance, purpose, request),
    /Cannot establish recording ownership for retained VOICE consent evidence/);
  assert.deepEqual(opened, []);
  t.mock.restoreAll();
  const repaired = await f.revise(previous);
  const repairedState = f.lifecycle.load({ root: f.root, stateFile: repaired.stateFile });
  const repairedConsent = repairedState.asset.cloningConsentSources[0].consent;
  assert.equal(repairedConsent.path, firstRoot + '/' + previous.reference.consent.path);
  assert.equal(repairedConsent.sha256, otherConsent.sha256);
  assert.deepEqual(admit(f.root, performance, purpose, request).output, unrelated);
});
test('pending VOICE ownership rejects a hard-linked cloning WAV without opening either name', async t => {
  const f = fixture(t);
  const clone = await f.makeCandidate('consented-cloning', 'private-pending-link', .375);
  const pending = await f.makeCandidate('preset-speech', 'pending-link', .25, { pending: true });
  const alias = pending.staging + '/sound.wav';
  fs.mkdirSync(path.dirname(path.resolve(f.root, alias)), { recursive: true });
  fs.linkSync(path.resolve(f.root, clone.reference.audio.path), path.resolve(f.root, alias));
  const unrelated = f.save('recordings/approved.wav', wav(.125));
  const request = f.selection('recording', unrelated);
  const opened = monitorProtectedReads(t, f.root, [...Object.values(clone.reference), { path: alias }]);
  assert.throws(() => admit(f.root, performance, purpose, request), /VOICE WAV requires a regular single-link file/);
  assert.deepEqual(opened, []);
});

test('an offered copy of protected cloning audio is denied before pending VOICE WAVs are opened', async t => {
  const f = fixture(t);
  const clone = await f.makeCandidate('consented-cloning', 'private-copied-wav', .375);
  const pending = await f.makeCandidate('preset-speech', 'pending-protected-copy', .25, { pending: true });
  const original = path.resolve(f.root, clone.reference.audio.path);
  const pendingCopy = f.save(pending.staging + '/copy.wav', fs.readFileSync(original));
  const offeredCopy = f.save('recordings/offered.wav', fs.readFileSync(original));
  assert.equal(pendingCopy.sha256, clone.reference.audio.sha256);
  assert.equal(offeredCopy.sha256, clone.reference.audio.sha256);
  for (const ref of [pendingCopy, offeredCopy]) assert.equal(fs.statSync(path.resolve(f.root, ref.path)).nlink, 1);
  const selection = f.selection('recording', offeredCopy);
  const opened = monitorProtectedReads(t, f.root, [...Object.values(clone.reference), pendingCopy, offeredCopy]);
  assert.throws(() => admit(f.root, performance, purpose, selection), managed);
  assert.deepEqual(opened, []);
});

test('recording custody compares retained identities and pending sizes without opening other takes', async t => {
  const f = fixture(t);
  const known = await f.makeCandidate('preset-speech', 'known-private-output', .25);
  const pending = await f.makeCandidate('preset-speech', 'unknown-private-output', .5, { pending: true });
  const unrecorded = f.save(pending.staging + '/unknown.wav', wav(.5));
  const copied = f.save('recordings/copied.wav', wav(.25));
  const ambiguous = f.save('recordings/ambiguous.wav', wav(.625));
  const approved = f.save('recordings/unrelated-longer.wav', wav(.125, 36));
  const opened = monitorProtectedReads(t, f.root, [known.output, unrecorded, copied, ambiguous]);
  assert.equal(known.output.sha256, copied.sha256);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', copied)), managed);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', ambiguous)), managed);
  const selection = f.selection('recording', approved, undefined, undefined, { rate: 24000, length: '36' });
  assert.deepEqual(admit(f.root, performance, purpose, selection).output, approved);
  assert.deepEqual(opened, []);
});

test('dialogue use refuses the selected WAV and copies as grant or supporting evidence', t => {
  const f = fixture(t);
  const audio = f.save('recordings/authorized.wav', wav(.125));
  const copy = f.save('recordings/copied.json', wav(.125));
  const selection = f.selection('recording', audio);
  const support = [audio, copy].map(ref => f.selection('recording', audio, undefined, ref));
  const names = new Set([audio, copy].map(ref => path.resolve(f.root, ref.path)));
  const opened = [];
  monitorPathReads(t, file => { if (names.has(file)) opened.push(file); });
  for (const authorization of [audio, copy])
    assert.throws(() => admit(f.root, performance, purpose, { ...selection, authorization }), /Dialogue audio cannot supply/);
  for (const request of support) assert.throws(() => admit(f.root, performance, purpose, request), /Dialogue audio cannot supply/);
  assert.deepEqual(opened, []);
  assert.deepEqual(admit(f.root, performance, purpose, selection).output, audio);
  assert.ok(opened.length > 0);
});

test('direct recording rejects a private hard link substituted at descriptor open without reading it', async t => {
  const f = fixture(t);
  const clone = await f.makeCandidate('consented-cloning', 'private-replacement', .375);
  const approved = f.save('recordings/approved.wav', wav(.125));
  const request = f.selection('recording', approved);
  const target = path.resolve(f.root, approved.path);
  const cloneWav = path.resolve(f.root, clone.reference.audio.path);
  const open = fs.openSync, close = fs.closeSync;
  let descriptor, substituted = false, closed = false, readCount = 0;
  monitorDescriptorReads(t, fd => {
    if (fd === descriptor) {
      readCount++;
      assert.fail('The tracked WAV descriptor was read.');
    }
  }, file => {
    assert.ok(file !== cloneWav && file !== target, 'The private cloning recording bypassed the descriptor read guard.');
  });
  descriptor = open(path.resolve(f.root, approved.path), 'r');
  try {
    assert.throws(() => fs.readFileSync(descriptor, 'utf8'), /The tracked WAV descriptor was read/);
    assert.throws(() => fs.readSync(descriptor, Buffer.alloc(1)), /The tracked WAV descriptor was read/);
    assert.equal(readCount, 2);
  } finally {
    close(descriptor);
    descriptor = undefined;
  }
  readCount = 0;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (path.resolve(file) === cloneWav) assert.fail('The private cloning recording was opened.');
    if (path.resolve(file) !== target) return open(file, flags, ...args);
    assert.equal(substituted, false);
    fs.renameSync(target, target + '.original');
    fs.linkSync(cloneWav, target);
    descriptor = open(file, flags, ...args);
    substituted = true;
    return descriptor;
  });
  t.mock.method(fs, 'closeSync', fd => {
    close(fd);
    if (fd === descriptor) {
      descriptor = undefined;
      closed = true;
    }
  });
  assert.throws(() => admit(f.root, performance, purpose, request), /VOICE WAV changed before it could be read/);
  assert.equal(substituted, true);
  assert.equal(closed, true);
  assert.equal(readCount, 0);
});

test('a standalone recording hashes and validates its approved sample clock on one descriptor', t => {
  const f = fixture(t);
  const approved = f.save('recordings/approved.wav', wav(.125));
  const request = f.selection('recording', approved);
  let opens = 0;
  monitorPathReads(t, file => {
    if (file === path.resolve(f.root, approved.path)) opens++;
  });
  assert.deepEqual(admit(f.root, performance, purpose, request).playable, clock);
  assert.equal(opens, 1);
});

test('a domain-reviewed preset take hands off exact audio, language and sample clock without a VOICE write', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'reviewed-preset', .25, { native: true, reviewable: true });
  const { technical, content } = await f.acceptPreset(candidate);
  const stateFile = candidate.stateFile;
  const reviewedState = f.lifecycle.identity(f.root, stateFile);
  const request = f.selection('VOICE', candidate.output, reviewedState);
  const snapshot = () => ['voice-admin', path.posix.dirname(stateFile), path.posix.dirname(candidate.output.path)]
    .flatMap(prefix => fs.readdirSync(path.join(f.root, prefix), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => {
        const full = path.join(entry.parentPath, entry.name);
        return [path.relative(f.root, full), fs.readFileSync(full).toString('base64')];
      })).sort(([a], [b]) => a.localeCompare(b));
  const before = snapshot(), status = f.lifecycle.status({ root: f.root, stateFile });
  const result = admit(f.root, performance, purpose, request);
  assert.equal(result.kind, 'VOICE');
  assert.equal(result.asset, 'reviewed-preset');
  assert.equal(result.version, 'v1');
  assert.equal(result.language, 'japanese');
  assert.deepEqual(result.playable, { rate: 24000, length: '3840' });
  assert.deepEqual(result.output, candidate.output);
  assert.deepEqual(result.state, reviewedState);
  assert.deepEqual(fs.readFileSync(path.join(f.root, result.output.path)), wav(.25, 3840));
  for (const file of [technical, content]) assert.ok(result.references.some(ref =>
    ref.file.path === file.path && ref.file.sha256 === file.sha256 && ref.kind === 'review'));
  assert.deepEqual(f.lifecycle.status({ root: f.root, stateFile }), status);
  assert.deepEqual(snapshot(), before);
});

test('preset handoff rejects a real independent rejection appended while validating the dialogue grant', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'late-rejection', .25, { native: true, reviewable: true });
  await f.acceptPreset(candidate);
  const request = f.selection('VOICE', candidate.output, candidate.state);
  assert.deepEqual(admit(f.root, performance, purpose, request).output, candidate.output);
  const grant = path.resolve(f.root, request.authorization.path);
  const original = fs.openSync;
  let appended = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!appended && path.resolve(file) === grant) {
      appended = true;
      f.review(candidate, 'content', 'rejected');
    }
    return original(file, ...args);
  });

  assert.throws(() => admit(f.root, performance, purpose, request), /VOICE lifecycle changed during handoff/);
  assert.equal(appended, true);
  assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview, 'rejected');
});

test('a preset snapshot binds the exact reviewed event head across rejection and later acceptance', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'voice-snapshot', .25, { native: true, reviewable: true });
  const { content } = await f.acceptPreset(candidate);
  const request = f.selection('VOICE', candidate.output, candidate.state);
  const initial = admitSnapshot(f.root, performance, purpose, request);
  assert.deepEqual(initial.handoff, admit(f.root, performance, purpose, request));
  const state = f.lifecycle.load({ root: f.root, stateFile: candidate.state, bindEventHead: true });
  assert.equal(initial.eventHeadSha256, state.eventHeadSha256);
  f.review(candidate, 'content', 'rejected');
  assert.throws(() => admitSnapshot(f.root, performance, purpose, request), /Current VOICE technical and independent content decisions/);
  f.lifecycle.recordReview({ root: f.root, stateFile: candidate.stateFile, review: content.path });
  const latest = admitSnapshot(f.root, performance, purpose, request);
  assert.deepEqual(latest.handoff, initial.handoff);
  assert.notEqual(latest.eventHeadSha256, initial.eventHeadSha256);
});

test('dialogue handoff stops reading the selected WAV when the current grant ends', async t => {
  for (const [route, stage] of [['recording', 'open'], ['recording', 'digest'], ['recording', 'header'],
    ['recording', 'float samples'], ['recording', 'last float block'], ['VOICE', 'status digest'],
    ['VOICE', 'status EOF'], ['VOICE', 'technical digest']]) {
    await t.test(route + ' ' + stage, async sub => {
      const f = fixture(sub);
      const preset = route === 'VOICE';
      const frames = 48000;
      const candidate = preset ? await f.makeCandidate('preset-speech', 'scoped-preset', .25, { native: true, reviewable: true })
        : { output: f.save('recordings/scoped.wav', wav(.125, frames)) };
      if (preset) await f.acceptPreset(candidate);
      const selection = f.selection(route, candidate.output, candidate.state, undefined, { rate: 24000, length: String(frames) });
      const grant = path.join(f.root, selection.authorization.path);
      const approved = path.join(f.root, candidate.output.path);
      const fileBytes = fs.statSync(approved).size;
      const edits = () => fs.appendFileSync(grant, ' ');
      let armed = false, ended = false;
      const descriptors = new Set();
      const opens = [], reads = [], directReads = [], descriptorReads = [], afterEnd = [];
      const selectedPath = name => typeof name === 'string' && path.resolve(name) === approved;
      const open = fs.openSync, read = fs.readSync;
      sub.mock.method(fs, 'openSync', (name, flags, ...rest) => {
        const selected = selectedPath(name);
        if (selected) {
          opens.push(name);
          if (ended) afterEnd.push('open');
        }
        const fd = open(name, flags, ...rest);
        if (selected) {
          descriptors.add(fd);
          if (armed && !ended && stage === 'open') { edits(); ended = true; }
        }
        return fd;
      });
      const close = fs.closeSync;
      sub.mock.method(fs, 'closeSync', fd => {
        descriptors.delete(fd);
        return close(fd);
      });
      const readFile = fs.readFileSync;
      sub.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (selectedPath(file)) {
          directReads.push(file);
          if (ended) afterEnd.push('path readFileSync');
        } else if (descriptors.has(file)) {
          descriptorReads.push(file);
          if (ended) afterEnd.push('descriptor readFileSync');
        }
        return readFile(file, ...args);
      });
      sub.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
        if (!descriptors.has(fd)) return read(fd, bytes, offset, length, position);
        if (ended) afterEnd.push('readSync');
        const stack = new Error().stack;
        const match = stage === 'digest' ? stack.includes('hashWavDescriptor')
          : stage === 'header' ? length === 12 && position === 0
            : stage === 'float samples' ? position === 44
              : stage === 'last float block' ? position === 44 + 2 * 65536
                : stage === 'status digest' || stage === 'status EOF' ? stack.includes('statusFromState')
                  : stage === 'technical digest' && stack.includes('validateTechnicalReport');
        const count = read(fd, bytes, offset, armed && !ended && match && stage.endsWith('digest') ? Math.min(13, length) : length, position);
        reads.push({ position, count });
        if (armed && match && count > 0 && !ended && (stage !== 'status EOF' || count === fileBytes)) {
          edits();
          ended = true;
        }
        return count;
      });
      assert.deepEqual(admit(f.root, performance, purpose, selection).output, candidate.output);
      assert.ok(opens.length > 0 && reads.length > 0);
      if (stage === 'float samples') {
        const offsets = [44, 65580, 131116];
        assert.deepEqual(reads.filter(item => offsets.includes(item.position)).map(item => item.position), offsets);
      }
      if (stage === 'status EOF') assert.ok(reads.some(item => item.count === 0), 'the current VOICE hash reaches a real EOF probe');
      const checkDescriptor = fs.openSync(approved, 'r');
      try { assert.deepEqual(fs.readFileSync(approved), fs.readFileSync(checkDescriptor)); }
      finally { fs.closeSync(checkDescriptor); }
      assert.equal(directReads.length, 1);
      assert.equal(descriptorReads.length, 1);
      armed = true;
      opens.length = reads.length = directReads.length = descriptorReads.length = 0;
      assert.throws(() => admit(f.root, performance, purpose, selection), /authorization or supporting evidence changed during handoff/);
      assert.ok(ended, 'the expected physical read boundary was reached');
      assert.deepEqual(afterEnd, [], 'no WAV reopens or reads were attempted after authorization changed');
      assert.deepEqual(directReads, []);
      assert.deepEqual(descriptorReads, []);
      assert.ok(opens.length > 0);
      if (stage === 'open') assert.deepEqual(reads, []);
      else assert.ok(reads.length > 0);
      if (stage === 'status EOF') assert.deepEqual(reads, [{ position: null, count: fileBytes }]);
    });
  }
});

test('reviewed preset admission rechecks cloning custody after its final WAV descriptor read', async t => {
  const f = fixture(t);
  const copy = f.save('sealed/preset-copy.wav', wav(.25, 3840));
  const clone = await f.makeCandidate('consented-cloning', 'takes-preset', .375,
    { audio: copy, pending: true });
  const declaration = path.dirname(path.join(f.root, clone.stateFile));
  const held = path.join(f.root, 'retained-cloning-declaration');
  fs.renameSync(declaration, held);
  fs.rmdirSync(path.dirname(declaration));
  const candidate = await f.makeCandidate('preset-speech', 'late-clone-preset', .25, { native: true, reviewable: true });
  await f.acceptPreset(candidate);
  const request = f.selection('VOICE', candidate.output, candidate.state);
  assert.equal(copy.sha256, candidate.output.sha256);
  const snapshot = admitSnapshot(f.root, performance, purpose, request);
  const approved = path.join(f.root, candidate.output.path);
  const originalRead = fs.readSync;
  let restored = false;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const count = originalRead(fd, buffer, offset, length, position);
    if (!restored && Buffer.isBuffer(buffer) && count >= 4 && buffer.toString('ascii', offset, offset + 4) === 'RIFF'
        && fs.fstatSync(fd, { bigint: true }).ino === fs.lstatSync(approved, { bigint: true }).ino
        && new Error().stack.includes('verifyWavClock')) {
      fs.mkdirSync(path.dirname(declaration));
      fs.renameSync(held, declaration);
      restored = true;
    }
    return count;
  });
  assert.throws(() => admit(f.root, performance, purpose, request), protectedVoice);
  assert.ok(restored, 'Restored the real cloning declaration during final WAV verification.');
  assert.throws(() => snapshot.verify(), protectedVoice);
});

test('lifecycle header and event snapshots keep the hash and record from one guarded descriptor', async t => {
  for (const kind of ['header', 'event']) {
    await t.test(kind, async t => {
      const f = fixture(t);
      const candidate = await f.makeCandidate('preset-speech', 'lifecycle-descriptor', .25);
      f.review(candidate, 'content', 'rejected');
      const options = { root: f.root, stateFile: candidate.state, singleLink: true, bindEventHead: true };
      const initial = f.lifecycle.load(options);
      const relative = kind === 'header' ? candidate.stateFile : initial.directory + '/events/000001.json';
      const target = path.resolve(f.root, relative);
      const original = kind === 'header' ? initial.asset : initial.events[0];
      const field = kind === 'header' ? 'createdAt' : 'recordedAt';
      const replacement = f.save('voice-admin/replacement-' + kind + '.json', { ...original, [field]: '2026-01-01T00:00:00Z' });
      const open = fs.openSync, close = fs.closeSync;
      let descriptor, swapped = false;
      t.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = open(file, ...args);
        if (!swapped && path.resolve(file) === target) descriptor = fd;
        return fd;
      });
      t.mock.method(fs, 'closeSync', fd => {
        close(fd);
        if (!swapped && fd === descriptor) {
          swapped = true;
          fs.renameSync(path.resolve(f.root, replacement.path), target);
        }
      });

      const snapshot = kind === 'header' ? f.lifecycle.loadHeader(options) : f.lifecycle.load(options);
      assert.equal(swapped, true);
      assert.deepEqual(snapshot.asset, initial.asset);
      assert.deepEqual(snapshot.identity, initial.identity);
      if (kind === 'event') {
        assert.deepEqual(snapshot.events, initial.events);
        assert.equal(snapshot.eventHeadSha256, initial.eventHeadSha256);
      }
      assert.equal(f.lifecycle.identity(f.root, relative).sha256, replacement.sha256);
      assert.throws(() => f.lifecycle.load(options), /Lifecycle (reference is noncanonical or changed|event chain or asset identity changed)/);
    });
  }
});

test('guarded chain observation detects a new decision appended during the event reads', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'appended-event', .25);
  const initial = f.lifecycle.load({ root: f.root, stateFile: candidate.stateFile });
  const event = path.resolve(f.root, initial.directory + '/events/000001.json');
  const open = fs.openSync;
  let appended = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!appended && path.resolve(file) === event) {
      appended = true;
      f.review(candidate, 'content', 'rejected');
    }
    return open(file, ...args);
  });
  assert.throws(() => f.lifecycle.load({ root: f.root, stateFile: candidate.state, bindEventHead: true, singleLink: true }),
    /Lifecycle event chain changed during guarded reads/);
  assert.equal(appended, true);
  assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview, 'rejected');
});

test('preset handoff leaves a protected transcript unopened when final review evidence lacks a digest', async t => {
  const f = fixture(t);
  const clone = await f.makeCandidate('consented-cloning', 'malformed-review-source', .375);
  const transcript = clone.reference.transcript;
  const preset = await f.makeCandidate('preset-speech', 'malformed-final-review', .25, { native: true, reviewable: true });
  await f.acceptPreset(preset);
  const state = f.lifecycle.load({ root: f.root, stateFile: preset.stateFile });
  const request = f.selection('VOICE', preset.output, state.identity);
  assert.deepEqual(admit(f.root, performance, purpose, request).output, preset.output);
  const review = state.events.at(-1);
  assert.equal(review.kind, 'review');
  const reviewPath = state.directory + '/events/' + String(review.sequence).padStart(6, '0') + '.json';
  const opened = monitorProtectedReads(t, f.root, [transcript]);
  for (const [ref, error] of [[transcript.path, /stale evidence/], [{ path: transcript.path }, protectedVoice]]) {
    f.save(reviewPath, { ...review, data: { ...review.data, evidence: ref } });
    assert.throws(() => admit(f.root, performance, purpose, request), error);
    assert.deepEqual(opened, []);
  }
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
    [f.selection('VOICE', candidate.output, candidate.state, candidate.reference.transcript), /explicitly authorize this exact cloned output/],
    [f.selection('recording', candidate.reference.audio), managed],
    [f.selection('recording', standalone, undefined, candidate.reference.transcript), managed]
  ];
  const opened = monitorProtectedReads(t, f.root, Object.values(candidate.reference));
  for (const [request, expected] of requests)
    assert.throws(() => admit(f.root, performance, purpose, request), expected);
  assert.deepEqual(opened, []);
});

test('the receiver admits only the exact approved clone output and keeps all original inputs unopened', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('consented-cloning', 'reviewed-clone', .375, { reviewable: true, siblingSample: .25 });
  await f.acceptPreset(candidate);
  const { asset } = f.lifecycle.loadHeader({ root: f.root, stateFile: candidate.stateFile });
  const grant = { schemaVersion: 'hephaera-performance-dialogue-use/v1', task: performance, purpose,
    take: { state: candidate.state, output: candidate.output }, allowed: true, evidence: f.evidence,
    scope: 'cloned-output-facial-performance', expiresAt: new Date(Date.now() + 900000).toISOString() };
  const authorization = f.save('recordings/clone-consent.json', grant);
  const request = { kind: 'VOICE', ...grant.take, authorization };
  const expired = f.save('recordings/expired-clone-consent.json', { ...grant, expiresAt: '2001-01-01T00:00:00Z' });
  const wrongScope = f.save('recordings/wrong-clone-scope.json', { ...grant, scope: 'local-voice-cloning' });
  const paths = asset.cloningUse.files;
  const opened = monitorProtectedReads(t, f.root, [...paths, candidate.sibling]);
  const admitted = admitSnapshot(f.root, performance, purpose, request);
  assert.deepEqual(admitted.handoff.output, candidate.output);
  assert.deepEqual(admitted.handoff.playable, { rate: 24000, length: '3840' });
  assert.equal(admitted.handoff.language, 'japanese');
  for (const { file } of admitted.handoff.references) assert.ok(!paths.some(ref => ref.path === file.path));
  admitted.verify();
  assert.throws(() => admitSnapshot(f.root, performance, purpose, { ...request, authorization: expired }), /explicitly authorize/);
  assert.throws(() => admitSnapshot(f.root, performance, purpose, { ...request, authorization: wrongScope }), /explicitly authorize/);
  assert.throws(() => admitSnapshot(f.root, performance, 'another purpose', request), /explicitly authorize/);
  const denied = f.save(authorization.path, { ...grant, allowed: false });
  assert.throws(() => admitted.verify(), /authorization or supporting evidence changed/);
  assert.throws(() => admitSnapshot(f.root, performance, purpose, { ...request, authorization: denied }), /explicitly authorize/);
  const renewed = f.save(authorization.path, grant);
  fs.unlinkSync(path.join(f.root, candidate.reference.consent.path));
  assert.throws(() => admitSnapshot(f.root, performance, purpose, { ...request, authorization: renewed }), /clone authority changed or was withdrawn/);
  assert.deepEqual(opened, []);
});

test('an authorized VOICE revision reuses legacy cloned output bytes without new synthesis', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('consented-cloning', 'legacy-clone-output', .375, { reviewable: true, omitCloneProjection: true });
  await f.acceptPreset(candidate);
  function request(state) {
    const take = { state, output: candidate.output };
    const authorization = f.save('recordings/legacy-clone-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
      task: performance, purpose, take, allowed: true, evidence: f.evidence, scope: 'cloned-output-facial-performance',
      expiresAt: new Date(Date.now() + 900000).toISOString() });
    return { kind: 'VOICE', ...take, authorization };
  }
  assert.throws(() => admit(f.root, performance, purpose, request(candidate.state)), /legacy VOICE take lacks a retained clone consent projection/);
  const revision = await f.revise(candidate);
  assert.equal(revision.generation, false);
  await f.runVoice(['import', '--root', f.root, '--state', revision.stateFile, '--provider', 'LOCAL',
    '--origin', 'external-import', '--manifest', candidate.manifest.path]);
  await f.acceptPreset({ ...candidate, stateFile: revision.stateFile });
  const { asset, identity: current } = f.lifecycle.loadHeader({ root: f.root, stateFile: revision.stateFile });
  assert.deepEqual(asset.parent, candidate.state);
  assert.deepEqual(f.lifecycle.identity(f.root, candidate.stateFile), candidate.state);
  const opened = monitorProtectedReads(t, f.root, asset.cloningUse.files);
  assert.deepEqual(admit(f.root, performance, purpose, request(current)).output, candidate.output);
  assert.deepEqual(opened, []);
});

test('private clone admission rechecks separate license evidence and protects producer roles', async t => {
  for (const protectedRole of [false, true]) await t.test(protectedRole ? 'private producer role' : 'withdrawn license', async sub => {
    const f = fixture(sub);
    const name = protectedRole
      ? inferenceLocations(performance).output + '/audio2face/attempts/' + '2'.repeat(32) + '/receipt.json'
      : 'voice-admin/separate-license-evidence.txt';
    const sourceEvidence = f.save(name, protectedRole ? 'Synthetic separate license support record.' : Buffer.alloc(1024 * 1024 + 257, 0x61));
    const producerTrack = protectedRole && f.save(path.posix.dirname(name) + '/speech-track.json', 'synthetic producer bytes\n'.repeat(4099));
    const candidate = await f.makeCandidate('consented-cloning', 'clone-license', .375,
      { reviewable:true, licenseDetails:{ sourceEvidence } });
    await f.acceptPreset(candidate);
    const { asset } = f.lifecycle.loadHeader({ root:f.root, stateFile:candidate.stateFile });
    const take = { state:candidate.state, output:candidate.output };
    const authorization = f.save('voice-admin/clip-consent.json', { schemaVersion:'hephaera-performance-dialogue-use/v1',
      task:performance, purpose, take, allowed:true, evidence:f.evidence, scope:'cloned-output-facial-performance',
      expiresAt:new Date(Date.now() + 900000).toISOString() });
    const opened = monitorProtectedReads(sub, f.root, [...asset.cloningUse.files, ...(protectedRole ? [sourceEvidence, producerTrack] : [])]);
    const admitClip = () => admit(f.root, performance, purpose, { kind:'VOICE', ...take, authorization });
    if (protectedRole) assert.throws(admitClip, /private native track cannot serve as performance metadata/i);
    else {
      assert.deepEqual(admitClip().output, candidate.output);
      const source = path.join(f.root, sourceEvidence.path), edited = fs.readFileSync(source);
      edited[edited.length - 1] ^= 1;
      fs.writeFileSync(source, edited);
      assert.throws(admitClip, /Nested media assertion source changed/);
    }
    assert.deepEqual(opened, []);
  });
});

test('release commands bind production clone audio to its selected VOICE publication before reading playback', async t => {
  const f = fixture(t);
  const publicUseExpiry = '2099-01-01T00:00:00Z';
  const dialogueUseExpiry = '2099-02-01T00:00:00Z';
  const promotionExpiry = '2099-03-01T00:00:00Z';
  f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  const candidate = await f.makeCandidate('consented-cloning', 'published-clone', .375, { reviewable: true, siblingSample: .375 });
  await f.acceptPreset(candidate);
  const stateOptions = { root: f.root, stateFile: candidate.stateFile };
  const opts = ['--root', f.root, '--state', candidate.stateFile];
  const { assetSha256 } = f.lifecycle.status(stateOptions);
  const { asset } = f.lifecycle.loadHeader(stateOptions);
  const engine = f.lifecycle.engineIdentity(f.root), outputs = [candidate.output, candidate.sibling];
  const target = { directory: 'assets/dialogue/cloned', codecs: ['wav'], sampleRates: [24000], channels: [1],
    maxOutputBytes: 65536, maxAudioSeconds: 10, spatialization: '2d', loopIntent: false };
  const distributionSource = f.save('voice-admin/clone-distribution-source.txt', Buffer.alloc(1024 * 1024 + 259, 0x62));
  const rightsEvidence = f.save('voice-admin/clone-distribution.json', { schemaVersion: 'hephaera-voice-distribution/v1',
    task, purpose, rightsConfirmed: true, publicDisclosureConfirmed: true, sourceEvidence: distributionSource });
  const targetSource = f.save('voice-admin/clone-target-source.txt', Buffer.alloc(1024 * 1024 + 263, 0x63));
  const targetEvidence = f.save('voice-admin/clone-target.json', { schemaVersion: 'hephaera-voice-runtime-evidence/v1',
    task, engine, outputs, spatialization: '2d', loopIntent: false, playbackReviewed: true,
    loadDisposeReviewed: true, sourceEvidence: targetSource });
  const disclosure = { schemaVersion: 'hephaera-voice-disclosure/v1', task, purpose, outputs,
    references: ['line', 'other-line'].map(itemId => ({ itemId, ...candidate.reference })), disclosureAllowed: true,
    sourceEvidence: f.save('voice-admin/clone-disclosure-evidence.txt', 'Synthetic separate clone release evidence.') };
  const disclosureEvidence = f.save('voice-admin/clone-disclosure.json', disclosure);
  const reviewName = 'voice-admin/clone-runtime-review.json';
  const review = f.save(reviewName, mediaEvidence(f.root, reviewName, 'VOICE', {
    schemaVersion: 'hephaera-media-review/v2', assetSha256, outputs, kind: 'runtime', verdict: 'accepted',
    reviewer: 'fixture-reviewer', reason: 'Independent synthetic runtime review fixture',
    criteria: { targetPlaybackReviewed: true, loadDisposeReviewed: true, spatializationReviewed: true },
    engine, target, rightsEvidence, targetEvidence, disclosureEvidence }));
  assert.equal((await f.runVoice(['review', ...opts, '--review', review.path])).verdict, 'accepted');
  const promotionSource = f.save('voice-admin/clone-promotion-source.txt', 'Synthetic exact-copy authorization evidence.');
  const voiceGrant = { schemaVersion: 'hephaera-media-promotion/v1', authorized: true,
    assetSha256, outputs, target, authorizedBy: 'Fixture', reason: 'Publish synthetic cloned output', sourceEvidence: promotionSource };
  const voiceAuthorization = f.save('voice-admin/clone-publish.json', voiceGrant);
  const result = await f.runVoice(['promote', ...opts, '--authorization', voiceAuthorization.path]);
  const [published, siblingPublished] = result.runtimeOutputs;
  const counterfeit = f.save('assets/dialogue/other-copy.wav', wav(.375, 3840));
  assert.equal(counterfeit.sha256, published.sha256);
  assert.equal(siblingPublished.sha256, published.sha256);
  const next = await f.revise(candidate);
  const replay = f.save('voice-admin/clone-manifests.json', [candidate.manifest.path, 'voice-admin/published-clone-other-manifest.json']);
  await f.runVoice(['import', '--root', f.root, '--state', next.stateFile, '--provider', 'LOCAL', '--origin', 'external-import', '--manifests', replay.path]);
  await f.acceptPreset({ ...candidate, stateFile: next.stateFile });
  const nextState = f.lifecycle.identity(f.root, next.stateFile);
  const command = require('../commands/lib/model-to-performance-command.cjs');
  const capability = { apiVersions:[2], performance:{ schemaVersions:{ request:'bubo-performance-request/v1' },
    operations:['move-directory'], backends:[],
    directoryMove:{ operation:'move-directory', mode:'atomic-no-replace', scope:'performance-publication', platformSupported:true } } };
  let afterPublishMove, withdrawalCount = 0, beforeWithdrawalLaunch;
  const directoryPort = createAdapter({ metadata:{ verified:() => ({ capability, pinned:{ apiVersion:2 } }) },
    async execute(workflow, operation, _options, prepared, _info, _emit, hooks) {
      const { context, stateRoot, requestRef, requestId } = prepared;
      const hostContext = f.save(stateRoot + '/bubo-host/' + randomUUID() + '/host-context.json', context);
      const { directoryMove:move } = JSON.parse(fs.readFileSync(path.join(f.root, requestRef.path)));
      if (move.action === 'withdraw') beforeWithdrawalLaunch?.();
      hooks.beforeLaunch({ contextFile:hostContext.path, hostContextSha256:hostContext.sha256 });
      const source = path.join(f.root, move.source), destination = path.join(f.root, move.destination);
      const owner = fs.lstatSync(source, { bigint:true });
      assert.deepEqual(move.identity, { device:String(owner.dev), inode:String(owner.ino), birthtimeUnixNanoseconds:String(owner.birthtimeNs) });
      let status = 'destination-exists';
      if (!fs.existsSync(destination)) {
        fs.renameSync(source, destination);
        status = 'moved';
        if (move.action === 'publish') afterPublishMove?.();
        else withdrawalCount++;
      }
      return { schemaVersion:'bubo-execution-result/v1', apiVersion:2, status:'succeeded', workflow, operation, requestId,
        requestSha256:requestRef.sha256, hostContextSha256:hostContext.sha256, data:{ ...move, status } };
    } });
  function performanceRelease(voiceState, version, publicPurpose = purpose, publicSource) {
    const scope = locations(performance, 'published-clone', version);
    const output = candidate.output, take = { output, state: voiceState };
    const kind = 'VOICE';
    const publicUse = f.save(scope.host + '/public-use.json', { schemaVersion:'hephaera-performance-clone-distribution/v1',
      task:performance, purpose:publicPurpose, take, publishedFile:published, allowed:true,
      expiresAt:publicUseExpiry, evidence:publicSource ??
        f.save(scope.host + '/public-use-evidence.txt', 'Synthetic separate authorization for public use of this clone output.') });
    const grant = f.save(scope.host + '/dialogue-use.json', { schemaVersion:'hephaera-performance-dialogue-use/v1',
      task: performance, purpose, take, allowed: true, evidence: f.evidence, publicUse, scope: 'cloned-output-facial-performance',
      expiresAt: dialogueUseExpiry });
    const audio = { kind, ...take, authorization: grant };
    const manifest = f.save(scope.manifest, { mode:'generated' });
    f.save(scope.host + '/init-result.json', { manifest });
    const clock = { rate: 24000, length: '3840' }, binding = { assetId:'line', playableStart:'0', playableEnd:clock.length };
    const rights = f.save(scope.host + '/rights.json', { fixture: true });
    const policy = collectPolicy(f.root, performance, { engine:'THREEJS' }, null, collect(f.root, new Map()));
    const { effectiveEngine:id, contractSha256, definitionSha256, registrySha256 } = policy.engine;
    const engine = { id, contractSha256, definitionSha256, registrySha256 };
    const brief = f.save(scope.host + '/brief.json', { purpose, rights, audio, authoring: { audio: binding } });
    f.save(scope.host + '/state.json', { brief, policy });
    function artifact(name) {
      const ref = f.save(scope.staging + '/portable/' + name, { synthetic: name });
      return { ...ref, path:name, bytes:fs.statSync(path.join(f.root, ref.path)).size };
    }
    const packaged = f.save(scope.staging + '/portable/package.json', { schemaVersion:'hephaera-performance-package/v1',
      clip:'PerformanceFace', rigFingerprint:'d'.repeat(64), clock, channels:[], audio:binding,
      glb:artifact('performance.glb'), bindings:artifact('bindings.json') });
    const verification = f.save(scope.staging + '/verification.json', { fixture:true });
    const keys = ['actualEngine', 'normalSpeed', 'closeUp', 'gameplayCamera', 'bodyOwnership', 'pause', 'seek',
      'interrupt', 'cleanup', 'twoActors', 'audioSync'];
    const observed = { schemaVersion:'hephaera-performance-runtime/v1', manifest, package:packaged, clip:'PerformanceFace',
      clock, engine, device:'Synthetic release protocol fixture', audio:binding, checks:Object.fromEntries(keys.map(key => [key, true])),
      build:f.save(scope.host + '/fixture-build.json', { fixture:'build' }),
      timing:{ maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:12 },
      artifacts:Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(name =>
        [name, f.save(scope.host + '/' + name + '.json', { fixture:name })])) };
    const native = {
      async run(operation) {
        assert.equal(operation, 'verify-package');
        const { assertReadAuthority } = admitSnapshot(f.root, performance, purpose, audio);
        return { valid:true, manifest, package:packaged, verification, dialogueRead:{ output, voiceState, assertReadAuthority } };
      },
      revalidatePublication(root) { identity(root, rights); },
      withdrawalPolicy:directoryPort.withdrawalPolicy,
      moveDirectory:directoryPort.moveDirectory
    };
    const call = (operation, ...args) => command.run([operation, '--root', f.root, '--manifest', manifest.path, ...args], native);
    const review = (name, qualification, audioFile) => call('review', '--runtime-evidence',
      f.save(scope.host + '/runtime-' + name + '.json', { ...observed, qualification, audioFile }).path);
    return { scope, call, review, manifest, packaged, audio, publicUse };
  }

  const release = performanceRelease(candidate.state, 'v1');
  const privateProducerEvidence = f.save(inferenceLocations(performance).output + '/audio2face/attempts/' + '1'.repeat(32) + '/receipt.json',
    { synthetic: 'Protected producer-role fixture.' });
  const privateProducerTrack = f.save(path.posix.dirname(privateProducerEvidence.path) + '/speech-track.json', 'synthetic producer bytes\n'.repeat(4099));
  const opened = monitorProtectedReads(t, f.root,
    [...asset.cloningUse.files, counterfeit, siblingPublished, privateProducerEvidence, privateProducerTrack]);
  const publicCustody = () => observePlaybackVoiceCustody(f.root, candidate.output, published,
    { voiceState:candidate.state, requirePublication:true, dialogue:{ selection:release.audio, task:performance, purpose } });
  const enginePaths = new Set(['registry.json', 'THREEJS.md'].map(name => path.join(f.root, '.hephaera', '.engine', name)));
  const historicalPolicy = collectPolicy(f.root, performance, { engine:'THREEJS' }, null, collect(f.root, new Map()));
  const verify = publicCustody();
  verify();
  let rejectEngineReads = true;
  monitorPathReads(t, file => {
    if (rejectEngineReads) assert.equal(enginePaths.has(file), false, 'Policy must reuse the guarded clone engine selection.');
  });
  try {
    const policy = () => collectPolicy(f.root, performance, { engine:'THREEJS' }, null, collect(f.root, new Map()), undefined,
      { checkPlayback:verify });
    assert.deepEqual(policy(), historicalPolicy);
    assert.deepEqual(policy(), historicalPolicy);
  } finally { rejectEngineReads = false; }
  const marker = path.join(f.root, 'project.godot');
  fs.writeFileSync(marker, '; Synthetic fixture engine conflict');
  try {
    assert.throws(verify, /VOICE engine discovery changed/);
    assert.throws(publicCustody, /GODOT.*conflicts with THREEJS/);
  } finally { fs.unlinkSync(marker); }
  const nested = fs.mkdtempSync(path.join(f.root, 'engine-discovery-'));
  try {
    assert.throws(verify, /VOICE engine discovery changed/);
    fs.writeFileSync(path.join(nested, 'fixture.uproject'), '{}');
    assert.throws(publicCustody, /UNREAL.*conflicts with THREEJS/);
  } finally { fs.rmSync(nested, { recursive:true }); }
  const expiresAt = Date.parse(JSON.parse(fs.readFileSync(path.join(f.root, release.publicUse.path))).expiresAt);
  const expiredAfterDiscovery = publicCustody();
  const now = Date.now(), readdir = fs.readdirSync, lstat = fs.lstatSync;
  let discoveryFinished = false, expired = false;
  const discoveryClock = observeMethod(t, fs, 'readdirSync', (dir, ...options) => {
    const entries = readdir(dir, ...options);
    if (dir === f.root && options[0]?.withFileTypes) discoveryFinished = true;
    return entries;
  });
  const snapshotClock = observeMethod(t, fs, 'lstatSync', (file, ...options) => {
    if (discoveryFinished && file === path.join(f.root, published.path)) expired = true;
    return lstat(file, ...options);
  });
  const clockNow = t.mock.method(Date, 'now', () => expired ? expiresAt : now);
  try {
    assert.throws(expiredAfterDiscovery, /Clone public-use authorization expired during playback admission/);
    assert.equal(expired, true);
  } finally {
    clockNow.mock.restore();
    snapshotClock.mock.restore();
    discoveryClock.mock.restore();
  }
  const registry = f.lifecycle.identity(f.root, '.hephaera/.engine/registry.json');
  const definition = f.lifecycle.identity(f.root, '.hephaera/.engine/THREEJS.md');
  const grantSource = JSON.parse(fs.readFileSync(path.join(f.root, release.publicUse.path))).evidence;
  const roleToolRoot = 'producer-fixture/gnm', claimId = '7'.repeat(32), backend = 'gnm-head';
  const files = Array.from({ length:12 }, (_, index) => f.save(roleToolRoot + '/' + index, 'Fixture installed row ' + index));
  const installation = f.save('producer-fixture/installation.json', { schemaVersion:'bubo-gnm-installation/v1',
    sourceRevision:'4'.repeat(40), target:'win-x64', backend, modelId:'fixture', pythonVersion:'3.12.0',
    toolRoot:roleToolRoot, python:files[0], sitePackages:roleToolRoot, notices:[files[1]], models:{ head:files[2] }, files });
  function assignProducerClaim(ref) {
    const attempt = inferenceLocations(performance).output + '/gnm/attempts/' + claimId;
    const directory = path.join(f.root, attempt);
    fs.mkdirSync(directory, { recursive:true });
    const claim = f.save(MEDIA_STATE + '/model-to-performance/gnm/' + backend + '/' + ref.sha256 + '/claim-' + claimId + '.json', {
      attempt, task:performance, backend, requestId:'perf-' + randomUUID(), runtimeBuildSha256:'5'.repeat(64),
      original:ref, source:ref, authorization:f.evidence, terms:f.evidence, installation });
    return () => { fs.unlinkSync(path.join(f.root, claim.path)); fs.rmdirSync(directory); };
  }
  let deniedFile;
  monitorPathReads(t, file => {
    if (deniedFile) assert.notEqual(file, deniedFile, 'A protected producer input must not supply the clone metadata read.');
  });
  for (const ref of [grantSource, registry, definition]) {
    deniedFile = path.join(f.root, ref.path);
    try {
      const cleanup = assignProducerClaim(ref);
      try {
        assert.throws(verify, /Private GNM producer data/);
        assert.throws(publicCustody, /Private GNM producer data/);
      } finally { cleanup(); }
    } finally { deniedFile = undefined; }
  }
  const legacyPolicy = directoryPort.withdrawalPolicy(f.root, release.scope);
  const withdrawProbe = { action:'withdraw', source:'assets/models/fake', destination:'assets/models/.performance-recovery-fake/output' };
  for (const ref of [registry, definition, f.lifecycle.identity(f.root, 'STYLE.md'), f.lifecycle.identity(f.root, 'ENGINE.md'),
    f.save('ARCHITECTURE.md', '# Synthetic architecture')]) {
    deniedFile = path.join(f.root, ref.path);
    const cleanup = assignProducerClaim(ref);
    try {
      assert.throws(() => directoryPort.withdrawalPolicy(f.root, release.scope), /Private GNM producer data/);
      await assert.rejects(directoryPort.moveDirectory(f.root, release.scope, withdrawProbe, legacyPolicy, release.publicUse),
        /Private GNM producer data/);
    } finally {
      cleanup();
      deniedFile = undefined;
    }
  }
  const styleFile = path.join(f.root, 'STYLE.md');
  const duplicateStyle = path.join(f.root, 'policy-replacement.md');
  fs.copyFileSync(styleFile, duplicateStyle);
  beforeWithdrawalLaunch = () => {
    fs.renameSync(duplicateStyle, styleFile);
    deniedFile = styleFile;
  };
  try {
    await assert.rejects(directoryPort.moveDirectory(f.root, release.scope, withdrawProbe, legacyPolicy, release.publicUse),
      /Withdrawal policy file changed: STYLE\.md/);
  } finally {
    beforeWithdrawalLaunch = undefined;
    deniedFile = undefined;
  }
  for (const ref of [registry, definition]) {
    const readCustody = publicCustody(), file = path.join(f.root, ref.path), bytes = fs.readFileSync(file);
    fs.appendFileSync(file, '\n');
    try { assert.throws(readCustody, /VOICE playback custody changed/); }
    finally { fs.writeFileSync(file, bytes); }
  }
  assert.equal((await release.review('private', 'fixture', candidate.output)).observedChecksPassed, true);
  let blockStagedReads = true;
  const staged = path.join(f.root, candidate.output.path);
  monitorPathReads(t, file => {
    if (blockStagedReads) assert.notEqual(file, staged, 'Production may not read a staged clone offered as public playback.');
  });
  await assert.rejects(release.review('staged', 'production', candidate.output), /exact published VOICE output/);
  await assert.rejects(release.review('unknown-qualification', 'unknown', candidate.output), /explicit production or fixture qualification/);
  blockStagedReads = false;
  await assert.rejects(release.review('unmanaged', 'production', counterfeit), /exact published VOICE output/);
  await assert.rejects(release.review('wrong-slot', 'production', siblingPublished), /exact published VOICE output/);
  await assert.rejects(performanceRelease(nextState, 'v2').review('wrong-version', 'production', published), /exact published VOICE output/);
  await assert.rejects(performanceRelease(candidate.state, 'v3', 'Unauthorised different public purpose')
    .review('wrong-purpose', 'production', published), /public-use authorization must cover the exact receiving task, purpose/i);
  const protectedRelease = performanceRelease(candidate.state, 'v4', purpose, privateProducerEvidence);
  assert.equal((await protectedRelease.review('private', 'fixture', candidate.output)).observedChecksPassed, true);
  await assert.rejects(protectedRelease.review('wrong-production-role', 'production', published), /private native track cannot serve as performance metadata/i);
  const accepted = await release.review('approved', 'production', published);
  assert.equal(accepted.observedChecksPassed, true);
  const decision = f.save(release.scope.host + '/approval.json', { kind:'final-model', human:false, decision:'approved',
    reviewer:'fixture-reviewer', fingerprint:accepted.fingerprint, reason:'Synthetic release test',
    reviewedRuntimePath:accepted.reviewedRuntimePath, modelReview:modelReceipt(accepted.subject, 'fixture-reviewer', true) });
  const record = () => release.call('record', '--kind', 'final-model', '--reviewer', 'fixture-reviewer', '--evidence', decision.path);
  const recorded = await record();
  assert.equal(recorded.verdict, 'pass');
  const destination = 'assets/models/clone';
  const releaseAuthorization = f.save(release.scope.host + '/publish.json', { schemaVersion:'hephaera-performance-promotion-authorization/v1',
    task:performance, manifest:release.manifest, package:release.packaged, decision:recorded.decision, destination,
    authorized:true, expiresAt:promotionExpiry,
    evidence:f.save(release.scope.host + '/performance-permission.txt', 'Synthetic performance publication authority.'),
    audioDistribution:{ assetId:'line', publishedFile:published, rights:release.publicUse } });
  const promote = () => release.call('promote', '--destination', destination, '--authorization', releaseAuthorization.path);
  const publish = JSON.parse(fs.readFileSync(path.join(f.root, releaseAuthorization.path)));
  const wrongRights = f.save(release.scope.host + '/alternate-rights.json', { fixture: 'An unrelated distribution record.' });
  const wrongPublication = f.save(release.scope.host + '/publish-wrong-rights.json', { ...publish,
    audioDistribution:{ ...publish.audioDistribution, rights:wrongRights } });
  await assert.rejects(release.call('promote', '--destination', destination, '--authorization', wrongPublication.path),
    /exact downstream clone distribution authorization/);

  let blockPublishedReads = true;
  const releasePath = path.join(f.root, published.path);
  monitorPathReads(t, file => {
    if (blockPublishedReads) assert.notEqual(file, releasePath, 'Revoked distribution proof must fail before playback reads.');
  });
  for (const ref of [voiceAuthorization, promotionSource, distributionSource, disclosureEvidence, targetSource, release.publicUse]) {
    const file = path.join(f.root, ref.path), prior = fs.readFileSync(file);
    const edited = Buffer.from(prior);
    edited[edited.length - 1] ^= 1;
    fs.writeFileSync(file, edited);
    try {
      const denied = /Performance input changed|Nested media assertion source changed|stale evidence/;
      await assert.rejects(release.review('revoked', 'production', published), denied);
      await assert.rejects(record(), denied);
      await assert.rejects(promote(), denied);
    } finally { fs.writeFileSync(file, prior); }
  }
  const enginePath = path.join(f.root, 'ENGINE.md'), originalEngine = fs.readFileSync(enginePath);
  fs.appendFileSync(enginePath, '\nSynthetic engine contract change.\n');
  try { await assert.rejects(release.review('stale-engine', 'production', published), /Current VOICE runtime engine/); }
  finally { fs.writeFileSync(enginePath, originalEngine); }
  blockPublishedReads = false;
  afterPublishMove = () => fs.writeFileSync(marker, '; Synthetic conflict after the publication move');
  try {
    await assert.rejects(promote(), /GODOT.*conflicts with THREEJS/);
    assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  } finally {
    afterPublishMove = undefined;
    fs.rmSync(marker, { force:true });
  }
  assert.equal(withdrawalCount, 1);
  let cleanupRegistryClaim;
  afterPublishMove = () => {
    cleanupRegistryClaim = assignProducerClaim(registry);
    deniedFile = path.join(f.root, registry.path);
  };
  try {
    await assert.rejects(promote(), /Private GNM producer data/);
    assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  } finally {
    afterPublishMove = undefined;
    cleanupRegistryClaim?.();
    deniedFile = undefined;
  }
  assert.equal(withdrawalCount, 2);
  await promote();
  assert.deepEqual(fs.readdirSync(path.join(f.root, destination)).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  const restored = publicCustody();
  fs.unlinkSync(path.join(f.root, published.path));
  assert.throws(restored, /VOICE playback custody changed/);
  assert.deepEqual(opened, []);
});

test('the ownership scan rejects protected VOICE aliases at metadata paths before opening them', async t => {
  for (const kind of ['cloning brief', 'promotion claim', 'lifecycle state', 'lifecycle event']) {
    await t.test(kind, async t => {
      const f = fixture(t);
      const candidate = await f.makeCandidate('consented-cloning', 'metadata-alias', .375);
      const selection = f.selection('recording', f.save('recordings/unrelated.wav', wav(.25)));
      const claim = '.hephaera/.cache/media-promotions/claims/' + 'f'.repeat(64) + '.json';
      const paths = { 'cloning brief': candidate.brief.path, 'promotion claim': claim,
        'lifecycle state': candidate.stateFile, 'lifecycle event': path.posix.dirname(candidate.stateFile) + '/events/000001.json' };
      const alias = paths[kind];
      if (alias === claim) f.save(claim, { fixture: true });
      const transcript = candidate.reference.transcript;
      fs.unlinkSync(path.join(f.root, alias));
      fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, alias));
      const opened = monitorProtectedReads(t, f.root, [transcript, { path: alias }]);
      assert.throws(() => admit(f.root, performance, purpose, selection), /single-link file/);
      assert.deepEqual(opened, []);
    });
  }
});

test('VOICE reserves genuine lifecycle headers at admission and rejects retained overlaps in either scan order', async t => {
  for (const order of ['clone first', 'header first']) {
    await t.test(order, async t => {
      const f = fixture(t);
      const original = await f.makeCandidate('preset-speech', 'genuine-header', .25);
      const lifecycle = f.lifecycle.load({ root: f.root, stateFile: original.stateFile });
      assert.equal(lifecycle.asset.schemaVersion, 'hephaera-media-asset/v1');
      const target = path.resolve(f.root, original.stateFile);
      assert.equal(fs.statSync(target).nlink, 1);
      const denied = monitorProtectedReads(t, f.root, [original.state]);
      await assert.rejects(f.makeCandidate('consented-cloning', 'rejected-header-source', .375,
        { transcript: original.state }), /cannot use a managed lifecycle asset header/);
      assert.deepEqual(denied, []);
      t.mock.restoreAll();

      const legacy = await f.makeCandidate('consented-cloning', 'saved-header-source', .375,
        { transcript: original.state, legacyDeclaration: true });
      assert.deepEqual(legacy.reference.transcript, original.state);
      const selection = f.selection('recording', f.save('recordings/standalone.wav', wav(.125)));
      const assetFolder = file => path.posix.dirname(path.posix.dirname(file));
      const sourceFolder = assetFolder(original.stateFile), cloneFolder = assetFolder(legacy.stateFile);
      const voiceDirectory = path.resolve(f.root, path.posix.dirname(sourceFolder));
      const originalEvent = path.resolve(f.root, lifecycle.directory + '/events/000001.json');
      const entryNames = [path.posix.basename(sourceFolder), path.posix.basename(cloneFolder)];
      if (order === 'clone first') entryNames.reverse();
      const entries = new Map(fs.readdirSync(voiceDirectory, { withFileTypes: true }).map(entry => [entry.name, entry]));
      assert.deepEqual([...entries.keys()].sort(), [...entryNames].sort());
      const opendir = fs.opendirSync;
      let headersOpened = 0;
      t.mock.method(fs, 'opendirSync', (folder, ...args) => {
        if (path.resolve(folder) !== voiceDirectory) return opendir(folder, ...args);
        const stream = entryNames.map(name => entries.get(name));
        return { readSync: () => stream.shift() ?? null, closeSync() {} };
      });
      monitorPathReads(t, file => {
        assert.notEqual(file, originalEvent, 'An event opened before ownership was established.');
        if (file === target) headersOpened++;
      });

      assert.throws(() => admit(f.root, performance, purpose, selection), /Retained VOICE cloning input overlaps a managed lifecycle asset header/);
      assert.equal(headersOpened, order === 'clone first' ? 0 : 1);
    });
  }
});

test('VOICE reserves lifecycle events at admission and leaves a retained legacy event transcript unopened', async t => {
  const f = fixture(t);
  const preset = await f.makeCandidate('preset-speech', 'earlier-lifecycle-event', .25);
  const state = f.lifecycle.load({ root: f.root, stateFile: preset.stateFile });
  const eventPath = state.directory + '/events/000001.json';
  assert.equal(state.events[0].schemaVersion, 'hephaera-media-event/v1');
  assert.equal(state.events[0].kind, 'candidate');
  const event = f.lifecycle.identity(f.root, eventPath);
  assert.equal(fs.statSync(path.join(f.root, eventPath)).nlink, 1);
  const denied = monitorProtectedReads(t, f.root, [event]);
  await assert.rejects(f.makeCandidate('consented-cloning', 'denied-event-transcript', .375, { transcript: event }),
    /cannot use a managed lifecycle event/);
  await assert.rejects(f.makeCandidate('consented-cloning', 'denied-event-at-two-roles', .375,
    { transcript: event, promptRights: event }), /cannot use a managed lifecycle event/);
  assert.deepEqual(denied, []);
  t.mock.restoreAll();
  const clone = await f.makeCandidate('consented-cloning', 'legacy-event-transcript', .375,
    { transcript: event, legacyDeclaration: true });
  assert.deepEqual(clone.reference.transcript, event);
  const request = f.selection('recording', f.save('recordings/standalone.wav', wav(.125)));
  const opened = monitorProtectedReads(t, f.root, [event]);
  assert.throws(() => admit(f.root, performance, purpose, request),
    /Cannot establish recording ownership for retained VOICE consent evidence/);
  assert.deepEqual(opened, []);
});

test('cloning admission leaves lifecycle evidence unopened when the consent source overlaps an earlier role', async t => {
  const f = fixture(t);
  const preset = await f.makeCandidate('preset-speech', 'existing-preset-event', .25);
  const state = f.lifecycle.load({ root: f.root, stateFile: preset.stateFile });
  assert.equal(state.events[0].kind, 'candidate');
  const event = f.lifecycle.identity(f.root, state.directory + '/events/000001.json');
  assert.equal(fs.statSync(path.join(f.root, event.path)).nlink, 1);
  const transcript = f.save('sealed/independent-transcript.txt', 'An ordinary fictional reference transcript.');
  for (const [name, options] of [
    ['consent source alone', {}],
    ['prompt rights', { promptRights: event }],
    ['acceptance approval', { acceptanceApproval: event }],
    ['installation', { installation: event }],
    ['installation license', { license: event }],
    ['license source', { licenseDetails: { sourceEvidence: event } }],
    ['nested license source', { licenseDetails: { notices: [{ evidence: event }] } }]
  ]) await t.test(name, async phase => {
    const opened = monitorProtectedReads(phase, f.root, [event]);
    const asset = 'deny-overlap-' + name.replaceAll(' ', '-');
    await assert.rejects(f.makeCandidate('consented-cloning', asset, .375,
      { ...options, native: true, transcript, consentSource: event }), /cannot use a managed lifecycle event/);
    assert.deepEqual(opened, []);
    const stateFile = f.lifecycle.statePath({ task, domain: 'VOICE', asset, version: 'v1' });
    assert.equal(fs.existsSync(path.join(f.root, stateFile)), false);
  });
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

test('protected source decisions, upstream evidence and direction stop before opening a VOICE cloning input', async t => {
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
  const decision = { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer, reason: 'Synthetic',
    modelReview: modelReceipt('source-model/' + model.sha256, reviewer, true) };
  const acceptance = f.save('model/acceptance.json', decision);
  const poisoned = f.save('model/upstream-acceptance.json', { ...decision, upstream: direction });
  const brief = { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', purpose, model, rights, recipe,
    acceptance: { model: acceptance }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } };
  const variants = [direction,
    f.save('model/direction-brief.json', { ...brief, direction }),
    f.save('model/review-brief.json', { ...brief, acceptance: { model: direction } }),
    f.save('model/upstream-brief.json', { ...brief, acceptance: { model: poisoned } })];
  const opened = monitorProtectedReads(t, f.root, [direction]);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, direction.path), protectedVoice);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, direction), protectedVoice);
  for (const value of variants)
    assert.throws(() => admitBrief(f.root, value, { task: performance, asset, version: 'v1' }, 'init'), protectedVoice);
  assert.deepEqual(opened, []);
});

function generatedBrief(f, { audio, evidence, playable = clock, copiedTrack }) {
  const original = audio.output;
  const track = copiedTrack ?? f.save('test-performance/speech.json', { schemaVersion: 'bubo-face-track/v1', kind: 'speech', clock: playable,
    channels: [{ id: 'jaw.open', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: playable.length, value: 1 }] }] });
  const trackGrant = f.save('test-performance/speech-grant.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task: performance, purpose: 'model-to-performance', scope: 'speech-animation', source: track, authorized: true,
    expiresAt: '2099-01-01T00:00:00Z' });
  const model = f.save('test-performance/actor.glb', 'synthetic model');
  const rig = f.save('test-performance/rig.json', { schemaVersion: 'bubo-face-rig/v1', channels: [] });
  const recipe = f.save('test-performance/recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'generated',
    rig, clock: playable, frameRate: { numerator: 60, denominator: 1 }, sources: [{ track, authorization: trackGrant }] });
  const asset = 'actor', reviewer = 'fixture-reviewer';
  const rights = f.save('test-performance/rights.json', { schemaVersion: 'hephaera-performance-model-use/v1', task: performance,
    asset, purpose, model, allowed: true, evidence: f.evidence });
  const acceptance = f.save('test-performance/acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer, reason: 'Synthetic decision.',
    modelReview: modelReceipt('source-model/' + model.sha256, reviewer, true) });
  const receipt = { schemaVersion: 'hephaera-performance-speech-ancestry/v1', track, original, clock: playable, playableStart: '0',
    playableEnd: playable.length, evidence, reviewer };
  const ancestry = f.save('test-performance/ancestry.json', { ...receipt, modelReview: modelReceipt(importedSpeechSubject(receipt), reviewer, true) });
  const brief = { schemaVersion: 'hephaera-performance-brief/v1', mode: 'generated', purpose, model, recipe, rights, audio,
    acceptance: { model: acceptance }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } };
  return { asset, brief, ancestry };
}

test('audio cannot serve as direction, model rights, a recipe or source-track authority', t => {
  const f = fixture(t), output = f.save('recordings/brief-dialogue.wav', wav(.125));
  f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  const copy = f.save('recordings/brief-dialogue-copy.json', wav(.125));
  assert.equal(output.sha256, copy.sha256);
  const evidence = f.save('test-performance/speech-timing-evidence.json', { fixture: true });
  const { asset, brief, ancestry } = generatedBrief(f, { audio: f.selection('recording', output), evidence });
  const selected = { task: performance, asset, version: 'v1' };
  const recipe = JSON.parse(fs.readFileSync(path.join(f.root, brief.recipe.path), 'utf8'));
  const opened = monitorProtectedReads(t, f.root, [output, copy]);
  for (const ref of [output, copy]) {
    for (const role of ['direction', 'rights', 'recipe']) {
      const modified = f.save('test-performance/brief-with-dialogue-as-' + role + '.json', { ...brief, [role]: ref, speechAncestry: [ancestry] });
      assert.throws(() => admitBrief(f.root, modified, selected, 'init'), /Dialogue audio cannot supply/);
    }
    for (const field of ['track', 'authorization']) {
      const recast = f.save('test-performance/recast-recipe.json', { ...recipe, sources: [{ ...recipe.sources[0], [field]: ref }] });
      const modified = f.save('test-performance/recast-brief.json', { ...brief, recipe: recast, speechAncestry: [ancestry] });
      assert.throws(() => admitBrief(f.root, modified, selected, 'init'), /Dialogue audio cannot supply/);
    }
  }
  assert.deepEqual(opened, []);
  t.mock.restoreAll();
  const directed = f.save('test-performance/normal-direction.json', { notes: 'Synthetic intended expression.' });
  const authorized = f.save('test-performance/normal-brief.json', { ...brief, direction: directed, speechAncestry: [ancestry] });
  assert.deepEqual(admitBrief(f.root, authorized, selected, 'init').references.get(output.path).sha256, output.sha256);
});

test('imported speech cannot open protected VOICE cloning metadata as either ancestry or reviewed evidence', async t => {
  const f = fixture(t);
  const cloned = await f.makeCandidate('consented-cloning', 'speech-evidence-source', .375);
  const evidence = cloned.reference.transcript;
  const original = f.save('test-performance/independent-dialogue.wav', wav(.125));
  const { asset, brief, ancestry } = generatedBrief(f, { audio: f.selection('recording', original), evidence });
  const candidates = [evidence, ancestry].map((ref, index) => f.save('test-performance/brief-' + index + '.json',
    { ...brief, speechAncestry: [ref] }));
  const opened = monitorProtectedReads(t, f.root, [evidence]);
  for (const candidate of candidates)
    assert.throws(() => admitBrief(f.root, candidate, { task: performance, asset, version: 'v1' }, 'init'), protectedVoice);
  assert.deepEqual(opened, []);
});

test('status and recovery leave both names of a protected native operation claim unopened', async t => {
  for (const declared of ['claim index', 'attempt owner']) await t.test(declared, async sub => {
    const f = fixture(sub);
    const asset = 'actor', version = 'v1';
    const selected = { task: performance, asset, version, ...locations(performance, asset, version) };
    f.save(selected.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task: performance,
      asset, version, mode: 'directed' });
    await nativeOwnership.run(f.root, selected, 'init', async () => {});
    const status = () => createAdapter().run('status', { root: f.root, manifest: selected.manifest });
    const first = (await status()).nativeOperation;
    assert.equal(first.state, 'completed');
    const claim = f.lifecycle.identity(f.root, selected.host + '/native-operations/claim-000001.json');
    const owner = f.lifecycle.identity(f.root, first.attempt + '/owner.json');
    const physical = [claim, owner].map(ref => fs.statSync(path.join(f.root, ref.path), { bigint: true }));
    assert.equal(physical[0].ino, physical[1].ino);
    assert.deepEqual(physical.map(stat => stat.nlink), [2n, 2n]);
    await f.makeCandidate('consented-cloning', 'retained-protected-claim', .375,
      { transcript: declared === 'claim index' ? claim : owner });

    const opened = monitorProtectedReads(sub, f.root, [claim, owner]);
    const current = await status();
    assert.equal(current.nativeOperation.state, 'unverified');
    assert.match(current.nativeOperation.reason, protectedVoice);
    let recovered = false;
    await assert.rejects(nativeOwnership.run(f.root, selected, 'init', async () => { recovered = true; }), protectedVoice);
    assert.equal(recovered, false);
    assert.equal(fs.existsSync(path.join(f.root, selected.host, 'native-operations', 'claim-000002.json')), false);
    assert.deepEqual(opened, []);
  });
});

async function ownedDialogueFixture(t, f = fixture(t)) {
  const candidate = await f.makeCandidate('preset-speech', 'owned-launch-dialogue', .25, { native: true, reviewable: true });
  const acceptance = await f.acceptPreset(candidate);
  const evidence = f.save('test-performance/speech-review.txt', 'Synthetic exact take and speech track review.');
  const { asset, brief, ancestry } = generatedBrief(f, { audio: f.selection('VOICE', candidate.output, candidate.state),
    playable: { rate: 24000, length: '3840' }, evidence });
  const version = 'v1', selected = { task: performance, asset, version, ...locations(performance, asset, version) };
  f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  f.save(selected.taskRoot + '/TASK.md', '# Protected launch VOICE fixture');
  const input = f.save('test-performance/init-brief.json', { ...brief, speechAncestry: [ancestry] });
  const pinned = { apiVersion: 2, revision: 'c'.repeat(40), resourceCatalogSha256: 'd'.repeat(64) };
  const info = { pinned, capability: { apiVersions: [2], build: { cliSha256: 'e'.repeat(64) }, performance: {
    schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['init'], backends: []
  } } };
  const options = { root: f.root, task: performance, asset, version, actor: 'actor', brief: input.path };
  return { f, candidate, acceptance, info, selected, options };
}

test('publication keeps the original reviewed VOICE head across authority reads and renewed acceptance', async t => {
  const { f, candidate, acceptance, info, selected, options } = await ownedDialogueFixture(t);
  const adapter = createAdapter({ metadata: { verified: () => info }, lease: (_root, work) => work(),
    async execute(workflow, operation, _options, prepared, _info, _provisioning, hooks) {
      const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
      hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
      const request = JSON.parse(fs.readFileSync(path.join(f.root, prepared.requestRef.path), 'utf8'));
      const manifest = f.save(selected.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe: request.recipe });
      return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
        requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
        data: { stage: 'initialized', mode: 'generated', manifest } };
    } });
  const { manifest } = await adapter.run('init', options);
  const state = JSON.parse(fs.readFileSync(path.join(f.root, selected.host, 'state.json'), 'utf8'));
  const { recheck, revalidateDialogue } = adapter.revalidatePublication(f.root, selected, state, manifest);
  assert.doesNotThrow(recheck);
  const distribution = f.save('test-performance/distribution.txt', 'Synthetic late distribution evidence');
  const open = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (!changed && file === path.join(f.root, distribution.path)) {
      changed = true;
      f.review(candidate, 'content', 'rejected');
      f.lifecycle.recordReview({ root: f.root, stateFile: candidate.stateFile, review: acceptance.content.path });
    }
    return fd;
  });
  identity(f.root, distribution);
  assert.ok(changed);
  assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview, 'accepted');
  assert.doesNotThrow(adapter.revalidatePublication(f.root, selected, state, manifest).recheck);
  assert.throws(recheck, /selected dialogue admission changed/);
  const after = adapter.revalidatePublication(f.root, selected, state, manifest, undefined, undefined, revalidateDialogue);
  assert.throws(after.recheck, /selected dialogue admission changed/);
});

test('engine policy preflight refuses protected VOICE paths and their aliases before content opens', async t => {
  for (const policy of ['ENGINE.md', 'ARCHITECTURE.md']) {
    for (const alias of [false, true]) await t.test(policy + (alias ? ' hard link' : ' direct'), async sub => {
      const f = fixture(sub);
      f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
      const source = f.save(alias ? 'private/policy-transcript.txt' : policy, 'Protected synthetic cloning transcript');
      await f.makeCandidate('consented-cloning', 'protected-policy', .375, { transcript: source });
      if (alias) {
        const name = path.join(f.root, policy);
        if (fs.existsSync(name)) fs.unlinkSync(name);
        fs.linkSync(path.join(f.root, source.path), name);
      }
      const opened = monitorProtectedReads(sub, f.root, [source, { path: policy }]);
      assert.throws(() => collectPolicy(f.root, performance, {}, null, collect(f.root, new Map())),
        alias ? /single.link/ : protectedVoice);
      assert.deepEqual(opened, []);
    });
  }
});

test('policy parsing reads verified bytes after its initial identity check', async t => {
  for (const policy of ['STYLE.md', 'ENGINE.md', 'ARCHITECTURE.md']) await t.test(policy, async sub => {
    const f = fixture(sub);
    for (const name of ['STYLE.md', 'ARCHITECTURE.md']) f.save(name, fs.readFileSync(path.join(__dirname, '..', name)));
    require('../commands/lib/engine-contract.cjs').generate(f.root, 'THREEJS', { inline: true });
    const source = f.save('private/policy-alias.txt', 'Protected synthetic cloning document');
    await f.makeCandidate('consented-cloning', 'late-policy-alias', .375, { transcript: source });
    const original = runtimeFiles.hash;
    let opened;
    sub.mock.method(runtimeFiles, 'hash', (file, ...options) => {
      const digest = original(file, ...options);
      if (!opened && file === path.join(f.root, policy)) {
        fs.unlinkSync(file);
        fs.linkSync(path.join(f.root, source.path), file);
        opened = monitorProtectedReads(sub, f.root, [source, { path: policy }]);
      }
      return digest;
    });
    assert.throws(() => collectPolicy(f.root, performance, {}, null, collect(f.root, new Map())),
      /single.link|Missing, linked or oversized/);
    assert.deepEqual(opened, []);
  });
});

test('VOICE rejection during durable launch bookkeeping prevents a spawn and retires the operation claim', async t => {
  const { f, candidate, info, selected, options } = await ownedDialogueFixture(t);
  let launched = false, rejectedDuringWrite = false;
  const adapter = createAdapter({ metadata: { verified: () => info }, lease: (_root, work) => work(),
    async execute(_workflow, _operation, _options, prepared, _info, _provisioning, hooks) {
      const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
      const link = fs.linkSync;
      t.mock.method(fs, 'linkSync', (source, destination) => {
        link(source, destination);
        if (!rejectedDuringWrite && path.basename(destination) === 'launch.json') {
          rejectedDuringWrite = true;
          f.review(candidate, 'content', 'rejected');
        }
      });
      hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
      launched = true;
      assert.fail('The protected operation reached spawn after VOICE rejection.');
    } });
  await assert.rejects(adapter.run('init', options), /Current VOICE technical and independent content decisions/);
  assert.equal(rejectedDuringWrite, true);
  assert.equal(launched, false);
  assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview, 'rejected');
  const { nativeOperation } = await adapter.run('status', { root: f.root, manifest: selected.manifest });
  assert.equal(nativeOperation.state, 'failed');
  const attempt = path.join(f.root, nativeOperation.attempt);
  const closed = JSON.parse(fs.readFileSync(path.join(attempt, 'closed.json'), 'utf8'));
  assert.equal(closed.state, 'spawn-failed');
  assert.equal(closed.spawned, false);
  assert.equal(closed.pid, null);
  assert.equal(fs.existsSync(path.join(attempt, 'child.json')), false);
  await assert.rejects(nativeOwnership.run(f.root, selected, 'compose', async () => {
    assert.fail('A failed init cannot authorize composition.');
  }), /Performance initialization is incomplete/);
  const failedOwner = JSON.parse(fs.readFileSync(path.join(attempt, 'owner.json'), 'utf8'));
  assert.equal(await nativeOwnership.run(f.root, selected, 'init', async owner => owner.predecessor.observation,
    failedOwner.initializationSha256), 'failed');
});

test('guarded host receipt commitment returns the exact serialized single-link result', t => {
  const f = fixture(t), destination = 'test-performance/result.json';
  const value = { stage: 'initialized', approved: true };
  let checked = false;
  const result = writePerformance(f.root, destination, value, () => {
    checked = true;
    assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  });
  assert.equal(checked, true);
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  assert.deepEqual(result, { path: destination, sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.deepEqual(fs.readFileSync(path.join(f.root, destination)), bytes);
  assert.equal(fs.statSync(path.join(f.root, destination)).nlink, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'test-performance')), ['result.json']);
});

test('a late change to verified preset review or timing evidence blocks the host receipt', async t => {
  const edit = ['technical report', 'content review', 'independent decision', 'native timing provenance'].map(role => [role, false]);
  for (const [role, remove] of [...edit, ['independent decision', true]]) {
    await t.test(remove ? 'independent decision removed during final WAV read' : role, async sub => {
      const f = fixture(sub);
      const candidate = await f.makeCandidate('preset-speech', 'receipt-evidence', .25, { native: true, reviewable: true });
      const { technical, content } = await f.acceptPreset(candidate);
      const contentReview = JSON.parse(fs.readFileSync(path.join(f.root, content.path), 'utf8'));
      const manifest = JSON.parse(fs.readFileSync(path.join(f.root, candidate.manifest.path), 'utf8'));
      const target = {
        'technical report': technical, 'content review': content,
        'independent decision': contentReview.sourceEvidence, 'native timing provenance': manifest.generation.parameters.nativeSettings
      }[role];
      const grant = f.selection('VOICE', candidate.output, candidate.state);
      const admission = admitDialogue(f.root, performance, purpose, grant);
      const open = fs.openSync, stateFile = path.join(f.root, candidate.stateFile);
      const wavPath = path.join(f.root, candidate.output.path);
      const evidencePath = path.join(f.root, target.path);
      let revalidated = false, changed = false, wavDescriptor;
      sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
        const absolute = typeof file === 'string' ? path.resolve(file) : '';
        if (!remove && revalidated && !changed && absolute === stateFile) {
          changed = true;
          fs.appendFileSync(evidencePath, ' ');
        }
        const fd = open(file, flags, ...args);
        if (remove && absolute === wavPath) wavDescriptor = fd;
        return fd;
      });
      if (remove) {
        const read = fs.readSync;
        sub.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
          const count = read(fd, bytes, offset, length, position);
          if (!changed && fd === wavDescriptor && length === 12 && position === 0 && bytes.toString('ascii', 0, 4) === 'RIFF') {
            changed = true;
            fs.unlinkSync(evidencePath);
          }
          return count;
        });
      }
      const receipt = 'test-performance/approved-result.json';
      let failure;
      try {
        writePerformance(f.root, receipt, { stage: 'initialized' }, () => {
          const verify = admission.revalidateVoice();
          revalidated = true;
          return verify;
        });
      } catch (error) { failure = error; }
      assert.equal(changed, true);
      if (remove) assert.equal(fs.existsSync(evidencePath), false);
      else assert.notEqual(f.lifecycle.identity(f.root, target.path).sha256, target.sha256);
      assert.equal(fs.existsSync(path.join(f.root, receipt)), false);
      assert.match(failure?.message ?? '', /The VOICE approval evidence changed during handoff/);
    });
  }
});

test('native initialization commits only the verified dialogue and owned result', async t => {
  for (const timing of ['fresh policy admission', 'pending result fsync', 'pending result edited during the callback',
    'pending result replaced with protected VOICE alias', 'result edited just after link',
    'VOICE rejection during pending privacy scans', 'VOICE rejection during linked privacy scans']) await t.test(timing, async sub => {
    const f = fixture(sub);
    const protectedSource = timing.endsWith('protected VOICE alias')
      ? (await f.makeCandidate('consented-cloning', 'protected-result-replacement', .375)).reference.transcript : null;
    const { candidate, info, selected, options } = await ownedDialogueFixture(sub, f);
    const afterLink = timing === 'result edited just after link';
    const duringPrivacy = timing.endsWith('privacy scans');
    const changesPending = afterLink || timing.startsWith('pending result') && timing !== 'pending result fsync';
    let rejected = false, changedPending = false, protectedOpens, originalPending;
    const rejectTake = () => {
      rejected = true;
      f.review(candidate, 'content', 'rejected');
    };
    const adapter = createAdapter({ metadata: { verified: () => info }, lease: (_root, work) => work(),
      async execute(workflow, operation, _options, prepared, _info, _provisioning, hooks) {
        const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
        hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
        const request = JSON.parse(fs.readFileSync(path.join(f.root, prepared.requestRef.path), 'utf8'));
        const manifest = f.save(selected.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe: request.recipe });
        const open = fs.openSync, sync = fs.fsyncSync, style = path.join(f.root, 'STYLE.md');
        const lifecycle = path.join(f.root, candidate.stateFile);
        const final = path.join(f.root, selected.host, 'init-result.json');
        let pending, pendingFile, dialogueObserved = false;
        sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
          const fd = open(file, flags, ...args);
          if (timing === 'fresh policy admission' && !rejected && path.resolve(file) === style) rejectTake();
          if (duringPrivacy && !rejected && dialogueObserved && path.resolve(file) === lifecycle
              && fs.existsSync(final) === (timing === 'VOICE rejection during linked privacy scans')) {
            const old = fs.statSync(pendingFile, { bigint: true });
            const expected = fs.readFileSync(pendingFile);
            rejectTake();
            const current = fs.statSync(pendingFile, { bigint: true });
            assert.equal(current.ino, old.ino);
            assert.deepEqual(fs.readFileSync(pendingFile), expected);
            originalPending = current.nlink;
          }
          if (typeof file === 'string' && typeof flags === 'string' && flags.startsWith('wx')
              && path.basename(file).startsWith('init-result.json.') && file.endsWith('.pending')) {
            pending = fd;
            pendingFile = file;
          }
          return fd;
        });
        if (timing === 'pending result fsync') sub.mock.method(fs, 'fsyncSync', fd => {
          sync(fd);
          if (!rejected && fd === pending) rejectTake();
        });
        if (duringPrivacy) {
          const revalidate = prepared.revalidateAdmission;
          prepared.revalidateAdmission = () => {
            const verify = revalidate();
            if (pendingFile) dialogueObserved = true;
            return verify;
          };
        }
        if (afterLink) {
          const link = fs.linkSync;
          sub.mock.method(fs, 'linkSync', (source, destination) => {
            link(source, destination);
            if (!changedPending && path.basename(destination) === 'init-result.json') {
              changedPending = true;
              fs.writeFileSync(destination, '{"candidate":"linked bytes replaced"}');
            }
          });
        } else if (changesPending) {
          const revalidate = prepared.revalidateAdmission;
          prepared.revalidateAdmission = () => {
            if (pendingFile && !changedPending) {
              changedPending = true;
              if (protectedSource) {
                fs.unlinkSync(pendingFile);
                fs.linkSync(path.join(f.root, protectedSource.path), pendingFile);
                protectedOpens = monitorProtectedReads(sub, f.root, [protectedSource, { path: pendingFile }]);
              } else fs.writeFileSync(pendingFile, '{"candidate":"substituted"}');
            }
            return revalidate();
          };
        }
        return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
          requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
          data: { stage: 'initialized', mode: 'generated', manifest } };
      } });
    await assert.rejects(adapter.run('init', options), changesPending ? /Pending or committed performance metadata changed/
      : duringPrivacy ? /The VOICE lifecycle changed during handoff/ : /Current VOICE technical and independent content decisions/);
    assert.equal(rejected, !changesPending);
    assert.equal(changedPending, changesPending);
    if (duringPrivacy) assert.equal(originalPending, timing === 'VOICE rejection during linked privacy scans' ? 2n : 1n);
    if (protectedSource) assert.deepEqual(protectedOpens, []);
    assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview, changesPending ? 'accepted' : 'rejected');
    const host = path.join(f.root, selected.host);
    assert.equal(fs.existsSync(path.join(host, 'init-result.json')), false);
    assert.equal(fs.readdirSync(host).some(name => name.startsWith('init-result.json.')), Boolean(protectedSource));
    assert.ok(fs.existsSync(path.join(f.root, selected.manifest)));
    assert.equal((await adapter.run('status', { root: f.root, manifest: selected.manifest })).nativeOperation.state, 'failed');
  });
});

for (const boundary of ['ordinary commitment', 'recovery', 'composition', 'final dialogue read']) test(
  'performance checks actual dialogue ownership and engine discovery during ' + boundary, async t => {
  const f = fixture(t);
  const interrupted = boundary === 'recovery', composing = boundary === 'composition';
  const changesEngine = boundary === 'final dialogue read';
  const audioBytes = wav(.125);
  const recording = f.save('recordings/recovery.wav', audioBytes);
  const pendingVoice = await f.makeCandidate('preset-speech', 'pending-recovery-copy', .25, { pending: true });
  const evidence = f.save('test-performance/recovery-track-review.txt', 'Synthetic timing review evidence.');
  const { asset, brief, ancestry } = generatedBrief(f, { audio: f.selection('recording', recording), evidence });
  const selected = locations(performance, asset, 'v1');
  f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  f.save(selected.taskRoot + '/TASK.md', '# Synthetic recovery fixture');
  const input = f.save('test-performance/recovery-brief.json', { ...brief, speechAncestry: [ancestry] });
  const pinned = { apiVersion: 2, revision: 'c'.repeat(40), resourceCatalogSha256: 'd'.repeat(64) };
  const build = { cliSha256: 'e'.repeat(64) };
  const info = { executable: process.execPath, pinned, capability: { apiVersions: [2], build, performance: {
    schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['init', 'compose'], backends: []
  } } };
  const buildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
  f.save('model-to-performance', `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [operation, ...args] = process.argv.slice(2);
const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, index) => args.slice(index * 2, index * 2 + 2)));
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), request = JSON.parse(requestBytes);
const contextBytes = fs.readFileSync(flags['--host-context']), context = JSON.parse(contextBytes);
function save(file, value) {
  const bytes = JSON.stringify(value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return { path: file, sha256: digest(bytes) };
}
let data;
if (operation === 'init') {
  const manifest = save(request.output + '/manifest.json', {
    schemaVersion: 'bubo-performance-manifest/v1', task: context.task, directory: request.output,
    mode: 'generated', hostPolicySha256: 'a'.repeat(64), runtimeBuildSha256: ${JSON.stringify(buildSha256)}, recipe: request.recipe });
  data = { stage: 'initialized', mode: 'generated', manifest };
} else if (operation === 'compose') {
  const folder = path.posix.dirname(request.manifest.path) + '/composition';
  data = { stage: 'composed', manifest: request.manifest,
    curves: save(folder + '/curves.json', { schemaVersion: 'bubo-face-curves/v1' }),
    composition: save(folder + '/receipt.json', { schemaVersion: 'bubo-performance-composition/v1' }) };
} else throw new Error('Unexpected fixture stage ' + operation);
process.stdout.write(JSON.stringify({ schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded',
  workflow: 'model-to-performance', operation, requestId: request.requestId, requestSha256: digest(requestBytes),
  hostContextSha256: digest(contextBytes), data }));
`);
  const options = { root: f.root, task: performance, asset, version: 'v1', actor: 'actor', brief: input.path };
  const copied = path.join(f.root, pendingVoice.staging, 'copied.wav');
  const receiptName = composing ? 'composition-result.json' : 'init-result.json';
  const writer = f.save('receipt-interruption.cjs', `
const fs = require('node:fs'), path = require('node:path');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
if (${interrupted}) {
  const link = fs.linkSync;
  fs.linkSync = (from, to) => { link(from, to); if (path.basename(to) === 'init-result.json') process.exit(89); };
} else {
  const unlink = fs.unlinkSync;
  let retired = false, wavDescriptor;
  fs.unlinkSync = file => {
    unlink(file);
    if (path.basename(file).startsWith(${JSON.stringify(receiptName + '.')}) && file.endsWith('.pending')) {
      retired = true;
      if (${changesEngine}) return;
      const copy = ${JSON.stringify(copied)};
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, Buffer.from(${JSON.stringify(audioBytes.toString('base64'))}, 'base64'));
    }
  };
  if (${changesEngine}) {
    const open = fs.openSync, read = fs.readSync;
    fs.openSync = (file, ...args) => {
      const fd = open(file, ...args);
      if (retired && file === ${JSON.stringify(path.join(f.root, recording.path))}) wavDescriptor = fd;
      return fd;
    };
    fs.readSync = (fd, bytes, offset, length, position) => {
      const count = read(fd, bytes, offset, length, position);
      if (retired && fd === wavDescriptor && length === 12 && position === 0 && !fs.existsSync('project.godot')) {
        fs.writeFileSync('project.godot', 'Synthetic conflicting engine marker.', { flag: 'wx' });
      }
      return count;
    };
  }
}
const adapter = createAdapter({ metadata: { verified: () => (${JSON.stringify(info)}) } });
adapter.run('init', ${JSON.stringify(options)})
  .then(data => ${composing} ? adapter.run('compose', { root: process.cwd(), manifest: data.manifest.path }) : data)
  .catch(error => { console.error(error); process.exitCode = 1; });
`);
  const child = spawnSync(process.execPath, [path.join(f.root, writer.path)],
    { cwd: f.root, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const receipt = path.join(f.root, selected.host, receiptName);
  if (!interrupted) {
    assert.equal(child.status, 1, child.stderr || child.error?.message || 'The writer committed stale performance evidence.');
    if (changesEngine) {
      assert.match(child.stderr, /Engine discovery changed during receipt commitment/);
      assert.ok(fs.existsSync(path.join(f.root, 'project.godot')));
    } else {
      assert.match(child.stderr, managed);
      assert.deepEqual(fs.readFileSync(copied), audioBytes);
    }
    assert.equal(fs.existsSync(receipt), false);
    assert.ok(!fs.readdirSync(path.dirname(receipt)).some(name => name.startsWith(receiptName + '.')));
    if (composing) assert.ok(fs.existsSync(path.join(f.root, selected.host, 'init-result.json')));
    return;
  }
  assert.equal(child.status, 89, child.stderr || child.error?.message);
  const pending = fs.readdirSync(path.dirname(receipt)).find(name => /^init-result\.json\..*\.pending$/.test(name));
  assert.ok(pending);
  const alias = path.join(path.dirname(receipt), pending);
  const unlink = fs.unlinkSync;
  let copiedAtRetirement = false;
  const hook = t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (file === alias) {
      f.save(pendingVoice.staging + '/copied.wav', audioBytes);
      copiedAtRetirement = true;
    }
  });
  const adapter = createAdapter({ metadata: { verified: () => info },
    execute() { assert.fail('Receipt recovery cannot launch another Bubo operation.'); } });
  await assert.rejects(adapter.run('init', options), managed);
  assert.ok(copiedAtRetirement);
  assert.equal(fs.statSync(receipt).nlink, 1);
  assert.equal((await adapter.run('status', { root: f.root, manifest: selected.manifest })).stage, 'initialization-incomplete');
  hook.mock.restore();
  unlink(copied);
  assert.equal((await adapter.run('init', options)).stage, 'initialized');
});

test('admit-voice, diagnostic and retained brief metadata never open a protected selection or its hard-link alias', async t => {
  const f = fixture(t);
  const output = f.save('recordings/independent.wav', wav(.125));
  const selected = f.selection('recording', output);
  const original = f.save('sealed/voice-selection.json', selected);
  const safe = f.save('recordings/independent-selection.json', JSON.stringify({ ...selected,
    authorization: f.selection('recording', output).authorization }) + '\n');
  const cloning = await f.makeCandidate('consented-cloning', 'private-selection-source', .375, { transcript: original });
  f.save('.hephaera/.cache/tasks/' + performance + '/TASK.md', '# Synthetic performance fixture');
  const asset = 'actor', version = 'v1', retained = locations(performance, asset, version);
  const manifest = f.save(retained.manifest, { synthetic: true });
  f.save(retained.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task: performance, asset, version,
    mode: 'directed', brief: original });
  f.save(retained.host + '/init-result.json', { manifest });
  const alias = 'recordings/private-alias.json';
  fs.linkSync(path.join(f.root, original.path), path.join(f.root, alias));
  const archived = 'sealed/archived-selection-copy.json';
  const originalBytes = fs.readFileSync(path.join(f.root, original.path));
  f.save(archived, originalBytes);
  const header = f.lifecycle.loadHeader({ root: f.root, stateFile: cloning.stateFile }).asset;
  assert.deepEqual(header.cloningReferenceSizes.find(file => file.path === original.path), { ...original, bytes: originalBytes.length });
  const opened = monitorProtectedReads(t, f.root, [original, { path: alias }, { path: archived }]);
  const command = require(path.join(f.root, '.hephaera/commands/lib/model-to-performance-command.cjs'));
  const argumentsFor = (operation, name) => operation === 'admit-voice'
    ? [operation, '--root', f.root, '--task', performance, '--purpose', purpose, '--selection', name]
    : [operation, '--root', f.root, '--brief', name];
  for (const operation of ['admit-voice', 'doctor']) {
    await assert.rejects(() => command.run(argumentsFor(operation, original.path)), protectedVoice);
    await assert.rejects(() => command.run(argumentsFor(operation, alias)), /requires a single-link file/);
  }
  const status = await command.run(['status', '--root', f.root, '--manifest', retained.manifest]);
  assert.equal(status.stage, 'stale');
  assert.match(status.reason, protectedVoice);
  assert.deepEqual((await command.run(argumentsFor('admit-voice', safe.path))).output, output);
  fs.unlinkSync(path.join(f.root, alias));
  fs.unlinkSync(path.join(f.root, original.path));
  for (const operation of ['admit-voice', 'doctor'])
    await assert.rejects(() => command.run(argumentsFor(operation, archived)), protectedVoice);
  assert.deepEqual((await command.run(argumentsFor('admit-voice', safe.path))).output, output);
  assert.deepEqual(opened, []);
});

test('a VOICE revision restores verified sizes for a touched legacy cloning declaration', async t => {
  const f = fixture(t);
  const output = f.save('recordings/revision-dialogue.wav', wav(.125));
  const selected = f.selection('recording', output);
  const original = f.save('sealed/legacy-selection.json', selected);
  const archived = f.save('recordings/archived-selection.json', fs.readFileSync(path.join(f.root, original.path)));
  const safe = f.save('recordings/independent-revision-selection.json', JSON.stringify({ ...selected,
    authorization: f.selection('recording', output).authorization }) + '\n');
  const clone = await f.makeCandidate('consented-cloning', 'legacy-extents', .375, { transcript: original, pending: true });
  const { cloningReferenceSizes, ...legacy } = f.lifecycle.loadHeader({ root: f.root, stateFile: clone.stateFile }).asset;
  assert.ok(cloningReferenceSizes.some(item => item.path === original.path));
  const originalState = f.save(clone.stateFile, legacy);
  const originalFile = path.join(f.root, original.path);
  const expectedBytes = fs.statSync(originalFile).size;
  f.save('.hephaera/.cache/tasks/' + performance + '/TASK.md', '# Authorized revision fixture with an independent task contract\n');
  const command = require(path.join(f.root, '.hephaera/commands/lib/model-to-performance-command.cjs'));
  const receive = name => command.run(['admit-voice', '--root', f.root, '--task', performance, '--purpose', purpose, '--selection', name]);

  await t.test('an ambiguous legacy extent requires no private body read', async sub => {
    const reads = monitorProtectedReads(sub, f.root, [original, archived]);
    const openStat = fs.lstatSync;
    const writtenWithinRecordedTick = BigInt(Date.parse(legacy.createdAt)) * 1_000_000n + 200_000n;
    observeMethod(sub, fs, 'lstatSync', (name, options) => {
      const stat = openStat(name, options);
      if (name === originalFile && options?.bigint && stat?.isFile()) {
        stat.mtimeNs = writtenWithinRecordedTick;
        stat.ctimeNs = writtenWithinRecordedTick;
      }
      return stat;
    });
    await assert.rejects(() => receive(safe.path), /Verify the legacy reference sizes through an authorized VOICE revision/);
    await assert.rejects(() => receive(archived.path), protectedVoice);
    assert.deepEqual(reads, []);
  });
  const touched = new Date(Date.parse(legacy.createdAt) + 2000);
  fs.utimesSync(originalFile, touched, touched);
  const revised = await f.revise(clone);
  assert.equal(revised.generation, false);
  assert.deepEqual(f.lifecycle.identity(f.root, clone.stateFile), originalState);
  const revisedState = f.lifecycle.loadHeader({ root: f.root, stateFile: revised.stateFile }).asset;
  assert.deepEqual(revisedState.parent, originalState);
  assert.deepEqual(revisedState.cloningReferenceSizes.find(item => item.path === original.path), { ...original, bytes: expectedBytes });

  const reads = monitorProtectedReads(t, f.root, [original, archived]);
  assert.deepEqual((await receive(safe.path)).output, output);
  await assert.rejects(() => receive(archived.path), protectedVoice);
  assert.deepEqual(reads, []);
});

test('verified VOICE extents apply across cloned paths in either declaration order', async t => {
  const f = fixture(t);
  const audio = f.save('recordings/ordinary-sidecar.json', { description: 'An independent metadata document.' });
  const original = f.save('sealed/archived-source.txt', 'A fixed private source used in two synthetic declarations.');
  const verified = f.save('other-source/reference.txt', fs.readFileSync(path.join(f.root, original.path)));
  const prior = await f.makeCandidate('consented-cloning', 'legacy-copied-source', .375, { transcript: original, pending: true });
  const { asset: priorAsset } = f.lifecycle.loadHeader({ root: f.root, stateFile: prior.stateFile });
  f.save(prior.stateFile, { ...priorAsset,
    cloningReferenceSizes: priorAsset.cloningReferenceSizes.filter(item => item.path !== original.path) });
  const stamp = new Date(Date.parse(priorAsset.createdAt) + 2000);
  fs.utimesSync(path.join(f.root, original.path), stamp, stamp);
  const current = await f.makeCandidate('consented-cloning', 'verified-copied-source', .375, {
    transcript: verified, pending: true, referenceFolder: 'other-source', localUsePath: 'voice-admin/other-local-use.json'
  });
  const { asset: currentAsset } = f.lifecycle.loadHeader({ root: f.root, stateFile: current.stateFile });
  const copied = f.save('recordings/declared-copy.txt', fs.readFileSync(path.join(f.root, original.path)));
  const assetFolder = state => path.posix.basename(path.posix.dirname(path.posix.dirname(state.stateFile)));
  const voiceFolder = path.resolve(f.root, path.posix.dirname(path.posix.dirname(path.posix.dirname(prior.stateFile))));
  const originalFile = path.join(f.root, original.path);
  const verifiedFile = path.join(f.root, verified.path);
  const beforeDeclaration = asset => BigInt(Date.parse(asset.createdAt) - 2000) * 1_000_000n;
  const sizeFacts = currentAsset.cloningReferenceSizes;
  for (const exact of [true, false]) {
    if (!exact) f.save(current.stateFile, { ...currentAsset,
      cloningReferenceSizes: sizeFacts.filter(item => item.path !== verified.path) });
    for (const order of [[prior, current], [current, prior]]) {
      const extentLabel = exact ? 'verified extent' : 'disagreeing legacy estimates';
      const visitLabel = order[0] === prior ? 'original path first' : 'copied path first';
      await t.test(`${extentLabel}, ${visitLabel}`, sub => {
        const names = order.map(assetFolder);
        const visited = [];
        const stat = fs.lstatSync;
        observeMethod(sub, fs, 'lstatSync', (name, opts) => {
          const result = stat(name, opts);
          if (!opts?.bigint || !result?.isFile() || name !== originalFile && name !== verifiedFile) return result;
          const isOriginal = name === originalFile;
          const earlier = beforeDeclaration(isOriginal ? priorAsset : currentAsset);
          result.mtimeNs = earlier;
          result.ctimeNs = earlier;
          if (isOriginal) result.size += 1n;
          return result;
        });
        const open = fs.opendirSync;
        observeMethod(sub, fs, 'opendirSync', (name, opts) => {
          const handle = open(name, opts);
          if (path.resolve(name) !== voiceFolder) return handle;
          const entries = new Map();
          try {
            for (let entry = handle.readSync(); entry; entry = handle.readSync()) entries.set(entry.name, entry);
          } finally { handle.closeSync(); }
          assert.deepEqual(new Set(entries.keys()), new Set(names));
          let index = 0;
          return { readSync() {
            const next = names[index++];
            if (!next) return null;
            visited.push(next);
            return entries.get(next);
          }, closeSync() {} };
        });
        const reads = monitorProtectedReads(sub, f.root, [original, verified, copied]);
        if (exact) assert.doesNotThrow(() => assertNoManagedVoiceMetadata(f.root, audio.path));
        else assert.throws(() => assertNoManagedVoiceMetadata(f.root, audio.path), /Verify the legacy reference sizes/);
        assert.throws(() => assertNoManagedVoiceMetadata(f.root, copied.path), protectedVoice);
        assert.deepEqual(visited, [...names, ...names]);
        assert.deepEqual(reads, []);
      });
    }
  }
});

test('the protected VOICE hook rejects an actual hard link under a task-local observation name', async t => {
  const f = fixture(t);
  const cloned = await f.makeCandidate('consented-cloning', 'hard-link-source', .375);
  const transcript = cloned.reference.transcript;
  const alias = '.hephaera/.cache/tasks/' + performance + '/runtime-evidence/observations.json';
  fs.mkdirSync(path.dirname(path.join(f.root, alias)), { recursive: true });
  fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, alias));
  const unrelated = f.save('diagnostic-fixture/receipt.json', { fixture: true });
  fs.linkSync(path.join(f.root, unrelated.path), path.join(f.root, 'diagnostic-fixture/pending.json'));
  const opened = monitorProtectedReads(t, f.root, [transcript, { path: alias }, unrelated]);
  assert.throws(() => assertNoProtectedVoiceIdentity(f.root, { path: alias, sha256: transcript.sha256 }), protectedVoice);
  assert.doesNotThrow(() => assertNoProtectedVoiceIdentity(f.root, unrelated));
  assert.throws(() => assertNoProtectedVoiceReference(f.root, unrelated), /requires a single-link file/);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, alias), /requires a single-link file/);
  assert.throws(() => assertNoProtectedVoiceReference(f.root, { path: alias, sha256: transcript.sha256 }), /private VOICE|protected VOICE/);
  assert.deepEqual(opened, []);
});

test('calibration and contact results leave exact-path hard links to protected VOICE data unopened', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'diagnostic-privacy', .375)).reference.transcript;
  const selected = locations(performance, 'actor', 'v1');
  const calibration = require('../commands/lib/performance-calibration.cjs');
  const contact = require('../commands/lib/performance-contact-qa.cjs');
  const attempt = 'calibrate-' + 'a'.repeat(32), directory = selected.staging + '/' + attempt;
  const privateReceipt = selected.output + '/calibration/' + attempt + '/receipt.json';
  const contactReport = selected.output + '/contact-qa/' + 'b'.repeat(32) + '/contact-qa/contact-qa.json';
  function alias(name) {
    const target = path.join(f.root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.linkSync(path.join(f.root, transcript.path), target);
    return { path: name, sha256: transcript.sha256 };
  }

  const rigFingerprint = 'c'.repeat(64), clip = 'PerformanceFace';
  const peak = { channel: 'wink', value: .7 };
  const poses = [{ id: 'neutral', kind: 'neutral', controls: [] },
    { id: 'peak/wink', kind: 'isolated-peak', controls: [peak] }];
  const delivered = poses.map((pose, index) => ({ ...pose, startTick: String(index * 12),
    holdStartTick: String(index * 12 + 4), holdEndTick: String(index * 12 + 8), endTick: String((index + 1) * 12) }));
  const admitted = { mode: 'directed', stage: 'rig-calibration-verified', rigFingerprint, clip,
    manifest: f.save(selected.manifest, { fixture: true }),
    calibration: f.save('diagnostic-fixture/plan.json', { fixture: true }),
    rigReceipt: f.save(selected.output + '/rig-receipt.json', { fixture: true }),
    inspection: f.save(selected.staging + '/inspection.json', { fixture: true }),
    controlCoverage: [], poses, peaks: new Map([[peak.channel, peak]]) };
  const { peaks, ...result } = admitted;
  const curves = f.save(directory + '/calibration-curves.json', { schemaVersion: 'bubo-performance-curves/v1',
    clock, rigFingerprint, channels: [{ id: peak.channel }] });
  const diagnosticGlb = f.save(directory + '/bake/performance.glb', 'synthetic diagnostic GLB');
  const bindings = f.save(directory + '/bake/bindings.json', { schemaVersion: 'bubo-performance-blender-bindings/v1',
    clip, clock, rigFingerprint });
  const verification = f.save(directory + '/verify/verification.json', { schemaVersion: 'bubo-performance-blender-verification/v1',
    blenderVersion: '4.5.18', freshImport: true, glb: diagnosticGlb, bindings, curves,
    metrics: { reimport: { sampledTargets: 1, maxWeightError: 0, maxRotationTravelErrorDegrees: 0 } } });
  const aliasBlend = alias(directory + '/bake/performance.blend');
  const aliasReceipt = alias(privateReceipt), aliasReport = alias(contactReport);
  const outcomes = { ...result, clock, poses: delivered, curves, bindings, diagnosticGlb, verification, evidence: aliasReceipt };
  const contactAdmission = { mode: 'directed', manifest: admitted.manifest,
    bakeReceipt: f.save(selected.output + '/bake-receipt.json', { fixture: true }),
    package: f.save(selected.staging + '/bake-' + 'd'.repeat(32) + '/portable/package.json', { fixture: true }),
    glb: diagnosticGlb, probes: f.save('diagnostic-fixture/probes.json', { fixture: true }) };
  const blendReads = monitorProtectedReads(t, f.root, [transcript, aliasBlend]);
  assert.throws(() => calibration.checkedResult(f.root, selected, admitted, { ...outcomes, blend: aliasBlend }), protectedVoice);
  assert.deepEqual(blendReads, []);
  t.mock.restoreAll();
  fs.unlinkSync(path.join(f.root, aliasBlend.path));
  const blend = f.save(aliasBlend.path, 'synthetic diagnostic Blender source');
  const opened = monitorProtectedReads(t, f.root, [transcript, aliasReceipt, aliasReport]);
  assert.throws(() => calibration.checkedResult(f.root, selected, admitted, { ...outcomes, blend }), protectedVoice);
  assert.throws(() => contact.checkedResult(f.root, selected, contactAdmission, {
    ...contactAdmission, stage: 'contact-measured', evidence: aliasReport
  }), protectedVoice);
  assert.deepEqual(opened, []);
});

test('retained review and native speech discovery leave linked VOICE transcript bytes unopened', async t => {
  const f = fixture(t);
  const source = (await f.makeCandidate('consented-cloning', 'discovery-source', .375)).reference.transcript;
  const selected = { task: performance, ...locations(performance, 'actor', 'v1') };
  const attempt = inferenceLocations(performance).output + '/audio2face/attempts/' + 'a'.repeat(32);
  const decision = selected.host + '/decisions/rig/000001.json';
  const nativeTrack = attempt + '/speech-track.json';
  for (const alias of [decision, nativeTrack]) {
    fs.mkdirSync(path.dirname(path.join(f.root, alias)), { recursive: true });
    fs.linkSync(path.join(f.root, source.path), path.join(f.root, alias));
  }
  const bytes = fs.statSync(path.join(f.root, source.path)).size;
  const submitted = f.save('recordings/submitted-track.json', Buffer.alloc(bytes, 0x31));
  const opened = monitorProtectedReads(t, f.root, [source, { path: decision }, { path: nativeTrack }]);
  assert.throws(() => latest(f.root, selected, 'rig'), /Performance review record changed: 000001\.json/);
  assert.throws(() => isNativeTrack(f.root, submitted), /single-link file/);
  assert.deepEqual(opened, []);
});

test('Audio2Face checks the selected worker role and inventory before opening any worker bytes', async t => {
  const f = fixture(t);
  const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
  const executable = target === 'win-x64' ? 'bubo-audio2face.exe' : 'bubo-audio2face';
  const toolRoot = 'tools/speech';
  const source = f.save(toolRoot + '/' + executable, 'Private synthetic cloning transcript.');
  await f.makeCandidate('consented-cloning', 'attempt-tool-source', .375, { transcript: source });
  const wrongName = toolRoot + '/wrong-tool.txt';
  fs.linkSync(path.join(f.root, source.path), path.join(f.root, wrongName));
  const alias = { path: wrongName, sha256: source.sha256 };
  const model = f.save(toolRoot + '/model/model.json', { fixture: true });
  const common = [model, f.save(toolRoot + '/sdk.bin', 'fixture SDK'), f.save(toolRoot + '/solver.bin', 'fixture solver')];
  const omitted = f.save(toolRoot + '/notice.txt', 'fixture notice');
  const selected = inferenceLocations(performance);
  let version = 0;
  const admitWorker = (worker, member) => {
    const installation = f.save('speech-admin/install-' + ++version + '.json', { schemaVersion: 'bubo-audio2face-installation/v1',
      sdkRevision: 'b'.repeat(40), target, profile: 'regression', modelId: 'fixture', toolRoot, worker, model,
      samplingRate: 16000, files: [...common, member] });
    const terms = f.save('speech-admin/terms-' + version + '.json', { schemaVersion: 'bubo-audio2face-terms/v1', task: performance,
      purpose: 'local-audio2face-inference', installation, modelId: 'fixture', authorized: true, maximumAttempts: 1,
      expiresAt: '2099-01-01T00:00:00Z' });
    return installedSpeech(f.root, installation, selected, { terms }, collect(f.root, new Map()), { offline: true });
  };
  const opened = monitorProtectedReads(t, f.root, [source, alias]);
  assert.throws(() => admitWorker(alias, alias), /exact Audio2Face model and worker must belong/);
  assert.throws(() => admitWorker(source, omitted), /exact Audio2Face model and worker must belong/);
  assert.throws(() => admitWorker(source, source), protectedVoice);
  assert.deepEqual(opened, []);
});

test('Audio2Face registration checks every non-executable dependency before reading installed bytes', async t => {
  const f = fixture(t);
  const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
  const toolRoot = 'tools/speech';
  const worker = f.save(toolRoot + (target === 'win-x64' ? '/bubo-audio2face.exe' : '/bubo-audio2face'), 'Synthetic worker.');
  const model = f.save(toolRoot + '/model.json', { fixture: true });
  const solver = f.save(toolRoot + '/solver.bin', 'Synthetic solver.');
  const original = f.save(toolRoot + '/sdk.bin', 'Private synthetic cloning transcript.');
  await f.makeCandidate('consented-cloning', 'speech-sdk-source', .375, { transcript: original });
  const copied = f.save(toolRoot + '/copied-sdk.bin', 'Private synthetic cloning transcript.');
  const link = { path: toolRoot + '/linked-sdk.bin', sha256: 'b'.repeat(64) };
  fs.linkSync(path.join(f.root, original.path), path.join(f.root, link.path));
  const read = monitorProtectedReads(t, f.root, [worker, original, copied, link]);
  for (const [member, expectation] of [[original, protectedVoice], [copied, protectedVoice], [link, /single-link file/]]) {
    const installation = f.save('speech-admin/install.json', { schemaVersion: 'bubo-audio2face-installation/v1',
      sdkRevision: 'b'.repeat(40), target, profile: 'regression', modelId: 'fixture', toolRoot, worker, model,
      samplingRate: 16000, files: [worker, model, solver, member] });
    const terms = f.save('speech-admin/terms.json', { schemaVersion: 'bubo-audio2face-terms/v1', task: performance,
      purpose: 'local-audio2face-inference', installation, modelId: 'fixture', authorized: true, maximumAttempts: 1,
      expiresAt: '2099-01-01T00:00:00Z' });
    assert.throws(() => installedSpeech(f.root, installation, inferenceLocations(performance), { terms },
      collect(f.root, new Map()), { offline: true }), expectation);
  }
  assert.deepEqual(read, []);
});

test('Audio2Face rechecks the worker after dispatch without opening a substituted protected alias', async t => {
  const f = fixture(t);
  const source = (await f.makeCandidate('consented-cloning', 'worker-recheck-source', .375)).reference.transcript;
  const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64';
  const toolRoot = 'tools/active-speech';
  const worker = f.save(toolRoot + (target === 'win-x64' ? '/bubo-audio2face.exe' : '/bubo-audio2face'), 'Synthetic worker.');
  const model = f.save(toolRoot + '/model.json', { fixture: true });
  const notices = [f.save(toolRoot + '/notices/sdk-license.txt', 'Synthetic SDK notice.'),
    f.save(toolRoot + '/notices/model-license.txt', 'Synthetic model notice.')];
  const installation = f.save('speech-admin/active-install.json', { schemaVersion: 'bubo-audio2face-installation/v1',
    sdkRevision: 'b'.repeat(40), target, profile: 'regression', modelId: 'fixture', toolRoot, worker, model,
    samplingRate: 16000, files: [worker, model, ...notices] });
  const terms = f.save('speech-admin/active-terms.json', { schemaVersion: 'bubo-audio2face-terms/v1', task: performance,
    purpose: 'local-audio2face-inference', installation, modelId: 'fixture', authorized: true, maximumAttempts: 1,
    expiresAt: '2099-01-01T00:00:00Z' });
  const style = f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  const scope = inferenceLocations(performance);
  f.save(scope.taskRoot + '/TASK.md', '# Synthetic performance fixture for the Audio2Face worker recheck\n');
  const localSelection = f.save(scope.taskRoot + '/local-selection.json', { schemaVersion: 1, pipeline: 'LOCAL',
    fallbackPolicy: 'stop', styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
  const selection = f.save('speech-admin/registration.json', { schemaVersion: 'hephaera-performance-registration-selection/v1',
    backend: SPEECH_BACKEND, installation, terms, notices, localSelection, budgets: { timeoutSeconds: 15, maxLogBytes: 16384 } });
  let opened;
  const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
    pinned: { revision: 'c'.repeat(40), apiVersion: 2, resourceCatalogSha256: 'd'.repeat(64) },
    capability: { apiVersions: [2], build: {}, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
      operations: ['setup', 'speech'], backends: [{ id: SPEECH_BACKEND, operation: 'speech' }],
      providerRegistration: { operation: 'provision', mode: 'verify-existing-local', canDownload: false, canInstall: false,
        permitsInference: false } } }
  }) }, async execute(workflow, operation, _options, prepared, _info, _emit, hooks) {
    const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
    hooks.beforeLaunch({ hostContextSha256: context.sha256, contextFile: context.path });
    fs.unlinkSync(path.join(f.root, worker.path));
    fs.linkSync(path.join(f.root, source.path), path.join(f.root, worker.path));
    opened = monitorProtectedReads(t, f.root, [source, worker]);
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
      requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256, data: {} };
  } });
  await assert.rejects(adapter.run('setup', { root: f.root, task: performance, selection: selection.path }), /single-link file/);
  assert.deepEqual(opened, []);
});

const speechCommitFailures = [
  ['edited pending result', /Pending or committed performance metadata changed/],
  ['revoked VOICE content', /Current VOICE technical and independent content decisions/],
  ['expired speech analysis', /source authorization expired.*analysis\.json/],
  ['expired model terms', /source authorization expired.*terms\.json/],
  ['expired model terms at proof commitment', /source authorization expired.*terms\.json/],
  ['recording in pending VOICE at proof commitment', managed],
  ['changed native track at proof commitment', /Protected performance receipt evidence changed.*speech-track\.json/]
];
const speechCommitPlatform = ['win32', 'linux'].includes(process.platform);
for (const [failure, expected] of speechCommitFailures) test('speech receipt rejects ' + failure, {
  skip: speechCommitPlatform ? false : 'Audio2Face speech execution is supported on Windows and Linux.'
}, async t => {
  const f = fixture(t);
  const recordingConflict = failure === 'recording in pending VOICE at proof commitment';
  const changedTrack = failure === 'changed native track at proof commitment';
  const candidate = recordingConflict ? undefined
    : await f.makeCandidate('preset-speech', 'late-inference-take', .25, { native: true, reviewable: true });
  if (candidate) await f.acceptPreset(candidate);
  const recordingBytes = wav(.125);
  const source = candidate?.output ?? f.save('recordings/inference.wav', recordingBytes);
  const pendingVoice = recordingConflict && await f.makeCandidate('preset-speech', 'pending-inference-copy', .25, { pending: true });
  // This host-only fixture substitutes the native worker, including on ARM test hosts.
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { ...arch, value: 'x64' });
  t.after(() => Object.defineProperty(process, 'arch', arch));
  const target = process.platform === 'win32' ? 'win-x64' : 'linux-x64', toolRoot = 'tools/fixture-speech';
  const worker = f.save(toolRoot + (target === 'win-x64' ? '/bubo-audio2face.exe' : '/bubo-audio2face'), 'Synthetic worker.');
  const model = f.save(toolRoot + '/model.json', { fixture: true });
  const solver = f.save(toolRoot + '/solver.bin', 'Synthetic solver.');
  const notice = f.save(toolRoot + '/NOTICE', 'Synthetic SDK notice.');
  const installation = f.save('speech-admin/fixture-install.json', { schemaVersion: 'bubo-audio2face-installation/v1',
    sdkRevision: 'b'.repeat(40), target, profile: 'regression', modelId: 'fixture', toolRoot, worker, model,
    samplingRate: 16000, files: [worker, model, solver, notice] });
  const expiresAt = '2099-01-01T00:00:00Z', early = '2044-01-01T00:00:00Z';
  const failedProof = failure === 'expired model terms at proof commitment' || recordingConflict || changedTrack;
  const terms = f.save('speech-admin/terms.json', { schemaVersion: 'bubo-audio2face-terms/v1', task: performance,
    purpose: 'local-audio2face-inference', installation, modelId: 'fixture', authorized: true, maximumAttempts: 1,
    expiresAt: failure.startsWith('expired model terms') ? early : expiresAt });
  const authorization = f.save('speech-admin/analysis.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task: performance, purpose: 'model-to-performance', scope: 'speech-analysis', source, authorized: true,
    expiresAt: failure === 'expired speech analysis' ? early : expiresAt });
  const style = f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  const scope = inferenceLocations(performance);
  f.save(scope.taskRoot + '/TASK.md', '# Synthetic speech dispatch fixture');
  const localSelection = f.save(scope.taskRoot + '/local-selection.json', { schemaVersion: 1, pipeline: 'LOCAL',
    fallbackPolicy: 'stop', styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
  const map = f.save('speech-admin/map.json', { schemaVersion: 'bubo-audio2face-map/v1', bindings: [{ fixture: true }] });
  const audio = candidate ? f.selection('VOICE', source, candidate.state) : f.selection('recording', source);
  const selection = f.save('speech-admin/input.json', { schemaVersion: 'hephaera-performance-speech-selection/v1',
    backend: SPEECH_BACKEND, audio, authorization, installation,
    terms, map, localSelection, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
  let dispatchFolder, nativeEvidence, nativeTrack, changed = false, expiry;
  const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
    pinned: { revision: 'c'.repeat(40), apiVersion: 2, resourceCatalogSha256: 'd'.repeat(64) },
    capability: { apiVersions: [2], build: {}, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
      operations: ['speech'], backends: [{ id: SPEECH_BACKEND, operation: 'speech' }] } }
  }) }, async execute(workflow, operation, _options, prepared, _info, _emit, hooks) {
    dispatchFolder = prepared.stateRoot;
    const context = f.save(dispatchFolder + '/bubo-host/12345678-1234-4234-a234-123456789abc/host-context.json', prepared.context);
    hooks.beforeLaunch({ hostContextSha256: context.sha256, contextFile: context.path });
    const attempt = scope.output + '/audio2face/attempts/' + 'c'.repeat(32);
    const input = prepared.inference.speech;
    const track = f.save(attempt + '/speech-track.json', { schemaVersion: 'bubo-face-track/v1', kind: 'speech', clock: input.clock,
      channels: [{ id: 'jaw.open', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: input.clock.length, value: 1 }] }] });
    nativeTrack = track;
    nativeEvidence = f.save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-speech/v1', backend: SPEECH_BACKEND,
      track, original: input.wav, clock: input.clock, installation: input.installation, map: input.map,
      playableStart: input.playableStart, playableEnd: input.playableEnd,
      authorization: input.authorization, terms: input.terms });
    const open = fs.openSync, sync = fs.fsyncSync;
    let pending, pendingFile;
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (typeof file === 'string' && typeof flags === 'string' && flags.startsWith('wx') && file.endsWith('.pending')
          && (failedProof ? path.basename(path.dirname(file)) === 'verified-speech' : path.basename(file).startsWith('speech-result.json.'))) {
        pending = fd;
        pendingFile = file;
      }
      return fd;
    });
    if (recordingConflict || changedTrack) {
      const unlink = fs.unlinkSync;
      t.mock.method(fs, 'unlinkSync', file => {
        unlink(file);
        if (file === pendingFile && !changed) {
          if (recordingConflict) f.save(pendingVoice.staging + '/copied.wav', recordingBytes);
          else fs.appendFileSync(path.join(f.root, track.path), ' ');
          changed = true;
        }
      });
    } else if (failure !== 'edited pending result') t.mock.method(fs, 'fsyncSync', fd => {
      sync(fd);
      if (!changed && fd === pending) {
        changed = true;
        if (failure === 'revoked VOICE content') f.review(candidate, 'content', 'rejected');
        else expiry = t.mock.method(Date, 'now', () => Date.parse(early) + 1);
      }
    });
    else {
      const revalidate = prepared.revalidateAdmission;
      prepared.revalidateAdmission = () => {
        if (pendingFile && !changed) {
          changed = true;
          fs.writeFileSync(pendingFile, '{"received":"substituted"}');
        }
        return revalidate();
      };
    }
    return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
      requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
      data: { operation, stage: 'inferred-track', track, evidence: nativeEvidence, qualified: false } };
  } });
  await assert.rejects(adapter.run('speech', { root: f.root, task: performance, purpose, selection: selection.path }), expected);
  assert.ok(changed);
  assert.ok(fs.existsSync(path.join(f.root, nativeEvidence.path)));
  const outcomePath = dispatchFolder + '/speech-result.json', proofFolder = path.join(f.root, scope.host, 'verified-speech');
  if (!failedProof) {
    assert.ok(fs.readdirSync(path.join(f.root, dispatchFolder)).filter(name => name.startsWith('speech-result.json'))
      .every(name => name === 'speech-result.json.publication-witness.json'));
    assert.equal(fs.existsSync(proofFolder), false);
    return;
  }
  expiry?.mock.restore();
  assert.ok(fs.readdirSync(proofFolder).every(name => name.endsWith('.json.publication-witness.json')));
  const outcome = JSON.parse(fs.readFileSync(path.join(f.root, outcomePath), 'utf8'));
  assert.deepEqual(outcome.track, nativeTrack);
  if (recordingConflict) {
    assert.deepEqual(fs.readFileSync(path.join(f.root, pendingVoice.staging, 'copied.wav')), recordingBytes);
    return;
  }
  if (changedTrack) {
    assert.notEqual(identity(f.root, nativeTrack.path).sha256, nativeTrack.sha256);
    return;
  }
  const originalTrack = fs.readFileSync(path.join(f.root, nativeTrack.path));
  const copiedTrack = f.save('test-performance/copied-native.json', originalTrack);
  assert.equal(copiedTrack.sha256, nativeTrack.sha256);
  fs.unlinkSync(path.join(f.root, nativeTrack.path));
  fs.unlinkSync(path.join(f.root, nativeEvidence.path));
  fs.rmdirSync(path.dirname(path.join(f.root, nativeTrack.path)));
  const evidence = f.save('test-performance/review-evidence.txt', 'Synthetic reviewed speech timing.');
  const playable = { rate: 24000, length: '3840' };
  function admission(track) {
    const { asset, brief, ancestry } = generatedBrief(f, { audio, copiedTrack: track, evidence, playable });
    const written = f.save('test-performance/brief.json', { ...brief, speechAncestry: [ancestry] });
    return () => admitBrief(f.root, written, { task: performance, asset, version: 'v1' }, 'init');
  }
  const admitCopy = admission(copiedTrack);
  const needsProof = /Audio2Face attempt track requires its retained verified speech dispatch|A private native track cannot serve as performance metadata/;
  assert.throws(admitCopy, needsProof);
  f.save(outcomePath, { ...outcome, requestId: 'perf-00000000-0000-0000-0000-000000000000' });
  assert.throws(admitCopy, /A private native track cannot serve as performance metadata/);
  f.save(outcomePath, outcome);

  const unrelated = f.save('test-performance/reviewed-authored-track.json', {
    schemaVersion: 'bubo-face-track/v1', kind: 'speech', clock: playable,
    channels: [{ id: 'jaw.open', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: playable.length, value: 0.25 }] }]
  });
  assert.notEqual(unrelated.sha256, copiedTrack.sha256);
  assert.equal(admission(unrelated)().brief.mode, 'generated');
  f.save(nativeTrack.path, originalTrack);
  assert.notEqual(fs.statSync(path.join(f.root, nativeTrack.path)).size, fs.statSync(path.join(f.root, unrelated.path)).size);
  assert.equal(admission(unrelated)().brief.mode, 'generated');
});

function gnmTools(f) {
  const id = 'gnm-head', sourceRevision = '3'.repeat(40), target = 'win-x64';
  const toolRoot = 'tools/gnm', pythonHome = toolRoot + '/python';
  const python = f.save(pythonHome + '/python.exe', 'Synthetic standalone Python executable.');
  const notices = f.save(toolRoot + '/NOTICE', 'Synthetic notices.');
  const models = {
    headBasis: f.save(toolRoot + '/head.npz', 'Synthetic basis.'),
    mapper: f.save(toolRoot + '/map.tflite', 'Synthetic mapper.'),
    decoder: f.save(toolRoot + '/decoder.npz', 'Synthetic decoder.')
  };
  const closure = [notices, ...Object.values(models), ...['python312.dll', 'Lib/os.py', 'Lib/encodings/__init__.py',
    'Lib/site-packages/gnm/__init__.py', 'Lib/site-packages/jax/__init__.py',
    'Lib/site-packages/numpy/__init__.py', 'Lib/site-packages/scipy/__init__.py']
    .map(name => f.save(pythonHome + '/' + name, 'Synthetic dependency ' + name + '.'))];
  const omitted = f.save(pythonHome + '/extra.txt', 'Alternate fixture inventory item.');
  let version = 0;
  const dependency = closure.find(file => file.path.endsWith('/python312.dll'));
  function saveRegistration(includeExecutable, installedDependency = dependency) {
    const installation = f.save('gnm-admin/install-' + ++version + '.json', { schemaVersion: 'bubo-gnm-installation/v1',
      sourceRevision, target, backend: id, modelId: 'fixture', pythonVersion: '3.12.1', toolRoot, python,
      sitePackages: pythonHome + '/Lib/site-packages', notices, models,
      files: [...closure.map(file => file === dependency ? installedDependency : file), includeExecutable ? python : omitted] });
    const terms = f.save('gnm-admin/terms-' + version + '.json', { schemaVersion: 'bubo-gnm-terms/v1', task: performance,
      purpose: 'local-gnm-inference', backend: id, modelId: 'fixture', installation, sharedState: MEDIA_STATE,
      expiresAt: '2099-01-01T00:00:00Z', authorized: true, maximumAttempts: 1 });
    return { installation, terms, backend: id };
  }
  return { python, dependency, backend: { id, operation: 'poses', sourceRevision, target, sharedMediaState: MEDIA_STATE }, saveRegistration };
}

test('GNM registration checks every non-executable dependency before reading installed bytes', async t => {
  const f = fixture(t);
  const { python, dependency, backend, saveRegistration } = gnmTools(f);
  await f.makeCandidate('consented-cloning', 'gnm-dependency-source', .375, { transcript: dependency });
  const copied = f.save('tools/gnm/python/copied312.dll', 'Synthetic dependency python312.dll.');
  const link = { path: 'tools/gnm/python/linked312.dll', sha256: 'c'.repeat(64) };
  fs.linkSync(path.join(f.root, dependency.path), path.join(f.root, link.path));
  const read = monitorProtectedReads(t, f.root, [python, dependency, copied, link]);
  for (const [member, expectation] of [[dependency, protectedVoice], [copied, protectedVoice], [link, /single-link file/]]) {
    assert.throws(() => installedGnm(f.root, inferenceLocations(performance), saveRegistration(true, member), backend,
      'poses', collect(f.root, new Map())), expectation);
  }
  assert.deepEqual(read, []);
});

test('GNM checks the Python inventory and refuses a directly selected cloning input before opening it', async t => {
  const f = fixture(t);
  const { python, backend, saveRegistration } = gnmTools(f);
  await f.makeCandidate('consented-cloning', 'gnm-tool-source', .375, { transcript: python });
  const opened = monitorProtectedReads(t, f.root, [python]);
  function admitPython(included) {
    return installedGnm(f.root, inferenceLocations(performance), saveRegistration(included), backend, 'poses', collect(f.root, new Map()));
  }
  assert.throws(() => admitPython(false), /differ from the registered inventory/);
  assert.throws(() => admitPython(true), protectedVoice);
  assert.deepEqual(opened, []);
});

test('GNM rechecks installed Python and dependencies without opening substituted cloning input', async t => {
  for (const beforeLaunch of [false, true]) await t.test(beforeLaunch ? 'dependency at launch' : 'Python after dispatch', async sub => {
    const f = fixture(sub);
    const source = (await f.makeCandidate('consented-cloning', 'gnm-inventory-recheck-source', .375)).reference.transcript;
    const { python, dependency, backend, saveRegistration } = gnmTools(f);
    const member = beforeLaunch ? dependency : python;
    const style = f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
    const scope = inferenceLocations(performance);
    f.save(scope.taskRoot + '/TASK.md', '# Synthetic performance fixture for the GNM installation recheck\n');
    const localSelection = f.save(scope.taskRoot + '/local-selection.json', { schemaVersion: 1, pipeline: 'LOCAL',
      fallbackPolicy: 'stop', styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
    const selection = f.save('gnm-admin/registration.json', { schemaVersion: 'hephaera-performance-registration-selection/v1',
      ...saveRegistration(true), localSelection, budgets: { timeoutSeconds: 15, maxLogBytes: 16384 } });
    let opened;
    const adapter = createAdapter({ lease: (_root, work) => work(), metadata: { verified: () => ({
      pinned: { revision: 'c'.repeat(40), apiVersion: 2, resourceCatalogSha256: 'd'.repeat(64) },
      capability: { apiVersions: [2], build: {}, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
        operations: ['setup', 'poses'], backends: [backend],
        providerRegistration: { operation: 'provision', mode: 'verify-existing-local', canDownload: false, canInstall: false,
          permitsInference: false } } }
    }) }, async execute(workflow, operation, _options, prepared, _info, _emit, hooks) {
      const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
      const launch = () => hooks.beforeLaunch({ hostContextSha256: context.sha256, contextFile: context.path });
      if (!beforeLaunch) launch();
      fs.unlinkSync(path.join(f.root, member.path));
      fs.linkSync(path.join(f.root, source.path), path.join(f.root, member.path));
      opened = monitorProtectedReads(sub, f.root, [source, member]);
      if (beforeLaunch) launch();
      return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
        requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256, data: {} };
    } });
    await assert.rejects(adapter.run('setup', { root: f.root, task: performance, selection: selection.path }), /single-link file/);
    assert.deepEqual(opened, []);
  });
});

test('provider result admission checks allocation and protected aliases before opening media evidence', async t => {
  for (const operation of ['speech', 'capture']) {
    await t.test(operation, async phase => {
      const f = fixture(phase);
      const transcript = (await f.makeCandidate('consented-cloning', 'worker-privacy-' + operation, .375)).reference.transcript;
      const selected = inferenceLocations(performance);
      const attempt = selected.output + (operation === 'speech' ? '/audio2face/' : '/gnm/') + 'attempts/' + 'a'.repeat(32);
      const track = f.save(attempt + (operation === 'speech' ? '/speech-track.json' : '/track.json'), { fixture:true });
      const evidencePath = attempt + '/receipt.json';
      fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, evidencePath));
      const evidence = { path:evidencePath, sha256:transcript.sha256 };
      const opened = monitorProtectedReads(phase, f.root, [transcript, evidence]);
      const result = { operation, stage:'inferred-track', track, evidence, qualified:false };
      const verify = value => operation === 'speech' ? checkSpeechResult(f.root, selected, value, {})
        : checkGnmResult(f.root, selected, operation, value, {}, {});
      assert.throws(() => verify({ ...result, track:transcript }), /private attempt/);
      assert.throws(() => verify(result), protectedVoice);
      assert.deepEqual(opened, []);
    });
  }
});

function linkedReceipt(root, source, name) {
  const destination = path.join(root, name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.linkSync(path.join(root, source.path), destination);
  return { path: name, sha256: source.sha256 };
}

test('buffered closure rejects misplaced and protected outcome and start receipts before opening them', async t => {
  const f = fixture(t);
  const buffered = require('../commands/lib/performance-stream.cjs');
  const transcript = (await f.makeCandidate('consented-cloning', 'buffered-receipt-privacy', .375)).reference.transcript;
  const selected = buffered.locations(performance);
  const prefix = selected.output + '/buffered-live/';
  const ticket = { session: '00000000-0000-4000-8000-000000000001', generation: 1 };
  const open = f.save('buffered-fixture/open.json', { fixture: true });
  const stream = { ticket, intervalLength: 24n, request: { open } };
  const request = f.save('buffered-fixture/request.json', { stream: stream.request });
  const contextSha256 = 'c'.repeat(64), runtimeBuildSha256 = 'd'.repeat(64);
  const progress = { queued: '24', handedToPlayback: '24', presented: '24' };
  const result = { stage: 'buffered-session-ended', profile: 'prepared-mono-pcm', terminal: 'closed', ticket, progress };
  const writeOutcome = (attempt, started) => f.save(prefix + attempt + '/outcome.json', {
    schemaVersion: 'bubo-buffered-live-outcome/v1', started, terminal: 'closed', outcome: { terminal: 'closed', ticket, progress }
  });
  const exact = 'a'.repeat(32), misplaced = 'b'.repeat(32), protectedStart = 'd'.repeat(32);
  const started = f.save(prefix + exact + '/started.json', { schemaVersion: 'bubo-buffered-live-attempt/v1',
    request, open, ticket, hostContextSha256: contextSha256, runtimeBuildSha256 });
  const good = writeOutcome(exact, started);
  const missingBuild = 'f'.repeat(32);
  const missingStart = f.save(prefix + missingBuild + '/started.json', { schemaVersion: 'bubo-buffered-live-attempt/v1',
    request, open, ticket, hostContextSha256: contextSha256 });
  const missing = writeOutcome(missingBuild, missingStart);
  const wrongStart = writeOutcome(misplaced, transcript);
  const aliasOutcome = linkedReceipt(f.root, transcript, prefix + 'e'.repeat(32) + '/outcome.json');
  const aliasStart = linkedReceipt(f.root, transcript, prefix + protectedStart + '/started.json');
  const protectedResult = writeOutcome(protectedStart, aliasStart);
  const opened = monitorProtectedReads(t, f.root, [transcript, aliasOutcome, aliasStart]);
  const check = evidence => buffered.checkedResult(f.root, selected, { ...result, evidence }, stream, request,
    contextSha256, runtimeBuildSha256);

  assert.deepEqual(check(good), { ...result, evidence: good });
  assert.throws(() => check(missing), /protected context and runtime build/);
  assert.throws(() => buffered.checkedResult(f.root, selected, { ...result, evidence: missing }, stream, request,
    contextSha256), /requires the exact verified runtime build identity/);
  assert.throws(() => check(transcript), /different session or private evidence location/);
  assert.throws(() => check(wrongStart), /start receipt escaped its allocated private evidence location/);
  assert.throws(() => check(aliasOutcome), protectedVoice);
  assert.throws(() => check(protectedResult), protectedVoice);
  assert.deepEqual(opened, []);
});

test('GNM and Audio2Face registration receipts reject exact-path protected aliases before opening them', async t => {
  const f = fixture(t);
  const registration = require('../commands/lib/performance-registration.cjs');
  const transcript = (await f.makeCandidate('consented-cloning', 'registration-receipt-privacy', .375)).reference.transcript;
  const selected = registration.locations(performance);
  const mode = 'verify-existing-local';
  const contextSha256 = 'c'.repeat(64), build = { cliSha256: 'd'.repeat(64) };
  const runtimeBuildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
  const cases = [];
  for (const backend of ['gnm-head', SPEECH_BACKEND]) {
    const prefix = 'registration-fixture/' + backend;
    const installation = f.save(prefix + '/installation.json', { fixture: true });
    const terms = f.save(prefix + '/terms.json', { fixture: true });
    const notices = [f.save(prefix + '/notice.txt', 'Synthetic registration notice')];
    const expiry = '2099-01-01T00:00:00Z';
    const inventory = { backend, target: 'win-x64', modelId: 'fixture', sourceRevision: 'a'.repeat(40),
      installation, terms, notices, termsExpiresAt: expiry, closedBytesVerified: true, smokeTested: false, qualified: false };
    const admitted = { execute: true, request: { backend }, expected: inventory, authorizationExpiresAt: expiry };
    const request = f.save(prefix + '/registered-request.json', { backend, installation, terms });
    const substitutedRequest = f.save(prefix + '/substituted-request.json', { backend, installation, terms, fixture: 2 });
    const receiptPath = ref => selected.output + '/provider-registrations/' + backend + '/' + ref.sha256 + '/receipt.json';
    const receipt = f.save(receiptPath(request), { schemaVersion: 'bubo-performance-provider-registration/v1', mode,
      task: selected.task, request, hostContextSha256: contextSha256, runtimeBuildSha256, inventory, recordedAt: '2026-01-01T00:00:00Z' });
    const alias = linkedReceipt(f.root, transcript, receiptPath(substitutedRequest));
    cases.push({ admitted, request, substitutedRequest, receipt, alias, result: { operation: 'provision', stage: 'installation-registered', mode, inventory } });
  }
  const opened = monitorProtectedReads(t, f.root, [transcript, ...cases.map(item => item.alias)]);
  for (const { admitted, request, substitutedRequest, receipt, alias, result } of cases) {
    const check = (req, evidence) => registration.checkedResult(f.root, selected, { ...result, receipt: evidence },
      'provision', admitted, req, contextSha256, build);
    assert.deepEqual(check(request, receipt), { ...result, receipt });
    assert.throws(() => check(substitutedRequest, alias), protectedVoice);
  }
  assert.deepEqual(opened, []);
});

function blenderBrief(f, tool) {
  const asset = 'actor', version = 'v1', selected = { task: performance, asset, version, ...locations(performance, asset, version) };
  f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  f.save(selected.taskRoot + '/TASK.md', '# Original synthetic Blender fixture');
  const model = f.save('actor/fixture.blend', 'Fixture Blender model');
  const rights = f.save('actor/rights.json', { schemaVersion: 'hephaera-performance-model-use/v1', task: performance, asset,
    purpose, model, allowed: true, evidence: f.evidence });
  const reviewer = 'fixture-reviewer';
  const acceptance = f.save('actor/acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer, reason: 'Synthetic model decision.',
    modelReview: modelReceipt('source-model/' + model.sha256, reviewer, true) });
  const rig = f.save('actor/rig.json', { schemaVersion: 'bubo-face-rig/v1', channels: [] });
  const track = f.save('actor/track.json', { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock,
    channels: [{ id: 'jaw.open', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: '24', value: 1 }] }] });
  const recipe = f.save('actor/recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'directed', rig,
    clock, frameRate: { numerator: 60, denominator: 1 }, sources: [{ track }] });
  const authorization = f.save('actor/author.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task: performance, purpose: 'model-to-performance', scope: 'rig-authoring', source: model,
    authorized: true, expiresAt: '2099-01-01T00:00:00Z' });
  const brief = f.save('actor/brief.json', { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', purpose,
    model, rights, recipe, acceptance: { model: acceptance }, budgets: { timeoutSeconds: 15, maxLogBytes: 16384 },
    authoring: { source: model, authorization, blender: { path: path.resolve(f.root, tool.path), sha256: tool.sha256 } } });
  const pinned = { apiVersion: 2, revision: 'c'.repeat(40), resourceCatalogSha256: 'd'.repeat(64) };
  const info = { pinned, capability: { apiVersions: [2], performance: {
    schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['setup', 'prepare-rig', 'bake'], backends: []
  } } };
  return { selected, brief, pinned, metadata: { verified: () => info, dependency: () => info }, lease: (_root, work) => work() };
}

test('Blender setup accepts an exact installed executable outside the project root', async t => {
  const f = fixture(t);
  const executable = path.join(path.dirname(f.root), path.basename(f.root) + '-external-blender');
  const bytes = 'Synthetic external executable for identity verification.';
  fs.writeFileSync(executable, bytes, { flag: 'wx' });
  t.after(() => fs.unlinkSync(executable));
  const configured = blenderBrief(f, { path: executable, sha256: createHash('sha256').update(bytes).digest('hex') });
  const adapter = createAdapter(configured);
  const setup = await adapter.run('setup', { root: f.root, brief: configured.brief.path });
  assert.equal(setup.blocker, null);
  assert.ok(setup.prerequisites.some(item => item.stage === 'blender' && item.status === 'executable-identity-verified'));
  fs.writeFileSync(executable, 'Different executable bytes.');
  const stale = await adapter.run('setup', { root: f.root, brief: configured.brief.path });
  assert.match(stale.blocker, /Selected Blender executable changed/);
});

test('Blender refuses an absolute external hard link to a managed cloning input before opening it', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'external-blender-source', .375)).reference.transcript;
  const executable = path.join(path.dirname(f.root), path.basename(f.root) + '-external-blender');
  fs.linkSync(path.join(f.root, transcript.path), executable);
  t.after(() => fs.unlinkSync(executable));
  const configured = blenderBrief(f, { path: executable, sha256: transcript.sha256 });
  const opened = monitorProtectedReads(t, f.root, [transcript, { path: executable }]);
  const result = await createAdapter(configured).run('setup', { root: f.root, brief: configured.brief.path });
  assert.match(result.blocker, /single-link file/);
  assert.deepEqual(opened, []);
});

test('Blender refuses an external single-link copy matching a managed cloning digest before opening it', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'external-blender-copy', .375)).reference.transcript;
  const executable = path.join(path.dirname(f.root), path.basename(f.root) + '-external-blender');
  fs.copyFileSync(path.join(f.root, transcript.path), executable, fs.constants.COPYFILE_EXCL);
  t.after(() => fs.unlinkSync(executable));
  assert.equal(fs.statSync(executable).nlink, 1);
  const configured = blenderBrief(f, { path: executable, sha256: transcript.sha256 });
  const opened = monitorProtectedReads(t, f.root, [transcript, { path: executable }]);
  const adapter = createAdapter(configured);
  const result = await adapter.run('setup', { root: f.root, brief: configured.brief.path });
  assert.match(result.blocker, protectedVoice);
  const brief = JSON.parse(fs.readFileSync(path.join(f.root, configured.brief.path), 'utf8'));
  brief.authoring.blender.sha256 = [transcript.sha256];
  const malformed = f.save('actor/malformed-tool-brief.json', brief);
  await assert.rejects(adapter.run('setup', { root: f.root, brief: malformed.path }), /exact absolute executable and SHA-256/);
  assert.deepEqual(opened, []);
});

test('capture preparation rejects an external FFmpeg copy of a protected VOICE input before opening it', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'external-capture-ffmpeg', .375)).reference.transcript;
  const directory = fs.mkdtempSync(path.join(path.dirname(f.root), 'capture-external-tool-'));
  const executable = path.join(directory, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  fs.copyFileSync(path.join(f.root, transcript.path), executable, fs.constants.COPYFILE_EXCL);
  t.after(() => { fs.unlinkSync(executable); fs.rmdirSync(directory); });
  assert.equal(fs.statSync(executable).nlink, 1);
  const opened = monitorProtectedReads(t, f.root, [transcript, { path: executable }]);
  const selected = capturePreparation.locations(performance);
  assert.throws(() => capturePreparation.verifyTool(f.root, selected, { path: executable, sha256: transcript.sha256 }), protectedVoice);
  assert.throws(() => capturePreparation.verifyTool(f.root, selected, { path: executable, sha256: [transcript.sha256] }), /exact SHA-256/);
  assert.deepEqual(opened, []);
});

test('status never opens a retained composition, bake receipt or authored artifact outside its protected allocation', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'retained-bake-source', .375)).reference.transcript;
  const tool = f.save('actor/blender.exe', 'Synthetic valid tool identity for the protected status fixture.');
  const configured = blenderBrief(f, tool);
  const { selected, brief, pinned } = configured;
  const admitted = admitBrief(f.root, brief, selected, 'init');
  const manifest = f.save(selected.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe: admitted.recipe });
  f.save(selected.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task: performance, asset: selected.asset,
    version: selected.version, mode: 'directed', pinned, policy: admitted.policy, brief });
  f.save(selected.host + '/init-result.json', { manifest });
  const outside = f.save('actor/unallocated-metadata.json', { fixture: true });
  const size = fs.statSync(path.join(f.root, transcript.path)).size;
  function alias(name) {
    const ref = f.save(name, Buffer.alloc(size, 0x31));
    fs.unlinkSync(path.join(f.root, name));
    fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, name));
    return ref;
  }
  const curves = alias(selected.output + '/composition/curves.json');
  const composition = f.save(selected.output + '/composition/receipt.json', { fixture: true });
  const bakePath = selected.output + '/bake-receipt.json';
  const bakeAlias = alias(bakePath);
  const stage = selected.staging + '/bake-' + 'a'.repeat(32);
  const authoredGlb = alias(stage + '/authored.glb');
  const blend = f.save(stage + '/performance.blend', 'Synthetic blend.');
  const packageRef = f.save(stage + '/portable/package.json', { fixture: true });
  const authoredBindings = f.save(stage + '/authored-bindings.json', { fixture: true });
  const verification = f.save(stage + '/verification.json', { fixture: true });
  const compositionResult = selected.host + '/composition-result.json';
  const bakeResult = selected.host + '/bake-result.json';
  const adapter = createAdapter(configured);
  async function stale(reason) {
    const result = await adapter.run('status', { root: f.root, manifest: selected.manifest });
    assert.equal(result.stage, 'stale');
    assert.match(result.reason, reason);
  }
  const opened = monitorProtectedReads(t, f.root, [transcript, outside, curves, bakeAlias, authoredGlb]);
  f.save(compositionResult, { curves, composition: outside });
  await stale(/composition files escaped/);
  f.save(compositionResult, { curves, composition });
  await stale(/single-link file/);
  fs.unlinkSync(path.join(f.root, compositionResult));
  f.save(bakeResult, { receipt: outside, blend, package: packageRef });
  await stale(/bake receipt escaped/);
  f.save(bakeResult, { receipt: bakeAlias, blend, package: packageRef });
  await stale(/single-link file/);

  fs.unlinkSync(path.join(f.root, bakePath));
  t.mock.restoreAll();
  function retainBake(bindings) {
    const receipt = f.save(bakePath, { schemaVersion: 'bubo-performance-bake-receipt/v1', manifest, blend,
      package: packageRef, authoredGlb, authoredBindings: bindings, verification });
    f.save(bakeResult, { receipt, blend, package: packageRef });
  }
  retainBake(outside);
  const sourceOpens = monitorProtectedReads(t, f.root, [transcript, outside, authoredGlb]);
  await stale(/baked artifact escaped its staging version/);
  retainBake(authoredBindings);
  await stale(/single-link file/);
  assert.deepEqual(opened, []);
  assert.deepEqual(sourceOpens, []);
});

test('status and bake reject a substituted retained rig inspection before opening any cloning input', async t => {
  const f = fixture(t);
  const transcript = (await f.makeCandidate('consented-cloning', 'rig-inspection-source', .375)).reference.transcript;
  const tool = f.save('actor/blender.exe', 'Synthetic valid tool identity for the protected dispatch fixture.');
  const configured = blenderBrief(f, tool);
  const { selected, brief, pinned } = configured;
  const admitted = admitBrief(f.root, brief, selected, 'init');
  const manifest = f.save(selected.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe: admitted.recipe });
  f.save(selected.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task: performance, asset: selected.asset,
    version: selected.version, mode: 'directed', pinned, policy: admitted.policy, brief });
  f.save(selected.host + '/init-result.json', { manifest });
  const size = fs.statSync(path.join(f.root, transcript.path)).size;
  const inspection = f.save(selected.staging + '/rig-' + 'a'.repeat(32) + '/inspect/inspection.json', Buffer.alloc(size, 0x31));
  const receipt = f.save(selected.output + '/rig-receipt.json', { fixture: true });
  const retained = selected.host + '/rig-result.json';
  f.save(retained, { inspection, receipt });
  fs.unlinkSync(path.join(f.root, inspection.path));
  fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, inspection.path));
  const opened = monitorProtectedReads(t, f.root, [transcript, inspection]);
  const adapter = createAdapter({ ...configured, execute() { assert.fail('A rejected rig must never dispatch.'); } });
  const options = { root: f.root, manifest: selected.manifest };
  const status = await adapter.run('status', options);
  assert.equal(status.stage, 'stale');
  assert.match(status.reason, /single-link file/);
  await assert.rejects(adapter.run('bake', options), /single-link file/);

  f.save(retained, { inspection: transcript, receipt });
  const escaped = await adapter.run('status', options);
  assert.equal(escaped.stage, 'stale');
  assert.match(escaped.reason, /rig evidence differs from the allocated version/);
  await assert.rejects(adapter.run('bake', options), /rig evidence differs from the allocated version/);
  assert.deepEqual(opened, []);
});

test('Blender setup and native dispatch protect cloning inputs before tool hash verification', async t => {
  await t.test('setup refuses a directly selected protected file', async phase => {
    const f = fixture(phase);
    const transcript = (await f.makeCandidate('consented-cloning', 'blender-setup-source', .375)).reference.transcript;
    const configured = blenderBrief(f, transcript);
    const opened = monitorProtectedReads(phase, f.root, [transcript]);
    const adapter = createAdapter(configured);
    const setup = await adapter.run('setup', { root: f.root, brief: configured.brief.path });
    assert.match(setup.blocker, protectedVoice);
    assert.deepEqual(opened, []);
  });
  for (const when of ['before', 'after']) await t.test('refuses a protected alias introduced ' + when + ' launch', async phase => {
    const f = fixture(phase);
    const transcript = (await f.makeCandidate('consented-cloning', 'blender-dispatch-source', .375)).reference.transcript;
    const tool = f.save('actor/blender.exe', 'Synthetic valid tool identity for the protected dispatch fixture.');
    const configured = blenderBrief(f, tool);
    const { selected, brief, pinned } = configured;
    const admitted = admitBrief(f.root, brief, selected, 'init');
    const manifest = f.save(selected.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe: admitted.recipe });
    f.save(selected.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task: performance, asset: selected.asset,
      version: selected.version, mode: 'directed', pinned, policy: admitted.policy, brief });
    f.save(selected.host + '/init-result.json', { manifest });
    let opened;
    function replaceTool() {
      fs.unlinkSync(path.join(f.root, tool.path));
      fs.linkSync(path.join(f.root, transcript.path), path.join(f.root, tool.path));
      opened = monitorProtectedReads(phase, f.root, [transcript, tool]);
    }
    const adapter = createAdapter({ ...configured, async execute(workflow, operation, _options, prepared, _info, _emit, hooks) {
      const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
      if (when === 'before') replaceTool();
      hooks.beforeLaunch({ hostContextSha256: context.sha256, contextFile: context.path });
      if (when === 'after') replaceTool();
      return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, status: 'succeeded', workflow, operation,
        requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256, data: {} };
    } });
    await assert.rejects(adapter.run('prepare-rig', { root: f.root, manifest: selected.manifest }), /single-link file/);
    assert.deepEqual(opened, []);
  });
});

test('an actual VOICE lifecycle publication retains ownership at the renamed runtime path', async t => {
  const f = fixture(t);
  const candidate = await f.makeCandidate('preset-speech', 'published', .25,
    { native: true, reviewable: true, siblingSample: .375 });
  await f.acceptPreset(candidate);
  const stateOptions = { root: f.root, stateFile: candidate.stateFile };
  const state = f.lifecycle.status(stateOptions);
  const target = { directory: 'assets/dialogue/example', codecs: ['wav'], sampleRates: [24000], channels: [1],
    maxOutputBytes: 65536, maxAudioSeconds: 10 };
  f.review(candidate, 'runtime', 'accepted', target);
  const authorization = f.save('voice-admin/publish.json', { schemaVersion: 'hephaera-media-promotion/v1', authorized: true,
    assetSha256: state.assetSha256, outputs: [candidate.output, candidate.sibling], target, authorizedBy: 'Fixture',
    reason: 'Synthetic lifecycle fixture', sourceEvidence: f.evidence });
  const result = f.promotion.promote({ ...stateOptions, authorization: authorization.path, validate: () => true });
  assert.equal(result.promotion, true);
  const [published] = result.runtimeOutputs;
  assert.deepEqual(result.runtimeOutputs.map(({ path, sha256 }) => ({ path, sha256 })), [
    { path: target.directory + '/000.wav', sha256: candidate.output.sha256 },
    { path: target.directory + '/001.wav', sha256: candidate.sibling.sha256 }
  ]);
  assert.throws(() => admit(f.root, performance, purpose, f.selection('recording', published)), managed);
  const selection = f.selection('VOICE', candidate.sibling, candidate.state);
  const watched = new Map([candidate.output, published, candidate.sibling].map(ref => [path.resolve(f.root, ref.path), 0]));
  monitorPathReads(t, file => {
    if (watched.has(file)) watched.set(file, watched.get(file) + 1);
  });
  assert.deepEqual(admit(f.root, performance, purpose, selection).output, candidate.sibling);
  assert.ok(watched.get(path.resolve(f.root, candidate.sibling.path)) > 0, 'the authorized staged take is read');
  for (const ref of [candidate.output, published])
    assert.equal(watched.get(path.resolve(f.root, ref.path)), 0, ref.path);

  const freshPcm = wav(-.625);
  const recording = f.save('recordings/independent-post-promotion.wav', freshPcm);
  const grant = f.selection('recording', recording);
  assert.deepEqual(admit(f.root, performance, purpose, grant).output, recording);
  const runtimeFile = path.join(f.root, published.path);
  fs.writeFileSync(runtimeFile, freshPcm);
  const changed = f.lifecycle.identity(f.root, published.path);
  assert.equal(changed.sha256, recording.sha256);
  for (const previous of [published, candidate.output, candidate.sibling]) assert.notEqual(changed.sha256, previous.sha256);
  const renamed = f.selection('recording', changed);
  assert.notEqual(renamed.authorization.sha256, grant.authorization.sha256);
  watched.set(runtimeFile, 0);
  assert.throws(() => admit(f.root, performance, purpose, renamed), managed);
  assert.equal(watched.get(runtimeFile), 0, 'the historically managed runtime path stays unopened');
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

test('buffered playback revalidates dialogue before launch and after admitting its result', async t => {
  const roles = [['dialogue', 'dialogue grant'], ['evidence', 'dialogue evidence'],
    ['open', 'session-open file'], ['admission', 'session admission']];
  const mutations = new Map(['preset', 'recording'].flatMap(route => roles.flatMap(([role, label]) =>
    ['edit', 'remove'].map(action => [`${route} ${label} ${action === 'edit' ? 'edited' : 'removed'}`, [route, role, action]]))));
  for (const timing of ['before launch', 'before checking the result', 'during receipt admission', 'recording enters VOICE staging',
    'during launch grant admission', 'during result grant admission', 'session grant expires during final WAV read',
    'preset dialogue grant expires during final WAV read', 'recording dialogue grant expires during final WAV read', ...mutations.keys()]) {
    await t.test(timing, async t => {
      const f = fixture(t), stream = require('../commands/lib/performance-stream.cjs').locations(performance);
      const mutation = mutations.get(timing);
      const pending = timing === 'recording enters VOICE staging'
        ? await f.makeCandidate('preset-speech', 'late-voice-take', .25, { native: true, pending: true }) : null;
      const recording = pending || mutation?.[0] === 'recording' || timing === 'recording dialogue grant expires during final WAV read';
      const candidate = recording ? { output: f.save('recordings/plain-buffered.wav', wav(.25)) }
        : await f.makeCandidate('preset-speech', 'stream-dialogue', .25, { native: true, reviewable: true });
      if (!recording) await f.acceptPreset(candidate);
      const purpose = 'model-to-performance-buffered-live';
      const { output: wavRef, state } = candidate;
      const face = f.save('recordings/stream-face.json', { schemaVersion: 'bubo-buffered-face-take/v1', fixture: true });
      f.save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
      f.save(stream.taskRoot + '/TASK.md', '# Buffered VOICE handoff fixture');
      const playableStart = '0', playableEnd = recording ? clock.length : '3840';
      const sessionExpires = timing === 'session grant expires during final WAV read';
      const dialogueExpires = timing.includes('dialogue grant expires');
      const expiresDuringDialogue = sessionExpires || dialogueExpires;
      const realNow = Date.now, expires = realNow() + 300_000;
      let forcedExpiry = false;
      if (expiresDuringDialogue) t.mock.method(Date, 'now', () => forcedExpiry ? expires + 1 : realNow());
      const admission = f.save('recordings/stream-permission.json', { schemaVersion: 'bubo-buffered-live-admission/v1',
        task: performance, purpose, wav: wavRef, face, playableStart, playableEnd, authorized: true,
        expiresAt: sessionExpires ? new Date(expires).toISOString() : '2099-01-01T00:00:00Z' });
      const ticket = { session: '7d68baa9-1263-4030-ba58-121703508ddb', generation: 1 };
      const open = f.save('recordings/stream-open.json', { schemaVersion: 'bubo-buffered-live-open/v1',
        optIn: true, ticket, wav: wavRef, face, admission, playableStart, playableEnd, limits: { audioChannels: 1 } });
      const take = recording ? { output: wavRef, playable: clock, language: 'english' } : { state, output: wavRef };
      const authorization = f.save('recordings/stream-voice-authorization.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
        task: performance, purpose, take, allowed: true, evidence: f.evidence,
        ...(dialogueExpires && { expiresAt: new Date(expires).toISOString() }) });
      const mutableEvidence = { dialogue: authorization, evidence: f.evidence, open, admission };
      const selection = f.save('recordings/stream-selection.json', { schemaVersion: 'hephaera-performance-buffered-selection/v1',
        open, audio: { kind: recording ? 'recording' : 'VOICE', ...take, authorization }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
      const build = { cliSha256: 'a'.repeat(64), resourceCatalogSha256: 'b'.repeat(64) };
      const runtimeBuildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
      const info = { pinned: { apiVersion: 2 }, capability: { apiVersions: [2], build, performance: {
        schemaVersions: { request: 'bubo-performance-request/v1' }, operations: ['stream'], backends: [],
        bufferedPlayback: { transport: 'local-named-pipe', endpointPrefix: 'bubo-face-' }
      } } };
      let launched = 0, receiptOpened = false, changedDuringGrant = false, changedDuringWav = false;
      const adapter = createAdapter({ metadata: { verified: () => info }, lease: (_root, work) => work(),
        async execute(workflow, operation, _options, prepared, _info, _provisioning, hooks) {
          const context = f.save(prepared.stateRoot + '/context.json', prepared.context);
          const attempt = stream.output + '/buffered-live/' + 'a'.repeat(32);
          if (timing.endsWith('grant admission') || expiresDuringDialogue || mutation) {
            const grantPath = path.join(f.root, admission.path), outcome = path.join(f.root, attempt, 'outcome.json');
            const dialoguePath = path.join(f.root, wavRef.path), originalOpen = fs.openSync;
            const revalidate = prepared.revalidateAdmission;
            let insideAdmission = false, finalGrantRead = false, wavDescriptor;
            prepared.revalidateAdmission = () => {
              insideAdmission = true;
              try { return revalidate(); }
              finally { insideAdmission = false; }
            };
            t.mock.method(fs, 'openSync', (file, flags, ...args) => {
              const reading = typeof flags === 'number'
                ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 : flags?.startsWith('r');
              if (reading && typeof file === 'string') {
                const absolute = path.resolve(file);
                if (absolute === outcome) receiptOpened = true;
                if (insideAdmission && absolute === grantPath) {
                  if (receiptOpened) finalGrantRead = true;
                  if (!changedDuringGrant && (timing === 'during launch grant admission' && launched === 0
                      || timing === 'during result grant admission' && receiptOpened)) {
                    changedDuringGrant = true;
                    f.review(candidate, 'content', 'rejected');
                  }
                }
              }
              const fd = originalOpen(file, flags, ...args);
              if (reading && insideAdmission && finalGrantRead && typeof file === 'string'
                  && path.resolve(file) === dialoguePath && (expiresDuringDialogue || mutation))
                wavDescriptor = fd;
              return fd;
            });
            if (expiresDuringDialogue || mutation) {
              const originalRead = fs.readSync;
              t.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
                const count = originalRead(fd, bytes, offset, length, position);
                if (insideAdmission && fd === wavDescriptor && length === 12 && position === 0
                    && bytes.toString('ascii', 0, 4) === 'RIFF') {
                  if (expiresDuringDialogue) forcedExpiry = true;
                  if (mutation && !changedDuringWav) {
                    changedDuringWav = true;
                    const target = path.join(f.root, mutableEvidence[mutation[1]].path);
                    if (mutation[2] === 'remove') fs.unlinkSync(target);
                    else fs.appendFileSync(target, ' ');
                  }
                }
                return count;
              });
            }
          }
          if (timing === 'before launch') f.review(candidate, 'content', 'rejected');
          if (pending) f.save(pending.staging + '/claimed.wav', fs.readFileSync(path.join(f.root, wavRef.path)));
          hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
          launched++;
          const progress = { presented: playableEnd, handedToPlayback: playableEnd, queued: playableEnd };
          const started = f.save(attempt + '/started.json', { schemaVersion: 'bubo-buffered-live-attempt/v1',
            request: prepared.requestRef, open, ticket, hostContextSha256: context.sha256, runtimeBuildSha256 });
          const evidence = f.save(attempt + '/outcome.json', { schemaVersion: 'bubo-buffered-live-outcome/v1', started,
            terminal: 'closed', outcome: { terminal: 'closed', ticket, progress } });
          if (timing === 'before checking the result') f.review(candidate, 'content', 'rejected');
          if (timing === 'during receipt admission') {
            const openFile = fs.openSync, outcomePath = path.join(f.root, evidence.path);
            t.mock.method(fs, 'openSync', (file, ...args) => {
              if (!receiptOpened && path.resolve(file) === outcomePath) {
                receiptOpened = true;
                f.review(candidate, 'content', 'rejected');
              }
              return openFile(file, ...args);
            });
          }
          return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation,
            requestId: prepared.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
            status: 'succeeded', data: { stage: 'buffered-session-ended', profile: 'prepared-mono-pcm',
              terminal: 'closed', ticket, progress, evidence } };
        } });
      await assert.rejects(adapter.run('stream', { root: f.root, task: performance, selection: selection.path }),
        pending ? managed : sessionExpires ? /needs a current grant/ : dialogueExpires ? /Dialogue-use grant expired during handoff/
          : mutation ? /authorization or supporting evidence changed during handoff|session-open or admission evidence changed/
            : timing === 'before launch' ? /The VOICE lifecycle changed during handoff/
            : /Current VOICE technical and independent content decisions/);
      assert.equal(launched, timing === 'before launch' || timing === 'during launch grant admission' || pending ? 0 : 1);
      if (timing === 'during receipt admission' || timing === 'during result grant admission' || expiresDuringDialogue) assert.ok(receiptOpened);
      if (timing.endsWith('grant admission')) assert.ok(changedDuringGrant);
      if (expiresDuringDialogue) assert.ok(forcedExpiry);
      if (mutation) assert.ok(receiptOpened && changedDuringWav);
      if (!recording) assert.equal(f.lifecycle.status({ root: f.root, stateFile: candidate.stateFile }).contentReview,
        expiresDuringDialogue || mutation ? 'accepted' : 'rejected');
    });
  }
});
