---
title: Launch profiles
summary: What a profile is, what each setting does in plain words, starting profiles for this computer, and how the assistant can propose one.
audience: admin
---

# Launch profiles

An administrator does this. Profiles are kept under **System → Profiles** and switched from the top
bar of the admin panel.

## What a profile is

A profile remembers the model, how it runs, and which tools are on. One profile is in use at a time,
and it applies to everyone using this Nest. Who can connect (network mode) belongs to the computer,
not to a profile, so switching profiles never changes it.

- **Save current settings as…** saves what the Model and Tools pages show now under a name.
- **Save changes to "<name>"** writes changes back over the profile in use.
- **Use** switches to a profile. If your current settings are not saved, it asks first.
- **Add starting profiles for this computer** adds two profiles sized from the hardware scan:
  **Assistant** (4K context) and **Productivity** (16K context), both with batch 512 and
  Balanced memory saving. It replaces existing profiles with those two names.

Your current settings are kept when Nest closes, whether or not a profile holds them.

## Each setting, in plain words

| Setting | Where | What it does |
|---|---|---|
| Model | Model → Your models | Which GGUF file answers. |
| Memory for each conversation (context size) | Model → How it runs | How much text the model holds at once, in tokens (a token is about 3/4 of a word). More lets it read longer documents and use more tools, and uses more GPU memory. |
| Memory saving (KV cache) | Model → How it runs | Compresses the conversation memory. Light and Balanced hold about twice as much with almost no loss (with the bundled llama.cpp they are the same); Maximum holds about 3.5 times as much. Nest keeps the two halves of the cache the same type, because NVIDIA and Apple GPUs slow down a lot when they differ. |
| Batch size | Advanced settings | How much text is read in one step. Larger is faster at reading long prompts and uses more memory. 512 is the default; below that, long prompts are read more slowly. |
| Reply limit | Advanced settings | The longest one reply may be. Blank is 16384 tokens; 0 is no limit. |
| Threads | Advanced settings | How many CPU cores work on the model. Physical cores are best; more than about 12 rarely helps. Choosing a model sets this for you, and so does **Check hardware** on the Model page. |
| GPU layers | Advanced settings | How much of the model goes on the GPU. Blank lets llama-server decide, which is usually best. |
| Experts on the CPU (N-CPU-MoE) | Advanced settings | MoE models only: how many expert layers stay on the CPU. Blank is automatic. |
| Process priority | Advanced settings | High makes the model process take priority over other programs. |
| Port | Advanced settings | The chat's port (default 19080). llama-server uses the next port and the MCP server the one after. |
| Host | Advanced settings | Where it listens. Set to 0.0.0.0 by "Everyone on my network". |
| Disable memory-mapping | Advanced settings | Loads the whole model into memory up front instead of reading it from disk as needed. |
| Tune speed for this model | Advanced settings | Adds the speed options measured to suit this kind of model. Options set by hand win. On by default; see "Models and hardware". |
| Extra llama-server flags | Advanced settings | Any other llama-server option, for people who know llama.cpp. Put quotes around a path with spaces: `-md "D:\My Models\helper.gguf"`. `--moe-cache-mib auto` sizes an expert cache to the free GPU memory. |
| Tools | Tools | Which capabilities are on and which tools are banned. |

**The command Nest will run** (Advanced settings → Show) shows the exact llama-server command for
these settings.

## The assistant and profiles

The assistant can explain these settings, and it can **save a new profile** for an administrator with
the `propose_launch_profile` tool (with tool lookup on, it finds the tool with `search_tools`). It
cannot start, change or delete a profile, and it cannot write over one that exists.

- **What the assistant chooses:** the profile's name, which model on disk, what it is for (`chat`,
  `agent` for tools and longer tasks, or `long_documents`), roughly how much context, and optionally
  the memory saving.
- **What Nest works out:** the context size that fits this computer's total GPU memory and RAM
  (never capped above what the model was trained for), the threads from the CPU, batch size 512,
  the current port, and the current Tools settings. To size the model, Nest asks llama.cpp's own
  planner (`llama-fit-params`, bundled with llama-server) how much memory the weights, the context
  and the working buffers take; this takes about a second and is remembered. If the planner cannot
  run, Nest works it out from the model file's header instead, erring high. GPU layers are left to
  llama-server. Extra llama-server flags are always left empty.
- **What the measurement adds:** large lookup tables some new models carry (such as Qwen4's n-gram
  table) are read from disk as needed, so they do not count against RAM. For a mixture-of-experts
  model too big for the GPU, the profile can keep attention and context on the GPU and run the
  experts that do not fit from RAM, which is only a little slower. A vision model's projector is
  counted when it is paired, and the card says whether vision is on.
- **Approving it:** every save asks an administrator on an approval card that shows the profile Nest
  computed, for example `ctx 32768, memory saving Balanced, 8 threads, batch 512; fits in GPU
  memory`. There is no "always allow" for it. A model that will not fit is refused with the reasons.
- **Using it:** the new profile appears in the profile list. Choose **Use** to switch to it.

Only administrators can do this, or anyone while sign-in is off. It can be switched off under
**Tools → Launch profiles**.
