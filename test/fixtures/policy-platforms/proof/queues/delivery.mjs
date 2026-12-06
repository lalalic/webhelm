export default {
 action:'deliver',validate:'validate',group:c=>c.group,title:c=>c.message,
 intervalMs:100,concurrency:2,retries:1,
 merge:(previous,next)=>({...previous,message:previous.message+'+'+next.message}),
 success:value=>value?.ok===true&&value.verified_by==='dom-click',
};
