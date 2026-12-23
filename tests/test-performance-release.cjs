'use strict';

const assert = require('node:assert/strict');
const processes = require('node:child_process');
const { spawn, spawnSync } = processes;
const { once } = require('node:events');
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { monitorPathReads, monitorDirectPathReads, monitorDescriptorReads } = require('./lib/path-read-monitor.cjs');
const runtimeFiles = require('../commands/lib/bubo-runtime.cjs');
const voiceHandoff = require('../commands/lib/performance-voice-handoff.cjs');
const mediaState = require('../commands/lib/media-pipeline-state.cjs');
const { admitDialogue, collect, collectPolicy, identity, locationFromManifest, locations, write } = require('../commands/lib/performance-pipeline.cjs');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { execute } = require('../commands/lib/bubo-host-adapter.cjs');
const { generate } = require('../commands/lib/engine-contract.cjs');
const { assertRigRevision, latest, run, runReviewLoop } = require('../commands/lib/performance-release.cjs');

function fixture(t, {sharedRoot, version = 'line-v1', parentManifest, inspectionData} = {}) {
  const root = sharedRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), 'performance-release-'));
  if (!sharedRoot) t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const scope = locationFromManifest(locations('test-run', 'smith', version).manifest);
  const save = (name, content) => write(root, name, content);
  const manifest = save(scope.manifest, {mode:'directed', parentManifest});
  save(scope.host + '/init-result.json', {manifest});
  const inspection = save(scope.staging + '/rig.json', inspectionData ?? {rig:'test fixture'});
  const receipt = save(scope.output + '/rig-receipt.json', {inspection});
  save(scope.host + '/rig-result.json', {inspection, receipt});
  const revision = 'rig/' + inspection.sha256;
  const native = {
    inspect() { return {inspection, rigReceipt:receipt}; },
    async run(operation) {
      assert.equal(operation, 'prepare-rig');
      return this.inspect();
    }
  };
  function evidence(verdict, id) {
    return save(scope.host + '/' + id + '.json', {
      kind:'rig', human:false, decision:verdict === 'pass' ? 'approved' : 'rejected',
      reviewer:id, fingerprint:inspection.sha256, reason:'Synthetic workflow evidence.',
      modelReview:{schemaVersion:'hephaera-model-review/v1', subject:revision, verdict, summary:'Fixture.',
        findings:verdict === 'revise' ? ['Correct the target.'] : [],
        reviewer:{id, mode:'higher-effort', model:'fixture', effort:'high'},
        workers:[{id:'author', model:'fixture', effort:'low'}]}
    });
  }
  const call = (operation, params = {}, adapter = native) =>
    run(operation, {root, manifest:scope.manifest, ...params}, adapter);
  return {root, scope, save, call, evidence, revision, native, manifest, inspection};
}

test('release operations before init leave the version unreserved', async t => {
  const f = fixture(t);
  const absent = locations('test-run', 'smith', 'line-v2');
  await assert.rejects(run('review', {root:f.root, manifest:absent.manifest}, f.native), /Initialize the performance version/);
  assert.equal(fs.existsSync(path.join(f.root, absent.host)), false);
});

test('a revised verdict requires a changed subject even for a new reviewer', async t => {
  const f = fixture(t);
  const revise = f.evidence('revise', 'reviewer-one');
  const options = {kind:'rig', reviewer:'reviewer-one', evidence:revise.path};
  const recorded = await f.call('record', options);
  assert.equal(recorded.verdict, 'revise');
  assert.deepEqual(await f.call('record', options), recorded);
  const passing = f.evidence('pass', 'reviewer-two');
  await assert.rejects(f.call('record', {kind:'rig', reviewer:'reviewer-two', evidence:passing.path}), /changed exact subject/);
  assert.equal(latest(f.root, f.scope, 'rig').value.verdict, 'revise');
});

test('a rig pass retains exact inspection, native receipt and review evidence through commitment', async t => {
  for (const member of ['inspection', 'native receipt', 'review evidence']) await t.test(member, async t => {
    const f = fixture(t);
    const evidence = f.evidence('pass', 'rig-reviewer');
    const options = { kind:'rig', reviewer:'rig-reviewer', evidence:evidence.path };
    const decisionPath = path.join(f.root, f.scope.host, 'decisions', 'rig', '000001.json');
    const changed = path.join(f.root, {
      inspection: f.inspection.path,
      'native receipt': f.native.inspect().rigReceipt.path,
      'review evidence': evidence.path
    }[member]);
    const original = fs.readFileSync(changed);
    const link = fs.linkSync;
    let interrupted = false;
    const hook = t.mock.method(fs, 'linkSync', (from, to) => {
      link(from, to);
      if (to === decisionPath) {
        interrupted = true;
        fs.appendFileSync(changed, ' ');
      }
    });
    await assert.rejects(f.call('record', options), error => {
      assert.match(error.message, /Rig review evidence changed during commitment/);
      assert.ok(error.message.endsWith(path.relative(f.root, changed).split(path.sep).join('/')));
      return true;
    });
    hook.mock.restore();
    assert.ok(interrupted);
    assert.ok(!fs.existsSync(decisionPath));
    assert.equal(latest(f.root, f.scope, 'rig'), undefined);
    fs.writeFileSync(changed, original);
    const accepted = await f.call('record', options);
    assert.equal(accepted.verdict, 'pass');
    assert.deepEqual(latest(f.root, f.scope, 'rig').ref, accepted.decision);
  });
});

test('historical rig review refuses a protected inspection alias before opening', async t => {
  const f = fixture(t);
  const pass = f.evidence('pass', 'reviewer-one');
  await f.call('record', {kind:'rig', reviewer:'reviewer-one', evidence:pass.path});
  const alternative = f.save('private/fit.json', {fixture:'private capture'});
  const inspection = path.join(f.root, f.inspection.path);
  fs.unlinkSync(inspection);
  fs.linkSync(path.join(f.root, alternative.path), inspection);
  monitorPathReads(t, file => {
    assert.notEqual(file, inspection, 'a historical rig inspection alias must stay unopened');
  });
  assert.throws(() => latest(f.root, f.scope, 'rig'), /single-link/);
});

test('a new version cannot approve or admit its rejected parent rig by copying the source', async t => {
  const data = {schemaVersion:'bubo-performance-blender-inspection/v1', rigFingerprint:'a'.repeat(64),
    input:{path:'assets/actor.blend', sha256:'b'.repeat(64)}};
  const parent = fixture(t, {inspectionData:data});
  const revise = parent.evidence('revise', 'rig-parent');
  await parent.call('record', {kind:'rig', reviewer:'rig-parent', evidence:revise.path});
  const branch = {sharedRoot:parent.root, parentManifest:parent.manifest};
  const child = fixture(t, {...branch, version:'line-v2', inspectionData:{...data, input:{...data.input, path:'assets/copied.blend'}}});
  const superseding = child.evidence('pass', 'rig-child');
  assert.notEqual(child.inspection.sha256, parent.inspection.sha256);
  assert.throws(() => assertRigRevision(child.root, child.scope, child.inspection.sha256), /changed candidate bytes or runtime observations/);
  await assert.rejects(child.call('record', {kind:'rig', reviewer:'rig-child', evidence:superseding.path}), /changed candidate bytes or runtime observations/);
  const fixed = fixture(t, {...branch, version:'line-v3', inspectionData:{...data, rigFingerprint:'c'.repeat(64)}});
  const accepted = fixed.evidence('pass', 'rig-fixed');
  assert.doesNotThrow(() => assertRigRevision(fixed.root, fixed.scope, fixed.inspection.sha256));
  assert.equal((await fixed.call('record', {kind:'rig', reviewer:'rig-fixed', evidence:accepted.path})).verdict, 'pass');
});

test('omitting ancestry cannot erase a rig revision for the same task and asset', async t => {
  const rejected = fixture(t);
  const revise = rejected.evidence('revise', 'prior-revision');
  await rejected.call('record', {kind:'rig', reviewer:'prior-revision', evidence:revise.path});
  const sibling = fixture(t, {sharedRoot:rejected.root, version:'line-v2'});
  const passing = sibling.evidence('pass', 'fresh-reviewer');
  assert.throws(() => assertRigRevision(sibling.root, sibling.scope, sibling.inspection.sha256), /changed exact subject/);
  await assert.rejects(sibling.call('record', {kind:'rig', reviewer:'fresh-reviewer', evidence:passing.path}), /changed exact subject/);
});

test('independent review serializes across versions of the same task and asset', async t => {
  const first = fixture(t);
  const sibling = fixture(t, {sharedRoot:first.root, version:'line-v2'});
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  const result = first.call('review', {}, {
    async run(operation) {
      enter();
      await paused;
      return first.native.run(operation);
    }
  });
  try {
    await entered;
    await assert.rejects(sibling.call('review'), /operation is active/);
  } finally {
    resume();
    await result;
  }
  assert.equal((await sibling.call('review')).subject, sibling.revision);
});

test('an active release owner serializes writes and a dead owner can be recovered', async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {stdio:['pipe','ignore','ignore']});
  const ended = once(child, 'close');
  const base = f.scope.host + '/release-lock/00000001';
  const old = f.save(base + '.json', {
    schemaVersion:'hephaera-performance-release-lock/v1', host:os.hostname(), pid:child.pid,
    token:'fixture', previous:null
  });
  try {
    await assert.rejects(f.call('review'), /operation is active/);
  } finally {
    child.stdin.end();
    await ended;
  }
  const reviewed = await f.call('review');
  assert.equal(reviewed.subject, f.revision);
  assert.deepEqual(identity(f.root, old), old);
  assert.ok(fs.existsSync(path.join(f.root, f.scope.host, 'release-lock/00000002.done.json')));
});

test('a full retained decision history can still be read', t => {
  const f = fixture(t);
  let previous = null;
  for (let i = 1; i <= 512; i++) {
    const reviewer = 'fixture-' + i;
    previous = f.save(f.scope.host + '/decisions/rig/' + String(i).padStart(6, '0') + '.json', {
      previous, reviewer, subject:f.revision, verdict:'pass', evidence:f.evidence('pass', reviewer)
    });
  }
  assert.deepEqual(latest(f.root, f.scope, 'rig').ref, previous);
});

test('runtime observation requires exact evidence digests and cannot reinterpret a voiced brief as silent', async t => {
  const f = fixture(t);
  const manifest = f.manifest;
  const folder = f.scope.staging + '/portable';
  const clock = {rate:24000, length:'48000'};
  function asset(name) {
    const saved = f.save(folder + '/' + name, {fixture:name});
    return {path:name, sha256:saved.sha256, bytes:fs.statSync(path.join(f.root, saved.path)).size};
  }
  const sealed = f.save(folder + '/package.json', {
    schemaVersion:'hephaera-performance-package/v1', clip:'PerformanceFace',
    rigFingerprint:'f'.repeat(64), clock, channels:[], glb:asset('performance.glb'), bindings:asset('bindings.json')
  });
  const selectedEngine = {effectiveEngine:'THREEJS', definitionSha256:'a'.repeat(64), registrySha256:'b'.repeat(64)};
  const brief = f.save(f.scope.taskRoot + '/brief.json', {audio:{output:{sha256:'a'.repeat(64)}}});
  const stateName = f.scope.host + '/state.json';
  f.save(stateName, {brief, policy:{engine:selectedEngine}});
  const verification = f.save(f.scope.staging + '/verification.json', {fixtureOnly:true});
  const native = {async run(operation) {
    assert.equal(operation, 'verify-package');
    return {valid:true, manifest, package:sealed, verification};
  }};
  const evidenceName = f.scope.taskRoot + '/runtime.json';
  const build = f.save(f.scope.taskRoot + '/build.json', {fixtureOnly:true});
  const artifacts = Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(name =>
    [name, f.save(f.scope.taskRoot + '/' + name + '.json', {fixture:name})]));
  const observations = {
    schemaVersion:'hephaera-performance-runtime/v1', qualification:'fixture', manifest, package:sealed,
    clip:'PerformanceFace', clock, engine:{id:'THREEJS', definitionSha256:selectedEngine.definitionSha256,
      registrySha256:selectedEngine.registrySha256},
    build:build.path, device:'fixture', artifacts,
    checks:{actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true, pause:true,
      seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:false},
    timing:{maxDriftSamples:167, displayFramesPerSecond:144, observedFrames:120}
  };
  f.save(evidenceName, observations);
  await assert.rejects(f.call('review', {'runtime-evidence':evidenceName}, native), /audio binding differs/);
  const silent = f.save(f.scope.taskRoot + '/silent.json', {});
  fs.unlinkSync(path.join(f.root, stateName));
  f.save(stateName, {brief:silent, policy:{engine:selectedEngine}});
  await assert.rejects(f.call('review', {'runtime-evidence':evidenceName}, native), /inside the active task|exact.*digest/);
  fs.unlinkSync(path.join(f.root, evidenceName));
  f.save(evidenceName, {...observations, build});
  const measured = await f.call('review', {'runtime-evidence':evidenceName}, native);
  assert.equal(measured.observedChecksPassed, false);
});

function releaseFixture(t, options = {}) {
  const f = fixture(t, options);
  const folder = f.scope.staging + (options.issuedMeasurement ? '/bake-' + 'a'.repeat(32) : '') + '/portable';
  const clock = {rate:24000, length:'48000'};
  const engine = {definitionSha256:'a'.repeat(64), registrySha256:'b'.repeat(64)};
  const library = path.join(f.root, 'assets/models/private-library');
  const ref = name => {
    const file = f.save(folder + '/' + name, {fixture:name});
    return {path:name, sha256:file.sha256, bytes:fs.statSync(path.join(f.root, file.path)).size};
  };
  const audio = options.voiced ? {assetId:'forge-line', playableStart:'0', playableEnd:'48000'} : undefined;
  let audioFile = audio ? f.save(options.publishedAudio ? 'assets/dialogue/authorized.wav' : f.scope.host + '/authorized.wav',
    {fixture:'authorized audio'}) : undefined;
  if (audioFile && options.recording) {
    const pcm = Buffer.alloc(44 + Number(clock.length) * 2);
    pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(clock.rate, 24); pcm.writeUInt32LE(clock.rate * 2, 28);
    pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36);
    pcm.writeUInt32LE(pcm.length - 44, 40);
    fs.writeFileSync(path.join(f.root, audioFile.path), pcm);
    audioFile = identity(f.root, audioFile.path);
  }
  let sourceAudio = audioFile;
  if (audioFile && options.privateRecording) {
    const sourcePath = f.scope.host + '/source-recording.wav';
    fs.copyFileSync(path.join(f.root, audioFile.path), path.join(f.root, sourcePath));
    sourceAudio = identity(f.root, sourcePath);
  }
  const packageRef = f.save(folder + '/package.json', {
    schemaVersion:'hephaera-performance-package/v1', clip:'PerformanceFace', rigFingerprint:'f'.repeat(64),
    clock, channels:[], glb:ref('performance.glb'), bindings:ref('bindings.json'), audio
  });
  const rights = f.save(f.scope.host + '/model-rights.json', {fixtureOnly:true, allowed:true});
  const brief = f.save(f.scope.host + '/brief.json', {rights, speechQuality:options.speechQuality,
    ...(audio && {audio:{output:sourceAudio}, authoring:{audio}})});
  const policy = {engine:{...engine, effectiveEngine:'THREEJS'}, libraries:[{id:'private', root:library}]};
  f.save(f.scope.host + '/state.json', {brief,
    policy});
  const verified = f.save(f.scope.staging + '/verification.json', {fixtureOnly:true});
  const adapter = {
    async run(operation) {
      assert.equal(operation, 'verify-package');
      const dialogueRead = sourceAudio && { output:sourceAudio, assertReadAuthority() {} };
      return {valid:true, manifest:f.manifest, package:packageRef, verification:verified, dialogueRead};
    },
    revalidatePublication(root) { identity(root, rights); },
    withdrawalPolicy() { return policy; },
    async moveDirectory(root, selected, move, _policy, grant, publication) {
      identity(root, grant);
      const source = path.join(root, move.source), destination = path.join(root, move.destination);
      const owner = fs.lstatSync(source, {bigint:true});
      assert.deepEqual(move.identity, {device:String(owner.dev), inode:String(owner.ino), birthtimeUnixNanoseconds:String(owner.birthtimeNs)});
      if (publication) {
        const requestId = 'perf-' + randomUUID(), state = selected.host + '/promotion-native/' + requestId;
        const request = f.save(state + '/request.json',
          {schemaVersion:'bubo-performance-request/v1', requestId, operation:'move-directory', directoryMove:move});
        const context = f.save(state + '/context.json', {schemaVersion:'bubo-host-context/v1', projectRoot:root, task:selected.task,
          roots:{state, outputs:['assets/models']}, permissions:{promotion:true},
          references:[{...request, kind:'input'}, {...publication.ownership, kind:'input'}, {...grant, kind:'rights'}]});
        publication.record({request, context});
      }
      if (fs.existsSync(destination)) return 'destination-exists';
      fs.renameSync(source, destination);
      return 'moved';
    }
  };
  const observations = {
    schemaVersion:'hephaera-performance-runtime/v1', qualification:'production', manifest:f.manifest, package:packageRef,
    clip:'PerformanceFace', clock, engine:{...engine, id:'THREEJS'}, device:'synthetic publication protocol fixture',
    build:f.save(f.scope.host + '/build.json', {fixtureOnly:true}),
    artifacts:Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(name =>
      [name, f.save(f.scope.host + '/' + name + '.json', {fixture:name})])),
    checks:{actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true, pause:true,
      seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:Boolean(audio)},
    timing:{maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:120}, audio, audioFile
  };
  const runtime = f.save(f.scope.host + '/device.json', observations);
  async function review(reviewer, verdict = 'pass', runtimePath = runtime.path) {
    const exact = await f.call('review', {'runtime-evidence':runtimePath}, adapter);
    const evidence = f.save(f.scope.host + '/' + reviewer + '.json', {
      kind:'final-model', human:false, decision:verdict === 'pass' ? 'approved' : 'rejected', reviewer,
      fingerprint:exact.fingerprint, reason:'Synthetic publication protocol fixture.', reviewedRuntimePath:exact.reviewedRuntimePath,
      modelReview:{schemaVersion:'hephaera-model-review/v1', subject:exact.subject, verdict,
        summary:'Synthetic publication protocol fixture.', findings:verdict === 'pass' ? [] : ['Recheck playback.'],
        reviewer:{id:reviewer, model:'fixture', effort:'high', mode:'higher-effort'},
        workers:[{id:'author', model:'fixture', effort:'low'}]}
    });
    return {exact, record:() => f.call('record', {kind:'final-model', reviewer, evidence:evidence.path}, adapter)};
  }
  const grantFor = (destination, decision, expiresAt = '2099-01-01T00:00:00Z') =>
    f.save(f.scope.host + '/publish-' + path.basename(destination) + '.json', {
    schemaVersion:'hephaera-performance-promotion-authorization/v1', task:'test-run', manifest:f.manifest,
    package:packageRef, decision, destination, authorized:true, expiresAt,
    ...(options.publishedAudio ? { audioDistribution:{assetId:audio.assetId, publishedFile:audioFile,
      rights:f.save(f.scope.host + '/voice-distribution.json', {fixtureOnly:true})} } : {}),
    evidence:f.save(f.scope.host + '/authorization-' + path.basename(destination) + '.json', {fixtureOnly:true})
  });
  function promote(destination, grant, native = adapter) {
    return f.call('promote', {destination, authorization:grant.path}, native === adapter ? adapter
      : { ...adapter, ...native });
  }
  return {...f, adapter, library, observations, review, grantFor, promote, rights, verified, sourceAudio};
}

// The adapter tests exercise the native receipts. Here the release boundary receives
// verified observations and a live check on the private report behind those receipts.
function issueFixtureMeasurement(f, directory, report, issuedReferences = []) {
  const qa = require('../commands/lib/performance-contact-qa.cjs');
  const requestId = path.posix.basename(directory);
  const request = f.save(directory + '/request.json', { operation:'contact-qa' });
  const context = f.save(directory + '/bubo-host/' + randomUUID() + '/host-context.json', { operation:'contact-qa' });
  const data = { manifest:f.manifest, package:f.observations.package, evidence:report,
    bakeReceipt:{ path:f.scope.output + '/bake-receipt.json', sha256:'c'.repeat(64) },
    glb:identity(f.root, path.posix.dirname(f.observations.package.path) + '/performance.glb') };
  const envelope = { schemaVersion:'bubo-execution-result/v1', apiVersion:2, workflow:'model-to-performance', operation:'contact-qa',
    status:'succeeded', requestId, requestSha256:request.sha256, hostContextSha256:context.sha256, data };
  const native = f.save(path.posix.dirname(context.path) + '/result.json', envelope);
  const { brief } = JSON.parse(fs.readFileSync(path.join(f.root, f.scope.host, 'state.json'), 'utf8'));
  const refs = [request, context, report, data.glb, data.package, brief, f.rights, ...issuedReferences];
  const inventory = qa.issueInventory(f.root);
  for (const ref of refs) inventory.observe(ref);
  return qa.retainIssued(f.root, directory + '/contact-qa-result.json', {
    schemaVersion:'hephaera-performance-contact-measurement/v1', requestId, request, context, ...data
  }, { scope:new Map(refs.map(ref => [ref.path, ref])), contactIssuance:inventory,
    contactResult:{ path:native.path, physical:fs.lstatSync(path.join(f.root, native.path), {bigint:true}) },
    protectedDialogue:f.sourceAudio, protectContactMetadata() {} }, envelope, true);
}

function contactReleaseFixture(t, { calibrated = true, issuedMeasurement = false } = {}) {
  const f = releaseFixture(t, { voiced:true, recording:true, publishedAudio:true,
    speechQuality:calibrated ? 'calibrated-contact' : undefined, issuedMeasurement });
  const cases = new Map(), verified = [];
  function select(name, { measurementPassed = true, withTiming = true, timingPassed = true,
    measurementKinds = ['lip-tooth-contact'], sampleTicks = [0, 8000, 30500], timingTicks = [16000, 16500],
    maximumGap = .001, gap = 0, issuedReferences } = {}) {
    const directory = f.scope.host + '/dispatch/perf-' + randomUUID();
    const report = f.save(directory + '/private-report.json', {gap, measurementPassed, measurementKinds});
    const measurement = issuedMeasurement ? issueFixtureMeasurement(f, directory, report, issuedReferences)
      : f.save(directory + '/contact-qa-result.json', {name, report});
    const selection = {measurement};
    if (withTiming) selection.timing = f.save(directory + '/contact-timing-result.json', {measurement, timingPassed});
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const measurementCoverage = measurementKinds.flatMap(kind => sampleTicks.map(tick => hash([kind, maximumGap, tick]))).sort();
    const timingCoverage = withTiming ? timingTicks.map(tick => hash(['lip-tooth-contact', maximumGap, tick])).sort() : undefined;
    const observationsFingerprint = hash({gap, measurementPassed, measurementKinds, measurementCoverage,
      timingPassed:withTiming ? timingPassed : null, timingCoverage});
    const evidence = {...selection, measurementPassed, measurementKinds, measurementCoverage, observationsFingerprint,
      ...(withTiming && {timingPassed, timingCoverage})};
    const runtime = f.save(f.scope.host + '/runtime-' + name + '.json', {...f.observations, contact:selection});
    const entry = {selection, report, evidence, runtime};
    cases.set(measurement.path, entry);
    return entry;
  }
  const runNative = f.adapter.run;
  f.adapter.preflightReleaseContact = (root, selected, selection) => {
    assert.equal(root, f.root);
    assert.deepEqual(selected, f.scope);
    const entry = cases.get(selection.measurement.path);
    assert.deepEqual(selection, entry.selection);
    return reference => {
      if (reference !== undefined) return;
      for (const retained of [...Object.values(selection), entry.report]) identity(f.root, retained);
    };
  };
  f.adapter.run = async (operation, options) => {
    const native = await runNative(operation, options);
    assert.equal(options.forPublication, true);
    return {...native, verifyReleaseContact(selection) {
      const entry = cases.get(selection.measurement.path);
      assert.deepEqual(selection, entry.selection);
      verified.push(selection);
      function recheck() {
        for (const reference of [...Object.values(selection), entry.report]) identity(f.root, reference);
      }
      recheck();
      return {evidence:entry.evidence, recheck};
    }};
  };
  return {...f, select, verifiedContacts:verified};
}

test('release reads unchanged contact sidecars and native results with their issued descriptors', async t => {
  const f = contactReleaseFixture(t, { calibrated:false, issuedMeasurement:true });
  const selected = f.select('descriptor', { withTiming:false });
  f.adapter.preflightReleaseContact = createAdapter().preflightReleaseContact;
  const receipt = selected.selection.measurement.path;
  const sidecar = path.join(f.root, receipt + '.issuance.json');
  const record = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  const native = path.join(f.root, record.nativeResult.path);
  const original = new Map([sidecar, native].map(file => [file, fs.statSync(file, { bigint:true })]));
  const opened = new Map();
  let checks;
  const { openSync, closeSync, fstatSync, readSync } = fs;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (original.has(file)) opened.set(fd, { file, checked:false, read:false });
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => { opened.delete(fd); return closeSync(fd); });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const stat = fstatSync(fd, options), entry = opened.get(fd);
    if (entry && options?.bigint) {
      const expected = original.get(entry.file);
      for (const field of ['dev','ino','birthtimeNs','ctimeNs','mtimeNs','nlink','size','mode']) assert.equal(stat[field], expected[field]);
      entry.checked = true;
    }
    return stat;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const entry = opened.get(fd);
    if (entry && !entry.read) {
      assert.ok(entry.checked, 'Each sidecar hash and JSON reader must check the opened descriptor before reading ' + entry.file);
      entry.read = true;
      checks.set(entry.file, (checks.get(entry.file) ?? 0) + 1);
    }
    return readSync(fd, ...args);
  });
  async function observed(action) {
    checks = new Map();
    const result = await action();
    assert.ok(checks.get(sidecar) >= 2, 'Both the sidecar hash and JSON read ran.');
    assert.ok(checks.get(native) >= 1, 'The native result JSON read ran.');
    return result;
  }
  const review = await observed(() => f.review('descriptor-reviewer', 'pass', selected.runtime.path));
  const { decision } = await observed(review.record);
  const destination = 'assets/models/descriptor';
  const grant = f.grantFor(destination, decision);
  const authorization = path.join(f.root, grant.path);
  const grantValue = JSON.parse(fs.readFileSync(authorization, 'utf8'));
  fs.writeFileSync(authorization, JSON.stringify({ ...grantValue, evidence:f.rights,
    audioDistribution:{ ...grantValue.audioDistribution, rights:f.rights } }));
  const rights = path.join(f.root, f.rights.path);
  original.set(rights, fs.statSync(rights, { bigint:true }));
  const revalidate = f.adapter.revalidatePublication;
  f.adapter.revalidatePublication = (root, ...args) => require('../commands/lib/performance-pipeline.cjs')
    .withContactReadGuard(root, args[6], () => revalidate(root, ...args));
  assert.equal((await observed(() => f.promote(destination, grant))).promoted, true);
  assert.ok(checks.get(rights) >= 2, 'The shared rights attestation was guarded during grant admission and ledger checks.');
});

test('runtime review preserves selected VOICE descriptors through packet commitment and closes both locks without media reads', async t => {
  const f = contactReleaseFixture(t, { calibrated:false, issuedMeasurement:true });
  const voice = { task:'voice-test', domain:'VOICE', modality:'preset-speech', asset:'review', version:'v1' };
  const header = f.save(mediaState.statePath(voice), { ...voice, schemaVersion:'hephaera-media-asset/v1',
    policySha256:'e'.repeat(64), nativeRequestId:mediaState.nativeId(voice), stagingRoot:'.art-staging/voice-test' });
  const event = f.save(path.posix.dirname(header.path) + '/events/000001.json', { schemaVersion:'hephaera-media-event/v1',
    kind:'dispatch-failed', sequence:1, assetSha256:header.sha256, previousSha256:null, data:{} });
  const selected = f.select('voice-descriptors', { withTiming:false, issuedReferences:[header, event] });
  const preflight = createAdapter().preflightReleaseContact;
  const files = new Map([header, event].map(ref => {
    const file = path.join(f.root, ref.path);
    return [file, fs.lstatSync(file, { bigint:true })];
  }));
  const reads = new Set();
  const completed = new Set();
  let selectedContact = false, completing = false, phase = 'preflight';
  f.adapter.preflightReleaseContact = (...args) => {
    selectedContact = true;
    const guard = preflight(...args);
    phase = 'verification';
    return guard;
  };
  const json = runtimeFiles.jsonWithIdentity;
  t.mock.method(runtimeFiles, 'jsonWithIdentity', (file, limit, options) => {
    if (selectedContact && files.has(file)) {
      assert.equal(completing, false, 'Closing a release lock must not read VOICE evidence.');
      const expected = files.get(file);
      for (const field of ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size', 'mode', 'nlink'])
        assert.equal(options?.expectedFile?.[field], expected[field], 'Selected VOICE input lost its descriptor during ' + phase);
      reads.add(phase + ':' + path.basename(file));
    }
    return json(file, limit, options);
  });
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (typeof file === 'string' && file.includes('.done.json.') && flags === 'wx+') completing = true;
    return open(file, flags, ...args);
  });
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(path.dirname(to)) === 'runtime-review') phase = 'review packet';
    if (to.endsWith('.done.json')) completed.add(path.dirname(to));
    link(from, to);
  });
  await f.call('review', { 'runtime-evidence':selected.runtime.path }, f.adapter);
  for (const stage of ['preflight', 'review packet'])
    for (const file of files.keys()) assert.ok(reads.has(stage + ':' + path.basename(file)));
  assert.equal(completed.size, 2);
});

test('failed contact verification durably releases both ownership claims', async t => {
  const f = contactReleaseFixture(t, { calibrated:false });
  const selected = f.select('lock-recheck', { withTiming:false });
  t.mock.method(f.adapter, 'run', async () => ({ valid:false }));
  await assert.rejects(f.call('review', { 'runtime-evidence':selected.runtime.path }, f.adapter), /Native verification must pass/);
  for (const folder of [f.scope.host + '/release-lock', f.scope.taskRoot + '/performance-release-locks/' + f.scope.asset])
    assert.deepEqual(fs.readdirSync(path.join(f.root, folder)).sort(), ['00000001.done.json', '00000001.json']);
  await f.call('review', {}, f.native);
});

test('ordinary legacy release ignores an unselected stale contact diagnostic', async t => {
  const f = contactReleaseFixture(t, { calibrated:false, issuedMeasurement:true });
  const previous = (await f.review('ordinary-before')).exact;
  const producer = require('../commands/lib/performance-inference.cjs').locations(f.scope.task);
  const control = f.save(producer.host + '/dispatch/perf-' + randomUUID() + '/speech-result.json', { fixture:true });
  const voiceAsset = { task:'voice-test', domain:'VOICE', modality:'preset-speech', asset:'unselected', version:'v1' };
  const header = f.save(mediaState.statePath(voiceAsset), { ...voiceAsset, schemaVersion:'hephaera-media-asset/v1',
    policySha256:'e'.repeat(64), nativeRequestId:mediaState.nativeId(voiceAsset), stagingRoot:'.art-staging/voice-test' });
  const selected = f.select('issued-before-brief-save', { withTiming:false, issuedReferences:[control, header] });
  f.adapter.preflightReleaseContact = createAdapter().preflightReleaseContact;
  const { brief } = JSON.parse(fs.readFileSync(path.join(f.root, f.scope.host, 'state.json'), 'utf8'));
  for (const { path:relative } of [brief, control, header]) {
    const file = path.join(f.root, relative);
    const bytes = fs.readFileSync(file);
    fs.renameSync(file, file + '.fixture-original');
    fs.writeFileSync(file, bytes, { flag:'wx' });
  }
  const after = (await f.review('ordinary-after')).exact;
  assert.equal(after.subject, previous.subject);
  assert.equal(after.observationsFingerprint, previous.observationsFingerprint);
  await assert.rejects(f.review('stale-selected', 'pass', selected.runtime.path), /originally issued contact file physical identity changed/);
  const bootstrap = path.join(f.root, selected.evidence.measurement.path + '.issuance');
  const chunk = fs.readdirSync(bootstrap).find(name => /^\d+\./.test(name));
  assert.ok(chunk);
  fs.renameSync(path.join(bootstrap, chunk), bootstrap + '.fixture-held');
  const missingChunk = await f.review('ordinary-corrupt-diagnostic');
  assert.equal(missingChunk.exact.subject, previous.subject);
  assert.equal((await missingChunk.record()).verdict, 'pass');
  await assert.rejects(f.review('selected-corrupt-diagnostic', 'pass', selected.runtime.path), /missing its original publication/);
});

test('calibrated contact binds private observations through review, recording and portable publication', async t => {
  const f = contactReleaseFixture(t);
  const contact = f.select('measured');
  const review = await f.review('contact-reviewer', 'pass', contact.runtime.path);
  assert.equal(review.exact.observedChecksPassed, true);
  const packet = JSON.parse(fs.readFileSync(path.join(f.root, review.exact.reviewedRuntimePath), 'utf8'));
  assert.equal(review.exact.speechQuality, 'calibrated-contact');
  assert.equal(packet.speechQuality, review.exact.speechQuality);
  assert.deepEqual(review.exact.contact, contact.evidence);
  assert.deepEqual(packet.contact, contact.evidence);
  assert.deepEqual(packet.evidence, contact.runtime);
  assert.equal(review.exact.subject, 'final-model/' + identity(f.root, review.exact.reviewedRuntimePath).sha256);
  const reviews = f.verifiedContacts.length;
  assert.ok(reviews > 0);
  const decision = (await review.record()).decision;
  const records = f.verifiedContacts.length;
  assert.ok(records > reviews);
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, decision);
  const promoted = await f.promote(destination, grant);
  assert.equal(promoted.promoted, true);
  assert.ok(f.verifiedContacts.length > records);
  assert.deepEqual(fs.readdirSync(path.join(f.root, destination)).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  for (const ref of [...Object.values(contact.selection), contact.report, contact.runtime])
    assert.deepEqual(identity(f.root, ref), ref);
  assert.deepEqual(await f.promote(destination, grant), promoted);
});

test('calibrated contact requires both successful checks and an articulation measurement', async t => {
  for (const [name, options] of [['missing', null], ['geometry-only', {withTiming:false}],
    ['geometry-failed', {measurementPassed:false}], ['timing-failed', {timingPassed:false}],
    ['clearance-only', {measurementKinds:['tooth-clearance']}]]) {
    await t.test(name, async t => {
      const f = contactReleaseFixture(t);
      const runtime = options ? f.select(name, options).runtime.path : undefined;
      const approval = await f.review('contact-approval', 'pass', runtime);
      assert.equal(approval.exact.observedChecksPassed, false);
      await assert.rejects(approval.record(), /requires successful runtime checks/);
      assert.equal(latest(f.root, f.scope, 'final-model'), undefined);
      const revision = await f.review('contact-revision', 'revise', runtime);
      assert.equal((await revision.record()).verdict, 'revise');
    });
  }
});

