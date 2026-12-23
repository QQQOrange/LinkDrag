'use strict';
/**
 * Cross-platform test runner for `node --test`.
 *
 * `node --test test/*.test.js` depends on the shell expanding the glob; cmd.exe
 * (the default on Windows npm scripts) does not expand it.  Spawning Node with
 * the explicit file list behaves the same everywhere.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'test');
const files = fs.readdirSync(dir)
  .filter(name => name.endsWith('.test.js'))
  .sort()
  .map(name => path.join('test', name));

if (!files.length) {
  console.error('No *.test.js files found in test/');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
if (result.error) {
  console.error(result.error && result.error.message ? result.error.message : result.error);
  process.exit(1);
}
process.exit(typeof result.status === 'number' ? result.status : 1);
