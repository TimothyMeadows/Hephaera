'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const contactQa = require('./performance-contact-qa.cjs');
const { LIP_TOOTH, timingTick, physicalPoint, lipToothBand, matchesSignedBand, readContact } = contactQa;
const { JSON_LIMIT, equal, fail, fields } = require('./performance-pipeline.cjs');

const OPERATION = 'contact-timing';
const ANNOTATIONS = 'bubo-performance-contact-timing-annotations/v1';
const REPORT = 'bubo-performance-contact-timing/v1';
const MEASUREMENT = 'hephaera-performance-contact-measurement/v1';
const RECEIPT = 'hephaera-performance-contact-timing/v1';
const TIMING_LIMIT = 65_536;
const REPORT_LIMIT = 2 * JSON_LIMIT;
const UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const REQUEST_ID = new RegExp('^perf-' + UUID + '$');
const CONTEXT_SUFFIX = new RegExp('^/bubo-host/' + UUID + '/host-context\\.json$');
const EVENT_ID = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*(?![\s\S])/;
const HOST_IDENTITY = ['schemaVersion', 'requestId', 'pinned', 'request', 'context', 'issuanceDigest'];
const HOST_MEASUREMENT = [...HOST_IDENTITY, 'calibration', 'passCount'];
const HOST_TIMING = [...HOST_IDENTITY, 'runtimeBuildSha256', 'measurement'];

function timingEntries(entries, limit) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > limit)
    fail('Contact timing exceeds its bounded probe or window inventory.');
  const records = new Map();
  for (const item of entries) {
    if (typeof item?.id !== 'string' || !item.id.length || records.has(item.id))
      fail('Contact timing requires unique probe and window identities.');
    records.set(item.id, item);
  }
  return records;
}

function timingWindows(plan, spec, lastTick) {
  const probes = timingEntries(spec?.probes, 32), windows = timingEntries(spec?.windows, 48);
  if (!Array.isArray(plan?.events) || plan.events.length < 1 || plan.events.length > 48)
    fail('Contact timing requires bounded event annotations.');
  const ids = new Set(), searches = new Map();
  return plan.events.map(event => {
    fields(event, ['id', 'window', 'probe', 'transition', 'earliestTick', 'latestTick'], [], 'contact timing event');
    if (typeof event.id !== 'string' || event.id.length > 64 || !EVENT_ID.test(event.id) || ids.has(event.id)
        || !['close', 'open'].includes(event.transition))
      fail('A contact timing event requires a unique id and a valid transition.');
    ids.add(event.id);
    const window = windows.get(event.window), probe = probes.get(event.probe);
    const kind = probe?.kind, gap = probe?.maximumGap;
    if (!window || !['lip-contact', LIP_TOOTH].includes(kind) || !Number.isFinite(gap) || gap < 0 || gap > 10
        || !Array.isArray(window.probes) || window.probes.length < 1 || window.probes.length > 32
        || !window.probes.includes(event.probe))
      fail('Contact timing requires an exact calibrated lip-contact window.');
    const [start, end, step, earliest, latest] = [window.startTick, window.endTick, window.stepTicks,
      event.earliestTick, event.latestTick].map(timingTick);
    if (start >= end || end > lastTick || step < 1n || step > lastTick || earliest < start || latest < earliest || latest > end)
      fail('Contact timing annotations must remain inside their measured window.');
    const signed = kind === LIP_TOOTH ? lipToothBand(probe) : undefined;
    for (const evaluated of [false, true]) {
      const first = physicalPoint(probe.first, evaluated);
      const pair = signed ? [first, signed.surface] : [first, physicalPoint(probe.second, evaluated)].sort();
      const search = JSON.stringify([kind, event.transition, evaluated, pair]);
      const previous = searches.get(search) ?? [];
      if (previous.some(interval => interval.start < end && start < interval.end))
        fail(signed ? 'Search windows for the same contact transition and physical lip-tooth probe must not overlap.'
          : 'Search windows for the same contact transition and physical probe pair must not overlap.');
      previous.push({ start, end });
      searches.set(search, previous);
    }
    return { event, start, end, step, earliest, latest, kind, minimum: signed?.minimum ?? 0, gap };
  });
}