test('optional contact preserves existing voiced reviews and cannot hide a selected negative result', async t => {
  const f = contactReleaseFixture(t, {calibrated:false});
  const legacy = await f.review('legacy-observer');
  assert.equal(legacy.exact.observedChecksPassed, true);
  assert.equal(Object.hasOwn(legacy.exact, 'contact'), false);
  assert.equal(Object.hasOwn(legacy.exact, 'speechQuality'), false);
  assert.equal(f.verifiedContacts.length, 0);
  const geometry = f.select('geometry', {withTiming:false, measurementKinds:['lip-contact']});
  const positive = await f.review('geometry-reviewer', 'pass', geometry.runtime.path);
  assert.equal(positive.exact.observedChecksPassed, true);
  assert.notEqual(positive.exact.observationsFingerprint, legacy.exact.observationsFingerprint);
  for (const [name, options] of [['geometry-failed', {withTiming:false, measurementPassed:false}],
    ['timing-failed', {timingPassed:false}]]) {
    const negative = await f.review(name, 'pass', f.select(name, options).runtime.path);
    assert.equal(negative.exact.observedChecksPassed, false);
    await assert.rejects(negative.record(), /requires successful runtime checks/);
  }
});

test('a rejected optional contact check cannot be dropped from the same portable candidate', async t => {
  const f = contactReleaseFixture(t, {calibrated:false});
  const failed = f.select('failed-timing', {timingPassed:false});
  const original = await f.review('contact-revision', 'revise', failed.runtime.path);
  assert.equal((await original.record()).verdict, 'revise');
  const geometry = f.select('drop-timing', {withTiming:false});
  const clearance = f.select('drop-lip-contact', {measurementKinds:['tooth-clearance']});
  const omittedSamples = f.select('drop-failed-samples', {sampleTicks:[0]});
  const omittedEvents = f.select('drop-failed-timing', {timingTicks:[16000]});
  const relaxed = f.select('relax-calibration', {maximumGap:.002});
  for (const [name, runtime] of [['drop-all', undefined], ['drop-timing', geometry.runtime.path],
    ['drop-lip-contact', clearance.runtime.path], ['drop-rejected-samples', omittedSamples.runtime.path],
    ['drop-rejected-event', omittedEvents.runtime.path], ['relax-rejected-calibration', relaxed.runtime.path]]) {
    const approval = await f.review(name, 'pass', runtime);
    assert.equal(approval.exact.fingerprint, original.exact.fingerprint);
    assert.equal(approval.exact.observedChecksPassed, true);
    await assert.rejects(approval.record(), /same portable candidate must retain its selected contact evidence and measurement coverage/);
  }
  const corrected = f.select('complete-recheck', {gap:0.0001});
  const approval = await f.review('corrected-timing', 'pass', corrected.runtime.path);
  assert.equal((await approval.record()).verdict, 'pass');
});

test('runtime contact refuses dialogue aliases and requires verification of the exact selected receipts', async t => {
  const f = contactReleaseFixture(t);
  const selected = f.select('selected'), other = f.select('other');
  const observe = (runtime, native = f.adapter) => f.call('review', {'runtime-evidence':runtime.path}, native);
  for (const field of ['measurement', 'timing']) {
    const contact = {...selected.selection, [field]:f.sourceAudio};
    const runtime = f.save(f.scope.host + '/dialogue-as-' + field + '.json', {...f.observations, contact});
    await assert.rejects(observe(runtime), /Dialogue bytes cannot serve as review or promotion metadata/);
  }
  assert.equal(f.verifiedContacts.length, 0);
  await assert.rejects(observe(selected.runtime, {...f.adapter, async run(...args) {
    const native = await f.adapter.run(...args);
    return {...native, verifyReleaseContact:undefined};
  }}), /cannot recheck retained contact evidence/);
  for (const field of ['measurement', 'timing']) {
    await assert.rejects(observe(selected.runtime, {...f.adapter, async run(...args) {
      const native = await f.adapter.run(...args);
      return {...native, verifyReleaseContact(selection) {
        const verified = native.verifyReleaseContact(selection);
        return {...verified, evidence:{...verified.evidence, [field]:other.selection[field]}};
      }};
    }}), /did not bind the selected receipts/);
  }
  assert.equal(fs.existsSync(path.join(f.root, f.scope.host, 'runtime-review')), false);
});

test('contact custody is checked before any package verification', async t => {
  const f = contactReleaseFixture(t);
  const {runtime} = f.select('before-package');
  let packageChecks = 0;
  const adapter = {...f.adapter,
    preflightReleaseContact() { return () => { throw new Error('The original issued GLB physical identity changed.'); }; },
    async run(...args) { packageChecks++; return f.adapter.run(...args); }
  };
  await assert.rejects(f.call('review', {'runtime-evidence':runtime.path}, adapter), /original issued GLB physical identity changed/);
  assert.equal(packageChecks, 0);
});

test('runtime release checks the original brief before reading its body', async t => {
  for (const operation of ['review', 'record', 'promote']) await t.test(operation, async t => {
    const f = contactReleaseFixture(t);
    const statePath = path.join(f.root, f.scope.host, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({ ...state, audioOutput:f.sourceAudio }));
    const selected = f.select('brief-custody');
    const approval = await f.review('brief-reader', 'pass', selected.runtime.path);
    const destination = 'assets/models/brief-custody';
    const grant = operation === 'promote' ? f.grantFor(destination, (await approval.record()).decision) : undefined;
    const file = path.join(f.root, state.brief.path), held = file + '.held';
    const original = fs.lstatSync(file, {bigint:true});
    const bytes = fs.readFileSync(file);
    const ordinaryPreflight = f.adapter.preflightReleaseContact;
    t.mock.method(f.adapter, 'preflightReleaseContact', (...args) => {
      const check = ordinaryPreflight(...args);
      return reference => {
        check(reference);
        const name = typeof reference === 'string' ? reference : reference?.path;
        if (reference === undefined || name === state.brief.path) {
          const current = fs.lstatSync(file, {bigint:true});
          if (current.dev !== original.dev || current.ino !== original.ino)
            throw new Error('The originally issued contact brief physical identity changed.');
          if (name) return original;
        }
      };
    });
    fs.renameSync(file, held);
    try {
      fs.writeFileSync(file, bytes, {flag:'wx'});
      const replacement = fs.lstatSync(file, {bigint:true});
      assert.notEqual(replacement.ino, original.ino);
      let reads = 0;
      monitorDescriptorReads(t, fd => {
        const opened = fs.fstatSync(fd, {bigint:true});
        if (opened.dev === replacement.dev && opened.ino === replacement.ino) reads++;
      }, target => { if (target === file) reads++; });
      const check = operation === 'review' ? () => f.call('review', {'runtime-evidence':selected.runtime.path}, f.adapter)
        : operation === 'record' ? () => approval.record() : () => f.promote(destination, grant);
      await assert.rejects(check, /originally issued contact brief physical identity changed/);
      assert.equal(reads, 0);
    } finally {
      t.mock.restoreAll();
      fs.rmSync(file);
      fs.renameSync(held, file);
    }
  });
});

test('promotion opens the portable copy source with its original contact file identity', async t => {
  const f = contactReleaseFixture(t);
  const contact = f.select('issued-copy');
  const approved = await f.review('issued-copy-reviewer', 'pass', contact.runtime.path);
  const recorded = await approved.record();
  const destination = 'assets/models/contact-copy';
  const grant = f.grantFor(destination, recorded.decision);
  const relative = path.posix.dirname(f.observations.package.path) + '/performance.glb';
  const file = path.join(f.root, relative);
  const original = fs.lstatSync(file, {bigint:true});
  const held = file + '.original-fixture';
  const preflight = f.adapter.preflightReleaseContact;
  const regular = runtimeFiles.regularFile;
  let swapped = false, replacementReads = 0;
  monitorDescriptorReads(t, fd => {
    if (!swapped) return;
    const stat = fs.fstatSync(fd, {bigint:true});
    const replacement = fs.lstatSync(file, {bigint:true});
    if (stat.ino === replacement.ino && stat.dev === replacement.dev) replacementReads++;
  });
  t.mock.method(runtimeFiles, 'regularFile', (name, readFile, options) => {
    if (name !== file || swapped) return regular(name, readFile, options);
    assert.equal(options.expectedFile?.ino, original.ino);
    fs.renameSync(file, held);
    fs.writeFileSync(file, Buffer.alloc(Number(original.size), 0x56), {flag:'wx'});
    swapped = true;
    return regular(name, readFile, options);
  });
  try {
    await assert.rejects(f.promote(destination, grant, {preflightReleaseContact(...args) {
      const check = preflight(...args);
      return ref => {
        check(ref);
        if (ref?.path === relative) return original;
      };
    }}), /retained file identity changed before reading/i);
    assert.ok(swapped);
    assert.equal(replacementReads, 0);
    assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  } finally {
    t.mock.restoreAll();
    if (swapped) {
      fs.unlinkSync(file);
      fs.renameSync(held, file);
    }
  }
});

test('new contact receipt paths cannot turn unchanged rejected observations into a pass', async t => {
  const f = contactReleaseFixture(t);
  const first = f.select('original'), second = f.select('reissued');
  assert.notEqual(first.selection.measurement.sha256, second.selection.measurement.sha256);
  const rejected = await f.review('original-reviewer', 'revise', first.runtime.path);
  await rejected.record();
  const copied = await f.review('another-reviewer', 'pass', second.runtime.path);
  assert.notEqual(copied.exact.subject, rejected.exact.subject);
  assert.equal(copied.exact.observationsFingerprint, rejected.exact.observationsFingerprint);
  await assert.rejects(copied.record(), /changed candidate bytes or runtime observations/);
  const fresh = f.select('remeasured', {gap:0.0001});
  const corrected = await f.review('updated-reviewer', 'pass', fresh.runtime.path);
  assert.notEqual(corrected.exact.observationsFingerprint, rejected.exact.observationsFingerprint);
  assert.equal((await corrected.record()).verdict, 'pass');
});

test('calibrated contact rechecks the exact timing receipt and private measurements when recording', async t => {
  for (const boundary of ['after review', 'during decision commitment']) await t.test(boundary, async t => {
    const f = contactReleaseFixture(t);
    const contact = f.select('current');
    const approval = await f.review('contact-reviewer', 'pass', contact.runtime.path);
    const decision = path.join(f.root, f.scope.host, 'decisions/final-model/000001.json');
    const changed = path.join(f.root, boundary === 'after review' ? contact.selection.timing.path : contact.report.path);
    const mutate = () => fs.appendFileSync(changed, ' ');
    if (boundary === 'after review') mutate();
    else {
      const link = fs.linkSync;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to === decision) mutate();
      });
    }
    await assert.rejects(approval.record(), /Performance input changed|evidence changed/);
    assert.equal(fs.existsSync(decision), false);
    assert.equal(latest(f.root, f.scope, 'final-model'), undefined);
  });
});

test('calibrated contact evidence loss after the publication move withdraws the owned destination', async t => {
  const f = contactReleaseFixture(t);
  const contact = f.select('current');
  const review = await f.review('contact-reviewer', 'pass', contact.runtime.path);
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await review.record()).decision);
  const move = afterPublicationMove(t, f, () => fs.appendFileSync(path.join(f.root, contact.report.path), ' '));
  await assert.rejects(f.promote(destination, grant), /Performance input changed|evidence changed/);
  assert.deepEqual(move.mock.calls.map(call => call.arguments[2].action), ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(file => file.endsWith('-published.json')));
});

test('approved portable fixtures publish only the runtime inventory and preserve configured libraries', async t => {
  const f = releaseFixture(t);
  const review = await f.review('fixture-runtime-reviewer');
  const decision = (await review.record()).decision;
  const forbidden = 'assets/models/private-library';
  const invalid = f.grantFor(forbidden, decision);
  await assert.rejects(f.promote(forbidden, invalid), /read-only asset libraries/);
  assert.equal(fs.existsSync(f.library), false);
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, decision);
  const promoted = await f.promote(destination, grant);
  assert.equal(promoted.promoted, true);
  assert.deepEqual(fs.readdirSync(path.join(f.root, destination)).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'assets/models')), ['smith']);
  for (const file of promoted.output) assert.equal(fs.statSync(path.join(f.root, file.path)).nlink, 1);
  assert.deepEqual(await f.promote(destination, grant), promoted);
});

test('a performance author cannot record a passing review or authorize promotion', async t => {
  for (const route of ['record', 'review loop']) {
    await t.test(route, async t => {
      const f = releaseFixture(t);
      const independentReviewer = /Use an independent adversarial reviewer or a strictly higher reasoning effort/;
      let loop, invocations = 0;
      let invocationId = 'author';
      if (route === 'record') {
        const selfReview = await f.review('author');
        await assert.rejects(selfReview.record(), independentReviewer);
      } else {
        const workers = [{id:'author', model:'fixture', effort:'low'}];
        const profile = {model:'fixture', mode:'higher-effort', effort:'high'};
        const session = {
          availableReviewers: () => [profile],
          review(candidate, selected) {
            assert.deepEqual(selected, profile);
            assert.match(candidate.subject, /^final-model\/[a-f0-9]{64}$/);
            invocations++;
            return {subject:candidate.subject, reviewer:{...selected, id:invocationId}, verdict:'pass',
              summary:'Synthetic playback review for the current candidate.', findings:[]};
          },
          revise() { assert.fail('A self-review must be refused before any revision or record.'); }
        };
        loop = () => runReviewLoop(f.root, {manifest:f.manifest.path, runtimeEvidence:f.scope.host + '/device.json', workers},
          f.adapter, session);
        await assert.rejects(loop(), /Use an independent adversarial reviewer|Reviewer invocation did not match the selected fresh profile/);
        assert.equal(invocations, 1);
        assert.equal(fs.existsSync(path.join(f.root, f.scope.host, 'model-receipts')), false);
      }
      assert.equal(latest(f.root, f.scope, 'final-model'), undefined);
      const blockedDestination = 'assets/models/unreviewed-smith';
      await assert.rejects(f.promote(blockedDestination, f.grantFor(blockedDestination, f.verified)), /current passing final model review/);
      assert.equal(fs.existsSync(path.join(f.root, blockedDestination)), false);

      invocationId = 'independent-reviewer';
      if (loop) {
        assert.equal((await loop()).verdict, 'pass');
        assert.equal(invocations, 2);
      } else {
        assert.equal((await (await f.review(invocationId)).record()).verdict, 'pass');
      }
      const accepted = latest(f.root, f.scope, 'final-model');
      assert.equal(accepted.value.verdict, 'pass');
      assert.equal(accepted.value.reviewer, invocationId);
      const destination = 'assets/models/smith';
      assert.equal((await f.promote(destination, f.grantFor(destination, accepted.ref))).promoted, true);
    });
  }
});

test('a completed promotion retry rejects changes during the final destination hash without withdrawing it', async t => {
  for (const changed of ['profile', 'authorization']) {
    await t.test(changed, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('retry-reviewer');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const promoted = await f.promote(destination, grant);
      const receipt = path.join(f.root, promoted.receipt.path);
      const completion = receipt.replace(/-published\.json$/, '-complete.json');
      const glb = path.join(f.root, destination, 'performance.glb');
      const exact = [receipt, completion, glb].map(file => fs.readFileSync(file));
      const target = changed === 'profile' ? f.observations.artifacts.profile : grant;
      const hash = runtimeFiles.hash;
      let outputHashes = 0;
      t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
        const digest = hash(file, ...options);
        if (file === glb && ++outputHashes === 2)
          fs.appendFileSync(path.join(f.root, target.path), '\n');
        return digest;
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed|Runtime review evidence changed/);
      assert.equal(outputHashes, 2);
      assert.deepEqual([receipt, completion, glb].map(file => fs.readFileSync(file)), exact);
    });
  }
});

test('a completed promotion retry retains the exact initialization and rig approval', async t => {
  for (const changed of ['initialization', 'rig approval', 'new rig approval']) {
    await t.test(changed, async t => {
      const f = releaseFixture(t);
      let rig = changed === 'new rig approval' ? undefined
        : f.save(f.scope.host + '/fixture-rig.json', {fixture: 'original'});
      const run = f.adapter.run;
      t.mock.method(f.adapter, 'run', async operation => {
        const result = await run(operation);
        return rig ? { ...result, rigApproval: { review: rig } } : result;
      });
      const accepted = await f.review('ownership-reviewer');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const promoted = await f.promote(destination, grant);
      const receipt = path.join(f.root, promoted.receipt.path);
      const completion = receipt.replace(/-published\.json$/, '-complete.json');
      const glb = path.join(f.root, destination, 'performance.glb');
      const exact = [receipt, completion, glb].map(file => fs.readFileSync(file));
      if (changed === 'initialization') {
        const init = path.join(f.root, f.scope.host, 'init-result.json');
        const value = JSON.parse(fs.readFileSync(init, 'utf8'));
        fs.writeFileSync(init, JSON.stringify({ ...value, requestId: 'different-initialization' }));
      } else {
        rig = f.save(f.scope.host + '/another-fixture-rig.json', {fixture: 'changed'});
      }
      const expected = changed === 'initialization' ? /different performance initialization/ : /different performance rig approval/;
      await assert.rejects(f.promote(destination, grant), expected);
      assert.deepEqual([receipt, completion, glb].map(file => fs.readFileSync(file)), exact);
    });
  }
});

test('portable evidence refuses private aliases before opening any package member', async t => {
  for (const name of ['package.json', 'bindings.json', 'performance.glb']) {
    await t.test(name, async t => {
      const f = releaseFixture(t);
      const candidate = path.join(f.root, f.scope.staging, 'portable', name);
      const alias = path.join(f.root, f.save('private/capture.bin', 'fixture').path);
      fs.unlinkSync(candidate);
      fs.linkSync(alias, candidate);
      monitorPathReads(t, file => {
        assert.notEqual(file, candidate, 'a staged private alias must stay unopened');
      });
      await assert.rejects(f.review('fixture-runtime-reviewer'), /single-link/);
    });
  }
});

test('runtime review and receipt commit require a digest-bound retained brief', async t => {
  const f = releaseFixture(t);
  const state = path.join(f.root, f.scope.host, 'state.json');
  const original = fs.readFileSync(state, 'utf8');
  const value = JSON.parse(original);
  const unpinned = JSON.stringify({ ...value, brief:value.brief.path });
  fs.writeFileSync(state, unpinned);
  await assert.rejects(f.review('reviewer-one'), /retained performance brief identity/);
  fs.writeFileSync(state, original);
  const accepted = await f.review('reviewer-two');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) fs.writeFileSync(state, unpinned);
  });
  await assert.rejects(f.promote(destination, grant), /retained performance brief identity/);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion'))
    .some(entry => /-(?:published|complete)\.json$/.test(entry)));
});

test('renaming runtime evidence and its artifacts cannot convert a revised candidate to a pass', async t => {
  const f = releaseFixture(t);
  const revise = await f.review('reviewer-one', 'revise');
  await revise.record();
  const copiedArtifact = f.save(f.scope.taskRoot + '/new-movie.json', {fixture:'closeUp'});
  assert.equal(copiedArtifact.sha256, f.observations.artifacts.closeUp.sha256);
  const renamed = f.save(f.scope.taskRoot + '/renamed-evidence.json', {...f.observations,
    artifacts:{...f.observations.artifacts, closeUp:copiedArtifact}});
  const passRenamed = await f.review('reviewer-two', 'pass', renamed.path);
  assert.notEqual(passRenamed.exact.subject, revise.exact.subject);
  assert.equal(passRenamed.exact.observationsFingerprint, revise.exact.observationsFingerprint);
  await assert.rejects(passRenamed.record(), /changed candidate bytes or runtime observations/);
  const changed = f.save(f.scope.taskRoot + '/updated-evidence.json', {...f.observations,
    timing:{...f.observations.timing, observedFrames:121}});
  const passChanged = await f.review('reviewer-three', 'pass', changed.path);
  assert.equal((await passChanged.record()).verdict, 'pass');
});

test('independent approval respects rejected runtime observations across multiple parent versions', async t => {
  const parent = releaseFixture(t);
  const revise = await parent.review('reviewer-parent', 'revise');
  await revise.record();
  const middle = fixture(t, {sharedRoot:parent.root, version:'line-v2', parentManifest:parent.manifest});
  const child = releaseFixture(t, {sharedRoot:parent.root, version:'line-v3', parentManifest:middle.manifest});
  const cosmetic = child.save(child.scope.host + '/device-cosmetic.json', {...child.observations,
    device:'  Synthetic Publication. protocol Fixture  ', checks:{...child.observations.checks, audioSync:true}});
  const passing = await child.review('reviewer-child', 'pass', cosmetic.path);
  assert.notEqual(passing.exact.subject, revise.exact.subject);
  assert.equal(passing.exact.observationsFingerprint, revise.exact.observationsFingerprint);
  await assert.rejects(passing.record(), /changed candidate bytes or runtime observations/);
  const revised = child.save(child.scope.host + '/measured.json', {...child.observations,
    artifacts:{...child.observations.artifacts, profile:child.save(child.scope.host + '/new-profile.json', {measurements:[2, 4]})}});
  const fixed = await child.review('reviewer-fixed', 'pass', revised.path);
  assert.equal((await fixed.record()).verdict, 'pass');
});

test('runtime review cannot reuse rejected observations by omitting a parent manifest', async t => {
  const rejected = releaseFixture(t);
  await (await rejected.review('reviewer-one', 'revise')).record();
  const sibling = releaseFixture(t, {sharedRoot:rejected.root, version:'unrelated-version'});
  const passing = await sibling.review('fresh-reviewer');
  await assert.rejects(passing.record(), /changed exact subject|changed candidate bytes or runtime observations/);
  assert.equal(latest(sibling.root, sibling.scope, 'final-model'), undefined);
});

test('runtime audio checks approved bytes and protected VOICE ownership before opening the reference', async t => {
  const f = releaseFixture(t, {voiced:true});
  const protectedPath = f.scope.host + '/protected-clone.wav';
  const protectedFile = path.join(f.root, protectedPath);
  fs.copyFileSync(path.join(f.root, f.observations.audioFile.path), protectedFile);
  declareReleaseTranscript(f, protectedPath);
  let protectedReads = 0;
  monitorPathReads(t, file => {
    if (file === protectedFile) protectedReads++;
  });
  const hash = runtimeFiles.hash;
  t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
    assert.notEqual(file, protectedFile, 'private runtime candidate must not be opened for hashing');
    return hash(file, ...args);
  });
  const evidence = (name, sha256) => f.save(f.scope.host + '/' + name + '.json', {
    ...f.observations, audioFile:{path:protectedPath, sha256}
  });
  const changed = evidence('wrong-digest', 'f'.repeat(64));
  await assert.rejects(f.call('review', {'runtime-evidence':changed.path}, f.adapter), /different audio bytes/);
  const same = evidence('matching-digest', f.observations.audioFile.sha256);
  await assert.rejects(f.call('review', {'runtime-evidence':same.path}, f.adapter), /protected VOICE cloning reference/);
  assert.equal(protectedReads, 0);
});

test('runtime review and promotion check dialogue authority through physical WAV reads', async t => {
  for (const [operation, authority] of [['review', 'dialogue'], ['promote', 'distribution'], ['promote', 'dialogue']]) {
    for (const boundary of ['before opening', 'descriptor open', 'first chunk', 'authorized']) {
      if (operation === 'promote' && authority === 'dialogue' && boundary !== 'first chunk') continue;
      await t.test(operation + ' ' + (boundary === 'authorized' ? 'keeps current authority' : 'loses ' + authority + ' authority ' + boundary), async t => {
        const f = releaseFixture(t, { voiced:true, publishedAudio:true, recording:true });
        const { audioFile: output, clock: playable } = f.observations;
        const purpose = 'Synthetic runtime audio custody', take = { output, language:'en', playable };
        const evidence = f.save(f.scope.host + '/dialogue-rights.json', { fixture:true });
        const authorization = f.save(f.scope.host + '/dialogue-grant.json', {
          schemaVersion:'hephaera-performance-dialogue-use/v1', task:f.scope.task, purpose, take, allowed:true, evidence
        });
        const audio = { kind:'recording', ...take, authorization };
        const runNative = f.adapter.run;
        t.mock.method(f.adapter, 'run', async (...args) => {
          const result = await runNative(...args);
          const { assertReadAuthority } = voiceHandoff.admitSnapshot(f.root, f.scope.task, purpose, audio);
          return { ...result, dialogueRead:{ output, assertReadAuthority } };
        });
        const destination = 'assets/models/smith';
        const approved = operation === 'promote' && await f.review('reviewer-one');
        const grant = approved && f.grantFor(destination, (await approved.record()).decision);
        const distribution = grant && JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8')).audioDistribution;
        const revocable = path.join(f.root, (authority === 'distribution' ? distribution.rights : evidence).path);
        const independentRights = distribution && fs.statSync(path.join(f.root, distribution.rights.path), { bigint:true });
        const wav = path.join(f.root, output.path), size = fs.statSync(wav).size;
        const { dev, ino } = fs.statSync(wav, { bigint:true });
        const { openSync, closeSync, readFileSync, readSync } = fs;
        const originalHash = runtimeFiles.hash, descriptors = new Set(), reads = [], attemptsAfterRevocation = [];
        const observedOptimized = [];
        let hashes = 0, active = false, opened = 0, closed = 0, revoked = false, launches = 0;
        function revoke() {
          fs.unlinkSync(revocable);
          revoked = true;
        }
        const moveDirectory = f.adapter.moveDirectory;
        t.mock.method(f.adapter, 'moveDirectory', (...args) => {
          if (args[2].action === 'publish') launches++;
          return moveDirectory(...args);
        });
        t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
          if (file !== wav || ++hashes !== (operation === 'review' ? 1 : 2)) return originalHash(file, ...args);
          active = true;
          try {
            if (boundary === 'before opening') revoke();
            return originalHash(file, ...args);
          } finally { active = false; }
        });
        t.mock.method(fs, 'openSync', (file, ...args) => {
          if (file === wav && revoked) attemptsAfterRevocation.push('openSync');
          const fd = openSync(file, ...args);
          if (active && file === wav) {
            const physical = fs.fstatSync(fd, { bigint:true });
            assert.deepEqual([physical.dev, physical.ino], [dev, ino]);
            descriptors.add(fd);
            opened++;
            if (boundary === 'descriptor open') revoke();
          }
          return fd;
        });
        t.mock.method(fs, 'closeSync', fd => {
          if (descriptors.delete(fd)) closed++;
          return closeSync(fd);
        });
        t.mock.method(fs, 'readSync', (fd, ...args) => {
          if (!descriptors.has(fd)) return readSync(fd, ...args);
          if (revoked) attemptsAfterRevocation.push('readSync');
          const count = readSync(fd, ...args);
          reads.push(count);
          if (boundary === 'first chunk' && reads.length === 1) revoke();
          return count;
        });
        t.mock.method(fs, 'readFileSync', (file, ...args) => {
          const stat = typeof file === 'number' ? fs.fstatSync(file, { bigint:true }) : undefined;
          const kind = stat?.dev === dev && stat?.ino === ino ? 'descriptor readFileSync'
            : file === wav ? 'path readFileSync' : undefined;
          if (kind) {
            observedOptimized.push(kind);
            if (revoked) attemptsAfterRevocation.push(kind);
          }
          return readFileSync(file, ...args);
        });
        const control = fs.openSync(wav, 'r');
        try {
          const descriptorBytes = fs.readFileSync(control);
          assert.deepEqual(descriptorBytes, fs.readFileSync(wav));
          assert.equal(createHash('sha256').update(descriptorBytes).digest('hex'), output.sha256);
        } finally { fs.closeSync(control); }
        assert.deepEqual(observedOptimized, ['descriptor readFileSync', 'path readFileSync']);
        const command = operation === 'review' ? f.review('reviewer-one') : f.promote(destination, grant);
        if (boundary === 'authorized') {
          const result = await command;
          assert.equal(operation === 'review' ? result.exact.observedChecksPassed : result.promoted, true);
          assert.deepEqual(reads, [65536, size - 65536, 0]);
          assert.equal(launches, operation === 'promote' ? 1 : 0);
        } else {
          const error = await command.then(() => undefined, reason => reason);
          assert.ok(revoked);
          assert.deepEqual(attemptsAfterRevocation, [], 'no WAV read may be attempted after authority is lost');
          assert.deepEqual(reads, boundary === 'first chunk' ? [65536] : []);
          assert.match(error?.message ?? '', authority === 'dialogue'
            ? /Dialogue-use authorization or supporting evidence changed/ : /Runtime review evidence changed/);
          if (operation === 'promote' && authority === 'dialogue') {
            const distributionRights = path.join(f.root, distribution.rights.path);
            const current = fs.statSync(distributionRights, { bigint:true });
            assert.deepEqual([current.dev, current.ino, current.mtimeNs], [independentRights.dev, independentRights.ino, independentRights.mtimeNs]);
            assert.deepEqual(identity(f.root, distribution.rights), distribution.rights);
          }
          assert.equal(launches, 0);
          assert.equal(fs.existsSync(path.join(f.root, destination)), false);
        }
        assert.equal(opened, boundary === 'before opening' ? 0 : 1);
        assert.equal(closed, opened);
        assert.deepEqual(attemptsAfterRevocation, []);
      });
    }
  }
});

test('the dialogue WAV cannot masquerade as runtime evidence or a build artifact', async t => {
  const f = releaseFixture(t, { voiced:true, recording:true });
  const audio = f.observations.audioFile;
  const evidence = f.save(f.scope.host + '/wrong-build.json', { ...f.observations, build:audio });
  const opens = [];
  monitorPathReads(t, file => { if (file === path.join(f.root, audio.path)) opens.push(file); });
  await assert.rejects(f.review('raw-audio', 'pass', audio.path), /Dialogue bytes cannot serve/);
  await assert.rejects(f.review('audio-build', 'pass', evidence.path), /Dialogue bytes cannot serve/);
  assert.deepEqual(opens, []);
});

test('the source WAV cannot serve as promotion authorization or supporting metadata', async t => {
  const f = releaseFixture(t, { voiced:true, publishedAudio:true, recording:true, privateRecording:true });
  const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const current = f.grantFor(destination, (await accepted.record()).decision);
  const grant = JSON.parse(fs.readFileSync(path.join(f.root, current.path), 'utf8'));
  const supplied = [
    f.sourceAudio,
    f.save(f.scope.host + '/wav-as-promotion-evidence.json', { ...grant, evidence:f.sourceAudio }),
    f.save(f.scope.host + '/wav-as-distribution-rights.json',
      { ...grant, audioDistribution:{ ...grant.audioDistribution, rights:f.sourceAudio } })
  ];
  const requests = [], destinationPath = path.join(f.root, destination), wav = path.join(f.root, f.sourceAudio.path);
  monitorPathReads(t, file => { if (file === wav) requests.push(file); });
  for (const approval of supplied) {
    await assert.rejects(f.promote(destination, approval), /Dialogue bytes cannot serve as review or promotion metadata/);
    assert.deepEqual(requests, [], 'the exact private source WAV must stay unopened');
    assert.equal(fs.existsSync(destinationPath), false);
  }
  assert.equal((await f.promote(destination, current)).promoted, true);
  assert.deepEqual(requests, [], 'valid distribution hashes the independently declared public copy');
});

function declarePlaybackVoice(f, stagingRoot, output, published = false) {
  const identity = { task:'foreign-playback-voice', domain:'VOICE', modality:'preset-speech', asset:'foreign-take', version:'v1' };
  const state = f.save(mediaState.statePath(identity), { ...identity, schemaVersion:'hephaera-media-asset/v1',
    nativeRequestId:mediaState.nativeId(identity), policySha256:'f'.repeat(64), stagingRoot,
    references:[], brief:f.save(f.scope.host + '/foreign-voice-brief.json', { fixture:true }) });
  const events = path.posix.dirname(state.path) + '/events';
  function event(sequence, previousSha256, kind, data) {
    return f.save(events + '/' + String(sequence).padStart(6, '0') + '.json', { schemaVersion:'hephaera-media-event/v1',
      sequence, previousSha256, assetSha256:state.sha256, kind, data, recordedAt:'2098-01-01T00:00:00Z' });
  }
  if (!output) return;
  const candidate = event(1, null, 'candidate', { outputs:[output] });
  if (published) {
    const runtimeDirectory = path.posix.dirname(output.path), target = { directory:runtimeDirectory };
    event(2, candidate.sha256, 'promotion-completed', { target, outputs:[output], runtimeDirectory, runtimeOutputs:[output] });
  }
}

test('runtime audio stays unopened when another private take claims its physical path', async t => {
  for (const kind of ['retained managed', 'pending custom staging']) await t.test(kind, async t => {
    const f = releaseFixture(t, { voiced:true, recording:true, publishedAudio:true, privateRecording:true });
    const staging = 'private/foreign-staging';
    const offered = f.save(kind === 'retained managed' ? 'private/other-managed.wav' : staging + '/unrecorded.wav',
      'Synthetic unrelated bytes with no playback authority.');
    declarePlaybackVoice(f, staging, kind === 'retained managed' ? offered : undefined);
    const attempted = { path:offered.path, sha256:f.sourceAudio.sha256 };
    const evidence = f.save(f.scope.host + '/wrong-physical-audio.json', { ...f.observations, audioFile:attempted });
    expiringRecording(t, f);
    const file = path.join(f.root, offered.path), opened = [], positive = [];
    const publicCopy = path.join(f.root, f.observations.audioFile.path), original = path.join(f.root, f.sourceAudio.path);
    monitorPathReads(t, target => {
      if (target === file) opened.push(target);
      if (target === publicCopy || target === original) positive.push(target);
    });
    const rejection = await f.review('denied-private-audio', 'pass', evidence.path).then(() => undefined, error => error);
    assert.deepEqual(opened, []);
    assert.match(rejection?.message ?? '', /VOICE-managed input/);
    const direct = f.save(f.scope.host + '/exact-original-audio.json', { ...f.observations, audioFile:f.sourceAudio });
    assert.equal((await f.review('approved-original', 'pass', direct.path)).exact.observedChecksPassed, true);
    assert.equal((await f.review('approved-public-copy')).exact.observedChecksPassed, true);
    assert.ok(positive.includes(original) && positive.includes(publicCopy));
    assert.deepEqual(opened, []);
  });
});

