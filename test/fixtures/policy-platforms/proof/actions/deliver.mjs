import {appendFileSync} from 'node:fs';
export async function run({helpers,config,log}){
 await helpers.fill_input('#message',config.message);
 await helpers.click('#send');
 const message=await helpers.js("document.querySelector('#send').textContent");
 if(message!==config.message)throw Error('DOM delivery mismatch');
 appendFileSync(config.output_file,JSON.stringify({message,group:config.group})+'\n');
 const value={ok:true,verified_by:'dom-click',message};
 log('delivered '+message);
 return value;
}
