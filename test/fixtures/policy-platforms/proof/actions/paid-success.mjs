export async function run({helpers}){
 await helpers.wait_for_load();
 const title=await helpers.title();
 if(title!=='Paid fixture')throw Error('Paid fixture DOM proof missing');
 return {ok:true,title};
}
