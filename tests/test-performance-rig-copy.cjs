'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { monitorDescriptorReads, monitorPathReads } = require('./lib/path-read-monitor.cjs');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { help, parse, run } = require('../commands/lib/model-to-performance-command.cjs');
const { identity, readEvidence } = require('../commands/lib/performance-pipeline.cjs');
const rigCopy = require('../commands/lib/performance-rig-copy.cjs');
const runtime = require('../commands/lib/bubo-runtime.cjs');
const { modelReceipt } = require('./lib/model-review-fixture.cjs');

const task = 'rig-copy-test', reviewer = 'independent-fixture-review';
const requestSchema = 'bubo-performance-request/v1', before = 'a'.repeat(64), after = 'b'.repeat(64);
const build = { cliSha256: 'c'.repeat(64), resourceCatalogSha256: 'e'.repeat(64) };
const pinned = { apiVersion: 2, revision: 'd'.repeat(40), resourceCatalogSha256: build.resourceCatalogSha256 };
const metrics = { maxRestError: 0, maxPoseError: 0.000000125, maxPoseTravel: 0.043 };
const checksum = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function makeProject(t, value = {}) {
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'h-rig-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  value.install?.(root);
  const file = name => path.join(root, name);
  function save(name, bytes) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof bytes === 'string' || Buffer.isBuffer(bytes) ? bytes : JSON.stringify(bytes));
    return identity(root, name);
  }
  const selected = rigCopy.locations(task);
  generate(root, 'THREEJS', { inline: true });
  save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md')));
  save(selected.taskRoot + '/TASK.md', '# Synthetic rig preparation fixture');
  const blender = value.blender ?? file(save('tools/blender' + (process.platform === 'win32' ? '.exe' : ''), 'Unlaunched fixture.').path);
  function selection(source, fingerprint = before, changes = {}) {
    const plan = save('inputs/preparation.json', { schemaVersion: rigCopy.PLAN, source, rigFingerprint: fingerprint,
      mesh: 'FixtureLowerTeeth', armature: 'SmithRig', modifier: 'ApprovedSkin', bone: 'Jaw', mask: 'ReviewedInsert', vertexCount: 3 });
    const authorization = save('inputs/authorization.json', { schemaVersion: 'bubo-performance-input-authorization/v1', task,
      purpose: 'model-to-performance', scope: 'rig-authoring', source, expiresAt: '2099-01-01T00:00:00Z', authorized: true });
    const review = save('inputs/review.json', { kind: 'rig-preparation', human: false, decision: 'approved', reviewer, fingerprint: plan.sha256,
      reason: 'Synthetic rig preparation contract test.', modelReview: modelReceipt('rig-preparation/' + plan.sha256, reviewer, true) });
    return save('inputs/selection.json', { schemaVersion: rigCopy.SELECTION, source, plan, authorization, review,
      blender: { path: blender, sha256: checksum(fs.readFileSync(blender)) }, budgets: { timeoutSeconds: 90, maxLogBytes: 32768 }, ...changes });
  }
  return { root, file, save, selected, blender, selection };
}

