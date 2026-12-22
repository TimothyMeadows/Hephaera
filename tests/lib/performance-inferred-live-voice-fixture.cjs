'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonical } = require('../../commands/lib/bubo-runtime.cjs');
const { mediaEvidence } = require('./model-review-fixture.cjs');

const task = 'authored-voice-fixture';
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
function presetProvenance(root, save, prefix, selected, output, sample, frames) {
  const { request } = selected;
  const [item] = request.items;
  const { voice } = item;
  const backend = 'qwen3-tts-customvoice', sourceRevision = '1'.repeat(40), modelRevision = '2'.repeat(40);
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
  const componentPrecisions = ['talker:bfloat16', 'speech-tokenizer:bfloat16'];
  const upstreamKeys = ['max_new_tokens', 'do_sample', 'temperature', 'top_k', 'top_p', 'repetition_penalty',
    'subtalker_dosample', 'subtalker_temperature', 'subtalker_top_k', 'subtalker_top_p'];
  const nativeSettings = save(prefix + '/settings.json', { protocol: 'bubo-voice-settings/v1', backend, sourceRevision,
    identities: { revision: modelRevision, modelType: 'custom_voice', modelSize: '1b7', configSha256: files[0].sha256,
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
    componentPrecisions, measurements, reference: null, referencePrefixRemoval: null });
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

async function reviewedLocalPreset(root, save) {
  const baseline = path.resolve(__dirname, '../..');
  const install = path.join(root, '.hephaera');
  for (const directory of ['commands', '.media', '.styles', '.engine'])
    fs.cpSync(path.join(baseline, directory), path.join(install, directory), { recursive: true });
  const library = name => require(path.join(install, 'commands/lib', name + '.cjs'));
  const lifecycle = library('media-pipeline-state');
  library('media-pipeline-contract').generate({ root, domain: 'VOICE', inline: true });
  save('.hephaera/.cache/tasks/' + task + '/TASK.md', '# Synthetic VOICE candidate fixture');
  const voice = library('voice-pipeline');
  const coordinator = library('media-pipeline-command');
  const prefix = 'fixture-voice';
  const rights = save(prefix + '/prompt-rights.json', { schemaVersion: 'bubo-media-rights/v1', task,
    owner: 'Synthetic fixture', promptRightsConfirmed: true, generationAllowed: true });
  const backend = 'qwen3-tts-customvoice';
  const licenses = [save(prefix + '/licenses.json', { schemaVersion: 'bubo-media-license-evidence/v1',
    accepted: true, backends: [backend], licenseIds: ['fixture-only'] })];
  const installation = save(prefix + '/installation.json', { schemaVersion: 'bubo-media-installation/v1', backend, licenses });
  const sampling = { maximumNewTokens: 64, doSample: true, temperature: .9, topK: 50, topP: 1, repetitionPenalty: 1,
    subtalkerDoSample: true, subtalkerTemperature: .9, subtalkerTopK: 50, subtalkerTopP: 1 };
  const budget = { maximumOutputs: 1, maximumBytesPerOutput: 65536, maximumTotalBytes: 65536, maximumAudioSeconds: 10, maximumPixels: 4096 };
  const request = { rights, installation, budget, settings: { device: 'cuda:0', precision: 'bfloat16', offload: 'none' },
    items: [{ id: 'line', prompt: 'Fictional fixture text.', negativePrompt: '', seed: 4, loopCandidate: false,
      voice: { language: 'japanese', preset: 'aiden', expression: '', reference: null, sampling } }] };
  const briefValue = { schemaVersion: 'hephaera-voice-brief/v1', kind: 'preset-speech', provider: 'LOCAL',
    purpose: 'Synthetic read-only fixture', spatialization: '2d', loopIntent: false, request,
    technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 } };
  const brief = save(prefix + '/brief.json', briefValue);
  const staging = '.art-staging/fixture-voice';
  const { stateFile } = await coordinator.run(voice, ['init', '--root', root, '--task', task, '--asset', 'fixture-voice',
    '--version', 'v1', '--brief', brief.path, '--staging-root', staging]);
  const frames = 3840, output = save(staging + '/line.wav', wav(.25, frames));
  const provenance = save(prefix + '/provenance.json', { schemaVersion: 1, modality: 'voice', runId: 'fixture-local-voice',
    createdAt: new Date().toISOString(), ...presetProvenance(root, save, prefix, briefValue, output, .25, frames),
    inputs: [{ description: 'Synthetic metadata', source: 'fixture', rights: 'fixture only', consent: 'not-applicable' }],
    outputs: [{ stagedPath: output.path, sha256: output.sha256, status: 'staged', runtimeTarget: metadataOnly }],
    runtime: { destination: metadataOnly, budgets: budget },
    review: { status: 'pending', reviewer: metadataOnly, reviewedAt: metadataOnly, notes: 'Fixture only' }
  });
  lifecycle.recordCandidate({ root, stateFile, provider: 'LOCAL', manifest: provenance.path, origin: 'external-import' });
  const options = ['--root', root, '--state', stateFile];
  const technical = await coordinator.run(voice, ['validate', ...options]);
  assert.equal(technical.status, 'passed');
  async function review(verdict) {
    const reviewPath = prefix + '/' + verdict + '.json';
    const base = { schemaVersion: 'hephaera-media-review/v2', kind: 'content', verdict,
      assetSha256: lifecycle.status({ root, stateFile }).assetSha256, outputs: [output],
      reviewer: 'fixture-reviewer', reason: 'Synthetic review contract fixture. No listening or model invocation occurred.',
      criteria: verdict === 'rejected' ? {} : { listenedEntireOutput: true, spokenTextReviewed: true, pronunciationReviewed: true,
        artifactsAcceptable: true, presetOrReferenceMatchReviewed: true } };
    const content = save(reviewPath, mediaEvidence(root, reviewPath, 'VOICE', base));
    const result = await coordinator.run(voice, ['review', ...options, '--review', content.path]);
    assert.equal(result.verdict, verdict);
    return content;
  }
  const content = await review('accepted');
  return { output, state: lifecycle.identity(root, stateFile), status: () => lifecycle.status({ root, stateFile }),
    technical: technical.report, content, brief, review, clock: { rate: 24000, length: String(frames) } };
}

module.exports = { reviewedLocalPreset, wav };
