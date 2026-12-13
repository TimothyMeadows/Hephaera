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
git -C "$project" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm 'Fixture candidate'
head="$(git -C "$project" rev-parse HEAD)"
export HEPHAERA_PROJECT_ROOT="$project"
receipt="$project/receipt.json"
readiness="$repo/commands/pr-readiness-check.sh"
round_review="$repo/commands/lib/gauntlet-model-review.cjs"
fail() { echo "$*" >&2; exit 1; }
reject() { if "$@" >/dev/null 2>&1; then fail "Unexpected pass: $*"; fi; }
receipt_for() {
  cat >"$receipt" <<EOF
{"schemaVersion":"hephaera-model-review/v1","subject":"$1","base":"${3:-$base}","workers":[{"id":"worker","model":"fixture","effort":"medium"}],"reviewer":{"id":"critic","model":"fixture","effort":"${2:-high}","mode":"higher-effort"},"verdict":"pass","findings":[],"summary":"Verified the fixture candidate."}
EOF
}

reject bash "$readiness" task
receipt_for "$head" medium
reject bash "$readiness" task --target main --review-receipt "$receipt"
receipt_for "$head"
for mode in task goal; do
  flags=(--target main)
  if [[ "$mode" == goal ]]; then flags+=(--goal); fi
  result="$(bash "$readiness" "${flags[@]}" --review-receipt "$receipt" task)"
  grep -Fxq "REVIEWED_BASE_SHA=$base" <<<"$result"
  grep -Fxq "REVIEWED_SHA=$head" <<<"$result"
  grep -Fxq 'USER_CONFIRMATION_REQUIRED=NO' <<<"$result"
done
reject bash "$readiness" task --review-receipt "$receipt"
reject bash "$readiness" task --target stacked --review-receipt "$receipt"
receipt_for "$head" high "$stacked"
reject bash "$readiness" task --target main --review-receipt "$receipt"
bash "$readiness" task --target stacked --review-receipt "$receipt" >/dev/null
git -C "$project" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm 'Revised candidate'
reject bash "$readiness" task --target main --review-receipt "$receipt"

cd "$repo"
source "$repo/commands/lib/gauntlet-common.sh"
report="$project/critic.md"
round="$project/round.md"
printf 'Verified the fixture candidate.\r\n' >"$report"
report_hash="$(gauntlet_hash_file "$report")"
subject="$(gauntlet_round_review_subject example unit "$head" bar manifest contract)"
receipt_for "$subject"
node "$round_review" append "$round" "$subject" worker critic pass "$report" "$report_hash" "$receipt"
node "$round_review" verify "$round" "$subject" worker critic pass
reject node "$round_review" verify "$round" "other-unit" worker critic pass
reject node "$round_review" verify "$round" "$subject" other-worker critic pass
printf 'altered report' >>"$round"
reject node "$round_review" verify "$round" "$subject" worker critic pass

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
echo 'PASS: model-reviewed delivery, frozen legacy actors, stale and mismatched evidence.'
