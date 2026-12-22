'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./bubo-runtime.cjs');

const MOTION = 'model-to-animation/';
const BLENDER = MOTION + 'blender/';
const PERFORMANCE = 'model-to-performance/blender/';
const SHARED_READER = 'performance_glb.py';
const MORPH_AUTHORING = 'morph.py';

function verifyMotionInventory(resolve = runtime.resource) {
  function schema(name, version) {
    const value = runtime.json(resolve(MOTION + name));
    if (!value.$schema || !value.properties || (version !== undefined && value.properties.schemaVersion?.const !== version))
      throw new Error('Incomplete or mismatched motion schema: ' + name);
  }

  schema('manifest.schema.json');
  schema('recipe.schema.json', 1);
  schema('motion-package.schema.json', 'hephaera-motion-package/v1');
  resolve(MOTION + 'engines/threejs-motion.mjs');
  const inventoryPath = resolve(BLENDER + 'scripts.json');
  const inventory = runtime.json(inventoryPath);
  if (inventory.schemaVersion !== 1 || !inventory.files || typeof inventory.files !== 'object'
      || Array.isArray(inventory.files) || !Object.hasOwn(inventory.files, 'motion.py'))
    throw new Error('Motion script inventory is incomplete.');

  const expectedLocal = new Set();
  for (const [name, digest] of Object.entries(inventory.files)) {
    if (!/^[a-z][a-z0-9_]*\.py$/.test(name) || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error('Invalid audited motion script identity.');
    const source = name === SHARED_READER ? PERFORMANCE + name : BLENDER + name;
    if (runtime.hash(resolve(source)) !== digest) throw new Error('Changed audited motion script: ' + name);
    if (name !== SHARED_READER) expectedLocal.add(name);
  }

  const actual = fs.readdirSync(path.dirname(inventoryPath)).filter(name => name.endsWith('.py'));
  if (!expectedLocal.has(MORPH_AUTHORING) && actual.includes(MORPH_AUTHORING)) {
    // The performance bundle can audit this sibling before motion stages use it.
    const performance = runtime.json(resolve(PERFORMANCE + 'scripts.json'));
    const digest = runtime.hash(resolve(BLENDER + MORPH_AUTHORING));
    if (performance.schemaVersion !== 1 || performance.files?.['resources/' + BLENDER + MORPH_AUTHORING] !== digest)
      throw new Error('Motion directory contains an unaudited morph authoring helper.');
    expectedLocal.add(MORPH_AUTHORING);
  }
  if (actual.length !== expectedLocal.size || actual.some(name => !expectedLocal.has(name)))
    throw new Error('Motion script inventory does not cover the exact local Python bundle.');

  if (Object.hasOwn(inventory.files, SHARED_READER)) {
    schema('recipe-v2.schema.json', 2);
    schema('motion-package-v2.schema.json', 'hephaera-motion-package/v2');
  }
}

module.exports = { verifyMotionInventory };
