"""Exercise the built, pinned performance CLI in both disposable install layouts."""

import argparse
import ast
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import wave


BASE = Path(__file__).resolve().parents[1]
DEPENDENCY = BASE / "runtime/bubo"
PIN = BASE / "runtime/bubo.lock.json"


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def save(file, document):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes((json.dumps(document, indent=2) + "\n").encode())


def acceptance(model):
    return {
        "schemaVersion": "hephaera-performance-source-acceptance/v1", "kind": "source-model",
        "source": model, "decision": "approved", "human": False, "reviewer": "fixture-source-reviewer",
        "reason": "Synthetic source review protocol fixture.",
        "modelReview": {"schemaVersion": "hephaera-model-review/v1", "subject": "source-model/" + model["sha256"],
                        "summary": "Synthetic source review protocol fixture.", "verdict": "pass", "findings": [],
                        "reviewer": {"id": "fixture-source-reviewer", "mode": "higher-effort", "model": "fixture", "effort": "high"},
                        "workers": [{"id": "fixture-author", "model": "fixture", "effort": "medium"}]},
    }


def fixture(host):
    task = "performance-fixture"
    clock = {"rate": 24000, "length": "24000"}
    scope = f".hephaera/.cache/tasks/{task}"
    (host / scope).mkdir(parents=True, exist_ok=True)
    (host / scope / "TASK.md").write_bytes(b"# Original synthetic directed fixture\n")

    def ref(name):
        return {"path": name, "sha256": digest(host / name)}

    def put(name, value):
        save(host / name, value)
        return ref(name)

    rights_file = host / "inputs/rights.txt"
    rights_file.parent.mkdir()
    rights_file.write_bytes(b"Original repository fixture for tests. No private input.\n")
    script = host / "inputs/actor.mjs"
    script.write_text(
        "import {writeFileSync} from 'node:fs';"
        "import {fixtureGlb} from '../.hephaera/runtime/bubo/tests/performance-engine-fixture.mjs';"
        "writeFileSync(new URL('./actor.glb', import.meta.url), new Uint8Array(fixtureGlb()));",
        encoding="utf-8",
    )
    subprocess.run(["node", str(script)], cwd=host, check=True, timeout=20)
    model = ref("inputs/actor.glb")
    purpose = "Play the synthetic directed wink"
    rights = put("inputs/model-use.json", {
        "schemaVersion": "hephaera-performance-model-use/v1", "task": task, "asset": "smith",
        "purpose": purpose, "model": model, "allowed": True, "evidence": ref("inputs/rights.txt"),
    })
    accepted = put("inputs/source-acceptance.json", acceptance(model))
    rig = put("inputs/rig.json", {
        "schemaVersion": "bubo-face-rig/v1", "rigFingerprint": "a" * 64,
        "channels": [{"id": "blink.left", "region": "upper-face", "neutral": 0.1,
                      "minimum": 0, "maximum": 1,
                      "target": {"kind": "shapeKeyWeight", "object": "Face", "name": "wink.L"}}],
    })
    track = put("inputs/directed.json", {
        "schemaVersion": "bubo-face-track/v1", "kind": "authored", "clock": clock,
        "channels": [{"id": "blink.left", "neutral": 0.1, "keys": [
            {"tick": "0", "value": 0.1}, {"tick": "12000", "value": 0.8}, {"tick": "24000", "value": 0.1}
        ]}],
    })
    recipe = put("inputs/recipe.json", {
        "schemaVersion": "bubo-performance-recipe/v1", "mode": "directed", "rig": rig,
        "clock": clock, "frameRate": {"numerator": 60, "denominator": 1}, "sources": [{"track": track}],
    })
    put("inputs/brief.json", {
        "schemaVersion": "hephaera-performance-brief/v1", "mode": "directed", "model": model,
        "recipe": recipe, "rights": rights, "purpose": purpose, "acceptance": {"model": accepted},
        "budgets": {"timeoutSeconds": 30, "maxLogBytes": 32768},
    })
    return task


def observe_inference_launches(host, base, run, task, *, bundle=False):
    operations = ("speech", "poses", "capture")
    claim_scopes = ("audio2face", "gnm/gnm-head", "gnm/gnm-prediction")
    directory = host / ".hephaera/.cache/tasks" / task / ("bundle-launch-evidence" if bundle else "installed-launch-evidence")
    directory.mkdir()
    hook = directory / "observe.cjs"
    trace = directory / "bubo-dispatch.jsonl"
    executable = base / "runtime/bubo/artifacts/bubo" / ("bubo.exe" if os.name == "nt" else "bubo")
    hook.write_text('''
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { FIXTURE_BUBO_EXE, FIXTURE_BUBO_TRACE, FIXTURE_BUBO_PHASE } = process.env;
const normalized = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const spawn = cp.spawn;
cp.spawn = function (file, args, ...options) {
  const child = spawn.call(this, file, args, ...options);
  if (args?.[0] === 'model-to-performance' && normalized(file) === normalized(FIXTURE_BUBO_EXE)) {
    child.once('spawn', () => fs.appendFileSync(FIXTURE_BUBO_TRACE, JSON.stringify({
      phase: FIXTURE_BUBO_PHASE, operation: args[1], pid: child.pid,
    }) + '\\n'));
  }
  return child;
};
''', encoding="utf-8")

    def environment(phase):
        return {
            "NODE_OPTIONS": (os.environ.get("NODE_OPTIONS", "") + f' --require "{hook.as_posix()}"').strip(),
            "FIXTURE_BUBO_EXE": str(executable), "FIXTURE_BUBO_TRACE": str(trace), "FIXTURE_BUBO_PHASE": phase,
        }

    def observed(phase):
        entries = [json.loads(line) for line in trace.read_bytes().splitlines()]
        assert all(type(entry["pid"]) is int and entry["pid"] > 0 for entry in entries)
        return [entry["operation"] for entry in entries if entry["phase"] == phase]

    def worker_witnesses():
        # This pin records a guardian job and reserves a shared provider claim before releasing the worker.
        provider_root = host / ".hephaera/.cache/local-media/shared-state/model-to-performance"
        guardian = directory.parent / "performance-inference/gpu-guardian"
        return {
            "claims": {entry.relative_to(host).as_posix(): digest(entry)
                       for provider in claim_scopes
                       for entry in (provider_root / provider).glob("*/claim-*.json")},
            "guardianJobs": {entry.relative_to(host).as_posix(): digest(entry)
                             for entry in guardian.glob("*/job.json")},
        }

    baseline = worker_witnesses()
    # A real refused pinned CLI child exercises the observer without authorizing a provider or reading an input.
    # Bundle tests already require observed setup and provision children as positive controls.
    for operation in (() if bundle else operations):
        run(host, "node", "-e", '''
const cp = require('node:child_process');
const child = cp.spawn(process.env.FIXTURE_BUBO_EXE,
  ['model-to-performance', process.argv[1], '--api-version', '2', '--root', process.cwd()], {stdio: 'inherit'});
child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : code; });
''', operation, error="Explicit --host-context required", extra_env=environment("refused-controls"))
    if not bundle:
        assert observed("refused-controls") == list(operations)
    assert worker_witnesses() == baseline

    def verify(composition_phases, preparation_phases):
        dispatches = {phase: observed(phase) for phase in (*composition_phases, *preparation_phases)}
        for phase in composition_phases:
            observed_operations = dispatches[phase]
            assert observed_operations.count("init") == observed_operations.count("compose") == 1, (phase, observed_operations)
        for phase, expected in preparation_phases.items():
            assert dispatches[phase] == expected, (phase, dispatches[phase])
        provider_dispatches = sum(op in operations for ops in dispatches.values() for op in ops)
        final = worker_witnesses()
        claim_delta = len(final["claims"].keys() - baseline["claims"].keys())
        assert provider_dispatches == 0, dispatches
        assert claim_delta == 0 and final == baseline, (baseline, final)
        return {"dispatches": dispatches, "providerDispatchCount": provider_dispatches,
                "refusedControls": observed("refused-controls"), "newProviderClaims": claim_delta,
                "newGuardianJobs": len(final["guardianJobs"].keys() - baseline["guardianJobs"].keys()),
                "trace": trace.relative_to(host).as_posix(), "traceSha256": digest(trace)}

    return environment, verify


