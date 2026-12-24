'use strict';

const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const { CACHE, SHA, JSON_LIMIT, collect, collectPolicy, budgets, currentExpiry, fields, equal, fail, ident,
  read, evidenceIdentity, projectFile, observeAuthorizations, protectProducerMetadata, protectProducerInventory } = require('./performance-pipeline.cjs');
const { MEDIA_STATE, isSpeechBackend, overlaps } = require('./performance-inference.cjs');
const { backends } = require('./performance-gnm-inference.cjs');

const MODE = 'materialize-local-bundle';
const SELECTION = 'hephaera-performance-bundle-provision-selection/v1';
const STORE = CACHE + '/tools/model-to-performance';
const MANIFEST_LIMIT = 16 * 1024 * 1024;
const GNM = 'c665e65c75c016c48e118fa160d2d3db5fcf3de4';
const SDK = '1ca0f02535ed774f5dbcd724a31cd486368dc783';
const bundleSchemas = {
  providerBundle: 'bubo-performance-provider-bundle/v1',
  providerBundleTerms: 'bubo-performance-provider-bundle-terms/v1',
  providerBundleAuthorization: 'bubo-performance-provider-bundle-authorization/v1'
};
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value);
const text = value => typeof value === 'string' && /^[\x20-\x7e]{1,256}$/.test(value) && value.trim() === value;

function expiryTicks(value) {
  if (!currentExpiry(value)) return null;
  const fraction = value.match(/\.(\d+)/)?.[1] ?? '';
  if (fraction.length > 16) return null;
  // Date.parse preserves the offset and whole milliseconds. Bubo preserves seven fractional digits.
  const remainingTicks = fraction.slice(3, 7).padEnd(4, '0');
  return BigInt(Date.parse(value)) * 10000n + BigInt(remainingTicks);
}

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + ident(task, 'task');
  const output = taskRoot + '/performance-bundle-provision';
  return { task, taskRoot, output, staging: output + '-staging', host: output + '-host' };
}

function segments(name) {
  const parts = typeof name === 'string' && name.length <= 1024 ? name.split('/') : [];
  if (!parts.length || parts.length > 32 || parts.some(part => !/^[A-Za-z0-9._+@-]{1,255}$/.test(part)
      || part.endsWith('.') || part.toLowerCase() === '.git' || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))
    fail('Invalid portable provider bundle path.');
  return parts;
}

function validateEnvironment(value) {
  const env = fields(value, ['abi', 'toolchain', 'dependencies', 'buildSettings', 'cacheLayout'], [], 'bundle environment');
  if (![env.abi, env.toolchain, env.cacheLayout].every(text)
      || !Array.isArray(env.buildSettings) || env.buildSettings.length > 256 || !env.buildSettings.every(text)
      || !Array.isArray(env.dependencies) || env.dependencies.length > 1024)
    fail('Invalid or unbounded provider bundle environment.');
  const names = new Set();
  for (const entry of env.dependencies) {
    fields(entry, ['id', 'version'], [], 'bundle dependency');
    if (!identifier(entry.id) || !text(entry.version) || names.has(entry.id.toLowerCase()))
      fail('Invalid or duplicate provider bundle dependency.');
    names.add(entry.id.toLowerCase());
  }
}

// Match Bubo's portable namespace without resolving or opening a payload file during planning.
function inventory(files, notices) {
  if (!Array.isArray(files) || !files.length || files.length > 32768
      || !Array.isArray(notices) || !notices.length || notices.length > files.length)
    fail('Provider bundles require a bounded file and notice inventory.');
  const dirs = new Map(), entries = new Map();
  let installBytes = 0;
  for (const file of files) {
    fields(file, ['path', 'sha256', 'bytes'], ['executable'], 'bundle file');
    if (typeof file.sha256 !== 'string' || !SHA.test(file.sha256)
        || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > 8 * 1024 ** 3
        || Object.hasOwn(file, 'executable') && typeof file.executable !== 'boolean')
      fail('Invalid provider bundle file identity, size or executable flag.');
    installBytes += file.bytes;
    if (installBytes > 32 * 1024 ** 3) fail('Provider bundle exceeds the installed byte limit.');
    const parts = segments(file.path);
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? prefix + '/' + part : part;
      const key = prefix.toLowerCase();
      if (entries.has(key) || dirs.has(key) && (dirs.get(key) !== prefix || prefix === file.path))
        fail('Duplicate, aliased or conflicting provider bundle path.');
      if (prefix === file.path) entries.set(key, file);
      else dirs.set(key, prefix);
    }
  }
  const seen = new Set();
  const noticeRefs = notices.map(name => {
    const file = typeof name === 'string' && entries.get(name.toLowerCase());
    if (!file || file.path !== name || !file.bytes || seen.has(name))
      fail('Provider bundle notices must identify distinct, nonempty inventoried files.');
    seen.add(name);
    return { path: name, sha256: file.sha256 };
  });
  return { installBytes, noticeRefs };
}

