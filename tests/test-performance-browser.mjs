import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {withEdgeReview} from './lib/edge-review.cjs';

const args = process.argv.slice(2);
const softwareWebGl = args[0] === '--software';
if (softwareWebGl) args.shift();
const [nativeRoot, modulesRoot, evidenceRoot, candidateGlb, candidateBindings] = args;
if (!nativeRoot || !modulesRoot || !evidenceRoot || Boolean(candidateGlb) !== Boolean(candidateBindings)) {
  throw new Error('Usage: node tests/test-performance-browser.mjs [--software] BUBO_SOURCE THREE_NODE_MODULES NEW_EVIDENCE_DIRECTORY [BLENDER_GLB BINDINGS]');
}
const source = path.resolve(import.meta.dirname, '..');
const fixture = path.join(import.meta.dirname, 'fixtures/performance-browser');
const parent = path.resolve(evidenceRoot);
const assets = path.join(parent, 'assets');
const modules = path.resolve(modulesRoot);
const edge = path.resolve(process.env.HEPHAERA_EDGE_EXE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
fs.mkdirSync(parent);
fs.mkdirSync(assets);
const hashes = {};
for (const relative of [
  'resources/model-to-performance/engines/threejs-performance.mjs',
  'resources/model-to-performance/engines/performance-clock.mjs',
  'resources/model-to-performance/engines/performance-package.mjs',
  'resources/model-to-performance/engines/web-audio-performance.mjs', 'tests/performance-engine-fixture.mjs'
]) {
  const bytes = fs.readFileSync(path.resolve(nativeRoot, relative));
  hashes[relative] = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(assets, path.basename(relative)), bytes, {flag:'wx'});
}
const output = path.join(parent, 'browser');
if (candidateGlb) {
  const refs = {};
  for (const [name, input] of [['actor.glb', candidateGlb], ['bindings.json', candidateBindings]]) {
    const bytes = fs.readFileSync(path.resolve(input));
    hashes[name] = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(assets, name), bytes, {flag:'wx'});
    refs[name] = {path: name === 'actor.glb' ? 'performance.glb' : name, sha256: hashes[name], bytes: bytes.length};
  }
  const {rigFingerprint, clip, clock, channels} = JSON.parse(fs.readFileSync(path.resolve(candidateBindings)));
  const seal = Buffer.from(JSON.stringify({
    schemaVersion:'hephaera-performance-package/v1', rigFingerprint, clip, clock, channels,
    glb:refs['actor.glb'], bindings:refs['bindings.json'],
    audio:{assetId:'synthetic-silent-take', playableStart:'0', playableEnd:clock.length}
  }));
  hashes['package.json'] = createHash('sha256').update(seal).digest('hex');
  fs.writeFileSync(path.join(assets, 'package.json'), seal, {flag:'wx'});
}
const evidence = await withEdgeReview({edge, source, modules, fixture, assets, output, softwareWebGl}, async browser => {
  await browser.navigate(softwareWebGl ? 'index.html?backend=swiftshader' : 'index.html');
  const deadline = Date.now() + 60_000;
  let image;
  while (Date.now() < deadline) {
    const state = await browser.evaluate('window.performanceFixture');
    if (state?.error) throw new Error(state.error);
    if (state?.capture && !image) {
      image = await browser.capture('performance.png');
      await browser.evaluate('window.performanceFixture.capture = false');
    }
    if (state?.result && image) {
      const outputClock = await browser.evaluate('window.exercisePerformanceAudio()', {userGesture:true});
      let bakedActor;
      if (candidateGlb) {
        const runtime = await browser.evaluate(`window.exerciseBakedActor(${JSON.stringify(hashes['package.json'])})`, {userGesture:true});
        const closeUp = await browser.capture('blender-close-up.png');
        await browser.evaluate('window.useBakedGameplayCamera()');
        const gameplay = await browser.capture('blender-fixture-camera.png');
        bakedActor = {...runtime, closeUp, gameplay};
      }
      return {...state.result, outputClock, hashes, image, bakedActor};
    }
    await delay(100);
  }
  throw new Error('No physical render result before the fixture deadline.');
});
console.log(JSON.stringify(evidence, null, 2));
