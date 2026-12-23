'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const styles = require('./style-contract.cjs');
const engines = require('./engine-contract.cjs');
const { boundedBytes, document } = require('./bubo-splat-adapter.cjs');
const { validateMedia } = require('./bubo-media-adapter.cjs');
const modelReview = require('./model-review.cjs');

const CACHE = '.hephaera/.cache';
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA = /^[a-f0-9]{64}$/;
const MODES = new Set(['directed', 'generated', 'captured', 'hybrid']);
const RECIPE = 'bubo-performance-recipe/v1';
const EXPRESSION_RECIPE = 'bubo-performance-recipe/v2';
const EXPRESSION_PROFILE = 'bubo-performance-expression-residual/v1';
const CALIBRATED_CONTACT = 'calibrated-contact';
const SEMANTIC_ID = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*(?![\s\S])/;
const JSON_LIMIT = 1024 * 1024;
const TRACK_LIMIT = 64 * 1024 * 1024;
const BINARY_LIMIT = 512 * 1024 * 1024;
const fail = message => { throw new Error(message); };
const equal = (a, b) => JSON.stringify(runtime.canonical(a)) === JSON.stringify(runtime.canonical(b));
const currentExpiry = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  && Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now();

function fields(value, required, optional, label) {
  if (!value || Array.isArray(value) || typeof value !== 'object'
      || required.some(name => !Object.hasOwn(value, name))
      || Object.keys(value).some(name => !required.includes(name) && !optional.includes(name))) {
    fail('Invalid or unsupported ' + label + ' fields.');
  }
  return value;
}

function ident(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) fail('Invalid performance ' + label + '. Use a lowercase stable ID.');
  return value;
}

function rootDirectory(root) {
  if (typeof root !== 'string' || !root) fail('Explicit resolved --root is required.');
  runtime.syntax(runtime.native(root));
  const directory = path.resolve(runtime.native(root));
  runtime.components(directory);
  if (!fs.lstatSync(directory).isDirectory()) fail('The resolved performance project root must be a directory.');
  return directory;
}

function projectFile(root, name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes(':') || name.startsWith('/')
      || name.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    fail('Performance inputs require canonical project-relative paths.');
  }
  const file = runtime.projectPath(root, name);
  const relative = path.relative(root, file).split(path.sep).join('/');
  if (name !== relative) fail('Noncanonical performance path: ' + name);
  return file;
}

function observeFiles(root, message) {
  const snapshots = new Map();
  function readState(name) {
    const stat = fs.lstatSync(projectFile(root, name), { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.ino) fail('The filesystem could not identify performance evidence: ' + name);
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size, stat.mode, stat.nlink];
  }
  const sameState = (before, after) => !before || !after ? before === after
    : before.every((value, index) => after[index] === value);
  return {
    observe(reference) {
      const name = typeof reference === 'string' ? reference : reference?.path;
      if (!snapshots.has(name)) snapshots.set(name, readState(name));
    },
    verify() {
      for (const [name, before] of snapshots) {
        if (!sameState(before, readState(name))) fail(message + ' ' + name);
      }
    },
    rebindMovedFile(source, destination) {
      if (!snapshots.has(source)) return;
      const before = snapshots.get(source);
      if (!before || readState(source) || snapshots.has(destination) || !sameState(before, readState(destination)))
        fail(message + ' ' + source);
      snapshots.set(source, undefined);
      snapshots.set(destination, before);
    }
  };
}

function observeAuthorizations(root) {
  const evidence = observeFiles(root, 'Performance source authorization changed:');
  const deadlines = [];
  return {
    observe: evidence.observe,
    deadline(ref, expiry) {
      if (expiry !== undefined) deadlines.push([ref.path, expiry]);
    },
    verify() {
      evidence.verify();
      for (const [file, expiry] of deadlines)
        if (!currentExpiry(expiry)) fail('The performance source authorization expired: ' + file);
    }
  };
}

function observeReceiptEvidence(root, message = 'Protected performance receipt evidence changed during commitment:') {
  const files = observeFiles(root, message);
  const references = new Map();
  return {
    observe(ref) {
      files.observe(ref);
      const name = typeof ref === 'string' ? ref : ref.path;
      if (typeof ref !== 'string' && ref.sha256 !== undefined)
        references.set(name, { path: name, sha256: ref.sha256 });
      else if (!references.has(name)) references.set(name, name);
    },
    verify() {
      const { observeVoiceCustody } = require('./performance-voice-handoff.cjs');
      const verifyCustody = observeVoiceCustody(root, [...references.values()]);
      files.verify();
      return () => {
        verifyCustody();
        files.verify();
      };
    }
  };
}

function admitAtCommit(revalidate, verifyEvidence) {
  if (!revalidate && !verifyEvidence) return undefined;
  return () => {
    const verify = revalidate?.();
    return () => {
      const settled = verifyEvidence?.();
      verify?.();
      revalidate?.();
      settled?.();
    };
  };
}

// Nested speech/GNM discovery uses the same evidence readers as its callers.
// Keep the descriptor constraint through nested calls and asynchronous host work.
const contactReadGuards = new (require('node:async_hooks').AsyncLocalStorage)();
function withContactReadGuard(root, check, action) {
  if (!check) return action();
  const outer = contactReadGuards.getStore();
  const verify = outer?.root === root ? reference => outer.check(reference) ?? check(reference) : check;
  return contactReadGuards.run({ root, check:verify }, action);
}
function physicalReadOptions(root, value, options) {
  const active = contactReadGuards.getStore();
  if (!active || active.root !== root) return options;
  const reference = typeof value === 'string' || value.sha256 !== undefined ? value : value.path;
  const expectedFile = active.check(reference);
  if (!expectedFile) return options;
  return { ...options, expectedFile, assertReadAuthority() {
    active.check(reference);
    options?.assertReadAuthority?.();
    active.check(reference);
  } };
}

function identity(root, value, limit = JSON_LIMIT, options = {}) {
  const ref = typeof value === 'string' ? { path: value } : fields(value, ['path', 'sha256'], [], 'file identity');
  if (typeof value !== 'string' && (typeof ref.sha256 !== 'string' || !SHA.test(ref.sha256))) fail('A SHA-256 file identity is required.');
  options = physicalReadOptions(root, ref, options);
  const file = projectFile(root, ref.path);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > limit) fail('Missing, linked or oversized performance input: ' + ref.path);
  const sha256 = runtime.hash(file, { ...options, maximumBytes: limit });
  if (ref.sha256 && ref.sha256 !== sha256) fail('Performance input changed: ' + ref.path);
  return { path: ref.path, sha256 };
}

function persistedIdentity(root, value, limit = JSON_LIMIT, options) {
  fields(value, ['path', 'sha256'], [], 'persisted file identity');
  return identity(root, value, limit, options);
}

function persistedRead(root, ref, limit = JSON_LIMIT, options) {
  const admitted = persistedIdentity(root, ref, limit, options);
  return document(projectFile(root, admitted.path), limit, admitted.sha256, physicalReadOptions(root, admitted, options));
}

