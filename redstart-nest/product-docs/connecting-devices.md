---
title: Connecting a phone, laptop or Twig
summary: How other devices reach Nest - the address, the QR code, Twig's network scan, and signing in.
audience: user
---

# Connecting a phone, laptop or Twig

## First, Nest has to allow it

By default only the computer running Nest can use it. An administrator opens it to the network
in the admin panel: **Network & access → Who can connect → Everyone on my network**. That takes
effect the next time the model starts.

With **Require sign-in** on (Network & access → Sign-in and administration), every device needs a
Redstart account, the Nest computer included. Accounts are made in the chat, under
**Settings → People & access**, by an administrator.

## A phone or a laptop browser

Open the chat address in any browser on the same network. The admin panel shows it in two places,
with a QR code you can scan with a phone camera:

- **Overview → Connect a phone or laptop**
- **Network & access → Addresses**

Without HTTPS the address looks like `http://192.168.1.20:19080`. With HTTPS set up it is a name
such as `https://k7f3q2.nest.redstartdevelopment.com` (see "HTTPS and admin names").

## Redstart Twig

Twig is the desktop app. To point it at Nest, open **Settings → Server** in Twig:

- **Discover on Network → Scan** looks for Nest on your network and lists what it finds. Pick one
  to use it.
- Or type the address into **Server URL**, press **Save**, then **Test connection**.

The scan only finds a Nest that **has a model running**. A Nest that is open with no model
started is not listed, because there is nothing to chat with yet.

The scan asks each address on your local network on port 8765, where Nest answers with a short
"I am Redstart Nest" reply. A firewall that blocks port 8765 hides Nest from the scan; typing the
address still works.

### Giving the assistant a folder on your PC

In Twig, **Settings → Server → Local Files → Choose folder** grants one folder on your own computer.
The assistant's file tools (`fs_read_file`, `fs_write_file` and the rest) stay inside that folder.
These tools run on your computer, not on the server. With no folder granted they are off.

## Apps that connect with a key

Connector apps (Redstart Yellowscript and others) sign in with a key issued for that app. Make one
in the chat under **Settings → Connectors → Issue a key**. A key acts as your account only, and you
can revoke it there.

## If a device cannot connect

See "Troubleshooting" for the usual causes: network mode off, the model not started, a firewall,
or the device on a different network (a guest Wi-Fi, a VPN).
