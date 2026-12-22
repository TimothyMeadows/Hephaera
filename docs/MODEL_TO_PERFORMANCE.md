# Character performance and lip sync

`MODEL_TO_PERFORMANCE` is an optional downstream workflow. It keeps the selected engine and primary art pipeline, and receives reviewed character, action and dialogue assets by exact file identity. Run the wrapper from a project with Hephaera installed at `.hephaera/`.

## Register an existing offline provider

With a compatible pinned Bubo revision, use `setup --task TASK --selection FILE` to check a local installation. Use `provision --task TASK --selection FILE --execute` to record the verified inventory. Omit `--execute` from `provision` to get the same read-only inventory verification as selected `setup`. `setup --brief FILE` continues to plan general prerequisites.

The provider record identifies the terms that cover the exact code and weights installed on the worker. Google publishes GNM and the public Head v4 weights under Apache 2.0. NVIDIA publishes the Audio2Face-3D SDK under MIT and its public Claire regression weights under the no-charge NVIDIA Open Model License. These regular profiles require no purchased license key. NVIDIA's agreement treats use of its weights as acceptance of the model terms. [GNM](https://github.com/google/GNM) · [Head v4](https://huggingface.co/google/gnm-v4) · [Audio2Face SDK](https://github.com/NVIDIA/Audio2Face-3D-SDK/blob/main/LICENSE.txt) · [Claire weights](https://huggingface.co/nvidia/Audio2Face-3D-v2.3.1-Claire) · [NVIDIA model terms](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/)