test('runtime audio accepts the exact completed public VOICE output and rejects a stale physical file', async t => {
  const f = releaseFixture(t, { voiced:true, recording:true, publishedAudio:true, privateRecording:true });
  const output = f.observations.audioFile, wav = path.join(f.root, output.path), opened = [];
  declarePlaybackVoice(f, 'private/other-staging', output, true);
  monitorPathReads(t, file => { if (file === wav) opened.push(file); });
  assert.equal((await f.review('exact-public-voice')).exact.observedChecksPassed, true);
  assert.ok(opened.length > 0);
  const later = new Date('2098-01-02T00:00:00Z');
  fs.utimesSync(wav, later, later);
  opened.length = 0;
  await assert.rejects(f.review('stale-public-voice'), /VOICE-managed input/);
  assert.deepEqual(opened, []);
});

function expiringRecording(t, f) {
  const deadline = '2044-01-01T00:00:00Z', purpose = 'Synthetic bounded dialogue commitment';
  const output = f.sourceAudio, take = { output, language:'en', playable:f.observations.clock };
  const evidence = f.save(f.scope.host + '/expiring-dialogue-evidence.json', { fixture:true });
  const authorization = f.save(f.scope.host + '/expiring-dialogue-grant.json', {
    schemaVersion:'hephaera-performance-dialogue-use/v1', task:f.scope.task, purpose, take, evidence, allowed:true, expiresAt:deadline
  });
  const native = f.adapter.run;
  t.mock.method(f.adapter, 'run', async (...args) => {
    const result = await native(...args);
    const { assertReadAuthority } = voiceHandoff.admitSnapshot(f.root, f.scope.task, purpose, { ...take, kind:'recording', authorization });
    return { ...result, dialogueRead:{ output, assertReadAuthority } };
  });
  let expired = false;
  t.mock.method(Date, 'now', () => Date.parse(deadline) + (expired ? 1 : -1));
  return () => { expired = true; };
}

test('final recording refuses the exact selected WAV before opening the decision evidence', async t => {
  const f = releaseFixture(t, { voiced:true, recording:true });
  const expire = expiringRecording(t, f);
  const opened = [], wav = path.join(f.root, f.sourceAudio.path);
  monitorPathReads(t, file => { if (file === wav) opened.push(file); });
  expire();
  await assert.rejects(f.call('record', { kind:'final-model', reviewer:'fixture', evidence:f.sourceAudio.path }, f.adapter),
    /Dialogue bytes cannot serve as review or promotion metadata/);
  assert.deepEqual(opened, []);
  assert.equal(latest(f.root, f.scope, 'final-model'), undefined);
});

test('runtime review and final decision commitments recheck dialogue before and after linking', async t => {
  for (const operation of ['review', 'record']) {
    for (const boundary of ['before link', 'after link']) await t.test(operation + ' ' + boundary, async t => {
      const f = releaseFixture(t, { voiced:true, recording:true });
      const expire = expiringRecording(t, f);
      const retained = operation === 'record' && await f.review('reviewer-one');
      const directory = path.join(f.root, f.scope.host, operation === 'review' ? 'runtime-review' : 'decisions/final-model');
      const wav = path.join(f.root, f.sourceAudio.path);
      const physical = fs.statSync(wav, { bigint:true }), readAttempts = [];
      const { fsyncSync, linkSync } = fs;
      const originalHash = runtimeFiles.hash, pending = new Set();
      let invalidated = false, linked = false, verifiedAudio = false;
      t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
        const digest = originalHash(file, ...args);
        if (file === wav) verifiedAudio = digest === f.sourceAudio.sha256;
        return digest;
      });
      function invalidate() {
        assert.ok(verifiedAudio, 'the real selected WAV hash completed before the review transaction');
        invalidated = true;
        expire();
      }
      const afterExpiry = file => { if (invalidated && file === wav) readAttempts.push('path'); };
      monitorPathReads(t, afterExpiry);
      monitorDescriptorReads(t, fd => {
        if (!invalidated) return;
        const opened = fs.fstatSync(fd, { bigint:true });
        if (opened.dev === physical.dev && opened.ino === physical.ino) readAttempts.push('descriptor');
      }, afterExpiry);
      const openSync = fs.openSync;
      t.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = openSync(file, ...args);
        if (typeof file === 'string' && args[0] === 'wx+' && path.dirname(file) === directory && file.endsWith('.pending'))
          pending.add(fd);
        return fd;
      });
      t.mock.method(fs, 'fsyncSync', fd => {
        fsyncSync(fd);
        if (boundary === 'before link' && pending.has(fd) && !invalidated) invalidate();
      });
      t.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to);
        if (path.dirname(to) === directory && /^(?:[a-f0-9]{64}|000001)\.json$/.test(path.basename(to))) {
          linked = true;
          if (boundary === 'after link') invalidate();
        }
      });
      const command = retained ? retained.record() : f.review('reviewer-one');
      await assert.rejects(command, /Dialogue-use grant expired/);
      assert.ok(invalidated);
      assert.deepEqual(readAttempts, []);
      assert.equal(linked, boundary === 'after link');
      assert.ok(!fs.readdirSync(directory).some(name => /^(?:[a-f0-9]{64}|000001)\.json$/.test(name)));
      assert.equal(latest(f.root, f.scope, 'final-model'), undefined);
    });
  }
});

test('runtime review and recording retire a new link when an observation or manifest changes', async t => {
  for (const operation of ['review', 'record']) {
    for (const [boundary, file] of [['before link', 'observation'], ['after link', 'observation'],
      ['before link', 'manifest'], ['after link', 'manifest']]) await t.test(operation + ' ' + file + ' ' + boundary, async t => {
      const f = releaseFixture(t, { voiced:true, recording:true });
      expiringRecording(t, f);
      const first = await f.review('reviewer-one'), original = await first.record();
      const replay = f.save(f.scope.host + '/second-playbackLog.json', { fixture:'another full playback' });
      const evidence = f.save(f.scope.host + '/second-runtime.json', { ...f.observations,
        artifacts:{ ...f.observations.artifacts, playbackLog:replay } });
      const review = () => f.review('reviewer-two', 'pass', evidence.path);
      const next = operation === 'record' && await review();
      const directories = ['runtime-review', 'decisions/final-model'].map(name => path.join(f.root, f.scope.host, name));
      const directory = directories[operation === 'review' ? 0 : 1];
      const retained = [original.decision.path, first.exact.reviewedRuntimePath,
        ...(next ? [next.exact.reviewedRuntimePath] : [])].map(name => path.join(f.root, name));
      const previous = retained.map(file => fs.readFileSync(file));
      const names = folder => fs.readdirSync(folder).filter(name => /^(?:[a-f0-9]{64}|[0-9]{6})\.json$/.test(name)).sort();
      const previousNames = directories.map(names);
      const manifestFile = path.join(f.root, f.manifest.path);
      const originalManifest = fs.readFileSync(manifestFile);
      const { openSync, fsyncSync, linkSync } = fs;
      let pending, changed = false, linked = false;
      function alterEvidence() {
        fs.appendFileSync(path.join(f.root, file === 'manifest' ? f.manifest.path : replay.path), ' Evidence changed during commitment.');
        changed = true;
      }
      t.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = openSync(file, ...args);
        if (typeof file === 'string' && args[0] === 'wx+' && path.dirname(file) === directory && file.endsWith('.pending'))
          pending = fd;
        return fd;
      });
      t.mock.method(fs, 'fsyncSync', fd => {
        fsyncSync(fd);
        if (boundary === 'before link' && !changed && fd === pending) alterEvidence();
      });
      t.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to);
        if (path.dirname(to) === directory && /^(?:[a-f0-9]{64}|000002)\.json$/.test(path.basename(to))) {
          linked = true;
          if (boundary === 'after link') alterEvidence();
        }
      });
      await assert.rejects(next ? next.record() : review(), file === 'manifest'
        ? /Retained runtime review evidence changed during commitment.*manifest\.json/
        : /Runtime observation evidence changed during review commitment.*second-playbackLog/);
      assert.ok(changed);
      assert.equal(linked, boundary === 'after link');
      assert.deepEqual(directories.map(names), previousNames);
      assert.deepEqual(retained.map(file => fs.readFileSync(file)), previous);
      if (file === 'manifest') {
        assert.throws(() => latest(f.root, f.scope, 'final-model'), /Performance input changed.*manifest\.json/);
        fs.writeFileSync(manifestFile, originalManifest);
      }
      assert.deepEqual(latest(f.root, f.scope, 'final-model').ref, original.decision);
    });
  }
});

test('losing dialogue authority during fresh publication completion withdraws the exact owned output', async t => {
  for (const boundary of ['before completion link', 'after completion link', 'prior completed publication']) {
    await t.test(boundary, async t => {
      const f = releaseFixture(t, { voiced:true, recording:true, publishedAudio:true });
      const expire = expiringRecording(t, f);
      const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const target = path.join(f.root, destination), publication = path.join(f.root, f.scope.host, 'promotion');
      if (boundary === 'prior completed publication') {
        const completed = await f.promote(destination, grant);
        const published = path.join(f.root, completed.receipt.path), marker = published.replace(/-published\.json$/, '-complete.json');
        const original = [target, published, marker].map(file => fs.statSync(file, { bigint:true }).ino);
        expire();
        await assert.rejects(f.promote(destination, grant), /Dialogue-use grant must be current/);
        assert.deepEqual([target, published, marker].map(file => fs.statSync(file, { bigint:true }).ino), original);
        assert.deepEqual(identity(f.root, completed.receipt), completed.receipt);
        return;
      }
      const { openSync, fsyncSync, linkSync } = fs;
      let pending, owner, withdrawn, invalidated = false, linked = false;
      function invalidate() {
        assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-published.json')));
        owner = fs.statSync(target, { bigint:true });
        invalidated = true;
        expire();
      }
      t.mock.method(fs, 'openSync', (file, ...args) => {
        const fd = openSync(file, ...args);
        if (typeof file === 'string' && args[0] === 'wx+' && /-complete\.json\.[a-f0-9-]+\.pending$/.test(file)) pending = fd;
        return fd;
      });
      t.mock.method(fs, 'fsyncSync', fd => {
        fsyncSync(fd);
        if (boundary === 'before completion link' && fd === pending && !invalidated) invalidate();
      });
      t.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to);
        if (to.endsWith('-complete.json')) {
          linked = true;
          if (boundary === 'after completion link') invalidate();
        }
      });
      const moveDirectory = f.adapter.moveDirectory;
      t.mock.method(f.adapter, 'moveDirectory', (...args) => {
        const move = args[2];
        if (move.action === 'withdraw') {
          assert.equal(move.source, destination);
          withdrawn = fs.statSync(path.join(f.root, move.source), { bigint:true });
        }
        return moveDirectory(...args);
      });
      await assert.rejects(f.promote(destination, grant), /Dialogue-use grant (?:must be current|expired)/);
      assert.ok(invalidated);
      assert.equal(linked, boundary === 'after completion link');
      assert.ok(!fs.existsSync(target));
      assert.ok(!fs.readdirSync(publication).some(name => /-(?:published|complete)\.json$/.test(name)));
      assert.ok(withdrawn, 'withdrawal must use the owned directory mover');
      assert.deepEqual([withdrawn.dev, withdrawn.ino], [owner.dev, owner.ino]);
      assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-intent.json')));
    });
  }
});

test('completion preserves a byte-identical publication receipt with a foreign physical identity', async t => {
  for (const boundary of ['before completion link', 'after completion link']) await t.test(boundary, async t => {
    const f = releaseFixture(t, { voiced:true, recording:true, publishedAudio:true });
    const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
    const grant = f.grantFor(destination, (await accepted.record()).decision);
    const target = path.join(f.root, destination), publication = path.join(f.root, f.scope.host, 'promotion');
    const held = path.join(f.root, f.scope.host, 'original-published-receipt.json');
    const { openSync, fsyncSync, linkSync, unlinkSync } = fs;
    const unlinks = [];
    let pending, receipt, original, foreign, outputOwner, bytes, linked = false;
    function substitute() {
      receipt = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-published.json')));
      bytes = fs.readFileSync(receipt);
      original = fs.statSync(receipt, { bigint:true });
      outputOwner = fs.statSync(target, { bigint:true });
      fs.renameSync(receipt, held);
      fs.copyFileSync(held, receipt, fs.constants.COPYFILE_EXCL);
      foreign = fs.statSync(receipt, { bigint:true });
      assert.notEqual(foreign.ino, original.ino);
      assert.equal(foreign.nlink, 1n);
    }
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = openSync(file, ...args);
      if (typeof file === 'string' && args[0] === 'wx+' && /-complete\.json\.[a-f0-9-]+\.pending$/.test(file)) pending = fd;
      return fd;
    });
    t.mock.method(fs, 'fsyncSync', fd => {
      fsyncSync(fd);
      if (boundary === 'before completion link' && fd === pending && !foreign) substitute();
    });
    t.mock.method(fs, 'linkSync', (from, to) => {
      linkSync(from, to);
      if (to.endsWith('-complete.json')) {
        linked = true;
        if (boundary === 'after completion link') substitute();
      }
    });
    t.mock.method(fs, 'unlinkSync', file => {
      if (foreign && (file === receipt || file === held)) unlinks.push(file);
      return unlinkSync(file);
    });
    await assert.rejects(f.promote(destination, grant), /new publication receipt changed before completion/);
    assert.ok(foreign);
    assert.equal(linked, boundary === 'after completion link');
    assert.deepEqual(unlinks, []);
    assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
    assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
    assert.deepEqual([fs.readFileSync(receipt), fs.readFileSync(held)], [bytes, bytes]);
    assert.equal(fs.statSync(target, { bigint:true }).ino, outputOwner.ino);
    assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));

    const opened = [];
    const monitor = monitorPathReads(t, file => { if (file === receipt || file === held) opened.push(file); });
    await assert.rejects(f.promote(destination, grant), /requires its original physical link witness/);
    monitor();
    assert.deepEqual(opened, []);
    assert.deepEqual(unlinks, []);
    assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
    assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
    assert.deepEqual([fs.readFileSync(receipt), fs.readFileSync(held)], [bytes, bytes]);
    assert.equal(fs.statSync(target, { bigint:true }).ino, outputOwner.ino);
    assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
  });
});

test('unsuccessful current publication witnesses are retired so an exact retry can publish', async t => {
  for (const boundary of ['before receipt link', 'ordinary receipt link failure', 'after completion link']) await t.test(boundary, async sub => {
    const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const approved = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await approved.record()).decision);
    const folder = path.join(f.root, f.scope.host, 'promotion');
    const { linkSync } = fs, { revalidatePublication } = f.adapter;
    let invalidated = false, receiptLinked = false;
    const link = sub.mock.method(fs, 'linkSync', (from, to) => {
      if (boundary === 'ordinary receipt link failure' && to.endsWith('-published.json')) {
        invalidated = true;
        throw Object.assign(new Error('Fixture denies creating the receipt link.'), { code:'EACCES', syscall:'link' });
      }
      linkSync(from, to);
      if (to.endsWith('-published.json')) receiptLinked = true;
      if (boundary === 'before receipt link' ? /-published\.json-.+\.prepared\.json$/.test(to) : to.endsWith('-complete.json'))
        invalidated = true;
    });
    const deny = sub.mock.method(f.adapter, 'revalidatePublication', (...args) => {
      if (invalidated) throw new Error('Fixture temporarily invalidated publication before commitment.');
      return revalidatePublication(...args);
    });
    await assert.rejects(f.promote(destination, grant), boundary === 'ordinary receipt link failure'
      ? /denies creating the receipt link/ : /temporarily invalidated publication/);
    assert.equal(invalidated, true);
    assert.equal(receiptLinked, boundary === 'after completion link');
    assert.equal(fs.existsSync(target), false);
    link.mock.restore();
    deny.mock.restore();
    const history = fs.readdirSync(folder);
    assert.ok(!history.some(name => /-(?:published|complete)\.json$|-published\.json-.+\.(?:prepared|witness)\.json$/.test(name)));
    const preparation = boundary === 'before receipt link';
    const abandoned = history.filter(name => name.endsWith(preparation ? '.pending.prepared.json.abandoned' : '.pending.witness.json.abandoned'));
    assert.equal(abandoned.length, 1);
    const retired = path.join(folder, abandoned[0]), bytes = fs.readFileSync(retired);
    assert.equal(JSON.parse(bytes).schemaVersion, preparation ? 'hephaera-performance-publication-receipt-preparation/v1'
      : 'hephaera-performance-publication-receipt-link/v1');
    assert.equal(fs.statSync(retired).nlink, 1);
    assert.equal((await f.promote(destination, grant)).promoted, true);
    assert.deepEqual(fs.readFileSync(retired), bytes);
    assert.ok(fs.readdirSync(folder).some(name => name.endsWith('-complete.json')));
  });
});

test('publication keeps original and final composition evidence current through receipt and completion', async t => {
  const cases = ['native composition receipt', 'host composition result'].flatMap(source =>
    ['original', 'final'].flatMap(selected => ['receipt preparation', 'completion link'].map(boundary => ({ source, selected, boundary }))));
  cases.push({ source: 'native composition receipt', selected: 'original', boundary: 'completion link', replaceOutput: true });
  for (const { source, selected, boundary, replaceOutput } of cases) {
    const name = `${source} / ${selected} / ${boundary}` + (replaceOutput ? ' / unrelated runtime directory' : '');
    await t.test(name, async sub => {
      const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
      const sourcePath = source === 'native composition receipt' ? f.scope.staging + '/composition/receipt.json' : f.scope.host + '/compose-result.json';
      const order = ['original', 'staged', 'final'];
      const sources = Object.fromEntries(order.map(invocation => [invocation,
        f.save(invocation === selected ? sourcePath : sourcePath + '.' + invocation + '.json', { fixture: source, invocation })]));
      const composed = sources[selected];
      const absolute = path.join(f.root, composed.path), original = fs.readFileSync(absolute);
      const approved = await f.review('reviewer-one');
      const grant = f.grantFor(destination, (await approved.record()).decision);
      const { run } = f.adapter;
      const invocations = [], afterChange = [];
      const held = path.join(f.root, 'retained-runtime'), unrelated = path.join(target, 'other.txt');
      const unrelatedBytes = Buffer.from('Another fixture owns these bytes.');
      let originalOutputOwner, unrelatedOwner;
      let changed = false;
      sub.mock.method(f.adapter, 'run', async (...args) => {
        const native = await run(...args);
        const invocation = order[invocations.length];
        assert.ok(invocation, 'promotion verifies at entry, before moving and after moving');
        const bound = { invocation, admitted: identity(f.root, sources[invocation]), rechecks: 0 };
        invocations.push(bound);
        return { ...native, revalidateSource() {
          bound.rechecks++;
          if (changed) afterChange.push(invocation);
          try { identity(f.root, bound.admitted); }
          catch (error) {
            if (replaceOutput && changed && invocation === selected) {
              originalOutputOwner = fs.statSync(target, { bigint: true });
              fs.renameSync(target, held);
              fs.mkdirSync(target);
              fs.writeFileSync(unrelated, unrelatedBytes, { flag: 'wx' });
              unrelatedOwner = fs.statSync(target, { bigint: true });
              assert.notEqual(unrelatedOwner.ino, originalOutputOwner.ino);
            }
            throw error;
          }
        } };
      });
      const { linkSync } = fs;
      const link = sub.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to);
        const reached = boundary === 'receipt preparation' ? to.endsWith('.pending.prepared.json') : to.endsWith('-complete.json');
        if (reached && !changed) {
          assert.deepEqual(invocations.map(item => item.invocation), order);
          assert.equal(new Set(invocations.map(item => item.admitted.sha256)).size, order.length);
          assert.ok(invocations.every(item => item.rechecks > 0));
          changed = true;
          fs.appendFileSync(absolute, ' Changed retained composition evidence.');
        }
      });
      const move = sub.mock.method(f.adapter, 'moveDirectory');
      await assert.rejects(f.promote(destination, grant), error => error.message.includes(composed.path));
      assert.ok(changed);
      assert.deepEqual(afterChange, selected === 'original' ? ['original'] : ['original', 'final']);
      assert.deepEqual(move.mock.calls.map(call => call.arguments[2].action), replaceOutput ? ['publish'] : ['publish', 'withdraw']);
      const history = path.join(f.root, f.scope.host, 'promotion');
      const noReceipts = () => assert.ok(!fs.readdirSync(history).some(name => /-(?:published|complete)\.json$/.test(name)));
      noReceipts();
      function assertUnrelatedOutput() {
        assert.ok(unrelatedOwner && originalOutputOwner);
        assert.equal(fs.statSync(target, { bigint: true }).ino, unrelatedOwner.ino);
        assert.equal(fs.statSync(held, { bigint: true }).ino, originalOutputOwner.ino);
        assert.deepEqual(fs.readdirSync(target), ['other.txt']);
        assert.deepEqual(fs.readFileSync(unrelated), unrelatedBytes);
        assert.deepEqual(fs.readdirSync(held).sort(), ['bindings.json', 'package.json', 'performance.glb']);
      }
      if (replaceOutput) assertUnrelatedOutput();
      else assert.equal(fs.existsSync(target), false);
      link.mock.restore();
      fs.writeFileSync(absolute, original);
      changed = false;
      invocations.length = 0;
      if (replaceOutput) {
        await assert.rejects(f.promote(destination, grant), /retained physical publication ownership/);
        assertUnrelatedOutput();
        noReceipts();
        assert.deepEqual(move.mock.calls.map(call => call.arguments[2].action), ['publish']);
      } else {
        assert.equal((await f.promote(destination, grant)).promoted, true);
        assert.deepEqual(invocations.map(item => item.invocation), order);
        assert.ok(invocations.every(item => item.rechecks > 0));
      }
    });
  }
});

test('publication preserves the owned output when its newly issued receipt is lost or replaced', async t => {
  const cases = ['receipt link', 'completion link'].flatMap(boundary => [null, 'foreign short receipt'].map(replacement => ({ boundary, replacement })));
  for (const { boundary, replacement } of cases) await t.test(`${boundary} / ${replacement ?? 'missing receipt'}`, async sub => {
    const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const approved = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await approved.record()).decision);
    const folder = path.join(f.root, f.scope.host, 'promotion'), held = path.join(f.root, 'original-first-issued-receipt.json');
    let receipt, receiptOwner, directoryOwner, foreign;
    const { linkSync, unlinkSync } = fs, protectedNames = new Set([held]);
    const reads = [], unlinks = [];
    const link = sub.mock.method(fs, 'linkSync', (from, to) => {
      linkSync(from, to);
      const justLinked = boundary === 'receipt link';
      if (!to.endsWith(justLinked ? '-published.json' : '-complete.json')) return;
      receipt = path.join(folder, fs.readdirSync(folder).find(name => name.endsWith('-published.json')));
      receiptOwner = fs.statSync(receipt, { bigint:true });
      directoryOwner = fs.statSync(target, { bigint:true });
      assert.equal(receiptOwner.nlink, justLinked ? 2n : 1n);
      if (justLinked) protectedNames.add(from);
      fs.renameSync(receipt, held);
      if (replacement) {
        fs.writeFileSync(receipt, replacement, { flag:'wx' });
        foreign = fs.statSync(receipt, { bigint:true });
        assert.notEqual(foreign.size, receiptOwner.size);
        assert.notEqual(foreign.ino, receiptOwner.ino);
      }
      protectedNames.add(receipt);
    });
    const stop = monitorPathReads(sub, file => { if (protectedNames.has(file)) reads.push(file); });
    const unlink = sub.mock.method(fs, 'unlinkSync', file => {
      if (protectedNames.has(file)) unlinks.push(file);
      return unlinkSync(file);
    });
    const { moveDirectory } = f.adapter;
    const actions = [];
    sub.mock.method(f.adapter, 'moveDirectory', (...args) => {
      actions.push(args[2].action);
      return moveDirectory(...args);
    });
    await assert.rejects(f.promote(destination, grant), boundary === 'receipt link'
      ? /publication receipt was replaced while committing/ : /new publication receipt changed before completion/);
    assert.deepEqual([reads, unlinks, actions], [[], [], ['publish']]);
    assert.equal(fs.statSync(held, { bigint:true }).ino, receiptOwner.ino);
    assert.equal(fs.statSync(target, { bigint:true }).ino, directoryOwner.ino);
    assert.ok(!fs.readdirSync(folder).some(name => name.endsWith('-complete.json')));
    assert.ok(fs.readdirSync(folder).some(name => name.endsWith('.pending.witness.json')));
    stop();
    link.mock.restore();
    unlink.mock.restore();
    if (foreign) {
      assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
      assert.equal(fs.readFileSync(receipt, 'utf8'), replacement);
      fs.renameSync(receipt, held + '.foreign');
    }
    fs.renameSync(held, receipt);
    assert.equal((await f.promote(destination, grant)).promoted, true);
    assert.equal(fs.statSync(receipt, { bigint:true }).ino, receiptOwner.ino);
    assert.deepEqual(actions, ['publish']);
  });
});

test('completion integrity failures retract the fresh receipt and withdraw the owned directory', async t => {
  for (const changed of ['link witness', 'linked marker']) await t.test(changed, async t => {
    const f = releaseFixture(t), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const accepted = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await accepted.record()).decision);
    const publication = path.join(f.root, f.scope.host, 'promotion');
    const moveDirectory = f.adapter.moveDirectory, { linkSync } = fs;
    let owner, withdrawn, changedFile;
    t.mock.method(f.adapter, 'moveDirectory', (...args) => {
      if (args[2].action === 'withdraw') {
        assert.equal(args[2].source, destination);
        withdrawn = fs.statSync(target, { bigint:true });
      }
      return moveDirectory(...args);
    });
    t.mock.method(fs, 'linkSync', (from, to) => {
      linkSync(from, to);
      if (!to.endsWith('-complete.json')) return;
      assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-published.json')));
      owner = fs.statSync(target, { bigint:true });
      changedFile = changed === 'link witness' ? from + '.witness.json' : to;
      fs.appendFileSync(changedFile, ' Changed completion evidence.');
    });
    await assert.rejects(f.promote(destination, grant), changed === 'link witness'
      ? /completion marker link witness changed/ : /Pending or committed performance metadata changed.*-complete\.json/);
    assert.ok(changedFile && owner && withdrawn);
    assert.deepEqual([withdrawn.dev, withdrawn.ino], [owner.dev, owner.ino]);
    assert.equal(fs.existsSync(target), false);
    assert.ok(!fs.readdirSync(publication).some(name => /-(?:published|complete)\.json$/.test(name)));
    assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-intent.json')));
  });
});

function denyVoiceFixture(t, protectedPaths, diagnostic) {
  for (const name of ['assertNoProtectedVoiceReference', 'assertNoManagedVoiceMetadata']) {
    const guard = voiceHandoff[name];
    t.mock.method(voiceHandoff, name, (root, ref) => {
      if (protectedPaths.includes(typeof ref === 'string' ? ref : ref?.path)) throw new Error(diagnostic);
      return guard(root, ref);
    });
  }
}

test('every supplied runtime observation is checked for clone protection before hashing', async t => {
  const f = releaseFixture(t);
  const privateFile = f.save(f.scope.host + '/protected-clone.txt', 'Synthetic private source');
  const absolute = path.join(f.root, privateFile.path);
  let protectedReads = 0;
  monitorPathReads(t, file => {
    if (file === absolute) protectedReads++;
  });
  const hash = runtimeFiles.hash;
  t.mock.method(runtimeFiles, 'hash', file => {
    assert.notEqual(file, absolute, 'private observation must not be opened for hashing');
    return hash(file);
  });
  denyVoiceFixture(t, [privateFile.path], 'Protected VOICE observation fixture');
  await assert.rejects(f.call('review', {'runtime-evidence':privateFile.path}, f.adapter), /Protected VOICE observation/);
  const cases = [{...f.observations, build:privateFile},
    ...Object.keys(f.observations.artifacts).map(name => ({
      ...f.observations, artifacts:{...f.observations.artifacts, [name]:privateFile}
    }))];
  for (const [index, observation] of cases.entries()) {
    const ref = f.save(f.scope.host + '/private-observation-' + index + '.json', observation);
    await assert.rejects(f.call('review', {'runtime-evidence':ref.path}, f.adapter), /Protected VOICE observation/);
  }
  assert.equal(protectedReads, 0);
});

test('nested runtime and publication metadata protect private producer and managed VOICE artifacts', async t => {
  function protectedTrack(f) {
    return f.save(f.scope.taskRoot + '/performance-inference/gnm/attempts/' + '1'.repeat(32) + '/worker-track.json',
      { fixture: 'private GNM worker track' });
  }
  const rejected = /Private GNM producer data cannot supply performance metadata/;
  await t.test('initial runtime observation and reviewer receipt roles are checked before reading', async sub => {
    const f = releaseFixture(sub), track = protectedTrack(f);
    const worker = path.join(f.root, track.path);
    const offered = f.scope.host + '/copied-worker-evidence.json';
    const copy = path.join(f.root, offered);
    fs.copyFileSync(worker, copy, fs.constants.COPYFILE_EXCL);
    monitorPathReads(sub, file => {
      assert.ok(file !== worker && file !== copy, 'private producer bytes remain unopened');
    });
    await assert.rejects(f.call('review', { 'runtime-evidence': offered }, f.adapter), rejected);
    await assert.rejects(f.call('record', { kind:'final-model', reviewer:'fixture-reviewer', evidence:offered }, f.adapter), rejected);
  });
  await t.test('silent runtime build and artifact roles', async sub => {
    const f = releaseFixture(sub), track = protectedTrack(f);
    const worker = path.join(f.root, track.path);
    assert.equal(fs.statSync(worker).nlink, 1);
    monitorPathReads(sub, file => assert.notEqual(file, worker, 'private GNM output remains unopened'));
    const cases = [{ ...f.observations, build: track }, ...Object.keys(f.observations.artifacts).map(role => ({
      ...f.observations, artifacts: { ...f.observations.artifacts, [role]: track }
    }))];
    for (const [index, value] of cases.entries()) {
      const evidence = f.save(f.scope.host + '/private-gnm-observation-' + index + '.json', value);
      await assert.rejects(f.call('review', { 'runtime-evidence': evidence.path }, f.adapter), rejected);
    }
    assert.equal((await f.review('valid-silent-observations')).exact.observedChecksPassed, true);
  });
  await t.test('a copied managed VOICE take cannot supply silent profiling metadata', async sub => {
    const f = releaseFixture(sub);
    const asset = { task: 'voice-test', domain: 'VOICE', modality: 'preset-speech', asset: 'unselected', version: 'v1' };
    const stagingRoot = '.art-staging/voice-test';
    const output = f.save(stagingRoot + '/unselected.wav', 'Synthetic ordinary VOICE output bytes.');
    const state = f.save(mediaState.statePath(asset), { ...asset, schemaVersion: 'hephaera-media-asset/v1',
      nativeRequestId: mediaState.nativeId(asset), policySha256: 'e'.repeat(64), stagingRoot });
    f.save(path.posix.dirname(state.path) + '/events/000001.json', {
      schemaVersion: 'hephaera-media-event/v1', sequence: 1, assetSha256: state.sha256, previousSha256: null,
      kind: 'candidate', data: { outputs: [output] }, recordedAt: '2026-01-01T00:00:00Z'
    });
    const aliasPath = f.scope.host + '/copied-voice-profile.json', copied = path.join(f.root, aliasPath);
    fs.copyFileSync(path.join(f.root, output.path), copied, fs.constants.COPYFILE_EXCL);
    const alias = identity(f.root, aliasPath);
    assert.equal(alias.sha256, output.sha256);
    assert.equal(fs.statSync(copied).nlink, 1);
    const evidence = f.save(f.scope.host + '/copied-voice-observation.json', {
      ...f.observations, artifacts: { ...f.observations.artifacts, profile: alias }
    });
    monitorPathReads(sub, file => assert.notEqual(file, copied, 'the copied managed VOICE take remains unopened'));
    await assert.rejects(f.call('review', { 'runtime-evidence': evidence.path }, f.adapter), /managed VOICE output cannot supply supporting metadata/i);
    assert.equal((await f.review('valid-ordinary-profile')).exact.observedChecksPassed, true);
  });
  await t.test('voiced promotion evidence and audio distribution rights', async sub => {
    const f = releaseFixture(sub, { voiced: true, publishedAudio: true, recording: true, privateRecording: true });
    const approved = await f.review('fixture-runtime-reviewer'), target = 'assets/models/smith';
    const grant = f.grantFor(target, (await approved.record()).decision);
    const value = JSON.parse(fs.readFileSync(path.join(f.root, grant.path)));
    const track = protectedTrack(f), worker = path.join(f.root, track.path);
    const audio = path.join(f.root, f.observations.audioFile.path);
    let audioReads = 0;
    monitorPathReads(sub, file => {
      assert.notEqual(file, worker, 'private GNM output remains unopened');
      if (file === audio) audioReads++;
    });
    for (const [role, document] of [
      ['evidence', { ...value, evidence: track }],
      ['rights', { ...value, audioDistribution: { ...value.audioDistribution, rights: track } }]
    ]) {
      const invalid = f.save(f.scope.host + '/private-gnm-' + role + '.json', document);
      await assert.rejects(f.promote(target, invalid), rejected);
      assert.equal(fs.existsSync(path.join(f.root, target)), false);
    }
    audioReads = 0;
    assert.equal((await f.promote(target, grant)).promoted, true);
    assert.ok(audioReads > 0);
    assert.deepEqual(fs.readdirSync(path.join(f.root, target)).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  });
});

test('different case spellings cannot reuse one physical runtime observation for two roles', async t => {
  const f = releaseFixture(t);
  const original = f.observations.artifacts.closeUp;
  const alias = path.posix.join(path.posix.dirname(original.path), path.posix.basename(original.path).toUpperCase());
  if (!fs.existsSync(path.join(f.root, alias))) return t.skip('The fixture filesystem distinguishes path case.');
  const evidence = f.save(f.scope.host + '/case-alias-evidence.json', {
    ...f.observations, artifacts:{...f.observations.artifacts, profile:{...original, path:alias}}
  });
  await assert.rejects(f.review('runtime-reviewer', 'pass', evidence.path), /requires distinct build, playback and profiling artifacts/);
});

test('the descriptor monitor catches UTF-8 reads and restores both filesystem methods', async t => {
  const originalRead = fs.readSync, originalReadFile = fs.readFileSync;
  await t.test('protected path and descriptor access', sub => {
    const fd = fs.openSync(__filename, 'r');
    try {
      const observed = [];
      monitorDescriptorReads(sub, descriptor => {
        if (descriptor !== fd) return;
        observed.push(descriptor);
        throw new Error('Synthetic protected descriptor read');
      }, file => assert.notEqual(file, __filename, 'Unexpected direct read'));
      assert.throws(() => fs.readSync(fd, Buffer.alloc(1)), /Synthetic protected descriptor read/);
      assert.throws(() => fs.readFileSync(fd, 'utf8'), /Synthetic protected descriptor read/);
      assert.throws(() => fs.readFileSync(__filename, 'utf8'), /Unexpected direct read/);
      assert.deepEqual(observed, [fd, fd]);
    } finally { fs.closeSync(fd); }
  });
  assert.equal(fs.readSync, originalRead);
  assert.equal(fs.readFileSync, originalReadFile);
});

test('an observation replaced with a private hard link during open is rejected before reading its descriptor', async t => {
  const f = releaseFixture(t);
  const file = path.join(f.root, f.observations.build.path);
  const privateFile = path.join(f.root, f.save(f.scope.host + '/private-build.txt', 'Synthetic private input.').path);
  const open = fs.openSync, close = fs.closeSync;
  const protectedDescriptors = new Set();
  let substituted;
  t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file && !substituted) {
      substituted = true;
      fs.unlinkSync(file);
      fs.linkSync(privateFile, file);
    }
    const fd = open(name, ...args);
    if (name === privateFile || name === file && substituted) protectedDescriptors.add(fd);
    return fd;
  });
  monitorDescriptorReads(t, fd => {
    assert.ok(!protectedDescriptors.has(fd), 'the newly linked private descriptor must be rejected before reading');
  }, name => {
    assert.ok(name !== file && name !== privateFile, 'The private alias probe requires a guarded descriptor.');
  });
  t.mock.method(fs, 'closeSync', fd => {
    close(fd);
    protectedDescriptors.delete(fd);
  });
  await assert.rejects(f.review('fixture-reviewer'), /changed before it could be read|single-link/);
  assert.equal(substituted, true);
});