def imported_mode_fixtures(host, base, cli, run, task, *, residual_available=False):
    """Exercise all imported sources through the installed CLI with original synthetic material."""
    brief = json.loads((host / "inputs/brief.json").read_bytes())
    clock = {"rate": 24000, "length": "24000"}
    original_clock = {"rate": 24000, "length": "18000"}
    folder = "inputs/imported/"
    launch_env, verify_launches = observe_inference_launches(host, base, run, task)

    def ref(name):
        return {"path": folder + name, "sha256": digest(host / folder / name)}

    def put(name, value):
        save(host / folder / name, value)
        return ref(name)

    def channel(name, keys):
        return {"id": name, "neutral": 0, "keys": [{"tick": str(tick), "value": value} for tick, value in keys]}

    def track(name, kind, track_clock, channels):
        source = put(name + ".json", {"schemaVersion": "bubo-face-track/v1", "kind": kind,
                                      "clock": track_clock, "channels": channels})
        return scoped_track(name, source, {"capture": "capture-retarget"}.get(kind))

    def scoped_track(name, source, use):
        if not use:
            return {"track": source}
        grant = put(name + "-rights.json", {"schemaVersion": "bubo-performance-input-authorization/v1", "task": task,
                                           "purpose": "model-to-performance", "source": source, "authorized": True,
                                           "expiresAt": "2099-01-01T00:00:00Z", "scope": use})
        return {"track": source, "authorization": grant}

    rig = put("rig.json", {"schemaVersion": "bubo-face-rig/v1", "rigFingerprint": "b" * 64, "channels": [
        {"id": name, "region": region, "neutral": 0, "minimum": 0, "maximum": 1,
         "target": {"kind": "shapeKeyWeight", "object": "Face", "name": name}}
        for name, region in (("jaw", "articulation"), ("seal", "articulation"),
                             ("lid-left", "upper-face"), ("smile-left", "expression"))
    ]})
    compiler = run(host, "node", base / "commands/lib/bubo-runtime.cjs", "resource",
                   "model-to-performance/authoring/timed_visemes.py", extra_env=launch_env("compiler-resource")).strip()
    cue_sheet = put("timed-visemes.json", {"schemaVersion": "bubo-performance-timed-visemes/v1", "clock": clock,
        "neutral": {"jaw": 0, "seal": 0}, "visemes": {"rest": {}, "closed": {"seal": 1}, "open": {"jaw": .25}},
        "cues": [{"sample": "11998", "viseme": "rest"}, {"sample": "11999", "viseme": "closed"},
                 {"sample": "12000", "viseme": "open"}]})
    audit_compiler = '''
import json
import os
import runpy
import sys

child_events = {'subprocess.Popen', 'os.system', 'os.exec', 'os.posix_spawn', 'os.spawn', 'os.fork',
                'os.forkpty', 'os.startfile', 'os.startfile/2', '_winapi.CreateProcess'}
refused = 'The synthetic timed-viseme compiler attempted to launch a child process.'

def record(operation):
    with open(os.environ['FIXTURE_BUBO_TRACE'], 'a', encoding='utf-8') as trace:
        trace.write(json.dumps({'phase': os.environ['FIXTURE_BUBO_PHASE'],
                                'operation': operation, 'pid': os.getpid()}) + '\\n')

def observe_child(event, _arguments):
    if event in child_events:
        record(event)
        raise RuntimeError(refused)

def require_refusal(operation):
    try:
        operation()
    except RuntimeError as error:
        assert str(error) == refused
    else:
        raise AssertionError('The compiler child-process observer let the control launch through.')

script = sys.argv.pop(1)
sys.addaudithook(observe_child)
if script == '--launch-control':
    import subprocess

    require_refusal(lambda: subprocess.run([sys.executable, '-I', '-c', 'pass'], check=True, timeout=10))
    if os.name == 'nt':
        import _winapi

        missing = os.path.abspath('missing-compiler-audit-control.exe')
        assert not os.path.exists(missing)
        require_refusal(lambda: os.startfile(missing))
        require_refusal(lambda: sys.audit('os.startfile/2', missing, None, None, None, None))
        require_refusal(lambda: _winapi.CreateProcess(missing, missing, None, None, False, 0, None, None,
                                                     subprocess.STARTUPINFO()))
else:
    record('compiler')
    runpy.run_path(script, run_name='__main__')
'''
    audited_python = [sys.executable, "-I", "-B", "-c", audit_compiler]
    subprocess.run([*audited_python, "--launch-control"], cwd=host,
                   env={**os.environ, **launch_env("compiler-launch-control")}, check=True, timeout=20)
    compiled = subprocess.run([*audited_python, compiler], cwd=host,
                              env={**os.environ, **launch_env("timed-viseme-compile")},
                              input=(host / cue_sheet["path"]).read_bytes(), capture_output=True, check=True, timeout=20)
    with (host / folder / "speech.json").open("xb") as file:
        file.write(compiled.stdout)
    speech = scoped_track("speech", ref("speech.json"), "speech-animation")
    capture = track("capture", "capture", original_clock, [channel(name, [(0, 0), (6000, value), (18000, 0)])
                    for name, value in (("jaw", .75), ("lid-left", .6), ("smile-left", .4))])
    smile = track("smile", "authored", clock, [channel("smile-left", [(12000, 0), (12400, None)])])
    with wave.open(str(host / folder / "synthetic.wav"), "wb") as output:
        output.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        output.writeframes(bytes(48000))
    (host / folder / "rights.txt").write_bytes(b"Original synthetic timing fixture. No recording of a performer.\n")
    timing_evidence = put("timing-evidence.json", {"scope": "Synthetic silent WAV fixture", "cueSheet": cue_sheet,
                                                  "compilerSha256": digest(Path(compiler))})
    take = {"output": ref("synthetic.wav"), "playable": clock, "language": "english"}
    dialogue = put("dialogue-use.json", {"schemaVersion": "hephaera-performance-dialogue-use/v1", "task": task,
                                        "purpose": brief["purpose"], "allowed": True, "take": take, "evidence": ref("rights.txt")})
    audio = {"kind": "recording", **take, "authorization": dialogue}
    dialogue_selection = put("dialogue-selection.json", audio)
    handoff = cli("admit-voice", "--task", task, "--purpose", brief["purpose"], "--selection", dialogue_selection["path"],
                  extra_env=launch_env("original-dialogue-admit"))
    assert handoff["output"] == take["output"] and handoff["playable"] == clock
    ancestry = {"schemaVersion": "hephaera-performance-speech-ancestry/v1", "track": speech["track"], "original": take["output"],
                "clock": clock, "playableStart": "0", "playableEnd": clock["length"], "evidence": timing_evidence}
    subject = subprocess.run(["node", "-e", "const {importedSpeechSubject} = require(process.argv[1]); "
                              "process.stdout.write(importedSpeechSubject(JSON.parse(process.argv[2])));",
                              str(base / "commands/lib/performance-pipeline.cjs"), json.dumps(ancestry)],
                             cwd=host, env={**os.environ, **launch_env("review-subject")},
                             capture_output=True, text=True, check=True, timeout=20).stdout
    review = acceptance(brief["model"])["modelReview"]
    review.update(subject=subject, reviewer={**review["reviewer"], "id": "fixture-speech-reviewer"})
    ancestry_ref = put("speech-ancestry.json", {**ancestry, "reviewer": review["reviewer"]["id"], "modelReview": review})
    dub = {**capture, "timeMap": [{"destinationTick": str(destination), "sourceTick": str(source)}
                                 for destination, source in [(0, 0), (12000, 6000), (24000, 18000)]]}

    def compose(mode, version, sources, parent=None, residual=None):
        recipe_value = {"schemaVersion": "bubo-performance-recipe/v1", "mode": mode, "rig": rig,
                        "clock": original_clock if mode == "captured" else clock,
                        "frameRate": {"numerator": 60, "denominator": 1}, "sources": sources}
        if residual:
            recipe_value.update(schemaVersion="bubo-performance-recipe/v2", expressionResidual=residual)
        recipe = put(version + "-recipe.json", recipe_value)
        voiced = {"audio": audio, "speechAncestry": [ancestry_ref]} if mode != "captured" else {}
        source = put(version + "-brief.json", {**brief, "mode": mode, "recipe": recipe, **voiced})
        environment = launch_env(version)
        initialized = cli("init", "--task", task, "--asset", "smith", "--version", version, "--actor", "smith",
                          "--brief", source["path"], *(("--parent-manifest", parent) if parent else ()), extra_env=environment)
        manifest = initialized["manifest"]["path"]
        result = cli("compose", "--manifest", manifest, extra_env=environment)
        assert cli("validate", "--manifest", manifest, extra_env=environment)["valid"] is True
        file = host / result["curves"]["path"]
        assert digest(file) == result["curves"]["sha256"]
        return {"manifest": manifest, "curves": result["curves"]}, {
            item["id"]: item["keys"] for item in json.loads(file.read_bytes())["channels"]}

    def value(curves, name, tick):
        return next(item["value"] for item in curves[name] if item["tick"] == str(tick))

    generated, gen_curves = compose("generated", "generated", [speech])
    captured, cap_curves = compose("captured", "captured", [capture])
    hybrid, mix = compose("hybrid", "hybrid", [speech, dub])
    revision, revised = compose("hybrid", "smile-revision", [speech, dub, smile], parent=hybrid["manifest"])
    assert value(gen_curves, "jaw", 12000) == value(mix, "jaw", 12000) == .25
    assert value(cap_curves, "jaw", 6000) == .75
    for curves in (gen_curves, mix):
        assert [value(curves, "seal", tick) for tick in (11998, 11999, 12000)] == [0, 1, 0]
    assert value(cap_curves, "lid-left", 6000) == value(mix, "lid-left", 12000) == .6
    assert value(mix, "smile-left", 12000) == .4 and value(revised, "smile-left", 12000) == 0
    assert all(mix[name] == revised[name] for name in ("jaw", "seal", "lid-left"))
    original_wav = (host / take["output"]["path"]).read_bytes()
    (host / folder / "changed-recording.wav").write_bytes(original_wav[:-2] + b"\x01\x00")
    changed_take = {**take, "output": ref("changed-recording.wav")}
    changed_grant = put("changed-recording-rights.json", {
        **json.loads((host / dialogue["path"]).read_bytes()), "take": changed_take})
    generated_brief = json.loads((host / folder / "generated-brief.json").read_bytes())
    changed_brief = put("changed-recording-brief.json", {**generated_brief,
        "audio": {"kind": "recording", **changed_take, "authorization": changed_grant}})
    cli("init", "--task", task, "--asset", "smith", "--version", "changed-recording", "--actor", "smith",
        "--brief", changed_brief["path"], error="original WAV or playable interval differs",
        extra_env=launch_env("changed-recording"))
    results = {"generated": generated, "captured": captured, "hybrid": hybrid, "smileRevision": revision,
               "sourceExpressionTick": 6000, "dubExpressionTick": 12000,
               "authoredSpeechTrack": speech["track"], "changedRecordingRejected": True}
    phases = ["generated", "captured", "hybrid", "smile-revision"]
    if residual_available:
        residual = {"schemaVersion": "bubo-performance-expression-residual/v1", "rules": [
            {"channel": "smile-left", "closureChannel": "seal", "expressionSource": "capture",
             "maximumResidual": .5, "closureThreshold": .75}]}
        bounded, curves = compose("hybrid", "smile-residual", [speech, dub], parent=hybrid["manifest"], residual=residual)
        assert value(curves, "seal", 11999) == 1 and value(curves, "smile-left", 11999) == 0
        assert value(curves, "smile-left", 12000) == .2 and value(curves, "lid-left", 12000) == .6
        assert value(curves, "jaw", 12000) == .25
        results["smileResidual"] = bounded
        phases.append("smile-residual")
    tested_launches = ["subprocess.Popen"]
    if os.name == "nt":
        tested_launches.extend(["os.startfile", "os.startfile/2", "_winapi.CreateProcess"])
    launch_evidence = verify_launches(phases, {"compiler-resource": [], "compiler-launch-control": tested_launches,
                                             "timed-viseme-compile": ["compiler"], "original-dialogue-admit": [],
                                             "review-subject": [], "changed-recording": []})
    results["inferenceDispatches"] = launch_evidence["providerDispatchCount"]
    results["inferenceLaunchEvidence"] = launch_evidence
    return results


