export const VERIFIED_VERSIONS = Object.freeze({three: '0.182.0', spark: '2.4.0'});

const owners = new WeakMap();
const sha256 = /^[a-f0-9]{64}$/;
const plyProperties = new Set([
  'x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'
]);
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

// Check the allocation envelope before handing the trusted host's bytes to Spark.
function verifyPlyEnvelope(bytes, gaussianCount) {
  const header = new TextDecoder().decode(bytes.subarray(0, 64 * 1024));
  const end = /(?:^|\n)end_header\r?\n/.exec(header);
  if (!end) throw new Error('Splat PLY header exceeds its receiving bound or is incomplete.');
  const offset = end.index + end[0].length;
  const lines = header.slice(0, offset).trimEnd().split(/\r?\n/);
  const [magic, format, ...declarations] = lines;
  const layout = declarations.slice(0, -1).filter(line => !line.startsWith('comment '));
  const vertex = /^element +vertex +([0-9]+)$/.exec(layout.shift() ?? '');
  const properties = layout.map(line => /^property +(float|float32) +([a-z0-9_]+)$/.exec(line)?.[2]);
  if (magic !== 'ply' || format !== 'format binary_little_endian 1.0' || /[^\x20-\x7e\r\n]/.test(header.slice(0, offset))
      || Number(vertex?.[1]) !== gaussianCount || properties.length !== plyProperties.size
      || new Set(properties).size !== plyProperties.size || properties.some(name => !plyProperties.has(name))
      || bytes.byteLength !== offset + gaussianCount * properties.length * Float32Array.BYTES_PER_ELEMENT)
    throw new Error('Splat PLY layout or Gaussian count differs from its admitted SH0 profile.');
}

function verifyDevice(THREE, renderer, gl, limits) {
  if (contextFor(renderer) !== gl || renderer.xr?.isPresenting
      || renderer.outputColorSpace !== THREE.SRGBColorSpace || renderer.toneMapping !== THREE.NoToneMapping)
    throw new Error('The host WebGL2 renderer must retain its admitted non-XR LDR profile.');
  const {drawingBufferWidth: width, drawingBufferHeight: height} = gl;
  const textureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (textureSize < 2048 || width < 1 || height < 1 || width > textureSize || height > textureSize
      || width * height > limits.maxPixels)
    throw new Error('The drawing buffer exceeds the splat device pixel budget.');
}

export function createSplatRuntime({THREE, Spark, renderer, scene, timer, limits: requested}) {
  if (THREE?.REVISION !== '182' || !(renderer instanceof THREE.WebGLRenderer) || !(scene instanceof THREE.Scene)
      || !(timer instanceof THREE.Timer) || typeof Spark?.SplatMesh !== 'function'
      || !(Spark?.SparkRenderer?.prototype instanceof THREE.Mesh)
      || !(Spark?.SplatGenerator?.prototype instanceof THREE.Object3D)
      || !(Spark.SplatMesh.prototype instanceof Spark.SplatGenerator) || Spark?.SplatFileType?.PLY !== 'ply')
    throw new Error('Supply the pinned Spark module and the existing Three.js renderer, scene and timer.');
  if (owners.has(renderer) || owners.has(scene))
    throw new Error('Only one Spark runtime may own this renderer or scene.');
  if (!globalThis.crypto?.subtle || typeof Worker !== 'function' || typeof WebAssembly !== 'object')
    throw new Error('Splat loading requires a secure browser context with Web Crypto, workers and WebAssembly.');

  const limits = limitsFor(requested);
  const gl = contextFor(renderer);
  verifyDevice(THREE, renderer, gl, limits);
  const spark = new Spark.SparkRenderer({
    renderer, timer, autoUpdate: false, enableLod: false, enableDriveLod: false, enableLodFetching: false
  });
  const instances = new Set();
  const loading = new Set();
  let activeBytes = 0;
  let activeGaussians = 0;
  let contextualLoss = false;
  let closing = false;
  let frame;
  let shutdown;
  function loseContext() {
    contextualLoss = true;
    spark.visible = false;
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
    verifyDevice(THREE, renderer, gl, limits);
  }

  function release(entry) {
    if (!instances.delete(entry)) return;
    entry.group?.removeFromParent();
    entry.object?.removeFromParent();
    entry.object?.dispose();
    activeBytes -= entry.bytes;
    activeGaussians -= entry.gaussianCount;
    if (!closing && entry.group) spark.clearSplats();
  }

  async function decode(entry, original) {
    try {
      const bytes = new Uint8Array(original);
      verifyPlyEnvelope(bytes, entry.gaussianCount);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') !== entry.sha256)
        throw new Error('Splat PLY bytes differ from the reviewed hash.');
      requireReady();
      entry.object = new Spark.SplatMesh({
        fileBytes: bytes, fileType: Spark.SplatFileType.PLY, maxSplats: entry.gaussianCount,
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
      frame = spark.update({scene, camera});
      await frame;
      requireReady();
      spark.visible = true;
    } finally {
      frame = undefined;
    }
  }

  function dispose() {
    if (shutdown) return shutdown;
    closing = true;
    spark.removeFromParent();
    renderer.domElement.removeEventListener('webglcontextlost', loseContext);
    for (const entry of instances) entry.group?.removeFromParent();
    shutdown = (async () => {
      spark.dispose();
      await Promise.allSettled([frame, ...loading]);
      for (const entry of instances) release(entry);
      owners.delete(renderer);
      owners.delete(scene);
    })();
    return shutdown;
  }

  return Object.freeze({
    add, update, dispose,
    inspect: () => ({instances: instances.size, loading: loading.size, bytes: activeBytes,
      gaussians: activeGaussians, contextLost: contextualLoss, closed: closing, limits: {...limits}})
  });
}
