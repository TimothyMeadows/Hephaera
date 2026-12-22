'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');
const { CACHE, SHA, JSON_LIMIT, budgets, collect, collectPolicy, currentExpiry, equal, evidenceIdentity, fail, fields,
  observeAuthorizations, observeFiles, projectFile, readEvidence } = require('./performance-pipeline.cjs');
const { MEDIA_STATE, overlaps } = require('./performance-inference.cjs');
const { assertNoProtectedVoiceDigest } = require('./performance-voice-handoff.cjs');

const OPERATION = 'prepare-capture';
const SELECTION = 'bubo-performance-capture-selection/v1';
const CONSENT = 'bubo-performance-capture-preparation-consent/v1';
const NATIVE_RECEIPT = 'bubo-performance-prepared-capture/v1';
const HOST_RECEIPT = 'hephaera-performance-verified-capture-preparation/v1';
const DECODER = 'ffmpeg-rgb24-autorotate-letterbox-pts/v1';
const REQUEST_ID = /^perf-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MANAGED_CAPTURE = /^\.hephaera\/\.cache\/tasks\/[^/]+\/performance-capture(?:-staging|-host)?(?:\/|$)/i;
const Performer = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const Shot = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*$/;
const MB = 1024 * 1024, DOCUMENT_LIMIT = 2 * MB, ORIGINAL_LIMIT = 2048 * MB, RGB_LIMIT = 512 * MB + 4096;
const TIMESTAMP_LIMIT = 512 * 1024;

function locations(task) {
  const taskRoot = CACHE + '/tasks/' + task;
  return { task, taskRoot, output: taskRoot + '/performance-capture', staging: taskRoot + '/performance-capture-staging',
    host: taskRoot + '/performance-capture-host' };
}

function ownsPath(ref) {
  return typeof ref?.path === 'string' && MANAGED_CAPTURE.test(ref.path);
}

function mutable(root, selected, name) {
  return [selected.output, selected.staging, selected.host, MEDIA_STATE].some(scope => overlaps(root, scope, name));
}

function int64(value) {
  return typeof value === 'string' && /^(?:0|-?[1-9][0-9]{0,18})$/.test(value)
    && BigInt(value) >= -(2n ** 63n) && BigInt(value) < 2n ** 63n;
}

function checkedSelection(value, original, performer) {
  fields(value, ['schemaVersion', 'original', 'performer', 'videoStream', 'width', 'height', 'timebase', 'origin', 'offset', 'clock',
    'mirrored', 'frames'], [], 'capture performer selection');
  const { width, height, videoStream, timebase, clock } = value;
  if (value.schemaVersion !== SELECTION || !equal(value.original, original) || value.performer !== performer
      || !Number.isInteger(videoStream) || videoStream < 0 || videoStream > 63
      || ![width, height].every(side => Number.isInteger(side) && side >= 2 && side <= 4096)
      || !Array.isArray(value.frames) || value.frames.length < 1 || value.frames.length > 6000
      || width * height * 3 * value.frames.length > 512 * MB || typeof value.mirrored !== 'boolean')
    fail('Capture preparation needs one authorized performer and bounded RGB dimensions and video frames.');
  fields(timebase, ['numerator', 'denominator'], [], 'capture timestamp timebase');
  fields(clock, ['rate', 'length'], [], 'capture master clock');
  if (![timebase.numerator, timebase.denominator, clock.rate].every(rate => Number.isInteger(rate) && rate >= 1 && rate <= 1_000_000_000)
      || timebase.numerator > timebase.denominator || !int64(value.origin) || !int64(value.offset)
      || !int64(clock.length) || BigInt(clock.length) < 1n || BigInt(clock.length) > BigInt(clock.rate) * 3600n)
    fail('Capture preparation needs exact rational PTS and a bounded master clock.');
  const frames = value.frames.map(row => {
    fields(row, ['pts', 'shot', 'roi'], [], 'capture frame');
    const roi = row.roi;
    if (!int64(row.pts) || typeof row.shot !== 'string' || row.shot.length > 64 || !Shot.test(row.shot)
        || roi !== null && (!Array.isArray(roi) || roi.length !== 4 || roi.some(number => !Number.isFinite(number))
          || roi[0] < 0 || roi[1] < 0 || roi[2] > width || roi[3] > height || roi[2] - roi[0] < 2 || roi[3] - roi[1] < 2))
      fail('Every capture position needs a cut identity and exact in-raster ROI or explicit loss.');
    return row;
  }).sort((first, second) => BigInt(first.pts) < BigInt(second.pts) ? -1 : BigInt(first.pts) > BigInt(second.pts) ? 1 : 0);
  const cuts = new Set();
  const denominator = BigInt(timebase.denominator);
  const tickScale = BigInt(timebase.numerator) * BigInt(clock.rate);
  const origin = BigInt(value.origin), offset = BigInt(value.offset), end = BigInt(clock.length);
  const tickBound = 2n ** 63n;
  let priorTick = -1n;
  for (let index = 0; index < frames.length; index++) {
    const row = frames[index], previous = frames[index - 1];
    const position = (BigInt(row.pts) - origin) * tickScale;
    const rounded = position < 0n ? -((-position + denominator / 2n) / denominator) : (position + denominator / 2n) / denominator;
    const tick = rounded + offset;
    if (BigInt(row.pts) === tickBound - 1n || rounded < -tickBound || rounded >= tickBound || tick <= priorTick || tick >= end)
      fail('Capture PTS repeat, collapse or leave the playable clock.');
    priorTick = tick;
    if (row.shot !== previous?.shot && cuts.has(row.shot))
      fail('Capture positions cannot repeat or resume a closed shot.');
    cuts.add(row.shot);
  }
  if (!frames.some(row => row.roi !== null)) fail('The authorized capture contains no visible performer frames.');
  return { ...value, frames };
}

