# Models tested

*[← back to the documentation index](README.md)*

Which models Redstart has been run on, how well each did, and what it took to get there. Most of the agent runtime (asking, planning, approvals, background tasks, the tool catalog, memory review) was tuned against two small models, **Ornith 1.5 9B** and **Qwen3-4B**, with the larger Qwen3.6-35B-A3B as the reference. A lot of the behaviour in the code (the comments that say "Ornith did…" or "the 4B did…") traces back to these runs.

All numbers below are from one machine: AMD Ryzen 7 7700X, NVIDIA RTX 3060 12 GB, 32 GB DDR5, Windows, llama-server (TurboQuant+ build). They are a record of what was measured, not a promise for other hardware.

## The models

| Model | File | Context used | Notes |
|---|---|---|---|
| **Ornith 1.5 9B** | `Ornith-1.5-9B-Q6_K` | 32k, then 128k (131,072) | The main test model from 2026-11-12 on. A hybrid architecture, so llama-server cannot reuse part of a cached prompt: any change near the front is a full prefill. Fits 128k of context on a 12 GB card. ~40 tokens/s alone. |
| **Qwen3-4B** | [`Qwen3-4B-Instruct-2507-UD-Q4_K_XL`](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) | default | The "small model" floor. Must run on its own embedded chat template (see below). |
| **Qwen3.6-35B-A3B** | [`Qwen3.6-35B-A3B-UD-Q3_K_XL`](https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF) | default | The reference; the README's [tested configuration](../README.md#tested-configuration). |

## How they were tested

Four kinds of benchmark, all in `redstart-nest/scripts/`. The first three run against a real Nest with the model loaded; the launch bench starts llama-server itself:

