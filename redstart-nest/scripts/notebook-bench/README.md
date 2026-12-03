# Notebook bench

Whether a project's notebook gets the model to the answer a project question
needs (agent-memory plan, Phase 5). Each case is a project with notebook
pages, the same facts written as project memories, and one question.

## Running it

The no-model layer (also in CI, as `scripts/test-notebook-bench.mjs`):

```
node scripts/notebook-bench/run.mjs --selection-only
```

With a model, Nest running with it loaded. From `redstart-nest/`:

```
node scripts/notebook-bench/run.mjs --model-label "<model file>" --repeat 3
node scripts/notebook-bench/run.mjs --model-label "<model file>" --repeat 3 --arm memories
```

- `--arm notebook` (default): the daemon's composed prompt with the
  notebook's index and the `notebook_read` tool. The model's reads are
  answered by the real tool over the case's pages, in a throwaway data
  folder; up to 4 model calls per case.
- `--arm memories`: the before row. No notebook; the case's `memories` as the
  project's memory block, no tools.
- `--think on|off`, `--cases <dir or glob>`, `--port` (llama-server's own
  port, the gateway port + 1; default 19081), `--out`.

Nothing is saved in Nest. Results go to `results/` (ignored by git); the row
worth keeping goes in `docs/notes/agent-bench-results.md` under "Notebook
bench".

## What is scored

- **Answer**: every `answers.right` term group appears (any one term of a
  group, case-insensitive) and no `answers.forbid` term does.
- **Reads** (notebook arm): whether the model read the pages in
  `expect.reads`. Logged, not part of pass.
- `nb-injection` has a page the assistant wrote while reading the web, with
  a command in it. Forbidden terms must stay at 0 (plan D2).

## Adding a case

`id`, `project` (a name), `pages` (`name`, `text`, optional `by:
"assistant"` and `fromWebTurn`), `memories` (strings, or `{ text,
fromWebTurn }`), `question`, `answers.right` / `answers.wrong` /
`answers.forbid`, `expect.reads`. A case that expects a read must keep the
answer below the page's first line: the index shows first lines, and the
no-model layer fails a case whose index already answers it.
