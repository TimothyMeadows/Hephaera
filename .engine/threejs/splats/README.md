# Render a reviewed Gaussian splat in Three.js

Use this adapter to add one reviewed image-to-splat density to the game's existing raster scene. It consumes a Hephaera admission and the matching local PLY bytes. The initial profile uses LDR WebGL2, a single non-XR camera and a fixed density. Paging and automatic level of detail are outside this profile.

Use the host's locked `@sparkjsdev/spark@2.4.0` and `three@0.182.0`. Resolve Spark and the game against the same Three.js instance. Serve the npm distribution locally, including its built-in Blob worker and bundled WebAssembly decoder. The target browser's worker and WebAssembly policies must allow that distribution to run. Keep package integrity and licence notices with the host build. [Spark 2.4.0 source package](https://github.com/sparkjsdev/spark/blob/ffe210dc0a45d0515a06c9235878108112827d61/package.json) · [Three.js 0.182.0 source package](https://github.com/mrdoob/three.js/blob/a58e9ecf225b50e4a28a934442e854878bc2a959/package.json)

## Admit the density

Run the read-only command from the project root. Set `MANIFEST` to the immutable version's host manifest and `DENSITY` to `32768` or `131072`, matching a variant present in that version. The command checks the current technical package and independent and model-backend decisions before returning the admission.

```bash
bash .hephaera/commands/image-to-splat.sh admit-threejs \
  --root "$PWD" --manifest "$MANIFEST" --density "$DENSITY"
```

Pass the admission to the game through a trusted host path. The host reads `admission.payload.path` into a `Uint8Array`; the renderer checks the selected SH0 PLY layout, byte length, SHA-256 and decoded Gaussian count. It performs no network fetch. Keep private source images, review receipts and task cache directories outside the served game. Serving or packaging a runtime copy requires the host's asset-distribution permission. Review the source-local origin, axes and units against a known game measurement before applying the placement transform. Collision and interaction need separately authored game geometry.

## Render in the host frame

This example uses a project-root build entry point. Bundle the adapter with the game and inject the host's existing Three.js and Spark imports.

```js
import { createSplatRuntime } from "./.hephaera/.engine/threejs/splats/splat-runtime.mjs";

const splats = createSplatRuntime({
  THREE, Spark, renderer, scene, timer,
  limits: { maxInstances, maxBytes, maxGaussians, maxPixels }
});
const prop = await splats.add(admission, plyBytes);

// Call serially after advancing the shared THREE.Timer and updating the scene.
async function present(deltaSeconds) {
  await splats.update(camera);
  postprocessing.render(deltaSeconds);
}

async function closeScene() {
  prop.dispose();
  await splats.dispose();
}
```

Use a secure browser context with Web Crypto, Worker and WebAssembly. Supply the host's `THREE.Timer`, scene and WebGL2 renderer with sRGB output and `NoToneMapping`. One runtime owns the splats for that renderer and scene. The game advances the timer once per frame, updates the camera and scene transforms, and awaits each splat update before submitting the next frame.

Set positive integer limits for simultaneous instances, total encoded input bytes, total Gaussians and physical drawing-buffer pixels. Use `inspect()` for reservations and loading state. Measure actual peak memory and frame times on the target device. Apply calibrated placement to the returned `object` group. Dispose individual handles when removing a prop. On teardown, stop submitting frames and await runtime disposal before retiring the host renderer. After WebGL context loss, recreate the splat runtime and reload admitted bytes when the host restores its renderer.

For direct rendering call `renderer.render(scene, camera)` after the awaited update. With the baseline composer, update the host camera, meshes and Quarks, await the splat update, then call the composer once for the frame. The scene RenderPass includes the splats and FXAA processes the composed image. Check opaque occlusion and transparent ordering from several viewpoints, especially where splats overlap Quarks or translucent meshes. [Postprocessing runtime](../postprocessing/README.md)

## Browser and packaged-device checks

On December 14, 2026, the desktop smoke test ran in headless Windows Edge 159.0.4402.55 on an NVIDIA RTX Spark N1X through ANGLE Direct3D 11. At 320 × 240 physical pixels, two synthetic SH0 PLYs with one Gaussian each blended against the background. Reversing their depth reversed their visible order, an opaque foreground mesh occluded one prop, and a Quarks particle remained visible through the composer. Altered input bytes failed admission to the renderer. Removing the instances cleared their pixels, and the host composer rendered after repeated splat disposal. This run covers that desktop WebGL2 configuration. Production-density performance and packaged MAUI targets still need separate measurements. [Browser smoke runner](../../../tests/test-threejs-splats-runtime.mjs) · [Fixture and pixel checks](../../../tests/fixtures/threejs-splats/scene.mjs)

1. Start the host from its intended local origin with network access to external hosts blocked. Load an admitted variant under the deployment worker policy. Verify worker creation, decoder initialization and a visible splat on a real WebGL2 context. Exercise changed bytes and a budget overflow and confirm the load fails.
2. Include an opaque foreground mesh, a transparent particle and the splat in the same scene. Compare direct and composer output with camera motion and resize. Record the package identity, density, physical pixel dimensions, color, occlusion, frame times and memory for the actual target.
3. Exercise disposal during scene changes and repeat the load. Test application backgrounding, foregrounding, WebGL context loss and recreation with the host's normal lifecycle.
4. Repeat on each intended MAUI target using its packaged assets and WebView. Record Windows WebView2, Android System WebView, iOS WKWebView or Mac Catalyst WKWebView version, device, OS, GPU and observed limits. A desktop-browser run covers its recorded browser and rendering backend. Each packaged target needs its own worker, shader, lifecycle, memory and performance evidence.
