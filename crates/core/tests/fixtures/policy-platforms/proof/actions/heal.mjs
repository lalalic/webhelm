export async function run({helpers,config,log}){
  if(config.normal){
    await helpers.js(`document.body.dataset.healed=${JSON.stringify(config.message)}`);
    return {status:'completed',message:config.message};
  }
  try{
    await helpers.js('document.body.dataset.actionStarted="yes"');
    log('deterministic fixture exception');
    throw Error('Fixture recovery needed');
  }catch(error){
    return await helpers.ai.healagent({error,context:{marker:'actionStarted'}});
  }
}
export async function verify({helpers,config,result}){
  return result?.status==='completed'&&result.message===config.message&&
    await helpers.js('document.body.dataset.healed')===config.message;
}