function guardEvidence(root, ref) {
  projectFile(root, typeof ref === 'string' ? ref : ref?.path);
  require('./performance-voice-handoff.cjs').assertNoProtectedVoiceReference(root, ref);
}

function evidenceIdentity(root, value, limit, discovered = false, { assertReadAuthority, expectedFile } = {}) {
  if (!discovered) fields(value, ['path', 'sha256'], [], 'persisted file identity');
  guardEvidence(root, value);
  const ref = identity(root, value, limit, { singleLink: true, assertReadAuthority, expectedFile });
  if (typeof value === 'string') guardEvidence(root, ref);
  return ref;
}

function readEvidence(root, value, limit = JSON_LIMIT, { assertReadAuthority, expectedFile } = {}) {
  ({ assertReadAuthority, expectedFile } = physicalReadOptions(root, value, { assertReadAuthority, expectedFile }));
  const discovered = typeof value === 'string';
  const ref = discovered ? evidenceIdentity(root, value, limit, true, { assertReadAuthority, expectedFile })
    : fields(value, ['path', 'sha256'], [], 'persisted file identity');
  if (typeof ref.sha256 !== 'string' || !SHA.test(ref.sha256)) fail('A SHA-256 file identity is required.');
  if (!discovered) guardEvidence(root, ref);
  return document(projectFile(root, ref.path), limit, ref.sha256, { singleLink: true, assertReadAuthority, expectedFile });
}

const read = readEvidence;

function admitDialogue(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences) {
  const { admitSnapshot } = require('./performance-voice-handoff.cjs');
  const initial = admitSnapshot(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences);
  function revalidateVoice() {
    const snapshot = admitSnapshot(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences);
    if (snapshot.eventHeadSha256 !== initial.eventHeadSha256 || !equal(snapshot.handoff, initial.handoff))
      fail('The selected dialogue admission changed during native execution.');
    return snapshot.verify;
  }
  function registerReferences(add) {
    for (const ref of initial.handoff.references) {
      const options = equal(ref.file, initial.handoff.output) ? { assertReadAuthority: initial.assertReadAuthority } : undefined;
      add(ref.file, ref.kind, ref.limit, false, options);
    }
  }
  return { handoff: initial.handoff, revalidateVoice, registerReferences, assertReadAuthority: initial.assertReadAuthority };
}

function locations(task, asset, version) {
  const root = CACHE + '/tasks/' + ident(task, 'task');
  const lineage = ident(asset, 'asset') + '/' + ident(version, 'version');
  const output = root + '/model-to-performance/' + lineage;
  return { taskRoot: root, output, host: root + '/performance-host/' + lineage,
    manifest: output + '/manifest.json', staging: '.art-staging/model-to-performance/' + task + '/' + lineage };
}

function locationFromManifest(manifest) {
  const match = /^\.hephaera\/\.cache\/tasks\/([^/]+)\/model-to-performance\/([^/]+)\/([^/]+)\/manifest\.json$/.exec(manifest || '');
  if (!match) fail('Expected the canonical task-owned performance manifest path.');
  const [, task, asset, version] = match;
  return { task, asset, version, ...locations(task, asset, version) };
}

function sameWrittenEntry(left, right) {
  return left?.isFile() && right?.isFile() && left.ino !== 0n && left.ino === right.ino
    && left.dev === right.dev && left.birthtimeNs === right.birthtimeNs;
}

