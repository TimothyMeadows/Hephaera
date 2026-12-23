'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { monitorDescriptorReads } = require('./lib/path-read-monitor.cjs');
const { run } = require('../commands/lib/model-to-performance-command.cjs');
const { createAdapter } = require('../commands/lib/bubo-performance-adapter.cjs');
const { releaseObservations, verifyNativeResult } = require('../commands/lib/performance-contact-qa.cjs');
const contactTiming = require('../commands/lib/performance-contact-timing.cjs');
const { identity, read, settleProducerControl } = require('../commands/lib/performance-pipeline.cjs');

function rejectedPhysicalFile(name) {
  return error => /originally issued contact file physical identity changed/i.test(error.message) && error.message.includes(name);
}

function resultFile(f, receipt) {
  const { context } = read(f.root, receipt);
  return path.posix.dirname(context.path) + '/result.json';
}

async function withReplacement(f, ref, bytes, verifyReplacement) {
  // Keep the held file outside the portable inventory, even when replacing the shared GLB.
  const target = f.file(ref.path), held = f.file(path.basename(ref.path) + '.original-fixture');
  const previous = fs.lstatSync(target, { bigint: true });
  fs.renameSync(target, held);
  try {
    fs.writeFileSync(target, bytes, { flag: 'wx' });
    const replacement = fs.lstatSync(target, { bigint: true });
    assert.notEqual(replacement.ino, previous.ino, 'The replacement must be a physically separate file.');
    assert.equal(replacement.nlink, 1n, 'The replacement must be single-link.');
    await verifyReplacement(replacement);
  } finally {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.renameSync(held, target);
  }
}

async function rejectBeforeReading(t, f, ref, command, replacementBytes) {
  const size = fs.statSync(f.file(ref.path)).size;
  const privateBytes = replacementBytes ?? Buffer.alloc(size, 0x56);
  await withReplacement(f, ref, privateBytes, async replacement => {
    assert.equal(replacement.size, BigInt(size));
    const reads = [], before = f.calls.length;
    monitorDescriptorReads(t, fd => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev === replacement.dev && stat.ino === replacement.ino) reads.push('descriptor');
    }, file => {
      if (file === f.file(ref.path)) reads.push('path');
    });
    try { await assert.rejects(async () => command(), rejectedPhysicalFile(ref.path)); }
    finally { t.mock.restoreAll(); }
    assert.deepEqual(reads, [], 'The private replacement must receive zero body reads.');
    assert.equal(f.calls.length, before, 'Replacement must be rejected before native dispatch.');
  });
}