function measureEvent({ event, start, end, step, earliest, latest, kind, minimum, gap }, observations) {
  const samples = observations.filter(item => item.window === event.window && item.probe === event.probe)
    .map(item => ({ ...item, position: timingTick(item.tick) })).sort((left, right) => left.position < right.position ? -1 : 1);
  const count = (end - start + step - 1n) / step + 1n;
  if (count > 240n || BigInt(samples.length) !== count) fail('Contact timing requires the complete calibrated sample schedule.');
  const brackets = [];
  for (const [index, sample] of samples.entries()) {
    const position = index === samples.length - 1 ? end : start + BigInt(index) * step;
    const matches = kind === LIP_TOOTH ? matchesSignedBand(sample, minimum, gap)
      : sample.kind === kind && sample.minimum === minimum && sample.maximum === gap
        && Number.isFinite(sample.value) && sample.passed === (minimum <= sample.value && sample.value <= gap);
    if (sample.position !== position || !matches)
      fail('Contact timing samples differ from the retained lip-contact measurements.');
    if (sample.value < minimum)
      fail(kind === LIP_TOOTH ? 'The selected lip-tooth timing window contains penetration below its calibrated minimum.'
        : 'Contact timing samples differ from the retained lip-contact measurements.');
    const target = event.transition === 'close';
    const previous = samples[index - 1];
    if (previous && previous.passed !== target && sample.passed === target)
      brackets.push({ beforeTick: previous.tick, afterTick: sample.tick });
  }
  const signedError = position => position < earliest ? position - earliest : position > latest ? position - latest : 0n;
  if (brackets.length !== 1) return { ...event, outcome: brackets.length === 0 ? 'missed' : 'ambiguous', crossings: brackets.length };
  const [bracket] = brackets;
  const before = signedError(timingTick(bracket.beforeTick)), after = signedError(timingTick(bracket.afterTick));
  const outcome = after < 0n ? 'early' : before > 0n ? 'late' : before === 0n && after === 0n ? 'within' : 'uncertain';
  return { ...event, outcome, crossings: 1, bracket, minimumSignedError: String(before), maximumSignedError: String(after) };
}

function verifyTimingRanges(metrics, events, rate, limits) {
  const matched = events.filter(event => event.bracket);
  const absolute = value => value < 0n ? -value : value;
  const errors = matched.map(event => [BigInt(event.minimumSignedError), BigInt(event.maximumSignedError)]);
  const sorted = values => values.sort((left, right) => left < right ? -1 : left === right ? 0 : 1);
  const minimum = sorted(errors.map(([a, b]) => a <= 0n && b >= 0n ? 0n : absolute(a) < absolute(b) ? absolute(a) : absolute(b)));
  const maximum = sorted(errors.map(([a, b]) => absolute(a) > absolute(b) ? absolute(a) : absolute(b)));
  const median = values => values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)];
  const rank = Math.ceil(matched.length * 0.95) - 1;
  const compareRange = (key, minimumTick, maximumTick, divisor) => {
    if (divisor === 0) return metrics[key] === undefined;
    const near = (observed, expected) => Number.isFinite(observed)
      && Math.abs(observed - expected) <= 4 * Number.EPSILON * Math.max(1, Math.abs(expected));
    return near(metrics[key]?.minimumMilliseconds, Number(minimumTick * 1000n) / (rate * divisor))
      && near(metrics[key]?.maximumMilliseconds, Number(maximumTick * 1000n) / (rate * divisor));
  };
  const medianReady = matched.length >= limits.medianMinimumEvents;
  const p95Ready = matched.length >= limits.p95MinimumEvents;
  if (!compareRange('meanSignedError', errors.reduce((sum, [value]) => sum + value, 0n),
    errors.reduce((sum, [, value]) => sum + value, 0n), matched.length)
    || !compareRange('medianAbsoluteError', medianReady && median(minimum), medianReady && median(maximum), medianReady ? 2 : 0)
    || !compareRange('p95AbsoluteError', minimum[rank], maximum[rank], p95Ready ? 1 : 0))
    fail('Native contact timing ranges differ from the measured transition brackets.');
  return p95Ready && matched.length === events.length
    && median(maximum) * 1000n <= 2n * BigInt(limits.medianLimitMs) * BigInt(rate)
    && maximum[rank] * 1000n <= BigInt(limits.p95LimitMs) * BigInt(rate);
}