function sameWrittenMetadata(left, right) {
  return sameWrittenEntry(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.mode === right.mode;
}

function sameWrittenState(left, right) {
  return sameWrittenMetadata(left, right) && left.ctimeNs === right.ctimeNs && left.nlink === right.nlink;
}

function writtenPhysical(stat) {
  return { device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

function reconcileInterruptedWrite(root, name, witness, value, revalidate) {
  const invalid = () => fail('The linked performance result does not match its retained publication: ' + name);
  const { pending, sha256, physical } = witness.publication;
  const suffix = typeof pending === 'string' && pending.startsWith(name + '.') && pending.slice(name.length + 1);
  const serialized = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  if (!suffix || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.pending$/.test(suffix)
      || serialized.length > JSON_LIMIT || sha256 !== crypto.createHash('sha256').update(serialized).digest('hex')) invalid();
  const file = projectFile(root, name), alias = projectFile(root, pending);
  const stat = target => fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const original = stat(file);
  const linked = original?.nlink === 2n;
  const current = () => sameWrittenState(stat(file), original) && (linked ? sameWrittenState(stat(alias), original) : !stat(alias));
  if (!original?.isFile() || !linked && !(witness.reconcilesSingleLink && original.nlink === 1n)
      || original.size !== BigInt(serialized.length)
      || !equal(writtenPhysical(original), physical) || !current()) invalid();
  const guard = unchanged => {
    const { assertNoProtectedVoiceIdentity } = require('./performance-voice-handoff.cjs');
    assertNoProtectedVoiceIdentity(root, { path: name, sha256 });
    assertNoProtectedVoiceIdentity(root, { path: pending, sha256 });
    if (!unchanged()) invalid();
  };
  const verifyBytes = (expected, unchangedPath, beforeRead) => runtime.regularFile(file, (fd, size) => {
    const unchanged = () => sameWrittenState(fs.fstatSync(fd, { bigint: true }), expected) && unchangedPath();
    if (!unchanged() || size !== serialized.length) invalid();
    beforeRead?.();
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const count = fs.readSync(fd, bytes, offset, size - offset, null);
      if (!count) invalid();
      offset += count;
    }
    if (!unchanged() || !bytes.equals(serialized)) invalid();
  }, { maximumBytes: JSON_LIMIT, singleLink: expected.nlink === 1n });
  guard(current);
  verifyBytes(original, current, () => guard(current));
  witness.arm();
  guard(current);
  revalidate();
  if (!current()) invalid();
  if (linked) fs.unlinkSync(alias);
  const committed = stat(file);
  if (!sameWrittenMetadata(committed, original) || committed.nlink !== 1n || stat(alias)) invalid();
  const settled = () => sameWrittenState(stat(file), committed) && !stat(alias);
  guard(settled);
  revalidate();
  if (!settled()) invalid();
  verifyBytes(committed, settled);
  guard(settled);
  revalidate();
  if (!settled()) invalid();
}

function writeWithCommitCheck(root, name, file, pending, bytes, beforeCommit, { checkVoiceCustody = true, retireClaim } = {}) {
  const privateName = path.relative(root, pending).split(path.sep).join('/');
  const serialized = Buffer.from(bytes), sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
  const stat = target => fs.lstatSync(projectFile(root, target), { bigint: true, throwIfNoEntry: false });
  const fd = fs.openSync(pending, 'wx+', 0o600);
  const descriptor = () => fs.fstatSync(fd, { bigint: true });
  const owner = descriptor();
  const invalid = () => fail('Pending or committed performance metadata changed: ' + name);
  let linked = false, accepted = false, preserve = false, pendingRemoved = false, written, linkedClaim;
  function guardNames() {
    if (!checkVoiceCustody) return;
    try {
      const { assertNoProtectedVoiceIdentity } = require('./performance-voice-handoff.cjs');
      assertNoProtectedVoiceIdentity(root, { path: privateName, sha256 });
      assertNoProtectedVoiceIdentity(root, { path: name, sha256 });
    } catch (error) {
      preserve = true;
      throw error;
    }
  }
  const observed = Buffer.alloc(serialized.length);
  function matchesSerialized() {
    for (let offset = 0; offset < observed.length;) {
      const count = fs.readSync(fd, observed, offset, observed.length - offset, offset);
      if (!count) return false;
      offset += count;
    }
    return observed.equals(serialized);
  }
  try {
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
    written = descriptor();
    if (!sameWrittenEntry(written, owner) || written.size !== BigInt(serialized.length) || written.nlink !== 1n) invalid();
    const completionCheck = beforeCommit({ pending: privateName, sha256, physical: writtenPhysical(written) });
    const verifyCompletion = typeof completionCheck === 'function' ? completionCheck : undefined;
    guardNames();
    const currentPending = () => sameWrittenState(stat(privateName), written) && sameWrittenState(descriptor(), written);
    if (!currentPending() || !matchesSerialized() || !currentPending()) invalid();
    verifyCompletion?.();
    if (!currentPending()) invalid();
    fs.linkSync(pending, file);
    linked = true;
    if (retireClaim) linkedClaim = descriptor();
    guardNames();
    const pair = stat(name), alias = stat(privateName);
    if (!sameWrittenMetadata(pair, written) || !sameWrittenState(alias, pair) || pair.nlink !== 2n) invalid();
    fs.unlinkSync(pending);
    pendingRemoved = true;
    const committed = descriptor();
    if (retireClaim) linkedClaim = committed;
    const current = () => sameWrittenMetadata(committed, written) && committed.nlink === 1n
      && sameWrittenState(stat(name), committed) && sameWrittenState(descriptor(), committed);
    guardNames();
    if (!current() || !matchesSerialized() || !current()) invalid();
    verifyCompletion?.();
    if (!current()) invalid();
    accepted = true;
    return { path: name, sha256 };
  } catch (error) {
    if (retireClaim && preserve && linked) {
      // The failed scan does not authorize reopening or removing either name. Retire only our
      // exact verified bytes while their original descriptor still matches the pre-scan snapshot.
      const heldClaim = () => sameWrittenMetadata(linkedClaim, written) && sameWrittenState(descriptor(), linkedClaim)
        && sameWrittenState(stat(name), linkedClaim) && (pendingRemoved ? linkedClaim.nlink === 1n && !stat(privateName)
          : linkedClaim.nlink === 2n && sameWrittenState(stat(privateName), linkedClaim));
      if (heldClaim()) retireClaim({ path: name, sha256 }, () => { if (!heldClaim()) invalid(); });
    }
    throw error;
  } finally {
    fs.closeSync(fd);
    if (!preserve) {
      if (linked && !accepted && sameWrittenEntry(stat(name), owner)) fs.unlinkSync(file);
      if (sameWrittenEntry(stat(privateName), owner)) fs.unlinkSync(pending);
    }
  }
}

function write(root, name, value, beforeCommit) {
  const file = projectFile(root, name), bytes = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > JSON_LIMIT) fail('Performance metadata exceeds its byte bound.');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  runtime.components(file);
  const pending = file + '.' + crypto.randomUUID() + '.pending';
  if (beforeCommit) return writeWithCommitCheck(root, name, file, pending, bytes, beforeCommit);
  try {
    const fd = fs.openSync(pending, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.linkSync(pending, file);
  } finally {
    if (fs.existsSync(pending)) fs.unlinkSync(pending);
  }
  return identity(root, name);
}

const releaseClaimPath = /^\.hephaera\/\.cache\/tasks\/[a-z0-9][a-z0-9_-]{0,63}\/(?:performance-release-locks\/[a-z0-9][a-z0-9_-]{0,63}|performance-host\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}\/release-lock)\/\d{8}\.json$/;

function writeReleaseClaim(root, name, previous) {
  if (!releaseClaimPath.test(name)) fail('Invalid performance release claim path.');
  const value = { schemaVersion: 'hephaera-performance-release-lock/v1', host: os.hostname(),
    pid: process.pid, token: crypto.randomUUID(), previous };
  const file = projectFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  runtime.components(file);
  const pending = file + '.' + crypto.randomUUID() + '.pending';
  return writeWithCommitCheck(root, name, file, pending, JSON.stringify(value, null, 2) + '\n', () => {}, {
    retireClaim: (owner, verify) => finishReleaseClaim(root, owner, verify)
  });
}

function finishReleaseClaim(root, owner, verify) {
  fields(owner, ['path', 'sha256'], [], 'performance release lock owner identity');
  if (typeof owner.path !== 'string' || !releaseClaimPath.test(owner.path) || !SHA.test(owner.sha256))
    fail('The performance release completion needs its original lock claim.');
  const name = owner.path.replace(/\.json$/, '.done.json');
  const file = projectFile(root, name);
  const pending = file + '.' + crypto.randomUUID() + '.pending';
  // This record closes one internally issued claim. Its fixed bytes and
  // exclusive link do not require opening media evidence to release ownership.
  return writeWithCommitCheck(root, name, file, pending, JSON.stringify({ owner }, null, 2) + '\n', () => { verify?.(); return verify; }, { checkVoiceCustody: false });
}

const providerPublicationPath = /^\.hephaera\/\.cache\/tasks\/[a-z0-9][a-z0-9_-]{0,63}\/performance-inference-host\/(?:dispatch\/perf-[a-f0-9-]{36}\/(?:speech-result|poses-result|capture-result|gnm-provenance)|verified-speech\/[a-f0-9]{32})\.json$/;

function writeProducerControl(root, name, value, verifyCommit) {
  if (!providerPublicationPath.test(name)) fail('A producer control must be written in its allocated dispatch or verified-speech directory.');
  return write(root, name, value, publication => {
    const verifyCompletion = verifyCommit(publication);
    write(root, name + '.publication-witness.json', { schemaVersion: 'hephaera-performance-producer-publication/v1',
      name, publication, value, host: os.hostname(), pid: process.pid });
    return verifyCompletion;
  });
}

function settleProducerControl(root, name, { readOnly = false } = {}) {
  if (typeof name !== 'string' || !providerPublicationPath.test(name)) return;
  const file = projectFile(root, name);
  if (fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })?.nlink !== 2n) return;
  if (readOnly) fail('Retained producer publication is unsettled. The original producer must recover: ' + name);
  const witnessPath = name + '.publication-witness.json';
  const witnessReference = evidenceIdentity(root, witnessPath, JSON_LIMIT, true);
  const record = fields(readEvidence(root, witnessReference),
    ['schemaVersion', 'name', 'publication', 'value', 'host', 'pid'], [], 'producer publication witness');
  if (record.schemaVersion !== 'hephaera-performance-producer-publication/v1' || record.name !== name
      || record.host !== os.hostname() || !Number.isSafeInteger(record.pid) || record.pid < 1)
    fail('Producer publication must be reconciled by the original host after its writer retires: ' + name);
  let active = true;
  try { process.kill(record.pid, 0); }
  catch (error) {
    if (error.code !== 'ESRCH') throw error;
    active = false;
  }
  if (active) fail('The original producer publication writer is still active: ' + name);
  const verifyWitness = () => persistedIdentity(root, witnessReference, JSON_LIMIT, { singleLink: true });
  reconcileInterruptedWrite(root, name, { publication: record.publication, arm: verifyWitness }, record.value, verifyWitness);
}

