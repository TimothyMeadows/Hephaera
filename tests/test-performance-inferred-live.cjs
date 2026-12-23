'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { parse, run } = require('../commands/lib/model-to-performance-command.cjs');
const { MEDIA_STATE } = require('../commands/lib/performance-inference.cjs');
const { identity, read } = require('../commands/lib/performance-pipeline.cjs');
const { locations } = require('../commands/lib/performance-stream.cjs');
const { monitorDescriptorReads, monitorPathReads } = require('./lib/path-read-monitor.cjs');
const { reviewedLocalPreset, wav } = require('./lib/performance-inferred-live-voice-fixture.cjs');

const task = 'inferred-live-fixture', scope = locations(task);
const profile = 'audio2face-3d-regression', purpose = 'model-to-performance-audio2face-live';
const endpointPrefix = 'bubo-face-', session = '5d415294-c8ce-460e-8aa5-4994d83065af';
const ticket = { session, generation: 4 };
const build = { cliSha256: 'b'.repeat(64), resourceCatalogSha256: 'c'.repeat(64),
  launch: { 'bubo.runtimeconfig.json': 'a'.repeat(64) } };
const runtimeBuildSha256 = createHash('sha256').update(JSON.stringify(build)).digest('hex');
const alteredLaunchBuildSha256 = createHash('sha256').update(JSON.stringify({
  ...build, launch: { 'bubo.runtimeconfig.json': 'f'.repeat(64) }
})).digest('hex');
const pinned = { apiVersion: 2, revision: 'd'.repeat(40), resourceCatalogSha256: build.resourceCatalogSha256 };
const platform = process.platform, realArch = process.arch;
const fixtureUnavailable = !['win32', 'linux'].includes(platform);
const expiresAt = '2099-01-01T00:00:00Z';
const media = '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
  + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance', 'Review And Promotion']
    .map(title => '## ' + title + '\n').join('\n')
  + 'Image, music, sound-effect SFX and voice are independent. Require the user to choose a provider. Never switch or fall back between providers silently.\n';

function asSyntheticX64(t) {
  // Only the fake provider runs in this fixture. Production and the separate unsupported-host test use the original architecture.
  if (process.arch === 'x64') return;
  const previous = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { ...previous, value: 'x64' });
  t.after(() => Object.defineProperty(process, 'arch', previous));
}

function fixture(t) {
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'hephaera-inferred-live-'));
  t.after(() => {
    assert.equal(path.dirname(root), temporaryRoot);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = name => path.resolve(root, name);
  const save = (name, body) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
    return identity(root, name);
  };
  const mediaPolicy = save('MEDIA.md', media);
  const style = save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md'), 'utf8'));
  generate(root, 'THREEJS', { inline: true });
  const taskPolicy = save(scope.taskRoot + '/TASK.md', '# Synthetic inferred stream test');
  const localSelection = save(scope.taskRoot + '/local.json', { schemaVersion: 1, pipeline: 'LOCAL', fallbackPolicy: 'stop',
    styleContract: style.path, styleSha256: style.sha256, selectionSource: 'prompt' });
  const grantEvidence = save('private/use-evidence.txt', 'Synthetic fixture. No media permission, licensing or acceptance.');
  const toolRoot = 'tools/a2f', target = platform === 'win32' ? 'win-x64' : 'linux-x64';
  const worker = save(toolRoot + '/bubo-audio2face' + (platform === 'win32' ? '.exe' : ''), 'Inert worker bytes. Never execute.');
  const model = save(toolRoot + '/model.json', { fixture: true });
  const files = [worker, model, save(toolRoot + '/weights.bin', 'Synthetic data'), save(toolRoot + '/NOTICE', 'Synthetic terms')];
  const installation = save('private/installation.json', { schemaVersion: 'bubo-audio2face-installation/v1',
    sdkRevision: 'e'.repeat(40), target, profile: 'regression', modelId: 'fixture', toolRoot, worker, model, files, samplingRate: 16000 });
  const rig = save('private/rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: 'a'.repeat(64),
    channels: [{ id: 'jaw', region: 'articulation', target: { kind: 'shapeKeyWeight', object: 'Face', name: 'Jaw' },
      neutral: 0, minimum: 0, maximum: 1 }] });
  const map = save('private/map.json', { schemaVersion: 'bubo-audio2face-map/v1',
    bindings: [{ group: 'skin', name: 'JawOpen', channel: 'jaw', neutral: 0, gain: 1 }] });
  const calls = [];
  function selection({ voice, folder = 'private', amplitude = .25, editAnalysis, editTerms, editGrant, editOpen, editSpeech, editDialogue } = {}) {
    const put = (name, value) => save(folder + '/' + name, value);
    const output = voice?.output ?? put('line.wav', wav(amplitude, 3840));
    const clock = voice?.clock ?? { rate: 24000, length: '3840' };
    const take = voice ? { state: voice.state, output } : { output, language: 'japanese', playable: clock };
    const dialogue = { schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose, take,
      allowed: true, expiresAt, evidence: grantEvidence };
    const audio = { kind: voice ? 'VOICE' : 'recording', ...take,
      authorization: put('dialogue.json', editDialogue?.(dialogue) ?? dialogue) };
    const analysis = { schemaVersion: 'bubo-performance-input-authorization/v1', task, purpose: 'model-to-performance',
      scope: 'speech-analysis', source: output, expiresAt, authorized: true };
    const authorization = put('analysis.json', editAnalysis?.(analysis) ?? analysis);
    const termData = { schemaVersion: 'bubo-audio2face-terms/v1', task, purpose: 'local-audio2face-inference',
      authorized: true, installation, modelId: 'fixture', expiresAt, maximumAttempts: 1 };
    const terms = put('terms.json', editTerms?.(termData) ?? termData);
    const speech = { wav: output, authorization, installation, terms, map, clock, playableStart: '0', playableEnd: clock.length };
    const request = { schemaVersion: 'hephaera-performance-speech-selection/v1', backend: profile, audio,
      authorization, installation, terms, map, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 }, localSelection };
    const speechSelection = put('speech.json', editSpeech?.(request) ?? request);
    const grant = { schemaVersion: 'bubo-audio2face-live-admission/v1', task, purpose, authorized: true, expiresAt, speech, rig };
    const admission = put('admission.json', editGrant?.(grant) ?? grant);
    const opening = { schemaVersion: 'bubo-audio2face-live-open/v1', optIn: true, ticket, speech, rig, admission,
      limits: { rate: clock.rate, audioChannels: 1, capacity: 3840, maximumBlock: 960, facialCapacity: 16, minimumFaceInterval: 100,
        lookAhead: 400, hold: 400, release: 400, maximumFrames: 3840, lifetime: '00:00:20', underrun: 0 } };
    const open = put('open.json', editOpen?.(opening) ?? opening);
    const select = put('selection.json', { schemaVersion: 'hephaera-performance-inferred-live-selection/v1',
      open, speechSelection });
    return { select, open, admission, speech, speechSelection, audio, output, clock };
  }
  function adapter({ oldPin, terminalClaim = true, cooperativeStopEvidence = true, terminal = 'closed', opened = true,
    charged = true, played = charged, nativeSupported = realArch === 'x64' && !fixtureUnavailable,
    beforeLaunch, afterReply, editResult, editStarted, editOutcome, editClaim, runtimeFolder } = {}) {
    const capability = { apiVersions: [2], build, performance: {
      schemaVersions: { request: 'bubo-performance-request/v1', audio2FaceLiveOpen: 'bubo-audio2face-live-open/v1',
        audio2FaceLiveAdmission: 'bubo-audio2face-live-admission/v1' },
      operations: ['stream'], backends: [], bufferedPlayback: { transport: 'local-named-pipe', endpointPrefix },
      ...(!oldPin && { audio2FaceLive: { operation: 'stream', profile, transport: 'local-named-pipe', endpointPrefix,
        input: 'authorized-completed-mono-wav', platformSupported: nativeSupported, supportedTargets: ['win-x64', 'linux-x64'],
        ...(terminalClaim && { terminalClaim: true }), ...(cooperativeStopEvidence && { cooperativeStopEvidence: true }),
        requiresStreamingWorkerBuild: true, liveSynthesis: false, qualified: false } })
    } };
    return createAdapter({ metadata: { verified: () => ({ pinned, capability, folder: runtimeFolder }) }, lease: (_root, work) => work(),
      execute: async (workflow, operation, options, prepared, _info, emit, hooks) => {
        assert.equal(emit, false);
        const request = read(root, options.get('request'));
        const context = save(prepared.stateRoot + '/context.json', prepared.context);
        beforeLaunch?.();
        hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
        calls.push({ workflow, operation, request, requestRef: prepared.requestRef, context: prepared.context, contextRef: context });
        assert.equal(request.stream.profile, profile, 'incremental selection must never fall back to a prepared stream');
        const open = read(root, request.stream.open);
        const position = played ? open.speech.clock.length : '0';
        const progress = { queued: position, handedToPlayback: position, presented: position };
        const folder = prepared.context.roots.state + '/audio2face/live/' + '1'.repeat(32);
        const startedData = { schemaVersion: 'bubo-audio2face-live-attempt/v1', request: prepared.requestRef, open: request.stream.open,
          ticket: open.ticket, hostContextSha256: context.sha256, runtimeBuildSha256, startedAt: '2040-01-01T00:00:00Z' };
        const started = save(folder + '/started.json', editStarted?.(startedData) ?? startedData);
        const attemptId = request.requestId.slice('perf-'.length).replaceAll('-', '');
        const workerAttempt = opened ? scope.output + '/audio2face/attempts/' + attemptId : undefined;
        const claimData = { task, attempt: workerAttempt, requestId: request.requestId, wav: open.speech.wav,
          installation: open.speech.installation, terms: open.speech.terms, runtimeBuildSha256,
          reservedAt: '2040-01-01T00:00:00Z' };
        const claim = terminalClaim && opened && charged ? save(MEDIA_STATE + '/model-to-performance/audio2face/' + open.speech.wav.sha256
          + '/claim-' + attemptId + '.json', editClaim?.(claimData) ?? claimData) : undefined;
        const outcomeData = { schemaVersion: 'bubo-audio2face-live-outcome/v1', started, ticket: open.ticket, terminal, progress,
          workerAttempt, claim, finishedAt: '2040-01-01T00:00:01Z' };
        const evidence = save(folder + '/outcome.json', editOutcome?.(outcomeData) ?? outcomeData);
        const envelope = { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation, status: 'succeeded',
          requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256,
          data: { stage: 'inferred-session-ended', profile, terminal, ticket: open.ticket, progress, evidence, qualified: false } };
        afterReply?.({ started, evidence, claim });
        return editResult?.(envelope) ?? envelope;
      }
    });
  }
  const invoke = (select, { chosen = profile, ...options } = {}) =>
    run(['stream', '--root', root, '--task', task, '--selection', select.path, ...(chosen ? ['--profile', chosen] : [])], adapter(options));
  return { root, file, save, selection, invoke, calls, rig, worker, toolRoot, mediaPolicy, taskPolicy, localSelection };
}

