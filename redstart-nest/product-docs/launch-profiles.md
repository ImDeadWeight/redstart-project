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
  **Assistant** (4K context, batch 256) and **Productivity** (16K context, batch 512), both with
  Balanced memory saving. It replaces existing profiles with those two names.

Your current settings are kept when Nest closes, whether or not a profile holds them.

## Each setting, in plain words

| Setting | Where | What it does |
|---|---|---|
| Model | Model → Your models | Which GGUF file answers. |
| Memory for each conversation (context size) | Model → How it runs | How much text the model holds at once, in tokens (a token is about 3/4 of a word). More lets it read longer documents and use more tools, and uses more GPU memory. |
| Memory saving (KV cache) | Model → How it runs | Compresses the conversation memory. Balanced holds about 2.5 times more with almost no loss. |
| Batch size | Advanced settings | How much text is read in one step. Larger is faster at reading long prompts and uses more memory. |
| Reply limit | Advanced settings | The longest one reply may be. Blank is 16384 tokens; 0 is no limit. |
| Threads | Advanced settings | How many CPU cores work on the model. Physical cores are best; more than about 12 rarely helps. |
| GPU layers | Advanced settings | How much of the model goes on the GPU. Blank lets llama-server decide, which is usually best. |
| Experts on the CPU (N-CPU-MoE) | Advanced settings | MoE models only: how many expert layers stay on the CPU. Blank is automatic. |
| Process priority | Advanced settings | High makes the model process take priority over other programs. |
| Port | Advanced settings | The chat's port (default 19080). llama-server uses the next port and the MCP server the one after. |
| Host | Advanced settings | Where it listens. Set to 0.0.0.0 by "Everyone on my network". |
| Disable memory-mapping | Advanced settings | Loads the whole model into memory up front instead of reading it from disk as needed. |
| Extra llama-server flags | Advanced settings | Any other llama-server option, for people who know llama.cpp. |
| Tools | Tools | Which capabilities are on and which tools are banned. |

**The command Nest will run** (Advanced settings → Show) shows the exact llama-server command for
these settings.

## The assistant and profiles

The assistant can explain these settings, but it cannot start, change, save or delete a profile.
Profiles are managed in the admin panel only.