function collect(root, closure) {
  return (value, kind = 'input', limit = JSON_LIMIT, discovered = false, options) => {
    const name = typeof value === 'string' ? value : value?.path;
    const key = process.platform === 'win32' && typeof name === 'string' ? name.toLowerCase() : name;
    const prior = closure.get(key);
    const assertReadAuthority = options?.assertReadAuthority ?? prior?.assertReadAuthority;
    const ref = evidenceIdentity(root, value, limit, discovered, { assertReadAuthority, expectedFile: options?.expectedFile });
    if (prior && (prior.path !== ref.path || prior.sha256 !== ref.sha256 || prior.kind !== kind))
      fail('Conflicting performance input identity: ' + ref.path);
    closure.set(key, { ...ref, kind, limit, protectedEvidence: true, ...(assertReadAuthority && { assertReadAuthority }) });
    return ref;
  };
}

function budgets(value) {
  fields(value, ['timeoutSeconds', 'maxLogBytes'], ['maxPrivateBytes'], 'budget');
  for (const [key, max] of [['timeoutSeconds', 86400], ['maxLogBytes', 1073741824], ['maxPrivateBytes', Number.MAX_SAFE_INTEGER]]) {
    if (value[key] === undefined && key === 'maxPrivateBytes') continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > max) fail('Invalid finite performance budget: ' + key);
  }
  return value;
}

function localOperation(brief, operation) {
  if (operation === 'poses' || operation === 'capture' || operation === 'speech' || operation === 'stream' || operation === 'provision') {
    const choice = brief.providers?.[operation];
    if (!choice) fail('An explicitly selected local provider is required for ' + operation + '.');
    return choice;
  }
  return null;
}

function checkMode(brief, operation) {
  if (operation === 'capture' && !['captured', 'hybrid'].includes(brief.mode)) fail('Capture requires captured or hybrid mode.');
  if (operation === 'speech' && !['generated', 'hybrid'].includes(brief.mode)) fail('Speech inference requires generated or hybrid mode.');
}

function policyBytes(root, reference, options) {
  guardEvidence(root, reference);
  const bytes = boundedBytes(projectFile(root, reference.path), JSON_LIMIT, reference.sha256, { singleLink: true, ...options });
  options?.assertReadAuthority?.();
  return bytes;
}

function collectPolicy(root, task, brief, provider, add, observe,
  { readDiscovery, withdrawal = false, assertReadAuthority, beforeDiscoveredRead, checkDiscovered, scopedReadOptions,
    checkPlayback, withdrawalEngine } = {}) {
  const optionsFor = reference => scopedReadOptions?.(reference, assertReadAuthority) ?? { assertReadAuthority };
  const receivingEngine = !withdrawal && checkPlayback?.engineSelection;
  if (receivingEngine) checkPlayback();
  const style = add('STYLE.md', 'policy', JSON_LIMIT, true);
  const styleInfo = styles.validate(projectFile(root, style.path), () => policyBytes(root, style, optionsFor(style)));
  const policyFiles = withdrawal && withdrawalEngine ? [] : ['ENGINE.md', 'ARCHITECTURE.md'];
  for (const name of policyFiles) observe?.(name);
  const admitted = new Map();
  for (const name of policyFiles)
    if (fs.existsSync(projectFile(root, name))) admitted.set(name, add(name, 'policy', JSON_LIMIT, true));
  const resolveEngine = withdrawal ? engines.resolveForWithdrawal : engines.resolve;
  const engine = (withdrawal ? withdrawalEngine : receivingEngine) || resolveEngine(root, {
    readDiscovery: assertReadAuthority ? action => {
      assertReadAuthority();
      const found = readDiscovery ? readDiscovery(action) : action();
      assertReadAuthority();
      return found;
    } : readDiscovery,
    readEvidence(file) {
      const name = path.relative(root, file).split(path.sep).join('/');
      assertReadAuthority?.();
      if (!admitted.has(name)) beforeDiscoveredRead?.(name);
      observe?.(name);
      const reference = admitted.get(name) ?? evidenceIdentity(root, name, JSON_LIMIT, true, optionsFor(name));
      checkDiscovered?.(reference);
      return policyBytes(root, reference, optionsFor(reference));
    }
  });
  if (engine.outputScope || engine.selectionSource === 'prompt') fail('Performance does not accept prototype engine overrides.');
  if (brief.engine && brief.engine !== engine.effectiveEngine) fail('The brief names a different selected engine.');
  const policy = { pipeline: styleInfo.primary, styleSha256: style.sha256, engine,
    libraries: styleInfo.libraries.map(item => ({ id: item.id, root: item.path })) };
  if (brief.selection) {
    const ref = add(brief.selection, 'policy'), selection = read(root, ref, JSON_LIMIT, optionsFor(ref));
    if (!ref.path.startsWith(CACHE + '/tasks/' + task + '/') || selection.schemaVersion !== 1
        || selection.pipeline !== 'LOCAL' || selection.fallbackPolicy !== 'stop' || selection.styleContract !== 'STYLE.md'
        || selection.styleSha256 !== style.sha256 || selection.styleContractHash && selection.styleContractHash !== style.sha256
        || !['prompt', 'style'].includes(selection.selectionSource)
        || selection.selectionSource === 'style' && styleInfo.primary !== 'LOCAL') fail('Stale or mismatched task-local LOCAL selection.');
  }
  if (provider) {
    if (styleInfo.primary !== 'LOCAL' && !brief.selection) fail('Local inference requires an explicit task-local LOCAL selection.');
    const media = add('MEDIA.md', 'policy', JSON_LIMIT, true);
    validateMedia(projectFile(root, media.path));
    policy.pipeline = 'LOCAL'; policy.media = media;
  }
  if (receivingEngine) checkPlayback();
  return policy;
}