test('incremental playback requires an explicit profile and keeps native options private', () => {
  const input = ['stream', '--root', 'root', '--task', task, '--selection', 'private/live.json'];
  assert.equal(parse(input).options.profile, undefined);
  assert.equal(parse([...input, '--profile', profile]).options.profile, profile);
  for (const args of [['--profile', profile, '--profile', profile], ['--endpoint', 'outside'], ['--host-context', 'other.json'],
    ['--worker', 'outside'], ['--request', 'other.json']]) {
    assert.throws(() => parse([...input, ...args]), /unknown, duplicate or protected/i);
  }
});

test('old Bubo pin and the actual unsupported host reject before private selection access', async t => {
  const f = fixture(t);
  const selected = f.selection();
  const privateReads = [];
  monitorPathReads(t, file => {
    if (path.dirname(file) === f.file('private') || path.dirname(file) === f.file(f.toolRoot)) privateReads.push(file);
  });
  await assert.rejects(f.invoke(selected.select, { oldPin: true }), /lacks the local x64 Audio2Face live transport/);
  if (realArch !== 'x64' || fixtureUnavailable) {
    assert.equal(process.arch, realArch);
    await assert.rejects(f.invoke(selected.select), /lacks the local x64 Audio2Face live transport/);
    await assert.rejects(f.invoke(selected.select, { nativeSupported: true }), /lacks the local x64 Audio2Face live transport/);
  } else {
    await assert.rejects(f.invoke(selected.select, { nativeSupported: false }), /lacks the local x64 Audio2Face live transport/);
  }
  await assert.rejects(f.invoke(selected.select, { chosen: 'prepared-mono-pcm' }), /select a declared performance stream profile/i);
  assert.deepEqual(privateReads, []);
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
});

test('inferred admission finishes rig identity and scope checks before opening dialogue audio', { skip: fixtureUnavailable }, async t => {
  for (const boundary of ['valid', 'stale rig', 'rig in mutable state', 'conflicting dialogue evidence', 'overlapping dependency']) {
    await t.test(boundary, async sub => {
      asSyntheticX64(sub);
      const f = fixture(sub);
      const withRig = rig => ({ editGrant: grant => ({ ...grant, rig }), editOpen: open => ({ ...open, rig }) });
      const options = boundary === 'stale rig' ? withRig({ ...f.rig, sha256: 'f'.repeat(64) })
        : boundary === 'rig in mutable state' ? withRig(f.save(scope.output + '/rig.json', read(f.root, f.rig)))
        : boundary === 'conflicting dialogue evidence' ? { editDialogue: dialogue => ({ ...dialogue, evidence: f.rig }) } : {};
      const selected = f.selection(options), file = f.file(selected.output.path);
      const source = fs.lstatSync(file, { bigint: true });
      let opens = 0, reads = 0;
      monitorPathReads(sub, candidate => { if (candidate === file) opens++; });
      monitorDescriptorReads(sub, fd => {
        const actual = fs.fstatSync(fd, { bigint: true });
        if (actual.dev === source.dev && actual.ino === source.ino) reads++;
      });
      const launch = f.invoke(selected.select, { nativeSupported: true,
        ...(boundary === 'overlapping dependency' && { runtimeFolder: f.file(f.toolRoot) }) });
      if (boundary === 'valid') {
        assert.equal((await launch).terminal, 'closed');
        assert.ok(opens > 0 && reads > 0);
        assert.equal(f.calls.length, 1);
      } else {
        const diagnostic = boundary === 'stale rig' ? /changed|digest|identity/i
          : boundary === 'rig in mutable state' ? /overlap.*mutable/
          : boundary === 'overlapping dependency' ? /overlap.*verified Bubo dependency/ : /conflicting performance input identity/i;
        await assert.rejects(launch, diagnostic);
        assert.deepEqual([opens, reads, f.calls.length], [0, 0, 0]);
      }
    });
  }
});

