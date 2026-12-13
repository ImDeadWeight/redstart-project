# Third-party notices

Redstart is distributed under the GNU Affero General Public License, version 3
(`AGPL-3.0-only`, see [`LICENSE`](LICENSE)). Releases up to and including
`1.0.0-alpha.12` were distributed under the MIT License. The third-party
licenses below are compatible with that:

- The permissive licenses (MIT, Apache-2.0, BSD, ISC and the rest) allow their
  code inside a copyleft work. Those files keep their own notices, recorded
  here.
- MPL-2.0 is file-level copyleft and names the GPL family as compatible.
- The CUDA runtime DLLs are loaded only by `llama-server.exe`, a separate
  MIT-licensed program that Redstart runs as its own process and talks to over
  HTTP. They ship *alongside* Redstart, an "aggregate" in AGPL section 5's
  terms, and aren't combined with it.
- The Visual C++ runtime is a component of the compiler, which AGPL section 1
  treats as a System Library, outside the Corresponding Source.

The installers ship
third-party software alongside it. This file records what that software is and
under what terms, as those licenses require.

Two categories matter, and they are kept separate because they arrive by
different routes and are verified differently:

1. **Bundled native binaries**: copied into the installer (by
   `scripts/stage-shell-bundle.mjs` for Nest, `electron-builder.json` for Twig)
   from paths that are *not* in this repository. These
   are the ones a reader cannot verify from a clone, so they are enumerated
   here explicitly.
2. **npm dependencies** — resolved from `package-lock.json` and packaged into the install
   (`resources/app/node_modules` for Nest, `app.asar` for Twig). These are machine-enumerable; the summary and generation command
   are below.

---

## 1. Bundled native binaries

### llama-server and its runtime libraries

Redstart Nest bundles `llama-server.exe` and its accompanying runtime DLLs on
Windows, and `llama-server` with its `lib*.dylib` set on macOS, from
**llama.cpp**, together with llama.cpp's memory planner `llama-fit-params`
(and its `-impl` library) from the same archive. Released installers carry the project's own prebuilt release
binaries (currently `b13002`: `bin-win-cuda-12.4-x64` with its
`cudart-llama-bin-win-cuda-12.4-x64` runtime archive, and `bin-macos-arm64`),
downloaded and SHA-256-verified by
[`.github/workflows/release.yml`](.github/workflows/release.yml) rather than
compiled by this project.

- Project: llama.cpp — <https://github.com/ggml-org/llama.cpp>
- License: MIT
- Copyright (c) 2023-2026 The ggml authors

Verified against the `LICENSE` file inside the `b13002` macOS release
archive.

Nest can also run a llama-server the user points it at (Settings → System),
such as a TurboQuant+ build (<https://github.com/TheTom/llama-cpp-turboquant>,
MIT). That binary is the user's own and is not distributed with Redstart.

These binaries are **not committed to this repository** — the
`redstart-nest/llama-cpp/` tree and `redstart-nest/deps/` are
git-ignored and assembled at build time (see
[docs/development.md](docs/development.md)). They are present only in built
installers.

The MIT license text applying to the above:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

### BoringSSL (compiled into llama-server)

