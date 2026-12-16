import type {ParseFailure} from "../domain/index.js";
import type {GitWorkspaceSnapshot} from "../workspace/git-workspace.js";
import {readBoundedWorkspaceUtf8} from "../workspace/bounded-workspace-file.js";

type Lead={path:string;line:number;kind:"conditional"|"dynamic"};
// Historical leads for opaque procedural DDL. Text inside a string may be
// constructed but never executed. It must not create facts or satisfy a guard.
export function migrationReview(failures:readonly ParseFailure[],workspace:GitWorkspaceSnapshot):readonly ParseFailure[]{
  const pending=failures.filter(f=>f.line && f.path.endsWith(".sql") &&
    (f.code==="POSTGRES_SOURCE_MISSING_IDENTITY" || f.code==="POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED"));
  if(!pending.length) return failures;
  const inputs=new Map(workspace.inputs.filter(i=>i.state==="present" && i.path.endsWith(".sql")).map(i=>[i.path,i]));
  let budget=32*1024*1024;
  const read=(file:string)=>{
    const input=inputs.get(file);
    if(!input||budget<=0) return;
    const r=readBoundedWorkspaceUtf8(input,workspace.identity.root,Math.min(budget,2*1024*1024));
    if(!("text" in r)) return;
    budget-=r.buffer.byteLength;
    return r.text.split(/\r?\n/u);
  };
  const hints=new Map<ParseFailure,Lead>();
  const lookup=new Map<string,ParseFailure[]>();
  const files=new Map<string,string[]>();
  for (const f of pending.slice(0,128)) {
    const lines=files.get(f.path)??read(f.path);
    if(!lines||!f.line)continue;
    files.set(f.path,lines);
    const start=f.line-1;
    const block=lines.slice(start,Math.min(f.endLine??f.line,start+16)).join(" ").slice(0,4096);
    const routine=/^\s*ALTER\s+FUNCTION\s+(?:\w+\.)?(\w+)\s*\(/iu.exec(block)?.[1];
    if(routine){
      const offset=Math.max(0,start-192);
      const prior=lines.slice(offset,start);
      let found=-1;
      for(let j=prior.length-1;j>=0;j--) {
        const t=prior[j]!;
        if(!/^\s*(?:--|DROP\b)/iu.test(t) && t.toLowerCase().includes(routine.toLowerCase())) { found=j; break; }
      }
      if(found!==-1 && prior.some(t=>/\bEXECUTE\b/iu.test(t)) && prior.some(t=>/\bpg_get_functiondef\s*\(/iu.test(t)))
        hints.set(f,{path:f.path,line:offset+found+1,kind:"dynamic"});
    }
    const names=[...block.matchAll(/\b(?:ALTER\s+VIEW|ALTER\s+COLUMN|VALIDATE\s+CONSTRAINT)\s+(?:\w+\.)?(\w+)/giu)];
    for(const match of names){
      const name=match[1]!.toLowerCase();
      const bucket=lookup.get(name)??[];
      if(!bucket.includes(f))bucket.push(f);
      lookup.set(name,bucket);
    }
  }
  if(lookup.size){
    let scanned=0;
    for(const file of inputs.keys()) {
      if(!/^(?:[^/]+\/)*migrations\/[^/]+\.sql$/u.test(file))continue;
      if(++scanned>1500 || budget<=0)break;
      const lines=files.get(file)??read(file);
      if(!lines)continue;
      let conditional=-1000,dynamic=-1000;
      for(const [i,t] of lines.entries()) {
        if(t.length>4096||/^\s*--/u.test(t))continue;
        if(/\bEND\s+IF\b/iu.test(t))conditional=-1000;
        else if(/^\s*IF\b/iu.test(t))conditional=i;
        if(/\b(?:EXECUTE|format\s*\()/iu.test(t))dynamic=i;
        const name=/\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?VIEW|ADD\s+(?:COLUMN|CONSTRAINT))\s+(?:\w+\.)?(\w+)/iu.exec(t)?.[1]?.toLowerCase();
        if(!name||!lookup.has(name)||(i-conditional>192&&i-dynamic>3))continue;
        const kind=i-dynamic<=3?"dynamic":"conditional";
        for(const f of lookup.get(name)!) {
          if(!file.includes("/migrations/")||file.slice(0,file.lastIndexOf("/"))!==f.path.slice(0,f.path.lastIndexOf("/"))||
              (file===f.path && i+1>=f.line!)||hints.has(f)) continue;
          hints.set(f,{path:file,line:i+1,kind});
        }
      }
    }
  }
  return failures.map(f=>{
    const lead=hints.get(f);
    return lead ? {...f,hint:lead.kind+"_ddl_candidate", candidatePath:lead.path,candidateLine:lead.line}:f;
  });
}
