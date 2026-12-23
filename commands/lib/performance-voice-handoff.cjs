'use strict';

const voice = require('./voice-pipeline.cjs');
const media = require('./media-pipeline-state.cjs');
const engines = require('./engine-contract.cjs');
const modelReview = require('./model-review.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const runtime = require('./bubo-runtime.cjs');
const { boundedBytes } = require('./bubo-splat-adapter.cjs');
const { originalIdentity, readIdentity:readMediaIdentity, withEvidenceReadOptions } = require('./media-audio-evidence.cjs');
const { fields, persistedRead, persistedIdentity, equal, fail, JSON_LIMIT, BINARY_LIMIT, ident, projectFile, currentExpiry,
  observeFiles, physicalReadOptions, dialogueMetadataGuard, protectProducerInventory } = require('./performance-pipeline.cjs');

const TASKS = '.hephaera/.cache/tasks';
const SHA256 = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const VOICE_STATE = /^\.hephaera\/\.cache\/tasks\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/media\/voice\/[a-f0-9]{64}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/asset\.json$/;
const singleLink = { singleLink: true };
const playbackOwners = new WeakMap();
const voiceMetadataError = () => fail('Cannot establish VOICE ownership from malformed or incomplete managed state.');
const managedRecording = () => fail('VOICE-managed input requires the exact VOICE asset and current VOICE decisions. Select the VOICE route for reviewed speech output.');
const physicalKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

function storedPath(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes(':')
      || name.split('/').some(part => !part || part === '.' || part === '..')) voiceMetadataError();
  runtime.syntax(name);
  // Match identical bytes and path aliases consistently even across imported worktrees.
  return name.toLowerCase();
}

function storedReference(ref) {
  fields(ref, ['path', 'sha256'], [], 'VOICE ownership identity');
  if (typeof ref.sha256 !== 'string' || !SHA256.test(ref.sha256)) voiceMetadataError();
  return storedPath(ref.path);
}

function identityIndex() {
  const paths = new Set(), hashes = new Set();
  return {
    add(ref) { paths.add(storedReference(ref)); hashes.add(ref.sha256); },
    hasDigest: digest => hashes.has(digest),
    has(ref) {
      return typeof ref === 'string' ? paths.has(storedPath(ref))
        : paths.has(storedReference(ref)) || hashes.has(ref.sha256);
    }
  };
}

function matchesWavFile(expected, current) {
  return current.isFile() && current.nlink === 1n && current.dev === expected.dev && current.ino === expected.ino
    && current.birthtimeNs === expected.birthtimeNs && current.mode === expected.mode
    && current.size === expected.size && current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs;
}

function readWavDescriptor(root, name, maximumBytes, read, assertReadAuthority) {
  const file = projectFile(root, name);
  const options = physicalReadOptions(root, name, { assertReadAuthority });
  assertReadAuthority = options.assertReadAuthority;
  const expected = options.expectedFile ?? fs.lstatSync(file, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n)
    fail('VOICE WAV requires a regular single-link file to exclude private aliases.');
  if (expected.size < 1n || expected.size > BigInt(maximumBytes)) fail('VOICE WAV exceeds its byte bound or is empty.');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  assertReadAuthority();
  const fd = fs.openSync(file, flags);
  try {
    if (!matchesWavFile(expected, fs.fstatSync(fd, { bigint: true }))) fail('VOICE WAV changed before it could be read.');
    assertReadAuthority();
    const result = read(fd, Number(expected.size));
    assertReadAuthority();
    if (!matchesWavFile(expected, fs.fstatSync(fd, { bigint: true }))
        || !matchesWavFile(expected, fs.lstatSync(file, { bigint: true }))) fail('VOICE WAV changed while it was being read.');
    return result;
  } finally { fs.closeSync(fd); }
}

function hashWavDescriptor(fd, size, assertReadAuthority) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
  for (let offset = 0; offset < size;) {
    assertReadAuthority();
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (count < 1) fail('VOICE WAV was truncated while it was being read.');
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return hash.digest('hex');
}

function denyLinkedReference(root, ref) {
  if (ref == null) return;
  const file = projectFile(root, typeof ref === 'string' ? ref : ref.path);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isFile() && stat.nlink !== 1)
    fail('Performance evidence requires a single-link file to exclude private VOICE aliases.');
}

