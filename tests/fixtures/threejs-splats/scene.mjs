import * as THREE from 'three';
import {decoderFailures, depthlessDefault, readbackFailures, rejects, removeDuringSort, textureLimit} from './guards.mjs';
import * as Spark from '@sparkjsdev/spark';
import * as Quarks from 'three.quarks';
import * as Postprocessing from 'postprocessing';
import {createSplatRuntime} from '/source/.engine/threejs/splats/splat-runtime.mjs';
import {createPostprocessingRuntime} from '/source/.engine/threejs/postprocessing/postprocessing-runtime.mjs';
import {createThreeQuarksRuntime} from '/source/.engine/threejs/particles/three-quarks-runtime.mjs';

const width = 320, height = 240;
const check = (condition, description) => { if (!condition) throw Error(description); };

async function asset(rgb) {
  // Synthetic SH0 data and admission references exercise the browser boundary.
  // Actual native package verification is performed by the separate host tests.
  const fields = 'x y z nx ny nz f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3'.split(' ');
  const header = new TextEncoder().encode(['ply','format binary_little_endian 1.0','element vertex 1',
    ...fields.map(key => 'property float ' + key),'end_header',''].join('\n'));
  const bytes = new Uint8Array(header.length + 4 * fields.length);
  bytes.set(header);
  const values = [0,0,0,0,0,0,...rgb.map(c => (c - .5) / .28209479),1.1,...Array(3).fill(Math.log(.17)),1,0,0,0];
  const data = new DataView(bytes.buffer);
  values.forEach((n, i) => data.setFloat32(header.length + i * 4, n, true));
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2,'0')).join('');
  const ref = path => ({path, sha256:'a'.repeat(64)});
  return {bytes, admission:{schemaVersion:'hephaera-threejs-splat-admission/v1', engine:'THREEJS',
    profile:'triposplat-ply-sh0/v1', gaussianCount:1, manifest:ref('synthetic/manifest.json'), package:ref('synthetic/package.json'),
    artifact:ref('synthetic/artifact.json'), payload:{path:'synthetic/object.ply',sha256:digest,bytes:bytes.length},
    reviewSubjectSha256:'b'.repeat(64), producer:{revision:'c'.repeat(40), buildSha256:'d'.repeat(64), resourceCatalogSha256:'e'.repeat(64)},
    reviews:{independent:ref('synthetic/independent.json'),modelBackend:ref('synthetic/model.json')}}};
}