function receiptLocation(selected, value, leaf, description) {
  const prefix = selected.host + '/dispatch/';
  const name = typeof value === 'string' ? value : value?.path;
  if (typeof name !== 'string' || !name.startsWith(prefix) || path.posix.basename(name) !== leaf)
    fail('Select a retained ' + description + ' from this exact performance version.');
  const requestId = path.posix.dirname(name).slice(prefix.length);
  if (!REQUEST_ID.test(requestId)) fail('The ' + description + ' escaped its private dispatch path.');
  return { requestId, dispatch: prefix + requestId };
}

function dispatchContext(contextPath, dispatch) {
  return typeof contextPath === 'string' && contextPath.startsWith(dispatch) && CONTEXT_SUFFIX.test(contextPath.slice(dispatch.length));
}

function primeSelection(selected, selection, prime, allowLegacy = false) {
  receiptLocation(selected, selection.measurement, 'contact-qa-result.json', 'contact measurement');
  if (selection.timing) receiptLocation(selected, selection.timing, 'contact-timing-result.json', 'contact timing');
  prime(selection.measurement, allowLegacy);
  if (selection.timing) prime(selection.timing);
}

function preflight(root, selected, selection, { open, protect, prime }, { allowLegacy = false } = {}) {
  function select(value, operation, leaf, description, schema, legacy = false) {
    const { requestId, dispatch } = receiptLocation(selected, value, leaf, description);
    const receipt = open(value, legacy);
    const data = receipt.value;
    if (data?.request?.path !== dispatch + '/request.json' || !dispatchContext(data?.context?.path, dispatch))
      fail('The retained ' + description + ' names another protected dispatch.');
    if (data.schemaVersion !== schema || data.requestId !== requestId || data.manifest?.path !== selected.manifest
        || data.bakeReceipt?.path !== selected.output + '/bake-receipt.json'
        || typeof data.package?.path !== 'string' || !data.package.path.startsWith(selected.staging + '/')
        || !/^bake-[a-f0-9]{32}\/portable\/package\.json$/.test(data.package.path.slice(selected.staging.length + 1))
        || data.glb?.path !== path.posix.dirname(data.package.path) + '/performance.glb')
      fail('The retained ' + description + ' does not identify this exact performance candidate.');
    if (receipt.nativeResult) {
      for (const reference of [data.glb, data.package, data.evidence]) protect(reference);
      exactNativeResult(root, receipt.nativeResult, operation, data, operation === 'contact-qa' ? HOST_MEASUREMENT : HOST_TIMING, protect);
    }
    return receipt;
  }
  const measurement = value => select(value, 'contact-qa', 'contact-qa-result.json', 'contact measurement', MEASUREMENT, allowLegacy);
  if (prime) primeSelection(selected, selection, prime, allowLegacy);
  const primary = measurement(selection.measurement);
  if (selection.timing) {
    const timing = select(selection.timing, OPERATION, 'contact-timing-result.json', 'contact timing', RECEIPT);
    measurement(timing.value.measurement);
  }
  return primary;
}

function retainedReceipt(selected, value, leaf, description, add, protectMetadata, issuance) {
  const { requestId, dispatch } = receiptLocation(selected, value, leaf, description);
  const nativeResult = issuance?.(value);
  protectMetadata(value);
  return { requestId, dispatch, retained: add(value, 'input', JSON_LIMIT, typeof value === 'string', { protectedEvidence: true }), nativeResult };
}

