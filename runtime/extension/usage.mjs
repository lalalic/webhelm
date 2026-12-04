// Complete 30-day UTC series from the local ledger aggregation; never infer
// totals from the separately limited activity table.
export function usageSeries(rows=[],today=new Date()){
 const end=new Date(today);end.setUTCHours(0,0,0,0);
 const byDay=new Map(rows.map(r=>[r.day,r]));
 return Array.from({length:30},(_,i)=>{
  const day=new Date(end.getTime()-(29-i)*86400000).toISOString().slice(0,10);
  const row=byDay.get(day);
  return {day,credits:Number.isSafeInteger(row?.credits)&&row.credits>=0?row.credits:0,runs:Number.isSafeInteger(row?.runs)&&row.runs>=0?row.runs:0};
 });
}
