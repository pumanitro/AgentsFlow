// Regression check for the node-pty ptmx fd leak (see scripts/patch-node-pty.cjs).
// Run: ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/check-pty-fd-leak.cjs — every line must read 0.
const pty=require(process.cwd()+'/node_modules/node-pty');const {execSync}=require('child_process');
const n=()=>+execSync(`lsof -nP -p ${process.pid} | grep -c ptmx || true`).toString();
(async()=>{console.log('start',n());
for(let i=0;i<5;i++){await new Promise(r=>{const p=pty.spawn('/bin/sh',['-c','echo hi; exit 0'],{});p.onData(()=>{});p.onExit(()=>r())});}
await new Promise(r=>setTimeout(r,500));console.log('after natural exit x5',n());
for(let i=0;i<5;i++){await new Promise(r=>{const p=pty.spawn('/bin/sleep',['30'],{});p.onExit(()=>r());setTimeout(()=>p.kill(),100)});}
await new Promise(r=>setTimeout(r,500));console.log('after kill x5',n());
for(let i=0;i<5;i++){await new Promise(r=>{const p=pty.spawn('/bin/sh',['-c','(sleep 3 &) ; exit 0'],{});p.onExit(()=>r())});}
await new Promise(r=>setTimeout(r,500));console.log('after exit w/ bg child x5',n());
await new Promise(r=>setTimeout(r,4000));console.log('later',n());process.exit()})();