function retainedDispatch(root, receipt, dispatch, description, add, expectedContext, protectMetadata, readGuard) {
  const contextPath = receipt.context?.path;
  if (receipt.request?.path !== dispatch + '/request.json' || !dispatchContext(contextPath, dispatch))
    fail('The retained ' + description + ' names another protected dispatch.');
  const { references: expectedReferences, ...expectedBindings } = expectedContext;
  const contactReferences = new Map(expectedReferences.map(ref => [ref.path, ref]));
  function addContactReference(value, kind = 'input', ...options) {
    protectMetadata(value);
    const ref = add(value, kind, ...options);
    contactReferences.set(ref.path, { ...ref, kind });
    return ref;
  }
  const originalRequest = addContactReference(receipt.request, 'input', JSON_LIMIT, false, { protectedEvidence: true });
  protectMetadata(receipt.context);
  const originalContext = add(receipt.context, 'input', JSON_LIMIT, false, { protectedEvidence: true });
  const request = readContact(root, originalRequest, undefined, readGuard);
  const { references, ...bindings } = readContact(root, originalContext, undefined, readGuard);
  function exactReferences() {
    const ordered = items => [...items].sort((left, right) => String(left?.path).localeCompare(String(right?.path)));
    if (!equal(ordered(references), ordered(contactReferences.values())))
      fail('The original ' + description + ' context does not bind the complete measurement references.');
  }
  return { originalRequest, request, references, bindings, expectedBindings, expectedReferences, addContactReference, exactReferences };
}

function exactNativeResult(root, nativeResult, operation, result, hostFields, protectMetadata) {
  const { requestId, request, context } = result;
  fields(nativeResult, ['path', 'sha256'], [], 'issued native contact result');
  if (typeof context?.path !== 'string' || nativeResult.path !== path.posix.dirname(context.path) + '/result.json')
    fail('The issued native contact result names another protected dispatch.');
  const data = Object.fromEntries(Object.entries(result).filter(([key]) => !hostFields.includes(key)));
  contactQa.verifyNativeResult(root, nativeResult, operation, requestId, request, context, data, protectMetadata);
}

function retainedMeasurement(root, selected, mode, candidate, value, add, info, pinned, expectedContext, protectMetadata, readGuard, issuance) {
  const { retained, requestId, dispatch, nativeResult } = retainedReceipt(selected, value, 'contact-qa-result.json', 'contact measurement', add,
    protectMetadata, issuance);
  const measurement = fields(readContact(root, retained, undefined, readGuard), ['schemaVersion', 'requestId', 'pinned', 'request', 'context', 'calibration',
    'mode', 'stage', 'manifest', 'bakeReceipt', 'package', 'glb', 'probes', 'evidence', 'passed', 'failureCount', 'passCount'], ['issuanceDigest'],
  'retained contact measurement');
  if (measurement.issuanceDigest !== undefined && !nativeResult)
    fail('The issued contact measurement is missing its original publication. Rerun contact measurement.');
  if (measurement.schemaVersion !== MEASUREMENT || measurement.requestId !== requestId || !equal(measurement.pinned, pinned)
      || !equal(measurement.manifest, candidate.manifest) || !equal(measurement.bakeReceipt, candidate.bakeReceipt)
      || !equal(measurement.package, candidate.baked.package))
    fail('The contact measurement differs from the current pin, manifest or bake package.');
  const build = crypto.createHash('sha256').update(JSON.stringify(info.capability.build)).digest('hex');
  if (readContact(root, candidate.manifest, undefined, readGuard).runtimeBuildSha256 !== build)
    fail('The contact measurement manifest belongs to a different verified Bubo build.');

  const proof = retainedDispatch(root, measurement, dispatch, 'contact', add, expectedContext, protectMetadata, readGuard);
  const { originalRequest, request, references, bindings, expectedBindings, expectedReferences, addContactReference } = proof;
  fields(request, ['schemaVersion', 'requestId', 'operation', 'manifest', 'bakeReceipt', 'contactProbes'], [], 'original contact measurement request');
  fields(measurement.probes, ['path', 'sha256'], [], 'retained contact probes');
  const exactInputs = [originalRequest, candidate.manifest, candidate.bakeReceipt, measurement.probes];
  if (request.schemaVersion !== 'bubo-performance-request/v1' || request.operation !== 'contact-qa' || request.requestId !== requestId
      || !equal(request.manifest, candidate.manifest) || !equal(request.bakeReceipt, candidate.bakeReceipt)
      || !equal(request.contactProbes, measurement.probes) || !equal(bindings, expectedBindings) || !Array.isArray(references)
      || !exactInputs.every(ref => references.some(item => item?.kind === 'input' && item.path === ref.path && item.sha256 === ref.sha256)))
    fail('The original contact request and context do not bind the exact measurement inputs.');
  const authorities = items => items.filter(item => item?.kind === 'rights' || item?.kind === 'consent')
    .sort((left, right) => String(left.path).localeCompare(String(right.path)));
  if (!equal(authorities(references), authorities(expectedReferences)))
    fail('The original contact context does not bind the exact measurement rights and consent.');
  if (issuance) exactNativeResult(root, nativeResult, 'contact-qa', measurement, HOST_MEASUREMENT, protectMetadata);

  const admitted = contactQa.admit(root, selected, mode, candidate, measurement.probes, addContactReference, info.capability.performance, readGuard);
  proof.exactReferences();
  if (!equal(measurement.calibration, admitted.calibration)) fail('The contact measurement used a different calibrated rig or review.');
  let report;
  protectMetadata(measurement.evidence);
  const checked = contactQa.checkedResult(root, selected, admitted, measurement, undefined, value => { report = value; });
  if (measurement.passCount !== checked.passCount) fail('The retained contact measurement counts differ from the raw observations.');
  const contactReport = add(checked.evidence, 'input', REPORT_LIMIT, false, { protectedEvidence: true });
  return { ...admitted, retained, contactReport, report, build, measurementPassed: checked.passed };
}

