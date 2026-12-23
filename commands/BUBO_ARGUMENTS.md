# Hephaera asset command arguments

These host commands use the Bubo execution API version recorded in [the runtime lock](../runtime/bubo.lock.json), currently v2. Run them from the project root through `./.hephaera/commands/`. Maintainer checkouts use `./commands/`. Initialize the recorded dependency and explicitly build with `initialize-bubo-runtime.sh` and `build-bubo-runtime.sh` before native work; production never builds or installs software.

The proof, animation and action commands accept `--root PROJECT` (otherwise the shell wrapper resolves the installed host). Every operation except `init` requires `--manifest FILE`. Their `init` requires `--task ID --asset ID --version ID --actor ID` and defaults to `.hephaera/.cache/tasks/<task>/<workflow>/<asset>/<version>/manifest.json`. Proof and motion may select another manifest beneath that active task cache; action init requires its exact canonical path. Inputs must be repository-local and rights, selection, review and tool identities must be current. Hephaera supplies protected execution context internally. Floor-plan and schematic commands have their own smaller input contracts below.

Reusable VFX uses the separate host lifecycle `vfx-assets.sh`; see [VFX assets](../docs/VFX_ASSETS.md). Its native boundary provides `validate|inspect --package JSON`, bounded `prepare --request JSON --output STAGING_DIRECTORY` and `verify-preparation --manifest PREPARATION_JSON`. Register exact original inputs; the host supplies protected execution context and records the resulting immutable derivation. No model manifest, arbitrary native tool, provider, video decoder, renderer or promotion is admitted by these operations.

## Proof to model

Use `proof-to-model.sh OPERATION` with common arguments above.

| Operation | Additional arguments |
| --- | --- |
| `init` | Exactly one `--proof ORIGINAL_IMAGE` or `--sources SOURCE_SET_JSON`; required `--rights JSON --recipe JSON --toolchain JSON`; optional `--brief JSON --proof-metadata JSON --selection JSON --library-search JSON`. `--mode multi-view` is the default; explicit `single-view-diagnostic` is separate. |
| `classify` | `--classification JSON` binds actual original-source research and classification. |
| `prepare-proofs` | `--proof-set JSON` registers six actual images/cameras and applicable generation evidence. It does not generate them. |
| `record` | `--kind KIND --reviewer ID --evidence JSON`; optional `--artifact FILE --source FILE` where the receipt contract uses them. |
| `setup` | Omit `--execute` for dry-run. `--execute` or `--execute true` requests separately authorized provisioning; applicable licenses and complete pinned file evidence are still required. |
| `doctor`, `preprocess`, `reconstruct` | Optional `--timeout SECONDS --gpu ID --blender EXECUTABLE`, subject to toolchain bounds and operation applicability. |
| `finish` | Optional `--blender EXECUTABLE --timeout SECONDS --gpu ID --finish-settings JSON --finish-budget JSON`. Rigid-parts and extra-attempt selections require their explicit current evidence. |
| `review` | Optional `--blender EXECUTABLE --timeout SECONDS --gpu ID`. |
| `reuse` | `--reuse-manifest FILE`; register and review the receiving asset before reuse. Input ancestry and affected reviews remain enforced. |
| `validate`, `status` | No additional operation arguments. |
| `promote` | `--destination assets/models/NAME`; requires current independent review and separate runtime acceptance through `final-model`. |

Single-view diagnostic continuations require `--mode single-view-diagnostic` explicitly on applicable operations. They cannot complete six-view production or promote. Diagnostic `init --reuse-manifest FILE` remains subject to donor checks; multi-view init rejects that shortcut. Missing tools, models, rights, source evidence or selected-pipeline capability stop the operation.

Pinned resources are under `.hephaera/runtime/bubo/resources/proof-to-model/`, including `recipes/static-prop.json`, `toolchain.json`, schemas and technical contracts. `PIPELINE.md` remains Hephaera policy; generation requires its own authorization and quality decisions use the exact reviewed candidate.

## Model to animation

Use `model-to-animation.sh OPERATION` with common arguments.

