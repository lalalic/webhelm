import {writeFileSync} from 'node:fs';
export async function run({helpers,config}){
 writeFileSync(config.proof_file,'started');
 await helpers.sleep(1500);
 return {ok:true,title:await helpers.title()};
}