// Tool namespaces use case-insensitive boundaries even when staged on Linux.
function conflicts(root, left, right) {
  if (overlaps(root, left, right)) return true;
  const a = left.toLowerCase(), b = right.toLowerCase();
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function authorize(root, task, ref, bundle, destination, notices, add, rights) {
  const authorization = add(ref, 'rights');
  const grant = fields(read(root, authorization), ['schemaVersion', 'task', 'purpose', 'bundle', 'terms',
    'destination', 'authorized', 'expiresAt', 'evidence'], [], 'provider bundle authorization');
  if (grant.schemaVersion !== bundleSchemas.providerBundleAuthorization || grant.task !== task
      || grant.purpose !== MODE || !equal(grant.bundle, bundle) || grant.destination !== destination
      || grant.authorized !== true || expiryTicks(grant.expiresAt) === null)
    fail('Current setup authority must bind this task, provider bundle and exact destination.');
  const terms = add(grant.terms, 'rights', MANIFEST_LIMIT);
  const accepted = fields(read(root, terms, MANIFEST_LIMIT), ['schemaVersion', 'task', 'bundle', 'notices', 'accepted', 'expiresAt'],
    [], 'provider bundle terms');
  if (accepted.schemaVersion !== bundleSchemas.providerBundleTerms || accepted.task !== task
      || !equal(accepted.bundle, bundle) || !equal(accepted.notices, notices)
      || accepted.accepted !== true || expiryTicks(accepted.expiresAt) === null)
    fail('Current accepted provider terms must identify this exact bundle and its notices.');
  const evidence = add(grant.evidence, 'rights');
  const identities = [authorization, terms, bundle, evidence];
  if (new Set(identities.map(item => item.path.toLowerCase())).size !== identities.length
      || new Set(identities.map(item => item.sha256)).size !== identities.length)
    fail('Provider bundle authorization requires distinct evidence.');
  rights.deadline(authorization, grant.expiresAt);
  rights.deadline(terms, accepted.expiresAt);
  return { authorization, authorizationExpiresAt: grant.expiresAt, terms, termsExpiresAt: accepted.expiresAt };
}

function admit(root, selected, input, capability, execute = false, runtimeRoots = []) {
  const profile = capability?.providerBundleProvision;
  if (typeof execute !== 'boolean' || profile?.operation !== 'provision' || profile.mode !== MODE
      || profile.canDownload !== false || typeof profile.canInstall !== 'boolean' || profile.permitsInference !== false
      || Object.entries(bundleSchemas).some(([key, value]) => capability.schemaVersions?.[key] !== value))
    fail('Pinned Bubo does not advertise isolated offline provider bundle provisioning.');
  if (execute && !profile.canInstall) fail('This Bubo platform cannot atomically install a provider bundle.');
  const scope = new Map(), collectReference = collect(root, scope), rights = observeAuthorizations(root);
  const reserved = [selected.output, selected.staging, selected.host, MEDIA_STATE, CACHE + '/tools', '.hephaera/runtime/bubo', ...runtimeRoots];
  function guard(ref) {
    const name = typeof ref === 'string' ? ref : ref?.path;
    if (reserved.some(folder => conflicts(root, folder, name)))
      fail('Provider bundle metadata overlaps private state, tools, runtime or source payload.');
    protectProducerMetadata(root, ref, undefined, { readOnly: true });
  }
  function add(ref, ...args) {
    guard(ref);
    rights.observe(ref);
    return collectReference(ref, ...args);
  }
  const selection = add(input, 'input', JSON_LIMIT, true);
  const supplied = fields(read(root, selection), ['schemaVersion', 'bundle', 'budgets'],
    ['authorization', 'localSelection', 'engine'], 'provider bundle selection');
  if (supplied.schemaVersion !== SELECTION || Object.values(supplied).includes(null)
      || supplied.engine !== undefined && (typeof supplied.engine !== 'string' || !supplied.engine))
    fail('Use an explicit versioned provider bundle selection.');
  for (const key of ['authorization', 'localSelection']) if (Object.hasOwn(supplied, key))
    fields(supplied[key], ['path', 'sha256'], [], 'provider bundle ' + key);
  if (execute && !supplied.authorization) fail('Provision --execute requires separate current provider bundle authority.');
  const bounds = budgets(supplied.budgets);
  const bundle = add(supplied.bundle, 'input', MANIFEST_LIMIT);
  const manifest = fields(read(root, bundle, MANIFEST_LIMIT), ['schemaVersion', 'backend', 'target', 'version',
    'sourceRevision', 'modelRevision', 'modelId', 'sourceRoot', 'environment', 'notices', 'files'], [], 'provider bundle');
  const { backend, target, version, sourceRevision, modelRevision, modelId, sourceRoot, environment, notices, files } = manifest;
  const speech = isSpeechBackend(backend);
  if (manifest.schemaVersion !== bundleSchemas.providerBundle
      || !(speech ? ['win-x64', 'linux-x64'].includes(target) : Object.values(backends).includes(backend) && target === 'win-x64')
      || sourceRevision !== (speech ? SDK : GNM) || !text(modelRevision) || !identifier(modelId)
      || typeof version !== 'string' || !/^[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?$/.test(version))
    fail('Invalid provider bundle backend, target, version, source or model revision.');
  segments(version);
  segments(sourceRoot);
  validateEnvironment(environment);
  const { installBytes, noticeRefs } = inventory(files, notices);
  const destination = [STORE, backend, target, version].join('/'), toolRoot = destination + '/payload';
  projectFile(root, toolRoot);
  if ([...reserved, CACHE + '/tasks', selection.path, bundle.path].some(folder => conflicts(root, sourceRoot, folder))
      || runtimeRoots.some(folder => conflicts(root, folder, STORE)))
    fail('Provider bundle source and installation must be disjoint from metadata, tasks, shared state, tools and runtime.');
  reserved.push(sourceRoot);
  const policy = collectPolicy(root, selected.task, { selection: supplied.localSelection, engine: supplied.engine },
    backend, add, rights.observe, { beforeDiscoveredRead: guard, checkDiscovered: guard });
  add(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  for (const library of policy.libraries) {
    const folder = runtime.native(library.root);
    if (reserved.some(name => {
      const local = projectFile(root, name);
      return runtime.within(local, folder) || runtime.within(folder, local);
    })) fail('Provider bundle roots cannot overlap a configured read-only asset library.');
  }
  const authority = supplied.authorization
    ? authorize(root, selected.task, supplied.authorization, bundle, destination, noticeRefs, add, rights) : {};
  rights.verify();
  if (execute) {
    const inventoryFiles = files.map(file => ({ path: sourceRoot + '/' + file.path, sha256: file.sha256 }));
    protectProducerInventory(root, inventoryFiles, { readOnly: true, providerBundle: { backend, files: inventoryFiles } });
    rights.verify();
  }
  const expected = { bundle, backend, target, version, sourceRevision, modelRevision, modelId, environment, notices,
    destination, toolRoot, fileCount: files.length, installBytes, downloadBytes: 0 };
  const request = { bundle, ...(authority.authorization && { authorization: authority.authorization }) };
  return { request, scope, policy, bounds, sourceRoot, inputs: execute ? [sourceRoot] : [], toolsRoot: STORE,
    destination, toolRoot, expected, execute, ...authority, revalidateRights: rights.verify };
}

function checkedResult(root, selected, data, operation, admitted, request, hostContextSha256, build, observeReceipt) {
  admitted.revalidateRights();
  const { execute, expected } = admitted;
  fields(data, ['operation', 'stage', 'mode', 'plan', ...(execute ? ['receipt'] : [])], [], 'provider bundle result');
  if ((operation !== 'provision' && (operation !== 'setup' || execute)) || data.operation !== operation
      || data.mode !== MODE || data.stage !== (execute ? 'installation-materialized' : 'bundle-plan')
      || !equal(data.plan, expected)) fail('Native bundle result differs from the admitted plan or requested operation.');
  if (!execute) return data;
  if (data.receipt?.path !== admitted.destination + '/receipt.json')
    fail('Native provider bundle receipt escaped the exact versioned destination.');
  if (![build?.cliSha256, build?.resourceCatalogSha256].every(value => typeof value === 'string' && SHA.test(value)))
    fail('Provider bundle materialization requires the exact verified runtime build.');
  observeReceipt?.(data.receipt);
  protectProducerMetadata(root, data.receipt, undefined, { readOnly: true });
  const ref = evidenceIdentity(root, data.receipt, MANIFEST_LIMIT);
  const receipt = fields(read(root, ref, MANIFEST_LIMIT), ['schemaVersion', 'mode', 'task', 'request',
    'hostContextSha256', 'runtimeBuildSha256', 'authorization', 'terms', 'plan', 'materialized',
    'registered', 'smokeTested', 'qualified', 'authorityExpiresAt'], [], 'provider bundle receipt');
  const termsExpiry = expiryTicks(admitted.termsExpiresAt);
  const grantExpiry = expiryTicks(admitted.authorizationExpiresAt);
  const receiptExpiry = expiryTicks(receipt.authorityExpiresAt);
  const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex');
  if (receipt.schemaVersion !== 'bubo-performance-provider-bundle-receipt/v1' || receipt.mode !== MODE
      || receipt.task !== selected.task || !equal(receipt.request, request) || receipt.hostContextSha256 !== hostContextSha256
      || receipt.runtimeBuildSha256 !== runtimeBuildSha256 || !equal(receipt.authorization, admitted.authorization)
      || !equal(receipt.terms, admitted.terms) || !equal(receipt.plan, expected) || receipt.materialized !== true
      || receipt.registered !== false || receipt.smokeTested !== false || receipt.qualified !== false
      || termsExpiry === null || grantExpiry === null
      || receiptExpiry !== (termsExpiry < grantExpiry ? termsExpiry : grantExpiry))
    fail('Provider bundle receipt does not bind the exact request, authority, runtime, materialization and plan.');
  admitted.revalidateRights();
  return data;
}

module.exports = { SELECTION, locations, admit, checkedResult };