def provider_bundle_fixture(host, base, cli, run, bash, task, doctor, pin):
    """Exercise offline copy through the installed shell without registering or running a provider."""
    capability = doctor["capability"]
    mode = "materialize-local-bundle"
    runtime = base / pin["path"]
    build_info = json.loads((runtime / pin["buildReceipt"]).read_bytes())
    assert build_info["sourceRevision"] == pin["revision"] and build_info["sourceDirty"] is False
    assert capability.get("providerBundleProvision") == build_info["capabilities"]["performance"].get("providerBundleProvision")
    if "providerBundleProvision" not in capability:
        assert "providerBundle" not in capability["schemaVersions"], "Incomplete provider bundle capability."
        return {"skipped": "Pinned Bubo predates provider bundle provisioning."}
    profile = capability["providerBundleProvision"]
    assert profile["operation"] == "provision" and profile["mode"] == mode
    assert profile["canDownload"] is False and profile["permitsInference"] is False
    bundle_schemas = {"providerBundle": "bubo-performance-provider-bundle/v1",
                      "providerBundleTerms": "bubo-performance-provider-bundle-terms/v1",
                      "providerBundleAuthorization": "bubo-performance-provider-bundle-authorization/v1"}
    assert {name: capability["schemaVersions"][name] for name in bundle_schemas} == bundle_schemas
    if profile["canInstall"] is False:
        return {"skipped": "This runtime lacks native no-replace provider bundle installation."}
    assert profile["canInstall"] is True
    pinned = {key: pin[key] for key in ("apiVersion", "revision", "resourceCatalogSha256")}
    assert doctor["dependency"] == pinned
    build = build_info["capabilities"]["build"]
    assert build["resourceCatalogSha256"] == pinned["resourceCatalogSha256"]
    build_hash = hashlib.sha256(json.dumps(build, separators=(",", ":")).encode()).hexdigest()
    scope = f".hephaera/.cache/tasks/{task}"
    state = scope + "/performance-bundle-provision"
    dispatch = host / (state + "-host/dispatch")
    store = ".hephaera/.cache/tools/model-to-performance"
    source = "offline/synthetic"
    destination = store + "/gnm-head/win-x64/v1-fixture"
    version = host / destination

    def ref(file):
        return {"path": file.relative_to(host).as_posix(), "sha256": digest(file)}

    def put(name, value):
        file = host / "inputs/bundle" / (name + ".json")
        save(file, value)
        return ref(file)

    local = scope + "/bundle-local.json"
    run(host, bash, base / "commands/generate-media-contract.sh", "CLOUD", "LOCAL")
    run(host, bash, base / "commands/resolve-art-pipeline.sh", "--override", "LOCAL", "--json", "--evidence", local)
    policy = [ref(host / name) for name in ("STYLE.md", "ENGINE.md", "MEDIA.md", local, scope + "/TASK.md")]
    contents = {"notices/fixture.txt": b"Original synthetic test notice. No vendor terms.\n",
                "bin/fixture.dat": b"Inert synthetic payload, never executed.\n"}
    files = [{"path": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
             for name, data in contents.items()]
    metadata = {"backend": "gnm-head", "target": "win-x64", "version": "v1-fixture",
                "sourceRevision": "c665e65c75c016c48e118fa160d2d3db5fcf3de4", "modelId": "fixture", "modelRevision": "fixture-v1",
                "environment": {"abi": "synthetic", "toolchain": "inert", "dependencies": [], "buildSettings": [],
                                "cacheLayout": "offline"}, "notices": [files[0]["path"]]}
    bundle = put("manifest", {"schemaVersion": "bubo-performance-provider-bundle/v1", "sourceRoot": source,
                              "files": files, **metadata})
    plan = {"bundle": bundle, **metadata, "destination": destination, "toolRoot": destination + "/payload",
            "fileCount": len(files), "installBytes": sum(map(len, contents.values())), "downloadBytes": 0}
    selection = {"schemaVersion": "hephaera-performance-bundle-provision-selection/v1", "bundle": bundle,
                 "localSelection": ref(host / local), "budgets": {"timeoutSeconds": 30, "maxLogBytes": 32768}}
    unsigned = put("plan", selection)
    launch_env, verify_launches = observe_inference_launches(host, base, run, task, bundle=True)
    flags = ("--task", task, "--bundle", "--selection")
    assert not (host / source).exists() and not version.exists()
    result = cli("setup", *flags, unsigned["path"], extra_env=launch_env("plan"))
    assert result == {"operation": "setup", "mode": mode, "stage": "bundle-plan", "plan": plan}
    cli("provision", *flags, unsigned["path"], "--execute", extra_env=launch_env("unsigned"),
        error="requires separate current provider bundle authority")
    assert not (host / source).exists() and not version.exists()
    planned, = dispatch.iterdir()
    assert not (planned / "bundle-result.json").exists()
    plan_context, = planned.glob("bubo-host/*/host-context.json")
    preview = json.loads(plan_context.read_bytes())
    assert source not in preview["roots"]["inputs"] and not preview["tools"]
    assert preview["permissions"] == {"provisioning": False, "promotion": False}
    assert not any(item["kind"] == "rights" for item in preview["references"])

    deadline = (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat(timespec="seconds")
    expiry = deadline.replace("+00:00", ".1230001+00:00")
    grant_expiry = deadline.replace("+00:00", ".1239999+00:00")
    notice = {key: files[0][key] for key in ("path", "sha256")}
    terms = put("terms", {"schemaVersion": "bubo-performance-provider-bundle-terms/v1", "task": task, "bundle": bundle,
                          "notices": [notice], "accepted": True, "expiresAt": expiry})
    evidence = put("evidence", {"purpose": "Synthetic fixture copy only. No provider, weights or third-party license."})
    grant = put("grant", {"schemaVersion": "bubo-performance-provider-bundle-authorization/v1", "task": task,
                          "purpose": mode, "bundle": bundle, "terms": terms, "destination": destination,
                          "authorized": True, "expiresAt": grant_expiry, "evidence": evidence})
    authorized = put("install", {**selection, "authorization": grant})
    for name, data in contents.items():
        file = host / source / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)
    result = cli("provision", *flags, authorized["path"], "--execute", extra_env=launch_env("install"))
    receipt = ref(version / "receipt.json")
    assert result == {"operation": "provision", "mode": mode, "stage": "installation-materialized", "plan": plan,
                      "receipt": receipt}
    installed, = set(dispatch.iterdir()) - {planned}
    request = ref(installed / "request.json")
    assert json.loads((host / request["path"]).read_bytes()) == {
        "schemaVersion": "bubo-performance-request/v1", "requestId": installed.name, "operation": "provision",
        "bundleProvision": {"bundle": bundle, "authorization": grant}}
    context_file, = installed.glob("bubo-host/*/host-context.json")
    context = json.loads(context_file.read_bytes())
    assert context["task"] == task and context["policy"]["pipeline"] == "LOCAL"
    assert context["permissions"] == {"provisioning": True, "promotion": False} and context["tools"] == []
    assert context["roots"] == {"state": state, "staging": state + "-staging", "tools": [store], "outputs": [],
                                "inputs": [(runtime / "artifacts/bubo").relative_to(host).as_posix(), source],
                                "mediaState": ".hephaera/.cache/local-media/shared-state"}
    for item in context["references"]:
        assert digest(host / item["path"]) == item["sha256"] and not item["path"].startswith(source + "/")
    for kind, identities in (("input", [request, bundle, authorized]), ("rights", [grant, terms, evidence]), ("policy", policy)):
        assert all({**identity, "kind": kind} in context["references"] for identity in identities)
    envelope = json.loads(context_file.with_name("result.json").read_bytes())
    assert envelope["status"] == "succeeded" and envelope["operation"] == "provision" and envelope["data"] == result
    assert envelope["workflow"] == "model-to-performance" and envelope["requestId"] == installed.name
    assert envelope["requestSha256"] == request["sha256"] and envelope["hostContextSha256"] == digest(context_file)
    retained = installed / "bundle-result.json"
    assert json.loads(retained.read_bytes()) == {
        "schemaVersion": "hephaera-performance-verified-bundle/v1", "pinned": pinned, "context": ref(context_file),
        "request": request, "authorization": grant, "receipt": receipt}
    sealed = json.loads((version / "receipt.json").read_bytes())
    assert sealed.pop("authorityExpiresAt") == expiry
    assert sealed == {"schemaVersion": "bubo-performance-provider-bundle-receipt/v1", "mode": mode, "task": task,
                      "request": request, "hostContextSha256": digest(context_file), "runtimeBuildSha256": build_hash,
                      "authorization": grant, "terms": terms, "plan": plan, "materialized": True, "registered": False,
                      "smokeTested": False, "qualified": False}

    def inventory():
        assert {file.relative_to(version).as_posix() for file in version.rglob("*")} == {
            "receipt.json", "payload", "payload/bin", "payload/notices", *("payload/" + name for name in contents)}
        observed = [retained, version / "receipt.json"]
        for name, data in contents.items():
            file = version / "payload" / name
            assert file.read_bytes() == (host / source / name).read_bytes() == data
            assert not file.is_symlink() and file.stat().st_nlink == 1 and not file.samefile(host / source / name)
            if sys.platform == "linux":
                assert file.stat().st_mode & 0o7777 == 0o600
            observed.append(file)
        return [(path.stat().st_ino, digest(path)) for path in observed]

    before = inventory()
    # A new public invocation has a distinct protected dispatch and cannot claim this version.
    cli("provision", *flags, authorized["path"], "--execute", extra_env=launch_env("collision"),
        error="different installation receipt")
    assert before == inventory() and list(dispatch.glob("*/bundle-result.json")) == [retained]
    launches = verify_launches([], {"plan": ["setup"], "unsigned": [], "install": ["provision"], "collision": ["provision"]})
    return {"stage": result["stage"], "plan": plan, "receipt": receipt, "verified": ref(retained),
            "runtimeBuildSha256": build_hash, "missingAuthorityRejected": True, "existingVersionPreserved": True,
            "launches": launches}


def prepared_stream_fixture(host, base, cli, task):
    """Exercise installed host admission and private closure without a device or inference."""
    # Use the checked-out Bubo test client's bounded wire reader. Only the public host command starts Bubo.
    pipe = runpy.run_path(str(base / "runtime/bubo/tests/test-performance-live-qualification.py"))
    build = json.loads((base / "runtime/bubo/artifacts/bubo/build-info.json").read_bytes())["capabilities"]["build"]
    build_sha256 = hashlib.sha256(json.dumps(build, separators=(",", ":")).encode()).hexdigest()
    folder = host / "inputs/stream"
    folder.mkdir()
    purpose = "model-to-performance-buffered-live"

    def ref(file):
        return {"path": file.relative_to(host).as_posix(), "sha256": digest(file)}

    def put(name, value):
        save(folder / name, value)
        return ref(folder / name)

    # Sentinels outside the admitted [2, 14) interval make an offset or padding error visible.
    pcm = [2048 * n for n in range(-8, 8)]
    with wave.open(str(folder / "tone.wav"), "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        wav.writeframes(struct.pack("<16h", *pcm))
    take = {"output": ref(folder / "tone.wav"), "language": "en", "playable": {"rate": 24000, "length": "16"}}
    dialogue = put("dialogue.json", {"schemaVersion": "hephaera-performance-dialogue-use/v1", "task": task,
                                     "purpose": purpose, "allowed": True, "take": take, "evidence": ref(host / "inputs/rights.txt")})
    clock = {"rate": 24000, "length": "12"}
    rig = "3" * 64  # Synthetic jaw-only rig, independent of the directed actor.
    face = put("face.json", {"schemaVersion": "bubo-buffered-face-take/v1", "rigFingerprint": rig, "clock": clock,
                             "channels": ["jaw-open"], "neutral": [0],
                             "frames": [{"at": str(t), "values": [.5 if t == 4 else 0]} for t in range(0, 13, 2)]})
    source = {"wav": take["output"], "face": face, "playableStart": "2", "playableEnd": "14"}
    grant = put("session.json", {"schemaVersion": "bubo-buffered-live-admission/v1", "task": task, "purpose": purpose,
                                 "authorized": True, "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                                 **source})
    limits = {"rate": 24000, "audioChannels": 1, "capacity": 8, "maximumBlock": 4, "facialCapacity": 4,
              "minimumFaceInterval": 2, "lookAhead": 2, "hold": 1, "release": 2, "maximumFrames": 12,
              "lifetime": "00:00:20", "underrun": 0}
    results = {}
    for terminal in ("closed", "canceled"):
        ticket = {"session": str(uuid.uuid4()), "generation": 2}
        endpoint = "bubo-face-" + ticket["session"].replace("-", "")
        opened = put(terminal + "-open.json", {"schemaVersion": "bubo-buffered-live-open/v1", "optIn": True,
                                               "ticket": ticket, **source, "admission": grant, "limits": limits})
        selection = put(terminal + "-selection.json", {"schemaVersion": "hephaera-performance-buffered-selection/v1",
                        "open": opened, "audio": {"kind": "recording", **take, "authorization": dialogue},
                        "budgets": {"timeoutSeconds": 30, "maxLogBytes": 32768}})
        deadline = time.monotonic() + 45
        with ThreadPoolExecutor(max_workers=1) as pool:
            session = pool.submit(cli, "stream", "--task", task, "--selection", selection["path"])
            with pipe["local_pipe"](endpoint, deadline) as (stream, reader, connection):
                def send(operation, status="accepted", **fields):
                    if operation != "open":
                        fields.setdefault("ticket", ticket)
                    reply = pipe["exchange"](stream, reader, deadline, operation, connection=connection, **fields)
                    assert reply["status"] == status, reply
                    data = reply["data"]
                    if operation != "open":
                        assert data["ticket"] == fields["ticket"]
                    return data

                def push(index):
                    ack = send("push-audio", sequence=index, position=str(index * 4), frames=4)
                    assert (ack["nextSequence"], ack["nextStart"], ack["acceptedFrames"]) == (index + 1, str((index + 1) * 4), 4)

                def consume(offset):
                    data = send("read-audio", frames=4)
                    assert data["frames"] == 4 and data["samples"] == [n / 32768 for n in pcm[offset + 2:offset + 6]]

                handshake = send("open", request=opened)
                info = handshake["info"]
                assert info["ticket"] == ticket and info["clock"] == clock and info["rigFingerprint"] == rig
                assert info["channels"] == ["jaw-open"] and info["audioChannels"] == 1 and handshake["maximumWireFrames"] == 4
                push(0)
                push(1)
                stale = {**ticket, "generation": 1}
                stale_read = send("read-audio", "stale", ticket=stale, frames=4)
                assert stale_read == {"ticket": stale}
                consume(0)
                pose = send("present", position="3")
                assert pose["pose"] == "Applied" and pose["values"] == [.25]
                send("cancel", "stale", ticket=stale)
                if terminal == "closed":
                    push(2)
                    flushed = send("flush")
                    assert flushed["end"] == "12"
                    consume(4)
                    consume(8)
                    end = send("present", position="12")
                    assert end["pose"] == "Ended" and end["values"] == [0]
                    send("close")
                    progress = dict.fromkeys(("queued", "handedToPlayback", "presented"), "12")
                else:
                    send("cancel")
                    progress = {"queued": "8", "handedToPlayback": "4", "presented": "3"}
            result = session.result()
        expected = {"ticket": ticket, "terminal": terminal, "progress": progress}
        assert result == {"stage": "buffered-session-ended", "profile": "prepared-mono-pcm",
                          "evidence": result["evidence"], **expected}
        private = host / ".hephaera/.cache/tasks" / task
        outcome_file = host / result["evidence"]["path"]
        assert outcome_file.parent.parent == private / "performance-stream/buffered-live"
        assert re.fullmatch("[0-9a-f]{32}", outcome_file.parent.name)
        assert outcome_file.name == "outcome.json" and ref(outcome_file) == result["evidence"]
        outcome = json.loads(outcome_file.read_bytes())
        assert outcome["schemaVersion"] == "bubo-buffered-live-outcome/v1"
        assert outcome["terminal"] == terminal and outcome["outcome"] == expected
        started_file = outcome_file.with_name("started.json")
        assert ref(started_file) == outcome["started"]
        started = json.loads(started_file.read_bytes())
        assert started["schemaVersion"] == "bubo-buffered-live-attempt/v1" and started["runtimeBuildSha256"] == build_sha256
        assert started["ticket"] == ticket and started["open"] == opened
        request_file = host / started["request"]["path"]
        assert request_file.parent.parent == private / "performance-stream-host/dispatch"
        assert request_file.name == "request.json" and ref(request_file) == started["request"]
        request = json.loads(request_file.read_bytes())
        assert request["operation"] == "stream" and request["stream"] == {"endpoint": endpoint, "open": opened, "optIn": True}
        context_file, = request_file.parent.glob("bubo-host/*/host-context.json")
        assert digest(context_file) == started["hostContextSha256"]
        context = json.loads(context_file.read_bytes())
        assert context["task"] == task and context["roots"]["state"] == (private / "performance-stream").relative_to(host).as_posix()
        assert "mediaState" not in context["roots"]
        assert context["permissions"] == {"promotion": False, "provisioning": False} and not context["tools"]
        identities = {item["path"]: item["sha256"] for item in context["references"]}
        for identity in (selection, opened, grant, dialogue, face, take["output"], started["request"]):
            assert identities[identity["path"]] == identity["sha256"] == digest(host / identity["path"])
        envelope = json.loads(context_file.with_name("result.json").read_bytes())
        assert envelope["workflow"] == "model-to-performance" and envelope["operation"] == "stream"
        assert envelope["requestId"] == request["requestId"] == request_file.parent.name
        assert envelope["hostContextSha256"] == started["hostContextSha256"] and envelope["data"] == result
        assert envelope["requestSha256"] == started["request"]["sha256"] and envelope["status"] == "succeeded"
        results[terminal] = result
    return results


def prepared_capture_fixture(host, ffmpeg, decoder_sha256, cli, pin):
    task = "capture-fixture"
    scope = host / ".hephaera/.cache/tasks" / task
    scope.mkdir(parents=True)
    (scope / "TASK.md").write_text("# Synthetic VFR capture fixture\n", encoding="utf-8")
    clip = "inputs/capture.mov"
    colors = [f"drawbox=x=0:y=0:w=8:h=6:color={color}:t=fill:enable='eq(n,{frame})'"
              for frame, color in ((0, "red"), (2, "lime"), (5, "blue"))]
    filtergraph = ",".join([*colors, "select='eq(n,0)+eq(n,2)+eq(n,5)'", "setpts=PTS+1/TB"])
    subprocess.run([str(ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i",
                    "testsrc2=size=8x6:rate=20:duration=0.35", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000:duration=0.35",
                    "-map", "0:v:0", "-map", "1:a:0", "-vf", filtergraph,
                    "-fps_mode", "passthrough",
                    "-c:v", "png", "-threads:v", "1", "-c:a", "pcm_s16le", "-video_track_timescale", "1000", "-movflags", "+faststart", clip],
                   cwd=host, check=True, timeout=30)
    # Inspect decoded timestamps independently of the Bubo preparation and the selected ROI sheet.
    decoded = subprocess.run([str(ffmpeg), "-hide_banner", "-loglevel", "info", "-nostdin", "-copyts", "-i", clip,
                              "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", "showinfo@capture_origin=checksum=0",
                              "-fps_mode", "passthrough", "-c:v", "rawvideo", "-threads:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
                             cwd=host, capture_output=True, check=True, timeout=30)
    decoder_log = decoded.stderr.decode("utf-8")
    log_prefix = r"\[showinfo@capture_origin @ [^\]]+\]"
    decoded_timebase = re.search(log_prefix + r" config in time_base: (\d+)/(\d+),", decoder_log)
    assert decoded_timebase and decoded_timebase.groups() == ("1", "1000")
    decoded_pts = re.findall(log_prefix + r" n:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:", decoder_log)
    assert decoded_pts == ["1000", "1100", "1250"], decoder_log
    assert re.search(r"Stream #0:\d+[^\n]*: Audio:", decoder_log), decoder_log
    frame_bytes = 8 * 6 * 3
    assert len(decoded.stdout) == 3 * frame_bytes
    assert len({decoded.stdout[index:index + frame_bytes] for index in range(0, len(decoded.stdout), frame_bytes)}) == 3

    def ref(name):
        return {"path": name, "sha256": digest(host / name)}

    def put(name, value):
        save(host / name, value)
        return ref(name)

    original = ref(clip)
    frames = [{"pts": decoded_pts[0], "shot": "first", "roi": [0, 0, 6, 5]},
              {"pts": decoded_pts[1], "shot": "first", "roi": None},
              {"pts": decoded_pts[2], "shot": "reaction", "roi": [2, 1, 8, 6]}]
    performer = "synthetic-performer"
    timebase = {"numerator": 1, "denominator": 1000}
    roi = put("inputs/capture-roi.json", {"schemaVersion": "bubo-performance-capture-selection/v1", "original": original,
              "performer": performer, "videoStream": 0, "width": 8, "height": 6, "timebase": timebase, "origin": decoded_pts[0], "offset": "120",
              "clock": {"rate": 24000, "length": "24000"}, "mirrored": False, "frames": [frames[2], frames[0], frames[1]]})
    grant = {"schemaVersion": "bubo-performance-capture-preparation-consent/v1", "task": task, "purpose": "model-to-performance",
             "scope": "prepare-gnm-capture", "original": original, "selection": roi, "performer": performer,
             "decoderSha256": decoder_sha256, "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat(), "authorized": True}
    request = {"schemaVersion": "hephaera-performance-prepare-capture-selection/v1", "original": original, "captureSelection": roi,
               "ffmpeg": {"path": str(ffmpeg), "sha256": decoder_sha256}, "budgets": {"timeoutSeconds": 30, "maxLogBytes": 65536}}

    def prepare(name, authorization, error=None):
        selection = put("inputs/" + name + ".json", {**request, "authorization": authorization})
        return cli("prepare-capture", "--task", task, "--selection", selection["path"], error=error)

    rejected = put("inputs/capture-wrong-scope.json", {**grant, "scope": "gnm-capture"})
    prepare("capture-denied", rejected, error="Current capture preparation consent")
    assert not (scope / "performance-capture/attempts").exists()
    result = prepare("capture-approved", put("inputs/capture-consent.json", grant))
    assert result["operation"] == "prepare-capture" and result["stage"] == "prepared-capture"
    for key in ("rgb", "timeline", "evidence", "capturePreparation"):
        assert ref(result[key]["path"]) == result[key]
    receipt = json.loads((host / result["capturePreparation"]["path"]).read_bytes())
    assert receipt["pinned"]["revision"] == pin["revision"] and receipt["pinned"]["resourceCatalogSha256"] == pin["resourceCatalogSha256"]
    assert all(receipt["result"][key] == result[key] for key in ("rgb", "timeline", "evidence"))
    attempt = scope / "performance-capture/attempts" / receipt["requestId"]
    assert host / result["timeline"]["path"] == attempt / "timeline.json"
    assert host / result["rgb"]["path"] == attempt / "capture.npy"
    rgb = (attempt / "capture.npy").read_bytes()
    assert rgb.startswith(b"\x93NUMPY\x01\x00")
    header_length = int.from_bytes(rgb[8:10], "little")
    assert 1 <= header_length <= 1024
    assert ast.literal_eval(rgb[10:10 + header_length].decode("ascii").strip()) == {
        "descr": "|u1", "fortran_order": False, "shape": (3, 6, 8, 3)
    }
    assert rgb[10 + header_length:] == decoded.stdout
    timeline = json.loads((attempt / "timeline.json").read_bytes())
    assert timeline["frames"] == frames and timeline["origin"] == decoded_pts[0] and timeline["timebase"] == timebase
    assert timeline["offset"] == "120"
    native = json.loads((host / result["evidence"]["path"]).read_bytes())
    assert native["audioExtracted"] is False and native["decoderSha256"] == decoder_sha256 and native["frameCount"] == 3
    assert ref(native["nativeTimeline"]["path"]) == native["nativeTimeline"]
    raw_pts = (host / native["nativeTimeline"]["path"]).read_text(encoding="ascii").splitlines()
    assert raw_pts == [f"{index} {index} {pts} 1/1000 {frame_bytes}" for index, pts in enumerate(decoded_pts)]
    assert ref(clip) == original and not (scope / "performance-inference").exists()
    return {"fixture": "synthetic VFR capture with audio stream", "separateConsentVerified": True, "audioExtracted": False,
            "decodedPts": decoded_pts, "origin": timeline["origin"], "timebase": timebase, "offset": timeline["offset"],
            "verifiedDistinctFrames": len(frames),
            "frames": frames, "decoderSha256": decoder_sha256, "result": result}


def native_fixture(host, base, blender, cli, task, *, contact=False, calibration=False, timing=False, lip_tooth=False):
    asset = "contact-rig" if contact else "fixture-rig"
    inputs = host / ("contact-inputs" if contact else "native-inputs")
    inputs.mkdir()
    resources = base / "runtime/bubo/resources/model-to-performance"
    source = inputs / "actor.blend"

    def launch(script, *args):
        outcome = subprocess.run([str(blender), "--background", "--factory-startup", "--disable-autoexec",
                                  "--offline-mode", "--python-exit-code", "1", "--python", str(resources / script),
                                  "--", *map(str, args)], cwd=host, capture_output=True, timeout=120)
        assert outcome.returncode == 0, outcome.stdout.decode(errors="replace")[-4000:]

    def ref(file):
        return {"path": file.relative_to(host).as_posix(), "sha256": digest(file)}

    def put(name, value):
        file = inputs / name
        save(file, value)
        return ref(file)

    launch("fixtures/rigs/create_contact_actor.py" if contact else "fixtures/rigs/create_actor.py", "--output", source,
           *(["--labiodental"] if lip_tooth else []))
    source_ref = ref(source)
    job = put("calibration.json", {"schemaVersion": "bubo-performance-blender-job/v1", "operation": "inspect",
                                  "root": str(host), "input": source_ref, "outputDir": inputs.name + "/calibration"})
    launch("blender/performance.py", "--job", host / job["path"])
    inspected = json.loads((inputs / "calibration/inspection.json").read_bytes())
    if contact:
        targets = [("lip.seal", "Seal"), ("lip.intrude", "Intrude")]
        if lip_tooth:
            targets.append(("lip.tooth", "Labiodental"))
        rig_channels = [{"id": key, "region": "articulation", "neutral": 0, "minimum": 0, "maximum": 1,
                         "target": {"kind": "shapeKeyWeight", "object": "LowerLip", "name": label}}
                        for key, label in targets]
        # Place the closure and intrusion boundaries on the 100-tick output grid.
        keys = [("lip.seal", ((0, 0), (23600, 0), (23800, 1), (32000, 1), (32200, 0), (48000, 0))),
                ("lip.intrude", ((0, 0), (29800, 0), (30000, 1), (31000, 1), (31200, 0), (48000, 0)))]
        if lip_tooth:
            keys[1] = ("lip.intrude", (*keys[1][1][:-1], (39800, 0), (40000, 1), (40400, 1), (40600, 0), (48000, 0)))
            keys.append(("lip.tooth", ((0, 0), (15800, 0), (16000, 1), (16400, 1), (16600, 0),
                                      (39800, 0), (40000, 1), (40400, 1), (40600, 0), (48000, 0))))
    else:
        eyes = [("blink.left", "BlinkLeft", 0.075, 0.75), ("blink.right", "BlinkRight", 0, 0.16)]
        rig_channels = [{"id": identifier, "region": "upper-face", "neutral": neutral, "minimum": 0, "maximum": 1,
                         "target": {"kind": "shapeKeyWeight", "object": "SmithFace", "name": label}}
                        for identifier, label, neutral, _ in eyes]
        rig_channels.append({"id": "jaw.open", "region": "articulation", "neutral": 0, "minimum": 0, "maximum": 1,
                             "target": {"kind": "boneRotation", "object": "SmithRig", "name": "Jaw", "axis": [1, 0, 0]}})
        keys = [(identifier, ((0, 0), (24000, peak), (48000, 0)))
                for identifier, _, _, peak in [*eyes, ("jaw.open", "Jaw", 0, 0.3)]]
    rig = put("rig.json", {"schemaVersion": "bubo-face-rig/v1", "rigFingerprint": inspected["rigFingerprint"],
                          "channels": rig_channels})
    clock = {"rate": 24000, "length": "48000"}
    articulation = put("track.json", {
        "schemaVersion": "bubo-face-track/v1", "kind": "authored", "clock": clock,
        "channels": [{"id": identifier, "neutral": 0,
                      "keys": [{"tick": str(at), "value": value} for at, value in samples]}
                     for identifier, samples in keys],
    })
    recipe = put("recipe.json", {
        "schemaVersion": "bubo-performance-recipe/v1", "mode": "directed", "rig": rig,
        "clock": clock, "frameRate": {"numerator": 240 if contact else 60, "denominator": 1}, "sources": [{"track": articulation}],
    })
    grant = put("rig-use.json", {
        "schemaVersion": "bubo-performance-input-authorization/v1", "task": task, "purpose": "model-to-performance",
        "scope": "rig-authoring", "source": source_ref, "authorized": True,
        "expiresAt": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
    })
    purpose = "Synthetic Blender performance fixture"
    rights = put("model-use.json", {
        "schemaVersion": "hephaera-performance-model-use/v1", "task": task, "asset": asset,
        "purpose": purpose, "model": source_ref, "allowed": True, "evidence": ref(host / "inputs/rights.txt"),
    })
    accepted = put("source-acceptance.json", acceptance(source_ref))
    relation = {"model": source_ref, "source": source_ref, "rig": rig, "bodyClip": "ForgeIdle"}
    relation_bytes = json.dumps(relation, sort_keys=True, separators=(",", ":")).encode()
    relation_review = acceptance(source_ref)["modelReview"]
    relation_review["subject"] = "authoring-source/" + hashlib.sha256(relation_bytes).hexdigest()
    correspondence = put("editable-correspondence.json", {
        "schemaVersion": "hephaera-performance-authoring-correspondence/v1", **relation,
        "reviewer": relation_review["reviewer"]["id"], "modelReview": relation_review,
    })
    brief = put("brief.json", {
        "schemaVersion": "hephaera-performance-brief/v1", "mode": "directed", "model": source_ref,
        "recipe": recipe, "rights": rights, "purpose": purpose, "acceptance": {"model": accepted},
        "budgets": {"timeoutSeconds": 120, "maxLogBytes": 65536},
        "authoring": {"source": source_ref, "blender": {"path": str(blender), "sha256": digest(blender)},
                      "authorization": grant, **({} if contact else {"bodyClip": "ForgeIdle", "correspondence": correspondence})},
    })
    initialized = cli("init", "--task", task, "--asset", asset, "--version", "v1",
                      "--actor", "smith", "--brief", brief["path"])
    manifest = initialized["manifest"]["path"]
    prepared = cli("prepare-rig", "--manifest", manifest)
    subject = prepared["review"]["subject"]
    calibrated = None
    if calibration:
        calibrated = calibration_checks(host, cli, initialized["manifest"], prepared, ref, task)
    assert cli("validate", "--manifest", manifest)["valid"] is True
    assert cli("review", "--manifest", manifest)["subject"] == subject
    # Test the review envelope only. The synthetic receipt is never production approval.
    rig_review = host / f".hephaera/.cache/tasks/{task}/{asset}-review.json"
    save(rig_review, {
        "kind": "rig", "human": False, "decision": "approved", "reviewer": "fixture-independent",
        "fingerprint": prepared["inspection"]["sha256"], "reason": "Synthetic review protocol fixture.",
        "modelReview": {"schemaVersion": "hephaera-model-review/v1", "subject": subject,
                        "summary": "Synthetic review protocol fixture.", "verdict": "pass", "findings": [],
                        "reviewer": {"id": "fixture-independent", "mode": "higher-effort", "model": "fixture", "effort": "high"},
                        "workers": [{"id": "fixture-author", "model": "fixture", "effort": "medium"}]},
    })
    evidence = ref(rig_review)
    assert cli("record", "--manifest", manifest, "--kind", "rig", "--reviewer", "fixture-independent",
               "--evidence", evidence["path"])["verdict"] == "pass"

    def candidate_review(kind):
        current = cli("review", "--manifest", manifest, "--kind", kind)
        packet = host / current["reviewedCandidatePath"]
        assert current["kind"] == kind and current["fingerprint"] == digest(packet)
        assert current["candidate"] == json.loads(packet.read_bytes())
        assert current["candidate"]["manifest"] == initialized["manifest"]
        receipt = acceptance(source_ref)["modelReview"]
        reviewer = "fixture-independent-" + kind
        receipt.update(subject=current["subject"], reviewer={**receipt["reviewer"], "id": reviewer})
        fixture_decision = host / f".hephaera/.cache/tasks/{task}/{asset}-{kind}-review.json"
        save(fixture_decision, {"kind": kind, "human": False, "decision": "approved", "reviewer": reviewer,
             "fingerprint": current["fingerprint"], "reason": "Synthetic review protocol fixture.", "modelReview": receipt})
        approved = cli("record", "--manifest", manifest, "--kind", kind, "--reviewer", reviewer,
                       "--evidence", ref(fixture_decision)["path"])
        assert approved["verdict"] == "pass" and approved["subject"] == current["subject"]
        return {"packet": ref(packet), "decision": approved["decision"], "candidate": current["candidate"]}

    inputs_review = candidate_review("inputs")
    assert cli("compose", "--manifest", manifest)["stage"] == "composed"
    baked = cli("bake", "--manifest", manifest)
    assert baked["stage"] == "baked" and baked["valid"] and ref(source) == source_ref
    exported = cli("export", "--manifest", manifest)
    validation = cli("verify-package", "--manifest", manifest)
    assert exported["package"] == baked["package"] == validation["package"]
    assert cli("validate", "--manifest", manifest)["bakeReceipt"] == baked["bakeReceipt"]
    assert cli("status", "--manifest", manifest)["stage"] == "baked"
    performance_review = candidate_review("performance")
    assert performance_review["candidate"]["inputsDecision"] == inputs_review["decision"]
    assert performance_review["candidate"]["package"] == baked["package"]
    result = {entry: baked[entry] for entry in ("blend", "package", "verification")}
    result["candidateReviews"] = {kind: {"packet": review["packet"], "decision": review["decision"]}
                                  for kind, review in (("inputs", inputs_review), ("performance", performance_review))}
    if calibrated is not None:
        result["calibration"] = calibrated
    if contact:
        result["measurements"] = contact_measurements(host, cli, baked, initialized["manifest"], prepared, evidence, ref, task,
                                                      timing=timing, lip_tooth=lip_tooth)
        assert ref(source) == source_ref
    return result


def calibration_checks(host, cli, manifest, prepared, ref, task):
    plan = {"schemaVersion": "bubo-performance-calibration-plan/v1", "rigReceipt": prepared["rigReceipt"],
            "inspection": prepared["inspection"], "peaks": [{"channel": "blink.left", "value": .65},
            {"channel": "jaw.open", "value": .35}], "pairs": [{"id": "blink-and-jaw", "channels": ["blink.left", "jaw.open"]}]}
    directory = host / f".hephaera/.cache/tasks/{task}/calibration-plans"
    selected = directory / "rig.json"
    stale = directory / "stale-rig.json"
    save(selected, plan)
    save(stale, {**plan, "inspection": manifest})
    cli("calibrate", "--manifest", manifest["path"], "--calibration", ref(stale)["path"], error="exact retained rig and inspection")
    result = cli("calibrate", "--manifest", manifest["path"], "--calibration", ref(selected)["path"])
    assert result["stage"] == "rig-calibration-verified" and result["manifest"] == manifest
    assert result["calibration"] == ref(selected) and result["rigReceipt"] == prepared["rigReceipt"]
    assert {row["id"]: row["status"] for row in result["controlCoverage"]} == {
        "blink.left": "neutral-and-peak-verified", "blink.right": "inspection-only", "jaw.open": "neutral-and-peak-verified"}
    assert result["poses"][-1]["kind"] == "pair" and result["poses"][-1]["endTick"] == result["clock"]["length"]
    for key in ("blend", "diagnosticGlb", "bindings", "verification", "curves", "evidence", "receipt"):
        assert ref(host / result[key]["path"]) == result[key]
    report = json.loads((host / result["verification"]["path"]).read_bytes())
    assert report["freshImport"] and report["glb"] == result["diagnosticGlb"]
    reimport = report["metrics"]["reimport"]
    assert reimport["maxWeightError"] <= .001 and reimport["maxRotationTravelErrorDegrees"] <= .25 and reimport["sampledTargets"] == 2
    receipt = json.loads((host / result["receipt"]["path"]).read_bytes())
    assert receipt["schemaVersion"] == "hephaera-performance-rig-calibration/v1"
    assert receipt["evidence"] == result["evidence"]
    status = cli("status", "--manifest", manifest["path"])
    assert status["stage"] == "initialized" and "reviews" not in status and "package" not in status
    return result


def contact_measurements(host, cli, bake, manifest, prepared, review, ref, task, *, timing=False, lip_tooth=False):
    package_path = host / bake["package"]["path"]
    package = json.loads(package_path.read_bytes())
    candidate = package_path.with_name(package["glb"]["path"])
    candidate_ref = ref(candidate)
    data = candidate.read_bytes()
    magic, version, size, json_bytes, chunk = struct.unpack_from("<4sIII4s", data)
    assert (magic, version, size, chunk) == (b"glTF", 2, len(data), b"JSON")
    document = json.loads(data[20:20 + json_bytes])
    nodes = {node["name"]: index for index, node in enumerate(document["nodes"])}

    def mesh(name):
        return {"name": name, "node": nodes[name]}

    def point(name):
        return {"mesh": mesh(name), "triangle": 0, "vertices": [0, 1, 2], "weights": [1 / 3] * 3}

    def window(name, start, end, probes):
        return {"id": name, "startTick": str(start), "endTick": str(end), "stepTicks": "150", "probes": probes}

    upper, lower = point("UpperLip"), point("LowerLip")
    plan = {"schemaVersion": "bubo-performance-contact-probes/v1", "glb": candidate_ref,
            "clock": package["clock"], "clip": package["clip"], "units": "meters",
            "probes": [{"id": "seal", "kind": "lip-contact", "first": upper, "second": lower, "maximumGap": .001},
                       {"id": "teeth", "kind": "tooth-clearance", "first": lower, "teeth": mesh("UpperTooth"), "minimumClearance": -.0001},
                       {"id": "rest", "kind": "deformation", "first": upper, "second": lower, "minimumDistance": .024, "maximumDistance": .026}],
            "windows": [window("rest", 0, 0, ["rest"]), window("closure", 23800, 24200, ["seal", "teeth"])]}
    directory = host / f".hephaera/.cache/tasks/{task}/contact-probes"

    def measure(name, probes, error=None):
        path = directory / (name + ".json")
        save(path, probes)
        return cli("contact-qa", "--manifest", manifest["path"], "--probes", ref(path)["path"], error=error)

    good = measure("closed", plan)
    bad = measure("extra-windows", {**plan, "windows": [*plan["windows"],
                  window("lost-contact", 8000, 8000, ["seal"]), window("penetration", 30500, 30500, ["teeth"])]})
    measure("stale", {**plan, "glb": {**candidate_ref, "sha256": "f" * 64}}, error="exact portable GLB")
    assert good["passed"] is True and good["failureCount"] == 0 and good["passCount"] == 9
    assert bad["passed"] is False and bad["failureCount"] == 2 and bad["passCount"] == 9
    for result in (good, bad):
        evidence = host / result["evidence"]["path"]
        receipt = host / result["receipt"]["path"]
        assert ref(evidence) == result["evidence"] and ref(receipt) == result["receipt"]
        retained = json.loads(receipt.read_bytes())
        assert retained["manifest"] == manifest and retained["bakeReceipt"] == bake["bakeReceipt"]
        assert retained["glb"] == candidate_ref and retained["evidence"] == result["evidence"]
        assert retained["calibration"] == {"rigReceipt": prepared["rigReceipt"], "inspection": prepared["inspection"], "review": review}
    report = json.loads((host / bad["evidence"]["path"]).read_bytes())
    failed = {row["window"]: row["value"] for row in report["metrics"]["observations"] if not row["passed"]}
    assert set(failed) == {"lost-contact", "penetration"} and failed["lost-contact"] > .015 and failed["penetration"] < -.005
    assert ref(candidate) == candidate_ref and ref(package_path) == bake["package"]
    results = {"passed": good, "thresholdFailures": bad, "failedDistancesMeters": failed}
    if lip_tooth:
        probe = {"id": "lip-tooth", "kind": "lip-tooth-contact", "first": lower, "teeth": mesh("UpperTooth"),
                 "minimumClearance": -.0001, "maximumGap": .001}
        results["lipTooth"] = labiodental_measurements(host, cli, bake, manifest, package, ref, directory,
                                                       {**plan, "probes": [probe]}, measure, timing)
    if not timing:
        return results

    search = {**plan, "probes": [plan["probes"][0]], "windows": [
        {**window("speech-closure", 23500, 24000, ["seal"]), "stepTicks": "100"},
    ]}
    search_path = directory / "timing-search.json"
    save(search_path, search)
    measurement = cli("contact-qa", "--manifest", manifest["path"], "--probes", ref(search_path)["path"])
    assert measurement["passed"] is False and measurement["failureCount"] > 0
    annotations = directory / "visual-timing.json"
    save(annotations, {"schemaVersion": "bubo-performance-contact-timing-annotations/v1",
                       "package": bake["package"], "probes": ref(search_path), "clip": package["clip"], "clock": package["clock"],
                       "events": [{"id": "visual-onset", "window": "speech-closure", "probe": "seal", "transition": "close",
                                   "earliestTick": "23700", "latestTick": "23900"}]})
    scored = cli("contact-timing", "--manifest", manifest["path"], "--measurement", measurement["receipt"]["path"],
                 "--annotations", ref(annotations)["path"])
    assert scored["matchedEvents"] == 1 and scored["missedEvents"] == 0 and scored["passed"] is False
    report_path, receipt_path = (host / scored[key]["path"] for key in ("evidence", "receipt"))
    assert ref(report_path) == scored["evidence"] and ref(receipt_path) == scored["receipt"]
    timing_report, timing_receipt = (json.loads(file.read_bytes()) for file in (report_path, receipt_path))
    event = timing_report["metrics"]["events"][0]
    assert event["outcome"] == "within" and event["bracket"] == {"beforeTick": "23700", "afterTick": "23800"}
    assert "p95AbsoluteError" not in timing_report["metrics"]
    assert timing_receipt["measurement"] == measurement["receipt"] and timing_receipt["contactReport"] == measurement["evidence"]
    assert ref(host / measurement["evidence"]["path"]) == measurement["evidence"]
    return {**results, "timing": scored, "measuredTimingBracket": event["bracket"]}


def labiodental_measurements(host, cli, bake, manifest, package, ref, directory, plan, measure, timing):
    def window(identifier, start, end):
        return {"id": identifier, "startTick": str(start), "endTick": str(end), "stepTicks": "100", "probes": ["lip-tooth"]}

    def observations(result):
        evidence = host / result["evidence"]["path"]
        assert ref(evidence) == result["evidence"]
        return json.loads(evidence.read_bytes())["metrics"]["observations"]

    band = measure("tooth-band", {**plan, "windows": [window("contact", 16000, 16300), window("gap", 15500, 15500),
                                                       window("penetration", 40100, 40100)]})
    seen = observations(band)
    assert band["failureCount"] == 2 and all(row["kind"] == "lip-tooth-contact" for row in seen)
    assert all(abs(row["value"]) <= .0001 and row["passed"] for row in seen if row["window"] == "contact")
    failures = {row["window"]: row["value"] for row in seen if not row["passed"]}
    assert failures["gap"] > .02 and failures["penetration"] < -.001
    if not timing:
        return {"measurement": band, "failedDistancesMeters": failures}

    def score(name, search, events, error=None):
        measurement = measure(name, {**plan, "windows": search})
        probes = directory / (name + ".json")
        annotations = directory / (name + "-annotations.json")
        save(annotations, {"schemaVersion": "bubo-performance-contact-timing-annotations/v1", "package": bake["package"],
                           "probes": ref(probes), "clip": package["clip"], "clock": package["clock"], "events": events})
        return cli("contact-timing", "--manifest", manifest["path"], "--measurement", measurement["receipt"]["path"],
                   "--annotations", ref(annotations)["path"], error=error)

    def annotation(identifier, transition, before, after):
        return {"id": identifier, "window": identifier, "probe": "lip-tooth", "transition": transition,
                "earliestTick": str(before), "latestTick": str(after)}

    events = [annotation("labiodental-onset", "close", 15900, 16000), annotation("labiodental-release", "open", 16400, 16500)]
    scored = score("tooth-timing", [window("labiodental-onset", 15700, 16200), window("labiodental-release", 16300, 16700)], events)
    result = json.loads((host / scored["evidence"]["path"]).read_bytes())
    assert scored["matchedEvents"] == 2 and not scored["passed"] and "p95AbsoluteError" not in result["metrics"]
    brackets = [item["bracket"] for item in result["metrics"]["events"]]
    assert all(item["outcome"] == "within" for item in result["metrics"]["events"])
    assert brackets == [{"beforeTick": row["earliestTick"], "afterTick": row["latestTick"]} for row in events]
    score("tooth-intrusion-timing", [window("intrusion", 39700, 40200)],
          [annotation("intrusion", "close", 39900, 40000)], error="penetration")
    return {"measurement": band, "failedDistancesMeters": failures, "timing": scored, "brackets": brackets}


def contact_review_fixture(host, cli, bake, manifest, package, task, measurements):
    # Use real Blender receipts and synthetic playback checks to isolate contact's effect on eligibility.
    task_root = host / f".hephaera/.cache/tasks/{task}"
    state = task_root / "performance-host/contact-rig/v1/state.json"
    engine = json.loads(state.read_bytes())["policy"]["engine"]
    review_dir = task_root / "contact-review"

    def fixture_file(name):
        file = review_dir / (name + ".json")
        save(file, {"fixture": name, "runtimePlaybackRun": False, "syntheticPlaybackChecks": True})
        return {"path": file.relative_to(host).as_posix(), "sha256": digest(file)}

    signed = measurements.get("lipTooth")
    timing = signed["timing"] if signed else measurements["timing"]
    selection = {"measurement": measurements["passed"]["receipt"], "timing": timing["receipt"]}
    runtime = {"schemaVersion": "hephaera-performance-runtime/v1", "qualification": "fixture", "manifest": manifest,
                  "package": bake["package"], "clip": package["clip"], "clock": package["clock"],
                  "engine": {"id": engine["effectiveEngine"], **{name: engine[name] for name in
                            ("contractSha256", "definitionSha256", "registrySha256")}},
                  "build": fixture_file("build"), "device": "Synthetic playback check fixture",
                  "checks": dict.fromkeys(("actualEngine", "normalSpeed", "closeUp", "gameplayCamera", "bodyOwnership", "pause", "seek",
                                           "interrupt", "cleanup", "twoActors", "audioSync"), True),
                  "timing": {"maxDriftSamples": 0, "displayFramesPerSecond": 60, "observedFrames": 1},
                  "artifacts": {name: fixture_file(name) for name in ("closeUp", "gameplay", "playbackLog", "profile")}}
    geometry_report = review_dir / "geometry-only.json"
    save(geometry_report, {**runtime, "contact": {"measurement": selection["measurement"]}})
    geometry = cli("review", "--manifest", manifest["path"], "--runtime-evidence", geometry_report.relative_to(host).as_posix())
    assert geometry["qualification"] == "fixture" and geometry["observedChecksPassed"] is True
    report = review_dir / "runtime.json"
    save(report, {**runtime, "contact": selection})
    reviewed = cli("review", "--manifest", manifest["path"], "--runtime-evidence", report.relative_to(host).as_posix())
    packet = host / reviewed["reviewedRuntimePath"]
    assert reviewed["subject"] == "final-model/" + digest(packet)
    retained = json.loads(packet.read_bytes())
    contact = retained["contact"]
    assert reviewed["contact"] == contact
    assert contact["measurement"] == selection["measurement"] and contact["measurementPassed"] is True
    assert contact["measurementReport"] == measurements["passed"]["evidence"] and "lip-contact" in contact["measurementKinds"]
    assert contact["timing"] == selection["timing"] and contact["timingReport"] == timing["evidence"]
    assert contact["timingPassed"] is False and contact["matchedEvents"] == (2 if signed else 1)
    assert retained["observedChecksPassed"] is False
    assert digest(host / bake["package"]["path"]) == bake["package"]["sha256"]
    return {"subject": reviewed["subject"], "reviewedRuntimePath": reviewed["reviewedRuntimePath"], "contact": contact,
            "geometryOnlySubject": geometry["subject"], "syntheticPlaybackChecks": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--prepare-only", action="store_true", help="Leave both disposable installs with fresh directed inputs for the quickstart")
    parser.add_argument("--blender", type=Path, help="Exact Blender 4.5 LTS executable for the optional native fixture")
    parser.add_argument("--contact-qa", action="store_true", help="Also measure the synthetic contact actor in fresh Blender")
    parser.add_argument("--contact-timing", action="store_true", help="Score independent visual markers on the retained synthetic contact measurements")
    parser.add_argument("--release-contact", action="store_true", help="Bind the actual retained contact measurements to the private runtime review packet")
    parser.add_argument("--calibrate", action="store_true", help="Also verify the private rig calibration diagnostic")
    parser.add_argument("--capture-ffmpeg", type=Path, help="Exact existing FFmpeg executable for the native synthetic capture fixture")
    options = parser.parse_args()
    if options.prepare_only and (options.blender or options.contact_qa or options.calibrate or options.capture_ffmpeg):
        parser.error("--prepare-only cannot be combined with native verification options.")
    if options.contact_qa and options.blender is None:
        parser.error("--contact-qa requires an explicit --blender executable.")
    if options.contact_timing and not options.contact_qa:
        parser.error("--contact-timing requires --contact-qa.")
    if options.release_contact and not options.contact_timing:
        parser.error("--release-contact requires --contact-timing.")
    if options.calibrate and options.blender is None:
        parser.error("--calibrate requires an explicit --blender executable.")
    blender = options.blender.resolve() if options.blender else None
    if blender is not None and not blender.is_file():
        parser.error("--blender must name an existing executable file.")
    ffmpeg = options.capture_ffmpeg.resolve() if options.capture_ffmpeg else None
    if ffmpeg is not None and not ffmpeg.is_file():
        parser.error("--capture-ffmpeg must name an existing executable file.")
    decoder_sha256 = digest(ffmpeg) if ffmpeg else None
    evidence = options.evidence.resolve()
    if evidence.exists() or not evidence.is_relative_to(BASE / ".local"):
        parser.error("Choose a new evidence directory under .local.")
    evidence.mkdir(parents=True)
    pin = json.loads(PIN.read_bytes())
    config = evidence / "gitconfig"
    config.write_text("[core]\n autocrlf = false\n longpaths = true\n"
                      "[user]\n name = Performance fixture\n email = fixture@example.invalid\n", encoding="utf-8")
    env = {key: value for key, value in os.environ.items()
           if key not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "HEPHAERA_PROJECT_ROOT")}
    env.update(GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=str(config))

    def run(cwd, *values, error=None, extra_env=None):
        result = subprocess.run([str(value) for value in values], cwd=cwd, env={**env, **(extra_env or {})}, capture_output=True,
                                text=True, encoding="utf-8", timeout=120)
        output = result.stdout + result.stderr
        if error:
            assert result.returncode and error.lower() in output.lower(), output
        else:
            assert result.returncode == 0, output
        return result.stdout

    head = run(BASE, "git", "rev-parse", "HEAD").strip()
    assert run(BASE, "git", "ls-tree", "HEAD", "commands/model-to-performance.sh").startswith("100755 ")
    run(BASE, "node", BASE / "commands/lib/bubo-runtime.cjs", "verify")
    bash = "bash"
    if os.name == "nt":
        git_exec = Path(run(BASE, "git", "--exec-path").strip())
        bash = str(git_exec.parents[2] / "bin/bash.exe")
    project_parent = Path(tempfile.mkdtemp(prefix="run-", dir=evidence))
    results = {}
    for form in ("clone", "submodule"):
        host = project_parent / form[0]
        host.mkdir()
        base = host / ".hephaera"
        dependency = base / "runtime/bubo"
        run(host, "git", "init", "-q")
        if form == "clone":
            run(host, "git", "clone", "-q", "--no-hardlinks", BASE, base)
        else:
            run(host, "git", "submodule", "add", "-q", BASE, ".hephaera")
        run(base, "git", "checkout", "-q", "--detach", head)
        run(base, "git", "config", "submodule.runtime/bubo.url", DEPENDENCY)
        run(base, "git", "submodule", "update", "--init", "--checkout", "runtime/bubo")
        assert run(dependency, "git", "rev-parse", "HEAD").strip() == pin["revision"]
        shutil.copytree(DEPENDENCY / "artifacts/bubo", dependency / "artifacts/bubo")
        run(host, "node", base / "commands/lib/bubo-runtime.cjs", "verify")
        run(host, bash, base / "commands/create-host-ai-scaffold.sh")
        run(host, bash, base / "commands/generate-engine.sh", "THREEJS")
        run(host, bash, base / "commands/generate-style.sh", "CEL_SHADED_COMIC")
        task = fixture(host)
        if options.prepare_only:
            results[form] = {"head": head, "runtime": pin["revision"], "project": host.relative_to(evidence).as_posix(),
                             "task": task, "brief": "inputs/brief.json"}
            print(f"Prepared {form} quickstart project: {host}", flush=True)
            continue
        launcher = base / "commands/model-to-performance.sh"

        def cli(operation, *args, error=None, extra_env=None):
            output = run(host, bash, launcher, operation, "--root", host, *args, error=error, extra_env=extra_env)
            return json.loads(output) if error is None else None

        assert "model-to-performance" in run(host, bash, launcher, "--help")
        doctor = cli("doctor", "--brief", "inputs/brief.json")
        assert doctor["capability"] and doctor["blocker"] is None and doctor["gpuProbed"] is False
        if options.contact_qa:
            assert "contact-qa" in doctor["capability"]["operations"], "The verified Bubo pin must advertise contact-qa."
        if options.contact_timing:
            assert "contact-timing" in doctor["capability"]["operations"], "The verified Bubo pin must advertise contact-timing."
        if options.calibrate:
            assert "calibrate" in doctor["capability"]["operations"], "The verified Bubo pin must advertise calibrate."
        assert cli("setup", "--brief", "inputs/brief.json")["installation"] is False
        initialized = cli("init", "--task", task, "--asset", "smith", "--version", "v1",
                          "--actor", "smith", "--brief", "inputs/brief.json")
        manifest = initialized["manifest"]["path"]
        assert cli("inspect", "--manifest", manifest)["clock"]["length"] == "24000"
        composed = cli("compose", "--manifest", manifest)
        assert composed["stage"] == "composed"
        curves_file = host / composed["curves"]["path"]
        assert digest(curves_file) == composed["curves"]["sha256"]
        curves = json.loads(curves_file.read_bytes())
        peak = next(key for key in curves["channels"][0]["keys"] if key["tick"] == "12000")
        assert abs(peak["value"] - 0.8) < 1e-9
        assert cli("validate", "--manifest", manifest)["valid"] is True
        assert cli("status", "--manifest", manifest)["stage"] == "composed"
        (host / "inputs/directed.json").write_bytes(b"{}")
        assert cli("status", "--manifest", manifest)["stage"] == "stale"
        run(host, bash, launcher, "compose", "--root", host, "--manifest", manifest, error="input changed")
        results[form] = {"head": head, "runtime": pin["revision"], "manifest": manifest,
                         "curveSha256": composed["curves"]["sha256"], "peak": peak}
        print(f"PASS: {form}, native directed composition and stale-source rejection", flush=True)
        schemas = doctor["capability"]["schemaVersions"]
        residual_available = (schemas.get("recipeExpressionResidual") == "bubo-performance-recipe/v2"
                              and schemas.get("expressionResidual") == "bubo-performance-expression-residual/v1")
        results[form]["importedModes"] = imported_mode_fixtures(host, base, cli, run, task, residual_available=residual_available)
        print(f"PASS: {form}, real CLI generated, captured, hybrid and smile revision from synthetic imported tracks", flush=True)
        if not blender:
            results[form]["preparedStream"] = prepared_stream_fixture(host, base, cli, task)
            print(f"PASS: {form}, installed prepared PCM stream drained and canceled with private closure", flush=True)
            bundle = provider_bundle_fixture(host, base, cli, run, bash, task, doctor, pin)
            results[form]["providerBundle"] = bundle
            if "skipped" in bundle:
                print(f"SKIP: {form}, {bundle['skipped']}", flush=True)
            else:
                print(f"PASS: {form}, installed offline bundle plan, authority refusal, exact copy and collision rejection", flush=True)
        if ffmpeg:
            assert "prepare-capture" in doctor["capability"]["operations"], "The verified Bubo pin must advertise prepare-capture."
            results[form]["preparedCapture"] = prepared_capture_fixture(host, ffmpeg, decoder_sha256, cli, pin)
            print(f"PASS: {form}, prepared real synthetic VFR capture using FFmpeg SHA-256 {decoder_sha256}", flush=True)
        if blender:
            results[form]["blender"] = native_fixture(host, base, blender, cli, task, calibration=options.calibrate)
            print(f"PASS: {form}, protected Blender bake, export and independent re-import", flush=True)
        if options.calibrate:
            print(f"PASS: {form}, private inspected-rig calibration before independent review", flush=True)
        if options.contact_qa:
            lip_tooth = "lip-tooth-contact" in doctor["capability"].get("contactProbeKinds", [])
            results[form]["contact"] = native_fixture(host, base, blender, cli, task, contact=True,
                                                       timing=options.contact_timing, lip_tooth=lip_tooth)
            print(f"PASS: {form}, installed contact measurement, detected threshold failures and stale probe rejection", flush=True)
            if options.contact_timing:
                print(f"PASS: {form}, exact retained contact samples score the independently marked visual transition", flush=True)
            if options.release_contact:
                contact = results[form]["contact"]
                measurements = contact["measurements"]
                manifest = measurements["passed"]["manifest"]
                package = json.loads((host / contact["package"]["path"]).read_bytes())
                contact["review"] = contact_review_fixture(host, cli, contact, manifest, package, task, measurements)
                print(f"PASS: {form}, retained Blender contact and timing bound to the runtime review packet", flush=True)
    scope = "Prepared synthetic quickstart projects" if options.prepare_only else "Pinned CLI and synthetic fixtures"
    save(evidence / "summary.json", {"scope": scope, "blenderExecutableSha256": digest(blender) if blender else None,
                                      "contactQaRequested": options.contact_qa, "contactTimingRequested": options.contact_timing,
                                      "releaseContactRequested": options.release_contact,
                                      "calibrationRequested": options.calibrate, "results": results})


if __name__ == "__main__":
    main()
