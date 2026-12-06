export function cliWorkspaceName(profile='default'){
 if(!/^[a-z][a-z0-9-]{0,19}$/.test(profile))throw Error('Invalid Profile name');
 return profile==='default'?'WebHelm':'WebHelm - '+profile;
}
export function isCliWorkspaceName(name){
 return name==='WebHelm'||/^WebHelm - (?!default$)[a-z][a-z0-9-]{0,19}$/.test(name);
}
