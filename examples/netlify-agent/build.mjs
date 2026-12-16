// Builds the function into dist/: the handler bundled with the core package inlined, and
// @wasmer/sdk with its dependencies copied into a real dist/node_modules.
//
// Why not let Netlify bundle it: its bundler recreates pnpm's workspace link as a symlink (EPERM on
// Windows), and for registry packages it packs the files from pnpm's store but not the link that
// makes `@wasmer/sdk` resolvable, so the deployed function dies with ERR_MODULE_NOT_FOUND. The SDK
// can't be inlined either: it loads its worker scripts and .wasm from its own package directory.
import { cp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
const EXTERNAL = ['@wasmer/sdk'];

await rm(dist, { recursive: true, force: true });
await build({
  entryPoints: [join(root, 'src/run.mts')],
  outfile: join(dist, 'functions/run.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: EXTERNAL,
  conditions: ['wasmer-agent-sandbox-source'],
});

/** The directory of `name` as seen from `from`, following node's node_modules lookup. */
async function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    try {
      return await realpath(join(dir, 'node_modules', name));
    } catch {
      if (dirname(dir) === dir) throw new Error(`Cannot find ${name} from ${from}`);
    }
  }
}

const copied = new Map();
async function copyWithDependencies(name, from) {
  const source = await locate(name, from);
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const seen = copied.get(name);
  if (seen !== undefined) {
    if (seen !== manifest.version)
      throw new Error(`${name} is needed at both ${seen} and ${manifest.version}`);
    return;
  }
  copied.set(name, manifest.version);
  const target = join(dist, 'node_modules', name);
  await mkdir(dirname(target), { recursive: true });
  // pnpm keeps a package's own dependencies beside it, not inside it, so a nested node_modules
  // here holds only links and is skipped.
  await cp(source, target, {
    recursive: true,
    filter: (path) => !path.slice(source.length).split(/[\\/]/).includes('node_modules'),
  });
  for (const dependency of Object.keys(manifest.dependencies ?? {}))
    await copyWithDependencies(dependency, source);
}

for (const name of EXTERNAL) await copyWithDependencies(name, root);
console.log(
  `dist/node_modules: ${[...copied].map(([name, version]) => `${name}@${version}`).join(', ')}`,
);
