import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {withEdgeReview} from '../../tests/lib/edge-review.cjs';
import {createProps} from './props.mjs';

const fixture = import.meta.dirname, source = path.resolve(fixture,'../..');
const installed = path.join(source,'tests/fixtures/threejs-splats');
const modules = path.join(installed,'node_modules');
const versions = {three:'0.182.0','@sparkjsdev/spark':'2.4.0','three.quarks':'0.17.1','quarks.core':'0.17.1',postprocessing:'6.39.5'};
const read = file => fs.readFileSync(file);
const json = file => JSON.parse(read(file));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const write = (file,value) => fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
for (const [name,version] of Object.entries(versions)) assert.equal(json(path.join(modules,name,'package.json')).version,version);
const profiles = json(path.join(fixture,'profiles.json'));
const scope = 'Original deterministic synthetic SH0 Gaussian PLY renderer benchmark with fixture-only admission references. No TripoSplat inference or native asset approval.';
const evidence = path.join(source,'.hephaera/.cache/tasks/triposplat-acceptance/evidence',new Date().toISOString().replace(/[:.]/g,'-'));
const edge = path.resolve(process.env.HEPHAERA_EDGE_EXE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const git = (...args) => execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
const files = ['examples/triposplat-acceptance/run.mjs','examples/triposplat-acceptance/props.mjs','examples/triposplat-acceptance/profiles.json',
  'examples/triposplat-acceptance/scene.mjs','examples/triposplat-acceptance/scene.html','tests/lib/edge-review.cjs',
  'tests/fixtures/threejs-splats/package-lock.json','.engine/threejs/splats/splat-runtime.mjs','.engine/threejs/splats/splat-ply-worker.mjs',
  '.engine/threejs/particles/three-quarks-runtime.mjs','.engine/threejs/postprocessing/postprocessing-runtime.mjs'];
const inputs = Object.fromEntries(files.map(file=>[file,hash(read(path.join(source,file)))]));
const boundary = git('rev-parse','97ae4f4^{commit}');
for (const file of files.filter(f=>f.startsWith('.engine/'))) {
  assert.equal(git('hash-object',file),git('rev-parse',boundary+':'+file),'Runtime differs from boundary 4: '+file);
}
const dirs = new Map(), trials = [];
fs.mkdirSync(evidence,{recursive:true});
console.log('Benchmark evidence directory',evidence);
for (const profile of profiles.profiles) {
  const dir = path.join(evidence,'input-'+profile.id);
  fs.mkdirSync(dir); dirs.set(profile.id,dir);
  const assets = createProps(profile.gaussiansPerObject).map(({id,bytes}) => {
    const filename=id+'.ply', digest=hash(bytes);
    fs.writeFileSync(path.join(dir,filename),bytes,{flag:'wx'});
    // Synthetic references exist solely to exercise the browser boundary.
    const ref = name => ({path:'fixture-only/'+name,sha256:hash('fixture-only/'+name)});
    const admission = {schemaVersion:'hephaera-threejs-splat-admission/v1',engine:'THREEJS',profile:'triposplat-ply-sh0/v1',
      gaussianCount:profile.gaussiansPerObject,manifest:ref('manifest'),package:ref('package'),artifact:ref('artifact'),
      payload:{path:'fixture-only/'+filename,sha256:digest,bytes:bytes.length},reviewSubjectSha256:ref('review').sha256,
      producer:{revision:'0'.repeat(40),buildSha256:ref('build').sha256,resourceCatalogSha256:ref('catalog').sha256},
      reviews:{independent:ref('independent'),modelBackend:ref('model')}};
    return {id,filename,admission};
  });
  assert.deepEqual(assets.map(a=>a.id),['beacon','planter']);
  write(path.join(dir,'input.json'),{scope,profile,assets});
}
for (let trial=1;trial<=profiles.trials;trial++) for (const profile of profiles.profiles) {
  const directory=profile.id+'-'+trial, output=path.join(evidence,directory);
  const result = await withEdgeReview({edge,source,modules,fixture,assets:dirs.get(profile.id),output,sparkWorkers:true},async browser=>{
    await browser.navigate('scene.html?trial='+trial);
    const captures=[];
    const deadline=Date.now()+150_000;
    while (Date.now()<deadline) {
      const state=await browser.evaluate('window.review');
      if (state?.error) throw Error(state.error);
      if (state?.capture) {
        assert.ok(['mixed','beacon','planter'].includes(state.capture));
        const url=await browser.evaluate('document.querySelector("canvas").toDataURL("image/png")');
        const bytes=Buffer.from(url.split(',')[1],'base64'), name=state.capture+'.png';
        fs.writeFileSync(path.join(output,name),bytes,{flag:'wx'});
        captures.push({path:name,bytes:bytes.length,sha256:hash(bytes)});
        await browser.evaluate('window.review.capture=null');
      }
      if (state?.result) return {...state.result,captures};
      await sleep(75);
    }
    throw Error('Benchmark browser deadline exceeded: '+directory);
  });
  assert.equal(result.timings.frames.length,profiles.frames);
  const cleanup=json(path.join(output,'cleanup.json'));
  assert.ok(cleanup.completed && cleanup.retired,'Incomplete browser disposal');
  assert.equal(result.captures.length,trial===1?3:0);
  const receipt={profile:profile.id,trial,directory,resultSha256:hash(read(path.join(output,'browser-result.json'))),
    cleanupSha256:hash(read(path.join(output,'cleanup.json'))),captures:result.captures};
  trials.push(receipt);
  console.log(directory,'load',Math.round(result.timings.loadMs),'ms, first visible',Math.round(result.timings.firstVisibleMs),'ms');
}
const all=trials.map(t=>json(path.join(evidence,t.directory,'browser-result.json')));
assert.equal(new Set(all.map(b=>JSON.stringify(b.result.identity))).size,1,'Physical target changed');
assert.equal(new Set(all.map(b=>b.version.product)).size,1,'Browser version changed');
write(path.join(evidence,'benchmark.json'),{schemaVersion:'hephaera-triposplat-example-benchmark/v1',scope,boundary,head:git('rev-parse','HEAD'),
  profiles,inputs,environment:{platform:os.platform(),release:os.release(),architecture:os.arch(),cpu:os.cpus()[0].model,
  node:process.version,versions,edgeSha256:hash(read(edge)),browser:all[0].version.product,gpu:all[0].result.identity.gpu},
  timingsScope:'Fresh Edge process and browser profile for each trial, interleaved compact then dense. Clock starts after ES module and fixture manifest load, before WebGL context creation. Sequential PLY fetch and runtime.add include hash, decode and packing. First frame includes GPU completion. Subsequent 24 fixed-camera samples include matrices, particle and awaited splat update, composer submission, gl.finish and one-pixel readback. Synchronous completion timings include CPU and driver overhead; no display refresh or browser compositor timing.',trials});
console.log('Complete:',path.join(evidence,'benchmark.json'));
