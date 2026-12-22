'use strict';

const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const { CACHE, JSON_LIMIT, BINARY_LIMIT, collect, collectPolicy, budgets, currentExpiry, fields, equal, fail,
  evidenceIdentity, read, readEvidence, projectFile, observeAuthorizations, protectProducerMetadata,
  protectProducerInventory } = require('./performance-pipeline.cjs');
const { MEDIA_STATE, SPEECH_BACKEND, installedSpeech, overlaps } = require('./performance-inference.cjs');
const { backends, installedGnm } = require('./performance-gnm-inference.cjs');

const MODE = 'verify-existing-local';
const AUTHORIZATION = 'hephaera-performance-registration-authorization/v1';
const RECEIPT = 'bubo-performance-provider-registration/v1';

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + task;
  const output = taskRoot + '/performance-provider-registration';
  return { task, taskRoot, output, staging: output + '-staging', host: output + '-host' };
}

function authorize(root, selected, authorization, execute, expected, add) {
  if (!authorization) {
    if (execute) fail('Provision --execute requires a separate current provider registration authorization.');
    return {};
  }
  protectProducerMetadata(root, authorization);
  const ref = add(authorization, 'rights');
  const grant = fields(read(root, ref), ['schemaVersion', 'task', 'purpose', 'backend', 'installation', 'terms',
    'notices', 'authorized', 'expiresAt', 'evidence'], [], 'performance setup authorization');
  if (grant.schemaVersion !== AUTHORIZATION || grant.task !== selected.task || grant.purpose !== MODE
      || !equal(grant.backend, expected.backend) || !equal(grant.installation, expected.installation)
      || !equal(grant.terms, expected.terms) || !equal(grant.notices, expected.notices)
      || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Provider registration authorization must bind the exact task, backend, installation, terms and notices.');
  if ([ref.path, expected.installation.path, expected.terms.path].some(name => name.toLowerCase() === grant.evidence?.path?.toLowerCase()))
    fail('Provider registration requires distinct authorization evidence.');
  protectProducerMetadata(root, grant.evidence);
  add(grant.evidence, 'rights');
  return { authorization: ref, authorizationExpiresAt: grant.expiresAt };
}

function admit(root, selected, input, capability, execute) {
  const registration = capability.providerRegistration;
  if (registration?.operation !== 'provision' || registration.mode !== MODE || registration.canDownload !== false
      || registration.canInstall !== false || registration.permitsInference !== false)
    fail('Pinned Bubo does not advertise offline performance provider registration.');
  const scope = new Map(), collectReference = collect(root, scope), rights = observeAuthorizations(root);
  function add(value, kind, limit, discovered) {
    if (kind === 'rights') rights.observe(value);
    return collectReference(value, kind, limit, discovered);
  }
  protectProducerMetadata(root, input);
  const selection = add(input, 'input', JSON_LIMIT, true);
  const supplied = fields(read(root, selection), ['schemaVersion', 'backend', 'installation', 'terms', 'budgets'],
    ['notices', 'authorization', 'localSelection', 'engine'], 'performance registration selection');
  if (supplied.schemaVersion !== 'hephaera-performance-registration-selection/v1' || Object.values(supplied).some(value => value === null))
    fail('Use a versioned offline provider registration selection with explicit values.');
  const speech = supplied.backend === SPEECH_BACKEND;
  const operation = speech ? 'speech' : Object.keys(backends).find(name => backends[name] === supplied.backend);
  const provider = capability.backends.find(item => item?.id === supplied.backend && item.operation === operation);
  if (!operation || !provider || !capability.operations.includes(operation) || !speech && provider.sharedMediaState !== MEDIA_STATE)
    fail('Select an advertised offline performance registration backend.');
  if (execute && !supplied.authorization) fail('Provision --execute requires a separate current provider registration authorization.');

  const bounds = budgets(supplied.budgets);
  function addMetadata(ref, ...args) {
    protectProducerMetadata(root, ref);
    return add(ref, ...args);
  }
  const protectPolicy = ref => protectProducerMetadata(root, ref);
  const policy = collectPolicy(root, selected.task, { selection: supplied.localSelection, engine: supplied.engine },
    supplied.backend, addMetadata, undefined, { beforeDiscoveredRead: protectPolicy, checkDiscovered: protectPolicy });
  addMetadata(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  for (const role of ['installation', 'terms'])
    protectProducerMetadata(root, supplied[role], undefined, speech ? { speechRole: role }
      : { gnmRole: { role, task: selected.task, operation } });
  const admitted = speech ? installedSpeech(root, add(supplied.installation), selected, supplied, add, { offline: true })
    : installedGnm(root, selected, supplied, provider, operation, add);
  const { install, terms, tool, toolRoot } = admitted;
  const installation = speech ? supplied.installation : admitted.ref;
  const notices = speech ? supplied.notices : [install.notices];
  if (speech) {
    const required = ['sdk-license.txt', 'model-license.txt'].map(name => toolRoot + '/notices/' + name);
    if (!Array.isArray(notices) || notices.length !== required.length)
      fail('Audio2Face registration requires both the exact SDK and model notices.');
    for (const notice of notices) fields(notice, ['path', 'sha256'], [], 'provider registration notice');
    if (notices.some(notice => [install.worker, install.model]
      .some(file => runtime.samePath(notice.path, file.path) || notice.sha256 === file.sha256)))
      fail('Audio2Face worker and model files cannot serve as provider registration notices.');
    if (!required.every(name => notices.some(notice => notice.path === name && install.files.some(file => equal(file, notice)))))
      fail('Audio2Face notices must identify the exact inventoried SDK and model license files.');
    if (notices[0].sha256 === notices[1].sha256)
      fail('Audio2Face registration requires distinct SDK and model notice contents.');
  } else if (supplied.notices !== undefined) {
    fail('GNM registration uses the notices declared by its installation.');
  }
  const request = { backend: supplied.backend, installation, terms, ...(speech ? { notices } : {}) };
  const expected = { backend: supplied.backend, target: install.target, modelId: install.modelId,
    sourceRevision: speech ? install.sdkRevision : install.sourceRevision, installation, terms, notices,
    termsExpiresAt: admitted.expiresAt, closedBytesVerified: true, smokeTested: false, qualified: false };
  const authority = authorize(root, selected, supplied.authorization, execute, expected, add);
  rights.deadline(terms, admitted.expiresAt);
  if (authority.authorization) rights.deadline(authority.authorization, authority.authorizationExpiresAt);
  for (const { path } of scope.values()) if ([selected.output, selected.host, selected.staging, MEDIA_STATE, toolRoot]
      .some(folder => overlaps(root, folder, path))) fail('Provider registration inputs overlap mutable state or the installation inventory.');
  protectProducerInventory(root, notices, speech ? { speechInstallation: installation }
    : { gnmInstallation: { reference: installation, files: install.files } });
  for (const notice of notices) {
    rights.observe(notice);
    add(notice, 'input', BINARY_LIMIT);
  }
  for (const library of policy.libraries) {
    const directory = runtime.native(library.root);
    if ([selected.output, selected.host, selected.staging, toolRoot, MEDIA_STATE].some(name => {
      const local = projectFile(root, name);
      return runtime.samePath(local, directory) || runtime.within(local, directory) || runtime.within(directory, local);
    })) fail('Provider registration cannot overlap a configured read-only asset library.');
  }
  rights.verify();
  return { request, scope, policy, bounds, tool, toolRoot, inventoryFiles: install.files, expected, execute, ...authority,
    revalidateRights: rights.verify };
}

function checkedResult(root, selected, data, operation, admitted, request, hostContextSha256, build, observeReceipt) {
  fields(data, ['operation', 'stage', 'mode', 'inventory', ...(admitted.execute ? ['receipt'] : [])], [], 'provider registration result');
  const inventory = { ...data.inventory, termsExpiresAt: admitted.expected.termsExpiresAt };
  if (data.operation !== operation || data.mode !== MODE
      || data.stage !== (admitted.execute ? 'installation-registered' : 'registration-plan')
      || !equal(inventory, admitted.expected) || Date.parse(data.inventory?.termsExpiresAt) !== Date.parse(admitted.expected.termsExpiresAt))
    fail('Native registration result differs from the exact admitted inventory or verification scope.');
  if (!admitted.execute) return data;
  const receiptPath = selected.output + '/provider-registrations/' + admitted.request.backend + '/' + request.sha256 + '/receipt.json';
  if (data.receipt?.path !== receiptPath) fail('Native registration receipt escaped its exact request scope.');
  observeReceipt?.(data.receipt);
  const receipt = evidenceIdentity(root, data.receipt);
  const value = fields(readEvidence(root, receipt), ['schemaVersion', 'mode', 'task', 'request', 'hostContextSha256',
    'runtimeBuildSha256', 'inventory', 'recordedAt'], [], 'provider registration receipt');
  const recordedAt = Date.parse(value.recordedAt);
  const runtimeBuildSha256 = crypto.createHash('sha256').update(JSON.stringify(build)).digest('hex');
  if (value.schemaVersion !== RECEIPT || value.mode !== MODE || value.task !== selected.task || !equal(value.request, request)
      || value.hostContextSha256 !== hostContextSha256 || value.runtimeBuildSha256 !== runtimeBuildSha256
      || !equal(value.inventory, data.inventory) || !Number.isFinite(recordedAt)
      || recordedAt >= Math.min(Date.parse(admitted.expected.termsExpiresAt), Date.parse(admitted.authorizationExpiresAt)))
    fail('Native registration receipt does not bind the exact request, authority, runtime and inventory.');
  return data;
}

module.exports = { locations, admit, checkedResult };
