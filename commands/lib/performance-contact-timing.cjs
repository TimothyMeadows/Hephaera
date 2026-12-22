'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const contactQa = require('./performance-contact-qa.cjs');
const { JSON_LIMIT, equal, fail, fields, readEvidence, write } = require('./performance-pipeline.cjs');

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
const TICK = /^(?:0|[1-9][0-9]{0,18})(?![\s\S])/;
const EVENT_ID = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*(?![\s\S])/;

function timingTick(position) {
  if (typeof position !== 'string' || !TICK.test(position))
    fail('Contact timing requires canonical sample ticks.');
  const tick = BigInt(position);
  if (tick > 9223372036854775807n) fail('Contact timing requires canonical sample ticks.');
  return tick;
}

// Blender and Bubo interpret these weights as binary64. Express each stored
// value in subnormal units, then compare the exact nonzero normalized ratios.
function exactWeight(weight) {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(weight);
  const bits = bytes.readBigUInt64LE();
  const leadingBit = 1n << 52n;
  const exponent = (bits >> 52n) & 0x7ffn;
  const fraction = bits & (leadingBit - 1n);
  return exponent === 0n ? fraction : (fraction | leadingBit) << (exponent - 1n);
}

function roundedWeightSum(sum) {
  const shift = BigInt(Math.max(0, sum.toString(2).length - 53));
  let significand = sum >> shift;
  if (shift > 0n) {
    const remainder = sum - (significand << shift);
    const halfway = 1n << (shift - 1n);
    if (remainder > halfway || (remainder === halfway && significand % 2n !== 0n)) significand++;
  }
  return Number(significand) * 2 ** (Number(shift) - 1074);
}

function greatestCommonDivisor(left, right) {
  while (right !== 0n) [left, right] = [right, left % right];
  return left;
}

function physicalPoint(point) {
  const node = point?.mesh?.node;
  if (!Number.isInteger(node) || node < 0 || node >= 4096
      || !Array.isArray(point.vertices) || point.vertices.length !== 3
      || !Array.isArray(point.weights) || point.weights.length !== 3)
    fail('A measured lip-contact point requires an exact mesh vertex basis.');
  const terms = point.vertices.map((vertex, index) => {
    const weight = point.weights[index];
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= 100000 || !Number.isFinite(weight) || weight < 0 || weight > 1)
      fail('A measured lip-contact point has an invalid vertex or barycentric weight.');
    return [vertex, exactWeight(weight)];
  }).sort(([left], [right]) => left - right);
  const sum = terms.reduce((total, [, weight]) => total + weight, 0n);
  if (terms[0][0] === terms[1][0] || terms[1][0] === terms[2][0] || Math.abs(roundedWeightSum(sum) - 1) > 1e-8)
    fail('A measured lip-contact point needs distinct vertices and normalized barycentric weights.');
  const divisor = terms.reduce((common, [, weight]) => greatestCommonDivisor(common, weight), 0n);
  return JSON.stringify([node, terms.filter(([, weight]) => weight !== 0n)
    .map(([vertex, weight]) => [vertex, String(weight / divisor)])]);
}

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
    const gap = probe?.maximumGap;
    if (!window || probe?.kind !== 'lip-contact' || !Number.isFinite(gap) || gap < 0 || gap > 10
        || !Array.isArray(window.probes) || window.probes.length < 1 || window.probes.length > 32
        || !window.probes.includes(event.probe))
      fail('Contact timing requires an exact calibrated lip-contact window.');
    const [start, end, step, earliest, latest] = [window.startTick, window.endTick, window.stepTicks,
      event.earliestTick, event.latestTick].map(timingTick);
    if (start >= end || end > lastTick || step < 1n || step > lastTick || earliest < start || latest < earliest || latest > end)
      fail('Contact timing annotations must remain inside their measured window.');
    const pair = [physicalPoint(probe.first), physicalPoint(probe.second)].sort();
    const search = JSON.stringify([event.transition, pair]);
    const previous = searches.get(search) ?? [];
    if (previous.some(interval => interval.start < end && start < interval.end))
      fail('Search windows for the same contact transition and physical probe pair must not overlap.');
    previous.push({ start, end });
    searches.set(search, previous);
    return { event, start, end, step, earliest, latest, gap };
  });
}