function fixture(t, behavior = {}) {
  const f = makeProject(t), source = f.save('inputs/original.blend', 'Synthetic input for identity checks.'), calls = [];
  const capability = { apiVersions: [2], build, performance: { schemaVersions: { request: requestSchema, rigPreparation: rigCopy.PLAN },
    operations: [rigCopy.OPERATION], backends: [], platformLimits: { rigCopyMaxVertices: 16384, rigCopyCompletionSupported: true }, ...behavior.capability } };
  const adapter = createAdapter({ metadata: { verified: () => ({ pinned, capability }) }, lease: (_root, work) => work(),
    execute: async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
      const { stateRoot, requestRef } = prepared;
      const request = readEvidence(f.root, requestRef);
      const context = f.save(stateRoot + '/bubo-host/73dbd1b6-868d-47b0-be75-1375ce8cf7ff/host-context.json', prepared.context);
      behavior.beforeLaunch?.(f);
      hooks.beforeLaunch({ contextFile: context.path, hostContextSha256: context.sha256 });
      const allocated = prepared.context.roots.staging + '/rig-copy-' + 'a'.repeat(32);
      const call = { request, requestRef, context, actualContext: prepared.context, flags, stateRoot, allocated };
      calls.push(call);
      const candidate = f.save(allocated + '/prepare-rig-copy/prepared-rig.blend', 'Synthetic prepared blend bytes.');
      const inspection = f.save(allocated + '/verify-rig-copy/inspection.json', { schemaVersion: 'bubo-performance-blender-inspection/v1',
        input: candidate, blenderVersion: '4.5.18 LTS', rigFingerprint: after, objects: 2,
        targets: [{ kind: 'boneRotation', object: 'SmithRig', name: 'Jaw' }] });
      const common = { input: source, rigPreparation: request.rigPreparation, blenderVersion: '4.5.18 LTS',
        originalFingerprint: before, rigFingerprint: after, candidate };
      const preparation = f.save(allocated + '/prepare-rig-copy/preparation.json',
        { schemaVersion: 'bubo-performance-blender-rig-preparation/v1', ...common });
      const verification = f.save(allocated + '/verify-rig-copy/verification.json', {
        schemaVersion: 'bubo-performance-blender-rig-preparation-verification/v1', ...common, inspection, freshImport: true,
        vertices: 3, preservedSceneSha256: '9'.repeat(64), ...metrics, ...behavior.metrics });
      const envelope = { schemaVersion: 'bubo-performance-rig-preparation-receipt/v1', task, request: requestRef, hostContext: context,
        source, plan: request.rigPreparation, review: request.rigReview, authorization: request.authorization,
        blenderSha256: prepared.tool.sha256, resourceCatalogSha256: pinned.resourceCatalogSha256,
        runtimeBuildSha256: checksum(JSON.stringify(build)), candidate, rigFingerprint: after, inspection, preparation, verification };
      const evidence = f.save(allocated + '/completed.json', { ...envelope, ...behavior.receipt });
      const data = { operation, stage: 'rig-copy-verified', candidate, inspection, verification, rigFingerprint: after, evidence };
      behavior.result?.(f, call, data);
      return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation, status: 'succeeded', requestId: request.requestId,
        requestSha256: requestRef.sha256, hostContextSha256: context.sha256, data };
    } });
  return { ...f, calls, source, invoke: value => run([rigCopy.OPERATION, '--root', f.root, '--task', task, '--selection',
    (value ?? f.selection(source)).path], adapter) };
}

test('optional rig-copy command admits only the explicit task and protected selection', t => {
  assert.match(help(), /prepare-rig-copy --root ROOT --task ID --selection/);
  const args = [rigCopy.OPERATION, '--root', 'root', '--task', task, '--selection', 'selection.json'];
  assert.deepEqual(parse(args).options, { root: 'root', task, selection: 'selection.json' });
  for (const flag of ['--manifest', '--blender', '--request', '--host-context', '--execute', '--selection'])
    assert.throws(() => parse([...args, flag, 'shadow.json']), /duplicate or protected/);
});

