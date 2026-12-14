# Bring a Gaussian prop into a game

Use image to splat for a static object whose appearance matters from several angles. Start with one rights-cleared image under the project's LOCAL art workflow. TripoSplat represents the object with many overlapping colored Gaussians. A detail hidden in the source, such as the inside of a handle, must be inferred. Inspect it from behind and above before deciding it will work in the game.

## Generate and review a prop

1. Choose the intended viewing distance, silhouette and features that must survive. Supply the original image, its use permissions, and the project's style and media contracts.
2. Confirm the pinned local installation, model access, GPU availability and source-bound attempt allowance. Generate the authorized version into staging.
3. Verify the exact generated package. Review the original beside every density and its full set of camera views. Look for holes, detached pieces and surfaces that change shape as the camera moves. Record separate independent and model-backend decisions on that same review subject.
4. In a THREEJS project, use `image-to-splat.sh admit-threejs` with the saved manifest and chosen Gaussian count. The game loads the admitted local PLY bytes into its existing WebGL2 scene. Calibrate its position, scale and collision for the game. [Generation and receiving commands](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/IMAGE_TO_SPLAT.md)

## Compare two densities

The public example builds a harbor beacon and a succulent planter directly as Gaussian data. Both are original procedural assets that readers can reproduce. Each capture shows both props, opaque geometry and a Quarks effect through the game's postprocessing pass. Compare the silhouettes and smaller features at the same camera distance.

[![Harbor beacon and succulent planter beside a foreground rail, each rendered with 32,768 Gaussians.](../../assets/guides/triposplat/mixed-low.png)](../../assets/guides/triposplat/mixed-low.png)

*Lower density · 65,536 Gaussians in the scene.*

[![Same harbor beacon, succulent planter and foreground rail, each prop rendered with 131,072 Gaussians.](../../assets/guides/triposplat/mixed-high.png)](../../assets/guides/triposplat/mixed-high.png)

*Higher density · 262,144 Gaussians in the scene.*

Opaque meshes can occlude splats. Transparent Quarks particles and Gaussians draw in separate batches, so moving a particle behind a splat can leave it visible in front. Check their overlap in the intended camera views.

The desktop report gives the browser, GPU, package versions, trial results and captures. The native pilot exercised single-image inference on a separate RTX 5080 Laptop GPU. For an Android, iOS, Windows or Mac Catalyst game, run the packaged game on that target to measure loading, frame times and recovery from backgrounding. [Reproduce the desktop example](https://github.com/TimothyMeadows/Hephaera/blob/main/examples/triposplat-acceptance/README.md) · [Read the acceptance report](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/TRIPOSPLAT_ACCEPTANCE.md)
