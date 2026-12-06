// Compare committed or staged shared files with a fetched Rust branch baseline.
import {spawnSync} from 'node:child_process';
const ref=process.argv[2]||'origin/rust';
const paths=[
  'runtime/extension','runtime/extension-manager.mjs','runtime/action-worker',
  'runtime/extension-direct-update.mjs','runtime/idle-migration.mjs','runtime/device-node.mjs','runtime/release-integrity.mjs',
  'runtime/action-output.mjs','runtime/platforms.mjs','runtime/actions-repo.mjs',
  'runtime/public-packs.mjs','runtime/registry-packs.mjs','runtime/user-helpers.mjs',
  'runtime/webhelm-settings.mjs','runtime/idle-config.mjs','runtime/installation-stats.mjs','docs/action-contract.md',
  'test/interop/runtime-contract','docs/runtime-contract-tests.md','.github/workflows/runtime-contract.yml','crates/core/tests/fixtures/policy-platforms',
];
const check=spawnSync('git',['diff','--exit-code',ref,'--',...paths],{stdio:'inherit'});
if(check.error)throw check.error;
if(check.status!==0){console.error('Shared Extension/Action parity failed against '+ref);process.exit(check.status||1);}
console.log('Shared Extension/Action sources match '+ref);
