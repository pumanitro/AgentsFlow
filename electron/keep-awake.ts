// "Don't turn off PC": keeps the Mac awake while Peers Flow runs.
//
// Mechanism: a child `/usr/bin/caffeinate -dimsu -w <our pid>`. Chosen over
// Electron's powerSaveBlocker because one blocker type holds one assertion
// (prevent-app-suspension = system idle sleep only; prevent-display-sleep = display
// only) and neither prevents disk idle sleep; caffeinate holds display, idle-system,
// disk and AC-system assertions at once. `-w` makes it exit by itself when the app
// dies — even on a crash or SIGKILL, where no quit handler runs.
// Only the child we spawned is ever killed; a caffeinate the user started is untouched.
import { spawn, type ChildProcess } from 'node:child_process';

export const CAFFEINATE = '/usr/bin/caffeinate';
export const caffeinateArgs = (pid: number) => ['-dimsu', '-w', String(pid)];

type Spawner = (cmd: string, args: string[]) => ChildProcess;
let spawner: Spawner = (cmd, args) => spawn(cmd, args, { stdio: 'ignore' });
let child: ChildProcess | null = null;

export function _setSpawnerForTest(s: Spawner): void { spawner = s; }
export function isKeepingAwake(): boolean { return child !== null; }

export function setKeepAwake(on: boolean): void {
  if (on) {
    if (child) return;
    try {
      const c = spawner(CAFFEINATE, caffeinateArgs(process.pid));
      child = c;
      c.on('error', (e) => { console.warn('[agentsflow][keep-awake] caffeinate failed:', e.message); if (child === c) child = null; });
      c.on('exit', () => { if (child === c) child = null; });
    } catch (e) {
      console.warn('[agentsflow][keep-awake] caffeinate failed:', (e as Error).message);
      child = null;
    }
  } else if (child) {
    const c = child;
    child = null;
    try { c.kill('SIGTERM'); } catch { /* already gone */ }
  }
}