function voiceOwnership(root, recording, observe, { assertReadAuthority, scanAudio = true } = {}) {
  const managed = identityIndex(), protectedInputs = identityIndex(), declaredCloneInputs = identityIndex();
  const protectedFiles = new Map();
  const directories = new Set(), privateDirectories = new Set(), states = new Map(), stateRefs = [], cloneStates = [], currentOutputs = new Map();
  const publishedOutputs = new Map(), clonedOutputs = new Map();
  const clonedStates = new Set();
  const indexedConsent = new Map(), unindexedConsent = new Set();
  const pendingRoots = new Set();
  let entries = 0;
  function admitScanMetadata(ref) {
    observe?.(ref);
    if (declaredCloneInputs.has(ref) || protectedInputs.has(ref)) voiceMetadataError();
    denyLinkedReference(root, ref);
  }
  function* children(relative, optional) {
    observe?.(relative);
    const folder = projectFile(root, relative);
    let handle;
    try { handle = fs.opendirSync(folder); }
    catch (error) { if (optional && error.code === 'ENOENT') return; throw error; }
    try {
      let entry;
      while ((entry = handle.readSync()) !== null) {
        if (++entries > 65_536) fail('VOICE ownership scan exceeds its entry bound.');
        if (entry.isSymbolicLink()) voiceMetadataError();
        yield entry;
      }
    } finally { handle.closeSync(); }
  }
  function keepFiles(files, add, minimum = 1) {
    if (!Array.isArray(files) || files.length < minimum || files.length > 128) voiceMetadataError();
    for (const ref of files) add(ref);
  }
  function keepOutput(ref, recordedAt) {
    managed.add(ref);
    const name = physicalKey(ref.path);
    const time = Date.parse(recordedAt);
    if (!Number.isFinite(time)) voiceMetadataError();
    const previous = currentOutputs.get(name);
    if (!previous || previous.time < time) currentOutputs.set(name, { ref, time });
  }
  function keepTarget(target) {
    const directory = storedPath(target?.directory);
    if (!directory.startsWith('assets/')) voiceMetadataError();
    directories.add(directory);
  }
  for (const task of children(TASKS, true)) {
    if (!task.isDirectory()) continue;
    const voiceFolder = TASKS + '/' + task.name + '/media/voice';
    for (const asset of children(voiceFolder, true)) {
      if (!ID.test(task.name) || !asset.isDirectory() || !SHA256.test(asset.name)) voiceMetadataError();
      const assetFolder = voiceFolder + '/' + asset.name;
      for (const version of children(assetFolder, false)) {
        if (!version.isDirectory() || !ID.test(version.name)) voiceMetadataError();
        const stateFile = assetFolder + '/' + version.name + '/asset.json';
        const header = media.loadHeader({ root, stateFile, singleLink: true, scopeReadOptions: physicalReadOptions, guardMetadata: admitScanMetadata });
        if (header.asset.domain !== 'VOICE' || !voice.modalities.includes(header.asset.modality)) voiceMetadataError();
        stateRefs.push(header.identity);
        if (header.asset.modality === 'consented-cloning') {
          keepFiles(header.asset.references, ref => {
            if (media.isLifecycleHeaderPath(ref?.path))
              fail('Retained VOICE cloning input overlaps a managed lifecycle asset header.');
            declaredCloneInputs.add(ref);
          });
          cloneStates.push(header.asset);
        }
      }
    }
  }
  for (const asset of cloneStates) {
    // The immutable brief is VOICE metadata. Never dereference the source identities it declares.
    admitScanMetadata(asset.brief);
    const brief = voice.validateBrief(persistedRead(root, asset.brief, JSON_LIMIT, singleLink));
    if (brief.kind !== asset.modality) voiceMetadataError();
    const sizeFacts = new Map();
    if (asset.cloningReferenceSizes !== undefined) {
      if (!Array.isArray(asset.cloningReferenceSizes) || asset.cloningReferenceSizes.length > 128) voiceMetadataError();
      for (const fact of asset.cloningReferenceSizes) {
        const { path: name, sha256, bytes } = fields(fact, ['path', 'sha256', 'bytes'], [], 'retained VOICE reference size');
        if (sizeFacts.has(name) || !Number.isSafeInteger(bytes) || bytes < 0
            || !asset.references.some(item => equal(item, { path: name, sha256 }))) voiceMetadataError();
        sizeFacts.set(name, BigInt(bytes));
      }
    }
    const keepProtected = ref => {
      if (!asset.references.some(item => equal(item, ref))) voiceMetadataError();
      protectedInputs.add(ref);
      const key = ref.sha256;
      const extent = protectedFiles.get(key) ?? { verified: undefined, legacy: new Set(), uncertain: false };
      protectedFiles.set(key, extent);
      const verified = sizeFacts.get(ref.path);
      if (verified !== undefined) {
        if (extent.verified !== undefined && extent.verified !== verified) voiceMetadataError();
        extent.verified = verified;
        return;
      }
      if (extent.verified !== undefined) return;
      const stat = fs.lstatSync(projectFile(root, ref.path), { bigint: true, throwIfNoEntry: false });
      const recorded = Date.parse(asset.createdAt);
      if (stat?.isFile() && Number.isFinite(recorded)) {
        // A legacy timestamp records only whole milliseconds. Files changed
        // within that same millisecond cannot establish an original extent.
        const created = BigInt(recorded) * 1_000_000n;
        if (stat.mtimeNs < created && stat.ctimeNs < created) {
          extent.legacy.add(stat.size);
          return;
        }
      }
      extent.uncertain = true;
    };
    const sources = asset.cloningConsentSources;
    if (sources !== undefined && (!Array.isArray(sources) || sources.length !== brief.request.items.length)) voiceMetadataError();
    for (const [index, item] of brief.request.items.entries()) {
      for (const ref of Object.values(item.voice.reference)) keepProtected(originalIdentity(root, ref, brief.historicalRoot));
      const consent = originalIdentity(root, item.voice.reference.consent, brief.historicalRoot);
      // Consent coverage establishes a source relationship for one exact mapped
      // file. The case-folded deny index also protects aliases.
      const key = consent.path + ':' + consent.sha256;
      if (sources === undefined) {
        unindexedConsent.add(key);
        continue;
      }
      const source = fields(sources[index], ['itemId', 'consent', 'sourceEvidence'], [], 'retained native consent source');
      if (source.itemId !== item.id || !equal(source.consent, consent)) voiceMetadataError();
      const earlier = indexedConsent.get(key);
      if (earlier && !equal(earlier, source.sourceEvidence)) voiceMetadataError();
      indexedConsent.set(key, source.sourceEvidence);
      keepProtected(source.sourceEvidence);
    }
    keepProtected(brief.localUse);
    if (asset.cloningUse) keepProtected(asset.cloningUse.sourceEvidence);
  }
  const unresolvedConsent = [...unindexedConsent].some(key => !indexedConsent.has(key));
  // An exact declared protected digest can reject an offered recording before
  // the managed-output inventory needs to read any staging WAV bytes.
  if (recording && protectedInputs.has(recording)) managedRecording();
  // An unresolved consent source can occupy an event or promotion claim path.
  // Establish its custody before opening either kind of lifecycle record.
  if (unresolvedConsent) {
    const ownership = recording ? 'recording' : 'performance evidence';
    fail('Cannot establish ' + ownership + ' ownership for retained VOICE consent evidence. Validate a VOICE revision with the same exact consent to index its source.');
  }

  // Clone declarations can refer to an existing lifecycle event. Establish
  // the full protected set before opening any event in any state.
  for (const stateFile of stateRefs) {
    observe?.(path.posix.dirname(stateFile.path) + '/events');
    const state = media.load({ root, stateFile, singleLink: true, scopeReadOptions: physicalReadOptions, guardMetadata: admitScanMetadata });
    states.set(state.stateFile, state.identity.sha256);
    if (state.asset.modality === 'consented-cloning') clonedStates.add(state.stateFile);
    const runtimeReview = state.events.findLast(event => event.kind === 'review' && event.data.kind === 'runtime')?.data;
    const staging = storedPath(state.asset.stagingRoot);
    directories.add(staging);
    privateDirectories.add(staging);
    if (recording && !state.events.some(event => event.kind === 'candidate')) {
      const started = state.events.find(event => event.kind === 'dispatch-started');
      let output = state.asset.stagingRoot;
      if (started) {
        storedPath(started.data?.workspace);
        output = started.data.workspace + '/staging/voice/' + state.asset.nativeRequestId;
        if (!runtime.within(projectFile(root, state.asset.stagingRoot), projectFile(root, output))) voiceMetadataError();
      }
      pendingRoots.add(output);
    }
    for (const { kind, data, recordedAt } of state.events) {
      if (kind === 'candidate') keepFiles(data?.outputs, ref => {
        keepOutput(ref, recordedAt);
        if (state.asset.modality === 'consented-cloning') {
          const key = `${ref.path}:${ref.sha256}`, owners = clonedOutputs.get(key) ?? [];
          owners.push({ identity: state.identity, asset: state.asset, runtimeReview });
          clonedOutputs.set(key, owners);
        }
      });
      if (!kind.startsWith('promotion-')) continue;
      keepTarget(data?.target);
      keepFiles(data?.outputs, managed.add);
      if (kind === 'promotion-started') {
        const promotionStaging = storedPath(data.stagingDirectory);
        directories.add(promotionStaging);
        privateDirectories.add(promotionStaging);
      }
      if (kind === 'promotion-completed') {
        if (storedPath(data.runtimeDirectory) !== storedPath(data.target.directory)) voiceMetadataError();
        keepFiles(data.runtimeOutputs, ref => {
          keepOutput(ref, recordedAt);
          if (storedPath(path.posix.dirname(ref.path)) === storedPath(data.runtimeDirectory))
            publishedOutputs.set(storedPath(ref.path), { ref, time: Date.parse(recordedAt), owner: state.stateFile, promotion: data });
        });
      }
    }
  }

  let uncertainOutput = false;
  let unrecordedProtected = false;
  let ambiguousRecording = false;
  if (recording && scanAudio) {
    assertReadAuthority?.();
    const offered = fs.lstatSync(projectFile(root, recording.path), { bigint: true });
    function checkCurrent(stat) {
      if (!stat.isFile() || stat.size > BINARY_LIMIT) voiceMetadataError();
      if (stat.nlink !== 1n) fail('VOICE WAV requires a regular single-link file to exclude private aliases.');
      return stat.size > 0n && stat.size === offered.size;
    }
    for (const { ref, time } of currentOutputs.values()) {
      const file = projectFile(root, ref.path);
      let stat;
      try { stat = fs.lstatSync(file, { bigint: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.size > BINARY_LIMIT) voiceMetadataError();
      const recorded = BigInt(time) * 1_000_000n;
      const changed = stat.mtimeNs >= recorded || stat.ctimeNs >= recorded || stat.nlink !== 1n;
      if (protectedInputs.has(ref)) {
        if (changed && stat.size === offered.size) uncertainOutput = true;
        continue;
      }
      if (checkCurrent(stat) && changed) ambiguousRecording = true;
    }
    const scanned = new Set(), pending = [...pendingRoots];
    while (pending.length) {
      const directory = pending.pop(), key = physicalKey(directory);
      if (scanned.has(key)) continue;
      scanned.add(key);
      if (protectedInputs.has(directory)) { unrecordedProtected = true; continue; }
      for (const entry of children(directory, true)) {
        const name = directory + '/' + entry.name;
        if (entry.isDirectory()) { pending.push(name); continue; }
        if (!/\.wav$/i.test(entry.name) || currentOutputs.has(physicalKey(name))) continue;
        if (protectedInputs.has(name)) { unrecordedProtected = true; continue; }
        if (!entry.isFile()) voiceMetadataError();
        const stat = fs.lstatSync(projectFile(root, name), { bigint: true });
        if (checkCurrent(stat)) ambiguousRecording = true;
      }
    }
    assertReadAuthority?.();
  }
  const claims = '.hephaera/.cache/media-promotions/claims';
  for (const claimEntry of children(claims, true)) {
    if (!claimEntry.isFile() || !/^[a-f0-9]{64}\.json$/.test(claimEntry.name)) voiceMetadataError();
    const name = claims + '/' + claimEntry.name;
    admitScanMetadata(name);
    const claim = runtime.json(projectFile(root, name), JSON_LIMIT, physicalReadOptions(root, name, singleLink));
    const owner = storedReference(claim?.state);
    if (claim.schemaVersion !== 'hephaera-media-target-claim/v1'
        || !/^\.hephaera\/\.cache\/tasks\/[^/]+\/media\/(audio|music|voice)\/[^/]+\/[^/]+\/asset\.json$/.test(owner)) voiceMetadataError();
    if (!VOICE_STATE.test(claim.state.path)) {
      if (owner.includes('/media/voice/')) voiceMetadataError();
      continue;
    }
    if (states.get(claim.state.path) !== claim.state.sha256) voiceMetadataError();
    keepTarget(claim.target);
  }
  function assertNoProtected(ref) {
    if (ref == null) return;
    if (protectedInputs.has(ref)) fail('A protected VOICE cloning reference cannot be read by the performance workflow.');
  }

  function assertNoProtectedDigest(digest) {
    if (protectedInputs.hasDigest(digest)) fail('A protected VOICE cloning reference cannot be read by the performance workflow.');
  }

  function assertMetadata(ref) {
    assertNoProtected(ref);
    if (ref != null && managed.has(ref)) fail('A managed VOICE output cannot supply supporting metadata.');
    denyLinkedReference(root, ref);
    if (typeof ref !== 'string') return;
    const offered = fs.lstatSync(projectFile(root, ref), { bigint: true, throwIfNoEntry: false });
    if (!offered?.isFile()) return;
    for (const { verified, legacy, uncertain } of protectedFiles.values()) {
      if (verified === undefined && (uncertain || legacy.size !== 1))
        fail('A path-only metadata input could be a protected VOICE cloning reference. Verify the legacy reference sizes through an authorized VOICE revision: ' + ref);
      if (verified === offered.size || verified === undefined && legacy.has(offered.size))
        fail('A path-only metadata input could be a protected VOICE cloning reference. Use an exact metadata reference: ' + ref);
    }
    for (const { ref: output } of currentOutputs.values()) {
      const original = fs.lstatSync(projectFile(root, output.path), { bigint: true, throwIfNoEntry: false });
      if (original?.isFile() && original.size === offered.size)
        fail('A path-only metadata input could be a managed VOICE output. Use an exact metadata reference for this step.');
    }
  }

  function defaultVoiceStaging(name) {
    return /(?:^|\/)\.art-staging\/media\/voice\//.test(name) || /(?:^|\/)\.hephaera\/\.cache\/.+\/staging\/voice\//.test(name);
  }

  function assertUnmanaged(ref) {
    const name = storedReference(ref);
    if (defaultVoiceStaging(name) || managed.has(ref) || protectedInputs.has(ref)
        || [...directories].some(directory => name.startsWith(directory + '/'))) {
      managedRecording();
    }
    if (uncertainOutput) fail('Cannot establish recording ownership while a managed VOICE output has changed and is a protected cloning reference.');
    if (unrecordedProtected) fail('Cannot establish recording ownership while an unrecorded VOICE output is a protected cloning reference.');
    if (ambiguousRecording && name === storedPath(recording.path)) managedRecording();
    denyLinkedReference(root, ref);
  }

  function assertPlaybackFile(original, ref) {
    assertNoProtected(ref);
    denyLinkedReference(root, ref);
    if (equal(original, ref)) return;
    const name = storedReference(ref);
    if (defaultVoiceStaging(name) || [...privateDirectories].some(directory => name.startsWith(directory + '/'))) managedRecording();
    if (!managed.has(ref.path) && ![...directories].some(directory => name.startsWith(directory + '/'))) return;
    const published = publishedOutputs.get(name);
    if (!published || !equal(published.ref, ref)) managedRecording();
    const stat = fs.lstatSync(projectFile(root, ref.path), { bigint:true });
    const recorded = BigInt(published.time + 1) * 1_000_000n;
    if (!stat.isFile() || stat.mtimeNs >= recorded || stat.ctimeNs >= recorded) managedRecording();
  }

  function assertClonePlayback(original, playback, voiceState, requirePublication, dialogue) {
    const owners = clonedOutputs.get(`${original.path}:${original.sha256}`);
    if (voiceState && states.get(voiceState.path) !== voiceState.sha256)
      fail('The selected VOICE take state changed during runtime playback admission.');
    if (voiceState && !clonedStates.has(voiceState.path)) return;
    if (!owners && !clonedStates.has(voiceState?.path)) return;
    const owner = owners?.find(({ identity }) => equal(identity, voiceState));
    if (!owner) fail('Clone playback requires the exact selected VOICE state and staged take.');
    if (!requirePublication && equal(original, playback)) return;
    const publication = publishedOutputs.get(storedPath(playback.path));
    const review = owner.runtimeReview;
    const outputs = publication?.promotion.outputs;
    const entries = outputs && require('./media-pipeline-promotion.cjs').filesFor(publication.promotion);
    const index = entries?.findIndex(entry => equal(entry.source, original));
    if (!publication || publication.owner !== owner.identity.path || !equal(publication.ref, playback)
        || playback.sha256 !== original.sha256 || index === undefined || index < 0
        || entries[index].destination !== playback.path || !equal(publication.promotion.runtimeOutputs?.[index], playback)
        || review?.verdict !== 'accepted' || review.assetSha256 !== publication.promotion.assetSha256)
      fail('Publishing an animated clone requires the exact published VOICE output and a current VOICE runtime disclosure review.');
    assertPlaybackFile(original, playback);
    observe?.(playback);
    const guardProducerRole = dialogueMetadataGuard(root, original, { readOnly: true });
    const metadata = new Map();
    function admitMetadata(ref) {
      assertDialogueMetadata(ref, original);
      assertMetadata(ref);
      guardProducerRole(ref);
      observe?.(ref);
      if (typeof ref !== 'string') metadata.set(ref.path, ref);
    }
    function readMetadata(ref) {
      admitMetadata(ref);
      return persistedRead(root, ref, JSON_LIMIT, { ...singleLink, assertReadAuthority });
    }
    function readSupporting(ref) {
      admitMetadata(ref);
      return readMediaIdentity(root, ref, physicalReadOptions(root, ref, { ...singleLink, assertReadAuthority }));
    }
    const { selection, task, purpose } = dialogue ?? {};
    if (selection?.kind !== 'VOICE' || !equal(selection.state, voiceState) || !equal(selection.output, original)
        || !task || !purpose) fail('Published clone playback requires the exact receiving task, purpose and VOICE take.');
    const { references:privateUse, publicUse, requireCurrentGrant, verifyDeadline:verifyPrivateDeadline } =
      grantFor(root, task, purpose, selection, admitMetadata, assertReadAuthority, true);
    if (!publicUse?.path?.startsWith(TASKS + '/' + task + '/'))
      fail('Published clone playback requires a separate public-use authorization inside the active performance task.');
    const publicGrant = fields(readMetadata(publicUse), ['schemaVersion', 'task', 'purpose', 'take', 'publishedFile', 'allowed',
      'expiresAt', 'evidence'], [], 'clone public-use authorization');
    if (publicGrant.schemaVersion !== 'hephaera-performance-clone-distribution/v1' || publicGrant.task !== task
        || publicGrant.purpose !== purpose || !equal(publicGrant.take, { state:voiceState, output:original })
        || !equal(publicGrant.publishedFile, playback) || publicGrant.allowed !== true || !currentExpiry(publicGrant.expiresAt)
        || publicGrant.evidence?.path === publicUse.path
        || privateUse.some(({ file }) => runtime.samePath(file.path, publicGrant.evidence?.path || '')
          || file.sha256 === publicGrant.evidence?.sha256))
      fail('Clone public-use authorization must cover the exact receiving task, purpose, VOICE take and published WAV.');
    readSupporting(publicGrant.evidence);
    const brief = voice.validateBrief(readMetadata(owner.asset.brief));
    const projection = cloneProjection(root, owner.asset, brief);
    projection.verify();
    const evidence = readMetadata(review.evidence);
    if (evidence.kind !== 'runtime' || evidence.verdict !== 'accepted' || evidence.assetSha256 !== review.assetSha256
        || !equal(evidence.sourceEvidence, review.sourceEvidence) || !equal(evidence.outputs, outputs)
        || !equal(evidence.target, publication.promotion.target)
        || ![evidence.rightsEvidence, evidence.targetEvidence, evidence.disclosureEvidence]
          .every(expected => review.references?.some(ref => equal(ref, expected))))
      fail('The retained VOICE runtime decision no longer binds this clone publication.');
    modelReview.requirePass(readMetadata(review.sourceEvidence), media.mediaReviewSubject('VOICE', evidence), undefined, evidence.reviewer);
    const release = fields(readMetadata(publication.promotion.authorization),
      ['schemaVersion', 'authorized', 'assetSha256', 'outputs', 'target', 'authorizedBy', 'reason', 'sourceEvidence'], [],
      'VOICE clone promotion authorization');
    if (release.schemaVersion !== 'hephaera-media-promotion/v1' || release.authorized !== true
        || release.assetSha256 !== review.assetSha256 || !equal(release.outputs, outputs)
        || !equal(release.target, evidence.target) || !equal(release.sourceEvidence, publication.promotion.sourceEvidence))
      fail('The current VOICE promotion authorization no longer authorizes this clone publication.');
    readSupporting(release.sourceEvidence);
    observe?.('ENGINE.md');
    const discoveries = [];
    const engineSelection = engines.resolveForReceiving(root, file => {
      const name = path.relative(root, file).split(path.sep).join('/');
      admitMetadata(name);
      const expectedFile = fs.lstatSync(projectFile(root, name), { bigint:true });
      const bytes = boundedBytes(file, JSON_LIMIT, undefined,
        physicalReadOptions(root, name, { ...singleLink, assertReadAuthority, expectedFile }));
      metadata.set(name, { path:name, sha256:createHash('sha256').update(bytes).digest('hex') });
      return bytes;
    }, read => {
      const original = read();
      discoveries.push({ read, original });
      return original;
    });
    const currentEngine = media.engineIdentityForSelection(engineSelection);
    voice.validateRetainedCloneRuntimeReview(evidence, { root, state:{ asset:owner.asset }, brief, candidate:{ outputs },
      status:{ assetSha256:review.assetSha256 } }, { currentEngine, readEvidence:(_root, ref) => ({ value:readMetadata(ref) }),
      readSupporting:(_root, ref) => readSupporting(ref) });
    function verify() {
      requireCurrentGrant();
      projection.verify();
      protectProducerInventory(root, [...metadata.values()], { dialogue:original, readOnly:true });
    }
    function verifyDiscovery() {
      for (const { read, original } of discoveries)
        if (!equal(read(), original)) fail('VOICE engine discovery changed during playback admission.');
    }
    function verifyDeadlines() {
      verifyPrivateDeadline();
      if (!currentExpiry(publicGrant.expiresAt)) fail('Clone public-use authorization expired during playback admission.');
    }
    return { verify, verifyDiscovery, verifyDeadlines, engineSelection, distribution:publicUse };
  }
  return { assertNoProtected, assertNoProtectedDigest, assertMetadata, assertUnmanaged, assertPlaybackFile, assertClonePlayback };
}

function assertNoProtectedVoiceIdentity(root, ref) {
  if (ref != null) voiceOwnership(root).assertNoProtected(ref);
}

function assertNoProtectedVoiceReference(root, ref) {
  assertNoProtectedVoiceIdentity(root, ref);
  denyLinkedReference(root, ref);
}

function assertNoManagedVoiceMetadata(root, ref) {
  if (ref != null) voiceOwnership(root, undefined, undefined, { scanAudio: false }).assertMetadata(ref);
}

function assertNoManagedVoiceInventory(root, refs) {
  const { assertMetadata } = voiceOwnership(root, undefined, undefined, { scanAudio: false });
  for (const ref of refs) assertMetadata(ref);
}

function assertNoProtectedVoiceReferences(root, refs) {
  const { assertNoProtected } = voiceOwnership(root);
  for (const ref of refs) {
    assertNoProtected(ref);
    denyLinkedReference(root, ref);
  }
}

function observeVoiceCustody(root, refs) {
  const evidence = observeFiles(root, 'VOICE ownership changed during receipt commitment:');
  const { assertNoProtected } = voiceOwnership(root, undefined, evidence.observe);
  for (const ref of refs) {
    assertNoProtected(ref);
    denyLinkedReference(root, ref);
  }
  evidence.verify();
  return evidence.verify;
}

function observePlaybackVoiceCustody(root, original, playback, { voiceState, requirePublication = false, dialogue } = {}) {
  const evidence = observeFiles(root, 'VOICE playback custody changed during runtime observation:');
  evidence.observe(playback);
  const { assertPlaybackFile, assertClonePlayback } = voiceOwnership(root, undefined, evidence.observe,
    { assertReadAuthority: evidence.verify });
  const clone = assertClonePlayback(original, playback, voiceState, requirePublication, dialogue);
  assertPlaybackFile(original, playback);
  let verifyDiscovery = clone?.verifyDiscovery;
  function recheck() {
    clone?.verifyDeadlines();
    evidence.verify();
    if (clone) {
      clone.verify();
      verifyDiscovery();
      evidence.verify();
      clone.verifyDeadlines();
    }
  }
  recheck();
  if (clone) {
    recheck.cloneDistribution = clone.distribution;
    recheck.engineSelection = clone.engineSelection;
    const owner = { root, original, playback, voiceState, task:dialogue.task, purpose:dialogue.purpose,
      distribution:clone.distribution, engine:clone.engineSelection };
    playbackOwners.set(recheck, owner);
    recheck.followEngineDiscovery = fresh => {
      if (fresh === recheck || !equal(playbackOwners.get(fresh), owner))
        fail('The guarded VOICE playback or engine selection changed during publication.');
      fresh();
      // Publication has verified its exact new layout. Keep the original file
      // custody and roles while also checking the freshly admitted discovery.
      verifyDiscovery = fresh;
    };
  }
  return recheck;
}

function assertNoProtectedVoiceDigest(root, digest) {
  voiceOwnership(root).assertNoProtectedDigest(digest);
}

function guardPresetReferences(assertNoProtected, value, historicalRoot) {
  let seen = 0;
  function visit(node, depth = 0) {
    if (++seen > 150_000 || depth > 32) voiceMetadataError();
    if (!node || typeof node !== 'object') return;
    if (typeof node.path === 'string') {
      const declared = Object.hasOwn(node, 'sha256');
      const ref = path => declared ? { path, sha256: node.sha256 } : path;
      assertNoProtected(ref(node.path));
      if (historicalRoot) assertNoProtected(ref(historicalRoot + '/' + node.path));
    }
    for (const child of Object.values(node)) visit(child, depth + 1);
  }
  visit(value);
}

function guardPresetValidation(root, assertNoProtected, guardMetadata, guardInventory, brief, candidate, readOptions, declaration = () => false) {
  const { historicalRoot } = brief;
  const check = value => guardPresetReferences(ref => { if (!declaration(ref)) guardMetadata(ref); }, value, historicalRoot);
  function guardedMetadata(ref, maximum = JSON_LIMIT, providerManifest = false) {
    guardMetadata(ref);
    const value = persistedRead(root, ref, maximum, readOptions);
    if (providerManifest && value.schemaVersion === 'bubo-media-manifest/v1' && Array.isArray(value.outputs)) {
      const { outputs, ...metadata } = value;
      check(metadata);
      for (const { path, sha256, ...description } of outputs) {
        guardPresetReferences(guardInventory, { path, sha256 }, historicalRoot);
        check(description);
      }
    } else check(value);
    return value;
  }
  check(brief);
  guardMetadata(brief.request?.rights);
  if (brief.provider !== 'LOCAL') return;
  const installation = guardedMetadata(brief.request.installation, 32 * JSON_LIMIT);
  if (!Array.isArray(installation.licenses) || installation.licenses.length < 1 || installation.licenses.length > 16)
    voiceMetadataError();
  for (const license of installation.licenses) guardedMetadata(originalIdentity(root, license, historicalRoot));
  for (const manifest of candidate.manifests || [candidate.manifest]) {
    const parameters = guardedMetadata(manifest).generation?.parameters;
    if (!parameters) voiceMetadataError();
    const native = guardedMetadata(parameters.nativeManifest, JSON_LIMIT, true);
    const recorded = guardedMetadata(parameters.sourceRequest);
    if (native.acceptanceClaim) {
      assertNoProtected(native.acceptanceClaim);
      if (historicalRoot) assertNoProtected(historicalRoot + '/' + native.acceptanceClaim);
    }
    if (recorded.acceptance?.kind === 'revision') {
      const approval = guardedMetadata(originalIdentity(root, recorded.acceptance.approval, historicalRoot));
      const prior = approval.sharedStateRoot + '/acceptance/' + recorded.acceptance.case + '/candidate.json';
      assertNoProtected(prior);
      if (historicalRoot) assertNoProtected(historicalRoot + '/' + prior);
    }
  }
}

function grantFor(root, task, purpose, audio, unmanaged, assertReadAuthority, isClone = false) {
  const observation = observeFiles(root, 'Dialogue-use authorization or supporting evidence changed during handoff.');
  assertDialogueMetadata(audio.authorization, audio.output);
  unmanaged(audio.authorization);
  observation.observe(audio.authorization);
  const readOptions = { ...singleLink, assertReadAuthority };
  const ref = persistedIdentity(root, audio.authorization, JSON_LIMIT, readOptions);
  const grant = fields(persistedRead(root, ref, JSON_LIMIT, readOptions), ['schemaVersion', 'task', 'purpose', 'take', 'allowed', 'evidence'],
    isClone ? ['expiresAt', 'scope', 'publicUse'] : ['expiresAt'], 'speech-use grant');
  const expected = audio.kind === 'VOICE'
    ? { state: audio.state, output: audio.output }
    : { output: audio.output, playable: audio.playable, language: audio.language };
  if (grant.schemaVersion !== 'hephaera-performance-dialogue-use/v1' || grant.task !== task || grant.purpose !== purpose
      || grant.allowed !== true || !equal(grant.take, expected) || grant.evidence?.path === ref.path
      || isClone && (grant.scope !== 'cloned-output-facial-performance' || grant.expiresAt === undefined)
      || grant.expiresAt !== undefined && !currentExpiry(grant.expiresAt)) {
    fail(isClone ? 'Dialogue-use grant must be current and explicitly authorize this exact cloned output for facial performance.'
      : 'Dialogue-use grant must be current and name the exact performance task, purpose and take.');
  }
  assertDialogueMetadata(grant.evidence, audio.output);
  unmanaged(grant.evidence);
  observation.observe(grant.evidence);
  const references = [ref, persistedIdentity(root, grant.evidence, JSON_LIMIT, readOptions)]
    .map(file => ({ file, kind: 'rights', limit: JSON_LIMIT }));
  function verifyDeadline() {
    if (grant.expiresAt !== undefined && !currentExpiry(grant.expiresAt)) fail('Dialogue-use grant expired during handoff.');
  }
  function requireCurrentGrant() {
    observation.verify();
    verifyDeadline();
  }
  return { references, requireCurrentGrant, verifyDeadline, publicUse:grant.publicUse };
}

function assertDialogueMetadata(ref, output) {
  const name = typeof ref === 'string' ? ref : ref?.path;
  const audioPath = typeof name === 'string' && (/\.wav$/i.test(name)
    || typeof output?.path === 'string' && physicalKey(name) === physicalKey(output.path));
  if (audioPath || typeof output?.sha256 === 'string' && output.sha256 === ref?.sha256)
    fail('Dialogue audio cannot supply authorization or supporting metadata.');
}

function validatePlayableClock(value) {
  fields(value, ['rate', 'length'], [], 'playable sample clock');
  if (!Number.isInteger(value.rate) || value.rate < 8000 || value.rate > 192000
      || typeof value.length !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value.length)
      || BigInt(value.length) > 9223372036854775807n) fail('The playable sample clock is invalid.');
  return value;
}

function verifyWavClock(root, output, clock, maximumBytes, assertReadAuthority) {
  return readWavDescriptor(root, output.path, maximumBytes, (fd, byteLength) => {
    if (hashWavDescriptor(fd, byteLength, assertReadAuthority) !== output.sha256) fail('Performance input changed: ' + output.path);
    const readAt = (position, length) => {
      const bytes = Buffer.alloc(length);
      assertReadAuthority();
      if (fs.readSync(fd, bytes, 0, length, position) !== length) fail('Truncated WAV chunk.');
      return bytes;
    };
    const header = readAt(0, 12), end = header.readUInt32LE(4) + 8;
    if (header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8, 12) !== 'WAVE'
        || end !== byteLength) fail('Approved recording requires a complete RIFF/WAVE file.');
    let dataBytes, dataStart, format;
    let offset = 12;
    for (let chunks = 0; offset < end; chunks++) {
      if (chunks >= 1024 || end - offset < 8) fail('WAV chunk layout exceeds its bound.');
      const chunk = readAt(offset, 8), size = chunk.readUInt32LE(4), start = offset + 8;
      offset = start + size + (size % 2);
      if (offset > end) fail('WAV data extends outside its container.');
      const id = chunk.toString('latin1', 0, 4);
      if (id === 'fmt ') {
        if (format || size < 16) fail('WAV needs one complete format chunk.');
        format = readAt(start, 16);
      }
      if (id === 'data') {
        if (!format) fail('WAV format must precede sample data.');
        if (dataBytes !== undefined) fail('WAV needs one complete data chunk.');
        dataBytes = size;
        dataStart = start;
      }
    }
    if (!format || !dataBytes) fail('Approved WAV is missing a format or data chunk.');
    const tag = format.readUInt16LE(0), channels = format.readUInt16LE(2), rate = format.readUInt32LE(4);
    const alignment = format.readUInt16LE(12), bits = format.readUInt16LE(14);
    if (!((tag === 1 && [8, 16, 24, 32].includes(bits)) || (tag === 3 && bits === 32)) || ![1, 2].includes(channels)
        || alignment !== channels * bits / 8 || format.readUInt32LE(8) !== rate * alignment || dataBytes % alignment)
      fail('Approved WAV needs valid mono or stereo PCM or FLOAT samples.');
    if (rate !== clock.rate || String(dataBytes / alignment) !== clock.length)
      fail('Approved playable clock differs from the actual WAV sample count or rate.');
    if (tag === 3) {
      const buffer = Buffer.alloc(Math.min(dataBytes, 65536));
      for (let index = 0; index < dataBytes; index += buffer.length) {
        const length = Math.min(buffer.length, dataBytes - index);
        assertReadAuthority();
        if (fs.readSync(fd, buffer, 0, length, dataStart + index) !== length) fail('Truncated FLOAT WAV data.');
        for (let sample = 0; sample < length; sample += 4) {
          if (!Number.isFinite(buffer.readFloatLE(sample))) fail('FLOAT WAV contains a non-finite sample.');
        }
      }
    }
    return output;
  }, assertReadAuthority);
}

