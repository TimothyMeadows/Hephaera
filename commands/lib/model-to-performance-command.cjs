'use strict';

const path = require('node:path');
const adapter = require('./bubo-performance-adapter.cjs');
const pipeline = require('./performance-pipeline.cjs');
const voice = require('./performance-voice-handoff.cjs');
const release = require('./performance-release.cjs');
const runtime = require('./bubo-runtime.cjs');

const manifestOperations = [
  'inspect', 'prepare-rig', 'compose', 'export',
  'validate', 'verify-package', 'status'
];
const grammar = new Map([
  ['init', { required: ['root', 'task', 'asset', 'version', 'actor', 'brief'], optional: ['parent-manifest'] }],
  ['doctor', { required: ['root'], optional: ['brief', 'manifest'] }],
  ['setup', { required: ['root'], optional: ['brief', 'task', 'selection', 'bundle'] }],
  ['speech', { required: ['root', 'task', 'purpose', 'selection'] }],
  ['prepare-rig-copy', { required: ['root', 'task', 'selection'] }],
  ['poses', { required: ['root', 'task', 'selection'] }],
  ['prepare-capture', { required: ['root', 'task', 'selection'] }],
  ['capture', { required: ['root', 'task', 'selection'] }],
  ['stream', { required: ['root', 'task', 'selection'], optional: ['profile'] }],
  ['bake', { required: ['root', 'manifest'], optional: ['rig-review'] }],
  ['calibrate', { required: ['root', 'manifest', 'calibration'] }],
  ['contact-qa', { required: ['root', 'manifest', 'probes'] }],
  ['contact-timing', { required: ['root', 'manifest', 'measurement', 'annotations'] }],
  ['review', { required: ['root', 'manifest'], optional: ['kind', 'runtime-evidence'] }],
  ['provision', { required: ['root', 'task', 'selection'], optional: ['execute', 'bundle'] }],
  ['record', { required: ['root', 'manifest', 'kind', 'reviewer', 'evidence'] }],
  ['promote', { required: ['root', 'manifest', 'destination', 'authorization'] }],
  ['admit-voice', { required: ['root', 'task', 'purpose', 'selection'] }],
  ...manifestOperations.map(operation => [operation, { required: ['root', 'manifest'] }])
]);

function help() {
  return [
    'model-to-performance <operation> [unique --option value arguments]',
    'doctor --root ROOT [--brief BRIEF | --manifest MANIFEST]',
    'setup --root ROOT [--brief BRIEF] (read-only dependency plan)',
    'setup --root ROOT --task ID --selection REGISTRATION_JSON (verify existing offline inventory)',
    'setup --root ROOT --task ID --bundle --selection BUNDLE_JSON (plan installation from a local bundle)',
    'init --root ROOT --task ID --asset ID --version ID --actor ID --brief BRIEF [--parent-manifest MANIFEST]',
    'prepare-rig-copy --root ROOT --task ID --selection RIG_COPY_JSON (pre-init editable working copy)',
    'speech --root ROOT --task ID --purpose PURPOSE --selection SPEECH_JSON (local pre-init source)',
    'prepare-capture --root ROOT --task ID --selection CAPTURE_JSON (private authorized CPU decode)',
    'poses|capture --root ROOT --task ID --selection GNM_JSON (local pre-init source)',
    'stream --root ROOT --task ID --selection BUFFERED_JSON (explicit prepared local playback)',
    'stream --root ROOT --task ID --selection LIVE_JSON --profile audio2face-3d-regression (opt-in local incremental inference)',
    manifestOperations.join('|') + ' --root ROOT --manifest MANIFEST',
    'calibrate --root ROOT --manifest MANIFEST --calibration PLAN (private rig diagnosis)',
    'bake --root ROOT --manifest MANIFEST [--rig-review REVIEW]',
    'contact-qa --root ROOT --manifest MANIFEST --probes CALIBRATED_JSON (private measurement)',
    'contact-timing --root ROOT --manifest MANIFEST --measurement CONTACT_QA_RESULT --annotations VISUAL_EVENTS_JSON',
    'review --root ROOT --manifest MANIFEST [--kind inputs|rig|performance | --runtime-evidence RUNTIME_JSON]',
    'admit-voice --root ROOT --task ID --purpose PURPOSE --selection AUDIO_SELECTION_JSON (read-only)',
    'provision --root ROOT --task ID --selection REGISTRATION_JSON [--execute] (record an authorized local registration)',
    'provision --root ROOT --task ID --bundle --selection BUNDLE_JSON [--execute] (install an authorized local bundle)',
    'record --root ROOT --manifest MANIFEST --kind KIND --reviewer ID --evidence FILE',
    'promote --root ROOT --manifest MANIFEST --destination PATH --authorization FILE',
    'Operations require current versioned host admission and a verified native capability. Provider setup, native inference and promotion may be unavailable in the recorded revision.'
  ].join('\n');
}

