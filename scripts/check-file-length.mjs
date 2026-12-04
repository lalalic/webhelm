// Keep maintained source, tests, configuration and docs reviewable.
import {execFileSync} from 'node:child_process';
import {readFileSync,statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root=fileURLToPath(new URL('..',import.meta.url));
const files=execFileSync('git',['ls-files','-co','--exclude-standard','-z'],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
const violations=[];
for(const file of new Set(files)){
  const full=path.join(root,file);
  let data;
  try{if(!statSync(full).isFile())continue;data=readFileSync(full);}catch(error){if(error.code==='ENOENT')continue;throw error;}
  // Binary assets are not line-oriented source files.
  if(data.includes(0))continue;
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{continue;}
  const count=text.split('\n').length-(text.endsWith('\n')?1:0);
  if(count>500)violations.push({file,count});
}
for(const {file,count} of violations)console.error(file+': '+count+' lines (maximum 500)');
if(violations.length)process.exitCode=1;
else console.log('All maintained text files are at most 500 lines.');
