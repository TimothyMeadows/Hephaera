# Compare two Gaussian densities in a Three.js scene

This example creates an original harbor beacon and succulent planter under the repository MIT license and loads each as a binary SH0 PLY in the local Spark receiver. Each lower-density prop has 32,768 Gaussians. Each higher-density prop has 131,072. A foreground rail tests occlusion, and a Quarks particle and the two props share a postprocessing composer. The inputs can be recreated from source without obtaining the native pilot images or running image inference.

## Run from a maintainer checkout

Use a Windows host with a supported Edge installation and hardware WebGL2. Use the fixture lockfile to reproduce the JavaScript package versions. Run from the repository root.

To reproduce the published source hashes, use a fresh Windows checkout with Git's `core.autocrlf=true`. For example, run `git -c core.autocrlf=true clone https://github.com/TimothyMeadows/Hephaera.git hephaera-benchmark` and run the following commands from that new directory. Git pins the files in this example to LF and checks out the other measured renderer and harness files with the Windows conversion used in both campaigns. For a historical run, use the revision that published its measurements. [Publication PR](https://github.com/TimothyMeadows/Hephaera/pull/267)

```bash
node --input-type=module <<'JS'
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const {inputs} = JSON.parse(readFileSync('examples/triposplat-acceptance/windows-edge-results.json'));
for (const [file, expected] of Object.entries(inputs)) {
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (actual !== expected) throw new Error('Different checkout bytes: ' + file);
}
console.log('All frozen input hashes match.');
JS
```

```bash
npm ci --ignore-scripts --prefix tests/fixtures/threejs-splats
node examples/triposplat-acceptance/run.mjs
```

The runner alternates the compact and dense profiles over five fresh Edge sessions each. The checked-in profiles use an 800 × 450 viewport and a 24-frame camera sequence per trial. Set `HEPHAERA_EDGE_EXE` if Edge is installed outside the default Windows location. [Scene settings](profiles.json) · [Procedural geometry](props.mjs)

Find `benchmark.json` under `.hephaera/.cache/tasks/triposplat-acceptance/evidence/<timestamp>/`. The `compact-1` through `compact-5` and `dense-1` through `dense-5` trial directories retain `browser-result.json` and `cleanup.json`. The first trial of each profile also retains `mixed.png`, `beacon.png` and `planter.png`. Compare load-to-first-frame and subsequent frame samples separately. Each orbit frame includes CPU work, driver submission, `gl.finish()` and a one-pixel readback. Display refresh and browser compositor timing lie outside that measurement. Open the captures at original size to inspect silhouettes, the foreground rail and particle overlaps. [Published measurements and captures](../../docs/TRIPOSPLAT_ACCEPTANCE.md)

## Apply the result to a real asset

The example supplies controlled fixture descriptors for its own bytes. To receive a generated TripoSplat object, verify its current native package, review all selected densities from the required angles, and record the independent and model-backend decisions. Run `admit-threejs` in the original host root and load the returned admission with the matching PLY bytes. [Host workflow](../../docs/IMAGE_TO_SPLAT.md) · [Renderer integration](../../.engine/threejs/splats/README.md)

The merged receiver prerequisite is `97ae4f42648f8b791bf014ff7c7f26bc31053d0f`. Keep desktop measurements with the tested hardware and browser. A packaged MAUI build needs its own target measurements and checks for worker loading, scene teardown, backgrounding and context recovery. [Receiving merge](https://github.com/TimothyMeadows/Hephaera/pull/266)