function admit(root, selected, mode, candidate, options, add, info, pinned, expectedContext, protectMetadata, readGuard = protectMetadata,
  issuance, measurement = { add, protectMetadata, readGuard }) {
  protectMetadata(options.annotations);
  const admitted = retainedMeasurement(root, selected, mode, candidate, options.measurement, measurement.add, info, pinned, expectedContext,
    measurement.protectMetadata, measurement.readGuard, issuance);
  const annotations = add(options.annotations, 'input', TIMING_LIMIT, typeof options.annotations === 'string', { protectedEvidence: true });
  const plan = fields(readContact(root, annotations, TIMING_LIMIT, readGuard), ['schemaVersion', 'package', 'probes', 'clip', 'clock', 'events'],
    [], 'contact timing annotations');
  if (plan.schemaVersion !== ANNOTATIONS || plan.clip !== 'PerformanceFace' || !equal(plan.package, admitted.package)
      || !equal(plan.probes, admitted.probes) || !equal(plan.clock, admitted.clock)
      || !Array.isArray(plan.events) || plan.events.length < 1 || plan.events.length > 48)
    fail('Timing annotations must bind the exact package, probes, clip and master clock.');
  const windows = timingWindows(plan, admitted.spec, timingTick(admitted.clock.length));
  const signed = windows.filter(window => window.kind === LIP_TOOTH);
  for (const window of signed) measureEvent(window, admitted.report.metrics.observations);
  function guard(reference, retainedGuard, currentGuard) {
    const name = typeof reference === 'string' ? reference : reference?.path;
    if (name === admitted.contactReport.path || name === admitted.probes.path) retainedGuard(reference);
    else currentGuard(reference);
  }
  return { ...admitted, annotations, plan, windows,
    protectMetadata: reference => guard(reference, measurement.protectMetadata, protectMetadata),
    readGuard: reference => guard(reference, measurement.readGuard, readGuard) };
}

