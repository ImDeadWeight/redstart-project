---
title: Where your data lives
summary: Which folders Nest keeps settings and files in, what stays on this computer, and what is sent elsewhere.
audience: user
---

# Where your data lives

Everything Redstart keeps is on the Nest computer. Conversations, documents, memories and accounts
are not sent to a cloud service.

## Two folders

Nest keeps its own settings and your files in two separate folders:

| Folder | Holds | Windows desktop | macOS desktop | Server install |
|---|---|---|---|---|
| **Settings (config)** | accounts, conversations, projects, memories, tasks, profiles, logs, the secret key | `%APPDATA%\redstart\` | `~/Library/Application Support/redstart/` | `<nest dir>/config` |
| **Files (capability base)** | your Documents folder (File System works in it too), and the folders for SQLite and Git | `Documents\Redstart\` | `~/Redstart/` (or `~/Documents/Redstart/` if it already exists) | `<nest dir>/data` |

The full list of files is in the Configuration reference.

## Your documents

Files you upload, attach to a chat, or that the assistant creates or edits go into your own part of
the Documents folder, which other people cannot read. It is one folder: every file tool sees the same
files. Each chat also has a workspace for the files made
in it. A project's files are shared by the project's members.

## Conversations

Conversations are kept on the server, per account. They are deleted automatically after 30 days
without activity.

## Memories

What the assistant remembers about you is per account. Every save is shown with Undo, and you can
edit or delete every memory in the chat under **Settings → Memory**.

## What leaves this computer

Only what a feature you turned on needs:

- **Web tools** (web search, fetching a page) contact the sites they read.
- **Downloading a model** contacts Hugging Face, only when an administrator asks.
- **HTTPS with an Automatic name** sends this computer's LAN address to Redstart's name service, a
  weekly "still here", and a certificate proof about every 60 days (see "HTTPS and admin names").
- **Update checks** (the desktop apps and Twig for Android) send GitHub the device's address and Redstart's version.
- **Plugins** and **external MCP servers** do whatever they are built to do.

The admin panel's Overview says it in one line: nothing leaves this network unless a tool you turned
on says so.
