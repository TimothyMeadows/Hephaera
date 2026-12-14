import * as THREE from 'three';
import * as Spark from '@sparkjsdev/spark';
import {createSplatRuntime} from '/source/.engine/threejs/splats/splat-runtime.mjs';

const check = (condition, message) => { if (!condition) throw Error(message); };
export async function rejects(operation, pattern) {
  try { await operation(); }
  catch (error) {
    check(pattern.test(error.message), 'Unexpected rejection: ' + error.message);
    return error.message;
  }
  throw Error('Expected rejection: ' + pattern);
}

async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Fixture deadline: ' + label)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

// Delay delivery of a real sort reply after the GPU depth readback and worker computation.
export async function removeDuringSort({runtime,camera,handle,render,read}) {
  const send = Worker.prototype.postMessage;
  const held = Promise.withResolvers();
  let worker, prior, release;
  Worker.prototype.postMessage = function(message, ...args) {
    if (!worker && message?.name === 'sortSplats32') {
      worker = this;
      prior = worker.onmessage;
      worker.onmessage = function(event) {
        if (event.data?.id !== message.id) return prior.call(this,event);
        release = () => prior.call(this,event);
        held.resolve();
      };
    }
    return send.call(this,message,...args);
  };
  try {
    const result = runtime.update(camera).then(() => ({ok:true}), error => ({error:error.message}));
    await bounded(held.promise,'hold sort reply');
    handle.dispose();
    release();
    release = null;
    const verdict = await bounded(result,'in-flight sort invalidation');
    check(verdict.error && /chang|invalid|remov|supersed|stale/i.test(verdict.error), 'Removed instance must invalidate this frame: '+JSON.stringify(verdict));
    render();
    const pixel = read();
    check(pixel[1] < 16,'Removed green splat reappeared before a new update: '+pixel);
    return {error:verdict.error,pixel};
  } finally {
    if (worker) worker.onmessage = prior;
    release?.();
    Worker.prototype.postMessage = send;
  }
}

// Dedicated fault injection. The main render probes use the unmodified browser Worker.
export async function decoderFailures(host, asset) {
  const results = {};
  for (const fault of ['startupError','silentTimeout','disposeWhileSilent']) {
    const Original = globalThis.Worker, posted = Promise.withResolvers();
    const source = fault === 'startupError' ? 'throw Error("injected decoder startup error");' : 'self.onmessage = () => {};';
    const blob = URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
    let started = 0, terminated = 0;
    globalThis.Worker = class extends Original {
      constructor(url,options) {
        const intercept = new URL(url,location.href).pathname.endsWith('/splat-ply-worker.mjs');
        super(intercept ? blob : url,options);
        this.injected = intercept;
        if (intercept) {
          started++;
          this.addEventListener('error', e => e.preventDefault());
        }
      }
      postMessage(...args) {
        super.postMessage(...args);
        if (this.injected) posted.resolve();
      }
      terminate() {
        if (this.injected) { terminated++; this.injected = false; }
        super.terminate();
      }
    };
    let runtime;
    try {
      const operationTimeoutMs = fault === 'silentTimeout' ? 120 : 30000;
      runtime = createSplatRuntime({...host,operationTimeoutMs});
      const outcome = runtime.add(asset.admission,asset.bytes).then(() => ({ok:true}),error => ({error:error.message}));
      await bounded(posted.promise,'decoder request '+fault);
      if (fault === 'disposeWhileSilent') await bounded(runtime.dispose(),'dispose blocked decoder');
      const result = await bounded(outcome,fault);
      check(result.error,'Faulted worker loaded successfully: '+fault);
      if (fault === 'silentTimeout') check(/time|deadline/i.test(result.error),'Expected decoder deadline: '+result.error);
      const state = runtime.inspect();
      check(started === 1 && terminated === 1 && state.loading === 0 && state.instances === 0 && state.bytes === 0 && state.gaussians === 0,'Decoder resources survived '+fault);
      results[fault] = {...result,started,terminated};
    } finally {
      try { if (runtime) await bounded(runtime.dispose(),'release worker fixture'); }
      finally { globalThis.Worker = Original; URL.revokeObjectURL(blob); }
    }
  }
  return results;
}

