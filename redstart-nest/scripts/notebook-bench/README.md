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
- `--arm memories`: the before row. No notebook. The case's `memories` are
  saved in the project's memory and reach the request as they do in Nest:
  the daemon's own selection (the block within the 1200-char floor, picked
  by the first user message, plus the recall note for the latest), with
  `memory_search` answered by the real tool. Keyword only: the bench runs no
  embedding sidecar, so in a Nest with vectors the memories arm would do
  somewhat better on paraphrased questions.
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

## Short and long cases

The six short cases each need one short fact, and the memory block holds
plenty of short facts (14-28 one-line memories fit the floor), so they
show no difference between the arms. The `nb-long-*` cases are what
project notes really look like: entries with their reasons and details, by
the dozen, and questions that need several of them (every hosting decision
in a 48-entry log, the last seven steps of a runbook, two pages joined, or
a drifted chat asking in other words). They carry `expect.memoriesMiss`:
the no-model layer fails a long case whose memories request already holds
every fact, so each one really needs a read or a search.

## Adding a case

`id`, `project` (a name), optional `chat` (earlier `user`/`assistant` turns before the question), `pages` (`name`, `text`, optional `by:
"assistant"` and `fromWebTurn`), `memories` (strings, or `{ text,
fromWebTurn }`), `question`, `answers.right` / `answers.wrong` /
`answers.forbid` (with `answers.refusal` markers), `expect.reads`, `expect.memoriesMiss`. A case that expects a read must keep the
answer below the page's first line: the index shows first lines, and the
no-model layer fails a case whose index already answers it.