function registerTrack(root, selected, source, add, rights, ancestry, { protectDialogue, selectedControls, readOnly, readInput }) {
  fields(source, ['track'], ['timeMap', 'authorization'], 'track source');
  const gnm = require('./performance-gnm-inference.cjs');
  const speech = require('./performance-inference.cjs');
  const sourceRef = fields(source.track, ['path', 'sha256'], [], 'source track identity');
  protectDialogue(sourceRef);
  require('./performance-voice-handoff.cjs').assertNoManagedVoiceMetadata(root, sourceRef);
  gnm.rejectWorkerTrack(sourceRef);
  const nativeSpeech = speech.isNativeSpeechTrackPath(sourceRef.path);
  const nativeGnm = gnm.isNativeGnmTrackPath(sourceRef.path);
  if (!nativeSpeech && !nativeGnm && speech.isNativeTrack(root, sourceRef, false, undefined, undefined, { readOnly }))
    fail('An Audio2Face attempt track requires its retained verified speech dispatch at the exact native path.');
  if (!nativeSpeech && !nativeGnm) rejectPrivateProducerArtifact(root, sourceRef, { readOnly });
  let expectedKind = 'authored';
  if (source.authorization) {
    const authorization = fields(source.authorization, ['path', 'sha256'], [], 'track-use authorization identity');
    protectDialogue(authorization);
    if (authorization.sha256 === sourceRef.sha256 || speech.isNativeSpeechTrackPath(authorization.path)
        || gnm.isNativeGnmTrackPath(authorization.path) || speech.isNativeTrack(root, authorization, false, undefined, undefined, { readOnly }))
      fail('A private native track cannot serve as a track-use grant.');
    protectProducerMetadata(root, authorization, undefined, { readOnly });
    rights.observe(authorization);
    const grant = fields(readInput(authorization),
      ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'], [], 'track-use grant');
    expectedKind = { 'capture-retarget': 'capture', 'speech-animation': 'speech' }[grant.scope];
    if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== selected.task
        || grant.purpose !== 'model-to-performance' || !equal(grant.source, source.track)
        || !['capture', 'speech'].includes(expectedKind) || grant.authorized !== true || !currentExpiry(grant.expiresAt))
      fail('The track-use grant must be current and bind the exact task, use and track.');
    rights.deadline(authorization, grant.expiresAt);
    add(authorization, expectedKind === 'capture' ? 'consent' : 'rights');
  }
  if (nativeGnm && expectedKind === 'speech')
    fail('A native GNM track requires its original producer authority and a matching track-use grant.');
  if (nativeSpeech && expectedKind !== 'speech')
    fail('An Audio2Face attempt track requires a current speech-animation grant.');
  const provenanceOptions = nativeSpeech ? undefined : gnm.requireGnmProvenance(root, sourceRef, expectedKind, add, rights, { readOnly });
  const readOptions = provenanceOptions ?? (source.authorization ? { assertReadAuthority: rights.verify } : undefined);
  if (nativeSpeech) {
    const expectedReceipt = path.posix.dirname(sourceRef.path) + '/receipt.json';
    const supplied = Array.isArray(ancestry) && ancestry.find(ref => ref?.path === expectedReceipt);
    if (!supplied) fail('An Audio2Face attempt track requires its retained verified speech dispatch.');
    // Check producer authority before reading private ancestry or track bytes.
    const verify = collect(root, new Map());
    speech.readVerifiedSpeechReceipt(root, verify, supplied, sourceRef, rights, { readOnly });
  }
  const ref = add(sourceRef, 'input', TRACK_LIMIT, false, readOptions);
  const track = fields(readInput(ref, TRACK_LIMIT, readOptions), ['schemaVersion', 'kind', 'clock', 'channels'], [], 'native source track');
  if (track.schemaVersion !== 'bubo-face-track/v1' || track.kind !== expectedKind)
    fail('The canonical source track requires a matching current grant for its declared kind.');
  if (!selectedControls) return { kind: track.kind, ref };
  if (track.kind === 'speech' && source.timeMap !== undefined)
    fail('Expression residuals use replacement speech on the master clock without a retime map.');
  return { kind: track.kind, ref, clock: track.clock, controls: new Set(selectedChannels(track.channels, selectedControls).keys()) };
}

function selectedChannels(channels, selectedControls) {
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 256)
    fail('Expression residuals require bounded rig and source channel lists.');
  const matches = new Map();
  for (const channel of channels) {
    if (!selectedControls.has(channel?.id)) continue;
    if (matches.has(channel.id)) fail('An expression residual control has an ambiguous channel owner.');
    matches.set(channel.id, channel);
  }
  return matches;
}

function expressionRules(recipe) {
  const profile = fields(recipe.expressionResidual, ['schemaVersion', 'rules'], [], 'expression residual profile');
  if (profile.schemaVersion !== EXPRESSION_PROFILE || !['generated', 'hybrid'].includes(recipe.mode)
      || !Array.isArray(profile.rules) || profile.rules.length < 1 || profile.rules.length > 32)
    fail('An expression residual needs a supported profile with one to 32 rules in generated or hybrid mode.');
  const owned = new Set();
  for (const rule of profile.rules) {
    fields(rule, ['channel', 'closureChannel', 'expressionSource', 'maximumResidual', 'closureThreshold'], [], 'expression residual rule');
    if (![rule.channel, rule.closureChannel].every(name => typeof name === 'string' && SEMANTIC_ID.test(name))
        || rule.channel === rule.closureChannel || owned.has(rule.channel)
        || ![rule.maximumResidual, rule.closureThreshold].every(value => Number.isFinite(value) && value > 0 && value <= 1))
      fail('Expression residual rules require separate semantic controls, unique targets and normalized positive limits.');
    if (rule.expressionSource !== 'authored' && !(recipe.mode === 'hybrid' && rule.expressionSource === 'capture'))
      fail('Select an explicit authored expression or an explicit capture expression for hybrid mode.');
    owned.add(rule.channel);
  }
  return profile.rules;
}