function checkedResult(root, selected, admitted, data, observe, observeReport) {
  const identities = ['manifest', 'bakeReceipt', 'package', 'glb', 'contactReport', 'probes', 'annotations'];
  if (data.stage !== 'contact-timing-scored' || data.mode !== admitted.mode || identities.some(key => !equal(data[key], admitted[key])))
    fail('Native contact timing does not bind the exact admitted performance and annotations.');
  const prefix = selected.output + '/contact-timing/';
  if (typeof data.evidence?.path !== 'string' || !data.evidence.path.startsWith(prefix)
      || !/^[a-f0-9]{32}\/completed\.json$/.test(data.evidence.path.slice(prefix.length)))
    fail('Native contact timing evidence escaped its allocated private path.');
  for (const ref of [data.evidence, admitted.contactReport, admitted.probes]) admitted.protectMetadata?.(ref);
  observe?.(data.evidence);
  const report = fields(readContact(root, data.evidence, TIMING_LIMIT, admitted.readGuard), ['schemaVersion', ...identities, 'clip', 'clock', 'limits', 'metrics'],
    [], 'native contact timing report');
  if (report.schemaVersion !== REPORT || report.clip !== 'PerformanceFace' || !equal(report.clock, admitted.clock)
      || identities.some(key => !equal(report[key], admitted[key]))) fail('Native contact timing report binds a different candidate or raw evidence.');
  const metrics = report.metrics;
  const events = metrics?.events;
  const outcomes = ['early', 'late', 'within', 'uncertain', 'missed', 'ambiguous'];
  const observations = readContact(root, admitted.contactReport, REPORT_LIMIT, admitted.readGuard).metrics?.observations;
  const probes = readContact(root, admitted.probes, undefined, admitted.readGuard);
  if (!Array.isArray(observations) || observations.length < 1 || observations.length > 1024)
    fail('Contact timing requires bounded retained probe measurements.');
  const windows = timingWindows(admitted.plan, probes, timingTick(admitted.clock.length));
  const expected = windows.map(window => measureEvent(window, observations));
  if (!equal(events, expected)) fail('Native contact timing events or crossings differ from the annotated measured brackets.');
  const counts = Object.fromEntries(outcomes.map(outcome => [outcome + 'Events', events.filter(event => event.outcome === outcome).length]));
  const matchedEvents = events.length - counts.missedEvents - counts.ambiguousEvents;
  const limits = { medianMinimumEvents: 5, p95MinimumEvents: 20, medianLimitMs: 40, p95LimitMs: 80 };
  if (!equal(report.limits, limits)) fail('Native contact timing limits differ from the admitted timing policy.');
  const withinLimits = verifyTimingRanges(metrics, expected, admitted.clock.rate, limits);
  if (metrics.annotatedEvents !== events.length || metrics.matchedEvents !== matchedEvents || data.matchedEvents !== matchedEvents
      || Object.keys(counts).some(key => metrics[key] !== counts[key]) || data.missedEvents !== counts.missedEvents
      || data.ambiguousEvents !== counts.ambiguousEvents || typeof metrics.passed !== 'boolean' || data.passed !== metrics.passed
      || metrics.passed !== withinLimits)
    fail('Native contact timing verdict or outcome counts differ from the measurements.');
  observeReport?.(report, windows);
  return { mode: admitted.mode, stage: data.stage, ...Object.fromEntries(identities.map(key => [key, admitted[key]])),
    evidence: data.evidence, passed: metrics.passed, matchedEvents, missedEvents: counts.missedEvents, ambiguousEvents: counts.ambiguousEvents };
}

