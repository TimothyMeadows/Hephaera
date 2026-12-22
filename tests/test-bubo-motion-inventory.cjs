'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../commands/lib/bubo-host-adapter.cjs');
const { verifyMotionInventory } = require('../commands/lib/bubo-motion-inventory.cjs');
const runtime = require('../commands/lib/bubo-runtime.cjs');

const motion = 'model-to-animation/';
const blender = motion + 'blender/';
const performance = 'model-to-performance/blender/';
const fixtures = path.join(runtime.BASE, '.local', 'motion-inventory-tests');
fs.mkdirSync(fixtures, { recursive: true });
const project = fs.mkdtempSync(path.join(fixtures, 'p-'));
const put = (root, name, value) => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value) + '\n');
  return file;
};
const schema = version => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', properties: {schemaVersion: {const: version}} });
const catalog = new Map();
const resolve = name => {
  const file = path.join(project, name);
  assert.ok(catalog.has(name) && fs.existsSync(file) && runtime.hash(file) === catalog.get(name), 'Resource is outside the fixture audit: ' + name);
  return file;
};
const resource = (name, body) => {
  const file = put(project, name, body);
  catalog.set(name, runtime.hash(file));
  return catalog.get(name);
};

resource(motion + 'manifest.schema.json', schema(1));
resource(motion + 'recipe.schema.json', schema(1));
resource(motion + 'motion-package.schema.json', schema('hephaera-motion-package/v1'));
resource(motion + 'engines/threejs-motion.mjs', '// fixture adapter');
const motionScript = resource(blender + 'motion.py', '# fixture stage');
const v1 = {schemaVersion: 1, files: {'motion.py': motionScript}};
resource(blender + 'scripts.json', v1);
verifyMotionInventory(resolve);

const helper = resource(blender + 'morph.py', '# fixture typed owner');
const declared = {schemaVersion: 1, files: {['resources/' + blender + 'morph.py']: helper}};
resource(performance + 'scripts.json', declared);
verifyMotionInventory(resolve);
resource(performance + 'scripts.json', {schemaVersion: 1, files: {}});
assert.throws(() => verifyMotionInventory(resolve), /unaudited morph/);
resource(performance + 'scripts.json', declared);
const unexpected = put(project, blender + 'unexpected.py', '# improperly unlisted');
assert.throws(() => verifyMotionInventory(resolve), /exact local Python bundle/);
fs.unlinkSync(unexpected);
verifyMotionInventory(resolve);

const reader = resource(performance + 'performance_glb.py', '# fixture shared reader');
resource(blender + 'scripts.json', {schemaVersion: 1, files: { ...v1.files, 'morph.py': helper, 'performance_glb.py': reader }});
resource(motion + 'recipe-v2.schema.json', schema(2));
resource(motion + 'motion-package-v2.schema.json', schema('hephaera-motion-package/v2'));
verifyMotionInventory(resolve);
resource(performance + 'performance_glb.py', '# different but catalogued reader');
assert.throws(() => verifyMotionInventory(resolve), /Changed audited motion script/);
resource(performance + 'performance_glb.py', '# fixture shared reader');
const shadow = put(project, blender + 'performance_glb.py', '# improper local shadow');
assert.throws(() => verifyMotionInventory(resolve), /exact local Python bundle/);
fs.unlinkSync(shadow);
resource(motion + 'recipe-v2.schema.json', schema(1));
assert.throws(() => verifyMotionInventory(resolve), /mismatched motion schema/);
resource(motion + 'recipe-v2.schema.json', schema(2));
verifyMotionInventory(resolve);

put(project, 'STYLE.md', '# STYLE.md\n\nGenerated from Hephaera style templates:\n- CEL_SHADED_COMIC\n\nPrimary Hephaera art pipeline:\n- BLENDER\n\nAllowed Hephaera art pipelines:\n- BLENDER\n\n---\n\nA prompt override does not rewrite STYLE.md. Never switch or fall back silently.\n');
put(project, 'model.glb', 'Synthetic exact reference bytes.');
put(project, 'rights.json', {authorized: true, scope: 'host-only fixture'});
const options = host.parse(['--root', project, '--task', 'fixture', '--asset', 'actor', '--version', 'v1',
  '--actor', 'fixture-builder', '--recipe', 'recipe.json', '--model', 'model.glb', '--rights', 'rights.json']);
const info = {folder: path.join(project, '.hephaera', 'runtime', 'bubo', 'artifacts', 'bubo')};
for (const version of [1, 2]) {
  const recipe = put(project, 'recipe.json', { schemaVersion: version, profile: 'rigid', rig: { mode: 'preserve' },
    clips: version === 1 ? [] : [{channels: [{property: 'shapeKeyWeight', target: {node: 'Face', key: 'FaceKeys', shapeKey: 'WinkLeft'}}]}] });
  const result = host.contextFor('model-to-animation', 'init', options, info);
  assert.equal(result.context.references.find(item => item.path === 'recipe.json').sha256, runtime.hash(recipe));
  assert.equal(result.context.permissions.promotion, false);
  assert.equal(result.options.get('recipe'), 'recipe.json');
  assert.ok(!result.context.references.some(item => item.path.includes('FaceKeys')));
}

for (const directory of process.argv.slice(2)) {
  const root = path.join(path.resolve(directory), 'resources');
  const audit = runtime.json(path.join(root, 'catalog.json'));
  verifyMotionInventory(name => {
    const file = path.join(root, name);
    assert.equal(runtime.hash(file), audit.files['resources/' + name]);
    return file;
  });
  console.log('PASS exact Bubo resource inventory:', root);
}
console.log('PASS motion v1 and v2 host recipe references, exact local inventories and audited shared script closure');
