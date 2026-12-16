import path from "node:path";
import type { AnalysisProfile, ExtractorCoverage, SkippedInput } from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import { fileKey } from "./graph-keys.js";

export const auxiliaryId = "static-workspace-inputs";
export const auxiliaryVersion = "1.0.0";
export const archivedCopy = (p:string) =>
  /^docs\/(?:[^/]+\/)*evidence\/(?:[^/]+\/)*(?:before|after|archive|snapshot)\/(?:android|src|tests)\//iu.test(p);

export function inputFamily(p:string) {
  if (archivedCopy(p) || /(?:^|\/)node_modules\//u.test(p)) return;
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/iu.test(p)) return "ci";
  if (/(?:^|\/)AndroidManifest\.xml$/u.test(p)) return "manifest";
  if (/\.gradle(?:\.kts)?$/u.test(p)) return "gradle";
  if (/\.py$/u.test(p)) return "python";
  if (/\.ps1$/iu.test(p)) return "powershell";
  if (/(?:^|\/)(?:tsconfig(?:\.[\w.-]+)?|vercel|jest\.config)\.json$/u.test(p)) return "config";
}

// Pure lexical leads only. Never invoke a shell, resolve a package externally,
// expand environment values, follow includes, or parse XML entities.
export function auxiliaryReferences(file:string, text:string, files:ReadonlySet<string>) {
  const family=inputFamily(file);
  const links=new Map<string,number>();
  const dir=path.posix.dirname(file);
  const add=(raw:string,line:number) => {
    if (!raw || raw.length>400 || !/^[\w.\/@-]+$/u.test(raw) || raw.startsWith("/") || raw.split("/").includes("..")) return;
    const matches=new Set([path.posix.normalize(raw),path.posix.join(dir,raw)].filter(x=>files.has(x) && x!==file));
    if(matches.size===1 && links.size<128) {
      const match=[...matches][0]!;
      if (!links.has(match)) links.set(match,line);
    }
  };
  if (!family) return links;
  const lines=text.split(/\r?\n/u);
  for (const [i,raw] of lines.entries()) {
    if (links.size>=128) break;
    const line=raw.trim();
    if (!line || line.length>4096 || /^(?:#|\/\/|<!--)/u.test(line)) continue;
    if (family==="python") {
      const mod=/^(?:from\s+([.\w]+)\s+import\s+|import\s+([\w.]+))/u.exec(line);
      const name=mod?.[1]??mod?.[2];
      if (name && !name.startsWith("..")) {
        const base=name.replace(/^\./u,"").replaceAll(".","/");
        if (base) { add(base+".py",i+1); add(base+"/__init__.py",i+1); }
      }
    }
    if (family==="gradle") {
      for (const match of line.matchAll(/['"](:[\w:-]+)['"]/gu)) {
        const base=match[1]!.slice(1).replaceAll(":","/");
        add(base+"/build.gradle",i+1); add(base+"/build.gradle.kts",i+1);
      }
    }
    if (family==="manifest") {
      const prefix=/^(.*\/src\/[^/]+\/)AndroidManifest\.xml$/u.exec(file)?.[1];
      if (prefix) {
        for (const m of line.matchAll(/android:name\s*=\s*["']([a-zA-Z_]\w*(?:\.\w+)+)["']/gu))
          for (const lang of ["java","kotlin"]) for (const ext of ["kt","java"])
            add(prefix+lang+"/"+m[1]!.replaceAll(".","/")+"."+ext,i+1);
        for (const m of line.matchAll(/@(xml|layout|drawable)\/(\w+)/gu))
          add(prefix+"res/"+m[1]+"/"+m[2]+".xml",i+1);
      }
    }
    for (const match of line.replaceAll("\\","/").matchAll(/(?:^|[\s"'(=])((?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:[cm]?[jt]sx?|py|ps1|gradle(?:\.kts)?|ya?ml|xml|json|sql|sh|kt|java))(?=$|[\s"'),;])/giu))
      add(match[1]!,i+1);
  }
  return links;
}

export function linkWorkspaceInputs(builder:InMemoryGraphBuilder, workspace:GitWorkspaceSnapshot, profiles:readonly AnalysisProfile[]) {
  const present=new Set(workspace.inputs.filter(i=>i.state==="present"&&!archivedCopy(i.path)).map(i=>i.path));
  const partial=new Map<string,SkippedInput>();
  const families=new Set<string>();
  const coverage:ExtractorCoverage[]=[];
  let remaining=8*1024*1024, truncated=false, edges=0, scanned=0;
  const entity=(p:string) => {
    const key=fileKey(workspace.identity.projectId,p);
    return builder.findEntityByKey(key) ?? builder.addEntity({key,name:p,kind:"file",attributes:{path:p,sourceRole:inputFamily(p)??"referenced_file"}});
  };
  for (const input of workspace.inputs) {
    const family=inputFamily(input.path);
    if (!family || input.state!=="present") continue;
    families.add(family);
    if (remaining<=0 || scanned>=512 || edges>=4096) {truncated=true;break;}
    const source=readBoundedWorkspaceUtf8(input, workspace.identity.root, Math.min(remaining,512*1024));
    scanned++;
    if (!("text" in source)) {truncated=true;continue;}
    remaining-=source.buffer.byteLength;
    const from=entity(input.path);
    const links=auxiliaryReferences(input.path,source.text,present);
    if (links.size===128) truncated=true;
    for (const [file,line] of links) {
      if (edges>=4096) {truncated=true;break;}
      builder.addEdge({source:from.id,target:entity(file).id,relation:"references",
        evidence:profiles.map(profile=>({kind:"inferred",confidence:"may",provenance:"static_source",
          revision:workspace.identity.revision,profile:profile.id,validFrom:workspace.identity.generatedAt,
          extractorId:auxiliaryId,extractorVersion:auxiliaryVersion,stale:false,
          location:{path:input.path,startLine:line,startColumn:1}}))});
      edges++;
    }
    partial.set(input.path,{path:input.path,impact:"unknown_impact",
      reason:"Static "+family+" scan only. Runtime effects and indirect references are unverified."});
  }
  if(families.size) coverage.push({extractorId:auxiliaryId,extractorVersion:auxiliaryVersion,
    subject:"Static workspace references",status:"partial",
    detail:[...families].sort().join(", ")+". Scanned "+partial.size+" files, "+edges+" candidate links. Runtime behavior is unverified."});
  return {partial,coverage,truncated};
}
