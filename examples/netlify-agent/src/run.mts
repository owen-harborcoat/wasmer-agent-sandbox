// Spike: does a Wasmer SDK sandbox start inside a Netlify Function, and what does it cost?
// One Python sandbox per request, networking off, one command with a deadline well under the
// function's 60 s limit. Returns the output with timings, memory and provenance. No model, no keys.
import { createHash, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectProvenance, WasmerSandbox } from '@owenota1337/wasmer-sandbox-core';
import { Wasmer } from '@wasmer/sdk/node';

export const config = { path: '/api/run' };

const PYTHON_PACKAGE = 'python/python@=3.13.20';
const DEFAULT_COMMAND =
  'python -c "import sys; print(sys.version); print(sum(i * i for i in range(10**6)))"';
const COMMAND_TIMEOUT_MS = 15_000;
const OUTPUT_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 2000;

// A function's working directory is read-only once deployed; the temp directory is the writable
// place. It lasts as long as the instance does, so a new instance downloads the packages again.
const CACHE_DIRECTORY = join(tmpdir(), 'wasmer-netlify-spike');

// Deployed, one client lives as long as the instance, so warm requests reuse its workers and
// in-memory packages. The local dev server runs every request in a fresh context that never sees
// the previous client, so there the client is closed with the request: left open, each call
// leaves about 300 MB of SDK workers behind in the dev server.
const LOCAL = process.env.NETLIFY_DEV === 'true' || process.env.NETLIFY_LOCAL === 'true';
const state = { loadedAt: Date.now(), client: undefined as Wasmer | undefined, invocations: 0 };

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
  const started = performance.now();
  const invocation = ++state.invocations;
  const timings: Record<string, number> = {};
  const clientReused = state.client !== undefined;
  let sandbox: WasmerSandbox | undefined;
  let stage = 'command';
  try {
    const command = await commandFor(request);
    if (command instanceof Response) return command;

    stage = 'client';
    let mark = performance.now();
    state.client ??= new Wasmer({ cache: { directory: CACHE_DIRECTORY } });
    timings.clientMs = lap(mark);

    stage = 'create';
    mark = performance.now();
    sandbox = await WasmerSandbox.create({
      wasmer: state.client,
      packages: [PYTHON_PACKAGE],
      limits: { timeoutMs: COMMAND_TIMEOUT_MS, outputBytes: OUTPUT_BYTES },
    });
    timings.createMs = lap(mark);

    stage = 'exec';
    mark = performance.now();
    const result = await sandbox.exec(command);
    timings.execMs = lap(mark);

    stage = 'close';
    mark = performance.now();
    await sandbox.close();
    if (LOCAL) await releaseClient();
    timings.closeMs = lap(mark);
    timings.totalMs = lap(started);

    return json(200, {
      ok: true,
      command,
      result,
      timings,
      ...(await report(invocation, clientReused)),
      sandbox: sandbox.provenance,
    });
  } catch (error) {
    timings.totalMs = lap(started);
    // Deployed, the client stays: with SDK 0.19.1 a kill with no live client can stall the process (#542).
    await sandbox?.close().catch(() => {});
    if (LOCAL) await releaseClient().catch(() => {});
    return json(500, {
      ok: false,
      stage,
      error: describe(error),
      timings,
      ...(await report(invocation, clientReused)),
    });
  }
}

async function releaseClient(): Promise<void> {
  const client = state.client;
  state.client = undefined;
  await client?.close();
}

/**
 * The request's command, if the caller may choose one. Deployed without `SPIKE_TOKEN` the function
 * only ever runs its built-in command, so a public URL is not an open "run anything" endpoint.
 */
async function commandFor(request: Request): Promise<string | Response> {
  const text = await request.text();
  let requested: unknown;
  if (text.trim() !== '') {
    try {
      requested = (JSON.parse(text) as { command?: unknown }).command;
    } catch {
      return json(400, { ok: false, error: 'Body must be JSON: {"command": "..."}' });
    }
  }
  if (requested === undefined) return DEFAULT_COMMAND;
  if (typeof requested !== 'string' || requested.length > MAX_COMMAND_LENGTH)
    return json(400, {
      ok: false,
      error: `command must be a string of at most ${MAX_COMMAND_LENGTH} characters`,
    });

  const token = process.env.SPIKE_TOKEN;
  if (token) {
    if (!sameText(request.headers.get('authorization') ?? '', `Bearer ${token}`))
      return json(401, { ok: false, error: 'Bad or missing bearer token' });
  } else if (!LOCAL) {
    return json(403, { ok: false, error: 'Custom commands need SPIKE_TOKEN set on the site' });
  }
  return requested;
}

async function report(invocation: number, clientReused: boolean) {
  const memory = process.memoryUsage();
  return {
    invocation,
    clientReused,
    instanceAgeMs: Date.now() - state.loadedAt,
    memory: {
      rssMb: mb(memory.rss),
      heapUsedMb: mb(memory.heapUsed),
      externalMb: mb(memory.external),
    },
    provenance: await collectProvenance().catch((error: unknown) => ({ error: describe(error) })),
    host: {
      executionEnv: process.env.AWS_EXECUTION_ENV ?? null,
      memoryLimitMb: Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE) || null,
      region: process.env.AWS_REGION ?? null,
      cacheDirectory: CACHE_DIRECTORY,
    },
  };
}

function describe(error: unknown) {
  if (!(error instanceof Error)) return { message: String(error) };
  const code = (error as { code?: unknown }).code;
  return {
    name: error.name,
    message: error.message,
    ...(code !== undefined ? { code } : {}),
    stack: error.stack?.split('\n').slice(0, 8).join('\n'),
  };
}

/** Constant-time comparison; hashing first makes the lengths equal. */
function sameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function lap(since: number): number {
  return Math.round(performance.now() - since);
}

function mb(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
