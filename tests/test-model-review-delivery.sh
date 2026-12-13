#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd -P)"
mkdir -p "$repo/.hephaera/.cache"
project="$(mktemp -d "$repo/.hephaera/.cache/model-review-delivery.XXXXXX")"
trap 'rm -rf "$project"' EXIT
git -C "$project" init -q -b main
git -C "$project" config user.name Fixture
git -C "$project" config user.email fixture@example.invalid
git -C "$project" commit --allow-empty -qm Base
base="$(git -C "$project" rev-parse HEAD)"
git -C "$project" switch -qc stacked
git -C "$project" commit --allow-empty -qm Dependency
stacked="$(git -C "$project" rev-parse HEAD)"
git -C "$project" switch -qc worker
git -C "$project" remote add origin "$project"
printf 'Reviewed artifact.\n' >"$project/artifact.txt"
git -C "$project" add artifact.txt
git -C "$project" commit -qm 'Fixture candidate'
head="$(git -C "$project" rev-parse HEAD)"
export HEPHAERA_PROJECT_ROOT="$project"
receipt="$project/receipt.json"
criteria="$project/criteria.txt"
printf 'Review the fixture.' >"$criteria"
criteria_hash="$(sha256sum "$criteria" | cut -d ' ' -f1)"
readiness="$repo/commands/pr-readiness-check.sh"
round_review="$repo/commands/lib/gauntlet-model-review.cjs"
fail() { echo "$*" >&2; exit 1; }
reject() { if "$@" >/dev/null 2>&1; then fail "Unexpected pass: $*"; fi; }
receipt_for() {
  cat >"$receipt" <<EOF
{"schemaVersion":"hephaera-model-review/v1","subject":"$1","criteriaPath":"criteria.txt","criteriaSha256":"$criteria_hash","base":"${3:-$base}","workers":[{"id":"worker","model":"fixture","effort":"medium"}],"reviewer":{"id":"critic","model":"fixture","effort":"${2:-high}","mode":"higher-effort"},"verdict":"pass","findings":[],"summary":"Verified the fixture candidate."}
EOF
}

reject bash "$readiness" task
receipt_for "$head" medium
reject bash "$readiness" task --target main --review-receipt "$receipt" --criteria "$criteria"
receipt_for "$head"
for mode in task goal; do
  flags=(--target main)
  if [[ "$mode" == goal ]]; then flags+=(--goal); fi
  result="$(bash "$readiness" "${flags[@]}" --review-receipt "$receipt" --criteria "$criteria" task)"
  grep -Fxq "REVIEWED_BASE_SHA=$base" <<<"$result"
  grep -Fxq "REVIEWED_SHA=$head" <<<"$result"
  grep -Fxq 'USER_CONFIRMATION_REQUIRED=NO' <<<"$result"
done
printf 'Expand the fixture acceptance scope.' >"$criteria"
reject bash "$readiness" task --target main --review-receipt "$receipt" --criteria "$criteria"
printf 'Review the fixture.' >"$criteria"
cp "$criteria" "$project/old-criteria.txt"
reject bash "$readiness" task --target main --review-receipt "$receipt" --criteria "$project/old-criteria.txt"
reject bash "$readiness" task --review-receipt "$receipt" --criteria "$criteria"
reject bash "$readiness" task --target stacked --review-receipt "$receipt" --criteria "$criteria"
receipt_for "$head" high "$stacked"
reject bash "$readiness" task --target main --review-receipt "$receipt" --criteria "$criteria"
bash "$readiness" task --target stacked --review-receipt "$receipt" --criteria "$criteria" >/dev/null
git -C "$project" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm 'Revised candidate'
reject bash "$readiness" task --target stacked --review-receipt "$receipt" --criteria "$criteria"

cd "$repo"
source "$repo/commands/lib/gauntlet-common.sh"
report="$project/critic.md"
round="$project/round.md"
subject="$(gauntlet_round_review_subject example unit "$head" bar manifest contract)"
for verdict in pass fail; do
  cat >"$report" <<EOF
## Artifact Inspected
- Artifact: artifact.txt
- Head SHA: $head

## Bar Comparison
The fixture preserves all required fields.

## Guardrail Results
The reviewer verified project confinement.

## Verdict
- Verdict: $verdict

## Largest Remaining Gap
The escaped-path regression requires coverage.