test('incremental playback refuses offline diffusion before opening the take or worker', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), backend = 'audio2face-3d-diffusion';
  for (const [changes, options, pattern] of [
    [{}, { chosen: backend }, /Select a declared performance stream profile/],
    [{ editSpeech: speech => ({ ...speech, backend }) }, {}, /requires the regression backend/],
    [{ editOpen: open => ({ ...open, speech: { ...open.speech, backend } }) }, {}, /requires the regression backend/]
  ]) {
    const selected = f.selection(changes);
    const opened = [];
    const watched = new Set([f.file(selected.output.path), f.file(f.worker.path)]);
    const monitor = monitorPathReads(t, file => { if (watched.has(file)) opened.push(file); });
    try {
      await assert.rejects(f.invoke(selected.select, { nativeSupported: true, ...options }), pattern);
      assert.deepEqual(opened, []);
    } finally { monitor(); }
  }
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
});

test('incremental playback refuses offline conditioning in either selected record before opening the take', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), conditioningFile = f.save('private/conditioner.json', { fixture: 'must stay unopened' });
  const conditioning = { profile: 'audio2emotion-v2.2', installation: conditioningFile, terms: conditioningFile };
  for (const changes of [{ editSpeech: speech => ({ ...speech, conditioning }) },
    { editOpen: open => ({ ...open, speech: { ...open.speech, conditioning } }) }]) {
    const selected = f.selection(changes), opened = [];
    const watched = new Set([f.file(conditioningFile.path), f.file(selected.output.path), f.file(f.worker.path)]);
    const monitor = monitorPathReads(t, file => { if (watched.has(file)) opened.push(file); });
    try {
      await assert.rejects(f.invoke(selected.select, { nativeSupported: true }), /only available for offline speech/);
      assert.deepEqual(opened, []);
    } finally { monitor(); }
  }
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
});

test('incremental stream reuses an exact reviewed local VOICE take through protected command dispatch', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), voice = await reviewedLocalPreset(f.root, f.save);
  const selected = f.selection({ voice });
  const originalVoice = voice.status();
  const originalOutput = fs.readFileSync(f.file(voice.output.path));
  const result = await f.invoke(selected.select, { nativeSupported: true });
  assert.equal(result.stage, 'inferred-session-ended');
  assert.equal(result.profile, profile);
  assert.equal(result.terminal, 'closed');
  assert.equal(result.qualified, false);
  assert.deepEqual(result.progress, { queued: voice.clock.length, handedToPlayback: voice.clock.length, presented: voice.clock.length });
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.workflow, 'model-to-performance');
  assert.equal(call.operation, 'stream');
  assert.deepEqual(call.request.stream, { optIn: true, profile, open: selected.open, endpoint: endpointPrefix + session.replaceAll('-', '') });
  assert.deepEqual(call.context.policy.media, f.mediaPolicy);
  assert.equal(call.context.policy.pipeline, 'LOCAL');
  assert.equal(call.context.policy.engine.effectiveEngine, 'THREEJS');
  assert.deepEqual(call.context.permissions, { provisioning: false, promotion: false });
  assert.deepEqual(call.context.roots, { state: scope.output, staging: scope.staging, tools: [f.toolRoot],
    inputs: [], outputs: [], mediaState: MEDIA_STATE });
  assert.deepEqual(call.context.tools, [{ path: f.file(f.worker.path), sha256: f.worker.sha256, kind: 'audio2face' }]);
  const references = new Map(call.context.references.map(ref => [ref.path, ref]));
  for (const [kind, ref] of [
    ['input', selected.select], ['input', selected.open], ['input', selected.speechSelection], ['input', f.rig],
    ['input', selected.speech.map], ['input', selected.speech.installation], ['input', voice.output],
    ['rights', selected.admission], ['rights', selected.speech.authorization], ['rights', selected.speech.terms],
    ['rights', selected.audio.authorization], ['review', voice.state], ['review', voice.technical], ['review', voice.content],
    ['review', voice.brief], ['policy', f.mediaPolicy], ['policy', f.taskPolicy], ['policy', f.localSelection]
  ]) {
    assert.deepEqual(references.get(ref.path), { ...ref, kind }, ref.path);
  }
  const outcome = read(f.root, result.evidence);
  const start = read(f.root, outcome.started);
  assert.deepEqual(outcome.ticket, ticket);
  assert.deepEqual(start.request, call.requestRef);
  assert.deepEqual(start.open, selected.open);
  assert.equal(start.hostContextSha256, call.contextRef.sha256);
  assert.equal(start.runtimeBuildSha256, runtimeBuildSha256);
  assert.deepEqual(voice.status(), originalVoice);
  assert.deepEqual(fs.readFileSync(f.file(voice.output.path)), originalOutput);

  await voice.review('rejected');
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true }), /current VOICE technical and independent content decisions/i);
  assert.equal(f.calls.length, 1);
});

test('exact live authority, installation terms, speech rights and the admitted take are required', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t);
  const good = f.selection();
  const cases = [
    [{ editOpen: open => ({ ...open, optIn: false }) }, /fresh opted-in Audio2Face actor session/],
    [{ editGrant: grant => ({ ...grant, rig: { ...f.rig, sha256: '0'.repeat(64) } }) }, /current grant binding the exact speech selection and rig/],
    [{ editGrant: grant => ({ ...grant, expiresAt: '2000-01-01T00:00:00Z' }) }, /current grant binding the exact speech selection and rig/],
    [{ editGrant: grant => ({ ...grant, purpose: 'local-audio2face-inference' }) }, /current grant binding the exact speech selection and rig/],
    [{ editAnalysis: grant => ({ ...grant, scope: 'speech-animation' }) }, /current grant for the exact authorized WAV take/],
    [{ editTerms: grant => ({ ...grant, maximumAttempts: 0 }) }, /finite attempt allowance/],
    [{ editDialogue: grant => ({ ...grant, purpose: 'model-to-performance-buffered-live' }) }, /grant must be current and name the exact/],
    [{ editOpen: open => {
      const speech = { ...open.speech, playableEnd: '3839' };
      const admission = f.save('private/admission.json', { ...read(f.root, open.admission), speech });
      return { ...open, speech, admission };
    } }, /exact authorized mono take/]
  ];
  for (const [changes, expected] of cases) await assert.rejects(f.invoke(f.selection(changes).select, { nativeSupported: true }), expected);
  assert.equal(f.calls.length, 0);

  const restored = f.selection();
  assert.deepEqual(restored, good);
  await assert.rejects(f.invoke(restored.select, { chosen: null, nativeSupported: true }), /buffered playback selection fields/);
  assert.equal(f.calls.length, 0);
});

