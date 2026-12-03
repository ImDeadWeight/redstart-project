# Recall bench

Whether the memory a message needs reaches the request that answers it
(agent-memory plan, Phase 0.1). The memory bench (`../memory-bench`) measures
the other half: what the reviewer proposes to save.

## Running it

The selection layer needs no model:

```
node scripts/recall-bench/run.mjs --selection-only
```

The use layer needs Nest running with a model loaded. From `redstart-nest/`:

```
node scripts/recall-bench/run.mjs --model-label "<model file>" --think off
```

- `--think on|off`, `--repeat n`, `--cases <dir or glob>`, `--port`
  (llama-server's own port, the gateway port + 1; default 19081), `--out`.
- `--recall off`: no recall note, the before row on the same code.
- `--embed <port>`: recall by meaning too (plan Phase 3.3), with vectors from
  the embedding sidecar on that port (Nest's is 19084), as the daemon's
  vector cache would hold them. Each case logs every memory's cosine to the
  latest message; `RECALL_COSINE_FLOOR` in `memory-storage.mjs` is set from
  those. Without it, selection is keyword only, which is what CI runs.

Nothing is saved in Nest. Results go to `results/` (ignored by git); the row
worth keeping goes in `docs/notes/agent-bench-results.md` under "Recall bench".

## What is scored

- **Selection** (every case): the daemon's own selection
  (`memory-storage.mjs` `selectMemoryBlocks`, what every request runs) picks
  the memory blocks for the chat's last request. The case passes when every
  `expect.reach` memory is in a block or in the recall note, nothing in the
  recall note repeats the blocks, and nothing in `expect.notRecalled` is
  recalled. Until plan Phase 2 there is no recall note.
- **Use** (cases with a `question`): the model answers the last message with
  the daemon's composed system prompt carrying those blocks, and no tools.
  Every term group must appear in the answer. The summary splits use by
  whether selection reached, so a miss is pinned on the selection or on the
  model.

## Known misses

A case that fails today because of a gap the plan will close carries
`knownMiss` with the reason and the plan item. `scripts/test-recall-bench.mjs`
(in CI) checks that every other case passes and that every known miss still
misses, so the commit that fixes one must remove its marker.

## Adding a case

The format is documented at the top of `lib/case-file.mjs`. Use `filler` for
many memories rather than writing them out, and keep filler text free of the
words the case's messages use, or relevance will pick the filler. A question
needs `answers.right` and `answers.wrong`; the harness test checks that they
score apart.
