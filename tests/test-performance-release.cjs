'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { identity, locations, write } = require('../commands/lib/performance-pipeline.cjs');
const { latest, run } = require('../commands/lib/performance-release.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'performance-release-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const scope = locations('test-run', 'smith', 'line-v1');
  const save = (name, content) => write(root, name, content);
  const manifest = save(scope.manifest, {mode:'directed'});
  save(scope.host + '/init-result.json', {manifest});
  const inspection = save(scope.staging + '/rig.json', {rig:'test fixture'});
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
    return save(scope.taskRoot + '/' + id + '.json', {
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
  return {root, scope, save, call, evidence, revision, native, manifest};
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
    previous = f.save(f.scope.host + '/decisions/rig/' + String(i).padStart(6, '0') + '.json', {
      previous, reviewer:'fixture-' + i, subject:f.revision, verdict:'pass', evidence:f.scope.manifest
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

test('approved portable fixtures publish only the runtime inventory and preserve configured libraries', async t => {
  const f = fixture(t);
  const folder = f.scope.staging + '/portable';
  const clock = {rate:24000, length:'48000'};
  const engine = {definitionSha256:'a'.repeat(64), registrySha256:'b'.repeat(64)};
  const library = path.join(f.root, 'assets/models/private-library');
  const ref = name => {
    const file = f.save(folder + '/' + name, {fixture:name});
    return {path:name, sha256:file.sha256, bytes:fs.statSync(path.join(f.root, file.path)).size};
  };
  const packageRef = f.save(folder + '/package.json', {
    schemaVersion:'hephaera-performance-package/v1', clip:'PerformanceFace', rigFingerprint:'f'.repeat(64),
    clock, channels:[], glb:ref('performance.glb'), bindings:ref('bindings.json')
  });
  const brief = f.save(f.scope.taskRoot + '/brief.json', {});
  f.save(f.scope.host + '/state.json', {brief,
    policy:{engine:{...engine, effectiveEngine:'THREEJS'}, libraries:[{id:'private', root:library}]}});
  const verified = f.save(f.scope.staging + '/verification.json', {fixtureOnly:true});
  const adapter = {async run(operation) {
    assert.equal(operation, 'verify-package');
    return {valid:true, manifest:f.manifest, package:packageRef, verification:verified};
  }};
  const runtime = f.save(f.scope.taskRoot + '/device.json', {
    schemaVersion:'hephaera-performance-runtime/v1', qualification:'production', manifest:f.manifest, package:packageRef,
    clip:'PerformanceFace', clock, engine:{...engine, id:'THREEJS'}, device:'synthetic publication protocol fixture',
    build:f.save(f.scope.taskRoot + '/build.json', {fixtureOnly:true}),
    artifacts:Object.fromEntries(['closeUp', 'gameplay', 'playbackLog', 'profile'].map(name =>
      [name, f.save(f.scope.taskRoot + '/' + name + '.json', {fixture:name})])),
    checks:{actualEngine:true, normalSpeed:true, closeUp:true, gameplayCamera:true, bodyOwnership:true, pause:true,
      seek:true, interrupt:true, cleanup:true, twoActors:true, audioSync:false},
    timing:{maxDriftSamples:0, displayFramesPerSecond:60, observedFrames:120}
  });
  const exact = await f.call('review', {'runtime-evidence':runtime.path}, adapter);
  const reviewer = 'fixture-runtime-reviewer';
  const accepted = f.save(f.scope.taskRoot + '/final-review.json', {
    kind:'final-model', human:false, decision:'approved', reviewer, fingerprint:exact.fingerprint,
    reason:'Synthetic publication protocol fixture.', reviewedRuntimePath:exact.reviewedRuntimePath,
    modelReview:{schemaVersion:'hephaera-model-review/v1', subject:exact.subject, verdict:'pass',
      summary:'Synthetic publication protocol fixture.', findings:[],
      reviewer:{id:reviewer, model:'fixture', effort:'high', mode:'higher-effort'},
      workers:[{id:'author', model:'fixture', effort:'low'}]}
  });
  const decision = await f.call('record', {kind:'final-model', reviewer, evidence:accepted.path}, adapter);
  const grantFor = destination => f.save(f.scope.taskRoot + '/publish-' + path.basename(destination) + '.json', {
    schemaVersion:'hephaera-performance-promotion-authorization/v1', task:'test-run', manifest:f.manifest,
    package:packageRef, decision:decision.decision, destination, authorized:true, expiresAt:'2099-01-01T00:00:00Z',
    evidence:f.save(f.scope.taskRoot + '/authorization-' + path.basename(destination) + '.json', {fixtureOnly:true})
  });
  const forbidden = 'assets/models/private-library';
  const invalid = grantFor(forbidden);
  await assert.rejects(f.call('promote', {destination:forbidden, authorization:invalid.path}, adapter), /read-only asset libraries/);
  assert.equal(fs.existsSync(library), false);
  const destination = 'assets/models/smith';
  const grant = grantFor(destination);
  const promoted = await f.call('promote', {destination, authorization:grant.path}, adapter);
  assert.equal(promoted.promoted, true);
  assert.deepEqual(fs.readdirSync(path.join(f.root, destination)).sort(), ['bindings.json', 'package.json', 'performance.glb']);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'assets/models')), ['smith']);
  assert.deepEqual(await f.call('promote', {destination, authorization:grant.path}, adapter), promoted);
});
