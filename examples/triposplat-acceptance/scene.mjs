import * as THREE from 'three';
import * as Spark from '@sparkjsdev/spark';
import * as Quarks from 'three.quarks';
import * as Postprocessing from 'postprocessing';
import {createSplatRuntime} from '/source/.engine/threejs/splats/splat-runtime.mjs';
import {createPostprocessingRuntime} from '/source/.engine/threejs/postprocessing/postprocessing-runtime.mjs';
import {createThreeQuarksRuntime} from '/source/.engine/threejs/particles/three-quarks-runtime.mjs';

function check(condition, message) { if (!condition) throw Error(message); }
async function json(url) {
  const response = await fetch(url);
  check(response.ok,'Unavailable benchmark input '+url);
  return response.json();
}

export async function run() {
  const {width,height,camera:orbit,frames} = await json('./profiles.json');
  const {profile,assets,scope} = await json('/assets/input.json');
  const trial = Number(new URL(location.href).searchParams.get('trial'));
  const start = performance.now();
  const renderer = new THREE.WebGLRenderer({antialias:false,alpha:false,preserveDrawingBuffer:true});
  renderer.setSize(width,height);
  document.body.append(renderer.domElement);
  const gl = renderer.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
  check(gpu && !/swiftshader|software|llvmpipe|softpipe|basic render|warp\b/i.test(gpu),'Physical WebGL2 required: '+gpu);
  const identity = {gpu,vendor:gl.getParameter(info.UNMASKED_VENDOR_WEBGL),webgl:gl.getParameter(gl.VERSION),width,height};
  const scene = new THREE.Scene(), timer = new THREE.Timer();
  scene.background = new THREE.Color(0x182432);
  const camera = new THREE.PerspectiveCamera(orbit.fov,width/height,.1,30);
  const engineSelection = {effectiveEngine:'THREEJS',particles:{package:'three.quarks'},postprocessing:{backend:'PMNDRS_POSTPROCESSING'}};
  const limits = {maxInstances:2,maxBytes:assets.reduce((sum,a)=>sum+a.admission.payload.bytes,0),maxGaussians:2*profile.gaussiansPerObject,maxPixels:width*height};
  const runtime = createSplatRuntime({THREE,Spark,scene,renderer,timer,limits});
  const particles = createThreeQuarksRuntime({THREE,Quarks,renderer,scene,engineSelection});
  const composer = createPostprocessingRuntime({THREE,Postprocessing,renderer,scene,camera,engineSelection});
  const solids = [];
  function box(size,position,color) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size),new THREE.MeshBasicMaterial({color}));
    mesh.position.set(...position);
    solids.push(mesh); scene.add(mesh); return mesh;
  }
  box([5,.11,2.15],[0,-.68,.08],0x344756);
  box([4.85,.055,.04],[0,-.70,1.16],0x92b0bd);
  // A narrow foreground rail crosses both props at their bases.
  const rail = box([2.9,.06,.06],[0,-.39,.57],0xcc9859);
  const anchor = new THREE.Group();
  anchor.position.set(.32,.06,.43);
  scene.add(anchor);
  const emitter = particles.createEmitter({id:'marker',kind:'burst',count:1,capacity:1,lifetime:60,speed:0,size:.09,color:[1,.6,.1,1],parent:anchor,space:'local'});
  const initEnd = performance.now();
  const pixels = new Uint8Array(4);
  const perObjectLoadMs = [], loaded = [], inputs = [];
  const timings = {initializationMs:initEnd-start,perObjectLoadMs,frames:[]};
  const ids = assets.map(a=>a.id);
  const readFrame = () => {
    const bytes = new Uint8Array(width*height*4);
    gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
    return bytes;
  };
  function project(x,y,z) {
    const p = new THREE.Vector3(x,y,z).project(camera);
    return [Math.floor((p.x+1)*width/2),Math.floor((p.y+1)*height/2)];
  }
  function sample(image,position) {
    const [x,y] = project(...position), offset = 4*(y*width+x);
    return [...image.subarray(offset,offset+4)];
  }
  function difference(a,b,lo,hi) {
    let changed = 0;
    for (let y=0; y<height; y++) for (let x=lo; x<hi; x++) {
      const i=(y*width+x)*4;
      if (Math.max(...[0,1,2].map(c=>Math.abs(a[i+c]-b[i+c])))>16) changed++;
    }
    return changed;
  }
  async function draw(angle) {
    const begin = performance.now();
    camera.position.set(Math.sin(angle)*orbit.radius,orbit.height,Math.cos(angle)*orbit.radius);
    camera.lookAt(0,orbit.targetY,0); camera.updateMatrixWorld(); scene.updateMatrixWorld(true);
    timer.update(); particles.update(1/60);
    await runtime.update(camera);
    const updated = performance.now();
    check(composer.render(1/60),'Composer did not draw');
    const submitted = performance.now();
    gl.finish();
    gl.readPixels(width/2,height/2,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    const end = performance.now();
    check(!gl.isContextLost() && gl.getError()===gl.NO_ERROR && !runtime.inspect().drawBlock,'Incomplete WebGL frame');
    return {angle,updateMs:updated-begin,renderSubmitMs:submitted-updated,gpuDrainMs:end-submitted,frameMs:end-begin};
  }
  async function capture(name) {
    if (trial !== 1) return;
    window.review.capture = name;
    while (window.review.capture) await new Promise(resolve=>setTimeout(resolve,25));
  }
  let observations, resources;
  try {
    const loadStart = performance.now();
    for (const [i,a] of assets.entries()) {
      const t = performance.now(), response = await fetch('/assets/'+a.filename);
      check(response.ok,'PLY request failed');
      const bytes = new Uint8Array(await response.arrayBuffer()), fetched = performance.now();
      const h = await runtime.add(a.admission,bytes);
      h.object.position.x = i===0 ? -.95 : .95;
      loaded.push(h); inputs.push(bytes);
      perObjectLoadMs.push({id:a.id,fetchMs:fetched-t,admitDecodePackMs:performance.now()-fetched});
    }
    timings.loadMs = performance.now()-loadStart;
    timings.firstFrame = await draw(0);
    timings.firstVisibleMs = performance.now()-start;
    const firstPixels = readFrame();
    const firstRail = sample(firstPixels,[-.95,-.39,.60]);
    const particle = sample(firstPixels,[anchor.position.x,anchor.position.y,anchor.position.z]);
    for (let i=0;i<frames;i++) {
      const angle = orbit.azimuthRadians*Math.sin(2*Math.PI*(i+1)/frames);
      timings.frames.push(await draw(angle));
    }
    await draw(0); await capture('mixed');
    resources = {limits,active:runtime.inspect(),three:{...renderer.info.memory},programs:renderer.info.programs.length,
      maxTextureSize:gl.getParameter(gl.MAX_TEXTURE_SIZE),particleCount:emitter.stats().particles};
    check(resources.active.instances===2 && resources.active.gaussians===limits.maxGaussians && resources.particleCount===1,'Unexpected mixed-scene inventory');
    rail.visible=false; await draw(0);
    const unoccluded = sample(readFrame(),[-.95,-.39,.60]);
    check(firstRail.some((c,i)=>Math.abs(c-unoccluded[i])>24),'Foreground rail failed occlusion probe');
    rail.visible=true;
    loaded[1].dispose(); await draw(0); await capture(ids[0]);
    const leftOnly = readFrame();
    loaded[0].dispose(); await draw(0);
    const baseline = readFrame();
    const right = await runtime.add(assets[1].admission,inputs[1]); loaded.push(right);
    right.object.position.x=.95; await draw(0); await capture(ids[1]);
    const rightOnly = readFrame();
    const leftChanged = difference(firstPixels,rightOnly,0,width/2);
    const rightChanged = difference(firstPixels,leftOnly,width/2,width);
    const firstAgainstBaseline = difference(firstPixels,baseline,0,width);
    check(leftChanged>180 && rightChanged>180 && firstAgainstBaseline>500,'First-frame object visibility failed');
    observations = {visiblePixelsLeft:leftChanged,visiblePixelsRight:rightChanged,firstAgainstBaseline,rail:firstRail,withoutRail:unoccluded,particle};
  } finally {
    for (const h of loaded) h.dispose();
    await runtime.dispose(); composer.dispose(); particles.dispose();
    for (const mesh of solids) {mesh.geometry.dispose();mesh.material.dispose();}
    renderer.dispose();
  }
  const disposal = runtime.inspect();
  check(disposal.closed && disposal.instances===0 && disposal.gaussians===0 && disposal.bytes===0,'Incomplete splat disposal');
  return {scope,profile,trial,identity,assets:assets.map(a=>({id:a.id,...a.admission.payload})),timings,resources,observations,disposal};
}