| Operation | Additional arguments |
| --- | --- |
| `init` | `--model GLB --rights JSON --recipe JSON`; select the existing Blender with `--blender EXECUTABLE` (the default is `blender`). Optional `--editable-source BLEND --source-metadata JSON`. A `mechanical-assembly` recipe additionally requires `--handoff JSON`. |
| `author` | Optional `--revision JSON` for an explicit targeted motion revision. |
| `retarget` | `--motion-source GLB --mapping JSON`, with explicit cleared source clips and mapping. |
| `record` | `--kind KIND --reviewer ID --evidence JSON`. |
| `doctor`, `inspect`, `prepare`, `rig`, `bake`, `export`, `review`, `validate`, `status` | No additional operation arguments; use the selected recipe, tool and current manifest. |
| `promote` | `--destination assets/models/NAME`; requires current rig, complete-motion and independent reviews, plus runtime acceptance through `final-model`. |

Recipes, schemas, audited scripts and engine adapters live under `.hephaera/runtime/bubo/resources/model-to-animation/`. Read the Hephaera `MODEL_TO_ANIMATION` policy contract. No Adobe provider, implicit installation, skeleton substitution or automatic asset acceptance is permitted.

A Bubo pin that includes `model-to-animation/recipe-v2.schema.json` accepts mixed skeletal and morph channels through the same `--recipe` argument. Its `hephaera-motion-package/v2` keeps explicit mesh, primitive and shape target bindings. Use an engine receiver that explicitly supports this package version and collect current playback evidence before final acceptance. The bundled motion presentation and legacy action composer accept the transform-only `hephaera-motion-package/v1` handoff. Compose the body action first when a facial performance will be layered downstream.

For a schematic assembly, select `profile: "mechanical-assembly"` and `rig.mode: "preserve"` in the motion recipe, then pass the current `mechanicalHandoff` reported by schematic status as `--handoff`. Use that descriptor's exact canonical rest GLB as `--model`. The handoff binds the sealed package, design/numerical policy, component inventory, actual rest hierarchy and skins, provenance, current source states and technical/independent review. Native receiving verifies these identities and makes immutable copies; it preserves rigid parts and each independently owned flexible rig. Diagnostic readiness clips remain separate from selected production animation. This profile creates no replacement rig or parts and requires fresh motion and runtime review. Read the pinned schematic `EXPORT.md` and motion schemas for the complete receiving contract.

## Model to action

Use `model-to-action.sh OPERATION` with common arguments.

| Operation | Additional arguments |
| --- | --- |
| `init` | `--motion-package JSON --recipe JSON --source-review JSON`; select existing Blender with `--blender EXECUTABLE` (default `blender`). The source review binds actual model, rig and clip identities and rights. |
| `record` | `--kind KIND --reviewer ID --evidence JSON`. |
| `doctor`, `inspect`, `compose`, `export`, `review`, `validate`, `status` | No additional operation arguments. |
| `promote` | `--destination assets/models/NAME`; requires current action and independent reviews, plus runtime acceptance through `final-model`. |

Action resources live under `.hephaera/runtime/bubo/resources/model-to-action/`. Initial composition requires in-place clips; missing clips/anchors or unsupported root extraction stop execution. Presentation cues never own authoritative targeting, movement or damage.

## Model to performance

Use `model-to-performance.sh --help` for operation-specific arguments. `doctor` reports the pinned runtime capability and `setup` plans prerequisites. Start a new version with `init --task TASK --asset ASSET --version VERSION --actor ACTOR --brief FILE`. All subsequent stages take the task-local `--manifest FILE`. The wrapper builds the protected execution context and binds the operation, request, selected engine and exact references to the runtime result. See the [facial performance guide](../docs/MODEL_TO_PERFORMANCE.md) for the directed fixture and provider requirements.