test('matching malformed live speech and clock leave the selected WAV unopened', { skip: fixtureUnavailable }, async t => {
  const cases = [
    ['boolean speech', () => false, /authorized live speech fields/],
    ['missing clock', ({ clock, ...speech }) => speech, /authorized live speech fields/],
    ['missing clock rate', speech => ({ ...speech, clock: { length: speech.clock.length } }), /playable sample clock fields/],
    ['invalid clock', speech => ({ ...speech, clock: { rate: 0, length: speech.clock.length } }), /playable sample clock is invalid/],
    ['missing WAV identity', ({ wav: output, ...speech }) => speech, /authorized live speech fields/]
  ];
  for (const [name, change, expected] of cases) await t.test(name, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub), control = f.selection({ folder: 'control' });
    const selected = f.selection({
      editGrant: grant => ({ ...grant, speech: change(grant.speech) }),
      editOpen: open => ({ ...open, speech: change(open.speech), limits: { ...open.limits, rate: undefined } })
    });
    const watched = new Set([f.file(control.output.path), f.file(selected.output.path)]), opens = [];
    monitorPathReads(sub, file => { if (watched.has(file)) opens.push(file); });
    assert.equal((await f.invoke(control.select, { nativeSupported: true })).terminal, 'closed');
    assert.ok(opens.includes(f.file(control.output.path)), 'a valid bound clock actually reaches waveform intake');
    opens.length = 0;
    await assert.rejects(f.invoke(selected.select, { nativeSupported: true }), expected);
    assert.deepEqual(opens, []);
    assert.equal(f.calls.length, 1, 'the malformed matched declarations never dispatch a worker');
  });
});

test('live grant and terms are checked again before native spawn and before accepting its reply', { skip: fixtureUnavailable }, async t => {
  for (const phase of ['beforeLaunch', 'afterReply']) {
    await t.test(phase, async sub => {
      asSyntheticX64(sub);
      const f = fixture(sub), selected = f.selection();
      const ref = phase === 'beforeLaunch' ? selected.speech.terms : selected.admission;
      const change = () => {
        assert.equal(createHash('sha256').update(fs.readFileSync(f.file(ref.path))).digest('hex'), ref.sha256);
        fs.unlinkSync(f.file(ref.path));
      };
      await assert.rejects(f.invoke(selected.select, { nativeSupported: true, [phase]: change }), /source authorization changed/i);
      assert.equal(f.calls.length, phase === 'beforeLaunch' ? 0 : 1);
    });
  }
});

function watchDescriptorReads(t, onOpen, onRead) {
  const descriptors = new Map();
  const { openSync, readSync, closeSync } = fs;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (typeof file === 'string') {
      descriptors.set(fd, file);
      onOpen(file);
    }
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const bytes = readSync(fd, ...args), file = descriptors.get(fd);
    if (file && bytes > 0) onRead(file);
    return bytes;
  });
  t.mock.method(fs, 'closeSync', fd => {
    descriptors.delete(fd);
    return closeSync(fd);
  });
}

test('incremental authority guards the selected waveform throughout recording and reviewed VOICE intake', { skip: fixtureUnavailable }, async t => {
  for (const [kind, boundary] of [['recording', 'grant'], ['recording', 'WAV descriptor'], ['recording', 'WAV data'],
    ['VOICE', 'grant'], ['VOICE', 'WAV descriptor'], ['VOICE', 'technical WAV descriptor']]) await t.test(kind + ' at ' + boundary, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub), now = Date.now(), expiry = now + 60_000;
    const voice = kind === 'VOICE' ? await reviewedLocalPreset(f.root, f.save) : undefined;
    const deadline = grant => ({ ...grant, expiresAt: new Date(expiry).toISOString() });
    const selected = f.selection({ voice, [boundary === 'WAV data' ? 'editDialogue' : 'editGrant']: deadline });
    const wavPath = f.file(selected.output.path), grantPath = f.file(selected.audio.authorization.path);
    let expired = false, positiveRead = false, descriptorOpens = 0;
    const reopened = [], bytesAfterExpiry = [];
    sub.mock.method(Date, 'now', () => expired ? expiry + 1 : now);
    watchDescriptorReads(sub, file => {
      if (file !== wavPath) return;
      if (expired) reopened.push(file);
      descriptorOpens++;
      if (boundary === 'WAV descriptor' || boundary === 'technical WAV descriptor' && descriptorOpens === 2) expired = true;
    }, file => {
      if (file === wavPath && expired) bytesAfterExpiry.push(file);
      if (file === grantPath && boundary === 'grant' || file === wavPath && boundary === 'WAV data') {
        positiveRead = true;
        expired = true;
      }
    });
    const expected = boundary === 'WAV data' ? /Dialogue-use grant expired/ : /source authorization expired.*admission/i;
    await assert.rejects(f.invoke(selected.select, { nativeSupported: true }), expected);
    assert.ok(expired && (boundary.endsWith('descriptor') ? descriptorOpens > 0 : positiveRead));
    assert.deepEqual(reopened, []);
    assert.deepEqual(bytesAfterExpiry, []);
    assert.equal(f.calls.length, 0);
  });
});

test('live intake leaves independently approved replacement WAVs and mismatched clocks unopened', { skip: fixtureUnavailable }, async t => {
  for (const boundary of ['different take', 'recording clock', 'reviewed VOICE clock']) await t.test(boundary, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub);
    const voice = boundary === 'reviewed VOICE clock' ? await reviewedLocalPreset(f.root, f.save) : undefined;
    const admitted = f.selection({ voice });
    let select = admitted.select;
    const original = [admitted.output];
    if (boundary === 'different take') {
      const replacement = f.selection({ folder: 'other', amplitude: .375 });
      original.push(replacement.output);
      await f.invoke(replacement.select, { nativeSupported: true });
      select = f.save('private/mismatched-take.json', { ...read(f.root, admitted.select), speechSelection: replacement.speechSelection });
    } else {
      const open = read(f.root, admitted.open), grant = read(f.root, admitted.admission);
      const length = String(Number(open.speech.clock.length) - 1);
      const speech = { ...open.speech, clock: { ...open.speech.clock, length }, playableEnd: length };
      const admission = f.save('private/clock-grant.json', { ...grant, speech });
      const changedOpen = f.save('private/clock-open.json', { ...open, speech, admission });
      select = f.save('private/mismatched-clock.json', { ...read(f.root, admitted.select), open: changedOpen });
    }
    const calls = f.calls.length, names = new Set(original.map(ref => f.file(ref.path))), opened = [], reads = [];
    monitorPathReads(sub, file => { if (names.has(file)) opened.push(file); });
    watchDescriptorReads(sub, file => { if (names.has(file)) opened.push(file); }, file => { if (names.has(file)) reads.push(file); });
    await assert.rejects(f.invoke(select, { nativeSupported: true }), /exact authorized mono take and playable interval/);
    assert.deepEqual(opened, []);
    assert.deepEqual(reads, []);
    assert.equal(f.calls.length, calls);
  });
});

