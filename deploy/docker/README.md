# Redstart Nest on Linux (Docker)

The Nest server as a container image, for a Linux box you keep running: a
home server, a NAS that runs Docker, an old PC. Everyone on your network uses
it from a browser or the Redstart apps; nobody but the admin ever sees Docker.

> **Alpha.** The images are new (December 2026). They have been run on Ubuntu
> under WSL2 with an RTX 3060 and on a CPU-only Ubuntu Server VM, not yet on a
> wide range of hosts. Don't put it anywhere losing data or exposing a service
> would matter.

## What you need

- **A Linux host, x86-64.** Any distribution that runs Docker: the image brings
  its own system libraries, so Ubuntu 22.04/24.04/26.04, Debian, Fedora and the
  rest are all fine. ARM (Raspberry Pi, Ampere) is not built yet.
- **Docker Engine with the Compose plugin.** Docker Desktop on Windows or macOS
  is not supported: the compose files use host networking, which only works on
  Linux.
- **For an NVIDIA GPU (recommended):** a driver new enough for CUDA 12.8 and the
  [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
  Check with `docker run --rm --gpus all ubuntu nvidia-smi`.
- **No GPU?** The `cpu` image works, slowly: pick a small model (around 4B
  parameters), and expect the first reply of each new chat to take minutes,
  because the assistant's instructions and tool definitions are about 6,500
  tokens on their own.
- **Disk:** the `cuda` image is about 3 GB (most of it NVIDIA's CUDA libraries),
  the `cpu` image about 1 GB, plus your models.

## Start it

```bash
mkdir redstart && cd redstart
curl -fLO https://raw.githubusercontent.com/ImDeadWeight/redstart-project/main/deploy/docker/compose.yml
docker compose up -d
docker compose logs nest
```

No GPU: download `compose.cpu.yml` instead and add `-f compose.cpu.yml` to
every `docker compose` command.

The log shows the **setup code** once, on the first start:

```
Redstart Nest setup code: XXXXX-XXXXX-XXXXX-XXXXX
```

It is also stored in the data volume at `/data/config/bootstrap-token.txt`
(`docker compose exec nest cat /data/config/bootstrap-token.txt`). It is the
key to the Owner account: whoever has it can create or reset the Owner.

## Open the admin page

The admin page listens on the server itself only (`127.0.0.1:19083`), on
purpose. From another computer, tunnel to it over SSH:

```bash
ssh -L 19083:127.0.0.1:19083 you@your-server
```

then open **http://localhost:19083**, enter the setup code, and create the
Owner account. (With a desktop and browser on the server itself, just open
that address there.)

Then, in the admin page:

1. **Model → Hugging Face:** search for a model and download a GGUF file, or
   mount a folder you already have (below).
2. **Network & access → Everyone on my network**, so other devices can reach it.
3. **Start Server.** Set **Context** to at least 8192, and 16384 if memory
   allows: the assistant's own instructions take about 6,500 tokens, and a
   smaller context fails every message.
4. **People & access:** create accounts for the people who will use it.

The chat is then at `http://<server-ip>:19080`, or over HTTPS (next section).

## HTTPS

**Network & access → Secure address** gets a real Let's Encrypt certificate
for a name that points at the server's private LAN address. Nothing is opened
to the internet; validation is by DNS.

- **Automatic** gives this install its own `<id>.nest.redstartdevelopment.com`
  name from Redstart's name service. It also serves the admin page at
  `https://admin.<id>.nest.redstartdevelopment.com` once remote administration is
  turned on.
- **My own name** uses your own DuckDNS or deSEC account instead, if you'd
  rather not depend on Redstart's service. What each option sends where is in
  [docs/security.md](../../docs/security.md).

HTTPS starts once a model is running with **Everyone on my network** on.

**Ports.** Nest's bundled Caddy takes **443** and **80** on the host. If
another reverse proxy already owns them, HTTPS will not start; a
"bring your own proxy" setup for that case is not documented yet. If the host
runs a firewall, allow: `443/tcp`, `80/tcp` (redirects), `19080/tcp` (plain
HTTP chat, while HTTPS is off), `8765/tcp` (Twig discovery), `8444/tcp`
(artifacts over HTTPS) and `8443/tcp` if you turn on remote administration. On
Ubuntu with ufw:

```bash
sudo ufw allow 443/tcp && sudo ufw allow 80/tcp && sudo ufw allow 19080/tcp && sudo ufw allow 8765/tcp && sudo ufw allow 8444/tcp
```

Unlike the Windows app, Nest does not change the host's firewall itself.

## Models you already have

Uncomment the `/models` line in the compose file, point it at your folder, run
`docker compose up -d` again, then choose `/models` as the models folder on the
Model page. The container runs as uid 10001; a read-only mount works as long as
that user can read the files.

## Everyday use

| To | Run |
|---|---|
| See the log | `docker compose logs -f nest` |
| Stop it | `docker compose stop` |
| Start it again | `docker compose start` |
| Update | `docker compose pull && docker compose up -d` |

**"Shut down" in the admin page restarts the server** in this setup: the
compose file's `restart: unless-stopped` starts it again (that is also what
brings it back after a reboot). Use `docker compose stop`.

## Your data

Everything lives in the `redstart-data` volume, mounted at `/data`:

- `/data/config`: accounts, settings, conversations, logs, the setup code, the
  secret key that encrypts stored credentials, and Caddy's certificates and
  their private key.
- `/data/data`: models, files and the other folders the assistant's tools work in.

To back it up while it is stopped:

```bash
docker compose stop
docker run --rm -v redstart_redstart-data:/data -v "$PWD":/backup ubuntu tar czf /backup/redstart-backup.tgz /data
docker compose start
```

(`redstart_` is the compose project name, the folder you ran it from; check
with `docker volume ls`.) The backup contains the secret key and the TLS
private key, so store it like a password.

## Image generation

The image-generation runtime Nest downloads on Linux talks to the GPU through
**Vulkan**. On a Linux host with an NVIDIA driver, the Container Toolkit should
provide NVIDIA's Vulkan driver to the container (the image asks for the
`graphics` capability), but this has **not been verified yet**. It does not
work under WSL2, which has no NVIDIA Vulkan driver.

## Check what you're running

Each image published by a release carries a build provenance attestation from
this repository's release workflow:

```bash
gh attestation verify oci://ghcr.io/imdeadweight/redstart-nest:cuda --repo ImDeadWeight/redstart-project
```

## Build it yourself

From the repository root:

```bash
docker build -f deploy/docker/Dockerfile -t redstart-nest:cpu .
docker build -f deploy/docker/Dockerfile --build-arg VARIANT=cuda -t redstart-nest:cuda .
```

Then change the `image:` line in the compose file to your tag.

## Trying it under WSL2

It works (this is how the CUDA image was tested), with two WSL settings in
`%UserProfile%\.wslconfig`: `networkingMode=mirrored` under `[wsl2]`, so the
container sees your PC's real LAN address, and `vmIdleTimeout=-1` under
`[wsl2]` plus `instanceIdleTimeout=-1` under `[general]`, or WSL shuts its VM
down (and the container with it) about 30 seconds after the last terminal
closes. Other devices also need Hyper-V firewall rules for WSL. Quit the
Windows Redstart Nest first: both use the same ports.