Using a recording or video requires separate permission for the intended processing and any game distribution. Optional Audio2Emotion has its own access terms and stays off by default. [Audio2Emotion terms](https://huggingface.co/nvidia/Audio2Emotion-v2.2)

```bash
performance=./.hephaera/commands/model-to-performance.sh
bash "$performance" setup --task forge-line --selection inputs/gnm-registration.json
bash "$performance" provision --task forge-line --selection inputs/gnm-registration.json --execute
```

Use a `hephaera-performance-registration-selection/v1` document with `backend`, `installation`, `terms` and `budgets`. Supported backends are `audio2face-3d-regression`, `gnm-head` and `gnm-prediction`. `installation` and `terms` are exact project-local `{ "path", "sha256" }` references to the Bubo provider inventory and current accepted terms. `budgets` uses `timeoutSeconds`, `maxLogBytes` and optional `maxPrivateBytes`. Set `localSelection` to the current task-local LOCAL selection if LOCAL is an allowed alternative to the project's primary pipeline. An optional `engine` asserts the already selected engine. For Audio2Face, list the exact inventoried `notices/sdk-license.txt` and `notices/model-license.txt` under the tool root in the `notices` array. GNM uses the notices declared in its installation.

Execution also requires an `authorization` reference to a separate `hephaera-performance-registration-authorization/v1` decision. That decision binds `task`, `purpose` set to `verify-existing-local`, `backend`, `installation`, `terms`, the exact `notices` array, `authorized: true`, a current `expiresAt` and distinct `evidence`. For GNM, put its installation-declared notice reference in the authorization array. The shared context uses the exact LOCAL media policy, worker executable and bounded dispatch. It verifies existing files without launching a worker or changing the installation. Downloads, installation, accepted terms, smoke tests and native qualification have independent lifecycles.

The host retains dispatch evidence in the private task cache. Explicit execution adds a receipt under `.hephaera/.cache/tasks/<task>/performance-provider-registration/provider-registrations/`. The receipt confirms verified inventory bytes for its declared target. Inference continues to require current source rights and its own runtime checks.

## Run a directed take

From a Hephaera source checkout with its pinned Bubo runtime built, create two disposable game projects with the synthetic directed inputs. Use a fresh evidence directory under `.local`.

```bash
python tests/test-performance-installed.py --evidence .local/performance-quickstart --prepare-only
```

The harness prints the clone and submodule project paths. It also records their locations in `.local/performance-quickstart/summary.json`. Change into either printed project directory and run these commands in Bash.

```bash
performance=./.hephaera/commands/model-to-performance.sh
brief=inputs/brief.json
manifest=.hephaera/.cache/tasks/performance-fixture/model-to-performance/smith/v1/manifest.json
bash "$performance" --help
bash "$performance" doctor --brief "$brief"
bash "$performance" setup --brief "$brief"
bash "$performance" init --task performance-fixture --asset smith --version v1 --actor smith --brief "$brief"
bash "$performance" inspect --manifest "$manifest"
bash "$performance" compose --manifest "$manifest"
bash "$performance" validate --manifest "$manifest"
bash "$performance" status --manifest "$manifest"
```

`status` reports `composed`. The retained curve peaks at `0.8` at sample `12000`. Use your own project-local assets and evidence for production. This fixture exercises the pinned Bubo CLI with synthetic input and needs neither Blender nor model downloads. `doctor` reports the live pinned capability or the dependency blocker. `setup` reports dependency eligibility without installation.

### Interrupted native operations

`status` reports `nativeOperation` when the version has a retained operation claim. A live host or native process retains its claim. Once the current host proves that the previous owner exited and the recorded Bubo child closed or exited, the next command can take a new claim on the same version. A host that exited before recording launch intent can also be followed. The new claim retains the prior observation. The command reuses any immutable result that Bubo verifies and leaves incomplete attempt files available for diagnosis.

When initialization is incomplete, retry `init` with the same task, asset, version, actor, brief and optional parent manifest. Hephaera checks the retained selection, scope and exact Bubo build. If the native manifest already exists, Hephaera checks its reservation and asks Bubo to validate it before recording initialization. The retry preserves the original manifest and the interrupted operation history.

An interrupted launch with no recorded native PID or verified close remains unresolved. The status points to the retained claim and launch evidence. An older `running` directory has no native process identity. Preserve that state until the earlier operation can be accounted for. Managed installations also enforce their existing baseline maintenance lease.

| Mode | Prepare |
| --- | --- |
| Directed | An exact model and rig map, authored semantic track and timed cues |
| Generated | An approved dialogue take and a matching articulation track |
| Captured | Consented canonical capture with an exact track-use grant and optional separately cleared audio |
| Hybrid | An approved replacement take, its articulation track, a consented capture track and retiming anchors |

Check `doctor` and `--help` for the operation and backend available in the installed runtime. Compose can use eligible imported tracks. Raw capture, speech generation for the face, Blender export, promotion and live playback require their own advertised and verified paths. A missing provider stops that stage without selecting a different provider.

Run the installed fixture without `--prepare-only` to exercise the four modes through the actual Bubo CLI in both layouts. The hybrid case moves the captured lid accent from sample `6000` to `12000` and keeps the replacement jaw and lip closure. The smile revision changes the smile from `0.4` to `0.0` at sample `12000` while keeping the other curves. The fixture uses a synthetic silent WAV and hand-authored source tracks and launches zero inference workers.

## Preparing inputs

Use `hephaera-performance-brief/v1` with `mode`, `recipe`, `model`, `rights`, `purpose`, `acceptance` and finite `budgets`. `recipe` binds a `bubo-performance-recipe/v1` document. Supply `timeoutSeconds`, `maxLogBytes` and an optional `maxPrivateBytes` under `budgets`. Each persisted file reference includes its canonical project-relative path and expected SHA-256 digest. The model-use grant authorizes the same purpose, task, asset, model and optional body input, and cites separately retained evidence.

`acceptance.model` and, when selecting a body action, `acceptance.body` bind `hephaera-performance-source-acceptance/v1` documents. Each decision identifies the exact selected `source`, the approving independent `reviewer` and `modelReview`, a `reason` and the respective `kind` of `source-model` or `source-action`. The `modelReview.subject` is the kind followed by `/` and the source digest. When an existing workflow owns an active manifest, bind that current manifest in the approval's `upstream` reference. Revision of any retained source or approval requires a fresh receiving brief.

The Bubo recipe names the exact face rig map, track inputs, sample clock and output frame rate. A captured or speech source requires its own `bubo-performance-input-authorization/v1` grant binding the track, `model-to-performance` purpose, task, expiry and `capture-retarget` or `speech-animation` scope. Protect source tracks and grants in authorized private storage. Choose visual timing points from the selected recording and record declared retiming anchors for a dub.

To receive dialogue independently, run `admit-voice --task TASK --purpose PURPOSE --selection PATH`. The selection binds a `hephaera-performance-dialogue-use/v1` grant and either the exact recorded PCM or FLOAT WAV or a reviewed preset VOICE output. The recorded selection declares the sample rate and playable frame count. The current receiver verifies those values against the actual WAV. Keep the approved original bytes and use the playable interval of the same take for the face recipe. Consented cloned speech requires a separately qualified receiving path that can validate its approved output without opening private cloning materials.

Older VOICE cloning states may lack exact consent-source identities or reference sizes. If the original bytes are still available and authorized for VOICE, run `voice-pipeline.sh revise --state STATE --version NEW_VERSION --brief BRIEF` with the same validated brief. VOICE records the verified reference sizes in the new version and keeps all existing takes and decisions. This command launches no inference. Performance can use those sizes to admit unrelated metadata and protect copies of private inputs without opening their contents.

Generated and hybrid briefs set `speechAncestry` to the exact receipt for each speech track. The receipt binds the canonical track, original WAV digest, clock and approved playable interval. An Audio2Face `bubo-performance-speech/v1` receipt must match the exact verified host dispatch and retained result. An explicitly imported source can supply `hephaera-performance-speech-ancestry/v1` with the same fields, a separate hashed `evidence` record and an independent passing `reviewer` and `modelReview`. Use `importedSpeechSubject` from `performance-pipeline.cjs` to bind the review to the exact take, track, evidence and timing. A different recording requires matching speech ancestry even when its duration is unchanged.

## Local speech source

Run `speech --task TASK --purpose PURPOSE --selection SPEECH_JSON` before `init` when the pinned runtime advertises `audio2face-3d-regression`. `hephaera-performance-speech-selection/v1` names that `backend`, the usual approved `audio` selection, a `speech-analysis` `authorization` for the exact WAV, an exact local `installation`, its current SDK/model `terms`, a named `map`, and finite `budgets`. Bind the task-local `localSelection` when the project's primary pipeline differs from LOCAL. The host uses the existing LOCAL media policy and canonical shared media state. The native runtime verifies the bounded installation and reserves the source's attempt before running the worker. This route accepts a registered versioned local installation, and leaves provider qualification pending until measured playback evidence exists.

The source operation returns a private track and receipt. Bind a separate `speech-animation` grant for that track in the recipe, and include the returned receipt under `speechAncestry`. Add the full recipe during `init` once its exact sources are known. Windows and Linux x64 installations require the pinned NVIDIA SDK, compatible CUDA and TensorRT, exact worker and model inventory and applicable terms.

## Local GNM sources

Run `poses` or `capture` before `init`. `doctor` must list the selected GNM operation and backend from the verified Bubo revision. This route initially requires a registered Windows x64 Python 3.12 and GNM model closure, current rights and terms, and finite process, memory and log budgets. The host uses the existing LOCAL media policy and `.hephaera/.cache/local-media/shared-state`. The commands install nothing and reserve attempts through Bubo's shared native owner.

```bash
bash "$performance" poses --task forge-line --selection private/pose-selection.json
bash "$performance" capture --task forge-line --selection private/capture-selection.json
```

Use `hephaera-performance-gnm-selection/v1` with `backend` (`gnm-head` for `poses`, `gnm-prediction` for `capture`), exact `installation`, `terms`, `source` and `authorization` references, and `budgets` including `maxPrivateBytes`. Set `localSelection` to the task's LOCAL selection when STYLE has a different primary pipeline. The optional `engine` only asserts the current project engine. Use the pinned Bubo provider guide for the source, installation and authority document fields. Every persisted file reference includes its canonical project-relative path and SHA-256.

For capture, supply `capturePreparation` as a digest-bound `hephaera-performance-capture-preparation/v1` record containing `task`, exact `source`, `original` video, prepared `rgb`, `timeline`, the selected `performer`, the `decoder` identity, and an exact `evidence` reference documenting the preparation. Consent must cover this same source, original and performer. Preparation happens separately with authorized footage. The command opens the exact prepared buffers and does not acquire footage or select a performer. The original recording stays out of the GNM worker and portable package.

Both commands return the private `track` and `evidence` identities. Hephaera retains the request, protected context, result and preparation lineage under the task's inference dispatch. Use the authored pose or separately authorize the captured result for retargeting in the performance recipe. These tracks remain unqualified until the actual rig, performance and runtime playback pass review. `node --test tests/test-performance-gnm-host.cjs` exercises the host boundary using synthetic inputs and a fixture transport.

## Corrections and review

For an installed runtime that advertises Blender authoring, add `authoring` to the brief before initializing the version. It takes the exact editable `.blend` as `source`, an absolute executable path and digest as `blender`, and `authorization` using `bubo-performance-input-authorization/v1` with `rig-authoring` scope. Use the same certified 4.5 LTS executable throughout. Optionally name an existing `bodyClip`. For generated and hybrid takes, set `audio` with `assetId`, `playableStart` of `"0"` and `playableEnd` equal to the take's master clock length. The portable inventory refers to that separately played audio asset.

When the approved model and editable source are separate files, or the brief names a body clip, set `authoring.correspondence` to an exact `hephaera-performance-authoring-correspondence/v1` receipt. This applies to clips embedded in the approved editable model as well as clips received from a reviewed body action. The receipt binds the approved `model`, editable `source`, calibrated `rig`, optional `body` and selected `bodyClip`. The independent reviewer checks topology, bind pose and the clip binding on those exact inputs. Use `authoringSubject` from `performance-pipeline.cjs` to form the model-review subject for that input set.

```bash
bash "$performance" prepare-rig --manifest "$manifest"
bash "$performance" review --manifest "$manifest"
bash "$performance" record --manifest "$manifest" --kind rig --reviewer "$rig_reviewer" --evidence "$rig_decision"
bash "$performance" compose --manifest "$manifest"
bash "$performance" bake --manifest "$manifest"
bash "$performance" export --manifest "$manifest"
bash "$performance" verify-package --manifest "$manifest"
```

Set the reviewer and decisions from the actual review invocation. Choose the available adversarial model or an independent reviewer at a strictly higher reasoning effort than the worker. Preserve the technical result and the full model verdict. A request for revision goes back to the worker and requires a changed subject and fresh model invocation before acceptance.

A session that exposes model and worker invocations can use `runReviewLoop` in `commands/lib/performance-release.cjs`. Its session adapter reports available reviewer profiles, invokes the selected reviewer and sends findings to the worker. It only records receipts returned by real model invocations and requires a corrected version to identify its exact parent manifest. The shell command accepts these receipts through `record` when the session dispatches review separately.

Pass `--parent-manifest` with a new `--version` to retain the old candidate and immutable ancestry. Reuse unchanged authorized imported tracks when adjusting an authored expression. A changed audio take needs new articulation and review. Review the actual export with final audio at both close-up and gameplay distances when the installed toolchain supports the round trip.

The host retains the exact bake receipt returned by the native run. Export, baked validation and package verification re-admit that receipt and the original authored artifacts. If a receipt drifts, start a fresh version with the required source and review evidence.

Task state and private dispatcher receipts live below `.hephaera/.cache/tasks/<task>/`. The version manifest and composition are held in `model-to-performance/<asset>/<version>/`. Native candidate staging is allocated under `.art-staging/model-to-performance/<task>/<asset>/<version>/`. Explicit eligible promotion and verified engine playback govern what reaches game assets.

## Rig control calibration

Use an eligible Bubo pin to exercise the exact rig after `prepare-rig`. Bind the returned `rigReceipt` and `inspection` references in a `bubo-performance-calibration-plan/v1`. Declare isolated `peaks` by semantic `channel` and in-range `value`. Declare `pairs` by ID and the two controls to exercise together, or supply an empty pair list. The [Bubo plan format](../runtime/bubo/resources/model-to-performance/README.md#rig-control-calibration) lists the bounds and artifacts.

```bash
bash "$performance" calibrate --manifest "$manifest" --calibration "$calibration_plan"
```

Open the editable diagnostic clip to inspect its neutral, isolated holds, paired controls and return to neutral. The result links both private receipts, the fresh Blender verification, and coverage for inspected and exercised controls. Include the diagnostic in the independent rig review when useful. Exercise actual surface contact with the separate probe measurements below.

Run the synthetic installed check with `python tests/test-performance-installed.py --evidence .local/rig-check --blender "$blender" --calibrate`.

## Calibrated contact measurements

After baking, use a pin that advertises `contact-qa` to measure lip contact, tooth clearance and deformation on a fresh Blender 4.5 import of the verified portable GLB.

```bash
bash "$performance" contact-qa --manifest "$manifest" --probes "$calibrated_probes"
```

The `bubo-performance-contact-probes/v1` JSON binds the exact portable GLB path and SHA-256, the `PerformanceFace` clip, its master clock and `meters` as the measurement unit. Calibrate the actual triangle indices and barycentric points on the imported mesh, set geometry-relative tolerances, and supply windows with exact decimal sample ticks. Use independently marked visual event windows for closures. The Bubo [contact measurement format](../runtime/bubo/resources/model-to-performance/README.md) defines each probe type.

The command reports `passed`, `failureCount` and `passCount`. A successful command with `passed: false` has measured threshold violations. An execution error means no usable result was retained. The private report includes per-window observations, and its host receipt links the exact manifest, bake receipt, candidate, probes and calibrated rig review. Share it with the independent reviewer as technical evidence. Creative acceptance and engine playback evidence remain separate.

To verify the synthetic contact fixture in both disposable install layouts, build the exact pinned Bubo runtime and supply an existing Blender 4.5 LTS executable.

```bash
python tests/test-performance-installed.py --evidence .local/contact-check --blender "$blender" --contact-qa
```

The test keeps both private measurement outcomes and rejects stale probes. The default installed fixture runs without Blender.

## Runtime acceptance and promotion

Store runtime evidence inside the active task. A `hephaera-performance-runtime/v1` document records `qualification` as `production` or `fixture`, exact manifest and package references, `clip`, `clock`, and the engine receipt identity. The `engine` object uses `id`, `contractSha256`, `definitionSha256` and `registrySha256`. Include the hashed game `build` evidence, observations for the actual `device`, and the exact runtime `audio` interval and hashed `audioFile` for voiced performances.

Record boolean observations in `checks` for `actualEngine`, `normalSpeed`, `closeUp`, `gameplayCamera`, `bodyOwnership`, `pause`, `seek`, `interrupt`, `cleanup`, `twoActors` and `audioSync`. Capture timing under `timing` with `maxDriftSamples`, `displayFramesPerSecond` and `observedFrames`. Supply distinct hash-bound `closeUp`, `gameplay`, `playbackLog` and `profile` artifacts. Production acceptance requires the measured drift to stay within one displayed frame. The audio check applies to voiced performances.

```bash
bash "$performance" review --manifest "$manifest" --runtime-evidence "$runtime_evidence"
bash "$performance" record --manifest "$manifest" --kind final-model --reviewer "$final_reviewer" --evidence "$final_decision"
bash "$performance" promote --manifest "$manifest" --destination assets/models/smith-forge --authorization "$publication_authority"
```

The final decision binds the exact portable package fingerprint and the task-local `reviewedRuntimePath` printed by `review`. Its `modelReview.subject` binds the SHA-256 of that runtime packet. Fixture evidence can be recorded for development. Promotion requires current production evidence, a passing independent final model decision and an explicit `hephaera-performance-promotion-authorization/v1` grant tying the task, exact manifest, package, decision event, destination, expiry and separate rights evidence to the release. Voiced clips require the separately distributed audio file matching the approved and reviewed WAV bytes. Promotion copies only `package.json`, `performance.glb` and `bindings.json` into the fresh destination.

After an interrupted promotion, rerun it with the same manifest and destination. The destination's private recovery records bind the exact stage directory and native move. Current verification can finish a valid interrupted receipt. Expired or revoked authority can still withdraw a physically verified unreceipted directory. The command preserves any replacement entries it detects and reports the private recovery location if a replacement appears during withdrawal.

## Engine qualification

The verified Bubo `model-to-performance/engines` resources include the shared package reader, engine playback ports and the offline curve converter. The game owns its actual audio driver, playback clock, character lifetime and camera. Each test below used synthetic content.

| Target | Evidence |
| --- | --- |
| Three.js r182 | Two-actor hardware playback in Edge 159 with RTX Spark. A Blender-exported GLB played in the same browser against a silent Web Audio output clock. Windows CI also requires the synthetic playback fixture on Edge SwiftShader. Acoustic timing remains unqualified. |
| Babylon.js 9.40.0 | Imported the GLB through NullEngine. Hardware renderer playback remains unqualified. |
| Phaser | Exercised the 2D sprite playback port with a timing fixture. |
| Unity | Included a C# receiver shim. Editor and target-device verification remain pending. |
| Unreal and Godot | Included receiver source. Editor and target-device verification remain pending. |

## Buffered local NPC playback

Use this optional path when the pinned runtime advertises `performance.bufferedPlayback` and you have a completed dialogue take and a prepared face track. The game supplies the cursor for audio actually played by its device.

```bash
bash "$performance" stream --task forge-line --selection private/buffered-line-selection.json
```

A `hephaera-performance-buffered-selection/v1` document binds the exact Bubo `open` JSON, the approved `audio` selection and finite `budgets`. Optional `engine` asserts the selected engine. The open request has `optIn: true`, a fresh UUID and positive actor generation, exact WAV and prepared face references, an authorized sample interval and its session limits. The dialogue grant and separate buffered playback grant use purpose `model-to-performance-buffered-live`. Verify the game actor's rig and channel order before presenting a pose.

Start the command and connect a same-user local client to the endpoint named by the verified prefix (currently `bubo-face-`) followed by the lowercase, dash-free session UUID. Follow the [Bubo protocol](../runtime/bubo/docs/BUFFERED_FACE_PLAYBACK.md) to open, push, read and present audio, then flush and close or cancel. The command emits its final JSON after the session ends. Closure evidence lives in the task's private `performance-stream` directory. The game supplies its audio driver and handles interruptions and speaker reuse. The available profile uses prepared PCM and face curves. Native live inference, synthesis and latency on an actual playback device require separate qualification.
