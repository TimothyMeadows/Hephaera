'use strict';

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const { JSON_LIMIT, SHA, equal, fail, fields, evidenceIdentity, observeFiles, projectFile, read, reconcileInterruptedWrite,
  write } = require('./performance-pipeline.cjs');
const { assertNoProtectedVoiceIdentity } = require('./performance-voice-handoff.cjs');

const SCHEMA = 'hephaera-performance-operation-owner/v2';
const LEGACY_SCHEMA = 'hephaera-performance-operation-owner/v1';
const EVENT = 'hephaera-performance-operation-event/v1';
const MAX_ATTEMPTS = 8192;
const TOKEN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INDEX = /^claim-([0-9]{6})\.json$/;
const recoverableEvents = ['closed', 'finished', 'stage-result-admission', 'stage-result-publication'];
const initRecordPublications = new Set(['init-state-publication', 'init-reservation-publication']);
const invalid = () => fail('Performance operation ownership is unverified. Preserve its original files.');

function recordPath(folder, number) {
  return folder + '/claim-' + String(number).padStart(6, '0') + '.json';
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647;
}

function validExitStatus(status) {
  if (!Number.isInteger(status)) return false;
  // Windows exit codes are DWORDs and may also be reported as signed 32-bit values.
  return process.platform === 'win32' ? status >= -0x80000000 && status <= 0xffffffff : status >= 0 && status <= 255;
}

function processState(pid) {
  try { process.kill(pid, 0); return 'live'; }
  catch (error) { return error.code === 'ESRCH' ? 'exited' : 'unverified'; }
}

function equalEntry(left, right) {
  return left.isFile() && right.isFile() && left.nlink === 2n && right.nlink === 2n
    && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function attemptOrigins(root, attempts) {
  const known = new Map();
  const key = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  function observe(directory) {
    const file = projectFile(root, directory + '/owner.json');
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return entry?.isFile() && entry.nlink === 2n ? key(entry) : undefined;
  }
  let next = 0;
  return claim => {
    const identity = key(claim);
    let discoveryError;
    try {
      while (!known.has(identity) && next < attempts.length) {
        const directory = attempts[next], observed = observe(directory);
        next++;
        if (observed !== undefined && !known.has(observed)) known.set(observed, directory);
      }
      const hint = known.get(identity);
      if (hint) {
        known.delete(identity);
        if (observe(hint) === identity) {
          known.set(identity, hint);
          return hint;
        }
      }
    } catch (error) {
      discoveryError = error;
    }
    // When the hint is stale, use the same ordered search as a fresh admission.
    try {
      for (const directory of attempts) {
        if (observe(directory) === identity) return directory;
      }
    } catch (error) { throw discoveryError ?? error; }
    if (discoveryError) throw discoveryError;
    return undefined;
  };
}

function ownerAt(root, folder, sequence, origins) {
  const index = recordPath(folder, sequence);
  const indexFile = projectFile(root, index);
  const before = fs.lstatSync(indexFile, { bigint: true });
  if (!before.isFile() || before.nlink !== 2n || before.size < 1n || before.size > 16384n) invalid();
  // A claim uses two permanent links. Identify both task-owned names before
  // opening it so an alias to a private source cannot become an owner record.
  // History scans share only the origin lookup. Each reader checks both links
  // and private-source custody again before opening the claim.
  const directory = typeof origins === 'string' ? origins : origins(before);
  if (!directory) invalid();
  const origin = projectFile(root, directory + '/owner.json');
  const observed = fs.lstatSync(origin, { bigint: true, throwIfNoEntry: false });
  if (!observed || !equalEntry(before, observed)) invalid();
  assertNoProtectedVoiceIdentity(root, index);
  assertNoProtectedVoiceIdentity(root, directory + '/owner.json');
  if (!equalEntry(before, fs.lstatSync(indexFile, { bigint: true }))
      || !equalEntry(before, fs.lstatSync(origin, { bigint: true }))) invalid();
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(indexFile, flags);
  const bytes = Buffer.alloc(Number(before.size));
  try {
    if (!equalEntry(before, fs.fstatSync(fd, { bigint: true }))
        || !equalEntry(before, fs.lstatSync(origin, { bigint: true }))) invalid();
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) invalid();
      offset += count;
    }
    if (!equalEntry(before, fs.fstatSync(fd, { bigint: true }))
        || !equalEntry(before, fs.lstatSync(indexFile, { bigint: true }))
        || !equalEntry(before, fs.lstatSync(origin, { bigint: true }))) invalid();
  } finally { fs.closeSync(fd); }
  const ref = { path: index, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { invalid(); }
  fields(value, ['schemaVersion', 'sequence', 'id', 'host', 'pid', 'createdAt', 'operation', 'manifest', 'previous'],
    ['initializationSha256'], 'performance owner');
  if ((value.schemaVersion !== SCHEMA && value.schemaVersion !== LEGACY_SCHEMA)
      || value.sequence !== sequence || directory !== folder + '/attempt-' + value.id
      || typeof value.host !== 'string' || !value.host.length || !validPid(value.pid)
      || !Number.isFinite(Date.parse(value.createdAt)) || !/^[a-z-]+$/.test(value.operation || '')
      || typeof value.manifest !== 'string'
      || value.initializationSha256 !== undefined && (value.operation !== 'init' || !SHA.test(value.initializationSha256))) invalid();
  return { ref, value, directory };
}

