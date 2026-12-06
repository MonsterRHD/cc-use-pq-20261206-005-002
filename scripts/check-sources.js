import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function check(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) {
      check(path);
    } else if (item.isFile() && item.name.endsWith('.js')) {
      const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
      if (result.status !== 0) throw new Error('syntax check failed for ' + path);
    }
  }
}

for (const directory of ['src', 'scripts', 'samples', 'tests']) check(directory);
console.log('JavaScript syntax checks passed');
