// Browser-computed AX semantics enriched with legacy, actionable DOM refs.
// The flat text format stays compatible with existing Actions and demo refs.
function collectDOM(generation,sessionId) {
  const selector='button,a,input,textarea,select,[role],[tabindex],summary,[contenteditable]:not([contenteditable="false"])';
  const text=v=>typeof v==='string'?v.trim().slice(0,100):'';
  const visible=e=>{
    const r=e.getBoundingClientRect(),s=getComputedStyle(e);
    return r.width>0&&r.height>0&&s.visibility==='visible'&&s.display!=='none';
  };
  const role=e=>{
    if(e.getAttribute('role'))return e.getAttribute('role');
    if(e.tagName==='INPUT'){
      return {checkbox:'checkbox',radio:'radio',range:'slider',number:'spinbutton',
        button:'button',submit:'button',reset:'button',image:'button',search:'searchbox',
        file:'button',color:'button'}[e.type]||'textbox';
    }
    if(e.isContentEditable)return 'textbox';
    return {BUTTON:'button',A:'link',TEXTAREA:'textbox',SELECT:e.multiple?'listbox':'combobox',SUMMARY:'button'}[e.tagName]||e.tagName.toLowerCase();
  };
  const sensitive=e=>e.matches('input[type=password],input[name=token]')||
    (e.getAttribute('autocomplete')||'').split(/\s+/).some(x=>['current-password','new-password','one-time-code','cc-csc'].includes(x.toLowerCase()))||
    !!e.closest('[data-webhelm-secure-input]');
  const readValue=e=>{
    if(sensitive(e))return {redacted:true};
    if(e.matches('input[type=checkbox],input[type=radio],input[type=file],input[type=button],input[type=submit],input[type=reset],input[type=image]'))return {};
    const bound=v=>String(v).slice(0,1000);
    if(e.matches('select[multiple]')){
      const selected=[...e.selectedOptions];
      return {value:selected.slice(0,20).map(o=>bound(o.value)),
        truncated:selected.length>20||selected.slice(0,20).some(o=>o.value.length>1000)};
    }
    const v=e.matches('input,textarea,select')?e.value:e.isContentEditable?e.innerText:undefined;
    return typeof v==='string'?{value:bound(v),truncated:v.length>1000}:{};
  };
  let n=0;
  return [...document.querySelectorAll(selector)].filter(visible).map(e=>{
    const ref='d'+sessionId+'-'+generation+'-e'+(++n);
    e.setAttribute('data-ref',ref);
    const r=role(e);
    // Never use current input/textarea values as snapshot names.
    const labelled=(e.getAttribute('aria-labelledby')||'').trim().split(/\s+/)
      .filter(Boolean).map(id=>document.getElementById(id)?.innerText||'').join(' ');
    const label=[...e.labels||[]].map(x=>x.innerText||'').join(' ');
    const editable=e.isContentEditable||e.matches('textarea,input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image])');
    const name=text(e.getAttribute('aria-label')||labelled||label||
      (!editable?e.innerText:'')||e.getAttribute('placeholder')||e.getAttribute('title')||
      (!editable&&e.tagName==='INPUT'?e.getAttribute('value'):'')||'');
    const states={};
    if(e.matches('input[type=checkbox],input[type=radio]'))states.checked=e.indeterminate?'mixed':e.checked;
    if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true')states.disabled=true;
    for(const key of ['checked','pressed','expanded','selected']){
      const v=e.getAttribute('aria-'+key);
      if(v==='true'||v==='false'||v==='mixed')states[key]=v==='mixed'?v:v==='true';
    }
    if(e.tagName==='SUMMARY'&&e.parentElement?.tagName==='DETAILS')states.expanded=e.parentElement.open;
    return {ref,role:r,name,states,...readValue(e),interactive:e.tabIndex>=0||e.isContentEditable||
      e.matches('button,input,select,textarea,a[href],summary')};
  });
}

const interactiveRoles=new Set(['button','link','checkbox','radio','switch','textbox','searchbox','combobox',
  'listbox','option','menuitem','menuitemcheckbox','menuitemradio','tab','slider','spinbutton',
  'scrollbar','treeitem','gridcell']);
