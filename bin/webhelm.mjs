#!/usr/bin/env node
import {selectProfileArgs} from '../runtime/profile-selection.mjs';
try{
 process.argv.splice(2,process.argv.length-2,...selectProfileArgs(process.argv.slice(2)));
 await import('../runtime/cli.mjs');
}catch(error){console.error(JSON.stringify({error:error.message}));process.exitCode=1;}