function latest(root, selected) {
  if (fs.existsSync(projectFile(root, selected.host + '/running')))
    fail('The legacy performance running directory has no verifiable process owner. Preserve it until the prior operation is accounted for.');
  const folder = selected.host + '/native-operations', absolute = projectFile(root, folder);
  if (!fs.existsSync(absolute)) return { folder, prior: null };
  const numbers = [], attempts = [];
  let count = 0;
  const contents = fs.opendirSync(absolute);
  try {
    for (let entry; (entry = contents.readSync()) !== null;) {
      if (++count > MAX_ATTEMPTS * 3) invalid();
      const match = INDEX.exec(entry.name);
      if (match && entry.isFile()) numbers.push(Number(match[1]));
      else if (!entry.isDirectory() || !entry.name.startsWith('attempt-') || !TOKEN.test(entry.name.slice(8))) invalid();
      else attempts.push(folder + '/' + entry.name);
    }
  } finally { contents.closeSync(); }
  numbers.sort((a, b) => a - b);
  if (numbers.some((number, offset) => number !== offset + 1)) invalid();
  if (!numbers.length) return { folder, prior: null };
  const origins = attemptOrigins(root, attempts);
  const sequence = numbers.at(-1);
  const prior = ownerAt(root, folder, sequence, origins);
  const previous = prior.value.previous;
  if (prior.value.manifest !== selected.manifest || (sequence === 1 ? previous !== null
    : previous?.sha256 !== ownerAt(root, folder, sequence - 1, origins).ref.sha256
      || !['completed', 'failed', 'interrupted-before-launch', 'observed-close', 'native-process-exited'].includes(previous.observation))) invalid();
  return { folder, prior, origins };
}

function event(root, owner, name, reference) {
  const location = owner.directory + '/' + name + '.json';
  if (!fs.existsSync(projectFile(root, location))) return null;
  if (reference && reference.path !== location) invalid();
  const lengthLimit = name === 'closed' || name === 'stage-result-publication' || initRecordPublications.has(name) ? JSON_LIMIT : 16384;
  const value = name === 'closed' ? ownedClose(root, owner, reference).value
    : read(root, reference ?? location, lengthLimit);
  return validateEvent(owner, name, value);
}

function validateEvent(owner, name, value) {
  if (value.schemaVersion !== EVENT || value.ownerSha256 !== owner.ref.sha256 || value.event !== name) invalid();
  return value;
}

function ownedClose(root, owner, expected, requireWitness = false) {
  const name = owner.directory + '/closed.json';
  const witnessName = owner.directory + '/closed-publication.json';
  if (!fs.lstatSync(projectFile(root, witnessName), { throwIfNoEntry: false })) {
    if (owner.value.schemaVersion === SCHEMA || requireWitness)
      fail('The exact native close publication witness is missing: ' + witnessName);
    const reference = expected ?? evidenceIdentity(root, name, JSON_LIMIT, true);
    return { value: read(root, reference, JSON_LIMIT), reference };
  }
  const witness = evidenceIdentity(root, witnessName, JSON_LIMIT, true);
  const { publication, value } = fields(read(root, witness), ['publication', 'value'], [], 'native close publication');
  const retained = readPublishedStage(root, name, publication, validateEvent(owner, 'closed', value));
  if (expected && !equal(retained.reference, expected)) invalid();
  return { ...retained, witness };
}

function settleOwnerEvent(root, selected, owner, name, current) {
  const location = owner.directory + '/' + name + '.json';
  const stat = fs.lstatSync(projectFile(root, location), { bigint: true, throwIfNoEntry: false });
  if (stat?.nlink !== 2n) return;
  if (owner.value.host !== os.hostname() || processState(owner.value.pid) !== 'exited') invalid();
  const witness = evidenceIdentity(root, owner.directory + '/' + name + '-publication.json', JSON_LIMIT, true);
  const { publication, value } = fields(read(root, witness), ['publication', 'value'], [], 'performance retirement publication');
  if (value?.schemaVersion !== EVENT || value.ownerSha256 !== owner.ref.sha256 || value.event !== name) invalid();
  if (name === 'finished' && !['completed', 'failed'].includes(value.outcome)) invalid();
  let stageRetirement;
  const verify = () => {
    if (!equal(current().prior?.ref, owner.ref) || processState(owner.value.pid) !== 'exited') invalid();
    evidenceIdentity(root, witness, JSON_LIMIT);
    if (name === 'stage-result-publication') {
      const retained = retiredStageJournal(root, selected, owner, value);
      if (stageRetirement && !equal(retained, stageRetirement)) invalid();
      stageRetirement = retained;
    }
  };
  // Reconciliation reads the linked event before arming its commit checks.
  if (name === 'stage-result-publication' || name === 'finished') verify();
  reconcileInterruptedWrite(root, location, { publication, reconcilesSingleLink: true, arm: verify }, value, verify);
}

function outcome(root, owner) {
  const finished = event(root, owner, 'finished');
  if (finished) {
    if (!['completed', 'failed'].includes(finished.outcome)) invalid();
    return { state: finished.outcome, observation: finished.outcome };
  }
  if (owner.value.host !== os.hostname()) return { state: 'unverified-host' };
  const host = processState(owner.value.pid);
  if (host !== 'exited') return { state: host === 'live' ? 'active-host' : 'unverified-host' };
  const launch = event(root, owner, 'launch');
  const child = event(root, owner, 'child');
  const closed = event(root, owner, 'closed');
  if (!launch && !child && !closed) return { state: 'recoverable', observation: 'interrupted-before-launch' };
  if (!launch || typeof launch.context?.path !== 'string' || !SHA.test(launch.context.sha256 || '')
      || child && (!validPid(child.pid) || !equal(child.context, launch.context))
      || closed && (!equal(closed.context, launch.context) || child && closed.pid !== child.pid)) invalid();
  if (closed?.state === 'started' && closed.spawned === true && validPid(closed.pid)
      || closed?.state === 'spawn-failed' && closed.spawned === false && closed.pid === null && !child)
    return { state: 'recoverable', observation: 'observed-close' };
  if (!child) return { state: 'unverified-native-launch' };
  const native = processState(child.pid);
  // An exited Bubo PID establishes no further canonical host/native receipt
  // commits. A former Blender descendant may still finish its unique staging
  // attempt. The successor neither removes nor certifies that private attempt.
  if (native === 'exited') return { state: 'recoverable', observation: 'native-process-exited', nativePid: child.pid };
  return { state: native === 'live' ? 'active-native' : 'unverified-native', nativePid: child.pid };
}

