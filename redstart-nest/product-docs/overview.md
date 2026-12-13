---
title: What Redstart is
summary: Nest, Twig, the chat, and which part does what.
audience: user
---

# What Redstart is

Redstart runs AI models on your own computer and shares them with the people and devices on your
network. Nothing you type is sent to a cloud AI service.

## The parts

**Redstart Nest** is the server. It runs on one computer, usually the one with the best graphics
card (GPU). Nest:

- runs the model, using llama.cpp's `llama-server`
- serves the chat to any browser on your network
- keeps accounts, conversations, projects, tasks and memories
- runs the tools the assistant can use (documents, web search, Python, image making and more)

Nest has two screens:

- **The chat**, for everyone. It opens in a browser, or inside Twig.
- **The admin panel**, for the person who runs the server. It has the pages Overview, Model,
  Images, Tools, Network & access, Activity, Terminal and System. An administrator does this
  part; most people never see it.

**Redstart Twig** is a desktop app for Windows and macOS. It finds Nest on the network, signs in
with your Redstart account, and shows the same chat. It can also give the assistant one folder
on your own computer to read and write in, and run MCP tool servers on your computer. Twig
also runs on Android phones, where it finds Nest on the Wi-Fi and shows the same chat, without
the local folder or MCP servers.

**Connector apps** such as Redstart Yellowscript (a coding assistant for VS Code) also use Nest
as their model. They sign in with a key issued for that app (chat Settings → Connectors).

## Nest or Twig: the difference

Nest is the server: it runs the model and keeps everything, on one computer. Twig is a way to use
it from your own Windows or Mac computer, like a browser tab but able to work in a folder on that
computer. You need one Nest; Twig is optional, and a browser does everything else.

## Who does what

| Task | Who | Where |
|---|---|---|
| Choose and download a model | an administrator | admin panel → Model |
| Decide who can connect, set up HTTPS | an administrator | admin panel → Network & access |
| Turn tools on or off | an administrator | admin panel → Tools |
| Create accounts, roles and groups | an administrator | chat → Settings → People & access |
| Chat, projects, tasks, memories | everyone | the chat |
| Give the assistant a folder on your own PC | each person | Twig → Settings → Server → Local Files |

## One model at a time

Nest runs one chat model at a time, and everyone shares it. The settings it runs with are kept
in a **profile** (see "Launch profiles"). Because everyone shares it, answers come more slowly
when several people use it at once.

## The assistant itself

The assistant answers with the model Nest is running, so what it knows comes from that model.
It can look up how Redstart works, and facts about this installation, with its `redstart_info`
tool, which reads these pages and the server's current state: its hardware, the models on disk
and the model running now. Launch profiles and network settings are part of that only when an
administrator asks.