Use `setup --task TASK --bundle --selection FILE` to plan copying a complete local provider bundle. `provision --task TASK --bundle --selection FILE --execute` copies and verifies it after checking the exact bundle authorization. Both commands require a pin that advertises bundle support. Register the installed payload before running the provider. [Offline bundle setup](../docs/MODEL_TO_PERFORMANCE.md#plan-and-install-a-local-provider-bundle)

Use `setup --task TASK --selection FILE` for offline inventory verification. `provision --task TASK --selection FILE --execute` records the exact verified local installation with separate setup authorization. [Provider registration](../docs/MODEL_TO_PERFORMANCE.md#register-an-existing-offline-provider)

Use `speech --task TASK --purpose PURPOSE --selection FILE` to produce a private articulation track. The selection defaults to Audio2Face regression. Select `audio2face-3d-diffusion` explicitly for offline diffusion when the pinned runtime advertises it. [Local speech source](../docs/MODEL_TO_PERFORMANCE.md#local-speech-source)

Before `init`, use `prepare-capture --task TASK --selection FILE` when the pinned Bubo runtime advertises it. It decodes one explicitly selected video stream to private RGB and timestamp files with an exact local FFmpeg executable, performer ROI and cut selections, and current preparation consent. `poses` and `capture` use `--task TASK --selection FILE` with a registered local GNM installation and separate source authorization. `capture` accepts the retained protected preparation or exact independently prepared RGB and timeline evidence. [Local GNM sources](../docs/MODEL_TO_PERFORMANCE.md#local-gnm-sources)

Use `stream --task TASK --selection FILE` for an explicitly opted-in local session with an approved, completed PCM take and prepared face curves. The game connects over the verified local pipe while the command runs and supplies the device playback cursor. [Buffered local NPC playback](../docs/MODEL_TO_PERFORMANCE.md#buffered-local-npc-playback)

Add `--profile audio2face-3d-regression` to select incremental inference over the same pipe when the pinned runtime advertises the profile for this host. Supply the exact live selection, registered streaming-capable worker and approved completed mono take. [Incremental local NPC playback](../docs/MODEL_TO_PERFORMANCE.md#incremental-local-npc-playback)

Use `contact-qa --manifest MANIFEST --probes FILE` with a compatible Bubo pin after baking. The command checks the exact exported GLB in a fresh Blender process and returns a private report. A completed measurement may report `passed: false` and a nonzero `failureCount`. [Calibrated contact measurements](../docs/MODEL_TO_PERFORMANCE.md#calibrated-contact-measurements)

When the pinned runtime also advertises `contact-timing`, use `contact-timing --manifest MANIFEST --measurement CONTACT_QA_RECEIPT --annotations FILE` to score the retained measurements on the CPU. The command resolves the raw report and calibrated probes from the original private receipt. [Independent visual timing](../docs/MODEL_TO_PERFORMANCE.md#independent-visual-timing)

Use `calibrate --manifest MANIFEST --calibration PLAN` after `prepare-rig` to verify a private diagnostic of neutral, isolated peaks and declared pairs. Select the exact rig receipt and inspection returned by Bubo in the plan. [Rig control calibration](../docs/MODEL_TO_PERFORMANCE.md#rig-control-calibration)

When `doctor` advertises `prepare-rig-copy` and the `rigPreparation` schema, use `prepare-rig-copy --task TASK --selection FILE` before `init` to attach a reviewed rigid facial insert to one existing deform bone. [Editable rigid facial insert](../docs/MODEL_TO_PERFORMANCE.md#prepare-an-editable-rigid-facial-insert)

## Floor plan to model

Use `floor-plan-to-model.sh OPERATION [--root PROJECT]`. The wrapper resolves the installed host when `--root` is omitted. Resolve `FLOOR_PLAN_TO_MODEL` through the active `STYLE.md` or supply exact task-scoped prompt selection evidence. This leaves the default pipeline and engine selection unchanged.

| Operation | Arguments |
| --- | --- |
| `init` | Required `--task ID --asset ID --version ID --plan JSON --rights JSON --budget JSON`; optional `--selection JSON --parent-manifest JSON`. No actor, recipe or toolchain flag. |
| `preview`, `validate`, `status` | `--manifest JSON`. These operations do not discover or install Blender. |
| `doctor` | `--manifest JSON`; optional `--blender EXECUTABLE` selects an existing tool for prerequisite inspection. Declared capability does not prove readiness. |
| `build` | `--manifest JSON --blender EXECUTABLE`; requires the exact approved whole-building design and construction-capable v2 plan. |
| `export` | `--manifest JSON --blender EXECUTABLE --author ID`; requires the current successful construction and seals the model author's identity. |
| `review` | `--manifest JSON --blender EXECUTABLE`; renders complete views of the current independently verified package. |
| `record` | `--manifest JSON --kind whole-building-design\|independent-model\|human-model --reviewer ID --evidence JSON`; use `independent-model` for automated final review. The historical `human-model` kind keeps its original attribution. |

The canonical manifest is `.hephaera/.cache/tasks/<task>/floor-plan-to-model/<asset>/<version>/manifest.json`. Native outputs stay in task-scoped non-runtime `.art-staging/`; state, policy and dispatch evidence stay in the canonical task cache. There is no setup, generation, engine-integration or promotion operation. Caller-provided execution context, runtime identities, output roots and unknown flags are rejected.

`--rights` is a bounded project-local JSON document with schema `hephaera-floor-plan-rights/v1`. Required fields are `planSha256` (the exact original plan hash), `status` (`owned` or `licensed`), nonblank `rightsHolder`, `scope: "floor-plan-to-model"`, `evidence` and `referenceInputs`. Each evidence entry contains a local `path` and exact `sha256`. Each optional inspiration reference is explicitly listed in `referenceInputs` with its `path`, `sha256`, `status`, `rightsHolder` and evidence array. Both arrays are required; use `[]` for an owned procedural plan without external references. A licensed plan or reference requires local license/permission evidence. Declaring inspiration inputs never performs automatic dimension extraction.

`--budget` is a separate bounded JSON document with exactly `schemaVersion: "hephaera-floor-plan-budget/v1"`, `timeoutSeconds` (1â€“86400), `maxLogBytes` (1024â€“1073741824) and `maxPrivateBytes` (67108864â€“68719476736). Values must be finite safe integers. These explicit process ceilings supplement the approved plan's dimensional/geometry/output budgets. They are retained per version; continuation cannot widen or silently replace them. Current native committed-memory enforcement requires supported 64-bit Windows; other native hosts remain unavailable rather than running unbounded.

On Windows, use short project, task, asset and version paths. Before native modeling, the adapter checks the known fixed bundle/output/temporary paths against Blender's Windows file and directory limits. A failed prerequisite stops the operation before a child starts; `doctor` reports it as unavailable. This necessary path check does not certify every Blender internal path or actual execution readiness. Planning remains available without the native tool.

Hephaera snapshots the exact rights, references, budget, STYLE and selection identities into an immutable policy envelope before native initialization. Continuation checks those retained hashes instead of adopting changed files. New plan/style/rights/budget or runtime identity requires a fresh version with retained ancestry and refreshed affected approval. Preserve previous failures and source/review evidence.

The plan schemas, owned examples and fixed audited Blender bundle live in `.hephaera/runtime/bubo/resources/floor-plan-to-model/`. Read `CONSTRUCTION.md` and `EXPORT.md` there for modeling and package/review details. The export package contains editable Blender source, separate visual/collision GLBs, semantic metadata, the plan, approved drawings and provenance. Independent re-import checks and complete views precede the final `independent-model` review. These gates grant no runtime acceptance or asset promotion; actual engine collision/movement testing belongs to later integration.

## Schematic to model

Use `schematic-to-model.sh OPERATION [--root PROJECT]`. The wrapper resolves the installed host when `--root` is omitted. Select `SCHEMATIC_TO_MODEL` through the current STYLE contract or exact task-scoped prompt selection evidence. This preserves the default visual pipeline, engine and independent audio/music/voice domains.

| Operation | Arguments |
| --- | --- |
| `init` | Required `--task ID --asset ID --version ID --design JSON --rights JSON --budget JSON`; optional `--selection JSON --parent-manifest JSON`. No actor, recipe, toolchain or output-root flag. |
| `preview`, `validate` | `--manifest JSON`; pure design operations need no Blender. |
| `doctor` | `--manifest JSON`; optional `--blender ABSOLUTE_EXECUTABLE` inspects an existing selected tool. Capability and receipts alone do not prove native readiness. |
| `build-parts` | `--manifest JSON --blender ABSOLUTE_EXECUTABLE`; requires exact whole-design approval and constructs independent definition artifacts. |
| `assemble` | `--manifest JSON --blender ABSOLUTE_EXECUTABLE`; requires current verified parts and approved explicit v2 assembly choices. |
| `prove-motion` | `--manifest JSON --blender ABSOLUTE_EXECUTABLE`; requires the latest current assembly and proves every declared diagnostic sample. |
| `export` | `--manifest JSON --blender ABSOLUTE_EXECUTABLE --author ID`; seals the canonical assembly and separate diagnostic package after current readiness verification. |
| `review` | `--manifest JSON --blender ABSOLUTE_EXECUTABLE`; renders the delivered exterior, sections, exploded inventory and complete diagnostic motion. |
| `record` | `--manifest JSON --kind whole-assembly-design\|independent-model\|human-model --reviewer ID --evidence JSON`; use `independent-model` for automated final review of the exact package. The historical `human-model` kind keeps its original attribution. |
| `status` | `--manifest JSON`; revalidates design, parts, assembly and export evidence, including any retained selected executable. |

The canonical manifest is `.hephaera/.cache/tasks/<task>/schematic-to-model/<asset>/<version>/manifest.json`. Native `parts.json`, `assembly.json` and `exports.json` remain writable sibling state; they are never reclassified as read-only inputs. Immutable originals, part artifacts, assembly attempts and packages stay under task-owned non-runtime `.art-staging/`. Unknown flags, caller-supplied execution identities and roots are rejected. There is no installation, generation, arbitrary-script, engine-integration or promotion operation.

Rights JSON has exactly `schemaVersion: "hephaera-schematic-rights/v1"`, `designSha256`, `status`, `rightsHolder`, `scope: "schematic-to-model"`, `evidence` and `referenceInputs`. The hash binds the original design bytes; status is `owned` or `licensed`. Evidence entries are exact local `{path,sha256}` references. Reference entries add `status`, `rightsHolder` and their own evidence array. Both arrays are required; use `[]` for owned procedural work without external references. Licensed sources require local permission evidence. References inform explicitly authored dimensions and grant no automatic CAD/image conversion or generated-reference permission.

Budget JSON has exactly `schemaVersion: "hephaera-schematic-budget/v1"`, `timeoutSeconds` (1â€“86400), `maxLogBytes` (1024â€“1073741824) and `maxPrivateBytes` (67108864â€“68719476736), all finite safe integers. These process limits supplement the design's geometry, sampling and output budgets. The immutable `hephaera-schematic-host-policy/v1` envelope also binds rights/reference, STYLE/selection, engine/library and actual pinned runtime/build identities. At most 128 unique native policy references are allowed, including this envelope; over-budget initialization fails before writing it.

Continuation checks exact saved hashes and the retained tool rather than adopting changed policy, input or executable bytes. A changed design, STYLE, rights, budget, tool or runtime requires explicit refreshed version ancestry and affected reviews. Keep prior attempts and decisions. Pure design steps remain available without an old modeling tool. Current native execution requires supported Windows aggregate committed-memory enforcement and an explicit existing absolute Blender path. Necessary Windows checks cover schematic prototypes, sampled geometry, nested export/reimport/review bundles and delivered drawings; they do not certify every SDK path. Long paths stop native jobs before launch, and doctor reports the unmet prerequisite without probing a withheld tool.

Read `.hephaera/runtime/bubo/resources/schematic-to-model/EXPORT.md` and its design/construction contracts for native details. The sealed payload preserves every physical occurrence, local frame, pivot, material and owned skin alongside editable Blender, canonical rest GLB, approved schematics, BOM, metadata and provenance. Diagnostic GLB/motion evidence is labeled separately. Current technical verification and complete views precede the final `independent-model` review. The reported mechanical handoff enables preserve-only downstream admission; it grants no finished animation, engine behavior or runtime asset acceptance.

## Review receipts and continuation

`record` consumes an actual receipt, rather than treating the command as approval. Supply the current kind, fingerprint, reviewer, decision, reason and domain evidence. Set `human: false` and embed the host's `modelReview` receipt. Its subject is `<kind>/<fingerprint>`. Use the current design fingerprint for design, motion package SHA for source-motion and views SHA for portable independent-model reviews. Proof, motion and action final approvals use `final-model`. Keep selected-engine captures and independent evidence where the workflow requires them. Use `status` to obtain current fingerprints. For final animation/action model acceptance and v2 independent action review, include the separate task-local `reviewedRuntimePath` containing the submitted runtime object. Append the SHA-256 of its exact file bytes to the subject after a slash. A revision with missing runtime evidence may omit that packet. Record failures in the host review loop, feed findings to the builder, and submit a new review after correcting the candidate.

Execution state and receipts stay under the canonical task cache, with immutable sources and failed/versioned attempts in `.art-staging/`. A changed runtime build or host selection requires a fresh asset version with retained source ancestry and refreshed affected reviews. Historical manifests and approvals remain unchanged. Generation, installation, license acceptance, voice consent and runtime promotion require their own applicable authorization and evidence.

## Read-only Blender inspection

`inspect-blender-scene.sh SCENE.blend --root PROJECT --profile PROFILE [--blender EXECUTABLE] [--output REPORT] [--replace] [--dry-run]`

Profiles: `static-asset`, `rigged-actor`, `procedural-scene`, `render-scene`, `simulation`. Existing Blender 4.5.x is required. Dry-run queries prerequisites and creates no output. Without `--output`, stdout contains the validated v1 JSON report; otherwise it contains the report path. Existing reports require `--replace`. Sources, selected tools, Bubo dependency files and execution receipts remain read-only. Inspection requires no STYLE.md, ENGINE.md or MEDIA.md and grants no authoring or asset acceptance.

## Optional image to splat

Use `image-to-splat.sh OPERATION [--root PROJECT]` for the optional explicit LOCAL Gaussian workflow. It preserves the current STYLE primary, engine and independent media domains. Read [the workflow guide](../docs/IMAGE_TO_SPLAT.md) and the pinned native [Bubo contract](../runtime/bubo/docs/IMAGE_TO_SPLAT.md).

| Operation | Arguments |
| --- | --- |
| `init` | `--task ID --asset ID --version ID --creator ID --request JSON --media MEDIA.md --workspace CACHE_CHILD --media-state CACHE_CHILD`; optional `--selection JSON --parent-manifest JSON --platform-modules JSON --ledger-registration JSON`. The native generation request and policy identities become immutable version inputs. |
| `doctor` | `--root PROJECT`; optionally `--manifest JSON` for the retained version. Metadata and advertised readiness do not load a model or certify installation/device behavior. |
| `validate`, `generate`, `verify-package`, `status` | `--manifest JSON`; continuation keeps original native task/run/request, settings, process limits, source approval, workspace and shared state. |
| `review` | `--manifest JSON --packet JSON`; binds supplied pre-rendered canonical/full-orbit views for every ordered density variant. It does not render them. |
| `record` | `--manifest JSON --evidence JSON`; the exact subject-bound receipt names its reviewer and `independent` or `model-backend` kind. For both kinds, bind the reviewer and model verdict to the actual review subject. Historical `human-backend` decisions retain their original attribution. |
| `setup`, `provision` | Explicit host `--task ID --request JSON --selection JSON --media MEDIA.md --workspace CACHE_CHILD --media-state CACHE_CHILD`, applicable process bounds and optional `--platform-modules JSON`; `--execute` is separately authorized and omitted for dry-run. Native request schemas distinguish provisioning from installation registration. |

One immutable project-wide splat shared-root binding supplements the existing approval-root owner. Its first generation requires a `hephaera-splat-ledger-registration/v1` declaration naming the chosen root, explicit fresh/existing history, prior roots, operator and exact decision-evidence identity. Existing history retains exactly its original single root; different/multiple historical roots stop for separate reconciliation. No directory scan proves a fresh history, and old unregistered bindings are not upgraded silently. Changing task, approval, version or workspace cannot select fresh source ledgers. Preserve candidate/revision claims and original native task/approval identities; no operation here resets attempts or silently adopts historical standalone runs. A revision's source/style/catalog approval stays exact.

Host descriptors and events retain source/request/policy/build/environment and complete output ancestry. Independent verification must use the exact producer build. Historical inspection preserves original identities and cannot be relabeled as current construction verification. Review subjects include every selected variant and all supplied view/camera identities; changes invalidate affected current decisions.

Outputs stay in immutable non-runtime staging. There is no rendering, promotion or runtime handoff operation. Installation, component agreement, source-use/generation approval, GPU availability, private-media disclosure and later engine/device acceptance remain explicit separate boundaries.
