// Complete 30-day local-calendar series from the local ledger aggregation; never infer
// totals from the separately limited activity table.
export function usageSeries(rows=[],today=new Date()){
 const end=new Date(today);end.setHours(12,0,0,0);
 const byDay=new Map(rows.map(r=>[r.day,r]));
 return Array.from({length:30},(_,i)=>{
  const d=new Date(end);d.setDate(d.getDate()-(29-i));
  const day=[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
  const row=byDay.get(day);
  return {day,credits:Number.isSafeInteger(row?.credits)&&row.credits>=0?row.credits:0,runs:Number.isSafeInteger(row?.runs)&&row.runs>=0?row.runs:0};
 });
}

export function localActivityTime(value){
 if(typeof value!=="string"||!value)return "—";
 // SQLite CURRENT_TIMESTAMP is UTC without an explicit offset.
 const iso=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)?value.replace(" ","T")+"Z":value;
 const time=new Date(iso);
 return Number.isFinite(time.getTime())?time.toLocaleString():"—";
}
export function usageRatio(value){
 return [value?.todayCalls,value?.totalCalls].map(n=>Number.isSafeInteger(n)&&n>=0?n.toLocaleString():"—").join(" / ");
}
