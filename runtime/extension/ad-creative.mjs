export function httpsUrl(value){
 if(typeof value!=="string"||value.length>500)throw Error("Invalid HTTPS URL");
 const u=new URL(value);
 if(u.protocol!=="https:"||u.username||u.password||u.port)throw Error("Invalid HTTPS URL");
 return u.href;
}
const MAX=5*1024*1024;
const MIME=new Set(["image/png","image/jpeg","image/webp","image/gif","image/avif"]);
export async function loadAdImage(url,{fetcher=fetch,signal=AbortSignal.timeout(12000),officialHouse=false}={}){
 const safeUrl=httpsUrl(url);
 const trustedSvg=officialHouse&&/^https:\/\/webhelm-commerce-production\.lalalic-48f\.workers\.dev\/api\/v2\/house-image\?locale=(en|zh)$/.test(safeUrl);
 const response=await fetcher(safeUrl,{credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",signal});
 const type=response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
 if(!response.ok||!(MIME.has(type)||(trustedSvg&&type==="image/svg+xml"))||!response.body||Number(response.headers.get("content-length"))>MAX)throw Error("Invalid advertisement image");
 const reader=response.body.getReader(),parts=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX)throw Error("Advertisement image too large");parts.push(value)}}finally{await reader.cancel().catch(()=>{})}
 if(!size)throw Error("Empty advertisement image");
 return new Blob(parts,{type});
}

export const MAX_UPLOAD=MAX;
const UPLOAD_TYPES=new Set(["image/png","image/jpeg","image/webp"]);
export function validateAdUpload(file){
 if(!file||!UPLOAD_TYPES.has(file.type)||!file.size||file.size>MAX_UPLOAD)throw Error("Select a PNG, JPEG or WebP image up to 5 MB");
 return file;
}
export async function encodeAdUpload(file){
 validateAdUpload(file);
 const bytes=new Uint8Array(await file.arrayBuffer());
 let binary="";for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
 return {mime:file.type,data:btoa(binary)};
}
export async function decodeAdPreview(blob){
 const url=URL.createObjectURL(blob),probe=new Image();probe.src=url;
 try{await probe.decode();if(!probe.naturalWidth||!probe.naturalHeight||probe.naturalWidth*probe.naturalHeight>16000000)throw Error("Invalid advertisement image");return url}
 catch(e){URL.revokeObjectURL(url);throw e}
}

// Integer cents, UTC calendar days. A "person" is a reporting installation,
// not a verified unique individual or a guaranteed impression.
export function campaignQuote(days,persons,{today,unitCents,minBudgetCents,maxBudgetCents}={},startDay=today){
 if(!Number.isSafeInteger(unitCents)||unitCents<=0||!Number.isSafeInteger(minBudgetCents)||minBudgetCents<1||!Number.isSafeInteger(maxBudgetCents)||maxBudgetCents<minBudgetCents||typeof today!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(today)||!Number.isFinite(Date.parse(today+"T00:00:00Z")))throw Error("Invalid advertising price");
 if(!Number.isSafeInteger(days)||days<1||days>90||!Number.isSafeInteger(persons)||persons<1)throw Error("Invalid advertising quantity");
 const start=Date.parse(startDay+"T00:00:00Z"),first=Date.parse(today+"T00:00:00Z");
 if(typeof startDay!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(startDay)||!Number.isFinite(start)||new Date(start).toISOString().slice(0,10)!==startDay||start<first||start+(days-1)*86400000>first+90*86400000)throw Error("Invalid advertising start date");
 const dailyCents=persons*unitCents,budgetCents=days*dailyCents;
 if(!Number.isSafeInteger(dailyCents)||!Number.isSafeInteger(budgetCents))throw Error("Invalid advertising quantity");
 return {startDay,endDay:new Date(start+(days-1)*86400000).toISOString().slice(0,10),budgetCents,dailyCents,valid:budgetCents>=minBudgetCents&&budgetCents<=maxBudgetCents};
}