const stateKeys=['checked','disabled','expanded','pressed','selected','required','readonly','invalid'];
const stateValue=v=>typeof v==='boolean'||['mixed','true','false','grammar','spelling'].includes(v);
const axRole=v=>typeof v==='string'&&/^[a-z][a-z0-9_-]*$/i.test(v);
const text=v=>typeof v==='string'?v.trim().slice(0,100):'';

export function mergeSnapshot(rows,root,axNodes,interactiveOnly=false){
  const byBackend=new Map(),refCounts=new Map();
  const refs=new Set(rows.map(row=>row.ref));
  const stack=root?[root]:[];
  while(stack.length){
    const node=stack.pop(),attrs=node.attributes||[];
    for(let i=0;i<attrs.length;i+=2){
      if(attrs[i]==='data-ref'&&refs.has(attrs[i+1])){
        const ref=attrs[i+1];
        refCounts.set(ref,(refCounts.get(ref)||0)+1);
        byBackend.set(node.backendNodeId,ref);
      }
    }
    for(const child of node.children||[])stack.push(child);
  }
  const byRef=new Map();
  for(const node of axNodes||[]){
    const ref=byBackend.get(node.backendDOMNodeId);
    if(ref&&!node.ignored&&!byRef.has(ref)&&axRole(node.role?.value))byRef.set(ref,node);
  }
  return rows.flatMap(row=>{
    // Do not return a stale or ambiguous CSS ref if the document changed
    // between the DOM tagging and the native AX reads.
    if(root&&refCounts.get(row.ref)!==1)return [];
    const node=byRef.get(row.ref),role=node?.role.value||row.role;
    if(interactiveOnly&&!row.interactive&&!interactiveRoles.has(role))return [];
    const name=node?text(node.name?.value)||row.name:row.name;
    const states={...row.states};
    for(const p of node?.properties||[]){
      if(stateKeys.includes(p.name)&&stateValue(p.value?.value))states[p.name]=p.value.value;
    }
    const suffix=stateKeys.filter(k=>Object.hasOwn(states,k)&&
      (!['disabled','required','readonly','invalid'].includes(k)||![false,'false'].includes(states[k])))
      .map(k=>' ['+k+'='+states[k]+']').join('');
    const value=row.redacted?' [value=REDACTED]':Object.hasOwn(row,'value')
      ?' [value='+JSON.stringify(row.value)+']'+(row.truncated?' [value_truncated=true]':''):'';
    return ['- '+role+' '+JSON.stringify(name)+' [ref='+row.ref+']'+suffix+value];
  }).join('\n');
}

export async function browserSnapshot(s,{evaluate,cdp},interactiveOnly=false){
  const target=s.targetId,generation=++s.snapshotGeneration;
  s.snapshotTargetId=target;
  const owned=()=>!s.poisoned&&!s.closing&&s.targetId===target&&s.targets.has(target)&&s.snapshotGeneration===generation;
  if(!owned())throw Error('Snapshot requires an active owned Session Tab');
  const rows=await evaluate(s,`(${collectDOM.toString()})(${generation},${JSON.stringify(s.session_id)})`,target);
  if(!owned())throw Error('Snapshot Session changed');
  if(!Array.isArray(rows)||!rows.length)return '';
  let root,nodes;
  try{
    const ax=await cdp(s,'Accessibility.getFullAXTree',{},target);
    if(!owned())throw Error('Snapshot Session changed');
    if(Array.isArray(ax?.nodes)&&ax.nodes.length){
      const dom=await cdp(s,'DOM.getDocument',{depth:-1,pierce:false},target);
      root=dom?.root;nodes=ax.nodes;
    }
  }catch(error){
    if(!owned())throw error;
    // Old/unsupported Chrome or transient AX failure: keep DOM semantics.
  }
  if(!owned())throw Error('Snapshot Session changed');
  return mergeSnapshot(rows,root,nodes,interactiveOnly);
}