## Next Strategy
Add and execute the escaped-path regression.
EOF
  report_hash="$(gauntlet_hash_file "$report")"
  receipt_for "$subject"
  node -e '
    const fs = require("node:fs");
    const [file, report, verdict] = process.argv.slice(1);
    const receipt = JSON.parse(fs.readFileSync(file));
    receipt.summary = fs.readFileSync(report, "utf8").trim();
    if (verdict === "fail") {
      receipt.verdict = "revise";
      receipt.findings = ["Exercise the escaped-path case."];
    }
    fs.writeFileSync(file, JSON.stringify(receipt));
  ' "$receipt" "$report" "$verdict"
  : >"$round"
  node "$round_review" append "$round" "$subject" worker critic "$verdict" "$report" "$report_hash" "$receipt"
  gauntlet_validate_critic_report "$round" "$verdict" "$head"
  node "$round_review" verify "$round" "$subject" worker critic "$verdict"
  reject node "$round_review" verify "$round" other-unit worker critic "$verdict"
  reject node "$round_review" verify "$round" "$subject" other-worker critic "$verdict"
  if [[ "$verdict" == fail ]]; then
    grep -Fq 'Exercise the escaped-path case.' "$round"
    reject node "$round_review" verify "$round" "$subject" worker critic pass
  fi
  printf 'altered report' >>"$round"
  reject node "$round_review" verify "$round" "$subject" worker critic "$verdict"
done

# The first worker listed in metadata is only one contributor to the round.
history="$project/example"
mkdir -p "$history/rounds/unit"
printf '## Round Metadata\n- Builder ID: worker\n- Critic ID: critic\n- Verdict: fail\n' >"$history/rounds/unit/round-001.md"
node -e 'const fs=require("fs");const p=process.argv[1];const r=JSON.parse(fs.readFileSync(p));r.workers.push({...r.workers[0], id:"co-worker"});fs.writeFileSync(p,JSON.stringify(r))' "$receipt"
node "$round_review" append "$history/rounds/unit/round-001.md" "$subject" worker critic fail "$report" "$report_hash" "$receipt"
printf '## Round Metadata\n- Builder ID: second-worker\n- Critic ID: CO-WORKER\n- Verdict: blocked\n' >"$project/staged-round.md"
reject node "$round_review" verify-roles "$history" "$project/staged-round.md"
cp "$project/staged-round.md" "$history/rounds/unit/round-002.md"
reject node "$round_review" verify-roles "$history"
sed -i 's/CO-WORKER/fresh-critic/' "$history/rounds/unit/round-002.md"
node "$round_review" verify-roles "$history"

mkdir -p "$history/plan-reviews"
plan_subject="gauntlet/example/plan/execution/terms/manifest"
plan_receipt="$history/plan-reviews/$(gauntlet_hash_text "$plan_subject").json"
receipt_for "$plan_subject"
sed -e 's/"id":"worker"/"id":"second-worker"/' -e 's/"id":"critic"/"id":"plan-critic"/' "$receipt" >"$plan_receipt"
node "$round_review" verify-roles "$history"
node "$round_review" verify-plan "$plan_receipt" "$plan_subject" plan-critic
# Use an intermediate name so the spelling changes on case-insensitive filesystems.
mv "$plan_receipt" "$plan_receipt.tmp"
mv "$plan_receipt.tmp" "${plan_receipt%.json}.JSON"
reject node "$round_review" verify-plan "$plan_receipt" "$plan_subject" plan-critic
reject node "$round_review" verify-plan "${plan_receipt%.json}.JSON" "$plan_subject" plan-critic
reject node "$round_review" verify-roles "$history"
mv "${plan_receipt%.json}.JSON" "$plan_receipt.tmp"
mv "$plan_receipt.tmp" "$plan_receipt"
sed -i 's/"id":"second-worker"/"id":"fresh-critic"/' "$plan_receipt"
reject node "$round_review" verify-roles "$history"