function checkedConsent(grant, selected, input, ffmpegSha256) {
  fields(grant, ['schemaVersion', 'task', 'purpose', 'scope', 'original', 'selection', 'performer', 'decoderSha256', 'expiresAt',
    'authorized'], [], 'capture preparation consent');
  if (grant.schemaVersion !== CONSENT || grant.task !== selected.task || grant.purpose !== 'model-to-performance'
      || grant.scope !== 'prepare-gnm-capture' || !equal(grant.original, input.original) || !equal(grant.selection, input.selection)
      || typeof grant.performer !== 'string' || !Performer.test(grant.performer)
      || typeof ffmpegSha256 !== 'string' || !SHA.test(ffmpegSha256) || grant.decoderSha256 !== ffmpegSha256
      || grant.authorized !== true || !currentExpiry(grant.expiresAt))
    fail('Current capture preparation consent must bind the exact clip, selected performer, ROI file and FFmpeg build.');
}

function decoderPath(decoder) {
  const executable = typeof decoder.path === 'string' ? runtime.native(decoder.path) : '';
  const binary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (!path.isAbsolute(executable) || !runtime.samePath(path.basename(executable), binary)) fail('Select an exact absolute FFmpeg executable.');
  if (typeof decoder.sha256 !== 'string' || !SHA.test(decoder.sha256)) fail('Select FFmpeg with an exact SHA-256.');
  runtime.syntax(executable);
  runtime.components(executable);
  return executable;
}

function verifyTool(root, selected, decoder) {
  const executable = decoderPath(decoder);
  if (runtime.within(root, executable)) {
    const relative = path.relative(root, executable).split(path.sep).join('/');
    if (mutable(root, selected, relative)) fail('The FFmpeg executable overlaps private or shared writable state.');
    evidenceIdentity(root, { path: relative, sha256: decoder.sha256 }, 512 * MB);
  } else {
    assertNoProtectedVoiceDigest(root, decoder.sha256);
    if (runtime.hash(executable, { singleLink: true, maximumBytes: 512 * MB }) !== decoder.sha256)
      fail('Selected FFmpeg executable changed.');
  }
  return { path: executable, sha256: decoder.sha256, kind: 'ffmpeg' };
}