const nativeSource = process.env.HEPHAERA_TEST_RIG_COPY_BUBO_SOURCE, nativeBlender = process.env.HEPHAERA_TEST_RIG_COPY_BLENDER;
for (const layout of ['clone', 'submodule']) test(`real installed Hephaera ${layout} receives a prepared rig from an explicit local Bubo candidate`,
  { skip: !nativeSource && !nativeBlender }, t => {
  assert.ok(path.isAbsolute(nativeSource ?? '') && path.isAbsolute(nativeBlender ?? ''), 'Supply the exact local Bubo source and Blender executable.');
  const bubo = fs.realpathSync.native(nativeSource), blender = fs.realpathSync.native(nativeBlender);
  const revision = runtime.git(bubo, ['rev-parse', 'HEAD']);
  const artifact = path.join(bubo, 'artifacts/bubo');
  const receipt = runtime.json(path.join(artifact, 'build-info.json'));
  assert.equal(receipt.sourceRevision, revision);
  assert.equal(receipt.sourceDirty, false);
  assert.equal(runtime.git(bubo, ['status', '--porcelain']), '');
  assert.ok(receipt.capabilities.performance.operations.includes(rigCopy.OPERATION));
  const digest = receipt.capabilities.build.resourceCatalogSha256;
  const host = path.resolve(__dirname, '..');
  const f = makeProject(t, { blender, install(root) {
    const hephaera = path.join(root, '.hephaera'), dependency = path.join(hephaera, 'runtime/bubo');
    if (layout === 'clone') runtime.run('git', ['clone', '--quiet', '--no-hardlinks', host, hephaera]);
    else {
      runtime.git(root, ['init', '--quiet']);
      runtime.git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', host, '.hephaera']);
    }
    runtime.git(hephaera, ['checkout', '--quiet', '--detach', runtime.git(host, ['rev-parse', 'HEAD'])]);
    if (layout === 'submodule') runtime.git(root, ['add', '--', '.hephaera']);
    runtime.git(hephaera, ['update-index', '--cacheinfo', '160000,' + revision + ',runtime/bubo']);
    runtime.git(hephaera, ['-c', 'protocol.file.allow=always', '-c', 'submodule.runtime/bubo.url=' + bubo,
      'submodule', 'update', '--init', '--checkout', '--', 'runtime/bubo']);
    fs.cpSync(artifact, path.join(dependency, 'artifacts/bubo'), { recursive: true });
    const lockPath = path.join(hephaera, 'runtime/bubo.lock.json');
    const lock = runtime.json(lockPath);
    fs.writeFileSync(lockPath, JSON.stringify({ ...lock, revision, resourceCatalogSha256: digest }, null, 2) + '\n');
    const verified = JSON.parse(runtime.run(process.execPath, [path.join(hephaera, 'commands/lib/bubo-runtime.cjs'), 'verify'], { cwd: root }));
    assert.equal(verified.revision, revision);
    assert.equal(verified.build.resourceCatalogSha256, digest);
  } });
  function blenderScript(script, ...args) {
    return runtime.run(blender, ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode', '--python-exit-code', '1',
      '--python', path.join(bubo, script), '--', ...args], { cwd: f.root, timeout: 120_000 });
  }
  const sourcePath = 'inputs/original.blend', resources = 'resources/model-to-performance/';
  fs.mkdirSync(f.file('inputs'));
  blenderScript(resources + 'fixtures/rigs/create_actor.py', '--output', f.file('inputs/base.blend'));
  blenderScript('tests/performance-rig-copy-fixture.py', 'make', f.file('inputs/base.blend'), f.file(sourcePath));
  const source = identity(f.root, sourcePath);
  const inspectionJob = f.save('inputs/inspect.json', { schemaVersion: 'bubo-performance-blender-job/v1', operation: 'inspect',
    root: f.root, input: source, outputDir: 'inputs/inspection' });
  blenderScript(resources + 'blender/performance.py', '--job', f.file(inspectionJob.path));
  const inspection = runtime.json(f.file('inputs/inspection/inspection.json'));
  const selection = f.selection(source, inspection.rigFingerprint);
  const command = f.file('.hephaera/commands/lib/model-to-performance-command.cjs');
  const result = JSON.parse(runtime.run(process.execPath, [command, rigCopy.OPERATION, '--root', f.root, '--task', task,
    '--selection', selection.path], { cwd: f.root, timeout: 150_000 }));
  assert.equal(result.stage, 'rig-copy-verified');
  assert.deepEqual(readEvidence(f.root, result.rigCopy).pinned, { ...pinned, revision, resourceCatalogSha256: digest });
  assert.deepEqual(identity(f.root, source.path), source);
  blenderScript('tests/performance-rig-copy-fixture.py', 'check', f.file(source.path), f.file(result.candidate.path));
});

test('rig copy reuses full art context and retains exact protected dispatch without a manifest', async t => {
  const f = fixture(t), selection = f.selection(f.source);
  const result = await f.invoke(selection);
  const [call] = f.calls, proof = readEvidence(f.root, result.rigCopy);
  const { stage, rigCopy: _proof, ...data } = result;
  assert.equal(stage, 'rig-copy-verified');
  assert.deepEqual(proof.result, { stage, ...data });
  assert.deepEqual(proof.selection, selection);
  assert.deepEqual(proof.request, call.requestRef);
  assert.deepEqual(proof.context, call.context);
  assert.deepEqual(proof.pinned, pinned);
  assert.equal(proof.schemaVersion, rigCopy.HOST_RECEIPT);
  assert.deepEqual(call.actualContext.permissions, { provisioning: false, promotion: false });
  assert.equal(call.actualContext.roots.mediaState, undefined);
  assert.equal(call.actualContext.policy.engine.effectiveEngine, 'THREEJS');
  for (const [key, role] of [['source', 'input'], ['authorization', 'rights'], ['rigPreparation', 'input'], ['rigReview', 'review']])
    assert.ok(call.actualContext.references.some(value => value.kind === role && value.path === call.request[key].path
      && value.sha256 === call.request[key].sha256));
  assert.deepEqual(call.request.source, f.source);
  assert.equal(call.request.manifest, undefined);
  assert.deepEqual([...call.flags.keys()], ['root', 'request']);
  assert.deepEqual(identity(f.root, f.source.path), f.source);
  assert.equal(fs.existsSync(f.file(f.selected.taskRoot + '/model-to-performance')), false);
});

