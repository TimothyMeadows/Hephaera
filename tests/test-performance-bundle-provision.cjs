'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { CACHE, identity, projectFile, read } = require('../commands/lib/performance-pipeline.cjs');
const { admit, locations, checkedResult } = require('../commands/lib/performance-bundle-provision.cjs');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { run } = require('../commands/lib/model-to-performance-command.cjs');
const { monitorPathReads } = require('./lib/path-read-monitor.cjs');

const fixtureBytes = ['Test notice', 'fixture'];
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const task = 'bundle-test', selected = locations(task), expiresAt = '2099-01-01T00:00:00Z';
const mode = 'materialize-local-bundle';
const bundleSchema = 'bubo-performance-provider-bundle/v1';
const bundleSchemas = { providerBundle: bundleSchema, providerBundleTerms: 'bubo-performance-provider-bundle-terms/v1',
  providerBundleAuthorization: 'bubo-performance-provider-bundle-authorization/v1' };
const profile = { operation: 'provision', mode, canInstall: true, canDownload: false, permitsInference: false };
const budgets = { timeoutSeconds: 60, maxLogBytes: 16384 };
const store = CACHE + '/tools/model-to-performance';
const media = '# MEDIA.md\nGenerated from Hephaera media pipeline templates:\n- CLOUD\n- LOCAL\n---\n'
  + ['Pipeline Availability', 'Capability Matrix', 'Destinations And Budgets', 'Rights, Consent, And Provenance', 'Review And Promotion']
    .map(heading => '## ' + heading + '\n').join('\n')
  + 'Image, music, sound-effect SFX and voice are separately declared. Require the user to choose a provider. Never switch or fall back between providers silently.\n';

