'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const runtimeFiles = require('../commands/lib/bubo-runtime.cjs');
const voiceHandoff = require('../commands/lib/performance-voice-handoff.cjs');
const { identity, locationFromManifest, locations, write } = require('../commands/lib/performance-pipeline.cjs');
const { assertRigRevision, latest, run } = require('../commands/lib/performance-release.cjs');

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
  const folder = f.scope.staging + '/portable';
  const clock = {rate:24000, length:'48000'};
  const engine = {definitionSha256:'a'.repeat(64), registrySha256:'b'.repeat(64)};
  const library = path.join(f.root, 'assets/models/private-library');
  const ref = name => {
    const file = f.save(folder + '/' + name, {fixture:name});
    return {path:name, sha256:file.sha256, bytes:fs.statSync(path.join(f.root, file.path)).size};
  };
  const audio = options.voiced ? {assetId:'forge-line', playableStart:'0', playableEnd:'48000'} : undefined;
  const audioFile = audio ? f.save(f.scope.host + '/authorized.wav', {fixture:'authorized audio'}) : undefined;
  const packageRef = f.save(folder + '/package.json', {
    schemaVersion:'hephaera-performance-package/v1', clip:'PerformanceFace', rigFingerprint:'f'.repeat(64),
    clock, channels:[], glb:ref('performance.glb'), bindings:ref('bindings.json'), audio
  });
  const brief = f.save(f.scope.host + '/brief.json', audio ? {audio:{output:audioFile}, authoring:{audio}} : {});
  f.save(f.scope.host + '/state.json', {brief,
    policy:{engine:{...engine, effectiveEngine:'THREEJS'}, libraries:[{id:'private', root:library}]}});
  const verified = f.save(f.scope.staging + '/verification.json', {fixtureOnly:true});
  const adapter = {async run(operation) {
    assert.equal(operation, 'verify-package');
    return {valid:true, manifest:f.manifest, package:packageRef, verification:verified};
  }};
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
  const grantFor = (destination, decision) => f.save(f.scope.host + '/publish-' + path.basename(destination) + '.json', {
    schemaVersion:'hephaera-performance-promotion-authorization/v1', task:'test-run', manifest:f.manifest,
    package:packageRef, decision, destination, authorized:true, expiresAt:'2099-01-01T00:00:00Z',
    evidence:f.save(f.scope.host + '/authorization-' + path.basename(destination) + '.json', {fixtureOnly:true})
  });
  function promote(destination, grant, native = adapter) {
    return f.call('promote', {destination, authorization:grant.path}, native);
  }
  return {...f, adapter, library, observations, review, grantFor, promote};
}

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
  assert.deepEqual(await f.promote(destination, grant), promoted);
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

test('runtime audio checks approved bytes and protected VOICE ownership before opening the reference', async t => {
  const f = releaseFixture(t, {voiced:true});
  const protectedPath = f.scope.host + '/protected-clone.wav';
  const protectedFile = path.join(f.root, protectedPath);
  const hash = runtimeFiles.hash;
  t.mock.method(runtimeFiles, 'hash', file => {
    assert.notEqual(file, protectedFile, 'private runtime candidate must not be opened for hashing');
    return hash(file);
  });
  let protectedCalls = 0;
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    assert.equal(root, f.root);
    if (ref?.path === protectedPath) {
      protectedCalls++;
      throw new Error('Protected VOICE cloning reference');
    }
    guard(root, ref);
  });
  const evidence = (name, sha256) => f.save(f.scope.host + '/' + name + '.json', {
    ...f.observations, audioFile:{path:protectedPath, sha256}
  });
  const changed = evidence('wrong-digest', 'f'.repeat(64));
  await assert.rejects(f.call('review', {'runtime-evidence':changed.path}, f.adapter), /different audio bytes/);
  assert.equal(protectedCalls, 0);
  const same = evidence('matching-digest', f.observations.audioFile.sha256);
  await assert.rejects(f.call('review', {'runtime-evidence':same.path}, f.adapter), /Protected VOICE cloning reference/);
  assert.equal(protectedCalls, 1);
});

