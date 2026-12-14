export const VERIFIED_VERSIONS = Object.freeze({three: '0.182.0', spark: '2.4.0'});

const owners = new WeakMap();
const sha256 = /^[a-f0-9]{64}$/;
const decodedStride = 14;
const ceilings = Object.freeze({
  maxInstances: 16, maxBytes: 128 * 1024 * 1024, maxGaussians: 1_500_000, maxPixels: 4096 * 2160
});

function limitsFor(input) {
  const limits = {};
  for (const [name, ceiling] of Object.entries(ceilings)) {
    const value = input?.[name];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
      throw new Error(`Splat ${name} requires an integer between 1 and ${ceiling}.`);
    limits[name] = value;
  }
  return limits;
}

function contextFor(renderer) {
  const canvas = renderer.domElement;
  const WebGL2 = canvas?.ownerDocument?.defaultView?.WebGL2RenderingContext ?? globalThis.WebGL2RenderingContext;
  const gl = renderer.getContext();
  if (typeof WebGL2 !== 'function' || !(gl instanceof WebGL2) || gl.isContextLost())
    throw new Error('Splat rendering requires a live WebGL2 context.');
  return gl;
}

function reference(value) {
  return typeof value?.path === 'string' && value.path.length > 0 && sha256.test(value.sha256);
}

function payloadFrom(admission, bytes) {
  const {payload, gaussianCount, producer, reviews} = admission ?? {};
  if (admission?.schemaVersion !== 'hephaera-threejs-splat-admission/v1' || admission.engine !== 'THREEJS'
      || admission.profile !== 'triposplat-ply-sh0/v1'
      || ![admission.manifest, admission.package, admission.artifact, payload, reviews?.independent,
        reviews?.modelBackend].every(reference)
      || !/^[a-f0-9]{40}$/.test(producer?.revision) || !sha256.test(producer?.buildSha256)
      || !sha256.test(producer?.resourceCatalogSha256) || !sha256.test(admission.reviewSubjectSha256))
    throw new Error('An admitted Three.js Gaussian package and its current review records are required.');
  if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(gaussianCount) || gaussianCount < 1
      || !payload.path.endsWith('.ply') || payload.bytes !== bytes.byteLength)
    throw new Error('Splat payload length or format differs from its admission.');
  return {sha256: payload.sha256, bytes: payload.bytes, gaussianCount};
}

function bounded(operation, signal, timeout, label) {
  return new Promise((resolve, reject) => {
    const stopped = () => finish(reject, signal.reason);
    const deadline = setTimeout(() => finish(reject, new Error(`${label} timed out.`)), timeout);
    function finish(settle, value) {
      clearTimeout(deadline);
      signal.removeEventListener('abort', stopped);
      settle(value);
    }
    signal.addEventListener('abort', stopped, {once: true});
    operation.then(value => finish(resolve, value), error => finish(reject, error));
    if (signal.aborted) stopped();
  });
}

async function decodePly(entry, original, signal, timeout) {
  const worker = new Worker(new URL('./splat-ply-worker.mjs', import.meta.url), {type: 'module'});
  try {
    const pending = new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => {
        if (data?.error) reject(new Error(data.error));
        else resolve(data?.decoded);
      };
      worker.onerror = event => {
        event.preventDefault();
        reject(new Error('Local splat decoder worker failed.'));
      };
      worker.onmessageerror = () => reject(new Error('Invalid response from local splat decoder worker.'));
      const bytes = new Uint8Array(original);
      worker.postMessage({bytes, gaussianCount: entry.gaussianCount, sha256: entry.sha256}, [bytes.buffer]);
    });
    const decoded = await bounded(pending, signal, timeout, 'Local splat decoder');
    if (!(decoded instanceof Float32Array) || decoded.length !== entry.gaussianCount * decodedStride)
      throw new Error('Local splat decoder returned an unexpected payload.');
    return decoded;
  } finally {
    worker.terminate();
  }
}

function pack(THREE, Spark, values, count) {
  const packed = new Spark.PackedSplats({maxSplats: count});
  const position = new THREE.Vector3(), scale = new THREE.Vector3();
  const rotation = new THREE.Quaternion(), color = new THREE.Color();
  try {
    for (let offset = 0; offset < values.length; offset += decodedStride) {
      position.fromArray(values, offset);
      scale.fromArray(values, offset + 3);
      rotation.fromArray(values, offset + 6);
      color.fromArray(values, offset + 11);
      packed.pushSplat(position, scale, rotation, values[offset + 10], color);
    }
    return packed;
  } catch (error) {
    packed.dispose();
    throw error;
  }
}

