---
title: HTTPS and admin names
summary: Giving Nest a secure address - Automatic names, your own DuckDNS or deSEC name, Require HTTPS, and the admin panel's own name.
audience: admin
---

# HTTPS and admin names

An administrator does this, in the admin panel under **Network & access → Secure address (HTTPS)**.

## Why HTTPS

Without HTTPS, devices on your network talk to Nest in plain HTTP, so passwords and chats cross
the network unencrypted. With HTTPS, browsers show a padlock and no warnings. HTTPS here is for
your own network: Nest does not become reachable from the internet.

## The three choices

There are three choices: Automatic, My own name, and Off. The first time network mode is on, this
section asks the question once ("Give this computer a secure address?") with three answers. "Not
now" keeps plain HTTP and sends nothing.

### Automatic: a name from Redstart

Nest gets a name such as `k7f3q2.nest.redstartdevelopment.com` from Redstart's name service.
Automatic sends: this computer's LAN address (when it changes), a weekly "still here", and a record
that proves the name for its certificate about every 60 days. Nothing about your conversations.
The name is created the first time HTTPS starts with "Everyone on my network" on. Turning HTTPS off
gives the name back; turning Automatic on again later gets a new one.

### My own name: DuckDNS or deSEC

Use a free name you control:

- **DuckDNS**: sign in at duckdns.org, add a name, and copy the token shown at the top of the page.
  The name looks like `yourname.duckdns.org`.
- **deSEC**: register a `dedyn.io` name at desec.io, then create a token under Token Management.

Choose **My own name**, pick the provider, enter the name and the token, then **Save**. The token is
stored encrypted and never shown again; leaving the field blank keeps the stored one. Changing the
provider needs a new token.

### Off

Devices use plain HTTP, not encrypted.

## How it works

Nest runs a bundled web server, Caddy, in front of the chat. It points the name at this computer's
private LAN address and gets a Let's Encrypt certificate by proving it owns the name through DNS.
Only private addresses (such as 192.168.x.x) are ever published. While HTTPS is on, ports 80, 443
and 8443 belong to Caddy, so a profile port that would use them is refused.

## Require HTTPS

- **Off** (default): while HTTPS is not working yet, devices still get the chat over plain HTTP,
  labelled as not encrypted.
- **On**: devices get nothing but a page saying HTTPS is not working, until it works.

**Test certificates (Let's Encrypt staging)** is for testing only; browsers do not trust those
certificates.

## The admin panel on the network

**Network & access → Manage Nest from another device** opens the admin panel to your network, for
the owner account only. With HTTPS working, it is served:

- at `https://admin.<your name>` (Automatic names only), and
- at `https://<your name>:8443`.

Without HTTPS it is on port 19083 of this computer's address, not encrypted. The admin panel is
never served in plain HTTP through Caddy.

## When it does not work

The status line under the section says what is wrong. **Check now** re-checks, and **Try again**
restarts it after a failure. Common causes: a wrong token, the provider's site unreachable, or a
router that blocks DNS answers pointing at private addresses (DNS rebinding protection). See
"Troubleshooting".