function verifyReleaseContact(root, selected, mode, candidate, selection, add, info, pinned, expectedContext, protectMetadata, issuance) {
  const measurement = retainedMeasurement(root, selected, mode, candidate, selection.measurement, add, info, pinned,
    expectedContext, protectMetadata, protectMetadata, issuance);
  const sample = contactQa.releaseObservations(measurement.spec, measurement.report.metrics.observations);
  const evidence = { measurement: measurement.retained, measurementReport: measurement.contactReport,
    measurementPassed: measurement.measurementPassed, measurementKinds: sample.kinds, measurementCoverage: sample.coverage };
  let timingSemantic;
  if (selection.timing) {
    const { retained, requestId, dispatch, nativeResult } = retainedReceipt(selected, selection.timing, 'contact-timing-result.json', 'contact timing', add,
      protectMetadata, issuance);
    const result = fields(readContact(root, retained, undefined, protectMetadata), ['schemaVersion', 'requestId', 'pinned', 'runtimeBuildSha256',
      'request', 'context', 'measurement', 'mode', 'stage', 'manifest', 'bakeReceipt', 'package', 'glb', 'contactReport', 'probes',
      'annotations', 'evidence', 'passed', 'matchedEvents', 'missedEvents', 'ambiguousEvents', 'issuanceDigest'], [], 'retained contact timing');
    if (result.schemaVersion !== RECEIPT || result.requestId !== requestId || !equal(result.pinned, pinned)
        || result.runtimeBuildSha256 !== measurement.build)
      fail('The contact timing receipt differs from the current pin or verified Bubo build.');
    const proof = retainedDispatch(root, result, dispatch, 'contact timing', add, expectedContext, protectMetadata, protectMetadata);
    exactNativeResult(root, nativeResult, OPERATION, result, HOST_TIMING, protectMetadata);
    const nested = admit(root, selected, mode, candidate, { measurement: result.measurement, annotations: result.annotations },
      proof.addContactReference, info, pinned, expectedContext, protectMetadata, protectMetadata, issuance);
    const expectedRequest = { schemaVersion: 'bubo-performance-request/v1', requestId, operation: OPERATION,
      manifest: candidate.manifest, bakeReceipt: candidate.bakeReceipt,
      contactTiming: { report: nested.contactReport, probes: nested.probes, annotations: nested.annotations } };
    if (!equal(proof.request, expectedRequest) || !equal(proof.bindings, proof.expectedBindings) || !Array.isArray(proof.references))
      fail('The original contact timing request and context do not bind the exact admitted evidence.');
    proof.exactReferences();
    const search = contactQa.releaseObservations(nested.spec, nested.report.metrics.observations);
    let events, timingCoverage;
    const checked = checkedResult(root, selected, nested, result, ref => add(ref, 'input', TIMING_LIMIT), report => {
      const calibrations = new Map(nested.spec.probes.map(probe => [probe.id, contactQa.probeCalibration(probe)]));
      const windows = new Map(nested.spec.windows.map(window => [window.id, window]));
      const coverage = new Set(search.coverage);
      events = report.metrics.events.map(event => {
        const ticks = nested.report.metrics.observations.filter(sample => sample.window === event.window && sample.probe === event.probe)
          .map(sample => sample.tick).sort();
        const { startTick, endTick } = windows.get(event.window);
        const searchKey = [calibrations.get(event.probe), event.transition, event.earliestTick, event.latestTick, startTick, endTick];
        for (const tick of ticks) coverage.add(crypto.createHash('sha256').update(JSON.stringify([...searchKey, tick])).digest('hex'));
        return JSON.stringify([searchKey, ticks, event.outcome, event.crossings, event.bracket ?? null,
          event.minimumSignedError, event.maximumSignedError]);
      }).sort();
      timingCoverage = [...coverage].sort();
    });
    timingSemantic = [search.semantic, events];
    Object.assign(evidence, { timing: retained, timingReport: checked.evidence, timingPassed: checked.passed, timingCoverage,
      matchedEvents: checked.matchedEvents, missedEvents: checked.missedEvents, ambiguousEvents: checked.ambiguousEvents });
  }
  evidence.observationsFingerprint = crypto.createHash('sha256').update(JSON.stringify([sample.semantic, timingSemantic ?? null])).digest('hex');
  return evidence;
}

function retain(root, prepared, launched, pinned, data, envelope, requirePersistedResult) {
  const timing = prepared.timing;
  const context = { path: launched.contextFile, sha256: launched.hostContextSha256 };
  return contactQa.retainIssued(root, prepared.stateRoot + '/contact-timing-result.json', {
    schemaVersion: RECEIPT, requestId: prepared.requestId, pinned, runtimeBuildSha256: timing.build,
    request: prepared.requestRef, context, measurement: timing.retained, ...data
  }, prepared, envelope, requirePersistedResult);
}

module.exports = { OPERATION, ANNOTATIONS, REPORT, admit, checkedResult, retain, verifyReleaseContact, preflight, primeSelection };
