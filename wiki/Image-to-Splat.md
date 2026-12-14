# Image to splat

The optional LOCAL workflow produces static Gaussian PLY objects from one rights-cleared source image. Hephaera owns selection, attempt authorization and review. Pinned Bubo owns the native environment, GPU work and technical package verification. A Three.js host owns placement, collision, rendering and delivery. [Technical workflow](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/IMAGE_TO_SPLAT.md)

## From generation to receiving

From the installed project root, use the exact host manifest returned by `image-to-splat.sh init`. Generation requires the approved source and a ready GPU under the existing allowance. The review packet contains the original and the required views for every declared density. Supply the independent and model-backend decisions using two distinct model invocations against the current subject.

```bash
bash .hephaera/commands/image-to-splat.sh verify-package --root "$PWD" --manifest "$MANIFEST"
bash .hephaera/commands/image-to-splat.sh review --root "$PWD" --manifest "$MANIFEST" --packet "$VIEWS"
bash .hephaera/commands/image-to-splat.sh record --root "$PWD" --manifest "$MANIFEST" --evidence "$INDEPENDENT"
bash .hephaera/commands/image-to-splat.sh record --root "$PWD" --manifest "$MANIFEST" --evidence "$BACKEND"
bash .hephaera/commands/image-to-splat.sh admit-threejs --root "$PWD" --manifest "$MANIFEST" --density 32768
```

The last command requires an explicit THREEJS host and verifies current evidence for its canonical root. Pass the returned descriptor and its exact PLY payload to the local Spark receiver. Advance the host clock, update the camera and scene transforms, await the splat update, then render the scene or composer. Keep source images and receipts in private staging. [Renderer API and limits](https://github.com/TimothyMeadows/Hephaera/blob/main/.engine/threejs/splats/README.md)

## Interpret the evidence

| Evidence | What it measures |
| --- | --- |
| Native RTX 5080 Laptop GPU pilot | Single-image inference with supplied alpha, the generated density variants and their backend reviews |
| Three.js receiver smoke test | Controlled overlap, opaque occlusion, transparent splat ordering, Quarks composition, removal and cleanup on the recorded browser/backend |
| Reproducible public benchmark | A procedural harbor beacon and succulent planter at 32,768 and 131,072 Gaussians per prop in a mixed desktop scene |

The public procedural props can be rebuilt without the private pilot inputs. A browser run measures its specific WebGL2 environment. Packaged MAUI acceptance requires a separate run in each intended OS WebView, including lifecycle, worker loading, performance and visual checks. [Desktop acceptance report](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/TRIPOSPLAT_ACCEPTANCE.md) · [Reproducible example](https://github.com/TimothyMeadows/Hephaera/blob/main/examples/triposplat-acceptance/README.md)