module.exports = async function contactReleaseReader(t, { f, initialized, baked, probeValue }) {
  const manifest = initialized.manifest.path;
  const cli = (operation, ...args) => run([operation, '--root', f.root, '--manifest', manifest, ...args], f.native);
  const measurement = probes => cli('contact-qa', '--probes', probes.path);
  const timing = (measured, note) => cli('contact-timing', '--measurement', measured.receipt.path, '--annotations', note.path);
  const folder = f.scope.taskRoot + '/probes/release-reader';
  const definition = { ...probeValue, windows: [...probeValue.windows,
    { id: 'rest', startTick: '0', endTick: '0', stepTicks: '150', probes: ['seal'] }] };
  const plan = f.save(folder + '/plan.json', definition);
  function annotation(name, probes) {
    return f.save(folder + '/' + name + '-events.json', {
      schemaVersion: contactTiming.ANNOTATIONS, package: baked.package, probes, clip: probeValue.clip, clock: probeValue.clock,
      events: [{ id: 'closure-mark', window: 'closure', probe: 'seal', transition: 'close', earliestTick: '24000', latestTick: '24000' }]
    });
  }
  const note = annotation('original', plan);
  const original = await measurement(plan), originalTiming = await timing(original, note);
  const repeat = await measurement(plan), another = await measurement(plan), repeatTiming = await timing(original, note);
  const prepared = await f.native.run('verify-package', { root: f.root, manifest, forPublication: true });
  const verify = prepared.verifyReleaseContact;
  const baseline = { measurement: original.receipt, timing: originalTiming.receipt };
  const observations = verify(baseline).evidence;
  assert.deepEqual(observations.measurementReport, original.evidence);
  assert.deepEqual(observations.timingReport, originalTiming.evidence);
  assert.deepEqual(verify({ measurement: repeat.receipt, timing: repeatTiming.receipt }).evidence.timingReport, repeatTiming.evidence);

  await t.test('equivalent declared steps preserve the production revision fingerprint', async () => {
    const equivalent = f.save(folder + '/equivalent.json', { ...definition, windows: definition.windows.map(window => ({ ...window,
      stepTicks: window.id === 'rest' ? '151' : '101' })) });
    const extraTick = f.save(folder + '/extra-tick.json', { ...definition, windows: definition.windows.map(window => ({ ...window,
      stepTicks: window.id === 'rest' ? window.stepTicks : '50' })) });
    const equivalentMeasured = await measurement(equivalent);
    const equivalentTiming = await timing(equivalentMeasured, annotation('equivalent', equivalent));
    const changedMeasured = await measurement(extraTick);
    const changedTiming = await timing(changedMeasured, annotation('extra-tick', extraTick));
    const equalResult = verify({ measurement: equivalentMeasured.receipt, timing: equivalentTiming.receipt }).evidence;
    const changedResult = verify({ measurement: changedMeasured.receipt, timing: changedTiming.receipt }).evidence;
    const samples = report => read(f.root, report.evidence).metrics.observations;
    assert.deepEqual(samples(original).map(sample => [sample.window, sample.tick]),
      [['closure', '23900'], ['closure', '24000'], ['rest', '0']]);
    assert.deepEqual(samples(original), samples(equivalentMeasured));
    assert.equal(samples(changedMeasured).length, samples(original).length + 1);
    assert.notDeepEqual(equalResult.measurementReport, observations.measurementReport);
    assert.notDeepEqual(equalResult.timingReport, observations.timingReport);
    assert.equal(equalResult.observationsFingerprint, observations.observationsFingerprint);
    assert.deepEqual(equalResult.measurementCoverage, observations.measurementCoverage);
    assert.deepEqual(equalResult.timingCoverage, observations.timingCoverage);
    assert.ok(observations.measurementCoverage.every(sample => changedResult.measurementCoverage.includes(sample)));
    assert.ok(observations.timingCoverage.every(sample => changedResult.timingCoverage.includes(sample)));
    assert.notDeepEqual(changedResult.timingCoverage, observations.timingCoverage);
    assert.notEqual(changedResult.observationsFingerprint, observations.observationsFingerprint);
    const loosened = f.save(folder + '/looser.json', { ...definition,
      probes: definition.probes.map(probe => ({ ...probe, maximumGap: probe.maximumGap * 2 })) });
    const loosenedMeasurement = await measurement(loosened);
    const looseResult = verify({ measurement: loosenedMeasurement.receipt }).evidence;
    assert.deepEqual(samples(loosenedMeasurement).map(sample => [sample.window, sample.tick]),
      samples(original).map(sample => [sample.window, sample.tick]));
    assert.notDeepEqual(looseResult.measurementCoverage, observations.measurementCoverage);
  });

  await t.test('timing coverage retains each event boundary and unannotated search samples', async () => {
    const window = (id, startTick, endTick, stepTicks) => ({ id, startTick, endTick, stepTicks, probes: ['seal'] });
    const adjacent = f.save(folder + '/adjacent.json', { ...definition, windows: [
      window('first', '23800', '23900', '100'), window('second', '23900', '24000', '100'), definition.windows[1]
    ] });
    const merged = f.save(folder + '/merged.json', { ...definition, windows: [
      window('combined', '23800', '24000', '100'), definition.windows[1]
    ] });
    const subset = f.save(folder + '/without-rest.json', { ...definition, windows: definition.windows.slice(0, 1) });
    const score = async (probes, labels, mark) => {
      const notes = f.save(folder + '/' + labels.join('-') + '.json', {
        schemaVersion: contactTiming.ANNOTATIONS, package: baked.package, probes, clip: definition.clip, clock: definition.clock,
        events: labels.map(window => ({ id: 'close-' + window, window, probe: 'seal', transition: 'close', earliestTick: mark, latestTick: mark }))
      });
      return timing(await measurement(probes), notes);
    };
    const separateEvents = await score(adjacent, ['first', 'second'], '23900');
    const mergedEvent = await score(merged, ['combined'], '23900');
    const trimmed = await score(subset, ['closure'], '24000');
    const coverage = scored => verify({ measurement: original.receipt, timing: scored.receipt }).evidence.timingCoverage;
    const mergedCoverage = new Set(coverage(mergedEvent));
    assert.ok(coverage(separateEvents).some(sample => !mergedCoverage.has(sample)));
    assert.equal(coverage(trimmed).length, observations.timingCoverage.length - 1);
    assert.ok(coverage(trimmed).every(sample => observations.timingCoverage.includes(sample)));
  });

  await t.test('release coverage distinguishes evaluated barycentric weights and rejects coincident lip points', async () => {
    const base = { ...definition.probes[0].first, weights: [.5 + 2 ** -25, .5 - 2 ** -25, 0] };
    const scaled = { ...base, weights: base.weights.map(weight => weight * (1 + 2 ** -27)) };
    const samples = read(f.root, original.evidence).metrics.observations;
    const replay = (first, second = definition.probes[0].second) => releaseObservations({ ...definition,
      probes: [{ ...definition.probes[0], first, second }] }, samples);
    assert.notDeepEqual(replay(base).coverage, replay(scaled).coverage);
    assert.throws(() => replay(base, scaled), /requires two distinct calibrated lip points/);
    const half = { ...base, weights: [.5, .5, 0] };
    const sameInBlender = { ...half, weights: [.5 + 2 ** -30, .5 - 2 ** -30, 0] };
    assert.throws(() => replay(half, sameInBlender), /requires two distinct calibrated lip points/);
  });

  await t.test('same-size private replacement has no report-body reads before rejection', async sub => {
    const victim = await measurement(plan);
    const ref = victim.evidence;
    assert.deepEqual(verify({ measurement: victim.receipt }).evidence.measurementReport, ref);
    await rejectBeforeReading(sub, f, ref, () => verify({ measurement: victim.receipt }));
  });

  await t.test('public contact-timing refuses a replaced issued report before reading its body', async sub => {
    const victim = await measurement(plan);
    assert.match(read(f.root, victim.receipt).issuanceDigest, /^[a-f0-9]{64}$/);
    await rejectBeforeReading(sub, f, victim.evidence, () => timing(victim, note));
  });

  await t.test('ordinary timing rejects incomplete issuance while legacy measurements remain usable', async sub => {
    const issued = await measurement(plan);
    const { issuanceDigest, ...legacy } = read(f.root, issued.receipt);
    assert.match(issuanceDigest, /^[a-f0-9]{64}$/);
    const sidecar = f.file(issued.receipt.path + '.issuance.json'), held = f.file('held-issuance.json');
    fs.renameSync(sidecar, held);
    try {
      const before = f.calls.length;
      const watched = [issued.receipt, read(f.root, f.scope.host + '/state.json').brief].map(ref => fs.statSync(f.file(ref.path), { bigint: true }));
      const reads = [];
      monitorDescriptorReads(sub, fd => {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (watched.some(file => file.dev === stat.dev && file.ino === stat.ino)) reads.push(fd);
      });
      try { await assert.rejects(timing(issued, note), /issued contact measurement is missing its original publication/i); }
      finally { sub.mock.restoreAll(); }
      assert.deepEqual(reads, []);
      assert.equal(f.calls.length, before);
      // A genuine legacy dispatch predates both the issuance intent and its sidecar.
      fs.renameSync(f.file(issued.receipt.path + '.issuance'), f.file('held-issuance-index'));
      await withReplacement(f, issued.receipt, JSON.stringify(legacy), async () => {
        const receipt = identity(f.root, issued.receipt.path);
        const scored = await timing({ receipt }, note);
        assert.equal(scored.stage, 'contact-timing-scored');
        assert.deepEqual(read(f.root, scored.receipt).measurement, receipt);
        assert.equal(f.calls.length, before + 1);
        assert.throws(() => verify({ measurement: receipt }), /requires a fresh issued contact receipt/i);
      });
    } finally {
      if (fs.existsSync(f.file('held-issuance-index'))) fs.renameSync(f.file('held-issuance-index'), f.file(issued.receipt.path + '.issuance'));
      fs.renameSync(held, sidecar);
    }
  });

  await t.test('same-input dispatch results cannot supply another dispatchâ€™s release report', async () => {
    for (const [kind, first, second] of [['measurement', repeat, another], ['timing', originalTiming, repeatTiming]]) {
      assert.notEqual(first.evidence.path, second.evidence.path);
      assert.deepEqual(verify({ ...baseline, [kind]: second.receipt }).evidence[kind + 'Report'], second.evidence);
      const firstNative = resultFile(f, first.receipt), secondNative = resultFile(f, second.receipt);
      const firstResult = read(f.root, firstNative), secondResult = read(f.root, secondNative);
      assert.notEqual(firstResult.requestId, secondResult.requestId);
      assert.deepEqual(firstResult.data, { ...secondResult.data, evidence: first.evidence });
      assert.deepEqual(firstResult.data.evidence, first.evidence);
      assert.deepEqual(secondResult.data.evidence, second.evidence);
      const host = read(f.root, first.receipt);
      const verifyResult = (native, data) => verifyNativeResult(f.root, identity(f.root, native), firstResult.operation,
        host.requestId, host.request, host.context, data);
      verifyResult(firstNative, firstResult.data);
      assert.throws(() => verifyResult(secondNative, firstResult.data), /native contact result does not bind this exact dispatch/i);
      assert.throws(() => verifyResult(firstNative, { ...firstResult.data, evidence: second.evidence }),
        /native contact result does not bind this exact dispatch/i);
      const forged = { ...host, evidence: second.evidence };
      await withReplacement(f, first.receipt, JSON.stringify(forged), () => {
        assert.throws(() => verify({ ...baseline, [kind]: identity(f.root, first.receipt.path) }),
          rejectedPhysicalFile(first.receipt.path));
      });
      const originalSelection = kind === 'measurement' ? { measurement: second.receipt } : { ...baseline, timing: second.receipt };
      const substitutedResult = { ...secondResult, data: { ...secondResult.data, evidence: first.evidence } };
      await withReplacement(f, { path: secondNative }, JSON.stringify(substitutedResult), () => {
        assert.throws(() => verify(originalSelection), rejectedPhysicalFile(secondNative));
      });
    }
  });

  await t.test('an unchanged selected receipt cannot accept a replaced issuance inventory', async () => {
    const issued = await measurement(plan);
    const issuance = { path: issued.receipt.path + '.issuance.json' };
    const record = read(f.root, issuance.path);
    const originalResult = record.nativeResult;
    const resultBytes = fs.readFileSync(f.file(originalResult.path));
    await withReplacement(f, originalResult, resultBytes, async replacement => {
      const files = record.files.map(file => file.reference.path === originalResult.path ? { ...file,
        physical: Object.fromEntries(Object.keys(file.physical).map(key => [key, String(replacement[key])])) } : file);
      await withReplacement(f, issuance, JSON.stringify({ ...record, files }), () => {
        assert.throws(() => verify({ measurement: issued.receipt }), rejectedPhysicalFile(originalResult.path));
      });
    });
  });

  await t.test('public review preflights the issued shared GLB before package verification reads it', async sub => {
    // The cross-dispatch probe above deliberately retired the first timing receipt's physical identity.
    const reviewTiming = await timing(original, note);
    const contact = { measurement: original.receipt, timing: reviewTiming.receipt };
    const selected = read(f.root, f.scope.host + '/state.json').policy.engine;
    const engine = { id: selected.effectiveEngine, contractSha256: selected.contractSha256,
      definitionSha256: selected.definitionSha256, registrySha256: selected.registrySha256 };
    const names = ['closeUp', 'gameplay', 'playbackLog', 'profile'];
    const evidence = f.save(folder + '/review.json', {
      schemaVersion: 'hephaera-performance-runtime/v1', qualification: 'fixture', engine,
      manifest: initialized.manifest, package: baked.package, clip: probeValue.clip, clock: probeValue.clock,
      device: 'Synthetic contact fixture', build: f.save(folder + '/build.json', { fixture: true }),
      checks: { actualEngine: true, normalSpeed: true, closeUp: true, gameplayCamera: true, bodyOwnership: true,
        pause: true, seek: true, interrupt: true, cleanup: true, twoActors: true, audioSync: false },
      timing: { maxDriftSamples: 0, displayFramesPerSecond: 60, observedFrames: 240 },
      artifacts: Object.fromEntries(names.map(name => [name, f.save(folder + '/' + name + '.txt', 'Synthetic ' + name)])),
      contact
    });
    const review = () => cli('review', '--runtime-evidence', evidence.path);
    const subject = await review();
    const observed = read(f.root, subject.reviewedRuntimePath).contact;
    assert.deepEqual(observed.measurement, contact.measurement);
    assert.deepEqual(observed.timing, contact.timing);
    await rejectBeforeReading(sub, f, probeValue.glb, review);
  });

  await t.test('both public operations preflight the retained manifest before reading it', async sub => {
    const issued = await measurement(plan);
    const scored = await timing(issued, note);
    const previous = read(f.root, folder + '/review.json');
    const evidence = f.save(folder + '/review-manifest.json', { ...previous,
      contact: { measurement: issued.receipt, timing: scored.receipt } });
    const review = () => cli('review', '--runtime-evidence', evidence.path);
    await rejectBeforeReading(sub, f, initialized.manifest, async () => {
      await assert.rejects(timing(issued, note), rejectedPhysicalFile(initialized.manifest.path));
      return review();
    });
  });

  await t.test('release observation discovery protects the original issued brief', async sub => {
    const { brief } = read(f.root, f.scope.host + '/state.json');
    const issued = await measurement(plan);
    const scored = await timing(issued, note);
    const previous = read(f.root, folder + '/review.json');
    const evidence = f.save(folder + '/review-brief.json', { ...previous,
      contact: { measurement: issued.receipt, timing: scored.receipt } });
    const review = () => cli('review', '--runtime-evidence', evidence.path);
    await review();
    const bytes = fs.readFileSync(f.file(brief.path));
    await rejectBeforeReading(sub, f, brief, review, bytes);
  });

  await t.test('path and digest selection preflight the issued contact receipt before reading it', async sub => {
    const issued = await measurement(plan);
    const scored = await timing(issued, note);
    const previous = read(f.root, folder + '/review.json');
    const contact = { measurement: issued.receipt, timing: scored.receipt };
    const evidence = f.save(folder + '/review-receipt-custody.json', { ...previous, contact });
    const review = () => cli('review', '--runtime-evidence', evidence.path);
    const approved = await review();
    assert.deepEqual(read(f.root, approved.reviewedRuntimePath).contact.measurement, issued.receipt);
    const bytes = fs.readFileSync(f.file(issued.receipt.path));
    assert.deepEqual(identity(f.root, issued.receipt.path), issued.receipt);
    await rejectBeforeReading(sub, f, issued.receipt, async () => {
      await assert.rejects(timing(issued, note), rejectedPhysicalFile(issued.receipt.path));
      return review();
    }, bytes);
  });

  await t.test('issued timing checks the original task policy, brief, model and recipe before their bodies are read', async sub => {
    const { brief } = read(f.root, f.scope.host + '/state.json');
    const { model, recipe } = read(f.root, brief);
    for (const ref of [identity(f.root, f.scope.taskRoot + '/TASK.md'), brief, model, recipe]) {
      const issued = await measurement(plan);
      const accepted = await timing(issued, note);
      assert.equal(accepted.stage, 'contact-timing-scored');
      const bytes = fs.readFileSync(f.file(ref.path));
      await rejectBeforeReading(sub, f, ref, () => timing(issued, note), bytes);
    }
  });

  await t.test('fresh contact measurement leaves an unrelated retired producer publication untouched', async sub => {
    const producer = require('../commands/lib/performance-inference.cjs').locations('foreign-contact-producer');
    const name = producer.host + '/dispatch/perf-02000000-0000-4000-8000-000000000019/speech-result.json';
    const file = f.file(name);
    const library = require.resolve('../commands/lib/performance-pipeline.cjs');
    const completed = spawnSync(process.execPath, ['-e', `
const fs = require('node:fs'), path = require('node:path');
const [library, root, name] = process.argv.slice(1);
const { writeProducerControl } = require(library);
const link = fs.linkSync, target = path.join(root, name);
fs.linkSync = (staged, committed) => {
  link(staged, committed);
  if (committed === target) process.exit(86);
};
writeProducerControl(root, name, { operation:'speech', stage:'synthetic completed output' }, () => () => {});
`, library, f.root, name], { encoding: 'utf8', windowsHide: true });
    assert.ifError(completed.error);
    assert.equal(completed.status, 86, completed.stderr);
    const witnessPath = f.file(name + '.publication-witness.json');
    const witness = read(f.root, name + '.publication-witness.json');
    const pendingPath = f.file(witness.publication.pending);
    const previous = fs.lstatSync(file, { bigint: true });
    assert.equal(previous.nlink, 2n);
    assert.equal(fs.lstatSync(pendingPath, { bigint: true }).ino, previous.ino);
    const calls = f.calls.length, opens = [];
    const { openSync } = fs;
    sub.mock.method(fs, 'openSync', (value, ...args) => {
      if ([file, pendingPath, witnessPath].includes(value)) opens.push(value);
      return openSync(value, ...args);
    });
    try { await assert.rejects(measurement(plan), error => /Retained producer publication is unsettled/.test(error.message)
      && error.message.includes(name)); }
    finally { sub.mock.restoreAll(); }
    assert.deepEqual(opens, []);
    assert.equal(f.calls.length, calls);
    assert.equal(fs.lstatSync(file, { bigint: true }).nlink, 2n);
    assert.deepEqual(read(f.root, name + '.publication-witness.json'), witness);
    assert.equal(fs.lstatSync(pendingPath, { bigint: true }).ino, previous.ino);
    settleProducerControl(f.root, name);
    assert.equal(fs.lstatSync(file, { bigint: true }).nlink, 1n);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.equal((await measurement(plan)).stage, 'contact-measured');
  });

  await t.test('contact issuance binds the real transport writer before a byte-identical replacement', async sub => {
    const example = await measurement(plan);
    const nativeTemplate = read(f.root, identity(f.root, resultFile(f, example.receipt))).data;
    const reportTemplate = read(f.root, nativeTemplate.evidence);
    f.save('model-to-performance', `
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const [operation, ...args] = process.argv.slice(2);
const flags = Object.fromEntries(Array.from({length: args.length / 2}, (_, index) => args.slice(index * 2, index * 2 + 2)));
const requestBytes = fs.readFileSync(flags['--request']), contextBytes = fs.readFileSync(flags['--host-context']);
const request = JSON.parse(requestBytes), context = JSON.parse(contextBytes);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
if (operation !== 'contact-qa' || request.operation !== operation || flags['--api-version'] !== '2') process.exit(19);
const attempt = request.requestId.slice(-36).replaceAll('-', '');
const report = context.roots.state + '/contact-qa/' + attempt + '/contact-qa/contact-qa.json';
const reportBytes = JSON.stringify(${JSON.stringify(reportTemplate)});
fs.mkdirSync(path.dirname(report), { recursive: true });
fs.writeFileSync(report, reportBytes, { flag:'wx' });
process.stdout.write(JSON.stringify({ schemaVersion:'bubo-execution-result/v1', apiVersion:2,
  workflow:'model-to-performance', operation, requestId:request.requestId, requestSha256:digest(requestBytes),
  hostContextSha256:digest(contextBytes), status:'succeeded', data:{ ...${JSON.stringify(nativeTemplate)},
    evidence:{ path:report, sha256:digest(reportBytes) } } }));\n`);
    const native = createAdapter({ metadata: { verified: () => ({ ...f.info, executable: process.execPath }) } });
    const actual = () => native.run('contact-qa', { root: f.root, manifest, probes: plan.path });
    const positive = await actual();
    assert.equal(read(f.root, positive.receipt).schemaVersion, 'hephaera-performance-contact-measurement/v1');
    const { openSync, closeSync } = fs;
    let writer, replacement, retired = false;
    sub.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = openSync(file, flags, ...args);
      if (!writer && flags === 'wx' && typeof file === 'string' && path.basename(file) === 'result.json'
          && path.basename(path.dirname(path.dirname(file))) === 'bubo-host') writer = { file, fd };
      return fd;
    });
    sub.mock.method(fs, 'closeSync', fd => {
      if (fd !== writer?.fd || retired) return closeSync(fd);
      retired = true;
      const before = fs.fstatSync(fd, { bigint: true });
      closeSync(fd);
      const bytes = fs.readFileSync(writer.file);
      fs.renameSync(writer.file, writer.file + '.original');
      fs.writeFileSync(writer.file, bytes, { flag: 'wx' });
      replacement = fs.lstatSync(writer.file, { bigint: true });
      assert.notEqual(replacement.ino, before.ino);
      assert.equal(replacement.size, before.size);
    });
    let reads = 0;
    monitorDescriptorReads(sub, fd => {
      if (replacement && fs.fstatSync(fd, { bigint: true }).ino === replacement.ino) reads++;
    }, file => { if (replacement && file === writer.file) reads++; });
    try { await assert.rejects(actual(), /originally issued contact file physical identity changed: .*result\.json/i); }
    finally { sub.mock.restoreAll(); }
    assert.ok(replacement, 'The real transport wrote and closed a result at the controlled boundary.');
    assert.equal(reads, 0);
    const dispatch = path.dirname(path.dirname(path.dirname(writer.file)));
    assert.equal(fs.existsSync(path.join(dispatch, 'contact-qa-result.json')), false);
    assert.equal(fs.existsSync(path.join(dispatch, 'contact-qa-result.json.issuance.json')), false);
  });
};