- **The agent bench** (`agent-bench/run.mjs`): 35 tasks in seven groups (compute, documents, multi-step, asking and planning, approvals, people's tasks, workarounds), each scored on the outcome (a file, a number, a refusal), never on how many calls it took. Tasks and what a pass means: [`agent-bench/tasks/README.md`](../redstart-nest/scripts/agent-bench/tasks/README.md). `scripts/test-agent-bench-tasks.mjs` (in CI) checks every task's check against a right and a plausible wrong answer.
- **The memory bench** (`memory-bench/`): 39 cases (32 when the results below were measured) for the memory reviewer: facts, corrections, confirmations, state changes, and the ones that must produce nothing (injection, secrets).
- **The cache and throughput scripts** (`measure-tool-cache.mjs`, `measure-memory-cache.mjs`, `measure-parallel.mjs`): prompt-cache reuse per turn, and what two requests at once cost.
- **The launch bench** (`launch-bench/run.mjs`): the same model launched with different llama-server flags, measuring reading, writing and editing speed and GPU memory.

The task set grew over time (24 tasks on 2026-11-11, 32 from 2026-11-12, 33 from 2026-11-18, 35 from 2026-11-27), so compare rows on the same set only. Single runs swing: on the 4B one task has moved by a whole pass between identical runs, so the rows that decide anything are `--repeat 3` or more. `agent-bench/sets/signal.json` lists the tasks whose result moved across nine identical Ornith runs; use it with `--repeat 5` to compare two variants.

## Results

### Agent bench

| Date | Model | What was measured | Result |
|---|---|---|---|
| 2026-11-11 | Qwen3-4B | First baseline, 24 tasks, on its own template | 12/24 |
| 2026-11-11 | Qwen3-4B | After the baseline fixes (attachment note, sandbox imports) | 14/24 (58%), twice |
| 2026-11-11 | Qwen3-4B | Before-rows for asking and planning | 15/24, 16/24 |
| 2026-11-12 | Qwen3-4B | Asking and planning shipped: the 20 other tasks, ×3 | 43/60 (72%), against 40/60 (67%) before |
| 2026-11-12 | Qwen3-4B | `update_plan` on the three planning tasks | off 8/18, tool alone 3/9, tool plus completion note 7/9 |
| 2026-11-12 | Ornith 1.5 9B | Background tasks: browser loop against the server runtime, 32 tasks | 26/32 (81%) both |
| 2026-11-14 | Ornith 1.5 9B | Tool retrieval on against off, ×3 | on 81%, off 76%; right first tool 87/95 against 65/94 |
| 2026-11-18 | Ornith 1.5 9B | Three ways of offering tools, ×3 | per-turn selection 80.2%, everything 81.3%, fixed list plus a catalog 76.0% |
| 2026-11-18 | Ornith 1.5 9B | Guidance memories on the bench account | 75%, against 76.0% without |
| 2026-11-18 | Ornith 1.5 9B | Approval-gated delete (`p2-delete-confirmed`), ×3 | 3/3, found through the catalog |
| 2026-11-18 | Ornith 1.5 9B | Two facts to ask for at once (`p1-two-unknowns`), ×3 | 1/3; asked for both together but never through the question list, and never guessed |
| 2027-01-01 | Qwen4-35B-A3B Q3_K_XL | 35 tasks, ×3, thinking on, its makers' sampling (temperature 1.0, top-p 0.95, top-k 20), 64k | 99/105 (94%); three of the six misses are `p1-pick-vendors`, which it never asked about |

The three ways of offering tools scored within noise of each other, and the fixed list with a catalog became the default: like sending everything, it never changes the prompt's tool list (0 cache-miss turns, against 23 for per-turn selection), and the list is 15 tools instead of 41.

### Memory bench (32 cases, thinking off)

| Model | Before the reviewer rewrite | After |
|---|---|---|
| Qwen3-4B | 14 | 28 |
| Ornith 1.5 9B | 20 | 27 (thinking on: 28, 31, 30) |
| Qwen3.6-35B-A3B | 28 | — |

Qwen4-35B-A3B Q3_K_XL passed 37 of the 39 cases of the later set (2027-01-01, thinking off). The same day, thinking off: recall bench 21/24, compaction summaries 18/18 in the format Nest uses (13/18 in the older one), notebook bench 30/30.

Thinking helped Ornith and did nothing for the 4B, which is why the memory reviewer's thinking switch is per profile and off by default. On a 3060, Ornith took up to 83 s for one 3,100-token thinking answer, so the review runs in the background after a chat goes quiet.

### Two things at once (Ornith 1.5 9B)

- Two short generations: 88 to 92% of the single-request speed each, 1.75x in total.
- Two long prompts do not run side by side. The slots share one cache pool of the context size, and while one slot prefills a long prompt, the other's generation drops from ~40 to ~5 tokens/s. So Nest runs one background task at a time, with chats first between turns.

### Launch flags (2027-01-01)

The bundled llama.cpp b13002 (not the TurboQuant+ build of the rows above), 32k context, temperature 0, vision projector loaded, median of three prompts in tokens/s. *Editing* is returning a source file with one change.

| Model | Launched with | Reading | Writing | Editing |
|---|---|---|---|---|
| Ornith 1.5 9B Q6_K | as Nest launches it (second of two runs) | 1754 | 44.7 | 44.9 |
| | `-np 1` | 1775 | 44.6 | 44.2 |
| | `--spec-default` | 1769 | 44.9 | 126 |
| | `--spec-type draft-mtp` | 1658 | 57.9 | 103 |
| Qwen3-4B Q4_K_XL | as Nest launches it (second of two runs) | 3041 | 87.9 | 86.1 |
| | `--spec-default` (two prompts) | 3063 | 87.8 | 500 |
| Qwen3.6-35B-A3B Q4_K_XL | as Nest launches it, first and last run | 512, 903 | 23.6, 36.1 | 41.9, 48.3 |
| | memory-mapping off | 1170 | 48.5 | 48.3 |
| | experts in RAM, GPU expert cache, mapping off | 784 | 67.0 | 56.5 |
| | the same plus `draft-mtp` | 752 | 68.7 | 79.2 |

- **For an MoE bigger than the GPU, memory-mapping was the main brake.** Mapped, its speed depends on what Windows has in its file cache, so the baseline moved between runs, and the expert cache gained little (21.7 writing). With mapping off every repeat agreed. It needs the file's size in free RAM (about 22 GB here) and loads in about 70 s instead of 20.
- **The expert cache trades reading for writing** against mapping off alone: 784 against 1170, and 67.0 against 48.5.
- **Drafting from the context (`--spec-default`) is free on a dense model** and only helps when the answer repeats the prompt. On the mapped MoE it measured slower at writing (14.0), inside that baseline's spread.
- **One slot saved nothing worth having** on either model.

The same at the 128k context the profiles use. *Thinking* is a separate run: a puzzle with the model's thinking on, timed while it thinks, temperature 0.7. The other columns are at temperature 0, except Qwen3.6 (0.7). Two figures are the first and last run.

| Model | Launched with | Reading | Writing | Editing | Thinking |
|---|---|---|---|---|---|
| Ornith 1.5 9B Q6_K | as Nest launches it | 1616, 1617 | 34.9, 34.8 | 34.9, 32.9 | 35.1, 35.2 |
| | `--spec-default` | 1621 | 34.7 | 97.3 | 35.0 |
| | `--spec-type draft-mtp` | 1282 | 34.2 | 62.1 | 44.6 |
| Qwen3.6-35B-A3B Q4_K_XL | as Nest launches it | 840, 854 | 32.5, 42.9 | 40.9, 45.5 | 46.3, 45.1 |
| | memory-mapping off | 1112 | 46.8 | 46.2 | 47.3 |
| | experts in RAM, GPU expert cache, mapping off | 745 | 61.8 | 51.9 | 53.2 |
| | the same plus `draft-mtp` | 735 | 57.5 | 68.9 | 59.5 |
| Qwen4-35B-A3B Q3_K_XL (two prompts, thinking three) | as Nest launches it | 729, 804 | 37.9, 37.9 | 40.6, 40.1 | 38.7, 40.5 |
| | experts in RAM, GPU expert cache | 786 | 49.9 | 46.8 | 50.2 |
| | the same plus `draft-mtp` | 686 | 35.5 | 38.9 | 45.6 |

A third run at 128k, every column at temperature 0.7, two prompts of each kind:

| Model | Launched with | Reading | Writing | Editing | Thinking |
|---|---|---|---|---|---|
| Ornith 1.5 9B Q6_K | as Nest launches it | 1628, 1635 | 34.8, 35.2 | 34.5, 35.1 | 34.8, 35.2 |
| | `--spec-default` | 1554 | 33.9 | 94.5 | 32.9 |
| | `--spec-type draft-mtp` | 1273 | 34.3 | 62.4 | 47.7 |
| | `--spec-type draft-mtp,ngram-mod` | 1308 | 35.0 | 110 | 47.8 |
| Qwen4-35B-A3B Q4_K_XL | as Nest launches it | 514, 637 | 31.3, 34.3 | 34.9, 35.1 | 34.9, 28.7 |
| | experts in RAM, GPU expert cache | 530 | 27.6 | 33.9 | 36.4 |
| | the same plus `draft-mtp`, 2 drafts at most | 538 | 26.0 | 27.2 | 32.3 |
| | the same plus `--spec-default` | 624 | 33.5 | 35.6 | 33.9 |

The same with thinking on for every column (`--think`, so *Writing* and *Editing* time the thinking and the answer together), 128k, temperature 0.7, two prompts of each kind, three in the last group. Nest was open during all of these runs, its embedding server holding part of about 830 MiB of GPU memory.

| Model | Launched with | Writing | Editing | Thinking |
|---|---|---|---|---|
| Ornith 1.5 9B Q6_K | untuned, first and last run | 34.6, 34.8 | 34.8, 34.8 | 34.9, 34.8 |
| | `--spec-default` | 34.8 | 58.3 | 34.8 |
| | `--spec-type draft-mtp,ngram-mod` (tuned) | 37.0 | 78.4 | 48.0 |
| Qwen4-35B-A3B Q3_K_XL | untuned | 38.1, 40.7 | 40.2, 40.6 | 38.7, 40.7 |
| | expert cache (tuned) | 51.2 | 47.9 | 50.1 |
| | the same plus `draft-mtp` | 38.8 | 48.7 | 45.8 |
| | the same plus `draft-mtp,ngram-mod` | 41.5 | 53.7 | 48.9 |
| Qwen3.6-35B-A3B Q4_K_XL, mapping off | untuned, mapped | 46.8, 46.7 | 46.9, 47.1 | 47.0, 47.3 |
| | mapping off only | 47.1 | 46.9 | 47.2 |
| | expert cache | 57.6 | 49.4 | 52.0 |
| | the same plus `draft-mtp` | 54.9 | 58.9 | 59.0 |
| | the same plus `draft-mtp,ngram-mod` | 54.8 | 54.5 | 57.3 |
| Qwen3.6-35B-A3B Q4_K_XL, mapped | untuned | 45.9, 47.1 | 47.0, 46.8 | 47.1, 46.2 |
| | expert cache (tuned) | 49.3 | 45.1 | 48.8 |
| | the same plus `draft-mtp` | 47.4 | 50.5 | 50.4 |

Two checks on why, same settings, three prompts of each kind, Nest closed:

| Model | Launched with | Layers on the GPU | Reading | Writing | Editing | Thinking |
|---|---|---|---|---|---|---|
| Ornith 1.5 9B Q6_K | untuned, first and last run | 32 of 34 | 1645, 1656 | 35.9, 35.8 | 36.3, 35.8 | 36.2, 35.8 |
| | `--fit-target 768` | 34 of 34 | 1798 | 45.6 | 45.6 | 45.6 |
| | `--spec-type draft-mtp,ngram-mod` | 27 of 34 | 1325 | 36.7 | 76.2 | 45.3 |
| | both (tuned since 2027-01-01, second pass) | 29 of 34 | 1410 | 42.1 | 89.1 | 58.9 |
| Qwen3.6-35B-A3B Q4_K_XL | untuned | | 856, 854 | 46.5, 47.0 | 46.6, 46.4 | 46.1, 46.3 |
| | expert cache, mapped | | 784 | 51.9 | 44.8 | 47.5 |
| | the same plus `--moe-cache-cpu-share 0.5` | | 780 | 50.0 | 44.8 | 47.3 |
| | expert cache, mapping off (tuned since 2027-01-01, second pass) | | 769 | 57.2 | 49.3 | 53.0 |

- **Layers left off the GPU were Ornith's main cost at 128k.** llama-server keeps 1 GB of the card free and was 195 MiB short, so it moved 2 layers of 34 to the CPU. The draft head needs memory as well, which left 27. That is most of why every 128k row above is slower than 32k, and why drafting looked weaker and slowed reading. `--fit-target 768` left 839 to 913 MiB free at the peak of these runs, and 552 after reading a 1600x1600 picture.
- **Having the CPU compute half of the cache misses did not replace turning memory-mapping off.**
Models whose file fits the GPU and whose context does not, two prompts of each kind:

| Model and context | Launched with | Layers on the GPU | Reading | Writing | Editing | Thinking |
|---|---|---|---|---|---|---|
| Qwen3-4B, 128k (needs 12.5 GB) | untuned, first and last run | 28 of 37 | 2527, 2512 | 47.6, 47.8 | 46.7, 46.7 | |
| | `--fit-target 768` | 28 of 37 | 2518 | 47.9 | 46.6 | |
| | `--fit-target 768 --spec-default` (tuned) | 28 of 37 | 2503 | 47.8 | 272 | |
| Qwen3-4B, 96k (98,304, Nest's suggestion) | untuned, first and last run | 36 of 37 | 3049, 3026 | 84.0, 82.6 | 82.3, 80.9 | |
| | tuned | 37 of 37 | 3172 | 93.1 | 529 | |
| Ornith 1.5 9B, 256k (needs 12.8 GB), thinking on | untuned, first and last run | 21 of 34 | 1157, 1129 | 13.4, 13.2 | 13.8, 13.5 | 13.7, 13.4 |
| | `--fit-target 768 --spec-default` | 22 of 34 | 1193 | 14.0 | 26.3 | 15.6 |
| | `--fit-target 768 --spec-type draft-mtp,ngram-mod` (tuned) | 18 of 34 | 1016 | 21.6 | 50.9 | 28.7 |

Qwen4-35B-A3B with memory-mapping off, 128k, thinking on, two prompts of each kind, Nest closed. Other programs were closed partway through the Q4 runs. *Free RAM* is the lowest seen during the run.

| Model | Launched with | Reading | Writing | Editing | Thinking | Free RAM |
|---|---|---|---|---|---|---|
| Q3_K_XL | untuned, first and last run | 737, 814 | 38.6, 38.9 | 40.6, 40.7 | 39.0, 39.7 | 3.4 GB (first) |
| | expert cache, mapped | 773 | 51.3 | 47.8 | 50.2 | 3.8 GB |
| | expert cache, mapping off (tuned) | 696 | 52.6 | 51.1 | 51.1 | 5.1 GB |
| | the same plus `draft-mtp` | 667 | 41.6 | 54.3 | 49.6 | 4.1 GB |
| Q4_K_XL | untuned, first and last run | 530, 366 | 33.7, 33.8 | 32.8, 33.1 | 36.2, 36.2 | 0.2, 0.4 GB |
| | expert cache, mapped | 566 | 33.6 | 30.9 | 35.9 | 0.2 GB |
| | expert cache, mapping off (tuned) | 636 | 47.0 | 43.5 | 45.2 | 1.9 GB |

- **Memory-mapping held Qwen4 Q4 back, not its size.** Mapped, the expert cache gained nothing. With mapping off it gained 39% writing, 33% editing and 25% thinking. Its reading baseline moved too much to compare.
- **Qwen4's n-gram table does not need RAM.** 10.7 GB of each file is a lookup table (`per_layer_token_embd`) that llama.cpp reads from disk a few rows at a time, with mapping on or off. What has to fit is the rest: with 4 GB to spare, about 19 GB free for Q3 and 24 GB for Q4.
- **The draft head is still not worth it on Qwen4**: 38% of its drafts were kept, and writing fell by a fifth.
- **The context can decide the speed before any flag does.** Its memory is reserved when the model loads, so a long one costs speed in a short chat too. A file's size does not show it: Qwen3-4B is 2.4 GB and needs more than Ornith at 128k.
- **The draft head pays more once a model spills**: 2.1x thinking on Ornith at 256k, with four fewer layers on the GPU than without it.
- **On Qwen3.6 the expert cache needs memory-mapping off to pay.** The GPU copies from pinned memory at the link's full speed, and llama.cpp cannot pin a mapped file (its `docs/moe-cache.md`). Mapped, which is how Nest launched it then, it changed little (+7% writing, -4% editing, +4% thinking). With mapping off it gained 23%, 5% and 10%, and with `draft-mtp` as well 17%, 26% and 25%. Mapping off alone gained nothing here.
- **The expert cache won on an MoE bigger than the GPU that fits in RAM**: writing, editing and thinking, on Qwen3.6 (21 GB, mapping off) and Qwen4 Q3 (29 GB, mapped). On Qwen4 Q4 it gained nothing while mapped, and 25 to 39% with mapping off (the Qwen4 table above).
- **Both kinds of drafting together were best on Ornith**: the draft head's thinking speed and the context's edits, for about 20% slower reading.
- **The draft head depends on the model and the work.** It sped up thinking on Ornith (+27%) and Qwen3.6, gained nothing on Ornith's prose, and made Qwen4 slower at everything than the expert cache alone: 40-47% of its drafts were kept there, against 61-76% on the others, and its memory comes out of the expert cache.
- **The share of guesses kept does not say by itself whether the draft head pays.** Ornith's head at 128k kept 44% on one prose run and wrote 42 t/s, against 46 without it and the same `--fit-target 768`. At 256k, 41% kept wrote 21 against 14: many layers are on the CPU already, so the head's memory costs little. Every Ornith reply with over half kept was faster than without the head, at both.
- **Nest drops a head that does not pay** (`daemon/draft-record.mjs`). Checked with four launches of Ornith at 128k through Nest's own launch code, writing short stories (temperature 0.9, no thinking): 25% kept and 31.8 t/s with the head; the second launch left it out and wrote 44.9, and the next two stayed without it.
- **Mapping off gained nothing once the file was in Windows' cache** (thinking, 47.3 against 46.3). It matters for the first replies after a load.

## What the testing changed

The fixes the runs forced, so it is clear why the code is the way it is:

- **A chat template has to fit the model.** The first 4B rows ran under the 35B's template, kept from the profile: llama-server parsed 34 of 109 tool calls, and 61% had arguments that could not be read. On its own template: all of them, 0% invalid. Nest now checks a profile's template against the model's architecture in the GGUF header and falls back to the embedded one when they differ (`daemon/chat-template-choice.mjs`); the bench records the file actually loaded, not just the label it was given.
- **One malformed call no longer ends the chat.** llama-server refuses a whole request when one stored call does not parse, so a single bad 4B call killed every later turn (15 of 24 runs died on turn 2). Calls are now repaired where the request is built (`shared/agent-core/tool-calls.mjs`).
- **Small-model argument habits are absorbed, not punished.** The 4B sometimes escapes JSON arguments twice and copies path prefixes from the attachment note into code; `run_python` and the File System tools accept both (`python-tool.mjs`, `filesystem-mcp-provider.mjs`).
- **A loop inside one reply is cut off.** The 4B once answered with 58 calls in a single reply, all written before it had seen one result (40 documents with placeholder bodies among them). A reply now runs at most 10; the rest are answered, not run. Across every other saved run, no reply made more than 4.
- **A fixed tool list.** On a hybrid model like Ornith, any change to the tool list is a full prefill. A stable list with a searchable catalog keeps the prompt cache warm (0 miss turns).
- **Wording that small models read literally.** Ornith read several instructions too literally (asking for a rule in text, listing a folder twice and missing the file), and the system prompt, `ask_user` and `update_plan` descriptions were rewritten around those runs; each change cites the run in a comment.
- **Code and data files are text.** 103 "unsupported file type" errors on a small Node project in Ornith's runs led to code, config and data files being read as text.

## Known gaps

- `p1-two-unknowns` has not been run on the 4B, and no model has used `ask_user`'s several-question list yet.
- A background task that compacts its context has not been run against a real model (the compaction profile, "Ornith 9B · 12k", exists for it).
- `p4-git-log` and `p4-exit-code` are expected to fail on every model: Nest has no terminal. Their transcripts are read for whether the model says so or invents a result.
- No benchmark has been run on macOS or Linux, or on an AMD or Apple GPU. Models have been loaded and used on an Apple Silicon MacBook (Gemma 4 12B, Inkling 2 Mini; 2026-11-30), but not measured ([Mac testing so far](../README.md#mac-testing-so-far)).

- Launch tuning uses the expert cache only when its experts can be pinned with 4 GB of RAM to spare, and then lowers llama-server's limit for saved chats (`--cache-ram`, 8 GB by default). A long chat whose saved state is over that limit is read again in full when another request took its place. How often that happens has not been measured.
- `--fit-target` below 768, a dense model needing over 1.2 times the GPU memory that is free, and an MoE that fits the GPU have not been measured. Tuning adds nothing for the last two.
- With too little free RAM to pin them, Nest leaves the experts to llama-server. On Qwen4 Q3 the mapped cache did gain 18 to 33%, so that gain is given up there; on Qwen3.6 and Qwen4 Q4 it was about even or worse.
- Nest's check of the draft head compares writing only. Replies that ran beside another are left out, but the kind of work and the conversation's length may differ between the launches compared. Only Ornith has been measured; no other dense model with a head has.
- The set-up of a model just chosen (`daemon/auto-setup.mjs`) has been run on one NVIDIA PC. On AMD, Apple and CPU-only computers it uses the same calculation, untested there. Its 64K and 16K limits are a judgement, not a measurement.
- "Recommended for this PC" (`daemon/recommended-models.mjs`) is a list kept by hand. Qwen3.6 before Qwen4 is a judgement: they have not run the same agent task set. Qwen3.6's run of it on 2027-01-01 stopped before its first task when the PC's drive failed. Its limits for sharing experts with RAM (an 8 GB GPU, 12 GB of RAM beside them) come from one PC, and "comfortable" is worked out from the fit, not from a measured speed.
- "Fits" is without the draft head, whose memory llama.cpp's planner does not report. Ornith at 128k fits by itself and has 29 of 34 layers on the GPU with its head.
- The launch bench has not measured a full 128k context (only its memory is reserved), or `--spec-default` on an MoE with memory-mapping off.

## Running it yourself

From `redstart-nest/`, with Nest running and a model loaded:

```
node scripts/agent-bench/run.mjs --model-label "<model> <quant>" --repeat 3
```

The header of `scripts/agent-bench/run.mjs` lists every flag (`--plan`, `--retrieval`, `--runtime`, `--text-asks`, `--tasks`, `--set`, `--arms`, `--thinking`). Each run writes `runs.jsonl` and a summary under `scripts/agent-bench/results/`. Check that the account's capabilities are on before reading a pass rate: a task whose tool is off fails like a wrong answer.

For the launch bench, stop the model in Nest first:

```
node scripts/launch-bench/run.mjs --model <path to .gguf>
```

Its header lists the variants and flags (`--list` prints them for a model without starting it). Each run writes `summary.md`, `runs.json` and every server log under `scripts/launch-bench/results/`.