test('rig copy rejects unsupported pins and invalid authority before opening the original', async t => {
  for (const capability of [{ operations: [] }, { platformLimits: { rigCopyCompletionSupported: false } },
    { schemaVersions: { request: requestSchema, rigPreparation: 'unsupported' } }]) {
    const rejected = fixture(t, { capability });
    await assert.rejects(rejected.invoke({ path: 'does-not-exist.json' }), /Pinned Bubo/);
    assert.equal(rejected.calls.length, 0);
  }
  const f = fixture(t), config = readEvidence(f.root, f.selection(f.source));
  const authorization = readEvidence(f.root, config.authorization), approved = readEvidence(f.root, config.review);
  const expired = f.save('inputs/expired.json', { ...authorization, expiresAt: '2000-01-01T00:00:00Z' });
  const otherTask = f.save('inputs/other-task.json', { ...authorization, task: 'different-task' });
  const otherScope = f.save('inputs/other-scope.json', { ...authorization, scope: 'capture-retarget' });
  const mismatched = f.save('inputs/other-review.json', { ...approved, fingerprint: 'f'.repeat(64) });
  const otherPlan = f.save('inputs/other-plan-review.json', { ...approved,
    modelReview: modelReceipt('rig-preparation/' + 'f'.repeat(64), reviewer, true) });
  const selfReview = f.save('inputs/self-review.json', { ...approved,
    modelReview: modelReceipt('rig-preparation/' + config.plan.sha256, reviewer, true, [reviewer]) });
  let opened = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => { if (file === f.file(f.source.path)) opened++; return open(file, ...args); });
  await assert.rejects(f.invoke(f.save('inputs/expired-selection.json', { ...config, authorization: expired })), /current rig-authoring rights/);
  await assert.rejects(f.invoke(f.save('inputs/other-task-selection.json', { ...config, authorization: otherTask })), /current rig-authoring rights/);
  await assert.rejects(f.invoke(f.save('inputs/other-scope-selection.json', { ...config, authorization: otherScope })), /current rig-authoring rights/);
  await assert.rejects(f.invoke(f.save('inputs/unreviewed-selection.json', { ...config, review: mismatched })), /approve the exact rig preparation/);
  await assert.rejects(f.invoke(f.save('inputs/other-plan-selection.json', { ...config, review: otherPlan })), /Review does not match/);
  await assert.rejects(f.invoke(f.save('inputs/self-review-selection.json', { ...config, review: selfReview })), /Use an independent adversarial reviewer/);
  assert.equal(opened, 0);
  assert.equal(f.calls.length, 0);
});

test('rig copy does not open a source named through a control role without valid authorization', async t => {
  const f = fixture(t), config = readEvidence(f.root, f.selection(f.source));
  const grant = readEvidence(f.root, config.authorization);
  const expired = f.save('inputs/expired.json', { ...grant, expiresAt: '2000-01-01T00:00:00Z' });
  const original = f.file(f.source.path), alias = f.file('inputs/control-alias.json');
  fs.linkSync(original, alias);
  const open = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === original || file === alias) opens++;
    return open(file, ...args);
  });
  await assert.rejects(f.invoke(f.save('inputs/aliased-plan.json', { ...config, authorization: expired, plan: f.source })), /current rig-authoring rights/);
  const wrongDigest = 'f'.repeat(64);
  await assert.rejects(f.invoke(f.save('inputs/aliased-grant.json', { ...config,
    authorization: { ...f.source, sha256: wrongDigest } })), /aliases the protected editable source/);
  await assert.rejects(f.invoke(f.save('inputs/hardlinked-grant.json', { ...config,
    authorization: { path: 'inputs/control-alias.json', sha256: wrongDigest } })), /aliases the protected editable source/);
  assert.equal(opens, 0);
  assert.equal(f.calls.length, 0);
});