function recorded(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences) {
  fields(audio, ['kind', 'output', 'language', 'playable', 'authorization'], [], 'recorded dialogue');
  const { assertUnmanaged: unmanaged } = voiceOwnership(root, audio.output, undefined, { scanAudio: false });
  unmanaged(audio.output);
  const { references, requireCurrentGrant } = grantFor(root, task, purpose, audio, ref => {
    guardMetadata?.(ref);
    unmanaged(ref);
  }, verifyScope);
  if (!audio.output.path.endsWith('.wav')) fail('Recorded dialogue must point to an exact approved WAV.');
  const clock = validatePlayableClock(audio.playable);
  verifyClock?.(clock);
  const handoffReferences = [...references, { file: audio.output, kind: 'input', limit: maximumBytes }];
  verifyReferences?.(handoffReferences);
  const take = observeFiles(root, 'Approved recording changed during dialogue admission.');
  take.observe(audio.output);
  function assertReadAuthority() {
    take.verify();
    requireCurrentGrant();
    verifyScope?.();
  }
  function verifyUnmanaged() {
    assertReadAuthority();
    const { assertUnmanaged: stillUnmanaged } = voiceOwnership(root, audio.output, undefined, { assertReadAuthority });
    stillUnmanaged(audio.output);
    for (const { file } of references) stillUnmanaged(file);
    assertReadAuthority();
  }
  verifyUnmanaged();
  const output = verifyWavClock(root, audio.output, clock, maximumBytes, assertReadAuthority);
  verifyUnmanaged();
  const handoff = { schemaVersion: 'hephaera-performance-voice-handoff/v1', kind: 'recording', output,
    language: ident(audio.language, 'language'), playable: clock, references: handoffReferences };
  return { handoff, eventHeadSha256: null, verify: assertReadAuthority, assertReadAuthority };
}

