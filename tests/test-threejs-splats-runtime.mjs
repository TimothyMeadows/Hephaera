import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {withEdgeReview} from './lib/edge-review.cjs';

const {values: flags} = parseArgs({options:{software:{type:'boolean'},output:{type:'string'}}});
const source = path.resolve(import.meta.dirname, '..');
const fixture = path.join(import.meta.dirname, 'fixtures/threejs-splats');
const modules = path.join(fixture, 'node_modules');
const versions = {'@sparkjsdev/spark':'2.4.0', three:'0.182.0', 'three.quarks':'0.17.1', 'quarks.core':'0.17.1', postprocessing:'6.39.5'};
for (const [name, expected] of Object.entries(versions)) {
  assert.equal(JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'))).version, expected);
}
const edge = path.resolve(process.env.HEPHAERA_EDGE_EXE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const evidenceRoot = path.join(source, '.hephaera/.cache/tasks/unfinished-pr-work/evidence');
const output = flags.output ? path.resolve(source, flags.output) : path.join(evidenceRoot, 'splats-' + new Date().toISOString().replace(/[:.]/g, '-'));
const relative = path.relative(evidenceRoot, output);
assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Use a fresh output folder below the task evidence directory');
console.log('Browser evidence directory', output);
const result = await withEdgeReview({edge, source, modules, fixture, assets:fixture, output, sparkWorkers:true, sparkSoftware:flags.software}, async browser => {
  await browser.navigate('scene.html?backend=' + (flags.software ? 'swiftshader' : 'physical'));
  const captures = [];
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const status = await browser.evaluate('window.review');
    if (status?.error) throw Error(status.error);
    if (status?.capture) {
      assert.ok(['separate','occluded'].includes(status.capture));
      captures.push(await browser.capture(status.capture + '.png'));
      await browser.evaluate('window.review.capture = null');
    }
    if (status?.result) return {...status.result, versions, captures};
    await sleep(100);
  }
  throw Error('Timed out waiting for Gaussian browser verification');
});
console.log(JSON.stringify(result, null, 2));