test('live control metadata does not open the selected WAV path or a matching copied digest', { skip: fixtureUnavailable }, async t => {
  for (const role of ['selection', 'open', 'admission', 'rig path', 'rig digest', 'speech selection']) await t.test(role, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub), admitted = f.selection(), control = read(f.root, admitted.select);
    const output = admitted.output;
    const copy = f.save('private/copied-dialogue.json', fs.readFileSync(f.file(output.path)));
    assert.equal(copy.sha256, output.sha256);
    let selected;
    if (role === 'selection') selected = output;
    else if (role === 'open') selected = f.save('private/wrong-live-open.json', { ...control, open: output });
    else if (role === 'speech selection') selected = f.save('private/wrong-live-speech.json', { ...control, speechSelection: copy });
    else {
      const open = read(f.root, admitted.open);
      if (role === 'admission') open.admission = copy;
      else {
        open.rig = role === 'rig path' ? output : copy;
        open.admission = f.save('private/wrong-rig-grant.json', { ...read(f.root, admitted.admission), rig: open.rig });
      }
      const changed = f.save('private/wrong-live-open.json', open);
      selected = f.save('private/wrong-live-selection.json', { ...control, open: changed });
    }
    const names = new Set([f.file(output.path), f.file(copy.path)]), opened = [], reads = [];
    monitorPathReads(sub, file => { if (names.has(file)) opened.push(file); });
    watchDescriptorReads(sub, file => { if (names.has(file)) opened.push(file); }, file => { if (names.has(file)) reads.push(file); });
    await assert.rejects(f.invoke(selected, { nativeSupported: true }), /dialogue audio cannot supply/i);
    assert.deepEqual(opened, []);
    assert.deepEqual(reads, []);
    assert.deepEqual(f.calls, []);
  });
});

test('incremental result scope and closure descriptors require current live rights', { skip: fixtureUnavailable }, async t => {
  for (const boundary of ['scope data', 'outcome hash descriptor', 'outcome document descriptor', 'outcome document data',
    'started document descriptor']) await t.test(boundary, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub), now = Date.now(), expiry = now + 60_000;
    const deadline = grant => ({ ...grant, expiresAt: new Date(expiry).toISOString() });
    const selected = f.selection({ [boundary === 'started document descriptor' ? 'editTerms'
      : boundary === 'outcome document data' ? 'editDialogue' : 'editGrant']: deadline });
    const taskFile = f.file(f.taskPolicy.path);
    let artifacts, expired = false, reached = false, evidenceOpens = 0, startedOpens = 0;
    const opened = [], read = [];
    sub.mock.method(Date, 'now', () => expired ? expiry + 1 : now);
    const protectedFile = file => artifacts && (file === f.file(artifacts.evidence.path) || file === f.file(artifacts.started.path)
      || path.dirname(file) === f.file('private'));
    watchDescriptorReads(sub, file => {
      if (!protectedFile(file)) return;
      if (expired) opened.push(file);
      const outcome = file === f.file(artifacts.evidence.path) && ++evidenceOpens;
      const started = file === f.file(artifacts.started.path) && ++startedOpens;
      if (boundary === 'outcome hash descriptor' && outcome === 1 || boundary === 'outcome document descriptor' && outcome === 2
          || boundary === 'started document descriptor' && started === 2) reached = expired = true;
    }, file => {
      if (expired && protectedFile(file)) read.push(file);
      if (artifacts && (boundary === 'scope data' && file === taskFile
          || boundary === 'outcome document data' && evidenceOpens === 2 && file === f.file(artifacts.evidence.path)))
        reached = expired = true;
    });
    const expected = boundary === 'started document descriptor' ? /source authorization expired.*terms/i
      : boundary === 'outcome document data' ? /Dialogue-use grant expired/ : /source authorization expired.*admission/i;
    await assert.rejects(f.invoke(selected.select, { nativeSupported: true, afterReply: refs => { artifacts = refs; } }), expected);
    assert.ok(reached && expired);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(opened, []);
    assert.deepEqual(read, []);
  });
});

test('native stream closures reject substitutions without fallback or successful dispatch results', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const wrong = 'f'.repeat(64);
  const cases = [
    [{ editResult: envelope => ({ ...envelope, requestSha256: wrong }) }, /exact workflow, operation, request and context/],
    [{ editResult: envelope => ({ ...envelope, hostContextSha256: wrong }) }, /exact workflow, operation, request and context/],
    [{ editResult: envelope => ({ ...envelope, status: 'failed' }) }, /exact workflow, operation, request and context/],
    [{ editResult: envelope => ({ ...envelope, data: { ...envelope.data, profile: 'prepared-mono-pcm' } }) }, /different session or private evidence location/],
    [{ editResult: envelope => ({ ...envelope, data: { ...envelope.data, qualified: true } }) }, /different session or private evidence location/],
    [{ editResult: envelope => ({ ...envelope, data: { ...envelope.data, ticket: { ...ticket, generation: 5 } } }) }, /different session/],
    [{ editResult: envelope => ({ ...envelope, data: { ...envelope.data,
      progress: { ...envelope.data.progress, handedToPlayback: '999999' } } }) }, /invalid sample progress/],
    [{ editOutcome: outcome => ({ ...outcome, workerAttempt: 'private/foreign-worker' }) }, /exact authorized session and worker attempt/],
    [{ editStarted: started => ({ ...started, request: { ...started.request, sha256: wrong } }) }, /exact protected request and runtime build/],
    [{ editStarted: started => ({ ...started, runtimeBuildSha256: build.cliSha256 }) }, /exact protected request and runtime build/],
    [{ editStarted: started => ({ ...started, runtimeBuildSha256: alteredLaunchBuildSha256 }) }, /exact protected request and runtime build/]
  ];
  for (const [changes, expected] of cases) await assert.rejects(f.invoke(selected.select, { nativeSupported: true, ...changes }), expected);
  assert.equal(f.calls.length, cases.length);
  assert.ok(f.calls.every(call => call.request.stream.profile === profile));
});

test('inferred closure requires a current advertised reservation and preserves the older receipt', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const invoke = options => f.invoke(selected.select, { nativeSupported: true, ...options });
  let evidence;
  const current = await invoke({ afterReply: refs => { evidence = refs; } });
  assert.equal(current.terminal, 'closed');
  assert.equal(Object.hasOwn(current, 'claim'), false);
  assert.deepEqual(read(f.root, evidence.evidence).claim, evidence.claim);
  assert.equal(read(f.root, evidence.claim).runtimeBuildSha256, runtimeBuildSha256);
  assert.equal((await invoke({ terminalClaim: false })).terminal, 'closed');
  await assert.rejects(invoke({ editOutcome: outcome => ({ ...outcome, claim: undefined }) }), /requires its original reservation/);
  await assert.rejects(invoke({ editClaim: value => ({ ...value, requestId: 'different' }) }), /differs from the protected attempt/);
  await assert.rejects(invoke({ editClaim: value => ({ ...value, runtimeBuildSha256: alteredLaunchBuildSha256 }) }),
    /differs from the protected attempt/);
  await assert.rejects(invoke({ editClaim: value => ({ ...value, conditioning: {
    profile: 'audio2emotion-v2.2', installation: value.installation, terms: value.terms
  } }) }), /differs from the protected attempt/);
  await assert.rejects(invoke({ editClaim: value => ({ ...value, wav: { ...value.wav, sha256: 'e'.repeat(64) } }) }),
    /differs from the protected attempt/);
  await assert.rejects(invoke({ afterReply: ({ claim }) => fs.appendFileSync(f.file(claim.path), '\n') }),
    /reservation changed after native closure/);
});

test('inferred cancellation preserves the claimless early outcome and verifies a charged attempt', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const invoke = options => f.invoke(selected.select, { nativeSupported: true, terminal: 'canceled', ...options });
  assert.equal((await invoke({ charged: false })).terminal, 'canceled');
  let evidence;
  assert.equal((await invoke({ afterReply: refs => { evidence = refs; } })).terminal, 'canceled');
  assert.deepEqual(read(f.root, evidence.evidence).claim, evidence.claim);
  await assert.rejects(invoke({ editOutcome: outcome => ({ ...outcome, claim: undefined }) }), /cancellation requires its original reservation/);
  await assert.rejects(invoke({ afterReply: ({ claim }) => fs.appendFileSync(f.file(claim.path), '\n') }),
    /reservation changed after native closure/);
  assert.equal((await invoke({ terminalClaim: false })).terminal, 'canceled');
});

