# Native GPU handoff for MODEL_TO_PERFORMANCE

Pick up on a conventional Windows x64 workstation with a discrete NVIDIA CUDA GPU. That is the shared target for Audio2Face, GNM and the pending Win64 player tests. A Linux x64 CUDA workstation can qualify Audio2Face. Use Windows x64 for the current GNM profiles and Win64 player tests. Run verification locally on the selected machine.

## Starting point

Use Hephaera `main`. The implementation baseline is `256407069d4e5768c6cfc01ca0a38ecfd216da72`. At that baseline the recorded Bubo revision is `466c7394429a9d571c229bde44b30643367e1f93`, API 2, with catalogue SHA-256 `31c5fcb86fc14221410998c6571fc9e33997bff5bc1f1d58a049cc658cf4eb20`. Always read the checkout's current lock and use its exact clean Bubo build. If the pin has advanced, use the matching harness and report that revision. [Hephaera baseline](https://github.com/TimothyMeadows/Hephaera/pull/288) · [Bubo baseline](https://github.com/TimothyMeadows/Bubo/pull/94)

| Lane | Evidence available | Remaining on the new machine |
| --- | --- | --- |
| Installed host and Blender | Clone and submodule fixtures, editable Blender 4.5.18 source, GLB re-import, contact checks and prepared PCM playback | Reproduce the directed smoke test on the new build before launching providers. |
| Audio2Face | Managed and deterministic worker fixtures | Run NVIDIA regression on an approved WAV. Measure visible contacts after bake and actual playback. Qualify diffusion or Audio2Emotion separately if selected. |
| GNM | Prior genuine CPU exercises with public or synthetic inputs on earlier producer revisions | Run current Head and Prediction with eligible inputs. Verify asymmetry and record whether gaze is available. |
| Hybrid and revisions | Synthetic track ownership, retiming and smile-only reuse | Replace the original articulation with real new speech, retain the intended expression beats and review both candidate versions. |
| Runtime | Synthetic Three.js, Babylon.js, Phaser and Godot playback | Review the real clip in the project's selected engine, actual game build, camera and device. Unity and Unreal also need their native editor and standalone player qualification. |
| Live | Prepared PCM playback and deterministic inference and shutdown fixtures | Run the optional NVIDIA regression live worker on real hardware. Measure device playback, load and interruption. |

