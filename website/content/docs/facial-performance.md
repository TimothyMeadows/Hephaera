# Facial performance and lip sync

Use MODEL_TO_PERFORMANCE when a reviewed character needs a speaking line, a silent reaction or a performance captured from permitted video. Start with the actor's existing rig and body action. The face uses the controls you assign to it while the body continues to own movement, equipment and action markers.

```text
Use the approved blacksmith rig and forge idle. Sync the reviewed dialogue,
have him glance toward the door during the pause, and add a slight smile
at the end. Keep the hammer and hands in place. Show the full line from
a close-up and the actual gameplay camera.
```

## Choose what drives the face

| Mode | What to bring |
| --- | --- |
| Directed | Authored cues or an approved pose library for a reaction, blink or gaze. |
| Generated | An approved VOICE take or cleared recording, plus matching articulation from Audio2Face or an explicitly authored timing track. |
| Captured | Consent for facial analysis and reuse, single-performer video and a calibrated rig. Clear any original audio separately. |
| Hybrid | A consented performance, an approved replacement recording and anchors for retiming expression. The replacement dialogue drives the mouth. |

Choose the exact actor, body clip and recording before spending inference time. Check which controls the rig has for lids, jaw, lip seal and gaze. Supply markers or an approved alignment for word-specific direction. Use the same authorized tracks when changing a smile. A new recording needs new speech timing.

## Try the workflow locally

Run the wrapper from an installed game project to see the available commands.

```bash
bash .hephaera/commands/model-to-performance.sh --help
```

The directed fixture runs through both supported install layouts with the pinned Bubo build and uses authored curves. Blender 4.5 LTS is needed for the editable bake and GLB export. Selecting local inference adds the provider's tools, model files and applicable terms. Review the exact rights for footage, facial use of the dialogue and game distribution. [Directed quickstart](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/MODEL_TO_PERFORMANCE.md#run-a-directed-take)

## Review the delivered performance

Keep the editable Blender source, verified GLB and clip bindings. Distribute the approved audio as its own asset. In the game, drive the face from actual audio playback position. Check the complete line at the gameplay camera, including lip contact, pause, seek, interruption and return to idle. Send the exact candidate and evidence to an independent model reviewer, apply its findings and review the new version before promotion.

Three.js, Babylon.js, Godot and the Phaser 2D face atlas have synthetic playback evidence. Unity and Unreal have receiver fixtures and still need native editor and player checks. Prerecorded playback uses the shipped animation and audio assets. Incremental Audio2Face playback is optional and its native GPU and target-device tests remain open. [Engine evidence](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/MODEL_TO_PERFORMANCE.md#engine-qualification)

For the pending provider and device tests, use a standard Windows x64 NVIDIA CUDA workstation. A Linux x64 CUDA host also covers Audio2Face. [Native GPU handoff](https://github.com/TimothyMeadows/Hephaera/blob/main/docs/MODEL_TO_PERFORMANCE_NATIVE_HANDOFF.md)