function bindDecoder(root, selected, decoder) {
  const executable = decoderPath(decoder);
  const readIdentity = () => {
    runtime.components(executable);
    const stat = fs.lstatSync(executable, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1n) fail('Selected FFmpeg executable must remain a regular single-link file.');
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size, stat.mode];
  };
  const original = readIdentity();
  function verify() {
    if (readIdentity().some((value, index) => value !== original[index])) fail('Selected FFmpeg executable changed.');
  }
  const tool = verifyTool(root, selected, decoder);
  verify();
  return { tool, verify };
}

function requireDistinctVideoInputs(root, original, ...controls) {
  const clip = projectFile(root, original.path);
  const source = fs.lstatSync(clip, { bigint: true, throwIfNoEntry: false });
  for (const { file, sha256 } of controls) {
    if (runtime.samePath(file, clip) || sha256 === original.sha256)
      fail('Capture preparation controls must be distinct from the private original video.');
    const control = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (source?.ino && control?.ino === source.ino && control.dev === source.dev)
      fail('Capture preparation controls must be distinct from the private original video.');
  }
}

const controlFile = (root, ref) => ({ file: projectFile(root, ref?.path), sha256: ref?.sha256 });

function admit(root, selected, selectionPath, assertDispatchAuthority) {
  if (typeof selectionPath !== 'string' || path.posix.extname(selectionPath).toLowerCase() !== '.json')
    fail('Select a JSON capture preparation dispatch document.');
  const scope = new Map(), guarded = collect(root, scope);
  const inputs = observeFiles(root, 'Performance input changed:');
  const add = (value, kind, limit, discovered, options) => {
    if (mutable(root, selected, typeof value === 'string' ? value : value?.path))
      fail('Capture preparation inputs overlap private or shared writable state.');
    return guarded(value, kind, limit, discovered, options);
  };
  inputs.observe(selectionPath);
  const selection = add(selectionPath, 'input', JSON_LIMIT, true);
  const supplied = fields(readEvidence(root, selection), ['schemaVersion', 'original', 'captureSelection', 'authorization', 'ffmpeg', 'budgets'],
    ['engine'], 'capture preparation dispatch selection');
  if (supplied.schemaVersion !== 'hephaera-performance-prepare-capture-selection/v1') fail('Select a versioned capture preparation dispatch.');
  const bounds = budgets(supplied.budgets);
  if (bounds.timeoutSeconds > 900 || bounds.maxLogBytes < 1024 || bounds.maxLogBytes > 2 * MB)
    fail('Capture preparation needs a timeout of at most 900 seconds and a log budget between 1 KiB and 2 MiB.');
  if (bounds.maxPrivateBytes && process.platform !== 'win32') fail('A private-memory ceiling is unavailable for this capture decoder platform.');
  const decoder = fields(supplied.ffmpeg, ['path', 'sha256'], [], 'FFmpeg executable');
  const originalInput = fields(supplied.original, ['path', 'sha256'], [], 'capture original identity');
  if (typeof originalInput.path !== 'string' || !['.mp4', '.mov', '.mkv', '.webm'].includes(path.posix.extname(originalInput.path).toLowerCase())
      || typeof originalInput.sha256 !== 'string' || !SHA.test(originalInput.sha256))
    fail('Capture preparation requires an approved local video clip.');
  requireDistinctVideoInputs(root, originalInput, ...[selection, supplied.authorization, supplied.captureSelection].map(ref => controlFile(root, ref)),
    { file: decoderPath(decoder), sha256: decoder.sha256 });
  const rights = observeAuthorizations(root);
  rights.observe(supplied.authorization);
  const authorization = add(supplied.authorization, 'consent', 65536);
  const grant = readEvidence(root, authorization, 65536);
  checkedConsent(grant, selected, { original: supplied.original, selection: supplied.captureSelection }, decoder.sha256);
  rights.deadline(authorization, grant.expiresAt);
  inputs.observe(originalInput);
  inputs.observe(supplied.captureSelection);
  function verifyInputs() {
    assertDispatchAuthority?.();
    rights.verify();
    inputs.verify();
  }
  const authority = { assertReadAuthority: verifyInputs };
  const captureSelection = add(supplied.captureSelection, 'input', DOCUMENT_LIMIT, false, authority);
  const layout = checkedSelection(readEvidence(root, captureSelection, DOCUMENT_LIMIT, authority), supplied.original, grant.performer);
  const { tool, verify: verifyDecoder } = bindDecoder(root, selected, decoder);
  function verify() {
    verifyInputs();
    verifyDecoder();
  }
  const original = add(originalInput, 'input', ORIGINAL_LIMIT, false, { assertReadAuthority: verify });
  const policy = collectPolicy(root, selected.task, { engine: supplied.engine }, null, add);
  add(selected.taskRoot + '/TASK.md', 'policy', JSON_LIMIT, true);
  verify();
  return { selection, scope, bounds, policy, layout, revalidateRights: verify,
    tool, request: { original, selection: captureSelection, authorization, ffmpeg: tool.path } };
}

