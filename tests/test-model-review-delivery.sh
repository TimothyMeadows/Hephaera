#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd -P)"
project="$(mktemp -d)"
trap 'rm -rf "$project"' EXIT
git -C "$project" init -q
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
{"schemaVersion":"hephaera-model-review/v1","subject":"$1","workers":[{"id":"worker","model":"fixture","effort":"medium"}],"reviewer":{"id":"critic","model":"fixture","effort":"${2:-high}","mode":"higher-effort"},"verdict":"pass","findings":[],"summary":"Verified the fixture candidate."}
EOF
}

reject bash "$readiness" task
receipt_for "$head" medium
reject bash "$readiness" task --review-receipt "$receipt"
receipt_for "$head"
for mode in task goal; do
  flags=()
  if [[ "$mode" == goal ]]; then flags+=(--goal); fi
  result="$(bash "$readiness" "${flags[@]}" --review-receipt "$receipt" task)"
  grep -Fxq "REVIEWED_SHA=$head" <<<"$result"
  grep -Fxq 'USER_CONFIRMATION_REQUIRED=NO' <<<"$result"
done
git -C "$project" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm 'Revised candidate'
reject bash "$readiness" task --review-receipt "$receipt"

cd "$repo"
source "$repo/commands/lib/gauntlet-common.sh"
report="$project/critic.md"
round="$project/round.md"
printf 'Exact bytes of fixture review.\r\n' >"$report"
report_hash="$(gauntlet_hash_file "$report")"
receipt_for "gauntlet/example/unit/$head/$report_hash"
node "$round_review" append "$round" example unit "$head" worker critic "$report" "$report_hash" "$receipt"
node "$round_review" verify "$round" example unit "$head" worker critic
reject node "$round_review" verify "$round" example other-unit "$head" worker critic
reject node "$round_review" verify "$round" example unit "$head" other-worker critic
printf 'altered report' >>"$round"
reject node "$round_review" verify "$round" example unit "$head" worker critic

gauntlet_file="$project/Gauntlet.md"
printf '## Delivery\n- Promotion PR readiness confirmation: independent model review\n' >"$gauntlet_file"
gauntlet_valid_merge_actor "$gauntlet_file" Bot true
reject gauntlet_valid_merge_actor "$gauntlet_file" User true
reject gauntlet_valid_merge_actor "$gauntlet_file" Mannequin false
printf '## Delivery\n- Promotion PR readiness confirmation: human required\n' >"$gauntlet_file"
gauntlet_valid_merge_actor "$gauntlet_file" User false
reject gauntlet_valid_merge_actor "$gauntlet_file" Bot true
echo 'PASS: model-reviewed delivery, frozen legacy actors, stale and mismatched evidence.'