test('rig copy cannot open a Blender source or its hard link through the selection input', async t => {
  const f = fixture(t), upper = f.save('inputs/alternate.BLEND', 'Small editable source fixture.');
  const alias = 'inputs/blend-alias.json';
  const forbidden = new Set([f.source.path, upper.path, alias].map(f.file));
  let opened = 0;
  monitorPathReads(t, file => { if (forbidden.has(file)) opened++; });
  for (const source of [f.source, upper])
    await assert.rejects(f.invoke(source), /Select a JSON rig-copy dispatch file/);
  fs.linkSync(f.file(f.source.path), f.file(alias));
  await assert.rejects(f.invoke({ path: alias }), /single-link file/);
  assert.equal(opened, 0);
  assert.equal(f.calls.length, 0);
});

test('rig copy rejects independent editable files, tool aliases and reused JSON controls before reading them', async t => {
  const f = fixture(t), config = readEvidence(f.root, f.selection(f.source));
  const otherSource = f.save('inputs/another.BLEND', 'Distinct protected editable source bytes.');
  const alternateTool = f.save('tools/alternate.json', 'Synthetic alternate Blender bytes.');
  const alternative = { path: f.file(alternateTool.path), sha256: alternateTool.sha256 };
  const cases = ['authorization', 'plan', 'review'].flatMap(role => [
    [f.save('inputs/unsafe-' + role + '.json', { ...config, [role]: otherSource }), /require JSON control files/],
    [f.save('inputs/tool-as-' + role + '.json', { ...config, blender: alternative, [role]: alternateTool }),
      /aliases the selected Blender executable/]
  ]);
  const shared = f.save('inputs/shared-control.json', { ...config, review: config.plan });
  const firstGuard = monitorPathReads(t, file => {
    assert.ok(![otherSource.path, alternateTool.path, f.source.path].map(f.file).includes(file), 'protected bytes were opened');
  });
  try {
    for (const [selection, failure] of cases) await assert.rejects(f.invoke(selection), failure);
  } finally { firstGuard(); }
  const sharedGuard = monitorPathReads(t, file => {
    assert.notEqual(file, f.file(config.plan.path), 'the reused plan/review must stay unopened');
  });
  try { await assert.rejects(f.invoke(shared), /require distinct JSON control files/); }
  finally { sharedGuard(); }
  assert.equal(f.calls.length, 0);
});

test('rig copy protects JSON control descriptors when a file is swapped onto an editable source', async t => {
  for (const boundary of ['hash', 'decode']) await t.test(boundary, async sub => {
    const f = fixture(sub), selection = f.selection(f.source), config = readEvidence(f.root, selection);
    const target = f.file(config.authorization.path), source = f.file(f.source.path);
    const open = fs.openSync;
    let opened = 0, descriptor, reads = 0, originalOpen = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === source) originalOpen++;
      const fd = open(file, ...args);
      if (file === target && ++opened === (boundary === 'hash' ? 1 : 2)) {
        descriptor = fd;
        fs.renameSync(target, target + '.prior');
        fs.linkSync(source, target);
      }
      return fd;
    });
    monitorDescriptorReads(sub, fd => { if (fd === descriptor) reads++; },
      file => { if (descriptor !== undefined && file === target) reads++; });
    await assert.rejects(f.invoke(selection), /changed before|Rig-copy input or policy changed|single-link file|aliases the protected editable source/);
    assert.notEqual(descriptor, undefined);
    assert.equal(reads, 0);
    assert.equal(originalOpen, 0);
    assert.equal(f.calls.length, 0);
  });
});

test('rig copy reads no plan bytes when consent expires at the control descriptor boundary', async t => {
  for (const [index, boundary] of ['hash', 'decode'].entries()) await t.test(boundary, async sub => {
    const f = fixture(sub), selection = f.selection(f.source), config = readEvidence(f.root, selection);
    const plan = f.file(config.plan.path), now = Date.now, open = fs.openSync;
    let opened = 0, descriptor, reads = 0;
    sub.mock.method(Date, 'now', () => descriptor !== undefined ? Date.parse('2100-01-01T00:00:00Z') : now());
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === plan && ++opened === index + 1) descriptor = fd;
      return fd;
    });
    monitorDescriptorReads(sub, fd => { if (fd === descriptor) reads++; },
      file => { if (descriptor !== undefined && file === plan) reads++; });
    await assert.rejects(f.invoke(selection), /authorization expired/);
    assert.notEqual(descriptor, undefined);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, 0);
  });
});