gauntlet_file="$project/Gauntlet.md"
printf '## Delivery\n- Promotion PR readiness confirmation: independent model review\n' >"$gauntlet_file"
gauntlet_valid_merge_actor "$gauntlet_file" Bot true
reject gauntlet_valid_merge_actor "$gauntlet_file" User true
reject gauntlet_valid_merge_actor "$gauntlet_file" Mannequin false
printf '## Delivery\n- Promotion PR readiness confirmation: human required\n' >"$gauntlet_file"
gauntlet_valid_merge_actor "$gauntlet_file" User false
reject gauntlet_valid_merge_actor "$gauntlet_file" Bot true
gauntlet_dir="$project/.hephaera/.cache/gauntlets/example"
mkdir -p "$gauntlet_dir"
gauntlet_file="$gauntlet_dir/GAUNTLET.md"
cat >"$gauntlet_file" <<'EOF'
## Objective
Test review subject stability.
## Approved Quality Bar
- Approval: pending
- Approved by:
- Approved at:
- Frozen: no
- Benchmark: The fixture executes.
### Criteria
- Review the candidate commit.
## Work Units
- [ ] unit | status: pending | title: Verify the fixture | scope: Inspect the changed fixture file
### Unit History
- No unit changes recorded.
## Delivery
- Promotion PR readiness confirmation: independent model review
EOF
plan_before="$(bash "$repo/commands/validate-gauntlet.sh" example --review-subject)"
sed -e 's/^- Approved by:$/- Approved by: critic/' -e 's/^- Approval: pending$/- Approval: approved/' \
  -e 's/^- Approved at:$/- Approved at: 2026-01-01T00:00:00Z/' -e 's/^- Frozen: no$/- Frozen: yes/' \
  "$gauntlet_file" >"$project/approved.md"
cp "$project/approved.md" "$gauntlet_file"
[[ "$plan_before" == "$(bash "$repo/commands/validate-gauntlet.sh" example --review-subject)" ]] || fail 'The act of recording approval changed the candidate.'
round_subject="$(bash "$repo/commands/validate-gauntlet.sh" example --round-subject unit "$head")"
[[ "$round_subject" == REVIEW_SUBJECT=gauntlet/example/round/unit/"$head"/* ]] || fail 'Missing dispatchable round subject.'
sed 's/Review the candidate commit/Review additional evidence/' "$project/approved.md" >"$gauntlet_file"
[[ "$plan_before" != "$(bash "$repo/commands/validate-gauntlet.sh" example --review-subject)" ]] || fail 'Criteria revision reused the plan.'
bar_marker=$'- Quality bar revision:\tquality-v2 | approved by: quality-critic | approved at: 2026-01-02T00:00:00Z'
manifest_marker=$'- Unit manifest revision:\tunits-v2 | approved by: manifest-critic | approved at: 2026-01-02T00:00:00Z'
for last in bar manifest; do
  awk -v bar="$bar_marker" -v manifest="$manifest_marker" -v last="$last" '
    /- No unit changes recorded/ {
      if (last == "bar") { print manifest; print bar } else { print bar; print manifest }
      next
    }
    { print }
  ' "$project/approved.md" >"$gauntlet_file"
  issued="$(bash "$repo/commands/validate-gauntlet.sh" example --review-subject | sed -n '1p')"
  [[ "$(gauntlet_latest_quality_revision_id "$gauntlet_file")" == quality-v2 ]]
  [[ "$(gauntlet_quality_revision_trigger_line "$gauntlet_file" quality-revision:quality-v2)" == "$bar_marker" ]]
  if [[ "$last" == bar ]]; then
    [[ "$issued" == */revision/bar/quality-v2 ]] || fail 'Bar revision identity was lost'
  else
    [[ "$issued" == */revision/manifest/units-v2 ]] || fail 'Manifest revision identity was lost'
  fi
done
awk '/- No unit changes recorded/ {
  print "- Quality bar revision: 1 | earlier"
  print "- Quality bar revision:\f01 | later"
  next
} {print}' "$project/approved.md" >"$gauntlet_file"
issued="$(bash "$repo/commands/validate-gauntlet.sh" example --review-subject | sed -n '1p')"
[[ "$issued" == */revision/bar/01 ]] || fail 'Form feed lost the quality revision ID'
[[ "$(gauntlet_quality_revision_trigger_line "$gauntlet_file" quality-revision:01)" == $'- Quality bar revision:\f01 | later' ]] || fail 'Numeric revision IDs were conflated'
[[ "$(gauntlet_quality_revision_trigger_line "$gauntlet_file" quality-revision:1)" == '- Quality bar revision: 1 | earlier' ]] || fail 'Trigger resolved the wrong revision'
echo 'PASS: model-reviewed delivery, frozen legacy actors, stale and mismatched evidence.'
