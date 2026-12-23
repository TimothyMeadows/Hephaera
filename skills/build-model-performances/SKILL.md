---
name: build-model-performances
description: Add a facial reaction, lip sync, captured expression or replacement dialogue to an approved 3D character while preserving the rig and reviewed body action. Use for character performance requests with editable direction, timing and engine playback.
engines: [AGNOSTIC]
---

# Build Model Performances

## When to use

Use for “make this character talk”, “lip-sync this recording”, “capture this performance”, “dub this scene” and “animate a reaction”. Route standalone speech to `build-voice-assets`, body motion to `build-model-animations` and sequencing to `build-model-actions`. Multiplayer voice chat has its own workflow and does not imply consent to animate or retain a recording.

## Workflow

1. Read `.styles/.workflows/model-to-performance/WORKFLOW.md` and `docs/MODEL_TO_PERFORMANCE.md` in the Hephaera installation. Resolve the actual engine and existing model and body approvals. Run `model-to-performance.sh doctor` against the pinned runtime before committing to a provider or native stage.
2. Select directed for authored controls alone, generated for new speech articulation, captured for consented facial motion, or hybrid for captured expression with replacement articulation. Resolve the exact approved dialogue, actor, control coverage, camera, timing anchors and intended reuse. Read [direction and review](references/direction-and-review.md) when authoring cues or verifying a candidate.
3. Confirm the rig binds the intended target and preserve authored body, prop, root and marker ownership. Resolve the spoken phrase markers from the selected take and bind the candidate to its playable sample clock. Use authored or previously admitted results where the project approves their reuse.
4. Obtain independent model decisions for the assembled inputs, rig, verified baked performance and final runtime packet. Use `review --kind inputs`, `review` for the rig, `review --kind performance` and `review --runtime-evidence` for the corresponding subjects. Record each decision alongside technical results. Feed changes back as a new version and reuse eligible unchanged speech and capture inputs. Keep private sources and production tools outside the runtime inventory.
