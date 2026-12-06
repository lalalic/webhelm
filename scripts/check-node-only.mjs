// The default branch ships Node.js only. Rust is checked out separately by
// the shared contract job; legacy-release compatibility remains JavaScript.
import {execFileSync} from 'node:child_process';
const files=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
const forbidden=files.filter(f=>f.startsWith('crates/')||f.endsWith('.rs')||
 /(^|\/)Cargo\.(toml|lock)$/.test(f)||f.startsWith('test/interop/worker-wire/')||
 /^scripts\/(?:rust-|rust-bundle\/|build-rust-|test-rust-)/.test(f)||
 f.startsWith('runtime/service-worker/'));
if(forbidden.length)throw Error('Native Runtime sources belong on rust:\n'+forbidden.join('\n'));
console.log('Node-only source layout verified');
