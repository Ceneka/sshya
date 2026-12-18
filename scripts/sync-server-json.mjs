#!/usr/bin/env node
// Keeps server.json (MCP Registry metadata) on the same version as package.json.
// Runs from the npm `version` lifecycle, so `npm version patch` updates both files
// in the same commit. `--check` only verifies and exits 1 on a mismatch (used in CI).
import { readFileSync, writeFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const server = JSON.parse(readFileSync('server.json', 'utf8'));
const check = process.argv.includes('--check');

const stale = [];
if (server.version !== pkg.version) stale.push(`version ${server.version}`);
for (const p of server.packages ?? []) {
  if (p.registryType === 'npm' && p.identifier === pkg.name && p.version !== pkg.version) {
    stale.push(`packages[${p.identifier}].version ${p.version}`);
    p.version = pkg.version;
  }
}
server.version = pkg.version;

if (check) {
  if (stale.length) {
    console.error(`server.json is out of sync with package.json ${pkg.version}: ${stale.join(', ')}`);
    console.error('Run `node scripts/sync-server-json.mjs` and commit the result.');
    process.exit(1);
  }
  console.log(`server.json matches package.json ${pkg.version}`);
} else {
  writeFileSync('server.json', `${JSON.stringify(server, null, 2)}\n`);
  console.log(`server.json -> ${pkg.version}`);
}