function readExact(fd, length, assertReadAuthority) {
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    assertReadAuthority();
    const count = fs.readSync(fd, bytes, offset, length - offset, offset);
    if (!count) fail('Prepared capture evidence is truncated.');
    offset += count;
  }
  return bytes;
}

function verifyRgb(root, rgb, layout, assertReadAuthority) {
  const { width, height, frames } = layout;
  // The admitted decoder writes a canonical NPY 1.0 header for tightly packed RGB24.
  const header = `{'descr': '|u1', 'fortran_order': False, 'shape': (${frames.length}, ${height}, ${width}, 3), }`;
  const padding = (64 - (10 + header.length + 1) % 64) % 64;
  const expected = Buffer.from(header + ' '.repeat(padding) + '\n', 'ascii');
  runtime.regularFile(projectFile(root, rgb.path), (fd, size) => {
    if (size !== 10 + expected.length + width * height * 3 * frames.length)
      fail('Prepared capture NPY RGB byte count differs from the approved layout.');
    const bytes = readExact(fd, 10 + expected.length, assertReadAuthority);
    if (!bytes.subarray(0, 8).equals(Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]))
        || bytes.readUInt16LE(8) !== expected.length || !bytes.subarray(10).equals(expected))
      fail('Prepared capture NPY dtype, order or shape differs from the approved RGB layout.');
  }, { singleLink: true, maximumBytes: RGB_LIMIT, assertReadAuthority });
}

function verifyTimestamps(root, trace, layout, assertReadAuthority) {
  const { frames, timebase, width, height } = layout;
  const positions = new Set(frames.map(frame => frame.pts));
  const rate = timebase.numerator + '/' + timebase.denominator;
  const rasterBytes = String(width * height * 3);
  runtime.regularFile(projectFile(root, trace.path), (fd, size) => {
    const rows = readExact(fd, size, assertReadAuthority).toString('latin1').split('\n');
    if (rows.pop() !== '' || rows.length !== frames.length) fail('Raw decoded capture timestamps do not cover the approved PTS.');
    for (const [index, row] of rows.entries()) {
      const fields = row.split(' ');
      if (fields.length !== 5 || fields[0] !== String(index) || fields[1] !== String(index)
          || fields[3] !== rate || fields[4] !== rasterBytes || !positions.delete(fields[2]))
        fail('Raw decoded capture timestamps differ from the approved PTS, timebase or RGB layout.');
    }
  }, { singleLink: true, maximumBytes: TIMESTAMP_LIMIT, assertReadAuthority });
}

