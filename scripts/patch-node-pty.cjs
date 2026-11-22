#!/usr/bin/env node
// node-pty 1.1.0 (macOS) leaks one /dev/ptmx fd on EVERY spawn: pty_posix_spawn
// opens "low fd" fillers with posix_openpt and the cleanup loop
//   for (; count > 0; count--) close(low_fds[count]);
// never closes index 0 (and closes an unopened slot when count == 3). In a process
// whose fds 0-2 are already open (Electron), count is 0, so the one filler opened
// is never closed. Over a few days of attach/resume spawns the app held 446 of the
// machine's 511 PTYs and every new chat pane was refused (blank pane).
// Idempotent: rewrites the loop in src/unix/pty.cc; `npm run rebuild` compiles it.
const fs = require('fs');
const path = require('path');
const file = path.join(__dirname, '..', 'node_modules', 'node-pty', 'src', 'unix', 'pty.cc');
if (!fs.existsSync(file)) { console.log('[patch-node-pty] node-pty source not found, skipping'); process.exit(0); }
const src = fs.readFileSync(file, 'utf8');
const bad = /  for \(; count > 0; count--\) \{\n    close\(low_fds\[count\]\);\n  \}/;
const good = '  // [agentsflow patch] close every filler fd that was opened (indices 0..count)\n' +
  '  for (size_t i = 0; i < 3 && i <= count; i++) {\n    if (low_fds[i] >= 0) close(low_fds[i]);\n  }';
if (src.includes('[agentsflow patch]')) { console.log('[patch-node-pty] already patched'); process.exit(0); }
if (!bad.test(src)) { console.warn('[patch-node-pty] cleanup loop not found — node-pty changed; re-check the ptmx leak'); process.exit(0); }
fs.writeFileSync(file, src.replace(bad, good));
console.log('[patch-node-pty] patched', file, '— run `npm run rebuild`');
