---
title: Troubleshooting
summary: Fixes for a GPU that is not detected, a model that will not load or is slow, and a Nest that devices cannot find or reach.
audience: admin
---

# Troubleshooting

Most fixes here are done by an administrator, in the admin panel. The **Terminal** page shows the
model server's live output, which usually names the problem.

## The GPU is not detected, or shows too little memory

- Press **Model → Check again** after installing or updating the graphics driver.
- Nest reads the GPU from llama-server itself. If the model engine is missing or fails to start, it
  falls back to asking the operating system, which knows less. Check **System → Model engine
  (llama-server)**: it should show a path, not "Not found".
- A card the bundled engine cannot use is not shown as usable. For example, an AMD card with an
  NVIDIA (CUDA) build of llama-server.
- On Windows, the operating system's own figure for graphics memory stops at 4 GB, so a larger card
  can read as 4 GB when Nest falls back to it.
- On a Mac with Apple Silicon there is no separate GPU memory: the GPU uses part of the computer's
  memory, shown as unified memory.

## The model will not load

Look at the **Terminal** page for the error.

- **Out of memory.** The model plus its context does not fit. Use a smaller file of the same model
  (for example Q4_K_M instead of Q8_0), lower **Memory for each conversation**, or turn on
  **Memory saving**. Clearing a fixed **GPU layers** value lets llama-server decide what fits.
- **Unknown model architecture.** This Nest's llama.cpp does not support that model yet. The model
  list warns about this beside the file. Update Redstart, or pick another model.
- **A file is incomplete.** Interrupted downloads are listed under the other files on the Model page
  as "incomplete download". Delete it and download again.
- **An extra llama-server flag is wrong.** Remove it from **Advanced settings → Extra llama-server
  flags** and start again.
- **The port is in use.** Another program uses the chat port or the two after it. Change **Port** in
  Advanced settings.

## The model is slow

- **Ask the assistant "why is it slow?"** It reads what llama-server reported for the model running
  now: how many layers are on the GPU, how full GPU memory is, the context cache's types, whether
  flash attention is on, recent writing speeds against how long each conversation was, and any
  warning llama.cpp printed. It names what to change: the context, Memory saving, or a smaller file.
- Part of the model may be on the CPU because it does not fit in GPU memory. **Model → How it runs**
  says whether it fits, on a computer with one NVIDIA GPU. A smaller file, a shorter context, or
  Memory saving helps.
- If it says "Would run faster with more free memory", close other programs (a browser with many
  tabs, a game launcher) and start the model again. Nest decides this each time the model starts.
- On Windows with an NVIDIA card, a GPU that is nearly full can quietly borrow system RAM ("shared
  GPU memory"), which is much slower. A shorter context leaves room. If the profile's extra flags
  set an expert cache (`--moe-cache-mib`), `--moe-cache-mib auto` sizes it at each launch to the
  memory left after the model, its context, a vision projector and an MTP draft.
- Replies that get slower as a conversation grows can mean the context cache is on a slow path.
  Memory saving Light or Maximum keeps it on the fast one.
- A profile saved before January 2027 may hold slower settings: a batch size of 256, or threads set to
  every logical core. In **Model → Advanced settings**, set the batch size to 512 and press **Check
  hardware** to reset the threads, then save the profile and restart the model.
- Making a picture pauses the chat model until the picture is done.
- One model serves everyone: answers slow down while several people use it at once.

## Twig or a phone cannot find or reach Nest

- **Network & access → Who can connect** must be **Everyone on my network**, and the model must have
  been started since that was changed.
- Twig's scan finds only a Nest **with a model running**.
- The device must be on the same network: not a guest Wi-Fi, and not behind a VPN that hides the
  local network.
- A firewall on the Nest computer may block it. Discovery uses port 8765; the chat uses the profile's
  port (19080 by default), or 443 and 80 with HTTPS on.
- Typing the address shown on **Overview** into the device works even when the scan does not.

## HTTPS does not work

- The status line under **Network & access → Secure address (HTTPS)** says why.
- With your own name, check the token. A provider change needs a new token.
- Some routers refuse DNS answers that point at a private address (DNS rebinding protection). Allow
  the name in the router, or use a different DNS server on the devices.
- With **Require HTTPS** off, devices still get the chat over plain HTTP while you fix it.

## Nothing answers at all

Closing the admin window does not stop Nest; it keeps running in the tray. If it was shut down
(**System → Shut down**), start it again from the Start menu or the desktop shortcut on that computer.
