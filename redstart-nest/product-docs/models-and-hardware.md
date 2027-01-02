---
title: Models and hardware
summary: Choosing and downloading a model, GGUF files, how model size relates to GPU memory and RAM, vision models, and the models folder.
audience: admin
---

# Models and hardware

An administrator does this, in the admin panel under **Model**.

## What a model is here

Nest runs models in **GGUF** format, the file format llama.cpp uses. A model file's size is roughly
the memory it needs to run, plus room for the conversation (the context). Files with names like
`Q4_K_M` or `Q8_0` are the same model compressed by different amounts: smaller files use less
memory and lose a little quality.

## Your models

**Model → Your models** lists the GGUF files in the models folder. **Use this** picks one; **Change**
moves the models folder; **Use a file from another folder…** picks a GGUF anywhere else. Other files
in the folder (incomplete downloads, extra parts of a split model, vision projectors, speed-up
helpers, and the search model used by document and tool search) are listed separately and are not
models on their own.

Choosing a model also sets it up for this computer, and a line under its name says how:

- **Memory for each conversation:** the longest that fits, up to 64K tokens. When the processor has
  to run all or part of the model, up to 16K, because a longer one would make it slower.
- **Threads:** the processor's physical cores.

Nest does this only while those settings are still its own. If you changed one, or a saved profile is
in use, it leaves them alone and shows what it suggests, with a **Use these** button. Longer than 64K
is there to choose under **How it runs**.

## Finding a model

**Find models on Hugging Face** browses models from trusted publishers. For each size it shows the
file beside this computer's GPU memory and RAM, checks that this Nest's llama.cpp supports the model,
and shows Hugging Face's security scan. Nest contacts Hugging Face only when you open this.

**Recommended for this PC**, at the top, is one model and size to start with. Nest has a short list of
models Redstart was tested with (Qwen3.6 35B, Qwen4 35B, Ornith 1.5 9B, Qwen3 4B) and picks the most
capable one that should run at a comfortable speed here: on the GPU, or shared with RAM when there is
enough of it. Press **Download**, then **Use this**, which also sets the model up for this computer.
Others from the list that suit the computer are named below it, and the size to take is marked when
you open one. When none would be comfortable, it offers the smallest that runs and says it is slow.

**Check fit** on a size reads that size's file headers from Hugging Face (a few MB, not the model)
and says whether it will run on this computer, before you download it: in GPU memory, with some
experts in RAM, partly on the CPU, or not at all, and at what context. The bar then shows what goes
on the GPU, in RAM, and what stays on disk. Some models carry large tables that are read from disk
as needed rather than loaded (Qwen4's n-gram table is about 11 GB of its download), so a download
bigger than your RAM can still run well. The check assumes a 64K context with Balanced memory saving
and errs high.

## Hardware

The Model page shows "This computer": the GPU and its memory, total memory, and free space on the
models drive. **Check hardware** (or **Check again**) scans it, sets the
profile's threads to the processor's physical cores (on Apple Silicon, its performance cores; at most
12), and leaves GPU layers automatic. The GPU figure comes from
`llama-server --list-devices`, the same number llama-server sizes the model against. On a Mac with
Apple Silicon, the GPU shares the computer's memory, so it shows "up to N GB of M GB unified memory".

## Will it fit?

With one NVIDIA GPU, **Model → How it runs** says how the chosen model fits this computer at its
current settings, measured with llama.cpp's own planner:

- **Fits your GPU**: all of it runs on the GPU.
- **A little too big for your GPU at this length**: part of it runs on the processor. When a shorter
  conversation memory would fit whole, a button beside it sets that. Nest never shortens it itself.
- **Shared between your GPU and memory**: a mixture-of-experts model with its experts in RAM and the
  busy ones on the GPU.
- **Would run faster with more free memory**: the same kind of model, without enough free RAM to run
  that way now. It says how much to free by closing other programs; then press **Check again**.
- **Too big for your GPU**: part of it runs on the processor.
- **Placed by this profile**: GPU layers or related flags are set by hand, so Nest leaves them alone.

The list of models shows only file sizes. A rough guide for those, and for other computers:

- **Fits in GPU memory** (file size plus a few GB for context): fast.
- **Bigger than GPU memory but fits in RAM**: runs, with part of the model on the CPU; slower.
  Mixture-of-experts (MoE) models handle this better than dense models.
- **Bigger than GPU memory and RAM together**: will not load.

When the model starts, llama-server decides how much goes on the GPU by itself (its `--fit`
behaviour), unless GPU layers are set in Advanced settings.

Before downloading, **Check fit** in the Hugging Face browser gives a verdict (see "Finding a
model"). For a model already downloaded, ask the assistant to save a launch profile for it (see "Launch
profiles"): Nest measures that model with llama.cpp's own planner and gives a verdict for this
computer. The assistant can also say how much free space the models folder's drive has and whether
it is an SSD or a hard disk. A large model loads much more slowly from a hard disk.

## How it runs

Two settings sit up front on the Model page:

- **Memory for each conversation** (context size): how much text the model holds at once, from
  4K to 128K tokens. Longer lets it read bigger documents and use more tools, and uses more GPU
  memory. Tools work better with 16K or more.
- **Memory saving** (KV cache): Off, Light, Balanced (recommended) or Maximum. Saving memory lets a
  longer conversation fit, with little or no loss in quality.

**Tune speed for this model** (Advanced settings, on by default) picks speed options by model, on a
computer with one NVIDIA GPU. A mixture-of-experts model too big for the GPU keeps its
experts in RAM, with the busy ones cached on the GPU and memory-mapping off, when at least 4 GB of
RAM would stay free; it then takes about a minute to load. Any other model that fits the GPU, or
nearly does, reuses text already in the chat to write faster, mostly when editing.

A model with its own draft head (MTP), which guesses the next words, uses that too. When most of its
guesses turn out wrong, Nest starts the model once without it, compares the speeds, and uses the
faster way. How often it guesses right depends on the kind of work, so after about a hundred pages
without it, Nest tries it again.

Answers, context and thinking are not changed, and GPU layers, experts or related flags set by hand
win. The run log's `[redstart] tuning` line says what was added.

Changes apply the next time the model starts. The rest is under **Advanced settings** (see
"Launch profiles").

## Vision models

A model that can read images comes with a projector file (`mmproj-*.gguf`). A model downloaded from
the Hugging Face browser brings its projector with it, and Nest pairs them.

## Image models

Making pictures uses a separate image model and engine, set up under **Images**. While a picture is
made, Nest pauses the chat model and brings it back afterwards.
