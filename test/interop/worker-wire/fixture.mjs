import {basename} from 'node:path';

export async function run({helpers,config,log}) {
  console.log('ACTION STDOUT: not a protocol frame');
  const target=helpers.target_id;
  const events=helpers.events();
  const answer=await helpers.probe(undefined,config.input);
  const tools=await helpers.webmcp.tools();
  log('rust receipt');
  return {target,events,answer,tools,native:basename('/tmp/native')};
}
