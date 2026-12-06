import path from 'node:path';
import fs from 'node:fs';

import {DEFAULT_PROFILE,profileName,requireProfile,sharedConfigRoot,sharedLocalRoot} from './profile-selection.mjs';
import {cliWorkspaceName} from './extension/workspace-names.mjs';
export const PROFILE_NAME=profileName(process.env.WEBHELM_PROFILE||DEFAULT_PROFILE);
export const CLI_WORKSPACE=cliWorkspaceName(PROFILE_NAME);
export const SHARED_CONFIG_ROOT=sharedConfigRoot();
export const SHARED_LOCAL_ROOT=sharedLocalRoot();
const layout=requireProfile(PROFILE_NAME);
export const CONFIG_ROOT=layout.config;
export const LOCAL_ROOT=layout.local;
export const OLD_PROFILE_DIR = path.join(CONFIG_ROOT, 'chrome');
export const PROFILE_DIR = path.join(LOCAL_ROOT, 'chrome');
export const RUNTIME_DIR = path.join(CONFIG_ROOT, 'runtime');

// Refuse to start Chrome when the current WebHelm profile is not safely migrated.
export function assertProfileConsistency() {
  if(PROFILE_NAME!==DEFAULT_PROFILE&&fs.lstatSync(PROFILE_DIR,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('Named Chrome Profile must not be a symlink');
  if (fs.existsSync(OLD_PROFILE_DIR) && !fs.existsSync(PROFILE_DIR))
    throw Error(`WebHelm Chrome profile exists at ${OLD_PROFILE_DIR}, but ${PROFILE_DIR} is missing. Stop active Sessions, WebHelm daemon and Chrome before moving the profile to ${PROFILE_DIR}.`);
  if (fs.existsSync(OLD_PROFILE_DIR) && fs.existsSync(PROFILE_DIR) &&
      fs.realpathSync(OLD_PROFILE_DIR)!==fs.realpathSync(PROFILE_DIR))
    throw Error('Two distinct WebHelm Chrome Profiles exist; refusing to use either until reconciled.');
}