function verifyPixels(width, height, textureSize, limits) {
  if (width < 1 || height < 1 || width > textureSize || height > textureSize || width * height > limits.maxPixels)
    throw new Error('The drawing buffer or render target exceeds the splat device pixel budget.');
}

function verifyDevice(THREE, renderer, gl, textureSize, limits) {
  if (contextFor(renderer) !== gl || renderer.xr?.isPresenting
      || renderer.outputColorSpace !== THREE.SRGBColorSpace || renderer.toneMapping !== THREE.NoToneMapping)
    throw new Error('The host WebGL2 renderer must retain its admitted non-XR LDR profile.');
  verifyPixels(gl.drawingBufferWidth, gl.drawingBufferHeight, textureSize, limits);
}

export function createSplatRuntime({THREE, Spark, renderer, scene, timer, limits: requested, operationTimeoutMs = 15000}) {
  if (THREE?.REVISION !== '182' || !(renderer instanceof THREE.WebGLRenderer) || !(scene instanceof THREE.Scene)
      || !(timer instanceof THREE.Timer) || typeof Spark?.SplatMesh !== 'function'
      || !(Spark?.SparkRenderer?.prototype instanceof THREE.Mesh)
      || !(Spark?.SplatGenerator?.prototype instanceof THREE.Object3D)
      || !(Spark.SplatMesh?.prototype instanceof Spark.SplatGenerator) || typeof Spark.PackedSplats !== 'function'
      || typeof Spark.SparkRenderer.prototype.readbackDepth !== 'function')
    throw new Error('Supply the pinned Spark module and the existing Three.js renderer, scene and timer.');
  if (owners.has(renderer) || owners.has(scene))
    throw new Error('Only one Spark runtime may own this renderer or scene.');
  if (!globalThis.crypto?.subtle || typeof Worker !== 'function' || typeof WebAssembly !== 'object')
    throw new Error('Splat loading requires a secure browser context with Web Crypto, workers and WebAssembly.');
  if (!Number.isInteger(operationTimeoutMs) || operationTimeoutMs < 50 || operationTimeoutMs > 60000)
    throw new Error('Splat operation timeout must be between 50 and 60000 milliseconds.');

  const limits = limitsFor(requested);
  const gl = contextFor(renderer);
  const textureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (textureSize < 4096) throw new Error('Spark requires a 4096-wide ordering texture.');
  verifyDevice(THREE, renderer, gl, textureSize, limits);
  const pendingReadbacks = new Set();
  class SceneSplatRenderer extends Spark.SparkRenderer {
    async readbackDepth(options) {
      requireReady();
      // Keep the borrowed context until Spark's actual Three.js pixel readback retires.
      const readback = super.readbackDepth(options);
      pendingReadbacks.add(readback);
      try { return await readback; } finally { pendingReadbacks.delete(readback); }
    }

    onBeforeRender(drawRenderer, drawScene, camera) {
      try {
        requireReady();
        if (drawRenderer !== renderer || drawScene !== scene || camera !== preparedCamera)
          throw new Error('Draw requires the borrowed renderer, scene and prepared camera.');
        const target = renderer.getRenderTarget();
        if (target) verifyPixels(target.width, target.height, textureSize, limits);
        const [, , width, height] = gl.getParameter(gl.VIEWPORT);
        verifyPixels(width, height, textureSize, limits);
        if (gl.getParameter(gl.DEPTH_BITS) === 0) throw new Error('Splat compositing requires a depth attachment.');
      } catch (error) {
        // Leave the rest of the host draw and Three.js render stack intact.
        drawBlock = error.message;
        this.geometry.instanceCount = 0;
        return;
      }
      drawBlock = null;
      super.onBeforeRender(drawRenderer, drawScene, camera);
    }
  }
  const clockView = {update() {}, getElapsed: () => timer.getElapsed(), getDelta: () => timer.getDelta()};
  const extension = gl.getExtension('WEBGL_provoking_vertex');
  const convention = extension && gl.getParameter(extension.PROVOKING_VERTEX_WEBGL);
  let spark;
  try {
    spark = new SceneSplatRenderer({
      renderer, timer: clockView, autoUpdate: false, sortRadial: false,
      enableLod: false, enableDriveLod: false, enableLodFetching: false
    });
  } finally {
    if (extension) extension.provokingVertexWEBGL(convention);
  }
  spark.visible = false;
  const lifetime = new AbortController();
  const instances = new Set();
  const loading = new Set();
  let activeBytes = 0;
  let activeGaussians = 0;
  let contextualLoss = false;
  let closing = false;
  let frame;
  let rendererWork;
  let shutdown;
  let preparedCamera;
  let sceneRevision = 0;
  let drawBlock = null;
  function loseContext() {
    contextualLoss = true;
    spark.visible = false;
    lifetime.abort(new Error('Splat runtime requires recreation after context loss.'));
  }
  function verifyScene() {
    const owned = new Set([...instances].map(entry => entry.object));
    scene.traverse(object => {
      if (object !== spark && (object instanceof Spark.SparkRenderer
          || object instanceof Spark.SplatGenerator && !owned.has(object)))
        throw new Error('The bounded scene cannot include a Spark renderer or generator from outside this runtime.');
    });
  }
  try { verifyScene(); } catch (error) { spark.dispose(); throw error; }
  renderer.domElement.addEventListener('webglcontextlost', loseContext);
  owners.set(renderer, spark);
  owners.set(scene, spark);
  scene.add(spark);

  function requireReady() {
    if (closing || contextualLoss) throw new Error('Splat runtime is closed or requires recreation after context loss.');
    verifyDevice(THREE, renderer, gl, textureSize, limits);
  }

  function release(entry) {
    if (!instances.delete(entry)) return;
    if (entry.group) {
      sceneRevision += 1;
      spark.visible = false;
    }
    entry.group?.removeFromParent();
    entry.object?.removeFromParent();
    if (entry.object) entry.object.dispose();
    else entry.packed?.dispose();
    activeBytes -= entry.bytes;
    activeGaussians -= entry.gaussianCount;
    if (!closing && entry.group) spark.clearSplats();
  }

  async function decode(entry, original) {
    try {
      const values = await decodePly(entry, original, lifetime.signal, operationTimeoutMs);
      requireReady();
      entry.packed = pack(THREE, Spark, values, entry.gaussianCount);
      entry.object = new Spark.SplatMesh({
        splats: entry.packed,
        lod: false, enableLod: false, editable: false, raycastable: false
      });
      await entry.object.initialized;
      requireReady();
      if (entry.object.numSplats !== entry.gaussianCount)
        throw new Error('Spark decoded an unexpected number of Gaussians.');
      const object = new THREE.Group();
      object.add(entry.object);
      scene.add(object);
      entry.group = object;
      sceneRevision += 1;
      return Object.freeze({object, dispose: () => release(entry)});
    } catch (error) {
      release(entry);
      throw error;
    }
  }

  async function add(admission, bytes) {
    requireReady();
    const entry = payloadFrom(admission, bytes);
    if (instances.size >= limits.maxInstances || activeBytes + entry.bytes > limits.maxBytes
        || activeGaussians + entry.gaussianCount > limits.maxGaussians)
      throw new Error('Adding this splat would exceed the configured instance, input byte or Gaussian budget.');
    instances.add(entry);
    activeBytes += entry.bytes;
    activeGaussians += entry.gaussianCount;
    const task = decode(entry, bytes);
    loading.add(task);
    try { return await task; } finally { loading.delete(task); }
  }

  async function update(camera) {
    if (frame) throw new Error('Await the previous splat update before submitting another frame.');
    spark.visible = false;
    try {
      requireReady();
      if (!(camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera))
        throw new Error('Splat update requires one host perspective or orthographic camera.');
      verifyScene();
      const revision = sceneRevision;
      rendererWork = spark.update({scene, camera});
      frame = bounded(rendererWork, lifetime.signal, operationTimeoutMs, 'Spark sort');
      try { await frame; } catch (error) {
        // Spark can leave sorting latched after a readback or worker failure.
        void dispose();
        throw error;
      }
      requireReady();
      if (revision !== sceneRevision) throw new Error('Splat scene changed during the frame. Update again before drawing.');
      preparedCamera = camera;
      spark.visible = true;
    } finally {
      frame = undefined;
      if (!closing) rendererWork = undefined;
    }
  }

  function dispose() {
    if (shutdown) return shutdown;
    closing = true;
    lifetime.abort(new Error('Splat runtime closed while an operation was pending.'));
    spark.removeFromParent();
    renderer.domElement.removeEventListener('webglcontextlost', loseContext);
    for (const entry of instances) entry.group?.removeFromParent();
    const pending = [rendererWork, ...loading];
    shutdown = (async () => {
      await Promise.allSettled(pendingReadbacks);
      spark.dispose();
      await Promise.allSettled(pending);
      for (const entry of instances) release(entry);
      owners.delete(renderer);
      owners.delete(scene);
    })();
    return shutdown;
  }

  return Object.freeze({
    add, update, dispose,
    inspect: () => ({instances: instances.size, loading: loading.size, bytes: activeBytes,
      gaussians: activeGaussians, contextLost: contextualLoss, closed: closing, drawBlock, limits: {...limits}})
  });
}