export async function readbackFailures(host, camera, asset) {
  const renderer = host.renderer, read = renderer.readRenderTargetPixelsAsync;
  const results = {};
  for (const fault of ['disposeDuringRead','failedRead']) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const runtime = createSplatRuntime(host);
    let replacement;
    try {
      await runtime.add(asset.admission,asset.bytes);
      renderer.readRenderTargetPixelsAsync = async function(...args) {
        const pixels = read.apply(this,args);
        started.resolve();
        const [value] = await Promise.all([pixels,release.promise]);
        if (fault === 'failedRead') throw Error('Injected Spark depth readback failure');
        return value;
      };
      const updated = runtime.update(camera).then(() => null,error => error.message);
      await bounded(started.promise,'Spark GPU readback start');
      if (fault === 'disposeDuringRead') {
        let disposed = false;
        const disposing = runtime.dispose().then(() => { disposed = true; });
        results.canceledUpdate = await bounded(updated,'cancel update while GPU readback is pending');
        await new Promise(resolve => setTimeout(resolve,30));
        check(results.canceledUpdate && !disposed,'Disposal finished before GPU readback settled');
        results.ownership = await rejects(() => {
          replacement = createSplatRuntime({...host,scene:new THREE.Scene()});
        },/own|renderer/i);
        release.resolve();
        await bounded(disposing,'drain held GPU readback');
      } else {
        release.resolve();
        results.readFailure = await bounded(updated,'failed GPU readback');
        check(/Injected Spark depth readback failure/.test(results.readFailure),'Spark did not surface failed readback');
        results.retired = await rejects(() => runtime.update(camera),/closed|retir|recreat|fail/i);
        check(runtime.inspect().closed,'Failed sort did not retire its runtime');
        await bounded(runtime.dispose(),'drain failed GPU readback');
      }
      renderer.readRenderTargetPixelsAsync = read;
      replacement = createSplatRuntime(host);
      await replacement.add(asset.admission,asset.bytes);
      await bounded(replacement.update(camera),'replacement GPU sort after '+fault);
      renderer.render(host.scene,camera);
      const gl = renderer.getContext(), center = new Uint8Array(4);
      gl.readPixels(gl.drawingBufferWidth/2,gl.drawingBufferHeight/2,1,1,gl.RGBA,gl.UNSIGNED_BYTE,center);
      check(center[0]>80 && center[1]<16,'Replacement did not draw red after '+fault+': '+center);
      results[fault] = Array.from(center);
    } finally {
      release.resolve();
      renderer.readRenderTargetPixelsAsync = read;
      await replacement?.dispose();
      await runtime.dispose();
    }
  }
  return results;
}

export async function textureLimit(host) {
  // Simulate the reported limit only. No assertion here describes a physical 2048-only adapter.
  const gl = host.renderer.getContext(), get = gl.getParameter;
  gl.getParameter = function(value) { return value === gl.MAX_TEXTURE_SIZE ? 2048 : get.call(this,value); };
  try {
    return await rejects(() => createSplatRuntime(host),/texture|4096/i);
  } finally { gl.getParameter = get; }
}

export async function depthlessDefault(asset, limits) {
  const renderer = new THREE.WebGLRenderer({depth:false, antialias:false, preserveDrawingBuffer:true});
  renderer.setSize(64,64);
  const gl = renderer.getContext();
  check(gl.getContextAttributes().depth === false,'Depthless default framebuffer requested');
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(45,1,.1,20), timer = new THREE.Timer();
  camera.position.z = 4;
  const target = new THREE.WebGLRenderTarget(64,64,{depthBuffer:true});
  let runtime;
  try {
    runtime = createSplatRuntime({THREE,Spark,scene,renderer,timer,limits});
    await runtime.add(asset.admission,asset.bytes);
    camera.updateMatrixWorld();
    scene.updateMatrixWorld(true);
    await runtime.update(camera);
    renderer.render(scene,camera);
    const failure = runtime.inspect().drawBlock;
    check(/depth/i.test(failure),'Depthless default framebuffer did not block the draw');
    const skipped = new Uint8Array(4);
    gl.readPixels(32,32,1,1,gl.RGBA,gl.UNSIGNED_BYTE,skipped);
    check(skipped[0] === 0,'Depthless default framebuffer drew the red splat');
    renderer.setRenderTarget(target);
    await runtime.update(camera);
    renderer.render(scene,camera);
    check(runtime.inspect().drawBlock === null,'Depth-backed target retained draw block');
    const rgba = new Uint8Array(4);
    renderer.readRenderTargetPixels(target,32,32,1,1,rgba);
    check(rgba[0] > 64 && rgba[1] < 16,'Depth-backed target did not recover on a depthless canvas: '+rgba);
    return {failure,recoveredPixel:Array.from(rgba)};
  } finally {
    renderer.setRenderTarget(null);
    await runtime?.dispose();
    target.dispose();
    renderer.dispose();
  }
}