function verifyResult(root, selected, requestId, input, layout, decoderSha256, data, request, contextSha256, runtimeBuildSha256, add,
  assertReadAuthority) {
  fields(data, ['operation', 'stage', 'rgb', 'timeline', 'evidence'], [], 'prepared capture result');
  const attempt = selected.output + '/attempts/' + requestId;
  const outputs = observeFiles(root, 'Prepared capture output changed during verification:');
  function verifyAuthority() {
    assertReadAuthority();
    outputs.verify();
  }
  const authority = { assertReadAuthority: verifyAuthority };
  const collectOutput = (file, kind, limit) => {
    outputs.observe(file);
    return add(file, kind, limit, false, authority);
  };
  const exact = (file, name, limit) => {
    if (file?.path !== attempt + '/' + name) fail('Capture preparation evidence escaped its reserved attempt.');
    return collectOutput(file, 'review', limit);
  };
  if (data.operation !== OPERATION || data.stage !== 'prepared-capture') fail('Native capture result does not describe clip preparation.');
  const evidence = exact(data.evidence, 'completed.json', JSON_LIMIT);
  const result = fields(readEvidence(root, evidence, JSON_LIMIT, authority), ['schemaVersion', 'claimed', 'original', 'selection', 'authorization', 'performer',
    'videoStream', 'clock', 'width', 'height', 'decoderSha256', 'decoderProfile', 'frameCount', 'rgb', 'timeline', 'nativeTimeline',
    'audioExtracted'], [], 'native capture preparation receipt');
  if (result.schemaVersion !== NATIVE_RECEIPT || result.decoderProfile !== DECODER || result.decoderSha256 !== decoderSha256
      || result.audioExtracted !== false || result.frameCount !== layout.frames.length
      || !['original', 'selection', 'authorization'].every(key => equal(result[key], input[key]))
      || !['performer', 'videoStream', 'clock', 'width', 'height'].every(key => equal(result[key], layout[key]))
      || !equal(result.rgb, data.rgb) || !equal(result.timeline, data.timeline))
    fail('Native capture evidence does not bind the authorized clip, decoder, layout and outputs.');
  const claim = exact(result.claimed, 'request-receipt.json', JSON_LIMIT);
  const claimed = fields(readEvidence(root, claim, JSON_LIMIT, authority), ['request', 'task', 'original', 'selection', 'authorization', 'decoderSha256',
    'hostContextSha256', 'runtimeBuildSha256'], [], 'native capture request receipt');
  if (!equal(claimed.request, request) || claimed.task !== selected.task || claimed.decoderSha256 !== decoderSha256
      || claimed.hostContextSha256 !== contextSha256 || claimed.runtimeBuildSha256 !== runtimeBuildSha256
      || !['original', 'selection', 'authorization'].every(key => equal(claimed[key], input[key])))
    fail('Native capture preparation claim differs from its exact protected dispatch.');
  const trace = exact(result.nativeTimeline, 'decoded-timestamps.txt', TIMESTAMP_LIMIT);
  verifyTimestamps(root, trace, layout, verifyAuthority);
  if (data.rgb?.path !== attempt + '/capture.npy' || data.timeline?.path !== attempt + '/timeline.json')
    fail('Capture RGB or timeline escaped its reserved attempt.');
  const rgb = collectOutput(data.rgb, 'input', RGB_LIMIT);
  verifyRgb(root, rgb, layout, verifyAuthority);
  const timeline = collectOutput(data.timeline, 'input', DOCUMENT_LIMIT);
  const observed = readEvidence(root, timeline, DOCUMENT_LIMIT, authority);
  const expected = { schemaVersion: 'bubo-gnm-prepared-timeline/v1', timebase: layout.timebase, origin: layout.origin,
    offset: layout.offset, mirrored: layout.mirrored, frames: layout.frames };
  if (!equal(observed, expected)) fail('Native capture timeline differs from the authorized PTS, cut and ROI layout.');
  verifyAuthority();
  return { ...data, rgb, timeline, evidence };
}

function handoffPath(selected, requestId) {
  return selected.host + '/dispatch/' + requestId + '/verified-preparation.json';
}

function ownsHandoffPath(task, ref) {
  const prefix = locations(task).host + '/dispatch/', suffix = '/verified-preparation.json';
  return typeof ref?.path === 'string' && ref.path.startsWith(prefix) && ref.path.endsWith(suffix)
    && REQUEST_ID.test(ref.path.slice(prefix.length, -suffix.length));
}

