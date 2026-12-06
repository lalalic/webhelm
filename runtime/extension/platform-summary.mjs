// Platform-level capabilities, not the vendor's marketing description.
// Prefer the installed source's metadata; include extra Local capabilities
// without hiding the Official description on a mixed-source card.
export function platformSummary(platform,actual=[],offers=[]){
 const clean=s=>typeof s==='string'?s.trim():'';
 const official=offers.find(p=>p.registry==='Official')?.platformCatalog?.[platform];
 const installed=actual.filter(a=>!a.blocked);
 const officialDescriptions=installed.filter(a=>a.source==='Official').map(a=>clean(a.platformDescription)).filter(Boolean);
 const descriptions=[...(officialDescriptions.length?officialDescriptions:[clean(official?.description)]),
  ...installed.filter(a=>a.source!=='Official').map(a=>clean(a.platformDescription))].filter(Boolean);
 if(descriptions.length)return [...new Set(descriptions)].join(' · ');
 const actions=[...installed,...(official?.actions||[])];
 return [...new Set(actions.map(a=>clean(a.title)||clean(a.name)).filter(Boolean))].slice(0,4).join(' · ');
}