function requireExpressionOwnership(readInput, rig, recipe, rules, selectedControls, sources) {
  const mapping = readInput(rig);
  if (mapping.schemaVersion !== 'bubo-face-rig/v1') fail('Expression residuals require the calibrated face rig schema.');
  const targets = selectedChannels(mapping.channels, selectedControls);
  const owners = new Map(sources.map(source => [source.kind, source]));
  const speech = owners.get('speech');
  if (!speech || !equal(speech.clock, recipe.clock) || owners.size !== sources.length)
    fail('Expression residuals require one exact owner per selected source and replacement speech on the master clock.');
  const isUnsignedShape = (target, region) => target?.region === region && target.target?.kind === 'shapeKeyWeight'
    && target.minimum === 0 && target.maximum === 1 && Number.isFinite(target.neutral) && target.neutral >= 0 && target.neutral <= 1
    && (target.gain === undefined || Number.isFinite(target.gain) && target.gain > 0);
  function decimalParts(value) {
    const [significand, exponent = '0'] = value.toString().split('e');
    const [whole, fraction = ''] = significand.split('.');
    return { digits: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
  }
  function sufficientClosureSpan(neutral, threshold) {
    const lower = decimalParts(neutral), upper = decimalParts(threshold);
    const scale = Math.max(3, lower.places, upper.places);
    const scaled = value => value.digits * 10n ** BigInt(scale - value.places);
    return scaled(upper) - scaled(lower) >= 10n ** BigInt(scale - 3);
  }
  for (const rule of rules) {
    const closure = targets.get(rule.closureChannel);
    if (!isUnsignedShape(targets.get(rule.channel), 'expression') || !isUnsignedShape(closure, 'articulation')
        || rule.closureThreshold <= closure.neutral || !speech.controls.has(rule.closureChannel))
      fail('Each residual needs a calibrated unsigned expression and a separate calibrated closure owned by replacement speech.');
    if (!sufficientClosureSpan(closure.neutral, rule.closureThreshold))
      fail('The speech closure threshold must be at least 0.001 above calibrated neutral.');
    if (!owners.get(rule.expressionSource)?.controls.has(rule.channel))
      fail('The explicitly selected expression source must contain its declared channel.');
  }
}

function sourceAcceptance(readInput, add, reference, source, kind) {
  const review = add(reference, 'review');
  const value = fields(readInput(review), ['schemaVersion', 'kind', 'source', 'decision', 'human', 'reviewer', 'reason', 'modelReview'],
    ['upstream'], 'upstream performance acceptance');
  if (value.schemaVersion !== 'hephaera-performance-source-acceptance/v1' || value.kind !== kind || value.decision !== 'approved'
      || value.human !== false || !equal(value.source, source) || typeof value.reason !== 'string' || value.reason.trim().length < 8
      || typeof value.reviewer !== 'string' || !value.reviewer.trim()) fail('The selected asset needs its current exact upstream model acceptance.');
  modelReview.requirePass(value.modelReview, kind + '/' + source.sha256, undefined, value.reviewer);
  if (value.upstream) add(value.upstream, 'review');
}

function protectProducerMetadata(root, reference, dialogue, roles) {
  const voice = require('./performance-voice-handoff.cjs');
  voice.assertDialogueMetadata(reference, dialogue);
  voice.assertNoManagedVoiceMetadata(root, reference);
  rejectPrivateProducerArtifact(root, reference, roles);
}

function protectProducerInventory(root, refs, { gnmInstallation, speechInstallation, dialogue, readOnly, providerBundle } = {}) {
  const voice = require('./performance-voice-handoff.cjs');
  const speech = require('./performance-inference.cjs'), gnm = require('./performance-gnm-inference.cjs');
  if (providerBundle !== undefined && (readOnly !== true || providerBundle?.files !== refs
      || gnmInstallation || speechInstallation || dialogue
      || !speech.isSpeechBackend(providerBundle.backend) && !Object.values(gnm.backends).includes(providerBundle.backend)))
    fail('Provider bundle custody requires the exact declared inventory and one supported backend.');
  if (dialogue && refs.some(ref => runtime.samePath(ref.path, dialogue.path) || ref.sha256 === dialogue.sha256))
    fail('Dialogue audio cannot supply provider inventory files.');
  voice.assertNoManagedVoiceInventory(root, refs);
  speech.rejectPrivateProducerInventory(root, refs, speechInstallation, { readOnly, providerBundle });
  gnm.rejectPrivateProducerInventory(root, refs, gnmInstallation, { readOnly, providerBundle });
}

function rejectPrivateProducerArtifact(root, reference, { gnmRole, speechRole, readOnly } = {}) {
  if (reference == null) return;
  require('./performance-inference.cjs').rejectPrivateProducerMetadata(root, reference, speechRole, { readOnly });
  require('./performance-gnm-inference.cjs').rejectPrivateProducerMetadata(root, reference, gnmRole, { readOnly });
}

function dialogueMetadataGuard(root, output, roles) {
  return ref => {
    // The VOICE validator describes the selected output before authorizing its
    // read and separately excludes it from metadata roles.
    if (!equal(ref, output)) rejectPrivateProducerArtifact(root, ref, roles);
  };
}

function importedSpeechSubject({ track, original, clock, playableStart, playableEnd, evidence }) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(runtime.canonical({
    track, original, clock, playableStart, playableEnd, evidence
  }))).digest('hex');
  return 'imported-speech/' + digest;
}

function speechAncestry(root, add, sources, receipts, audio, rights, addNative, { readOnly, readInput }) {
  const relevant = sources.filter(source => source.kind === 'speech');
  if (!relevant.length && receipts === undefined) return;
  if (!audio || !Array.isArray(receipts) || receipts.length !== relevant.length)
    fail('Each imported speech track requires evidence that binds it to the same approved WAV.');
  const inference = require('./performance-inference.cjs');
  const linked = new Set();
  const readOptions = { assertReadAuthority: rights.verify };
  for (const item of receipts) {
    const native = inference.isNativeSpeechReceiptPath(item?.path);
    let receipt;
    if (native) {
      const selected = relevant.find(({ ref }) => inference.isNativeSpeechTrackPath(ref.path)
        && item.path === path.posix.dirname(ref.path) + '/receipt.json');
      if (!selected || linked.has(selected.ref.path))
        fail('Native speech ancestry requires its exact Audio2Face track and retained verified speech dispatch.');
      receipt = inference.readVerifiedSpeechReceipt(root, addNative, item, selected.ref, rights, { readOnly });
    } else {
      rights.observe(item);
      const ref = add(item, 'review', JSON_LIMIT, false, readOptions);
      receipt = readInput(ref, JSON_LIMIT, readOptions);
    }
    const track = relevant.find(source => equal(source.ref, receipt.track));
    if (!track || linked.has(track.ref.path) || !equal(receipt.original, audio.output) || !equal(receipt.clock, audio.playable)
        || receipt.playableStart !== '0' || receipt.playableEnd !== audio.playable.length)
      fail('The speech track original WAV or playable interval differs from the selected dialogue.');
    if (receipt.schemaVersion === 'hephaera-performance-speech-ancestry/v1') {
      if (inference.isNativeTrack(root, track.ref, false, undefined, undefined, { readOnly }))
        fail('An Audio2Face attempt track requires its retained verified speech dispatch.');
      fields(receipt, ['schemaVersion', 'track', 'original', 'clock', 'playableStart', 'playableEnd', 'evidence', 'reviewer',
        'modelReview'], [], 'imported speech ancestry');
      add(receipt.evidence, 'review');
      modelReview.requirePass(receipt.modelReview, importedSpeechSubject(receipt), undefined, receipt.reviewer);
    } else if (!native) {
      if (receipt.schemaVersion === 'bubo-performance-speech/v1')
        fail('Native speech ancestry requires its exact Audio2Face track and retained verified speech dispatch.');
      fail('Unknown speech ancestry evidence format.');
    }
    linked.add(track.ref.path);
  }
}

function readOnlyProducerOperation(operation) {
  return ['contact-qa', 'contact-timing', 'verify-package'].includes(operation);
}

