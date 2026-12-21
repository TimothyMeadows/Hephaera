#!/usr/bin/env bash
set -euo pipefail
command_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
node_bin="$(command -v node 2>/dev/null || command -v node.exe 2>/dev/null || true)"
[[ -n "$node_bin" ]] || { echo 'Node.js is required for model-to-performance commands.' >&2; exit 1; }
node_script="$command_dir/lib/model-to-performance-command.cjs"
if [[ "$node_bin" == *.exe ]] && command -v wslpath >/dev/null 2>&1; then node_script="$(wslpath -w "$node_script")"; fi
has_root=false
is_help=false
[[ "${1:-}" != 'help' ]] || is_help=true
for argument in "$@"; do
  [[ "$argument" != '--root' ]] || has_root=true
  [[ "$argument" != '--help' && "$argument" != '-h' ]] || is_help=true
done
if [[ $# -eq 0 ]]; then set -- --help; is_help=true; fi
if [[ "$is_help" == false ]]; then
  source "$command_dir/lib/memory-common.sh"
  hephaera_resolve_paths
  if [[ "$has_root" == false ]]; then
    set -- "$@" --root "$HEPHAERA_PROJECT_ROOT_RESOLVED"
  fi
fi
exec "$node_bin" "$node_script" "$@"