[Machine and input prerequisites](#prepare-the-machine-and-inputs) · [Workflow guide](MODEL_TO_PERFORMANCE.md)

## Prepare the machine and inputs

- Use .NET 10, Git, Bash, Node.js, Python and Blender 4.5 LTS. Blender 4.5.18 is the verified baseline. Record operating system and architecture, GPU and driver, worker ABI and tool versions before testing.
- For Audio2Face, build against NVIDIA SDK `1ca0f02535ed774f5dbcd724a31cd486368dc783`, CUDA 12.8–12.9 and TensorRT 10.13–10.x for the pinned implementation. Start with the regression worker and neutral conditioning. Inventory the matching model, solver files and native dependencies, and record the applicable terms for those exact components. For live, build the streaming-capable regression worker with cooperative stop. [Pinned Audio2Face worker instructions](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/resources/model-to-performance/audio2face/README.md)
- For GNM Head and Prediction, use Windows x64 Python 3.12, owned private-memory enforcement, GNM source `c665e65c75c016c48e118fa160d2d3db5fcf3de4` and the registered local dependency and model inventory for each profile. Record the actual execution device for each job. Earlier pose attempts consumed their original allowance and their authorizations expired. Preserve the existing ledger and producer receipts. Use a separately eligible input and current scoped authority for a new run. [Local GNM setup](MODEL_TO_PERFORMANCE.md#local-gnm-sources)
- Prepare an exact reviewed mono WAV from VOICE or a cleared recording, a consented single-performer reference video, and a calibrated expressive rig with the approved body action. Prepare a second calibrated rig for Head reuse. Supply independent visible event windows for the spoken line, plus distinct new dialogue and explicit retime anchors for hybrid. Processing, pairing replacement dialogue, live use and game distribution need applicable rights for each use. The [provider terms guide](MODEL_TO_PERFORMANCE.md#register-an-existing-offline-provider) distinguishes code and weights.
- Authorize the disposable project and its local tool closure before provisioning or running private inputs. Keep the attempt ledger and approvals in the project's existing shared media-state root. Keep performer media, notices and model files in their authorized storage and retain native reports, private reviews and timing evidence with the task. Transfer any existing private state through the approved project storage procedure.

## Establish a verified local build

Create a disposable game project and install Hephaera as a clone or submodule at `<project>/.hephaera/`. From that installation, run the following with Bash. Set `PROJECT` to the absolute disposable project root and `BRIEF` to a project-relative registered performance brief.

```bash
cd "$PROJECT/.hephaera"
bash commands/initialize-bubo-runtime.sh
bash commands/build-bubo-runtime.sh Release
node commands/lib/bubo-runtime.cjs verify
cd "$PROJECT"
bash ./.hephaera/commands/model-to-performance.sh doctor --brief "$BRIEF"
```

Run the [directed fixture](MODEL_TO_PERFORMANCE.md#run-a-directed-take) first. Use the host's `setup` to inspect each selected local closure. Use `provision --execute` only with the exact current authorization and registry inputs. Check declared support, verified installation, smoke test and qualification independently. [Bundle and registration commands](MODEL_TO_PERFORMANCE.md#plan-and-install-a-local-provider-bundle)

## Run disposable Bubo qualification

Use a protected API 2 fixture host to register the provider and follow-up requests in the disposable project. After the harness returns a track, register that exact track, the rig map and applicable track-use grant for the recipe. Use protected `init`, `prepare-rig`, `compose` and `bake` requests with the required rig review. For voiced clips, supply the approved audio asset ID and playable interval on `bake`. Keep private provider media out of the package and timing contexts. Retain the original bake receipt for `verify-package`. The retained harness check must see the original track reference in the recipe. [Pinned Bubo stage contracts and commands](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/resources/model-to-performance/README.md#run-from-a-host)

Run the pinned Bubo harnesses from `<project>/.hephaera/runtime/bubo/`. Set `BUBO` to the absolute clean published apphost path. Read `REVISION` and `CATALOGUE` from the verified host lock and use the SHA-256 of the adjacent trusted `build-info.json` as `BUILD_RECEIPT_SHA256`. Use the registered, project-relative request and protected context for each case. Prepare the expectation document with both source-clock `events` and planned package-clock `visibleEvents` before the first launch. The retained check uses the same expectation bytes. Set `REPORT` to a fresh project-relative path under an existing private evidence directory. Each invocation below starts a real attempt and uses its allowance. Run cases sequentially on a shared GPU. On Windows, use `python` if the installed interpreter exposes that command instead of `python3`.

```bash
(set -o noclobber; python3 tests/test-performance-native-integration.py --case "$CASE" --disposable-fixture \
  --root "$PROJECT" --bubo "$BUBO" --revision "$REVISION" --catalogue "$CATALOGUE" \
  --build-receipt-sha256 "$BUILD_RECEIPT_SHA256" --request "$REQUEST" \
  --context "$CONTEXT" --expectations "$EXPECTATIONS" > "$PROJECT/$REPORT")
```

1. For regression `speech`, select a WAV long enough for at least 20 independently marked visible contact events. Use the same IDs and package-clock windows in `visibleEvents` and the contact annotations. The harness requires each event to match unambiguously and uses upper timing bounds of 40 ms median and 80 ms p95. Before dispatch, check shared WAV attempt capacity for the intended offline and live runs. Bake the actual result with the immutable body action, verify the exported GLB and pair it with the exact playable audio.
2. Run `poses` for a repeatable asymmetric Head sample. Apply its semantic controls to two separately calibrated rig maps. Run `capture` on the permitted video. Verify anatomical side, observed tracking gaps, head ownership and available gaze. Bake and verify the exact outputs.
   For long-window capture, use a consented take with at least one fitting-window seam and a declared cut. Use the exact installed checkpoints, retain `windowFitting` evidence, inspect the seam, closure and gaze in target playback, and measure resource use. [Pinned GNM capture instructions](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/resources/model-to-performance/providers/gnm/README.md#long-captures)
3. Run the same case with `--retained-report "$REPORT"`, `--retained-report-sha256` containing the digest of that successful report, and `--package-request`, `--package-context`, `--observations`, `--observations-sha256` and `--require-runtime`. For speech include `--timing-request` and `--timing-context`. Supply actual candidate and observation evidence for these options. Send stdout to a separate fresh report. [Pinned native harness](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/tests/test-performance-native-integration.py)

## Run the installed Hephaera workflow

For the game candidate, register authorized inputs and invoke the host's `speech`, `poses` and `capture` commands before `init`, as applicable to the selected mode. Those launches produce the private Hephaera source receipts that its recipe admission verifies. Plan separately eligible attempts for this lane and the direct Bubo harness. A direct harness report stays with its original track and fixture package. [Host speech](MODEL_TO_PERFORMANCE.md#local-speech-source) · [Host GNM](MODEL_TO_PERFORMANCE.md#local-gnm-sources)

Compose the hybrid clip with the new speech owning articulation. Verify the old line's mouth motion is gone, the expression beats land correctly and markers, hands and props stay stable. Change only the smile and capture fresh review evidence with zero repeat provider launches. Replace the WAV in a separate revision and confirm speech timing and dependent results refresh.

## Review the selected runtime

Capture full-line playback with final audio at close-up and gameplay distance. Verify two actors, decoded audio timing, pause, seek, resume, interruption, cleanup and preservation of the body action. Record the actual importer, engine build and device. Use the exact reviewed runtime packet and a fresh independent model verdict for each corrected candidate. [Runtime acceptance](MODEL_TO_PERFORMANCE.md#runtime-acceptance-and-promotion) · [Contact measurements](MODEL_TO_PERFORMANCE.md#calibrated-contact-measurements)

- **Unity** needs the matching Unity 6.0 Editor, Windows 64-bit build support, approved offline GLB importer and a clean seed. Run the import and Editor checks, then `--standalone-player` on the intended device. [Pinned Unity instructions](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/tests/performance-unity/README.md)
- **Unreal** needs the matching Unreal 5.6 Win64 editor, UBT/UAT, compatible MSVC and Windows SDK, reviewed imported Content and an audio output. Inspect the imported bindings and PCM before running the cooked player. [Pinned Unreal instructions](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/tests/performance-unreal/README.md)
- **Three.js, Babylon.js, Godot and Phaser** use their project's actual locked version and device. Phaser uses the reviewed 2D atlas and original approved audio identity. [Engine qualification and Phaser handoff](MODEL_TO_PERFORMANCE.md#engine-qualification)

## Run optional live qualification

After offline speech passes, run the following twice with separately authorized selections and sessions. Set `TERMINAL` to `close` for a full drain and `cancel` for interruption while inference is in flight. Use a fresh protected request and private `REPORT` path for each. Use the live-specific expectations schema and mark early events for the cancellation run. Under Windows, add `--device-index INDEX` for an explicitly selected and authorized waveOut output. [Pinned live expectation format and exit codes](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/README.md#opt-in-native-speech-qualification)

```bash
(set -o noclobber; python3 tests/test-performance-live-qualification.py --disposable-fixture \
  --root "$PROJECT" --bubo "$BUBO" --revision "$REVISION" --catalogue "$CATALOGUE" \
  --build-receipt-sha256 "$BUILD_RECEIPT_SHA256" --request "$REQUEST" \
  --context "$CONTEXT" --expectations "$EXPECTATIONS" --terminal "$TERMINAL" > "$PROJECT/$REPORT")
```

Record cooperative stop and forced retirement separately. Measure cold and warm first audio and face, underruns, offsets, GPU and system memory, and cancellation latency on the selected device under game load. Exercise speaker replacement and stale actor callbacks. The default fixture uses a controlled cursor. Actual device position and acoustic latency require measurements with the intended output. [Live host setup](MODEL_TO_PERFORMANCE.md#incremental-local-npc-playback) · [Pinned live harness](https://github.com/TimothyMeadows/Bubo/blob/466c7394429a9d571c229bde44b30643367e1f93/tests/test-performance-live-qualification.py)

## Record completion

Update the private execution record with the exact build and catalogue, worker and driver profiles, tested cases, candidate, timing and playback measurements, and current review references. Record failed or unavailable cases with the missing prerequisite and next command. Keep fixture results, genuine provider execution and production asset acceptance distinct. A qualified run still needs the current distribution grant and an explicit host promotion for shipping.