test('a hard link introduced after the VOICE ownership check is rejected before opening the observation', async t => {
  const f = releaseFixture(t);
  const name = f.observations.build.path, file = path.join(f.root, name);
  const privateFile = path.join(f.root, f.save(f.scope.host + '/private-input.txt', 'Synthetic private input.').path);
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  let substituted = false;
  t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    guard(root, ref);
    if (!substituted && ref?.path === name) {
      substituted = true;
      fs.unlinkSync(file);
      fs.linkSync(privateFile, file);
    }
  });
  monitorPathReads(t, name => {
    assert.notEqual(name, file, 'the read boundary must independently exclude hard links');
  });
  await assert.rejects(f.review('fixture-reviewer'), /single-link file/);
  assert.equal(substituted, true);
});

test('review refuses a hard-linked existing digest-named runtime packet before reading it', async t => {
  const f = releaseFixture(t);
  const reviewed = await f.review('fixture-reviewer');
  const packet = path.join(f.root, reviewed.exact.reviewedRuntimePath);
  const privateFile = path.join(f.root, f.scope.host, 'private-packet.json');
  fs.renameSync(packet, privateFile);
  fs.linkSync(privateFile, packet);
  monitorPathReads(t, file => {
    assert.notEqual(file, packet, 'existing runtime packets must pass the VOICE ownership check first');
  });
  await assert.rejects(f.review('fixture-reviewer-two'), /single-link file/);
});

test('automated recording refuses a hard-linked existing digest-named model decision before reading it', async t => {
  const f = fixture(t);
  const initial = { manifest:f.manifest.path, workers:[{id:'fixture-worker', model:'fixture', effort:'low'}] };
  const profile = {model:'fixture', mode:'higher-effort', effort:'high'};
  const session = {
    availableReviewers: () => [profile],
    review: candidate => ({
      subject:candidate.subject, reviewer:{...profile, id:'fixture-independent-reviewer'},
      verdict:'pass', summary:'Reviewed the exact synthetic rig.', findings:[]
    })
  };
  assert.equal((await runReviewLoop(f.root, initial, f.native, session)).verdict, 'pass');
  const folder = path.join(f.root, f.scope.host, 'model-receipts');
  const [name] = fs.readdirSync(folder);
  const decision = path.join(folder, name);
  const privateFile = path.join(f.root, f.scope.host, 'private-decision.json');
  fs.renameSync(decision, privateFile);
  fs.linkSync(privateFile, decision);
  monitorPathReads(t, file => {
    assert.notEqual(file, decision, 'existing automated decisions must pass the VOICE ownership check first');
  });
  await assert.rejects(runReviewLoop(f.root, initial, f.native, session), /single-link file/);
});

test('final-model record protects the decision and canonical reviewed packet before any hash', async t => {
  const f = releaseFixture(t);
  const protectedDecision = f.save(f.scope.host + '/private-proof.txt', 'synthetic protected decision');
  const protectedPacket = f.save(f.scope.host + '/runtime-review/' + 'd'.repeat(64) + '.json', {protected:true});
  const noncanonical = f.save(f.scope.host + '/noncanonical.json', {fixtureOnly:true});
  const evidence = f.save(f.scope.host + '/supplied-review.json', {reviewedRuntimePath:protectedPacket.path});
  const alias = f.save(f.scope.host + '/supplied-alias.json', {reviewedRuntimePath:noncanonical.path});
  const forbidden = [protectedDecision, protectedPacket, noncanonical].map(file => path.join(f.root, file.path));
  const opened = [];
  monitorPathReads(t, file => {
    if (forbidden.includes(file)) opened.push(file);
  });
  const originalHash = runtimeFiles.hash;
  t.mock.method(runtimeFiles, 'hash', file => {
    assert.ok(!forbidden.includes(file), 'unadmitted runtime review metadata must not be opened');
    return originalHash(file);
  });
  denyVoiceFixture(t, [protectedDecision.path, protectedPacket.path], 'Protected VOICE review fixture');
  for (const ref of [protectedDecision, evidence]) {
    await assert.rejects(f.call('record', {kind:'final-model', reviewer:'fixture', evidence:ref.path}, f.adapter), /Protected VOICE review/);
  }
  await assert.rejects(f.call('record', {kind:'final-model', reviewer:'fixture', evidence:alias.path}, f.adapter), /canonical digest-named path/);
  assert.deepEqual(opened, []);
});

test('promotion rejects a retained pass event whose real review rejected the candidate', async t => {
  const f = releaseFixture(t);
  const revise = await f.review('reviewer-one', 'revise');
  const event = (await revise.record()).decision;
  const file = path.join(f.root, event.path);
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file)), verdict:'pass'}, null, 2) + '\n');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, identity(f.root, event.path));
  const changedDecision = /Performance input changed: .*\/decisions\/final-model\/000001\.json/;
  await assert.rejects(f.promote(destination, grant), changedDecision);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  await assert.rejects(revise.record(), changedDecision);
  const fresh = await f.review('reviewer-two', 'pass');
  await assert.rejects(fresh.record(), changedDecision);
});

test('promotion rejects a historical single-link pass whose independent review requested revision', async t => {
  const f = releaseFixture(t);
  const reviewer = 'historical-reviewer';
  const rejected = await f.review(reviewer, 'revise');
  const evidence = identity(f.root, f.scope.host + '/' + reviewer + '.json');
  // Historical records had no separate pre-link content binding.
  const event = f.save(f.scope.host + '/decisions/final-model/000001.json', {
    previous:null, evidence, subject:rejected.exact.subject, reviewer, verdict:'pass'
  });
  assert.equal(fs.statSync(path.join(f.root, event.path)).nlink, 1);
  const destination = 'assets/models/smith';
  const disagreement = /retained performance review disagrees with its current independent decision/;
  await assert.rejects(f.promote(destination, f.grantFor(destination, event)), disagreement);
  await assert.rejects(rejected.record(), disagreement);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
});

test('promotion rechecks staged inventory and bytes after the renewed native verification', async t => {
  for (const name of ['unapproved.txt', 'performance.glb']) {
    await t.test(name, async t => {
      const f = releaseFixture(t);
      const approved = await f.review('reviewer-one');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await approved.record()).decision);
      const models = path.join(f.root, 'assets/models');
      const adapter = {async run(operation) {
        const result = await f.adapter.run(operation);
        if (fs.existsSync(models)) {
          const stage = fs.readdirSync(models).find(entry => entry.startsWith('.performance-'));
          fs.writeFileSync(path.join(models, stage, name), 'keep the unexpected bytes');
        }
        return result;
      }};
      await assert.rejects(f.promote(destination, grant, adapter), /Staged performance inventory changed|Performance input changed/);
      assert.equal(fs.existsSync(path.join(f.root, destination)), false);
      const stage = fs.readdirSync(models).find(entry => entry.startsWith('.performance-'));
      assert.equal(fs.readFileSync(path.join(models, stage, name), 'utf8'), 'keep the unexpected bytes');
    });
  }
});

function recoveryOutput(target) {
  const directory = path.dirname(target);
  const recovery = fs.readdirSync(directory).find(name => name.startsWith('.performance-recovery-'));
  return path.join(directory, recovery, 'output');
}

function afterPublicationMove(t, f, added) {
  const moveDirectory = f.adapter.moveDirectory;
  return t.mock.method(f.adapter, 'moveDirectory', async (root, selected, move, ...args) => {
    const result = await moveDirectory(root, selected, move, ...args);
    if (result === 'moved' && move.action === 'publish') added(path.join(root, move.source), path.join(root, move.destination));
    return result;
  });
}

test('post-publication failure withdraws the owned directory and preserves unexpected files', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const hook = afterPublicationMove(t, f, () => fs.writeFileSync(path.join(target, 'unapproved.txt'), 'keep the unexpected file'));
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(fs.readdirSync(recoveryOutput(target)), ['unapproved.txt']);
  hook.mock.restore();
  assert.equal((await f.promote(destination, grant)).promoted, true);
});

test('a move that outlasts publication authority withdraws its uncompleted owned directory', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('fixture-reviewer');
  const destination = 'assets/models/smith';
  const expiresAt = '2099-01-01T00:00:00Z';
  const grant = f.grantFor(destination, (await approved.record()).decision, expiresAt);
  const now = Date.now, move = f.adapter.moveDirectory, actions = [];
  let expired = false;
  t.mock.method(Date, 'now', () => expired ? Date.parse(expiresAt) : now());
  t.mock.method(f.adapter, 'moveDirectory', async (root, selected, request, ...args) => {
    const outcome = await move(root, selected, request, ...args);
    actions.push(request.action);
    if (request.action === 'publish' && outcome === 'moved') expired = true;
    return outcome;
  });
  await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
  assert.deepEqual(actions, ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(file => file.endsWith('-published.json')));
});

test('changing separately published dialogue during the move leaves no performance publication', async t => {
  const f = releaseFixture(t, {voiced:true, publishedAudio:true});
  const approved = await f.review('fixture-reviewer');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const audio = path.join(f.root, f.observations.audioFile.path);
  const move = f.adapter.moveDirectory, actions = [];
  t.mock.method(f.adapter, 'moveDirectory', async (root, selected, request, ...args) => {
    const outcome = await move(root, selected, request, ...args);
    actions.push(request.action);
    if (request.action === 'publish' && outcome === 'moved') fs.writeFileSync(audio, 'new external dialogue');
    return outcome;
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*authorized\.wav/);
  assert.deepEqual(actions, ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.equal(fs.readFileSync(audio, 'utf8'), 'new external dialogue');
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(file => file.endsWith('-published.json')));
});

test('a successful native rename followed by adapter rejection withdraws the owned directory', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const authorization = path.join(f.root, grant.path);
  const move = f.adapter.moveDirectory, actions = [];
  t.mock.method(f.adapter, 'moveDirectory', async (root, selected, request, ...args) => {
    const outcome = await move(root, selected, request, ...args);
    actions.push(request.action);
    if (request.action === 'publish' && outcome === 'moved') {
      fs.writeFileSync(authorization, 'withdrawn by the fixture owner');
      throw new Error('The host rejected the changed authorization after the rename.');
    }
    return outcome;
  });
  await assert.rejects(f.promote(destination, grant), /host rejected the changed authorization/);
  assert.deepEqual(actions, ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  const retained = fs.readdirSync(path.join(f.root, f.scope.host, 'promotion'));
  assert.ok(retained.some(name => name.endsWith('-ownership')));
  assert.ok(!retained.some(name => /-(?:published|complete)\.json$/.test(name)));
  assert.equal(fs.readFileSync(authorization, 'utf8'), 'withdrawn by the fixture owner');
});

test('an unrelated malformed intent cannot block rollback of the just-exposed owner', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const directory = path.join(f.root, f.scope.host, 'promotion');
  const unrelated = path.join(directory, '0'.repeat(64) + '-intent.json');
  const move = f.adapter.moveDirectory;
  t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    const result = await move(...args);
    if (args[2].action === 'publish' && result === 'moved') {
      fs.writeFileSync(unrelated, 'unrelated invalid record');
      throw new Error('The adapter rejected the exposed output.');
    }
    return result;
  });
  await assert.rejects(f.promote(destination, grant), /adapter rejected the exposed output/);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated invalid record');
});

test('a stopped publication writer leaves a witnessed durable receipt for recovery', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const target = path.join(f.root, destination);
  await killPublicationWriter(f, destination, grant, 'settled-receipt');
  const inode = fs.statSync(target, { bigint:true }).ino;
  const names = fs.readdirSync(publication), receipt = names.find(name => name.endsWith('-published.json'));
  const witnessName = names.find(name => name.startsWith(receipt + '-') && name.endsWith('.pending.witness.json'));
  assert.ok(receipt && witnessName);
  assert.ok(!names.some(name => name.endsWith('-complete.json') || name.endsWith('.pending')));
  const receiptPath = path.join(publication, receipt);
  const physical = fs.statSync(receiptPath, { bigint:true });
  assert.equal(physical.nlink, 1n);
  const exact = identity(f.root, path.relative(f.root, receiptPath).split(path.sep).join('/'));
  const witness = JSON.parse(fs.readFileSync(path.join(publication, witnessName), 'utf8'));
  assert.deepEqual(witness.receipt, exact);
  assert.deepEqual(witness.physical, {
    dev:String(physical.dev), ino:String(physical.ino), birthtimeNs:String(physical.birthtimeNs), size:String(physical.size)
  });
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Recovery must not move the owned output again.'); });
  const result = await f.promote(destination, grant);
  assert.equal(move.mock.callCount(), 0);
  assert.deepEqual(result.receipt, exact);
  assert.equal(fs.statSync(receiptPath, { bigint:true }).ino, physical.ino);
  assert.equal(fs.statSync(target, { bigint:true }).ino, inode);
  assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('a cold retry preserves a witnessed original receipt that is absent or physically replaced', async t => {
  const cases = [{}, { replacement:'foreign receipt' }, { invalid:true }, { invalid:true, replacement:'foreign receipt' },
    { missingDestination:true }];
  for (const { invalid, replacement, missingDestination } of cases) {
    const name = missingDestination ? 'missing receipt and destination'
      : `${invalid ? 'failed' : 'successful'} first verification / ${replacement ?? 'missing receipt'}`;
    await t.test(name, async sub => {
      const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
      const approved = await f.review('reviewer-one');
      const grant = f.grantFor(destination, (await approved.record()).decision);
      await killPublicationWriter(f, destination, grant, 'settled-receipt');
      const folder = path.join(f.root, f.scope.host, 'promotion'), entries = fs.readdirSync(folder).sort();
      const name = entries.find(file => file.endsWith('-published.json'));
      const receipt = path.join(folder, name), held = path.join(f.root, f.scope.host, 'original-cold-receipt.json');
      const witness = path.join(folder, entries.find(file => file.startsWith(name + '-') && file.endsWith('.pending.witness.json')));
      const original = fs.statSync(receipt, { bigint:true }), output = fs.statSync(target, { bigint:true });
      const bytes = fs.readFileSync(receipt), witnessBytes = fs.readFileSync(witness);
      assert.equal(JSON.parse(witnessBytes).physical.ino, String(original.ino));
      assert.equal(original.nlink, 1n);
      assert.ok(!entries.some(file => file.endsWith('-complete.json') || file.endsWith('.pending')));
      fs.renameSync(receipt, held);
      const heldDirectory = target + '-original';
      if (missingDestination) fs.renameSync(target, heldDirectory);
      let foreign;
      if (replacement) {
        fs.writeFileSync(receipt, replacement, { flag:'wx' });
        foreign = fs.statSync(receipt, { bigint:true });
        assert.notEqual(foreign.ino, original.ino);
        assert.notEqual(foreign.size, original.size);
      }

      const reads = [], links = [], unlinks = [];
      const watched = new Set([receipt, held]);
      const stop = monitorPathReads(sub, file => { if (watched.has(file)) reads.push(file); });
      const { linkSync, unlinkSync } = fs;
      const link = sub.mock.method(fs, 'linkSync', (from, to) => {
        if (/-published\.json(?:-.+\.witness\.json)?$|-complete\.json$/.test(to)) links.push(to);
        return linkSync(from, to);
      });
      const unlink = sub.mock.method(fs, 'unlinkSync', file => {
        if (watched.has(file) || file === witness) unlinks.push(file);
        return unlinkSync(file);
      });
      const move = sub.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('A cold retry must not move the owned output.'); });
      const { run } = f.adapter;
      let verifications = 0;
      const native = sub.mock.method(f.adapter, 'run', async (...args) => {
        const result = await run(...args);
        if (args[0] === 'verify-package' && ++verifications === 1 && invalid) return { ...result, valid:false };
        return result;
      });
      const diagnostic = missingDestination ? /requires its original runtime destination to be restored/ : invalid
        ? /Native verification must pass before runtime review/ : replacement ? /Performance input changed: .*published\.json/
          : /receipt is missing despite its original physical link witness/;
      await assert.rejects(f.promote(destination, grant), diagnostic);
      assert.equal(verifications, invalid || missingDestination ? 1 : 2);
      assert.deepEqual([reads, links, unlinks], [[], [], []]);
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(missingDestination ? heldDirectory : target, { bigint:true }).ino, output.ino);
      if (missingDestination) assert.equal(fs.existsSync(target), false);
      assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
      assert.deepEqual(fs.readFileSync(witness), witnessBytes);
      stop();
      link.mock.restore();
      unlink.mock.restore();
      native.mock.restore();
      assert.deepEqual(fs.readdirSync(folder).sort(), replacement ? entries : entries.filter(file => file !== name));
      if (foreign) {
        assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
        assert.equal(fs.readFileSync(receipt, 'utf8'), replacement);
        fs.renameSync(receipt, held + '.foreign');
      }
      fs.renameSync(held, receipt);
      if (missingDestination) fs.renameSync(heldDirectory, target);
      assert.deepEqual(fs.readFileSync(receipt), bytes);
      assert.equal((await f.promote(destination, grant)).promoted, true);
      assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
      assert.equal(fs.statSync(target, { bigint:true }).ino, output.ino);
      assert.equal(move.mock.callCount(), 0);
    });
  }
});

test('a receipt substituted after retry admits the genuine settled receipt cannot finish publication', async t => {
  const f = releaseFixture(t), destination = 'assets/models/smith', target = path.join(f.root, destination);
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  await killPublicationWriter(f, destination, grant, 'settled-receipt');
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const receipt = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-published.json')));
  const held = path.join(f.root, f.scope.host, 'authentic-retried-receipt.json');
  const original = fs.statSync(receipt, { bigint:true }), output = fs.statSync(target, { bigint:true });
  const bytes = fs.readFileSync(receipt), expectedDigest = createHash('sha256').update(bytes).digest('hex');
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Retry must not move the owned directory.'); });
  const { linkSync, unlinkSync } = fs, hash = runtimeFiles.hash;
  const openedAfterSubstitution = [], unlinks = [];
  let originalVerified = false, foreign;
  t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
    const result = hash(file, ...args);
    if (file === receipt && !foreign) {
      assert.equal(result, expectedDigest);
      assert.equal(fs.statSync(file, { bigint:true }).ino, original.ino);
      originalVerified = true;
    }
    return result;
  });
  const monitor = monitorPathReads(t, file => {
    if (foreign && (file === receipt || file === held)) openedAfterSubstitution.push(file);
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    linkSync(from, to);
    if (!to.endsWith('-complete.json')) return;
    assert.ok(originalVerified, 'retry must admit the original one-link receipt before substituting it');
    fs.renameSync(receipt, held);
    fs.copyFileSync(held, receipt, fs.constants.COPYFILE_EXCL);
    foreign = fs.statSync(receipt, { bigint:true });
    assert.notEqual(foreign.ino, original.ino);
  });
  t.mock.method(fs, 'unlinkSync', file => {
    if (foreign && (file === receipt || file === held)) unlinks.push(file);
    return unlinkSync(file);
  });
  await assert.rejects(f.promote(destination, grant), /requires its original physical link witness/);
  monitor();
  assert.ok(originalVerified && foreign);
  assert.deepEqual(openedAfterSubstitution, []);
  assert.deepEqual(unlinks, []);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
  assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
  assert.deepEqual([fs.readFileSync(receipt), fs.readFileSync(held)], [bytes, bytes]);
  assert.equal(fs.statSync(target, { bigint:true }).ino, output.ino);
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('an interrupted receipt must survive runtime revalidation before recovery can complete', async t => {
  const phases = [{ name:'first successful verification', at:1 }, { name:'first rejected verification', at:1, reject:true },
    { name:'second successful verification', at:2 }];
  const changes = ['disappears', 'is replaced by different-sized bytes'];
  const cases = phases.flatMap(phase => changes.map(change => ({ ...phase, change })));
  for (const { name, at, reject, change } of cases) await t.test(`${name} / ${change}`, async t => {
    const f = releaseFixture(t), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const approved = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await approved.record()).decision);
    await killPublicationWriter(f, destination, grant, 'settled-receipt');
    const publication = path.join(f.root, f.scope.host, 'promotion');
    const previous = fs.readdirSync(publication).sort();
    const receipt = path.join(publication, previous.find(name => name.endsWith('-published.json')));
    const held = path.join(f.root, f.scope.host, 'receipt-during-reverification.json');
    const original = fs.statSync(receipt, { bigint:true }), output = fs.statSync(target, { bigint:true });
    const bytes = fs.readFileSync(receipt);
    const replacement = Buffer.from('another physical receipt');
    assert.notEqual(bytes.length, replacement.length);
    const run = f.adapter.run, { linkSync, unlinkSync } = fs;
    let verifications = 0, foreign, changed = false;
    const links = [], reads = [], unlinks = [];
    const instrument = t.mock.method(f.adapter, 'run', async (...args) => {
      const result = await run(...args);
      if (args[0] === 'verify-package' && ++verifications === at) {
        fs.renameSync(receipt, held);
        if (change.startsWith('is replaced')) {
          fs.writeFileSync(receipt, replacement, { flag:'wx' });
          foreign = fs.statSync(receipt, { bigint:true });
          assert.notEqual(foreign.ino, original.ino);
        }
        changed = true;
        if (reject) return { ...result, valid:false };
      }
      return result;
    });
    const monitor = monitorPathReads(t, file => { if (changed && (file === receipt || file === held)) reads.push(file); });
    const link = t.mock.method(fs, 'linkSync', (from, to) => {
      if (changed && /-(published|complete)\.json$/.test(to)) links.push(to);
      return linkSync(from, to);
    });
    const unlink = t.mock.method(fs, 'unlinkSync', file => {
      if (changed && (file === receipt || file === held)) unlinks.push(file);
      return unlinkSync(file);
    });
    const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('The observed receipt forbids another directory move.'); });
    await assert.rejects(f.promote(destination, grant), reject ? /Native verification must pass before runtime review/
      : /retained publication receipt changed during recovery/);
    instrument.mock.restore();
    monitor();
    link.mock.restore();
    unlink.mock.restore();
    assert.ok(changed);
    assert.equal(verifications, at);
    assert.deepEqual([reads, links, unlinks], [[], [], []]);
    assert.equal(move.mock.callCount(), 0);
    assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
    assert.equal(fs.statSync(target, { bigint:true }).ino, output.ino);
    if (foreign) {
      assert.equal(fs.statSync(receipt, { bigint:true }).ino, foreign.ino);
      assert.deepEqual(fs.readFileSync(receipt), replacement);
      fs.renameSync(receipt, held + '.foreign');
    } else assert.ok(!fs.existsSync(receipt));
    assert.deepEqual(fs.readdirSync(publication).sort(), previous.filter(name => name !== path.basename(receipt)));
    fs.renameSync(held, receipt);
    assert.deepEqual(fs.readFileSync(receipt), bytes);
    const recovered = await f.promote(destination, grant);
    assert.equal(recovered.promoted, true);
    assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
    assert.equal(fs.statSync(target, { bigint:true }).ino, output.ino);
    assert.equal(move.mock.callCount(), 0);
  });
});

test('post-publication verification preserves a destination directory replaced by another writer', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const displaced = path.join(path.dirname(target), 'displaced');
  const rename = fs.renameSync;
  afterPublicationMove(t, f, () => {
    rename(target, displaced);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'other-owner.txt'), 'do not move');
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.readFileSync(path.join(target, 'other-owner.txt'), 'utf8'), 'do not move');
  assert.deepEqual(fs.readdirSync(displaced).sort(), ['bindings.json', 'package.json', 'performance.glb']);
});

test('mutation during publication receipt creation withdraws the owned receipt and output', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const link = fs.linkSync;
  let linked = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) {
      linked = true;
      fs.writeFileSync(path.join(target, 'performance.glb'), 'changed while receipt was committed');
    }
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed|Performance input changed/);
  assert.equal(linked, true);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(recoveryOutput(target), 'performance.glb'), 'utf8'), 'changed while receipt was committed');
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(name => name.endsWith('-published.json')));
});

test('publication receipt commit rehashes the actual engine build and all observation artifacts', async t => {
  for (const name of ['build', 'closeUp', 'gameplay', 'playbackLog', 'profile']) {
    await t.test(name, async t => {
      const f = releaseFixture(t);
      const approved = await f.review('reviewer-one');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await approved.record()).decision);
      const file = path.join(f.root, (name === 'build' ? f.observations.build : f.observations.artifacts[name]).path);
      const link = fs.linkSync;
      let linked = false;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) {
          linked = true;
          fs.writeFileSync(file, 'new external observation evidence');
        }
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed/);
      assert.ok(linked);
      assert.equal(fs.existsSync(path.join(f.root, destination)), false);
      assert.equal(fs.readFileSync(file, 'utf8'), 'new external observation evidence');
      assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion'))
        .some(entry => /-(?:published|complete)\.json$/.test(entry)));
    });
  }
});

test('receipt linking revalidates exact observations, native proof and rights', async t => {
  for (const name of ['observation', 'audio', 'distribution rights', 'promotion authorization', 'native verification', 'model-use rights']) {
    await t.test(name, async t => {
      const f = releaseFixture(t, {voiced:true, publishedAudio:true});
      const approved = await f.review('reviewer-one');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await approved.record()).decision);
      const authority = JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8'));
      const paths = { observation:f.scope.host + '/device.json', audio:f.observations.audioFile.path,
        'distribution rights':authority.audioDistribution.rights.path, 'promotion authorization':grant.path,
        'native verification':f.verified.path, 'model-use rights':f.rights.path };
      const file = path.join(f.root, paths[name]);
      const link = fs.linkSync;
      let linked = false;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) {
          linked = true;
          fs.appendFileSync(file, ' ');
        }
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed|stale/);
      assert.ok(linked);
      assert.equal(fs.existsSync(path.join(f.root, destination)), false);
      assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion'))
        .some(entry => /-(?:published|complete)\.json$/.test(entry)));
    });
  }
});

test('the exclusive reservation preserves a foreign empty directory appearing immediately before publication', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const moveDirectory = f.adapter.moveDirectory;
  let foreign;
  t.mock.method(f.adapter, 'moveDirectory', (root, selected, move, ...args) => {
    if (move.action === 'publish' && !foreign) {
      fs.mkdirSync(target, {mode:0o700});
      foreign = fs.statSync(target, {bigint:true});
    }
    return moveDirectory(root, selected, move, ...args);
  });
  await assert.rejects(f.promote(destination, grant), /runtime destination appeared during promotion/);
  const actual = fs.statSync(target, {bigint:true});
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(actual.ino, foreign.ino);
  assert.equal(actual.mode, foreign.mode);
});

test('publication carries the first dialogue verifier through both receipt boundaries', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const original = f.adapter.revalidatePublication, link = fs.linkSync;
  let acceptedHead = 1, linked = false, first;
  t.mock.method(f.adapter, 'revalidatePublication', (root, scope, state, manifest, result, rig, retained) => {
    original(root, scope, state, manifest, result, rig);
    const atAdmission = acceptedHead;
    const revalidateDialogue = retained ?? (() => {
      assert.equal(acceptedHead, atAdmission, 'The exact reviewed dialogue lifecycle changed.');
    });
    first ??= revalidateDialogue;
    assert.equal(revalidateDialogue, first);
    return { revalidateDialogue, recheck: revalidateDialogue };
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) {
      linked = true;
      acceptedHead += 2;
    }
  });
  await assert.rejects(f.promote(destination, grant), /The exact reviewed dialogue lifecycle changed/);
  assert.ok(linked);
  assert.ok(!fs.existsSync(path.join(f.root, destination)));
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(name => /-(published|complete)\.json$/.test(name)));
});

const testDirectoryMover = process.env.HEPHAERA_TEST_DIRECTORY_MOVER;
test('real native directory move binds the Node source identity and preserves collision occupants', {skip:!testDirectoryMover}, async t => {
  const f = fixture(t);
  fs.copyFileSync(path.join(__dirname, '..', 'STYLE.md'), path.join(f.root, 'STYLE.md'));
  generate(f.root, 'THREEJS', {inline:true});
  fs.cpSync(path.join(__dirname, '..', '.engine'), path.join(f.root, '.hephaera', '.engine'), { recursive:true });
  const policy = collectPolicy(f.root, f.scope.task, {}, null, collect(f.root, new Map()));
  const grant = f.save(f.scope.host + '/fixture-move-authority.json', {fixtureOnly:true});
  const result = spawnSync(testDirectoryMover, ['capabilities', '--api-version', '2'], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const capability = JSON.parse(result.stdout);
  const metadata = {verified:() => ({capability, executable:testDirectoryMover,
    pinned:{apiVersion:2, revision:'a'.repeat(40), resourceCatalogSha256:capability.build.resourceCatalogSha256}})};
  const adapter = createAdapter({ metadata });
  const source = 'assets/models/.performance-3a2ed311-1519-4905-9056-e792223bb33f', destination = 'assets/models/smith';
  fs.mkdirSync(path.join(f.root, source), {recursive:true});
  fs.mkdirSync(path.join(f.root, destination));
  fs.writeFileSync(path.join(f.root, source, 'bundle'), 'fixture content');
  const stat = fs.statSync(path.join(f.root, source), {bigint:true});
  const move = { action:'publish', source, destination,
    identity:{device:String(stat.dev), inode:String(stat.ino), birthtimeUnixNanoseconds:String(stat.birthtimeNs)} };
  const occupant = fs.statSync(path.join(f.root, destination), {bigint:true}).ino;
  assert.equal(await adapter.moveDirectory(f.root, f.scope, move, policy, grant), 'destination-exists');
  assert.equal(fs.statSync(path.join(f.root, destination), {bigint:true}).ino, occupant);
  fs.rmdirSync(path.join(f.root, destination));
  const afterRename = createAdapter({ metadata, async execute(...args) {
    const result = await execute(...args);
    if (result.data?.action === 'publish' && result.data.status === 'moved')
      fs.appendFileSync(path.join(f.root, 'STYLE.md'), '\nApproved fixture policy revision.\n');
    return result;
  } });
  await assert.rejects(afterRename.moveDirectory(f.root, f.scope, move, policy, grant), /Performance input changed.*STYLE\.md/);
  assert.equal(fs.statSync(path.join(f.root, destination), {bigint:true}).ino, stat.ino);
  assert.equal(fs.readFileSync(path.join(f.root, destination, 'bundle'), 'utf8'), 'fixture content');
  const recovery = 'assets/models/.performance-recovery-' + randomUUID();
  fs.mkdirSync(path.join(f.root, recovery));
  assert.equal(await adapter.moveDirectory(f.root, f.scope,
    {action:'withdraw', source:destination, destination:recovery + '/output', identity:move.identity}, policy, grant), 'moved');
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  assert.equal(fs.statSync(path.join(f.root, recovery, 'output'), {bigint:true}).ino, stat.ino);
});

test('real promotion automatically reconciles an owned native move after STYLE changes', {skip:!testDirectoryMover}, async t => {
  const f = releaseFixture(t);
  fs.copyFileSync(path.join(__dirname, '..', 'STYLE.md'), path.join(f.root, 'STYLE.md'));
  generate(f.root, 'THREEJS', {inline:true});
  fs.cpSync(path.join(__dirname, '..', '.engine'), path.join(f.root, '.hephaera', '.engine'), { recursive:true });
  const result = spawnSync(testDirectoryMover, ['capabilities', '--api-version', '2'], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const capability = JSON.parse(result.stdout);
  const metadata = {verified:() => ({capability, executable:testDirectoryMover,
    pinned:{apiVersion:2, revision:'a'.repeat(40), resourceCatalogSha256:capability.build.resourceCatalogSha256}})};
  const nativeActions = [];
  const adapter = createAdapter({ metadata, async execute(...args) {
    const value = await execute(...args);
    nativeActions.push(value.data.action);
    if (value.data.action === 'publish' && value.data.status === 'moved')
      fs.appendFileSync(path.join(f.root, 'STYLE.md'), '\nVerified fixture policy revision.\n');
    return value;
  } });
  const policy = adapter.withdrawalPolicy(f.root, f.scope);
  const state = path.join(f.root, f.scope.host, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, 'utf8')), policy }));
  const { effectiveEngine:id, contractSha256, registrySha256, definitionSha256 } = policy.engine;
  const observed = f.save(f.scope.host + '/real-mover-observation.json', {
    ...f.observations, engine:{id, contractSha256, registrySha256, definitionSha256}
  });
  const reviewed = await f.review('reviewer-one', 'pass', observed.path);
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await reviewed.record()).decision);
  const port = { ...f.adapter, moveDirectory:adapter.moveDirectory, publicationPolicy:adapter.publicationPolicy };
  await assert.rejects(f.promote(destination, grant, port), /Performance input changed.*STYLE\.md/);
  assert.deepEqual(nativeActions, ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  const promotion = path.join(f.root, f.scope.host, 'promotion');
  const entries = fs.readdirSync(promotion);
  const ownership = path.join(promotion, entries.find(entry => entry.endsWith('-ownership')));
  assert.equal(fs.readdirSync(ownership).filter(entry => entry.endsWith('.move.json')).length, 1);
  assert.ok(!entries.some(entry => /-(published|complete)\.json$/.test(entry)));
});