function cloneProjection(root, asset, brief) {
  if (asset.cloningUse === undefined)
    fail('This legacy VOICE take lacks a retained clone consent projection. Use an authorized VOICE revision and reimport the exact rendered candidate.');
  const value = fields(asset.cloningUse, ['task', 'purpose', 'scope', 'sourceEvidence', 'files'], [], 'retained VOICE clone use');
  if (value.scope !== 'local-voice-cloning' || value.purpose !== brief.purpose || !ID.test(value.task)
      || !Array.isArray(value.files) || !Array.isArray(asset.cloningConsentSources)
      || asset.cloningConsentSources.length !== brief.request.items.length)
    fail('VOICE clone output requires its retained production consent projection.');
  const expected = new Map(), historical = new Map();
  const declare = ref => {
    const previous = expected.get(ref.path);
    if (previous && !equal(previous, ref)) voiceMetadataError();
    expected.set(ref.path, ref);
  };
  declare(brief.localUse);
  declare(value.sourceEvidence);
  for (const [index, item] of brief.request.items.entries()) {
    const source = asset.cloningConsentSources[index];
    if (source.itemId !== item.id || !equal(source.consent, originalIdentity(root, item.voice.reference.consent, brief.historicalRoot)))
      voiceMetadataError();
    declare(source.sourceEvidence);
    for (const ref of Object.values(item.voice.reference)) {
      const mapped = originalIdentity(root, ref, brief.historicalRoot);
      declare(mapped);
      historical.set(ref.path, ref);
    }
  }
  if (value.files.length !== expected.size) voiceMetadataError();
  const facts = new Map();
  for (const fact of value.files) {
    const { path: name, sha256, stamp } = fields(fact, ['path', 'sha256', 'stamp'], [], 'retained VOICE clone authority identity');
    const ref = { path: name, sha256 };
    if (facts.has(name) || !equal(ref, expected.get(name)) || !asset.references.some(item => equal(item, ref))
        || !Array.isArray(stamp) || stamp.length !== 8 || stamp.some(part => typeof part !== 'string' || !/^\d+$/.test(part)))
      voiceMetadataError();
    facts.set(name, stamp);
  }
  function verify() {
    for (const [name, stamp] of facts) {
      const stat = fs.lstatSync(projectFile(root, name), { bigint: true, throwIfNoEntry: false });
      if (!stat?.isFile() || !equal(media.referenceStamp(stat), stamp))
        fail('The retained VOICE clone authority changed or was withdrawn.');
    }
  }
  const admits = ref => Boolean(ref && equal(expected.get(ref.path), ref));
  return { verify, admits, declaration: ref => admits(ref) || Boolean(ref && equal(historical.get(ref.path), ref)), value };
}

