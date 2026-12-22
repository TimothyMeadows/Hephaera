import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {bindPerformance, makeThreePerformance, prepareSealedThreePerformance, threeGltfNodeResolver} from '/assets/threejs-performance.mjs';
import {readPerformancePackage} from '/assets/performance-package.mjs';
import {createWebAudioPerformanceTransport} from '/assets/web-audio-performance.mjs';
import {fixtureGlb} from '/assets/performance-engine-fixture.mjs';

const width = 480, height = 270;
const fingerprint = 'e'.repeat(64);
const software = new URLSearchParams(window.location.search).get('backend') === 'swiftshader';
const audioOutput = 'browser-silent-sink';
const manifest = {
  schemaVersion: 'bubo-performance-blender-bindings/v1', rigFingerprint: fingerprint,
  clock: {rate: 24000, length: '24000'}, frameRate: {numerator: 60, denominator: 1}, clip: 'PerformanceFace',
  channels: [0, 1].map(primitive => ({
    id: 'left-wink', kind: 'shapeKeyWeight', node: 0, primitive,
    targetIndex: 0, name: 'wink.L', neutral: 0.1, min: 0, max: 1, reduced: true
  }))
};
let clock = {state: 'scheduled', tick: 0};
const audio = {
  prepare() { clock = {state: 'scheduled', tick: 0}; },
  play() { clock.state = 'scheduled'; },
  seek(tick) { clock.tick = tick; },
  pause() { clock.state = 'paused'; },
  setRate() {},
  stop() { clock = {state: 'paused', tick: 0}; },
  read() { return clock; }
};

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function sampleWorldPose(root, clip, name) {
  const reference = root.clone(true);
  const node = reference.getObjectByName(name);
  check(node && clip.tracks.length, 'Expected a named body transform and a populated clip');
  const tracks = clip.tracks.map(track => ({
    binding: THREE.PropertyBinding.create(reference, track.name),
    interpolant: track.createInterpolant()
  }));
  return time => {
    for (const {binding, interpolant} of tracks) binding.setValue(interpolant.evaluate(time), 0);
    node.updateWorldMatrix(true, false);
    return node.matrixWorld.elements.slice();
  };
}

function worldPoseError(node, expected) {
  node.updateWorldMatrix(true, false);
  return Math.max(...node.matrixWorld.elements.map((actual, index) => Math.abs(actual - expected[index])));
}

function checkedRendererIdentity(gl) {
  check(gl instanceof WebGL2RenderingContext, 'WebGL2 unavailable');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const identity = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
  check(identity && (software ? /swiftshader/i.test(identity)
    : !/software|swiftshader|llvmpipe|basic.render/i.test(identity)),
  software ? 'Expected SwiftShader WebGL2' : 'Expected hardware WebGL2');
  return identity;
}

function openAudioContext(sampleRate) {
  const context = new AudioContext({sampleRate, sinkId:{type:'none'}});
  if (context.sinkId?.type !== 'none') {
    void context.close();
    throw new Error('The performance fixture requires a browser silent audio sink');
  }
  return context;
}