test('retry binds retained physical ownership after an interrupted withdrawal', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const link = fs.linkSync;
  const moveDirectory = f.adapter.moveDirectory;
  const initial = t.mock.method(f.adapter, 'moveDirectory', async (root, selected, move, ...args) => {
    if (move.action === 'withdraw') throw new Error('Fixture interruption before the withdrawal could execute.');
    if (move.action === 'publish') {
      assert.ok(!fs.existsSync(target));
      const folder = fs.readdirSync(publication).find(name => name.endsWith('-ownership'));
      const [entry] = fs.readdirSync(path.join(publication, folder));
      const owned = JSON.parse(fs.readFileSync(path.join(publication, folder, entry), 'utf8'));
      const stage = path.join(root, move.source);
      assert.equal(owned.directory.ino, String(fs.statSync(stage, {bigint:true}).ino));
      for (const name of Object.keys(owned.files)) assert.equal(owned.files[name].ino, String(fs.statSync(path.join(stage, name), {bigint:true}).ino));
      assert.equal(await moveDirectory(root, selected, move, ...args), 'moved');
      throw new Error('Fixture interruption immediately after atomic exposure.');
    }
    return moveDirectory(root, selected, move, ...args);
  });
  await assert.rejects(f.promote(destination, grant), /interruption before the withdrawal could execute/);
  initial.mock.restore();
  assert.deepEqual(fs.readdirSync(target).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-published.json') || name.endsWith('-complete.json')));
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) fs.writeFileSync(path.join(target, 'interrupted-output.txt'), 'retain after the failed retry');
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.ok(!fs.existsSync(target));
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-published.json') || name.endsWith('-complete.json')));
  assert.equal(fs.readFileSync(path.join(recoveryOutput(target), 'interrupted-output.txt'), 'utf8'), 'retain after the failed retry');
});

test('revoked publication authority still withdraws an indexed interrupted move despite unrelated malformed history', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const persistedGrant = path.join(f.root, grant.path);
  const move = f.adapter.moveDirectory;
  const interrupted = t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    if (args[2].action === 'withdraw') throw new Error('Fixture storage temporarily unavailable.');
    await move(...args);
    throw new Error('Fixture host stopped after native exposure.');
  });
  await assert.rejects(f.promote(destination, grant), /storage temporarily unavailable/);
  assert.ok(fs.existsSync(target));
  interrupted.mock.restore();
  fs.writeFileSync(path.join(f.root, f.scope.host, 'promotion', '0'.repeat(64) + '-intent.json'), 'unrelated malformed intent');
  const expired = JSON.parse(fs.readFileSync(persistedGrant, 'utf8'));
  fs.writeFileSync(persistedGrant, JSON.stringify({ ...expired, expiresAt:'2001-01-01T00:00:00Z' }));
  await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
  assert.equal(fs.existsSync(target), false);
});

test('revoked authority withdraws an interrupted pre-index publication', async t => {
  const { f, grant, destination, directory } = await interruptBeforeReceipt(t);
  const index = path.join(f.root, f.scope.host, 'promotion-destinations', path.posix.basename(destination));
  const [entry] = fs.readdirSync(index), indexFile = path.join(index, entry);
  const { ownership, moveEvidence } = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const ownerFile = path.join(f.root, ownership.path), moveFile = path.join(f.root, moveEvidence.path);
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  delete owner.dispatchBound;
  fs.writeFileSync(ownerFile, JSON.stringify(owner));
  const legacyOwner = identity(f.root, ownership.path);
  const launch = JSON.parse(fs.readFileSync(moveFile, 'utf8'));
  const contextFile = path.join(f.root, launch.context.path);
  const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'));
  const ownerReference = context.references.find(item => item.path === legacyOwner.path);
  ownerReference.sha256 = legacyOwner.sha256;
  fs.writeFileSync(contextFile, JSON.stringify(context));
  fs.writeFileSync(moveFile, JSON.stringify({ ...launch, ownership: legacyOwner, context: identity(f.root, launch.context.path) }));
  fs.unlinkSync(indexFile);
  fs.rmdirSync(index);
  const authority = path.join(f.root, grant.path);
  fs.writeFileSync(authority, JSON.stringify({ ...JSON.parse(fs.readFileSync(authority, 'utf8')), authorized:false }));
  await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
  assert.equal(fs.existsSync(directory), false);
});

test('restart ignores an earlier malformed intent for the same destination with a different owner', async t => {
  const f = releaseFixture(t);
  const review = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const initial = f.grantFor(destination, (await review.record()).decision);
  const target = path.join(f.root, destination);
  const directory = path.join(f.root, f.scope.host, 'promotion');
  const move = f.adapter.moveDirectory;
  let holdRecovery = false;
  const interrupted = t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    if (args[2].action === 'withdraw' && holdRecovery) throw new Error('Fixture cleanup interrupted.');
    const result = await move(...args);
    if (args[2].action === 'publish' && result === 'moved') throw new Error('Fixture process interrupted after native exposure.');
    return result;
  });
  await assert.rejects(f.promote(destination, initial), /process interrupted/);
  assert.equal(fs.existsSync(target), false);
  const [earlier] = fs.readdirSync(directory).filter(name => name.endsWith('-intent.json'));
  const prior = path.join(directory, earlier);
  fs.writeFileSync(prior, 'unrelated malformed intent for an older physical stage');
  const initialGrant = JSON.parse(fs.readFileSync(path.join(f.root, initial.path), 'utf8'));
  const renewed = f.save(f.scope.host + '/renewed-authority.json', initialGrant);
  holdRecovery = true;
  await assert.rejects(f.promote(destination, renewed), /cleanup interrupted/);
  assert.ok(fs.existsSync(target));
  interrupted.mock.restore();
  fs.writeFileSync(path.join(f.root, renewed.path), JSON.stringify({ ...initialGrant, authorized:false }));
  await assert.rejects(f.promote(destination, renewed), /Promotion authorization is stale/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(prior, 'utf8'), 'unrelated malformed intent for an older physical stage');
});

test('an unavailable historical owner does not block recovery of a separate exact move', async t => {
  const f = releaseFixture(t);
  const review = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const initial = f.grantFor(destination, (await review.record()).decision);
  const index = path.join(f.root, f.scope.host, 'promotion-destinations', path.posix.basename(destination));
  const move = f.adapter.moveDirectory;
  let hold = false;
  const interrupted = t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    if (args[2].action === 'withdraw' && hold) throw new Error('Fixture cleanup interrupted.');
    const result = await move(...args);
    if (args[2].action === 'publish' && result === 'moved') throw new Error('Fixture process interrupted.');
    return result;
  });
  await assert.rejects(f.promote(destination, initial), /process interrupted/);
  const [entry] = fs.readdirSync(index);
  const earlier = JSON.parse(fs.readFileSync(path.join(index, entry), 'utf8'));
  fs.unlinkSync(path.join(f.root, earlier.ownership.path));
  const authority = JSON.parse(fs.readFileSync(path.join(f.root, initial.path), 'utf8'));
  const renewed = f.save(f.scope.host + '/alternative-authority.json', authority);
  hold = true;
  await assert.rejects(f.promote(destination, renewed), /cleanup interrupted/);
  interrupted.mock.restore();
  fs.writeFileSync(path.join(f.root, renewed.path), JSON.stringify({ ...authority, authorized:false }));
  await assert.rejects(f.promote(destination, renewed), /Promotion authorization is stale/);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
});

test('locked recovery can withdraw an interrupted publication after initialization evidence is lost', async t => {
  for (const missing of ['init-result', 'changed manifest']) {
    await t.test(missing, async t => {
      const { f, grant, destination, directory } = await interruptBeforeReceipt(t);
      if (missing === 'init-result') fs.unlinkSync(path.join(f.root, f.scope.host, 'init-result.json'));
      else fs.appendFileSync(path.join(f.root, f.manifest.path), ' ');
      await assert.rejects(f.promote(destination, grant), /Initialize the performance version|Performance input changed/);
      assert.equal(fs.existsSync(directory), false);
    });
  }
});

test('runtime verification cannot substitute the retained initialization result before final admission', async t => {
  const f = releaseFixture(t);
  const review = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await review.record()).decision);
  const init = path.join(f.root, f.scope.host, 'init-result.json');
  const run = f.adapter.run;
  t.mock.method(f.adapter, 'run', async operation => {
    const value = await run(operation);
    fs.writeFileSync(init, JSON.stringify({ ...JSON.parse(fs.readFileSync(init, 'utf8')), requestId:'foreign-receipt' }));
    return value;
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*init-result\.json/);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
});

test('an interrupted move retains the exact initialized request through retry and withdrawal', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const init = path.join(f.root, f.scope.host, 'init-result.json');
  const history = path.join(f.root, f.scope.host, 'promotion');
  const move = f.adapter.moveDirectory;
  const interrupted = t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    if (args[2].action === 'withdraw') throw new Error('Fixture withdrawal interrupted.');
    await move(...args);
    throw new Error('Fixture stopped after native exposure.');
  });
  await assert.rejects(f.promote(destination, grant), /stopped after native exposure/);
  assert.ok(fs.existsSync(target));
  interrupted.mock.restore();
  const original = JSON.parse(fs.readFileSync(init, 'utf8'));
  fs.writeFileSync(init, JSON.stringify({ ...original, requestId: 'changed-initialization-request' }));
  const link = fs.linkSync;
  const linked = [];
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('-published.json')) linked.push(to);
    return link(from, to);
  });
  await assert.rejects(f.promote(destination, grant), /different performance initialization/);
  assert.deepEqual(linked, []);
  assert.equal(fs.existsSync(target), false);
  assert.ok(!fs.readdirSync(history).some(name => /-(published|complete)\.json$/.test(name)));
});

test('a retry that detects drift never withdraws a completed publication or replaces its receipt', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const output = await f.promote(destination, grant);
  const directory = path.join(f.root, destination);
  const inode = fs.statSync(directory, {bigint:true}).ino;
  const receipt = fs.readFileSync(path.join(f.root, output.receipt.path));
  const foreign = path.join(directory, 'later-file.txt');
  fs.writeFileSync(foreign, 'keep this later file');
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('A completed publication cannot be moved on retry.'); });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep this later file');
  assert.deepEqual(fs.readFileSync(path.join(f.root, output.receipt.path)), receipt);
  fs.unlinkSync(foreign);
  assert.deepEqual(await f.promote(destination, grant), output);
});

async function interruptCompletion(t) {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const directory = path.join(f.root, destination);
  const link = fs.linkSync;
  const interruption = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('-complete.json'))
      throw Object.assign(new Error('Fixture interrupts completion before its durable link.'), {code:'ENOSPC'});
    link(from, to);
  });
  await assert.rejects(f.promote(destination, grant), /interrupts completion before its durable link/);
  interruption.mock.restore();
  const entries = fs.readdirSync(publication);
  assert.ok(!entries.some(name => name.endsWith('-complete.json') || name.endsWith('.pending')));
  const receiptPath = path.join(publication, entries.find(name => name.endsWith('-published.json')));
  const receiptRef = identity(f.root, path.relative(f.root, receiptPath).split(path.sep).join('/'));
  const inode = fs.statSync(directory, {bigint:true}).ino;
  assert.deepEqual(fs.readdirSync(directory).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  return { f, grant, destination, directory, inode, receiptRef, publication };
}