export async function review() {
  const renderer = new THREE.WebGLRenderer({antialias:false, alpha:false, preserveDrawingBuffer:true});
  renderer.setSize(width, height);
  document.body.append(renderer.domElement);
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
  const backend = new URL(location.href).searchParams.get('backend');
  const software = /swiftshader|software|llvmpipe|softpipe|basic render|warp\b/i.test(gpu);
  check(gpu && (backend === 'swiftshader' ? /swiftshader/i.test(gpu) : !software), 'Requested ' + backend + ' WebGL2, observed ' + gpu);
  const identity = {backend, gpu, vendor:gl.getParameter(info.UNMASKED_VENDOR_WEBGL), webgl:gl.getParameter(gl.VERSION), width,height};
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0000ff);
  const camera = new THREE.PerspectiveCamera(45, width / height, .1, 20);
  camera.position.z = 4;
  const timer = new THREE.Timer();
  const limits = {maxInstances:2,maxBytes:8192,maxGaussians:4,maxPixels:width*height};
  const engineSelection = {effectiveEngine:'THREEJS',particles:{package:'three.quarks'},postprocessing:{backend:'PMNDRS_POSTPROCESSING'}};
  const host = {THREE,Spark,renderer,scene,timer,limits};
  const provoking = gl.getExtension('WEBGL_provoking_vertex');
  const verifyConvention = () => {
    if (provoking) check(gl.getParameter(provoking.PROVOKING_VERTEX_WEBGL) === provoking.LAST_VERTEX_CONVENTION_WEBGL, 'Host provoking-vertex convention changed');
  };
  if (provoking) provoking.provokingVertexWEBGL(provoking.LAST_VERTEX_CONVENTION_WEBGL);
  const runtime = createSplatRuntime(host);
  verifyConvention();
  const particles = createThreeQuarksRuntime({THREE,Quarks,renderer,scene,engineSelection});
  const composer = createPostprocessingRuntime({THREE,Postprocessing,renderer,scene,camera,engineSelection});
  const anchor = new THREE.Group();
  anchor.position.set(0,.85,0);
  scene.add(anchor);
  const emitter = particles.createEmitter({id:'marker',kind:'burst',count:1,capacity:1,
    lifetime:60,speed:0,size:.16,color:[1,0,1,.5],parent:anchor,space:'local'});
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(.8,.8),new THREE.MeshBasicMaterial({color:0xffff00}));
  const observations = {};
  const pause = () => new Promise(resolve => setTimeout(resolve, 20));
  function pixel(point, activeCamera=camera) {
    const ndc = new THREE.Vector3(...point).project(activeCamera);
    const buffer = new Uint8Array(4);
    gl.readPixels(Math.floor((ndc.x+1)*width/2),Math.floor((ndc.y+1)*height/2),1,1,gl.RGBA,gl.UNSIGNED_BYTE,buffer);
    return Array.from(buffer);
  }
  async function observe(name, probes, accept, activeCamera=camera) {
    const deadline = performance.now() + 4000;
    let samples;
    do {
      timer.update();
      const frameDelta = timer.getDelta(), elapsed = timer.getElapsed();
      const delta = Math.min(frameDelta, .1);
      particles.update(delta);
      scene.updateMatrixWorld(true);
      activeCamera.updateMatrixWorld(true);
      await runtime.update(activeCamera);
      check(frameDelta === timer.getDelta() && elapsed === timer.getElapsed(), 'Spark advanced the borrowed host clock');
      verifyConvention();
      if (activeCamera === camera) check(composer.render(delta), 'Composer did not render');
      else { renderer.clear(); renderer.render(scene,activeCamera); }
      verifyConvention();
      samples = probes.map(point => pixel(point,activeCamera));
      check(!gl.isContextLost() && gl.getError() === gl.NO_ERROR, 'WebGL error during ' + name);
      if (accept(...samples)) {
        observations[name] = samples;
        if (['separate','occluded'].includes(name)) {
          window.review.capture = name;
          while (window.review.capture && performance.now() < deadline) await pause();
          check(!window.review.capture, 'Browser capture timed out: ' + name);
        }
        return;
      }
      await pause();
    } while (performance.now() < deadline);
    throw Error(name + ' unexpected pixels: ' + JSON.stringify(samples));
  }
  const blue = ([r,g,b]) => r < 16 && g < 16 && b > 225;
  const red = ([r,g,b]) => r > 80 && r > g + 55 && b > 15;
  const green = ([r,g,b]) => g > 80 && g > r + 55 && b > 15;
  const left = [-.75,0,0], right = [.75,0,0], middle = [0,0,0];
  try {
    const a = await asset([1,0,0]), b = await asset([0,1,0]);
    const corrupt = a.bytes.slice();
    corrupt[corrupt.length - 1] ^= 1;
    const rejected = {corrupt:await rejects(() => runtime.add(a.admission, corrupt), /hash/i)};
    check(runtime.inspect().instances === 0, 'Corrupt input left a slot');
    rejected.camera = await rejects(() => runtime.update({}), /camera/i);
    composer.resize(width*2, height);
    rejected.dimensions = await rejects(() => runtime.update(camera), /pixel budget/i);
    composer.resize(width,height);
    const first = await runtime.add(a.admission,a.bytes);
    const second = await runtime.add(b.admission,b.bytes);
    rejected.capacity = await rejects(() => runtime.add(a.admission,a.bytes), /budget/i);
    first.object.position.set(...left);
    second.object.position.set(...right);
    await observe('separate', [left,right,middle,[0,.85,0]], (l,r,m,q) => red(l) && green(r) && blue(m) && q[0]>100 && q[1]<30 && q[2]>100);
    check(emitter.stats().particles === 1, 'Actual Quarks emitter did not produce a particle');
    plane.position.set(-.75,0,.45);
    scene.add(plane);
    await observe('occluded', [left,right], (l,r) => l[0]>220 && l[1]>220 && l[2]<16 && green(r));
    plane.removeFromParent();
    second.object.position.set(0,0,0);
    // With these pinned transparent batches the half-alpha particle draws over the
    // green Gaussian at either depth. Per-Gaussian sorting cannot interleave Quarks.
    const mixed = ([r,g,b]) => Math.abs(r-187)<8 && Math.abs(g-165)<8 && Math.abs(b-207)<8;
    for (const [name,z] of [['particleInFront',.5],['particleBehind',-.5]]) {
      anchor.position.set(0,0,z);
      await observe(name,[middle],mixed);
      const position = emitter.emitter.getWorldPosition(new THREE.Vector3());
      check(Math.abs(position.z-z)<1e-6, 'Particle emitter did not change depth');
    }
    anchor.position.set(0,.85,0);
    first.object.position.set(0,0,.35);
    second.object.position.set(0,0,-.35);
    await observe('redInFront',[middle], ([r,g]) => r>g+40 && g>15);
    first.object.position.z = -.35;
    second.object.position.z = .35;
    await observe('greenInFront',[middle], ([r,g]) => g>r+40 && r>15);
    const ortho = new THREE.OrthographicCamera(6,10,1.5,-1.5,.1,20);
    first.object.position.set(8,0,-2);
    second.object.position.set(7.8,0,-2.2);
    await observe('offAxisOrthoRedNear',[[7.9,0,-2]],([r,g]) => r>g+25 && g>25,ortho);
    first.object.position.z = -2.2;
    second.object.position.z = -2;
    await observe('offAxisOrthoGreenNear',[[7.9,0,-2]],([r,g]) => g>r+25 && r>25,ortho);
    first.object.position.set(0,0,-.35);
    second.object.position.set(0,0,.35);
    await observe('perspectiveRestored',[middle], ([r,g]) => g>r+40 && r>15);
    for (const [kind,w,depthBuffer,pattern] of [
      ['oversizedTarget',width*2,true,/pixel|budget|viewport|size/i],
      ['noDepthTarget',width,false,/depth/i]
    ]) {
      const target = new THREE.WebGLRenderTarget(w,height,{depthBuffer});
      try {
        renderer.setRenderTarget(target);
        renderer.render(scene,camera);
        rejected[kind] = runtime.inspect().drawBlock;
        check(pattern.test(rejected[kind]), 'Missing draw block for '+kind);
        const center = new Uint8Array(4);
        renderer.readRenderTargetPixels(target,w/2,height/2,1,1,center);
        check(blue(center),'Blocked target drew splats: '+center);
      } finally { renderer.setRenderTarget(null); target.dispose(); }
      await observe('recovered_'+kind,[middle], ([r,g]) => g>r+40 && r>15);
      check(runtime.inspect().drawBlock === null,'Corrected target retained draw block for '+kind);
    }
    const removal = await removeDuringSort({runtime,camera,handle:second,
      render:() => composer.render(.01),read:() => pixel(middle)});
    await observe('oneRemoved',[middle], value => red(value) && value[1]<16);
    first.dispose();
    await observe('allRemoved',[middle,left,right], (...c) => c.every(blue));
    await pause();
    await observe('allRemovedAgain',[middle,left,right], (...c) => c.every(blue));
    await runtime.dispose();
    await runtime.dispose();
    check(runtime.inspect().closed && runtime.inspect().instances === 0 && renderer.getContext() === gl && !gl.isContextLost(), 'Host context or ownership changed after disposal');
    check(composer.render(.01) && blue(pixel(middle)), 'Host composer failed after splat disposal');
    verifyConvention();
    const lowTextureLimit = await textureLimit(host);
    verifyConvention();
    const decoder = await decoderFailures(host,a);
    verifyConvention();
    const depthless = await depthlessDefault(a,limits);
    const readback = await readbackFailures(host,camera,a);
    const recreated = createSplatRuntime(host);
    try {
      const lost = new Promise(resolve => renderer.domElement.addEventListener('webglcontextlost', resolve, {once:true}));
      renderer.forceContextLoss();
      await lost;
      rejected.context = await rejects(() => recreated.update(camera), /context loss/i);
      check(gl.isContextLost() && recreated.inspect().contextLost, 'Context loss did not retire the runtime');
    } finally { await recreated.dispose(); }
    return {identity, scope:'Synthetic one-Gaussian SH0 PLY per instance on this desktop browser',observations,
      rejected,removal,decoder,readback,lowTextureLimit,depthless,provokingVertexChecked:Boolean(provoking),finalState:runtime.inspect(),quarksParticleCount:emitter.stats().particles};
  } finally {
    await runtime.dispose();
    composer.dispose();
    particles.dispose();
    plane.geometry.dispose(); plane.material.dispose();
    renderer.dispose();
  }
}
