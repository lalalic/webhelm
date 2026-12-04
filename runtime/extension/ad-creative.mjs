export function httpsUrl(value){
 if(typeof value!=="string"||value.length>500)throw Error("Invalid HTTPS URL");
 const u=new URL(value);
 if(u.protocol!=="https:"||u.username||u.password||u.port)throw Error("Invalid HTTPS URL");
 return u.href;
}
const MAX=5*1024*1024;
const MIME=new Set(["image/png","image/jpeg","image/webp","image/gif","image/avif"]);
export async function loadAdImage(url,{fetcher=fetch,signal=AbortSignal.timeout(12000)}={}){
 const response=await fetcher(httpsUrl(url),{credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",signal});
 const type=response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
 if(!response.ok||!MIME.has(type)||!response.body||Number(response.headers.get("content-length"))>MAX)throw Error("Invalid advertisement image");
 const reader=response.body.getReader(),parts=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX)throw Error("Advertisement image too large");parts.push(value)}}finally{await reader.cancel().catch(()=>{})}
 if(!size)throw Error("Empty advertisement image");
 return new Blob(parts,{type});
}