test('a completion write failure preserves its verified receipt and finishes without moving the output on retry', async t => {
  const { f, grant, destination, directory, inode, receiptRef, publication } = await interruptCompletion(t);
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Retry must use retained physical output.'); });
  const output = await f.promote(destination, grant);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  assert.deepEqual(output.receipt, receiptRef);
  assert.ok(fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

async function interruptBeforeReceipt(t) {
  const f = releaseFixture(t), destination = 'assets/models/smith';
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  await killPublicationWriter(f, destination, grant, 'before-receipt');
  const directory = path.join(f.root, destination);
  const publication = fs.readdirSync(path.join(f.root, f.scope.host, 'promotion'));
  assert.deepEqual(fs.readdirSync(directory).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  assert.ok(!publication.some(name => /-(published|complete)\.json/.test(name)));
  return { f, grant, destination, directory };
}

async function killPublicationWriter(f, destination, grant, stage) {
  const args = { root:f.root, manifest:f.scope.manifest, destination, authorization:grant.path };
  const verified = await f.adapter.run('verify-package');
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs'), assert = require('node:assert/strict'), path = require('node:path');
    const { randomUUID } = require('node:crypto');
    const { run } = require(${JSON.stringify(require.resolve('../commands/lib/performance-release.cjs'))});
    const { write, identity } = require(${JSON.stringify(require.resolve('../commands/lib/performance-pipeline.cjs'))});
    const { args, verified, rights, policy, stage } = JSON.parse(process.argv[1]);
    const f = { save: (name, value) => write(args.root, name, value) };
    const { openSync, linkSync, unlinkSync } = fs;
    function stop() {
      fs.writeSync(1, stage);
      process.kill(process.pid, 'SIGKILL');
    }
    fs.linkSync = (from, to) => {
      linkSync(from, to);
      if (stage === 'linked-completion' && to.endsWith('-complete.json')) stop();
      if (stage === 'linked-receipt' && to.endsWith('-published.json')) stop();
      if (stage === 'linked-preparation' && to.endsWith('.pending.prepared.json')) stop();
    };
    fs.openSync = (file, ...options) => {
      if (stage === 'before-receipt' && options[0] === 'wx' && typeof file === 'string'
          && /-published[.]json-[a-f0-9-]{36}[.]pending$/.test(path.basename(file))) stop();
      return openSync(file, ...options);
    };
    fs.unlinkSync = file => {
      unlinkSync(file);
      if (stage === 'settled-receipt' && /-published[.]json-[a-f0-9-]{36}[.]pending$/.test(path.basename(file))) stop();
      if (stage === 'prepared-receipt' && /-published[.]json-[a-f0-9-]{36}[.]pending[.]prepared[.]json[.][a-f0-9-]{36}[.]pending$/.test(path.basename(file))) stop();
    };
    run('promote', args, {
      run: async () => verified,
      revalidatePublication: root => { identity(root, rights); },
      withdrawalPolicy: () => policy,
      ${f.adapter.moveDirectory.toString()}
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `, JSON.stringify({ args, verified, rights:f.rights, policy:f.adapter.withdrawalPolicy(), stage })],
  { encoding:'utf8', timeout:120000 });
  assert.ifError(child.error);
  assert.equal(child.stdout, stage, child.stderr);
  if (process.platform === 'win32') assert.notEqual(child.status, 0);
  else assert.equal(child.signal, 'SIGKILL');
}

test('cold publication recovers the exact receipt allocation prepared before its writer died', async t => {
  for (const situation of ['authorized', 'revoked', 'foreign pending file']) await t.test(situation, async sub => {
    const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const approved = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await approved.record()).decision);
    await killPublicationWriter(f, destination, grant, 'prepared-receipt');
    const folder = path.join(f.root, f.scope.host, 'promotion');
    const files = fs.readdirSync(folder);
    const pending = path.join(folder, files.find(name => /-published\.json-.+\.pending$/.test(name)));
    const marker = pending + '.prepared.json';
    const owner = fs.statSync(pending, { bigint: true }), directory = fs.statSync(target, { bigint: true });
    assert.equal(owner.nlink, 1n);
    assert.ok(files.includes(path.basename(marker)));
    assert.equal(fs.statSync(marker).nlink, 1);
    assert.equal(JSON.parse(fs.readFileSync(marker)).schemaVersion, 'hephaera-performance-publication-receipt-preparation/v1');
    assert.ok(!files.some(name => /-(?:published|complete)\.json$|\.pending\.witness\.json$/.test(name)));
    const move = sub.mock.method(f.adapter, 'moveDirectory');
    if (situation === 'revoked') {
      const file = path.join(f.root, grant.path);
      const authorization = JSON.parse(fs.readFileSync(file));
      fs.writeFileSync(file, JSON.stringify({ ...authorization, authorized: false }));
      await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
      assert.equal(move.mock.callCount(), 1);
      assert.equal(move.mock.calls[0].arguments[2].action, 'withdraw');
      assert.ok(!fs.existsSync(target));
      assert.ok(!fs.existsSync(pending));
      assert.ok(!fs.existsSync(marker));
      assert.ok(fs.statSync(marker + '.abandoned').isFile());
      assert.ok(!fs.readdirSync(folder).some(name => /-(?:published|complete)\.json$/.test(name)));
      return;
    }
    if (situation === 'foreign pending file') {
      const bytes = fs.readFileSync(pending);
      const held = pending + '.held';
      fs.renameSync(pending, held);
      fs.writeFileSync(pending, bytes, { flag: 'wx' });
      const foreign = fs.statSync(pending, { bigint: true });
      const unopened = monitorPathReads(sub, file => {
        assert.notEqual(file, pending, 'A replacement pending receipt must remain unopened.');
        assert.notEqual(file, held, 'An unregistered receipt name must remain unopened.');
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed|prepared publication receipt or its owner changed/i);
      unopened();
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(target, { bigint: true }).ino, directory.ino);
      assert.equal(fs.statSync(pending, { bigint: true }).ino, foreign.ino);
      fs.unlinkSync(pending);
      fs.renameSync(held, pending);
    }
    const result = await f.promote(destination, grant);
    assert.equal(result.promoted, true);
    assert.equal(move.mock.callCount(), 0);
    const received = fs.statSync(path.join(f.root, result.receipt.path), { bigint: true });
    assert.deepEqual([received.dev, received.ino, received.birthtimeNs, received.nlink], [owner.dev, owner.ino, owner.birthtimeNs, 1n]);
    assert.equal(fs.statSync(target, { bigint: true }).ino, directory.ino);
    assert.ok(!fs.existsSync(pending));
    assert.ok(!fs.existsSync(marker));
    assert.ok(fs.readdirSync(folder).some(name => name.endsWith('-complete.json')));
  });
});

test('cold publication settles only an exact interrupted preparation marker pair', async t => {
  for (const situation of ['authorized', 'revoked', 'foreign marker alias']) await t.test(situation, async sub => {
    const f = releaseFixture(sub), destination = 'assets/models/smith', target = path.join(f.root, destination);
    const approved = await f.review('reviewer-one');
    const grant = f.grantFor(destination, (await approved.record()).decision);
    await killPublicationWriter(f, destination, grant, 'linked-preparation');
    const folder = path.join(f.root, f.scope.host, 'promotion'), files = fs.readdirSync(folder);
    const pending = path.join(folder, files.find(name => /-published\.json-.+\.pending$/.test(name)));
    const marker = pending + '.prepared.json';
    const alias = path.join(folder, files.find(name => name.startsWith(path.basename(marker) + '.') && name.endsWith('.pending')));
    const owner = fs.statSync(pending, { bigint: true }), preparation = fs.statSync(marker, { bigint: true });
    const directory = fs.statSync(target, { bigint: true });
    assert.equal(owner.nlink, 1n);
    assert.equal(preparation.nlink, 2n);
    assert.equal(fs.statSync(alias, { bigint: true }).ino, preparation.ino);
    assert.ok(!files.some(name => /-(?:published|complete)\.json$|\.pending\.witness\.json$/.test(name)));
    const move = sub.mock.method(f.adapter, 'moveDirectory');
    if (situation === 'revoked') {
      const file = path.join(f.root, grant.path);
      const authorization = JSON.parse(fs.readFileSync(file));
      fs.writeFileSync(file, JSON.stringify({ ...authorization, authorized: false }));
      await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
      assert.deepEqual(move.mock.calls.map(call => call.arguments[2].action), ['withdraw']);
      const archived = fs.statSync(marker + '.abandoned', { bigint: true });
      assert.deepEqual([archived.ino, archived.nlink], [preparation.ino, 1n]);
      for (const file of [target, marker, alias, pending]) assert.ok(!fs.existsSync(file), file);
      return;
    }
    if (situation === 'foreign marker alias') {
      const bytes = fs.readFileSync(alias), held = alias + '.held';
      fs.renameSync(alias, held);
      fs.writeFileSync(alias, bytes, { flag: 'wx' });
      const foreign = fs.statSync(alias, { bigint: true });
      const stop = monitorPathReads(sub, file => {
        assert.ok(![marker, alias, held, pending].includes(file), 'a preparation without its exact marker alias remains unopened');
      });
      await assert.rejects(f.promote(destination, grant), /prepared publication receipt or its owner changed/);
      stop();
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(target, { bigint: true }).ino, directory.ino);
      assert.equal(fs.statSync(alias, { bigint: true }).ino, foreign.ino);
      assert.equal(fs.statSync(held, { bigint: true }).ino, preparation.ino);
      fs.unlinkSync(alias);
      fs.renameSync(held, alias);
    }
    const restored = await f.promote(destination, grant);
    const receipt = fs.statSync(path.join(f.root, restored.receipt.path), { bigint: true });
    assert.equal(restored.promoted, true);
    assert.equal(move.mock.callCount(), 0);
    assert.deepEqual([receipt.ino, receipt.nlink], [owner.ino, 1n]);
    assert.equal(fs.statSync(target, { bigint: true }).ino, directory.ino);
    for (const file of [marker, alias, pending]) assert.ok(!fs.existsSync(file), file);
  });
});

test('a cold retry preserves a lost issued receipt until its exact witnessed link is restored', async t => {
  const f = releaseFixture(t), destination = 'assets/models/smith', target = path.join(f.root, destination);
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  await killPublicationWriter(f, destination, grant, 'linked-receipt');
  const folder = path.join(f.root, f.scope.host, 'promotion'), files = fs.readdirSync(folder);
  const receipt = path.join(folder, files.find(name => name.endsWith('-published.json')));
  const pending = path.join(folder, files.find(name => /-published\.json-.+\.pending$/.test(name)));
  const owner = fs.statSync(receipt, { bigint: true }), directory = fs.statSync(target, { bigint: true });
  assert.equal(owner.nlink, 2n);
  assert.equal(fs.statSync(pending, { bigint: true }).ino, owner.ino);
  assert.equal(JSON.parse(fs.readFileSync(pending + '.witness.json')).schemaVersion, 'hephaera-performance-publication-receipt-link/v1');
  assert.ok(!files.some(name => name.endsWith('.pending.prepared.json') || name.endsWith('-complete.json')));
  fs.unlinkSync(receipt);
  const move = t.mock.method(f.adapter, 'moveDirectory');
  const stop = monitorPathReads(t, file => {
    assert.notEqual(file, pending, 'an issued pending receipt is not an unattempted preparation');
  });
  await assert.rejects(f.promote(destination, grant), /missing despite its original physical link witness/);
  stop();
  assert.equal(fs.statSync(pending, { bigint: true }).nlink, 1n);
  assert.equal(fs.statSync(target, { bigint: true }).ino, directory.ino);
  assert.ok(!fs.existsSync(receipt));
  fs.linkSync(pending, receipt);
  assert.equal((await f.promote(destination, grant)).promoted, true);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(receipt, { bigint: true }).ino, owner.ino);
  assert.equal(fs.statSync(receipt, { bigint: true }).nlink, 1n);
  assert.ok(!fs.existsSync(pending));
  assert.ok(fs.readdirSync(folder).some(name => name.endsWith('-complete.json')));
});

test('the next host reconciles a witnessed completion pair after its writer is killed', async t => {
  const f = releaseFixture(t), destination = 'assets/models/smith';
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  await killPublicationWriter(f, destination, grant, 'linked-completion');
  const folder = path.join(f.root, f.scope.host, 'promotion'), directory = path.join(f.root, destination);
  const entries = fs.readdirSync(folder), marker = entries.find(name => name.endsWith('-complete.json'));
  const canonical = path.join(folder, marker);
  const alias = path.join(folder, entries.find(name => name.startsWith(marker + '.') && name.endsWith('.pending')));
  const witness = alias + '.witness.json';
  const physical = fs.statSync(canonical, {bigint:true});
  const inode = fs.statSync(directory, {bigint:true}).ino;
  assert.equal(physical.nlink, 2n);
  assert.equal(fs.statSync(alias, {bigint:true}).ino, physical.ino);
  assert.ok(fs.statSync(witness).isFile());
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Reconciliation must not move output.'); });

  fs.renameSync(witness, witness + '.saved');
  const unopened = monitorPathReads(t, file => {
    assert.ok(file !== canonical && file !== alias, 'An unwitnessed completion pair must remain unopened.');
  });
  await assert.rejects(f.promote(destination, grant), /single.link/);
  unopened();
  assert.equal(fs.statSync(canonical, {bigint:true}).nlink, 2n);
  fs.renameSync(witness + '.saved', witness);

  const recovered = await f.promote(destination, grant);
  assert.equal(recovered.promoted, true);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  assert.equal(fs.statSync(canonical, {bigint:true}).ino, physical.ino);
  assert.equal(fs.statSync(canonical, {bigint:true}).nlink, 1n);
  assert.ok(!fs.existsSync(alias));
  assert.deepEqual(await f.promote(destination, grant), recovered);
  assert.equal(move.mock.callCount(), 0);
});

test('an edited modern owner cannot revive an unfinished publication as historical v2', async t => {
  const failures = {
    'original destination index': /retained publication index differs from its exact physical owner/,
    'edited destination index': /retained publication owner lost its recorded dispatch binding/,
    'original dispatch sidecar': /native publication evidence names another physical owner/i,
    'original receipt witness': /retained publication receipt requires its original physical link witness/,
    'original receipt witness with authentic receipt': /retained publication receipt requires its original physical link witness/
  };
  for (const [retained, diagnostic] of Object.entries(failures)) {
    await t.test(retained, async t => {
      const preserveReceipt = retained === 'original receipt witness with authentic receipt';
      const witnessOnly = preserveReceipt || retained === 'original receipt witness';
      const f = releaseFixture(t), destination = 'assets/models/smith', target = path.join(f.root, destination);
      const approved = await f.review('reviewer-one');
      const grant = f.grantFor(destination, (await approved.record()).decision);
      await killPublicationWriter(f, destination, grant, 'settled-receipt');
      const publication = path.join(f.root, f.scope.host, 'promotion');
      const names = fs.readdirSync(publication);
      const receipt = path.join(publication, names.find(name => name.endsWith('-published.json')));
      const witness = path.join(publication, names.find(name => name.includes('-published.json-')
        && name.endsWith('.pending.witness.json')));
      const held = path.join(f.root, f.scope.host, 'authentic-before-owner-downgrade.json');
      const ownerDirectory = path.join(publication, names.find(name => name.endsWith('-ownership')));
      const ownerName = fs.readdirSync(ownerDirectory).find(name => name.endsWith('.json') && !name.endsWith('.move.json'));
      const ownerPath = path.join(ownerDirectory, ownerName);
      const index = path.join(f.root, f.scope.host, 'promotion-destinations', 'smith', ownerName);
      const indexed = JSON.parse(fs.readFileSync(index, 'utf8'));
      const sidecar = path.join(f.root, indexed.moveEvidence.path);
      const original = fs.statSync(receipt, { bigint:true });
      const output = fs.statSync(target, { bigint:true });
      const bytes = fs.readFileSync(receipt);
      const { dispatchBound, initialization, ...archived } = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      assert.equal(dispatchBound, true);
      assert.ok(initialization);
      assert.equal(original.nlink, 1n);
      assert.deepEqual(JSON.parse(fs.readFileSync(witness, 'utf8')).ownership, indexed.ownership);
      fs.writeFileSync(ownerPath, JSON.stringify(archived));
      if (retained === 'edited destination index')
        fs.writeFileSync(index, JSON.stringify({ ...indexed, ownership: identity(f.root, indexed.ownership.path) }));
      if (retained === 'original dispatch sidecar' || witnessOnly) fs.unlinkSync(index);
      if (witnessOnly) fs.unlinkSync(sidecar);
      if (!preserveReceipt) {
        fs.renameSync(receipt, held);
        fs.copyFileSync(held, receipt, fs.constants.COPYFILE_EXCL);
      }
      const current = fs.statSync(receipt, { bigint:true });
      assert.equal(current.ino === original.ino, preserveReceipt);

      const reads = [], unlinks = [];
      const monitor = monitorPathReads(t, file => { if (file === receipt || file === held) reads.push(file); });
      const unlink = fs.unlinkSync;
      t.mock.method(fs, 'unlinkSync', file => {
        if (file === receipt || file === held) unlinks.push(file);
        return unlink(file);
      });
      const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Cannot move the retained publication.'); });
      await assert.rejects(f.promote(destination, grant), diagnostic);
      monitor();
      assert.deepEqual(reads, []);
      assert.deepEqual(unlinks, []);
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(receipt, { bigint:true }).ino, current.ino);
      assert.deepEqual(fs.readFileSync(receipt), bytes);
      if (preserveReceipt) assert.ok(!fs.existsSync(held));
      else {
        assert.equal(fs.statSync(held, { bigint:true }).ino, original.ino);
        assert.deepEqual(fs.readFileSync(held), bytes);
      }
      assert.equal(fs.statSync(target, { bigint:true }).ino, output.ino);
      assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
    });
  }
});

test('completed publication requires recorded dispatch evidence and can still read historical ownership', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const result = await f.promote(destination, grant);
  const publication = path.dirname(path.join(f.root, result.receipt.path));
  const owners = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-ownership')));
  const member = fs.readdirSync(owners).find(name => name.endsWith('.move.json'));
  fs.unlinkSync(path.join(owners, member));
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('A historical verified publication must stay in place.'); });
  const target = path.join(f.root, destination, 'performance.glb');
  const original = fs.readFileSync(target);
  await assert.rejects(f.promote(destination, grant), /ENOENT|move\.json/);
  assert.deepEqual(fs.readFileSync(target), original);

  // Recreate archived v2 ownership and receipts from before dispatch and receipt witnesses.
  const ownerName = member.replace(/\.move\.json$/, '.json');
  const ownerFile = path.join(owners, ownerName);
  const { dispatchBound, initialization, ...legacyOwner } = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  assert.equal(dispatchBound, true);
  assert.ok(initialization);
  fs.writeFileSync(ownerFile, JSON.stringify(legacyOwner));
  const ownership = identity(f.root, path.relative(f.root, ownerFile).split(path.sep).join('/'));
  const index = path.join(f.root, f.scope.host, 'promotion-destinations', 'smith', ownerName);
  const { intent } = JSON.parse(fs.readFileSync(index, 'utf8'));
  fs.writeFileSync(index, JSON.stringify({ intent, ownership }));
  const completion = path.join(f.root, result.receipt.path.replace(/-published\.json$/, '-complete.json'));
  const value = JSON.parse(fs.readFileSync(completion, 'utf8'));
  fs.writeFileSync(completion, JSON.stringify({ ...value, ownership }));
  const receiptPrefix = path.basename(result.receipt.path) + '-';
  for (const name of fs.readdirSync(publication).filter(name => name.startsWith(receiptPrefix)
    && name.endsWith('.pending.witness.json'))) fs.unlinkSync(path.join(publication, name));
  assert.deepEqual(await f.promote(destination, grant), result);
  fs.unlinkSync(index);
  assert.deepEqual(await f.promote(destination, grant), result);
  assert.equal(move.mock.callCount(), 0);
});

test('retry withdraws an owned incomplete destination when the witnessed receipt was edited in place', async t => {
  const { f, grant, destination, directory, receiptRef, publication } = await interruptCompletion(t);
  const receipt = path.join(f.root, receiptRef.path);
  const original = fs.statSync(receipt, { bigint:true });
  fs.writeFileSync(receipt, 'unrelated receipt retained as evidence');
  assert.equal(fs.statSync(receipt, { bigint:true }).ino, original.ino);
  const move = f.adapter.moveDirectory, actions = [];
  t.mock.method(f.adapter, 'moveDirectory', (...args) => {
    actions.push(args[2].action);
    return move(...args);
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed/);
  assert.deepEqual(actions, ['withdraw']);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'unrelated receipt retained as evidence');
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('retained recovery refuses a different stage identity or missing native move proof', async t => {
  for (const invalid of ['stage identity', 'missing native dispatch']) {
    await t.test(invalid, async t => {
      const { f, grant, destination, directory, receiptRef, publication } = await interruptCompletion(t);
      fs.unlinkSync(path.join(f.root, receiptRef.path));
      const history = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-ownership')));
      const owner = path.join(history, fs.readdirSync(history).find(name => !name.endsWith('.move.json')));
      if (invalid === 'stage identity') {
        const record = JSON.parse(fs.readFileSync(owner, 'utf8'));
        record.stageOwner.ino = '0';
        fs.writeFileSync(owner, JSON.stringify(record));
      } else fs.unlinkSync(owner.replace(/\.json$/, '.move.json'));
      const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Cannot move an unproven directory.'); });
      await assert.rejects(f.promote(destination, grant),
        invalid === 'stage identity' ? /differs from its staged physical owner/ : /ENOENT|move\.json/);
      assert.equal(move.mock.callCount(), 0);
      assert.ok(fs.existsSync(directory));
    });
  }
});

test('recovery preserves an owned output when a crash leaves its published receipt with a pending link', async t => {
  const { f, grant, destination, directory, inode, receiptRef, publication } = await interruptCompletion(t);
  const receipt = path.join(f.root, receiptRef.path);
  const pending = receipt + '-0d786cf3-86da-4cf0-9f09-39bf1d73cb46.pending';
  fs.linkSync(receipt, pending);
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('An already receipted directory must not be withdrawn.'); });
  await assert.rejects(f.promote(destination, grant), /publication receipt must have a single link/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
  fs.unlinkSync(pending);
  assert.deepEqual((await f.promote(destination, grant)).receipt, receiptRef);
  assert.equal(move.mock.callCount(), 0);
});

test('an interrupted genuine publication pair recovers under current evidence without another directory move', async t => {
  const f = releaseFixture(t), destination = 'assets/models/smith';
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const link = fs.linkSync;
  let receipt, pending;
  const stopBeforeUnlink = t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) {
      pending = from;
      receipt = to;
      throw new Error('Fixture interrupts publication immediately after the physical receipt link.');
    }
  });
  await assert.rejects(f.promote(destination, grant), /interrupts publication immediately after the physical receipt link/);
  stopBeforeUnlink.mock.restore();
  const directory = path.join(f.root, destination), witness = pending + '.witness.json';
  const directoryInode = fs.statSync(directory, { bigint: true }).ino;
  const { dev: receiptDevice, ino: receiptInode } = fs.statSync(receipt, { bigint: true });
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.equal(fs.statSync(pending, { bigint: true }).ino, receiptInode);
  assert.ok(fs.statSync(witness).isFile());
  const completion = receipt.replace(/-published\.json$/, '-complete.json');
  assert.ok(!fs.existsSync(completion));

  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Retained output must stay in place.'); });
  fs.renameSync(witness, witness + '.retained');
  const unopened = monitorPathReads(t, file => {
    assert.ok(file !== receipt && file !== pending, 'Unwitnessed receipts must remain unopened.');
  });
  await assert.rejects(f.promote(destination, grant), /exact retained link witness/);
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.ok(!fs.existsSync(completion));
  unopened();
  fs.renameSync(witness + '.retained', witness);

  const witnessDigest = createHash('sha256').update(fs.readFileSync(witness)).digest('hex');
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  const protectedWitness = t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    if (ref?.sha256 === witnessDigest) throw new Error('Fixture protects only the exact witness digest.');
    return guard(root, ref);
  });
  const guardsBeforeOpen = monitorPathReads(t, file => {
    assert.ok(![receipt, pending, witness].includes(file), 'A digest-protected recovery witness must not be opened.');
  });
  await assert.rejects(f.promote(destination, grant), /protects only the exact witness digest/);
  guardsBeforeOpen();
  protectedWitness.mock.restore();
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.ok(!fs.existsSync(completion));

  const original = f.adapter.revalidatePublication;
  const revoked = t.mock.method(f.adapter, 'revalidatePublication', (...args) => {
    original(...args);
    return { prepareRecheck: () => () => { throw new Error('Fixture revokes current publication evidence.'); } };
  });
  await assert.rejects(f.promote(destination, grant), /revokes current publication evidence/);
  revoked.mock.restore();
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.ok(!fs.existsSync(completion));

  const authorization = path.join(f.root, grant.path), granted = fs.readFileSync(authorization);
  const { openSync, closeSync, readSync } = fs;
  const linkedReceiptDescriptors = new Set();
  let revokedWhileReading = false;
  const trackReceipt = t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (file === receipt) linkedReceiptDescriptors.add(fd);
    return fd;
  });
  const trackClose = t.mock.method(fs, 'closeSync', fd => {
    linkedReceiptDescriptors.delete(fd);
    return closeSync(fd);
  });
  const revokeWhileReading = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = readSync(fd, ...args);
    if (count > 0 && linkedReceiptDescriptors.has(fd) && !revokedWhileReading) {
      const { dev, ino } = fs.fstatSync(fd, { bigint: true });
      if (dev === receiptDevice && ino === receiptInode) {
        revokedWhileReading = true;
        fs.writeFileSync(authorization, granted.toString('utf8').replace('"authorized": true', '"authorized": false'));
      }
    }
    return count;
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed: .*\/publish-smith\.json/);
  revokeWhileReading.mock.restore();
  trackClose.mock.restore();
  trackReceipt.mock.restore();
  assert.equal(revokedWhileReading, true);
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.equal(fs.statSync(pending, { bigint: true }).ino, receiptInode);
  assert.ok(!fs.existsSync(completion));
  fs.writeFileSync(authorization, granted);

  const recovered = await f.promote(destination, grant);
  assert.equal(recovered.promoted, true);
  assert.equal(path.join(f.root, recovered.receipt.path), receipt);
  assert.equal(fs.statSync(directory, { bigint: true }).ino, directoryInode);
  assert.equal(fs.statSync(receipt, { bigint: true }).ino, receiptInode);
  assert.equal(fs.statSync(receipt).nlink, 1);
  assert.ok(!fs.existsSync(pending));
  assert.ok(fs.existsSync(witness) && fs.existsSync(completion));
  assert.equal(move.mock.callCount(), 0);
  assert.deepEqual(await f.promote(destination, grant), recovered);
});

test('a corrupted pending-linked receipt cannot keep an owned incomplete destination exposed', async t => {
  const { f, grant, destination, directory, receiptRef } = await interruptCompletion(t);
  const receipt = path.join(f.root, receiptRef.path);
  const pending = receipt + '-' + randomUUID() + '.pending';
  fs.linkSync(receipt, pending);
  fs.writeFileSync(pending, 'unrelated bytes through the known alias');
  await assert.rejects(f.promote(destination, grant), /publication receipt must have a single link/);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'unrelated bytes through the known alias');
});

test('an owned witnessed two-link receipt with same-size changed bytes cannot retain uncompleted output', async t => {
  const f = releaseFixture(t), destination = 'assets/models/smith';
  const approved = await f.review('reviewer-one');
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const link = fs.linkSync;
  let receipt, pending;
  const interruption = t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) {
      pending = from;
      receipt = to;
      throw new Error('Fixture interrupts after creating the publication pair.');
    }
  });
  await assert.rejects(f.promote(destination, grant), /interrupts after creating the publication pair/);
  interruption.mock.restore();
  const directory = path.join(f.root, destination), before = fs.statSync(receipt, {bigint:true});
  const bytes = fs.readFileSync(receipt);
  bytes[0] = 0x5b;
  fs.writeFileSync(pending, bytes);
  assert.equal(fs.statSync(receipt, {bigint:true}).size, before.size);
  assert.ok(fs.statSync(pending + '.witness.json').isFile());
  const move = f.adapter.moveDirectory, actions = [];
  t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    actions.push(args[2].action);
    return move(...args);
  });
  await assert.rejects(f.promote(destination, grant), /exact retained link witness/);
  assert.deepEqual(actions, ['withdraw']);
  assert.ok(!fs.existsSync(directory));
  assert.equal(fs.statSync(receipt, {bigint:true}).nlink, 2n);
  assert.equal(fs.statSync(pending, {bigint:true}).ino, before.ino);
});

test('an interrupted v2 publication cannot use its receipt to adopt a foreign byte-identical directory', async t => {
  const { f, grant, destination, directory, inode, receiptRef, publication } = await interruptCompletion(t);
  const original = path.join(path.dirname(directory), 'original-interrupted');
  fs.renameSync(directory, original);
  fs.cpSync(original, directory, {recursive:true, errorOnExist:true, force:false});
  const replacement = fs.statSync(directory, {bigint:true}).ino;
  assert.notEqual(replacement, inode);
  for (const name of fs.readdirSync(original)) assert.deepEqual(fs.readFileSync(path.join(directory, name)), fs.readFileSync(path.join(original, name)));
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Foreign directories must not move.'); });
  await assert.rejects(f.promote(destination, grant), /differs from its retained physical publication ownership/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, replacement);
  assert.deepEqual(identity(f.root, receiptRef), receiptRef);
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('a receipt with a missing destination requires restoration of the original directory', async t => {
  const { f, grant, destination, directory, inode, receiptRef, publication } = await interruptCompletion(t);
  const original = path.join(path.dirname(directory), 'original-interrupted');
  fs.renameSync(directory, original);
  const ownership = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-ownership')));
  const history = () => fs.readdirSync(ownership).sort().map(name =>
    identity(f.root, path.relative(f.root, path.join(ownership, name)).split(path.sep).join('/')));
  const originalHistory = history();
  assert.equal(originalHistory.length, 2);
  assert.equal(originalHistory[1].path, originalHistory[0].path.replace(/\.json$/, '.move.json'));
  const mkdir = fs.mkdirSync;
  let createdStage = false;
  t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (typeof file === 'string' && path.dirname(file) === path.dirname(directory)
        && /^\.performance-[a-f0-9-]{36}$/.test(path.basename(file))) createdStage = true;
    return mkdir(file, ...args);
  });
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Receipt recovery cannot republish.'); });
  await assert.rejects(f.promote(destination, grant), /requires its original runtime destination to be restored/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(createdStage, false);
  assert.deepEqual(history(), originalHistory);
  assert.equal(fs.existsSync(directory), false);
  fs.renameSync(original, directory);
  const output = await f.promote(destination, grant);
  assert.deepEqual(output.receipt, receiptRef);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  const completion = JSON.parse(fs.readFileSync(path.join(f.root, receiptRef.path.replace(/-published\.json$/, '-complete.json'))));
  assert.deepEqual(completion.ownership, originalHistory[0]);
  assert.deepEqual(completion.receipt, receiptRef);
});

test('an existing v2 history takes precedence over a matching v1 physical owner', async t => {
  const { f, grant, destination, directory, receiptRef, publication } = await interruptCompletion(t);
  const original = path.join(path.dirname(directory), 'original-interrupted');
  fs.renameSync(directory, original);
  fs.cpSync(original, directory, {recursive:true, errorOnExist:true, force:false});
  const ownership = path.join(publication, fs.readdirSync(publication).find(name => name.endsWith('-ownership')));
  const [v2File] = fs.readdirSync(ownership);
  const v2 = JSON.parse(fs.readFileSync(path.join(ownership, v2File)));
  function physical(file) {
    const stat = fs.lstatSync(file, {bigint:true});
    return { dev:String(stat.dev), ino:String(stat.ino), birthtimeNs:String(stat.birthtimeNs), size:String(stat.size) };
  }
  const legacy = { ...v2, schemaVersion:'hephaera-performance-publication-ownership/v1', directory:physical(directory),
    files:Object.fromEntries(fs.readdirSync(directory).map(name => [name, physical(path.join(directory, name))])) };
  fs.writeFileSync(path.join(ownership, '21b5f553-663b-4637-8970-e513f6f2a784.json'), JSON.stringify(legacy), {flag:'wx'});
  await assert.rejects(f.promote(destination, grant), /differs from its retained physical publication ownership/);
  assert.deepEqual(physical(directory), legacy.directory);
  assert.deepEqual(identity(f.root, receiptRef), receiptRef);
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('missing or empty v2 ownership history cannot enable legacy receipt recovery', async t => {
  for (const emptyFolder of [true, false]) {
    await t.test(emptyFolder ? 'empty ownership history' : 'missing ownership history', async t => {
      const { f, grant, destination, directory, receiptRef, publication } = await interruptCompletion(t);
      const original = path.join(path.dirname(directory), 'original-interrupted');
      fs.renameSync(directory, original);
      fs.cpSync(original, directory, {recursive:true, errorOnExist:true, force:false});
      const replacement = fs.statSync(directory, {bigint:true}).ino;
      const entries = fs.readdirSync(publication);
      const intentPath = entries.find(name => name.endsWith('-intent.json'));
      assert.equal(JSON.parse(fs.readFileSync(path.join(publication, intentPath))).ownershipVersion, 2);
      const ownership = path.join(publication, entries.find(name => name.endsWith('-ownership')));
      for (const name of fs.readdirSync(ownership)) fs.unlinkSync(path.join(ownership, name));
      if (!emptyFolder) fs.rmdirSync(ownership);
      const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Unowned output must stay in place.'); });
      await assert.rejects(f.promote(destination, grant), /differs from its retained physical publication ownership/);
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(directory, {bigint:true}).ino, replacement);
      assert.deepEqual(identity(f.root, receiptRef), receiptRef);
      assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
    });
  }
});

async function legacyPublication(t) {
  const { f, grant, destination, directory, inode, receiptRef, publication } = await interruptCompletion(t);
  const files = fs.readdirSync(publication);
  const modernIntentPath = path.join(publication, files.find(name => name.endsWith('-intent.json')));
  const modernOwnerPath = path.join(publication, files.find(name => name.endsWith('-ownership')));
  const { transaction, ownershipVersion, ...fields } = JSON.parse(fs.readFileSync(modernIntentPath));
  assert.equal(ownershipVersion, 2);
  const historical = { ...fields, transaction:createHash('sha256').update(JSON.stringify(fields)).digest('hex') };
  const prefix = f.scope.host + '/promotion/' + historical.transaction;
  const historicalReceipt = f.save(prefix + '-published.json', historical);
  f.save(prefix + '-intent.json', historical);
  fs.unlinkSync(path.join(f.root, receiptRef.path));
  fs.unlinkSync(modernIntentPath);
  for (const name of files.filter(name => name.startsWith(transaction + '-') && name.endsWith('.pending.witness.json')))
    fs.unlinkSync(path.join(publication, name));
  for (const name of fs.readdirSync(modernOwnerPath)) fs.unlinkSync(path.join(modernOwnerPath, name));
  fs.rmdirSync(modernOwnerPath);
  return { f, grant, destination, directory, inode, publication, transaction, historicalReceipt, prefix };
}

test('a genuine legacy completed receipt is still usable without manufacturing new ownership', async t => {
  const { f, grant, destination, directory, inode, publication, transaction, historicalReceipt } = await legacyPublication(t);
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('The legacy receipt only verifies existing output.'); });
  assert.deepEqual((await f.promote(destination, grant)).receipt, historicalReceipt);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, {bigint:true}).ino, inode);
  assert.ok(!fs.readdirSync(publication).some(name => name.startsWith(transaction)));
});

test('orphaned legacy receipt or completion blocks any new publication', async t => {
  for (const completionOnly of [false, true]) {
    await t.test(completionOnly ? 'completion alone' : 'receipt alone', async t => {
      const { f, grant, destination, directory, publication, historicalReceipt, prefix } = await legacyPublication(t);
      fs.renameSync(directory, path.join(path.dirname(directory), 'original-retired'));
      fs.unlinkSync(path.join(f.root, prefix + '-intent.json'));
      if (completionOnly) {
        f.save(prefix + '-complete.json', { receipt:historicalReceipt });
        fs.unlinkSync(path.join(f.root, historicalReceipt.path));
      }
      const history = fs.readdirSync(publication);
      const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Orphaned records cannot publish a new directory.'); });
      await assert.rejects(f.promote(destination, grant), /Legacy publication evidence is missing its original intent/);
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.existsSync(directory), false);
      assert.deepEqual(fs.readdirSync(publication), history);
    });
  }
});

test('a conflicting publication receipt does not prevent withdrawal of newly exposed output', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const move = f.adapter.moveDirectory;
  let receipt;
  t.mock.method(f.adapter, 'moveDirectory', async (root, scope, request, ...args) => {
    const result = await move(root, scope, request, ...args);
    if (request.action === 'publish' && result === 'moved') {
      const [intent] = fs.readdirSync(publication).filter(name => name.endsWith('-intent.json'));
      receipt = path.join(publication, intent.replace(/-intent\.json$/, '-published.json'));
      fs.writeFileSync(receipt, 'foreign receipt', {flag:'wx'});
    }
    return result;
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*published/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'foreign receipt');
  assert.ok(!fs.readdirSync(publication).some(name => name.endsWith('-complete.json')));
});

test('a changed or missing publication owner or intent prevents commitment after the receipt link', async t => {
  for (const key of ['ownership', 'intent']) {
    for (const action of ['edit', 'remove']) {
      await t.test(key + ' ' + action, async t => {
        const f = releaseFixture(t);
        const accepted = await f.review('reviewer-one');
        const destination = 'assets/models/smith';
        const grant = f.grantFor(destination, (await accepted.record()).decision);
        const history = path.join(f.root, f.scope.host, 'promotion'), link = fs.linkSync;
        let changed;
        t.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (!to.endsWith('-published.json')) return;
          const prefix = to.slice(0, -'-published.json'.length);
          if (key === 'intent') changed = prefix + '-intent.json';
          else {
            const folder = prefix + '-ownership';
            changed = path.join(folder, fs.readdirSync(folder).find(name => !name.endsWith('.move.json')));
          }
          if (action === 'edit') fs.appendFileSync(changed, '\nchanged after the native move');
          else fs.unlinkSync(changed);
        });
        await assert.rejects(f.promote(destination, grant), /Performance input changed|ENOENT/);
        assert.ok(changed);
        assert.equal(fs.existsSync(path.join(f.root, destination)), false);
        assert.ok(!fs.readdirSync(history).some(name => /-(published|complete)\.json$/.test(name)));
        if (action === 'edit') assert.match(fs.readFileSync(changed, 'utf8'), /changed after the native move/);
        else assert.equal(fs.existsSync(changed), false);
      });
    }
  }
});

test('the last runtime inventory scan cannot skip a late publication ledger change', async t => {
  for (const key of ['ownership', 'intent']) {
    await t.test(key, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const target = path.join(f.root, destination), normalHash = runtimeFiles.hash, link = fs.linkSync;
      let prefix, outputHashes = 0, changed;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) prefix = to.slice(0, -'-published.json'.length);
      });
      t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
        const digest = normalHash(file, ...options);
        if (prefix && file === path.join(target, 'performance.glb') && ++outputHashes === 2) {
          if (key === 'intent') changed = prefix + '-intent.json';
          else {
            const directory = prefix + '-ownership';
            changed = path.join(directory, fs.readdirSync(directory).find(name => !name.endsWith('.move.json')));
          }
          fs.appendFileSync(changed, '\nchanged on the final inventory scan');
        }
        return digest;
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed/);
      assert.ok(changed);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(prefix + '-published.json'), false);
      assert.equal(fs.existsSync(prefix + '-complete.json'), false);
    });
  }
});

test('publication authorization must remain current through the last linked inventory hash', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const deadline = Date.parse('2098-01-01T00:00:00Z');
  const grant = f.grantFor(destination, (await accepted.record()).decision, new Date(deadline).toISOString());
  const target = path.join(f.root, destination), hash = runtimeFiles.hash, link = fs.linkSync, now = Date.now;
  let receipt, expired = false, outputHashes = 0;
  t.mock.method(Date, 'now', () => expired ? deadline + 1 : now());
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) receipt = to;
  });
  t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
    const digest = hash(file, ...options);
    if (receipt && file === path.join(target, 'performance.glb') && ++outputHashes === 2) expired = true;
    return digest;
  });
  await assert.rejects(f.promote(destination, grant), /Promotion authorization is stale/);
  assert.ok(expired);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')), false);
});

test('the final published inventory hash cannot bypass linked promotion evidence checks', async t => {
  for (const field of ['promotion evidence', 'distribution rights', 'published audio']) {
    await t.test(field, async t => {
      const f = releaseFixture(t, { voiced: true, publishedAudio: true });
      const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const value = JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8'));
      const paths = { 'promotion evidence': value.evidence.path, 'distribution rights': value.audioDistribution.rights.path,
        'published audio': value.audioDistribution.publishedFile.path };
      const target = path.join(f.root, destination), hash = runtimeFiles.hash, link = fs.linkSync;
      let receipt, writes = 0, outputHashes = 0;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) receipt = to;
      });
      t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
        const digest = hash(file, ...options);
        if (receipt && file === path.join(target, 'performance.glb') && ++outputHashes === 2) {
          fs.appendFileSync(path.join(f.root, paths[field]), '\n');
          writes++;
        }
        return digest;
      });
      await assert.rejects(f.promote(destination, grant), /Performance input changed/);
      assert.equal(writes, 1);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(receipt), false);
      assert.equal(fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')), false);
    });
  }
});

test('final runtime publication checks bind current engine evidence and the already verified output', async t => {
  for (const mutation of ['engine profile', 'engine build', 'output during grant read']) {
    await t.test(mutation, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const promotionEvidence = JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8')).evidence;
      const target = path.join(f.root, destination), targetGlb = path.join(target, 'performance.glb');
      const hash = runtimeFiles.hash, link = fs.linkSync;
      let receipt, writes = 0, outputHashes = 0;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (to.endsWith('-published.json')) receipt = to;
      });
      t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
        const digest = hash(file, ...options);
        if (receipt && file === targetGlb) outputHashes++;
        if (mutation !== 'output during grant read' && receipt && file === targetGlb && outputHashes === 2) {
          const evidence = mutation === 'engine profile' ? f.observations.artifacts.profile : f.observations.build;
          fs.appendFileSync(path.join(f.root, evidence.path), '\n');
          writes++;
        }
        if (mutation === 'output during grant read' && receipt && outputHashes === 2
            && file === path.join(f.root, promotionEvidence.path)) {
          fs.renameSync(targetGlb, path.join(target, 'displaced.glb'));
          fs.copyFileSync(path.join(target, 'displaced.glb'), targetGlb);
          fs.unlinkSync(path.join(target, 'displaced.glb'));
          writes++;
        }
        return digest;
      });
      const expected = mutation === 'output during grant read' ? /Published performance inventory changed/
        : /Performance input changed|Runtime review evidence changed/;
      await assert.rejects(f.promote(destination, grant), expected);
      assert.equal(writes, 1);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(receipt), false);
      assert.equal(fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')), false);
    });
  }
});

test('durable dispatch bookkeeping cannot release a changed staged inventory', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const models = path.join(f.root, 'assets', 'models');
  const link = fs.linkSync, rename = fs.renameSync;
  let replacedFile, publicMoves = 0;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.includes(path.sep + 'promotion-destinations' + path.sep)) {
      const stage = fs.readdirSync(models).find(name => name.startsWith('.performance-'));
      replacedFile = path.join(models, stage, 'performance.glb');
      fs.unlinkSync(replacedFile);
      fs.writeFileSync(replacedFile, 'different member in the owned staging directory');
    }
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(f.root, destination)) publicMoves++;
    return rename(from, to);
  });
  await assert.rejects(f.promote(destination, grant), /Staged performance inventory changed/);
  assert.ok(replacedFile);
  assert.equal(publicMoves, 0);
  assert.ok(!fs.existsSync(path.join(f.root, destination)));
  assert.equal(fs.readFileSync(replacedFile, 'utf8'), 'different member in the owned staging directory');
});

function fixtureMoveProcess() {
  const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
  const { createHash } = require('node:crypto');
  const [workflow, operation, ...args] = process.argv.slice(1);
  assert.equal(workflow, 'model-to-performance');
  assert.equal(operation, 'move-directory');
  const option = name => args[args.indexOf(name) + 1];
  const root = option('--root');
  const context = fs.readFileSync(option('--host-context'));
  const requestBytes = fs.readFileSync(path.join(root, option('--request')));
  const { requestId, directoryMove } = JSON.parse(requestBytes);
  const destination = path.join(root, directoryMove.destination);
  const occupied = fs.existsSync(destination);
  if (!occupied) fs.renameSync(path.join(root, directoryMove.source), destination);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  process.stdout.write(JSON.stringify({ schemaVersion:'bubo-execution-result/v1', apiVersion:2, workflow, operation,
    status:'succeeded', requestId, requestSha256:digest(requestBytes), hostContextSha256:digest(context),
    data:{...directoryMove, status:occupied ? 'destination-exists' : 'moved'} }));
}

test('the native publication launch rechecks authority, source rights and the current review', async t => {
  const pinned = require('../runtime/bubo.lock.json');
  const executable = testDirectoryMover || process.execPath;
  let capability = { apiVersions:[2], performance:{ schemaVersions:{request:'bubo-performance-request/v1'},
    operations:['move-directory'], backends:[],
    directoryMove:{ operation:'move-directory', mode:'atomic-no-replace', scope:'performance-publication', platformSupported:true } } };
  if (testDirectoryMover) {
    const result = spawnSync(executable, ['capabilities', '--api-version', '2'], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    capability = JSON.parse(result.stdout);
    assert.equal(capability.build.resourceCatalogSha256, pinned.resourceCatalogSha256);
  }
  for (const [change, failure] of [
    ['current authority reaches the child launch', null],
    ['authorization expires', /Promotion authorization is stale/],
    ['source rights change', /Performance input changed: .*model-rights\.json/],
    ['passing review disappears', /missing a committed or unwitnessed decision/]
  ]) {
    await t.test(change, async t => {
      const f = releaseFixture(t);
      fs.copyFileSync(path.join(__dirname, '..', 'STYLE.md'), path.join(f.root, 'STYLE.md'));
      generate(f.root, 'THREEJS', {inline:true});
      fs.cpSync(path.join(__dirname, '..', '.engine'), path.join(f.root, '.hephaera', '.engine'), { recursive:true });
      const adapter = createAdapter({ metadata:{ verified:() => ({ capability, executable, pinned }) } });
      const policy = adapter.withdrawalPolicy(f.root, f.scope);
      const state = path.join(f.root, f.scope.host, 'state.json');
      fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, 'utf8')), policy }));
      const { effectiveEngine:id, contractSha256, registrySha256, definitionSha256 } = policy.engine;
      const observed = f.save(f.scope.host + '/prelaunch-runtime-observation.json',
        { ...f.observations, engine:{ id, contractSha256, registrySha256, definitionSha256 } });
      const approved = await f.review('reviewer-one', 'pass', observed.path), destination = 'assets/models/smith';
      const { decision } = await approved.record();
      const expiresAt = '2099-01-01T00:00:00Z';
      const grant = f.grantFor(destination, decision, expiresAt);
      const target = path.join(f.root, destination);
      const link = fs.linkSync, now = Date.now;
      let armed = false, childLaunches = 0;
      t.mock.method(Date, 'now', () => armed && change === 'authorization expires' ? Date.parse(expiresAt) : now());
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (!to.includes(path.sep + 'promotion-destinations' + path.sep)) return;
        const index = JSON.parse(fs.readFileSync(to, 'utf8'));
        const launch = JSON.parse(fs.readFileSync(path.join(f.root, index.moveEvidence.path), 'utf8'));
        assert.deepEqual(identity(f.root, launch.request), launch.request);
        assert.deepEqual(identity(f.root, launch.context), launch.context);
        const context = JSON.parse(fs.readFileSync(path.join(f.root, launch.context.path), 'utf8'));
        assert.equal(context.permissions.promotion, true);
        assert.ok(context.references.some(ref => ref.path === grant.path && ref.sha256 === grant.sha256));
        armed = true;
        if (change === 'source rights change') fs.appendFileSync(path.join(f.root, f.rights.path), '\n');
        if (change === 'passing review disappears') fs.unlinkSync(path.join(f.root, decision.path));
      });
      t.mock.method(processes, 'spawn', (file, args, options) => {
        assert.equal(file, executable);
        assert.ok(armed, 'the protected launch hook writes move evidence before spawning');
        assert.deepEqual(args.slice(0, 2), ['model-to-performance', 'move-directory']);
        childLaunches++;
        return testDirectoryMover ? spawn(file, args, options)
          : spawn(file, ['-e', '(' + fixtureMoveProcess.toString() + ')()', ...args], options);
      });
      const port = { ...f.adapter, moveDirectory:adapter.moveDirectory, withdrawalPolicy:adapter.withdrawalPolicy };
      if (failure) {
        await assert.rejects(f.promote(destination, grant, port), failure);
        assert.equal(childLaunches, 0);
        assert.equal(fs.existsSync(target), false);
      } else {
        assert.equal((await f.promote(destination, grant, port)).promoted, true);
        assert.equal(childLaunches, 1);
        assert.ok(fs.statSync(target).isDirectory());
      }
      assert.ok(armed, 'the request, protected context and move ownership have been retained');
    });
  }
});

test('the final distribution check cannot supersede the exact native publication ledger or grant', async t => {
  for (const boundary of ['before receipt link', 'after receipt link']) {
    for (const change of ['intent removed', 'dispatch context edited', 'recovery index edited', 'authorization evidence edited']) {
      await t.test(boundary + ' ' + change, async t => {
        const f = releaseFixture(t, {voiced:true, publishedAudio:true});
        const approved = await f.review('reviewer-one'), destination = 'assets/models/smith';
        const grant = f.grantFor(destination, (await approved.record()).decision);
        const authority = JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8'));
        const target = path.join(f.root, destination);
        const history = path.join(f.root, f.scope.host, 'promotion');
        const hash = runtimeFiles.hash, link = fs.linkSync;
        let linked = false, edited = false;
        t.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (to.endsWith('-published.json')) linked = true;
        });
        t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
          const digest = hash(file, ...options);
          if (!edited && linked === (boundary === 'after receipt link') && fs.existsSync(target)
              && file === path.join(f.root, authority.audioDistribution.rights.path)) {
            edited = true;
            if (change === 'intent removed')
              fs.unlinkSync(path.join(history, fs.readdirSync(history).find(name => name.endsWith('-intent.json'))));
            else if (change === 'recovery index edited') {
              const index = path.join(f.root, f.scope.host, 'promotion-destinations', 'smith');
              fs.appendFileSync(path.join(index, fs.readdirSync(index)[0]), '\n');
            } else if (change === 'dispatch context edited') {
              const dispatch = path.join(f.root, f.scope.host, 'promotion-native');
              fs.appendFileSync(path.join(dispatch, fs.readdirSync(dispatch)[0], 'context.json'), '\n');
            } else fs.appendFileSync(path.join(f.root, authority.evidence.path), '\n');
          }
          return digest;
        });
        await assert.rejects(f.promote(destination, grant), /original publication|Runtime review evidence changed/);
        assert.ok(edited);
        assert.equal(linked, boundary === 'after receipt link');
        assert.ok(!fs.readdirSync(history).some(name => /-(published|complete)\.json$/.test(name)));
      });
    }
  }
});

test('an altered original dispatch record cannot authorize commitment or withdrawal', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination), move = f.adapter.moveDirectory;
  let sidecar, original;
  const replaced = t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    const [root, , request, , , publication] = args;
    const result = await move(...args);
    if (request.action === 'publish') {
      sidecar = path.join(root, publication.ownership.path.replace(/\.json$/, '.move.json'));
      original = fs.readFileSync(sidecar);
      fs.appendFileSync(sidecar, '\n');
    }
    return result;
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*\.move\.json/);
  assert.equal(replaced.mock.callCount(), 1);
  assert.ok(fs.existsSync(target));
  replaced.mock.restore();
  const denyMove = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Unverified dispatch must not move the directory.'); });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*\.move\.json/);
  assert.equal(denyMove.mock.callCount(), 0);
  const inode = fs.statSync(target, { bigint: true }).ino;
  fs.writeFileSync(sidecar, original);
  assert.equal((await f.promote(destination, grant)).promoted, true);
  assert.equal(fs.statSync(target, { bigint: true }).ino, inode);
  assert.equal(denyMove.mock.callCount(), 0);
});

test('restart rejects replacement move evidence if its current recovery index binding is lost', async t => {
  for (const loss of ['missing index', 'missing move evidence reference']) {
    await t.test(loss, async t => {
      const { f, grant, destination, directory, receiptRef, inode } = await interruptCompletion(t);
      fs.unlinkSync(path.join(f.root, receiptRef.path));
      const index = path.join(f.root, f.scope.host, 'promotion-destinations', path.posix.basename(destination));
      const indexFile = path.join(index, fs.readdirSync(index)[0]);
      const record = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      fs.appendFileSync(path.join(f.root, record.moveEvidence.path), '\n');
      if (loss === 'missing index') fs.unlinkSync(indexFile);
      else {
        delete record.moveEvidence;
        fs.writeFileSync(indexFile, JSON.stringify(record));
      }
      const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('No move is authorized without the original dispatch binding.'); });
      await assert.rejects(f.promote(destination, grant), /original publication dispatch binding is missing/);
      assert.equal(move.mock.callCount(), 0);
      assert.equal(fs.statSync(directory, { bigint: true }).ino, inode);
      assert.equal(fs.existsSync(path.join(f.root, receiptRef.path)), false);
    });
  }
});

test('receipt commitment rechecks the original dispatch request and context after inventory reads', async t => {
  for (const field of ['request', 'context']) {
    for (const timing of ['before link', 'after link']) {
      await t.test(field + ' ' + timing, async t => {
        const f = releaseFixture(t);
        const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
        const grant = f.grantFor(destination, (await accepted.record()).decision);
        const target = path.join(f.root, destination);
        const move = f.adapter.moveDirectory, link = fs.linkSync, normalHash = runtimeFiles.hash;
        let proof, linked = false, changed = false, hashes = 0;
        t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
          const [root, , request, , , publication] = args;
          const result = await move(...args);
          if (request.action === 'publish') {
            const evidence = publication.ownership.path.replace(/\.json$/, '.move.json');
            proof = JSON.parse(fs.readFileSync(path.join(root, evidence), 'utf8'))[field];
          }
          return result;
        });
        t.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (to.endsWith('-published.json')) { linked = true; hashes = 0; }
        });
        t.mock.method(runtimeFiles, 'hash', (file, ...options) => {
          const digest = normalHash(file, ...options);
          if (proof && file === path.join(target, 'performance.glb') && linked === (timing === 'after link') && ++hashes === 2) {
            fs.appendFileSync(path.join(f.root, proof.path), '\n');
            changed = true;
          }
          return digest;
        });
        await assert.rejects(f.promote(destination, grant), /Performance input changed/);
        assert.ok(changed);
        assert.equal(linked, timing === 'after link');
        assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(name => /-(published|complete)\.json$/.test(name)));
        assert.ok(fs.existsSync(target), 'an unverifiable dispatch must not authorize withdrawal');
      });
    }
  }
});

function declareReleaseTranscript(f, name) {
  const transcript = identity(f.root, name);
  const asset = { task: 'voice-test', domain: 'VOICE', modality: 'consented-cloning', asset: 'clone', version: 'v1' };
  const fixture = label => f.save('private/clone-' + label + '.json', { fixture: label });
  const reference = { audio: fixture('audio'), transcript, rights: fixture('rights'), consent: fixture('consent') };
  const sourceEvidence = fixture('consent-source');
  const localUse = fixture('use');
  const brief = f.save('private/clone-brief.json', { schemaVersion: 'hephaera-voice-brief/v1', kind: asset.modality,
    purpose: 'Synthetic ownership scan fixture', provider: 'LOCAL', spatialization: '2d', loopIntent: false, localUse,
    request: { rights: fixture('prompt'), installation: fixture('installation'),
      settings: { device: 'cuda:0', precision: 'bfloat16', offload: 'none' },
      budget: { maximumOutputs: 1, maximumBytesPerOutput: 4096, maximumTotalBytes: 4096, maximumAudioSeconds: 2, maximumPixels: 4096 },
      items: [{ id: 'one', prompt: 'Fixture', negativePrompt: '', seed: 0, loopCandidate: false,
        voice: { language: 'english', preset: null, expression: '', reference,
          sampling: { maximumNewTokens: 32, doSample: true, temperature: .9, topP: 1, topK: 50, repetitionPenalty: 1,
            subtalkerDoSample: true, subtalkerTemperature: .9, subtalkerTopP: 1, subtalkerTopK: 50 } } }] },
    technical: { maxPeak: 1, maxClippedFraction: 0, maxSilentFraction: 1 } });
  const references = [...Object.values(reference), localUse, sourceEvidence];
  f.save(mediaState.statePath(asset), { ...asset, schemaVersion: 'hephaera-media-asset/v1',
    nativeRequestId: mediaState.nativeId(asset), policySha256: 'f'.repeat(64), brief, stagingRoot: '.art-staging/voice-test',
    references, cloningReferenceSizes: references.map(ref => ({ ...ref, bytes: fs.statSync(path.join(f.root, ref.path)).size })),
    cloningConsentSources: [{ itemId: 'one', consent: reference.consent, sourceEvidence }] });
  return path.join(f.root, transcript.path);
}

test('release does not open actual retained records declared as VOICE cloning transcripts', async t => {
  for (const key of ['release claim', 'ownership', 'intent']) {
    await t.test(key, async t => {
      const { f, grant, destination, receiptRef } = await interruptCompletion(t);
      const prefix = receiptRef.path.slice(0, -'-published.json'.length);
      const lock = f.scope.host + '/release-lock';
      let name;
      if (key === 'release claim')
        name = lock + '/' + fs.readdirSync(path.join(f.root, lock)).filter(item => !item.endsWith('.done.json')).sort().at(-1);
      else if (key === 'intent') name = prefix + '-intent.json';
      else {
        const folder = prefix + '-ownership';
        name = folder + '/' + fs.readdirSync(path.join(f.root, folder)).find(item => !item.endsWith('.move.json'));
      }
      const protectedPath = declareReleaseTranscript(f, name);
      assert.equal(fs.statSync(protectedPath).nlink, 1);
      let opened = 0;
      monitorPathReads(t, file => {
        if (file === protectedPath) opened++;
      });
      await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
      assert.equal(opened, 0);
    });
  }
});

test('an exact protected publication receipt remains unopened and cannot trigger withdrawal', async t => {
  const { f, grant, destination, directory, receiptRef, inode } = await interruptCompletion(t);
  const receipt = declareReleaseTranscript(f, receiptRef.path);
  let opened = 0;
  monitorPathReads(t, file => {
    if (file === receipt) opened++;
  });
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('A protected receipt cannot authorize withdrawal.'); });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.equal(opened, 0);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, { bigint: true }).ino, inode);
  assert.ok(fs.existsSync(receipt));
});

test('runtime inventory verification never opens a published file selected as a VOICE cloning reference', async t => {
  const { f, grant, destination, directory, receiptRef, inode } = await interruptCompletion(t);
  const runtimeFile = destination + '/performance.glb';
  fs.writeFileSync(path.join(f.root, runtimeFile), 'Owned synthetic clone transcript occupying an existing runtime file.');
  const protectedFile = declareReleaseTranscript(f, runtimeFile);
  let opened = 0;
  monitorPathReads(t, file => {
    if (file === protectedFile) opened++;
  });
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('An existing exact receipt preserves the output.'); });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.equal(opened, 0);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(directory, { bigint: true }).ino, inode);
  assert.ok(fs.existsSync(path.join(f.root, receiptRef.path)));
});

test('staging never reads a protected alias substituted for the source or newly copied GLB', async t => {
  for (const site of ['source descriptor', 'staged copy']) {
    await t.test(site, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const source = path.join(f.root, f.scope.staging, 'portable', 'performance.glb');
      const privateInput = f.save('private/standalone-transcript.txt', 'Owned private fixture.');
      const protectedFile = declareReleaseTranscript(f, privateInput.path);
      const open = fs.openSync, close = fs.closeSync;
      const protectedDescriptors = new Set();
      let changed, stagedFd, stagedFile, reads = 0;
      t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (site === 'source descriptor' && !changed && file === source
            && fs.existsSync(path.join(f.root, 'assets/models'))
            && fs.readdirSync(path.join(f.root, 'assets/models')).some(name => name.startsWith('.performance-'))) {
          fs.unlinkSync(source);
          fs.linkSync(protectedFile, source);
          changed = source;
        }
        const fd = open(file, flags, ...args);
        if (file === protectedFile || file === changed) protectedDescriptors.add(fd);
        if (site === 'staged copy' && flags === 'wx' && file.includes('.performance-') && path.basename(file) === 'performance.glb') {
          stagedFile = file;
          stagedFd = fd;
        }
        return fd;
      });
      t.mock.method(fs, 'closeSync', fd => {
        close(fd);
        protectedDescriptors.delete(fd);
        if (fd === stagedFd) {
          stagedFd = undefined;
          fs.unlinkSync(stagedFile);
          fs.linkSync(protectedFile, stagedFile);
          changed = stagedFile;
        }
      });
      monitorDescriptorReads(t, fd => {
        if (protectedDescriptors.has(fd)) reads++;
      }, file => {
        if (file === protectedFile || file === changed) reads++;
      });
      await assert.rejects(f.promote(destination, grant), /File changed before it could be read|Staged performance inventory changed/);
      assert.ok(changed);
      assert.equal(reads, 0);
      assert.equal(fs.existsSync(path.join(f.root, destination)), false);
    });
  }
});

test('withdrawal cleanup keeps a changed owned file protected by its original runtime path', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const runtimeFile = destination + '/performance.glb', absolute = path.join(f.root, runtimeFile);
  const move = f.adapter.moveDirectory;
  let declared = false, recoveryFile, opened = 0;
  monitorPathReads(t, file => {
    if (declared && (file === absolute || file === recoveryFile)) opened++;
  });
  t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    const request = args[2], result = await move(...args);
    if (request.action === 'publish') {
      fs.writeFileSync(absolute, Buffer.alloc(fs.statSync(absolute).size, 0x41));
      declareReleaseTranscript(f, runtimeFile);
      declared = true;
    } else recoveryFile = path.join(f.root, request.destination, 'performance.glb');
    return result;
  });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.equal(opened, 0);
  assert.equal(fs.existsSync(absolute), false);
  assert.ok(fs.existsSync(recoveryFile));
  const history = path.join(f.root, f.scope.host, 'promotion');
  assert.ok(!fs.readdirSync(history).some(name => /-(published|complete)\.json$/.test(name)));
});

test('a matching completion recorded during receipt verification prevents destructive rollback', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const hash = runtimeFiles.hash, relative = file => path.relative(f.root, file).split(path.sep).join('/');
  let completion, receipt, inode;
  t.mock.method(runtimeFiles, 'hash', (file, options) => {
    const digest = hash(file, options);
    if (!completion && file === path.join(target, 'performance.glb')) {
      const entries = fs.readdirSync(publication);
      const receiptName = entries.find(name => name.endsWith('-published.json'));
      if (receiptName) {
        inode = fs.statSync(target, {bigint:true}).ino;
        receipt = identity(f.root, relative(path.join(publication, receiptName)));
        const intent = identity(f.root, receipt.path.replace(/-published\.json$/, '-intent.json'));
        const ownership = path.join(publication, entries.find(name => name.endsWith('-ownership')));
        const owner = identity(f.root, relative(path.join(ownership, fs.readdirSync(ownership)[0])));
        completion = f.save(receipt.path.replace(/-published\.json$/, '-complete.json'), {
          schemaVersion:'hephaera-performance-publication-completion/v1', intent, ownership:owner, receipt
        });
        fs.writeFileSync(path.join(target, 'later-write.txt'), 'preserve the completed asset');
      }
    }
    return digest;
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.ok(completion);
  assert.equal(fs.statSync(target, {bigint:true}).ino, inode);
  assert.equal(fs.readFileSync(path.join(target, 'later-write.txt'), 'utf8'), 'preserve the completed asset');
  assert.deepEqual(identity(f.root, receipt), receipt);
  assert.deepEqual(identity(f.root, completion), completion);
});

test('POSIX publication admits a traversable runtime directory with only the sealed files', {skip:process.platform !== 'linux'}, async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const models = path.dirname(target);
  let verifiedStage = false;
  const adapter = {async run(operation) {
    if (fs.existsSync(models)) {
      const name = fs.readdirSync(models).find(file => file.startsWith('.performance-'));
      if (name) {
        assert.equal(fs.statSync(path.join(models, name)).mode & 0o777, 0o700);
        verifiedStage = true;
      }
    }
    return f.adapter.run(operation);
  }};
  const mover = f.adapter.moveDirectory;
  t.mock.method(f.adapter, 'moveDirectory', (root, scope, move, ...args) => {
    if (move.action === 'publish') {
      const stage = path.join(root, move.source);
      assert.equal(fs.statSync(stage).mode & 0o777, 0o755);
      assert.deepEqual(fs.readdirSync(stage).sort(), ['bindings.json', 'package.json', 'performance.glb']);
      assert.ok(!fs.existsSync(target));
    }
    return mover(root, scope, move, ...args);
  });
  await f.promote(destination, grant, adapter);
  assert.equal(verifiedStage, true);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(models), ['smith']);
});

test('receipt verification rehashes exact bytes after unlinking the pending receipt', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const link = fs.linkSync, unlink = fs.unlinkSync;
  let pending, receipt, changed = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) { pending = from; receipt = to; }
  });
  t.mock.method(fs, 'unlinkSync', file => {
    unlink(file);
    if (file === pending) {
      changed = true;
      fs.writeFileSync(receipt, 'modified receipt content must be retained privately');
    }
  });
  await assert.rejects(f.promote(destination, grant), /Performance input changed.*published/);
  assert.equal(changed, true);
  assert.ok(!fs.existsSync(target));
  assert.ok(!fs.existsSync(receipt));
  const invalid = fs.readdirSync(path.dirname(receipt)).find(name => name.endsWith('.invalid'));
  assert.equal(fs.readFileSync(path.join(path.dirname(receipt), invalid), 'utf8'), 'modified receipt content must be retained privately');
});

test('an extra link makes completed receipt verification fail without opening the receipt or moving the output', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const promoted = await f.promote(destination, grant);
  const receipt = path.join(f.root, promoted.receipt.path);
  const alias = receipt + '.stale';
  fs.linkSync(receipt, alias);
  monitorPathReads(t, file => {
    assert.notEqual(file, receipt, 'a multiple-link receipt must be refused before opening');
  });
  const move = t.mock.method(f.adapter, 'moveDirectory', () => { throw new Error('Completed output must stay in place.'); });
  await assert.rejects(f.promote(destination, grant), /publication receipt must have a single link/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(fs.statSync(receipt).nlink, 2);
  assert.ok(fs.existsSync(path.join(f.root, destination, 'package.json')));
});

test('a foreign replacement after native withdrawal is preserved without restoration into the runtime path', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const move = f.adapter.moveDirectory, actions = [];
  let withdrawn, original, foreignInode;
  t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    const request = args[2], result = await move(...args);
    actions.push(request.action);
    if (request.action === 'publish' && result === 'moved') fs.writeFileSync(path.join(target, 'force-rollback.txt'), 'invalidate the inventory');
    if (request.action === 'withdraw' && result === 'moved') {
      withdrawn = path.join(f.root, request.destination);
      original = path.join(path.dirname(withdrawn), 'displaced-owned');
      fs.renameSync(withdrawn, original);
      fs.mkdirSync(withdrawn);
      foreignInode = fs.statSync(withdrawn, {bigint:true}).ino;
      fs.writeFileSync(path.join(withdrawn, 'owned-by-other.txt'), 'retain the original foreign directory');
    }
    return result;
  });
  await assert.rejects(f.promote(destination, grant), /replacement is preserved at/);
  assert.deepEqual(actions, ['publish', 'withdraw']);
  assert.equal(fs.existsSync(path.join(original, 'performance.glb')), true);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.statSync(withdrawn, {bigint:true}).ino, foreignInode);
  assert.equal(fs.readFileSync(path.join(withdrawn, 'owned-by-other.txt'), 'utf8'), 'retain the original foreign directory');
});

test('a native withdrawal failure reports the private path and retains both errors', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const move = f.adapter.moveDirectory;
  const nativeError = new Error('Native result verification failed after the physical move.');
  let privatePath, original;
  t.mock.method(f.adapter, 'moveDirectory', async (...args) => {
    const request = args[2];
    const result = await move(...args);
    if (request.action === 'publish' && result === 'moved')
      fs.writeFileSync(path.join(target, 'late-file.txt'), 'invalidate the inventory');
    if (request.action === 'withdraw' && result === 'moved') {
      privatePath = request.destination;
      const withdrawn = path.join(f.root, privatePath);
      original = path.join(path.dirname(withdrawn), 'displaced-owned');
      fs.renameSync(withdrawn, original);
      fs.mkdirSync(withdrawn);
      fs.writeFileSync(path.join(withdrawn, 'foreign.txt'), 'keep this replacement');
      throw nativeError;
    }
    return result;
  });
  await assert.rejects(f.promote(destination, grant), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /inventory/i);
    assert.ok(error.message.includes(privatePath));
    assert.equal(error.errors[1].cause, nativeError);
    return true;
  });
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(path.join(original, 'performance.glb')), true);
  assert.equal(fs.readFileSync(path.join(f.root, privatePath, 'foreign.txt'), 'utf8'), 'keep this replacement');
});

test('receipt commitment rechecks physical ownership when authority validation swaps the runtime directory', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const displaced = path.join(path.dirname(target), 'displaced-owned');
  const publication = path.join(f.root, f.scope.host, 'promotion');
  const revalidate = f.adapter.revalidatePublication;
  let replacement;
  t.mock.method(f.adapter, 'revalidatePublication', (...args) => {
    revalidate(...args);
    if (!replacement && fs.readdirSync(publication).some(name => name.endsWith('-published.json'))) {
      fs.renameSync(target, displaced);
      fs.cpSync(displaced, target, {recursive:true, errorOnExist:true, force:false});
      replacement = fs.statSync(target, {bigint:true}).ino;
    }
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.ok(replacement);
  assert.equal(fs.statSync(target, {bigint:true}).ino, replacement);
  assert.ok(!fs.readdirSync(publication).some(name => /-(published|complete)\.json$/.test(name)));
});

test('a destination changed during first receipt admission never gets a durable link', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const revalidate = f.adapter.revalidatePublication, moveDirectory = f.adapter.moveDirectory;
  let validations = 0, moved = false;
  t.mock.method(f.adapter, 'moveDirectory', async (root, selected, move, ...args) => {
    const status = await moveDirectory(root, selected, move, ...args);
    if (move.action === 'publish' && status === 'moved') moved = true;
    return status;
  });
  t.mock.method(f.adapter, 'revalidatePublication', (...args) => {
    revalidate(...args);
    if (moved && ++validations === 2) fs.writeFileSync(path.join(target, 'performance.glb'), 'replacement during first admission');
  });
  const link = fs.linkSync;
  let linked = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('-published.json')) linked = true;
    return link(from, to);
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed|Performance input changed/);
  assert.equal(validations, 2);
  assert.equal(linked, false);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(recoveryOutput(target), 'performance.glb'), 'utf8'), 'replacement during first admission');
});

test('final publication rechecks file membership and change metadata after hashing', async t => {
  for (const change of ['extra member', 'edited file']) {
    await t.test(change, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('reviewer-one');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await accepted.record()).decision);
      const target = path.join(f.root, destination);
      const originalHash = runtimeFiles.hash;
      let mutated = false;
      let altered;
      t.mock.method(runtimeFiles, 'hash', file => {
        const digest = originalHash(file);
        if (!mutated && file === path.join(target, 'performance.glb') && fs.existsSync(path.join(target, 'package.json'))) {
          mutated = true;
          altered = change === 'extra member' ? 'extra.txt' : 'performance.glb';
          fs.writeFileSync(path.join(target, altered), 'keep foreign content');
        }
        return digest;
      });
      await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
      assert.ok(mutated);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.readFileSync(path.join(recoveryOutput(target), altered), 'utf8'), 'keep foreign content');
      assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(name => name.endsWith('-published.json')));
    });
  }
});

test('rollback retains an in-place edit made between verifying own file bytes and unlinking', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  const rename = fs.renameSync;
  const originalHash = runtimeFiles.hash;
  let withdrawn;
  let edited;
  afterPublicationMove(t, f, () => fs.writeFileSync(path.join(target, 'foreign.txt'), 'force rollback'));
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (from === target) withdrawn = to;
  });
  t.mock.method(runtimeFiles, 'hash', file => {
    const digest = originalHash(file);
    if (withdrawn && file === path.join(withdrawn, 'performance.glb')) {
      edited = file;
      fs.writeFileSync(file, 'in-place foreign edit');
    }
    return digest;
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(edited, 'utf8'), 'in-place foreign edit');
});

test('rollback uses a fresh sibling when another writer occupies the old staging path', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const target = path.join(f.root, destination);
  let stage;
  afterPublicationMove(t, f, from => {
    stage = from;
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, 'other-writer.txt'), 'foreign stage');
    fs.writeFileSync(path.join(target, 'foreign.txt'), 'kept with the withdrawn output');
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(stage, 'other-writer.txt'), 'utf8'), 'foreign stage');
  assert.equal(fs.readFileSync(path.join(recoveryOutput(target), 'foreign.txt'), 'utf8'), 'kept with the withdrawn output');
});

test('private publication receipt names are checked before initial and cleanup reads', async t => {
  for (const when of ['initial pending write', 'unowned canonical link', 'canonical link']) {
    for (const protectedName of ['pending', 'receipt']) {
      await t.test(`${when}, protected ${protectedName}`, async t => {
        const f = releaseFixture(t);
        const accepted = await f.review('reviewer-one');
        const destination = 'assets/models/smith';
        const grant = f.grantFor(destination, (await accepted.record()).decision);
        const originalOpen = fs.openSync, originalLink = fs.linkSync;
        const originalGuard = voiceHandoff.assertNoProtectedVoiceIdentity;
        const pendingMarker = /-published\.json-[a-f0-9-]{36}\.pending$/;
        let pending, receipt, protectedPath, reads = 0, rejected = 0;
        function countProtectedRead(file) {
          if (protectedPath && (file === pending || file === receipt)) reads++;
        }
        monitorDirectPathReads(t, countProtectedRead);
        const relative = absolute => path.relative(f.root, absolute).split(path.sep).join('/');
        function protect() { protectedPath = relative(protectedName === 'receipt' ? receipt : pending); }
        t.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, ref) => {
          originalGuard(root, ref);
          if ((ref?.path || ref) === protectedPath) {
            if (ref?.sha256) assert.match(ref.sha256, /^[a-f0-9]{64}$/);
            rejected++;
            throw new Error('Synthetic protected VOICE cloning reference');
          }
        });
        t.mock.method(fs, 'openSync', (file, flags, ...args) => {
          countProtectedRead(file);
          const fd = originalOpen(file, flags, ...args);
          if (typeof file === 'string' && flags === 'wx' && pendingMarker.test(file)) {
            pending = file;
            receipt = file.replace(/-[a-f0-9-]{36}\.pending$/, '');
            if (when === 'unowned canonical link') originalLink(pending, receipt);
            if (when !== 'canonical link') protect();
          }
          return fd;
        });
        t.mock.method(fs, 'linkSync', (from, to) => {
          originalLink(from, to);
          if (to === receipt) protect();
        });
        const causedBy = when === 'initial pending write' ? /protected VOICE cloning reference/
          : /Recovery also failed\. Synthetic protected VOICE cloning reference/;
        await assert.rejects(f.promote(destination, grant), causedBy);
        assert.ok(rejected > 0);
        assert.equal(reads, 0);
        assert.equal(fs.statSync(pending).nlink, when === 'initial pending write' ? 1 : 2);
        assert.equal(fs.existsSync(receipt), when !== 'initial pending write');
        assert.ok(!fs.readdirSync(path.dirname(pending)).some(name => name.endsWith('.invalid')));
      });
    }
  }
});

test('cleanup preserves ambiguous publication receipt links without opening them', async t => {
  const f = releaseFixture(t);
  const accepted = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await accepted.record()).decision);
  const originalLink = fs.linkSync;
  const privateAlias = path.join(f.root, f.scope.host, 'retained-private-voice.txt');
  let pending, receipt;
  t.mock.method(fs, 'linkSync', (from, to) => {
    originalLink(from, to);
    if (to.endsWith('-published.json')) {
      pending = from;
      receipt = to;
      originalLink(from, privateAlias);
    }
  });
  monitorPathReads(t, file => {
    assert.ok(!receipt || (file !== receipt && file !== pending && file !== privateAlias),
      'unexplained receipt links must remain unopened');
  });
  await assert.rejects(f.promote(destination, grant), /publication receipt must have a single link/);
  for (const file of [pending, receipt, privateAlias]) assert.equal(fs.statSync(file).nlink, 3);
  assert.ok(!fs.readdirSync(path.dirname(pending)).some(name => name.endsWith('.invalid')));
});

test('a pending receipt replaced during distribution verification cannot link under the canonical name', async t => {
  const f = releaseFixture(t, { voiced: true, publishedAudio: true });
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const authority = JSON.parse(fs.readFileSync(path.join(f.root, grant.path), 'utf8'));
  const rights = path.join(f.root, authority.audioDistribution.rights.path);
  const open = fs.openSync, link = fs.linkSync, hash = runtimeFiles.hash;
  let pending, original, linked = false;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (typeof file === 'string' && flags === 'wx' && /-published\.json-[a-f0-9-]{36}\.pending$/.test(file)) pending = file;
    return open(file, flags, ...args);
  });
  t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
    const digest = hash(file, ...args);
    if (file === rights && pending && !original) {
      original = pending + '.moved';
      fs.renameSync(pending, original);
      fs.copyFileSync(original, pending, fs.constants.COPYFILE_EXCL);
    }
    return digest;
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('-published.json')) linked = true;
    return link(from, to);
  });
  await assert.rejects(f.promote(destination, grant), /pending performance publication receipt changed before linking/);
  assert.ok(original);
  assert.equal(linked, false);
  assert.ok(!fs.existsSync(path.join(f.root, destination)));
  assert.deepEqual(fs.readFileSync(pending), fs.readFileSync(original));
  assert.notEqual(fs.statSync(pending, { bigint: true }).ino, fs.statSync(original, { bigint: true }).ino);
});

test('an in-place edit to the owned two-link receipt is preserved under private recovery', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const link = fs.linkSync;
  const edit = 'Private recovery retains these edited receipt bytes.';
  let pending, receipt, inode;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) {
      pending = from;
      receipt = to;
      assert.equal(fs.statSync(receipt).nlink, 2);
      inode = fs.statSync(receipt, { bigint: true }).ino;
      fs.writeFileSync(receipt, edit);
    }
  });
  await assert.rejects(f.promote(destination, grant), /publication receipt must have a single link/);
  assert.ok(!fs.existsSync(path.join(f.root, destination)));
  assert.ok(!fs.existsSync(pending));
  assert.ok(!fs.existsSync(receipt));
  const folder = path.dirname(receipt);
  const invalid = fs.readdirSync(folder).filter(name => name.endsWith('.invalid'));
  assert.equal(invalid.length, 1);
  const retained = path.join(folder, invalid[0]);
  assert.equal(fs.readFileSync(retained, 'utf8'), edit);
  const stat = fs.statSync(retained, { bigint: true });
  assert.equal(stat.ino, inode);
  assert.equal(stat.nlink, 1n);
});

test('oversized owned receipt pairs recover by metadata without opening protected or oversized files', async t => {
  const { JSON_LIMIT } = require('../commands/lib/performance-pipeline.cjs');
  for (const protectedBy of ['none', 'pending name', 'canonical name', 'expected digest']) {
    await t.test(protectedBy, async t => {
      const f = releaseFixture(t);
      const approved = await f.review('reviewer-one');
      const destination = 'assets/models/smith';
      const grant = f.grantFor(destination, (await approved.record()).decision);
      const link = fs.linkSync;
      const length = JSON_LIMIT + 1;
      let pending, receipt, original, enlarged = false;
      t.mock.method(fs, 'linkSync', (from, to) => {
        link(from, to);
        if (!to.endsWith('-published.json')) return;
        pending = from;
        receipt = to;
        original = fs.statSync(to, { bigint: true });
        assert.equal(original.nlink, 2n);
        if (protectedBy !== 'none') {
          let privatePath = protectedBy === 'pending name' ? pending : receipt;
          if (protectedBy === 'expected digest') {
            privatePath = path.join(f.root, f.scope.host, 'copied-transcript.json');
            fs.copyFileSync(receipt, privatePath, fs.constants.COPYFILE_EXCL);
          }
          declareReleaseTranscript(f, path.relative(f.root, privatePath).split(path.sep).join('/'));
        }
        fs.truncateSync(receipt, length);
        enlarged = true;
      });
      monitorPathReads(t, file => {
        assert.ok(!enlarged || (file !== pending && file !== receipt), 'an oversized receipt must remain unopened');
      });
      await assert.rejects(f.promote(destination, grant), protectedBy === 'none'
        ? /publication receipt must have a single link/ : /protected VOICE cloning reference/);
      assert.ok(enlarged);
      const folder = path.dirname(receipt);
      const invalid = fs.readdirSync(folder).filter(name => name.endsWith('.invalid'));
      if (protectedBy === 'none') {
        assert.ok(!fs.existsSync(path.join(f.root, destination)));
        assert.ok(!fs.existsSync(pending));
        assert.ok(!fs.existsSync(receipt));
        assert.equal(invalid.length, 1);
        const saved = fs.statSync(path.join(folder, invalid[0]), { bigint: true });
        assert.equal(saved.ino, original.ino);
        assert.equal(saved.size, BigInt(length));
        assert.equal(saved.nlink, 1n);
      } else {
        assert.equal(invalid.length, 0);
        for (const file of [pending, receipt]) {
          const saved = fs.statSync(file, { bigint: true });
          assert.equal(saved.ino, original.ino);
          assert.equal(saved.size, BigInt(length));
          assert.equal(saved.nlink, 2n);
        }
      }
    });
  }
});

test('receipt acceptance rechecks an unchanged receipt registered as VOICE during the linked grant hash', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const grantFile = path.join(f.root, grant.path);
  const link = fs.linkSync, hash = runtimeFiles.hash;
  let receipt, protectedNow = false, snapshot;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) receipt = to;
  });
  t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
    const digest = hash(file, ...args);
    if (file === grantFile && receipt && !protectedNow) {
      assert.equal(fs.statSync(receipt).nlink, 1);
      snapshot = fs.statSync(receipt, { bigint: true });
      declareReleaseTranscript(f, path.relative(f.root, receipt).split(path.sep).join('/'));
      protectedNow = true;
    }
    return digest;
  });
  monitorPathReads(t, file => {
    assert.ok(!protectedNow || file !== receipt, 'a newly protected receipt must stay unopened');
  });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.ok(protectedNow);
  assert.ok(fs.existsSync(path.join(target, 'package.json')));
  assert.ok(!fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')));
  const retained = fs.statSync(receipt, { bigint: true });
  for (const field of ['ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(retained[field], snapshot[field]);
});

test('a failed post-link custody check retires the held release claim for a live-process retry', async t => {
  for (const kind of ['asset', 'version']) for (const links of [2, 1]) {
    await t.test(kind + ' claim with ' + links + ' links', async t => {
      const f = fixture(t);
      const folder = kind === 'version' ? f.scope.host + '/release-lock'
        : f.scope.taskRoot + '/performance-release-locks/' + f.scope.asset;
      const claim = folder + '/00000001.json';
      const file = path.join(f.root, claim);
      const guard = voiceHandoff.assertNoProtectedVoiceIdentity;
      const fault = new Error('Fixture stopped the custody scan after linking the release claim.');
      let failed = false;
      t.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, ref) => {
        if (!failed && ref.path === claim && fs.lstatSync(file, {throwIfNoEntry:false})?.nlink === links) {
          failed = true;
          throw fault;
        }
        return guard(root, ref);
      });
      await assert.rejects(f.call('review'), fault);
      assert.ok(failed);
      const receipt = JSON.parse(fs.readFileSync(file.replace(/\.json$/, '.done.json'), 'utf8'));
      assert.deepEqual(receipt, { owner:identity(f.root, claim) });
      assert.equal((await f.call('review')).kind, 'rig');
    });
  }
});

test('release retries recover a killed lock writer and keep unrelated pending files', async t => {
  const { setTimeout: sleep } = require('node:timers/promises');
  for (const marker of ['claim', 'completion']) {
    for (const checkpoint of ['before link', 'after link']) {
      await t.test(`${marker}, ${checkpoint}`, async t => {
        const f = fixture(t);
        const folder = path.join(f.root, f.scope.host, 'release-lock');
        const lock = path.join(folder, marker === 'claim' ? '00000001.json' : '00000001.done.json');
        const signal = path.join(f.root, 'lock-checkpoint.json');
        const request = { root: f.root, manifest: f.scope.manifest, inspection: f.native.inspect(), lock, signal, checkpoint,
          release: require.resolve('../commands/lib/performance-release.cjs') };
        const child = spawn(process.execPath, ['-e', `
          const fs = require('node:fs');
          const { root, manifest, inspection, lock, signal, checkpoint, release } = JSON.parse(process.argv[1]);
          const link = fs.linkSync;
          fs.linkSync = (from, to) => {
            if (to !== lock) return link(from, to);
            if (checkpoint === 'after link') link(from, to);
            fs.writeFileSync(signal + '.tmp', JSON.stringify({ from, to }));
            fs.renameSync(signal + '.tmp', signal);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          };
          require(release).run('review', { root, manifest }, { run: async () => inspection })
            .catch(error => { console.error(error); process.exitCode = 1; });
        `, JSON.stringify(request)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let diagnostic = '';
        child.stderr.on('data', chunk => { diagnostic += chunk.toString(); });
        const closed = once(child, 'close');
        let stopped;
        try {
          for (let tries = 0; tries < 500 && child.exitCode === null && !fs.existsSync(signal); tries++) await sleep(10);
          assert.ok(fs.existsSync(signal), 'Node did not reach the write checkpoint. ' + diagnostic);
          stopped = JSON.parse(fs.readFileSync(signal, 'utf8'));
          assert.equal(stopped.to, lock);
          assert.equal(fs.statSync(stopped.from).nlink, checkpoint === 'before link' ? 1 : 2);
        } finally {
          child.kill('SIGKILL');
          await closed;
        }
        const other = lock + '.' + randomUUID() + '.pending';
        fs.writeFileSync(other, 'unrelated temporary content', { flag: 'wx' });
        const open = fs.openSync;
        monitorPathReads(t, file => {
          assert.ok(file !== other && file !== stopped.from, 'recovery opens only the verified canonical record');
        });
        assert.equal((await f.call('review')).subject, f.revision);
        const unrelated = open(other, 'r');
        try { assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated temporary content'); }
        finally { fs.closeSync(unrelated); }
        assert.equal(fs.existsSync(stopped.from), checkpoint === 'before link');
        const slot = marker === 'claim' && checkpoint === 'before link' ? '00000001' : '00000002';
        assert.ok(fs.existsSync(path.join(folder, slot + '.done.json')));
        if (checkpoint === 'after link') assert.equal(fs.statSync(lock).nlink, 1);
      });
    }
  }
});

test('release recovery leaves protected and unexplained lock aliases unopened', async t => {
  for (const kind of ['protected pair', 'unrelated second link', 'third link']) {
    await t.test(kind, async t => {
      const f = fixture(t);
      const name = f.scope.host + '/release-lock/00000001.json';
      const file = path.join(f.root, f.save(name, { schemaVersion: 'hephaera-performance-release-lock/v1',
        host: os.hostname(), pid: process.pid, token: randomUUID(), previous: null }).path);
      const alias = file + '.' + randomUUID() + '.pending';
      const unrelated = path.join(f.root, 'unrelated-link');
      if (kind === 'protected pair') declareReleaseTranscript(f, name);
      if (kind === 'unrelated second link') fs.writeFileSync(alias, 'unrelated pending data', {flag:'wx'});
      else fs.linkSync(file, alias);
      if (kind !== 'protected pair') fs.linkSync(file, unrelated);
      monitorPathReads(t, candidate => {
        assert.ok(candidate !== file && candidate !== alias && candidate !== unrelated, 'unexplained or protected links must stay unopened');
      });
      await assert.rejects(f.call('review'), kind === 'protected pair' ? /protected VOICE cloning reference/ : /release lock record changed/);
      assert.equal(fs.statSync(file).nlink, kind === 'third link' ? 3 : 2);
      assert.ok(fs.existsSync(alias));
      assert.ok(!fs.existsSync(file.replace(/00000001\.json$/, '00000002.json')));
    });
  }
});

test('receipt acceptance protects an unchanged bindings member registered as VOICE during the linked grant hash', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const grantFile = path.join(f.root, grant.path), member = path.join(target, 'bindings.json');
  const link = fs.linkSync, hash = runtimeFiles.hash;
  let receipt, protectedNow = false, snapshot;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) receipt = to;
  });
  t.mock.method(runtimeFiles, 'hash', (file, ...args) => {
    const digest = hash(file, ...args);
    if (file === grantFile && receipt && !protectedNow) {
      snapshot = fs.statSync(member, { bigint: true });
      declareReleaseTranscript(f, destination + '/bindings.json');
      protectedNow = true;
    }
    return digest;
  });
  monitorPathReads(t, file => {
    assert.ok(!protectedNow || path.basename(file) !== 'bindings.json',
      'a newly protected inventory member must stay unopened during acceptance and withdrawal');
  });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.ok(protectedNow);
  assert.ok(!fs.existsSync(receipt));
  assert.ok(!fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')));
  const preserved = fs.statSync(path.join(recoveryOutput(target), 'bindings.json'), { bigint: true });
  for (const field of ['ino', 'size', 'mtimeNs', 'nlink']) assert.equal(preserved[field], snapshot[field]);
});

test('voiced publication rechecks runtime ownership after the final WAV header read', async t => {
  const f = releaseFixture(t, { voiced: true, publishedAudio: true, recording: true });
  const approved = await f.review('reviewer-one'), destination = 'assets/models/smith';
  const granted = f.grantFor(destination, (await approved.record()).decision);
  const purpose = 'Fixture publication dialogue', { audioFile: output, clock: playable } = f.observations;
  const take = { output, language: 'en', playable };
  const evidence = f.save(f.scope.taskRoot + '/recording-use-evidence.json', { fixture: true });
  const authorization = f.save(f.scope.taskRoot + '/recording-use-grant.json', {
    schemaVersion: 'hephaera-performance-dialogue-use/v1', task: f.scope.task, purpose, take, allowed: true, evidence
  });
  const audio = { kind: 'recording', ...take, authorization };
  const absoluteAudio = path.join(f.root, output.path), target = path.join(f.root, destination);
  const { dev: wavDevice, ino: wavInode, size: wavSize } = fs.statSync(absoluteAudio, { bigint: true });
  assert.ok(wavSize > 12n);
  const member = path.join(target, 'bindings.json');
  const original = f.adapter.revalidatePublication, { linkSync, openSync, closeSync, readSync } = fs;
  const wavDescriptors = new Set();
  let receipt, insideFinalRead = false, declared = false, originalMember;
  t.mock.method(f.adapter, 'revalidatePublication', (root, scope, state, manifest, result, rig, previous) => {
    original(root, scope, state, manifest, result, rig);
    const revalidateDialogue = previous ?? admitDialogue(root, scope.task, purpose, audio).revalidateVoice;
    function prepareRecheck() {
      insideFinalRead = true;
      try { return revalidateDialogue(); }
      finally { insideFinalRead = false; }
    }
    return { revalidateDialogue, prepareRecheck, recheck: () => prepareRecheck()() };
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    linkSync(from, to);
    if (to.endsWith('-published.json')) receipt = to;
  });
  function expectUnprotected(file) {
    if (declared && typeof file === 'string') assert.notEqual(path.basename(file), 'bindings.json');
  }
  monitorDirectPathReads(t, expectUnprotected);
  t.mock.method(fs, 'openSync', (name, ...args) => {
    expectUnprotected(name);
    const fd = openSync(name, ...args);
    if (insideFinalRead && name === absoluteAudio) wavDescriptors.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    wavDescriptors.delete(fd);
    return closeSync(fd);
  });
  t.mock.method(fs, 'readSync', (fd, bytes, offset, length, position) => {
    const count = readSync(fd, bytes, offset, length, position);
    if (receipt && insideFinalRead && !declared && wavDescriptors.has(fd)
        && count === 12 && offset === 0 && length === 12 && position === 0
        && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') {
      const { dev, ino } = fs.fstatSync(fd, { bigint: true });
      if (dev === wavDevice && ino === wavInode) {
        originalMember = fs.statSync(member, { bigint: true });
        declareReleaseTranscript(f, destination + '/bindings.json');
        declared = true;
      }
    }
    return count;
  });
  await assert.rejects(f.promote(destination, granted), /protected VOICE cloning reference/);
  assert.ok(declared);
  assert.ok(!fs.existsSync(receipt));
  assert.ok(!fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')));
  const recovered = fs.statSync(path.join(recoveryOutput(target), 'bindings.json'), { bigint: true });
  assert.equal(recovered.ino, originalMember.ino);
});

test('publication withdraws a runtime member registered as VOICE during the final adapter policy read', async t => {
  const f = releaseFixture(t), { root, scope } = f;
  const style = path.join(root, 'STYLE.md');
  for (const name of ['STYLE.md', 'ARCHITECTURE.md'])
    fs.copyFileSync(path.join(__dirname, '..', name), path.join(root, name));
  generate(root, 'THREEJS', { inline: true });
  const policy = collectPolicy(root, scope.task, {}, null, collect(root, new Map()));
  const purpose = 'Synthetic runtime custody check';
  f.save(scope.taskRoot + '/TASK.md', { purpose });
  const model = f.save('inputs/actor.glb', { fixture: true });
  const rights = f.save('inputs/source-rights.json', { schemaVersion: 'hephaera-performance-model-use/v1',
    task: scope.task, asset: scope.asset, purpose, model, allowed: true, evidence: f.rights });
  const reviewer = { id: 'upstream-reviewer', model: 'fixture', effort: 'high', mode: 'higher-effort' };
  const acceptance = f.save('inputs/source-acceptance.json', { schemaVersion: 'hephaera-performance-source-acceptance/v1',
    kind: 'source-model', source: model, decision: 'approved', human: false, reviewer: reviewer.id, reason: 'Synthetic source approval.',
    modelReview: { schemaVersion: 'hephaera-model-review/v1', subject: 'source-model/' + model.sha256, verdict: 'pass',
      summary: 'Synthetic source approval.', findings: [], reviewer, workers: [{ id: 'upstream-worker', model: 'fixture', effort: 'low' }] } });
  const clock = f.observations.clock;
  const rig = f.save('inputs/rig.json', { schemaVersion: 'bubo-face-rig/v1', rigFingerprint: 'f'.repeat(64), channels: [
    { id: 'wink-left', region: 'upper-face', target: { kind: 'shapeKeyWeight', object: 'Face', name: 'WinkLeft' },
      neutral: 0, minimum: 0, maximum: 1 } ] });
  const track = f.save('inputs/face.json', { schemaVersion: 'bubo-face-track/v1', kind: 'authored', clock,
    channels: [{ id: 'wink-left', neutral: 0, keys: [{ tick: '0', value: 0 }, { tick: clock.length, value: 0 }] }] });
  const recipe = f.save('inputs/recipe.json', { schemaVersion: 'bubo-performance-recipe/v1', mode: 'directed', rig, clock,
    frameRate: { numerator: 60, denominator: 1 }, sources: [{ track }] });
  const brief = f.save('inputs/brief.json', { schemaVersion: 'hephaera-performance-brief/v1', mode: 'directed', recipe,
    model, rights, purpose, acceptance: { model: acceptance }, budgets: { timeoutSeconds: 30, maxLogBytes: 8192 } });
  function replace(name, value) {
    fs.unlinkSync(path.join(root, name));
    return f.save(name, value);
  }
  Object.assign(f.manifest, replace(scope.manifest, { schemaVersion: 'bubo-performance-manifest/v1', recipe }));
  replace(scope.host + '/init-result.json', { manifest: f.manifest });
  replace(scope.host + '/state.json', { brief, policy });
  const { effectiveEngine: id, contractSha256, definitionSha256, registrySha256 } = policy.engine;
  replace(scope.host + '/device.json', { ...f.observations, engine: { id, contractSha256, definitionSha256, registrySha256 } });
  f.adapter.revalidatePublication = createAdapter().revalidatePublication;

  const reviewed = await f.review('runtime-reviewer'), destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await reviewed.record()).decision);
  const target = path.join(root, destination), runtimeMember = path.join(target, 'bindings.json');
  const link = fs.linkSync, open = fs.openSync, guard = voiceHandoff.assertNoProtectedVoiceReferences;
  let receipt, pastInitialCustodyCheck = false, declared = false, originalMember;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to.endsWith('-published.json')) receipt = to;
  });
  t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReferences', (project, refs) => {
    const result = guard(project, refs);
    if (receipt && refs[0]?.path.endsWith('-published.json')) pastInitialCustodyCheck = true;
    return result;
  });
  function expectUnprotected(file) {
    if (declared && typeof file === 'string') assert.notEqual(path.basename(file), 'bindings.json');
  }
  monitorDirectPathReads(t, expectUnprotected);
  t.mock.method(fs, 'openSync', (file, ...args) => {
    expectUnprotected(file);
    const fd = open(file, ...args);
    if (receipt && pastInitialCustodyCheck && file === style && !declared) {
      originalMember = fs.statSync(runtimeMember, { bigint: true });
      declareReleaseTranscript(f, destination + '/bindings.json');
      declared = true;
    }
    return fd;
  });
  await assert.rejects(f.promote(destination, grant), /protected VOICE cloning reference/);
  assert.ok(declared);
  assert.ok(!fs.existsSync(receipt));
  assert.ok(!fs.existsSync(receipt.replace(/-published\.json$/, '-complete.json')));
  const recovered = fs.statSync(path.join(recoveryOutput(target), 'bindings.json'), { bigint: true });
  for (const field of ['ino', 'size', 'mtimeNs', 'nlink']) assert.equal(recovered[field], originalMember[field]);
});

test('review decisions recover before and after a killed writer links its record', async t => {
  const { setTimeout: sleep } = require('node:timers/promises');
  for (const checkpoint of ['after allocation', 'before link', 'after link', 'after pending unlink']) {
    await t.test(checkpoint, async t => {
      const data = { schemaVersion: 'bubo-performance-blender-inspection/v1', rigFingerprint: 'a'.repeat(64),
        input: { path: 'assets/actor.blend', sha256: 'b'.repeat(64) } };
      const f = fixture(t, { inspectionData: data });
      const reviewer = 'reviewer-one';
      const passing = checkpoint === 'after pending unlink';
      const evidence = f.evidence(passing ? 'pass' : 'revise', reviewer);
      const recordOptions = { kind: 'rig', reviewer, evidence: evidence.path };
      const name = f.scope.host + '/decisions/rig/000001.json';
      const canonical = path.join(f.root, name), signal = path.join(f.root, 'decision-checkpoint.json');
      const options = { root: f.root, manifest: f.scope.manifest, ...recordOptions };
      const request = { options, inspection: f.native.inspect(), canonical, signal, checkpoint,
        release: require.resolve('../commands/lib/performance-release.cjs') };
      const child = spawn(process.execPath, ['-e', `
        const fs = require('node:fs');
        const path = require('node:path');
        const { options, inspection, canonical, signal, checkpoint, release } = JSON.parse(process.argv[1]);
        const { linkSync, unlinkSync, openSync, mkdirSync } = fs;
        const bindings = path.dirname(canonical) + '-bindings';
        let pending;
        function pause(from) {
          fs.writeFileSync(signal + '.tmp', from);
          fs.renameSync(signal + '.tmp', signal);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        fs.linkSync = (from, to) => {
          if (to !== canonical || checkpoint === 'after pending unlink') return linkSync(from, to);
          if (checkpoint === 'after link') linkSync(from, to);
          pause(from);
        };
        fs.unlinkSync = from => {
          unlinkSync(from);
          if (checkpoint === 'after pending unlink' && from.startsWith(canonical + '.') && from.endsWith('.pending')) pause(from);
        };
        fs.openSync = (file, ...args) => {
          const fd = openSync(file, ...args);
          if (typeof file === 'string' && file.startsWith(canonical + '.') && file.endsWith('.pending')) pending = file;
          return fd;
        };
        fs.mkdirSync = (file, ...args) => {
          const result = mkdirSync(file, ...args);
          if (checkpoint === 'after allocation' && typeof file === 'string'
              && path.dirname(path.dirname(file)) === bindings
              && /^[a-f0-9]{64}(?:[.]allocation[.][a-f0-9-]{36})?$/.test(path.basename(file))) pause(pending);
          return result;
        };
        require(release).run('record', options, { run: async () => inspection })
          .catch(error => { console.error(error); process.exitCode = 1; });
      `, JSON.stringify(request)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let diagnostic = '';
      child.stderr.on('data', chunk => { diagnostic += chunk.toString(); });
      const closed = once(child, 'close');
      let pending;
      try {
        for (let tries = 0; tries < 500 && child.exitCode === null && !fs.existsSync(signal); tries++) await sleep(10);
        assert.ok(fs.existsSync(signal), 'Node did not reach the decision write checkpoint. ' + diagnostic);
        pending = fs.readFileSync(signal, 'utf8');
        if (passing) assert.equal(fs.existsSync(pending), false);
        else assert.equal(fs.statSync(pending).nlink, checkpoint === 'after link' ? 2 : 1);
      } finally {
        child.kill('SIGKILL');
        await closed;
      }
      if (passing) {
        const original = fs.statSync(canonical, { bigint:true });
        assert.equal(original.nlink, 1n);
        const ref = identity(f.root, name);
        const marker = path.join(f.root, f.scope.host, 'decisions/rig-bindings/000001', ref.sha256, 'committed');
        assert.equal(fs.existsSync(marker), false);
        assert.throws(() => latest(f.root, f.scope, 'rig'), /Retry the exact interrupted performance decision/);
        const different = f.evidence('pass', 'different-reviewer');
        await assert.rejects(f.call('record', { kind:'rig', reviewer:'different-reviewer', evidence:different.path }),
          /Retry the exact interrupted performance decision/);
        assert.equal(fs.existsSync(marker), false);
        assert.deepEqual((await f.call('record', recordOptions)).decision, ref);
        assert.deepEqual(latest(f.root, f.scope, 'rig').ref, ref);
        assert.equal(fs.statSync(canonical, { bigint:true }).ino, original.ino);
        assert.equal(fs.statSync(canonical).nlink, 1);
        assert.ok(fs.statSync(marker).isDirectory());
        return;
      }
      const unlinked = checkpoint === 'before link' || checkpoint === 'after allocation';
      if (checkpoint === 'after allocation') {
        const slot = path.join(f.root, f.scope.host, 'decisions/rig-bindings/000001');
        const names = fs.readdirSync(slot);
        assert.equal(names.length, 1);
        assert.match(names[0], /^[a-f0-9]{64}\.allocation\.[a-f0-9-]{36}$/);
        assert.deepEqual(fs.readdirSync(path.join(slot, names[0])), []);
        assert.equal(fs.existsSync(canonical), false);
      }
      const unrelated = canonical + '.' + randomUUID() + '.pending';
      fs.writeFileSync(unrelated, 'unrelated decision data', { flag: 'wx' });
      monitorPathReads(t, file => {
        assert.ok(file !== unrelated && file !== pending, 'the decision reader opens only the verified canonical record');
      });
      const existing = latest(f.root, f.scope, 'rig');
      assert.equal(existing?.value.verdict, checkpoint === 'after link' ? 'revise' : undefined);
      assert.equal(fs.statSync(pending).nlink, unlinked ? 1 : 2);
      if (unlinked) assert.equal((await f.call('record', recordOptions)).verdict, 'revise');

      const branch = { sharedRoot: f.root, parentManifest: f.manifest };
      const fixed = fixture(t, { ...branch, version: 'line-v2', inspectionData: { ...data, rigFingerprint: 'c'.repeat(64) } });
      const pass = fixed.evidence('pass', 'corrected-reviewer');
      assert.equal((await fixed.call('record', {kind:'rig', reviewer:'corrected-reviewer', evidence:pass.path})).verdict, 'pass');
      const retried = await f.call('record', recordOptions);
      assert.equal(retried.verdict, 'revise');
      assert.equal(retried.decision.path, name);
      if (existing) assert.deepEqual(retried.decision, existing.ref);
      assert.equal(await fs.promises.readFile(unrelated, 'utf8'), 'unrelated decision data');
      assert.equal(fs.existsSync(pending), unlinked);
      assert.equal(fs.statSync(canonical).nlink, 1);
      assert.equal(fs.existsSync(path.join(path.dirname(canonical), '000002.json')), false);

      const copied = fixture(t, { ...branch, version: 'line-v3', inspectionData: data });
      const copiedPass = copied.evidence('pass', 'copied-reviewer');
      await assert.rejects(copied.call('record', {kind:'rig', reviewer:'copied-reviewer', evidence:copiedPass.path}), /changed exact subject/);
    });
  }
});

test('a passing decision retry revalidates the original review and rig after retiring its pending link', async t => {
  for (const changed of ['review evidence', 'rig receipt']) await t.test(changed, async sub => {
    const f = fixture(sub), reviewer = 'decision-owner';
    const evidence = f.evidence('pass', reviewer), options = { kind:'rig', reviewer, evidence:evidence.path };
    const { decision } = await f.call('record', options);
    const { canonical, pending, entry, witness } = witnessedDecisionPair(f, decision);
    const marker = path.join(path.dirname(witness), 'committed');
    const input = path.join(f.root, changed === 'review evidence' ? evidence.path : f.native.inspect().rigReceipt.path);
    const bytes = fs.readFileSync(input), { unlinkSync } = fs;
    let invalidated = false;
    const receipt = sub.mock.method(fs, 'unlinkSync', file => {
      unlinkSync(file);
      if (file === pending) {
        fs.appendFileSync(input, '\n');
        invalidated = true;
      }
    });
    assert.throws(() => latest(f.root, f.scope, 'rig'), /Retry the exact interrupted performance decision/);
    await assert.rejects(f.call('record', options), /input changed|evidence changed|history changed/i);
    assert.equal(invalidated, true);
    assert.equal(fs.statSync(canonical, { bigint:true }).ino, entry.ino);
    assert.equal(fs.statSync(canonical).nlink, 1);
    assert.equal(fs.existsSync(pending), false);
    assert.equal(fs.existsSync(marker), false);
    receipt.mock.restore();
    fs.writeFileSync(input, bytes);
    assert.throws(() => latest(f.root, f.scope, 'rig'), /Retry the exact interrupted performance decision/);
    assert.deepEqual((await f.call('record', options)).decision, decision);
    assert.deepEqual(latest(f.root, f.scope, 'rig').ref, decision);
    assert.ok(fs.statSync(marker).isDirectory());
    assert.equal(fs.statSync(canonical, { bigint:true }).ino, entry.ino);
  });
});

test('a final model decision retry rechecks the exact baked output after retiring its pending link', async t => {
  const f = releaseFixture(t);
  const review = await f.review('final-reviewer');
  const { decision } = await review.record();
  const { canonical, pending, entry, witness } = witnessedDecisionPair(f, decision);
  const marker = path.join(path.dirname(witness), 'committed');
  const output = path.join(f.root, f.scope.staging, 'portable/performance.glb');
  const bytes = fs.readFileSync(output), { unlinkSync } = fs;
  let invalidated = false;
  const retirement = t.mock.method(fs, 'unlinkSync', file => {
    unlinkSync(file);
    if (file === pending) {
      fs.appendFileSync(output, '\n');
      invalidated = true;
    }
  });
  assert.throws(() => latest(f.root, f.scope, 'final-model'), /Retry the exact interrupted performance decision/);
  await assert.rejects(review.record(), /candidate changed|evidence changed|input changed/i);
  assert.equal(invalidated, true);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.statSync(canonical, { bigint:true }).ino, entry.ino);
  retirement.mock.restore();
  fs.writeFileSync(output, bytes);
  assert.throws(() => latest(f.root, f.scope, 'final-model'), /Retry the exact interrupted performance decision/);
  assert.deepEqual((await review.record()).decision, decision);
  assert.deepEqual(latest(f.root, f.scope, 'final-model').ref, decision);
  assert.ok(fs.statSync(marker).isDirectory());
});

test('a historical digest-only pass needs current review evidence before it becomes usable', async t => {
  const f = fixture(t), reviewer = 'historical-reviewer';
  const evidence = f.evidence('pass', reviewer), options = { kind:'rig', reviewer, evidence:evidence.path };
  const { decision } = await f.call('record', options);
  const canonical = path.join(f.root, decision.path);
  const owner = fs.statSync(canonical, { bigint:true });
  const binding = path.join(f.root, f.scope.host, 'decisions/rig-bindings/000001', decision.sha256);
  for (const marker of fs.readdirSync(binding)) fs.rmdirSync(path.join(binding, marker));
  assert.throws(() => latest(f.root, f.scope, 'rig'), /Retry the exact interrupted performance decision/);
  assert.deepEqual((await f.call('record', options)).decision, decision);
  assert.deepEqual(latest(f.root, f.scope, 'rig').ref, decision);
  assert.deepEqual(fs.readdirSync(binding), ['committed']);
  assert.equal(fs.statSync(canonical, { bigint:true }).ino, owner.ino);
});

test('a linked legacy decision with no pre-link content binding remains unopened', async t => {
  const f = fixture(t);
  const reviewer = 'reviewer-one';
  const evidence = f.evidence('revise', reviewer);
  const name = f.scope.host + '/decisions/rig/000001.json';
  const ref = f.save(name, { previous: null, evidence, subject: f.revision, reviewer, verdict: 'pass' });
  const canonical = path.join(f.root, ref.path), pending = canonical + '.' + randomUUID() + '.pending';
  fs.linkSync(canonical, pending);
  monitorPathReads(t, file => {
    assert.ok(file !== canonical && file !== pending, 'legacy recovery cannot read an unbound decision pair');
  });
  await assert.rejects(f.call('record', { kind: 'rig', reviewer, evidence: evidence.path }), /original expected content binding/);
  assert.equal(fs.statSync(canonical).nlink, 2);
  assert.equal(fs.statSync(pending).nlink, 2);
});

function witnessedDecisionPair(f, decision, { committed = false } = {}) {
  const canonical = path.join(f.root, decision.path);
  const folder = path.dirname(canonical), name = path.basename(canonical, '.json');
  const binding = path.join(folder + '-bindings', name, decision.sha256);
  const [witness] = fs.readdirSync(binding).filter(entry => entry.startsWith('pending.'));
  const [, id, device, inode, birth] = witness.split('.');
  const entry = fs.statSync(canonical, { bigint: true });
  assert.deepEqual([device, inode, birth], [entry.dev, entry.ino, entry.birthtimeNs].map(String));
  const pending = canonical + '.' + id + '.pending';
  if (!committed) fs.rmdirSync(path.join(binding, 'committed'));
  fs.linkSync(canonical, pending);
  return { canonical, pending, entry, witness: path.join(binding, witness) };
}

test('decision recovery reads and removes only an original uncommitted pending pair', async t => {
  for (const variant of ['committed witness', 'digest-only binding', 'unwitnessed name', 'same-byte replacement']) await t.test(variant, async sub => {
    const f = fixture(sub);
    const reviewer = 'decision-owner';
    const options = { kind: 'rig', reviewer, evidence: f.evidence('revise', reviewer).path };
    const { decision } = await f.call('record', options);
    const committed = variant === 'committed witness';
    const { canonical, pending, entry, witness } = witnessedDecisionPair(f, decision, { committed });
    const heldWitness = path.join(f.root, 'held-decision-witness');
    let alias = pending, original = [];
    if (variant === 'digest-only binding') fs.renameSync(witness, heldWitness);
    if (variant === 'unwitnessed name') {
      alias = canonical + '.' + randomUUID() + '.pending';
      fs.renameSync(pending, alias);
    }
    if (variant === 'same-byte replacement') {
      original = [path.join(f.root, 'original-decision.json'), path.join(f.root, 'original-decision.pending')];
      fs.renameSync(canonical, original[0]);
      fs.renameSync(pending, original[1]);
      fs.copyFileSync(original[0], canonical, fs.constants.COPYFILE_EXCL);
      fs.linkSync(canonical, alias);
      assert.notEqual(fs.statSync(canonical, { bigint: true }).ino, entry.ino);
      assert.deepEqual(fs.readFileSync(canonical), fs.readFileSync(original[0]));
    }
    const untouched = [...new Set([canonical, pending, alias, ...original])].filter(file => fs.existsSync(file));
    const protectedNames = new Set([canonical, pending, alias, ...original]);
    const before = untouched.map(file => fs.statSync(file, { bigint: true }));
    const opened = [], descriptorReads = [], directReads = [], removed = [], descriptors = new Map();
    let monitoring = true;
    const { openSync, closeSync, unlinkSync } = fs;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const tracked = monitoring && protectedNames.has(file);
      if (tracked) opened.push(file);
      const fd = openSync(file, ...args);
      if (tracked) descriptors.set(fd, file);
      return fd;
    });
    sub.mock.method(fs, 'closeSync', fd => {
      descriptors.delete(fd);
      return closeSync(fd);
    });
    monitorDescriptorReads(sub, fd => {
      if (monitoring && descriptors.has(fd)) descriptorReads.push(descriptors.get(fd));
    }, file => { if (monitoring && protectedNames.has(file)) directReads.push(file); });
    sub.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (monitoring && protectedNames.has(file)) removed.push(file);
      return unlinkSync(file, ...args);
    });
    try {
      const reason = variant === 'unwitnessed name' ? /Performance review record changed: 000001.json/
        : /original uncommitted pending witness: 000001.json/;
      assert.throws(() => latest(f.root, f.scope, 'rig'), reason);
      await assert.rejects(f.call('record', options), reason);
      assert.deepEqual(opened, [], 'neither wrong owner name is opened');
      assert.deepEqual(descriptorReads, [], 'neither wrong owner descriptor is read');
      assert.deepEqual(directReads, [], 'neither wrong owner path is read directly');
      assert.deepEqual(removed, [], 'neither wrong owner name is removed');
      for (const [index, file] of untouched.entries()) {
        const current = fs.statSync(file, { bigint: true });
        for (const field of ['dev', 'ino', 'birthtimeNs', 'nlink', 'size', 'mtimeNs'])
          assert.equal(current[field], before[index][field], file);
      }
    } finally {
      monitoring = false;
    }
    if (committed) fs.unlinkSync(pending);
    if (variant === 'digest-only binding') fs.renameSync(heldWitness, witness);
    if (variant === 'unwitnessed name') fs.renameSync(alias, pending);
    if (variant === 'same-byte replacement') {
      fs.unlinkSync(alias);
      fs.unlinkSync(canonical);
      fs.renameSync(original[0], canonical);
      fs.renameSync(original[1], pending);
    }
    monitoring = true;
    assert.deepEqual(latest(f.root, f.scope, 'rig').ref, decision);
    assert.deepEqual((await f.call('record', options)).decision, decision);
    assert.ok(opened.includes(canonical) && descriptorReads.includes(canonical), 'the real recovery opens and reads the witnessed record');
    assert.ok(!opened.includes(pending), 'recovery never reads the original pending path');
    assert.ok(fs.readFileSync(canonical).length > 0);
    assert.ok(directReads.includes(canonical), 'the direct read monitor sees a positive control');
    assert.deepEqual(removed, committed ? [] : [pending], 'recovery removes just its own pending link');
    assert.equal(fs.statSync(canonical, { bigint: true }).ino, entry.ino);
    assert.equal(fs.statSync(canonical).nlink, 1);
    assert.equal(fs.existsSync(pending), false);
    assert.equal(createHash('sha256').update(fs.readFileSync(canonical)).digest('hex'), decision.sha256);
  });
});

test('decision recovery stops reading when its witnessed alias or marker changes', async t => {
  const boundaries = ['alias at open', 'alias after first byte', 'marker after first byte', 'marker before retirement'];
  for (const boundary of boundaries) await t.test(boundary, async sub => {
    const f = fixture(sub);
    const reviewer = 'decision-owner';
    const options = { kind: 'rig', reviewer, evidence: f.evidence('revise', reviewer).path };
    const { decision } = await f.call('record', options);
    const { canonical, pending, entry, witness } = witnessedDecisionPair(f, decision);
    const bytes = fs.readFileSync(canonical);
    const held = path.join(f.root, 'original-pending-decision');
    const heldMarker = path.join(f.root, 'original-pending-witness');
    const committed = path.join(path.dirname(witness), 'committed');
    const changeMarker = boundary.startsWith('marker'), readFirstByte = boundary.endsWith('first byte');
    const monitored = new Set([canonical, pending, held]), descriptors = new Map();
    const laterOpens = [], laterDescriptorReads = [], laterDirectReads = [], removed = [];
    let replaced = false, previousBytes = 0;
    function replaceWitness() {
      replaced = true;
      if (changeMarker) {
        fs.renameSync(witness, heldMarker);
        fs.mkdirSync(committed);
      } else {
        fs.renameSync(pending, held);
        fs.writeFileSync(pending, bytes, { flag: 'wx' });
      }
    }
    const { openSync, closeSync, unlinkSync } = fs;
    sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const writeOnly = typeof flags === 'number' ? flags & fs.constants.O_WRONLY
        : typeof flags === 'string' && /^[aw]/.test(flags) && !flags.includes('+');
      const tracked = monitored.has(file) && !writeOnly;
      if (tracked && replaced) laterOpens.push(file);
      const fd = openSync(file, flags, ...args);
      if (tracked) {
        descriptors.set(fd, file);
        if (!replaced && file === canonical && boundary === 'alias at open') replaceWitness();
      }
      return fd;
    });
    sub.mock.method(fs, 'closeSync', fd => {
      descriptors.delete(fd);
      return closeSync(fd);
    });
    monitorDescriptorReads(sub, fd => {
      if (replaced && descriptors.has(fd)) laterDescriptorReads.push(descriptors.get(fd));
    }, file => { if (replaced && monitored.has(file)) laterDirectReads.push(file); });
    const readSync = fs.readSync;
    sub.mock.method(fs, 'readSync', (fd, ...args) => {
      const currentCanonical = !replaced && descriptors.get(fd) === canonical;
      if (currentCanonical && readFirstByte) args[2] = 1;
      const count = readSync(fd, ...args);
      if (currentCanonical) {
        previousBytes += count;
        if (readFirstByte && count > 0) replaceWitness();
      }
      return count;
    });
    sub.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (monitored.has(file)) removed.push(file);
      return unlinkSync(file, ...args);
    });
    let retirementCheck;
    if (boundary === 'marker before retirement') {
      const verifyVoice = voiceHandoff.assertNoProtectedVoiceIdentity;
      const pendingRelative = path.relative(f.root, pending).split(path.sep).join('/');
      const checks = ['before reading', 'after reading', 'validated decision', 'checked recovery batch', 'before retirement'];
      sub.mock.method(voiceHandoff, 'assertNoProtectedVoiceIdentity', (root, reference) => {
        const result = verifyVoice(root, reference);
        if (!replaced && root === f.root && reference?.path === pendingRelative && reference.sha256 === decision.sha256) {
          retirementCheck = checks.shift();
          if (retirementCheck === 'before retirement') replaceWitness();
        }
        return result;
      });
    }
    const changed = changeMarker ? /Retained performance decision bindings changed/
      : boundary === 'alias at open' ? /File changed before it could be read|Performance review record changed: 000001.json/
      : /Performance review record changed: 000001.json/;
    await assert.rejects(f.call('record', options), changed);
    assert.ok(replaced);
    assert.equal(previousBytes, boundary === 'alias at open' ? 0 : readFirstByte ? 1 : bytes.length);
    if (boundary === 'marker before retirement') assert.equal(retirementCheck, 'before retirement');
    assert.deepEqual(laterOpens, []);
    assert.deepEqual(laterDescriptorReads, []);
    assert.deepEqual(laterDirectReads, []);
    assert.deepEqual(removed, []);
    const retained = fs.statSync(canonical, { bigint: true });
    assert.equal(retained.nlink, 2n);
    for (const field of ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs']) assert.equal(retained[field], entry[field]);
    assert.equal(fs.statSync(pending).nlink, changeMarker ? 2 : 1);
    if (changeMarker) {
      const physical = fs.statSync(pending, { bigint: true });
      for (const field of ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs']) assert.equal(physical[field], entry[field]);
    } else {
      assert.notEqual(fs.statSync(pending, { bigint: true }).ino, entry.ino);
      assert.equal(fs.statSync(held, { bigint: true }).ino, entry.ino);
    }
    sub.mock.restoreAll();
    if (changeMarker) {
      fs.rmdirSync(committed);
      fs.renameSync(heldMarker, witness);
    } else {
      fs.unlinkSync(pending);
      fs.renameSync(held, pending);
    }
    sub.mock.method(fs, 'unlinkSync', (file, ...args) => {
      if (monitored.has(file)) {
        removed.push(file);
        const owned = fs.statSync(file, { bigint: true });
        for (const field of ['dev', 'ino', 'birthtimeNs']) assert.equal(owned[field], entry[field]);
        assert.equal(owned.nlink, 2n);
      }
      return unlinkSync(file, ...args);
    });
    assert.deepEqual((await f.call('record', options)).decision, decision);
    assert.deepEqual(removed, [pending], 'recovery removes only the exact original pending link');
    const recovered = fs.statSync(canonical, { bigint: true });
    assert.equal(recovered.nlink, 1n);
    for (const field of ['dev', 'ino', 'birthtimeNs']) assert.equal(recovered[field], entry[field]);
    assert.equal(fs.existsSync(pending), false);
    assert.equal(createHash('sha256').update(fs.readFileSync(canonical)).digest('hex'), decision.sha256);
  });
});

test('an interrupted passing decision with stale ancestry retains both links during its own retry and a sibling review', async t => {
  const parent = fixture(t);
  const child = fixture(t, {sharedRoot:parent.root, parentManifest:parent.manifest, version:'line-v2'});
  const reviewer = 'line-v2-reviewer';
  const evidence = child.evidence('pass', reviewer);
  const options = {kind:'rig', reviewer, evidence:evidence.path};
  const {decision} = await child.call('record', options);
  const {canonical, pending} = witnessedDecisionPair(child, decision);
  fs.appendFileSync(path.join(parent.root, parent.manifest.path), '\n');
  await assert.rejects(child.call('record', options), /Performance input changed/);
  assert.equal(fs.statSync(canonical).nlink, 2);
  assert.equal(fs.statSync(pending).nlink, 2);

  const sibling = fixture(t, {sharedRoot:parent.root, version:'line-v3', inspectionData:{rig:'unrelated rig'}});
  const siblingReviewer = 'line-v3-reviewer';
  const siblingEvidence = sibling.evidence('pass', siblingReviewer);
  const independent = await sibling.call('record', {kind:'rig', reviewer:siblingReviewer, evidence:siblingEvidence.path});
  assert.equal(independent.verdict, 'pass');
  assert.equal(fs.statSync(canonical).nlink, 2);
  assert.equal(fs.statSync(pending).nlink, 2);
});

test('an interrupted decision cannot read a protected VOICE transcript under a different path and inode', async t => {
  const f = fixture(t);
  const reviewer = 'reviewer-one';
  const evidence = f.evidence('revise', reviewer);
  const options = {kind:'rig', reviewer, evidence:evidence.path};
  const {decision} = await f.call('record', options);
  const {canonical, pending} = witnessedDecisionPair(f, decision);
  const copied = 'private/decision-shaped-transcript.json';
  const transcript = path.join(f.root, copied);
  fs.mkdirSync(path.dirname(transcript), {recursive:true});
  fs.copyFileSync(canonical, transcript, fs.constants.COPYFILE_EXCL);
  assert.notEqual(fs.statSync(canonical, {bigint:true}).ino, fs.statSync(transcript, {bigint:true}).ino);
  assert.equal(identity(f.root, copied).sha256, decision.sha256);
  assert.equal(declareReleaseTranscript(f, copied), transcript);
  let opens = 0;
  monitorPathReads(t, file => {
    if (file === canonical || file === pending || file === transcript) opens++;
  });
  await assert.rejects(f.call('record', options), /protected VOICE cloning reference/);
  assert.equal(opens, 0);
  assert.equal(fs.statSync(canonical).nlink, 2);
  assert.equal(fs.statSync(pending).nlink, 2);
});

test('a different decision can follow an interruption before any canonical decision was linked', async t => {
  const f = fixture(t);
  const abandoned = f.evidence('revise', 'interrupted-reviewer');
  const accepted = f.evidence('pass', 'current-reviewer');
  const canonical = path.join(f.root, f.scope.host, 'decisions/rig/000001.json');
  const bindings = path.join(f.root, f.scope.host, 'decisions/rig-bindings/000001');
  const link = fs.linkSync;
  let interrupt = true;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === canonical && interrupt) {
      interrupt = false;
      throw new Error('Synthetic interruption before the decision link.');
    }
    return link(from, to);
  });
  await assert.rejects(f.call('record', { kind: 'rig', reviewer: 'interrupted-reviewer', evidence: abandoned.path }),
    /interruption before the decision link/);
  assert.equal(fs.existsSync(canonical), false);
  const [original] = fs.readdirSync(bindings);
  assert.match(original, /^[a-f0-9]{64}$/);
  const result = await f.call('record', { kind: 'rig', reviewer: 'current-reviewer', evidence: accepted.path });
  assert.equal(result.verdict, 'pass');
  const names = fs.readdirSync(bindings);
  assert.ok(names.includes(result.decision.sha256));
  assert.ok(names.some(name => name.startsWith(original + '.abandoned.')));
  assert.equal(names.length, 2);
});

test('erasing the latest rejection cannot revive an older approval or permit a replacement', async t => {
  for (const history of ['current witnessed writer', 'historical digest-only writer']) {
    await t.test(history, async t => {
      const f = releaseFixture(t);
      const accepted = await f.review('accepted-reviewer');
      const { decision: oldApproval } = await accepted.record();
      const destination = 'assets/models/smith', grant = f.grantFor(destination, oldApproval);
      const rejected = await f.review('rejecting-reviewer', 'revise');
      const { decision: rejection } = await rejected.record();
      assert.equal(latest(f.root, f.scope, 'final-model').value.verdict, 'revise');
      const binding = path.join(f.root, f.scope.host, 'decisions/final-model-bindings/000002', rejection.sha256);
      const file = path.join(f.root, rejection.path);
      if (history === 'historical digest-only writer') {
        for (const marker of fs.readdirSync(binding)) fs.rmdirSync(path.join(binding, marker));
        assert.equal(latest(f.root, f.scope, 'final-model').value.verdict, 'revise');
        fs.unlinkSync(file);
      } else {
        const witness = fs.readdirSync(binding).find(name => name.startsWith('pending.'));
        const pending = file + '.' + witness.split('.')[1] + '.pending';
        fs.renameSync(file, pending);
      }
      const missing = /missing a committed or unwitnessed decision: 000002\.json/;
      assert.throws(() => latest(f.root, f.scope, 'final-model'), missing);
      await assert.rejects(f.promote(destination, grant), missing);
      const replacement = await f.review('replacement-reviewer');
      await assert.rejects(replacement.record(), missing);
      assert.equal(fs.existsSync(path.join(f.root, destination)), false);
      assert.deepEqual(fs.readdirSync(path.dirname(binding)), [rejection.sha256]);
    });
  }
});