test('inferred live accepts native stop evidence only for an advertised charged cancellation', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const stop = { guardianJobId: '9'.repeat(32), disposition: 'cooperative' };
  const invoke = (nativeStop, options = {}) => f.invoke(selected.select, {
    nativeSupported: true, terminal: 'canceled', editOutcome: outcome => ({ ...outcome, nativeStop }), ...options
  });
  for (const disposition of ['cooperative', 'forced-retirement']) {
    const nativeStop = { ...stop, disposition };
    const result = await invoke(nativeStop);
    assert.equal(result.terminal, 'canceled');
    assert.equal(result.qualified, false);
    assert.deepEqual(read(f.root, result.evidence).nativeStop, nativeStop);
  }
  for (const [nativeStop, options] of [
    [stop, { terminal: 'closed' }],
    [stop, { charged: false }],
    [stop, { cooperativeStopEvidence: false }],
    [{ ...stop, guardianJobId: 'foreign-job' }, {}],
    [{ ...stop, disposition: 'completed' }, {}]
  ]) await assert.rejects(invoke(nativeStop, options), /native stop does not bind an eligible charged cancellation/);
});

test('inferred disconnection verifies an issued claim even if no PCM was played', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const invoke = options => f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', ...options });
  assert.equal((await invoke({ opened: false, charged: false })).terminal, 'disconnected');
  assert.equal((await invoke({ charged: false })).terminal, 'disconnected');
  let evidence;
  assert.equal((await invoke({ played: false, afterReply: refs => { evidence = refs; } })).terminal, 'disconnected');
  assert.deepEqual(read(f.root, evidence.evidence).claim, evidence.claim);
  await assert.rejects(invoke({ played: false, editOutcome: outcome => ({ ...outcome, claim: undefined }) }),
    /disconnection requires its original reservation/);
  let retained;
  await assert.rejects(invoke({ played: false,
    editOutcome: outcome => ({ ...outcome, workerAttempt: undefined, claim: undefined }),
    afterReply: refs => { retained = refs; } }), /disconnection requires its original reservation/);
  const incomplete = read(f.root, retained.evidence);
  assert.equal(incomplete.progress.queued, '0');
  assert.equal(Object.hasOwn(incomplete, 'workerAttempt') || Object.hasOwn(incomplete, 'claim'), false);
  assert.equal(read(f.root, retained.claim).requestId, f.calls.at(-1).request.requestId);
  await assert.rejects(invoke({ afterReply: ({ claim }) => fs.appendFileSync(f.file(claim.path), '\n') }),
    /reservation changed after native closure/);
  assert.equal((await invoke({ terminalClaim: false })).terminal, 'disconnected');
});

test('an uncharged pre-worker disconnect preserves a concurrent offline conditioned reservation', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const otherId = '4'.repeat(32), otherRequest = 'perf-54d41529-4c8c-4460-a88a-54d830650004';
  let concurrent;
  const result = await f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false,
    afterReply() {
      const { wav, installation, terms } = selected.speech;
      concurrent = f.save(MEDIA_STATE + '/model-to-performance/audio2face/' + wav.sha256 + '/claim-' + otherId + '.json', {
        task, attempt: scope.output + '/audio2face/attempts/' + otherId, requestId: otherRequest,
        wav, installation, terms, runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z',
        conditioning: { profile: 'audio2emotion-v2.2', installation, terms }
      });
    } });
  assert.equal(result.terminal, 'disconnected');
  assert.equal(result.progress.queued, '0');
  assert.equal(read(f.root, concurrent).requestId, otherRequest);
  assert.notEqual(f.calls.at(-1).request.requestId, otherRequest);
});

test('claimless live closure checks a rewritten or completed prior claim without opening stable predecessors', { skip: fixtureUnavailable }, async t => {
  for (const state of ['completed document rewritten in place', 'partial document completed in place', 'unrelated claim completed in place']) await t.test(state, async sub => {
    asSyntheticX64(sub);
    const f = fixture(sub), selected = f.selection();
    const { wav: output, installation, terms } = selected.speech;
    const ledger = MEDIA_STATE + '/model-to-performance/audio2face/' + output.sha256;
    const oldRequest = 'perf-18415d29-4c8c-4460-a88a-54d830650009';
    const claim = (id, requestId) => ({ task, attempt: scope.output + '/audio2face/attempts/' + id, requestId,
      wav: output, installation, terms, runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z' });
    const rewrite = 'b'.repeat(32);
    let stable;
    assert.equal((await f.invoke(selected.select, { nativeSupported: true,
      afterReply(refs) { stable = refs.claim; } })).terminal, 'closed');
    assert.ok(stable, 'the initial verified closure authenticates the known predecessor');
    const changed = f.save(ledger + '/claim-' + rewrite + '.json', state.startsWith('completed') ? claim(rewrite, oldRequest) : '{');
    const file = f.file(changed.path), stablePath = f.file(stable.path);
    const before = fs.lstatSync(file, { bigint: true });
    const reads = [];
    watchDescriptorReads(sub, () => {}, name => { if (name === file || name === stablePath) reads.push(name); });
    assert.ok(fs.readFileSync(stablePath).length > 0);
    const fd = fs.openSync(stablePath, 'r');
    try { assert.equal(fs.readSync(fd, Buffer.alloc(1), 0, 1, 0), 1); } finally { fs.closeSync(fd); }
    assert.deepEqual(new Set(reads), new Set([stablePath]));
    reads.length = 0;
    const unrelated = state.startsWith('unrelated');
    const run = f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false,
      afterReply() {
        const request = unrelated ? oldRequest : f.calls.at(-1).request.requestId;
        fs.writeFileSync(file, JSON.stringify(claim(rewrite, request)));
        fs.utimesSync(file, new Date('2040-01-01T00:00:03Z'), new Date('2040-01-01T00:00:03Z'));
        const after = fs.lstatSync(file, { bigint: true });
        assert.deepEqual([after.dev, after.ino, after.birthtimeNs], [before.dev, before.ino, before.birthtimeNs]);
        if (state.startsWith('completed')) assert.equal(after.size, before.size, 'the rewrite cannot be detected by extent alone');
      } });
    if (unrelated) assert.equal((await run).terminal, 'disconnected');
    else await assert.rejects(run, /disconnection requires its original reservation/);
    assert.ok(reads.length > 0 && reads.every(name => name === file), 'only the changed claim is read to identify its current request');
  });
});

test('claimless live closure cannot accept an unchanged incomplete predecessor', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const claim = MEDIA_STATE + '/model-to-performance/audio2face/' + selected.output.sha256 + '/claim-' + 'e'.repeat(32) + '.json';
  const incomplete = '{"task":';
  const ref = f.save(claim, incomplete), file = f.file(ref.path);
  const before = fs.lstatSync(file, { bigint: true });
  let reads = 0;
  watchDescriptorReads(t, () => {}, name => { if (name === file) reads++; });
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false }),
    /reservation is incomplete or invalid/);
  const after = fs.lstatSync(file, { bigint: true });
  assert.equal(before.size, BigInt(incomplete.length));
  assert.deepEqual([after.size, after.dev, after.ino, after.ctimeNs, after.mtimeNs],
    [before.size, before.dev, before.ino, before.ctimeNs, before.mtimeNs]);
  assert.ok(reads > 0, 'physical stability never substitutes for observing a complete reservation');
  assert.equal(f.calls.length, 1);
});

