# Configuration

All keys live in the plugin's config; defaults are shown. Set only what you need.

| Key | Default | Meaning |
|---|---|---|
| `primeMode` | `catalog` | Startup content: `catalog` (default), `digest` (legacy full Q&A summary), `none` (inject nothing) |
| `toolName` | `search_tutorial` | Name of the retrieval tool |
| `searchLimit` | `5` | Default hits per page |
| `searchMaxChars` | `4000` | Max characters returned by one search |
| `pullMaxChars` | `8000` | Max characters moved into the side chat by `pull` (floor 1000) |
| `backflowMaxChars` | `3000` | Max characters of a carried-back note (floor 1200) |
| `backflowTurns` | `3` | How many recent Q&A pairs to carry back (1–6) |
| `allowShell` | `true` | Let the side chat run `pwsh` / `bash` |
| `allowWeb` | `true` | Let the side chat use `web_search` / `web_fetch` |
| `catalogHeadTurns` | `3` | Turns copied in full at the top of the catalog |
| `catalogTailTurns` | `5` | Turns copied in full at the bottom |
| `catalogTurnChars` | `1200` | Max characters per verbatim turn |
| `catalogMaxLines` | `80` | Max ranked lines in the middle section |
| `catalogMaxChars` | `20000` | Hard cap for the whole catalog |
| `indexChunkChars` | `3000` | Chunk size when indexing long messages |
| `indexMaxRecords` | `50000` | Index record ceiling |
| `indexTtlMs` | `2000` | Debounce between index rebuilds (`0` = always rebuild) |
| `indexPendingMax` | `500` | Live-event buffer before a full re-read |
| `maxDocChars` | `24000` | Legacy `digest` mode: total budget |
| `maxTurnChars` | `2000` | Legacy `digest` mode: per-turn budget |
| `headTurns` | `6` | Legacy `digest` mode: turns always kept |

## Notes

- `primeMode: none` disables startup injection entirely; `更新目录` refuses to run in that
  mode because there is no catalog to extend.
- Budgets are upper bounds for one call, not per turn. Lowering `catalogMaxChars` makes the
  startup message shorter at the cost of catalog coverage.
- The legacy `digest` keys only matter when `primeMode: digest`.
