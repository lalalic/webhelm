// UI-only, target-owned progress. No account information or user input is read.
export function progressExpression(id, message) {
  if(message!==null && (typeof message!=='string'||!message.trim()||message.length>500))
    throw Error('Progress message must be a nonempty string of at most 500 characters or null');
  return `(()=>{
    const id=${JSON.stringify(id)}, message=${JSON.stringify(message)};
    let host=document.getElementById(id);
    if(message===null){host?.remove();return {displayed:false,cancelled:false};}
    if(!document.documentElement)return {displayed:false,cancelled:false};
    if(host?.dataset.cancelled==='true')return {displayed:false,cancelled:true};
    if(!host){
      host=document.createElement('div');host.id=id;
      Object.assign(host.style,{position:'fixed',right:'16px',bottom:'16px',zIndex:'2147483647',pointerEvents:'auto'});
      const root=host.attachShadow({mode:'open'});
      const panel=document.createElement('div');
      Object.assign(panel.style,{font:'14px/1.45 system-ui,sans-serif',background:'#202124',color:'#fff',border:'1px solid #777',borderRadius:'10px',padding:'14px',maxWidth:'290px',boxShadow:'0 4px 18px #0005'});
      const heading=document.createElement('strong');heading.textContent='WebHelm';
      const text=document.createElement('div');text.setAttribute('role','status');text.style.margin='8px 0';
      const button=document.createElement('button');button.type='button';button.textContent='Cancel';
      button.onclick=()=>{host.dataset.cancelled='true';panel.remove();};
      panel.append(heading,text,button);root.append(panel);document.documentElement.append(host);
    }
    const text=host.shadowRoot?.querySelector('[role=status]');
    if(!text)return {displayed:false,cancelled:false};
    text.textContent=message;
    return {displayed:true,cancelled:false};
  })()`;
}
export function progressId(sessionId){return 'webhelm-progress-'+sessionId;}
