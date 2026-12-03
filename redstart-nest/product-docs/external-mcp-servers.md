---
title: External MCP servers, plugins and local MCP servers
summary: The three ways to add tools from MCP servers - external servers on other computers, plugins Nest installs, and Twig's local servers.
audience: admin
---

# External MCP servers, plugins and local MCP servers

MCP (Model Context Protocol) servers give the assistant extra tools. Redstart can use them in three
ways, and they differ in where the server runs and who trusts it.

| | Runs on | Added by | Where |
|---|---|---|---|
| **External MCP server** | another device on the network | an administrator | admin panel → Tools → External MCP |
| **Plugin** | the Nest computer, installed by Nest | an administrator | admin panel → Tools → Plugins |
| **Local MCP server** | your own PC, through Twig | each Twig user | Twig → Settings → Server → Local MCP Servers |

## External MCP servers

An administrator does this. Under **Tools → External MCP**, choose **Add a server** and give:

- a name (for example "Legal DB Server")
- its address, for example `http://10.0.0.5:9000/mcp`
- an API key if it needs one (optional; sent as `Authorization: Bearer …`, stored encrypted)

**Test** checks that Nest can reach it. Redstart connects to these servers over the network; it does
not install or run them. Nest warns, without refusing, when an address sends data unencrypted to
another machine.

The same page shows the address of Nest's own built-in MCP server (port + 2 of the chat port, for
example `http://localhost:19082/mcp`), which other MCP clients can use while tools are on.

## Plugins

An administrator does this. **Tools → Plugins** browses the official MCP registry for servers that
can run on this Nest, shows what each installs and what settings it needs, and installs it. Every
tool a new plugin brings starts out treated as able to delete things, until the administrator
says otherwise, and plugin tools are kept in the catalog (found with `search_tools`) rather than in
every chat's tool list.

## Local MCP servers (Twig)

In Twig, **Settings → Server → Local MCP Servers** runs MCP servers as programs on your own PC
(a name, a command such as `npx`, and its arguments). Their tools appear in the chat's tool picker.
They run with your user account's permissions, so only add servers you trust. Changes take effect
after reloading the app.

## Switching tools off

An administrator does this, per profile, under **Tools → For this profile**. Switching a
capability's row off stops its tools being offered at all. Apps such as Twig bring tools of their
own, which this server never offers; **Blocked tools** strips those by name from every request the
profile serves. A blocked tool is removed from what the model sees and refused if called.