function fixture(t, grantExpiry = expiresAt, termsExpiry = '2098-01-01T00:00:00Z') {
  const temporary = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporary, 'performance-bundle-'));
  t.after(() => {
    assert.equal(path.dirname(root), temporary);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function save(name, value, limit) {
    const file = projectFile(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return identity(root, name, limit);
  }
  generate(root, 'THREEJS', { inline: true });
  const style = save('STYLE.md', fs.readFileSync(path.join(__dirname, '..', 'STYLE.md'), 'utf8'));
  save('MEDIA.md', media);
  save(selected.taskRoot + '/TASK.md', '# Detached synthetic bundle');
  const localSelection = save(selected.taskRoot + '/local.json', { schemaVersion: 1, pipeline: 'LOCAL', fallbackPolicy: 'stop',
    styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
  const manifest = { schemaVersion: bundleSchema, backend: 'gnm-head', target: 'win-x64',
    version: 'v1.2-test', sourceRevision: 'c665e65c75c016c48e118fa160d2d3db5fcf3de4', modelRevision: 'fixture-v1',
    modelId: 'fixture', sourceRoot: 'offline/inventory',
    environment: { abi: 'fixture ABI', toolchain: 'fixture tools', dependencies: [{ id: 'example', version: '0.1' }],
      buildSettings: ['offline'], cacheLayout: 'isolated' },
    notices: ['docs/NOTICE.txt'], files: [
      { path: 'docs/NOTICE.txt', bytes: 11, sha256: digest(fixtureBytes[0]) },
      { path: 'bin/tool', bytes: 7, sha256: digest(fixtureBytes[1]), executable: false }
    ] };
  const bundle = save('inputs/bundle.json', manifest);
  const destination = store + '/gnm-head/win-x64/v1.2-test';
  const terms = { schemaVersion: 'bubo-performance-provider-bundle-terms/v1', task, bundle, accepted: true,
    expiresAt: termsExpiry,
    notices: [{ path: 'docs/NOTICE.txt', sha256: digest(fixtureBytes[0]) }] };
  const grant = { schemaVersion: 'bubo-performance-provider-bundle-authorization/v1', task, purpose: mode,
    bundle, destination, authorized: true, expiresAt: grantExpiry, terms: save('inputs/terms.json', terms),
    evidence: save('inputs/evidence.txt', 'Synthetic offline installation only.') };
  const authorization = save('inputs/grant.json', grant);
  const selection = { schemaVersion: 'hephaera-performance-bundle-provision-selection/v1', bundle, budgets, localSelection };
  const choose = changes => save('inputs/selection.json', { ...selection, ...changes }).path;
  function check(changes, execute = false, roots = [], capability = profile, schemaVersions = bundleSchemas) {
    return admit(root, selected, choose(changes), { schemaVersions, providerBundleProvision: capability }, execute, roots);
  }
  const plan = changes => check({ bundle: save('inputs/bundle.json', { ...manifest, ...changes }) });
  return { root, save, manifest, bundle, terms, grant, authorization, destination, choose, check, plan };
}

test('planning binds the complete declaration without a payload, grant or installation', t => {
  const f = fixture(t);
  const { sourceRoot, files, schemaVersion, ...metadata } = f.manifest;
  const result = f.check();
  assert.deepEqual(result.expected, { bundle: f.bundle, ...metadata, destination: f.destination,
    toolRoot: f.destination + '/payload', fileCount: 2, installBytes: 18, downloadBytes: 0 });
  assert.equal(result.policy.pipeline, 'LOCAL');
  assert.equal(result.toolsRoot, store);
  assert.deepEqual(result.inputs, []);
  assert.deepEqual(result.request, { bundle: f.bundle });
  assert.ok(!fs.existsSync(projectFile(f.root, sourceRoot)) && !fs.existsSync(projectFile(f.root, store)));
  const planOnly = { ...profile, canInstall: false };
  assert.deepEqual(f.check({}, false, [], planOnly).expected, result.expected);
  assert.throws(() => f.check({ authorization: f.authorization }, true, [], planOnly), /cannot atomically install/);
  for (const backend of ['audio2face-3d-regression', 'audio2face-3d-diffusion']) {
    const audio = f.plan({ backend, target: 'linux-x64', sourceRevision: '1ca0f02535ed774f5dbcd724a31cd486368dc783',
      files: [files[0], { ...files[1], executable: true }] });
    assert.equal(audio.toolRoot, store + '/' + backend + '/linux-x64/v1.2-test/payload');
  }
  assert.equal(f.plan({ backend: 'gnm-prediction' }).expected.backend, 'gnm-prediction');
});

test('only an authorized execution exposes the input root, never the payload bytes, to host admission', t => {
  const f = fixture(t);
  const source = f.manifest.sourceRoot;
  for (const file of f.manifest.files) f.save(source + '/' + file.path, 'Payload hash verification belongs to Bubo.');
  const opened = [];
  monitorPathReads(t, file => { if (file.startsWith(path.join(f.root, source) + path.sep)) opened.push(file); });
  const plan = f.check({ authorization: f.authorization });
  const result = f.check({ authorization: f.authorization }, true);
  assert.deepEqual(plan.inputs, []);
  assert.deepEqual(result.inputs, [source]);
  assert.deepEqual(result.expected, plan.expected);
  assert.deepEqual(result.request, { bundle: f.bundle, authorization: f.authorization });
  for (const item of [f.grant.evidence, f.grant.terms, f.authorization])
    assert.equal(result.scope.get(item.path).kind, 'rights');
  assert.deepEqual(opened, []);
  assert.ok(![...result.scope.values()].some(ref => ref.path.startsWith(source + '/')));
  assert.ok(!fs.existsSync(projectFile(f.root, store)));
  result.revalidateRights();
  f.save(f.grant.evidence.path, 'Replaced after dispatch');
  assert.throws(result.revalidateRights, /authorization changed/);
});

test('reject undeclared capabilities, extra fields, stale metadata and missing execution authority', t => {
  const f = fixture(t);
  const staleSchemas = Object.entries(bundleSchemas).map(([key, value]) => ({ ...bundleSchemas, [key]: value.replace('/v1', '/v2') }));
  for (const schemaVersions of [null, {}, ...staleSchemas])
    assert.throws(() => f.check({}, false, [], profile, schemaVersions), /does not advertise/);
  for (const changes of [{ canInstall: 'no' }, { canDownload: true }, { permitsInference: true }, { mode: 'verify-existing-local' }])
    assert.throws(() => f.check({}, false, [], { ...profile, ...changes }), /does not advertise/);
  assert.throws(() => f.check({}, true), /requires separate/);
  assert.throws(() => f.check({ authorization: false }), /unsupported/);
  assert.throws(() => f.check({ execute: true }), /selection fields/);
  assert.throws(() => f.check({ bundle: { ...f.bundle, sha256: '0'.repeat(64) } }), /input changed/);
  assert.throws(() => f.check({ budgets: { ...budgets, timeoutSeconds: 0 } }), /finite/);
  assert.throws(() => f.check({ localSelection: undefined }), /LOCAL/);
  assert.throws(() => f.plan({ url: 'unused' }), /bundle fields/);
  assert.throws(() => f.plan({ environment: { ...f.manifest.environment, command: 'unused' } }), /environment fields/);
  assert.throws(() => f.plan({ files: [{ ...f.manifest.files[0], executable: null }] }), /executable/);
});

test('require current exact bundle, destination, notices, terms and separate authority evidence', t => {
  const f = fixture(t), expired = '2000-01-01T00:00:00Z';
  const auth = changes => f.save('inputs/other-grant.json', { ...f.grant, ...changes });
  for (const changes of [{ expiresAt: expired }, { task: 'foreign' }, { purpose: 'verify-existing-local' },
    { authorized: false }, { destination: f.destination + '/payload' }, { bundle: f.grant.terms }])
    assert.throws(() => f.check({ authorization: auth(changes) }, true), /Current setup authority/);
  for (const changes of [{ accepted: false }, { task: 'foreign' }, { expiresAt: expired }, { bundle: f.grant.terms },
    { notices: [] }, { notices: [{ ...f.terms.notices[0], sha256: '0'.repeat(64) }] }]) {
    const terms = f.save('inputs/other-terms.json', { ...f.terms, ...changes });
    assert.throws(() => f.check({ authorization: auth({ terms }) }, true), /Current accepted/);
  }
  assert.throws(() => f.check({ authorization: auth({ evidence: f.grant.terms }) }, true), /distinct evidence/);
  assert.throws(() => f.check({ authorization: auth({ expiresAt: expired }) }), /Current setup/);
  const admitted = f.check({ authorization: f.authorization }, true);
  t.mock.method(Date, 'now', () => Date.parse(expiresAt));
  assert.throws(admitted.revalidateRights, /expired/);
});

test('ordered notice terms share the bounded bundle manifest size limit', t => {
  const f = fixture(t);
  const notices = Array.from({ length: 14000 }, (_, index) => ({
    path: 'notices/dependency-' + index + '.txt', sha256: 'a'.repeat(64)
  }));
  const bundle = f.save('inputs/bundle.json', { ...f.manifest, notices: notices.map(notice => notice.path),
    files: notices.map(notice => ({ ...notice, bytes: 1 })) }, 16 * 1024 * 1024);
  const terms = f.save('inputs/terms.json', { ...f.terms, bundle, notices }, 16 * 1024 * 1024);
  assert.ok(fs.statSync(projectFile(f.root, terms.path)).size > 1024 * 1024);
  const authorization = f.save('inputs/grant.json', { ...f.grant, bundle, terms });
  const planned = f.check({ bundle, authorization });
  assert.deepEqual(planned.terms, terms);
  assert.equal(planned.expected.fileCount, notices.length);
  assert.deepEqual(planned.inputs, []);
});

test('reject source overlap, private metadata and source-root aliases before dispatch', t => {
  const f = fixture(t), runtime = '.hephaera/runtime/bubo';
  assert.throws(() => f.check({}, false, ['offline']), /disjoint/);
  for (const sourceRoot of ['inputs', 'INPUTS', CACHE + '/tasks/other', CACHE + '/local-media/shared-state', store + '/old',
    '../outside', 'a//b', 'a/.git/objects', 'F:/outside', 'a\\b', 'a/com0.dat', 'a/dot.'])
    assert.throws(() => f.plan({ sourceRoot }), /disjoint|portable/);
  const bundle = f.save('inputs/bundle.json', { ...f.manifest, sourceRoot: runtime + '/artifacts' });
  assert.throws(() => f.check({ bundle }, false, [runtime]), /disjoint/);
  const authorization = f.save(f.manifest.sourceRoot + '/authorization.json', f.grant);
  f.save(f.bundle.path, f.manifest);
  assert.throws(() => f.check({ authorization }, true), /overlaps/);
});

test('inventory rejects portable aliases, size overflow, ambiguous provenance and missing notices', t => {
  const f = fixture(t), [notice, file] = f.manifest.files;
  for (const name of ['DOCS/extra', 'docs/notice.txt', 'docs', 'docs/NOTICE.txt/deeper', 'bin/../../a',
    'bin//tool', 'bin/.GiT/config', 'bin/COM9.txt', 'bin/tool ', 'bin/dir.', 'foo\\bar'])
    assert.throws(() => f.plan({ files: [notice, { ...file, path: name }] }), /portable|conflicting/);
  for (const version of ['V1', '1-', '1+foo', 'aux.txt', 'x'.repeat(81)])
    assert.throws(() => f.plan({ version }), /portable|version/);
  for (const changes of [{ backend: 'other' }, { sourceRevision: '0'.repeat(40) }, { target: 'linux-x64' },
    { modelRevision: ' ' }]) assert.throws(() => f.plan(changes), /backend/);
  assert.throws(() => f.plan({ notices: ['docs/notice.txt'] }), /notices/);
  assert.throws(() => f.plan({ files: [{ ...notice, bytes: 0 }] }), /notices/);
  for (const bytes of [-1, 0.25, 8 * 1024 ** 3 + 1])
    assert.throws(() => f.plan({ files: [notice, { ...file, bytes }] }), /size/);
  const large = Array.from({ length: 4 }, (_, i) => ({ ...file, path: 'file' + i, bytes: 8 * 1024 ** 3 }));
  assert.throws(() => f.plan({ files: [notice, ...large] }), /byte limit/);
  const duplicate = [{ id: 'Jax', version: '1' }, { id: 'jax', version: '2' }];
  assert.throws(() => f.plan({ environment: { ...f.manifest.environment, dependencies: duplicate } }), /duplicate/);
});

test('configured read-only asset libraries cannot supply a bundle payload', t => {
  const f = fixture(t);
  const policy = fs.readFileSync(projectFile(f.root, 'STYLE.md'), 'utf8')
    + '\n## External Asset Libraries\n- external: `' + path.join(f.root, 'offline') + '`'
    + '\nExternal libraries are read-only. Check external libraries before creating or downloading assets.'
    + ' Copy to assets/models/external before loading.\n';
  const style = f.save('STYLE.md', policy);
  const localSelection = f.save(selected.taskRoot + '/local.json', { schemaVersion: 1, pipeline: 'LOCAL', fallbackPolicy: 'stop',
    styleContract: 'STYLE.md', styleSha256: style.sha256, selectionSource: 'prompt' });
  assert.throws(() => f.check({ localSelection }), /asset library/);
});

test('accept an exact private receipt and deny stale identities or implied registration, inference and approval', t => {
  const f = fixture(t, '2098-01-01T01:00:00.1239999+01:00', '2098-01-01T00:00:00.1230001Z');
  const plan = f.check();
  const dry = { operation: 'setup', stage: 'bundle-plan', mode, plan: plan.expected };
  assert.equal(checkedResult(f.root, selected, dry, 'setup', plan), dry);
  assert.throws(() => checkedResult(f.root, selected, { ...dry, receipt: f.bundle }, 'setup', plan), /result fields/);
  const admitted = f.check({ authorization: f.authorization }, true);
  const build = { cliSha256: 'a'.repeat(64), resourceCatalogSha256: 'b'.repeat(64), assemblies: { 'example.dll': 'c'.repeat(64) } };
  const hostContextSha256 = 'd'.repeat(64);
  const request = f.save(selected.host + '/dispatch/test/request.json', { provision: admitted.request });
  const receipt = { schemaVersion: 'bubo-performance-provider-bundle-receipt/v1', mode, task, request, hostContextSha256,
    runtimeBuildSha256: crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex'),
    authorization: f.authorization, terms: f.grant.terms, plan: admitted.expected, materialized: true,
    registered: false, smokeTested: false, qualified: false, authorityExpiresAt: f.terms.expiresAt };
  const result = changes => ({ operation: 'provision', stage: 'installation-materialized', mode, plan: admitted.expected,
    receipt: f.save(f.destination + '/receipt.json', { ...receipt, ...changes }) });
  const check = (data, observe) => checkedResult(f.root, selected, data, 'provision', admitted, request,
    hostContextSha256, build, observe);
  const exact = result();
  const observed = [];
  assert.equal(check(exact, ref => observed.push(ref)), exact);
  assert.deepEqual(observed, [exact.receipt]);
  assert.throws(() => check(result({ recordedAt: '2026-01-01T00:00:00Z' })), /receipt fields/);
  assert.throws(() => check(result({ authorityExpiresAt: undefined })), /receipt fields/);
  const sameInstant = result({ authorityExpiresAt: '2098-01-01T01:00:00.1230001+01:00' });
  assert.equal(check(sameInstant), sameInstant);
  assert.throws(() => check({ ...exact, receipt: f.bundle }), /destination/);
  assert.throws(() => check({ ...exact, plan: { ...exact.plan, downloadBytes: 12 } }), /admitted plan/);
  assert.throws(() => check({ ...exact, receipt: { ...exact.receipt, sha256: '0'.repeat(64) } }), /input changed/);
  for (const changes of [{ task: 'other' }, { hostContextSha256: build.cliSha256 }, { request: f.bundle },
    { runtimeBuildSha256: build.cliSha256 }, { terms: f.bundle }, { authorization: f.bundle },
    { authorityExpiresAt: f.grant.expiresAt }, { authorityExpiresAt: '2098-01-01T00:00:00.1230002Z' },
    { authorityExpiresAt: '2098-01-01T00:00:00.1230000Z' }, { authorityExpiresAt: '2097-12-31T23:59:59.999Z' },
    { authorityExpiresAt: 'invalid' }, { authorityExpiresAt: null },
    { plan: { ...exact.plan, installBytes: 0 } }, { materialized: false }, { registered: true }, { smokeTested: true },
    { qualified: true }]) assert.throws(() => check(result(changes)), /does not bind/);
  assert.throws(() => check(result(), () => f.save(f.grant.terms.path, { ...f.terms, accepted: false })), /authorization changed/);
});

function bundleCommand(f, adapter, operation, changes, ...flags) {
  return run([operation, '--root', f.root, '--task', task, '--selection', f.choose(changes), ...flags], adapter);
}

function checkContext(f, context, request, execute, runtimeInputs = []) {
  assert.equal(context.task, task);
  assert.equal(context.policy.pipeline, 'LOCAL');
  assert.deepEqual(context.permissions, { provisioning: execute, promotion: false });
  assert.deepEqual(context.roots, { state: selected.output, staging: selected.staging, tools: [store],
    inputs: [...runtimeInputs, ...(execute ? [f.manifest.sourceRoot] : [])], outputs: [],
    mediaState: CACHE + '/local-media/shared-state' });
  assert.deepEqual(context.tools, []);
  assert.equal(Object.hasOwn(request, 'registration'), false);
  assert.deepEqual(request.bundleProvision, { bundle: f.bundle, ...(execute ? { authorization: f.authorization } : {}) });
  const rights = context.references.filter(item => item.kind === 'rights');
  assert.equal(rights.length, execute ? 3 : 0);
  if (execute) for (const ref of [f.authorization, f.grant.terms, f.grant.evidence])
    assert.ok(rights.some(item => item.path === ref.path && item.sha256 === ref.sha256));
  assert.ok(context.references.some(item => item.kind === 'input' && item.path === f.bundle.path && item.sha256 === f.bundle.sha256));
  assert.ok(!context.references.some(item => item.path.startsWith(f.manifest.sourceRoot + '/')));
}

function checkRetained(f, result, pinned, runtimeInputs = []) {
  const receipt = read(f.root, result.receipt);
  const state = path.posix.dirname(receipt.request.path);
  const retained = read(f.root, state + '/bundle-result.json');
  assert.equal(retained.schemaVersion, 'hephaera-performance-verified-bundle/v1');
  assert.deepEqual(retained.pinned, pinned);
  assert.deepEqual(retained.request, receipt.request);
  assert.deepEqual(retained.authorization, f.authorization);
  assert.deepEqual(retained.receipt, result.receipt);
  assert.equal(retained.context.sha256, receipt.hostContextSha256);
  assert.equal(result.receipt.path, f.destination + '/receipt.json');
  assert.equal(receipt.materialized, true);
  assert.equal(Date.parse(receipt.authorityExpiresAt), Math.min(Date.parse(f.terms.expiresAt), Date.parse(f.grant.expiresAt)));
  assert.equal(Object.hasOwn(receipt, 'recordedAt'), false);
  assert.equal(receipt.registered, false);
  assert.equal(receipt.qualified, false);
  assert.equal(receipt.smokeTested, false);
  checkContext(f, read(f.root, retained.context), read(f.root, retained.request), true, runtimeInputs);
}

test('public setup and provision dispatch isolate the bundle route and only retain an exact installation', async t => {
  const f = fixture(t, '2097-01-01T00:00:00Z');
  const build = { cliSha256: 'a'.repeat(64), resourceCatalogSha256: 'b'.repeat(64) };
  const pinned = { apiVersion: 2, revision: 'fixture-only', resourceCatalogSha256: build.resourceCatalogSha256 };
  const capability = { apiVersions: [2], build, performance: { schemaVersions: { request: 'bubo-performance-request/v1', ...bundleSchemas },
    operations: ['setup', 'provision'], backends: [], providerBundleProvision: profile,
    providerRegistration: { ...profile, mode: 'verify-existing-local', canInstall: false } } };
  const runtimeInput = '.hephaera/runtime/bubo/artifacts/bubo';
  const calls = [];
  let wrongBuild = true;
  const adapter = createAdapter({
    metadata: { verified: () => ({ pinned, capability, folder: projectFile(f.root, runtimeInput) }) },
    execute: async (workflow, operation, flags, prepared, _info, _emit, hooks) => {
      const { context, stateRoot, requestRef } = prepared;
      const request = read(f.root, requestRef);
      const execute = flags.get('execute') === 'true';
      assert.equal(workflow, 'model-to-performance');
      assert.equal(request.operation, operation);
      assert.equal(flags.get('request'), requestRef.path);
      assert.equal(flags.has('bundle'), false);
      checkContext(f, context, request, execute, [runtimeInput]);
      const protectedContext = f.save(stateRoot + '/context.json', context);
      hooks.beforeLaunch({ contextFile: protectedContext.path, hostContextSha256: protectedContext.sha256 });
      calls.push({ operation, execute, stateRoot });
      const { sourceRoot, files, schemaVersion, ...metadata } = f.manifest;
      const plan = { ...metadata, bundle: f.bundle, destination: f.destination, toolRoot: f.destination + '/payload',
        fileCount: files.length, installBytes: 18, downloadBytes: 0 };
      const data = { operation, stage: execute ? 'installation-materialized' : 'bundle-plan', mode, plan };
      if (execute) data.receipt = f.save(f.destination + '/receipt.json', {
        schemaVersion: 'bubo-performance-provider-bundle-receipt/v1', mode, task, request: requestRef, plan,
        runtimeBuildSha256: wrongBuild ? build.cliSha256 : crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex'),
        hostContextSha256: protectedContext.sha256, authorization: f.authorization, terms: f.grant.terms,
        materialized: true, registered: false, smokeTested: false, qualified: false, authorityExpiresAt: f.grant.expiresAt
      });
      return { schemaVersion: 'bubo-execution-result/v1', apiVersion: 2, workflow, operation, status: 'succeeded',
        requestId: request.requestId, requestSha256: requestRef.sha256, hostContextSha256: protectedContext.sha256, data };
    }
  });
  const invoke = (...args) => bundleCommand(f, adapter, ...args);
  await assert.rejects(invoke('setup', {}), /registration selection fields/);
  await assert.rejects(invoke('setup', {}, '--bundle', '--execute'), /protected performance option/);
  await assert.rejects(invoke('provision', {}, '--bundle', '--execute'), /requires separate/);
  assert.equal(calls.length, 0);
  for (const operation of ['setup', 'provision']) assert.equal((await invoke(operation, {}, '--bundle')).stage, 'bundle-plan');
  assert.ok(!fs.existsSync(projectFile(f.root, store)));
  const execute = () => invoke('provision', { authorization: f.authorization }, '--bundle', '--execute');
  await assert.rejects(execute(), /receipt does not bind/);
  assert.ok(!fs.existsSync(projectFile(f.root, calls.at(-1).stateRoot + '/bundle-result.json')));
  wrongBuild = false;
  const installed = await execute();
  assert.equal(installed.stage, 'installation-materialized');
  checkRetained(f, installed, pinned, [runtimeInput]);
  assert.deepEqual(calls.map(({ operation, execute }) => [operation, execute]),
    [['setup', false], ['provision', false], ['provision', true], ['provision', true]]);
});

const developerApphost = process.env.HEPHAERA_TEST_BUNDLE_BUBO;
test('opt-in local developer Bubo materializes only a synthetic bundle over the normal transport', {
  skip: !developerApphost, timeout: 120000
}, async t => {
  assert.ok(path.isAbsolute(developerApphost), 'Choose an explicit local developer apphost.');
  const response = spawnSync(developerApphost, ['capabilities', '--api-version', '2'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(response.status, 0, response.error?.message ?? response.stderr);
  const capability = JSON.parse(response.stdout);
  assert.deepEqual(capability.performance.providerBundleProvision, profile);
  for (const [key, value] of Object.entries(bundleSchemas)) assert.equal(capability.performance.schemaVersions[key], value);
  // This fixture exercises the selected developer binary. It never claims the release lock admitted that binary.
  const pinned = { apiVersion: 2, revision: 'developer-fixture-unpinned', resourceCatalogSha256: capability.build.resourceCatalogSha256 };
  const adapter = createAdapter({ metadata: { verified: () => ({ pinned, capability, executable: developerApphost }) } });
  const f = fixture(t, '2099-01-01T01:00:00.1239999+01:00', '2099-01-01T00:00:00.1230001Z');
  const plan = await bundleCommand(f, adapter, 'setup', {}, '--bundle');
  assert.equal(plan.stage, 'bundle-plan');
  assert.equal(plan.plan.installBytes, 18);
  assert.ok(!fs.existsSync(projectFile(f.root, store)));
  for (const [i, item] of f.manifest.files.entries()) {
    const source = f.save(f.manifest.sourceRoot + '/' + item.path, fixtureBytes[i]);
    assert.equal(source.sha256, item.sha256);
  }
  const result = await bundleCommand(f, adapter, 'provision', { authorization: f.authorization }, '--bundle', '--execute');
  assert.deepEqual(result.plan, plan.plan);
  assert.equal(result.stage, 'installation-materialized');
  checkRetained(f, result, pinned);
  assert.match(read(f.root, result.receipt).authorityExpiresAt, /^2099-01-01T00:00:00\.1230001(?:Z|\+00:00)$/);
  for (const item of f.manifest.files)
    assert.equal(identity(f.root, result.plan.toolRoot + '/' + item.path).sha256, item.sha256);
});