function measureEvent({ event, start, end, step, earliest, latest, gap }, observations) {
  const samples = observations.filter(item => item.window === event.window && item.probe === event.probe)
    .map(item => ({ ...item, position: timingTick(item.tick) })).sort((left, right) => left.position < right.position ? -1 : 1);
  const count = (end - start + step - 1n) / step + 1n;
  if (count > 240n || BigInt(samples.length) !== count) fail('Contact timing requires the complete calibrated sample schedule.');
  const brackets = [];
  for (const [index, sample] of samples.entries()) {
    const position = index === samples.length - 1 ? end : start + BigInt(index) * step;
    if (sample.position !== position || sample.kind !== 'lip-contact' || sample.minimum !== 0 || sample.maximum !== gap
        || !Number.isFinite(sample.value) || sample.value < 0 || sample.passed !== (sample.value <= gap))
      fail('Contact timing samples differ from the retained lip-contact measurements.');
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

function admit(root, selected, mode, candidate, options, add, info, pinned, expectedContext, protectMetadata) {
  protectMetadata(options.measurement);
  protectMetadata(options.annotations);
  const prefix = selected.host + '/dispatch/';
  const name = options.measurement;
  if (!name?.startsWith(prefix) || path.posix.basename(name) !== 'contact-qa-result.json')
    fail('Select a retained contact measurement from this exact performance version.');
  const requestId = path.posix.dirname(name).slice(prefix.length);
  if (!REQUEST_ID.test(requestId)) fail('The contact measurement escaped its private dispatch path.');
  const retained = add(name, 'input', JSON_LIMIT, true, { protectedEvidence: true });
  const measurement = fields(readEvidence(root, retained), ['schemaVersion', 'requestId', 'pinned', 'request', 'context', 'calibration',
    'mode', 'stage', 'manifest', 'bakeReceipt', 'package', 'glb', 'probes', 'evidence', 'passed', 'failureCount', 'passCount'], [],
  'retained contact measurement');
  if (measurement.schemaVersion !== MEASUREMENT || measurement.requestId !== requestId || !equal(measurement.pinned, pinned)
      || !equal(measurement.manifest, candidate.manifest) || !equal(measurement.bakeReceipt, candidate.bakeReceipt)
      || !equal(measurement.package, candidate.baked.package))
    fail('The contact measurement differs from the current pin, manifest or bake package.');
  const build = crypto.createHash('sha256').update(JSON.stringify(info.capability.build)).digest('hex');
  if (readEvidence(root, candidate.manifest).runtimeBuildSha256 !== build)
    fail('The contact measurement manifest belongs to a different verified Bubo build.');

  const dispatch = prefix + requestId;
  const contextPath = measurement.context?.path;
  if (measurement.request?.path !== dispatch + '/request.json' || typeof contextPath !== 'string'
      || !contextPath.startsWith(dispatch) || !CONTEXT_SUFFIX.test(contextPath.slice(dispatch.length)))
    fail('The retained contact measurement names another protected dispatch.');
  const { references: expectedReferences, ...expectedBindings } = expectedContext;
  const contactReferences = new Map(expectedReferences.map(ref => [ref.path, ref]));
  function addContactReference(value, kind = 'input', ...options) {
    protectMetadata(value);
    const ref = add(value, kind, ...options);
    contactReferences.set(ref.path, { ...ref, kind });
    return ref;
  }
  const originalRequest = addContactReference(measurement.request, 'input', JSON_LIMIT, false, { protectedEvidence: true });
  protectMetadata(measurement.context);
  const originalContext = add(measurement.context, 'input', JSON_LIMIT, false, { protectedEvidence: true });
  const request = fields(readEvidence(root, originalRequest), ['schemaVersion', 'requestId', 'operation', 'manifest', 'bakeReceipt', 'contactProbes'],
    [], 'original contact measurement request');
  const context = readEvidence(root, originalContext);
  const { references, ...bindings } = context;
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

  const admitted = contactQa.admit(root, selected, mode, candidate, measurement.probes, addContactReference);
  const ordered = items => [...items].sort((left, right) => String(left?.path).localeCompare(String(right?.path)));
  if (!equal(ordered(references), ordered(contactReferences.values())))
    fail('The original contact context does not bind the complete measurement references.');
  if (!equal(measurement.calibration, admitted.calibration)) fail('The contact measurement used a different calibrated rig or review.');
  protectMetadata(measurement.evidence);
  const checked = contactQa.checkedResult(root, selected, admitted, measurement);
  if (measurement.passCount !== checked.passCount) fail('The retained contact measurement counts differ from the raw observations.');
  const contactReport = add(checked.evidence, 'input', REPORT_LIMIT, false, { protectedEvidence: true });
  const annotations = add(options.annotations, 'input', TIMING_LIMIT, true, { protectedEvidence: true });
  const plan = fields(readEvidence(root, annotations, TIMING_LIMIT), ['schemaVersion', 'package', 'probes', 'clip', 'clock', 'events'],
    [], 'contact timing annotations');
  if (plan.schemaVersion !== ANNOTATIONS || plan.clip !== 'PerformanceFace' || !equal(plan.package, admitted.package)
      || !equal(plan.probes, admitted.probes) || !equal(plan.clock, admitted.clock)
      || !Array.isArray(plan.events) || plan.events.length < 1 || plan.events.length > 48)
    fail('Timing annotations must bind the exact package, probes, clip and master clock.');
  timingWindows(plan, readEvidence(root, admitted.probes), timingTick(admitted.clock.length));
  return { ...admitted, retained, contactReport, annotations, plan, build, protectMetadata };
}

function checkedResult(root, selected, admitted, data, observe) {
  const identities = ['manifest', 'bakeReceipt', 'package', 'glb', 'contactReport', 'probes', 'annotations'];
  if (data.stage !== 'contact-timing-scored' || data.mode !== admitted.mode || identities.some(key => !equal(data[key], admitted[key])))
    fail('Native contact timing does not bind the exact admitted performance and annotations.');
  const prefix = selected.output + '/contact-timing/';
  if (typeof data.evidence?.path !== 'string' || !data.evidence.path.startsWith(prefix)
      || !/^[a-f0-9]{32}\/completed\.json$/.test(data.evidence.path.slice(prefix.length)))
    fail('Native contact timing evidence escaped its allocated private path.');
  for (const ref of [data.evidence, admitted.contactReport, admitted.probes]) admitted.protectMetadata?.(ref);
  observe?.(data.evidence);
  const report = fields(readEvidence(root, data.evidence, TIMING_LIMIT), ['schemaVersion', ...identities, 'clip', 'clock', 'limits', 'metrics'],
    [], 'native contact timing report');
  if (report.schemaVersion !== REPORT || report.clip !== 'PerformanceFace' || !equal(report.clock, admitted.clock)
      || identities.some(key => !equal(report[key], admitted[key]))) fail('Native contact timing report binds a different candidate or raw evidence.');
  const metrics = report.metrics;
  const events = metrics?.events;
  const outcomes = ['early', 'late', 'within', 'uncertain', 'missed', 'ambiguous'];
  const observations = readEvidence(root, admitted.contactReport, REPORT_LIMIT).metrics?.observations;
  const probes = readEvidence(root, admitted.probes);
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
  return { mode: admitted.mode, stage: data.stage, ...Object.fromEntries(identities.map(key => [key, admitted[key]])),
    evidence: data.evidence, passed: metrics.passed, matchedEvents, missedEvents: counts.missedEvents, ambiguousEvents: counts.ambiguousEvents };
}

function retain(root, prepared, launched, pinned, data) {
  const timing = prepared.timing;
  const context = { path: launched.contextFile, sha256: launched.hostContextSha256 };
  return write(root, prepared.stateRoot + '/contact-timing-result.json', {
    schemaVersion: RECEIPT, requestId: prepared.requestId, pinned, runtimeBuildSha256: timing.build,
    request: prepared.requestRef, context, measurement: timing.retained, ...data
  }, contactQa.measurementCommitCheck(prepared));
}

module.exports = { OPERATION, ANNOTATIONS, REPORT, admit, checkedResult, retain };