window.exercisePerformanceAudio = async () => {
  const context = openAudioContext(24000);
  const output = context.createGain();
  output.gain.value = 0;
  output.connect(context.destination);
  const buffer = context.createBuffer(1, 24000, context.sampleRate);
  const clock = createWebAudioPerformanceTransport({context, destination: output, resolveBuffer: () => buffer});
  const operation = {signal:new AbortController().signal};
  async function waitForTick(minimum) {
    const end = performance.now() + 2500;
    while (performance.now() < end) {
      const observed = clock.read();
      if (observed.state === 'playing' && observed.tick >= minimum) return observed.tick;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Audio output timestamps did not reach the expected playable sample.');
  }
  try {
    await context.resume();
    await clock.prepare({assetId:'silence-fixture', rate:context.sampleRate, start:0, length:buffer.length}, operation);
    clock.play(operation);
    const first = await waitForTick(1500);
    clock.pause(operation);
    const paused = clock.read();
    await new Promise(resolve => setTimeout(resolve, 35));
    check(paused.state === 'paused' && paused.tick >= first && clock.read().tick === paused.tick, 'Audio clock advanced while paused');
    clock.seek(6000, operation);
    check(clock.read().tick === 6000, 'Audio clock seek did not retain its sample');
    clock.play(operation);
    const resumed = await waitForTick(7000);
    return {actualWebAudio:true, acousticCapture:false, audioOutput, audioSinkType:context.sinkId.type,
      sampleRate:context.sampleRate, first, paused:paused.tick, seek:6000, resumed};
  } finally {
    clock.dispose();
    output.disconnect();
    await context.close();
  }
};

window.exerciseBakedActor = async packageSha256 => {
  const {sealed, bindings, glb} = await readPerformancePackage({
    inventory:['package.json', 'performance.glb', 'bindings.json'], packageSha256,
    async read(name, {maxBytes}) {
      const response = await fetch('/assets/' + (name === 'performance.glb' ? 'actor.glb' : name));
      check(response.ok && Number(response.headers.get('Content-Length')) <= maxBytes, 'Exact Blender evidence could not be loaded');
      return new Uint8Array(await response.arrayBuffer());
    }
  });
  const imported = await new GLTFLoader().parseAsync(glb, '');
  const resolveNode = threeGltfNodeResolver(imported);
  const clip = imported.animations.find(item => item.name === bindings.clip);
  const body = imported.animations.find(item => item.name === bindings.bodyClip);
  const hand = imported.scene.getObjectByName('HandR');
  const sampleHand = sampleWorldPose(imported.scene, body, hand.name);
  const initialHand = sampleHand(0.25);
  const laterHand = sampleHand(0.75);
  const bodyMixer = new THREE.AnimationMixer(imported.scene);
  bodyMixer.clipAction(body).play();
  bodyMixer.setTime(0.25);
  check(worldPoseError(hand, initialHand) < 0.00001 && worldPoseError(hand, laterHand) > 0.0001,
    'ForgeIdle did not present the expected moving body pose');
  const renderer = new THREE.WebGLRenderer({preserveDrawingBuffer:true});
  renderer.setSize(640, 360);
  renderer.setClearColor(0x172431);
  document.body.replaceChildren(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(imported.scene, new THREE.HemisphereLight(0xffffff, 0x65809b, 2.4));
  const light = new THREE.DirectionalLight(0xffe5cd, 2.2);
  light.position.set(1, 2, 3);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(35, 640 / 360, 0.02, 25);
  function draw(position, lookAt) {
    camera.position.set(...position);
    camera.lookAt(...lookAt);
    renderer.render(scene, camera);
  }
  const drawCloseUp = () => draw([0.2, 1.51, 1.32], [0, 1.51, 0]);
  const gl = renderer.getContext();
  const rendererIdentity = checkedRendererIdentity(gl);
  function readFrame() {
    const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    check(renderer.info.render.calls > 0, 'The Blender actor did not draw');
    return pixels;
  }
  const sameFrame = (first, second) => first.length === second.length && first.every((value, offset) => value === second[offset]);
  const {rate, length} = bindings.clock;
  const context = openAudioContext(rate);
  const output = context.createGain();
  output.gain.value = 0;
  output.connect(context.destination);
  const buffer = context.createBuffer(1, Number(length), rate);
  const leadSeconds = 0.04;
  const transport = createWebAudioPerformanceTransport({
    context, destination:output, leadSeconds,
    resolveBuffer(id) {
      check(id === 'synthetic-silent-take', 'The synthetic fixture audio identity changed');
      return buffer;
    }
  });
  await context.resume();
  const performance = prepareSealedThreePerformance(sealed, bindings, resolveNode);
  const controller = bindPerformance({
    THREE, actor:imported.scene, performance, clip, rigFingerprint:bindings.rigFingerprint, resolveNode, audio:transport
  });
  await controller.prepare();
  const eyelids = bindings.channels.filter(channel => ['BlinkLeft', 'BlinkRight'].includes(channel.name)).map(channel => {
    const mesh = resolveNode(channel.node, channel.primitive);
    const track = clip.tracks.find(entry => entry.name === (mesh.name || mesh.uuid) + '.morphTargetInfluences');
    check(track && mesh.morphTargetDictionary[channel.name] === channel.targetIndex,
      'The Blender eyelid track does not match its primitive binding');
    return {channel, mesh, expected:track.createInterpolant()};
  });
  const leftLids = eyelids.filter(lid => lid.channel.name === 'BlinkLeft');
  const rightLid = eyelids.find(lid => lid.channel.name === 'BlinkRight');
  check(leftLids.length > 0 && rightLid, 'The Blender fixture must have separate left and right eyelids');
  const weight = ({channel, mesh}) => mesh.morphTargetInfluences[channel.targetIndex];
  function measureVisibleWink(original, phase) {
    const weights = leftLids.map(weight);
    let neutral;
    try {
      leftLids.forEach(({mesh, channel}) => { mesh.morphTargetInfluences[channel.targetIndex] = channel.neutral; });
      drawCloseUp();
      neutral = readFrame();
    } finally {
      leftLids.forEach(({mesh, channel}, index) => { mesh.morphTargetInfluences[channel.targetIndex] = weights[index]; });
      drawCloseUp();
    }
    check(sameFrame(original, readFrame()), 'Restoring the ' + phase + ' eyelid did not reproduce the original render');
    let changedPixels = 0;
    for (let offset = 0; offset < original.length; offset += 4) {
      if (original[offset] !== neutral[offset] || original[offset + 1] !== neutral[offset + 1]
          || original[offset + 2] !== neutral[offset + 2]) changedPixels++;
    }
    check(changedPixels > 16, 'The ' + phase + ' eyelid did not change the rendered Blender actor');
    return changedPixels;
  }
  const jaw = bindings.channels.find(channel => channel.kind === 'boneRotation');
  const jawBone = resolveNode(jaw.node);
  const restJaw = new THREE.Quaternion().fromArray(jaw.neutralQuaternion).normalize();
  const middleTick = Math.floor(Number(length) / 2);
  const phaseEndTick = Math.min(Number(length) - 1, middleTick + Math.floor(rate / 10));
  const frameRate = typeof bindings.frameRate === 'number' ? bindings.frameRate
    : bindings.frameRate.numerator / bindings.frameRate.denominator;
  const frameTicks = Math.ceil(rate / frameRate);
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

  function presentOnAudio(state) {
    const before = transport.read();
    controller.present();
    const after = transport.read();
    if (before.state !== state || after.state !== state) return null;
    const sample = controller.inspect();
    check(sample.state === state && sample.tick >= before.tick && sample.tick <= after.tick,
      'The baked actor pose falls outside the actual audio sample interval');
    for (const lid of eyelids) {
      const expected = lid.expected.evaluate(sample.tick / rate)[lid.channel.targetIndex];
      check(Math.abs(weight(lid) - expected) < 0.00001, 'A rendered eyelid disagreed with the imported GLB curve at the audio sample');
    }
    return sample;
  }
  async function waitForPlayingFrame(minimum, observe = sample => sample) {
    const deadline = globalThis.performance.now() + 4000;
    while (globalThis.performance.now() < deadline) {
      await nextFrame();
      const {contextTime:before} = context.getOutputTimestamp();
      const sample = presentOnAudio('playing');
      const {contextTime:after} = context.getOutputTimestamp();
      if (!sample || sample.tick < minimum) continue;
      const frame = observe(sample, before, after);
      if (frame) return frame;
    }
    throw new Error('The baked actor did not present the required phase on the actual Web Audio clock');
  }
  await controller.play();
  const pauseNear = middleTick - Math.floor(rate / 2);
  await controller.seek(Math.max(0, pauseNear - Math.floor(rate / 20)));
  await waitForPlayingFrame(pauseNear);
  await controller.pause();
  const pausedTick = transport.read().tick;
  check(pausedTick < middleTick - frameTicks, 'The audio did not pause before the expected wink peak');
  const pausedFrames = [];
  let pausedPixels, pausedDriftSamples = 0;
  do {
    const time = await nextFrame();
    const sample = presentOnAudio('paused');
    check(sample, 'The audio did not remain paused across rendered frames');
    drawCloseUp();
    const pixels = readFrame();
    if (pausedPixels) check(sameFrame(pixels, pausedPixels), 'The visible baked pose changed while paused');
    else pausedPixels = pixels;
    const audio = transport.read();
    check(audio.state === 'paused', 'Audio resumed during the paused render checks');
    pausedDriftSamples = Math.max(pausedDriftSamples, Math.abs(sample.tick - pausedTick), Math.abs(audio.tick - pausedTick));
    pausedFrames.push({time, poseTick:sample.tick, audioTick:audio.tick});
  } while (pausedFrames.length < 5 || pausedFrames.at(-1).time - pausedFrames[0].time < 40);
  const pausedPose = weight(leftLids[0]);
  const pausedVisibleWinkPixels = measureVisibleWink(pausedPixels, 'paused');
  const heldAudio = transport.read();
  check(heldAudio.state === 'paused' && heldAudio.tick === pausedTick, 'The paused eyelid check advanced audio');
  check(pausedDriftSamples === 0, 'The baked actor or audio position did not stay paused over multiple animation frames');
  check(worldPoseError(hand, initialHand) < 0.00001, 'Facial presentation changed the current ForgeIdle world pose');
  bodyMixer.setTime(0.75);
  const sourcePrototype = AudioBufferSourceNode.prototype;
  const startDescriptor = Object.getOwnPropertyDescriptor(sourcePrototype, 'start');
  check(typeof startDescriptor?.value === 'function', 'The browser audio buffer source has no observable start method');
  const starts = [];
  const earliestStart = context.currentTime + leadSeconds;
  Object.defineProperty(sourcePrototype, 'start', {
    ...startDescriptor,
    value(...args) {
      const result = Reflect.apply(startDescriptor.value, this, args);
      if (this.context === context) {
        const [when, offset, duration] = args;
        starts.push({when, offset, duration, fixtureBuffer:this.buffer === buffer});
      }
      return result;
    }
  });
  try {
    await controller.resume();
  } finally {
    Object.defineProperty(sourcePrototype, 'start', startDescriptor);
  }
  const latestStart = context.currentTime + leadSeconds;
  check((latestStart - earliestStart) * rate <= frameTicks, 'Web Audio resume scheduling exceeded one frame');
  const [sourceStart] = starts;
  check(starts.length === 1 && sourceStart.fixtureBuffer && sourceStart.when >= earliestStart && sourceStart.when <= latestStart,
    'Resume did not schedule one native start of the fixture audio buffer');
  const offsetSamples = sourceStart.offset * buffer.sampleRate;
  const durationSamples = sourceStart.duration * buffer.sampleRate;
  const expectedOffset = Number(sealed.audio.playableStart) + pausedTick;
  check(Math.abs(offsetSamples - expectedOffset) < 0.000001
    && Math.abs(durationSamples - (Number(length) - pausedTick)) < 0.000001,
    'Native Web Audio scheduled the wrong resumed PCM offset or duration');
  const resumeAudio = transport.read();
  check((resumeAudio.state === 'scheduled' && resumeAudio.tick === pausedTick) || resumeAudio.state === 'playing',
    'Resuming the Blender actor did not retain its paused sample');
  const expectedTick = at => pausedTick + Math.max(0, Math.floor((at - sourceStart.when) * rate));
  let firstPlaying, previousTick = pausedTick, advancingSamples = 0;
  const resumed = await waitForPlayingFrame(0, (sample, before, after) => {
    const minTick = expectedTick(before);
    const maxTick = expectedTick(after);
    check(Number.isFinite(minTick) && Number.isFinite(maxTick) && sample.tick >= previousTick
      && sample.tick >= minTick - 1 && sample.tick <= maxTick + 1,
      'Resumed playback did not progress from the paused sample at the Web Audio clock rate');
    firstPlaying ??= {tick:sample.tick, minTick, maxTick};
    if (sample.tick > previousTick) advancingSamples++;
    previousTick = sample.tick;
    if (sample.tick < middleTick) return null;
    check(firstPlaying.tick < middleTick && advancingSamples > 1, 'The resumed clock was not observed progressing into the wink phase');
    check(sample.tick <= phaseEndTick, 'The resumed render missed the expected wink phase');
    drawCloseUp();
    const pixels = readFrame();
    const outputSample = transport.read();
    if (outputSample.state !== 'playing' || outputSample.tick < sample.tick || outputSample.tick > phaseEndTick
        || outputSample.tick - sample.tick > frameTicks) return null;
    // Render the neutral control and restore the pose synchronously while this exact sample is still applied.
    const visibleWinkPixels = measureVisibleWink(pixels, 'resumed');
    return {pixels, tick:sample.tick, outputTick:outputSample.tick, visibleWinkPixels};
  });
  const peakWink = weight(leftLids[0]);
  const oppositeWink = weight(rightLid);
  const jawTravel = restJaw.angleTo(jawBone.quaternion);
  const bodyPoseError = worldPoseError(hand, laterHand);
  const peakExpected = leftLids[0].expected.evaluate(middleTick / rate)[leftLids[0].channel.targetIndex];
  const resumedExpected = leftLids[0].expected.evaluate(resumed.tick / rate)[leftLids[0].channel.targetIndex];
  check(resumed.tick > pausedTick && peakExpected - peakWink < 0.1 && peakWink - pausedPose > 0.15
    && peakWink - oppositeWink > 0.3 && jawTravel > 0.15 && bodyPoseError < 0.00001,
    'Resumed audio did not present the expected wink phase, jaw or preserved ForgeIdle pose');
  await controller.pause();
  drawCloseUp();
  check(sameFrame(resumed.pixels, readFrame()), 'Pausing for capture changed the accepted resumed pose');
  window.useBakedGameplayCamera = () => draw([2.9, 2.4, 4.1], [0, 0.9, 0]);
  window.addEventListener('pagehide', () => {
    void controller.dispose();
    bodyMixer.stopAllAction();
    bodyMixer.uncacheRoot(imported.scene);
    const geometries = new Set(), materials = new Set();
    imported.scene.traverse(object => {
      if (object.geometry) geometries.add(object.geometry);
      if (object.material) for (const material of [object.material].flat()) materials.add(material);
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    renderer.dispose();
    transport.dispose();
    output.disconnect();
    void context.close();
  }, {once:true});
  return {fixtureOnly:true, renderer:rendererIdentity, actualWebAudio:true, acousticCapture:false,
    audioOutput, audioSinkType:context.sinkId.type, bodyClip:body.name,
    peakWink, oppositeWink, jawTravel, bodyPoseError, sampleTick:resumed.tick,
    pausedTick, pausedWink:pausedPose, pausedDriftSamples, pausedFrames, pausedVisibleWinkPixels,
    resumed:{phaseStartTick:middleTick, phaseEndTick, outputTick:resumed.outputTick, expectedWink:resumedExpected,
      visibleWinkPixels:resumed.visibleWinkPixels, firstPlaying, advancingSamples,
      nativeStart:{time:sourceStart.when, offsetSamples:Math.round(offsetSamples), durationSamples:Math.round(durationSamples)}}};
};

async function main() {
  const gl = document.createElement('canvas').getContext('webgl2', {preserveDrawingBuffer: true});
  const rendererIdentity = checkedRendererIdentity(gl);
  const renderer = new THREE.WebGLRenderer({canvas:gl.canvas, context:gl});
  renderer.setSize(width, height);
  renderer.setClearColor(0x10202a);
  document.body.append(renderer.domElement);
  const camera = new THREE.OrthographicCamera(-2.4, 2.4, 1.35, -1.35, 0.1, 20);
  camera.position.z = 5;
  const scene = new THREE.Scene();

  async function actor(x, color, transport) {
    const loaded = await new GLTFLoader().parseAsync(fixtureGlb(), '');
    const {scene: object, parser} = loaded;
    object.position.x = x;
    const face = object.getObjectByName('Face');
    const body = object.getObjectByName('Body');
    const meshes = face.children;
    const gltfNode = parser.associations.get(face).nodes;
    const resolve = (node, primitive) => {
      check(node === gltfNode && parser.associations.get(meshes[primitive]).primitives === primitive, 'Invalid primitive association');
      return meshes[primitive];
    };
    const material = new THREE.MeshBasicMaterial({color});
    const originalMaterials = new Set();
    for (const mesh of meshes) {
      originalMaterials.add(mesh.material);
      mesh.material = material;
      mesh.morphTargetInfluences[1] = 0.45;
    }
    const idle = loaded.animations.find(clip => clip.name === 'BodyIdle');
    const turned = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const bodyClip = new THREE.AnimationClip(idle.name, idle.duration, [...idle.tracks,
      new THREE.QuaternionKeyframeTrack('Body.quaternion', [0, 0.5, 1], [0, 0, 0, 1, ...turned.toArray(), 0, 0, 0, 1])
    ]);
    const prop = new THREE.Object3D();
    prop.name = 'BodyProp';
    prop.position.y = 0.3;
    body.add(prop);
    const sampleProp = sampleWorldPose(object, bodyClip, prop.name);
    const bodyMixer = new THREE.AnimationMixer(object);
    bodyMixer.clipAction(bodyClip).play();
    let bodyTime = 0.25;
    bodyMixer.setTime(bodyTime);
    check(worldPoseError(prop, sampleProp(bodyTime)) < 0.00001 && worldPoseError(prop, sampleProp(0.375)) > 0.01,
      'The synthetic body and its animated parent transform were not applied');
    scene.add(object);
    const performance = makeThreePerformance(manifest, transport ? {assetId:'diagnostic', start:0} : null, resolve);
    const controller = bindPerformance({
      THREE, actor: object, performance, clip: loaded.animations.find(clip => clip.name === manifest.clip),
      rigFingerprint:fingerprint, resolveNode:resolve, audio:transport, releaseMs:0
    });
    await controller.prepare();
    return {controller, meshes,
      presentBodyAt(time) {
        bodyTime = time;
        bodyMixer.setTime(time);
      },
      bodyPreserved: () => worldPoseError(prop, sampleProp(bodyTime)) < 0.00001,
      async dispose() {
        await controller.dispose();
        bodyMixer.stopAllAction();
        bodyMixer.uncacheRoot(object);
        object.removeFromParent();
        for (const geometry of new Set(meshes.map(mesh => mesh.geometry))) geometry.dispose();
        for (const original of originalMaterials) original.dispose();
        material.dispose();
      }};
  }

  const actors = [];
  try {
    const left = await actor(-1.6, 0xf08d59, audio);
    actors.push(left);
    const right = await actor(0.3, 0x47cdd1, null);
    actors.push(right);
    await left.controller.play();
    const pixel = (x, y) => {
      const bytes = new Uint8Array(4);
      gl.readPixels(Math.round((x + 2.4) * 100), Math.round((y + 1.35) * 100), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      return [...bytes];
    };
    const observe = () => {
      left.controller.present();
      renderer.render(scene, camera);
      gl.finish();
      return [pixel(-1.45, 0.65), pixel(0.45, 0.65)];
    };
    const baseline = observe();
    clock = {state: 'playing', tick: 12000};
    const wink = observe();
    check(baseline[0][0] > 160 && baseline[1][1] > 160 && wink[0][0] < 50, 'Only the first actor should close its visible shape');
    check(JSON.stringify(baseline[1]) === JSON.stringify(wink[1]), 'Second actor unexpectedly moved');
    await left.controller.pause();
    await left.controller.seek(0);
    const seek = observe();
    check(JSON.stringify(seek) === JSON.stringify(baseline), 'Paused seek did not restore both pixels');
    await left.controller.resume();
    clock = {state: 'playing', tick: 12000};
    for (const item of actors) item.presentBodyAt(0.375);
    const resumed = observe();
    check(JSON.stringify(resumed) === JSON.stringify(wink), 'Resumed playback did not reproduce the visible wink');
    check(actors.every(item => item.bodyPreserved()), 'Resumed facial playback changed an animated parent or prop');
    await left.controller.interrupt();
    const interrupted = observe();
    check(JSON.stringify(interrupted) === JSON.stringify(baseline), 'Interruption did not restore neutral');
    check(actors.every(item => item.bodyPreserved() && item.meshes.every(mesh => mesh.morphTargetInfluences[1] === 0.45)),
      'Facial playback changed a body or unowned morph');
    window.performanceFixture = {capture: true};
    while (window.performanceFixture.capture) await new Promise(resolve => setTimeout(resolve, 25));
    window.performanceFixture = {result:{
      chromium: navigator.userAgent, renderer: rendererIdentity, width, height,
      baseline, wink, seek, resumed, interrupted, actorCount: actors.length,
      scope: software ? 'Synthetic GLB and test sample-clock port rendered with SwiftShader'
        : 'Synthetic GLB and test sample-clock port rendered on physical WebGL2'
    }};
  } finally {
    for (const item of actors) await item.dispose();
    renderer.dispose();
  }
}
main().catch(error => { window.performanceFixture = {error: error.stack || error.message}; });
