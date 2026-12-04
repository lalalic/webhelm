import {existsSync} from 'node:fs';
export async function run({helpers,config}){
 if(!existsSync(config.ready_file))return false;
 const html='<title>Queue proof</title><input id="message"><button id="send" onclick="this.textContent=document.querySelector(\'#message\').value">Send</button>';
 await helpers.goto_url('data:text/html,'+encodeURIComponent(html));
 await helpers.wait_for_load();
 return {ready:true};
}