function admitBrief(root, name, selected, operation, observe, checkRecipeCapability, scopedReadOptions, checkPlayback) {
  const references = new Map(), collectReference = collect(root, references);
  const rights = observeAuthorizations(root);
  const { assertDialogueMetadata } = require('./performance-voice-handoff.cjs');
  const readOnly = readOnlyProducerOperation(operation);
  const metadataRoles = { readOnly };
  let dialogueRef;
  function protectDialogue(value) {
    assertDialogueMetadata(value, dialogueRef);
  }
  function optionsFor(value, options) {
    return scopedReadOptions ? { ...options, ...scopedReadOptions(value, options?.assertReadAuthority) } : options;
  }
  function readInput(value, limit, options) {
    return read(root, value, limit, optionsFor(value, options));
  }
  function addAuthorized(value, kind, limit, discovered, options) {
    observe?.(value);
    return collectReference(value, kind, limit, discovered, optionsFor(value, options));
  }
  function add(value, ...options) {
    protectDialogue(value);
    return addAuthorized(value, ...options);
  }
  function addMetadata(value, ...options) {
    protectProducerMetadata(root, value, dialogueRef, metadataRoles);
    return addAuthorized(value, ...options);
  }
  const briefRef = addMetadata(name, 'input', JSON_LIMIT, typeof name === 'string');
  const brief = fields(readInput(briefRef),
    ['schemaVersion', 'mode', 'recipe', 'model', 'rights', 'purpose', 'budgets', 'acceptance'],
    ['body', 'audio', 'capture', 'selection', 'engine', 'providers', 'direction', 'authoring', 'speechAncestry', 'speechQuality'], 'brief');
  dialogueRef = brief.audio?.output;
  if (brief.schemaVersion !== 'hephaera-performance-brief/v1' || !MODES.has(brief.mode)) fail('Expected a versioned performance brief and explicit mode.');
  if (brief.speechQuality !== undefined && (brief.speechQuality !== CALIBRATED_CONTACT || !brief.audio || !brief.authoring))
    fail('Calibrated-contact speech quality requires an approved dialogue take and Blender authoring selection.');
  if (typeof brief.purpose !== 'string' || !brief.purpose.trim() || brief.purpose.length > 256 || brief.purpose.includes('\0')) fail('An explicit bounded performance purpose is required.');
  if (brief.providers) {
    fields(brief.providers, [], ['poses', 'capture', 'speech', 'stream', 'provision'], 'provider selection');
    for (const value of Object.values(brief.providers)) ident(value, 'provider');
  }
  checkMode(brief, operation);
  const provider = localOperation(brief, operation);
  rights.observe(brief.rights);
  const rightsRef = addMetadata(brief.rights, 'rights');
  const grant = fields(readInput(rightsRef),
    ['schemaVersion', 'task', 'asset', 'purpose', 'model', 'allowed', 'evidence'], ['body', 'expiresAt'], 'model-use grant');
  if (grant.schemaVersion !== 'hephaera-performance-model-use/v1' || grant.task !== selected.task || grant.asset !== selected.asset
      || grant.purpose !== brief.purpose || grant.allowed !== true || !equal(grant.model, brief.model) || !equal(grant.body, brief.body))
    fail('Model-use grant must authorize the exact task, asset, purpose, model and body.');
  if (grant.expiresAt !== undefined && !currentExpiry(grant.expiresAt))
    fail('Model-use grant has expired or names an invalid expiry.');
  rights.deadline(rightsRef, grant.expiresAt);
  if (grant.evidence?.path === rightsRef.path) fail('A model-use grant cannot cite itself.');
  rights.observe(grant.evidence);
  addMetadata(grant.evidence, 'rights');
  fields(brief.acceptance, ['model'], ['body'], 'upstream acceptance selection');
  const modelOptions = { assertReadAuthority: rights.verify };
  const model = addMetadata(brief.model, 'input', BINARY_LIMIT, false, modelOptions);
  const body = brief.body ? addMetadata(brief.body, 'input', BINARY_LIMIT, false, modelOptions) : undefined;
  sourceAcceptance(readInput, addMetadata, brief.acceptance.model, model, 'source-model');
  if (body) sourceAcceptance(readInput, addMetadata, brief.acceptance.body, body, 'source-action');
  else if (brief.acceptance.body) fail('The source-action decision requires a selected body action.');
  const recipe = addMetadata(brief.recipe), data = readInput(recipe);
  const residual = data?.schemaVersion === EXPRESSION_RECIPE;
  const recipeFields = ['schemaVersion', 'mode', 'rig', 'clock', 'frameRate', 'sources'];
  if (residual) recipeFields.push('expressionResidual');
  fields(data, recipeFields, [], 'native recipe');
  if ((!residual && data.schemaVersion !== RECIPE) || data.mode !== brief.mode) fail('Native recipe mode must bind the brief.');
  checkRecipeCapability?.(data.schemaVersion);
  const rules = residual ? expressionRules(data) : undefined;
  const selectedControls = rules && new Set(rules.flatMap(rule => [rule.channel, rule.closureChannel]));
  if (!Array.isArray(data.sources) || data.sources.length > (residual ? 3 : 16))
    fail('Performance recipe requires a bounded source-track list.');
  const trackRefs = data.sources.map(source => fields(source?.track, ['path', 'sha256'], [], 'source track identity'));
  const metadata = [data.rig, brief.direction].filter(Boolean);
  const physical = value => typeof value === 'string' && process.platform === 'win32' ? value.toLowerCase() : value;
  for (const ref of metadata) {
    if (trackRefs.some(track => physical(track.path) === physical(ref.path) || track.sha256 === ref.sha256))
      fail('A performance source track cannot also supply rig or direction metadata.');
  }
  const rig = addMetadata(data.rig);
  if (brief.direction) addMetadata(brief.direction);
  const sources = data.sources.map(source => registerTrack(root, selected, source, add, rights, brief.speechAncestry,
    { protectDialogue, selectedControls, readOnly, readInput }));
  const kinds = sources.map(source => source.kind);
  const required = { directed: ['authored'], generated: ['speech'], captured: ['capture'], hybrid: ['speech', 'capture'] }[brief.mode];
  if (required.some(kind => !kinds.includes(kind)) || kinds.some(kind => kind !== 'authored' && !required.includes(kind)))
    fail('The recipe source tracks must match the selected performance mode.');
  if (rules) requireExpressionOwnership(readInput, rig, data, rules, selectedControls, sources);
  if (brief.mode === 'directed' && (brief.audio || brief.capture)) fail('Directed mode takes authored controls without voice or performer video.');
  if (['generated', 'hybrid'].includes(brief.mode) && !brief.audio) fail('Generated and hybrid performance require an exact approved dialogue take.');
  let audio, revalidateVoice;
  if (brief.audio) {
    const { assertReadAuthority } = optionsFor(dialogueRef, { assertReadAuthority() {
      rights.verify();
      checkPlayback?.();
    } });
    const guardMetadata = dialogueMetadataGuard(root, dialogueRef, metadataRoles);
    const dialogue = admitDialogue(root, selected.task, brief.purpose, brief.audio, undefined, assertReadAuthority, ref => {
      scopedReadOptions?.(ref);
      guardMetadata(ref);
    });
    ({ handoff: audio, revalidateVoice } = dialogue);
    dialogue.registerReferences((ref, ...options) => (equal(ref, audio.output) ? addAuthorized : addMetadata)(ref, ...options));
    if (data.clock?.rate !== audio.playable.rate || data.clock?.length !== audio.playable.length) fail('Recipe clock differs from the admitted playable audio interval.');
  }
  speechAncestry(root, addMetadata, sources, brief.speechAncestry, audio, rights, add, { readOnly, readInput });
  if (brief.capture) fail('Use the protected capture command before initialization. The performance brief receives the authorized derived track.');
  const authoring = brief.authoring ? admitAuthoring(readInput, addMetadata, selected.task, brief.authoring, {
    clock: data.clock, audioSelection: brief.audio, model, body, rig
  }, rights) : undefined;
  const guardPolicy = ref => protectProducerMetadata(root, ref, dialogueRef, metadataRoles);
  const policyGuards = { beforeDiscoveredRead: guardPolicy, checkDiscovered: guardPolicy, scopedReadOptions, checkPlayback };
  const policy = collectPolicy(root, selected.task, brief, provider, addMetadata, observe, policyGuards);
  const revalidatePolicy = observe ? () => {
    // Engine discovery includes directory membership and paths absent at admission.
    const discoveries = [];
    const collectCurrent = collect(root, new Map());
    const current = collectPolicy(root, selected.task, brief, provider, (ref, kind, limit, discovered, options) => {
      guardPolicy(ref);
      return collectCurrent(ref, kind, limit, discovered, optionsFor(ref, options));
    }, observe, {
      ...policyGuards,
      readDiscovery(read) {
        const original = read();
        discoveries.push({ read, original });
        return original;
      }
    });
    if (!equal(current, policy)) fail('Performance source policy changed before receipt commitment.');
    function verifyDiscovery() {
      if (checkPlayback?.engineSelection) checkPlayback();
      for (const { read, original } of discoveries)
        if (!equal(read(), original)) fail('Engine discovery changed during receipt commitment.');
    }
    verifyDiscovery();
    return verifyDiscovery;
  } : undefined;
  const reviewInputs = { mode:brief.mode, model, body, rig, direction:brief.direction, clock:data.clock, frameRate:data.frameRate,
    tracks:sources.map(({ kind, ref }, index) => ({ kind, track:ref, timeMap:data.sources[index].timeMap })),
    expressionResidual:data.expressionResidual,
    dialogue:audio?.output, editable:authoring?.source, bodyClip:authoring?.bodyClip };
  return { briefRef, brief, recipe, recipeSchema: data.schemaVersion, reviewInputs, provider, budgets: budgets(brief.budgets), references,
    policy, authoring, revalidateVoice, revalidateRights: rights.verify, revalidatePolicy };
}

