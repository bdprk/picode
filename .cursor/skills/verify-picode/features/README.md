# picode feature map

The maintained list of user-facing features and how to prove each one. Each
file names the exact drive command and the observable end state. Prove at
least one journey per change; cover the rest when the change touches them.

| Feature | Surface | Drive | Needs provider | Proof status |
|---|---|---|---|---|
| [Offline replay](offline-replay.md) | `picode "<task>" --replay <golden>` | `drive-golden.sh` (defaults) | no | proven |
| [Compaction and history](compaction.md) | small window, large reads, checkpoint sidecars | `drive-golden.sh docs/goldens/compacting.jsonl …`, `scripts/replay-compacting-complete.sh`, `scripts/replay-realrepo-debug.sh` | no (replay) | proven by replay: overflow refusal, complete journey with review, real-repo debug run with one swap |
| [Manual `/compact`](manual-compact.md) | `picode "/compact [focus]"` | `drive-manual-compact.sh` (fixture) or a live repo | only for live | proven offline through the binary; live drive still needs a provider |

Conventions: `$ROOT` is the checkout root; helpers create and delete their own
`mktemp` workspaces; evidence lands in `verification/evidence/<UTC>/`.