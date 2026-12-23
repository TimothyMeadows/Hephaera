'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createConnection } = require('node:net');
const { createInterface } = require('node:readline');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { test: nodeTest } = require('node:test');
const { monitorPathReads, monitorDescriptorReads } = require('./lib/path-read-monitor.cjs');
const { modelReceipt } = require('./lib/model-review-fixture.cjs');
const { setTimeout: delay } = require('node:timers/promises');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { execute: executePerformanceNative } = require('../commands/lib/bubo-host-adapter.cjs');
const runtimeFiles = require('../commands/lib/bubo-runtime.cjs');
const contactQa = require('../commands/lib/performance-contact-qa.cjs');
const contactTiming = require('../commands/lib/performance-contact-timing.cjs');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { parse, run } = require('../commands/lib/model-to-performance-command.cjs');
const { admitBrief, authoringSubject, collect, importedSpeechSubject, identity, locations, read, protectProducerInventory,
  settleProducerControl } = require('../commands/lib/performance-pipeline.cjs');
const { run: runRelease, runReviewLoop } = require('../commands/lib/performance-release.cjs');
const nativeOwnership = require('../commands/lib/performance-ownership.cjs');
const voiceHandoff = require('../commands/lib/performance-voice-handoff.cjs');
const { admit } = voiceHandoff;
const speechInference = require('../commands/lib/performance-inference.cjs');

// The filesystem and native ownership fixtures individually fit the default V8
// heap. Run the longer groups apart so closed fixtures can release their heap.
const partitions = new Map([
  ['general', 'Performance host workflows'],
  ['publication', 'Performance publication and dialogue custody'],
  ['ownership', 'Performance first-bake ownership and stage receipts'],
  ['bake', 'Performance retained bake verification']
]);
const partition = process.env.HEPHAERA_MODEL_TEST_PARTITION;
const focused = process.execArgv.some(arg => /^--test-(?:name|skip)-pattern(?:=|$)/.test(arg));

if (partition !== undefined && !partitions.has(partition)) throw new Error('Unknown performance test partition: ' + partition);
if (partition === undefined && !focused) {
  for (const [group, label] of partitions) nodeTest(label, t => {
    const env = { ...process.env, HEPHAERA_MODEL_TEST_PARTITION: group };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', __filename],
      { env, encoding:'utf8', maxBuffer:2 * 1024 * 1024, windowsHide:true });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /^# tests [1-9][0-9]*$/m, 'the isolated test group must execute tests');
    for (const line of child.stdout.split(/\r?\n/))
      if (/^# (?:tests|pass|fail|skipped) |# SKIP\b/.test(line)) t.diagnostic(line.trim().replace(/^# /, ''));
  });
  return;
}

function isolatedTest(group, ...args) {
  assert.ok(partitions.has(group), 'Each test must belong to a defined partition.');
  if (partition === undefined || partition === group) return nodeTest(...args);
}

function test(...args) {
  return isolatedTest('general', ...args);
}

test('the contact bootstrap protects producer controls during nested read-only discovery', async t => {
  const f = fixture(t);
  const { protectProducerMetadata, withContactReadGuard } = require('../commands/lib/performance-pipeline.cjs');
  const directory = speechInference.locations('contact-control-fixture').host + '/dispatch/perf-00000000-0000-4000-8000-000000000000';
  for (const leaf of ['speech-result.json', 'poses-result.json']) await t.test(leaf, sub => {
    const control = f.save(directory + '/' + leaf, { stage: 'fixture' });
    const name = 'fixture/' + leaf + '/contact-qa-result.json';
    const context = f.save('fixture/' + leaf + '/context.json', { fixture: true });
    const evidence = f.save('fixture/report.json', { fixture: true });
    const envelope = { status: 'fixture' };
    const result = f.save('fixture/' + leaf + '/result.json', JSON.stringify(envelope, null, 2) + '\n');
    const inventory = contactQa.issueInventory(f.root);
    for (const ref of [control, context, evidence]) inventory.observe(ref);
    contactQa.retainIssued(f.root, name, { context, evidence }, {
      scope: new Map([[control.path, control]]), contactIssuance: inventory, protectContactMetadata() {},
      contactResult: { path: result.path, physical: fs.statSync(f.file(result.path), { bigint: true }) }
    }, envelope, true);
    const bootstrap = contactQa.readBootstrap(f.root, name);
    const check = ref => {
      const file = typeof ref === 'string' ? ref : ref.path;
      if (bootstrap.has(file)) return contactQa.protectIssuedFile(f.root, { path: file }, bootstrap.get(file));
    };
    let admittedRead = false;
    const scan = () => withContactReadGuard(f.root, ref => {
      const file = typeof ref === 'string' ? ref : ref.path;
      if (file === control.path) admittedRead = true;
      return check(ref);
    }, () => protectProducerMetadata(f.root, name, undefined, { readOnly: true }));
    scan();
    assert.equal(admittedRead, true);
    fs.renameSync(f.file(control.path), f.file(control.path + '.held'));
    f.save(control.path, { stage: 'fixture' });
    const changed = fs.statSync(f.file(control.path), { bigint: true });
    let reads = 0;
    monitorDescriptorReads(sub, fd => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.ino === changed.ino && stat.dev === changed.dev) reads++;
    });
    assert.throws(() => contactQa.readBootstrap(f.root, name), /originally issued contact file physical identity changed/);
    assert.throws(scan, /originally issued contact file physical identity changed/);
    assert.equal(reads, 0);
  });
});

test('contact timing stops at an interrupted sidecar publication before loading dispatch metadata', async t => {
  const f = fixture(t);
  const dispatch = scope.host + '/dispatch/perf-00000000-0000-4000-8000-000000000000';
  const name = dispatch + '/contact-qa-result.json';
  const context = f.save(dispatch + '/context.json', { fixture: true });
  const evidence = f.save('fixture/contact-report.json', { fixture: true });
  const envelope = { stage: 'fixture' };
  const result = f.save(dispatch + '/result.json', JSON.stringify(envelope, null, 2) + '\n');
  const inventory = contactQa.issueInventory(f.root);
  for (const ref of [context, evidence]) inventory.observe(ref);
  const link = fs.linkSync;
  const interrupt = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === f.file(name + '.issuance.json')) throw Error('Simulated sidecar interruption.');
    return link(from, to);
  });
  try {
    assert.throws(() => contactQa.retainIssued(f.root, name, { context, evidence }, {
      scope: new Map(), contactIssuance: inventory, protectContactMetadata() {},
      contactResult: { path: result.path, physical: fs.statSync(f.file(result.path), { bigint: true }) }
    }, envelope, true), /Simulated sidecar interruption/);
  } finally { interrupt.mock.restore(); }
  assert.equal(fs.existsSync(f.file(name)), true);
  assert.equal(fs.existsSync(f.file(name + '.issuance.json')), false);
  const state = f.save(scope.host + '/state.json', { brief: f.brief });
  const watched = [f.brief.path, name, state.path].map(file => fs.statSync(f.file(file), { bigint: true }));
  const reads = [];
  monitorDescriptorReads(t, fd => {
    const current = fs.fstatSync(fd, { bigint: true });
    if (watched.some(file => file.dev === current.dev && file.ino === current.ino)) reads.push(fd);
  });
  await assert.rejects(run(['contact-timing', '--root', f.root, '--manifest', scope.manifest,
    '--measurement', name, '--annotations', evidence.path], f.native), /issued contact measurement is missing its original publication/);
  assert.deepEqual(reads, []);
  assert.deepEqual(f.calls, []);
});

test('contact timing checks the sealed dialogue projection before opening its brief', async t => {
  const f = fixture(t), pipeline = require('../commands/lib/performance-pipeline.cjs');
  const output = approvedRecordingFixture(f);
  await f.init();
  assert.equal(Object.hasOwn(read(f.root, scope.host + '/state.json'), 'audioOutput'), false);
  assert.deepEqual(nativeOwnership.readSettledInitialization(f.root, scope).value.audioOutput, output);
  const name = scope.host + '/dispatch/perf-00000000-0000-4000-8000-000000000000/contact-qa-result.json';
  f.save(name, { stage: 'fixture' });
  const original = pipeline.protectProducerMetadata;
  let bound = false;
  t.mock.method(pipeline, 'protectProducerMetadata', (root, ref, dialogue, options) => {
    if (ref?.path === f.brief.path) {
      assert.deepEqual(dialogue, output);
      bound = true;
    }
    return original(root, ref, dialogue, options);
  });
  const target = fs.statSync(f.file(f.brief.path), { bigint: true });
  let reads = 0;
  monitorDescriptorReads(t, fd => {
    const file = fs.fstatSync(fd, { bigint: true });
    if (file.dev === target.dev && file.ino === target.ino) { assert.ok(bound); reads++; }
  });
  await assert.rejects(run(['contact-timing', '--root', f.root, '--manifest', scope.manifest,
    '--measurement', name, '--annotations', f.evidence.path], f.native), /another protected dispatch/);
  assert.ok(reads > 0);
});

test('historical timing admits an unissued diagnostic without trusting a raw state audio projection', async t => {
  const f = fixture(t);
  f.save(scope.host + '/init-result.json', { manifest: { path: scope.manifest, sha256: 'a'.repeat(64) } });
  f.save(scope.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task, asset, version,
    pinned: f.info.pinned, brief: f.brief, audioOutput: f.brief });
  const measurement = f.save(scope.host + '/dispatch/perf-00000000-0000-4000-8000-000000000000/contact-qa-result.json',
    { stage: 'legacy-diagnostic' });
  // The deliberately incomplete historical measurement reaches its normal dispatch binding check.
  await assert.rejects(run(['contact-timing', '--root', f.root, '--manifest', scope.manifest,
    '--measurement', measurement.path, '--annotations', f.evidence.path], f.native), /another protected dispatch/);
});

test('normal directory publication rehashes the selected policy descriptor before native launch', async t => {
  const f = fixture(t), pipeline = require('../commands/lib/performance-pipeline.cjs');
  const policy = pipeline.collectPolicy(f.root, task, {}, null, collect(f.root, new Map()));
  const file = f.file('STYLE.md'), initial = fs.lstatSync(file, { bigint: true });
  const stop = new Error('Fixture reached the native launch boundary.');
  const original = runtimeFiles.hash;
  let rehashes = 0;
  const adapter = createAdapter({ metadata: { verified: () => f.info },
    async execute(_workflow, _operation, _options, _prepared, _info, _emit, hooks) {
      t.mock.method(runtimeFiles, 'hash', (name, options) => {
        if (name === file) {
          assert.equal(options.expectedFile, initial);
          rehashes++;
        }
        return original(name, options);
      });
      hooks.beforeLaunch({});
      throw stop;
    } });
  const move = { action: 'publish', source: 'assets/models/.fixture-stage', destination: 'assets/models/fixture' };
  const checkContactIssuance = ref => (typeof ref === 'string' ? ref : ref?.path) === 'STYLE.md' ? initial : undefined;
  await assert.rejects(adapter.moveDirectory(f.root, scope, move, policy, f.evidence,
    { ownership: f.brief, checkContactIssuance }), error => error === stop);
  assert.ok(rehashes > 0);
});

test('a retired provider writer leaves an exact recoverable publication link', async t => {
  const f = fixture(t);
  const producer = speechInference.locations('interrupted-control');
  const request = 'perf-02000000-0000-4000-8000-000000000001';
  const dispatch = producer.host + '/dispatch/' + request;
  const pipelineModule = require.resolve('../commands/lib/performance-pipeline.cjs');
  const childCode = (name, operation, checkpoint) => `
    const fs = require('node:fs');
    const path = require('node:path');
    const [library, root, name, operation, checkpoint] = ${JSON.stringify([pipelineModule, f.root, name, operation, checkpoint])};
    const pipeline = require(library);
    const destination = path.resolve(root, name);
    const link = fs.linkSync;
    fs.linkSync = (pending, committed) => {
      link(pending, committed);
      if (committed !== destination) return;
      if (checkpoint) {
        fs.writeFileSync(checkpoint, String(process.pid), { flag: 'wx' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
      }
      process.exit(86);
    };
    pipeline.writeProducerControl(root, name, { operation, stage: 'completed fixture control' }, () => () => {});
  `;
  const speechResult = dispatch + '/speech-result.json';
  const speechWitness = speechResult + '.publication-witness.json';
  const unrelated = f.save(dispatch + '/unrelated.pending', 'an unrelated synthetic staging file');
  const snapshot = file => {
    const entry = fs.statSync(file, { bigint: true });
    return { device: entry.dev, inode: entry.ino, birthtime: entry.birthtimeNs, links: entry.nlink, bytes: fs.readFileSync(file) };
  };
  function refuse(name, pending, diagnostic) {
    const committed = f.file(name);
    const protectedFiles = [committed, pending, f.file(unrelated.path)];
    const before = protectedFiles.map(snapshot);
    const stop = monitorPathReads(t, file => {
      assert.ok(!protectedFiles.includes(file), 'refused publication reconciliation must leave the retained files unopened');
    });
    try { assert.throws(() => settleProducerControl(f.root, name), diagnostic); }
    finally { stop(); }
    assert.deepEqual(protectedFiles.map(snapshot), before);
  }
  const checkpoint = f.file('provider-control-checkpoint');
  const script = f.save('paused-provider-writer.cjs', childCode(speechResult, 'speech', checkpoint));
  const live = startTestHost(f.root, f.file(script.path));
  t.after(async () => {
    if (live.child.exitCode === null && live.child.signalCode === null) live.child.kill('SIGKILL');
    await live.closed;
  });
  await waitUntil(() => {
    if (live.child.exitCode !== null || live.child.signalCode !== null) assert.fail(live.errors);
    return fs.existsSync(checkpoint);
  }, 'the live producer publication link');
  const liveWitness = read(f.root, speechWitness);
  const livePending = f.file(liveWitness.publication.pending);
  assert.equal(Number(fs.readFileSync(checkpoint, 'utf8')), live.child.pid);
  assert.equal(liveWitness.pid, live.child.pid);
  const liveOriginal = snapshot(f.file(speechResult));
  assert.equal(liveOriginal.links, 2n);
  assert.deepEqual(snapshot(livePending), liveOriginal);
  refuse(speechResult, livePending, /original producer publication writer is still active/);
  assert.ok(live.child.kill('SIGKILL'));
  await live.closed;
  settleProducerControl(f.root, speechResult);
  assert.deepEqual(snapshot(f.file(speechResult)), { ...liveOriginal, links: 1n });
  assert.equal(fs.existsSync(livePending), false);
  assert.deepEqual(read(f.root, speechResult), { operation: 'speech', stage: 'completed fixture control' });

  for (const [operation, name] of [
    ['poses', dispatch + '/poses-result.json'],
    ['capture', dispatch + '/gnm-provenance.json'], ['speech', producer.host + '/verified-speech/' + 'b'.repeat(32) + '.json']
  ]) {
    const execution = spawnSync(process.execPath, ['-e', childCode(name, operation)], { encoding: 'utf8', windowsHide: true });
    assert.ifError(execution.error);
    assert.equal(execution.status, 86, execution.stderr);
    const witnessName = name + '.publication-witness.json';
    const witness = read(f.root, witnessName);
    const pending = f.file(witness.publication.pending);
    const original = snapshot(f.file(name));
    assert.equal(original.links, 2n);
    assert.deepEqual(snapshot(pending), original);
    if (operation === 'poses') {
      const target = f.file(witnessName), held = target + '.retained';
      const other = snapshot(f.file(speechWitness));
      fs.renameSync(target, held);
      fs.copyFileSync(f.file(speechWitness), target, fs.constants.COPYFILE_EXCL);
      try {
        refuse(name, pending, /producer publication must be reconciled by the original host after its writer retires/i);
        assert.deepEqual(snapshot(f.file(speechWitness)), other);
        assert.deepEqual(snapshot(f.file(speechResult)), { ...liveOriginal, links: 1n });
        assert.deepEqual(fs.readFileSync(target), other.bytes);
      } finally {
        fs.unlinkSync(target);
        fs.renameSync(held, target);
      }
    }
    settleProducerControl(f.root, name);
    assert.deepEqual(snapshot(f.file(name)), { ...original, links: 1n });
    assert.equal(fs.existsSync(pending), false);
    assert.deepEqual(read(f.root, name), { operation, stage: 'completed fixture control' });
  }
  assert.deepEqual(identity(f.root, unrelated.path), unrelated);
});

const task = 'forge-line', asset = 'smith', version = 'take-01', purpose = 'Animate the forge reaction';
const scope = locations(task, asset, version);
const revision = '1'.repeat(40), resourceCatalogSha256 = '2'.repeat(64);
const fixtureBuild = { cliSha256: '5'.repeat(64), resourceCatalogSha256 };
const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(fixtureBuild)).digest('hex');
const calibrationSchema = 'bubo-performance-calibration-plan/v1';
const clock = { rate: 24000, length: '96000' };
const operationFolder = scope.host + '/native-operations';

async function waitUntil(check, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(30);
  }
  assert.fail('Timed out waiting for ' + description);
}

function startTestHost(root, script) {
  const child = spawn(process.execPath, [script], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const details = { child, errors: '' };
  child.stderr.on('data', chunk => { details.errors += chunk; });
  details.exited = new Promise(resolve => child.once('exit', resolve));
  details.closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return details;
}

function fixtureCorrespondence(f, source, bodyClip) {
  const inputs = { model:f.briefValue.model, source, rig:f.recipeValue.rig, bodyClip };
  const reviewer = 'fixture-correspondence-reviewer';
  return f.save('models/correspondence-' + source.sha256 + '.json', {
    ...inputs, schemaVersion:'hephaera-performance-authoring-correspondence/v1', reviewer,
    modelReview:{schemaVersion:'hephaera-model-review/v1', subject:authoringSubject(inputs), verdict:'pass',
      findings:[], summary:'Synthetic correspondence fixture.',
      reviewer:{id:reviewer, model:'fixture', effort:'high', mode:'higher-effort'},
      workers:[{id:'fixture-author', model:'fixture', effort:'medium'}]}
  });
}

function fixtureWav() {
  const wav = Buffer.alloc(44 + Number(clock.length) * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(clock.rate, 24); wav.writeUInt32LE(clock.rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

function fixtureBake(root, request, stage, save, bind) {
  const fs = require('node:fs'), path = require('node:path');
  const output = path.posix.dirname(request.manifest.path);
  const bakePath = output + '/bake-receipt.json';
  const curvesPath = output + '/composition/curves.json', compositionPath = output + '/composition/receipt.json';
  if (request.bakeReceipt) {
    const ref = bind(bakePath);
    if (JSON.stringify(ref) !== JSON.stringify(request.bakeReceipt)) throw new Error('Invalid protected bake receipt.');
    const baked = JSON.parse(fs.readFileSync(path.join(root, bakePath)));
    const composition = JSON.parse(fs.readFileSync(path.join(root, compositionPath)));
    if (JSON.stringify(composition.manifest) !== JSON.stringify(request.manifest)
        || JSON.stringify(composition.curves) !== JSON.stringify(baked.curves)) throw new Error('Invalid bake composition evidence.');
    return { blend: baked.blend, package: baked.package, verification: baked.verification, bakeReceipt: ref };
  }
  if (fs.existsSync(path.join(root, bakePath))) throw new Error('Existing native bake requires a protected receipt.');
  const attempt = stage + '/bake-' + 'a'.repeat(32), portable = attempt + '/portable';
  const glb = save(portable + '/performance.glb', 'synthetic baked performance GLB');
  const bindings = save(portable + '/bindings.json', { channels: ['lid-left'] });
  const portableRef = ref => ({ path: path.posix.basename(ref.path), sha256: ref.sha256, bytes: fs.statSync(path.join(root, ref.path)).size });
  const blend = save(stage + '/editable.blend', 'synthetic fixture only');
  const pkg = save(portable + '/package.json', { schemaVersion: 'hephaera-performance-package/v1',
    rigFingerprint: '3'.repeat(64), clip: 'PerformanceFace', clock: { rate: 24000, length: '96000' },
    channels: [], glb: portableRef(glb), bindings: portableRef(bindings), audio: request.audio });
  const verification = save(stage + '/verification.json', { valid: true });
  const curves = fs.existsSync(path.join(root, curvesPath)) ? bind(curvesPath)
    : save(curvesPath, { schemaVersion: 'bubo-face-curves/v1' });
  if (!fs.existsSync(path.join(root, compositionPath)))
    save(compositionPath, { schemaVersion: 'bubo-performance-composition/v1', manifest: request.manifest, curves,
      rigFingerprint: '3'.repeat(64), channels: 1 });
  const bakeReceipt = save(bakePath, {
    schemaVersion: 'bubo-performance-bake-receipt/v1', manifest: request.manifest, attempt, blend, package: pkg, verification,
    rigReceipt: bind(output + '/rig-receipt.json'), rigReview: request.rigReview,
    curves,
    authoredGlb: save(stage + '/authored.glb', 'synthetic authored input'),
    authoredBindings: save(stage + '/authored-bindings.json', { fixture: true })
  });
  return { blend, package: pkg, verification, bakeReceipt };
}

function fixture(t, response = {}, capability = true, beforeNativeLaunch = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hephaera-performance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const save = (name, data) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof data === 'object' && !Buffer.isBuffer(data) ? JSON.stringify(data) : data);
    return identity(root, name);
  };
  for (const name of ['STYLE.md', 'ARCHITECTURE.md']) {
    save(name, fs.readFileSync(path.join(__dirname, '..', name), 'utf8'));
  }
  generate(root, 'THREEJS', { inline: true });
  save(scope.taskRoot + '/TASK.md', '# Synthetic performance task');
  const model = save('models/smith.glb', 'synthetic receiving fixture');
  const evidence = save('models/source-rights.txt', 'Original synthetic fixture for automated tests.');
  const rights = save('models/rights.json', { schemaVersion: 'hephaera-performance-model-use/v1', task, asset, purpose,
    model, allowed: true, evidence });
  const reviewer = { id: 'fixture-upstream-reviewer', model: 'test', mode: 'adversarial', effort: 'medium' };
  const acceptance = save('models/acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1', kind: 'source-model',
    source: model, decision: 'approved', human: false, reviewer: reviewer.id, reason: 'Original fixture only.', modelReview: {
      schemaVersion: 'hephaera-model-review/v1', subject: 'source-model/' + model.sha256,
      workers: [{ id: 'fixture-upstream-worker', model: 'test', effort: 'medium' }], reviewer, verdict: 'pass', summary: 'Fixture approval.', findings: []
    } });
  const rig = save('inputs/rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: '3'.repeat(64),
    channels: [{ id: 'lid-left', region: 'upper-face', target: { kind: 'shapeKeyWeight', object: 'Face', name: 'Wink_L' },
      neutral: 0, minimum: 0, maximum: 1 }] });
  const trackValue = { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock,
    channels: [{ id: 'lid-left', neutral: 0, keys: [{ tick: '24000', value: 1 }, { tick: '48000', value: 0 }] }] };
  const track = save('inputs/directed.json', trackValue);
  const recipeValue = { schemaVersion: 'bubo-performance-recipe/v1', mode: 'directed', rig, clock,
    frameRate: { numerator: 60, denominator: 1 }, sources: [{ track }] };
  const recipe = save('inputs/recipe.json', recipeValue);
  const briefValue = { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', recipe, model, rights, purpose, acceptance: { model: acceptance },
    budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } };
  const brief = save('inputs/brief.json', briefValue);
  const pinned = { revision, resourceCatalogSha256, apiVersion: 2 };
  const info = { pinned, capability: { apiVersions: [2], build: fixtureBuild, ...(capability ? { performance: {
    schemaVersions: { request: 'bubo-performance-request/v1', calibration: calibrationSchema,
      contactTimingAnnotations: contactTiming.ANNOTATIONS, contactTiming: contactTiming.REPORT },
    platformLimits: { contactTimingPublication: true },
    contactProbeKinds: ['lip-contact', 'tooth-clearance', 'deformation', contactQa.LIP_TOOTH],
    operations: ['doctor', 'setup', 'init', 'inspect', 'compose', 'prepare-rig', 'calibrate', 'bake', 'export', 'validate', 'verify-package', 'contact-qa', contactTiming.OPERATION, 'stream', 'move-directory'],
    directoryMove: { operation: 'move-directory', mode: 'atomic-no-replace', scope: 'performance-publication', platformSupported: true },
    backends: [], bufferedPlayback: { transport: 'local-named-pipe', endpointPrefix: 'bubo-face-' }
  } } : {}) } };
  const calls = [];
  const native = createAdapter({ metadata: { verified: () => info, dependency: () => info }, lease: (_root, work) => work(),
    execute: async (workflow, operation, options, prepared, _info, emit, hooks) => {
      assert.equal(emit, false);
      const request = read(root, options.get('request'));
      const context = save(prepared.stateRoot + (['bake', 'contact-qa', 'contact-timing'].includes(operation)
        ? '/bubo-host/' + crypto.randomUUID() + '/host-context.json' : '/context.json'), prepared.context);
      beforeNativeLaunch(operation, { prepared, context });
      hooks.beforeLaunch({ hostContextSha256: context.sha256, contextFile: context.path });
      calls.push({ workflow, operation, request, context: prepared.context });
      let data;
      if (operation === 'stream') {
        const opened = read(root, request.stream.open), terminal = 'closed';
        const progress = { presented: opened.playableEnd, handedToPlayback: opened.playableEnd, queued: opened.playableEnd };
        const result = { terminal, ticket: opened.ticket, progress };
        const directory = prepared.context.roots.state + '/buffered-live/' + '8'.repeat(32);
        const started = save(directory + '/started.json', { schemaVersion: 'bubo-buffered-live-attempt/v1',
          request: prepared.requestRef, open: request.stream.open, ticket: opened.ticket, hostContextSha256: context.sha256,
          runtimeBuildSha256 });
        data = { stage: 'buffered-session-ended', profile: 'prepared-mono-pcm', ...result,
          evidence: save(directory + '/outcome.json', { schemaVersion: 'bubo-buffered-live-outcome/v1', started, terminal, outcome: result }) };
      } else if (operation === 'move-directory') {
        const move = request.directoryMove, source = file(move.source), destination = file(move.destination);
        const stat = fs.lstatSync(source, { bigint: true });
        assert.deepEqual(move.identity, { device: String(stat.dev), inode: String(stat.ino), birthtimeUnixNanoseconds: String(stat.birthtimeNs) });
        if (fs.existsSync(destination)) data = { ...move, status: 'destination-exists' };
        else { fs.renameSync(source, destination); data = { ...move, status: 'moved' }; }
      } else if (operation === 'init') {
        data = { stage: 'initialized', manifest: save(request.output + '/manifest.json', {
          schemaVersion: 'bubo-performance-manifest/v1', recipe: request.recipe, parentManifest: request.parentManifest, runtimeBuildSha256
        }) };
      } else {
        data = { manifest: request.manifest, stage: 'initialized', ...(operation === 'validate' && { valid:true }) };
        const output = path.posix.dirname(request.manifest.path);
        if (operation === 'compose') {
          data.stage = 'composed';
          data.curves = save(output + '/composition/curves.json', { schemaVersion: 'bubo-face-curves/v1' });
          data.composition = save(output + '/composition/receipt.json', { schemaVersion: 'bubo-performance-composition/v1',
            manifest: request.manifest, curves: data.curves, rigFingerprint: '3'.repeat(64), channels: 1 });
        }
        if (operation === 'prepare-rig') {
          const attempt = prepared.context.roots.staging + '/rig-' + 'a'.repeat(32);
          data.stage = 'rig-inspected';
          data.inspection = save(attempt + '/inspect/inspection.json', { features: ['synthetic-morph'], source: request.source });
          data.rigReceipt = save(output + '/rig-receipt.json', { schemaVersion: 'bubo-performance-rig-receipt/v1', manifest: request.manifest,
            attempt, inspection: data.inspection, source: request.source, authorization: request.authorization, blender: request.blender,
            blenderSha256: prepared.context.tools[0].sha256, resourceCatalogSha256, rigFingerprint: '3'.repeat(64) });
          data.review = { kind: 'rig', subject: 'rig/' + data.inspection.sha256 };
        }
        if (operation === 'calibrate') {
          const spec = read(root, request.calibration), receipt = read(root, spec.rigReceipt);
          const map = read(root, rig), clip = 'PerformanceFace';
          const poses = [{ id: 'neutral', kind: 'neutral', controls: [] },
            ...spec.peaks.map(peak => ({ id: 'peak/' + peak.channel, kind: 'isolated-peak', controls: [peak] }))].map((pose, index) => ({
              ...pose, startTick: String(index * 1200), holdStartTick: String(index * 1200 + 400),
              holdEndTick: String(index * 1200 + 800), endTick: String(index * 1200 + 1200) }));
          const diagnosticClock = { rate: 24000, length: poses.at(-1).endTick };
          const attempt = 'calibrate-' + request.requestId.slice(-36).replaceAll('-', '');
          const directory = prepared.context.roots.staging + '/' + attempt;
          const curves = save(directory + '/calibration-curves.json', { schemaVersion: 'bubo-performance-curves/v1', clock: diagnosticClock,
            rigFingerprint: map.rigFingerprint, channels: spec.peaks.map(peak => ({ id: peak.channel })) });
          const blend = save(directory + '/bake/performance.blend', 'synthetic Blender copy');
          const diagnosticGlb = save(directory + '/bake/performance.glb', 'synthetic diagnostic GLB bytes');
          const bindings = save(directory + '/bake/bindings.json', { schemaVersion: 'bubo-performance-blender-bindings/v1', clip,
            clock: diagnosticClock, rigFingerprint: map.rigFingerprint });
          const verification = save(directory + '/verify/verification.json', { schemaVersion: 'bubo-performance-blender-verification/v1',
            blenderVersion: '4.5.18', freshImport: true, glb: diagnosticGlb, bindings, curves,
            metrics: { reimport: { sampledTargets: spec.peaks.length, maxWeightError: 0, maxRotationTravelErrorDegrees: 0 } } });
          const controlCoverage = map.channels.map(channel => ({ ...channel, status: 'neutral-and-peak-verified' }));
          const result = { manifest: request.manifest, mode: 'directed', stage: 'rig-calibration-verified', calibration: request.calibration,
            rigReceipt: spec.rigReceipt, inspection: spec.inspection, rigFingerprint: map.rigFingerprint, clip, clock: diagnosticClock,
            controlCoverage, poses, curves, blend, diagnosticGlb, bindings, verification };
          data = { ...result, evidence: save(output + '/calibration/' + attempt + '/receipt.json', {
            schemaVersion: 'bubo-performance-calibration-receipt/v1', source: receipt.source, runtimeBuildSha256, result }) };
        }
        if (['bake', 'export', 'verify-package'].includes(operation) || operation === 'validate' && request.bakeReceipt) {
          Object.assign(data, { valid: true, stage: 'baked' },
            fixtureBake(root, request, prepared.context.roots.staging, save, name => identity(root, name)));
        }
        if (operation === 'contact-qa') {
          const bake = read(root, request.bakeReceipt), spec = read(root, request.contactProbes);
          const bindings = identity(root, path.posix.dirname(bake.package.path) + '/bindings.json');
          const value = .001;
          const observations = spec.windows.flatMap(window => {
            const ticks = [];
            for (let tick = Number(window.startTick); tick < Number(window.endTick); tick += Number(window.stepTicks)) ticks.push(String(tick));
            ticks.push(window.endTick);
            return ticks.flatMap(tick => window.probes.map(id => {
              const probe = spec.probes.find(item => item.id === id), { kind } = probe;
              const maximum = kind === 'tooth-clearance' ? null : probe.maximumGap ?? probe.maximumDistance;
              const minimum = probe.minimumClearance ?? probe.minimumDistance ?? 0;
              return { window: window.id, probe: id, tick, kind, minimum, maximum, value,
                error: Math.max(0, minimum - value, maximum === null ? 0 : value - maximum),
                passed: minimum <= value && (maximum === null || value <= maximum) };
            }));
          });
          const failureCount = observations.filter(item => !item.passed).length, passed = failureCount === 0;
          const attempt = request.requestId.slice(-36).replaceAll('-', '');
          const evidence = save(output + '/contact-qa/' + attempt + '/contact-qa/contact-qa.json', {
            schemaVersion: 'bubo-performance-contact-qa/v1', blenderVersion: '4.5.18', freshImport: true,
            clip: spec.clip, clock: spec.clock, units: spec.units, bodyLayer: 'independent-face', glb: spec.glb, bindings,
            curves: bake.curves, probes: request.contactProbes, metrics: { passed, failureCount, observations }
          });
          data = { ...data, stage: 'contact-measured', mode: 'directed', bakeReceipt: request.bakeReceipt,
            package: bake.package, glb: spec.glb, probes: request.contactProbes, evidence, passed, failureCount };
        }
        if (operation === contactTiming.OPERATION) {
          const timing = request.contactTiming, annotations = read(root, timing.annotations), report = read(root, timing.report);
          const exact = { manifest: request.manifest, bakeReceipt: request.bakeReceipt, package: annotations.package,
            glb: report.glb, contactReport: timing.report, probes: timing.probes, annotations: timing.annotations };
          const events = annotations.events.map(event => ({ ...event, outcome: 'missed', crossings: 0 }));
          const stats = { passed: false, matchedEvents: 0, missedEvents: events.length, ambiguousEvents: 0 };
          const evidence = save(output + '/contact-timing/' + request.requestId.slice(-36).replaceAll('-', '') + '/completed.json', {
            schemaVersion: contactTiming.REPORT, ...exact, clip: annotations.clip, clock: annotations.clock,
            limits: { medianMinimumEvents: 5, p95MinimumEvents: 20, medianLimitMs: 40, p95LimitMs: 80 },
            metrics: { annotatedEvents: events.length, earlyEvents: 0, lateEvents: 0, withinEvents: 0, uncertainEvents: 0, ...stats, events }
          });
          data = { stage: 'contact-timing-scored', mode: 'directed', ...exact, evidence, ...stats };
        }
      }
      const envelope = { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation, status: 'succeeded',
        requestId: request.requestId, requestSha256: prepared.requestRef.sha256, hostContextSha256: context.sha256, data };
      const received = typeof response === 'function' ? response(envelope, save) : { ...envelope, ...response };
      if (operation === 'contact-qa' || operation === 'contact-timing') {
        const stored = save(path.posix.dirname(context.path) + '/result.json', JSON.stringify(received, null, 2) + '\n');
        hooks.resultWritten({ resultFile: stored.path, resultPhysical: fs.lstatSync(file(stored.path), { bigint: true }) });
      }
      if (operation === 'bake' && received.status === 'succeeded') hooks.closed?.({
        pid: process.pid, status: 0, signal: null, spawned: true, launchState: 'started', bakeEnvelope: received
      });
      return received;
    }
  });
  const init = (changes = {}) => native.run('init', { root, task, asset, version, actor: 'smith', brief: brief.path, ...changes });
  const later = (operation, manifest = scope.manifest) => native.run(operation, { root, manifest });
  return { root, file, save, evidence, scope, clock, trackValue, recipeValue, briefValue, brief, native, calls, init, later, info };
}

async function approveCandidateFixtures(f, cli) {
  for (const kind of ['inputs', 'performance']) {
    const review = await cli('review', '--kind', kind);
    const reviewer = 'fixture-' + kind + '-reviewer';
    const evidence = f.save(scope.taskRoot + '/' + kind + '-' + review.fingerprint + '.json',
      { kind, human:false, reviewer, fingerprint:review.fingerprint, decision:'approved',
        reason:'Synthetic stage review.', modelReview:modelReceipt(review.subject, reviewer, true) });
    await cli('record', '--kind', kind, '--reviewer', reviewer, '--evidence', evidence.path);
  }
}

test('public wrapper admits separate operation arguments and keeps native context protected', async () => {
  assert.match(await run(['--help']), /model-to-performance/);
  assert.throws(() => parse(['status', '--root', 'x', '--root', 'y']), /duplicate/);
  assert.throws(() => parse(['compose', '--root', 'x', '--host-context', 'y']), /protected/);
  assert.throws(() => parse(['compose', '--root', 'x', '--execute']), /protected/);
  assert.throws(() => parse(['setup', '--root', 'x', '--execute']), /protected/);
  assert.throws(() => parse(['doctor', '--root', 'x', '--brief', 'a', '--manifest', 'b']), /Select a brief or manifest/);
  assert.throws(() => parse(['stream', '--root', 'x', '--task', 'forge-line', '--selection', 'selection.json', '--endpoint', 'external']),
    /protected/);
  assert.throws(() => parse(['contact-qa', '--root', 'x', '--manifest', 'a']), /--probes/);
  assert.throws(() => parse(['contact-qa', '--root', 'x', '--manifest', 'a', '--probes', 'b', '--bake-receipt', 'c']), /protected/);
  assert.throws(() => parse(['contact-timing', '--root', 'x', '--manifest', 'a', '--measurement', 'b']), /--annotations/);
  for (const protectedFlag of ['--report', '--probes', '--bake-receipt', '--host-context'])
    assert.throws(() => parse(['contact-timing', '--root', 'x', '--manifest', 'a', '--measurement', 'b', '--annotations', 'c', protectedFlag, 'd']), /protected/);
  assert.throws(() => parse(['calibrate', '--root', 'x', '--manifest', 'a']), /--calibration/);
  assert.throws(() => parse(['calibrate', '--root', 'x', '--manifest', 'a', '--calibration', 'b', '--rig-review', 'c']), /protected/);
});

test('buffered live admission binds a prepared local take, exact audio and private closure', async t => {
  let substituteBuild = false;
  const f = fixture(t, envelope => {
    if (!substituteBuild) return envelope;
    const outcome = read(f.root, envelope.data.evidence), start = read(f.root, outcome.started);
    outcome.started = f.save(outcome.started.path, { ...start, runtimeBuildSha256: fixtureBuild.cliSha256 });
    const evidence = f.save(envelope.data.evidence.path, outcome);
    return { ...envelope, data: { ...envelope.data, evidence } };
  });
  const session = '7d68baa9-1263-4030-ba58-121703508ddb';
  const operationPurpose = 'model-to-performance-buffered-live';
  const wav = f.save('inputs/buffered.wav', fixtureWav());
  const face = f.save('inputs/buffered-face.json', { schemaVersion: 'bubo-buffered-face-take/v1', fixture: true });
  const ticket = { session, generation: 4 }, playableStart = '0', playableEnd = clock.length;
  const grant = { schemaVersion: 'bubo-buffered-live-admission/v1', task, purpose: operationPurpose,
    authorized: true, expiresAt: '2099-01-01T00:00:00Z', wav, face, playableStart, playableEnd };
  const audio = { kind: 'recording', output: wav, language: 'en', playable: clock,
    authorization: f.save('inputs/buffered-wav-rights.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1', task,
      purpose: operationPurpose, allowed: true, take: { output: wav, language: 'en', playable: clock }, evidence: f.evidence }) };
  const select = ({ authorization = grant, optIn = true } = {}) => f.save('inputs/buffered-selection.json', {
    schemaVersion: 'hephaera-performance-buffered-selection/v1', audio, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 },
    open: f.save('inputs/buffered-open.json', { schemaVersion: 'bubo-buffered-live-open/v1', optIn, ticket, wav, face, playableStart,
      playableEnd, admission: f.save('inputs/buffered-admission.json', authorization), limits: { audioChannels: 1 } })
  }).path;
  const stream = selection => f.native.run('stream', { root: f.root, task, selection });
  await assert.rejects(stream(select({ optIn: false })), /opted-in buffered take/);
  await assert.rejects(stream(select({ authorization: { ...grant, expiresAt: '2000-01-01T00:00:00Z' } })), /current grant/);
  assert.equal(f.calls.length, 0);
  const selection = select();
  const result = await stream(selection);
  assert.equal(result.progress.presented, clock.length);
  const [{ request, context }] = f.calls;
  assert.equal(request.stream.endpoint, 'bubo-face-' + session.replaceAll('-', ''));
  assert.equal(request.manifest, undefined);
  assert.equal(context.references.find(ref => ref.path === wav.path).sha256, wav.sha256);
  assert.deepEqual(context.permissions, { provisioning: false, promotion: false });
  assert.equal(context.roots.mediaState, undefined);
  const outcome = read(f.root, result.evidence);
  assert.equal(read(f.root, outcome.started).runtimeBuildSha256, runtimeBuildSha256);
  substituteBuild = true;
  await assert.rejects(stream(selection), /exact request, admitted take, protected context and runtime build/);
  f.save(face.path, 'changed face');
  await assert.rejects(stream(selection), /Performance input changed/);
  assert.equal(f.calls.length, 2);
});

test('buffered playback protects task and engine metadata through both grants and the physical read', async t => {
  const cases = [
    { name: 'expired session grant', deny: 'session', copy: 'TASK.md' },
    { name: 'denied dialogue grant', deny: 'dialogue', copy: 'package.json' },
    { name: 'authorized task copy', copy: 'TASK.md' },
    { name: 'authorized engine discovery copy', copy: 'package.json' },
    { name: 'session grant changes at task open', revoke: 'session', file: 'TASK.md', pass: 1 },
    { name: 'dialogue grant changes during engine decoding', revoke: 'dialogue', file: 'ENGINE.md', pass: 2 },
    { name: 'ordinary policy of the same byte length' }
  ];
  for (const candidate of cases) await t.test(candidate.name, async sub => {
    const f = fixture(sub), taskFile = scope.taskRoot + '/TASK.md';
    const relative = name => name === 'TASK.md' ? taskFile : name;
    const purpose = 'model-to-performance-buffered-live';
    const wav = f.save('inputs/guarded-playback.wav', fixtureWav());
    const faceBytes = Buffer.from(JSON.stringify({ schemaVersion: 'bubo-buffered-face-take/v1', fixture: true }));
    const face = f.save('inputs/guarded-face.json', faceBytes);
    const interval = { wav, face, playableStart: '0', playableEnd: clock.length };
    const session = f.save('inputs/guarded-playback-grant.json', { schemaVersion: 'bubo-buffered-live-admission/v1', task, purpose,
      ...interval, authorized: true, expiresAt: candidate.deny === 'session' ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z' });
    const take = { output: wav, language: 'en', playable: clock };
    const dialogue = f.save('inputs/guarded-dialogue-grant.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose,
      take, allowed: candidate.deny !== 'dialogue', evidence: f.evidence });
    const open = f.save('inputs/guarded-open.json', { schemaVersion: 'bubo-buffered-live-open/v1', optIn: true,
      ticket: { session: crypto.randomUUID(), generation: 1 }, ...interval, admission: session, limits: { audioChannels: 1 } });
    const selection = f.save('inputs/guarded-selection.json', { schemaVersion: 'hephaera-performance-buffered-selection/v1', open,
      audio: { kind: 'recording', ...take, authorization: dialogue }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
    const paths = [taskFile, 'STYLE.md', 'ENGINE.md', 'ARCHITECTURE.md', 'package.json'].map(f.file);
    const target = f.file(relative(candidate.file ?? candidate.copy ?? 'TASK.md'));
    const ordinaryTask = f.save(taskFile, '# Buffered policy fixture'.padEnd(faceBytes.length));
    f.save('package.json', '{"dependencies":{"three":"fixture"}}'.padEnd(faceBytes.length));
    if (candidate.copy) assert.equal(f.save(relative(candidate.copy), faceBytes).sha256, face.sha256);

    const physical = fs.lstatSync(target, { bigint: true });
    let policyOpens = 0, targetOpens = 0, earlierReads = 0, rejectedPhaseReads = 0;
    const directPolicyReads = [], rejectedDirectReads = [];
    monitorDescriptorReads(sub, fd => {
      const file = fs.fstatSync(fd, { bigint: true });
      if (file.dev !== physical.dev || file.ino !== physical.ino) return;
      if (candidate.pass && targetOpens >= candidate.pass) rejectedPhaseReads++;
      else earlierReads++;
    }, file => {
      if (paths.includes(file)) directPolicyReads.push(file);
      if (file === target && candidate.pass && targetOpens >= candidate.pass) rejectedDirectReads.push(file);
    });
    if (!candidate.deny && !candidate.copy && !candidate.revoke) {
      fs.readFileSync(target, 'utf8');
      assert.deepEqual(directPolicyReads.splice(0), [target]);
      const descriptor = fs.openSync(target, 'r');
      try {
        fs.readSync(descriptor, Buffer.alloc(1), 0, 1, 0);
      } finally {
        fs.closeSync(descriptor);
      }
      assert.ok(earlierReads > 0, 'the authorized control exercises the descriptor observer');
      earlierReads = 0;
    }
    const beforeOpen = fs.openSync;
    sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const descriptor = beforeOpen(file, flags, ...args);
      if (paths.includes(file)) policyOpens++;
      if (file === target && ++targetOpens === candidate.pass)
        fs.unlinkSync(f.file((candidate.revoke === 'session' ? session : dialogue).path));
      return descriptor;
    });
    const run = f.native.run('stream', { root: f.root, task, selection: selection.path });
    if (candidate.deny) {
      await assert.rejects(run, /current grant|authorized|dialogue-use|approve|allow/i);
      assert.equal(policyOpens, 0, 'neither grant alone can authorize a task or engine policy open');
      assert.equal(earlierReads, 0);
      assert.deepEqual(directPolicyReads, []);
    } else if (candidate.copy) {
      await assert.rejects(run, /Prepared face data cannot supply buffered playback authorization or supporting metadata/);
      assert.equal(targetOpens, 1, 'the authorized digest check rejects the exact copied bytes before policy decoding');
      assert.ok(earlierReads > 0, 'the path-only copy was identified against the exact admitted face');
    } else if (candidate.revoke) {
      await assert.rejects(run, /authorization|admission evidence changed|current grant/i);
      assert.equal(targetOpens, candidate.pass);
      assert.equal(rejectedPhaseReads, 0, 'grant withdrawal after opening blocks the first body read through that descriptor');
      assert.deepEqual(rejectedDirectReads, []);
      assert.equal(earlierReads > 0, candidate.pass === 2, 'the typed engine pass follows a valid earlier digest check');
    } else {
      assert.equal((await run).terminal, 'closed');
      assert.equal(f.calls[0].context.references.find(ref => ref.path === taskFile).sha256, ordinaryTask.sha256);
      assert.equal(f.calls[0].context.policy.engine.effectiveEngine, 'THREEJS');
      assert.ok(policyOpens > 0 && earlierReads > 0);
    }
    assert.equal(f.calls.length, candidate.deny || candidate.copy || candidate.revoke ? 0 : 1);
  });
});

test('buffered playback rechecks the separate session grant through outcome admission', async t => {
  const executable = process.env.HEPHAERA_TEST_BUFFERED_BUBO;
  const cases = ['before launch', 'during receipt admission', 'during actual pipe receipt admission'];
  for (const timing of cases) await t.test(timing, {
    skip: timing === 'during actual pipe receipt admission' && !executable ? 'Set HEPHAERA_TEST_BUFFERED_BUBO to the verified Bubo apphost.' : false
  }, async sub => {
    const realNow = Date.now, expires = realNow() + 300_000;
    let expired = false, receiptOpened = false;
    sub.mock.method(Date, 'now', () => expired ? expires + 1 : realNow());
    const f = fixture(sub, {}, true, () => { if (timing === 'before launch') expired = true; });
    const playbackPurpose = 'model-to-performance-buffered-live';
    const wav = f.save('inputs/buffered-authority.wav', fixtureWav());
    const face = f.save('inputs/buffered-authority.json', { schemaVersion: 'bubo-buffered-face-take/v1', rigFingerprint: '3'.repeat(64),
      clock: { rate: 24000, length: '12' }, channels: ['jaw-open'], neutral: [0],
      frames: ['0', '2', '4', '6', '8', '10', '12'].map(at => ({ at, values: [at === '4' ? .5 : 0] })) });
    const grant = f.save('inputs/buffered-session-grant.json', { schemaVersion: 'bubo-buffered-live-admission/v1', task,
      purpose: playbackPurpose, expiresAt: new Date(expires).toISOString(), authorized: true, wav, face,
      playableStart: '0', playableEnd: '12' });
    const ticket = { session: crypto.randomUUID(), generation: 1 };
    const open = f.save('inputs/buffered-authority-open.json', { schemaVersion: 'bubo-buffered-live-open/v1', optIn: true,
      ticket, wav, face, admission: grant, playableStart: '0', playableEnd: '12', limits: {
        rate: 24000, audioChannels: 1, capacity: 8, maximumBlock: 4, facialCapacity: 4, minimumFaceInterval: 2,
        lookAhead: 2, hold: 1, release: 2, maximumFrames: 20, lifetime: '00:00:20', underrun: 0
      } });
    const take = { output: wav, language: 'en', playable: clock };
    const dialogue = f.save('inputs/buffered-dialogue-rights.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
      task, purpose: playbackPurpose, allowed: true, take, evidence: f.evidence });
    const selection = f.save('inputs/buffered-authority-selection.json', { schemaVersion: 'hephaera-performance-buffered-selection/v1', open,
      audio: { kind: 'recording', ...take, authorization: dialogue }, budgets: { timeoutSeconds: 30, maxLogBytes: 16384 } });
    if (timing !== 'before launch') {
      const openFile = fs.openSync;
      sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
        const fd = openFile(file, flags, ...args);
        const reading = typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 : flags?.startsWith('r');
        if (reading && typeof file === 'string' && path.basename(file) === 'outcome.json' && file.includes('buffered-live')) {
          receiptOpened = true;
          expired = true;
        }
        return fd;
      });
    }
    if (timing !== 'during actual pipe receipt admission') {
      await assert.rejects(f.native.run('stream', { root: f.root, task, selection: selection.path }), /needs a current grant/);
      assert.equal(f.calls.length, timing === 'before launch' ? 0 : 1);
    } else {
      const result = spawnSync(executable, ['capabilities', '--api-version', '2'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const capability = JSON.parse(result.stdout);
      const adapter = createAdapter({ metadata: { verified: () => ({ pinned: f.info.pinned, capability, executable }) },
        lease: (_root, work) => work() });
      const stream = assert.rejects(adapter.run('stream', { root: f.root, task, selection: selection.path }), /needs a current grant/);
      const endpoint = capability.performance.bufferedPlayback.endpointPrefix + ticket.session.replaceAll('-', '');
      const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + endpoint : path.join(os.tmpdir(), 'CoreFxPipe_' + endpoint);
      const client = await waitUntil(() => new Promise(resolve => {
        const socket = createConnection(pipe);
        socket.once('error', () => { socket.destroy(); resolve(null); });
        socket.once('connect', () => resolve(socket));
      }), 'the protected Bubo named pipe');
      sub.after(() => client.destroy());
      const lines = createInterface({ input: client })[Symbol.asyncIterator]();
      for (const command of [{ operation: 'open', request: open }, { operation: 'cancel', ticket }]) {
        client.write(JSON.stringify({ schemaVersion: 'bubo-buffered-live-command/v1', ...command }) + '\n');
        const reply = await lines.next();
        assert.equal(JSON.parse(reply.value).status, 'accepted', reply.value);
      }
      await stream;
    }
    assert.equal(receiptOpened, timing !== 'before launch');
  });
});

test('host pins exact inputs and results to an immutable directed version', async t => {
  const f = fixture(t);
  assert.equal((await f.later('status')).stage, 'uninitialized');
  assert.equal((await f.native.doctor({ root: f.root, brief: f.brief.path })).subject.mode, 'directed');
  const initialized = await f.init();
  assert.equal(initialized.manifest.path, scope.manifest);
  const nativeRecipe = f.calls[0].request.recipe;
  assert.match(nativeRecipe.path, /\/init-input-[a-f0-9-]+\/recipe\.json$/);
  assert.equal(nativeRecipe.sha256, f.briefValue.recipe.sha256);
  assert.deepEqual(fs.readFileSync(f.file(nativeRecipe.path)), fs.readFileSync(f.file(f.briefValue.recipe.path)));
  assert.equal(f.calls[0].context.policy.engine.effectiveEngine, 'THREEJS');
  assert.deepEqual(f.calls[0].context.permissions, { provisioning: false, promotion: false });
  assert.equal(f.calls[0].context.roots.state, scope.output);
  assert.equal((await f.later('status')).stage, 'initialized');
  assert.equal((await f.later('compose')).stage, 'composed');
  assert.equal((await f.later('status')).stage, 'composed');
  assert.equal(f.calls[1].context.references.find(ref => ref.path === scope.manifest).sha256, initialized.manifest.sha256);
  assert.deepEqual(f.calls[1].context.references.find(ref => ref.path === nativeRecipe.path), { ...nativeRecipe, kind: 'input' });
  assert.equal((await f.later('compose')).stage, 'composed');
  await assert.rejects(f.init(), /already exists/);
  await f.init({ version: 'take-02', 'parent-manifest': scope.manifest });
  assert.deepEqual(f.calls.at(-1).request.parentManifest, initialized.manifest);
  f.save('inputs/directed.json', 'mutated input');
  await assert.rejects(f.later('compose'), /Performance input changed/);
  assert.equal((await f.later('status')).stage, 'stale');
});

test('ordinary init rejects a native manifest that names the public recipe instead of the reservation', async t => {
  const f = fixture(t, (envelope, save) => {
    if (envelope.operation === 'init') {
      const created = read(f.root, envelope.data.manifest);
      envelope.data.manifest = save(scope.manifest, { ...created, recipe: f.briefValue.recipe });
    }
    return envelope;
  });
  await assert.rejects(f.init(), /native performance manifest does not bind the exact admitted recipe/);
  assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
  assert.equal((await f.later('status')).stage, 'initialization-incomplete');
});

test('later admission rejects a rehashed manifest that switched to the public recipe', async t => {
  const f = fixture(t), result = await f.init();
  const manifest = f.save(scope.manifest, { ...read(f.root, result.manifest), recipe: f.briefValue.recipe });
  const resultPath = scope.host + '/init-result.json';
  const original = read(f.root, resultPath);
  f.save(resultPath, { ...original, manifest });
  await assert.rejects(f.later('compose'), /settled performance stage result does not match its retained publication:.*init-result\.json/);
  assert.equal((await f.later('status')).stage, 'stale');
  assert.equal(f.calls.length, 1);

  const { boundRecipe } = require('../commands/lib/performance-init.cjs');
  assert.throws(() => boundRecipe(f.root, scope, f.briefValue.recipe, original.reservation, manifest),
    /native performance manifest does not bind the exact admitted recipe/);
});

test('final publication admission pins the verified manifest and protected initialization result', async t => {
  const f = fixture(t), initialized = await f.init();
  const selected = { ...scope, task, asset, version };
  const state = read(f.root, selected.host + '/state.json');
  const { initialization: result, recheck } = f.native.revalidatePublication(f.root, selected, state, initialized.manifest);
  assert.doesNotThrow(recheck);
  const wrongManifest = { ...initialized.manifest, sha256:'b'.repeat(64) };
  const wrongResult = { ...result, sha256:'c'.repeat(64) };
  assert.notEqual(wrongManifest.sha256, initialized.manifest.sha256);
  assert.notEqual(wrongResult.sha256, result.sha256);
  assert.throws(() => f.native.revalidatePublication(f.root, selected, state, wrongManifest),
    /exact verified performance manifest changed/);
  assert.throws(() => f.native.revalidatePublication(f.root, selected, state, initialized.manifest, wrongResult),
    /input changed.*init-result/);
  const retained = read(f.root, result);
  const manifest = f.save(initialized.manifest.path, { ...read(f.root, initialized.manifest), mode: 'generated' });
  f.save(result.path, { ...retained, manifest });
  assert.throws(() => f.native.revalidatePublication(f.root, selected, state, initialized.manifest, result),
    /settled performance stage result does not match its retained publication:.*init-result\.json/);
});

test('silent native initialization enforces model-use expiry and revocation at both boundaries', async t => {
  const expiry = '2044-01-01T00:00:00Z';
  const patterns = ['launch', 'result'].flatMap(boundary =>
    ['expiry', 'revocation', 'removal'].map(change => [boundary, change]));
  const evidenceFiles = ['authored track', 'native manifest', 'reservation', 'private recipe'];
  patterns.push(...evidenceFiles.map(change => ['result', change]));
  for (const [boundary, change] of patterns) await t.test(boundary + ' ' + change, async phase => {
    const f = fixture(phase);
    const rights = f.save('models/deadline-model-use.json', { ...read(f.root, f.briefValue.rights), expiresAt: expiry });
    f.save(f.brief.path, { ...f.briefValue, rights });
    const link = fs.linkSync, open = fs.openSync, sync = fs.fsyncSync;
    let modified = false, pending;
    function changeAuthority() {
      if (modified) return;
      modified = true;
      if (change === 'expiry') phase.mock.method(Date, 'now', () => Date.parse(expiry) + 1);
      else if (change === 'revocation') f.save(rights.path, { ...read(f.root, rights), allowed: false });
      else if (change === 'removal') fs.unlinkSync(f.file(rights.path));
      else {
        const reservationPath = scope.host + '/init-reservation.json';
        const file = {
          'authored track': f.recipeValue.sources[0].track.path,
          'native manifest': scope.manifest,
          reservation: reservationPath,
          'private recipe': read(f.root, reservationPath).nativeRecipe.path
        }[change];
        fs.appendFileSync(f.file(file), ' ');
      }
    }
    if (boundary === 'launch') phase.mock.method(fs, 'linkSync', (from, to) => {
      link(from, to);
      if (path.basename(to) === 'launch.json') changeAuthority();
    });
    else {
      phase.mock.method(fs, 'openSync', (file, flags, ...args) => {
        const fd = open(file, flags, ...args);
        if (typeof file === 'string' && flags === 'wx+'
            && path.basename(file).startsWith('init-result.json.') && file.endsWith('.pending')) pending = fd;
        return fd;
      });
      phase.mock.method(fs, 'fsyncSync', fd => {
        sync(fd);
        if (fd === pending) changeAuthority();
      });
    }
    const expected = evidenceFiles.includes(change) ? /initialization input changed/
      : change === 'expiry' ? /performance source authorization expired.*deadline-model-use\.json/
        : /Performance source authorization changed.*deadline-model-use\.json/;
    await assert.rejects(f.init(), expected);
    assert.ok(modified);
    assert.equal(f.calls.length, boundary === 'launch' ? 0 : 1);
    assert.equal(fs.existsSync(f.file(scope.manifest)), boundary === 'result');
    assert.ok(!fs.existsSync(f.file(scope.host + '/init-result.json')));
    const { nativeOperation } = await f.later('status');
    assert.equal(nativeOperation.state, 'failed');
  });
});

test('source, action and editable rig reads each retain their current rights through descriptor reads', async t => {
  for (const role of ['model', 'body', 'editable']) {
    for (const boundary of ['unchanged', 'descriptor open', 'launch read', 'result read']) await t.test(role + ' ' + boundary, async sub => {
      let phase = 'intake';
      const f = fixture(sub, envelope => {
        phase = 'result read';
        return envelope;
      }, true, () => { phase = 'launch read'; });
      const deadline = '2098-01-01T00:00:00Z';
      const originalBrief = f.briefValue;
      const file = f.save(role === 'editable' ? 'models/approved.blend' : 'models/approved-' + role + '.glb', Buffer.alloc(150000, 0x2a));
      const upstream = read(f.root, originalBrief.acceptance.model);
      const kind = role === 'body' ? 'source-action' : 'source-model';
      const acceptance = role === 'editable' ? originalBrief.acceptance : {
        ...originalBrief.acceptance, [role]: f.save('models/approval-' + role + '.json', {
          ...upstream, kind, source: file, modelReview: { ...upstream.modelReview, subject: kind + '/' + file.sha256 }
        })
      };
      const model = role === 'model' ? file : originalBrief.model;
      const body = role === 'body' ? file : undefined;
      const grant = f.save('models/scoped-model-use.json', { ...read(f.root, originalBrief.rights), model, body, expiresAt: deadline });
      const authoring = role === 'editable' ? {
        source: file,
        authorization: f.save('models/scoped-rig-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
          task, purpose: 'model-to-performance', scope: 'rig-authoring', source: file, expiresAt: deadline, authorized: true }),
        correspondence: fixtureCorrespondence(f, file),
        blender: { path: f.file('tools/blender'), sha256: '4'.repeat(64) }
      } : undefined;
      const brief = f.save(f.brief.path, { ...originalBrief, model, body, authoring, rights: grant, acceptance });
      const selected = { ...scope, task, version, asset };
      const source = f.file(file.path), permission = f.file((authoring?.authorization ?? grant).path);
      const { openSync, readSync, closeSync, readFileSync } = fs;
      const descriptors = new Set(), after = [], totals = new Map();
      let revoked = false;
      function revoke() {
        fs.appendFileSync(permission, ' ');
        revoked = true;
      }
      sub.mock.method(fs, 'openSync', (name, ...args) => {
        const exact = typeof name === 'string' && path.resolve(name) === source;
        if (exact && revoked) after.push('open');
        const fd = openSync(name, ...args);
        if (exact) {
          descriptors.add(fd);
          if (!revoked && phase === 'intake' && boundary === 'descriptor open') revoke();
        }
        return fd;
      });
      sub.mock.method(fs, 'closeSync', fd => {
        descriptors.delete(fd);
        return closeSync(fd);
      });
      sub.mock.method(fs, 'readFileSync', (value, ...args) => {
        if (revoked && (descriptors.has(value) || typeof value === 'string' && path.resolve(value) === source)) after.push('readFileSync');
        return readFileSync(value, ...args);
      });
      sub.mock.method(fs, 'readSync', (fd, ...args) => {
        const owned = descriptors.has(fd);
        if (owned && revoked) after.push('readSync');
        const count = readSync(fd, ...args);
        if (owned) {
          totals.set(phase, (totals.get(phase) ?? 0) + count);
          if (!revoked && phase === boundary && count === 65536) revoke();
        }
        return count;
      });
      if (boundary === 'unchanged') {
        assert.equal(admitBrief(f.root, brief, selected, 'init').references.get(file.path).sha256, file.sha256);
        assert.equal(totals.get('intake'), 150000);
        assert.equal((await f.init()).stage, 'initialized');
        assert.equal(f.calls.length, 1);
        for (const step of ['launch read', 'result read']) assert.ok(totals.get(step) >= 150000);
        return;
      }
      await assert.rejects(f.init(), /Performance source authorization changed/);
      assert.equal(revoked, true);
      const monitoredPhase = boundary === 'descriptor open' ? 'intake' : boundary;
      assert.equal(totals.get(monitoredPhase) ?? 0, boundary === 'descriptor open' ? 0 : 65536);
      assert.deepEqual(after, []);
      assert.equal(f.calls.length, boundary === 'result read' ? 1 : 0);
      assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
    });
  }
});

test('an intact legacy version still admits its exact original recipe', async t => {
  const f = fixture(t);
  const admitted = admitBrief(f.root, f.brief, { ...scope, task, asset, version }, 'init');
  f.save(scope.host + '/state.json', { schemaVersion: 'hephaera-performance-host/v1', task, asset, version, actor: 'smith',
    mode: 'directed', brief: f.brief, policy: admitted.policy, pinned: f.info.pinned });
  const manifest = f.save(scope.manifest, { schemaVersion: 'bubo-performance-manifest/v1',
    task, directory: scope.output, mode: 'directed', recipe: f.briefValue.recipe, runtimeBuildSha256 });
  f.save(scope.host + '/init-result.json', { manifest, requestId: 'legacy-fixture' });
  assert.equal((await f.later('status')).stage, 'initialized');
  assert.equal((await f.later('compose')).stage, 'composed');
  assert.deepEqual(f.calls[0].context.references.find(ref => ref.path === f.briefValue.recipe.path),
    { ...f.briefValue.recipe, kind: 'input' });
});

isolatedTest('ownership', 'settled modern initialization requires its original result and publication witness', async t => {
  for (const change of ['same-length replacement', 'same-inode changed bytes', 'missing publication witness']) {
    await t.test(change, async sub => {
      const f = fixture(sub);
      await f.init();
      const status = await f.later('status');
      const witness = f.file(status.nativeOperation.attempt + '/init-result-publication.json');
      const receipt = f.file(scope.host + '/init-result.json');
      const original = fs.statSync(receipt, { bigint:true }), bytes = fs.readFileSync(receipt);
      const altered = JSON.parse(bytes);
      altered.requestId = altered.requestId.replace(/.$/, value => value === '0' ? '1' : '0');
      const replacement = Buffer.from(JSON.stringify(altered, null, 2) + '\n');
      assert.equal(bytes.length, replacement.length);
      assert.ok(!bytes.equals(replacement));
      assert.equal((await f.later('compose')).stage, 'composed');
      const held = receipt + '.original', heldWitness = witness + '.original';
      if (change === 'same-length replacement') {
        fs.renameSync(receipt, held);
        fs.writeFileSync(receipt, replacement, { flag:'wx' });
        assert.notEqual(fs.statSync(receipt, { bigint:true }).ino, original.ino);
      } else if (change === 'same-inode changed bytes') {
        fs.writeFileSync(receipt, replacement);
        assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
      } else fs.renameSync(witness, heldWitness);

      const reads = [];
      const stopMonitoring = monitorPathReads(sub, file => { if (file === receipt) reads.push(file); });
      const diagnostic = change === 'missing publication witness' ? /initialization is incomplete/
        : /settled performance stage result does not match its retained publication:.*init-result\.json/;
      const before = f.calls.length;
      const rejected = await f.later('status');
      assert.equal(rejected.stage, 'stale');
      assert.match(rejected.reason, diagnostic);
      await assert.rejects(f.later('compose'), diagnostic);
      await assert.rejects(f.init({ version:'take-02', 'parent-manifest':scope.manifest }), diagnostic);
      assert.equal(f.calls.length, before);
      if (change === 'same-inode changed bytes') assert.ok(reads.length > 0);
      else assert.deepEqual(reads, []);
      stopMonitoring();
      if (change === 'same-length replacement') {
        fs.renameSync(receipt, receipt + '.foreign');
        fs.renameSync(held, receipt);
      } else if (change === 'same-inode changed bytes') fs.writeFileSync(receipt, bytes);
      else fs.renameSync(heldWitness, witness);
      assert.equal((await f.later('status')).stage, 'composed');
      assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
      assert.deepEqual(fs.readFileSync(receipt), bytes);
    });
  }
});

isolatedTest('ownership', 'lost initialization history cannot make a modern receipt historical', async t => {
  for (const marker of ['retained reservation marker', 'reservation in receipt only']) await t.test(marker, async sub => {
    const f = fixture(sub);
    await f.init();
    assert.equal((await f.later('compose')).stage, 'composed');
    const ledger = f.file(scope.host + '/native-operations');
    const reservation = f.file(scope.host + '/init-reservation.json');
    const receipt = f.file(scope.host + '/init-result.json');
    const original = fs.statSync(receipt, { bigint:true }), bytes = fs.readFileSync(receipt);
    assert.equal(JSON.parse(bytes).reservation.path, scope.host + '/init-reservation.json');
    fs.renameSync(ledger, ledger + '.held');
    const retained = marker === 'retained reservation marker';
    if (!retained) fs.renameSync(reservation, reservation + '.held');
    const held = receipt + '.held';
    fs.renameSync(receipt, held);
    fs.copyFileSync(held, receipt, fs.constants.COPYFILE_EXCL);
    assert.notEqual(fs.statSync(receipt, { bigint:true }).ino, original.ino);
    assert.deepEqual(fs.readFileSync(receipt), bytes);
    assert.equal(fs.existsSync(ledger), false);
    assert.equal(fs.existsSync(reservation), retained);

    const reads = [];
    const stopMonitoring = monitorPathReads(sub, file => { if (file === receipt) reads.push(file); });
    const before = f.calls.length;
    const rejected = await f.later('status');
    assert.equal(rejected.stage, 'stale');
    assert.match(rejected.reason, /initialization is incomplete/);
    await assert.rejects(f.later('compose'), /initialization is incomplete/);
    await assert.rejects(f.init({ version:'take-02', 'parent-manifest':scope.manifest }), /initialization is incomplete/);
    assert.equal(f.calls.length, before);
    if (retained) assert.deepEqual(reads, []);
    else assert.ok(reads.length > 0);
    stopMonitoring();

    fs.renameSync(receipt, receipt + '.foreign');
    fs.renameSync(held, receipt);
    if (!retained) fs.renameSync(reservation + '.held', reservation);
    fs.renameSync(ledger + '.held', ledger);
    assert.equal((await f.later('status')).stage, 'composed');
    assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
    assert.deepEqual(fs.readFileSync(receipt), bytes);
  });
});

test('a killed init settles its witnessed host records before native launch', async t => {
  for (const [filename, event] of [['state.json', 'init-state-publication'], ['init-reservation.json', 'init-reservation-publication']]) {
    await t.test(filename, async sub => {
      const f = fixture(sub);
      const name = scope.host + '/' + filename, committed = f.file(name);
      const options = { root: f.root, task, asset, version, actor: 'smith', brief: f.brief.path };
      const script = f.save('interrupt-init-record.cjs', `
const fs = require('node:fs');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const link = fs.linkSync;
fs.linkSync = (pending, destination) => {
  link(pending, destination);
  if (destination === ${JSON.stringify(committed)}) process.exit(87);
};
const metadata = { verified: () => (${JSON.stringify(f.info)}) };
createAdapter({ metadata, execute() { throw Error('The interrupted host must never launch Bubo.'); } })
  .run('init', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
      const host = startTestHost(f.root, f.file(script.path));
      sub.after(async () => {
        if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
        await host.closed;
      });
      await host.closed;
      assert.equal(host.child.exitCode, 87, host.errors);
      assert.equal(fs.existsSync(f.file(scope.output)), false);
      const retired = nativeOwnership.describe(f.root, scope);
      assert.equal(retired.observation, 'interrupted-before-launch');
      assert.equal(retired.pid, host.child.pid);
      const witness = retired.attempt + '/' + event + '.json';
      const publication = read(f.root, witness);
      const pending = f.file(publication.publication.pending);
      const original = fs.statSync(committed, { bigint: true });
      const bytes = fs.readFileSync(committed);
      const nativeRecipe = publication.value.nativeRecipe;
      assert.equal(original.nlink, 2n);
      assert.equal(fs.statSync(pending, { bigint: true }).ino, original.ino);
      assert.deepEqual(fs.readFileSync(pending), bytes);
      const unrelated = f.save(scope.host + '/unrelated.pending', 'ordinary unrelated staging evidence');
      const rejectUnopened = async (retry, diagnostic) => {
        const stop = monitorPathReads(sub, file => {
          assert.ok(file !== committed && file !== pending, 'unverified initialization ownership must leave its records unopened');
        });
        try { await assert.rejects(retry(), diagnostic); }
        finally { stop(); }
        assert.equal(f.calls.length, 0);
        assert.equal(fs.statSync(committed).nlink, 2);
        assert.equal(fs.statSync(pending, { bigint: true }).ino, original.ino);
      };
      await rejectUnopened(() => f.init({ actor: 'other' }), /exact retained brief, actor/);
      const saved = f.file(witness) + '.retained';
      fs.renameSync(f.file(witness), saved);
      try { await rejectUnopened(() => f.init(), /no exact retired publication witness/); }
      finally { fs.renameSync(saved, f.file(witness)); }

      assert.equal((await f.init()).stage, 'initialized');
      assert.deepEqual(f.calls.map(call => call.request.operation), ['init']);
      if (nativeRecipe) assert.deepEqual(f.calls[0].request.recipe, nativeRecipe);
      const settled = fs.statSync(committed, { bigint: true });
      assert.equal(settled.nlink, 1n);
      assert.deepEqual([settled.dev, settled.ino, settled.birthtimeNs], [original.dev, original.ino, original.birthtimeNs]);
      assert.deepEqual(fs.readFileSync(committed), bytes);
      assert.equal(fs.existsSync(pending), false);
      assert.deepEqual(identity(f.root, unrelated.path), unrelated);
      assert.equal((await f.later('status')).stage, 'initialized');
    });
  }
});

test('a killed init resumes from its owned reservation before native creation or recovers the verified manifest', async t => {
  for (const phase of ['reservation', 'manifest', 'result link', 'original result unlink', 'returned receipt failure',
    'finished link before init retry', 'finished link before compose', 'finished link before a revision',
    'missing publication witness', 'missing close', 'failed close', 'signaled close',
    'manifest at recovery unlink', 'rights at recovery unlink', 'VOICE at recovery unlink', 'receipt at recovery unlink',
    'rights at final recovery read']) {
    const damagedClose = phase.endsWith(' close') && phase.split(' ')[0];
    const retireMutation = phase === 'rights at final recovery read' ? 'settled-rights'
      : phase.endsWith('at recovery unlink') && phase.split(' ')[0];
    const afterWrite = phase === 'manifest', afterLink = phase === 'result link' || Boolean(retireMutation || damagedClose);
    const returnedFailure = phase === 'returned receipt failure';
    const missingWitness = phase === 'missing publication witness';
    const afterOriginalUnlink = phase === 'original result unlink' || returnedFailure || missingWitness;
    const afterFinishedLink = phase.startsWith('finished link');
    await t.test(phase, async sub => {
      const f = fixture(sub);
      const expiry = '2044-01-01T00:00:00Z';
      const recoveryRight = afterLink && f.save('models/init-recovery-rights.json',
        { ...read(f.root, f.briefValue.rights), expiresAt: expiry });
      if (recoveryRight) f.save(f.brief.path, { ...f.briefValue, rights: recoveryRight });
      const metadata = { ...f.info, executable: process.execPath };
      const options = { root: f.root, task, asset, version, actor: 'smith', brief: f.brief.path };
      const release = f.file('finish-interrupted-run');
      const build = crypto.createHash('sha256').update(JSON.stringify(fixtureBuild)).digest('hex');
      f.save('model-to-performance', `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [operation, ...args] = process.argv.slice(2);
const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, i) => args.slice(i * 2, i * 2 + 2)));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), request = JSON.parse(requestBytes);
const contextBytes = fs.readFileSync(flags['--host-context']), context = JSON.parse(contextBytes);
fs.appendFileSync('native-operation-log', operation + '\\n');
let data;
if (operation === 'init') {
  const manifest = request.output + '/manifest.json';
  fs.mkdirSync(request.output, { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 'bubo-performance-manifest/v1', task: context.task,
    directory: request.output, mode: 'directed', hostPolicySha256: 'a'.repeat(64), runtimeBuildSha256: ${JSON.stringify(build)},
    recipe: request.recipe, parentManifest: request.parentManifest }), { flag: 'wx' });
  data = { stage: 'initialized', mode: 'directed', manifest: { path: manifest, sha256: hash(fs.readFileSync(manifest)) } };
} else {
  if (operation !== 'validate' || hash(fs.readFileSync(request.manifest.path)) !== request.manifest.sha256) throw Error('Wrong recovery request');
  if (!context.references.some(ref => ref.path === JSON.parse(fs.readFileSync(request.manifest.path)).recipe.path))
    throw Error('Recovery did not register the exact recipe snapshot');
  if (fs.existsSync('mutate-retired-context'))
    fs.appendFileSync(fs.readFileSync('mutate-retired-context', 'utf8'), '\\n');
  data = { stage: 'initialized', mode: 'directed', manifest: request.manifest, valid: true };
}
const result = { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow: 'model-to-performance', operation,
  requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(contextBytes), status: 'succeeded', data };
if (operation === 'init' && fs.existsSync('interrupt-after-manifest')) {
  fs.writeFileSync('interrupt-ready', String(process.pid), { flag: 'wx' });
  const timer = setInterval(() => {
    if (fs.existsSync('finish-interrupted-run')) { clearInterval(timer); process.exit(0); }
  }, 20);
  setTimeout(() => process.exit(2), 15000).unref();
} else process.stdout.write(JSON.stringify(result));
`);
      if (afterWrite) f.save('interrupt-after-manifest', 'fixture');
      const writer = f.save('interrupt-host.cjs', `
const fs = require('node:fs');
const path = require('node:path');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const metadata = { verified: () => (${JSON.stringify(metadata)}) };
const execute = ${afterWrite || afterLink || afterOriginalUnlink || afterFinishedLink} ? undefined : () => {
  fs.writeFileSync('interrupt-ready', '', { flag: 'wx' });
  return new Promise(() => setInterval(() => {}, 1000));
};
if (${afterLink || afterFinishedLink}) {
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    link(from, to);
    if (path.basename(to) === ${JSON.stringify(afterFinishedLink ? 'finished.json' : 'init-result.json')}) {
      if (${retireMutation === 'receipt'}) fs.utimesSync(to, 1700000000, 1700000000);
      process.exit(${afterFinishedLink ? 88 : 89});
    }
  };
}
if (${afterOriginalUnlink}) {
  const unlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    unlink(file);
    if (path.basename(file).startsWith('init-result.json.') && file.endsWith('.pending')) {
      if (!${returnedFailure}) process.exit(86);
      const committed = path.join(path.dirname(file), 'init-result.json');
      fs.renameSync(committed, committed + '.original');
      fs.copyFileSync(committed + '.original', committed);
    }
  };
}
createAdapter({ metadata, execute }).run('init', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
      const host = startTestHost(f.root, f.file(writer.path));
      sub.after(async () => {
        if (fs.existsSync(f.root) && !fs.existsSync(release)) fs.writeFileSync(release, '');
        if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
        await host.closed;
      });
      if (afterFinishedLink) {
        await host.exited;
        assert.equal(host.child.exitCode, 88, host.errors);
        const receipt = f.file(scope.host + '/init-result.json');
        const ledger = fs.readdirSync(f.file(operationFolder));
        const original = operationFolder + '/' + ledger.find(name => name.startsWith('attempt-'));
        const finish = f.file(original + '/finished.json');
        const witness = original + '/finished-publication.json';
        const publication = read(f.root, witness);
        const pending = f.file(publication.publication.pending);
        const before = fs.statSync(finish, { bigint: true });
        assert.equal(publication.value.outcome, 'completed');
        assert.equal(before.nlink, 2n);
        assert.equal(fs.statSync(pending, { bigint: true }).ino, before.ino);
        assert.equal(fs.statSync(receipt).nlink, 1);
        const initialized = identity(f.root, scope.manifest);
        const receiptBytes = fs.readFileSync(receipt);
        await f.later('status');
        assert.equal(fs.statSync(finish).nlink, 2, 'status leaves the retained publication untouched');

        if (phase.endsWith('compose')) {
          const witnessPath = f.file(witness);
          const held = witnessPath + '.retained';
          fs.renameSync(witnessPath, held);
          const closeMonitor = monitorPathReads(sub, file => {
            assert.ok(![finish, pending, receipt].includes(file), 'an incomplete witness must leave the original files unopened');
          });
          await assert.rejects(f.later('compose'), /finished-publication\.json/);
          closeMonitor();
          assert.equal(fs.statSync(finish).nlink, 2);
          assert.equal(f.calls.length, 0);
          assert.deepEqual(fs.readdirSync(f.file(operationFolder)).sort(), ledger.sort());
          fs.renameSync(held, witnessPath);
          assert.equal((await f.later('compose')).stage, 'composed');
          assert.deepEqual(f.calls.map(call => call.request.operation), ['compose']);
        } else if (phase.endsWith('revision')) {
          assert.equal((await f.init({ version: 'take-02', 'parent-manifest': scope.manifest })).stage, 'initialized');
          assert.deepEqual(f.calls.map(call => call.request.operation), ['init']);
          assert.deepEqual(f.calls[0].request.parentManifest, initialized);
        } else {
          await assert.rejects(f.init(), /version already exists/);
          assert.equal(f.calls.length, 0);
          assert.deepEqual(fs.readdirSync(f.file(operationFolder)).sort(), ledger.sort());
        }
        const settled = fs.statSync(finish, { bigint: true });
        assert.equal(settled.nlink, 1n);
        assert.deepEqual([settled.dev, settled.ino, settled.birthtimeNs], [before.dev, before.ino, before.birthtimeNs]);
        assert.equal(fs.existsSync(pending), false);
        assert.deepEqual(fs.readFileSync(receipt), receiptBytes);
        assert.deepEqual(identity(f.root, scope.manifest), initialized);
        assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
        assert.equal((await f.later('status')).stage, phase.endsWith('compose') ? 'composed' : 'initialized');
        return;
      }
      if (afterOriginalUnlink) {
        await host.exited;
        assert.equal(host.child.exitCode, returnedFailure ? 1 : 86, host.errors);
        if (returnedFailure) assert.match(host.errors, /Pending or committed performance metadata changed/);
        const receipt = f.file(scope.host + '/init-result.json');
        assert.equal(fs.statSync(receipt).nlink, 1);
        const initialized = identity(f.root, scope.manifest);
        const claims = () => fs.readdirSync(f.file(operationFolder)).filter(name => /^claim-/.test(name)).length;
        assert.equal(claims(), 1);
        const retry = () => createAdapter({ metadata: { verified: () => metadata }, execute() {
          assert.fail('Single-link recovery must not launch Bubo');
        } }).run('init', options);
        if (missingWitness) {
          const owned = nativeOwnership.describe(f.root, scope);
          const witness = f.file(owned.attempt + '/init-result-publication.json');
          const bytes = fs.readFileSync(witness);
          fs.unlinkSync(witness);
          const unopened = monitorPathReads(sub, file => {
            assert.notEqual(file, receipt, 'A missing publication witness must fence the receipt before opening it');
          });
          const status = await f.later('status');
          assert.equal(status.stage, 'initialization-incomplete');
          assert.equal(status.nativeOperation.state, 'recoverable');
          await assert.rejects(f.later('compose'), /Retry init with the exact retained inputs/);
          await assert.rejects(f.later('validate'), /Retry init with the exact retained inputs/);
          await assert.rejects(f.init({ version: 'take-02', 'parent-manifest': scope.manifest }), /Retry init with the exact retained inputs/);
          await assert.rejects(retry(), /exact retired publication witness is unavailable/);
          assert.equal(claims(), 1);
          assert.equal(f.calls.length, 0);
          unopened();
          fs.writeFileSync(witness, bytes, { flag: 'wx' });
          assert.deepEqual(await retry(), { manifest: initialized, mode: 'directed', stage: 'initialized' });
          assert.equal((await f.later('status')).nativeOperation.state, 'completed');
          assert.equal(claims(), 2);
          assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
          return;
        }
        const foreign = receipt + '.original';
        if (!returnedFailure) {
          fs.renameSync(receipt, foreign);
          fs.copyFileSync(foreign, receipt);
        }
        const spy = monitorPathReads(sub, file => {
          assert.notEqual(file, receipt, 'the unresolved original publication receipt must stay unopened');
        });
        const interrupted = await f.later('status');
        assert.equal(interrupted.stage, 'initialization-incomplete');
        assert.equal(interrupted.nativeOperation.state, returnedFailure ? 'failed' : 'recoverable');
        await assert.rejects(f.later('compose'), /Retry init with the exact retained inputs/);
        await assert.rejects(f.init({ version: 'take-02', 'parent-manifest': scope.manifest }), /Retry init with the exact retained inputs/);
        assert.equal(claims(), 1);
        await assert.rejects(retry(), /does not match its retained publication/);
        assert.equal((await f.later('status')).stage, 'initialization-incomplete');
        spy();
        fs.unlinkSync(receipt);
        fs.renameSync(foreign, receipt);
        assert.deepEqual(await retry(), { manifest: initialized, mode: 'directed', stage: 'initialized' });
        assert.equal(claims(), 3);
        assert.equal(f.calls.length, 0);
        assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
        const recovered = await f.later('status');
        assert.equal(recovered.stage, 'initialized');
        assert.equal(recovered.nativeOperation.state, 'completed');
        return;
      }
      if (afterLink) {
        await host.exited;
        assert.equal(host.child.exitCode, 89, host.errors);
        const receipt = f.file(scope.host + '/init-result.json');
        const [name] = fs.readdirSync(path.dirname(receipt)).filter(file => /^init-result\.json\..*\.pending$/.test(file));
        assert.ok(name);
        const pending = path.join(path.dirname(receipt), name), bytes = fs.readFileSync(receipt);
        const oldMan = identity(f.root, scope.manifest);
        const status = await f.later('status');
        assert.equal(status.stage, 'initialization-incomplete');
        assert.equal(status.nativeOperation.state, 'recoverable');
        assert.match(status.reason, /recover the interrupted receipt/);
        assert.equal(fs.statSync(receipt).nlink, 2);
        const retry = changes => createAdapter({ metadata: { verified: () => metadata } }).run('init', { ...options, ...changes });

        if (damagedClose) {
          const closeFile = f.file(status.nativeOperation.attempt + '/closed.json');
          const closeBytes = fs.readFileSync(closeFile), closure = JSON.parse(closeBytes);
          const heldClose = closeFile + '.fixture-retained';
          const originalClose = fs.statSync(closeFile, { bigint: true });
          assert.equal(closure.status, 0);
          assert.equal(closure.signal, null);
          if (damagedClose === 'missing') fs.renameSync(closeFile, heldClose);
          else fs.writeFileSync(closeFile, JSON.stringify({ ...closure,
            status: damagedClose === 'failed' ? 1 : null, signal: damagedClose === 'signaled' ? 'SIGKILL' : null }));
          const spy = monitorPathReads(sub, file => {
            assert.ok(file !== receipt && file !== pending, 'invalid closure must leave both receipt names unopened');
          });
          await assert.rejects(retry(), damagedClose === 'missing' ? /has no exact retired publication witness/
            : /settled performance stage result does not match its retained publication.*closed\.json/);
          assert.equal((await f.later('status')).stage, 'initialization-incomplete');
          assert.equal(fs.statSync(receipt).nlink, 2);
          spy();
          if (damagedClose === 'missing') fs.renameSync(heldClose, closeFile);
          else fs.writeFileSync(closeFile, closeBytes);
          const restoredClose = fs.statSync(closeFile, { bigint: true });
          assert.deepEqual([restoredClose.dev, restoredClose.ino, restoredClose.birthtimeNs],
            [originalClose.dev, originalClose.ino, originalClose.birthtimeNs], 'the retry sees the original witnessed native close');
          assert.deepEqual(await retry(), { manifest: oldMan, mode: 'directed', stage: 'initialized' });
          assert.equal((await f.later('status')).nativeOperation.state, 'completed');
          assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
          return;
        }

        if (retireMutation) {
          const changedFile = retireMutation === 'receipt' ? receipt
            : f.file(retireMutation === 'manifest' ? scope.manifest : recoveryRight.path);
          const original = fs.readFileSync(changedFile);
          const originalStat = fs.statSync(changedFile, { bigint: true });
          const receiptStat = fs.statSync(receipt, { bigint: true });
          const unlink = fs.unlinkSync, guard = voiceHandoff.assertNoProtectedVoiceIdentity;
          let removed = false;
          const readBytes = fs.readSync;
          let settledBytes = 0n;
          const lastRead = retireMutation === 'settled-rights' && sub.mock.method(fs, 'readSync', (fd, ...args) => {
            const count = readBytes(fd, ...args);
            if (!count || !removed) return count;
            const entry = fs.fstatSync(fd, { bigint: true });
            if (entry.dev !== receiptStat.dev || entry.ino !== receiptStat.ino) return count;
            assert.equal(entry.nlink, 1n);
            settledBytes += BigInt(count);
            assert.ok(settledBytes <= receiptStat.size, 'The settled receipt body must only be read once.');
            if (settledBytes === receiptStat.size) {
              fs.writeFileSync(changedFile, JSON.stringify({ ...JSON.parse(original), allowed: false }));
            }
            return count;
          });
          const retire = sub.mock.method(fs, 'unlinkSync', file => {
            unlink(file);
            if (file !== pending) return;
            removed = true;
            if (retireMutation === 'manifest') fs.appendFileSync(changedFile, ' ');
            if (retireMutation === 'rights') fs.writeFileSync(changedFile, JSON.stringify({ ...JSON.parse(original), allowed: false }));
            if (retireMutation === 'receipt') {
              const changed = Buffer.from(original);
              changed[1] = 32;
              assert.notDeepEqual(changed, original);
              fs.writeFileSync(changedFile, changed);
              fs.utimesSync(changedFile, 1700000000, 1700000000);
              const changedStat = fs.statSync(changedFile, { bigint: true });
              assert.equal(changedStat.size, originalStat.size);
              assert.equal(changedStat.mtimeNs, originalStat.mtimeNs);
              assert.equal(changedStat.ino, originalStat.ino);
            }
          });
          const protectedVoice = sub.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, ref) => {
            if (removed && retireMutation === 'VOICE' && ref.path === scope.host + '/init-result.json')
              throw new Error('Synthetic VOICE rejection during alias retirement');
            return guard(root, ref);
          });
          await assert.rejects(retry(), {
            manifest: /interrupted initialization evidence changed.*manifest/,
            rights: /source authorization changed/,
            'settled-rights': /source authorization changed/,
            VOICE: /VOICE rejection during alias retirement/,
            receipt: /does not match its retained publication/
          }[retireMutation]);
          assert.equal(removed, true);
          assert.equal(fs.existsSync(pending), false);
          assert.equal(fs.statSync(receipt).nlink, 1);
          if (lastRead) {
            assert.equal(settledBytes, receiptStat.size);
            lastRead.mock.restore();
          }
          retire.mock.restore();
          protectedVoice.mock.restore();
          const unsettled = await f.later('status');
          assert.equal(unsettled.stage, 'initialization-incomplete');
          assert.equal(unsettled.nativeOperation.state, 'failed');
          fs.writeFileSync(changedFile, original);
          await assert.rejects(f.later('validate'), /Retry init with the exact retained inputs/);
          assert.deepEqual(await retry(), { manifest: oldMan, mode: 'directed', stage: 'initialized' });
          assert.equal((await f.later('status')).nativeOperation.state, 'completed');
          assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
          return;
        }

        let reads = 0;
        const spy = monitorPathReads(sub, file => {
          if (file === receipt || file === pending) reads++;
        });
        await assert.rejects(retry({ actor: 'different' }), /exact retained brief, actor/);
        const manifestFile = f.file(scope.manifest), manifestBytes = fs.readFileSync(manifestFile);
        fs.appendFileSync(manifestFile, ' ');
        await assert.rejects(retry(), /identity changed/);
        fs.writeFileSync(manifestFile, manifestBytes);
        const displaced = pending + '.displaced';
        fs.renameSync(pending, displaced);
        await assert.rejects(retry(), /does not match its retained publication/);
        fs.renameSync(displaced, pending);
        const receiptHash = crypto.createHash('sha256').update(bytes).digest('hex');
        const guard = voiceHandoff.assertNoProtectedVoiceIdentity;
        let protectedCheck = false;
        const protect = sub.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, ref) => {
          if (ref.path === scope.host + '/init-result.json') {
            assert.equal(ref.sha256, receiptHash);
            protectedCheck = true;
            throw new Error('Synthetic protected VOICE digest');
          }
          return guard(root, ref);
        });
        await assert.rejects(retry(), /protected VOICE digest/);
        assert.equal(protectedCheck, true);
        protect.mock.restore();
        assert.equal(reads, 0);
        assert.equal(fs.statSync(receipt).nlink, 2);
        spy();

        const rightsFile = f.file(recoveryRight.path), rightsBytes = fs.readFileSync(rightsFile);
        const authoredTrack = f.file(f.recipeValue.sources[0].track.path), authoredBytes = fs.readFileSync(authoredTrack);
        const unityMarker = 'ProjectSettings/ProjectVersion.txt';
        for (const [change, expected] of [
          ['expiry', /source authorization expired/i],
          ['revocation', /source authorization changed/i],
          ['authored track', /initialization input changed.*directed\.json/],
          ['conflicting engine', /Existing engine evidence \(UNITY\) conflicts with THREEJS/]
        ]) {
          let scans = 0, date;
          const finalScan = sub.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, ref) => {
            const result = guard(root, ref);
            if (ref.path === scope.host + '/init-result.json' && ++scans === 3) {
              if (change === 'expiry') date = sub.mock.method(Date, 'now', () => Date.parse(expiry) + 1);
              else if (change === 'revocation') fs.writeFileSync(rightsFile, JSON.stringify({ ...JSON.parse(rightsBytes), allowed: false }));
              else if (change === 'authored track') fs.appendFileSync(authoredTrack, ' ');
              else f.save(unityMarker, 'm_EditorVersion: 6000.0.0f1\n');
            }
            return result;
          });
          await assert.rejects(retry(), expected);
          assert.equal(scans, 3);
          assert.equal(fs.statSync(receipt).nlink, 2);
          finalScan.mock.restore();
          date?.mock.restore();
          fs.writeFileSync(rightsFile, rightsBytes);
          fs.writeFileSync(authoredTrack, authoredBytes);
          if (change === 'conflicting engine') fs.unlinkSync(f.file(unityMarker));
        }

        const recovery = f.save('interrupt-recovery.cjs', `
const fs = require('node:fs');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const metadata = { verified: () => (${JSON.stringify(metadata)}) };
const unlink = fs.unlinkSync;
fs.unlinkSync = file => {
  if (file === ${JSON.stringify(pending)}) {
    fs.writeFileSync('recovery-ready', '', { flag: 'wx' });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
    process.exit(88);
  }
  return unlink(file);
};
createAdapter({ metadata, execute() { throw Error('Recovery must not launch Bubo.'); } })
  .run('init', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
        const claims = () => fs.readdirSync(f.file(operationFolder)).filter(name => /^claim-/.test(name)).length;
        const beforeConcurrent = claims();
        const recovering = startTestHost(f.root, f.file(recovery.path));
        sub.after(async () => {
          if (recovering.child.exitCode === null && recovering.child.signalCode === null) recovering.child.kill('SIGKILL');
          await recovering.closed;
        });
        await waitUntil(() => {
          if (recovering.child.exitCode !== null) assert.fail(recovering.errors);
          return fs.existsSync(f.file('recovery-ready'));
        }, 'the exclusive initialization recovery claim');
        assert.equal((await f.later('status')).nativeOperation.state, 'active-host');
        await assert.rejects(retry(), /ownership is active-host/);
        assert.equal(claims(), beforeConcurrent + 1);
        assert.ok(recovering.child.kill('SIGKILL'));
        await recovering.exited;
        const interrupted = await f.later('status');
        assert.equal(interrupted.nativeOperation.state, 'recoverable');
        assert.equal(fs.statSync(receipt).nlink, 2);

        const unlinked = f.save('interrupt-after-unlink.cjs', `
const fs = require('node:fs');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const metadata = { verified: () => (${JSON.stringify(metadata)}) };
const unlink = fs.unlinkSync;
fs.unlinkSync = file => {
  unlink(file);
  if (file === ${JSON.stringify(pending)}) process.exit(87);
};
createAdapter({ metadata, execute() { throw Error('Recovery must not launch Bubo.'); } })
  .run('init', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
        const unlinking = startTestHost(f.root, f.file(unlinked.path));
        sub.after(async () => {
          if (unlinking.child.exitCode === null && unlinking.child.signalCode === null) unlinking.child.kill('SIGKILL');
          await unlinking.closed;
        });
        await unlinking.exited;
        assert.equal(unlinking.child.exitCode, 87, unlinking.errors);
        assert.equal(fs.statSync(receipt).nlink, 1);
        assert.equal(fs.existsSync(pending), false);
        const unrecorded = await f.later('status');
        assert.equal(unrecorded.stage, 'initialization-incomplete');
        assert.equal(unrecorded.nativeOperation.state, 'recoverable');

        const originalReceipt = receipt + '.original';
        fs.renameSync(receipt, originalReceipt);
        fs.copyFileSync(originalReceipt, receipt);
        const monitorCopy = monitorPathReads(sub, file => {
          assert.notEqual(file, receipt, 'an unrelated single-link copy must stay unopened');
        });
        await assert.rejects(retry(), /does not match its retained publication/);
        const foreign = await f.later('status');
        assert.equal(foreign.stage, 'initialization-incomplete');
        assert.equal(foreign.nativeOperation.state, 'failed');
        assert.match(foreign.reason, /recover the interrupted receipt/);
        const unreconciled = /Retry init with the exact retained inputs/;
        for (const operation of ['compose', 'validate'])
          await assert.rejects(f.later(operation), unreconciled);
        await assert.rejects(f.init({ version: 'take-02', 'parent-manifest': scope.manifest }), unreconciled);
        await assert.rejects(runRelease('review', { root: f.root, manifest: scope.manifest }, f.native), unreconciled);
        await assert.rejects(nativeOwnership.run(f.root, scope, 'compose', () => assert.fail('An ordinary operation claimed recovery')),
          unreconciled);
        assert.equal(f.calls.length, 0);
        assert.equal(claims(), beforeConcurrent + 3);
        monitorCopy();
        fs.unlinkSync(receipt);
        fs.renameSync(originalReceipt, receipt);

        assert.deepEqual(await retry(), { manifest: oldMan, mode: 'directed', stage: 'initialized' });
        assert.deepEqual(fs.readFileSync(receipt), bytes);
        assert.equal(fs.statSync(receipt).nlink, 1);
        assert.equal(fs.existsSync(pending), false);
        assert.equal(claims(), beforeConcurrent + 4);
        assert.equal(fs.readFileSync(f.file('native-operation-log'), 'utf8').trim(), 'init');
        const recovered = await f.later('status');
        assert.equal(recovered.stage, 'initialized');
        assert.equal(recovered.nativeOperation.state, 'completed');
        await assert.rejects(retry(), /version already exists/);
        assert.equal(claims(), beforeConcurrent + 4);
        return;
      }
      await waitUntil(() => {
        if (host.child.exitCode !== null) assert.fail(host.errors);
        return fs.existsSync(f.file('interrupt-ready'));
      }, 'the selected initialization window');
      let originalLaunch;
      if (afterWrite) {
        const active = (await f.later('status')).nativeOperation;
        await waitUntil(() => fs.existsSync(f.file(active.attempt + '/child.json')), 'the real child PID receipt');
        originalLaunch = read(f.root, active.attempt + '/launch.json');
      }
      assert.equal(fs.existsSync(f.file(scope.manifest)), afterWrite);
      assert.ok(host.child.kill('SIGKILL'));
      await host.exited;
      fs.writeFileSync(release, '', { flag: 'wx' });
      const status = await waitUntil(async () => {
        const current = await f.later('status');
        return current.nativeOperation?.state === 'recoverable' && current;
      }, 'dead initialization ownership');
      assert.equal(status.stage, 'initialization-incomplete');
      assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
      await assert.rejects(f.later('compose'), /Retry init with the exact retained/);
      const adapter = createAdapter({ metadata: { verified: () => metadata } });
      const retry = changes => adapter.run('init', { ...options, ...changes });
      await assert.rejects(retry({ actor: 'different' }), /exact retained brief, actor/);
      const taskPolicy = scope.taskRoot + '/TASK.md';
      const originalPolicy = fs.readFileSync(f.file(taskPolicy));
      f.save(taskPolicy, 'different task policy');
      await assert.rejects(retry(), /initialization inputs, scope/);
      f.save(taskPolicy, originalPolicy);
      const newBuild = { ...fixtureBuild, cliSha256: '9'.repeat(64) };
      const staleAdapter = createAdapter({ metadata: { verified: () => ({ ...metadata, capability: { ...metadata.capability, build: newBuild } }) } });
      await assert.rejects(staleAdapter.run('init', options), /scope and native build/);
      const reservation = read(f.root, scope.host + '/init-reservation.json');
      assert.equal(reservation.nativeRecipe.sha256, f.briefValue.recipe.sha256);

      let oldManifest, physicalBefore;
      if (afterWrite) {
        oldManifest = fs.readFileSync(f.file(scope.manifest));
        const outside = f.save('models/foreign-shadow.txt', 'private fixture');
        const manifestFile = f.file(scope.manifest);
        fs.renameSync(manifestFile, f.file(scope.output + '/.init-' + 'a'.repeat(32) + '.json'));
        fs.linkSync(f.file(outside.path), manifestFile);
        let opened = false;
        const monitor = monitorPathReads(sub, file => {
          if (file === manifestFile) opened = true;
        });
        await assert.rejects(retry(), /single.link/);
        assert.equal(opened, false);
        monitor();
        fs.unlinkSync(manifestFile);
        f.save(scope.manifest, { ...JSON.parse(oldManifest), recipe: f.briefValue.recipe });
        await assert.rejects(retry(), /existing native manifest differs/);
        fs.unlinkSync(manifestFile);
        fs.renameSync(f.file(scope.output + '/.init-' + 'a'.repeat(32) + '.json'), manifestFile);
        physicalBefore = fs.statSync(manifestFile, { bigint: true });

        const originalContext = f.file(originalLaunch.context.path);
        const contextBytes = fs.readFileSync(originalContext);
        f.save('mutate-retired-context', originalLaunch.context.path);
        await assert.rejects(retry(), /interrupted initialization input changed.*host-context\.json/);
        assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
        fs.writeFileSync(originalContext, contextBytes);
        fs.unlinkSync(f.file('mutate-retired-context'));

        const recoveryWriter = f.save('interrupt-recovered-init.cjs', `
const fs = require('node:fs');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const link = fs.linkSync;
fs.linkSync = (source, target) => {
  link(source, target);
  if (target.endsWith('init-result.json')) process.exit(89);
};
createAdapter({ metadata: { verified: () => (${JSON.stringify(metadata)}) } }).run('init', ${JSON.stringify(options)})
  .catch(error => { console.error(error); process.exitCode = 1; });
`);
        const recovery = startTestHost(f.root, f.file(recoveryWriter.path));
        await recovery.closed;
        assert.equal(recovery.child.exitCode, 89, recovery.errors);
        const resultPath = f.file(scope.host + '/init-result.json');
        fs.appendFileSync(originalContext, '\n');
        await assert.rejects(retry(), /Performance input changed.*host-context\.json/);
        assert.equal(fs.statSync(resultPath).nlink, 2);
        fs.writeFileSync(originalContext, contextBytes);
      }
      const result = await retry();
      assert.equal(result.stage, 'initialized');
      assert.equal(result.manifest.path, scope.manifest);
      const retained = read(f.root, scope.host + '/init-result.json');
      assert.deepEqual(retained.manifest, result.manifest);
      const calls = fs.readFileSync(f.file('native-operation-log'), 'utf8').trim().split('\n');
      assert.deepEqual(calls, afterWrite ? ['init', 'validate', 'validate'] : ['init']);
      if (afterWrite) {
        assert.deepEqual(retained.recoveredFrom, originalLaunch.request);
        assert.deepEqual(retained.recoveredContext, originalLaunch.context);
        assert.deepEqual(fs.readFileSync(f.file(scope.manifest)), oldManifest);
        const current = fs.statSync(f.file(scope.manifest), { bigint: true });
        assert.equal(current.ino, physicalBefore.ino);
        assert.equal(current.mtimeNs, physicalBefore.mtimeNs);
      }
      assert.equal((await f.later('status')).stage, 'initialized');
    });
  }
});

test('a killed rig receipt publication resumes its exact native result without reopening unrelated aliases', async t => {
  const f = fixture(t);
  const source = f.save('models/rig.blend', 'synthetic reviewed Blender source');
  const authorization = f.save('models/rig-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const executable = f.save('tools/blender', 'synthetic fixed tool identity');
  f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization, correspondence: fixtureCorrespondence(f, source),
    blender: { path: f.file(executable.path), sha256: executable.sha256 } } });
  const { manifest } = await f.init();
  const metadata = { executable: process.execPath, pinned: { revision, apiVersion: 2, resourceCatalogSha256 },
    capability: { apiVersions: [2], build: fixtureBuild, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
      operations: ['prepare-rig'], backends: [] } } };
  const options = { root: f.root, manifest: manifest.path };
  const receipt = f.file(scope.host + '/rig-result.json');
  const nativeLog = f.file('rig-native-log');
  f.save('model-to-performance', `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [operation, ...args] = process.argv.slice(2), flags = Object.fromEntries(Array.from({length: args.length / 2}, (_, index) => args.slice(index * 2, index * 2 + 2)));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), contextBytes = fs.readFileSync(flags['--host-context']);
const request = JSON.parse(requestBytes), context = JSON.parse(contextBytes);
const attempt = context.roots.staging + '/rig-' + 'a'.repeat(32);
function durable(name, value) {
  const text = JSON.stringify(value);
  fs.mkdirSync(path.posix.dirname(name), { recursive: true });
  fs.writeFileSync(name, text, { flag: 'wx' });
  return { path: name, sha256: hash(text) };
}
const inspection = durable(attempt + '/inspect/inspection.json', { features: ['fixture'], source: request.source });
const rigReceipt = durable(context.roots.state + '/rig-receipt.json', {
  schemaVersion: 'bubo-performance-rig-receipt/v1', manifest: request.manifest, source: request.source, authorization: request.authorization,
  blender: request.blender, blenderSha256: context.tools[0].sha256, resourceCatalogSha256: ${JSON.stringify(resourceCatalogSha256)},
  attempt, inspection, rigFingerprint: '3'.repeat(64)
});
fs.appendFileSync('rig-native-log', operation + '\\n');
process.stdout.write(JSON.stringify({ schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow: 'model-to-performance',
  operation, status: 'succeeded', requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(contextBytes),
  data: { stage: 'rig-inspected', mode: 'directed', manifest: request.manifest, inspection, rigReceipt,
    review: { kind: 'rig', subject: 'rig/' + inspection.sha256 } } }));
`);
  const script = f.save('rig-host.cjs', `
const fs = require('node:fs'), path = require('node:path');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const adapter = createAdapter({ metadata: { verified: () => (${JSON.stringify(metadata)}) } });
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  link(from, to);
  if (path.resolve(to) === ${JSON.stringify(receipt)}) {
    fs.writeFileSync('rig-link-checkpoint.pending', JSON.stringify({ pending: from }));
    fs.renameSync('rig-link-checkpoint.pending', 'rig-link-checkpoint.json');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  }
};
adapter.run('prepare-rig', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
  const child = startTestHost(f.root, f.file(script.path));
  t.after(async () => {
    if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill('SIGKILL');
    await child.closed;
  });
  const checkpoint = await waitUntil(() => {
    if (child.child.exitCode !== null) assert.fail(child.errors);
    return fs.existsSync(f.file('rig-link-checkpoint.json')) && read(f.root, 'rig-link-checkpoint.json');
  }, 'the ordinary stage receipt and its pending link');
  const initial = fs.statSync(receipt, { bigint: true });
  const nativeReceipt = f.file(scope.output + '/rig-receipt.json');
  const nativeBefore = fs.statSync(nativeReceipt, { bigint: true });
  assert.equal(initial.nlink, 2n);
  assert.equal(fs.statSync(checkpoint.pending, { bigint: true }).ino, initial.ino);
  assert.ok(child.child.kill('SIGKILL'));
  await child.closed;
  const adapter = createAdapter({ metadata: { verified: () => metadata } });

  const ownedAlias = f.file('original-pending-link');
  fs.renameSync(checkpoint.pending, ownedAlias);
  fs.copyFileSync(receipt, checkpoint.pending);
  let opens = 0;
  const spy = monitorPathReads(t, file => {
    if ([receipt, checkpoint.pending, ownedAlias].includes(file)) opens++;
  });
  await assert.rejects(adapter.run('prepare-rig', options), /does not match its retained publication/);
  assert.equal(opens, 0);
  assert.equal(fs.existsSync(checkpoint.pending), true);
  assert.equal(fs.existsSync(ownedAlias), true);
  spy();
  fs.unlinkSync(checkpoint.pending);
  fs.renameSync(ownedAlias, checkpoint.pending);

  const rights = f.file(f.briefValue.rights.path), originalRights = fs.readFileSync(rights);
  const readBytes = fs.readSync;
  let settledBytes = 0n;
  const watchLastRead = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = readBytes(fd, ...args);
    if (!count) return count;
    const entry = fs.fstatSync(fd, { bigint: true });
    if (entry.dev === initial.dev && entry.ino === initial.ino && entry.nlink === 1n) {
      settledBytes += BigInt(count);
      assert.ok(settledBytes <= initial.size, 'The settled receipt body must only be read once.');
      if (settledBytes === initial.size) {
        fs.writeFileSync(rights, JSON.stringify({ ...JSON.parse(originalRights), allowed: false }));
      }
    }
    return count;
  });
  await assert.rejects(adapter.run('prepare-rig', options), /source authorization changed|stage evidence changed/i);
  assert.equal(settledBytes, initial.size);
  assert.equal(fs.statSync(receipt, { bigint: true }).ino, initial.ino);
  assert.equal(fs.readFileSync(nativeLog, 'utf8').trim(), 'prepare-rig');
  watchLastRead.mock.restore();
  fs.writeFileSync(rights, originalRights);

  const adopted = await adapter.run('prepare-rig', options);
  assert.equal(adopted.stage, 'rig-inspected');
  const settled = fs.statSync(receipt, { bigint: true });
  assert.equal(settled.ino, initial.ino);
  assert.equal(settled.mtimeNs, initial.mtimeNs);
  assert.equal(settled.nlink, 1n);
  assert.equal(fs.existsSync(checkpoint.pending), false);
  assert.equal(fs.statSync(nativeReceipt, { bigint: true }).ino, nativeBefore.ino);
  assert.deepEqual(read(f.root, scope.host + '/rig-result.json'), { inspection: adopted.inspection, receipt: adopted.rigReceipt });
  assert.equal(fs.readFileSync(nativeLog, 'utf8').trim(), 'prepare-rig');
});

async function interruptedBakeFixture(t, firstPublisherCase) {
  const f = fixture(t);
  const source = f.save('models/bake-rig.blend', 'synthetic reviewed Blender source');
  const authorization = f.save('models/bake-rig-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const executable = f.save('tools/bake-blender', 'synthetic executable identity');
  f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization, correspondence: fixtureCorrespondence(f, source),
    blender: { path: f.file(executable.path), sha256: executable.sha256 } } });
  const { manifest } = await f.init();
  const inspected = await f.later('prepare-rig');
  const reviewer = { id: 'fixture-bake-reviewer', model: 'fixture', effort: 'high', mode: 'higher-effort' };
  const review = f.save(scope.taskRoot + '/reviews/bake-rig.json', {
    kind: 'rig', human: false, reviewer: reviewer.id, decision: 'approved', fingerprint: inspected.inspection.sha256,
    modelReview: { schemaVersion: 'hephaera-model-review/v1', subject: inspected.review.subject, reviewer,
      workers: [{ id: 'fixture-bake-author', model: 'fixture', effort: 'medium' }], verdict: 'pass', summary: 'Fixture.', findings: [] }
  });
  const nativeReceipt = scope.output + '/bake-receipt.json';
  const hostReceipt = scope.host + '/bake-result.json';
  const metadata = { executable: process.execPath, pinned: { revision, apiVersion: 2, resourceCatalogSha256 },
    capability: { apiVersions: [2], build: fixtureBuild, performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
      operations: ['compose', 'bake', 'verify-package', 'validate'], backends: [] } } };
  f.save('model-to-performance', `
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const bake = ${fixtureBake.toString()};
const [operation, ...args] = process.argv.slice(2), flags = Object.fromEntries(Array.from({length: args.length / 2}, (_, index) => args.slice(index * 2, index * 2 + 2)));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), contextBytes = fs.readFileSync(flags['--host-context']);
const request = JSON.parse(requestBytes), context = JSON.parse(contextBytes);
function bind(name) { return { path: name, sha256: hash(fs.readFileSync(name)) }; }
function save(name, value) {
  fs.mkdirSync(path.posix.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value), { flag: 'wx' });
  return bind(name);
}
if (request.bakeReceipt) {
  assert.deepEqual(context.references.find(ref => ref.path === request.bakeReceipt.path), { ...request.bakeReceipt, kind: 'input' });
}
let result, stage;
if (operation === 'compose') {
  const output = path.posix.dirname(request.manifest.path);
  const curves = save(output + '/composition/curves.json', { schemaVersion: 'bubo-face-curves/v1' });
  const composition = save(output + '/composition/receipt.json', { schemaVersion: 'bubo-performance-composition/v1',
    manifest: request.manifest, curves, rigFingerprint: '3'.repeat(64), channels: 1 });
  result = { curves, composition };
  stage = 'composed';
  fs.appendFileSync('compose-native-log', 'compose\\n');
} else {
  result = bake(process.cwd(), request, context.roots.staging, save, bind);
  stage = 'baked';
  fs.appendFileSync('bake-native-log', (request.bakeReceipt ? 'verify' : 'author') + '\\n');
}
if (request.bakeReceipt && fs.existsSync('hold-native-verification')) {
  fs.writeFileSync('native-verification-entered', 'verify-only');
  const deadline = Date.now() + 30000;
  while (!fs.existsSync('resume-native-verification') && Date.now() < deadline)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  assert.ok(fs.existsSync('resume-native-verification'));
}
process.stdout.write(JSON.stringify({ schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow: 'model-to-performance',
  operation, status: 'succeeded', requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(contextBytes),
  data: { manifest: request.manifest, stage, valid: true, ...result } }));
`);
  const options = { root: f.root, manifest: manifest.path };
  const adapter = createAdapter({ metadata: { verified: () => metadata } });
  const hostComposition = f.file(scope.host + '/composition-result.json');
  const composeHost = f.save('compose-crash-host.cjs', `
const fs = require('node:fs');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const adapter = createAdapter({ metadata: { verified: () => (${JSON.stringify(metadata)}) } });
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  link(from, to);
  if (to === ${JSON.stringify(hostComposition)}) process.kill(process.pid, 'SIGKILL');
};
adapter.run('compose', ${JSON.stringify(options)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
  const killedCompose = startTestHost(f.root, f.file(composeHost.path));
  t.after(async () => {
    if (killedCompose.child.exitCode === null && killedCompose.child.signalCode === null) killedCompose.child.kill('SIGKILL');
    await killedCompose.closed;
  });
  await killedCompose.closed;
  assert.equal(fs.statSync(hostComposition).nlink, 2, killedCompose.errors);
  let compositionReads = 0;
  const composeAlias = monitorPathReads(t, file => {
    if (file === hostComposition) compositionReads++;
  });
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), /composition receipt is incomplete/);
  composeAlias();
  assert.equal(compositionReads, 0, 'An interrupted host composition receipt must remain unread.');
  assert.ok(!fs.existsSync(f.file('bake-native-log')));
  assert.ok(!fs.existsSync(f.file(nativeReceipt)));
  const composed = await adapter.run('compose', options);
  assert.equal(composed.stage, 'composed');
  assert.equal(fs.readFileSync(f.file('compose-native-log'), 'utf8').trim(), 'compose');
  await nativeOwnership.run(f.root, f.scope, 'inspect', async () => {});
  const unrelatedFinish = f.file(nativeOwnership.describe(f.root, f.scope).attempt + '/finished.json');
  await nativeOwnership.run(f.root, f.scope, 'validate', async () => {});
  const savedUnrelatedFinish = f.file('unrelated-finished.json');
  fs.renameSync(unrelatedFinish, savedUnrelatedFinish);
  assert.equal(nativeOwnership.requireSettledStage(f.root, f.scope, 'composition').name, scope.host + '/composition-result.json');
  fs.renameSync(savedUnrelatedFinish, unrelatedFinish);
  async function interruptedBake(suffix, stageOptions, boundary = 'closed', retiredPids = []) {
    const checkpoint = 'bake-checkpoint-' + suffix + '.json';
    const script = f.save('bake-host-' + suffix + '.cjs', `
const fs = require('node:fs'), path = require('node:path');
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const adapter = createAdapter({ metadata: { verified: () => (${JSON.stringify(metadata)}) } });
const boundary = ${JSON.stringify(boundary)};
const retiredPids = ${JSON.stringify(retiredPids)};
const kill = process.kill;
process.kill = (pid, signal) => retiredPids.includes(pid) && signal === 0 ? true : kill(pid, signal);
const afterLink = boundary.endsWith('-link');
const canonical = boundary.replace(/-link$/, '') + '.json';
function pause(name, pending) {
  if (!fs.existsSync(name) || canonical === 'closed.json' && !JSON.parse(fs.readFileSync(name)).bakeEnvelope) return;
  const location = path.relative(process.cwd(), name).split(path.sep).join('/');
  fs.writeFileSync(${JSON.stringify(checkpoint + '.pending')}, JSON.stringify({ path: location, pending }));
  fs.renameSync(${JSON.stringify(checkpoint + '.pending')}, ${JSON.stringify(checkpoint)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
}
if (afterLink) {
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    link(from, to);
    if (path.basename(to) === canonical) pause(to, from);
  };
} else {
  const unlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    unlink(file);
    if (path.basename(file).startsWith(canonical + '.') && file.endsWith('.pending'))
      pause(path.join(path.dirname(file), canonical), file);
  };
}
adapter.run('bake', ${JSON.stringify(stageOptions)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
    const host = startTestHost(f.root, f.file(script.path));
    t.after(async () => {
      if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
      await host.closed;
    });
    // The finished checkpoint follows a native package verification and receipt settlement.
    const checkpointTimeoutMs = process.platform === 'win32' && boundary === 'finished-link' ? 60000 : undefined;
    const closed = await waitUntil(() => {
      if (host.child.exitCode !== null) assert.fail(host.errors);
      return fs.existsSync(f.file(checkpoint)) && read(f.root, checkpoint);
    }, 'the interrupted bake publication', checkpointTimeoutMs);
    assert.equal(fs.existsSync(f.file(hostReceipt)), boundary === 'bake-result' || boundary === 'finished-link');
    assert.ok(host.child.kill('SIGKILL'));
    await host.closed;
    return { ...JSON.parse(fs.readFileSync(f.file(closed.path))), recordPath: closed.path, pending: closed.pending };
  }
  function publisherWitness() {
    return fs.readdirSync(f.file(operationFolder), { withFileTypes:true })
      .filter(entry => entry.isDirectory()).map(entry => f.file(operationFolder + '/' + entry.name + '/stage-result-publication.json'))
      .find(file => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).envelope.operation === 'bake');
  }
  if (firstPublisherCase === 'linked journal') {
    const first = await interruptedBake('first-stage-event', { ...options, 'rig-review': review.path }, 'stage-result-publication-link');
    const journal = f.file(first.recordPath), witness = journal.replace(/\.json$/, '-publication.json');
    const owner = path.join(path.dirname(journal), 'owner.json'), close = path.join(path.dirname(journal), 'closed.json');
    const launch = path.join(path.dirname(journal), 'launch.json'), child = path.join(path.dirname(journal), 'child.json');
    const closeWitness = close.replace(/\.json$/, '-publication.json');
    const original = fs.statSync(journal, { bigint: true });
    const nativeBefore = fs.statSync(f.file(nativeReceipt), { bigint: true });
    const ownerBefore = fs.statSync(owner, { bigint: true }), closeBefore = fs.statSync(close, { bigint: true });
    const launchBefore = fs.statSync(launch, { bigint: true }), childBefore = fs.statSync(child, { bigint: true });
    const witnessBefore = fs.statSync(witness, { bigint: true }), closeWitnessBefore = fs.statSync(closeWitness, { bigint: true });
    const stillOwned = (absolute, before, links = before.nlink) => {
      const actual = fs.statSync(absolute, { bigint: true });
      assert.deepEqual([actual.dev, actual.ino, actual.birthtimeNs, actual.nlink], [before.dev, before.ino, before.birthtimeNs, links]);
    };
    assert.equal(original.nlink, 2n);
    stillOwned(first.pending, original);
    assert.equal(fs.existsSync(f.file(hostReceipt)), false);
    assert.equal(witnessBefore.nlink, 1n);

    const journalNames = new Set([journal, first.pending].map(file => path.resolve(file)));
    const closeName = path.resolve(close);
    const monitoredNames = new Set([...journalNames, closeName]);
    const opened = [], directReads = [], descriptorReads = [], descriptors = new Map();
    const openSync = fs.openSync, closeSync = fs.closeSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const target = typeof file === 'string' ? path.resolve(file) : undefined;
      if (monitoredNames.has(target)) opened.push(target);
      const fd = openSync(file, ...args);
      if (monitoredNames.has(target)) descriptors.set(fd, target);
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => {
      descriptors.delete(fd);
      return closeSync(fd);
    });
    monitorDescriptorReads(t, fd => {
      if (descriptors.has(fd)) descriptorReads.push(descriptors.get(fd));
    }, file => {
      if (monitoredNames.has(file)) directReads.push(file);
    });
    for (const file of monitoredNames) {
      fs.readFileSync(file);
      const fd = fs.openSync(file, 'r');
      try { assert.equal(fs.readSync(fd, Buffer.alloc(1)), 1); }
      finally { fs.closeSync(fd); }
    }
    for (const accesses of [opened, directReads, descriptorReads])
      assert.deepEqual(new Set(accesses), monitoredNames, 'Detect body access by either journal name and the close name before testing the guards.');

    let nativeLaunches = 0;
    const blockedAdapter = createAdapter({ metadata: { verified: () => metadata }, execute: (...args) => {
      nativeLaunches++;
      return executePerformanceNative(...args);
    } });
    async function blocked(reason, label, { protectClose = false } = {}) {
      opened.length = directReads.length = descriptorReads.length = 0;
      await assert.rejects(blockedAdapter.run('bake', options), reason);
      for (const accesses of [opened, directReads, descriptorReads])
        assert.deepEqual(protectClose ? accesses : accesses.filter(file => file !== closeName), [], label);
      assert.equal(nativeLaunches, 0, label);
      stillOwned(journal, original);
      stillOwned(first.pending, original);
      stillOwned(f.file(nativeReceipt), nativeBefore);
      assert.equal(fs.existsSync(f.file(hostReceipt)), false);
      assert.equal(fs.readFileSync(f.file('bake-native-log'), 'utf8').trim(), 'author');
    }

    const unavailable = witness + '.retained';
    fs.renameSync(witness, unavailable);
    try { await blocked(/stage-result-publication-publication\.json/, 'A journal without its exact physical publication witness stays unopened.'); }
    finally { fs.renameSync(unavailable, witness); }

    const missingCloseWitness = closeWitness + '.retained';
    fs.renameSync(closeWitness, missingCloseWitness);
    try {
      await blocked(/exact native close publication witness is missing.*closed-publication\.json/,
        'A linked journal and its close stay unopened while the native close witness is missing.', { protectClose: true });
      stillOwned(missingCloseWitness, closeWitnessBefore);
    } finally { fs.renameSync(missingCloseWitness, closeWitness); }

    // Keep the real journal and both witnesses in place for these independent mutations.
    for (const [file, before, reason, label] of [
      [owner, ownerBefore, /operation ownership is unverified/, 'A foreign copy cannot replace the original linked owner.'],
      [close, closeBefore, /settled performance stage result does not match.*closed\.json/, 'Same-byte close evidence on another inode cannot settle the journal.']
    ]) {
      const saved = file + '.retained';
      fs.renameSync(file, saved);
      fs.copyFileSync(saved, file);
      try {
        assert.notEqual(fs.statSync(file, { bigint: true }).ino, before.ino);
        await blocked(reason, label, { protectClose: file === close });
        stillOwned(saved, before);
        stillOwned(witness, witnessBefore);
        stillOwned(closeWitness, closeWitnessBefore);
      } finally {
        fs.unlinkSync(file);
        fs.renameSync(saved, file);
      }
      stillOwned(file, before);
    }

    const originalClose = fs.readFileSync(close), originalCloseWitness = fs.readFileSync(closeWitness);
    const closeValue = JSON.parse(originalClose), closeWitnessValue = JSON.parse(originalCloseWitness);
    const originalChild = fs.readFileSync(child), childValue = JSON.parse(originalChild);
    function writeWitnessedClose(value) {
      const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
      const publication = { ...closeWitnessValue.publication, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      fs.writeFileSync(close, bytes);
      fs.writeFileSync(closeWitness, JSON.stringify({ publication, value }, null, 2) + '\n');
    }

    const savedLaunch = launch + '.retained';
    fs.renameSync(launch, savedLaunch);
    try {
      await blocked(/operation ownership is unverified/, 'A missing retired launch cannot open the linked journal or pending body.');
      const substituted = JSON.parse(fs.readFileSync(savedLaunch, 'utf8'));
      assert.notEqual(substituted.stageBuild, '0'.repeat(64));
      fs.writeFileSync(launch, JSON.stringify({ ...substituted, stageBuild: '0'.repeat(64) }), { flag: 'wx' });
      await blocked(/stage journal has no exact retired native close/, 'A changed retired launch cannot open the linked journal or pending body.');
      assert.deepEqual(closeValue.context, substituted.context);
      assert.deepEqual(childValue.context, substituted.context);
      const alternateDispatch = scope.host + '/dispatch/perf-' + crypto.randomUUID();
      const otherRequest = f.save(alternateDispatch + '/request.json', fs.readFileSync(f.file(substituted.request.path)));
      const otherContext = f.save(alternateDispatch + '/bubo-host/' + crypto.randomUUID() + '/host-context.json',
        fs.readFileSync(f.file(substituted.context.path)));
      assert.equal(otherRequest.sha256, substituted.request.sha256);
      assert.equal(otherContext.sha256, substituted.context.sha256);
      for (const [label, request, context] of [
        ['request', otherRequest, substituted.context], ['context', substituted.request, otherContext], ['request and context', otherRequest, otherContext]
      ]) {
        fs.writeFileSync(launch, JSON.stringify({ ...substituted, request, context }));
        // Leave the journal, its witness and the native result digests untouched. Keep
        // launch, close and child context identical to reach the dispatch path check.
        if (context !== substituted.context) {
          fs.writeFileSync(child, JSON.stringify({ ...childValue, context }, null, 2) + '\n');
          writeWitnessedClose({ ...closeValue, context });
        }
        await blocked(/stage journal has no exact retired native close/, `Byte-identical controls from a different dispatch cannot replace the ${label}.`);
      }
      stillOwned(savedLaunch, launchBefore);
      stillOwned(child, childBefore);
      stillOwned(close, closeBefore);
      stillOwned(witness, witnessBefore);
      stillOwned(closeWitness, closeWitnessBefore);
    } finally {
      fs.writeFileSync(child, originalChild);
      fs.writeFileSync(close, originalClose);
      fs.writeFileSync(closeWitness, originalCloseWitness);
      if (fs.existsSync(launch)) fs.unlinkSync(launch);
      fs.renameSync(savedLaunch, launch);
    }
    stillOwned(launch, launchBefore);

    try {
      for (const [label, closeFacts] of [
        ['out-of-range status', { status: 0x100000000, signal: null }],
        ['unknown signal', { status: null, signal: 'SIGBOGUS' }],
        ['simultaneous successful exit and signal', { status: 0, signal: 'SIGTERM' }]
      ]) {
        writeWitnessedClose({ ...closeValue, ...closeFacts });
        await blocked(/retired performance stage has no exact launch and close evidence/, `A physically witnessed close with ${label} cannot settle the journal.`);
        stillOwned(close, closeBefore);
        stillOwned(closeWitness, closeWitnessBefore);
        stillOwned(witness, witnessBefore);
      }
      writeWitnessedClose(closeValue);
      assert.deepEqual(fs.readFileSync(close), originalClose);
      assert.deepEqual(fs.readFileSync(closeWitness), originalCloseWitness);
    } finally {
      fs.writeFileSync(close, originalClose);
      fs.writeFileSync(closeWitness, originalCloseWitness);
    }

    require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
    const copy = f.save('private/bake-journal-transcript.txt', fs.readFileSync(journal));
    const { stateFile } = cloneDeclarationFixture(f, copy)();
    const declaration = path.dirname(f.file(stateFile));
    try {
      await blocked(/protected VOICE cloning reference/, 'A journal with newly protected VOICE bytes stays unopened.');
      stillOwned(owner, ownerBefore);
      stillOwned(close, closeBefore);
      stillOwned(witness, witnessBefore);
      stillOwned(closeWitness, closeWitnessBefore);
    } finally {
      fs.renameSync(declaration, f.file('private/retained-journal-voice-custody'));
      fs.rmdirSync(path.dirname(declaration));
    }

    const recovered = await adapter.run('bake', options);
    stillOwned(journal, original, 1n);
    assert.equal(fs.existsSync(first.pending), false);
    stillOwned(f.file(nativeReceipt), nativeBefore);
    assert.deepEqual(recovered.bakeReceipt, first.result.receipt);
    assert.equal(fs.readFileSync(f.file('bake-native-log'), 'utf8').trim(), 'author\nverify');
    return;
  }
  if (firstPublisherCase === 'close only') {
    const first = await interruptedBake('first-completed-close', { ...options, 'rig-review': review.path }, 'closed');
    const close = f.file(first.recordPath), witness = close.replace(/\.json$/, '-publication.json');
    const stat = fs.statSync(close, { bigint: true });
    const native = fs.statSync(f.file(nativeReceipt), { bigint: true });
    assert.equal(stat.nlink, 1n);
    const witnessStat = fs.statSync(witness, { bigint: true });
    assert.ok(witnessStat.isFile());
    const originalOwner = JSON.parse(fs.readFileSync(path.join(path.dirname(close), 'owner.json')));
    assert.equal(originalOwner.schemaVersion, 'hephaera-performance-operation-owner/v2');
    assert.ok(!fs.existsSync(path.join(path.dirname(close), 'stage-result-publication.json')));
    const held = close + '.retained', heldWitness = witness + '.retained';
    fs.renameSync(close, held);
    fs.copyFileSync(held, close);
    const foreign = fs.statSync(close, { bigint: true });
    assert.notEqual(foreign.ino, stat.ino);
    assert.equal(foreign.nlink, 1n);
    assert.deepEqual(fs.readFileSync(close), fs.readFileSync(held));
    let closeReads = 0, nativeLaunches = 0;
    const unopened = monitorPathReads(t, file => {
      if (file === close || file === held) closeReads++;
    });
    const blockedAdapter = createAdapter({ metadata: { verified: () => metadata }, execute: (...args) => {
      nativeLaunches++;
      return executePerformanceNative(...args);
    } });
    async function blocked(reason) {
      await assert.rejects(blockedAdapter.run('bake', options), reason);
      assert.equal(closeReads, 0, 'The foreign and original close bodies must remain unopened.');
      assert.equal(nativeLaunches, 0);
      assert.equal(fs.statSync(close, { bigint: true }).ino, foreign.ino);
      assert.equal(fs.statSync(held, { bigint: true }).ino, stat.ino);
      assert.equal(fs.statSync(f.file(nativeReceipt), { bigint: true }).ino, native.ino);
      assert.equal(fs.readFileSync(f.file('bake-native-log'), 'utf8').trim(), 'author');
      assert.ok(!fs.existsSync(f.file(hostReceipt)));
    }
    try {
      await blocked(/settled performance stage result does not match.*closed\.json/);
      fs.renameSync(witness, heldWitness);
      try {
        assert.ok(!fs.existsSync(witness));
        assert.equal(fs.statSync(heldWitness, { bigint: true }).ino, witnessStat.ino);
        await blocked(/exact native close publication witness is missing.*closed-publication\.json/);
        assert.ok(!fs.existsSync(witness));
      } finally { fs.renameSync(heldWitness, witness); }
    } finally {
      unopened();
      fs.unlinkSync(close);
      fs.renameSync(held, close);
    }
    const recovered = await adapter.run('bake', options);
    assert.deepEqual(recovered.bakeReceipt, first.bakeEnvelope.data.bakeReceipt);
    assert.equal(fs.statSync(close, { bigint: true }).ino, stat.ino);
    assert.equal(fs.statSync(witness, { bigint: true }).ino, witnessStat.ino);
    assert.equal(fs.statSync(f.file(nativeReceipt), { bigint: true }).ino, native.ino);
    assert.equal(fs.readFileSync(f.file('bake-native-log'), 'utf8').trim(), 'author\nverify');

    // A first historical claim used the same linked owner record and exact
    // launch context, with a settled single-link close and no close witness.
    const historical = { ...f.scope, host: scope.host + '/historical-v1' };
    const folder = historical.host + '/native-operations', id = crypto.randomUUID(), oldAttempt = folder + '/attempt-' + id;
    const oldOwner = f.save(oldAttempt + '/owner.json', { ...originalOwner, schemaVersion: 'hephaera-performance-operation-owner/v1',
      id, sequence: 1, previous: null });
    fs.linkSync(f.file(oldOwner.path), f.file(folder + '/claim-000001.json'));
    const legacyEvent = event => ({ ...JSON.parse(fs.readFileSync(path.join(path.dirname(close), event + '.json'))),
      ownerSha256: oldOwner.sha256 });
    for (const event of ['launch', 'child']) f.save(oldAttempt + '/' + event + '.json', legacyEvent(event));
    const legacyClose = legacyEvent('closed'), legacyClosePath = oldAttempt + '/closed.json';
    f.save(legacyClosePath, { ...legacyClose, context: { ...legacyClose.context, sha256: '8'.repeat(64) } });
    assert.equal(nativeOwnership.describe(f.root, historical).state, 'unverified');
    f.save(legacyClosePath, legacyClose);
    const otherLegacyContext = f.save(oldAttempt + '/alternate-context.json', fs.readFileSync(f.file(legacyClose.context.path)));
    assert.equal(otherLegacyContext.sha256, legacyClose.context.sha256);
    for (const event of ['launch', 'child']) {
      const recordPath = oldAttempt + '/' + event + '.json';
      const originalEvent = legacyEvent(event);
      f.save(recordPath, { ...originalEvent, context: otherLegacyContext });
      assert.equal(nativeOwnership.describe(f.root, historical).state, 'unverified', `The historical close requires the exact ${event} context.`);
      f.save(recordPath, originalEvent);
    }
    assert.ok(!fs.existsSync(f.file(oldAttempt + '/closed-publication.json')));
    assert.equal(fs.statSync(f.file(oldOwner.path)).nlink, 2);
    assert.equal(fs.statSync(f.file(legacyClosePath)).nlink, 1);
    assert.equal(nativeOwnership.describe(f.root, historical).observation, 'observed-close');
    await nativeOwnership.run(f.root, historical, 'init', async ownership =>
      assert.deepEqual(ownership.predecessor, { operation: 'bake', observation: 'observed-close' }));
    return;
  }
  if (firstPublisherCase) {
    const first = await interruptedBake('first-author-publisher', { ...options, 'rig-review': review.path }, 'bake-result');
    const canonical = f.file(hostReceipt), native = f.file(nativeReceipt), publisher = publisherWitness();
    const close = path.join(path.dirname(publisher), 'closed.json');
    const before = fs.statSync(canonical, { bigint:true }), nativeBefore = fs.statSync(native, { bigint:true });
    const closeBytes = fs.readFileSync(close);
    const savedClose = f.file('first-authoring-close.json'), savedPublication = f.file('first-authoring-publication.json');
    const savedHost = f.file('first-host-receipt.json'), savedNative = f.file('first-native-receipt.json');
    assert.equal(before.nlink, 1n);
    fs.renameSync(close, savedClose);
    if (firstPublisherCase === 'missing receipts') {
      fs.renameSync(canonical, savedHost);
      fs.renameSync(native, savedNative);
      await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), /no exact retired successful result/);
      assert.ok(!fs.existsSync(canonical) && !fs.existsSync(native));
      fs.renameSync(savedHost, canonical);
      fs.renameSync(savedNative, native);
    } else {
      fs.renameSync(publisher, savedPublication);
      let publicationReads = 0;
      const unopened = monitorPathReads(t, file => {
        if (file === canonical) publicationReads++;
      });
      const blocked = async () => {
        const status = await adapter.run('status', options);
        assert.equal(status.stage, 'stale');
        assert.match(status.reason, /bake receipt is incomplete/);
        await assert.rejects(adapter.run('verify-package', options), /bake receipt is incomplete/);
        await assert.rejects(adapter.run('bake', options), /no exact retired publication witness/);
      };
      await blocked();
      fs.writeFileSync(close, JSON.stringify({ ...JSON.parse(closeBytes), status:1 }), { flag:'wx' });
      await blocked();
      fs.unlinkSync(close);
      unopened();
      assert.equal(publicationReads, 0, 'Unproved first-publication evidence must stay unread.');
      fs.renameSync(savedPublication, publisher);
    }
    fs.renameSync(savedClose, close);
    const adopted = await adapter.run('bake', options);
    assert.deepEqual(adopted.bakeReceipt, first.receipt);
    assert.equal(fs.statSync(canonical, { bigint:true }).ino, before.ino);
    assert.equal(fs.statSync(native, { bigint:true }).ino, nativeBefore.ino);
    assert.equal(fs.readFileSync(f.file('bake-native-log'), 'utf8').trim(), 'author');
    return;
  }
  const first = await interruptedBake('first', { ...options, 'rig-review': review.path }, 'closed-link');
  const original = identity(f.root, nativeReceipt);
  assert.equal(first.status, 0);
  assert.deepEqual(first.bakeEnvelope.data.bakeReceipt, original);
  const originalStat = fs.statSync(f.file(nativeReceipt), { bigint: true });
  const nativeLog = f.file('bake-native-log');
  const onlyAuthor = () => assert.equal(fs.readFileSync(nativeLog, 'utf8').trim(), 'author');
  const firstRecord = f.file(first.recordPath), savedPending = f.file('original-close-pending.json');
  assert.equal(fs.statSync(firstRecord).nlink, 2);
  fs.renameSync(first.pending, savedPending);
  fs.copyFileSync(firstRecord, first.pending);
  const stopWatch = monitorPathReads(t, file => {
    assert.ok(![firstRecord, first.pending, savedPending].includes(file), 'Unverified retirement aliases must stay unopened.');
  });
  await assert.rejects(adapter.run('bake', options), /does not match its retained publication/);
  onlyAuthor();
  stopWatch();
  fs.unlinkSync(first.pending);
  fs.renameSync(savedPending, first.pending);
  const savedNative = f.file('original-native-receipt');
  fs.renameSync(f.file(nativeReceipt), savedNative);
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), /exact native bake receipt is missing/);
  assert.equal(fs.statSync(firstRecord).nlink, 1);
  assert.equal(fs.existsSync(first.pending), false);
  const firstClose = f.file(first.recordPath), originalClose = fs.readFileSync(firstClose);
  const alteredClose = /settled performance stage result does not match.*closed\.json/;
  const unprovenClose = JSON.parse(originalClose);
  delete unprovenClose.bakeEnvelope;
  fs.writeFileSync(firstClose, JSON.stringify(unprovenClose));
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), alteredClose);
  delete unprovenClose.pid;
  fs.writeFileSync(firstClose, JSON.stringify(unprovenClose));
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), alteredClose);
  unprovenClose.pid = JSON.parse(originalClose).pid;
  delete unprovenClose.signal;
  fs.writeFileSync(firstClose, JSON.stringify(unprovenClose));
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), alteredClose);
  for (const impossible of [{ status:0x100000000, signal:null }, { status:null, signal:'SIGBOGUS' }]) {
    fs.writeFileSync(firstClose, JSON.stringify({ ...unprovenClose, ...impossible }));
    await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), alteredClose);
    onlyAuthor();
  }
  const displacedClose = f.file('original-closed-event.json');
  fs.writeFileSync(firstClose, originalClose);
  fs.renameSync(firstClose, displacedClose);
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }), /no exact launch and close evidence/);
  fs.renameSync(displacedClose, firstClose);
  assert.ok(!fs.existsSync(f.file(nativeReceipt)) && !fs.existsSync(f.file(hostReceipt)));
  onlyAuthor();
  fs.renameSync(savedNative, f.file(nativeReceipt));

  const composition = f.file(composed.composition.path), retainedComposition = f.file('original-composition.json');
  const unrelated = f.save('private/alternate-composition.json', fs.readFileSync(composition));
  const unopened = monitorPathReads(t, file => {
    assert.ok(!fs.existsSync(retainedComposition) || ![composition, f.file(unrelated.path)].includes(file),
      'A multiply linked composition receipt must stay unopened.');
  });
  const substituteComposition = () => {
    fs.renameSync(composition, retainedComposition);
    fs.linkSync(f.file(unrelated.path), composition);
  };
  const restoreComposition = () => {
    fs.unlinkSync(composition);
    fs.renameSync(retainedComposition, composition);
  };
  substituteComposition();
  await assert.rejects(adapter.run('bake', options), /single.link/);
  onlyAuthor();
  restoreComposition();
  const lateComposition = createAdapter({ metadata: { verified: () => metadata }, execute: (...args) => {
    substituteComposition();
    return executePerformanceNative(...args);
  } });
  await assert.rejects(lateComposition.run('bake', options), /single.link/);
  onlyAuthor();
  restoreComposition();
  unopened();

  const bindings = read(f.root, original).authoredBindings;
  const bytes = fs.readFileSync(f.file(bindings.path));
  fs.writeFileSync(f.file(bindings.path), Buffer.alloc(bytes.length, 0x20));
  await assert.rejects(adapter.run('bake', options), /input changed/);
  onlyAuthor();
  fs.writeFileSync(f.file(bindings.path), bytes);
  const second = await interruptedBake('second', options);
  assert.deepEqual(second.bakeEnvelope.data.bakeReceipt, original);
  const launch = f.file(path.posix.dirname(first.recordPath) + '/launch.json'), savedLaunch = f.file('original-bake-launch.json');
  f.save('hold-native-verification', 'pause before returning native results');
  const verifying = adapter.run('bake', options);
  const failedVerification = assert.rejects(verifying, /original bake owner or launch changed|stage evidence changed/);
  await waitUntil(() => fs.existsSync(f.file('native-verification-entered')), 'the verify-only native bake');
  fs.renameSync(launch, savedLaunch);
  f.save('resume-native-verification', 'return native results');
  await failedVerification;
  assert.ok(!fs.existsSync(f.file(hostReceipt)));
  assert.equal(fs.statSync(f.file(nativeReceipt), { bigint: true }).ino, originalStat.ino);
  fs.renameSync(savedLaunch, launch);
  fs.unlinkSync(f.file('hold-native-verification'));
  const savedHostComposition = f.file('prior-host-composition.json');
  fs.renameSync(hostComposition, savedHostComposition);
  await assert.rejects(adapter.run('bake', options), /does not match its retained publication.*composition-result\.json/);
  fs.renameSync(savedHostComposition, hostComposition);
  const unsettled = await interruptedBake('stage-result', options, 'bake-result');
  assert.deepEqual(unsettled.receipt, original);
  const canonical = f.file(hostReceipt), saved = f.file('original-stage-receipt.json');
  const stat = fs.statSync(canonical, { bigint: true });
  assert.equal(stat.nlink, 1n);
  const witnessFile = publisherWitness();
  const originalWitness = fs.readFileSync(witnessFile);
  const publisherPid = JSON.parse(fs.readFileSync(path.join(path.dirname(witnessFile), 'owner.json'), 'utf8')).pid;

  const savedWitness = f.file('original-stage-publication.json');
  const publisherClose = path.join(path.dirname(witnessFile), 'closed.json'), savedPublisherClose = f.file('original-publisher-close.json');
  fs.renameSync(witnessFile, savedWitness);
  fs.renameSync(publisherClose, savedPublisherClose);
  let unsettledReads = 0;
  const unopenedStage = monitorPathReads(t, file => {
    if (file === canonical) unsettledReads++;
  });
  await assert.rejects(adapter.run('bake', options), /no exact retired publication witness/);
  await assert.rejects(adapter.run('verify-package', options), /bake receipt is incomplete/);
  fs.renameSync(savedPublisherClose, publisherClose);
  await assert.rejects(adapter.run('bake', options), /no exact retired publication witness/);
  unopenedStage();
  assert.equal(unsettledReads, 0, 'An unsettled host receipt without its witness must stay unread.');
  fs.renameSync(savedWitness, witnessFile);
  const incomplete = JSON.parse(originalWitness);
  delete incomplete.bakeEvidence.composition.curves;
  fs.writeFileSync(witnessFile, JSON.stringify(incomplete));
  await assert.rejects(adapter.run('bake', options), /retained bake composition witness/);
  fs.writeFileSync(witnessFile, originalWitness);

  const originalLaunch = fs.readFileSync(launch);
  const changedLaunch = { ...JSON.parse(originalLaunch), stageBuild: 'a'.repeat(64) };
  fs.writeFileSync(launch, JSON.stringify(changedLaunch));
  await assert.rejects(adapter.run('bake', options), /retained original owner, launch or composition witness/);
  assert.equal(fs.statSync(canonical, { bigint: true }).ino, stat.ino);
  fs.writeFileSync(launch, originalLaunch);
  const originalComposition = fs.readFileSync(composition);
  fs.writeFileSync(composition, JSON.stringify({ ...JSON.parse(originalComposition), channels: 2 }));
  await assert.rejects(adapter.run('bake', options), /input changed: .*composition\/receipt\.json/);
  assert.equal(fs.statSync(canonical, { bigint: true }).ino, stat.ino);
  fs.writeFileSync(composition, originalComposition);

  fs.renameSync(canonical, saved);
  fs.copyFileSync(saved, canonical);
  assert.notEqual(fs.statSync(canonical, { bigint: true }).ino, stat.ino);
  let opens = 0;
  const spy = monitorPathReads(t, file => {
    if (file === canonical || file === f.file(nativeReceipt)) opens++;
  });
  const status = await adapter.run('status', options);
  assert.equal(status.stage, 'stale');
  assert.match(status.reason, /bake receipt is incomplete/);
  for (const operation of ['verify-package', 'validate'])
    await assert.rejects(adapter.run(operation, options), /bake receipt is incomplete/);
  await assert.rejects(adapter.run('bake', options), /does not match its retained publication/);
  assert.equal(opens, 0);
  assert.equal(fs.readFileSync(nativeLog, 'utf8').trim().split('\n').length, 4);
  spy();
  fs.unlinkSync(canonical);
  fs.renameSync(saved, canonical);
  const originalOwner = f.file(path.posix.dirname(first.recordPath) + '/owner.json');
  const originalPid = JSON.parse(fs.readFileSync(originalOwner, 'utf8')).pid;
  const finished = await interruptedBake('finished', options, 'finished-link', [originalPid, publisherPid]);
  assert.equal(finished.outcome, 'completed');
  assert.equal(fs.statSync(f.file(finished.recordPath)).nlink, 2);
  const recovered = await adapter.run('verify-package', options);
  assert.equal(fs.statSync(f.file(finished.recordPath)).nlink, 1);
  assert.equal(fs.existsSync(finished.pending), false);
  assert.deepEqual(recovered.bakeReceipt, original);
  assert.equal(fs.statSync(canonical, { bigint: true }).ino, stat.ino);
  assert.equal(fs.statSync(f.file(nativeReceipt), { bigint: true }).ino, originalStat.ino);
  assert.equal(fs.statSync(f.file(nativeReceipt), { bigint: true }).mtimeNs, originalStat.mtimeNs);
  assert.deepEqual(read(f.root, hostReceipt).receipt, original);
  const nativeOperations = ['author', 'verify', 'verify', 'verify', 'verify'];
  assert.deepEqual(fs.readFileSync(nativeLog, 'utf8').trim().split('\n'), nativeOperations);

  const statReceipt = fs.lstatSync;
  let displaced = false;
  const removeReceipts = () => {
    fs.renameSync(canonical, saved);
    fs.renameSync(f.file(nativeReceipt), savedNative);
    displaced = true;
  };
  const restoreReceipts = () => {
    assert.ok(displaced && !fs.existsSync(canonical) && !fs.existsSync(f.file(nativeReceipt)));
    assert.deepEqual(fs.readFileSync(nativeLog, 'utf8').trim().split('\n'), nativeOperations);
    fs.renameSync(saved, canonical);
    fs.renameSync(savedNative, f.file(nativeReceipt));
    displaced = false;
  };
  const receiptLookup = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const found = statReceipt(file, ...args);
    if (file === canonical && found?.isFile() && !displaced) removeReceipts();
    return found;
  });
  await assert.rejects(adapter.run('bake', { ...options, 'rig-review': review.path }),
    /(?:ENOENT|settled performance stage result does not match its retained publication).*bake-result\.json/);
  receiptLookup.mock.restore();
  restoreReceipts();
  const lateReceiptLoss = createAdapter({ metadata: { verified: () => metadata }, execute: (...args) => {
    removeReceipts();
    return executePerformanceNative(...args);
  } });
  await assert.rejects(lateReceiptLoss.run('bake', { ...options, 'rig-review': review.path }),
    /ENOENT.*bake-receipt\.json|retained bake changed/);
  restoreReceipts();
  fs.renameSync(canonical, saved);
  fs.copyFileSync(saved, canonical);
  const noSettledOpen = monitorPathReads(t, file => {
    assert.notEqual(file, canonical, 'A foreign completed stage result must stay unopened.');
  });
  assert.match((await adapter.run('status', options)).reason, /settled performance stage result does not match/);
  await assert.rejects(adapter.run('verify-package', options), /settled performance stage result does not match/);
  noSettledOpen();
  assert.deepEqual(fs.readFileSync(nativeLog, 'utf8').trim().split('\n'), nativeOperations);
}

test('interrupted bake retries verify the exact completed native bake without authoring again', t => interruptedBakeFixture(t));
test('interrupted bake retries settle an exact linked publication journal', t => interruptedBakeFixture(t, 'linked journal'));
test('interrupted bake retries require the exact completed close before any stage publication', t => interruptedBakeFixture(t, 'close only'));
test('interrupted bake retries fence a first publisher without close or publication evidence',
  t => interruptedBakeFixture(t, 'missing proofs'));
test('interrupted bake retries fence missing first receipts while the publisher witness survives',
  t => interruptedBakeFixture(t, 'missing receipts'));

test('a terminated performance host leaves a live native owner protected and admits retry after it exits', async t => {
  const f = fixture(t);
  await f.init();
  const metadata = { executable: process.execPath, pinned: { revision, apiVersion: 2, resourceCatalogSha256 },
    capability: { apiVersions: [2], performance: { schemaVersions: { request: 'bubo-performance-request/v1' },
      operations: ['compose'], backends: [] } } };
  const composeOptions = { root: f.root, manifest: scope.manifest };
  const release = f.file('release-native');
  f.save('model-to-performance', `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const [operation, ...args] = process.argv.slice(2);
const workflow = 'model-to-performance';
const flags = Object.fromEntries(Array.from({length: args.length / 2}, (_, i) => args.slice(i * 2, i * 2 + 2)));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), request = JSON.parse(requestBytes);
const folder = path.posix.dirname(request.manifest.path) + '/composition';
fs.mkdirSync(folder, { recursive: true });
function durable(name, contents) {
  const file = folder + '/' + name;
  if (!fs.existsSync(file)) fs.writeFileSync(file, contents, { flag: 'wx' });
  else if (fs.readFileSync(file, 'utf8') !== contents) throw Error('Retained native output changed.');
  return { path: file, sha256: hash(fs.readFileSync(file)) };
}
const curves = durable('curves.json', '{"schemaVersion":"bubo-face-curves/v1"}');
const composition = durable('receipt.json', '{"schemaVersion":"bubo-performance-composition/v1"}');
const result = { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation,
  requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(fs.readFileSync(flags['--host-context'])),
  status: 'succeeded', data: { manifest: request.manifest, stage: 'composed', valid: true, curves, composition } };
process.stdout.on('error', () => process.exit(0));
function done() { process.stdout.write(JSON.stringify(result)); }
if (fs.existsSync('release-native')) done();
else {
  fs.writeFileSync('native-running.json', JSON.stringify({ pid: process.pid }), { flag: 'wx' });
  const timer = setInterval(() => {
    if (fs.existsSync('release-native')) { clearInterval(timer); done(); }
  }, 20);
  setTimeout(() => process.exit(2), 20000).unref();
}
`);
  const script = f.save('test-host.cjs', `
const { createAdapter } = require(${JSON.stringify(require.resolve('../commands/lib/bubo-performance-adapter.cjs'))});
const adapter = createAdapter({ metadata: { verified: () => (${JSON.stringify(metadata)}) } });
adapter.run('compose', ${JSON.stringify(composeOptions)}).catch(error => { console.error(error); process.exitCode = 1; });
`);
  const host = startTestHost(f.root, f.file(script.path));
  t.after(async () => {
    if (fs.existsSync(f.root) && !fs.existsSync(release)) fs.writeFileSync(release, '');
    if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
    await host.closed;
  });
  const active = await waitUntil(async () => {
    const status = await f.later('status');
    if (host.child.exitCode !== null) assert.fail(host.errors);
    return fs.existsSync(f.file('native-running.json')) && status.nativeOperation?.operation === 'compose' && status.nativeOperation;
  }, 'the committed running native command');
  assert.equal(active.state, 'active-host');
  const child = read(f.root, 'native-running.json').pid;
  await waitUntil(() => fs.existsSync(f.file(active.attempt + '/child.json')), 'the native child ownership receipt');
  assert.doesNotThrow(() => process.kill(child, 0));
  const adapter = createAdapter({ metadata: { verified: () => metadata } });
  await assert.rejects(adapter.run('compose', composeOptions), /active-host/);
  assert.ok(host.child.kill('SIGKILL'));
  await host.exited;
  const orphan = (await f.later('status')).nativeOperation;
  assert.equal(orphan.nativePid, child);
  if (process.platform === 'linux') assert.equal(orphan.state, 'active-native');
  if (orphan.state === 'active-native') await assert.rejects(adapter.run('compose', composeOptions), /active-native/);
  else {
    // A container or Windows job can retire a child when its ancestor dies.
    assert.equal(orphan.state, 'recoverable');
    assert.equal(orphan.observation, 'native-process-exited');
  }
  const outputs = ['curves.json', 'receipt.json'].map(name => identity(f.root, scope.output + '/composition/' + name));
  const originalTimes = outputs.map(ref => fs.statSync(f.file(ref.path), { bigint: true }).mtimeNs);
  fs.writeFileSync(release, '', { flag: 'wx' });
  const recovered = await waitUntil(async () => {
    const state = (await f.later('status')).nativeOperation;
    return state?.state === 'recoverable' && state;
  }, 'the previously native process to exit');
  assert.equal(recovered.observation, 'native-process-exited');
  assert.equal(fs.existsSync(f.file(active.attempt + '/finished.json')), false);
  const result = await adapter.run('compose', composeOptions);
  assert.deepEqual([result.curves, result.composition], outputs);
  assert.deepEqual(outputs.map(ref => fs.statSync(f.file(ref.path), { bigint: true }).mtimeNs), originalTimes);
  const completed = await f.later('status');
  assert.equal(completed.stage, 'composed');
  assert.equal(completed.nativeOperation.state, 'completed');
  assert.notEqual(completed.nativeOperation.attempt, active.attempt);
  const owner = JSON.parse(fs.readFileSync(f.file(completed.nativeOperation.attempt + '/owner.json'), 'utf8'));
  assert.equal(owner.previous.observation, 'native-process-exited');
  const close = read(f.root, completed.nativeOperation.attempt + '/closed.json');
  assert.equal(close.state, 'started');
  assert.equal(close.status, 0);
  assert.equal(close.pid, read(f.root, completed.nativeOperation.attempt + '/child.json').pid);
  assert.equal(read(f.root, active.attempt + '/child.json').pid, child);
  assert.equal(fs.readdirSync(f.file(operationFolder)).filter(name => name.startsWith('claim-')).length, 3);
});

test('native ownership rejects a claim with a private alias before opening the file', async t => {
  const f = fixture(t);
  const { describe } = require('../commands/lib/performance-ownership.cjs');
  const source = f.save('private/voice-reference.json', { private: true });
  const claim = f.file(operationFolder + '/claim-000001.json');
  const impostor = f.file(operationFolder + '/attempt-00000000-0000-0000-0000-000000000001');
  fs.mkdirSync(impostor, { recursive: true });
  fs.linkSync(f.file(source.path), claim);
  fs.writeFileSync(path.join(impostor, 'owner.json'), '{}');
  let attempts = 0;
  const spy = monitorPathReads(t, file => {
    if (file === claim) attempts++;
  });
  try {
    assert.equal(describe(f.root, scope).state, 'unverified');
    assert.equal(attempts, 0);
  } finally { spy(); }
});

test('native ownership checks a long claim history without rescanning every origin', t => {
  const f = fixture(t);
  const { requireSettledInitialization } = require('../commands/lib/performance-ownership.cjs');
  const count = 40;
  let previous = null;
  for (let sequence = 1; sequence <= count; sequence++) {
    const id = '00000000-0000-4000-8000-' + String(sequence).padStart(12, '0');
    const claim = f.save(`${operationFolder}/attempt-${id}/owner.json`, {
      schemaVersion: 'hephaera-performance-operation-owner/v2', sequence, id,
      host: 'fixture-host', pid: 1, createdAt: '2026-01-01T00:00:00Z', operation: 'compose',
      manifest: scope.manifest, previous
    });
    fs.linkSync(f.file(claim.path), f.file(`${operationFolder}/claim-${String(sequence).padStart(6, '0')}.json`));
    previous = { sha256: claim.sha256, observation: 'completed' };
  }
  const lstat = fs.lstatSync;
  let inspections = 0;
  const monitor = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file) === 'owner.json') inspections++;
    return lstat(file, ...args);
  });
  try {
    assert.equal(requireSettledInitialization(f.root, scope), scope.host + '/init-result.json');
    assert.ok(inspections <= 12 * count, `Inspected origin files ${inspections} times for ${count} claims.`);
  } finally { monitor.mock.restore(); }

  const folder = f.file(operationFolder), opendir = fs.opendirSync;
  const firstOrigin = f.file(operationFolder + '/attempt-00000000-0000-4000-8000-000000000001/owner.json');
  const firstClaim = f.file(operationFolder + '/claim-000001.json');
  const earlierOrigin = f.save(operationFolder + '/attempt-00000000-0000-4000-8000-000000000000/owner.json', {});
  const staleOrigin = f.file(earlierOrigin.path);
  const laterOrigin = f.save(operationFolder + '/attempt-00000000-0000-4000-8000-000000000099/owner.json', {});
  const unreadableOrigin = f.file(laterOrigin.path);
  const order = t.mock.method(fs, 'opendirSync', (file, ...args) => {
    const dir = opendir(file, ...args);
    if (file !== folder) return dir;
    const entries = [];
    try {
      for (let entry; (entry = dir.readSync()) !== null;) entries.push(entry);
    } finally { dir.closeSync(); }
    const sorted = entries.sort((left, right) => left.name.localeCompare(right.name)).values();
    return { readSync: () => sorted.next().value ?? null, closeSync() {} };
  });
  let observedOrigin = false, changedTime = false, denied = false;
  const updateTime = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (args[0]?.bigint && file === firstOrigin) observedOrigin = true;
    if (args[0]?.bigint && file === unreadableOrigin) {
      denied = true;
      throw Object.assign(new Error('Fixture origin read denied.'), { code: 'EACCES' });
    }
    if (args[0]?.bigint && file === firstClaim && !changedTime) {
      assert.equal(observedOrigin, true);
      const older = new Date('2020-01-01T00:00:00Z');
      fs.utimesSync(firstOrigin, older, older);
      changedTime = true;
    }
    return lstat(file, ...args);
  });
  try {
    assert.equal(requireSettledInitialization(f.root, scope), scope.host + '/init-result.json');
    assert.equal(changedTime, true);
    assert.equal(denied, true);
  } finally {
    updateTime.mock.restore();
  }

  let staleNameObserved = false;
  const changedOrigin = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (args[0]?.bigint && file === staleOrigin && !staleNameObserved) {
      staleNameObserved = true;
      return lstat(firstOrigin, ...args);
    }
    return lstat(file, ...args);
  });
  try {
    assert.equal(requireSettledInitialization(f.root, scope), scope.host + '/init-result.json');
    assert.equal(staleNameObserved, true);
  } finally { changedOrigin.mock.restore(); }

  const suffixError = Object.assign(new Error('Fixture later origin denied.'), { code: 'EACCES' });
  const prefixError = Object.assign(new Error('Fixture earlier origin read error.'), { code: 'EIO' });
  let suffixDenied = false, prefixDenied = false;
  const failures = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (args[0]?.bigint && file === firstClaim) {
      const older = new Date('2019-01-01T00:00:00Z');
      fs.utimesSync(firstOrigin, older, older);
    }
    if (args[0]?.bigint && file === unreadableOrigin) {
      suffixDenied = true;
      throw suffixError;
    }
    if (args[0]?.bigint && suffixDenied && file === firstOrigin) {
      prefixDenied = true;
      throw prefixError;
    }
    return lstat(file, ...args);
  });
  try {
    assert.throws(() => requireSettledInitialization(f.root, scope), error => error === prefixError);
    assert.equal(suffixDenied, true);
    assert.equal(prefixDenied, true);
  } finally {
    failures.mock.restore();
    order.mock.restore();
  }
});

test('interrupted launch without a known child stays indeterminate and keeps its history', async t => {
  const f = fixture(t);
  await f.init();
  const selected = { ...scope };
  const dispatch = scope.host + '/dispatch/ambiguous';
  const request = f.save(dispatch + '/request.json', { fixture: true });
  const context = f.save(dispatch + '/context.json', { fixture: true });
  const script = f.save('interrupted-launch.cjs', `
const { run } = require(${JSON.stringify(require.resolve('../commands/lib/performance-ownership.cjs'))});
run(process.cwd(), ${JSON.stringify(selected)}, 'compose', owner => {
  owner.beforeLaunch(${JSON.stringify({ contextFile: context.path, hostContextSha256: context.sha256 })},
    ${JSON.stringify(request)}, ${JSON.stringify(dispatch)});
  return new Promise(() => setInterval(() => {}, 1000));
}).catch(error => { console.error(error); process.exitCode = 1; });
`);
  const host = startTestHost(f.root, f.file(script.path));
  t.after(async () => {
    if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL');
    await host.closed;
  });
  const active = await waitUntil(async () => {
    const status = (await f.later('status')).nativeOperation;
    if (host.child.exitCode !== null) assert.fail(host.errors);
    return status?.state === 'active-host' && fs.existsSync(f.file(status.attempt + '/launch.json')) && status;
  }, 'the durable launch with no child identity');
  assert.ok(host.child.kill('SIGKILL'));
  await host.closed;
  assert.equal((await f.later('status')).nativeOperation.state, 'unverified-native-launch');
  await assert.rejects(f.later('compose'), /unverified-native-launch/);
  assert.equal(fs.existsSync(f.file(active.attempt + '/launch.json')), true);
  assert.equal(fs.readdirSync(f.file(operationFolder)).filter(name => name.startsWith('claim-')).length, 2);
});

test('old compatibility pin provides diagnostics and never launches or reserves a version', async t => {
  const f = fixture(t, {}, false);
  const diagnostic = await f.native.doctor({ root: f.root });
  assert.match(diagnostic.blocker, /lacks MODEL_TO_PERFORMANCE/);
  assert.equal(diagnostic.gpuProbed, false);
  assert.equal(diagnostic.installation, false);
  await assert.rejects(f.init(), /lacks MODEL_TO_PERFORMANCE/);
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
});

test('exact upstream acceptance, bare path rejection and the transition fence precede reservation', async t => {
  const f = fixture(t);
  const rights = f.save('models/path-rights.json', { ...read(f.root, f.briefValue.rights), evidence: f.evidence.path });
  f.save(f.brief.path, { ...f.briefValue, rights });
  await assert.rejects(f.init(), /persisted file identity/);
  const review = read(f.root, f.briefValue.acceptance.model);
  const rejected = f.save('models/new-upstream.json', { ...review, decision: 'rejected' });
  f.save(f.brief.path, { ...f.briefValue, acceptance: { model: rejected } });
  await assert.rejects(f.init(), /current exact upstream model acceptance/);
  f.save(f.brief.path, f.briefValue);
  f.save('.hephaera/.cache/STATE_TRANSITION.json', '{}');
  await assert.rejects(f.init(), /State transition blocks/);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
  assert.equal(f.calls.length, 0);
  assert.notEqual(scope.staging, locations('other-task', asset, version).staging);
});

test('model-use evidence rejects hard links before reading and rechecks immediately before native launch', async t => {
  let linkAtLaunch = false, launchLinkCreated = false, privateReference = true;
  const f = fixture(t, {}, true, () => {
    if (linkAtLaunch) makeLaunchLink();
  });
  const evidence = f.file(f.evidence.path), alias = f.file('models/evidence-alias.txt');
  function makeLaunchLink() {
    fs.linkSync(evidence, alias);
    launchLinkCreated = true;
  }
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  const { openSync, closeSync } = fs;
  const targets = new Set([evidence, alias]), evidenceDescriptors = new Set();
  let openEvidence = 0, launchOpens = 0, directReads = 0, descriptorReads = 0, linkAtOpen = false;
  monitorDescriptorReads(t, fd => {
    if ((linkAtOpen || launchLinkCreated) && evidenceDescriptors.has(fd)) descriptorReads++;
  }, file => {
    if (targets.has(file)) directReads++;
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const name = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
    if (typeof name !== 'string' || !targets.has(path.resolve(name))) return openSync(file, ...args);
    openEvidence++;
    if (launchLinkCreated) launchOpens++;
    if (linkAtOpen && !fs.existsSync(alias)) fs.linkSync(evidence, alias);
    const fd = openSync(file, ...args);
    evidenceDescriptors.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    evidenceDescriptors.delete(fd);
    return closeSync(fd);
  });
  t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    if (privateReference && ref.path === f.evidence.path) throw new Error('protected VOICE cloning reference');
    guard(root, ref);
  });

  const beforeLink = fs.openSync(evidence, 'r');
  try {
    makeLaunchLink();
    assert.ok(fs.readFileSync(beforeLink, 'utf8').length > 0);
    assert.ok(descriptorReads > 0, 'The monitor must detect a read on a descriptor opened before the hard link.');
  } finally {
    fs.closeSync(beforeLink);
    fs.unlinkSync(alias);
    launchLinkCreated = false;
  }
  assert.equal(evidenceDescriptors.size, 0);
  openEvidence = descriptorReads = 0;

  await assert.rejects(f.init(), /protected VOICE cloning reference/);
  assert.equal(openEvidence, 0);
  privateReference = false;
  fs.linkSync(evidence, alias);
  await assert.rejects(f.init(), /single.link/);
  assert.equal(openEvidence, 0);
  fs.unlinkSync(alias);
  linkAtOpen = true;
  await assert.rejects(f.init(), /single.link|changed before it could be read/);
  assert.equal(openEvidence, 1);
  assert.equal(descriptorReads, 0, 'Model-use evidence must stay unread after descriptor substitution.');
  assert.equal((await f.later('status')).stage, 'uninitialized');
  fs.unlinkSync(alias);

  linkAtOpen = false;
  linkAtLaunch = true;
  await assert.rejects(f.init(), /single.link/);
  assert.equal(launchLinkCreated, true);
  assert.equal(launchOpens, 0, 'The launch recheck must reject the linked evidence before opening it.');
  assert.equal(descriptorReads, 0, 'The launch recheck must reject the linked evidence before reading it.');
  assert.equal(f.calls.length, 0);
  assert.equal((await f.later('status')).stage, 'initialization-incomplete');
  assert.equal(directReads, 0, 'Model-use evidence must never be read directly by path.');
});

test('setup checks the selected Blender executable without writing state or launching work', async t => {
  const f = fixture(t);
  const source = f.save('models/smith.blend', 'synthetic Blender source');
  const authorization = f.save('models/rig-authoring.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const brief = f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization,
    correspondence:fixtureCorrespondence(f, source),
    blender: { path: f.file('tools/missing-blender'), sha256: '4'.repeat(64) } } });
  const doctor = await f.native.run('doctor', { root: f.root, brief: brief.path });
  assert.equal(doctor.blocker, null);
  const setup = await f.native.run('setup', { root: f.root, brief: brief.path });
  assert.equal(setup.schemaVersion, 'hephaera-performance-setup/v1');
  assert.deepEqual(setup.prerequisites.map(item => [item.stage, item.status]), [['runtime', 'capability-verified'], ['blender', 'blocked']]);
  assert.equal(setup.installation, false);
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.file(scope.host)), false);
});

test('same-length replacement dialogue still requires matching speech ancestry and runtime audio', t => {
  const f = fixture(t);
  const waveform = fixtureWav();
  const oldWave = f.save('inputs/original.wav', waveform);
  waveform.writeInt16LE(300, 44);
  const newWave = f.save('inputs/replacement.wav', waveform);
  const take = { output: newWave, language: 'english', playable: clock };
  const use = f.save('inputs/replacement-rights.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose, take,
    allowed: true, evidence: f.evidence });
  const track = f.save('inputs/speech.json', { ...f.trackValue, kind: 'speech' });
  const authorization = f.save('inputs/speech-grant.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'speech-animation', source: track, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const recipe = f.save('inputs/speech-recipe.json', { ...f.recipeValue, mode: 'generated', sources: [{ track, authorization }] });
  const receipt = { schemaVersion: 'bubo-performance-speech/v1', track, original: oldWave, clock, playableStart: '0', playableEnd: clock.length };
  let link = f.save('inputs/speech-ancestry.json', receipt);
  const brief = { ...f.briefValue, mode: 'generated', audio: { kind: 'recording', ...take, authorization: use }, recipe };
  const check = (value = brief) => admitBrief(f.root, f.save(f.brief.path, { ...value, speechAncestry: [link] }), { task, asset }, 'init');
  assert.throws(() => check(), /original WAV or playable interval/);
  link = f.save(link.path, { ...receipt, original: newWave });
  assert.throws(() => check(), /retained verified speech dispatch/);
  const reviewed = (source, original) => {
    const reviewer = 'fixture-speech-reviewer';
    const ancestry = { ...receipt, schemaVersion: 'hephaera-performance-speech-ancestry/v1', track: source, original,
      evidence: f.save('inputs/approved-articulation.txt', 'Synthetic imported timing evidence.') };
    return { ...ancestry, reviewer, modelReview: { schemaVersion: 'hephaera-model-review/v1',
      subject: importedSpeechSubject(ancestry), verdict: 'pass', summary: 'Synthetic timing test.', findings: [],
      reviewer: { id: reviewer, model: 'fixture', effort: 'high', mode: 'higher-effort' },
      workers: [{ id: 'fixture-speech-author', model: 'fixture', effort: 'medium' }] } };
  };
  link = f.save(link.path, reviewed(track, newWave));
  assert.equal(check().brief.mode, 'generated');
  const nativeTrack = f.save(scope.taskRoot + '/performance-inference/audio2face/attempts/' + 'a'.repeat(32) + '/speech-track.json',
    { ...f.trackValue, kind: 'speech' });
  const nativeGrant = f.save('inputs/native-grant.json', { ...read(f.root, authorization), source: nativeTrack });
  const nativeRecipe = f.save('inputs/native-recipe.json', { ...read(f.root, recipe), sources: [{ track:nativeTrack, authorization:nativeGrant }] });
  const imported = link;
  link = f.save('inputs/relabelled-native-speech.json', reviewed(nativeTrack, newWave));
  assert.throws(() => check({ ...brief, recipe: nativeRecipe }), /requires its retained verified speech dispatch/);
  link = imported;
  // An interrupted production worker can publish the native track before it
  // writes a receipt or the host persists its verified dispatch.
  assert.equal(fs.existsSync(f.file(path.posix.dirname(nativeTrack.path) + '/receipt.json')), false);
  assert.throws(() => check(), /requires its retained verified speech dispatch/);
  fs.unlinkSync(f.file(nativeTrack.path));
  const source = f.save('models/smith.blend', 'synthetic Blender source');
  const authoring = f.save('models/authoring-review.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
    purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  assert.throws(() => check({ ...brief, authoring: { source, authorization: authoring,
    blender: { path: f.file('tools/missing-blender'), sha256: '4'.repeat(64) } } }), /exact runtime audio binding/);
  f.save(scope.taskRoot + '/performance-inference-host/verified-speech/' + 'a'.repeat(32) + '.json',
    { schemaVersion: 'hephaera-performance-verified-speech/v1', track: nativeTrack });
  assert.throws(() => check(), /A private native track cannot serve as performance metadata/);
});

test('a canonical Audio2Face track stays unopened until its grant and original speech dispatch are verified', async t => {
  const f = fixture(t), producer = speechInference.locations('native-speech-producer');
  const attempt = producer.output + '/audio2face/attempts/' + 'a'.repeat(32);
  const track = f.save(attempt + '/speech-track.json', JSON.stringify({ ...f.trackValue, kind: 'speech' }) + '\n' + ' '.repeat(140000));
  const output = f.save('inputs/native-speech.wav', fixtureWav());
  const take = { output, language: 'english', playable: clock };
  const use = f.save('inputs/native-dialogue-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1', task,
    purpose, take, allowed: true, evidence: f.evidence });
  const grant = { schemaVersion: 'bubo-performance-input-authorization/v1', task, purpose: 'model-to-performance',
    scope: 'speech-animation', source: track, expiresAt: '2099-01-01T00:00:00Z', authorized: true };
  const authorization = f.save('inputs/native-speech-animation.json', grant);
  const mismatched = f.save('inputs/native-mismatched-authorization.json', { ...grant, scope: 'capture-retarget' });
  const model = f.save('tools/native-test-model/model.json', { fixture: 'model' });
  const installation = f.save('tools/native-fixture-installation.json', {
    schemaVersion: 'bubo-audio2face-installation/v1', profile: 'regression', modelId: 'fixture', files: [model] });
  const analysisGrant = f.save('inputs/producer-analysis.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task: producer.task, purpose: 'model-to-performance', scope: 'speech-analysis', source: output,
    authorized: true, expiresAt: '2098-01-01T00:00:00Z' });
  const producerTerms = f.save('inputs/producer-terms.json', { schemaVersion: 'bubo-audio2face-terms/v1', task: producer.task,
    purpose: 'local-audio2face-inference', modelId: 'fixture', installation, maximumAttempts: 1,
    authorized: true, expiresAt: '2097-01-01T00:00:00Z' });
  const speech = { wav: output, installation, map: f.save('tools/native-fixture-map.json', {}),
    authorization: analysisGrant, terms: producerTerms, clock, playableStart: '0', playableEnd: clock.length };
  const receipt = f.save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-speech/v1',
    backend: 'audio2face-3d-regression', track, original: output, installation, map: speech.map, authorization: analysisGrant, terms: producerTerms,
    clock, playableStart: '0', playableEnd: clock.length });
  const pinned = { apiVersion: 2, revision, resourceCatalogSha256 };
  const requestId = 'perf-76449251-c47e-4578-a2e3-e769d11917d0';
  const directory = producer.host + '/dispatch/' + requestId;
  const request = f.save(directory + '/request.json', { schemaVersion: 'bubo-performance-request/v1',
    requestId, operation: 'speech', speech });
  const context = f.save(directory + '/host-context.json', { schemaVersion: 'bubo-host-context/v1', task: producer.task, projectRoot: f.root,
    roots: { state: producer.output, mediaState: speechInference.MEDIA_STATE }, policy: { pipeline: 'LOCAL' },
    references: [...[request, output, installation, speech.map].map(ref => ({ ...ref, kind: 'input' })),
      ...[analysisGrant, producerTerms].map(ref => ({ ...ref, kind: 'rights' }))] });
  const result = f.save(directory + '/speech-result.json', { requestId, operation: 'speech',
    stage: 'inferred-track', evidence: receipt, track, pinned, qualified: false });
  const originalBytes = new Map([receipt, request, context, result].map(ref => [ref.path, fs.readFileSync(f.file(ref.path))]));
  function retainEvidence(nativeReceipt, nativeRequest, nativeContext, nativeResult) {
    speechInference.retainSpeech((_root, name, value) => f.save(name, value), f.root,
      { evidence: nativeReceipt, track }, { requestId, requestRef: nativeRequest },
      { contextFile: nativeContext.path, hostContextSha256: nativeContext.sha256 }, pinned, nativeResult);
  }
  function updateBrief(auth, ancestry = [receipt], selectedTrack = track) {
    const recipe = f.save('inputs/receiving-native-speech-recipe.json', { ...f.recipeValue, mode: 'generated',
      sources: [{ track: selectedTrack, authorization: auth }] });
    f.save(f.brief.path, { ...f.briefValue, mode: 'generated', recipe, speechAncestry: ancestry,
      audio: { kind: 'recording', ...take, authorization: use } });
  }

  const copy = f.save('inputs/copied-native-speech.json', fs.readFileSync(f.file(track.path)));
  const copiedRig = f.save('inputs/copied-native-speech-as-rig.json', fs.readFileSync(f.file(track.path)));
  const copyGrant = f.save('inputs/copied-native-speech-use.json', { ...grant, source: copy });
  const copyCaptureGrant = f.save('inputs/copied-native-speech-capture-use.json', { ...grant, source: copy, scope: 'capture-retarget' });
  const trackFile = f.file(track.path), candidates = [trackFile, f.file(copy.path), f.file(copiedRig.path)];
  const signatures = candidates.map(file => fs.statSync(file, { bigint: true }));
  const producerFiles = [receipt, output, model, speech.map].map(ref => f.file(ref.path));
  const producerSignatures = producerFiles.map(file => fs.statSync(file, { bigint: true }));
  let protectProducerInputs = false, protectSelectedTrack = true;
  const opened = [], directReads = [], descriptorReads = [];
  const isProtectedPath = file => (file !== trackFile || protectSelectedTrack) && candidates.includes(file)
    || protectProducerInputs && producerFiles.includes(file);
  monitorPathReads(t, file => { if (isProtectedPath(file)) opened.push(file); });
  monitorDescriptorReads(t, fd => {
    const state = fs.fstatSync(fd, { bigint: true });
    const protectedTracks = protectSelectedTrack ? signatures : signatures.slice(1);
    if ((protectProducerInputs ? [...protectedTracks, ...producerSignatures] : protectedTracks)
      .some(physical => state.dev === physical.dev && state.ino === physical.ino)) descriptorReads.push(fd);
  }, file => { if (isProtectedPath(file)) directReads.push(file); });
  async function expectUnread(diagnostic) {
    opened.length = descriptorReads.length = directReads.length = 0;
    await assert.rejects(f.init(), diagnostic);
    assert.deepEqual(opened, [], 'rejected grant or dispatch must stay unopened');
    assert.deepEqual(descriptorReads, [], 'rejected grant or dispatch must yield no descriptor reads');
    assert.deepEqual(directReads, [], 'rejected grant or dispatch must yield no direct path reads');
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
  }
  await rejectUnread(authorization, /requires its retained verified speech dispatch/, []);
  await rejectUnread(authorization, /no retained verified speech dispatch/);

  retainEvidence(receipt, request, context, result);
  await rejectUnread(undefined, /Audio2Face attempt track requires a current speech-animation grant/);
  await rejectUnread(mismatched, /Audio2Face attempt track requires a current speech-animation grant/);
  await rejectUnread(track, /A private native track cannot serve as a track-use grant/);
  await rejectUnread(copyGrant, /verified speech dispatch at the exact native path/, [receipt], copy);
  await rejectUnread(copyCaptureGrant, /verified speech dispatch at the exact native path/, [], copy);
  await rejectUnread(undefined, /verified speech dispatch at the exact native path/, [], copy);
  const directedBrief = f.save(f.brief.path, f.briefValue);
  assert.equal(admitBrief(f.root, directedBrief, { task, asset }, 'init').brief.mode, 'directed');
  for (const rig of [copy, copiedRig]) {
    const recipe = f.save('inputs/native-track-as-rig-recipe.json', { ...f.recipeValue, rig });
    f.save(f.brief.path, { ...f.briefValue, recipe });
    await expectUnread(/A private native track cannot serve as performance metadata/);
  }
  const modelUse = read(f.root, f.briefValue.rights);
  const privateMetadata = /A private native track cannot serve as performance metadata/;
  for (const source of [track, copy]) {
    f.save(f.brief.path, { ...f.briefValue, recipe: source });
    await expectUnread(privateMetadata);
    const rights = f.save('inputs/native-track-as-model-rights-support.json', { ...modelUse, evidence: source });
    f.save(f.brief.path, { ...f.briefValue, rights });
    await expectUnread(privateMetadata);
    f.save(f.brief.path, { ...f.briefValue, direction: source });
    await expectUnread(privateMetadata);
    const unrelated = f.recipeValue.sources[0].track;
    const wrongGrant = f.save('inputs/native-track-as-unrelated-grant.json', {
      ...f.recipeValue, sources: [{ track: unrelated, authorization: source }]
    });
    f.save(f.brief.path, { ...f.briefValue, recipe: wrongGrant });
    await expectUnread(/A private native track cannot serve as a track-use grant/);
  }
  f.save(f.brief.path, f.briefValue);
  assert.equal(admitBrief(f.root, f.brief, { task, asset }, 'init').brief.mode, 'directed');
  protectProducerInputs = true;
  try {
    for (const source of [receipt, model, speech.map]) {
      f.save(f.brief.path, { ...f.briefValue, direction: source });
      await expectUnread(privateMetadata);
      const recipe = f.save('inputs/provider-artifact-as-track.json', { ...f.recipeValue, sources: [{ track: source }] });
      f.save(f.brief.path, { ...f.briefValue, recipe });
      await expectUnread(privateMetadata);
    }
    for (const operation of ['doctor', 'setup']) {
      f.save(f.brief.path, { ...f.briefValue, rights: receipt });
      opened.length = descriptorReads.length = directReads.length = 0;
      await assert.rejects(f.native.run(operation, { root: f.root, brief: f.brief.path }), privateMetadata);
      assert.deepEqual([opened, descriptorReads, directReads], [[], [], []]);
    }
  } finally {
    protectProducerInputs = false;
  }
  updateBrief(authorization);
  const matchingBrief = read(f.root, f.brief.path);
  f.save(f.brief.path, { ...matchingBrief, audio: { ...matchingBrief.audio, authorization: copy } });
  protectSelectedTrack = false;
  try {
    await expectUnread(privateMetadata);
    const args = ['admit-voice', '--root', f.root, '--task', task, '--purpose', purpose, '--selection'];
    const role = f.save('inputs/private-track-as-dialogue-grant.json', { ...matchingBrief.audio, authorization: copy });
    for (const selection of [copy, role]) {
      opened.length = descriptorReads.length = directReads.length = 0;
      await assert.rejects(run([...args, selection.path], f.native), privateMetadata);
      assert.deepEqual([opened, descriptorReads, directReads], [[], [], []]);
    }
    const registration = require('../commands/lib/performance-registration.cjs');
    const capability = { providerRegistration: { operation: 'provision', mode: 'verify-existing-local',
      canDownload: false, canInstall: false, permitsInference: false } };
    opened.length = descriptorReads.length = directReads.length = 0;
    assert.throws(() => registration.admit(f.root, registration.locations(task), copy.path, capability, false), privateMetadata);
    assert.deepEqual([opened, descriptorReads, directReads], [[], [], []]);
  }
  finally { protectSelectedTrack = true; }
  async function rejectUnread(grant, diagnostic, ancestry, selectedTrack) {
    updateBrief(grant, ancestry, selectedTrack);
    await expectUnread(diagnostic);
  }
  async function rejectProducerUnread(diagnostic, ancestry) {
    protectProducerInputs = true;
    try { await rejectUnread(authorization, diagnostic, ancestry); }
    finally { protectProducerInputs = false; }
  }
  for (const ref of [analysisGrant, producerTerms]) {
    const file = f.file(ref.path), original = fs.readFileSync(file);
    try {
      fs.appendFileSync(file, ' ');
      await rejectProducerUnread(/Performance input changed/);
    } finally { fs.writeFileSync(file, original); }
  }
  const authorityCases = [
    ['authorization', analysisGrant, { authorized: false }, /Current Audio2Face producer authority/],
    ['authorization', analysisGrant, { expiresAt: '2000-01-01T00:00:00Z' }, /Current Audio2Face producer authority/],
    ['authorization', analysisGrant, { scope: 'speech-animation' }, /Current Audio2Face producer authority/],
    ['terms', producerTerms, { authorized: false }, /Current Audio2Face producer terms/],
    ['terms', producerTerms, { expiresAt: '2000-01-01T00:00:00Z' }, /Current Audio2Face producer terms/],
    ['terms', producerTerms, { purpose: 'model-to-performance' }, /Current Audio2Face producer terms/]
  ];
  for (const [role, ref, change, diagnostic] of authorityCases) {
    const changed = f.save('inputs/invalid-producer-' + role + '.json', { ...read(f.root, ref), ...change });
    const nextSpeech = { ...speech, [role]: changed };
    const nextReceipt = f.save(receipt.path, { ...JSON.parse(originalBytes.get(receipt.path)), [role]: changed });
    const nextRequest = f.save(request.path, { ...JSON.parse(originalBytes.get(request.path)), speech: nextSpeech });
    const nextContext = f.save(context.path, { ...JSON.parse(originalBytes.get(context.path)), references: [
      ...[nextRequest, output, installation, speech.map].map(ref => ({ ...ref, kind: 'input' })),
      ...[nextSpeech.authorization, nextSpeech.terms].map(ref => ({ ...ref, kind: 'rights' }))
    ] });
    const nextResult = f.save(result.path, { ...JSON.parse(originalBytes.get(result.path)), evidence: nextReceipt });
    retainEvidence(nextReceipt, nextRequest, nextContext, nextResult);
    await rejectProducerUnread(diagnostic, [nextReceipt]);
  }
  for (const [ref, kind] of [[analysisGrant, undefined], [producerTerms, undefined],
    [analysisGrant, 'input'], [producerTerms, 'input'], [output, 'rights']]) {
    const baseline = JSON.parse(originalBytes.get(context.path));
    const references = baseline.references.filter(item => item.path !== ref.path);
    if (kind) references.push({ ...ref, kind });
    const nextContext = f.save(context.path, { ...baseline, references });
    for (const member of [receipt, request, result]) fs.writeFileSync(f.file(member.path), originalBytes.get(member.path));
    retainEvidence(receipt, request, nextContext, result);
    await rejectProducerUnread(/differs from its original protected (rights|input) reference/);
  }
  for (const [file, bytes] of originalBytes) fs.writeFileSync(f.file(file), bytes);
  retainEvidence(receipt, request, context, result);
  for (const change of [{ backend: 'audio2face-3d-diffusion' }, { qualified: true }, { qualified: undefined }]) {
    const nativeReceipt = f.save(receipt.path, { ...JSON.parse(originalBytes.get(receipt.path)), ...(change.backend ? change : {}) });
    const nativeResult = f.save(result.path, { ...JSON.parse(originalBytes.get(result.path)), evidence: nativeReceipt,
      ...(!change.backend ? change : {}) });
    retainEvidence(nativeReceipt, request, context, nativeResult);
    await rejectUnread(authorization, /differs from the verified take, request or protected context/, [nativeReceipt]);
  }
  for (const [file, bytes] of originalBytes) fs.writeFileSync(f.file(file), bytes);
  retainEvidence(receipt, request, context, result);
  for (const ref of [analysisGrant, producerTerms]) {
    const file = f.file(ref.path), bytes = fs.readFileSync(file);
    fs.unlinkSync(file);
    try { await rejectProducerUnread(/ENOENT/); }
    finally { fs.writeFileSync(file, bytes); }
  }
  const now = t.mock.method(Date, 'now', () => Date.parse('2097-01-01T00:00:00Z'));
  try { await rejectProducerUnread(/Current Audio2Face producer terms/); }
  finally { now.mock.restore(); }
  for (const ref of [analysisGrant, producerTerms]) {
    opened.length = descriptorReads.length = directReads.length = 0;
    const file = f.file(ref.path), bytes = fs.readFileSync(file), readSync = fs.readSync;
    let invalidated = false;
    const monitor = t.mock.method(fs, 'readSync', (fd, ...args) => {
      const physical = fs.fstatSync(fd, { bigint: true });
      const exact = physical.dev === signatures[0].dev && physical.ino === signatures[0].ino;
      const count = readSync(fd, ...args);
      if (exact && !invalidated && count === 65536) {
        fs.appendFileSync(file, ' ');
        invalidated = true;
      }
      return count;
    });
    try {
      updateBrief(authorization);
      await assert.rejects(f.init(), /Performance source authorization changed/);
      assert.ok(invalidated, 'the change occurred after a physical track block');
      assert.equal(opened.length, 1);
      assert.equal(descriptorReads.length, 1);
      assert.deepEqual(directReads, []);
      assert.equal(f.calls.length, 0);
      assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
    } finally {
      monitor.mock.restore();
      fs.writeFileSync(file, bytes);
    }
  }
  updateBrief(authorization);
  assert.equal((await f.init()).stage, 'initialized');
  assert.equal(f.calls.length, 1);
  assert.ok(opened.length > 0 && descriptorReads.length > 0);
  assert.deepEqual(f.calls[0].context.references.find(item => item.path === track.path), { ...track, kind: 'input' });
  for (const ref of [analysisGrant, producerTerms])
    assert.deepEqual(f.calls[0].context.references.find(item => item.path === ref.path), { ...ref, kind: 'rights' });
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(trackFile, 'utf8')).digest('hex'), track.sha256);
  assert.ok(directReads.length > 0, 'the monitor observes an optimized read of the exact native track');
});

test('doctor, setup and silent intake keep dialogue bytes out of metadata roles', async t => {
  const f = fixture(t), output = f.save('inputs/metadata-audio.wav', fixtureWav());
  const copy = f.save('inputs/metadata-audio-copy.json', fixtureWav());
  const watched = new Set([output, copy].map(ref => f.file(ref.path)));
  const signatures = [...watched].map(file => fs.statSync(file, { bigint: true }));
  const opened = [], directReads = [], descriptorReads = [];
  monitorPathReads(t, file => { if (watched.has(file)) opened.push(file); });
  monitorDescriptorReads(t, fd => {
    const state = fs.fstatSync(fd, { bigint: true });
    if (signatures.some(physical => state.dev === physical.dev && state.ino === physical.ino)) descriptorReads.push(fd);
  }, file => { if (watched.has(file)) directReads.push(file); });
  for (const operation of ['doctor', 'setup']) {
    const inspect = brief => f.native.run(operation, { root: f.root, brief });
    await assert.rejects(inspect(output.path), /Dialogue audio cannot supply/);
    for (const rights of [output, copy]) {
      const brief = f.save('inputs/invalid-' + operation + '-brief.json', { ...f.briefValue, rights, audio: { output } });
      await assert.rejects(inspect(brief.path), /Dialogue audio cannot supply/);
    }
    const supported = await inspect(f.brief.path);
    if (operation === 'doctor') assert.equal(supported.blocker, null);
    else assert.equal(supported.schemaVersion, 'hephaera-performance-setup/v1');
  }
  const trackRecipe = f.save('inputs/dialogue-as-track-recipe.json', { ...f.recipeValue, sources: [{ track: output }] });
  for (const change of [{ direction: output }, { recipe: output }, { rights: output }, { recipe: trackRecipe }]) {
    f.save(f.brief.path, { ...f.briefValue, ...change });
    await assert.rejects(f.init(), /Dialogue audio cannot supply/);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(directReads, []);
  assert.deepEqual(descriptorReads, []);
  assert.equal(f.calls.length, 0);
  f.save(f.brief.path, f.briefValue);
  assert.equal((await f.init()).stage, 'initialized');
  assert.equal(f.calls.length, 1);
});

test('versioned expression residuals require the exact runtime support and owned rig and source controls', async t => {
  const f = fixture(t);
  const recipeSchema = 'bubo-performance-recipe/v2', profileSchema = 'bubo-performance-expression-residual/v1';
  const versions = f.info.capability.performance.schemaVersions;
  const shape = (id, region, name) => ({ id, region, target: { kind: 'shapeKeyWeight', object: 'Face', name },
    neutral: 0, minimum: 0, maximum: 1 });
  const rig = f.save('inputs/residual-rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: '3'.repeat(64), channels: [
    shape('smile-left', 'expression', 'SmileLeft'), shape('lip-seal', 'articulation', 'LipSeal') ] });
  const channel = id => ({ id, neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: '400', value: .8 }, { tick: clock.length, value: 0 }] });
  const source = (kind, channels, suffix = kind) => {
    const track = f.save(`inputs/residual-${suffix}.json`, { ...f.trackValue, kind, channels });
    if (kind === 'authored') return { track };
    const authorization = f.save(`inputs/residual-${suffix}-use.json`, { schemaVersion: 'bubo-performance-input-authorization/v1',
      task, purpose: 'model-to-performance', scope: kind === 'speech' ? 'speech-animation' : 'capture-retarget',
      source: track, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
    return { track, authorization };
  };
  const speech = source('speech', [channel('lip-seal')]);
  const authored = source('authored', [channel('smile-left')]);
  const capture = source('capture', [channel('smile-left'), channel('lip-seal')]);
  const output = f.save('inputs/residual.wav', fixtureWav());
  const take = { output, language: 'english', playable: clock };
  const use = f.save('inputs/residual-dialogue-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
    task, purpose, take, allowed: true, evidence: f.evidence });
  const reviewer = { id: 'timing-reviewer', model: 'fixture', effort: 'high', mode: 'higher-effort' };
  function reviewSpeech(track) {
    const ancestry = { schemaVersion: 'hephaera-performance-speech-ancestry/v1', track, original: output, clock,
      playableStart: '0', playableEnd: clock.length, evidence: f.save('inputs/residual-timing.txt', 'Synthetic timing evidence.') };
    return f.save('inputs/residual-ancestry.json', { ...ancestry, reviewer: reviewer.id, modelReview: {
      schemaVersion: 'hephaera-model-review/v1', subject: importedSpeechSubject(ancestry), verdict: 'pass', summary: 'Fixture.', findings: [],
      reviewer, workers: [{ id: 'timing-worker', model: 'fixture', effort: 'medium' }]
    } });
  }
  const rule = { channel: 'smile-left', closureChannel: 'lip-seal', expressionSource: 'authored', maximumResidual: .5, closureThreshold: .75 };
  const profile = { schemaVersion: profileSchema, rules: [rule] };
  const generated = { ...f.recipeValue, schemaVersion: recipeSchema, mode: 'generated', rig,
    sources: [speech, authored], expressionResidual: profile };
  function setBrief(recipeData, mode = recipeData.mode) {
    const recipe = f.save('inputs/residual-recipe.json', recipeData);
    f.save(f.brief.path, { ...f.briefValue, mode, recipe, audio: { kind: 'recording', ...take, authorization: use },
      speechAncestry: [reviewSpeech(recipeData.sources[0].track)] });
    return recipe;
  }
  setBrief(generated);
  await assert.rejects(f.init(), /does not advertise the v2 calibrated expression residual/);
  assert.match((await f.native.run('doctor', { root: f.root, brief: f.brief.path })).blocker, /does not advertise the v2/);
  versions.recipeExpressionResidual = recipeSchema;
  await assert.rejects(f.init(), /does not advertise the v2/);
  versions.expressionResidual = profileSchema;

  for (const [recipe, mode, message] of [
    [{ ...generated, schemaVersion: 'bubo-performance-recipe/v1' }, 'generated', /native recipe fields/],
    [{ ...generated, expressionResidual: null }, 'generated', /expression residual profile fields/],
    [{ ...generated, expressionResidual: { ...profile, rules: [{ ...rule, provider: 'unexpected' }] } }, 'generated', /expression residual rule fields/],
    [{ ...generated, expressionResidual: { ...profile, rules: [rule, rule] } }, 'generated', /unique targets/],
    [{ ...generated, expressionResidual: { ...profile, rules: [{ ...rule, maximumResidual: '0.5' }] } }, 'generated', /normalized positive limits/],
    [{ ...generated, expressionResidual: { ...profile, rules: [{ ...rule, closureThreshold: .00001 }] } }, 'generated', /at least 0.001 above calibrated neutral/],
    [generated, 'hybrid', /Native recipe mode must bind the brief/],
    [{ ...generated, expressionResidual: { ...profile, rules: [{ ...rule, expressionSource: 'capture' }] } }, 'generated', /explicit capture expression for hybrid/],
    [{ ...generated, mode: 'hybrid', sources: [speech, capture], expressionResidual: { ...profile, rules: [
      { channel: rule.channel, closureChannel: rule.closureChannel, maximumResidual: .5, closureThreshold: .75 }
    ] } }, 'hybrid', /expression residual rule fields/],
    [{ ...generated, mode: 'hybrid', sources: [source('speech', [channel('smile-left')], 'wrong-closure'), capture],
      expressionResidual: { ...profile, rules: [{ ...rule, expressionSource: 'capture' }] } }, 'hybrid', /closure owned by replacement speech/],
    [{ ...generated, mode: 'hybrid', sources: [speech, capture] }, 'hybrid', /selected expression source must contain its declared channel/]
  ]) {
    setBrief(recipe, mode);
    await assert.rejects(f.init(), message);
  }
  assert.equal(f.calls.length, 0);
  assert.ok(!fs.existsSync(f.file(scope.host)));
  const hybrid = { ...generated, mode: 'hybrid', sources: [speech, capture],
    expressionResidual: { ...profile, rules: [{ ...rule, expressionSource: 'capture' }] } };
  const hybridRecipe = setBrief(hybrid);
  assert.deepEqual(admitBrief(f.root, f.brief.path, { task, asset }, 'init').recipe, hybridRecipe);
  function calibrated(neutral, closureThreshold) {
    const roundingRig = f.save('inputs/rounding-rig.json', { ...read(f.root, rig), channels: [shape('smile-left', 'expression', 'SmileLeft'),
      { ...shape('lip-seal', 'articulation', 'LipSeal'), neutral }] });
    return { ...generated, rig: roundingRig, expressionResidual: { ...profile, rules: [{ ...rule, closureThreshold }] } };
  }
  for (const [neutral, threshold, below] of [[.01, .011, .010999999999999998], [.029, .030, .029999999999999995],
    [1.0842034648544941e-13, .0010000000001084205, .0010000000001084202], [.999, 1, .9999999999999999]]) {
    const inclusive = setBrief(calibrated(neutral, threshold));
    assert.deepEqual(admitBrief(f.root, f.brief.path, { task, asset }, 'init').recipe, inclusive);
    setBrief(calibrated(neutral, below));
    assert.throws(() => admitBrief(f.root, f.brief.path, { task, asset }, 'init'), /at least 0.001 above calibrated neutral/);
  }
  setBrief(calibrated(.9990000000000001, 1));
  assert.throws(() => admitBrief(f.root, f.brief.path, { task, asset }, 'init'), /at least 0.001 above calibrated neutral/);

  const exact = setBrief(generated);
  assert.equal((await f.native.run('doctor', { root: f.root, brief: f.brief.path })).blocker, null);
  assert.equal((await f.init()).stage, 'initialized');
  const held = read(f.root, f.calls[0].request.recipe);
  assert.deepEqual(held, generated);
  assert.equal(f.calls[0].request.recipe.sha256, exact.sha256);
  assert.deepEqual(f.calls[0].context.references.find(ref => ref.path === speech.authorization.path),
    { ...speech.authorization, kind: 'rights' });
  delete versions.expressionResidual;
  await assert.rejects(f.later('compose'), /does not advertise the v2/);
  assert.equal(f.calls.length, 1);
  versions.expressionResidual = profileSchema;
  assert.equal((await f.later('compose')).stage, 'composed');
});

test('native response substitution and unauthorized imported sources fail closed', async t => {
  const f = fixture(t, { requestId: 'substituted' });
  const track = f.save('inputs/capture.json', { ...f.trackValue, kind: 'capture' });
  const recipe = f.save('inputs/capture-recipe.json', { ...f.recipeValue, mode: 'captured', sources: [{ track }] });
  f.save(f.brief.path, { ...f.briefValue, mode: 'captured', recipe });
  await assert.rejects(f.init(), /matching current grant/);
  assert.equal(f.calls.length, 0);
  const grant = { schemaVersion: 'bubo-performance-input-authorization/v1', task, purpose: 'model-to-performance',
    scope: 'capture-retarget', source: track, expiresAt: '2000-01-01T00:00:00Z', authorized: true };
  let authorization = f.save('inputs/capture-grant.json', grant);
  function replaceBrief() {
    const recipe = f.save('inputs/capture-recipe.json', { ...f.recipeValue, mode: 'captured', sources: [{ track, authorization }] });
    f.save(f.brief.path, { ...f.briefValue, mode: 'captured', recipe });
  }
  replaceBrief();
  await assert.rejects(f.init(), /track-use grant must be current/);
  authorization = f.save('inputs/capture-grant.json', { ...grant, expiresAt: '2099-01-01T00:00:00Z' });
  replaceBrief();
  await assert.rejects(f.init(), /exact workflow, operation, request and context/);
  assert.equal(f.calls[0].context.references.find(ref => ref.path === authorization.path).kind, 'consent');
  assert.equal((await f.later('status')).stage, 'initialization-incomplete');
});

test('Audio2Face bundle custody shares verified dependencies and reserves original private roles', t => {
  const f = fixture(t), producer = speechInference.locations('bundle-speech');
  const attempt = producer.output + '/audio2face/attempts/' + 'b'.repeat(32);
  const track = f.save(attempt + '/speech-track.json', { ...f.trackValue, kind: 'speech' });
  const evidence = f.save(attempt + '/receipt.json', { schemaVersion: 'bubo-performance-speech/v1', track });
  const requestId = 'perf-12345678-1234-1234-1234-123456789abc';
  const dispatch = producer.host + '/dispatch/' + requestId, toolRoot = 'tools/face';
  const wav = f.save('inputs/speech.wav', fixtureWav()), map = f.save('inputs/map.json', { fixtureMap: true });
  const authorization = f.save('inputs/analysis.json', { syntheticGrant: true });
  const terms = f.save('inputs/speech-terms.json', { syntheticTerms: true });
  const worker = f.save(toolRoot + '/bubo-audio2face.exe', 'inert worker');
  const model = f.save(toolRoot + '/model.json', { syntheticModel: true });
  const library = f.save(toolRoot + '/library.dll', 'Synthetic shared SDK dependency');
  const files = [worker, model, library, f.save(toolRoot + '/NOTICE', 'Synthetic notice')];
  const descriptor = { schemaVersion: 'bubo-audio2face-installation/v1', profile: 'regression', modelId: 'fixture',
    sdkRevision: '1ca0f02535ed774f5dbcd724a31cd486368dc783', target: 'win-x64', samplingRate: 16000, toolRoot, worker, model, files };
  function retain(document) {
    const installation = f.save('inputs/speech-installation.json', document);
    const speech = { wav, installation, map, authorization, terms, clock, playableStart: '0', playableEnd: clock.length };
    const request = f.save(dispatch + '/request.json', { schemaVersion: 'bubo-performance-request/v1', requestId,
      operation: 'speech', speech });
    const context = f.save(dispatch + '/host-context.json', { schemaVersion: 'bubo-host-context/v1', task: producer.task,
      projectRoot: f.root, roots: { state: producer.output, mediaState: speechInference.MEDIA_STATE }, policy: { pipeline: 'LOCAL' },
      references: [...[request, wav, installation, map].map(ref => ({ ...ref, kind: 'input' })),
        ...[authorization, terms].map(ref => ({ ...ref, kind: 'rights' }))] });
    f.save(dispatch + '/speech-result.json', { operation: 'speech', stage: 'inferred-track', requestId, track,
      qualified: false, evidence, pinned: { apiVersion: 2, revision, resourceCatalogSha256 }, speechDispatch: { request, context } });
  }
  retain(descriptor);
  const original = [library, wav, map, authorization, terms, track, evidence];
  const copied = original.map((ref, index) => f.save('offline/copied-' + index, fs.readFileSync(f.file(ref.path))));
  const watched = new Set([...original, ...copied].map(ref => f.file(ref.path))), opened = [];
  monitorPathReads(t, file => { if (watched.has(file)) opened.push(file); });
  const check = (entries, backend = 'audio2face-3d-diffusion') => protectProducerInventory(f.root, entries,
    { readOnly: true, providerBundle: { backend, files: entries } });
  const denied = /private native Audio2Face artifact/;
  const [dependency, ...privateCopies] = copied;
  assert.doesNotThrow(() => check([dependency]));
  assert.throws(() => protectProducerInventory(f.root, [dependency]), denied);
  assert.throws(() => check([dependency], 'gnm-head'), denied);
  for (const ref of privateCopies) assert.throws(() => check([dependency, ref]), denied);
  retain({ schemaVersion: descriptor.schemaVersion, files });
  assert.throws(() => check([dependency]), denied, 'an incomplete historical inventory cannot establish the shared role');
  assert.deepEqual(opened, []);
});

test('unrelated retained native speech tracks are identified without opening their bodies', t => {
  const f = fixture(t);
  const candidate = f.save('inputs/imported-speech.json', { ...f.trackValue, kind: 'speech' });
  const producer = speechInference.locations('unrelated-production-task');
  const attempt = 'a'.repeat(32);
  const trackPath = producer.output + '/audio2face/attempts/' + attempt + '/speech-track.json';
  const track = f.save(trackPath, { ...f.trackValue, kind: 'speech', channels: [{ ...f.trackValue.channels[0], neutral: 1 }] });
  assert.equal(fs.statSync(f.file(track.path)).size, fs.statSync(f.file(candidate.path)).size);
  assert.notEqual(track.sha256, candidate.sha256);
  const nativeReceipt = path.posix.dirname(trackPath) + '/receipt.json';
  const wav = f.save('inputs/unrelated.wav', fixtureWav());
  const model = f.save('tools/fixture-model.json', { provider: 'fixture' });
  const installation = f.save('tools/unrelated-installation.json', { schemaVersion: 'bubo-audio2face-installation/v1', files: [model] });
  const map = f.save('tools/unrelated-map.json', {});
  const authorization = f.save('inputs/unrelated-analysis.json', {});
  const terms = f.save('inputs/unrelated-terms.json', {});
  const speech = { wav, installation, map, authorization, terms, clock, playableStart: '0', playableEnd: clock.length };
  const evidence = f.save(nativeReceipt, { schemaVersion: 'bubo-performance-speech/v1', track });
  const protectedPaths = [trackPath, nativeReceipt, wav.path, installation.path, map.path, authorization.path, terms.path]
    .map(file => f.file(file));
  const signatures = protectedPaths.map(file => {
    // Keep the original fixture inode allocated after unlink so a later
    // unrelated receipt cannot be mistaken for a read of the removed track.
    const fd = fs.openSync(file, 'r');
    t.after(() => fs.closeSync(fd));
    return fs.fstatSync(fd, { bigint: true });
  });
  const opened = [], descriptorReads = [], directReads = [];
  let permitBoundInstallation = false;
  const observePath = file => protectedPaths.includes(file) && (!permitBoundInstallation || file !== f.file(installation.path));
  monitorPathReads(t, file => { if (observePath(file)) opened.push(file); });
  monitorDescriptorReads(t, fd => {
    const state = fs.fstatSync(fd, { bigint: true });
    if (signatures.some((physical, index) => observePath(protectedPaths[index]) && state.dev === physical.dev && state.ino === physical.ino))
      descriptorReads.push(fd);
  }, file => { if (observePath(file)) directReads.push(file); });
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'unidentified equal-size bytes must stay private');

  const requestId = 'perf-12345678-1234-1234-1234-123456789abc';
  const dispatch = producer.host + '/dispatch/' + requestId;
  const outcome = dispatch + '/speech-result.json';
  const hostProof = producer.host + '/verified-speech/' + attempt + '.json';
  const copies = f.save('inputs/native-copy.json', { ...f.trackValue, kind: 'speech', channels: [{ ...f.trackValue.channels[0], neutral: 1 }] });
  assert.equal(copies.sha256, track.sha256);
  const pinned = { apiVersion: 2, revision, resourceCatalogSha256 };
  const publicIdentity = { operation: 'speech', stage: 'inferred-track', requestId, track, qualified: false, evidence, pinned };
  for (const [name, partial] of [[outcome, publicIdentity],
    [hostProof, { schemaVersion: 'hephaera-performance-verified-speech/v1', track }]]) {
    f.save(name, partial);
    assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'incomplete retained identity cannot rule out the unrelated track');
    assert.equal(speechInference.isNativeTrack(f.root, copies), true, 'the exact retained digest still reserves a copied track');
    fs.unlinkSync(f.file(name));
  }
  const request = f.save(dispatch + '/request.json', { schemaVersion: 'bubo-performance-request/v1', requestId,
    operation: 'speech', speech });
  const contextDirectory = '/bubo-host/12345678-1234-4234-a234-123456789abc';
  const context = f.save(dispatch + contextDirectory + '/host-context.json', { schemaVersion: 'bubo-host-context/v1', task: producer.task,
    projectRoot: f.root, roots: { state: producer.output, mediaState: speechInference.MEDIA_STATE }, policy: { pipeline: 'LOCAL' },
    references: [...[request, wav, installation, map].map(ref => ({ ...ref, kind: 'input' })),
      ...[authorization, terms].map(ref => ({ ...ref, kind: 'rights' }))] });
  const otherRequest = 'perf-22345678-1234-4234-a234-123456789abc';
  const otherDispatch = producer.host + '/dispatch/' + otherRequest;
  const otherContext = f.save(otherDispatch + contextDirectory + '/host-context.json', fs.readFileSync(f.file(context.path)));
  assert.equal(otherContext.sha256, context.sha256);
  const boundOutcome = { ...publicIdentity, speechDispatch: { request, context } };
  f.save(outcome, boundOutcome);
  assert.equal(fs.existsSync(f.file(hostProof)), false, 'the outcome alone precedes committed speech provenance');
  for (const input of [wav, installation, map])
    assert.throws(() => speechInference.rejectPrivateProducerMetadata(f.root, input), /private native track/);
  permitBoundInstallation = true;
  try {
    assert.doesNotThrow(() => speechInference.rejectPrivateProducerMetadata(f.root, context));
    assert.doesNotThrow(() => speechInference.rejectPrivateProducerInventory(f.root, [model], installation));
    assert.throws(() => speechInference.rejectPrivateProducerInventory(f.root, [model]), /private native Audio2Face artifact/);
  } finally { permitBoundInstallation = false; }
  const result = f.save(outcome, publicIdentity);
  function retain(selectedContext = context) {
    speechInference.retainSpeech((_root, name, value) => f.save(name, value), f.root, { evidence, track },
      { requestId, requestRef: request }, { contextFile: selectedContext.path, hostContextSha256: selectedContext.sha256 }, pinned, result);
  }
  retain(otherContext);
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'a context from a different dispatch leaves the present attempt unresolved');
  retain();
  assert.equal(speechInference.isNativeTrack(f.root, candidate), false, 'the linked dispatch excludes another equal-size track');
  assert.equal(speechInference.isNativeTrack(f.root, copies), true);
  for (const [ref, replacement] of [[request, {}], [context, {}], [result, { ...publicIdentity, pinned: {} }]]) {
    const original = fs.readFileSync(f.file(ref.path));
    f.save(ref.path, replacement);
    assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'mutated linked evidence cannot clear the claim');
    f.save(ref.path, original);
  }
  f.save(hostProof, { schemaVersion: 'hephaera-performance-verified-speech/v1', track: { ...track, sha256: 'f'.repeat(64) } });
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'conflicting retained identities leave an equal-size track ambiguous');
  fs.unlinkSync(f.file(trackPath));
  fs.unlinkSync(f.file(hostProof));
  fs.unlinkSync(f.file(outcome));
  assert.equal(speechInference.isNativeTrack(f.root, copies), true, 'a surviving private receipt reserves the claim without its track');
  fs.unlinkSync(f.file(nativeReceipt));
  const damaged = f.save(otherDispatch + '/speech-result.json',
    { ...publicIdentity, requestId: otherRequest, track: { path: trackPath } });
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'a damaged result still reserves the absent capture of speech');
  f.save(outcome, publicIdentity);
  retain();
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'a later valid proof cannot conceal a separate unresolved claim');
  fs.unlinkSync(f.file(damaged.path));
  retain(otherContext);
  assert.equal(speechInference.isNativeTrack(f.root, candidate), true, 'a context from a different dispatch leaves the archived attempt unresolved');
  retain();
  assert.equal(speechInference.isNativeTrack(f.root, candidate), false, 'intact linked evidence resolves an absent track');
  assert.equal(speechInference.isNativeTrack(f.root, copies), true);
  assert.deepEqual(opened, []);
  assert.deepEqual(descriptorReads, []);
  assert.deepEqual(directReads, []);
});

test('imported speech and capture retain source authority during admission and protected launch', async t => {
  for (const kind of ['speech', 'capture']) {
    for (const scenario of ['hash withdrawal', 'hash expiry', 'partial hash withdrawal', 'partial hash expiry',
      'decode withdrawal', 'decode expiry', 'partial decode withdrawal', 'partial decode expiry',
      'launch withdrawal', 'launch expiry', 'current']) {
      await t.test(kind + ' ' + scenario, async t => {
        let launching = false, launchSnapshot;
        const f = fixture(t, {}, true, (_operation, snapshot) => { launching = true; launchSnapshot = snapshot; });
        const track = f.save('inputs/imported-track.json', { ...f.trackValue, kind });
        const grant = { schemaVersion: 'bubo-performance-input-authorization/v1', task, purpose: 'model-to-performance',
          scope: kind === 'speech' ? 'speech-animation' : 'capture-retarget', source: track,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(), authorized: true };
        const authorization = f.save('inputs/imported-track-grant.json', grant);
        const mode = kind === 'speech' ? 'generated' : 'captured';
        const recipe = f.save('inputs/imported-recipe.json', { ...f.recipeValue, mode, sources: [{ track, authorization }] });
        const brief = { ...f.briefValue, mode, recipe };
        if (kind === 'speech') {
          const output = f.save('inputs/imported-speech.wav', fixtureWav());
          const take = { output, language: 'english', playable: clock };
          brief.audio = { kind: 'recording', ...take, authorization: f.save('inputs/imported-dialogue-rights.json', {
            schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose, take, allowed: true, evidence: f.evidence }) };
          const ancestry = { schemaVersion: 'hephaera-performance-speech-ancestry/v1', track, original: output, clock,
            playableStart: '0', playableEnd: clock.length,
            evidence: f.save('inputs/imported-articulation-proof.txt', 'Synthetic articulation evidence.') };
          const reviewer = { id: 'fixture-articulation-critic', model: 'fixture', mode: 'higher-effort', effort: 'high' };
          brief.speechAncestry = [f.save('inputs/imported-ancestry.json', { ...ancestry, reviewer: reviewer.id, modelReview: {
            schemaVersion: 'hephaera-model-review/v1', subject: importedSpeechSubject(ancestry), verdict: 'pass', findings: [],
            summary: 'Reviewed synthetic articulation.', reviewer, workers: [{ id: 'fixture-articulation-author', model: 'fixture', effort: 'medium' }]
          } })];
        }
        f.save(f.brief.path, brief);

        const file = f.file(track.path), stat = fs.statSync(file, { bigint: true }), now = Date.now, open = fs.openSync;
        let invalidated = false, opens = 0, launchOpens = 0, reads = 0, postWithdrawalReads = 0, partialReadBytes = 0;
        let directReads = 0, postWithdrawalDirectReads = 0;
        function invalidate() {
          invalidated = true;
          if (scenario.endsWith('withdrawal')) fs.writeFileSync(f.file(authorization.path), JSON.stringify({ ...grant, authorized: false }));
        }
        function trackDescriptor(fd) {
          const observed = fs.fstatSync(fd, { bigint: true });
          return observed.dev === stat.dev && observed.ino === stat.ino;
        }
        t.mock.method(Date, 'now', () => invalidated && scenario.endsWith('expiry') ? Date.parse(grant.expiresAt) + 1 : now());
        t.mock.method(fs, 'openSync', (target, flags, ...args) => {
          const fd = open(target, flags, ...args);
          if (typeof target !== 'string' || path.resolve(target) !== file) return fd;
          opens++;
          if (launching) launchOpens++;
          if (!invalidated && (scenario.startsWith('hash') && opens === 1 || scenario.startsWith('decode') && opens === 2
              || scenario.startsWith('launch') && launchOpens === 1)) invalidate();
          return fd;
        });
        const nativeRead = fs.readSync;
        t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
          const expectedPass = scenario.includes('hash') ? 1 : 2;
          if (invalidated || !scenario.startsWith('partial') || opens !== expectedPass || !trackDescriptor(fd))
            return nativeRead(fd, buffer, offset, length, position);
          partialReadBytes = nativeRead(fd, buffer, offset, Math.min(length, 24), position);
          if (partialReadBytes > 0) invalidate();
          return partialReadBytes;
        });
        monitorDescriptorReads(t, fd => {
          if (!trackDescriptor(fd)) return;
          if (invalidated) postWithdrawalReads++;
          else reads++;
        }, candidate => {
          if (candidate !== file) return;
          if (invalidated) postWithdrawalDirectReads++;
          else directReads++;
        });
        if (scenario === 'current') {
          assert.equal((await f.init()).stage, 'initialized');
          assert.equal(f.calls.length, 1);
          const registered = launchSnapshot.prepared.scope.get(track.path);
          assert.deepEqual({ path: registered.path, sha256: registered.sha256, kind: registered.kind }, { ...track, kind: 'input' });
          assert.equal(registered.protectedEvidence, true);
          assert.equal(typeof registered.assertReadAuthority, 'function');
          registered.assertReadAuthority();
          const contextBytes = fs.readFileSync(f.file(launchSnapshot.context.path));
          assert.equal(crypto.createHash('sha256').update(contextBytes).digest('hex'), launchSnapshot.context.sha256);
          assert.deepEqual(JSON.parse(contextBytes).references.filter(ref => ref.path === track.path), [{ ...track, kind: 'input' }]);
          assert.ok(launchOpens > 0 && reads > 0);
          const beforeDirect = directReads;
          const control = fs.readFileSync(file, 'utf8');
          assert.equal(crypto.createHash('sha256').update(control).digest('hex'), track.sha256);
          assert.equal(directReads, beforeDirect + 1, 'the monitor observes an optimized UTF-8 read by path');
        } else {
          await assert.rejects(f.init(), /Performance source authorization changed|performance source authorization expired/);
          assert.ok(invalidated);
          if (scenario.startsWith('hash')) assert.equal(reads, 0);
          else assert.ok(reads > 0, 'the admitted descriptor must have supplied actual bytes');
          if (scenario.includes('hash')) assert.equal(opens, 1);
          if (scenario.includes('decode')) assert.equal(opens, 2);
          assert.equal(partialReadBytes, scenario.startsWith('partial') ? 24 : 0);
          assert.equal(launchOpens, scenario.startsWith('launch') ? 1 : 0);
          assert.equal(postWithdrawalReads, 0);
          assert.equal(postWithdrawalDirectReads, 0);
          assert.equal(f.calls.length, 0);
          assert.equal(fs.existsSync(f.file(scope.host + '/init-result.json')), false);
        }
      });
    }
  }
});

test('voice receiving checks the exact take and leaves the original WAV untouched', t => {
  const f = fixture(t);
  const output = f.save('inputs/approved.wav', fixtureWav());
  const take = { output, language: 'english', playable: clock };
  const grant = { schemaVersion: 'hephaera-performance-dialogue-use/v1', task, purpose, take,
    allowed: true, evidence: f.evidence };
  const authorization = f.save('inputs/dialogue-rights.json', grant);
  const selection = { kind: 'recording', ...take, authorization };
  assert.deepEqual(admit(f.root, task, purpose, selection).playable, clock);
  assert.throws(() => admit(f.root, task, 'Another purpose', selection), /exact performance task, purpose and take/);
  assert.throws(() => admit(f.root, task, purpose, { ...selection, language: 'german' }), /exact performance task, purpose and take/);
  assert.deepEqual(identity(f.root, output), output);
  const mislabeled = { ...take, playable: { ...clock, length: '1' } };
  const wrongGrant = f.save('inputs/dialogue-rights.json', { ...grant, take: mislabeled });
  assert.throws(() => admit(f.root, task, purpose, { kind: 'recording', ...mislabeled, authorization: wrongGrant }), /actual WAV/);
});

test('contact measurement rejects unallocated package, curves and report paths before opening them', t => {
  const f = fixture(t);
  const manifest = f.save(scope.manifest, { fixture: true });
  const inspection = f.save(scope.staging + '/fixture-inspection.json', { fixture: true });
  const review = f.save(scope.host + '/fixture-review.json', { fixture: true });
  const rigReceipt = f.save(scope.output + '/rig-receipt.json', { fixture: true });
  const rig = { receipt: rigReceipt };
  f.save(scope.host + '/rig-result.json', rig);
  const attempt = scope.staging + '/bake-' + 'a'.repeat(32);
  const candidate = f.save(attempt + '/portable/package.json', { fixture: true });
  const foreign = f.save(scope.taskRoot + '/unallocated/portable/package.json', { fixture: true });
  const differentAttempt = f.save(scope.staging + '/bake-' + 'b'.repeat(32) + '/portable/package.json', { fixture: true });
  const curves = f.save(scope.output + '/composition/curves.json', { fixture: true });
  const alternateCurves = f.save(scope.output + '/composition/alternate-curves.json', { fixture: true });
  const unallocatedReport = f.save(scope.taskRoot + '/unallocated-report.json', { fixture: true });
  const protectedPaths = new Set([foreign, differentAttempt, alternateCurves, unallocatedReport].map(ref => path.resolve(f.file(ref.path))));
  const opened = [];
  monitorPathReads(t, name => {
    if (protectedPaths.has(name)) opened.push(name);
  });

  function admit(packageRef, curveRef) {
    const baked = { package: packageRef };
    f.save(scope.host + '/bake-result.json', baked);
    const bakeReceipt = f.save(scope.output + '/bake-receipt.json', { schemaVersion: 'bubo-performance-bake-receipt/v1',
      manifest, rigReceipt, rigReview: review, package: packageRef, curves: curveRef, attempt });
    return contactQa.admit(f.root, scope, 'directed', { baked, rig, inspection, review, manifest, bakeReceipt },
      'irrelevant-probes.json', collect(f.root, new Map()));
  }
  assert.throws(() => admit(foreign, curves), /allocated bake staging path/);
  assert.throws(() => admit(differentAttempt, curves), /retained bake attempt/);
  assert.throws(() => admit(candidate, alternateCurves), /canonical composition path/);
  const admitted = { mode: 'directed', manifest, package: candidate };
  assert.throws(() => contactQa.checkedResult(f.root, scope, admitted, {
    ...admitted, stage: 'contact-measured', evidence: unallocatedReport
  }), /allocated private attempt path/);
  assert.deepEqual(opened, []);
});

test('calibration admits exact prepared rig evidence without changing the workflow stage or decisions', async t => {
  let alter = data => data;
  const f = fixture(t, envelope => {
    if (envelope.operation === 'calibrate') envelope.data = alter(envelope.data);
    return envelope;
  });
  const source = f.save('models/calibration.blend', 'synthetic .blend input');
  const authorization = f.save('models/calibration-grant.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task, purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const fixtureTool = f.save('tools/blender', 'synthetic fixed executable identity');
  const blender = { path: f.file(fixtureTool.path), sha256: fixtureTool.sha256 };
  const correspondence = fixtureCorrespondence(f, source);
  f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization, blender, correspondence } });
  const initialized = await f.init();
  const cli = plan => run(['calibrate', '--root', f.root, '--manifest', initialized.manifest.path, '--calibration', plan], f.native);
  await assert.rejects(cli('missing-plan.json'), /Run prepare-rig/);
  const prepared = await f.later('prepare-rig');
  const plan = { schemaVersion: calibrationSchema, rigReceipt: prepared.rigReceipt, inspection: prepared.inspection,
    peaks: [{ channel: 'lid-left', value: .7 }], pairs: [] };
  const planRef = f.save('inputs/calibration.json', plan);
  const result = await cli(planRef.path);
  assert.equal(result.stage, 'rig-calibration-verified');
  assert.equal(result.controlCoverage[0].status, 'neutral-and-peak-verified');
  assert.deepEqual(f.calls.at(-1).request, { schemaVersion: 'bubo-performance-request/v1', requestId: f.calls.at(-1).request.requestId,
    operation: 'calibrate', manifest: initialized.manifest, calibration: planRef });
  const context = f.calls.at(-1).context;
  assert.deepEqual(context.tools, [{ ...blender, kind: 'blender' }]);
  for (const ref of [initialized.manifest, source, prepared.inspection, prepared.rigReceipt, planRef])
    assert.deepEqual(context.references.find(item => item.path === ref.path), { ...ref, kind: 'input' });
  assert.deepEqual(context.references.find(item => item.path === authorization.path), { ...authorization, kind: 'rights' });
  assert.deepEqual(context.permissions, { provisioning: false, promotion: false });
  const receipt = read(f.root, result.receipt);
  assert.equal(receipt.schemaVersion, 'hephaera-performance-rig-calibration/v1');
  assert.deepEqual(receipt.evidence, result.evidence);
  assert.deepEqual(receipt.diagnosticGlb, result.diagnosticGlb);
  const unchanged = await f.later('status');
  assert.equal(unchanged.stage, 'initialized');
  assert.equal(unchanged.reviews, undefined);
  assert.equal(unchanged.package, undefined);
  assert.equal((await run(['review', '--root', f.root, '--manifest', initialized.manifest.path], f.native)).subject, prepared.review.subject);
  const before = f.calls.length;
  const stale = f.save('inputs/stale-calibration.json', { ...plan, inspection: initialized.manifest });
  await assert.rejects(cli(stale.path), /exact retained rig and inspection/);
  const tooFar = f.save('inputs/invalid-peak.json', { ...plan, peaks: [{ channel: 'lid-left', value: 1.1 }] });
  await assert.rejects(cli(tooFar.path), /in-range non-neutral values/);
  assert.equal(f.calls.length, before);
  alter = data => ({ ...data, diagnosticGlb: source });
  await assert.rejects(cli(planRef.path), /artifact escaped its allocated attempt/);
  alter = data => ({ ...data, poses: data.poses.map((pose, index) => index === 0 ? { ...pose, endTick: '1' } : pose) });
  await assert.rejects(cli(planRef.path), /ordered hold windows/);
  alter = data => ({ ...data, evidence: f.save(data.evidence.path, { ...read(f.root, data.evidence), runtimeBuildSha256: '6'.repeat(64) }) });
  await assert.rejects(cli(planRef.path), /exact Blender source, build and result/);

  await t.test('private fixture tracks stay unopened in caller-selected policy, diagnostic and review roles', async sub => {
    const producer = speechInference.locations('authoring-metadata-producer');
    const bytes = Buffer.from(JSON.stringify({ ...f.trackValue, kind: 'speech' }) + ' '.repeat(120000));
    const retainedTrack = f.save(producer.output + '/audio2face/attempts/' + 'b'.repeat(32) + '/speech-track.json', bytes);
    const copiedTrack = f.save(scope.taskRoot + '/reviews/retained-track.json', bytes);
    const taskPolicy = scope.taskRoot + '/TASK.md';
    const ordinaryPolicy = fs.readFileSync(f.file(taskPolicy));
    f.save(taskPolicy, bytes);
    const protectedPaths = [retainedTrack.path, copiedTrack.path, taskPolicy].map(f.file);
    const physical = protectedPaths.map(file => fs.statSync(file, { bigint: true }));
    const observed = [];
    monitorPathReads(sub, file => { if (protectedPaths.includes(file)) observed.push(file); });
    monitorDescriptorReads(sub, fd => {
      const stats = fs.fstatSync(fd, { bigint: true });
      if (physical.some(item => item.dev === stats.dev && item.ino === stats.ino)) observed.push(fd);
    });
    const priorCalls = f.calls.length;
    const rejected = /private native track cannot serve as performance metadata/;
    try {
      await assert.rejects(f.later('inspect'), rejected);
    } finally {
      fs.writeFileSync(f.file(taskPolicy), ordinaryPolicy);
      const restored = physical.pop();
      assert.ok(restored);
      protectedPaths.pop();
    }
    for (const evidence of [retainedTrack, copiedTrack]) {
      await assert.rejects(cli(evidence.path), rejected);
      const command = (operation, ...options) => run([operation, '--root', f.root, '--manifest', initialized.manifest.path, ...options], f.native);
      await assert.rejects(command('contact-qa', '--probes', evidence.path), rejected);
      await assert.rejects(command('bake', '--rig-review', evidence.path), rejected);
    }
    await assert.rejects(run(['record', '--root', f.root, '--manifest', initialized.manifest.path,
      '--kind', 'rig', '--reviewer', 'fixture-reviewer', '--evidence', copiedTrack.path], f.native), rejected);
    assert.deepEqual(observed, []);
    assert.equal(f.calls.length, priorCalls);
  });
});

isolatedTest('publication', 'publication verifies the staged candidate, source deadlines and policy files at receipt commitment', async t => {
  const early = '2044-01-01T00:00:00Z', late = '2099-01-01T00:00:00Z';
  const cases = [
    { name: 'default engine before link', change: 'engine', afterLink: false },
    { name: 'default engine after link', change: 'engine', afterLink: true },
    { name: 'new conflicting engine during linked receipt privacy scan', change: 'engine-marker', afterLink: true },
    { name: 'new engine marker during the last package evidence read', change: 'engine-marker-read', afterLink: true },
    { name: 'task policy removal after link', change: 'task', afterLink: true },
    { name: 'staged candidate changed after link', change: 'candidate', afterLink: true },
    { name: 'editable Blender copy changed after link', change: 'editable', afterLink: true },
    ...['model', 'track', 'authoring'].map(change => ({ name: change + ' expiry after link', change, afterLink: true }))
  ];
  for (const { name, change, afterLink } of cases) await t.test(name, async phase => {
    const f = fixture(phase);
    fs.unlinkSync(f.file('ENGINE.md'));
    const markerChange = change === 'engine-marker' || change === 'engine-marker-read';
    if (markerChange) fs.mkdirSync(f.file('ProjectSettings'));
    if (change === 'engine-marker-read') f.save('package.json', { dependencies: { three: '0.182.0' } });
    const source = f.save('models/release.blend', 'Owned fixture Blender source');
    const blenderFile = f.save('tools/release-blender', 'Verified fixture Blender identity');
    const blender = { path: f.file(blenderFile.path), sha256: blenderFile.sha256 };
    const expiry = kind => change === kind ? early : late;
    const modelUse = f.save('models/release-use.json', { ...read(f.root, f.briefValue.rights), expiresAt: expiry('model') });
    const template = { schemaVersion: 'bubo-performance-input-authorization/v1', task, purpose: 'model-to-performance', authorized: true };
    const authorization = f.save('models/release-authoring.json', { ...template, scope: 'rig-authoring', source, expiresAt: expiry('authoring') });
    const track = f.save('inputs/captured-expiry.json', { ...f.trackValue, kind: 'capture' });
    const trackGrant = f.save('inputs/captured-use.json', { ...template, scope: 'capture-retarget', source: track, expiresAt: expiry('track') });
    const recipe = f.save('inputs/captured-recipe.json', { ...f.recipeValue, mode: 'captured', sources: [{ track, authorization: trackGrant }] });
    f.save(f.brief.path, { ...f.briefValue, mode: 'captured', recipe, rights: modelUse,
      authoring: { source, authorization, blender, correspondence: fixtureCorrespondence(f, source) } });
    const { manifest } = await f.init();
    const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', manifest.path, ...args], f.native);
    const prepared = await cli('prepare-rig');
    function approval(id, kind, fingerprint, subject, reviewedRuntimePath) {
      return f.save(scope.taskRoot + '/review-' + id + '.json', {
        kind, human: false, decision: 'approved', fingerprint, reason: 'Synthetic publication evidence.', reviewer: id,
        ...(reviewedRuntimePath && { reviewedRuntimePath }),
        modelReview: { schemaVersion: 'hephaera-model-review/v1', subject, verdict: 'pass', findings: [], summary: 'Fixture passed.',
          reviewer: { id, mode: 'higher-effort', model: 'fixture', effort: 'high' },
          workers: [{ id: 'author', model: 'fixture', effort: 'low' }] }
      });
    }
    const rigReview = approval('rig-qa', 'rig', prepared.inspection.sha256, prepared.review.subject);
    const baked = await cli('bake', '--rig-review', rigReview.path);
    const { effectiveEngine: id, contractSha256, definitionSha256, registrySha256, selectionSource } =
      read(f.root, scope.host + '/state.json').policy.engine;
    assert.equal(selectionSource, 'default');
    const artifacts = Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(file =>
      [file, f.save(scope.taskRoot + '/' + file + '.txt', 'Synthetic ' + file)]));
    const observation = f.save(scope.taskRoot + '/release-observation.json', {
      schemaVersion: 'hephaera-performance-runtime/v1', qualification: 'production', manifest, package: baked.package,
      clip: 'PerformanceFace', clock, engine: { id, contractSha256, definitionSha256, registrySha256 },
      build: f.save(scope.taskRoot + '/release-build.txt', 'Synthetic build'), device: 'synthetic fixture',
      checks: { actualEngine: true, normalSpeed: true, closeUp: true, gameplayCamera: true, bodyOwnership: true,
        pause: true, seek: true, interrupt: true, cleanup: true, twoActors: true, audioSync: false },
      timing: { maxDriftSamples: 0, displayFramesPerSecond: 60, observedFrames: 240 }, artifacts
    });
    await approveCandidateFixtures(f, cli);
    const review = await cli('review', '--runtime-evidence', observation.path);
    const decision = approval('runtime-qa', 'final-model', review.fingerprint, review.subject, review.reviewedRuntimePath);
    const accepted = await cli('record', '--kind', 'final-model', '--reviewer', 'runtime-qa', '--evidence', decision.path);
    const destination = 'assets/models/release';
    const evidence = f.save(scope.taskRoot + '/distribution.txt', 'Synthetic distribution authority');
    const grant = f.save(scope.taskRoot + '/release-grant.json', { schemaVersion: 'hephaera-performance-promotion-authorization/v1',
      task, manifest, package: baked.package, decision: accepted.decision, destination, authorized: true, expiresAt: late, evidence });
    const start = f.calls.length, link = fs.linkSync, hash = runtimeFiles.hash;
    const stageGlb = path.posix.dirname(baked.package.path) + '/performance.glb';
    let linked = false, changed = false, scannedLinkedReceipt = false;
    phase.mock.method(fs, 'linkSync', (from, to) => {
      link(from, to);
      if (to.endsWith('-published.json')) {
        linked = true;
        if (change === 'editable') {
          changed = true;
          const file = f.file(baked.blend.path), bytes = fs.readFileSync(file);
          bytes[0] ^= 1;
          fs.writeFileSync(file, bytes);
        }
      }
    });
    function installEngineMarker() {
      changed = true;
      fs.writeFileSync(f.file('ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: 6000.0.0f1\n');
    }
    const guardReferences = voiceHandoff.assertNoProtectedVoiceReferences;
    if (markerChange) phase.mock.method(voiceHandoff, 'assertNoProtectedVoiceReferences', (root, references) => {
      const result = guardReferences(root, references);
      if (linked && !changed && references[0]?.path?.endsWith('-published.json')) {
        scannedLinkedReceipt = true;
        if (change === 'engine-marker') installEngineMarker();
      }
      return result;
    });
    if (change === 'engine-marker-read') {
      const open = fs.openSync;
      phase.mock.method(fs, 'openSync', (file, ...args) => {
        if (scannedLinkedReceipt && !changed && file === f.file('package.json')) installEngineMarker();
        return open(file, ...args);
      });
    }
    phase.mock.method(runtimeFiles, 'hash', (file, ...args) => {
      const digest = hash(file, ...args);
      if (!markerChange && !changed && linked === afterLink
          && file === f.file(evidence.path) && fs.existsSync(f.file(destination))) {
        changed = true;
        if (change === 'engine') generate(f.root, 'BABYLONJS', { inline: true });
        else if (change === 'task') fs.unlinkSync(f.file(scope.taskRoot + '/TASK.md'));
        else if (change === 'candidate') fs.appendFileSync(f.file(stageGlb), 'changed staged candidate');
        else phase.mock.method(Date, 'now', () => Date.parse(early) + 1);
      }
      return digest;
    });
    const offender = { engine: 'ENGINE.md', 'engine-marker': 'UNITY', 'engine-marker-read': 'Engine discovery',
      task: 'TASK.md', candidate: stageGlb, editable: path.basename(baked.blend.path),
      model: modelUse.path, track: trackGrant.path, authoring: authorization.path }[change];
    const expectedMessage = {
      engine: 'Source or rig evidence changed during final publication checks.',
      'engine-marker': 'Existing engine evidence (UNITY) conflicts with THREEJS.',
      'engine-marker-read': 'Engine discovery changed during receipt commitment.',
      task: 'Source or rig evidence changed during final publication checks.',
      candidate: 'The verified portable candidate changed during publication checks.',
      editable: 'Performance input changed:'
    }[change] ?? 'The performance source authorization expired:';
    await assert.rejects(cli('promote', '--destination', destination, '--authorization', grant.path), error => {
      assert.ok(error.message.includes(expectedMessage));
      assert.ok(error.message.includes(offender));
      return true;
    });
    assert.equal(linked, afterLink);
    assert.ok(changed);
    assert.ok(!fs.existsSync(f.file(destination)));
    assert.ok(!fs.readdirSync(f.file(scope.host + '/promotion')).some(file => /-(published|complete)\.json$/.test(file)));
    assert.deepEqual(f.calls.slice(start).filter(item => item.operation === 'move-directory').map(item => item.request.directoryMove.action),
      ['publish', 'withdraw']);
    if (markerChange) {
      fs.unlinkSync(f.file('ProjectSettings/ProjectVersion.txt'));
      const result = await cli('promote', '--destination', destination, '--authorization', grant.path);
      assert.equal(result.promoted, true);
    }
  });
});

isolatedTest('publication', 'a rig decision rechecks live rights and the verified stage at commitment', async t => {
  for (const role of ['model', 'rig', 'editable source', 'rig map']) for (const edge of ['before link', 'after link']) {
    await t.test(role + ' ' + edge, async sub => {
      const f = fixture(sub);
      const deadline = '2044-01-01T00:00:00Z', permanent = '2099-01-01T00:00:00Z';
      const source = f.save('models/rig-review.blend', 'Original fixture authoring source');
      const tool = f.save('tools/rig-review-blender', 'Fixture executable identity');
      const modelUse = f.save('models/rig-review-model-use.json', { ...read(f.root, f.briefValue.rights),
        expiresAt:role === 'model' ? deadline : permanent });
      const rigUse = f.save('models/rig-review-authoring-use.json', { schemaVersion:'bubo-performance-input-authorization/v1',
        task, purpose:'model-to-performance', scope:'rig-authoring', source,
        expiresAt:role === 'rig' ? deadline : permanent, authorized:true });
      f.save(f.brief.path, { ...f.briefValue, rights:modelUse,
        authoring:{ source, authorization:rigUse, blender:{ path:f.file(tool.path), sha256:tool.sha256 },
          correspondence:fixtureCorrespondence(f, source) } });
      const { manifest } = await f.init();
      const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', manifest.path, ...args], f.native);
      const rig = await cli('prepare-rig');
      const reviewer = { id:'rig-reviewer', model:'fixture', effort:'high', mode:'higher-effort' };
      const worker = { id:'rig-worker', model:'fixture', effort:'medium' };
      const evidence = f.save(scope.taskRoot + '/rig-pass.json', { kind:'rig', human:false,
        reviewer:reviewer.id, decision:'approved', fingerprint:rig.inspection.sha256, reason:'Synthetic rig review.',
        modelReview:{ schemaVersion:'hephaera-model-review/v1', subject:rig.review.subject, verdict:'pass',
          summary:'Exact fixture.', findings:[], reviewer, workers:[worker] } });
      const record = () => cli('record', '--kind', 'rig', '--reviewer', reviewer.id, '--evidence', evidence.path);
      const decisionPath = f.file(scope.host + '/decisions/rig/000001.json');
      const asset = role === 'editable source' ? source : role === 'rig map' ? f.recipeValue.rig : undefined;
      const originalAsset = asset && fs.readFileSync(f.file(asset.path));
      const { openSync, fsyncSync, linkSync } = fs, now = Date.now;
      let pending, linked = false, changed = false;
      function changeEvidence() {
        changed = true;
        if (asset) fs.appendFileSync(f.file(asset.path), ' ');
      }
      const time = sub.mock.method(Date, 'now', () => changed && !asset ? Date.parse(deadline) : now());
      const open = sub.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        const fd = openSync(file, flags, ...rest);
        if (typeof file === 'string' && file.startsWith(decisionPath + '.') && file.endsWith('.pending')) pending = fd;
        return fd;
      });
      const sync = sub.mock.method(fs, 'fsyncSync', fd => {
        fsyncSync(fd);
        if (fd === pending && edge === 'before link') changeEvidence();
      });
      const link = sub.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to);
        if (to === decisionPath) {
          linked = true;
          if (edge === 'after link') changeEvidence();
        }
      });
      const before = f.calls.length;
      await assert.rejects(record(), error => {
        assert.match(error.message, asset ? /chang/i : /performance source authorization expired/);
        assert.ok(error.message.includes((asset ?? (role === 'model' ? modelUse : rigUse)).path));
        return true;
      });
      assert.ok(changed);
      assert.equal(linked, edge === 'after link');
      assert.ok(!fs.existsSync(decisionPath));
      assert.deepEqual(f.calls.slice(before).map(call => call.operation), ['prepare-rig']);
      for (const instrument of [time, open, sync, link]) instrument.mock.restore();
      if (asset) fs.writeFileSync(f.file(asset.path), originalAsset);
      const accepted = await record();
      assert.equal(accepted.verdict, 'pass');
      assert.equal((await f.later('status')).reviews.rig.recordedVerdict, 'pass');
    });
  }
});

isolatedTest('publication', 'silent review commitments retain authority and the exact verified bake', async t => {
  for (const role of ['model', 'rig', 'editable source', 'rig map', 'bake receipt']) {
    const authority = role === 'model' || role === 'rig';
    for (const operation of authority ? ['review', 'record'] : ['record']) {
      for (const boundary of ['before link', 'after link']) await t.test(role + ' ' + operation + ' ' + boundary, async phase => {
        const f = fixture(phase);
        const deadline = '2044-01-01T00:00:00Z', permanent = '2099-01-01T00:00:00Z';
        const expiry = selected => selected === role ? deadline : permanent;
        const source = f.save('models/silent-review.blend', 'Original silent fixture authoring source');
        const tool = f.save('tools/silent-review-blender', 'Fixture executable identity');
        const modelUse = f.save('models/silent-model-use.json', { ...read(f.root, f.briefValue.rights), expiresAt:expiry('model') });
        const rigUse = f.save('models/silent-rig-use.json', { schemaVersion:'bubo-performance-input-authorization/v1',
          task, purpose:'model-to-performance', scope:'rig-authoring', source, expiresAt:expiry('rig'), authorized:true });
        f.save(f.brief.path, { ...f.briefValue, rights:modelUse,
          authoring:{ source, authorization:rigUse, blender:{ path:f.file(tool.path), sha256:tool.sha256 },
            correspondence:fixtureCorrespondence(f, source) } });
        const { manifest } = await f.init();
        const cli = (op, ...args) => run([op, '--root', f.root, '--manifest', manifest.path, ...args], f.native);
        const rig = await cli('prepare-rig');
        const reviewer = { id:'silent-reviewer', model:'fixture', effort:'high', mode:'higher-effort' };
        const worker = { id:'silent-worker', model:'fixture', effort:'medium' };
        function acceptance(kind, fingerprint, subject, reviewedRuntimePath) {
          return f.save(scope.taskRoot + '/silent-' + kind + '-review.json', { kind, fingerprint, reviewer:reviewer.id,
            human:false, decision:'approved', reason:'Synthetic silent fixture review.', reviewedRuntimePath,
            modelReview:{ schemaVersion:'hephaera-model-review/v1', subject, verdict:'pass', summary:'Exact fixture.',
              findings:[], reviewer, workers:[worker] } });
        }
        const baked = await cli('bake', '--rig-review', acceptance('rig', rig.inspection.sha256, rig.review.subject).path);
        const { effectiveEngine:id, contractSha256, definitionSha256, registrySha256 } = read(f.root, scope.host + '/state.json').policy.engine;
        const evidence = f.save(scope.taskRoot + '/silent-runtime.json', { schemaVersion:'hephaera-performance-runtime/v1',
          qualification:'production', manifest, package:baked.package, clip:'PerformanceFace', clock,
          engine:{ id, contractSha256, definitionSha256, registrySha256 }, device:'Synthetic fixture',
          build:f.save(scope.taskRoot + '/silent-build.json', {}),
          artifacts:Object.fromEntries(['closeUp','gameplay','playbackLog','profile'].map(name =>
            [name, f.save(scope.taskRoot + '/silent-' + name + '.json', { name })])),
          checks:{ actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true,
            pause:true, seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:false },
          timing:{ maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:240 } });
        const review = () => cli('review', '--runtime-evidence', evidence.path);
        await approveCandidateFixtures(f, cli);
        const current = operation === 'record' && await review();
        const decision = current && acceptance('final-model', current.fingerprint, current.subject, current.reviewedRuntimePath);
        const folder = f.file(scope.host + (operation === 'review' ? '/runtime-review' : '/decisions/final-model'));
        const asset = { 'editable source': source, 'rig map': f.recipeValue.rig, 'bake receipt': baked.bakeReceipt }[role];
        const changedReference = asset ?? (role === 'model' ? modelUse : rigUse);
        const { openSync, fsyncSync, linkSync } = fs;
        const calls = f.calls.length;
        let pending, changed = false, linked = false;
        const realNow = Date.now;
        phase.mock.method(Date, 'now', () => changed && authority ? Date.parse(deadline) + 1 : realNow());
        function changeEvidence() {
          assert.equal(f.calls.slice(calls).filter(call => call.operation === 'verify-package').length, 1);
          changed = true;
          if (!authority) {
            assert.ok(asset?.path);
            fs.appendFileSync(f.file(asset.path), ' ');
          }
        }
        phase.mock.method(fs, 'openSync', (file, ...args) => {
          const fd = openSync(file, ...args);
          if (typeof file === 'string' && path.dirname(file) === folder && args[0] === 'wx+' && file.endsWith('.pending')) pending = fd;
          return fd;
        });
        phase.mock.method(fs, 'fsyncSync', fd => {
          fsyncSync(fd);
          if (boundary === 'before link' && fd === pending && !changed) changeEvidence();
        });
        phase.mock.method(fs, 'linkSync', (from, to) => {
          linkSync(from, to);
          if (path.dirname(to) === folder && /^(?:[a-f0-9]{64}|000001)\.json$/.test(path.basename(to))) {
            linked = true;
            if (boundary === 'after link') changeEvidence();
          }
        });
        const command = current ? cli('record', '--kind', 'final-model', '--reviewer', reviewer.id, '--evidence', decision.path) : review();
        await assert.rejects(command, error => {
          assert.match(error.message, authority ? /source authorization expired/ : /chang/i);
          assert.ok(error.message.includes(changedReference.path));
          return true;
        });
        assert.ok(changed);
        assert.equal(linked, boundary === 'after link');
        assert.ok(!fs.readdirSync(folder).some(name => /^(?:[a-f0-9]{64}|000001)\.json$/.test(name)));
      });
    }
  }
});

function approvedRecordingFixture(f, { outputPath = 'inputs/approved-recording.wav', expiry, authoring } = {}) {
  const output = f.save(outputPath, fixtureWav());
  const take = { output, language: 'english', playable: clock };
  const use = f.save('inputs/approved-recording-use.json', { schemaVersion: 'hephaera-performance-dialogue-use/v1',
    task, purpose, take, allowed: true, evidence: f.evidence, expiresAt: expiry });
  const track = f.save('inputs/recording-speech.json', { ...f.trackValue, kind: 'speech' });
  const authorization = f.save('inputs/recording-speech-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task, purpose: 'model-to-performance', scope: 'speech-animation', source: track, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const recipe = f.save('inputs/recording-recipe.json', { ...f.recipeValue, mode: 'generated', sources: [{ track, authorization }] });
  const ancestry = { schemaVersion: 'hephaera-performance-speech-ancestry/v1', track, original: output, clock,
    playableStart: '0', playableEnd: clock.length, evidence: f.save('inputs/recording-timing.txt', 'Synthetic timing evidence.') };
  const reviewer = { id: 'fixture-speech-reviewer', model: 'fixture', effort: 'high', mode: 'higher-effort' };
  const reviewed = f.save('inputs/recording-ancestry.json', { ...ancestry, reviewer: reviewer.id, modelReview: {
    schemaVersion: 'hephaera-model-review/v1', subject: importedSpeechSubject(ancestry), verdict: 'pass',
    summary: 'Synthetic recording timeline.', findings: [], reviewer, workers: [{ id: 'fixture-worker', model: 'fixture', effort: 'medium' }]
  } });
  f.save(f.brief.path, { ...f.briefValue, mode: 'generated', recipe, audio: { kind: 'recording', ...take, authorization: use },
    speechAncestry: [reviewed], authoring });
  return output;
}

isolatedTest('publication', 'the real host routes keep voiced runtime evidence guarded through review and promotion', async t => {
  for (const boundary of ['retained package verification', 'public playback after native dispatch',
    'runtime observation', 'publication revalidation', 'current grant']) {
    await t.test(boundary, async phase => {
      let active, invalid = false, publicExpired = false, armed = false;
      const f = fixture(phase, envelope => {
        if (armed && boundary === 'public playback after native dispatch' && envelope.operation === 'verify-package')
          publicExpired = true;
        return envelope;
      }, true, operation => {
        if (operation === 'verify-package') active = 'retained package verification';
      });
      const expiry = '2044-01-01T00:00:00Z', deadline = Date.parse(expiry);
      phase.mock.method(Date, 'now', () => deadline + (invalid ? 1 : -1));
      const source = f.save('models/voiced-release.blend', 'Original synthetic authoring source');
      const tool = f.save('tools/voiced-release-blender', 'Synthetic fixture executable identity');
      const authorization = f.save('models/voiced-authoring-grant.json', {
        schemaVersion:'bubo-performance-input-authorization/v1', task, purpose:'model-to-performance',
        authorized:true, scope:'rig-authoring', source, expiresAt:'2099-01-01T00:00:00Z'
      });
      const audio = { assetId:'forge-line', playableStart:'0', playableEnd:clock.length };
      const output = approvedRecordingFixture(f, { outputPath:'assets/dialogue/forge-line.wav', expiry,
        authoring:{ source, authorization, blender:{ path:f.file(tool.path), sha256:tool.sha256 },
          correspondence:fixtureCorrespondence(f, source), audio } });
      const { manifest } = await f.init();
      const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', manifest.path, ...args], f.native);
      const rig = await cli('prepare-rig');
      const reviewer = { id:'fixture-reviewer', model:'fixture', effort:'high', mode:'higher-effort' };
      function approval(kind, fingerprint, subject, reviewedRuntimePath) {
        return f.save(scope.taskRoot + '/voiced-' + kind + '-review.json', { kind, fingerprint, reviewedRuntimePath,
          human:false, decision:'approved', reason:'Synthetic evidence with exact playback clock and WAV.', reviewer:reviewer.id,
          modelReview:{ schemaVersion:'hephaera-model-review/v1', subject, reviewer, verdict:'pass', summary:'Synthetic evidence.',
            findings:[], workers:[{ id:'fixture-worker', model:'fixture', effort:'medium' }] } });
      }
      const rigReview = approval('rig', rig.inspection.sha256, rig.review.subject);
      const baked = await cli('bake', '--rig-review', rigReview.path);
      assert.deepEqual(read(f.root, baked.package).audio, audio);
      const { effectiveEngine:id, contractSha256, definitionSha256, registrySha256 } = read(f.root, scope.host + '/state.json').policy.engine;
      const observation = f.save(scope.taskRoot + '/voiced-runtime.json', { schemaVersion:'hephaera-performance-runtime/v1',
        qualification:'production', manifest, package:baked.package, clip:'PerformanceFace', clock, audio, audioFile:output,
        engine:{ id, contractSha256, definitionSha256, registrySha256 },
        build:f.save(scope.taskRoot + '/voiced-build.json', {}), device:'synthetic host publication fixture',
        artifacts:Object.fromEntries(['closeUp','gameplay','playbackLog','profile'].map(name =>
          [name, f.save(scope.taskRoot + '/voiced-' + name + '.json', { name })])),
        checks:{ actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true,
          pause:true, seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:true },
        timing:{ maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:240 } });
      const destination = 'assets/models/voiced-release', target = f.file(destination);
      const review = () => cli('review', '--runtime-evidence', observation.path);
      await approveCandidateFixtures(f, cli);
      let grant;
      if (boundary === 'publication revalidation' || boundary === 'current grant') {
        const accepted = await review();
        const decision = approval('final-model', accepted.fingerprint, accepted.subject, accepted.reviewedRuntimePath);
        const record = await cli('record', '--kind', 'final-model', '--reviewer', reviewer.id, '--evidence', decision.path);
        grant = f.save(scope.taskRoot + '/voiced-promotion.json', {
          schemaVersion:'hephaera-performance-promotion-authorization/v1', task, manifest, package:baked.package,
          decision:record.decision, destination, authorized:true, expiresAt:'2099-01-01T00:00:00Z',
          evidence:f.save(scope.taskRoot + '/voiced-promotion-evidence.json', { destination }),
          audioDistribution:{ assetId:audio.assetId, publishedFile:output,
            rights:f.save(scope.taskRoot + '/voiced-distribution.json', { allowed:true, output }) }
        });
      }
      const nativeRun = f.native.run;
      phase.mock.method(f.native, 'run', async (...args) => {
        if (args[0] === 'verify-package' && boundary === 'public playback after native dispatch') {
          args[1] = { ...args[1], checkPlayback() {
            if (publicExpired) throw new Error('Synthetic public playback grant expired.');
          } };
        }
        try {
          const result = await nativeRun(...args);
          active = args[0] === 'verify-package' ? 'runtime observation' : undefined;
          return result;
        } catch (error) {
          active = undefined;
          throw error;
        }
      });
      const revalidate = f.native.revalidatePublication;
      phase.mock.method(f.native, 'revalidatePublication', (...args) => {
        const previous = active;
        if (fs.existsSync(target)) active = 'publication revalidation';
        try { return revalidate(...args); }
        finally { active = previous; }
      });

      let beforeMove;
      if (boundary === 'current grant') {
        const moveDirectory = f.native.moveDirectory;
        phase.mock.method(f.native, 'moveDirectory', (...args) => {
          const move = args[2];
          assert.equal(move.action, 'publish');
          const file = f.file(move.source + '/package.json');
          beforeMove = { file, stamp: fs.statSync(file, { bigint: true }) };
          return moveDirectory(...args);
        });
      }
      const wav = f.file(output.path), physical = fs.statSync(wav, { bigint:true });
      const attempted = [], reads = new Map();
      const afterExpiry = file => { if ((invalid || publicExpired) && file === wav) attempted.push('path'); };
      monitorPathReads(phase, afterExpiry);
      const isWav = fd => {
        const state = fs.fstatSync(fd, { bigint:true });
        return state.dev === physical.dev && state.ino === physical.ino;
      };
      monitorDescriptorReads(phase, fd => {
        if ((invalid || publicExpired) && isWav(fd)) attempted.push('descriptor');
      }, afterExpiry);
      const monitoredRead = fs.readSync;
      phase.mock.method(fs, 'readSync', (fd, ...args) => {
        const count = monitoredRead(fd, ...args);
        if (armed && count > 0 && isWav(fd) && active) {
          reads.set(active, (reads.get(active) ?? 0) + count);
          if (active === boundary && count >= 65536) invalid = true;
        }
        return count;
      });

      const previousCalls = f.calls.length;
      const publication = f.file(scope.host + '/promotion'), reviews = f.file(scope.host + '/runtime-review');
      const records = folder => fs.existsSync(folder) ? fs.readdirSync(folder) : [];
      const previousReviews = records(reviews);
      armed = true;
      const command = grant ? cli('promote', '--destination', destination, '--authorization', grant.path) : review();
      if (boundary === 'current grant') {
        const result = await command;
        assert.equal(result.promoted, true);
        assert.ok(beforeMove && !fs.existsSync(beforeMove.file));
        const published = fs.statSync(f.file(destination + '/package.json'), { bigint: true });
        for (const field of ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'])
          assert.equal(published[field], beforeMove.stamp[field], 'owned runtime package keeps its ' + field + ' through publication');
        assert.deepEqual(result.output.find(file => file.path === destination + '/package.json'),
          { path: destination + '/package.json', sha256: baked.package.sha256 });
        assert.ok(records(publication).some(name => name.endsWith('-complete.json')));
        for (const inspected of ['retained package verification', 'runtime observation', 'publication revalidation'])
          assert.ok(reads.get(inspected) >= Number(physical.size), 'positive current WAV through ' + inspected);
      } else if (boundary === 'public playback after native dispatch') {
        await assert.rejects(command, /Synthetic public playback grant expired/);
        assert.ok(publicExpired);
        assert.deepEqual(attempted, [], 'native readmission must recheck public authority before reading the WAV');
        assert.deepEqual(records(reviews), previousReviews);
        assert.ok(f.calls.slice(previousCalls).some(call => call.operation === 'verify-package'));
      } else {
        await assert.rejects(command, /Dialogue-use grant expired/);
        assert.ok(invalid && reads.get(boundary) >= 65536, 'the selected verified descriptor yielded an actual first WAV chunk');
        assert.deepEqual(attempted, [], 'zero physical or optimized WAV read attempts after expiry');
        assert.deepEqual(records(reviews), previousReviews);
        assert.ok(!records(publication).some(name => /-(?:published|complete)\.json$/.test(name)));
        assert.equal(fs.existsSync(target), false);
        const ran = f.calls.slice(previousCalls);
        assert.equal(ran.some(call => call.operation === 'verify-package'), boundary !== 'retained package verification');
        assert.equal(ran.some(call => call.request.directoryMove?.action === 'publish'), boundary === 'publication revalidation');
      }
    });
  }
});

test('publication rechecks recording ownership after final guarded policy reads', async t => {
  const f = fixture(t);
  const voice = require('../commands/lib/voice-pipeline.cjs');
  const mediaCommand = require('../commands/lib/media-pipeline-command.cjs');
  const { generate: generateVoice } = require('../commands/lib/media-pipeline-contract.cjs');
  generateVoice({ root: f.root, domain: 'VOICE', inline: true });
  const staging = '.art-staging/custom-dialogue/held-voice';
  const voiceRights = f.save('inputs/pending-voice-rights.json', { schemaVersion: 'bubo-media-rights/v1', task,
    owner: 'Synthetic fixture', promptRightsConfirmed: true, generationAllowed: false });
  const pendingBrief = f.save('inputs/pending-voice.json', { schemaVersion: 'hephaera-voice-brief/v1',
    kind: 'preset-speech', purpose, provider: 'CLOUD', spatialization: '2d', loopIntent: false,
    technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 }, request: { rights: voiceRights,
      budget: { maximumOutputs: 1, maximumBytesPerOutput: 262144, maximumTotalBytes: 262144, maximumAudioSeconds: 10 },
      items: [{ id: 'line', prompt: 'Synthetic fixture.', voice: { language: 'english', preset: 'fixture', expression: '' } }] } });
  const pending = await mediaCommand.run(voice, ['init', '--root', f.root, '--task', task, '--asset', 'held-voice',
    '--version', 'v1', '--brief', pendingBrief.path, '--staging-root', staging]);
  assert.equal(pending.generation, false);
  const output = approvedRecordingFixture(f);
  const { manifest } = await f.init();
  const state = read(f.root, scope.host + '/state.json');
  const initResult = identity(f.root, scope.host + '/init-result.json');
  const publication = f.native.revalidatePublication(f.root, { ...scope, task, asset, version }, state, manifest, initResult);
  const verify = publication.prepareRecheck();
  fs.mkdirSync(f.file(staging), { recursive: true });
  const copy = f.file(staging + '/pending.wav');
  const open = fs.openSync;
  let injected = false;
  const spy = t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (file === f.file('STYLE.md') && !injected) {
      fs.copyFileSync(f.file(output.path), copy);
      injected = true;
    }
    return fd;
  });
  assert.throws(verify, /VOICE-managed input requires the exact VOICE asset/);
  assert.ok(injected && fs.existsSync(copy));
  spy.mock.restore();
  fs.unlinkSync(copy);
  publication.recheck();
});

function cloneDeclarationFixture(f, transcript, recording) {
  const voice = require('../commands/lib/voice-pipeline.cjs');
  const lifecycle = require('../commands/lib/media-pipeline-state.cjs');
  const audio = recording ?? f.save('private/source.wav', fixtureWav());
  const evidence = f.save('private/source-consent.txt', 'Synthetic fixture source consent.');
  const rights = f.save('private/source-rights.json', { schemaVersion: 'bubo-voice-reference-rights/v1', task,
    owner: 'Synthetic fixture', audio, transcript, recordingRightsConfirmed: true });
  const consent = f.save('private/source-consent.json', { schemaVersion: 'bubo-voice-consent/v1', task, speaker: 'Synthetic fixture',
    audio, transcript, speakerRightsConfirmed: true, consentGranted: true, scope: 'local-voice-cloning', sourceEvidence: evidence });
  const reference = { audio, transcript, rights, consent };
  const localUse = f.save('private/local-use.json', { schemaVersion: 'hephaera-voice-local-use/v1', task, purpose,
    scope: 'local-voice-cloning', references: [{ itemId: 'line', ...reference }], generationAllowed: false, sourceEvidence: evidence });
  const promptRights = f.save('private/prompt-rights.json', { schemaVersion: 'bubo-media-rights/v1', task, owner: 'Synthetic fixture',
    promptRightsConfirmed: true, generationAllowed: false });
  const license = f.save('private/license.json', { schemaVersion: 'bubo-media-license-evidence/v1', accepted: true,
    backends: ['qwen3-tts-base'], licenseIds: ['fixture-only'] });
  const installation = f.save('private/installation.json', { schemaVersion: 'bubo-media-installation/v1', backend: 'qwen3-tts-base', licenses: [license] });
  const brief = { schemaVersion: 'hephaera-voice-brief/v1', kind: 'consented-cloning', purpose, provider: 'LOCAL', spatialization: '2d',
    loopIntent: false, localUse, technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 },
    request: { rights: promptRights, installation, settings: { device: 'cuda:0', precision: 'bfloat16', offload: 'none' },
      budget: { maximumOutputs: 1, maximumBytesPerOutput: 4096, maximumTotalBytes: 4096, maximumAudioSeconds: 10, maximumPixels: 4096 },
      items: [{ id: 'line', prompt: 'Synthetic fixture.', negativePrompt: '', seed: 4, loopCandidate: false,
        voice: { language: 'english', preset: null, expression: '', reference, sampling: { maximumNewTokens: 64, doSample: true,
          temperature: .9, topK: 50, topP: 1, repetitionPenalty: 1, subtalkerDoSample: true,
          subtalkerTemperature: .9, subtalkerTopK: 50, subtalkerTopP: 1 } } }] } };
  let cloningConsentSources;
  voice.validateBrief(brief, { root: f.root, task, recordCloningConsentSources: sources => { cloningConsentSources = sources; } });
  const saved = f.save('private/cloning-brief.json', brief);
  return () => lifecycle.init({ root: f.root, task, domain: 'VOICE', modality: 'consented-cloning', asset: 'late-custody', version: 'v1',
    brief: saved, stagingRoot: '.art-staging/private-voice-copy', cloningConsentSources,
    referenceMapper: (ref, trail) => voice.mapReference(ref, trail, { document: 'brief', root: f.root, brief }) });
}

test('initialization withdraws its receipt when an unchanged authored track becomes a protected VOICE reference', async t => {
  const f = fixture(t);
  require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
  const track = f.file(f.recipeValue.sources[0].track.path);
  const original = fs.readFileSync(track), before = fs.statSync(track, { bigint: true });
  const copy = f.save('private/authored-copy.txt', original);
  const declare = cloneDeclarationFixture(f, copy);
  const canonical = f.file(scope.host + '/init-result.json');
  const unlink = fs.unlinkSync;
  let stateFile, openedAfterDeclaration = 0;
  const stopMonitoring = monitorPathReads(t, file => {
    if (stateFile && (file === track || file === f.file(copy.path))) openedAfterDeclaration++;
  });
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (!stateFile && file.startsWith(canonical + '.') && file.endsWith('.pending') && fs.existsSync(canonical))
      ({ stateFile } = declare());
  });
  await assert.rejects(f.init(), /protected VOICE cloning reference/);
  assert.ok(stateFile && fs.existsSync(f.file(stateFile)));
  assert.equal(openedAfterDeclaration, 0);
  assert.equal(fs.existsSync(canonical), false);
  const after = fs.statSync(track, { bigint: true });
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(after[field], before[field]);
  stopMonitoring();
  assert.deepEqual(fs.readFileSync(track), original);
});

isolatedTest('ownership', 'a sibling rig rejection stops first bake launch, result acceptance and receipt commitment', async t => {
  const childScript = `
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const bake = ${fixtureBake.toString()};
const [operation, ...args] = process.argv.slice(2);
assert.equal(operation, 'bake');
const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, index) => args.slice(index * 2, index * 2 + 2)));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const requestBytes = fs.readFileSync(flags['--request']), contextBytes = fs.readFileSync(flags['--host-context']);
const request = JSON.parse(requestBytes), context = JSON.parse(contextBytes);
assert.equal(request.bakeReceipt, undefined);
function bind(name) { return { path: name, sha256: hash(fs.readFileSync(name)) }; }
function save(name, value) {
  fs.mkdirSync(path.posix.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value), { flag: 'wx' });
  return bind(name);
}
const data = { manifest: request.manifest, stage: 'baked', valid: true, ...bake(process.cwd(), request, context.roots.staging, save, bind) };
fs.writeFileSync('first-bake-child.json', JSON.stringify({ pid: process.pid, requestId: request.requestId }), { flag: 'wx' });
process.stdout.write(JSON.stringify({ schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow: 'model-to-performance',
  operation, status: 'succeeded', requestId: request.requestId, requestSha256: hash(requestBytes), hostContextSha256: hash(contextBytes), data }));
`;
  for (const approval of ['inline', 'recorded']) {
    for (const boundary of ['launch', 'before result read', 'during result read', 'commit']) await t.test(`${approval} at ${boundary}`, async phase => {
      const f = fixture(phase);
      const source = f.save('models/first-bake-rig.blend', 'synthetic reviewed Blender source');
      const authorization = f.save('models/first-bake-rig-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
        purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
      const executable = f.save('tools/first-bake-blender', 'synthetic executable identity');
      f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization, correspondence: fixtureCorrespondence(f, source),
        blender: { path: f.file(executable.path), sha256: executable.sha256 } } });
      const { manifest } = await f.init();
      const inspected = await f.later('prepare-rig');
      await f.later('compose');
      const reviewer = { id: 'first-bake-rig-pass', model: 'fixture', effort: 'high', mode: 'higher-effort' };
      const accepted = {
        kind: 'rig', human: false, reviewer: reviewer.id, decision: 'approved', fingerprint: inspected.inspection.sha256,
        reason: 'Accept synthetic fixture clearance.',
        modelReview: { schemaVersion: 'hephaera-model-review/v1', subject: inspected.review.subject, reviewer,
          workers: [{ id: 'first-bake-rig-author', model: 'fixture', effort: 'medium' }], verdict: 'pass', summary: 'Fixture.', findings: [] }
      };
      const review = f.save(scope.taskRoot + '/reviews/first-bake-rig-pass.json', accepted);
      const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', manifest.path, ...args], f.native);
      if (approval === 'recorded') {
        const recorded = await cli('record', '--kind', 'rig', '--reviewer', reviewer.id, '--evidence', review.path);
        assert.equal(recorded.verdict, 'pass');
      }
      const sibling = await f.init({ version: 'first-bake-sibling' });
      const siblingRig = await f.later('prepare-rig', sibling.manifest.path);
      assert.equal(siblingRig.inspection.sha256, inspected.inspection.sha256);
      const rejectingReviewer = { ...reviewer, id: 'first-bake-sibling-rejection' };
      const rejection = f.save(scope.taskRoot + '/reviews/first-bake-sibling-rejection.json', {
        ...accepted, decision: 'rejected', reviewer: rejectingReviewer.id,
        modelReview: { ...accepted.modelReview, reviewer: rejectingReviewer, verdict: 'revise', findings: ['Repair the shared clearance.'] }
      });
      const rejected = await run(['record', '--root', f.root, '--manifest', sibling.manifest.path,
        '--kind', 'rig', '--reviewer', rejectingReviewer.id, '--evidence', rejection.path], f.native);
      assert.equal(rejected.verdict, 'revise');
      const history = path.dirname(path.dirname(f.file(rejected.decision.path)));
      const held = f.file('private/first-bake-sibling-history');
      fs.mkdirSync(path.dirname(held), { recursive: true });
      fs.renameSync(history, held);
      const receipt = f.file(scope.host + '/bake-result.json');
      const nativeReceipt = f.file(scope.output + '/bake-receipt.json');
      const childEvidence = f.file('first-bake-child.json');
      f.save('model-to-performance', childScript);
      assert.equal(fs.existsSync(receipt), false);
      assert.equal(fs.existsSync(nativeReceipt), false);
      let inserted = false;
      let inject = true;
      function insertRejection() {
        assert.equal(inserted, false);
        fs.renameSync(held, history);
        inserted = true;
      }
      const spawned = [];
      phase.mock.method(require('node:child_process'), 'spawn', (file, args, options) => {
        const launch = { file, args, cwd: options.cwd };
        spawned.push(launch);
        const child = spawn(file, args, options);
        launch.pid = child.pid;
        return child;
      });
      const resultTargets = new Set([
        nativeReceipt,
        ...['editable.blend', 'authored.glb', 'authored-bindings.json', 'verification.json',
          ...['package.json', 'bindings.json', 'performance.glb'].map(name => 'bake-' + 'a'.repeat(32) + '/portable/' + name)]
          .map(name => f.file(scope.staging + '/' + name))
      ]);
      const editable = f.file(scope.staging + '/editable.blend');
      const descriptorPaths = new Map(), opens = [], descriptorReads = [], directReads = [], receiptWrites = [];
      let resultReady = false, editableBytes = 0;
      const { openSync, closeSync, unlinkSync, readFileSync, readSync } = fs;
      // Record selected observations without retaining every read buffer and call
      // stack during all eight real launch and receipt checks.
      phase.after(() => Object.assign(fs, { openSync, closeSync, readFileSync, readSync }));
      fs.openSync = (file, ...args) => {
        if (typeof file === 'string' && file.startsWith(receipt + '.') && file.endsWith('.pending'))
          receiptWrites.push(file);
        const fd = openSync(file, ...args);
        if (resultReady && resultTargets.has(file)) {
          opens.push(file);
          descriptorPaths.set(fd, file);
        }
        return fd;
      };
      fs.closeSync = fd => {
        descriptorPaths.delete(fd);
        return closeSync(fd);
      };
      fs.readFileSync = (file, ...args) => {
        if (descriptorPaths.has(file)) descriptorReads.push(descriptorPaths.get(file));
        else if (resultReady && typeof file === 'string' && resultTargets.has(path.resolve(file))) directReads.push(path.resolve(file));
        return readFileSync(file, ...args);
      };
      fs.readSync = (fd, ...args) => {
        if (descriptorPaths.has(fd)) descriptorReads.push(descriptorPaths.get(fd));
        const bytes = readSync(fd, ...args);
        if (boundary === 'during result read' && inject && !inserted && descriptorPaths.get(fd) === editable && bytes > 0) {
          editableBytes = bytes;
          insertRejection();
        }
        return bytes;
      };
      if (boundary === 'commit') phase.mock.method(fs, 'unlinkSync', file => {
        unlinkSync(file);
        if (inject && !inserted && typeof file === 'string' && file.startsWith(receipt + '.') && file.endsWith('.pending')) {
          assert.equal(fs.statSync(receipt).nlink, 1);
          insertRejection();
        }
      });
      const metadata = { verified: () => ({ ...f.info, executable: process.execPath }) };
      const native = createAdapter({ metadata, async execute(workflow, operation, options, prepared, info, emit, hooks) {
        const envelope = await executePerformanceNative(workflow, operation, options, prepared, info, emit, {
          ...hooks,
          beforeLaunch(ownership) {
            assert.ok(fs.existsSync(f.file(ownership.contextFile)));
            if (inject && boundary === 'launch') insertRejection();
            hooks.beforeLaunch(ownership);
          }
        });
        resultReady = true;
        assert.equal(envelope.data.blend.path, scope.staging + '/editable.blend');
        if (inject && boundary === 'before result read') insertRejection();
        return envelope;
      } });
      const bake = () => native.run('bake', { root: f.root, manifest: manifest.path, ...(approval === 'inline' && { 'rig-review': review.path }) });
      function assertActualChild() {
        assert.equal(spawned.length, 1);
        const { pid, file, args, cwd } = spawned[0];
        assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
        assert.equal(file, process.execPath);
        assert.equal(cwd, f.root);
        assert.deepEqual(args.slice(0, 2), ['model-to-performance', 'bake']);
        const request = JSON.parse(fs.readFileSync(path.resolve(f.root, args[args.indexOf('--request') + 1]), 'utf8'));
        assert.equal(request.bakeReceipt, undefined);
        assert.deepEqual(JSON.parse(fs.readFileSync(childEvidence, 'utf8')), { pid, requestId: request.requestId });
      }
      try {
        await assert.rejects(bake(), /requires review of a changed exact subject/);
        assert.equal(inserted, true);
        assert.equal(fs.existsSync(receipt), false, 'a rejected first bake cannot retain a host result');
        assert.equal(fs.existsSync(nativeReceipt), boundary !== 'launch');
        if (boundary === 'launch') {
          assert.deepEqual(spawned, [], 'the real transport never reached process creation');
          assert.equal(fs.existsSync(childEvidence), false);
        } else assertActualChild();
        if (boundary === 'before result read') {
          assert.deepEqual(opens, []);
          assert.deepEqual(descriptorReads, []);
          assert.deepEqual(directReads, []);
        }
        if (boundary === 'during result read') {
          assert.ok(editableBytes > 0 && opens.includes(editable) && descriptorReads.includes(editable));
        }
        assert.equal(receiptWrites.length, Number(boundary === 'commit'), 'earlier rejection must precede any receipt writer');
      } finally {
        if (inserted) fs.renameSync(history, held);
        inject = false;
      }
      if (boundary === 'launch') {
        assert.equal((await bake()).valid, true, 'the otherwise identical first authoring stays usable');
        assertActualChild();
        assert.ok(opens.includes(nativeReceipt) && descriptorReads.includes(nativeReceipt),
          'receive the exact native receipt through the real protected result path');
        assert.ok(fs.readFileSync(nativeReceipt).length > 0);
        assert.ok(directReads.includes(nativeReceipt), 'the direct read monitor observes a positive native receipt control');
        assert.ok(fs.existsSync(receipt));
      }
    });
  }
});

isolatedTest('ownership', 'retained stage writes withdraw their new receipt when native evidence or custody changes at unlink', async t => {
  const cases = [
    { name: 'curves', operation: 'compose', stage: 'composition', artifact: (_root, data) => data.curves.path },
    { name: 'rig inspection', operation: 'prepare-rig', stage: 'rig', artifact: (_root, data) => data.inspection.path },
    { name: 'authored bake bindings', operation: 'bake', stage: 'bake', artifact: (root, data) => read(root, data.bakeReceipt).authoredBindings.path },
    { name: 'portable GLB', operation: 'bake', stage: 'bake', artifact: (_root, data) => path.posix.dirname(data.package.path) + '/performance.glb' },
    { name: 'curves declared as protected VOICE', operation: 'compose', stage: 'composition', artifact: (_root, data) => data.curves.path, custody: true },
    { name: 'portable GLB declared as protected VOICE', operation: 'bake', stage: 'bake',
      artifact: (_root, data) => path.posix.dirname(data.package.path) + '/performance.glb', custody: true }
  ];
  for (const { name, operation, stage, artifact, custody } of cases) await t.test(name, async sub => {
    let artifactFile, previousBytes, declare, transcript, originalStat, stateFile;
    const f = fixture(sub, envelope => {
      if (envelope.operation === operation) {
        artifactFile = f.file(artifact(f.root, envelope.data));
        if (custody) {
          previousBytes = fs.readFileSync(artifactFile);
          transcript = f.save('private/output-copy.txt', previousBytes);
          declare = cloneDeclarationFixture(f, transcript);
          originalStat = fs.statSync(artifactFile, { bigint: true });
        }
      }
      return envelope;
    });
    if (custody) require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
    if (operation !== 'compose') {
      const source = f.save('models/stage-rig.blend', 'synthetic Blender source');
      const authorization = f.save('models/stage-rig-use.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
        purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
      const executable = f.save('tools/stage-blender', 'synthetic executable');
      f.save(f.brief.path, { ...f.briefValue, authoring: { source, authorization, correspondence: fixtureCorrespondence(f, source),
        blender: { path: f.file(executable.path), sha256: executable.sha256 } } });
    }
    const { manifest } = await f.init();
    const options = { root: f.root, manifest: manifest.path };
    if (operation === 'bake') {
      const prepared = await f.later('prepare-rig');
      const reviewer = { id: 'stage-rig-reviewer', model: 'fixture', effort: 'high', mode: 'higher-effort' };
      options['rig-review'] = f.save(scope.taskRoot + '/reviews/stage-rig.json', {
        kind: 'rig', human: false, reviewer: reviewer.id, decision: 'approved', fingerprint: prepared.inspection.sha256,
        modelReview: { schemaVersion: 'hephaera-model-review/v1', subject: prepared.review.subject, reviewer,
          workers: [{ id: 'stage-rig-author', model: 'fixture', effort: 'medium' }], verdict: 'pass', summary: 'Synthetic fixture.', findings: [] }
      }).path;
    }
    const retained = f.file(scope.host + '/' + stage + '-result.json');
    const unlink = fs.unlinkSync;
    let changed = false, openedAfterDeclaration = 0;
    const readCheck = monitorPathReads(sub, file => {
      if (custody && stateFile && [artifactFile, f.file(transcript.path)].includes(file)) openedAfterDeclaration++;
    });
    const mutation = sub.mock.method(fs, 'unlinkSync', file => {
      unlink(file);
      if (!changed && typeof file === 'string' && file.startsWith(retained + '.') && file.endsWith('.pending') && fs.existsSync(retained)) {
        changed = true;
        if (custody) {
          ({ stateFile } = declare());
        } else {
          previousBytes = fs.readFileSync(artifactFile);
          const altered = Buffer.from(previousBytes);
          altered[0] ^= 1;
          fs.writeFileSync(artifactFile, altered);
        }
      }
    });
    await assert.rejects(f.native.run(operation, options),
      custody ? /protected VOICE cloning reference/ : /stage evidence changed|verified portable candidate changed/);
    assert.ok(changed);
    assert.equal(fs.existsSync(retained), false);
    mutation.mock.restore();
    readCheck();
    assert.equal((await f.later('status')).mode, 'directed');
    assert.ok(fs.existsSync(artifactFile));
    if (custody) {
      assert.equal(openedAfterDeclaration, 0);
      assert.ok(fs.existsSync(f.file(stateFile)));
      const stat = fs.statSync(artifactFile, { bigint: true });
      for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(stat[field], originalStat[field]);
      assert.deepEqual(fs.readFileSync(artifactFile), previousBytes);
      assert.deepEqual(fs.readFileSync(f.file(transcript.path)), previousBytes);
      return;
    }
    fs.writeFileSync(artifactFile, previousBytes);
    const accepted = await f.native.run(operation, options);
    const originalReceipt = fs.readFileSync(retained);
    assert.deepEqual(await f.native.run(operation, options), accepted);
    assert.deepEqual(fs.readFileSync(retained), originalReceipt);
  });
});

test('composition rechecks engine discovery after the final approved recording read', async t => {
  const f = fixture(t);
  const wav = approvedRecordingFixture(f);
  const { manifest } = await f.init();
  const retained = f.file(scope.host + '/composition-result.json');
  const open = fs.openSync;
  let changed = false;
  const mutation = t.mock.method(fs, 'openSync', (file, ...args) => {
    const descriptor = open(file, ...args);
    if (!changed && file === f.file(wav.path) && fs.existsSync(retained) && fs.statSync(retained).nlink === 1) {
      f.save('project.godot', '[application]\nconfig/name = "New engine marker"\n');
      changed = true;
    }
    return descriptor;
  });
  await assert.rejects(f.later('compose', manifest.path), /Engine discovery changed during receipt commitment/);
  assert.ok(changed);
  assert.equal(fs.existsSync(retained), false);
  mutation.mock.restore();
  fs.unlinkSync(f.file('project.godot'));
  assert.equal((await f.later('status')).mode, 'generated');
  assert.equal((await f.later('compose', manifest.path)).stage, 'composed');
});

isolatedTest('bake', 'bake requires the exact independently reviewed rig and keeps the Blender selection immutable', async t => {
  let mutateContactResult = data => data;
  let beforeBakeConsumer = () => {};
  let afterBakeConsumer = () => {};
  let substituted, missingVerification, corruptGeneratedComposition, generatedComposition;
  let mutateTimingResult = data => data;
  const f = fixture(t, (envelope, save) => {
    if (envelope.operation === 'contact-qa') envelope.data = mutateContactResult(envelope.data);
    if (envelope.operation === 'contact-timing') envelope.data = mutateTimingResult(envelope.data);
    if (envelope.operation === 'verify-package' && substituted)
      envelope.data.blend = save(scope.staging + '/substitute.blend', 'substitute whose hash is valid');
    if (envelope.operation === 'bake' && missingVerification) delete envelope.data.verification;
    if (envelope.operation === 'bake' && corruptGeneratedComposition) {
      const name = scope.output + '/composition/receipt.json';
      generatedComposition = fs.readFileSync(f.file(name));
      const composition = JSON.parse(generatedComposition);
      save(name, { ...composition, curves: { ...composition.curves, sha256:'e'.repeat(64) } });
    }
    afterBakeConsumer(envelope.operation);
    return envelope;
  }, true, operation => beforeBakeConsumer(operation));
  const source = f.save('models/smith.blend', 'synthetic Blender source');
  const authorization = f.save('models/authoring-grant.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
    task, purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
  const fixtureTool = f.save('tools/fixture-blender', 'synthetic executable identity for transport fixture');
  const blender = { path: f.file(fixtureTool.path), sha256: fixtureTool.sha256 };
  const authoring = {source, authorization, blender, bodyClip:'Forge idle'};
  const embeddedGrant = f.save('models/embedded-model-use.json', { ...read(f.root, f.briefValue.rights), model: source });
  const embeddedApproval = f.save('models/embedded-approval.json', approvalForEmbedded());
  function approvalForEmbedded() {
    const review = read(f.root, f.briefValue.acceptance.model);
    return { ...review, source, modelReview: { ...review.modelReview, subject: 'source-model/' + source.sha256 } };
  }
  f.save(f.brief.path, { ...f.briefValue, model: source, rights: embeddedGrant, acceptance: { model: embeddedApproval }, authoring });
  await assert.rejects(f.init(), /selected body clip requires exact reviewed Blender correspondence/);
  f.save(f.brief.path, { ...f.briefValue, authoring });
  await assert.rejects(f.init(), /requires exact reviewed Blender correspondence/);
  const correspondence = fixtureCorrespondence(f, source, authoring.bodyClip);
  f.save(f.brief.path, { ...f.briefValue, authoring: {...authoring, correspondence, bodyClip:'Unexpected clip'} });
  await assert.rejects(f.init(), /exact approved model, editable rig and selected body clip/);
  f.save(f.brief.path, { ...f.briefValue, authoring: {...authoring, correspondence} });
  const initialized = await f.init();
  const operations = f.file(operationFolder), initializationHistory = new Set(fs.readdirSync(operations));
  await assert.rejects(f.native.run('bake', { root: f.root, manifest: initialized.manifest.path, 'rig-review': 'reviews/rig.json' }), /prepare-rig/);
  const prepared = await f.later('prepare-rig');
  const reviewer = { id: 'fixture-reviewer', model: 'fixture-model', effort: 'medium', mode: 'higher-effort' };
  const worker = { id: 'fixture-worker', model: 'fixture-model', effort: 'medium' };
  const fingerprint = prepared.inspection.sha256;
  const decision = { kind: 'rig', human: false, decision: 'approved', reviewer: reviewer.id, fingerprint, reason: 'Synthetic test',
    modelReview: { schemaVersion: 'hephaera-model-review/v1', subject: prepared.review.subject, workers: [worker],
      reviewer, summary: 'Synthetic evidence matches fixture.', findings: [], verdict: 'pass' } };
  let review = f.save(scope.taskRoot + '/reviews/rig.json', decision);
  const bake = () => f.native.run('bake', { root: f.root, manifest: initialized.manifest.path, 'rig-review': review.path });
  const reviewAlias = f.file(scope.taskRoot + '/reviews/rig-alias.json');
  fs.linkSync(f.file(review.path), reviewAlias);
  const callsBeforeRigAlias = f.calls.length;
  await assert.rejects(bake(), /single.link/);
  assert.equal(f.calls.length, callsBeforeRigAlias);
  fs.unlinkSync(reviewAlias);
  await assert.rejects(bake(), /strictly higher reasoning effort/);
  review = f.save(review.path, { ...decision, modelReview: { ...decision.modelReview, reviewer: { ...reviewer, effort: 'high' } } });
  const orphan = f.save(scope.output + '/composition/curves.json', 'orphaned composition tracks');
  const callsBeforeOrphan = f.calls.length;
  await assert.rejects(bake(), /composition inventory is incomplete/);
  assert.equal(f.calls.length, callsBeforeOrphan);
  fs.unlinkSync(f.file(orphan.path));
  await assert.rejects(bake(), /composition inventory is incomplete/);
  assert.equal(f.calls.length, callsBeforeOrphan);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file(orphan.path))), []);
  fs.rmdirSync(path.dirname(f.file(orphan.path)));
  corruptGeneratedComposition = true;
  await assert.rejects(bake(), /input changed: .*composition\/curves\.json/);
  assert.ok(!fs.existsSync(f.file(scope.host + '/bake-result.json')));
  assert.ok(f.calls.at(-1).request.bakeReceipt === undefined);
  fs.writeFileSync(f.file(scope.output + '/composition/receipt.json'), generatedComposition);
  corruptGeneratedComposition = false;
  const baked = await bake();
  assert.equal(baked.valid, true);
  assert.deepEqual(f.calls.at(-1).request.bakeReceipt, baked.bakeReceipt);
  assert.equal(f.calls.at(-1).request.bodyClip, 'Forge idle');
  assert.deepEqual(f.calls.at(-1).context.tools[0], { ...blender, kind: 'blender' });
  const publishedOwner = nativeOwnership.describe(f.root, f.scope).attempt;
  await t.test('a surviving publication witness prevents a foreign stage receipt from being admitted as legacy', async sub => {
    const journal = f.file(publishedOwner + '/stage-result-publication.json');
    const witness = f.file(publishedOwner + '/stage-result-publication-publication.json');
    const receipt = f.file(scope.host + '/bake-result.json');
    const original = fs.statSync(receipt, { bigint: true });
    assert.equal(read(f.root, publishedOwner + '/finished.json').outcome, 'completed');
    assert.ok(fs.statSync(witness).isFile());
    fs.renameSync(journal, journal + '.retained');
    fs.renameSync(receipt, receipt + '.retained');
    fs.copyFileSync(receipt + '.retained', receipt);
    assert.notEqual(fs.statSync(receipt, { bigint: true }).ino, original.ino);
    const pathReads = [];
    const watch = monitorPathReads(sub, file => { if (file === receipt) pathReads.push(file); });
    try {
      const start = f.calls.length;
      assert.match((await f.later('status')).reason, /bake receipt is incomplete/);
      await assert.rejects(f.later('verify-package'), /bake receipt is incomplete/);
      await assert.rejects(bake(), /bake receipt is incomplete/);
      assert.equal(f.calls.length, start);
      assert.deepEqual(pathReads, [], 'The foreign legacy-looking receipt must stay unopened.');
    } finally {
      watch();
      fs.unlinkSync(receipt);
      fs.renameSync(receipt + '.retained', receipt);
      fs.renameSync(journal + '.retained', journal);
    }
    assert.equal(fs.statSync(receipt, { bigint: true }).ino, original.ino);
    assert.equal((await f.later('status')).stage, 'baked');
  });
  missingVerification = true;
  await assert.rejects(bake(), /omitted the exact verification artifact/);
  missingVerification = false;
  assert.deepEqual((await bake()).bakeReceipt, baked.bakeReceipt);
  await f.later('verify-package');
  assert.deepEqual(f.calls.at(-1).context.references.find(ref => ref.path === review.path), { ...review, kind: 'review' });
  assert.deepEqual(f.calls.at(-1).request.bakeReceipt, baked.bakeReceipt);
  assert.deepEqual(f.calls.at(-1).context.references.find(ref => ref.path === baked.bakeReceipt.path),
    { ...baked.bakeReceipt, kind:'input' });
  assert.deepEqual((await f.later('validate')).bakeReceipt, baked.bakeReceipt);
  const hostBake = scope.host + '/bake-result.json';
  const legacyBake = read(f.root, hostBake);
  delete legacyBake.verification;
  const modernStage = f.file('modern-bake-result.json'), modernHistory = f.file('modern-operation-history');
  function archiveBakeOperations(directory) {
    const entries = fs.readdirSync(operations).filter(name => !initializationHistory.has(name));
    fs.mkdirSync(directory);
    for (const name of entries) fs.renameSync(path.join(operations, name), path.join(directory, name));
    return entries;
  }
  async function withLegacyBake(value, check) {
    fs.renameSync(f.file(hostBake), modernStage);
    // Simulate legacy stage receipts while keeping the real earlier initialization witnessed.
    const history = archiveBakeOperations(modernHistory);
    f.save(hostBake, value);
    try { await check(); }
    finally {
      archiveBakeOperations(f.file('legacy-operation-history-' + crypto.randomUUID()));
      fs.unlinkSync(f.file(hostBake));
      fs.renameSync(modernStage, f.file(hostBake));
      for (const name of history) fs.renameSync(path.join(modernHistory, name), path.join(operations, name));
      fs.rmdirSync(modernHistory);
    }
  }
  await t.test('a legacy receipt replacement during admission is never opened', async sub => {
    await withLegacyBake(legacyBake, async () => {
      const pipeline = require('../commands/lib/performance-pipeline.cjs');
      const { observeFiles } = pipeline, canonical = f.file(hostBake);
      const original = f.file('original-legacy-receipt.json');
      let replaced = false;
      const checkpoint = sub.mock.method(pipeline, 'observeFiles', (root, message) => {
        const observation = observeFiles(root, message);
        if (message !== 'Performance stage evidence changed during receipt commitment:') return observation;
        return { ...observation, verify() {
          observation.verify();
          if (replaced) return;
          fs.renameSync(canonical, original);
          fs.copyFileSync(original, canonical);
          replaced = true;
        } };
      });
      const unopened = monitorPathReads(sub, file => {
        assert.ok(!replaced || file !== canonical, 'The unverified legacy receipt must stay unopened.');
      });
      const start = f.calls.length;
      try {
        await assert.rejects(bake(), /legacy performance stage result does not match its retained admission/);
        assert.equal(replaced, true);
        assert.equal(f.calls.length, start);
      } finally {
        unopened();
        checkpoint.mock.restore();
        if (replaced) {
          fs.unlinkSync(canonical);
          fs.renameSync(original, canonical);
        }
      }
    });
  });
  await withLegacyBake(legacyBake, async () => {
    assert.equal((await f.later('status')).stage, 'baked');
    const beforeRetry = f.calls.length, canonical = f.file(hostBake);
    const original = f.file('admitted-legacy-bake.json');
    const native = fs.statSync(f.file(baked.bakeReceipt.path), { bigint: true });
    await assert.rejects(f.later('bake'), /Record a passing independent rig review/);
    assert.equal(f.calls.length, beforeRetry);
    assert.equal((await f.later('status')).stage, 'baked');
    fs.renameSync(canonical, original);
    fs.copyFileSync(original, canonical);
    const unopened = monitorPathReads(t, file => assert.notEqual(file, canonical, 'A different legacy receipt inode must remain unopened.'));
    try {
      await assert.rejects(bake(), /legacy performance stage result does not match its retained admission/);
      assert.equal(f.calls.length, beforeRetry);
    } finally {
      unopened();
      fs.unlinkSync(canonical);
      fs.renameSync(original, canonical);
    }
    require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
    for (const boundary of ['recovery', 'launch rehash']) await t.test(`legacy receipt custody is checked before descriptor reads at ${boundary}`, async sub => {
      const copy = f.save('private/admitted-legacy-receipt-copy.txt', fs.readFileSync(canonical));
      const declare = cloneDeclarationFixture(f, copy);
      const { openSync, closeSync } = fs;
      const targets = new Set([canonical, f.file(copy.path)]), descriptors = new Set();
      let active = boundary === 'recovery', stateFile, declaringOpens = 0, protectedOpens = 0, descriptorReads = 0, directReads = 0;
      if (!active) beforeBakeConsumer = operation => { if (operation === 'bake') active = true; };
      const observeOpen = sub.mock.method(fs, 'openSync', (file, ...args) => {
        const name = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
        const resolved = typeof name === 'string' ? path.resolve(name) : name;
        const tracked = targets.has(resolved);
        if (tracked && stateFile) protectedOpens++;
        const fd = openSync(file, ...args);
        if (tracked) descriptors.add(fd);
        if (active && !stateFile && resolved === canonical) {
          declaringOpens++;
          ({ stateFile } = declare());
        }
        return fd;
      });
      monitorDescriptorReads(sub, fd => {
        if (stateFile && descriptors.has(fd)) descriptorReads++;
      }, file => {
        if (stateFile && targets.has(file)) directReads++;
      });
      const observeClose = sub.mock.method(fs, 'closeSync', fd => {
        descriptors.delete(fd);
        return closeSync(fd);
      });
      try {
        await assert.rejects(bake(), /protected VOICE cloning reference/);
        assert.ok(stateFile);
        assert.equal(declaringOpens, 1);
        assert.equal(protectedOpens, 0);
        assert.equal(descriptorReads, 0);
        assert.equal(directReads, 0);
        assert.equal(f.calls.length, beforeRetry);
      } finally {
        beforeBakeConsumer = () => {};
        observeOpen.mock.restore();
        observeClose.mock.restore();
        if (stateFile) {
          const directory = path.dirname(f.file(stateFile));
          fs.renameSync(directory, f.file('private/retained-legacy-receipt-' + boundary.replaceAll(' ', '-')));
          fs.rmdirSync(path.dirname(directory));
        }
      }
    });
    assert.deepEqual((await bake()).bakeReceipt, baked.bakeReceipt);
    assert.equal(f.calls.length, beforeRetry + 1);
    assert.deepEqual(f.calls.at(-1).request.bakeReceipt, baked.bakeReceipt);
    const recovered = fs.statSync(f.file(baked.bakeReceipt.path), { bigint: true });
    assert.deepEqual([recovered.ino, recovered.mtimeNs], [native.ino, native.mtimeNs]);
  });
  const originalStageLocation = f.file(hostBake);
  fs.renameSync(originalStageLocation, modernStage);
  fs.copyFileSync(modernStage, originalStageLocation);
  const noForeignRead = monitorPathReads(t, file => assert.notEqual(file, originalStageLocation));
  const beforeForeign = f.calls.length;
  assert.match((await f.later('status')).reason, /settled performance stage result does not match/);
  await assert.rejects(f.later('verify-package'), /settled performance stage result does not match/);
  assert.equal(f.calls.length, beforeForeign);
  noForeignRead();
  fs.unlinkSync(originalStageLocation);
  fs.renameSync(modernStage, originalStageLocation);
  const modernStat = fs.statSync(originalStageLocation, { bigint: true });
  const exactStageBytes = fs.readFileSync(originalStageLocation);
  const editedStageBytes = Buffer.from(exactStageBytes);
  editedStageBytes[editedStageBytes.indexOf('rigReview')] = 'R'.charCodeAt(0);
  fs.writeFileSync(originalStageLocation, editedStageBytes);
  assert.equal(fs.statSync(originalStageLocation, { bigint: true }).ino, modernStat.ino);
  await assert.rejects(f.later('verify-package'), /settled performance stage result does not match/);
  assert.equal(f.calls.length, beforeForeign);
  fs.writeFileSync(originalStageLocation, exactStageBytes);
  const retainedBytes = fs.readFileSync(f.file(baked.bakeReceipt.path));
  f.save(baked.bakeReceipt.path, { tampered:true });
  await assert.rejects(f.later('verify-package'), /input changed/);
  f.save(baked.bakeReceipt.path, retainedBytes);
  for (const file of [baked.blend.path, path.posix.dirname(baked.package.path) + '/performance.glb',
    path.posix.dirname(baked.package.path) + '/bindings.json']) {
    const original = fs.readFileSync(f.file(file));
    f.save(file, 'changed');
    assert.equal((await f.later('status')).stage, 'stale');
    f.save(file, original);
  }
  assert.equal((await f.later('status')).stage, 'baked');
  substituted = true;
  await assert.rejects(f.later('verify-package'), /substituted a retained package/);
  substituted = false;
  const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', initialized.manifest.path, ...args], f.native);
  function parkRigDecision(recorded) {
    const canonical = f.file(recorded.decision.path);
    const binding = path.dirname(canonical) + '-bindings/' + path.basename(canonical, '.json');
    const held = f.file(scope.taskRoot + '/reviews/retained-' + recorded.reviewer);
    fs.mkdirSync(held);
    const body = path.join(held, 'decision.json'), markers = path.join(held, 'bindings');
    return {
      canonical,
      binding,
      hide() {
        fs.renameSync(canonical, body);
        fs.renameSync(binding, markers);
      },
      restore() {
        fs.renameSync(markers, binding);
        fs.renameSync(body, canonical);
      }
    };
  }
  await t.test('verification and export compare the admitted rig review with the native bake receipt', async () => {
    const alternateReviewer = { ...reviewer, id: 'alternate-invocation', effort: 'high' };
    const alternate = f.save(scope.taskRoot + '/reviews/alternate-rig.json', {
      ...decision, reviewer: alternateReviewer.id,
      modelReview: { ...decision.modelReview, reviewer: alternateReviewer }
    });
    await withLegacyBake({ ...read(f.root, hostBake), rigReview: alternate }, async () => {
      const before = f.calls.length;
      for (const operation of ['verify-package', 'export'])
        await assert.rejects(cli(operation), /baked inventory differs from the exact rig approval/);
      assert.equal(f.calls.length, before);
    });
  });
  await t.test('bake consumers leave protected authored and portable files unread before native execution', async sub => {
    require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
    const portableGlb = path.posix.dirname(baked.package.path) + '/performance.glb';
    const cases = [['verify-package', baked.blend.path], ['export', portableGlb]];
    for (const [operation, input] of cases) {
      for (const boundary of ['preflight', 'launch']) await sub.test(`${operation} at ${boundary}`, async checkpoint => {
        const original = f.file(input), copy = f.save('private/bake-consumer-copy.txt', fs.readFileSync(original));
        const declare = cloneDeclarationFixture(f, copy);
        let stateFile, protectedOpens = 0;
        const activate = () => { ({ stateFile } = declare()); };
        if (boundary === 'preflight') activate();
        else beforeBakeConsumer = actual => { if (actual === operation) activate(); };
        const start = f.calls.length;
        const spy = monitorPathReads(checkpoint, file => {
          if (stateFile && (file === original || file === f.file(copy.path))) protectedOpens++;
        });
        try {
          await assert.rejects(cli(operation), /protected VOICE cloning reference/);
          assert.ok(stateFile);
          assert.equal(f.calls.length, start);
          assert.equal(protectedOpens, 0);
        } finally {
          beforeBakeConsumer = () => {};
          spy();
          if (stateFile) {
            const declaration = path.dirname(f.file(stateFile));
            fs.renameSync(declaration, f.file(`private/retained-${operation}-${boundary}-custody`));
            fs.rmdirSync(path.dirname(declaration));
          }
        }
      });
    }
  });
  await t.test('a newly retained rig rejection during launch-time bake verification stops the native consumer', async sub => {
    const rejectingReviewer = { ...reviewer, id: 'launch-rig-rejection', effort: 'high' };
    const rejection = f.save(scope.taskRoot + '/reviews/bake-launch-rejection.json', {
      ...decision, decision: 'rejected', reviewer: rejectingReviewer.id,
      modelReview: { ...decision.modelReview, reviewer: rejectingReviewer, verdict: 'revise', findings: ['Correct rig clearance.'] }
    });
    const recorded = await cli('record', '--kind', 'rig', '--reviewer', rejectingReviewer.id, '--evidence', rejection.path);
    assert.equal(recorded.verdict, 'revise');
    const parked = parkRigDecision({ ...recorded, reviewer: rejectingReviewer.id });
    const missing = parked.canonical + '.held';
    const binding = path.join(parked.binding, recorded.decision.sha256, 'committed');
    assert.ok(fs.lstatSync(binding).isDirectory());
    const initialCalls = f.calls.length;
    fs.renameSync(parked.canonical, missing);
    try {
      const invalidHistory = /review history is missing a committed or unwitnessed decision/;
      await assert.rejects(cli('verify-package'), invalidHistory);
      await assert.rejects(cli('bake', '--rig-review', review.path), invalidHistory);
      assert.equal(f.calls.length, initialCalls, 'A missing latest decision cannot launch with the earlier approval.');
      const repairReviewer = { ...reviewer, id: 'replacement-after-missing-rig', effort: 'high' };
      const repair = f.save(scope.taskRoot + '/reviews/replacement-after-missing-rig.json', {
        ...decision, reviewer: repairReviewer.id,
        modelReview: { ...decision.modelReview, reviewer: repairReviewer }
      });
      await assert.rejects(cli('record', '--kind', 'rig', '--reviewer', repairReviewer.id, '--evidence', repair.path), invalidHistory);
      assert.ok(!fs.existsSync(parked.canonical) && fs.lstatSync(binding).isDirectory());
    } finally { fs.renameSync(missing, parked.canonical); }
    // Park the complete synthetic append before exercising a genuinely new rejection during launch.
    parked.hide();
    const start = f.calls.length, open = fs.openSync;
    let launching = false, inserted = false;
    beforeBakeConsumer = operation => { if (operation === 'verify-package') launching = true; };
    const spy = sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (launching && !inserted && file === f.file(baked.blend.path)) {
        parked.restore();
        inserted = true;
      }
      return fd;
    });
    try {
      await assert.rejects(cli('verify-package'), /Retained bake evidence changed during native verification: .*\/decisions\/rig/);
      assert.equal(inserted, true);
      assert.equal(f.calls.length, start);
    } finally {
      spy.mock.restore();
      beforeBakeConsumer = () => {};
      if (inserted) parked.hide();
    }
  });
  await t.test('launch verifies the already admitted stage receipt before reading a same-path replacement', async sub => {
    const canonical = f.file(hostBake), held = canonical + '.held';
    const source = f.save('private/substituted-bake-transcript.txt', 'A separately declared synthetic cloning transcript.');
    const { stateFile } = cloneDeclarationFixture(f, source)();
    const start = f.calls.length, hash = runtimeFiles.hash;
    let launching = false, substituted = false, opened = 0;
    beforeBakeConsumer = operation => { if (operation === 'verify-package') launching = true; };
    const stopMonitoring = monitorPathReads(sub, file => {
      if (substituted && (file === canonical || file === f.file(source.path))) opened++;
    });
    const replacement = sub.mock.method(runtimeFiles, 'hash', (file, ...args) => {
      if (launching && file === canonical && !substituted) {
        fs.renameSync(canonical, held);
        fs.copyFileSync(f.file(source.path), canonical);
        substituted = true;
      }
      return hash(file, ...args);
    });
    try {
      await assert.rejects(cli('verify-package'), /Retained file identity changed before reading/);
      assert.equal(substituted, true);
      assert.equal(opened, 0);
      assert.equal(f.calls.length, start);
    } finally {
      replacement.mock.restore();
      stopMonitoring();
      beforeBakeConsumer = () => {};
      if (substituted) {
        fs.unlinkSync(canonical);
        fs.renameSync(held, canonical);
      }
      const declaration = path.dirname(f.file(stateFile));
      fs.renameSync(declaration, f.file('private/retained-replaced-bake-custody'));
      fs.rmdirSync(path.dirname(declaration));
    }
  });
  await t.test('final launch rights reads cannot release a changed retained bake receipt', async sub => {
    const canonical = f.file(hostBake), held = canonical + '.held';
    const bindings = f.file(path.posix.dirname(baked.package.path) + '/bindings.json');
    const grant = f.file(authorization.path), hash = runtimeFiles.hash, stat = fs.lstatSync;
    const start = f.calls.length;
    let launching = false, checkedBytes = false, removed = false;
    beforeBakeConsumer = operation => { if (operation === 'verify-package') launching = true; };
    sub.mock.method(runtimeFiles, 'hash', (file, ...args) => {
      const digest = hash(file, ...args);
      if (launching && file === bindings) checkedBytes = true;
      return digest;
    });
    sub.mock.method(fs, 'lstatSync', (file, options) => {
      if (checkedBytes && !removed && file === grant && options?.bigint) {
        fs.renameSync(canonical, held);
        removed = true;
      }
      return stat(file, options);
    });
    try {
      await assert.rejects(cli('verify-package'), /Retained bake evidence changed during native verification: .*\/bake-result\.json/);
      assert.equal(removed, true);
      assert.equal(f.calls.length, start);
    } finally {
      beforeBakeConsumer = () => {};
      sub.mock.restoreAll();
      if (removed) fs.renameSync(held, canonical);
    }
  });
  await t.test('an exact bake receipt cannot be bound after missing its original physical snapshot', async sub => {
    const canonical = f.file(hostBake), start = f.calls.length, stat = fs.lstatSync;
    const pipeline = require('../commands/lib/performance-pipeline.cjs');
    const observeReceiptEvidence = pipeline.observeReceiptEvidence;
    let awaitingRetainedStat = false, omitted = false;
    sub.mock.method(pipeline, 'observeReceiptEvidence', (root, message) => {
      const custody = observeReceiptEvidence(root, message);
      if (message !== 'Retained bake evidence changed during native verification:') return custody;
      return { ...custody, observe(ref) {
        custody.observe(ref);
        if (ref === hostBake) awaitingRetainedStat = true;
      } };
    });
    sub.mock.method(fs, 'lstatSync', (file, options) => {
      if (awaitingRetainedStat && !omitted && file === canonical && options?.bigint && options.throwIfNoEntry === false) {
        omitted = true;
        return undefined;
      }
      return stat(file, options);
    });
    await assert.rejects(cli('verify-package'), /A retained bake file has no original single-link identity: .*\/bake-result\.json/);
    assert.equal(omitted, true);
    assert.equal(f.calls.length, start);
  });
  await t.test('a distinct latest rig approval remains verified during launch and result reads', async sub => {
    const freshReviewer = { ...reviewer, id: 'replacement-latest-rig', effort: 'high' };
    const latestEvidence = f.save(scope.taskRoot + '/reviews/replacement-latest-rig.json', {
      ...decision, reviewer: freshReviewer.id, modelReview: { ...decision.modelReview, reviewer: freshReviewer }
    });
    const recorded = await cli('record', '--kind', 'rig', '--reviewer', freshReviewer.id, '--evidence', latestEvidence.path);
    assert.equal(recorded.verdict, 'pass');
    assert.notDeepEqual(latestEvidence, review);
    const evidence = f.file(latestEvidence.path), bytes = fs.readFileSync(evidence);
    try {
      for (const boundary of ['launch', 'postflight']) {
        await sub.test(boundary, async phase => {
          let active = false, changed = false, rejection;
          const start = f.calls.length, hash = runtimeFiles.hash;
          const monitored = f.file(boundary === 'launch' ? hostBake : baked.blend.path);
          if (boundary === 'launch') beforeBakeConsumer = operation => { if (operation === 'verify-package') active = true; };
          else afterBakeConsumer = operation => { if (operation === 'verify-package') active = true; };
          const mutation = phase.mock.method(runtimeFiles, 'hash', (name, ...args) => {
            const digest = hash(name, ...args);
            if (active && !changed && name === monitored) {
              fs.appendFileSync(evidence, '\n');
              changed = true;
            }
            return digest;
          });
          try {
            await assert.rejects(cli('verify-package'), error => { rejection = error; return true; });
            assert.equal(changed, true);
            assert.equal(f.calls.length, start + Number(boundary === 'postflight'));
            assert.match(rejection.message, /Retained file identity changed before reading|Retained bake evidence changed during native verification: .*\/replacement-latest-rig\.json/);
          } finally {
            mutation.mock.restore();
            beforeBakeConsumer = afterBakeConsumer = () => {};
            if (changed) fs.writeFileSync(evidence, bytes);
          }
        });
      }
    } finally {
      parkRigDecision({ ...recorded, reviewer: freshReviewer.id }).hide();
    }
  });
  const candidateGlb = identity(f.root, path.posix.dirname(baked.package.path) + '/performance.glb');
  const probeValue = { schemaVersion: 'bubo-performance-contact-probes/v1', glb: candidateGlb, clip: 'PerformanceFace', clock, units: 'meters',
    probes: [{ id: 'seal', kind: 'lip-contact', maximumGap: .002,
      first: { mesh: { node: 0, name: 'UpperLip' }, triangle: 0, vertices: [0, 1, 2], weights: [.5, .25, .25] },
      second: { mesh: { node: 1, name: 'LowerLip' }, triangle: 0, vertices: [0, 1, 2], weights: [.5, .25, .25] } }],
    windows: [{ id: 'closure', startTick: '23900', endTick: '24000', stepTicks: '100', probes: ['seal'] }] };
  const plan = f.save(scope.taskRoot + '/probes/closure.json', probeValue);
  const contact = probes => cli('contact-qa', '--probes', probes.path);
  const contactReceipt = () => f.file(scope.host + '/dispatch/' + f.calls.at(-1).request.requestId + '/contact-qa-result.json');
  await t.test('a sibling rig rejection invalidates retained verification and receipt commitment', async sub => {
    const sibling = await f.init({ version: 'sibling-rig-review' });
    const siblingCli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', sibling.manifest.path, ...args], f.native);
    const siblingRig = await siblingCli('prepare-rig');
    assert.equal(siblingRig.inspection.sha256, prepared.inspection.sha256);
    const rejectingReviewer = { ...reviewer, id: 'sibling-rig-rejection', effort: 'high' };
    const rejection = f.save(scope.taskRoot + '/reviews/sibling-rig-rejection.json', {
      ...decision, decision: 'rejected', reviewer: rejectingReviewer.id,
      modelReview: { ...decision.modelReview, reviewer: rejectingReviewer, verdict: 'revise', findings: ['Correct the shared rig clearance.'] }
    });
    const rejected = await siblingCli('record', '--kind', 'rig', '--reviewer', rejectingReviewer.id, '--evidence', rejection.path);
    assert.equal(rejected.verdict, 'revise');
    const history = path.dirname(path.dirname(f.file(rejected.decision.path)));
    const held = f.file('private/sibling-rig-history');
    fs.mkdirSync(path.dirname(held), { recursive: true });
    fs.renameSync(history, held);
    try {
      for (const approval of ['inline', 'retained']) {
        let parked;
        if (approval === 'retained') {
          const recorded = await cli('record', '--kind', 'rig', '--reviewer', reviewer.id, '--evidence', review.path);
          assert.equal(recorded.verdict, 'pass');
          parked = parkRigDecision({ ...recorded, reviewer: 'sibling-rig-parent-pass' });
        }
        try {
          for (const boundary of ['launch', 'native result', 'commit']) await sub.test(`${approval} at ${boundary}`, async phase => {
            let restored = false;
            const restore = () => {
              fs.renameSync(held, history);
              restored = true;
            };
            if (boundary === 'launch') beforeBakeConsumer = operation => { if (operation === 'verify-package') restore(); };
            if (boundary === 'native result') afterBakeConsumer = operation => { if (operation === 'verify-package') restore(); };
            const link = fs.linkSync;
            const onPublish = boundary === 'commit' ? phase.mock.method(fs, 'linkSync', (from, to) => {
              link(from, to);
              if (to === contactReceipt()) restore();
            }) : undefined;
            const before = f.calls.length;
            try {
              await assert.rejects(boundary === 'commit' ? contact(plan) : cli('verify-package'), /requires review of a changed exact subject/);
              assert.equal(restored, true);
              assert.equal(f.calls.length, before + Number(boundary !== 'launch'));
              if (boundary === 'commit') assert.ok(!fs.existsSync(contactReceipt()));
            } finally {
              onPublish?.mock.restore();
              beforeBakeConsumer = afterBakeConsumer = () => {};
              if (restored) fs.renameSync(history, held);
            }
          });
        } finally { parked?.hide(); }
      }
      assert.equal((await cli('verify-package')).valid, true);
    } finally { fs.renameSync(held, f.file('private/sibling-rig-history-complete')); }
  });
  await t.test('native bake consumers reject a removed original host result even when the native candidate is unchanged', async sub => {
    const file = f.file(hostBake), held = file + '.held';
    const refs = [baked.bakeReceipt, baked.blend, candidateGlb];
    for (const operation of ['verify-package', 'export', 'validate', 'contact-qa']) {
      await sub.test(operation, async () => {
        const start = f.calls.length;
        afterBakeConsumer = actual => { if (actual === operation) fs.renameSync(file, held); };
        try {
          await assert.rejects(operation === 'contact-qa' ? contact(plan) : cli(operation),
            /Retained bake evidence changed during native verification: .*\/bake-result\.json/);
          assert.equal(f.calls.length, start + 1);
          assert.deepEqual(refs.map(ref => identity(f.root, ref)), refs);
          assert.equal(fs.existsSync(file), false);
          if (operation === 'contact-qa') assert.equal(fs.existsSync(contactReceipt()), false);
        } finally {
          afterBakeConsumer = () => {};
          if (fs.existsSync(held)) fs.renameSync(held, file);
        }
      });
    }
    await sub.test('removed during protected result reads', async phase => {
      let returned = false, removed = false;
      afterBakeConsumer = operation => { if (operation === 'verify-package') returned = true; };
      const open = fs.openSync;
      const style = f.file('STYLE.md');
      const spy = phase.mock.method(fs, 'openSync', (name, ...args) => {
        const fd = open(name, ...args);
        if (returned && !removed && name === style) {
          fs.renameSync(file, held);
          removed = true;
        }
        return fd;
      });
      try {
        await assert.rejects(cli('verify-package'), /Retained bake evidence changed during native verification: .*\/bake-result\.json/);
        assert.equal(removed, true);
      } finally {
        spy.mock.restore();
        afterBakeConsumer = () => {};
        if (removed) fs.renameSync(held, file);
      }
    });
  });
  await t.test('native bake consumers leave newly protected candidate bytes unread through result commitment', async sub => {
    for (const [operation, source, boundary] of [
      ['verify-package', { path: hostBake }, 'result'], ['validate', baked.blend, 'result'], ['contact-qa', baked.blend, 'commit']
    ]) {
      await sub.test(`${operation} at ${boundary}`, async phase => {
        const original = f.file(source.path), copy = f.save('private/bake-postflight-copy.txt', fs.readFileSync(original));
        const declare = cloneDeclarationFixture(f, copy);
        let stateFile, protectedReads = 0;
        const activate = () => { ({ stateFile } = declare()); };
        const start = f.calls.length;
        const stopMonitoring = monitorPathReads(phase, file => {
          if (stateFile && (file === original || file === f.file(copy.path))) protectedReads++;
        });
        if (boundary === 'result') afterBakeConsumer = actual => { if (actual === operation) activate(); };
        const link = fs.linkSync;
        const linking = boundary === 'commit' ? phase.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (to === contactReceipt()) activate();
        }) : undefined;
        try {
          await assert.rejects(operation === 'contact-qa' ? contact(plan) : cli(operation), /protected VOICE cloning reference/);
          assert.ok(stateFile);
          assert.equal(f.calls.length, start + 1);
          assert.equal(protectedReads, 0);
          if (operation === 'contact-qa') assert.equal(fs.existsSync(contactReceipt()), false);
        } finally {
          afterBakeConsumer = () => {};
          linking?.mock.restore();
          stopMonitoring();
          if (stateFile) {
            const declaration = path.dirname(f.file(stateFile));
            fs.renameSync(declaration, f.file(`private/retained-${operation}-postflight-custody`));
            fs.rmdirSync(path.dirname(declaration));
          }
        }
      });
    }
  });
  const probeAlias = f.file(scope.taskRoot + '/probes/closure-alias.json');
  fs.linkSync(f.file(plan.path), probeAlias);
  const callsBeforeProbeAlias = f.calls.length;
  await assert.rejects(contact(plan), /single.link/);
  assert.equal(f.calls.length, callsBeforeProbeAlias);
  fs.unlinkSync(probeAlias);
  const measured = await contact(plan);
  assert.equal(measured.passed, true);
  assert.equal(measured.failureCount, 0);
  assert.equal(measured.passCount, 2);
  assert.deepEqual(f.calls.at(-1).request, { schemaVersion: 'bubo-performance-request/v1', requestId: f.calls.at(-1).request.requestId,
    operation: 'contact-qa', manifest: initialized.manifest, bakeReceipt: baked.bakeReceipt, contactProbes: plan });
  assert.deepEqual(f.calls.at(-1).context.references.find(ref => ref.path === prepared.inspection.path), { ...prepared.inspection, kind: 'input' });
  assert.deepEqual(f.calls.at(-1).context.permissions, { provisioning: false, promotion: false });
  const retained = read(f.root, measured.receipt);
  assert.equal(retained.schemaVersion, 'hephaera-performance-contact-measurement/v1');
  assert.deepEqual(retained.calibration, { rigReceipt: prepared.rigReceipt, inspection: prepared.inspection, review });
  assert.deepEqual(retained.evidence, measured.evidence);
  assert.deepEqual(retained.bakeReceipt, baked.bakeReceipt);
  const annotationValue = { schemaVersion: contactTiming.ANNOTATIONS, package: baked.package, probes: plan,
    clip: 'PerformanceFace', clock, events: [{ id: 'closure-mark', window: 'closure', probe: 'seal', transition: 'close',
      earliestTick: '24000', latestTick: '24000' }] };
  const annotations = f.save(scope.taskRoot + '/probes/independent-timing.json', annotationValue);
  const time = (measurement = measured.receipt, annotation = annotations) =>
    cli('contact-timing', '--measurement', measurement.path, '--annotations', annotation.path);
  await t.test('contact timing refuses private VOICE bytes as either timing input before reading', async sub => {
    require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
    const waveform = fixtureWav();
    waveform.writeInt16LE(4096, 44);
    const original = f.save('private/timing-source.wav', waveform);
    const transcript = f.save('private/timing-transcript.txt', 'Approved synthetic reference transcript.');
    const copiedMeasurement = f.save(scope.host + '/dispatch/perf-00000000-0000-4000-8000-000000000000/contact-qa-result.json', waveform);
    const copiedAnnotations = f.save(scope.taskRoot + '/probes/copied-timing.json', waveform);
    const { stateFile } = cloneDeclarationFixture(f, transcript, original)();
    const declaration = path.dirname(f.file(stateFile));
    const watched = [original, copiedMeasurement, copiedAnnotations].map(ref => f.file(ref.path));
    const identities = watched.map(file => fs.statSync(file, { bigint: true }));
    const reads = [], descriptors = [];
    monitorPathReads(sub, file => { if (watched.includes(file)) reads.push(file); });
    monitorDescriptorReads(sub, fd => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (identities.some(expected => stat.dev === expected.dev && stat.ino === expected.ino)) descriptors.push(fd);
    });
    const calls = f.calls.length;
    try {
      await assert.rejects(time(copiedMeasurement), /protected VOICE cloning reference/);
      await assert.rejects(time(measured.receipt, copiedAnnotations), /protected VOICE cloning reference/);
      assert.equal(f.calls.length, calls);
      assert.deepEqual(reads, []);
      assert.deepEqual(descriptors, []);
    } finally {
      fs.renameSync(declaration, f.file('private/retained-timing-control-custody'));
      fs.rmdirSync(path.dirname(declaration));
    }
  });
  const timed = await time();
  assert.equal(timed.stage, 'contact-timing-scored');
  assert.equal(timed.passed, false);
  assert.equal(timed.missedEvents, 1);
  const timingDispatch = f.calls.at(-1);
  const expectedTiming = { report: measured.evidence, probes: plan, annotations };
  assert.deepEqual(timingDispatch.request, { schemaVersion: 'bubo-performance-request/v1', requestId: timingDispatch.request.requestId,
    operation: 'contact-timing', manifest: initialized.manifest, bakeReceipt: baked.bakeReceipt, contactTiming: expectedTiming });
  for (const ref of [measured.receipt, retained.request, retained.context, ...Object.values(expectedTiming)]) {
    assert.deepEqual(timingDispatch.context.references.find(item => item.path === ref.path), { ...ref, kind: 'input' });
  }
  const timingReceipt = read(f.root, timed.receipt);
  assert.equal(timingReceipt.schemaVersion, 'hephaera-performance-contact-timing/v1');
  assert.equal(timingReceipt.runtimeBuildSha256, runtimeBuildSha256);
  assert.deepEqual(timingReceipt.measurement, measured.receipt);
  assert.deepEqual(timingReceipt.evidence, timed.evidence);
  assert.deepEqual(identity(f.root, measured.evidence), measured.evidence);
  assert.deepEqual(identity(f.root, baked.package), baked.package);
  await t.test('lip-tooth contact dispatch binds the signed band and only requires its capability when selected', async () => {
    const capabilities = f.info.capability.performance;
    const originalKinds = capabilities.contactProbeKinds;
    const signed = { id: 'labiodental', kind: contactQa.LIP_TOOTH, first: probeValue.probes[0].first,
      teeth: { node: 2, name: 'Teeth' }, minimumClearance: -.001, maximumGap: .002 };
    const signedValue = { ...probeValue, probes: [signed],
      windows: probeValue.windows.map(window => ({ ...window, probes: [signed.id] })) };
    const signedPlan = f.save(scope.taskRoot + '/probes/labiodental.json', signedValue);
    const note = f.save(scope.taskRoot + '/probes/labiodental-timing.json', { ...annotationValue, probes: signedPlan,
      events: annotationValue.events.map(event => ({ ...event, probe: signed.id })) });
    try {
      delete capabilities.contactProbeKinds;
      let before = f.calls.length;
      await assert.rejects(contact(signedPlan), /does not advertise the lip-tooth-contact probe/);
      assert.equal(f.calls.length, before);
      assert.equal((await contact(plan)).passed, true, 'A legacy pin still handles the two-lip spec.');
      const legacyClearance = f.save(scope.taskRoot + '/probes/clearance.json', { ...signedValue,
        probes: [{ id: signed.id, kind: 'tooth-clearance', first: signed.first, teeth: signed.teeth, minimumClearance: 0 }] });
      assert.equal((await contact(legacyClearance)).passed, true, 'A legacy pin still handles lower-bound tooth clearance.');
      capabilities.contactProbeKinds = originalKinds;
      for (const [changes, reason] of [
        [{ minimumClearance: -.01001 }, /calibrated signed thresholds/],
        [{ minimumClearance: .0001 }, /calibrated signed thresholds/],
        [{ maximumGap: -.0001 }, /calibrated signed thresholds/],
        [{ maximumGap: 10.0001 }, /calibrated signed thresholds/],
        [{ teeth: { node: signed.first.mesh.node, name: 'Teeth Alias' } }, /distinct tooth surface/],
        [{ teeth: { node: 4096, name: 'Teeth' } }, /bounded GLB node index/],
        [{ first: { ...signed.first, weights: [.5, .3, .3] } }, /normalized barycentric weights/]
      ]) {
        const invalid = f.save(scope.taskRoot + '/probes/invalid-labiodental.json', { ...signedValue, probes: [{ ...signed, ...changes }] });
        before = f.calls.length;
        await assert.rejects(contact(invalid), reason);
        assert.equal(f.calls.length, before);
      }
      const accepted = await contact(signedPlan);
      assert.equal(accepted.passed, true);
      assert.deepEqual(read(f.root, accepted.evidence).metrics.observations.map(item => [item.kind, item.minimum, item.maximum, item.error]),
        Array(2).fill([signed.kind, signed.minimumClearance, signed.maximumGap, 0]));
      assert.equal((await time(accepted.receipt, note)).missedEvents, 1, 'An always-contact measurement has no new onset.');
      capabilities.contactProbeKinds = originalKinds.filter(kind => kind !== signed.kind);
      before = f.calls.length;
      await assert.rejects(time(accepted.receipt, note), /does not advertise the lip-tooth-contact probe/);
      assert.equal(f.calls.length, before);
      capabilities.contactProbeKinds = originalKinds;

      function rewriteObservation(data, changes, failObservation = false) {
        const body = read(f.root, data.evidence), samples = body.metrics.observations;
        Object.assign(samples[0], changes);
        if (failObservation) Object.assign(body.metrics, { passed: false, failureCount: 1 });
        return { ...data, passed: body.metrics.passed, failureCount: body.metrics.failureCount, evidence: f.save(data.evidence.path, body) };
      }
      for (const changes of [{ kind: 'tooth-clearance' }, { minimum: 0 }, { maximum: .003 }, { tick: '24000' },
        { error: .001 }, { error: undefined }, { value: -.002, error: .001, passed: true }]) {
        mutateContactResult = data => rewriteObservation(data, changes);
        await assert.rejects(contact(signedPlan), /differ from the calibrated signed band or sample schedule/);
        assert.equal(fs.existsSync(contactReceipt()), false);
      }
      mutateContactResult = data => rewriteObservation(data, { value: -.002, error: .001, passed: false }, true);
      const penetrating = await contact(signedPlan);
      assert.equal(penetrating.passed, false);
      assert.equal(penetrating.failureCount, 1);
      before = f.calls.length;
      await assert.rejects(time(penetrating.receipt, note), /penetration below its calibrated minimum/);
      assert.equal(f.calls.length, before);
      mutateContactResult = data => data;
      assert.equal((await contact(signedPlan)).passed, true);
    } finally {
      capabilities.contactProbeKinds = originalKinds;
      mutateContactResult = data => data;
    }
  });
  await t.test('contact timing retains custody of authored bake bytes through its receipt link', async sub => {
    const original = f.file(baked.blend.path), copy = f.save('private/timing-bake-copy.txt', fs.readFileSync(original));
    const declare = cloneDeclarationFixture(f, copy);
    const link = fs.linkSync;
    let stateFile, receipt, protectedReads = 0;
    const stopMonitoring = monitorPathReads(sub, file => {
      if (stateFile && (file === original || file === f.file(copy.path))) protectedReads++;
    });
    const linking = sub.mock.method(fs, 'linkSync', (from, to) => {
      link(from, to);
      if (path.basename(to) !== 'contact-timing-result.json') return;
      receipt = to;
      ({ stateFile } = declare());
    });
    try {
      await assert.rejects(time(), /protected VOICE cloning reference/);
      assert.ok(stateFile && receipt);
      assert.equal(protectedReads, 0);
      assert.equal(fs.existsSync(receipt), false);
      assert.deepEqual(identity(f.root, timed.receipt), timed.receipt);
    } finally {
      linking.mock.restore();
      stopMonitoring();
      if (stateFile) {
        const declaration = path.dirname(f.file(stateFile));
        fs.renameSync(declaration, f.file('private/retained-contact-timing-custody'));
        fs.rmdirSync(path.dirname(declaration));
      }
    }
  });

  // Exercise the deeper checks for an actual unissued legacy measurement.
  delete retained.issuanceDigest;
  fs.renameSync(f.file(measured.receipt.path + '.issuance'), f.file('retired-measurement-bootstrap'));
  fs.unlinkSync(f.file(measured.receipt.path + '.issuance.json'));
  f.save(measured.receipt.path, retained);
  const beforeInvalidTiming = f.calls.length;
  await assert.rejects(time(measured.evidence), /retained contact measurement/);
  const unallocated = f.save(scope.taskRoot + '/unallocated-contact.json', read(f.root, measured.evidence));
  const open = fs.openSync;
  const opened = [];
  const evidenceOpens = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === f.file(unallocated.path) || file === f.file(plan.path)) opened.push(file);
    return open(file, ...args);
  });
  f.save(measured.receipt.path, { ...retained, evidence: unallocated });
  await assert.rejects(time(), /allocated private attempt path/);
  assert.equal(opened.includes(f.file(unallocated.path)), false);
  f.save(measured.receipt.path, retained);
  opened.length = 0;
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  const protectedDigest = t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    if (ref?.sha256 === plan.sha256) throw new Error('Fixture probe matches a protected VOICE cloning digest.');
    return guard(root, ref);
  });
  await assert.rejects(time(), /protected VOICE cloning digest/);
  assert.equal(opened.includes(f.file(plan.path)), false);
  protectedDigest.mock.restore();
  evidenceOpens.mock.restore();
  const changedMeasurement = { ...retained, context: { ...retained.context, path: path.posix.dirname(retained.request.path) + '/host-context.json' } };
  f.save(measured.receipt.path, changedMeasurement);
  await assert.rejects(time(), /another protected dispatch/);
  const originalContext = read(f.root, retained.context);
  for (const change of [
    { roots: { ...originalContext.roots, staging: scope.staging + '/foreign' } },
    { permissions: { ...originalContext.permissions, promotion: true } },
    { tools: originalContext.tools.map(tool => ({ ...tool, sha256: 'e'.repeat(64) })) }
  ]) {
    const context = f.save(retained.context.path, { ...originalContext, ...change });
    f.save(measured.receipt.path, { ...retained, context });
    await assert.rejects(time(), /original contact request and context do not bind/);
  }
  const rights = originalContext.references.filter(ref => ref.kind === 'rights');
  assert.ok(rights.length >= 2);
  for (const authority of rights) {
    for (const replacement of [null, { ...authority, sha256: 'e'.repeat(64) }, { ...authority, kind: 'input' }]) {
      const references = originalContext.references.flatMap(ref => ref !== authority ? [ref] : replacement ? [replacement] : []);
      const context = f.save(retained.context.path, { ...originalContext, references });
      f.save(measured.receipt.path, { ...retained, context });
      await assert.rejects(time(), /exact measurement rights and consent/);
    }
  }
  const extraConsent = { ...rights[0], kind: 'consent' };
  const additionalContext = f.save(retained.context.path, { ...originalContext, references: [...originalContext.references, extraConsent] });
  f.save(measured.receipt.path, { ...retained, context: additionalContext });
  await assert.rejects(time(), /exact measurement rights and consent/);
  const contactReport = read(f.root, measured.evidence);
  for (const removed of [candidateGlb, contactReport.curves, contactReport.bindings, prepared.rigReceipt]) {
    assert.ok(originalContext.references.some(ref => ref.path === removed.path));
    const references = originalContext.references.filter(ref => ref.path !== removed.path);
    const context = f.save(retained.context.path, { ...originalContext, references });
    f.save(measured.receipt.path, { ...retained, context });
    await assert.rejects(time(), /complete measurement references/);
  }
  const annotatedOriginal = f.save(retained.context.path, { ...originalContext,
    references: [...originalContext.references, { ...annotations, kind: 'input' }] });
  f.save(measured.receipt.path, { ...retained, context: annotatedOriginal });
  await assert.rejects(time(), /complete measurement references/);
  f.save(retained.context.path, originalContext);
  f.save(measured.receipt.path, retained);
  const badAnnotations = f.save(scope.taskRoot + '/probes/other-timing.json', { ...annotationValue,
    package: { ...baked.package, sha256: 'f'.repeat(64) } });
  await assert.rejects(time(measured.receipt, badAnnotations), /exact package, probes, clip and master clock/);
  f.info.capability.performance.platformLimits.contactTimingPublication = false;
  await assert.rejects(time(), /contact timing/);
  f.info.capability.performance.platformLimits.contactTimingPublication = true;
  f.info.capability.build = { ...fixtureBuild, cliSha256: '9'.repeat(64) };
  await assert.rejects(time(), /different verified Bubo build/);
  f.info.capability.build = fixtureBuild;
  assert.equal(f.calls.length, beforeInvalidTiming);
  const repeatedAnnotations = f.save(scope.taskRoot + '/probes/repeated-timing.json', {
    ...annotationValue, events: Array.from({ length: 20 }, (_, index) => ({ ...annotationValue.events[0], id: 'closure-' + index }))
  });
  await assert.rejects(time(measured.receipt, repeatedAnnotations), /same contact transition and physical probe pair must not overlap/);
  assert.equal(f.calls.length, beforeInvalidTiming);
  for (const forged of [
    { outcome: 'within', crossings: 0 },
    { outcome: 'within', crossings: 1 },
    { outcome: 'within', crossings: 1, bracket: { beforeTick: '23800', afterTick: '23900' }, minimumSignedError: '0', maximumSignedError: '0' },
    { outcome: 'within', crossings: 1, bracket: { beforeTick: '23900', afterTick: '24000' }, minimumSignedError: '0', maximumSignedError: '0' }
  ]) {
    mutateTimingResult = data => {
      const report = read(f.root, data.evidence);
      const range = { minimumMilliseconds: 0, maximumMilliseconds: 0 };
      const evidence = f.save(data.evidence.path, { ...report, metrics: { ...report.metrics,
        missedEvents: 0, matchedEvents: 1, withinEvents: 1, passed: true, meanSignedError: range,
        events: report.metrics.events.map(event => ({ ...event, ...forged })) } });
      return { ...data, evidence, passed: true, matchedEvents: 1, missedEvents: 0 };
    };
    await assert.rejects(time(), /timing events or crossings differ/);
  }
  mutateTimingResult = data => data;
  const measuredBytes = fs.readFileSync(f.file(measured.evidence.path));
  f.save(measured.evidence.path, measuredBytes.toString().replace('"meters"', '"metric"'));
  assert.equal(fs.statSync(f.file(measured.evidence.path)).size, measuredBytes.length);
  await assert.rejects(time(), /changed|identity/);
  f.save(measured.evidence.path, measuredBytes);
  const annotationAlias = f.file(scope.taskRoot + '/probes/annotation-alias.json');
  fs.linkSync(f.file(annotations.path), annotationAlias);
  await assert.rejects(time(), /single.link/);
  fs.unlinkSync(annotationAlias);
  assert.equal(f.calls.length, beforeInvalidTiming + 4);
  const exactGlb = fs.readFileSync(f.file(candidateGlb.path));
  const unlink = fs.unlinkSync;
  let glbReplaced = false;
  const replaceGlb = t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (!glbReplaced && typeof file === 'string' && path.basename(file).startsWith('contact-timing-result.json.') && file.endsWith('.pending')) {
      const changed = Buffer.from(exactGlb);
      changed[0] ^= 1;
      fs.writeFileSync(f.file(candidateGlb.path), changed);
      glbReplaced = true;
    }
  });
  await assert.rejects(time(), /Contact timing evidence changed during receipt commitment/);
  assert.ok(glbReplaced);
  assert.equal(fs.existsSync(f.file(scope.host + '/dispatch/' + f.calls.at(-1).request.requestId + '/contact-timing-result.json')), false);
  assert.deepEqual(identity(f.root, timed.receipt), timed.receipt);
  replaceGlb.mock.restore();
  f.save(candidateGlb.path, exactGlb);
  mutateTimingResult = data => ({ ...data, contactReport: { ...data.contactReport, sha256: 'e'.repeat(64) } });
  await assert.rejects(time(), /exact admitted performance and annotations/);
  const refusedTimingPath = scope.host + '/dispatch/' + f.calls.at(-1).request.requestId + '/contact-timing-result.json';
  assert.equal(fs.existsSync(f.file(refusedTimingPath)), false);
  mutateTimingResult = data => data;
  const strictPlan = f.save(scope.taskRoot + '/probes/strict-closure.json', { ...probeValue, probes: [{ ...probeValue.probes[0], maximumGap: .0005 }] });
  const missed = await contact(strictPlan);
  assert.equal(missed.passed, false);
  assert.equal(missed.failureCount, 2);
  assert.equal(missed.passCount, 0);
  assert.equal(read(f.root, missed.receipt).passed, false);
  assert.notEqual(missed.receipt.path, measured.receipt.path);
  assert.deepEqual(identity(f.root, candidateGlb), candidateGlb);
  assert.equal((await f.later('status')).reviews, undefined);
  const beforeStale = f.calls.length;
  const stalePlan = f.save(scope.taskRoot + '/probes/stale.json', { ...probeValue, glb: { ...candidateGlb, sha256: 'f'.repeat(64) } });
  await assert.rejects(contact(stalePlan), /exact portable GLB/);
  assert.equal(f.calls.length, beforeStale);
  mutateContactResult = data => {
    fs.linkSync(f.file(plan.path), probeAlias);
    return data;
  };
  await assert.rejects(contact(plan), /single.link/);
  assert.equal(fs.existsSync(f.file(scope.host + '/dispatch/' + f.calls.at(-1).request.requestId + '/contact-qa-result.json')), false);
  fs.unlinkSync(probeAlias);
  mutateContactResult = data => ({ ...data, failureCount: data.failureCount + 1 });
  await assert.rejects(contact(plan), /verdict and failure count/);
  const hostDispatch = scope.host + '/dispatch/' + f.calls.at(-1).request.requestId;
  assert.equal(fs.existsSync(f.file(hostDispatch + '/contact-qa-result.json')), false);
  mutateContactResult = data => ({ ...data, evidence: f.save(scope.taskRoot + '/unallocated-report.json', read(f.root, data.evidence)) });
  await assert.rejects(contact(plan), /allocated private attempt path/);
  mutateContactResult = data => data;
  await require('./test-performance-contact-release-reader.cjs')(t, { f, initialized, baked, probeValue });
  const evidenceRoot = scope.taskRoot + '/runtime-evidence/';
  const selectedEngine = read(f.root, scope.host + '/state.json').policy.engine;
  const engine = { id: selectedEngine.effectiveEngine, contractSha256: selectedEngine.contractSha256,
    definitionSha256: selectedEngine.definitionSha256, registrySha256: selectedEngine.registrySha256 };
  const build = f.save(evidenceRoot + 'build.json', { fixture: true });
  const artifacts = Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(name => [name, f.save(evidenceRoot + name + '.txt', 'Synthetic ' + name)]));
  const runtimeEvidence = f.save(evidenceRoot + 'runtime.json', { schemaVersion: 'hephaera-performance-runtime/v1', qualification: 'fixture',
    manifest: initialized.manifest, package: baked.package, clip: 'PerformanceFace', clock, engine, build, device: 'Fixture browser',
    checks: { actualEngine: true, normalSpeed: true, closeUp: true, gameplayCamera: true, bodyOwnership: true, pause: true,
      seek: true, interrupt: true, cleanup: true, twoActors: true, audioSync: false },
    timing: { maxDriftSamples: 0, displayFramesPerSecond: 60, observedFrames: 240 }, artifacts });
  const subject = await cli('review', '--runtime-evidence', runtimeEvidence.path);
  const finalDecision = f.save(evidenceRoot + 'final-review.json', { ...decision, kind: subject.kind, fingerprint: subject.fingerprint,
    reviewedRuntimePath: subject.reviewedRuntimePath,
    modelReview: { ...decision.modelReview, subject: subject.subject, reviewer: { ...reviewer, effort: 'high' } } });
  const final = await cli('record', '--kind', 'final-model', '--reviewer', reviewer.id, '--evidence', finalDecision.path);
  assert.equal(final.verdict, 'pass');
  await assert.rejects(cli('promote', '--destination', 'assets/models/smith', '--authorization', 'unused.json'), /production engine evidence/);
  assert.equal(fs.existsSync(f.file('assets/models/smith')), false);
  await t.test('publication commitment rechecks the reserved recipe and selected rig decisions', async sub => {
    await approveCandidateFixtures(f, cli);
    const productionObservation = f.save(evidenceRoot + 'production-protocol.json', {
      ...read(f.root, runtimeEvidence), qualification: 'production'
    });
    const reviewed = await cli('review', '--runtime-evidence', productionObservation.path);
    const priorDecision = read(f.root, finalDecision), publicationReviewer = 'publication-fixture-reviewer';
    const productionReview = f.save(evidenceRoot + 'production-review.json', { ...priorDecision,
      reviewer: publicationReviewer, fingerprint: reviewed.fingerprint, reviewedRuntimePath: reviewed.reviewedRuntimePath,
      modelReview: { ...priorDecision.modelReview, subject: reviewed.subject, reviewer: { ...priorDecision.modelReview.reviewer, id: publicationReviewer } }
    });
    const approved = await cli('record', '--kind', 'final-model', '--reviewer', publicationReviewer, '--evidence', productionReview.path);
    const destination = 'assets/models/smith';
    const distribution = f.save(evidenceRoot + 'distribution-rights.txt', 'Synthetic fixture release authority.');
    const grant = f.save(evidenceRoot + 'promotion-grant.json', {
      schemaVersion: 'hephaera-performance-promotion-authorization/v1', task, manifest: initialized.manifest,
      package: baked.package, decision: approved.decision, destination, authorized: true,
      expiresAt: '2099-01-01T00:00:00Z', evidence: distribution
    });
    const accepted = read(f.root, scope.host + '/init-result.json');
    const reservation = read(f.root, accepted.reservation);
    async function checkChange(phase, file, replace, expected) {
      const original = fs.readFileSync(file), link = fs.linkSync, start = f.calls.length;
      let changed = false;
      phase.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) {
          fs.writeFileSync(file, replace(original));
          changed = true;
        }
      });
      try {
        await assert.rejects(cli('promote', '--destination', destination, '--authorization', grant.path), expected);
        assert.ok(changed, 'the actual publication receipt was linked before the injected change');
        assert.equal(fs.existsSync(f.file(destination)), false);
        const files = fs.readdirSync(f.file(scope.host + '/promotion'));
        assert.ok(!files.some(name => /-(published|complete)\.json$/.test(name)));
        assert.deepEqual(f.calls.slice(start).filter(item => item.operation === 'move-directory').map(item => item.request.directoryMove.action),
          ['publish', 'withdraw']);
      } finally { fs.writeFileSync(file, original); }
    }
    await sub.test('private recipe', phase => checkChange(phase, f.file(reservation.nativeRecipe.path),
      original => original + '\nchanged while linking', /input changed.*recipe\.json/));
    const revoke = original => JSON.stringify({ ...JSON.parse(original), decision: 'rejected' });
    await sub.test('explicit rig approval', phase => checkChange(phase, f.file(review.path), revoke, /input changed.*reviews\/rig\.json/));
    for (const selected of [f.briefValue.rights, accepted.reservation, review]) {
      await sub.test('changes during the final grant read ' + path.basename(selected.path), async phase => {
        const file = f.file(selected.path), original = fs.readFileSync(file);
        const link = fs.linkSync, hash = runtimeFiles.hash, start = f.calls.length;
        let linked = false, changed = false;
        phase.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (to.endsWith('-published.json')) linked = true;
        });
        phase.mock.method(runtimeFiles, 'hash', (name, ...args) => {
          const digest = hash(name, ...args);
          if (linked && !changed && name === f.file(distribution.path)) {
            fs.appendFileSync(file, '\n');
            changed = true;
          }
          return digest;
        });
        try {
          await assert.rejects(cli('promote', '--destination', destination, '--authorization', grant.path),
            /Source or rig evidence changed during final publication checks|Performance source authorization changed/);
          assert.ok(changed);
          assert.ok(!fs.existsSync(f.file(destination)));
          assert.ok(!fs.readdirSync(f.file(scope.host + '/promotion')).some(name => /-(published|complete)\.json$/.test(name)));
          assert.deepEqual(f.calls.slice(start).filter(item => item.operation === 'move-directory').map(item => item.request.directoryMove.action),
            ['publish', 'withdraw']);
        } finally { fs.writeFileSync(file, original); }
      });
    }
    const retainedReviewer = 'retained-rig-reviewer', retained = f.save(scope.taskRoot + '/reviews/retained-rig.json', {
      ...read(f.root, review), reviewer: retainedReviewer,
      modelReview: { ...read(f.root, review).modelReview, reviewer: { ...reviewer, id: retainedReviewer, effort: 'high' } }
    });
    const retainedDecision = await cli('record', '--kind', 'rig', '--reviewer', retainedReviewer, '--evidence', retained.path);
    await sub.test('retained rig decision', phase => checkChange(phase, f.file(retained.path), revoke, /input changed.*retained-rig\.json/));
    await sub.test('another valid passing rig decision', async phase => {
      const reviewerId = 'another-passing-rig-reviewer', evidence = read(f.root, retained);
      const replacement = f.save(scope.taskRoot + '/reviews/another-rig.json', { ...evidence, reviewer: reviewerId,
        modelReview: { ...evidence.modelReview, reviewer: { ...evidence.modelReview.reviewer, id: reviewerId } } });
      const laterDecision = f.file(scope.host + '/decisions/rig/000002.json');
      const link = fs.linkSync, start = f.calls.length;
      let linked = false;
      phase.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (!to.endsWith('-published.json')) return;
        fs.writeFileSync(laterDecision, JSON.stringify({ previous: retainedDecision.decision, evidence: replacement,
          subject: retainedDecision.subject, reviewer: reviewerId, verdict: 'pass' }), { flag: 'wx' });
        linked = true;
      });
      await assert.rejects(cli('promote', '--destination', destination, '--authorization', grant.path), /exact performance rig approval changed/);
      assert.ok(linked);
      assert.equal(fs.existsSync(f.file(destination)), false);
      const files = fs.readdirSync(f.file(scope.host + '/promotion'));
      assert.ok(!files.some(name => /-(published|complete)\.json$/.test(name)));
      assert.deepEqual(f.calls.slice(start).filter(item => item.operation === 'move-directory').map(item => item.request.directoryMove.action),
        ['publish', 'withdraw']);
    });
    await sub.test('only consistent older publication receipts can still be read after upgrading', async phase => {
      const destination = 'assets/models/legacy-rig';
      const legacyGrant = f.save(evidenceRoot + 'legacy-grant.json', { ...read(f.root, grant), destination });
      const nativeRun = f.native.run;
      const older = phase.mock.method(f.native, 'run', async (operation, options) => {
        const result = await nativeRun(operation, options);
        if (operation !== 'verify-package') return result;
        const { rigApproval, ...previousFormat } = result;
        return previousFormat;
      });
      const link = fs.linkSync;
      const interrupt = phase.mock.method(fs, 'linkSync', (from, to) => {
        if (to.endsWith('-complete.json')) throw new Error('Fixture stops before recording completion.');
        return link(from, to);
      });
      await assert.rejects(cli('promote', '--destination', destination, '--authorization', legacyGrant.path), /before recording completion/);
      older.mock.restore();
      interrupt.mock.restore();
      const indexFolder = scope.host + '/promotion-destinations/legacy-rig';
      const [indexName] = fs.readdirSync(f.file(indexFolder));
      const indexPath = indexFolder + '/' + indexName;
      const { intent, ownership, moveEvidence } = read(f.root, indexPath);
      const receipt = intent.path.replace(/-intent\.json$/, '-published.json');
      const receiptName = f.file(receipt), publication = path.dirname(receiptName);
      const witnessPrefix = path.basename(receiptName) + '-';
      const witnesses = fs.readdirSync(publication).filter(name => name.startsWith(witnessPrefix)
        && name.endsWith('.pending.witness.json'));
      assert.equal(witnesses.length, 1);
      const witness = path.join(publication, witnesses[0]);
      const moveSidecar = f.file(moveEvidence.path);
      assert.deepEqual(JSON.parse(fs.readFileSync(witness)).ownership, ownership);
      assert.deepEqual(JSON.parse(fs.readFileSync(moveSidecar)).ownership, ownership);
      const originalReceipt = fs.statSync(receiptName, { bigint: true });
      assert.equal(originalReceipt.nlink, 1n);
      const { dispatchBound, ...legacyOwner } = read(f.root, ownership);
      assert.equal(dispatchBound, true);
      f.save(indexPath, { intent, ownership: f.save(ownership.path, legacyOwner) });
      const ownerInode = fs.statSync(f.file(destination), { bigint: true }).ino, start = f.calls.length;
      const promoteLegacy = () => cli('promote', '--destination', destination, '--authorization', legacyGrant.path);
      const receiptReads = [];
      const stopMonitoring = monitorPathReads(phase, file => { if (file === receiptName) receiptReads.push(file); });
      await assert.rejects(promoteLegacy(), /native publication evidence names another physical owner/i);
      assert.ok(fs.existsSync(moveSidecar) && fs.existsSync(witness));
      fs.unlinkSync(moveSidecar);
      await assert.rejects(promoteLegacy(), /retained publication receipt requires its original physical link witness/);
      assert.ok(fs.existsSync(witness));
      assert.equal(fs.statSync(receiptName, { bigint: true }).ino, originalReceipt.ino);
      assert.deepEqual(receiptReads, []);
      stopMonitoring();

      // Synthetic archive: retain the older intent, owner, index and authentic receipt without newer dispatch records.
      fs.unlinkSync(witness);
      assert.deepEqual(fs.readdirSync(path.dirname(f.file(ownership.path))), [path.basename(ownership.path)]);
      const verified = await promoteLegacy();
      assert.equal(verified.receipt.path, receipt);
      assert.ok(f.calls.slice(start).every(item => item.operation !== 'move-directory'));
      assert.equal(fs.statSync(f.file(destination), { bigint: true }).ino, ownerInode);
      assert.equal(fs.statSync(receiptName, { bigint: true }).ino, originalReceipt.ino);
      assert.equal(fs.existsSync(f.file(verified.receipt.path.replace(/-published\.json$/, '-complete.json'))), false);
    });
    await sub.test('publication rechecks private bake custody after the final distribution evidence read', async phase => {
      require('../commands/lib/media-pipeline-contract.cjs').generate({ root: f.root, domain: 'VOICE', inline: true });
      const authored = f.file(baked.blend.path);
      const original = fs.readFileSync(authored);
      const privateCopy = f.save('private/published-blend-copy.txt', original);
      const declare = cloneDeclarationFixture(f, privateCopy);
      const link = fs.linkSync, hash = runtimeFiles.hash;
      const start = f.calls.length;
      let linked = false, stateFile, openedAfterDeclaration = 0;
      phase.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) linked = true;
      });
      phase.mock.method(runtimeFiles, 'hash', (name, ...options) => {
        const digest = hash(name, ...options);
        if (linked && !stateFile && name === f.file(distribution.path)) ({ stateFile } = declare());
        return digest;
      });
      monitorPathReads(phase, name => {
        if (stateFile && name === authored) openedAfterDeclaration++;
      });
      try {
        await assert.rejects(cli('promote', '--destination', destination, '--authorization', grant.path),
          /protected VOICE cloning reference/);
        assert.ok(stateFile);
        assert.equal(openedAfterDeclaration, 0);
        assert.equal(fs.existsSync(f.file(destination)), false);
        assert.deepEqual(f.calls.slice(start).filter(item => item.operation === 'move-directory').map(item => item.request.directoryMove.action),
          ['publish', 'withdraw']);
      } finally {
        if (stateFile) {
          const declaration = path.dirname(f.file(stateFile));
          fs.renameSync(declaration, f.file('private/retained-clone-state'));
          fs.rmdirSync(path.dirname(declaration));
        }
      }
    });
  });
  f.save(artifacts.closeUp.path, 'changed capture');
  const historical = (await f.later('status')).reviews['final-model'];
  assert.equal(historical.status, 'historical');
  assert.equal(historical.recordedVerdict, 'pass');
  assert.equal(historical.verdict, undefined);
  await assert.rejects(cli('record', '--kind', 'final-model', '--reviewer', reviewer.id, '--evidence', finalDecision.path), /input changed/);
  const rejected = f.save(scope.taskRoot + '/reviews/rig-revision.json', {
    ...decision, decision: 'rejected', reviewer: 'revision-reviewer', modelReview: { ...decision.modelReview,
      reviewer: { ...reviewer, effort: 'high', id: 'revision-reviewer' }, verdict: 'revise', findings: ['Correct rig clearance.'] }
  });
  await cli('record', '--kind', 'rig', '--reviewer', 'revision-reviewer', '--evidence', rejected.path);
  await assert.rejects(f.later('verify-package'), /latest rig review requires a revision/);
  f.save(fixtureTool.path, 'changed fake executable');
  await assert.rejects(f.later('verify-package'), /executable changed/);
});

test('timing reports derive percentiles from calibrated contact transitions', t => {
  const f = fixture(t);
  const clock = { rate: 1000, length: '4500' };
  const point = (node, name, vertices, weights, triangle = 0) => ({ mesh: { node, name }, triangle, vertices, weights });
  const upper = point(6, 'UpperLip', [0, 1, 2], [.5, .5, 0]);
  const lower = point(7, 'LowerLip', [4, 5, 6], [.75, .25, 0]);
  const calibration = { id: 'seal', kind: 'lip-contact', maximumGap: .002, first: upper, second: lower };
  const measured = Array.from({ length: 20 }, (_, index) => ({
    id: 'closure-' + index, beforeTick: String(200 * index), afterTick: String(200 * index + 40), probe: 'seal'
  }));
  const range = { minimumMilliseconds: 0, maximumMilliseconds: 40 };
  function verify(measurements, calibrated, p95AbsoluteError = range, editSamples = samples => samples) {
    const windows = measurements.map(({ id, beforeTick, afterTick, probe }) => ({ id, startTick: beforeTick, endTick: afterTick,
      stepTicks: '40', probes: [probe] }));
    const probes = f.save('timing/probes.json', { probes: calibrated, windows });
    const observations = measurements.flatMap(({ id, beforeTick, afterTick, probe, transition }) => {
      const { kind, maximumGap: maximum, minimumClearance = 0 } = calibrated.find(item => item.id === probe);
      const closes = transition !== 'open';
      return [beforeTick, afterTick].map((tick, index) => {
        const passed = index === Number(closes);
        const value = passed ? (kind === contactQa.LIP_TOOTH ? minimumClearance / 2 : maximum / 2) : maximum * 1.5;
        return { window: id, probe, kind, tick, minimum: minimumClearance, maximum, value, passed,
          error: Math.max(0, minimumClearance - value, value - maximum) };
      });
    });
    const contactReport = f.save('timing/measured.json', { metrics: { observations: editSamples(observations) } });
    const events = measurements.map(({ id, eventId, beforeTick, probe, transition = 'close' }) => ({
      id: eventId ?? id, window: id, probe, transition, earliestTick: beforeTick, latestTick: beforeTick
    }));
    const annotations = f.save('timing/annotations.json', { clock, events });
    const exact = { probes, contactReport, annotations, manifest: f.evidence, bakeReceipt: f.evidence, package: f.evidence, glb: f.evidence };
    const admitted = { ...exact, clock, plan: { events }, mode: 'directed' };
    const scored = events.map((event, index) => ({ ...event, outcome: 'uncertain', crossings: 1,
      bracket: { beforeTick: measurements[index].beforeTick, afterTick: measurements[index].afterTick },
      minimumSignedError: '0', maximumSignedError: '40' }));
    const counts = { matchedEvents: scored.length, missedEvents: 0, ambiguousEvents: 0 };
    const metrics = { ...counts, events: scored, annotatedEvents: scored.length, earlyEvents: 0, lateEvents: 0, withinEvents: 0,
      uncertainEvents: scored.length, meanSignedError: range, medianAbsoluteError: range, p95AbsoluteError, passed: true };
    const report = { ...exact, schemaVersion: contactTiming.REPORT, clip: 'PerformanceFace', clock, metrics,
      limits: { medianMinimumEvents: 5, p95MinimumEvents: 20, medianLimitMs: 40, p95LimitMs: 80 } };
    const evidence = f.save(f.scope.output + '/contact-timing/' + 'a'.repeat(32) + '/completed.json', report);
    return contactTiming.checkedResult(f.root, f.scope, admitted, { ...exact, ...counts, evidence, passed: true,
      mode: 'directed', stage: 'contact-timing-scored' });
  }

  assert.equal(verify(measured, [calibration]).passed, true);
  assert.throws(() => verify(measured, [calibration], { ...range, maximumMilliseconds: 0 }), /ranges differ from the measured transition/);
  assert.throws(() => verify(measured.map(item => ({ ...item, eventId: 'repeated' })), [calibration]), /requires a unique id/);
  for (const [first, reason] of [
    [undefined, /exact mesh vertex basis/],
    [{ ...upper, mesh: { ...upper.mesh, node: 4096 } }, /exact mesh vertex basis/],
    [{ ...upper, vertices: [0, 0, 2] }, /distinct vertices/],
    [{ ...upper, weights: [.2, .4, .400000010000001] }, /normalized barycentric weights/]
  ]) assert.throws(() => verify(measured, [{ ...calibration, first }]), reason);
  assert.equal(verify(measured, [{ ...calibration, first: { ...upper, weights: [.2, .4, .40000001] } }]).passed, true);

  // Each alias has one genuine crossing at the same two sampled times. Probe,
  // window, triangle and mesh names vary, along with equivalent endpoint encoding.
  const sameCrossing = measured.map(({ id }, index) => ({ id, beforeTick: '0', afterTick: '40', probe: 'probe-' + index }));
  const aliases = sameCrossing.map(({ probe }, index) => {
    const scale = 1 - index * 2 ** -32;
    return { ...calibration, id: probe, first: point(7, 'LowerAlias', [33, 5, 4], [0, .25 * scale, .75 * scale], index),
      second: point(6, 'UpperAlias', [1, 32, 0], [.5 * scale, 0, .5 * scale], index) };
  });
  aliases[0] = { ...calibration, id: aliases[0].id };
  assert.throws(() => verify(sameCrossing, aliases), /same contact transition and physical probe pair must not overlap/);
  const proportional = offset => [4, 5, 6].map(term => term * (1200959900632132 + offset) * 2 ** -54);
  const nontrivial = [0, 1, 2, 3, 5].flatMap(first => [0, 1, 2, 3].map(second => [first, second]))
    .map(([first, second], index) => ({ ...calibration, id: sameCrossing[index].probe,
      first: point(6, 'UpperLip', [0, 1, 2], proportional(first)),
      second: point(7, 'LowerLip', [4, 5, 6], proportional(second)) }));
  const roundedRatios = nontrivial.map(({ first }) => {
    const sum = first.weights.reduce((total, weight) => total + weight, 0);
    return JSON.stringify(first.weights.map(weight => weight / sum));
  });
  assert.ok(new Set(roundedRatios).size > 1, 'Ordinary floating division would give the exact proportional basis multiple identities.');
  assert.throws(() => verify(sameCrossing, nontrivial), /same contact transition and physical probe pair must not overlap/);
  const sameBlenderPoint = sameCrossing.map(({ probe }, index) => ({ ...calibration, id: probe,
    first: point(6, 'UpperLip', [0, 1, 2], [.5 + index * 2 ** -35, .5 - index * 2 ** -35, 0]) }));
  assert.throws(() => verify(sameCrossing, sameBlenderPoint), /same contact transition and physical probe pair must not overlap/);
  const distinct = sameCrossing.map(({ probe }, index) => ({
    ...calibration, id: probe, first: index % 2 === 0 ? point(6, 'UpperLip', [0, 1, 2],
      [.5 + index * 2 ** -24, .5 - index * 2 ** -24, 0])
      : point(8 + index, 'OtherContact', [0, 1, 2], [.5, .5, 0])
  }));
  assert.equal(verify(sameCrossing, distinct).passed, true);

  const labiodental = { id: 'seal', kind: contactQa.LIP_TOOTH, minimumClearance: -.001, maximumGap: .002,
    first: upper, teeth: { node: 7, name: 'UpperTeeth' } };
  const atBothTransitions = measured.map((item, index) => ({ ...item, transition: index % 2 === 0 ? 'close' : 'open' }));
  assert.equal(verify(atBothTransitions, [labiodental]).passed, true);
  for (const index of [0, 1, 2, 3]) {
    assert.throws(() => verify(atBothTransitions, [labiodental], range, samples => samples.map((sample, offset) =>
      index === offset ? { ...sample, value: -.002, error: .001, passed: false } : sample)), /penetration below its calibrated minimum/);
  }
  for (const changes of [{ kind: 'lip-contact' }, { minimum: 0 }, { maximum: .003 }, { tick: '1' },
    { error: .0005 }, { error: undefined }, { value: -.002, error: .001, passed: true }]) {
    assert.throws(() => verify(atBothTransitions, [labiodental], range, samples => [{ ...samples[0], ...changes }, ...samples.slice(1)]),
      /measurements|complete calibrated sample schedule/);
  }
  const signedAliases = aliases.map(({ id, second }, index) => ({ ...labiodental, id, first: index ? second : upper,
    teeth: { node: 7, name: 'TeethAlias' + index }, maximumGap: .002 + index / 10000 }));
  assert.throws(() => verify(sameCrossing, signedAliases), /same contact transition and physical lip-tooth probe must not overlap/);
  const distinctSurfaces = signedAliases.map((probe, index) => ({ ...probe, teeth: { node: 7 + index, name: probe.teeth.name } }));
  assert.equal(verify(sameCrossing, distinctSurfaces).passed, true);
});

test('candidate review stages bind assembled inputs and baked motion to independent invocations', async t => {
  const f = fixture(t);
  const source = f.save('models/input-review.blend', 'Synthetic authored rig');
  const tool = f.save('tools/input-review-blender', 'Synthetic executable identity');
  const authorization = f.save('models/input-review-rights.json', { schemaVersion:'bubo-performance-input-authorization/v1',
    task, purpose:'model-to-performance', scope:'rig-authoring', source, expiresAt:'2099-01-01T00:00:00Z', authorized:true });
  const authoring = { source, authorization, blender:{ path:f.file(tool.path), sha256:tool.sha256 },
    correspondence:fixtureCorrespondence(f, source) };
  const workers = [{ id:'fixture-author', model:'fixture', effort:'medium' }];
  async function prepare(version, prior, value) {
    const track = f.save('inputs/' + version + '-track.json', { ...f.trackValue, channels:[
      { ...f.trackValue.channels[0], keys:[{ tick:'24000', value }] }] });
    const recipe = f.save('inputs/' + version + '-recipe.json', { ...f.recipeValue, sources:[{ track }] });
    const brief = f.save('inputs/' + version + '-brief.json', { ...f.briefValue, authoring, recipe });
    const { manifest } = await f.init({ version, brief:brief.path, 'parent-manifest':prior });
    return { manifest:manifest.path, workers, kind:'inputs' };
  }
  const first = await prepare('stage-one', undefined, 1);
  const cli = (input, operation, ...args) => run([operation, '--root', f.root, '--manifest', input.manifest, ...args], f.native);
  const stage = (input, kind) => cli(input, 'review', '--kind', kind);
  const firstSubject = await stage(first, 'inputs');
  const record = (input, packet, reviewer, approved) => {
    const decision = f.save(scope.taskRoot + '/' + reviewer + '-' + packet.kind + '.json',
      { kind:packet.kind, fingerprint:packet.fingerprint, reviewer, decision:approved ? 'approved' : 'rejected',
        human:false, reason:'Synthetic stage decision.', modelReview:modelReceipt(packet.subject, reviewer, approved, ['fixture-author']) });
    return cli(input, 'record', '--kind', packet.kind, '--reviewer', reviewer, '--evidence', decision.path);
  };
  await assert.rejects(record(first, firstSubject, 'fixture-author', true), /independent adversarial reviewer/);
  await assert.rejects(cli(first, 'review', '--kind', 'inputs', '--runtime-evidence', 'other.json'), /Select one/);
  const originalLink = fs.linkSync;
  let changed = false;
  const replace = t.mock.method(fs, 'linkSync', (from, to) => {
    originalLink(from, to);
    if (to.endsWith(path.join('decisions','inputs','000001.json'))) {
      fs.appendFileSync(f.file(scope.taskRoot + '/replaced-inputs.json'), ' ');
      changed = true;
    }
  });
  try {
    await assert.rejects(record(first, firstSubject, 'replaced', true), /Candidate review evidence changed/);
    assert.equal(changed, true);
  } finally { replace.mock.restore(); }
  async function replaceRetainedReview(version, folder, commit) {
    const previous = read(f.root, locations(task, asset, version).host + '/decisions/inputs/000001.json');
    const evidenceFile = f.file(previous.evidence.path), bytes = fs.readFileSync(evidenceFile);
    let linked;
    const hook = t.mock.method(fs, 'linkSync', (from, to) => {
      originalLink(from, to);
      if (path.basename(path.dirname(to)) === folder) {
        linked = to;
        fs.appendFileSync(evidenceFile, ' ');
      }
    });
    try {
      await assert.rejects(commit(), /review evidence changed during commitment/);
      assert.ok(linked, 'the target was linked before the retained receipt changed');
      assert.equal(fs.existsSync(linked), false, 'the stale approval must be withdrawn');
    } finally {
      hook.mock.restore();
      fs.writeFileSync(evidenceFile, bytes);
    }
  }
  let corrected;
  const seen = [];
  const session = {
    availableReviewers:() => [{ mode:'adversarial', model:'reviewer', effort:'medium' }],
    review(candidate, profile) {
      seen.push(candidate.subject);
      assert.equal(candidate.candidate.manifest.path, candidate.manifest);
      assert.equal(candidate.candidate.inputs.material.tracks[0].kind, 'authored');
      return { subject:candidate.subject, reviewer:{ ...profile, id:'stage-reviewer-' + seen.length },
        verdict:seen.length === 1 ? 'revise' : 'pass', summary:'Inspected exact synthetic take.',
        findings:seen.length === 1 ? ['Reduce the left blink.'] : [] };
    },
    async revise(candidate) {
      const unchanged = await prepare('stage-copy', candidate.manifest, 1);
      await assert.rejects(record(unchanged, await stage(unchanged, 'inputs'), 'renamed', true), /changed candidate bytes/);
      corrected = await prepare('stage-two', candidate.manifest, .5);
      const replacement = await stage(corrected, 'inputs');
      await replaceRetainedReview('stage-one', 'inputs', () => record(corrected, replacement, 'changed-parent', true));
      return corrected;
    }
  };
  const repeat = await prepare('stage-repeat', undefined, .75);
  let repeatInvocations = 0;
  await assert.rejects(runReviewLoop(f.root, repeat, f.native, {
    ...session,
    review(candidate, profile) {
      repeatInvocations++;
      return { subject:candidate.subject, reviewer:{ ...profile, id:'repeat-reviewer-' + repeatInvocations },
        verdict:'revise', summary:'The blink still needs adjustment.', findings:['Reduce the left blink.'] };
    },
    revise:candidate => prepare('stage-repeat-copy', candidate.manifest, .75)
  }), /changed candidate bytes/);
  assert.equal(repeatInvocations, 1, 'renaming identical material must stop before another model invocation');
  await runReviewLoop(f.root, first, f.native, session);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.equal((await f.later('status', first.manifest)).reviews.inputs.recordedVerdict, 'revise');
  const rig = await cli(corrected, 'prepare-rig');
  const rigDecision = f.save(scope.taskRoot + '/stage-rig.json', { kind:'rig', fingerprint:rig.inspection.sha256,
    reviewer:'stage-rig', decision:'approved', human:false, reason:'Synthetic rig approval.',
    modelReview:modelReceipt(rig.review.subject, 'stage-rig', true) });
  const baked = await cli(corrected, 'bake', '--rig-review', rigDecision.path);
  const motion = await stage(corrected, 'performance');
  assert.deepEqual(motion.candidate.bakeReceipt, baked.bakeReceipt);
  assert.deepEqual(motion.candidate.package, baked.package);
  const { effectiveEngine:id, contractSha256, definitionSha256, registrySha256 } =
    read(f.root, locations(task, asset, 'stage-two').host + '/state.json').policy.engine;
  const evidence = f.save(scope.taskRoot + '/stage-runtime.json', {
    schemaVersion:'hephaera-performance-runtime/v1', qualification:'production', manifest:motion.candidate.manifest,
    package:baked.package, clip:'PerformanceFace', clock, engine:{ id, contractSha256, definitionSha256, registrySha256 },
    build:f.save(scope.taskRoot + '/stage-build.json', { fixture:true }), device:'Synthetic stage protocol',
    artifacts:Object.fromEntries(['closeUp','gameplay','playbackLog','profile'].map(name =>
      [name,f.save(scope.taskRoot + '/stage-' + name + '.json', { name })])),
    checks:{ actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true,
      pause:true, seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:false },
    timing:{ maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:240 } });
  const runtimeReview = () => cli(corrected, 'review', '--runtime-evidence', evidence.path);
  await assert.rejects(runtimeReview(), /independent performance review must pass/);
  await assert.rejects(record(corrected, motion, 'fixture-author', true), /independent adversarial reviewer/);
  await replaceRetainedReview('stage-repeat', 'performance', () => record(corrected, motion, 'changed-sibling', true));
  await runReviewLoop(f.root, { ...corrected, kind:'performance' }, f.native, session);
  assert.equal((await f.later('status', corrected.manifest)).reviews.performance.recordedVerdict, 'pass');
  await replaceRetainedReview('stage-one', 'runtime-review', runtimeReview);
  const packet = read(f.root, (await runtimeReview()).reviewedRuntimePath);
  assert.deepEqual(packet.approvals.inputs, motion.candidate.inputsDecision);
  assert.equal(read(f.root, packet.approvals.performance).subject, motion.subject);
  await record(corrected, await stage(corrected, 'inputs'), 'new-input-review', true);
  await assert.rejects(runtimeReview(), /independent performance review must pass/);
  const current = await stage(corrected, 'performance');
  assert.notEqual(current.subject, motion.subject);
  await assert.rejects(record(corrected, motion, 'old-motion', true), /current independent model review subject/);
  await record(corrected, current, 'revise-motion', false);
  await assert.rejects(record(corrected, current, 'retry-motion', true), /changed exact subject/);
});

test('session review sends findings to the worker and records each fresh candidate verdict', async t => {
  const f = fixture(t);
  const tool = f.save('tools/review-loop-blender', 'synthetic executable identity');
  const blender = { path: f.file(tool.path), sha256: tool.sha256 };
  async function prepare(version, prior) {
    const source = f.save('models/' + version + '.blend', 'Synthetic authored rig ' + version);
    const authorization = f.save('models/' + version + '-rights.json', { schemaVersion: 'bubo-performance-input-authorization/v1',
      task, purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
    const correspondence = fixtureCorrespondence(f, source);
    const brief = f.save('inputs/' + version + '-brief.json', { ...f.briefValue, authoring: { source, authorization, blender, correspondence } });
    const initialized = await f.init({ version, brief: brief.path, 'parent-manifest': prior });
    await f.later('prepare-rig', initialized.manifest.path);
    return { manifest: initialized.manifest.path, workers: [{ id: 'worker-' + version, model: 'fixture-worker', effort: 'medium' }] };
  }
  const initial = await prepare('revision-01');
  let corrected, invocations = 0;
  const receipts = await runReviewLoop(f.root, initial, f.native, {
    availableReviewers: () => [
      { model: 'stronger-fixture', effort: 'high', mode: 'higher-effort' },
      { model: 'adversarial-fixture', effort: 'medium', mode: 'adversarial' }
    ],
    review: (candidate, profile) => {
      assert.equal(profile.mode, 'adversarial');
      invocations++;
      return { subject: candidate.subject, reviewer: { ...profile, id: 'review-' + invocations },
        verdict: invocations === 1 ? 'revise' : 'pass', summary: 'Reviewed the current synthetic rig.',
        findings: invocations === 1 ? ['Correct the isolated eyelid control.'] : [] };
    },
    revise: async (candidate, receipt) => {
      assert.deepEqual(receipt.findings, ['Correct the isolated eyelid control.']);
      corrected = await prepare('revision-02', candidate.manifest);
      return corrected;
    }
  });
  assert.equal(receipts.verdict, 'pass');
  assert.equal(invocations, 2);
  assert.equal((await f.later('status', initial.manifest)).reviews.rig.recordedVerdict, 'revise');
  assert.equal((await f.later('status', corrected.manifest)).reviews.rig.recordedVerdict, 'pass');
});
