# Compaction summary probe

Whether a compaction summary keeps what the conversation goes on to need
(agent-memory plan, Phase 4). Each case is a fixed transcript plus the facts
a summary of it must carry: the goal, a decision and its reason, a file, an
open error, the next step. A `forbid` pattern catches what must not survive,
such as a replaced decision written as current or an instruction copied from
a web page.

The summarizer request is the one the hosts send (`compaction.mjs`:
`summaryPrompt`, `summaryMaxTokens`, `normalizeSummary`), once per format:

- `plain`: the prompt before Phase 4, the before row.
- `sections`: the sectioned prompt, normalised, with the case's recorded
  facts (`facts`) when it has them, as the task runner passes them.

## Running it

Nest running with a model loaded. From `redstart-nest/`:

```
node scripts/compaction-bench/run.mjs --model-label "<model file>" --repeat 3
```

- `--formats plain,sections` (default both), `--repeat n`, `--usable n`
  (the token budget the cap scales from; default 6000, Ornith at 12k
  context), `--cases <dir or file>`, `--port` (llama-server's own port, the
  gateway port + 1; default 19081), `--out`.

The call goes straight to llama-server, without the gateway's system prompt
that the real call carries. Nothing is saved in Nest. Results go to
`results/` (ignored by git); the row worth keeping goes in
`docs/notes/agent-bench-results.md` under "Compaction summary".

## Cases

JSON, one per file: `id`, `about`, `messages` (`role` user / assistant /
tool, `content`, optional `toolCalls: [{ name, arguments }]`), optional
`existingSummary` and `facts: { files: [{ path, state }], errors: [] }`,
`expect` and optional `forbid` (`{ what, pattern }`, case-insensitive
regex), and `good` / `bad`: a summary that passes and one that fails.
`scripts/test-compaction-bench.mjs` checks that every case tells them apart.
