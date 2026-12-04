export async function run({helpers,config,log}) {
  await helpers.fill_input('#message',config.text);
  await helpers.click('#submit');
  const text=await helpers.js('document.querySelector("#result").textContent');
  const page=await helpers.page_info();
  const value={text,page,target:helpers.target_id,pid:process.pid};
  log(value);
  return value;
}