function* operationHistory(root, history) {
  for (let owner = history.prior; owner;) {
    yield owner;
    if (owner.value.sequence === 1) return;
    const earlier = ownerAt(root, history.folder, owner.value.sequence - 1, history.origins);
    if (owner.value.previous?.sha256 !== earlier.ref.sha256) invalid();
    owner = earlier;
  }
}

function* retirementHistory(root, history, operation, successor) {
  let predecessor = successor?.value.previous;
  for (const owner of operationHistory(root, history)) {
    // Any older PID may belong to another process. The immutable successor
    // claim already verified retirement of its exact predecessor.
    const binding = predecessor;
    predecessor = owner.value.previous;
    if (binding && binding.sha256 !== owner.ref.sha256) invalid();
    if (owner.value.operation !== operation) continue;
    let retired;
    if (binding) {
      const { observation } = binding, finished = event(root, owner, 'finished');
      const settled = observation === 'completed' || observation === 'failed';
      if (settled ? finished?.outcome !== observation
        : finished || !['observed-close', 'interrupted-before-launch', 'native-process-exited'].includes(observation)) invalid();
      retired = { state: settled ? observation : 'recoverable', observation };
    } else retired = outcome(root, owner);
    yield { owner, retired };
  }
}

function stageClose(root, owner, retired) {
  const launch = event(root, owner, 'launch'), closed = event(root, owner, 'closed');
  if (retired.observation === 'observed-close') {
    const exited = validExitStatus(closed?.status) && closed.signal === null;
    const signaled = closed?.status === null && typeof closed.signal === 'string' && Object.hasOwn(os.constants.signals, closed.signal);
    const started = closed?.state === 'started' && closed.spawned === true && validPid(closed.pid) && (exited || signaled);
    // Node may preserve a libuv launch error rather than a process exit code.
    const spawnFailed = closed?.state === 'spawn-failed' && closed.spawned === false && closed.pid === null
      && closed.signal === null && (closed.status === null
        || Number.isInteger(closed.status) && closed.status < 0 && closed.status >= -0x80000000);
    if (!launch || !(started || spawnFailed) || !equal(closed.context, launch.context))
      fail('The retired performance stage has no exact launch and close evidence.');
  }
  const successful = closed?.state === 'started' && closed.spawned === true
    && closed.status === 0 && closed.signal === null;
  return { launch, closed, successful };
}

function* initializationHistory(root, selected, history) {
  for (const owner of operationHistory(root, history)) {
    if (owner.value.operation !== 'init' || owner.value.manifest !== selected.manifest) return;
    yield owner;
  }
}

const stageNames = new Map([['compose', 'composition'], ['prepare-rig', 'rig'], ['bake', 'bake']]);
const stageName = operation => stageNames.get(operation);

function unfinishedInitRecovery(root, selected, history) {
  for (const owner of initializationHistory(root, selected, history)) {
    const observed = outcome(root, owner);
    if (observed.state === 'completed' || !observed.observation) return null;
    const failed = observed.state === 'failed';
    const recovery = (failed || observed.observation === 'interrupted-before-launch')
      && event(root, owner, 'init-result-recovery');
    const name = recovery ? 'init-result-recovery' : 'init-result-publication';
    const witness = recovery || ((failed || ['observed-close', 'native-process-exited'].includes(observed.observation))
      && event(root, owner, name));
    if (!witness) continue;
    const originSha256 = recovery ? witness.originSha256 : owner.ref.sha256;
    const resultSha256 = recovery ? witness.resultSha256 : witness.publication?.sha256;
    if (![originSha256, resultSha256].every(value => typeof value === 'string' && SHA.test(value))) invalid();
    return { owner, name, witness, originSha256, resultSha256 };
  }
  return null;
}

function retiredNativePublication(root, owner, observed, dispatch, allowCompleted = false) {
  if (!dispatch || !['failed', 'recoverable'].includes(observed.state) && !(allowCompleted && observed.state === 'completed')) return null;
  const name = owner.directory + '/closed.json';
  if (!fs.existsSync(projectFile(root, name))) return null;
  const { reference, value } = ownedClose(root, owner);
  const closed = validateEvent(owner, 'closed', value), child = event(root, owner, 'child');
  return closed?.state === 'started' && closed.spawned === true && validPid(closed.pid)
    && closed.status === 0 && closed.signal === null && equal(closed.context, dispatch.context)
    && (!child || child.pid === closed.pid && equal(child.context, dispatch.context)) ? reference : null;
}