function parse(values) {
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) pipeline.fail('Expected string command arguments.');
  const [operation, ...args] = values;
  if (!operation || ['help', '-h', '--help'].includes(operation) || args.includes('--help') || args.includes('-h')) return { operation: 'help', options: {} };
  const contract = grammar.get(operation);
  if (!contract) pipeline.fail('Unknown model-to-performance operation; use --help.');
  const options = {}, allowed = new Set([...contract.required, ...(contract.optional || [])]);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index], key = flag.slice(2);
    if (!/^--[a-z][a-z-]*$/.test(flag) || !allowed.has(key) || Object.hasOwn(options, key))
      pipeline.fail('Unknown, duplicate or protected performance option: ' + flag);
    if (key === 'execute' || key === 'bundle') { options[key] = true; continue; }
    const value = args[++index];
    if (!value || value.startsWith('--')) pipeline.fail('Missing value for ' + flag + '.');
    options[key] = value;
  }
  for (const key of contract.required) if (!Object.hasOwn(options, key)) pipeline.fail('Explicit --' + key + ' is required.');
  if (options.brief && options.manifest) pipeline.fail('Select a brief or manifest for diagnostics.');
  if (operation === 'review' && options.kind && (!['inputs', 'rig', 'performance'].includes(options.kind)
      || options['runtime-evidence'])) pipeline.fail('Select one input, rig, performance or runtime review.');
  if (operation === 'setup' && (Boolean(options.task) !== Boolean(options.selection) || options.brief && options.selection
      || options.bundle && !options.selection))
    pipeline.fail('Choose a brief or use --task and --selection together for offline setup. --bundle requires a bundle selection.');
  return { operation, options };
}

async function run(values, native = adapter) {
  const { operation, options } = parse(values);
  if (operation === 'help') return help();
  if (native === adapter) assertCommandRoot(options.root);
  if (operation === 'admit-voice') {
    const root = pipeline.rootDirectory(options.root), task = pipeline.ident(options.task, 'task');
    const taskPolicy = pipeline.CACHE + '/tasks/' + task + '/TASK.md';
    pipeline.protectProducerMetadata(root, taskPolicy);
    pipeline.evidenceIdentity(root, taskPolicy, pipeline.JSON_LIMIT, true);
    pipeline.protectProducerMetadata(root, options.selection);
    const selected = pipeline.readEvidence(root, options.selection);
    const { references, ...handoff } = voice.admit(root, task, options.purpose, selected, undefined,
      pipeline.dialogueMetadataGuard(root, selected.output));
    return handoff;
  }
  if (['review', 'record', 'promote'].includes(operation)) return release.run(operation, options, native);
  return native.run(operation, options);
}

function assertCommandRoot(value, installed = runtime.BASE, fixture = process.env.HEPHAERA_PROJECT_ROOT) {
  const root = pipeline.rootDirectory(value), mount = path.basename(installed), parent = path.dirname(installed);
  if (mount === '.hephaera') {
    if (!runtime.samePath(root, parent)) pipeline.fail('Explicit --root must match the installed Hephaera project root.');
    if (fixture && !runtime.samePath(pipeline.rootDirectory(fixture), parent))
      pipeline.fail('HEPHAERA_PROJECT_ROOT must match the installed Hephaera project root.');
    return;
  }
  let sourceRoot = null, parentRoot = null;
  try { sourceRoot = pipeline.rootDirectory(runtime.git(installed, ['rev-parse', '--show-toplevel'])); } catch {}
  try { parentRoot = runtime.git(parent, ['rev-parse', '--show-toplevel']); } catch {}
  if (mount.startsWith('.') || parentRoot || !sourceRoot || !runtime.samePath(sourceRoot, installed))
    pipeline.fail('Use the direct project installation at <project-root>/.hephaera.');
  if (!runtime.samePath(root, fixture ? pipeline.rootDirectory(fixture) : sourceRoot))
    pipeline.fail('Explicit --root must match the maintainer checkout or its HEPHAERA_PROJECT_ROOT fixture.');
}

module.exports = { assertCommandRoot, help, parse, run };
if (require.main === module) run(process.argv.slice(2)).then(result => {
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
}).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