function voiceOutput(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences) {
  fields(audio, ['kind', 'state', 'output', 'authorization'], [], 'VOICE take selection');
  if (!VOICE_STATE.test(audio.state?.path || '')) fail('Select the exact task-owned VOICE asset state.');
  const { assertNoProtected: denyDeclared, assertMetadata: denyManagedMetadata } = voiceOwnership(root);
  const guarded = new Map();
  const assertNoProtected = ref => {
    guardMetadata?.(ref);
    denyDeclared(ref);
    denyLinkedReference(root, ref);
    if (ref != null) guarded.set(typeof ref === 'string' ? ref : ref.path + ':' + ref.sha256, ref);
  };
  const approval = observeFiles(root, 'The VOICE approval evidence changed during handoff.');
  function observeApproval(ref) {
    guardOutputMetadata(ref);
    approval.observe(ref);
  }
  function selectedMetadata(ref, maximum = JSON_LIMIT) {
    if (typeof ref === 'string') fail('The selected VOICE take has stale evidence.');
    observeApproval(ref);
    return persistedRead(root, ref, maximum, readOptions);
  }
  assertNoProtected(audio.state);
  const stateRef = persistedIdentity(root, audio.state, JSON_LIMIT, { ...singleLink, assertReadAuthority: verifyScope });
  const changed = () => fail('The VOICE lifecycle changed during handoff. Verify the current technical and content decisions.');
  const snapshot = observeFiles(root, 'The VOICE lifecycle changed during handoff.');
  const eventFolder = path.posix.dirname(stateRef.path) + '/events';
  snapshot.observe(eventFolder);
  const lifecycle = { root, stateFile: stateRef, singleLink: true, bindEventHead: true, scopeReadOptions: physicalReadOptions,
    guardMetadata(ref) {
      assertNoProtected(ref);
      snapshot.observe(ref);
    }, guardReference: assertNoProtected, assertReadAuthority: verifyScope };
  const state = media.load(lifecycle);
  const voiceOutputs = state.events.flatMap(({ kind, data }) => kind === 'candidate' ? data.outputs
    : kind === 'promotion-completed' ? data.runtimeOutputs || [] : []);
  const declaredOutput = ref => voiceOutputs.some(output => equal(ref, output));
  function guardOutputMetadata(ref) {
    assertDialogueMetadata(ref, audio.output);
    const name = typeof ref === 'string' ? ref : ref?.path;
    if (voiceOutputs.some(output => typeof name === 'string' && physicalKey(name) === physicalKey(output.path)
        || typeof ref?.sha256 === 'string' && ref.sha256 === output.sha256))
      fail('A VOICE audio output cannot supply supporting metadata.');
    denyManagedMetadata(ref);
    assertNoProtected(ref);
  }
  function guardOutputInventory(ref) {
    denyDeclared(ref);
    denyLinkedReference(root, ref);
  }
  const nextEvent = eventFolder + '/' + String(state.events.length + 1).padStart(6, '0') + '.json';
  if (state.asset.domain !== 'VOICE') fail('The selected state is not a VOICE asset.');
  if (!voice.modalities.includes(state.asset.modality)) fail('The selected state is not a supported VOICE asset.');
  let clone;
  if (state.asset.modality === 'consented-cloning') {
    const { references, requireCurrentGrant } = grantFor(root, task, purpose, audio, guardOutputMetadata, verifyScope, true);
    // The brief already belongs to guarded VOICE state. Read declarations only.
    guardOutputMetadata(state.asset.brief);
    snapshot.observe(state.asset.brief);
    const cloneBrief = voice.validateBrief(persistedRead(root, state.asset.brief, JSON_LIMIT, { ...singleLink,
      assertReadAuthority() { requireCurrentGrant(); verifyScope?.(); snapshot.verify(); } }));
    if (cloneBrief.kind !== state.asset.modality) voiceMetadataError();
    clone = { ...cloneProjection(root, state.asset, cloneBrief), references, requireCurrentGrant };
    clone.verify();
  }
  guardOutputInventory(audio.output);
  for (const ref of [state.asset.brief, state.asset.selection?.contract ?? 'VOICE.md',
    state.asset.selection?.media ?? 'MEDIA.md']) guardOutputMetadata(ref);
  const guardDeclaration = ref => { if (!clone?.declaration(ref)) guardOutputMetadata(ref); };
  guardPresetReferences(guardDeclaration, state.asset);
  for (const event of state.events) {
    if (event.kind === 'candidate') {
      const { outputs, ...metadata } = event.data;
      guardPresetReferences(guardOutputInventory, outputs);
      guardPresetReferences(guardDeclaration, metadata);
    } else if (event.kind.startsWith('promotion-')) {
      const { outputs, runtimeOutputs, ...metadata } = event.data;
      guardPresetReferences(guardOutputInventory, outputs);
      guardPresetReferences(guardOutputInventory, runtimeOutputs);
      guardPresetReferences(guardDeclaration, metadata);
    } else if (event.kind === 'technical' || event.kind === 'review') {
      const { references, ...metadata } = event.data;
      guardPresetReferences(guardDeclaration, metadata);
      // This flat lifecycle index retains identities from both report roles.
      // The typed report checks below still distinguish the output arrays.
      for (const ref of references ?? []) (declaredOutput(ref) ? guardOutputInventory : guardDeclaration)(ref);
    } else guardPresetReferences(guardDeclaration, event);
  }
  const { references, requireCurrentGrant } = clone ?? grantFor(root, task, purpose, audio, guardOutputMetadata, verifyScope);
  const selectedVoiceMaximumBytes = maximumBytes;
  const extent = fs.lstatSync(projectFile(root, audio.output.path), { bigint: true });
  if (!extent.isFile() || extent.size < 1n || extent.size > BigInt(selectedVoiceMaximumBytes))
    fail('VOICE WAV exceeds its byte bound or is empty.');
  snapshot.observe(audio.output);
  function assertReadAuthority() {
    requireCurrentGrant();
    clone?.verify();
    approval.verify();
    snapshot.verify();
    if (fs.existsSync(projectFile(root, nextEvent))) changed();
    verifyScope?.();
  }
  const readOptions = { ...singleLink, assertReadAuthority };
  const brief = selectedMetadata(state.asset.brief);
  if (brief.kind !== state.asset.modality) fail('The selected VOICE brief differs from the state modality.');
  const latest = (kind, select = () => true) => [...state.events].reverse().find(event => event.kind === kind && select(event.data))?.data;
  const candidate = latest('candidate');
  const technicalEvent = latest('technical');
  const contentEvent = latest('review', data => data.kind === 'content');
  if (candidate && !candidate.outputs.some(output => equal(output, audio.output))) {
    if (candidate.outputs.some(output => output.path === audio.output.path)) fail('The selected VOICE take has stale evidence.');
    fail('The selected file is not an exact reviewed output of this VOICE take.');
  }
  if (!candidate || technicalEvent?.status !== 'passed' || contentEvent?.verdict !== 'accepted')
    fail('Current VOICE technical and independent content decisions are required.');
  const technical = selectedMetadata(technicalEvent.evidence);
  const content = selectedMetadata(contentEvent.evidence);
  const { measurements, outputs: technicalOutputs, ...technicalMetadata } = technical;
  const { outputs: reviewedOutputs, ...contentMetadata } = content;
  guardPresetReferences(ref => { if (!clone?.declaration(ref)) guardOutputInventory(ref); }, measurements, brief.historicalRoot);
  guardPresetReferences(guardOutputInventory, technicalOutputs, brief.historicalRoot);
  guardPresetReferences(guardOutputInventory, reviewedOutputs, brief.historicalRoot);
  guardPresetReferences(guardDeclaration, technicalMetadata, brief.historicalRoot);
  guardPresetReferences(guardOutputMetadata, contentMetadata, brief.historicalRoot);
  guardPresetValidation(root, assertNoProtected, guardOutputMetadata, guardOutputInventory, brief, candidate, readOptions, clone?.declaration);
  // The current technical validator verifies and compares this exact reference
  // list, including the native timing evidence used to derive the samples.
  if (!Array.isArray(technical.references)) voiceMetadataError();
  for (const ref of technical.references) observeApproval(ref);
  observeApproval(content.sourceEvidence);
  if (!equal(content.sourceEvidence, contentEvent.sourceEvidence)) fail('VOICE review source identity differs from the retained decision.');
  modelReview.requirePass(selectedMetadata(content.sourceEvidence), media.mediaReviewSubject('VOICE', content), undefined, content.reviewer);
  function reviewedMeasurement() {
    const hits = Array.isArray(measurements) ? measurements.filter(item => item?.path === audio.output.path && item.sha256 === audio.output.sha256) : [];
    if (hits.length !== 1) fail('The selected VOICE output lacks a unique reviewed measurement.');
    const measurement = hits[0];
    return { measurement, clock: validatePlayableClock({ rate: measurement.sampleRate, length: String(measurement.frames) }) };
  }
  const admissionMeasurement = verifyClock === undefined ? undefined : reviewedMeasurement();
  if (admissionMeasurement) verifyClock(admissionMeasurement.clock);
  const mediaRefs = [stateRef, state.asset.brief, technicalEvent.evidence, contentEvent.evidence, content.sourceEvidence];
  const handoffReferences = [...references, ...mediaRefs.map(file => ({ file, kind: 'review', limit: JSON_LIMIT })),
    { file: audio.output, kind: 'input', limit: maximumBytes }];
  verifyReferences?.(handoffReferences);
  assertReadAuthority();
  const selectedVoiceOutput = audio.output;
  const status = media.statusFromState(state, { ...lifecycle, assertReadAuthority, selectedVoiceOutput, selectedVoiceMaximumBytes,
    retainedCloneReferences: clone?.admits,
    guardReference: (ref, inventory) => (inventory ? guardOutputInventory : guardOutputMetadata)(ref) });
  assertReadAuthority();
  if (status.stale.length) fail('The selected VOICE take has stale evidence: ' + status.stale.join(', ') + '.');
  if (technicalEvent.assetSha256 !== status.assetSha256 || contentEvent.assetSha256 !== status.assetSha256)
    fail('Current VOICE technical and independent content decisions are required.');
  const context = { root, state, status, candidate, brief, readOptions, selectedVoiceOutput, selectedVoiceMaximumBytes };
  withEvidenceReadOptions(root, physicalReadOptions, () => {
    if (clone) {
      const admitted = [content.sourceEvidence, ...technical.references];
      const guardProducerRole = dialogueMetadataGuard(root, audio.output, { readOnly:true });
      voice.validateRetainedCloneOutput(technical, content, context, { cloningUse: clone.value,
        readEvidence(_root, ref, maximum) {
          if (!admitted.some(reference => equal(reference, ref))) fail('Unknown retained VOICE evidence identity.');
          return { value: selectedMetadata(ref, maximum) };
        },
        readRightsEvidence(_root, ref, maximum) {
          guardProducerRole(ref);
          return { value:selectedMetadata(ref, maximum) };
        },
        readRightsSource(_root, ref) {
          guardProducerRole(ref);
          observeApproval(ref);
          return readMediaIdentity(root, ref, physicalReadOptions(root, ref, readOptions));
        },
        claimReference(name) {
          const matches = admitted.filter(ref => ref.path === name);
          if (matches.length !== 1) fail('Missing retained VOICE acceptance claim identity.');
          return matches[0];
        } });
    } else {
      voice.validateTechnicalReport(technical, context);
      voice.validateReview(content, context);
    }
  });
  const { measurement, clock } = admissionMeasurement ?? reviewedMeasurement();
  const output = verifyWavClock(root, audio.output, clock, maximumBytes, assertReadAuthority);
  function verify() {
    assertReadAuthority();
    const verifyCustody = observeVoiceCustody(root, [output, ...guarded.values()]);
    verifyCustody();
    assertReadAuthority();
  }
  verify();
  const handoff = { schemaVersion: 'hephaera-performance-voice-handoff/v1', kind: 'VOICE', state: stateRef,
    asset: state.asset.asset, version: state.asset.version, output, language: ident(measurement.voice?.language, 'language'),
    playable: clock, references: handoffReferences };
  return { handoff, eventHeadSha256: state.eventHeadSha256, verify, assertReadAuthority };
}

function admitSnapshot(root, task, purpose, audio, maximumBytes = BINARY_LIMIT, verifyScope, guardMetadata, verifyClock, verifyReferences) {
  verifyScope?.();
  if (audio?.kind === 'recording')
    return recorded(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences);
  if (audio?.kind === 'VOICE') return voiceOutput(root, task, purpose, audio, maximumBytes, verifyScope, guardMetadata, verifyClock, verifyReferences);
  fail('Select an explicitly approved recording or an exact reviewed VOICE output.');
}

function admit(root, task, purpose, audio, maximumBytes, guardMetadata) {
  return admitSnapshot(root, task, purpose, audio, maximumBytes, undefined, guardMetadata).handoff;
}

module.exports = { admit, admitSnapshot, assertNoProtectedVoiceIdentity, assertNoProtectedVoiceReference, assertNoManagedVoiceMetadata,
  assertNoManagedVoiceInventory, assertNoProtectedVoiceReferences, assertNoProtectedVoiceDigest, assertDialogueMetadata,
  observeVoiceCustody, observePlaybackVoiceCustody, validatePlayableClock };