function retiredStageJournal(root, selected, owner, journal) {
  const closeName = owner.directory + '/closed.json';
  const witnessName = owner.directory + '/closed-publication.json';
  const evidence = observeFiles(root, 'The linked stage journal native close changed:');
  for (const name of [closeName, witnessName, owner.directory + '/launch.json']) evidence.observe(name);
  const { witness, reference: committed, value } = ownedClose(root, owner, undefined, true);
  const observed = outcome(root, owner);
  const { launch, closed, successful } = stageClose(root, owner, observed);
  const reference = retiredNativePublication(root, owner, observed, launch);
  const envelope = journal.envelope;
  const requestId = envelope?.requestId;
  const dispatch = typeof requestId === 'string' && requestId.startsWith('perf-') && TOKEN.test(requestId.slice(5))
    ? selected.host + '/dispatch/' + requestId : null;
  const contextBase = dispatch + '/bubo-host/', contextSuffix = '/host-context.json';
  const contextPath = launch?.context?.path;
  if (!witness || !successful || !equal(reference, committed) || !equal(closed, value)
      || !stageName(owner.value.operation) || envelope?.operation !== owner.value.operation
      || envelope.schemaVersion !== 'bubo-execution-result/v1' || envelope.apiVersion !== 2
      || envelope.workflow !== 'model-to-performance' || envelope.status !== 'succeeded'
      || !SHA.test(journal.build || '') || journal.build !== launch?.stageBuild
      || !dispatch || launch?.request?.path !== dispatch + '/request.json' || typeof contextPath !== 'string'
      || !contextPath.startsWith(contextBase) || !contextPath.endsWith(contextSuffix)
      || !TOKEN.test(contextPath.slice(contextBase.length, -contextSuffix.length))
      || !SHA.test(launch?.request?.sha256 || '') || envelope.requestSha256 !== launch.request.sha256
      || !SHA.test(launch?.context?.sha256 || '') || envelope.hostContextSha256 !== launch.context.sha256
      || owner.value.operation === 'bake' && !equal(value.bakeEnvelope, envelope))
    fail('The linked performance stage journal has no exact retired native close.');
  evidence.verify();
  return { witness, reference, launch };
}

function settleInitializationFinish(root, selected) {
  const history = latest(root, selected);
  if (history.prior?.value.operation === 'init')
    settleOwnerEvent(root, selected, history.prior, 'finished', () => latest(root, selected));
  return history;
}

function canReconcileInitResult(root, selected) {
  return Boolean(unfinishedInitRecovery(root, selected, settleInitializationFinish(root, selected)));
}

function unsettledInitialization(root, selected, file, history) {
  const name = selected.host + '/init-result.json';
  const entry = file ?? fs.lstatSync(projectFile(root, name), { throwIfNoEntry: false });
  if (!entry?.isFile()) return false;
  if (entry.nlink !== 1) return true;
  const current = history ?? latest(root, selected);
  return current.prior?.value.operation === 'init'
    && outcome(root, current.prior).state !== 'completed';
}

const incompleteInitialization = () =>
  fail('Performance initialization is incomplete. Retry init with the exact retained inputs to settle its single-link receipt.');

function historicalInitialization(root, selected, name, optional) {
  const reservation = projectFile(root, selected.host + '/init-reservation.json');
  if (fs.lstatSync(reservation, { throwIfNoEntry: false })) incompleteInitialization();
  if (optional && !fs.lstatSync(projectFile(root, name), { throwIfNoEntry: false })) return { name };
  const reference = evidenceIdentity(root, name, JSON_LIMIT, true);
  const value = read(root, reference);
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  if (['reservation', 'recoveredFrom', 'recoveredContext'].some(key => Object.hasOwn(value, key))
      || fs.lstatSync(reservation, { throwIfNoEntry: false })) incompleteInitialization();
  return { name, reference, value };
}

function settledInitialization(root, selected, history = latest(root, selected)) {
  const name = selected.host + '/init-result.json';
  if (unsettledInitialization(root, selected, undefined, history)) incompleteInitialization();
  let recovery;
  for (const { owner, retired } of retirementHistory(root, history, 'init')) {
    if (owner.value.manifest !== selected.manifest) invalid();
    if (recovery) {
      if (owner.ref.sha256 !== recovery.witness.originSha256) continue;
      const published = event(root, owner, 'init-result-publication');
      const launch = event(root, owner, 'launch');
      if (!published || published.publication?.sha256 !== recovery.witness.resultSha256
          || owner.value.initializationSha256 !== recovery.initialization
          || !retiredNativePublication(root, owner, retired, launch, true)) incompleteInitialization();
      return readPublishedStage(root, name, published.publication, published.result);
    }
    if (retired.state !== 'completed') continue;
    const published = event(root, owner, 'init-result-publication');
    if (published) return readPublishedStage(root, name, published.publication, published.result);
    const witness = event(root, owner, 'init-result-recovery');
    if (witness) {
      recovery = { witness, initialization: owner.value.initializationSha256 };
      continue;
    }
    if (owner.value.initializationSha256) incompleteInitialization();
    return historicalInitialization(root, selected, name, true);
  }
  if (recovery) incompleteInitialization();
  return historicalInitialization(root, selected, name, true);
}

function requireSettledInitialization(root, selected, history) {
  return settledInitialization(root, selected, history).name;
}

function readSettledInitialization(root, selected, { reconcileFinished = false } = {}) {
  const history = reconcileFinished ? settleInitializationFinish(root, selected) : undefined;
  const settlement = settledInitialization(root, selected, history);
  if (settlement.reference) return settlement;
  return historicalInitialization(root, selected, settlement.name);
}