test('rig copy does not open the source if authority expires during tool admission or before final launch checks', async t => {
  for (const boundary of ['tool admission', 'native launch']) await t.test(boundary, async checkpoint => {
    let expired = false, opensAfterExpiry = 0;
    const f = fixture(checkpoint, boundary === 'native launch' ? { beforeLaunch() { expired = true; } } : {});
    const selection = f.selection(f.source), now = Date.now, open = fs.openSync;
    checkpoint.mock.method(Date, 'now', () => expired ? Date.parse('2100-01-01T00:00:00Z') : now());
    checkpoint.mock.method(fs, 'openSync', (file, ...args) => {
      if (boundary === 'tool admission' && file === f.blender) expired = true;
      if (expired && file === f.file(f.source.path)) opensAfterExpiry++;
      return open(file, ...args);
    });
    await assert.rejects(f.invoke(selection), /authorization expired/);
    assert.equal(expired, true);
    assert.equal(opensAfterExpiry, 0);
    assert.equal(f.calls.length, 0);
  });
});

test('rig copy reads no source bytes when authority expires at descriptor open', async t => {
  for (const boundary of ['admission', 'launch', 'result']) await t.test(boundary, async sub => {
    let ready = boundary === 'admission', expired = false, descriptor, reads = 0;
    const f = fixture(sub, {
      beforeLaunch() { if (boundary === 'launch') ready = true; },
      result() { if (boundary === 'result') ready = true; }
    });
    const selection = f.selection(f.source), source = f.file(f.source.path), now = Date.now, open = fs.openSync;
    sub.mock.method(Date, 'now', () => expired ? Date.parse('2100-01-01T00:00:00Z') : now());
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (ready && !expired && file === source) {
        descriptor = fd;
        expired = true;
      }
      return fd;
    });
    monitorDescriptorReads(sub, fd => {
      if (fd === descriptor) reads++;
    }, file => {
      if (expired && file === source) reads++;
    });
    await assert.rejects(f.invoke(selection), /authorization expired/);
    assert.equal(expired, true);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, Number(boundary === 'result'));
    if (boundary === 'result') assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
  });
});

test('rig copy reads no Blender executable bytes when authority expires at any tool descriptor open', async t => {
  for (const [index, boundary] of ['admission', 'launch', 'result', 'commit'].entries()) await t.test(boundary, async sub => {
    const f = fixture(sub), selection = f.selection(f.source), now = Date.now, open = fs.openSync;
    let opened = 0, descriptor, reads = 0;
    sub.mock.method(Date, 'now', () => descriptor !== undefined ? Date.parse('2100-01-01T00:00:00Z') : now());
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === f.blender && ++opened === index + 1) descriptor = fd;
      return fd;
    });
    monitorDescriptorReads(sub, fd => { if (fd === descriptor) reads++; },
      file => { if (descriptor !== undefined && file === f.blender) reads++; });
    await assert.rejects(f.invoke(selection), /authorization expired/);
    assert.notEqual(descriptor, undefined);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, index < 2 ? 0 : 1);
    if (f.calls.length) assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
  });
});

test('rig copy reads no original bytes when the exact selected Blender changes at source descriptor open', async t => {
  for (const [index, boundary] of ['admission', 'launch', 'result'].entries()) await t.test(boundary, async sub => {
    const f = fixture(sub), selection = f.selection(f.source), source = f.file(f.source.path);
    const blenderBytes = fs.readFileSync(f.blender), open = fs.openSync;
    let opened = 0, descriptor, reads = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === source && ++opened === index + 1) {
        descriptor = fd;
        fs.renameSync(f.blender, f.blender + '.prior');
        fs.writeFileSync(f.blender, blenderBytes);
      }
      return fd;
    });
    monitorDescriptorReads(sub, fd => { if (fd === descriptor) reads++; },
      file => { if (descriptor !== undefined && file === source) reads++; });
    await assert.rejects(f.invoke(selection), /Blender executable changed during rig-copy commitment/);
    assert.notEqual(descriptor, undefined);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, index === 2 ? 1 : 0);
    if (f.calls.length) assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
  });
});