test('a claim for the exact worker attempt cannot be omitted even when it names a concurrent request', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  let claimPath, accesses = 0;
  monitorPathReads(t, file => { if (file === claimPath) accesses++; });
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', charged: false,
    afterReply({ evidence }) {
      const { workerAttempt } = read(f.root, evidence);
      const { wav: output, installation, terms } = selected.speech;
      const id = path.posix.basename(workerAttempt);
      const conflicting = f.save(MEDIA_STATE + '/model-to-performance/audio2face/' + output.sha256 + '/claim-' + id + '.json', {
        task, attempt: workerAttempt, requestId: 'perf-54d41529-4c8c-4460-a88a-54d830650004', wav: output,
        installation, terms, runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z'
      });
      claimPath = f.file(conflicting.path);
    } }), /disconnection requires its original reservation/);
  assert.ok(claimPath);
  assert.equal(accesses, 0, 'a conflicting exact attempt is discovered without parsing its contents');
});

test('Windows resolves an exact worker reservation independently of the directory entry case', { skip: platform !== 'win32' }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  let watched, reads = 0, opens = 0;
  monitorPathReads(t, file => { if (file.toLowerCase() === watched?.path) opens++; });
  monitorDescriptorReads(t, fd => {
    if (!watched) return;
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.dev === watched.dev && stat.ino === watched.ino) reads++;
  });
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', charged: false,
    afterReply({ evidence }) {
      const { workerAttempt } = read(f.root, evidence);
      const { wav: output, installation, terms } = selected.speech;
      const id = path.posix.basename(workerAttempt);
      const folder = MEDIA_STATE + '/model-to-performance/audio2face/' + output.sha256;
      const variant = f.save(folder + '/CLAIM-' + id.toUpperCase() + '.JSON', {
        task, attempt: workerAttempt, requestId: 'another-request', wav: output, installation, terms,
        runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z'
      });
      const canonical = f.file(folder + '/claim-' + id + '.json');
      const actual = fs.lstatSync(canonical, { bigint: true });
      const alternate = fs.lstatSync(f.file(variant.path), { bigint: true });
      assert.deepEqual([actual.dev, actual.ino], [alternate.dev, alternate.ino]);
      assert.ok(fs.readdirSync(f.file(folder)).includes(path.posix.basename(variant.path)));
      watched = { path: canonical.toLowerCase(), dev: actual.dev, ino: actual.ino };
    } }), /disconnection requires its original reservation/);
  assert.ok(watched, 'the alternate spelling resolves to the exact worker reservation');
  assert.deepEqual([opens, reads], [0, 0]);
});

test('request-only live closure checks a case-equivalent reservation on the actual filesystem', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  let canonical, variant, watched, reads = 0;
  const { lstatSync } = fs;
  watchDescriptorReads(t, () => {}, file => {
    if (watched && (file === canonical || file === variant)) reads++;
  });
  const openObserved = fs.openSync;
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false,
    afterReply({ evidence }) {
      assert.equal(Object.hasOwn(read(f.root, evidence), 'workerAttempt'), false);
      const { requestId } = f.calls.at(-1).request;
      const id = requestId.slice('perf-'.length).replaceAll('-', '');
      const { wav: output, installation, terms } = selected.speech;
      const folder = MEDIA_STATE + '/model-to-performance/audio2face/' + output.sha256;
      const ref = f.save(folder + '/CLAIM-' + id.toUpperCase() + '.JSON', {
        task, attempt: scope.output + '/audio2face/attempts/' + id, requestId, wav: output,
        installation, terms, runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z'
      });
      variant = f.file(ref.path);
      canonical = f.file(folder + '/claim-' + id + '.json');
      if (!fs.existsSync(canonical)) {
        // Represent only this case-equivalent lookup on a case-sensitive test
        // volume. Keep the real directory entry, inode, open and body reads.
        t.mock.method(fs, 'lstatSync', (file, ...args) => lstatSync(file === canonical ? variant : file, ...args));
        t.mock.method(fs, 'openSync', (file, ...args) => openObserved(file === canonical ? variant : file, ...args));
      }
      watched = fs.lstatSync(canonical, { bigint: true });
      const actual = fs.lstatSync(variant, { bigint: true });
      assert.deepEqual([watched.dev, watched.ino], [actual.dev, actual.ino]);
      assert.notEqual(canonical, variant);
      assert.ok(fs.readdirSync(f.file(folder)).includes(path.basename(variant)));
    } }), /disconnection requires its original reservation/);
  assert.ok(watched && reads > 0, 'the request-only closure reads the real reservation to establish its request ID');
  assert.equal(f.calls.length, 1);
});

test('a distinct alternate claim in a case-sensitive ledger stays visible', { skip: platform !== 'linux' }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const lower = f.save('case-sensitivity/claim.json', 'lower');
  const upper = f.save('case-sensitivity/CLAIM.json', 'upper');
  if (fs.statSync(f.file(lower.path)).ino === fs.statSync(f.file(upper.path)).ino)
    return t.skip('This test needs distinct case-sensitive entries.');
  const otherRequest = 'perf-54d41529-4c8c-4460-a88a-54d830650004';
  let alternate, reads = 0;
  watchDescriptorReads(t, () => {}, file => { if (file === alternate) reads++; });
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false,
    afterReply({ evidence }) {
      assert.equal(Object.hasOwn(read(f.root, evidence), 'workerAttempt'), false);
      const { requestId } = f.calls.at(-1).request;
      const id = requestId.slice('perf-'.length).replaceAll('-', '');
      const { wav: output, installation, terms } = selected.speech;
      const folder = MEDIA_STATE + '/model-to-performance/audio2face/' + output.sha256;
      const value = { task, attempt: scope.output + '/audio2face/attempts/' + id, wav: output,
        installation, terms, runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z' };
      const predecessor = f.save(folder + '/claim-' + id + '.json', { ...value, requestId: otherRequest });
      alternate = f.file(f.save(folder + '/CLAIM-' + id.toUpperCase() + '.JSON', { ...value, requestId }).path);
      assert.notEqual(fs.statSync(alternate).ino, fs.statSync(f.file(predecessor.path)).ino);
    } }), /disconnection requires its original reservation/);
  assert.ok(reads > 0, 'a physically distinct alternate name must undergo the same reservation check');
});

test('distinct case variants count toward the reservation inventory bound', { skip: platform !== 'linux' }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const folder = MEDIA_STATE + '/model-to-performance/audio2face/' + selected.output.sha256;
  const names = new Set();
  for (let index = 0; index < 17; index++) {
    const prefix = Array.from('claim', (letter, bit) => index & (1 << bit) ? letter.toUpperCase() : letter).join('');
    names.add(f.file(f.save(folder + '/' + prefix + '-' + 'a'.repeat(32) + '.json', '{}').path));
  }
  const actual = new Set(fs.readdirSync(f.file(folder)));
  if (actual.size !== names.size) return t.skip('This test needs distinct case-sensitive entries.');
  let opens = 0;
  monitorPathReads(t, file => { if (names.has(file)) opens++; });
  await assert.rejects(f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false }),
    /reservation ledger has an invalid physical inventory/);
  assert.deepEqual([opens, f.calls.length], [0, 0]);
});

