# Character performance and lip sync

`MODEL_TO_PERFORMANCE` is an optional downstream workflow. It keeps the selected engine and primary art pipeline, and receives reviewed character, action and dialogue assets by exact file identity. Run the wrapper from a project with Hephaera installed at `.hephaera/`.

## Choose a mode and start locally

| Mode | Start with | Performance |
| --- | --- | --- |
| Directed | A reviewed model, calibrated rig map and authored cues | A silent reaction or authored expression layer |
| Generated | An approved dialogue take and its articulation track | Lip sync, with optional authored expression and gaze |
| Captured | A consented canonical capture, exact track-use grant and optional separately cleared audio | Observed facial movement transferred to the target rig |
| Hybrid | A consented capture, approved replacement take and articulation track, plus retime anchors | Retimed expression with the replacement speech owning articulation |

Start with the [directed fixture](#run-a-directed-take) to check the installed workflow without Blender or model weights. For a production take, resolve the exact model, rig and body action first. Use `doctor --brief FILE` to inspect the pinned build and `setup --brief FILE` to check the brief's prerequisites. Eligible imported tracks and explicitly timed visemes can feed composition without native inference. [Preparing inputs](#preparing-inputs) · [Timed visemes](#author-speech-with-timed-visemes)

Baking produces an editable Blender source, a verified GLB and the face bindings. The game loads the separately cleared dialogue asset and samples the face at the actual audio playback position. Prerecorded playback uses the delivered assets and the game engine. [Runtime acceptance and promotion](#runtime-acceptance-and-promotion)

Use the [native GPU handoff](MODEL_TO_PERFORMANCE_NATIVE_HANDOFF.md) for the remaining provider and target-device checks. A standard Windows x64 NVIDIA CUDA workstation covers the Audio2Face, GNM and pending Win64 lanes. Linux x64 is also a supported Audio2Face target. The [engine](#engine-qualification) and [provider](#provider-and-asset-verification) tables describe the evidence available today.

## Plan and install a local provider bundle

Use an existing reviewed, project-local tool closure and its `bubo-performance-provider-bundle/v1` manifest. Pin the source, model revision and target, toolchain, dependency versions, local cache layout, notices and exact file inventory. For the current backend-specific build and registration rules, see the Bubo provider registration guide via the pinned checkout.

A `hephaera-performance-bundle-provision-selection/v1` document binds the exact manifest reference and finite budgets. The project must resolve an explicit LOCAL media selection. To execute, add the exact current bundle authorization, which identifies the selected manifest, accepted terms, installation destination and distinct supporting evidence. The materialization installs only local files already in the authorized source closure. The plan reports the exact installation size and zero download bytes.

```bash
performance=./.hephaera/commands/model-to-performance.sh
bash "$performance" setup --task forge-line --bundle --selection private/provider-bundle-selection.json
bash "$performance" provision --task forge-line --bundle --selection private/provider-bundle-selection.json --execute
```

The verified version is staged at `.hephaera/.cache/tools/model-to-performance/<backend>/<target>/<version>`. Use its payload directory in the separate provider registration selection and retain the adjacent private receipt. Materialization verifies the copied inventory. Registration, provider launch, model terms and game-asset acceptance keep their own exact evidence.

A later bundle can reuse inventoried dependencies from the same provider family. Include those files in its own manifest and authorization. Keep the take, source controls, generated tracks and original authorization evidence in their existing private locations.

## Register an existing offline provider

With a compatible pinned Bubo revision, use `setup --task TASK --selection FILE` to check a local installation. Use `provision --task TASK --selection FILE --execute` to record the verified inventory. Omit `--execute` from `provision` to get the same read-only inventory verification as selected `setup`. `setup --brief FILE` continues to plan general prerequisites.

The provider record identifies the terms that cover the exact code and weights installed on the worker. Google publishes GNM and the public Head v4 weights under Apache 2.0. NVIDIA publishes the Audio2Face-3D SDK under MIT and its public Claire regression weights under the no-charge NVIDIA Open Model License. These regular profiles require no purchased license key. NVIDIA's agreement treats use of its weights as acceptance of the model terms. [GNM](https://github.com/google/GNM) · [Head v4](https://huggingface.co/google/gnm-v4) · [Audio2Face SDK](https://github.com/NVIDIA/Audio2Face-3D-SDK/blob/main/LICENSE.txt) · [Claire weights](https://huggingface.co/nvidia/Audio2Face-3D-v2.3.1-Claire) · [NVIDIA model terms](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/)

Using a recording or video requires separate permission for the intended processing and any game distribution. Optional Audio2Emotion has its own access terms and stays off by default. [Audio2Emotion terms](https://huggingface.co/nvidia/Audio2Emotion-v2.2)

```bash
performance=./.hephaera/commands/model-to-performance.sh
bash "$performance" setup --task forge-line --selection inputs/gnm-registration.json
bash "$performance" provision --task forge-line --selection inputs/gnm-registration.json --execute
```

Use a `hephaera-performance-registration-selection/v1` document with `backend`, `installation`, `terms` and `budgets`. Select an advertised backend from `audio2face-3d-regression`, `audio2face-3d-diffusion`, `gnm-head` and `gnm-prediction`. `installation` and `terms` are exact project-local `{ "path", "sha256" }` references to the Bubo provider inventory and current accepted terms. `budgets` uses `timeoutSeconds`, `maxLogBytes` and optional `maxPrivateBytes`. Set `localSelection` to the current task-local LOCAL selection if LOCAL is an allowed alternative to the project's primary pipeline. An optional `engine` asserts the already selected engine. For Audio2Face, list the exact inventoried `notices/sdk-license.txt` and `notices/model-license.txt` under the tool root in the `notices` array. GNM uses the notices declared in its installation.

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

Check `doctor` and `--help` for the operation and backend available in the installed runtime. Compose can use eligible imported tracks. Raw capture, speech generation for the face, Blender export, promotion and live playback require their own advertised and verified paths. A missing provider stops that stage without selecting a different provider.

Run the installed fixture without `--prepare-only` to exercise the four modes through the actual Bubo CLI in both layouts. The hybrid case moves the captured lid accent from sample `6000` to `12000` and keeps the replacement jaw and lip closure. The smile revision changes the smile from `0.4` to `0.0` at sample `12000` while keeping the other curves. The fixture uses a synthetic silent WAV and hand-authored source tracks and launches zero inference workers.

## Preparing inputs

Use `hephaera-performance-brief/v1` with `mode`, `recipe`, `model`, `rights`, `purpose`, `acceptance` and finite `budgets`. `recipe` binds a `bubo-performance-recipe/v1` document. Supply `timeoutSeconds`, `maxLogBytes` and an optional `maxPrivateBytes` under `budgets`. Each persisted file reference includes its canonical project-relative path and expected SHA-256 digest. The model-use grant authorizes the same purpose, task, asset, model and optional body input, and cites separately retained evidence.

For a voiced Blender performance that will claim calibrated speech contact, set `"speechQuality": "calibrated-contact"` in the brief before initialization. The quality selection belongs to the immutable version and requires passing contact and visual timing receipts at final review.

`acceptance.model` and, when selecting a body action, `acceptance.body` bind `hephaera-performance-source-acceptance/v1` documents. Each decision identifies the exact selected `source`, the approving independent `reviewer` and `modelReview`, a `reason` and the respective `kind` of `source-model` or `source-action`. The `modelReview.subject` is the kind followed by `/` and the source digest. When an existing workflow owns an active manifest, bind that current manifest in the approval's `upstream` reference. Revision of any retained source or approval requires a fresh receiving brief.

The Bubo recipe names the exact face rig map, track inputs, sample clock and output frame rate. A captured or speech source requires its own `bubo-performance-input-authorization/v1` grant binding the track, `model-to-performance` purpose, task, expiry and `capture-retarget` or `speech-animation` scope. Protect source tracks and grants in authorized private storage. Choose visual timing points from the selected recording and record declared retiming anchors for a dub.

To receive dialogue independently, run `admit-voice --task TASK --purpose PURPOSE --selection PATH`. The selection binds a `hephaera-performance-dialogue-use/v1` grant and either the exact recorded PCM or FLOAT WAV or a reviewed VOICE output. The recorded selection declares the sample rate and playable frame count. The receiver verifies those values against the actual WAV. Keep the approved original bytes and use the playable interval of the same take for the face recipe.

For a reviewed cloned take, set `scope` to `cloned-output-facial-performance` and include `expiresAt` in the dialogue-use grant. The exact `take` binds the approved VOICE state and rendered WAV. The separate `evidence` identifies the performer's downstream authorization for this task and purpose. The receiver checks the current technical and independent content decisions and the original production consent retained in private VOICE state without opening original recordings, transcripts, or source evidence. QA-only clone consent cannot authorize this route.

For a legacy VOICE version without the retained consent projection, use an authorized VOICE revision. Import the same rendered WAV and its verified provenance into the fresh version and record current technical and content decisions. The revision can reuse the existing rendered bytes. Private facial-use authorization covers animation and fixture review of the original WAV.

For production review of a cloned take, set `publicUse` on the facial-use grant to the exact task-local `hephaera-performance-clone-distribution/v1` record. It binds the performance `task` and `purpose`, exact `take.state` and `take.output`, and exact VOICE `publishedFile`. Include `allowed: true`, `expiresAt` and an `evidence` reference for the downstream distribution permission. The published WAV must retain current VOICE runtime acceptance, distribution authority and clone disclosure. When promoting the performance, reference the same downstream grant as `audioDistribution.rights`. The portable package includes the playable asset ID and interval.

Older VOICE cloning states may lack exact consent-source identities or reference sizes. If the original bytes are still available and authorized for VOICE, run `voice-pipeline.sh revise --state STATE --version NEW_VERSION --brief BRIEF` with the same validated brief. VOICE records the verified reference sizes in the new version and keeps all existing takes and decisions. This command launches no inference. Performance can use those sizes to admit unrelated metadata and protect copies of private inputs without opening their contents.

Generated and hybrid briefs set `speechAncestry` to the exact receipt for each speech track. The receipt binds the canonical track, original WAV digest, clock and approved playable interval. An Audio2Face `bubo-performance-speech/v1` receipt must match the exact verified host dispatch and retained result. An explicitly imported source can supply `hephaera-performance-speech-ancestry/v1` with the same fields, a separate hashed `evidence` record and an independent passing `reviewer` and `modelReview`. Use `importedSpeechSubject` from `performance-pipeline.cjs` to bind the review to the exact take, track, evidence and timing. A different recording requires matching speech ancestry even when its duration is unchanged.

### Layer expression over speech

When `doctor` reports `recipeExpressionResidual` as `bubo-performance-recipe/v2` and `expressionResidual` as `bubo-performance-expression-residual/v1` under `capability.schemaVersions`, use that v2 recipe schema to opt into calibrated expression over generated or replacement speech. Add an `expressionResidual` profile with `schemaVersion` set to `bubo-performance-expression-residual/v1` and a `rules` array. This example selects an authored smile over a separately calibrated lip seal.

```json
{
  "channel": "smile-left",
  "closureChannel": "lip-seal",
  "expressionSource": "authored",
  "maximumResidual": 0.5,
  "closureThreshold": 0.75
}
```

Choose unsigned shape controls from the rig's expression and articulation regions and set the speech closure threshold at least 0.001 above its calibrated neutral. The replacement speech track owns the closure on the approved playable audio clock. A hybrid recipe can explicitly select `capture` for a named expression on its already authorized capture track. The separate track scopes and exact speech ancestry still apply. A `bubo-performance-recipe/v1` continues to use its original mixer and package format. An older pinned runtime reports the missing v2 capability before native dispatch.

### Author speech with timed visemes

Use authored timed visemes when you have exact sample cues and a reviewed control table for the target rig. Start with the approved recording’s decoded playable interval. Express each cue as a sample offset from that interval’s start. The cue sheet supplies calibrated channel neutrals, named viseme poses, and their strictly increasing sample positions. [Bubo cue-sheet example](https://github.com/TimothyMeadows/Bubo/blob/b1677386a23b9e36ba90071b6109638b3d96f074/resources/model-to-performance/README.md#author-speech-with-timed-visemes)

From the game root, resolve the tool from the pinned, audited Bubo catalogue and write the track to a fresh file in approved private storage. The sample paths below represent your selected private authoring directory.

```bash
compiler=$(node ./.hephaera/commands/lib/bubo-runtime.cjs resource model-to-performance/authoring/timed_visemes.py) &&
  (set -o noclobber; python3 -I -B "$compiler" < private/timed-visemes.json > private/authored-speech.track.json)
```

Register the output as an imported `speech` track. The imported-speech ancestry binds the exact track, the original approved WAV, its decoded clock and playable interval, and the independent review evidence. Include the cue sheet and control table in that evidence. Select `generated` for this speech on its own or `hybrid` when replacing articulation in an authorized capture. Run the usual contact, full-line listening and actual-engine checks on the new candidate. This route uses authored sample positions and needs no inference package.

To check a real take, prepare a dialogue selection and receiving brief with the existing audio and track grants and the independent imported-speech review. These commands consume that evidence and retain the exact authorized identities. A successful `compose` verifies the workflow handoff and produces curves for the next bake and playback checks.

```bash
performance=./.hephaera/commands/model-to-performance.sh
manifest=.hephaera/.cache/tasks/forge-line/model-to-performance/blacksmith/take-01/manifest.json
bash "$performance" admit-voice --task forge-line --purpose model-to-performance --selection private/dialogue-selection.json
bash "$performance" init --task forge-line --asset blacksmith --version take-01 --actor smith --brief private/brief.authored-speech.json
bash "$performance" compose --manifest "$manifest"
bash "$performance" validate --manifest "$manifest"
```

## Local speech source

Run `speech --task TASK --purpose PURPOSE --selection SPEECH_JSON` before `init` when the pinned runtime advertises the selected Audio2Face backend. `hephaera-performance-speech-selection/v1` names the approved `audio` selection, a `speech-analysis` `authorization` for the exact WAV, an exact local `installation`, its current SDK/model `terms`, a named `map`, and finite `budgets`. The optional `backend` defaults to `audio2face-3d-regression`. Bind the task-local `localSelection` when the project's primary pipeline differs from LOCAL. The host uses the existing LOCAL media policy and canonical shared media state. The native runtime verifies the bounded installation and reserves the source's attempt before running the worker. This route accepts a registered versioned local installation and leaves provider qualification pending until measured playback evidence exists.

For offline diffusion, set `backend` to `audio2face-3d-diffusion` after `doctor` confirms that the pinned runtime advertises it. Register the matching installation with `profile` set to `diffusion`, the selected model `identityIndex` from 0 through 2, and its exact `cadence` as a `{ "numerator", "denominator" }` frame-rate ratio. The permitted rate is 1 through 60 frames per second. Bind the terms to that exact installation. The offline receipt identifies the selected backend, model identity and measured cadence. Incremental playback uses the regression profile.

When the verified runtime advertises `performance.audio2FaceConditioning`, an offline selection can add `conditioning` with `profile: "audio2emotion-v2.2"` and exact `installation` and `terms` file identities. Neutral conditioning remains the default. Use a separate closed v2.2 tool directory and the Bubo worker rebuilt against the pinned SDK. The applicable model terms authorize internal facial animation and bind both installations and the exact WAV interval. For a reviewed VOICE take, Hephaera checks that interval against the retained technical measurement before reading the WAV. The host preserves these identities in private speech ancestry and checks current authority again on reuse. The existing live route uses neutral regression. [NVIDIA restricted model and access terms](https://huggingface.co/nvidia/Audio2Emotion-v2.2)

The source operation returns a private track and receipt. Bind a separate `speech-animation` grant for that track in the recipe, and include the returned receipt under `speechAncestry`. Add the full recipe during `init` once its exact sources are known. Windows and Linux x64 installations require the pinned NVIDIA SDK, compatible CUDA and TensorRT, exact worker and model inventory and applicable terms.

## Local GNM sources

Run `poses` or `capture` before `init`. `doctor` must list the selected GNM operation and backend from the verified Bubo revision. This route initially requires a registered Windows x64 Python 3.12 and GNM model closure, current rights and terms, and finite process, memory and log budgets. The host uses the existing LOCAL media policy and `.hephaera/.cache/local-media/shared-state`. The commands install nothing and reserve attempts through Bubo's shared native owner.

```bash
bash "$performance" poses --task forge-line --selection private/pose-selection.json
bash "$performance" capture --task forge-line --selection private/capture-selection.json
```

Use `hephaera-performance-gnm-selection/v1` with `backend` (`gnm-head` for `poses`, `gnm-prediction` for `capture`), exact `installation`, `terms`, `source` and `authorization` references, and `budgets` including `maxPrivateBytes`. Set `localSelection` to the task's LOCAL selection when STYLE has a different primary pipeline. The optional `engine` only asserts the current project engine. Use the pinned Bubo provider guide for the source, installation and authority document fields. Every persisted file reference includes its canonical project-relative path and SHA-256.

For footage already prepared elsewhere, supply `capturePreparation` as the exact `hephaera-performance-capture-preparation/v1` record containing `task`, exact `source`, `original` video, prepared `rgb`, `timeline`, the selected `performer`, the `decoder` identity, and an exact `evidence` reference documenting preparation. The separate `gnm-capture` consent covers the same source, original and performer. The GNM worker receives the prepared buffers and leaves the original recording outside the worker and portable package.

### Prepare an authorized video locally

When `doctor` advertises `prepare-capture` and the `captureSelection` schema, run the CPU preparation before creating the GNM source packet.

```bash
bash "$performance" prepare-capture --task forge-line --selection private/prepare-capture.json
```

`hephaera-performance-prepare-capture-selection/v1` contains exact project-local file identities for `original`, `captureSelection` and `authorization`, plus `ffmpeg` with its absolute executable path and SHA-256. Specify finite `budgets.timeoutSeconds` up to 900 and `budgets.maxLogBytes` between 1 KiB and 2 MiB. Use `engine` to assert the current engine if needed. Use `maxPrivateBytes` only with the supported Windows process limit. CPU preparation uses the current art policy and an existing compatible FFmpeg, independently of LOCAL media selection and GNM setup. The native fixture was verified with FFmpeg 8.0.1 on Linux ARM64.

Linux CI verifies the archive and executable of the [pinned FFmpeg 8.0.1 x64 build](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-02-28-12-59). The installed clone and submodule tests record the decoder SHA-256, selected frame timestamps and prepared output identities using a synthetic clip with an unused audio stream. Run the same checks on a clean checkout with `python3 tests/test-performance-installed.py --evidence .local/capture-check --capture-ffmpeg /absolute/path/to/ffmpeg` after building the recorded Bubo runtime.

The `bubo-performance-capture-selection/v1` file names the exact `original`, one `performer`, a zero-based `videoStream` among video streams excluding attached pictures, `width` and `height`, and the exact decimal source `origin`, master-clock `offset`, rational `timebase` and sample `clock`. Set `mirrored` to match the prepared pixels. Supply the exact decoded `pts`, a `shot` ID for each frame's cut segment, and one `roi` as `[left, top, right, bottom]` in oriented, letterboxed raster pixels or `null` for explicit tracking loss. The decoder checks the complete selected frame list. It decodes video only. Use MP4, MOV, MKV or WebM up to 2 GiB, with at most 6,000 frames, 4,096 pixels per side and 512 MiB of RGB.

The `bubo-performance-capture-preparation-consent/v1` grant binds `task`, `purpose` set to `model-to-performance`, `scope` set to `prepare-gnm-capture`, the exact `original` and ROI `selection`, `performer`, `decoderSha256`, `expiresAt` and `authorized: true`. The private preparation result returns exact `rgb`, `timeline`, `evidence` and host `capturePreparation` references. Use its `rgb` and `timeline` and the same original, performer and clock in the immutable `bubo-gnm-source/v1` capture file. Set `capturePreparation` in the GNM operation selection to the returned host reference. Keep the preparation consent current and obtain separate `gnm-capture` consent for that exact source. Keep both preparation and capture evidence under the task's protected storage.

Both commands return the private `track` and `evidence` identities. Hephaera retains the request, protected context, result and preparation lineage under the task's inference dispatch. Use the authored pose or separately authorize the captured result for retargeting in the performance recipe. These tracks remain unqualified until the actual rig, performance and runtime playback pass review. `node --test tests/test-performance-gnm-host.cjs` exercises the host boundary using synthetic inputs and a fixture transport.

## Prepare an editable rigid facial insert

When `doctor` lists `prepare-rig-copy` and schema `bubo-performance-rig-preparation/v1`, you can attach an existing unweighted facial piece, such as a lower-teeth insert, to an existing single-segment deform bone before `init`.

```bash
bash "$performance" prepare-rig-copy --task forge-line --selection private/rig-copy.json
```

In the `hephaera-performance-rig-copy-selection/v1` document, supply exact `{ "path", "sha256" }` references for `source`, `plan`, `review` and `authorization`. Supply the absolute executable path and digest for `blender`, finite `budgets` and optionally the current `engine`. Use the existing `rig-authoring` grant for the original editable `.blend`. The `bubo-performance-rig-preparation/v1` plan names those exact source bytes and their existing rig fingerprint, one isolated `mesh`, its existing `armature` and `modifier`, the existing deform `bone`, one full-strength authored `mask` covering the insert, and `vertexCount` from 3 to 16,384. Obtain an independent model decision for `rig-preparation/<plan SHA-256>` using the existing review receipt format.

The command keeps the original editable source intact and retains a private `rigCopy` host receipt alongside the native candidate, inspection and verification references. For a performance version that uses the new candidate, select its exact `.blend` and new rig fingerprint, supply current authorization for that copy, and obtain the ordinary editable-source correspondence and rig review. Run calibration on the selected copy before proceeding to bake. This capability covers one rigid insert with authored inputs. Flexible facial weights, bone changes and topology repairs use the existing rigging workflow.

## Corrections and review

For an installed runtime that advertises Blender authoring, add `authoring` to the brief before initializing the version. It takes the exact editable `.blend` as `source`, an absolute executable path and digest as `blender`, and `authorization` using `bubo-performance-input-authorization/v1` with `rig-authoring` scope. Use the same certified 4.5 LTS executable throughout. Optionally name an existing `bodyClip`. For generated and hybrid takes, set `audio` with `assetId`, `playableStart` of `"0"` and `playableEnd` equal to the take's master clock length. The portable inventory refers to that separately played audio asset.

When the approved model and editable source are separate files, or the brief names a body clip, set `authoring.correspondence` to an exact `hephaera-performance-authoring-correspondence/v1` receipt. This applies to clips embedded in the approved editable model as well as clips received from a reviewed body action. The receipt binds the approved `model`, editable `source`, calibrated `rig`, optional `body` and selected `bodyClip`. The independent reviewer checks topology, bind pose and the clip binding on those exact inputs. Use `authoringSubject` from `performance-pipeline.cjs` to form the model-review subject for that input set.

```bash
bash "$performance" review --manifest "$manifest" --kind inputs
bash "$performance" record --manifest "$manifest" --kind inputs --reviewer "$inputs_reviewer" --evidence "$inputs_decision"
bash "$performance" prepare-rig --manifest "$manifest"
bash "$performance" review --manifest "$manifest"
bash "$performance" record --manifest "$manifest" --kind rig --reviewer "$rig_reviewer" --evidence "$rig_decision"
bash "$performance" compose --manifest "$manifest"
bash "$performance" bake --manifest "$manifest"
bash "$performance" review --manifest "$manifest" --kind performance
bash "$performance" record --manifest "$manifest" --kind performance --reviewer "$motion_reviewer" --evidence "$motion_decision"
bash "$performance" export --manifest "$manifest"
bash "$performance" verify-package --manifest "$manifest"
```

For `inputs`, inspect the validated model, body action, rig, selected dialogue, source tracks, timing and direction together. For `performance`, inspect the composed curves and verified baked motion with the approved inputs and rig. Each command returns a task-local `reviewedCandidatePath`, `fingerprint` and exact model-review `subject`. The performance packet binds the current input decision. A replacement input decision requires another motion review.

Set the reviewer and decisions from the actual review invocation. Choose the available adversarial model or an independent reviewer at a strictly higher reasoning effort than the worker. Preserve the technical result and the full model verdict. A request for revision goes back to the worker and requires a changed subject and fresh model invocation before acceptance.

A session that exposes model and worker invocations can use `runReviewLoop` in `commands/lib/performance-release.cjs`. Pass the manifest and worker identities with `kind` set to `inputs`, `rig` or `performance`. Supply `runtimeEvidence` for the final runtime review. Its session adapter reports available reviewer profiles, invokes the selected reviewer and sends findings to the worker. It only records receipts returned by real model invocations and requires a corrected version to identify its exact parent manifest. The shell command accepts these receipts through `record` when the session dispatches review separately.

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

The `bubo-performance-contact-probes/v1` JSON binds the exact portable GLB path and SHA-256, the `PerformanceFace` clip, its master clock and `meters` as the measurement unit. Calibrate the actual triangle indices and barycentric points on the imported mesh, set geometry-relative tolerances, and supply windows with exact decimal sample ticks. Use independently marked visual event windows for closures. [Bubo contact measurement format](../runtime/bubo/resources/model-to-performance/README.md#geometry-contact-evidence)

For F/V contact, use `lip-tooth-contact` when it appears in the runtime's `contactProbeKinds` capability. Set `first` to the lower-lip point, `teeth` to the separate closed upper-tooth surface, and `minimumClearance` and `maximumGap` to the calibrated signed contact limits. Samples above the band show a gap. Samples below it show penetration.

The command reports `passed`, `failureCount` and `passCount`. A successful command with `passed: false` has measured threshold violations. An execution error means no usable result was retained. The private report includes per-window observations, and its host receipt links the exact manifest, bake receipt, candidate, probes and calibrated rig review. Share it with the independent reviewer as technical evidence. Creative acceptance and engine playback evidence remain separate.

To verify the synthetic contact fixture in both disposable install layouts, build the exact pinned Bubo runtime and supply an existing Blender 4.5 LTS executable.

```bash
python tests/test-performance-installed.py --evidence .local/contact-check --blender "$blender" --contact-qa
```

The test keeps both private measurement outcomes and rejects stale probes. The default installed fixture runs without Blender.

### Independent visual timing

With a pin that advertises `contact-timing`, score a previously retained contact measurement against independently annotated visual windows. Set `measurement` to the private `receipt.path` returned by `contact-qa` for the same version.

```bash
bash "$performance" contact-timing --manifest "$manifest" --measurement "$measurement" --annotations "$visual_events"
```

Use a `bubo-performance-contact-timing-annotations/v1` document with exact `package` and `probes` path and SHA-256 references, `clip` set to `PerformanceFace`, the same master `clock`, and up to 48 `events`. Each event supplies a unique `id`, its measured `window` and `probe`, a `close` or `open` transition, and the independently marked `earliestTick` and `latestTick` as decimal sample strings. Mark the visible articulation interval against the approved audio, including any expected anticipatory motion.

This stage uses the existing probe samples and preserves the raw measurement. A crossing is bounded by the previous and current observed samples. For a lip-tooth timing window, sampled penetration beyond the calibrated tolerance prevents scoring. The private report distinguishes early, late, in-window, uncertain, missing and ambiguous events. It gives median and p95 absolute timing error ranges only after five and twenty matched events respectively. Pass requires complete unambiguous coverage and upper error bounds of 40 ms for the median and 80 ms for p95. The result is technical evidence for the reviewer.

When testing with a compatible pin, add `--contact-timing` to the installed contact fixture above. It verifies the synthetic lip seal and, with the signed contact probe available, the separate lip-tooth onset, release, gap and penetration cases.

## Runtime acceptance and promotion

Production runtime review binds the current passing input and performance decisions to the exact runtime packet. Older receipts remain available for inspection. Complete any missing reviews and obtain a fresh runtime decision before a new release. Private technical baking, package verification and fixture playback remain available to prepare review evidence.

Store runtime evidence inside the active task. A `hephaera-performance-runtime/v1` document records `qualification` as `production` or `fixture`, exact manifest and package references, `clip`, `clock`, and the engine receipt identity. The `engine` object uses `id`, `contractSha256`, `definitionSha256` and `registrySha256`. Include the hashed game `build` evidence, observations for the actual `device`, and the exact runtime `audio` interval and hashed `audioFile` for voiced performances.

Record boolean observations in `checks` for `actualEngine`, `normalSpeed`, `closeUp`, `gameplayCamera`, `bodyOwnership`, `pause`, `seek`, `interrupt`, `cleanup`, `twoActors` and `audioSync`. Capture timing under `timing` with `maxDriftSamples`, `displayFramesPerSecond` and `observedFrames`. Supply distinct hash-bound `closeUp`, `gameplay`, `playbackLog` and `profile` artifacts. Production acceptance requires the measured drift to stay within one displayed frame. The audio check applies to voiced performances.

To bind technical contact results to this review, add `contact` with `measurement` and optional `timing` references. Each is the exact `{ "path", "sha256" }` receipt printed by `contact-qa` or `contact-timing`. For the `calibrated-contact` quality selection, provide a passing measurement with sampled `lip-contact` or `lip-tooth-contact` probes and a passing timing receipt. The timing receipt can use a separate search measurement whose windows include samples on both sides of each transition. Hephaera rechecks the original native results, private receipts, reports, plans and authorizations against the same manifest, evaluated GLB and package at review, record and promotion. Measurements from older host versions can still be inspected. Rerun `contact-qa` and `contact-timing` against the existing package to attach them to a new release review when their original native results lack issuance evidence. Failed or incomplete checks stay visible for the reviewer. On the same portable candidate, retain the prior calibration, measured samples and each event’s annotated and measured windows in a recheck. The packet stays in the task and the portable inventory carries no contact evidence.

```bash
bash "$performance" review --manifest "$manifest" --runtime-evidence "$runtime_evidence"
bash "$performance" record --manifest "$manifest" --kind final-model --reviewer "$final_reviewer" --evidence "$final_decision"
bash "$performance" promote --manifest "$manifest" --destination assets/models/smith-forge --authorization "$publication_authority"
```

The final decision binds the exact portable package fingerprint and the task-local `reviewedRuntimePath` printed by `review`. Its `modelReview.subject` binds the SHA-256 of that runtime packet. Fixture evidence can be recorded for development. Promotion requires current production evidence, a passing independent final model decision and an explicit `hephaera-performance-promotion-authorization/v1` grant tying the task, exact manifest, package, decision event, destination, expiry and separate rights evidence to the release. Voiced clips require the separately distributed audio file matching the approved and reviewed WAV bytes. Promotion copies only `package.json`, `performance.glb` and `bindings.json` into the fresh destination.

After an interrupted promotion, rerun it with the same manifest and destination. The destination's private recovery records bind the exact stage directory and native move. Current verification can finish a valid interrupted receipt. Expired or revoked authority can still withdraw a physically verified unreceipted directory. The command preserves any replacement entries it detects and reports the private recovery location if a replacement appears during withdrawal.

## Private Three.js review preview

Use this local preview when the installed Bubo pin includes the audited module. From the game project, resolve it through the [Bubo resource verifier](../wiki/Bubo-Runtime.md#resource-ownership).

```bash
node .hephaera/commands/lib/bubo-runtime.cjs resource model-to-performance/engines/threejs-performance-review.mjs
```

After `verify-package`, call the module's `openThreePerformanceReview` from a private review scene. Supply the exact package digest, inventory and bounded local reader, plus the project's locked Three.js build identity, installed `GLTFLoader` and a callback that uses the host renderer. Call `present()` from your review render loop. Supply camera objects for `selectView('close-up')`, `selectView('three-quarter')` and `selectView('gameplay')`. Use the actual host gameplay camera for the gameplay view.

For a voiced take, use the [separately authorized dialogue take](#preparing-inputs) and supply its local bytes through `localAudio: { approval, bytes }`. The approval identifies the exact file digest, audio asset ID, playable sample interval, sample rate and decoded frame count. Use that sample rate for the review AudioContext and resume it from the reviewer's play gesture. The portable package refers to the dialogue by asset ID and interval. Keep the audio bytes, approval and private notes in authorized storage.

For an authorized captured or hybrid comparison, supply the optional `localSource` port described in the pinned Bubo engine guide. Check that the existing private grant explicitly covers the reviewer, the intended local preview and the exact capture bytes. Keep the original video's hash and the grant's hash scoped to the task. Build the source anchors from the same capture clock and reviewed retime used for composition. The preview checks authorization before opening the local source and again before presenting a frame. It renders the source muted against the candidate's master clock and omits it from the audio-only pass. The sealed package and runtime packet carry no private source footage or grant.

The preview opens paused at sample zero. Use `play()`, `pause()`, `seek(sample)` and `step(1)` or `step(-1)` to inspect beats. Select normal speed with `setSpeed(1)` or half speed with `setSpeed(0.5)`. The `picture-and-audio`, `muted-motion` and `audio-only` passes let you check combined playback, posing and dialogue separately. Audio-only requires a voiced take. Call `dispose()` when the review closes.

For the [runtime evidence packet](#runtime-acceptance-and-promotion), use `inspect()` to confirm the candidate, clip, audio and sample positions. Capture the full line at normal speed with final audio and record close-up and gameplay views, timing and the playback log using the actual game build and target device. Mark synthetic tests as `fixture` evidence. Promotion requires current production evidence and an independent decision on the exact packet.

## Engine qualification

For Unity, inspect the actual GLB in the matching Unity 6.0 Editor with the reviewed offline importer. The standalone fixture builds and separately launches a Windows 64-bit player, checks the packed geometry and decoded PCM, and exercises the two actors, seek, interruption and replacement. Record Editor, standalone and target-device evidence separately. [Bubo Unity qualification fixture](https://github.com/TimothyMeadows/Bubo/blob/756ba11dc4ad347934e389ebf914617cd3983342/tests/performance-unity/README.md#windows-standalone-player)

For Unreal, stage the sealed Blender package beside reviewed Content imported by the selected Unreal 5.6 patch. The Editor fixture checks the split morphs, signed jaw, two actors and the body-owned prop. The Win64 fixture verifies the synthetic SoundWave at import, launches a separate cooked game and drives the face from Unreal's reported playback position. It checks pause, resume, seek and interruption. CPU staging passed with the sealed Blender package. Native Editor and player runs still need the matching Win64 engine, build tools and imported Content. The player also needs an audio output. [Bubo Unreal qualification fixture](https://github.com/TimothyMeadows/Bubo/blob/3011dd63f4db71beeb8809e588db35f1db9dc05f/tests/performance-unreal/README.md#windows-cooked-player)

The verified Bubo `model-to-performance/engines` resources include the shared package reader, engine playback ports and the offline curve converter. The game owns its actual audio driver, playback clock, character lifetime and camera.

For Three.js or Babylon.js, use the game’s reviewed `reducedChannels` profile to keep the semantic controls needed for speech at gameplay distance. Select the IDs from the verified bindings for that rig. The same ID covers every primitive that implements it. Pass `{reducedChannels}` as the fourth argument to `prepareSealedThreePerformance` or include `reducedChannels` in the `bindBabylonPerformance` options. Choose `full`, `reduced` or `culled` when calling `present()`. A culled actor rejoins at the current audio position when shown again. Verify closures and the return from culling against the final recording on the intended device.

Each test below used synthetic content.

| Target | Evidence |
| --- | --- |
| Three.js r182 | Two-actor hardware playback in Edge 159 with RTX Spark and a Blender-exported GLB against a Web Audio output clock. Windows CI also requires the synthetic playback fixture on Edge SwiftShader. |
| Babylon.js 9.40.0 | Two independently posed actors using the same GLB in Edge 159 WebGL 2 on RTX Spark. Verified pause, seek, resume and interruption against the decoded WAV's Web Audio output clock. |
| Phaser 3.90.0 | Edge 159 baked the sealed Blender fixture on WebGL2, then loaded the derived atlas in Phaser Canvas. Two sprites with independent test clocks exercised pause, terminal seek and interruption. A separate authored-atlas fixture exercised the decoded WAV clock. |
| Godot 4.8 | Verified the imported project, an exported `.pck` in the editor executable, and standalone Windows ARM64 debug and release players with their own `.pck` files. The release player ran from an empty working directory with OpenGL on RTX Spark and WASAPI audio. Resume and active seek each started within 3.8 ms of the requested decoded position. The fixture verified split morphs, an asymmetrical wink, signed jaw, independent actors, the body action and prop, and actor removal and reinstantiation. |
| Unity and Unreal | Receiver source and conversion fixtures are included. Native editor and packaged-device playback checks remain pending. |

The browser audio tests and Godot fixtures verify rendered motion against playback clocks with synthetic audio. The Godot fixture rejected deliberately wrong audio offsets in both the editor and the standalone release player. The release player also rejected a deliberately incorrect expected audio digest. Production speech timing and playback still need independent evidence in the game's actual build, camera and device. [Bubo Godot qualification fixture](https://github.com/TimothyMeadows/Bubo/blob/cf99aa594f66faa27f15b80f07c9b14d5cff45b4/README.md#opt-in-godot-playback-qualification)

### Phaser atlas handoff

For a project whose `ENGINE.md` selects `PHASERJS`, use the exact reviewed Blender package and choose the face-layer camera, cell size and rational frame rate. Run the offline atlas baker advertised by `performance.phaserAtlasBake` in the verified Bubo build. It samples the sealed animation, renders a separate calibrated neutral frame and preserves the existing dialogue asset ID and playable interval. [Pinned Bubo atlas guide](https://github.com/TimothyMeadows/Bubo/blob/21c97b0576029eea37417532fcf51d2f5a9fb1af/resources/model-to-performance/engines/README.md#bake-a-phaser-face-atlas)

Keep the derived PNG, frame rectangles and timing handoff together in staging. Review their exact bytes at gameplay scale and listen through the final recording. Once approved for delivery, load them into the game's dedicated face-layer sprite and bind the reviewed audio separately. Keep the body sprite under the game's existing animation controller.

## Provider and asset verification

| Path | Evidence |
| --- | --- |
| Directed and hybrid fixture | Both installed layouts compose authored curves. The hybrid fixture moves the lid accent from 250 ms to 500 ms, keeps the replacement jaw and lip seal, and reuses both inputs for a smile-only revision. The fixture launches zero provider workers. |
| GNM Head | A protected CPU run on an earlier producer revision used the public decoder and weights to produce a repeatable left wink. Blender 4.5.18 applied the same track to two separately calibrated synthetic rigs and preserved the body clip. |
| GNM Prediction | A protected CPU run on an earlier producer revision processed Google's public synthetic clip. The track drove a Blender-exported character played back in a two-actor Three.js fixture. Canonical gaze was unavailable on this input. The asymmetric target movement came from the rig's authored mapping of the captured jaw signal. |
| Audio2Face and inferred live | The managed integration and bounded local session have fixture coverage. Qualifying NVIDIA speech and live playback requires a supported native SDK, compatible CUDA and TensorRT, verified model files, an authorized take and measurements on the target device. |

Provider evidence applies to the tested input, producer revision and platform. Review the exact game candidate with its final audio, camera, build and device for production acceptance. [Local qualification commands and remaining work](MODEL_TO_PERFORMANCE_NATIVE_HANDOFF.md)

## Buffered local NPC playback

Use this optional path when the pinned runtime advertises `performance.bufferedPlayback` and you have a completed dialogue take and a prepared face track. The game supplies the cursor for audio actually played by its device.

```bash
bash "$performance" stream --task forge-line --selection private/buffered-line-selection.json
```

A `hephaera-performance-buffered-selection/v1` document binds the exact Bubo `open` JSON, the approved `audio` selection and finite `budgets`. Optional `engine` asserts the selected engine. The open request has `optIn: true`, a fresh UUID and positive actor generation, exact WAV and prepared face references, an authorized sample interval and its session limits. The dialogue grant and separate buffered playback grant use purpose `model-to-performance-buffered-live`. Verify the game actor's rig and channel order before presenting a pose.

Start the command and connect a same-user local client to the endpoint named by the verified prefix (currently `bubo-face-`) followed by the lowercase, dash-free session UUID. Follow the [Bubo protocol](../runtime/bubo/docs/BUFFERED_FACE_PLAYBACK.md) to open, push, read and present audio, then flush and close or cancel. The command emits its final JSON after the session ends. Closure evidence lives in the task's private `performance-stream` directory. The game supplies its audio driver and handles interruptions and speaker reuse.

## Incremental local NPC playback

The native speech qualification commands run against a disposable registered project with the compatible local worker and authorized take. The Bubo source fixture defaults to a controlled playback cursor and offers an explicit Windows audio output mode. Use the selected device's reported position to measure the protected pipe. Measure acoustic latency and game load separately in the selected engine. [Bubo native speech qualification commands](https://github.com/TimothyMeadows/Bubo/blob/a8bae6253b28012a4e1556e95610412a961e53b3/README.md#opt-in-native-speech-qualification)

When the pinned runtime advertises `performance.audio2FaceLive`, a compatible x64 Windows or Linux host can select the streaming-capable Audio2Face regression worker. Use the same rig and approved mono WAV that the project has authorized for the live dialogue purpose.

```bash
bash "$performance" stream --task forge-line --selection private/inferred-line-selection.json --profile audio2face-3d-regression
```

Use `hephaera-performance-inferred-live-selection/v1` with the exact `open` and `speechSelection` file references. The speech selection is the existing `hephaera-performance-speech-selection/v1` document with the scoped `LOCAL` policy, verified installation and named articulation mapping. The dialogue authorization uses `model-to-performance-audio2face-live`. The Bubo `bubo-audio2face-live-open/v1` document binds the exact speech parameters, calibrated `rig`, live `admission`, `limits`, `ticket` and `optIn: true`. The `bubo-audio2face-live-admission/v1` decision identifies the task, the same speech parameters and rig, `authorized: true`, a current `expiresAt`, and the same purpose. Follow the [Audio2Face worker guide](../runtime/bubo/resources/model-to-performance/audio2face/README.md).

The game uses the same local pipe, queues approved sample ranges, and reads PCM as facial inference covers the corresponding positions. It samples the current rig pose at its audio device's playback position. Cancel on interruption and use a fresh actor generation when reusing an NPC. Session health and closure are private to the task. This initial profile takes a completed WAV. Streaming speech synthesis and actual GPU or device latency have no qualification evidence in the ARM64 test environment. The CPU fixture exercises the protected named pipe, incremental callback timings, revoked rights and cleanup with a deterministic provider.

Live qualification records a cooperative stop only when the worker responds to the guardian's fresh challenge after native cleanup, returns the expected exit code and leaves no owned processes running. A forced stop still retires the worker. The qualification report records that result as inconclusive for cooperative shutdown. The Windows x64 CPU fixture exercised the protected pipe and guardian retirement. Run the native qualification command with the registered NVIDIA regression worker to verify the same behavior against the SDK.

The prepared-playback device fixture uses an original synthetic line. On Windows ARM64 it verified exact PCM delivery on the selected Surface output, full drain, stale generation rejection and interruption with audio still queued. The NVIDIA live worker and target game require their own device runs. [Bubo prepared device fixture](https://github.com/TimothyMeadows/Bubo/blob/a8bae6253b28012a4e1556e95610412a961e53b3/docs/BUFFERED_FACE_PLAYBACK.md#verify-locally)

On Windows, the prepared browser fixture drove the sealed Blender actor in Three.js from the actual Bubo pipe and a muted 24 kHz Web Audio graph. It checked the rendered PCM, held the jaw during a deliberate audio queue stall and resumed from the next sample. One session drained the full line. A second canceled with PCM still queued. The held and neutral captures show the active actor's jaw and the independent second actor. This fixture reports browser sample timing. Acoustic timing and native inference require their own runs. [Bubo prepared live browser fixture](https://github.com/TimothyMeadows/Bubo/blob/5e5bb9843fdfd6f963884369917ccaa7d3d614ee/docs/BUFFERED_FACE_PLAYBACK.md#verify-a-browser-actor-driven-by-live-pcm)