test('rig copy rejects substituted native receipts, context and numeric verification', async t => {
  for (const [name, behavior] of [['stale build', { receipt: { runtimeBuildSha256: 'f'.repeat(64) } }],
    ['another context', { receipt: { hostContext: { path: 'inputs/earlier-context.json', sha256: 'f'.repeat(64) } } }],
    ['another plan', { receipt: { plan: { path: 'inputs/earlier-plan.json', sha256: 'f'.repeat(64) } } }],
    ['out of threshold', { metrics: { maxRestError: 0.001 } }], ['incorrect numeric type', { metrics: { maxPoseTravel: true } }]]) {
    await t.test(name, async sub => {
      const f = fixture(sub, behavior);
      await assert.rejects(f.invoke(), /differs from its exact protected request|Fresh Blender reports/);
      assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
    });
  }
});

test('rig copy preserves authority and the selected Blender while reading native completion', async t => {
  for (const boundary of ['authority expires', 'Blender replaced']) await t.test(boundary, async checkpoint => {
    let changed = false, candidateReads = 0;
    const f = fixture(checkpoint, { result(project, call, data) {
      const receipt = project.file(data.evidence.path), candidateRoot = project.file(call.allocated) + path.sep;
      const blenderBytes = fs.readFileSync(project.blender), now = Date.now, open = fs.openSync, read = fs.readSync;
      let receiptFd;
      checkpoint.mock.method(Date, 'now', () => changed && boundary === 'authority expires' ? Date.parse('2100-01-01T00:00:00Z') : now());
      checkpoint.mock.method(fs, 'openSync', (file, ...args) => {
        if (changed && typeof file === 'string' && file.startsWith(candidateRoot) && file !== receipt) candidateReads++;
        const fd = open(file, ...args);
        if (file === receipt) receiptFd = fd;
        return fd;
      });
      checkpoint.mock.method(fs, 'readSync', (fd, ...args) => {
        const count = read(fd, ...args);
        if (fd === receiptFd && count > 0 && !changed) {
          changed = true;
          if (boundary === 'Blender replaced') {
            fs.renameSync(project.blender, project.blender + '.prior');
            fs.writeFileSync(project.blender, blenderBytes);
          }
        }
        return count;
      });
    } });
    await assert.rejects(f.invoke(), /authorization expired|Blender executable changed during rig-copy commitment/);
    assert.equal(changed, true);
    assert.equal(candidateReads, 0);
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
  });
});

test('rig copy reads no native artifact bytes after descriptor-open authority or tool changes', async t => {
  for (const [label, artifact, opening] of [
    ['candidate digest', 'candidate', 1],
    ['verification report digest', 'verification', 1],
    ['verification report decoding', 'verification', 2],
    ['native completion decoding', 'evidence', 2]
  ]) {
    for (const [change, failure] of [
      ['rights expiry', /authorization expired/],
      ['exact-byte Blender replacement', /Blender executable changed during rig-copy commitment/]
    ]) {
      await t.test(label + ' with ' + change, async sub => {
        let descriptor, changed = false, opened = 0, reads = 0;
        const f = fixture(sub, { result(project, _call, data) {
          const target = project.file(data[artifact].path);
          const blenderBytes = fs.readFileSync(project.blender), now = Date.now, open = fs.openSync;
          sub.mock.method(Date, 'now', () => changed && change === 'rights expiry' ? Date.parse('2100-01-01T00:00:00Z') : now());
          sub.mock.method(fs, 'openSync', (file, ...args) => {
            const fd = open(file, ...args);
            if (file === target && ++opened === opening) {
              descriptor = fd;
              changed = true;
              if (change === 'exact-byte Blender replacement') {
                fs.renameSync(project.blender, project.blender + '.prior');
                fs.writeFileSync(project.blender, blenderBytes);
              }
            }
            return fd;
          });
          monitorDescriptorReads(sub, fd => { if (fd === descriptor) reads++; },
            file => { if (file === target && changed) reads++; });
        } });
        await assert.rejects(f.invoke(), failure);
        assert.equal(changed, true);
        assert.equal(opened, opening);
        assert.equal(reads, 0);
        assert.equal(f.calls.length, 1);
        assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
      });
    }
  }
});

