# Wasmer sandbox in a Netlify Function (spike)

One function, `POST /api/run`. It creates a Python sandbox with networking off, runs one command
with a 15 s deadline, and returns the output with timings, memory and provenance. No model and no
keys. The question was whether `@wasmer/sdk` starts inside a Netlify Function at all, and what a
cold start costs.

**It works.** Getting it packaged took longer than getting it to run.

## Deployed: Netlify Functions (AWS Lambda)

Draft deploy, 2026-12-15. SDK 0.19.1, Node 22.24.0 (`AWS_Lambda_nodejs22.x`), Amazon Linux 2 microVM
x64, us-east-2, 1024 MB (the default), cache in `/tmp`. Command: `python -c` summing a million
squares. 12 requests, all HTTP 200.

| | new instance (4 samples) | warm instance (8 samples) |
|---|---|---|
| sandbox create | 4581–4880 ms | 0–47 ms |
| command | 4492–4652 ms | 1602–2321 ms |
| function total | 9141–9479 ms | 1611–2356 ms |
| packages downloaded | 61.7 MB | 0 |
| RSS afterwards | 534–556 MB | 519–727 MB |

- A new instance downloads all 61.7 MB of packages (bash, coreutils, Python) before it can do
  anything, and its first command is about 2.5× slower than later ones. Three of the four new
  instances came from sending four requests at once: each concurrent request got its own instance
  and paid the whole cold start. The first curl took 10.7 s end to end.
- Warm, the client and its packages are reused and creating a sandbox is effectively free.
- Memory is the tight one: 519–727 MB RSS against a 1024 MB limit, for one small Python sandbox at a
  time. RSS crept up over consecutive requests on one instance (519 → 610 MB over six, 727 MB on the
  eighth). Not run long enough to say whether it levels off.
- The function got Node 22, not the `nodejs24.x` that `netlify.toml` asks for through
  `AWS_LAMBDA_JS_RUNTIME`. 22.24 is new enough for Python guests (they need 22.19), so nothing broke,
  but the pin didn't take. Not chased yet.
- Not tested deployed: the timeout path (custom commands are off without a token, see below),
  anything over 60 s, more than one sandbox per request, Node guests.

## Local: `netlify functions:serve`

SDK 0.19.1, Node 24.21.0, Windows 11, netlify-cli 24.10.0, same day.

| | |
|---|---|
| First request, empty cache | create 6161 ms, 61.7 MB downloaded |
| Later requests, packages on disk | create 423–880 ms, command 990–1774 ms |
| `sleep 30` against the 15 s deadline | stopped at 15.4 s, exit 137, `reason: timeout` |
| RSS after one request | ~625 MB |

## What got in the way

All of it was packaging, on Windows, with pnpm workspaces. None of it was the SDK.

1. **Workspace package.** Netlify's bundler recreates the pnpm link to `packages/core` as a symlink,
   which Windows refuses: `EPERM: operation not permitted, symlink`. Fixed by bundling core into the
   handler with esbuild.
2. **The SDK itself.** With `@wasmer/sdk` left external, the zip contained the SDK's files under
   `node_modules/.pnpm/…` but not the link that makes `@wasmer/sdk` resolvable, so the deployed
   function died at import with `ERR_MODULE_NOT_FOUND`. The deploy reported success. The SDK can't be
   inlined (it loads its worker scripts and `.wasm` from its own package directory), so `build.mjs`
   copies it and its dependencies into a real `dist/node_modules` and `included_files` ships that.
3. **Monorepo paths in the CLI.** Run from the package directory, `netlify deploy` wrote the function
   zip to `examples/netlify-agent/examples/netlify-agent/.netlify` and deployed a site with no
   functions, again reporting success (`POST /api/run` answered "Bad request, missing form"). Run from
   the repo root with `--filter`, `publish` and `functions.directory` from `netlify.toml` resolve
   against the repo root, while `--functions` on the command line resolves against the package. The
   command below is the combination that works.
4. **Dev server memory.** It runs every request in a fresh context, so a module-level client is never
   reused, and each call left ~300 MB behind (625 → 2439 MB over eight requests). Locally the
   function closes its client per request; deployed it keeps it for the life of the instance.
5. **Cache directory.** The SDK defaults to `.wasmer` under the working directory, which is
   read-only on Lambda. The function points it at the temp directory.

## Run it

Needs Node 24 or 22.19+.

```bash
pnpm install
pnpm --filter netlify-agent build

# local
cd examples/netlify-agent && netlify functions:serve --offline
curl -X POST http://localhost:9999/api/run

# draft deploy, from the repo root
netlify deploy --filter netlify-agent --dir examples/netlify-agent/public --functions dist/functions
```

A custom command goes in the body: `{"command": "python -c 'print(1)'"}`. Deployed, that needs
`SPIKE_TOKEN` set on the site and sent as a bearer token. Without it the function runs its built-in
command and answers 403 to anything else, so the URL isn't an open "run anything" endpoint.

Community project, not affiliated with Wasmer or Netlify.