test('claimless closure excludes a physical copy of unmanaged dialogue before reading discovered metadata', { skip: fixtureUnavailable }, async t => {
  asSyntheticX64(t);
  const f = fixture(t), selected = f.selection();
  const source = f.file(selected.output.path), id = 'd'.repeat(32);
  const claim = MEDIA_STATE + '/model-to-performance/audio2face/' + selected.output.sha256 + '/claim-' + id + '.json';
  const destination = f.file(claim);
  let watched, descriptorReads = 0, pathReads = 0;
  monitorDescriptorReads(t, fd => {
    if (!watched) return;
    const actual = fs.fstatSync(fd, { bigint: true });
    if (actual.ino === watched.ino && actual.dev === watched.dev) descriptorReads++;
  });
  monitorPathReads(t, file => { if (watched && file === destination) pathReads++; });
  const invoke = afterReply => f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected',
    opened: false, charged: false, afterReply });
  assert.equal((await invoke(() => {
    const { wav: output, installation, terms } = selected.speech;
    f.save(claim, { task, attempt: scope.output + '/audio2face/attempts/' + id,
      requestId: 'perf-54d41529-4c8c-4460-a88a-54d830650004', wav: output, installation, terms,
      runtimeBuildSha256, reservedAt: '2040-01-01T00:00:00Z' });
    watched = fs.lstatSync(destination, { bigint: true });
  })).terminal, 'disconnected');
  assert.ok(pathReads > 0 && descriptorReads > 0, 'the monitor detects an ordinary discovered claim read');
  fs.unlinkSync(destination);
  pathReads = descriptorReads = 0;
  await assert.rejects(invoke(() => {
    fs.copyFileSync(source, destination);
    watched = fs.lstatSync(destination, { bigint: true });
    const original = fs.lstatSync(source, { bigint: true });
    assert.ok(watched.dev !== original.dev || watched.ino !== original.ino);
    assert.equal(watched.nlink, 1n);
    assert.equal(watched.size, original.size);
  }), /Selected dialogue audio cannot supply Audio2Face reservation metadata/);
  assert.deepEqual([pathReads, descriptorReads], [0, 0]);
});

test('inferred closure rejects invalid, aliased and unauthorized reservation files before reading them', { skip: fixtureUnavailable }, async t => {
  for (const substitution of ['foreign path', 'hard link', 'copied WAV with stale digest', 'opened WAV descriptor', 'oversized file', 'revoked at open']) {
    await t.test(substitution, async sub => {
      asSyntheticX64(sub);
      const f = fixture(sub), selected = f.selection(), source = f.file(selected.output.path);
      let claimFile, startedFile, protectedFiles, reads = 0, observedOpens = 0, armed = false;
      monitorDescriptorReads(sub, fd => {
        if (!armed) return;
        const actual = fs.fstatSync(fd, { bigint: true });
        if (protectedFiles.some(file => file.ino === actual.ino && file.dev === actual.dev)) reads++;
      }, file => { if (armed && (file === source || file === claimFile)) reads++; });
      const open = fs.openSync;
      fs.openSync = function(name, ...args) {
        if (!armed && startedFile && name === startedFile) {
          if (substitution === 'hard link') {
            fs.unlinkSync(claimFile);
            fs.linkSync(source, claimFile);
          }
          if (substitution === 'copied WAV with stale digest') {
            fs.copyFileSync(source, claimFile);
            const original = fs.lstatSync(source, { bigint: true }), copy = fs.lstatSync(claimFile, { bigint: true });
            assert.ok(copy.dev !== original.dev || copy.ino !== original.ino);
            assert.equal(copy.size, original.size);
          }
          if (substitution === 'oversized file') fs.truncateSync(claimFile, 65_537);
          protectedFiles = [source, claimFile].map(file => fs.lstatSync(file, { bigint: true }));
          armed = true;
        }
        if (armed && substitution === 'opened WAV descriptor' && name === claimFile) {
          observedOpens++;
          return open.call(this, source, ...args);
        }
        if (armed && substitution === 'copied WAV with stale digest' && name === claimFile) observedOpens++;
        const descriptor = open.call(this, name, ...args);
        if (armed && substitution === 'revoked at open' && name === claimFile) {
          observedOpens++;
          fs.unlinkSync(f.file(selected.admission.path));
        }
        return descriptor;
      };
      const alias = {
        nativeSupported: true,
        ...(substitution === 'foreign path' && { editOutcome: value => ({ ...value, claim: selected.output }) }),
        afterReply({ claim, started }) {
          claimFile = f.file(claim.path);
          startedFile = f.file(started.path);
        }
      };
      try {
        const diagnostic = substitution === 'hard link'
          ? /Approved recording changed during dialogue admission|single-link|aliases/i
          : /exact reserved attempt|bounded|single-link|aliases|changed before|source authorization changed|audio cannot supply Audio2Face reservation metadata/i;
        await assert.rejects(f.invoke(selected.select, alias), diagnostic);
      } finally { fs.openSync = open; }
      assert.ok(armed, 'the authorized receiver reached the exact native attempt start');
      assert.equal(reads, 0, 'the substituted ledger file and protected WAV stay unopened for body reads');
      if (substitution === 'opened WAV descriptor' || substitution === 'revoked at open') assert.equal(observedOpens, 1);
      if (substitution === 'copied WAV with stale digest') assert.equal(observedOpens, 0);
    });
  }
});

test('inferred result custody covers the authorization reads after native receipt validation', { skip: fixtureUnavailable }, async t => {
  for (const artifact of ['started', 'evidence', 'claim']) {
    await t.test(artifact, async sub => {
      asSyntheticX64(sub);
      const f = fixture(sub), selected = f.selection();
      let locations, claimSnapshot, claimReads = 0, mutated = false;
      watchDescriptorReads(sub, () => {}, file => {
        if (locations && file === f.file(locations.claim.path)) claimReads++;
      });
      monitorPathReads(sub, file => {
        if (!locations) return;
        if (claimReads > 0 && !mutated && file === f.file(selected.output.path)) {
          mutated = true;
          // Equivalent JSON still has a different identity after the first native receipt check.
          fs.appendFileSync(f.file(locations[artifact].path), '\n');
        }
      });
      await assert.rejects(f.invoke(selected.select, { nativeSupported: true, afterReply: evidence => {
        locations = evidence;
        claimSnapshot = fs.lstatSync(f.file(evidence.claim.path), { bigint: true });
      } }),
        /protected performance receipt evidence changed during commitment/i);
      assert.ok(claimReads > 0 && mutated, 'the exact native receipt was replaced after an actual reservation body read');
      assert.equal(f.calls.length, 1);
      if (artifact !== 'claim') {
        const current = fs.lstatSync(f.file(locations.claim.path), { bigint: true });
        for (const name of ['dev', 'ino', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'size'])
          assert.equal(current[name], claimSnapshot[name]);
        const before = claimReads;
        const next = await f.invoke(selected.select, { nativeSupported: true, terminal: 'disconnected', opened: false, charged: false });
        assert.equal(next.terminal, 'disconnected');
        assert.ok(claimReads > before, 'the rejected closure must never cache its unchanged reservation');
        assert.equal(f.calls.length, 2);
      }
    });
  }
});