test('rig copy rejects a returned path outside its allocated attempt before opening that path', async t => {
  let opens = 0;
  const f = fixture(t, { result(project, call, data) {
    data.candidate = project.save(call.actualContext.roots.staging + '/prior-output.blend', 'Earlier prepared bytes');
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => { if (file === project.file(data.candidate.path)) opens++; return open(file, ...args); });
  } });
  await assert.rejects(f.invoke(), /escaped its exact allocated attempt/);
  assert.equal(opens, 0);
  assert.equal(fs.existsSync(f.file(f.calls[0].stateRoot + '/verified-rig-copy.json')), false);
});

test('rig copy leaves an exact-byte hard-link replacement of the allocated candidate unopened', async t => {
  let opens = 0;
  const f = fixture(t, { result(project, _call, data) {
    const candidate = project.file(data.candidate.path);
    const alias = project.save('private/copied-candidate', fs.readFileSync(candidate));
    fs.unlinkSync(candidate);
    const privateFile = project.file(alias.path);
    fs.linkSync(privateFile, candidate);
    assert.equal(alias.sha256, data.candidate.sha256);
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => { if (file === candidate || file === privateFile) opens++; return open(file, ...args); });
  } });
  await assert.rejects(f.invoke(), /single-link file/);
  assert.equal(opens, 0);
});

test('rig copy rechecks original authority and verified artifacts at launch and durable commitment', async t => {
  await t.test('grant replaced before native launch', async sub => {
    const f = fixture(sub, { beforeLaunch(project) { fs.appendFileSync(project.file('inputs/authorization.json'), ' '); } });
    await assert.rejects(f.invoke(), /changed/);
    assert.equal(f.calls.length, 0);
  });
  for (const [name, artifact, atLink] of [['expires at fsync', null, false], ['candidate replaced at fsync', '/prepare-rig-copy/prepared-rig.blend', false],
    ['inspection changed at link', '/verify-rig-copy/inspection.json', true], ['receipt changed at link', '/completed.json', true]]) {
    await t.test(name, async sub => {
      const f = fixture(sub), originalNow = Date.now;
      let touched = false, pending;
      function change() {
        touched = true;
        if (artifact) {
          const target = f.file(f.calls[0].allocated + artifact);
          const prior = fs.readFileSync(target);
          fs.unlinkSync(target);
          fs.writeFileSync(target, Buffer.concat([prior, Buffer.from(' ')]));
        }
      }
      const open = fs.openSync, sync = fs.fsyncSync, link = fs.linkSync;
      sub.mock.method(Date, 'now', () => !artifact && touched ? Date.parse('2100-01-01T00:00:00Z') : originalNow());
      sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
        const fd = open(file, flags, ...args);
        if (typeof file === 'string' && flags === 'wx+' && path.basename(file).startsWith('verified-rig-copy.json.')) pending = fd;
        return fd;
      });
      sub.mock.method(fs, 'fsyncSync', fd => { sync(fd); if (!atLink && fd === pending) change(); });
      sub.mock.method(fs, 'linkSync', (file, destination) => {
        link(file, destination);
        if (atLink && path.basename(destination) === 'verified-rig-copy.json') change();
      });
      await assert.rejects(f.invoke(), /authorization expired|dispatch or output changed/);
      assert.equal(touched, true);
      assert.ok(fs.readdirSync(f.file(f.calls[0].stateRoot)).every(name => !name.startsWith('verified-rig-copy.json')));
    });
  }
});

test('rig copy discards its host receipt if Blender is replaced with identical bytes during linking', async t => {
  const f = fixture(t), bytes = fs.readFileSync(f.blender), link = fs.linkSync;
  let replaced = false;
  t.mock.method(fs, 'linkSync', (file, destination) => {
    link(file, destination);
    if (path.basename(destination) === 'verified-rig-copy.json') {
      fs.renameSync(f.blender, f.blender + '.prior');
      fs.writeFileSync(f.blender, bytes);
      replaced = true;
    }
  });
  await assert.rejects(f.invoke(), /Blender executable changed during rig-copy commitment/);
  assert.equal(replaced, true);
  assert.ok(fs.readdirSync(f.file(f.calls[0].stateRoot)).every(name => !name.startsWith('verified-rig-copy.json')));
});