test('every supplied runtime observation is checked for clone protection before hashing', async t => {
  const f = releaseFixture(t);
  const privateFile = f.save(f.scope.host + '/protected-clone.txt', 'Synthetic private source');
  const absolute = path.join(f.root, privateFile.path);
  const hash = runtimeFiles.hash;
  const guard = voiceHandoff.assertNoProtectedVoiceReference;
  t.mock.method(runtimeFiles, 'hash', file => {
    assert.notEqual(file, absolute, 'private observation must not be opened for hashing');
    return hash(file);
  });
  t.mock.method(voiceHandoff, 'assertNoProtectedVoiceReference', (root, ref) => {
    if ((typeof ref === 'string' ? ref : ref?.path) === privateFile.path)
      throw new Error('Protected VOICE observation fixture');
    guard(root, ref);
  });
  await assert.rejects(f.call('review', {'runtime-evidence':privateFile.path}, f.adapter), /Protected VOICE observation/);
  const cases = [{...f.observations, build:privateFile},
    ...Object.keys(f.observations.artifacts).map(name => ({
      ...f.observations, artifacts:{...f.observations.artifacts, [name]:privateFile}
    }))];
  for (const [index, observation] of cases.entries()) {
    const ref = f.save(f.scope.host + '/private-observation-' + index + '.json', observation);
    await assert.rejects(f.call('review', {'runtime-evidence':ref.path}, f.adapter), /Protected VOICE observation/);
  }
});

test('promotion rejects a retained pass event whose real review rejected the candidate', async t => {
  const f = releaseFixture(t);
  const revise = await f.review('reviewer-one', 'revise');
  const event = (await revise.record()).decision;
  const file = path.join(f.root, event.path);
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file)), verdict:'pass'}));
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, identity(f.root, event.path));
  await assert.rejects(f.promote(destination, grant), /retained performance review disagrees/);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  await assert.rejects(revise.record(), /retained performance review disagrees/);
  const fresh = await f.review('reviewer-two', 'pass');
  await assert.rejects(fresh.record(), /retained performance review disagrees/);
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

test('post-publication failure withdraws the owned directory and preserves unexpected files', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === target) fs.writeFileSync(path.join(to, 'unapproved.txt'), 'keep the unexpected file');
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.existsSync(target), false);
  const [recovered] = fs.readdirSync(path.dirname(target));
  assert.match(recovered, /^\.performance-/);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(target), recovered)), ['unapproved.txt']);
  hook.mock.restore();
  assert.equal((await f.promote(destination, grant)).promoted, true);
});

test('post-publication verification preserves a destination directory replaced by another writer', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const displaced = path.join(path.dirname(target), 'displaced');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === target) {
      rename(to, displaced);
      fs.mkdirSync(to);
      fs.writeFileSync(path.join(to, 'other-owner.txt'), 'do not move');
    }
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
  const [recovery] = fs.readdirSync(path.dirname(target));
  assert.equal(fs.readFileSync(path.join(path.dirname(target), recovery, 'performance.glb'), 'utf8'), 'changed while receipt was committed');
  assert.ok(!fs.readdirSync(path.join(f.root, f.scope.host, 'promotion')).some(name => name.endsWith('-published.json')));
});

test('rollback restores a concurrent replacement moved by the final rename', async t => {
  const f = releaseFixture(t);
  const approved = await f.review('reviewer-one');
  const destination = 'assets/models/smith';
  const grant = f.grantFor(destination, (await approved.record()).decision);
  const target = path.join(f.root, destination);
  const original = path.join(path.dirname(target), 'displaced-owned');
  const rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!replaced && from === target) {
      replaced = true;
      rename(target, original);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'owned-by-other.txt'), 'keep at destination');
    }
    rename(from, to);
    if (!replaced && to === target) fs.writeFileSync(path.join(to, 'force-rollback.txt'), 'trigger inventory failure');
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(path.join(target, 'owned-by-other.txt'), 'utf8'), 'keep at destination');
  assert.equal(fs.existsSync(path.join(original, 'performance.glb')), true);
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
        if (!mutated && file === path.join(target, 'performance.glb')) {
          mutated = true;
          altered = change === 'extra member' ? 'extra.txt' : 'performance.glb';
          fs.writeFileSync(path.join(target, altered), 'keep foreign content');
        }
        return digest;
      });
      await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
      assert.ok(mutated);
      assert.equal(fs.existsSync(target), false);
      const [recovered] = fs.readdirSync(path.dirname(target));
      assert.equal(fs.readFileSync(path.join(path.dirname(target), recovered, altered), 'utf8'), 'keep foreign content');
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
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === target) fs.writeFileSync(path.join(to, 'foreign.txt'), 'force rollback');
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
  const rename = fs.renameSync;
  let recreated;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === target) {
      recreated = from;
      fs.mkdirSync(from);
      fs.writeFileSync(path.join(from, 'other-writer.txt'), 'foreign stage');
      fs.writeFileSync(path.join(to, 'foreign.txt'), 'kept with the withdrawn output');
    }
  });
  await assert.rejects(f.promote(destination, grant), /Published performance inventory changed/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(recreated, 'other-writer.txt'), 'utf8'), 'foreign stage');
  const recovery = fs.readdirSync(path.dirname(target)).find(name => name.startsWith('.performance-recovery-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(target), recovery, 'foreign.txt'), 'utf8'), 'kept with the withdrawn output');
});
