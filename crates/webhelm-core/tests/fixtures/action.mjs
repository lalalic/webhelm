import {basename} from 'node:path';
let count=0,retained;
export async function run({helpers,config,log}) {
  switch(config.mode){
    case 'hang': while(true){}
    case 'crash': process.exit(7); break;
    case 'error': throw new TypeError('fixture error');
    case 'slow': return helpers.slow();
    case 'save': retained=helpers.probe; return true;
    case 'stale':
      try{await retained('forbidden');return false;}catch(error){return error.message;}
    case 'large': {
      const pending=helpers.large();
      // Force backpressure while the worker needs the separate sync channel.
      const until=Date.now()+100;
      while(Date.now()<until){}
      const target=helpers.target_id;
      return {target,length:(await pending).length};
    }
    default:{
      const target=helpers.target_id;
      const events=helpers.events();
      const [answer,tools]=await Promise.all([
        helpers.probe(undefined,config.input),helpers.webmcp.tools(),
      ]);
      log('rust receipt',{count:++count});
      return {pid:process.pid,count,target,events,answer,tools,native:basename('/tmp/native')};
    }
  }
}