function readPublishedStage(root, name, publication, result) {
  const { pending, physical, sha256 } = fields(publication, ['pending', 'physical', 'sha256'], [], 'performance stage publication');
  const file = projectFile(root, name);
  const inspect = () => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const initial = inspect();
  const matches = entry => entry?.isFile() && entry.nlink === 1n && entry.ino
    && equal(stagePhysical(entry), physical)
    && initial.size === entry.size && initial.mtimeNs === entry.mtimeNs && initial.ctimeNs === entry.ctimeNs;
  const changed = () => fail('The settled performance stage result does not match its retained publication: ' + name);
  const suffix = typeof pending === 'string' && pending.startsWith(name + '.') && pending.slice(name.length + 1);
  if (!matches(initial) || !SHA.test(sha256 || '') || typeof suffix !== 'string' || !suffix.endsWith('.pending')
      || !TOKEN.test(suffix.slice(0, -'.pending'.length))) changed();
  const bytes = Buffer.from(JSON.stringify(result, null, 2) + '\n');
  if (bytes.length > JSON_LIMIT || BigInt(bytes.length) !== initial.size
      || crypto.createHash('sha256').update(bytes).digest('hex') !== sha256) changed();
  const ref = { path: name, sha256 };
  assertNoProtectedVoiceIdentity(root, ref);
  if (!matches(inspect())) changed();
  runtime.regularFile(file, (fd, size) => {
    const unchanged = () => matches(fs.fstatSync(fd, { bigint: true })) && matches(inspect());
    assertNoProtectedVoiceIdentity(root, ref);
    if (size !== bytes.length || !unchanged()) changed();
    const current = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      if (!unchanged()) changed();
      const count = fs.readSync(fd, current, offset, size - offset, null);
      if (!count) changed();
      offset += count;
    }
    if (!unchanged() || !current.equals(bytes)) changed();
  }, { maximumBytes: JSON_LIMIT, singleLink: true, expectedFile: initial });
  return { name, reference: ref, value: result, exists: true };
}

function stagePhysical(entry) {
  return { device: String(entry.dev), inode: String(entry.ino), birthtimeNs: String(entry.birthtimeNs) };
}

function readAdmittedStage(root, name, admission, expectedFile) {
  const { reference, physical } = admission;
  const file = projectFile(root, name);
  const inspect = () => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const stat = expectedFile ?? inspect();
  const changed = () => fail('The legacy performance stage result does not match its retained admission: ' + name);
  if (reference?.path !== name || !SHA.test(reference.sha256 || '') || !stat?.isFile() || !stat.ino
      || stat.nlink !== 1n || !equal(stagePhysical(stat), physical)) changed();
  assertNoProtectedVoiceIdentity(root, reference);
  const matches = current => current?.isFile() && equal(stagePhysical(current), physical)
    && ['mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'].every(key => current[key] === stat[key]);
  if (!matches(inspect())) changed();
  const bytes = runtime.regularFile(file, (fd, size) => {
    const unchanged = () => matches(fs.fstatSync(fd, { bigint: true })) && matches(inspect());
    assertNoProtectedVoiceIdentity(root, reference);
    if (!unchanged()) changed();
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const count = fs.readSync(fd, bytes, offset, size - offset, null);
      if (!count) changed();
      offset += count;
    }
    if (!unchanged()) changed();
    return bytes;
  }, { singleLink: true, maximumBytes: JSON_LIMIT, expectedFile: stat });
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== reference.sha256) changed();
  const value = JSON.parse(bytes.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) changed();
  return { name, reference, value, exists: true };
}

function requireSettledStage(root, selected, stage) {
  const name = selected.host + '/' + stage + '-result.json';
  const entry = fs.lstatSync(projectFile(root, name), { throwIfNoEntry: false });
  const operation = [...stageNames].find(([, result]) => result === stage)?.[0];
  if (!operation) invalid();
  const incomplete = () => fail('Performance ' + stage + ' receipt is incomplete. Retry ' + operation + ' to settle its exact result.');
  if (entry && (!entry.isFile() || entry.nlink !== 1)) incomplete();
  let recovery, admission, sawCompletion = false, unproven = false;
  for (const { owner, retired } of retirementHistory(root, latest(root, selected), operation)) {
    if (owner.value.manifest !== selected.manifest) invalid();
    const completed = retired.state === 'completed';
    if (completed) {
      sawCompletion = true;
      recovery ??= event(root, owner, 'stage-result-recovery');
    }
    const published = event(root, owner, 'stage-result-publication');
    if (!published) {
      if (completed && fs.existsSync(projectFile(root, owner.directory + '/stage-result-publication-publication.json'))) incomplete();
      admission ??= event(root, owner, 'stage-result-admission');
      if (!completed && retired.observation) unproven = true;
      continue;
    }
    const { launch } = completed ? {} : stageClose(root, owner, retired);
    if (recovery && (!equal(recovery.origin, owner.ref) || recovery.resultSha256 !== published.publication?.sha256)) incomplete();
    if (recovery && !completed && !retiredNativePublication(root, owner, retired, launch)) incomplete();
    if (completed || recovery) return readPublishedStage(root, name, published.publication, published.result);
    if (entry) incomplete();
  }
  if (recovery) incomplete();
  if (admission) return readAdmittedStage(root, name, admission);
  if (entry && unproven && !sawCompletion) incomplete();
  return { name, reference: name, exists: Boolean(entry) };
}

function readSettledStage(root, selected, stage) {
  const retained = requireSettledStage(root, selected, stage);
  return retained.value ?? read(root, retained.reference);
}

function describe(root, selected) {
  try {
    const { prior } = latest(root, selected);
    if (prior) return { operation: prior.value.operation, pid: prior.value.pid, attempt: prior.directory, ...outcome(root, prior) };
  } catch (error) {
    return { state: 'unverified', reason: error.message };
  }
  return null;
}