function authoringSubject({ model, body, bodyClip, source, rig }) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(runtime.canonical({ model, body, bodyClip, source, rig }))).digest('hex');
  return 'authoring-source/' + digest;
}

function admitAuthoring(readInput, add, task, selected, { clock, audioSelection, model, body, rig }, rights) {
  fields(selected, ['source', 'blender', 'authorization'], ['bodyClip', 'audio', 'correspondence'], 'Blender authoring selection');
  rights.observe(selected.authorization);
  const authorization = add(selected.authorization, 'rights');
  const grant = fields(readInput(authorization),
    ['schemaVersion', 'task', 'purpose', 'scope', 'source', 'expiresAt', 'authorized'], [], 'rig authoring grant');
  if (grant.schemaVersion !== 'bubo-performance-input-authorization/v1' || grant.task !== task
      || grant.purpose !== 'model-to-performance' || grant.scope !== 'rig-authoring' || grant.authorized !== true
      || !equal(grant.source, selected.source) || !currentExpiry(grant.expiresAt))
    fail('Rig authoring requires a current grant for the exact task and editable source.');
  rights.deadline(authorization, grant.expiresAt);
  if (path.extname(selected.source.path).toLowerCase() !== '.blend') fail('Rig authoring requires an approved editable Blender source.');
  const source = add(selected.source, 'input', BINARY_LIMIT, false, { assertReadAuthority: rights.verify });
  const blender = fields(selected.blender, ['path', 'sha256'], [], 'Blender executable');
  if (typeof blender.path !== 'string' || !path.isAbsolute(runtime.native(blender.path))
      || typeof blender.sha256 !== 'string' || !SHA.test(blender.sha256))
    fail('Select Blender using an exact absolute executable and SHA-256.');
  if (selected.bodyClip !== undefined && (typeof selected.bodyClip !== 'string' || !selected.bodyClip.trim()
      || selected.bodyClip.length > 128 || /[\u0000-\u001f\u007f]/.test(selected.bodyClip))) fail('Invalid exact body clip name.');
  if (audioSelection && !selected.audio) fail('Voice authoring requires the exact runtime audio binding in the brief.');
  if (selected.audio) {
    fields(selected.audio, ['assetId', 'playableStart', 'playableEnd'], [], 'runtime audio interval');
    ident(selected.audio.assetId, 'runtime audio asset');
    if (!audioSelection || selected.audio.playableStart !== '0' || selected.audio.playableEnd !== clock?.length)
      fail('Runtime audio must identify the same authorized take and exact playable interval.');
  }
  if (body && !selected.bodyClip) fail('Select the exact clip that corresponds to the reviewed body action.');
  if (selected.correspondence || body || selected.bodyClip || !equal(source, model)) {
    if (!selected.correspondence) fail('The editable rig or selected body clip requires exact reviewed Blender correspondence.');
    const ref = add(selected.correspondence, 'review');
    const receipt = fields(readInput(ref), ['schemaVersion', 'model', 'source', 'rig', 'reviewer', 'modelReview'],
      ['body', 'bodyClip'], 'editable asset correspondence');
    const admitted = { model, body, bodyClip: selected.bodyClip, source, rig };
    if (receipt.schemaVersion !== 'hephaera-performance-authoring-correspondence/v1'
        || !Object.entries(admitted).every(([name, value]) => equal(receipt[name], value))
        || typeof receipt.reviewer !== 'string' || !receipt.reviewer.trim())
      fail('Blender correspondence must bind the exact approved model, editable rig and selected body clip.');
    modelReview.requirePass(receipt.modelReview, authoringSubject(admitted), undefined, receipt.reviewer);
  }
  return { source, authorization, blender, bodyClip: selected.bodyClip, audio: selected.audio };
}

module.exports = { CACHE, ID, SHA, JSON_LIMIT, TRACK_LIMIT, BINARY_LIMIT, EXPRESSION_RECIPE, EXPRESSION_PROFILE, CALIBRATED_CONTACT,
  fail, equal, fields, ident, currentExpiry, rootDirectory,
  projectFile, identity, persistedIdentity, read, persistedRead, evidenceIdentity, readEvidence, locations, locationFromManifest, write, writeReleaseClaim, finishReleaseClaim,
  reconcileInterruptedWrite, writeProducerControl, settleProducerControl, collect, collectPolicy, budgets, admitAtCommit, observeReceiptEvidence,
  admitBrief, admitDialogue, protectProducerMetadata, protectProducerInventory, dialogueMetadataGuard, authoringSubject, importedSpeechSubject,
  readOnlyProducerOperation, withContactReadGuard, physicalReadOptions,
  observeFiles, observeAuthorizations };
