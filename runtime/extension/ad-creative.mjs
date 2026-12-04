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

export const MAX_UPLOAD=500*1024;
const UPLOAD_TYPES=new Set(["image/png","image/jpeg","image/webp"]);
export async function encodeAdUpload(file){
 if(!file||!UPLOAD_TYPES.has(file.type)||!file.size||file.size>MAX_UPLOAD)throw Error("Select a PNG, JPEG or WebP image up to 500 KB");
 const bytes=new Uint8Array(await file.arrayBuffer());
 let binary="";for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
 return {mime:file.type,data:btoa(binary)};
}
export async function decodeAdPreview(blob){
 const url=URL.createObjectURL(blob),probe=new Image();probe.src=url;
 try{await probe.decode();if(!probe.naturalWidth||!probe.naturalHeight||probe.naturalWidth*probe.naturalHeight>16000000)throw Error("Invalid advertisement image");return url}
 catch(e){URL.revokeObjectURL(url);throw e}
}
