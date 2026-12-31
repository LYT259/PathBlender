import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

const base = 'http://127.0.0.1:4173/';
const server = spawn(process.execPath, ['scripts/serve-dist.mjs', '4173'], { stdio: 'inherit' });
const run = file => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [file], {
    stdio: 'inherit',
    env: { ...process.env, WALK_BASE: base },
  });
  child.on('error', reject);
  child.on('exit', code => {
    if (code === 0) resolve();
    else reject(new Error(`${file} failed: ${code}`));
  });
});

try {
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    if (server.exitCode !== null) throw new Error('Preview server exited');
    try {
      if ((await fetch(base)).ok) {
        ready = true;
        break;
      }
    } catch {
      // The child may still be binding its listener.
    }
    await setTimeout(500);
  }
  if (!ready) throw new Error('Preview server did not become ready');
  // Headless runs (macOS CI / local headless) have isolated browser windows and
  // can execute pointer + keyboard walkthroughs concurrently; headful runs
  // share a single desktop/Xvfb focus surface and stay sequential to avoid
  // focus-stealing flakes unless WALK_PARALLEL=1 is set explicitly.
  const runParallel = process.env.WALK_PARALLEL === '1'
    || (process.env.WALK_PARALLEL !== '0' && process.env.WALK_HEADFUL !== '1');
  if (runParallel) {
    await Promise.all([
      run('scripts/browser-walkthrough.mjs'),
      run('scripts/keyboard-walkthrough.mjs'),
    ]);
  } else {
    await run('scripts/browser-walkthrough.mjs');
    await run('scripts/keyboard-walkthrough.mjs');
  }
} finally {
  server.kill();
}
