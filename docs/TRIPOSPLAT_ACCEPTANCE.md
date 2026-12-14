# TripoSplat delivery and acceptance

The receiving prerequisite is Hephaera merge `97ae4f42648f8b791bf014ff7c7f26bc31053d0f`. It introduced the read-only Three.js admission command and the local Spark receiver. The image-to-splat lifecycle landed in `e25ab003683069f1780a784125e1e99cf469a5e6`. [Receiving PR #266](https://github.com/TimothyMeadows/Hephaera/pull/266) · [Lifecycle PR #259](https://github.com/TimothyMeadows/Hephaera/pull/259)

## Native generation and receiving

The retained Bubo pilot generated both supported densities for two static props using supplied-alpha images on an RTX 5080 Laptop GPU. Technical package verification and the pilot’s recorded backend review covered that setup. The review identified guessed hidden surfaces, changed handles, softened detail and incomplete interiors. The original producer, claims and approval history remain the authority for those packages. [Bubo pilot evidence and component terms](https://github.com/TimothyMeadows/Bubo/blob/d1b7c3a48d90f335b45fb132c367a8334f2904b6/docs/IMAGE_TO_SPLAT.md) · [Published pilot QA](https://github.com/TimothyMeadows/Bubo/pull/54#issuecomment-6988884289)

The current browser trials use original procedural props at the two supported densities. They exercise the SH0 PLY reader, resource ownership, WebGL2 rendering and scene composition. Their benchmark descriptors are fixtures. Production use requires the output and current verdicts from `image-to-splat.sh admit-threejs`. [Runnable example](../examples/triposplat-acceptance/README.md) · [Host workflow](IMAGE_TO_SPLAT.md)

## Frozen desktop profiles

Both profiles use an 800 × 450 viewport at device pixel ratio 1, a perspective camera with a 35° field of view, the same authored placement and a repeating horizontal camera orbit. Each campaign interleaves compact and dense profiles, with one new Edge process and browser profile for each of five trials per density. Every timed trial loads the beacon and planter in that order and measures 24 frames after the first completed frame. The browser was Edge 159.0.4402.55 on Windows arm64 (build 28000), using NVIDIA RTX Spark N1X with driver 621.40 and ANGLE D3D11. Dependencies were Three.js 0.182.0, Spark 2.4.0, Quarks 0.17.1, and postprocessing 6.39.5. [Frozen profiles](../examples/triposplat-acceptance/profiles.json)

| Profile | Gaussians per prop | Total Gaussians | Total encoded bytes |
| --- | ---: | ---: | ---: |
| Compact | 32,768 | 65,536 | 4,457,278 |
| Dense | 131,072 | 262,144 | 17,826,624 |

Load timing includes local PLY fetch, SHA-256, worker decoding and packing. First visible timing includes renderer setup and the first complete frame after the page modules and fixture manifest are ready. Each frame includes camera and particle updates, Spark sorting, composer submission, `gl.finish()` and one pixel readback. Those measurements include CPU and driver overhead. Display refresh, game frame rate and peak GPU memory require separate measurements.

## Measurement and regression investigation

| Profile | Load ms, five trials | Median load ms | Median first visible ms | Frame ms, median / p95 / max |
| --- | --- | ---: | ---: | --- |
| Compact | 884.5, 2142.7, 1252.2, 1066.7, 1331.3 | 1252.2 | 2307.3 | 27.95 / 49.9 / 693.2 |
| Dense | 3500.1, 2337.7, 2290.9, 1817.1, 3230.8 | 2337.7 | 3475.8 | 36.55 / 48.6 / 57.7 |

Frame percentiles use all 120 samples per profile and nearest rank for p95. In this campaign, the dense profile took about 1.87× as long to load and 1.31× as long per median frame. Choose a density by comparing the visible detail with performance on the intended device. This campaign establishes the desktop baseline for these inputs and settings. [Primary measurements and checksums](../examples/triposplat-acceptance/windows-edge-results.json)

The compact profile’s 693.2 ms sample occurred in trial 3, frame 14. The recorded update segment took 685.9 ms, submission 3.3 ms and GPU drain 4.0 ms. The corresponding frame in the other four trials took 20.2–35.0 ms. Frame 22 revisited the same angle and took 18.1–46.5 ms across all five trials. These observations isolate the delay to the broader update segment without identifying its cause.

The replication used the same source, payloads, browser executable, GPU, camera sequence, package lock and network input hashes. All six captures matched byte for byte. Frame 14 in the replicated compact runs took 18.6–30.7 ms. The original compact stall was the only frame over 100 ms across 480 samples. In the dense replication, the frame median increased from 36.55 to 42.30 ms while the update-segment median increased from 27.9 to 32.25 ms. Retain both campaigns when budgeting for timing variation. [Replication measurements and checksums](../examples/triposplat-acceptance/windows-edge-replication.json)

| Replicated profile | Median load ms | Median first visible ms | Frame ms, median / p95 / max |
| --- | ---: | ---: | --- |
| Compact | 1212.8 | 2323.8 | 26.35 / 39.7 / 51.3 |
| Dense | 2729.1 | 3853.1 | 42.30 / 69.4 / 78.5 |

## Rendering and cleanup evidence

Both props produced visible pixels in the mixed scene in every trial. Removing the opaque foreground rail changed its probe pixel, and a Quarks marker drew through the FXAA composer. Every trial disposed both handles, returned the runtime’s instance, encoded-byte and Gaussian reservations to zero, and retired its test browser. The receiver’s previous same-pixel test also established that independent Spark and Quarks transparency batches retain their own draw order when one crosses the other in depth.

| View | Compact | Dense |
| --- | --- | --- |
| Beacon | [32,768 view](../website/assets/guides/triposplat/beacon-low.png) | [131,072 view](../website/assets/guides/triposplat/beacon-high.png) |
| Planter | [32,768 view](../website/assets/guides/triposplat/planter-low.png) | [131,072 view](../website/assets/guides/triposplat/planter-high.png) |
| Both props, foreground rail and particle | [Mixed compact scene](../website/assets/guides/triposplat/mixed-low.png) | [Mixed dense scene](../website/assets/guides/triposplat/mixed-high.png) |

An independent model passed the six exact captures for use as desktop renderer examples. It found both silhouettes and their main features readable at either density. The compact planter had softer, mottled overlaps between leaves. The dense view separated more leaf tips and made the beacon’s lantern supports clearer. It saw the rail in front of both bases and the particle marker in the composed views.

The evidence bundle binds each input payload, browser executable, fixture and renderer module to its SHA-256. The recorded Git head identifies the receiver baseline. The input digests identify the actual example and runtime bytes used during execution. To verify the exact source bytes, use the example’s Windows checkout and hash instructions. Published PNG hashes identify the exact captured bytes. The fixture source and screenshots are original material under the repository’s MIT license. Historical human backend decisions apply to the native pilot alone. [Reproduce the source hashes](../examples/triposplat-acceptance/README.md#run-from-a-maintainer-checkout)

## Device scope

The browser results apply to the recorded desktop Edge and NVIDIA configuration. A deployed .NET MAUI build uses Windows WebView2, Android WebView, or WKWebView on iOS and Mac Catalyst. Each packaged target needs its own local module-worker, WebAssembly, shader, lifecycle and resource measurements. [Microsoft HybridWebView platform access](https://learn.microsoft.com/en-us/dotnet/maui/user-interface/controls/hybridwebview?view=net-maui-10.0)

Placement in the example uses authored game coordinates. Host teams still need calibration, collision, scale and accepted runtime-use evidence for individual generated assets. Source permissions, native component terms, generation allowance and promotion are recorded separately.