function receive(root, task, ref, receipt, capture, clock, pinned, add, rights) {
  const selected = locations(task);
  fields(receipt, ['schemaVersion', 'task', 'requestId', 'pinned', 'runtimeBuildSha256', 'request', 'context', 'result'], [],
    'retained capture preparation');
  if (receipt.schemaVersion !== HOST_RECEIPT || receipt.task !== task || !REQUEST_ID.test(receipt.requestId || '')
      || ref.path !== handoffPath(selected, receipt.requestId) || !equal(receipt.pinned, pinned) || !SHA.test(receipt.runtimeBuildSha256 || ''))
    fail('Use the exact task-owned capture preparation from the current Bubo revision.');
  const dispatch = selected.host + '/dispatch/' + receipt.requestId;
  const contexts = dispatch + '/bubo-host/', contextPath = receipt.context?.path;
  if (receipt.request?.path !== dispatch + '/request.json'
      || typeof contextPath !== 'string' || !contextPath.startsWith(contexts)
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/host-context\.json$/.test(contextPath.slice(contexts.length)))
    fail('The retained capture preparation points outside its original protected dispatch.');
  const inputs = observeFiles(root, 'Retained capture preparation input changed:');
  for (const input of [ref, receipt.request, receipt.context]) inputs.observe(input);
  function verify() {
    rights.verify();
    inputs.verify();
  }
  const authority = { assertReadAuthority: verify };
  const request = add(receipt.request, 'review', JSON_LIMIT, false, authority);
  const context = add(receipt.context, 'review', JSON_LIMIT, false, authority);
  const packet = fields(readEvidence(root, request, JSON_LIMIT, authority), ['schemaVersion', 'requestId', 'operation', 'prepareCapture'], [], 'capture request');
  if (packet.schemaVersion !== 'bubo-performance-request/v1' || packet.requestId !== receipt.requestId || packet.operation !== OPERATION)
    fail('The retained capture request does not identify a successful preparation operation.');
  const input = fields(packet.prepareCapture, ['original', 'selection', 'authorization', 'ffmpeg'], [], 'registered capture request');
  const host = readEvidence(root, context, JSON_LIMIT, authority);
  const tool = Array.isArray(host.tools) && host.tools.find(value => value.path === input.ffmpeg && value.kind === 'ffmpeg');
  if (host.schemaVersion !== 'bubo-host-context/v1' || host.projectRoot !== root || host.task !== task || host.roots?.state !== selected.output
      || host.roots.staging !== selected.staging || host.roots.mediaState !== undefined || !tool
      || !equal(host.permissions, { provisioning: false, promotion: false })
      || !Array.isArray(host.references) || ![request, input.original, input.selection, input.authorization].every(file =>
        host.references.some(item => item.path === file.path && item.sha256 === file.sha256
          && item.kind === (file === input.authorization ? 'consent' : 'input')))) fail('Capture preparation context differs from its protected inputs.');
  requireDistinctVideoInputs(root, input.original, controlFile(root, input.authorization), controlFile(root, input.selection));
  rights.observe(input.authorization);
  const authorization = add(input.authorization, 'consent', 65536);
  const grant = readEvidence(root, authorization, 65536);
  checkedConsent(grant, selected, input, tool.sha256);
  rights.deadline(authorization, grant.expiresAt);
  inputs.observe(input.original);
  inputs.observe(input.selection);
  const selection = add(input.selection, 'input', DOCUMENT_LIMIT, false, authority);
  const layout = checkedSelection(readEvidence(root, selection, DOCUMENT_LIMIT, authority), input.original, grant.performer);
  if (!equal(input.original, capture.original) || layout.performer !== capture.performer || !equal(layout.clock, clock)
      || !equal(receipt.result?.rgb, capture.rgb) || !equal(receipt.result?.timeline, capture.timeline))
    fail('Prepared capture does not bind the exact consented source, selected person, clock and prepared pair.');
  add(input.original, 'input', ORIGINAL_LIMIT, false, authority);
  verify();
  verifyResult(root, selected, receipt.requestId, input, layout, tool.sha256, receipt.result, request, context.sha256,
    receipt.runtimeBuildSha256, add, verify);
  verify();
  return grant.expiresAt;
}

module.exports = { OPERATION, SELECTION, HOST_RECEIPT, locations, ownsPath, ownsHandoffPath, admit, verifyTool, verifyResult, handoffPath, receive };
