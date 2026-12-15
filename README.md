# wasmer-agent-sandbox

Local [Wasmer SDK](https://github.com/wasmerio/wasmer-sdk) sandboxes as an execution backend for agent
frameworks, plus a conformance lab that records where the alpha SDK works and where it breaks.

Community project, not affiliated with or endorsed by Wasmer.

## What's here

| Package | What it does |
|---|---|
| [`packages/ai-sdk`](packages/ai-sdk) | Vercel AI SDK sandbox provider (`HarnessV1SandboxProvider`, sessions implement `Experimental_SandboxSession`) |
| [`packages/deepagents`](packages/deepagents) | LangChain Deep Agents backend. Passes `@langchain/sandbox-standard-tests`, 93 of 93 |
| [`packages/core`](packages/core) | `WasmerSandbox`, which both adapters sit on: lifecycle, limits, abort, file I/O, provenance |
| [`examples/agent-demo`](examples/agent-demo) | A live model driving a Python sandbox through the AI SDK adapter |

Guests are bash, Python and Node (Edge.js on QuickJS). They get the files you pass in and nothing
else: no host mounts, no host environment, and networking is off unless you turn it on.

210 tests, 201 of them against real sandboxes. CI runs them nightly on `ubuntu-24.04` and
`windows-2025`, on Node 24.21 and 22.19, pinned to `@wasmer/sdk` 0.19.1, and again against whatever
`@wasmer/sdk@latest` is that night.

Nothing is on npm yet. To try it, clone the repo and run the tests or the demo.

```ts
import { generateText, isStepCount } from 'ai';
import { createWasmerSandbox } from '@owenota1337/wasmer-sandbox-ai-sdk';

const session = await createWasmerSandbox({
  packages: ['python/python@=3.13.20'],
  files: { 'data.csv': 'a,b\n1,2\n' },
}).createSession();

const result = await generateText({
  model,
  tools: { shell }, // runs experimental_sandbox.run({ command })
  experimental_sandbox: session.restricted(),
  system: session.description,
  stopWhen: isStepCount(10),
  prompt: 'Sum column b of data.csv with Python.',
});
```

The whole example, with the `shell` tool, is in the [adapter README](packages/ai-sdk/README.md).

## What the conformance lab has found

Against `@wasmer/sdk` 0.18.0, 0.19.0, 0.19.1 and an unreleased `main` build (ddbd6cd, 2026-11-07), on
Linux and Windows. Each row has a repro and raw results under [`spikes/`](spikes).

| Finding | Where | Status |
|---|---|---|
| `kill()` can stop a worker that holds the allocator lock, and the whole process hangs | [wasmer-sdk#542](https://github.com/wasmerio/wasmer-sdk/issues/542) | Fixed on `main`. Kill-close repro: 0 of 25 CI jobs hung, 8 of 25 on 0.19.1 |
| A guest that never blocks (`while True: pass`) can't be stopped: it keeps a core and `Wasmer.close()` never resolves | [wasmer-sdk#556](https://github.com/wasmerio/wasmer-sdk/issues/556) | Half fixed on `main`. A lone loop stops. One that times out just before another sandbox's command starts [still doesn't](https://github.com/wasmerio/wasmer-sdk/issues/556#issuecomment-6717002985) |
| Closed Edge.js sandboxes keep ~50 MB each (not our issue, we measured it) | [wasmer-sdk#547](https://github.com/wasmerio/wasmer-sdk/issues/547#issuecomment-6717003176) | Fixed on `main`, Linux and Windows: 445–720 MB after 60 sandboxes, 0.8–2.5 GB on 0.19.1 |
| A guest that dies of its own SIGTERM (`kill -TERM $$`) crashes or hangs the host process | [wasmer-sdk#586](https://github.com/wasmerio/wasmer-sdk/issues/586) | Open. 16 of 16 CI jobs on `main` |
| `timeoutMs` fires late while the guest sleeps: 3.1–3.4 s for a 500 ms limit | [wasmer-sdk#539](https://github.com/wasmerio/wasmer-sdk/issues/539) | Open. Core adds a host-side backstop |
| SIGPIPE in a pipeline leaves `Program recieved ... signal` lines in stderr | [wasmer-sdk#540](https://github.com/wasmerio/wasmer-sdk/issues/540) | Fixed in 0.19.0 |
| Python guests need wasm exnref (Node ≥ 22.19), but `engines` says `>=20`. `wasmer/edgejs` needs JSPI and panics the SDK on Node 22 | [wasmer-sdk#541](https://github.com/wasmerio/wasmer-sdk/issues/541) | Open |
| `fs.stat`, `readDir`, `mkdir` and `remove` reject with an error `WasmerError.is()` doesn't recognise | [wasmer-sdk#554](https://github.com/wasmerio/wasmer-sdk/pull/554) (PR) | Open, unreviewed |
| A command's own stdio reports as a terminal when the host captures it, so `python -` with piped stdin opens the REPL | [wasmer-sdk#555](https://github.com/wasmerio/wasmer-sdk/issues/555) | Open. Pipes inside a guest are right since 0.19.0 |
| Node guests lose output that goes into a pipe (`node app.js \| head`, `$(node app.js)`), and piped stdin reads nothing | [wasmer#7092](https://github.com/wasmerio/wasmer/issues/7092), [edgejs#166](https://github.com/wasmerio/edgejs/issues/166) | Open |
| Node 24 dies with a V8 CHECK (`jit_page_->allocations_.erase(addr) == 1`) or SIGSEGV in ~5% of processes that kill a guest and close the client | [nodejs/node#66366](https://github.com/nodejs/node/issues/66366), backport [#66376](https://github.com/nodejs/node/pull/66376) | A V8 bug, fixed upstream but not in 24.x. SDK `main` no longer sets it off: 0 of 10 jobs, 3 of 10 on 0.19.1 |
| `RefCell already borrowed` panic partway through a test file, mostly on Node 22, decided by the order of short commands | [findings](spikes/2026-10-06-sdk-refcell-panic/findings.md) | Not filed: no minimal repro yet |

The `main` results are in [findings](spikes/2026-11-07-sdk-main-ddbd6cd/findings.md). The version
comparison and everything else we've measured is in [PLAN.md](PLAN.md).

## Development

Requires Node 24 (or 22.19+) and pnpm 10.

```bash
pnpm install
pnpm check         # lint, typecheck, unit tests
pnpm test:wasmer   # real Wasmer sandboxes; first run downloads packages into ./.wasmer
```