llama.cpp's release builds compile **BoringSSL** in statically
(`-DLLAMA_BUILD_BORINGSSL=ON` in llama.cpp's release workflow); llama-server
uses it for HTTPS when it downloads a model itself, which Nest never asks it
to do. No separate SSL library ships on either platform. (The TurboQuant+
build this replaced linked Homebrew's OpenSSL on macOS, which the installer
then had to carry; it no longer does.)

- Project: BoringSSL — <https://boringssl.googlesource.com/boringssl>
- License: Apache License, Version 2.0 (with some files under the
  ISC and OpenSSL/SSLeay licenses it inherits from OpenSSL) —
  <https://boringssl.googlesource.com/boringssl/+/HEAD/LICENSE>
- Copyright the BoringSSL authors and The OpenSSL Project Authors

<!-- VERIFY BEFORE PUBLISHING: read BoringSSL's LICENSE at the revision
     llama.cpp b13002 pins (vendor/ or its CMake FetchContent) and confirm the
     license list above; carry its full text into licenses/ if required. -->

### LLVM OpenMP runtime (Windows only)

The Windows installer bundles `libomp.dll` ("LLVM\* OpenMP\* Runtime
Library", per its own version resources), which llama.cpp's Windows release
build links for its CPU backends in place of MSVC's `VCOMP140.DLL`. Copied
unmodified from the release archive.

- Project: LLVM OpenMP — <https://github.com/llvm/llvm-project/tree/main/openmp>
- License: Apache License, Version 2.0 with LLVM Exceptions —
  <https://llvm.org/LICENSE.txt>
- Copyright the LLVM Project contributors

### Caddy (the TLS front door) and its DNS plugins

Redstart Nest bundles `caddy.exe` (Windows) / `caddy` (macOS) in `bin/`, beside
llama-server. Nest runs it as a separate process to serve the chat UI over
HTTPS on the LAN; Caddy obtains and renews the certificate itself. It is built
by this project from pinned upstream sources by
[`.github/workflows/caddy.yml`](.github/workflows/caddy.yml) and published as
the release `caddy-redstart-<version>-<n>`. Each binary there has a `.json`
beside it listing every Go module compiled into it, with versions and go.sum
hashes. [`redstart-nest/scripts/fetch-caddy.mjs`](redstart-nest/scripts/fetch-caddy.mjs)
pins the build by SHA-256.

| Component | Version | License | Source |
|---|---|---|---|
| Caddy | v2.11.9 | Apache-2.0 | <https://github.com/caddyserver/caddy> |
| caddy-dns/desec | v1.1.0 | MIT | <https://github.com/caddy-dns/desec> |
| caddy-dns/acmedns | v0.7.0 | MIT | <https://github.com/caddy-dns/acmedns> |
| `dns.providers.duckdns` | this repository | AGPL-3.0-only | [`infra/caddy-dns-duckdns/`](infra/caddy-dns-duckdns/) |
| libdns/libdns, libdns/desec, libdns/acmedns, libdns/duckdns | v1.1.1, v1.1.0, v0.5.0, v0.3.0 | MIT | <https://github.com/libdns> |

- Caddy: Copyright 2015 Matthew Holt and The Caddy Authors. Licensed under the
  Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).
- The DuckDNS module is Redstart's own, a thin wrapper over the MIT-licensed
  `libdns/duckdns`. The community `caddy-dns/duckdns` plugin publishes no
  license, so it is not used.
- **Every Go module compiled into the binary** (about 170, almost all
  MIT/BSD/Apache-2.0) has its license files collected by
  [`redstart-nest/scripts/caddy-notices.mjs`](redstart-nest/scripts/caddy-notices.mjs)
  at build time. They ship as `licenses/caddy-NOTICES.txt` in the installer.
  The build fails if any module carries no license file.

These binaries are not committed to this repository: `redstart-nest/deps/` is
git-ignored.

### elevate.exe

Bundled at the installer root and used to create Windows Firewall inbound rules
when a headless `nestd` enables network mode, so UAC prompts once per rule
rather than repeatedly. Under the desktop app the app elevates itself instead,
so the prompt names Redstart Nest.

Identified from the shipped binary's own version resource
(`redstart-nest/deps/windows/elevate.exe`: CompanyName "Johannes Passing",
ProductName "Elevate Application", Copyright "(C) 2007") and matched to its
upstream source:

- Origin: <https://github.com/jpassing/elevate>
- Author: Johannes Passing
- License: MIT, per the repository's `LICENSE.md`

Copyright line (the repository's `LICENSE.md` leaves both fields blank, so the
year is taken from the binary's own compiled resource above):

> Copyright (c) 2007 Johannes Passing

**Noted for the record, not a blocker:** the individual source files
(`Elevate/main.c`, `Elevate/stdafx.h`) carry a leftover LGPL 2.1+ header
comment that was never updated. `LICENSE.md` and those source files were added
in the same initial commit (2013-10-19), so this reads as boilerplate the
author carried over and didn't edit, not a later relicense — the repository's
top-level `LICENSE.md` is treated as authoritative here, consistent with
standard practice. If this is ever challenged, the fallback position is to
treat `elevate.exe` as LGPL 2.1+ and satisfy that license's terms instead.

The MIT license text applying to the above:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

### NVIDIA CUDA runtime (cuBLAS)

The Windows installer bundles `cublas64_12.dll`, `cublasLt64_12.dll` and
`cudart64_12.dll` for GPU-accelerated inference — shipped in llama.cpp's
`cudart-llama-bin-win-cuda-12.4-x64` release archive, and copied from it
unmodified.
Identified from the binaries' own version resources: CompanyName "NVIDIA
Corporation"; "NVIDIA CUDA BLAS Library, Version 12.4.5" and "NVIDIA CUDA BLAS
Light Library, Version 12.4.5" (Copyright "NVIDIA Corporation 2010 - 2024");
"NVIDIA CUDA Runtime, Version 12.4.127" (Copyright "NVIDIA Corporation 1993 -
2021"). The macOS build uses Metal, a system framework, and bundles nothing
from NVIDIA.

**This is NOT MIT.** These are redistributable components of the CUDA Toolkit,
governed by the NVIDIA CUDA Toolkit End User License Agreement, Attachment A
(cuBLAS and the CUDA Runtime are both explicitly listed there as
redistributable):

- License: NVIDIA CUDA Toolkit EULA, Attachment A —
  <https://docs.nvidia.com/cuda/eula/index.html>
- Copyright (c) 1993-2024 NVIDIA Corporation

Obligations that attach to redistributing these files, per that agreement:

- NVIDIA's copyright and proprietary notices must not be removed from the
  files.
- No reverse engineering, decompiling, or disassembling the SDK or copies of
  it.
- The application redistributing these files must have material additional
  functionality beyond the redistributed component itself (Redstart's own
  inference stack, gateway, and UI satisfy this).
- Downstream users must be bound by terms no less restrictive than NVIDIA's
  agreement — Redstart's own AGPL-3.0 license does not grant any rights
  to these specific files, so this file's notice is what carries that
  obligation forward.

<!-- VERIFY BEFORE PUBLISHING: confirm the CUDA 12.4 Toolkit EULA has
     unchanged Attachment A terms against the URL above — NVIDIA revises the
     EULA per toolkit release, and the canonical URL always reflects the
     current one, not necessarily the one that shipped with 12.4. Pull the
     EULA.txt that ships inside the 12.4 toolkit installer and compare. -->

### Microsoft Visual C++ Runtime

`redstart-nest/deps/windows/` also bundles `MSVCP140.dll`,
`VCRUNTIME140.dll`, and `VCRUNTIME140_1.dll` (version 14.50.35719.0, per their
own version resources) — the Visual C++ 2015-2022 Redistributable runtime,
required by the native binaries built with MSVC.

- License: Microsoft Visual C++ Runtime license terms —
  <https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/>
- Copyright © Microsoft Corporation. All rights reserved.

These are Microsoft's standard redistributable runtime components — the same
files nearly every native Windows application built with MSVC ships alongside
itself — distributed unmodified, which is the ordinary case the redistributable
license terms are written for.

### Electron and Chromium

Redstart Nest and Redstart Twig are Electron applications; the installers
include the Electron runtime, which embeds Chromium and Node.js.

- Electron — MIT, Copyright (c) Electron contributors and Copyright (c) 2013-2020 GitHub Inc.
- Chromium — BSD-3-Clause and others, Copyright (c) The Chromium Authors
- Node.js — MIT, Copyright Node.js contributors

Electron ships its own `LICENSES.chromium.html` covering the full Chromium
dependency set. `electron-builder` places it in the packaged output; it should
remain there and must not be pruned.

---

## 2. npm dependencies

The packaged application includes the non-development dependency tree resolved
by `redstart-nest/package-lock.json` — **403 packages** as of the current
lockfile.

License distribution:

| License | Packages |
|---|---|
| MIT | 320 |
| ISC | 38 |
| BSD-2-Clause | 17 |
| BlueOak-1.0.0 | 6 |
| BSD-3-Clause | 6 |
| Apache-2.0 | 5 |
| MIT/X11 | 2 |
| (MIT OR GPL-3.0-or-later) | 1 |
| (MIT AND Zlib) | 1 |
| Python-2.0 | 1 |
| Unlicense | 1 |
| 0BSD | 1 |
| BSD (unversioned) | 1 |
| Stated in package LICENSE file | 1 |
| Not stated in package metadata | 2 |

All are permissive. `jszip` is dual-licensed MIT or GPL-3.0-or-later; **MIT is
the license elected here.** No package in the shipped tree is copyleft-only.

### Direct runtime dependencies

Taken from `redstart-nest/package.json` `dependencies` and the installed versions
on 2026-11-10. This table is maintained by hand; the generated appendix below is
the authority for the full tree.

| Package | Version | License |
|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT |
| `@modelcontextprotocol/server-filesystem` | 2.2.0 | MIT (stated in the package README; its package.json says "SEE LICENSE IN LICENSE", but the 2.2.0 tarball ships no LICENSE file) |
| `@mozilla/readability` | 0.6.0 | Apache-2.0 |
| `@tauri-apps/api` | 2.12.4 | Apache-2.0 OR MIT |
| `@types/qrcode` | 1.5.6 | MIT |
| `docx` | 9.15.3 | MIT |
| `exceljs` | 4.4.0 | MIT |
| `linkedom` | 0.18.15 | ISC |
| `mammoth` | 1.13.0 | BSD-2-Clause |
| `pdf-parse` | 2.4.5 | Apache-2.0 |
| `pdfkit` | 0.20.2 | MIT |
| `pg` | 8.23.1 | MIT |
| `qrcode` | 1.5.4 | MIT |
| `react` | 19.3.1 | MIT |
| `react-dom` | 19.3.1 | MIT |
| `sql.js` | 1.16.0 | MIT |

### Apache-2.0 packages

Apache-2.0 requires that any `NOTICE` file distributed with a work be
reproduced. Where an Apache-2.0 dependency ships a `NOTICE`, its contents are
included in the generated appendix described below rather than restated here.

### Full attribution appendix

Enumerating 403 packages by hand guarantees drift. Generate the complete list —
package, version, license, copyright holder, and full license text — as part of
the release process:

```bash
npx license-checker-rseidelsohn \
  --production \
  --relativeLicensePath \
  --files licenses/npm \
  --out licenses/npm-licenses.json
```

The generated `licenses/` folder is included in the installer: through
`electron-builder.json`'s `extraResources` for the Electron builds, and
through `scripts/stage-shell-bundle.mjs` for the Windows Tauri installer.

The Windows desktop shell (`redstart-nest/shell`) is a Rust binary compiled
from crates.io crates. `tooling/rust-licenses.mjs` writes
`licenses/rust-licenses.json`: every crate compiled into it for
`x86_64-pc-windows-msvc`, with its version, its SPDX licence expression and
its repository. At the time of writing that is 287 crates, all under
permissive licences (MIT, Apache-2.0, BSD, Zlib, ISC, Unicode-3.0,
Unlicense), apart from five under MPL-2.0. MPL-2.0 is file-level copyleft:
those files are unmodified and their source is published on crates.io at
the listed version. Node.js itself (MIT) ships its own `LICENSE` beside
`resources/node/node.exe`.

---

## 3. Source code adapted from other projects

### Chat UI (llama.cpp web UI)

[`chat-ui/`](chat-ui/) began as a fork of
the llama.cpp server's web UI and has been heavily modified since. The code
taken from upstream remains under its MIT license. Redstart's changes and
additions to it are under AGPL-3.0, like the rest of Redstart.

- Upstream project: llama.cpp —
  <https://github.com/ggerganov/llama.cpp> (`tools/server/webui`, formerly
  `examples/server/webui`)
- License: MIT
- Copyright (c) 2023-2026 The ggml authors

The MIT license text applying to the above:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

### Libraries compiled into the chat UI

The chat UI's build compiles code from its own npm dependencies into
`chat-ui/`, which both Nest and Twig ship. These are all MIT, under the same
license text quoted above:

- Svelte / SvelteKit — Copyright (c) 2016-2023 Svelte contributors —
  <https://github.com/sveltejs/svelte>
- Tailwind CSS — Copyright (c) Tailwind Labs, Inc. —
  <https://github.com/tailwindlabs/tailwindcss>
- Vite — Copyright (c) 2019-present, VoidZero Inc. and Vite contributors —
  <https://github.com/vitejs/vite>

**Known gap:** this list was carried over by hand from Twig's old
`LICENSE.txt` and isn't complete. The npm appendix in section 2 is generated
from Nest's `package.json` only, so the chat UI's other runtime dependencies
aren't enumerated anywhere. Closing this means running `license:gen` against
`chat-ui` as well and shipping its output in `licenses/`.

---

## 4. Downloaded at runtime, not shipped

Not in the installer, so not covered by the release checklist below, but
fetched by Nest on request and run on your machine:

- **stable-diffusion.cpp** (`sd-cli` and its libraries, the image engine
  behind `generate_image`): MIT, Copyright (c) 2023 leejet. One pinned
  release from github.com/leejet/stable-diffusion.cpp, each zip checked against
  a SHA-256 in `redstart-nest/daemon/sd-runtime.mjs`. Its own licence text
  (`stable-diffusion.cpp.txt`) and ggml's (`ggml.txt`) are unpacked with it.
  The Windows CUDA build includes NVIDIA's CUDA runtime (`cudart64_12.dll`,
  `cublas64_12.dll`, `cublasLt64_12.dll`) under the NVIDIA CUDA Toolkit EULA,
  as redistributed by that project.
- **Image models** you choose on Hugging Face carry their own licences
  (FLUX.1 schnell: Apache-2.0; FLUX.1 dev: non-commercial; SDXL: CreativeML
  OpenRAIL++-M). The launcher shows each repo's licence before download. The
  FLUX family's shared files (CLIP-L, T5-XXL, the FLUX VAE) are Apache-2.0.

---

## Verifying this file is accurate

Attribution that lives only in the repository does not satisfy a distribution
requirement — the notices have to be *in the artifact*. Add to the release
checklist:

- [ ] `LICENSE.txt` (the AGPL text), `THIRD-PARTY-NOTICES.md`, `TRADEMARKS.md`
      and `licenses/` are present in
      the installed application directory after running the installer.
- [ ] The npm license appendix was regenerated against the current lockfile,
      not carried over from a previous release.
- [ ] `licenses/rust-licenses.json` was regenerated against the shell's
      current `Cargo.lock`, and any new licence outside the list above has been
      looked at.
- [ ] Every bundled native binary in `bin/` has an entry in section 1 above.
      A DLL that appears in the build output with no entry here is a blocker,
      not a footnote.
- [ ] Electron's `LICENSES.chromium.html` survived packaging.
- [ ] The NVIDIA CUDA EULA URL in the cuBLAS entry above still matches the
      EULA shipped inside the CUDA Toolkit installer actually used to build
      the current `cublas64_*.dll` / `cublasLt64_*.dll` / `cudart64_*.dll`.
      When the `LLAMA_TAG` pin in `.github/workflows/release.yml` moves, re-read
      the version resources above — a new llama.cpp release can change the
      CUDA major version, and with it these file names.

---

*Corrections welcome. If you believe your work is included here without proper
attribution, please open an issue or use the contact route in
[SECURITY.md](SECURITY.md) and it will be fixed.*