function acquire(root, selected, operation, initializationSha256, recoverInitResult) {
  const history = latest(root, selected);
  const { folder, prior, attempts } = history;
  if (prior) for (const name of recoverableEvents)
    settleOwnerEvent(root, selected, prior, name, () => latest(root, selected));
  const observed = prior && outcome(root, prior);
  if (observed && !observed.observation) fail('Performance operation ownership is ' + observed.state + '; inspect status before retrying.');
  if (operation === 'init' && prior?.value.initializationSha256 && prior.value.initializationSha256 !== initializationSha256)
    fail('Retry initialization with the exact retained brief, actor, parent and protected initialization inputs, scope and native build.');
  if (operation !== 'init') requireSettledInitialization(root, selected, history);
  let interruptedRecovery;
  if (recoverInitResult) {
    const file = fs.lstatSync(projectFile(root, selected.host + '/init-result.json'), { throwIfNoEntry: false });
    if (file?.isFile() && file.nlink === 1) interruptedRecovery = unfinishedInitRecovery(root, selected, history);
    if (!file?.isFile() || file.nlink !== 2 && !interruptedRecovery)
      fail('Native performance version already exists or the interrupted receipt changed.');
  }
  const sequence = (prior?.value.sequence ?? 0) + 1;
  if (sequence > MAX_ATTEMPTS) fail('Performance operation history exceeds its retained attempt bound.');
  const id = crypto.randomUUID(), directory = folder + '/attempt-' + id;
  fs.mkdirSync(projectFile(root, folder), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectFile(root, directory), { mode: 0o700 });
  const record = { schemaVersion: SCHEMA, sequence, id, host: os.hostname(), pid: process.pid,
    createdAt: new Date().toISOString(), operation, manifest: selected.manifest,
    previous: prior ? { sha256: prior.ref.sha256, observation: observed.observation } : null, initializationSha256 };
  const source = directory + '/owner.json', absolute = projectFile(root, source);
  const fd = fs.openSync(absolute, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  if (prior && (!equal(ownerAt(root, folder, sequence - 1, prior.directory).ref, prior.ref)
      || !equal(outcome(root, prior), observed))) invalid();
  // The two permanent links publish exactly one owner for each ordinal.
  // Contenders can leave an uncommitted attempt but cannot replace a claim.
  try { fs.linkSync(absolute, projectFile(root, recordPath(folder, sequence))); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    fail('Another performance operation acquired this version. Inspect status before retrying.');
  }
  const owner = ownerAt(root, folder, sequence, directory);
  if (!equal(owner.value, record)) invalid();
  let launch, safeToFinish = true;
  const recordEvent = (name, detail) => {
    if (!equal(ownerAt(root, folder, sequence, directory).ref, owner.ref)) invalid();
    const value = { schemaVersion: EVENT, event: name, ownerSha256: owner.ref.sha256, ...detail };
    const beforeCommit = recoverableEvents.includes(name) ? publication => {
      const witness = write(root, directory + '/' + name + '-publication.json', { publication, value });
      return () => {
        if (!equal(ownerAt(root, folder, sequence, directory).ref, owner.ref)) invalid();
        evidenceIdentity(root, witness, JSON_LIMIT);
      };
    } : undefined;
    return write(root, directory + '/' + name + '.json', value, beforeCommit);
  };
  const priorInits = () => initializationHistory(root, selected, history);
  const verifyInitOwner = name => {
    if (!initRecordPublications.has(name) || !initializationSha256 || operation !== 'init' || launch || !safeToFinish
        || !equal(latest(root, selected).prior?.ref, owner.ref)) invalid();
  };
  return {
    predecessor: prior && { operation: prior.value.operation, observation: observed.observation },
    retainStageAdmission(reference, revalidate) {
      const stage = stageName(operation);
      if (!stage || launch) invalid();
      const destination = selected.host + '/' + stage + '-result.json';
      const stat = fs.lstatSync(projectFile(root, destination), { bigint: true });
      revalidate();
      const admission = { reference, physical: stagePhysical(stat) };
      readAdmittedStage(root, destination, admission, stat);
      revalidate();
      recordEvent('stage-result-admission', admission);
    },
    retainStagePublication(publication, result, envelope, build, bakeEvidence) {
      if (!stageName(operation) || !launch || !safeToFinish) invalid();
      if (bakeEvidence && operation !== 'bake') invalid();
      recordEvent('stage-result-publication', { publication, result, envelope, build, bakeEvidence });
    },
    previousStagePublication() {
      const stage = stageName(operation);
      if (!stage || launch) invalid();
      const destination = selected.host + '/' + stage + '-result.json';
      const file = fs.lstatSync(projectFile(root, destination), { bigint: true, throwIfNoEntry: false });
      if (!file) return;
      if (!file.isFile() || ![1n, 2n].includes(file.nlink)) fail('The performance stage receipt link ownership is unverified.');
      function inspect() {
        if (!equal(latest(root, selected).prior?.ref, owner.ref)) invalid();
        let admission, unproven = false;
        for (const { owner: previous, retired } of retirementHistory(root, history, operation, owner)) {
          if (previous.value.manifest !== selected.manifest) invalid();
          if (retired.state === 'completed') return null;
          const published = event(root, previous, 'stage-result-publication');
          if (!published) {
            admission ??= event(root, previous, 'stage-result-admission');
            unproven = true;
            continue;
          }
          const { launch: dispatch } = stageClose(root, previous, retired);
          const closed = retiredNativePublication(root, previous, retired, dispatch);
          if (!closed || !published.publication || !published.result || !published.envelope || !SHA.test(published.build || ''))
            fail('The linked performance stage result has no exact retired publication witness.');
          return { owner: previous.ref, retired, launch: dispatch, closed, published };
        }
        if (admission && file.nlink === 1n) {
          readAdmittedStage(root, destination, admission);
          return null;
        }
        if (unproven) fail('The interrupted performance stage has no exact retired publication witness.');
        return null;
      }
      const retained = inspect();
      if (!retained) {
        if (file.nlink !== 1n) fail('The linked performance stage result has no exact retired publication witness.');
        return;
      }
      const { publication, result, envelope, build, bakeEvidence } = retained.published;
      if (!file.ino || !equal(publication.physical, stagePhysical(file)))
        fail('The linked performance result does not match its retained publication: ' + destination);
      let recovery;
      return {
        publication, result, envelope, build, bakeEvidence, launch: retained.launch,
        reconcilesSingleLink: file.nlink === 1n,
        arm() {
          recovery = recordEvent('stage-result-recovery', { origin: retained.owner, resultSha256: publication.sha256 });
        },
        verify() {
          if (!recovery) invalid();
          evidenceIdentity(root, recovery, 16384);
          if (!equal(inspect(), retained)) fail('The retired performance stage publication witness changed.');
        }
      };
    },
    previousBakeCompletion({ recoverStage = false } = {}) {
      if (operation !== 'bake' || launch) invalid();
      const nativeReceipt = selected.output + '/bake-receipt.json';
      const unproven = () => fail('The native bake receipt has no exact retired successful result. Preserve the existing bake files.');
      function inspect() {
        if (!equal(latest(root, selected).prior?.ref, owner.ref)) invalid();
        let replayReceipt, completedWithoutWitness = false;
        for (const { owner: previous, retired } of retirementHistory(root, history, operation, owner)) {
          if (previous.value.manifest !== selected.manifest) invalid();
          const { launch: dispatch, closed, successful } = stageClose(root, previous, retired);
          const envelope = closed?.bakeEnvelope;
          if (!envelope) {
            if (retired.state === 'completed' || successful || event(root, previous, 'stage-result-publication'))
              completedWithoutWitness = true;
            continue;
          }
          const receipt = envelope.data?.bakeReceipt, requestId = envelope.requestId;
          const dispatchRoot = selected.host + '/dispatch/' + requestId;
          const reference = retiredNativePublication(root, previous, retired, dispatch, true);
          const context = dispatch?.context?.path;
          const contextDirectory = dispatchRoot + '/bubo-host/';
          const contextSuffix = '/host-context.json';
          if (!reference || !equal(event(root, previous, 'closed', reference), closed)
              || envelope.schemaVersion !== 'bubo-execution-result/v1' || envelope.apiVersion !== 2
              || envelope.workflow !== 'model-to-performance' || envelope.operation !== 'bake' || envelope.status !== 'succeeded'
              || typeof requestId !== 'string' || !requestId.startsWith('perf-') || !TOKEN.test(requestId.slice(5))
              || !SHA.test(dispatch.stageBuild || '') || dispatch.request?.path !== dispatchRoot + '/request.json'
              || typeof context !== 'string' || !context.startsWith(contextDirectory) || !context.endsWith(contextSuffix)
              || !TOKEN.test(context.slice(contextDirectory.length, -contextSuffix.length))
              || envelope.requestSha256 !== dispatch.request.sha256 || envelope.hostContextSha256 !== dispatch.context.sha256
              || receipt?.path !== nativeReceipt || !SHA.test(receipt.sha256 || '')
              || replayReceipt && !equal(replayReceipt, receipt)) unproven();
          const launchRef = evidenceIdentity(root, previous.directory + '/launch.json', 16384, true);
          if (!equal(event(root, previous, 'launch', launchRef), dispatch)) unproven();
          const request = read(root, dispatch.request);
          if (request.schemaVersion !== 'bubo-performance-request/v1' || request.operation !== 'bake' || request.requestId !== requestId
              || request.manifest?.path !== selected.manifest) unproven();
          if (request.bakeReceipt) {
            if (!equal(request.bakeReceipt, receipt)) unproven();
            replayReceipt = receipt;
            continue;
          }
          return { owner: previous.ref, alias: previous.directory + '/owner.json', retirement: retired, launch: dispatch, launchRef,
            closed: reference, build: dispatch.stageBuild, envelope };
        }
        if (replayReceipt || completedWithoutWitness || recoverStage || fs.existsSync(projectFile(root, nativeReceipt))) unproven();
        return null;
      }
      const retained = inspect();
      if (!retained) return;
      if (!fs.existsSync(projectFile(root, nativeReceipt)))
        fail('The exact native bake receipt is missing after a successful bake. Restore the original receipt before retrying verification.');
      const observed = observeFiles(root, 'The original bake owner or launch changed:');
      for (const ref of [retained.owner, retained.alias, retained.launchRef, retained.closed]) observed.observe(ref);
      return { ...retained, verify() {
        observed.verify();
        if (!equal(inspect(), retained)) fail('The original bake owner or launch changed.');
        observed.verify();
      } };
    },
    retainInitRecord(name, publication, value) {
      verifyInitOwner(name);
      const reference = recordEvent(name, { publication, value });
      return () => {
        verifyInitOwner(name);
        evidenceIdentity(root, reference, JSON_LIMIT);
      };
    },
    previousInitRecord(name) {
      verifyInitOwner(name);
      for (const previous of priorInits()) {
        const location = previous.directory + '/' + name + '.json';
        if (!fs.lstatSync(projectFile(root, location), { throwIfNoEntry: false })) continue;
        const verifyRetired = () => {
          verifyInitOwner(name);
          if (previous.value.initializationSha256 !== initializationSha256 || previous.value.host !== os.hostname()
              || processState(previous.value.pid) !== 'exited'
              || !equal(ownerAt(root, folder, previous.value.sequence, previous.directory).ref, previous.ref)
              || ['launch', 'child', 'closed'].some(entry =>
                fs.lstatSync(projectFile(root, previous.directory + '/' + entry + '.json'), { throwIfNoEntry: false }))) invalid();
        };
        verifyRetired();
        const reference = evidenceIdentity(root, location, JSON_LIMIT, true);
        const retained = event(root, previous, name, reference);
        if (!retained?.publication || !retained.value) invalid();
        const { publication, value } = retained;
        const verify = () => {
          verifyRetired();
          evidenceIdentity(root, reference, JSON_LIMIT);
        };
        return { publication, value, arm: verify, verify };
      }
      fail('The linked initialization record has no exact retired publication witness: ' + name);
    },
    retainInitReservation(reservation) {
      for (const previous of priorInits()) {
        const witness = event(root, previous, 'init-reservation');
        if (witness && !equal(witness.reservation, reservation))
          fail('The initialization reservation differs from its previous protected operation claim.');
      }
      recordEvent('init-reservation', { reservation });
    },
    retainInitPublication(publication, result) {
      if (operation !== 'init' || !initializationSha256 || !launch || !safeToFinish) invalid();
      recordEvent('init-result-publication', { publication, result });
    },
    previousInitPublication() {
      if (!recoverInitResult || operation !== 'init' || launch) invalid();
      function inspect() {
        if (!equal(latest(root, selected).prior?.ref, owner.ref)) invalid();
        for (const previous of priorInits()) {
          const published = event(root, previous, 'init-result-publication');
          if (!published) continue;
          const observed = outcome(root, previous);
          const reservation = event(root, previous, 'init-reservation')?.reservation;
          const dispatch = event(root, previous, 'launch');
          const closed = retiredNativePublication(root, previous, observed, dispatch);
          if (previous.value.initializationSha256 !== initializationSha256
              || !closed
              || !published.publication || !published.result || !reservation)
            fail('A linked initialization result has no exact retired publication witness.');
          if (interruptedRecovery && (interruptedRecovery.originSha256 !== previous.ref.sha256
              || interruptedRecovery.resultSha256 !== published.publication.sha256))
            fail('The single-link initialization receipt differs from its interrupted recovery.');
          return { owner: previous.ref, observed, launch: dispatch, closed, reservation,
            publication: published.publication, result: published.result };
        }
        fail('A linked initialization result has no exact retired publication witness.');
      }
      const retained = inspect();
      let recoveryRef;
      return {
        ...retained,
        reconcilesSingleLink: Boolean(interruptedRecovery),
        arm() {
          recoveryRef = recordEvent('init-result-recovery', { originSha256: retained.owner.sha256, resultSha256: retained.publication.sha256 });
        },
        verify() {
          if (!recoveryRef) invalid();
          evidenceIdentity(root, recoveryRef, 16384);
          if (!equal(inspect(), retained) || interruptedRecovery
              && !equal(event(root, interruptedRecovery.owner, interruptedRecovery.name), interruptedRecovery.witness))
            fail('The retired initialization publication witness changed.');
        }
      };
    },
    *initLaunches(reservation) {
      for (const previous of priorInits()) {
        if (!equal(event(root, previous, 'init-reservation')?.reservation, reservation)) continue;
        const launch = event(root, previous, 'launch');
        const child = event(root, previous, 'child'), closed = event(root, previous, 'closed');
        if (launch && (child && validPid(child.pid) && equal(child.context, launch.context)
            || closed?.state === 'started' && closed.spawned === true && validPid(closed.pid)
              && equal(closed.context, launch.context))) yield launch;
      }
    },
    beforeLaunch(ownership, request, dispatch, stageBuild) {
      const context = { path: ownership.contextFile, sha256: ownership.hostContextSha256 };
      if (launch || !context.path?.startsWith(dispatch + '/') || !SHA.test(context.sha256 || '')) invalid();
      const ref = evidenceIdentity(root, context);
      launch = { context: ref, request, ...(stageBuild && { stageBuild }) };
      safeToFinish = false;
      recordEvent('launch', launch);
    },
    spawned({ pid }) {
      if (!launch || !validPid(pid)) invalid();
      recordEvent('child', { pid, context: launch.context });
    },
    closed({ pid, launchState, spawned, status, signal, bakeEnvelope }) {
      if (!launch) invalid();
      if (bakeEnvelope && (operation !== 'bake' || launchState !== 'started' || spawned !== true || status !== 0 || signal !== null
          || bakeEnvelope.schemaVersion !== 'bubo-execution-result/v1' || bakeEnvelope.apiVersion !== 2
          || bakeEnvelope.workflow !== 'model-to-performance' || bakeEnvelope.operation !== operation
          || bakeEnvelope.status !== 'succeeded' || bakeEnvelope.requestSha256 !== launch.request.sha256
          || bakeEnvelope.hostContextSha256 !== launch.context.sha256)) invalid();
      recordEvent('closed', { pid, state: launchState, spawned, status, signal, context: launch.context, ...(bakeEnvelope && { bakeEnvelope }) });
      safeToFinish = launchState === 'started' && validPid(pid) || launchState === 'spawn-failed' && pid === null && !spawned;
    },
    returned() { safeToFinish = true; },
    finish(result) {
      if (safeToFinish) recordEvent('finished', { outcome: result });
    }
  };
}

async function run(root, selected, operation, work, initializationSha256, { recoverInitResult = false } = {}) {
  const owner = acquire(root, selected, operation, initializationSha256, recoverInitResult);
  let result = 'failed';
  try {
    const output = await work(owner);
    result = 'completed';
    return output;
  } finally { owner.finish(result); }
}

module.exports = { describe, canReconcileInitResult, unsettledInitialization, requireSettledInitialization, readSettledInitialization,
  requireSettledStage, readSettledStage,
  stageName, run };
