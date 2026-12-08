import { literalRoute } from "./android-http-sites.js";
import type { SyntaxNode } from "@lezer/common";
import type { SourceLocation } from "../domain/index.js";

interface ClientCall {
  owner: string;
  receiver: string;
  member: string;
  args: readonly (string | null)[];
  constants: readonly (string | null)[];
  alternatives: readonly (readonly {path:string|null; constant:string|null}[])[];
  argLines: readonly number[];
  argColumns: readonly number[];
  argumentStops: readonly string[];
  location: SourceLocation;
  contractPort?: {className: string; name: string};
}
export interface KotlinHttpFacts {
  calls: ClientCall[];
  receiverFields:{owner:string;field:string;type:string}[];
  constants: {name:string; address:string | null; private:boolean}[];
  transports: {className:string; member:string}[];
  wrappers: {className: string; member: string; verb: string; pathIndex: number; originField: string}[];
}

function descendants(root: SyntaxNode, visit: (n: SyntaxNode) => boolean | void) {
  const cursor = root.cursor();
  let nodes = 0;
  do {
    if (++nodes > 200_000) return false;
    if (visit(cursor.node) !== false && cursor.firstChild()) continue;
    while (true) {
      if (cursor.from === root.from && cursor.to === root.to && cursor.name === root.name) return true;
      if (cursor.nextSibling()) break;
      if (!cursor.parent()) return true;
    }
  } while (true);
}
const atom = "[A-Za-z_][A-Za-z0-9_]*";

// Only a source-level candidate is established. The Android build selects the
// server at runtime. Association with a particular web app is checked separately.
export function kotlinHttpFacts(root: SyntaxNode, source: string, location: (n: SyntaxNode) => SourceLocation): KotlinHttpFacts {
  const empty = (): KotlinHttpFacts => ({calls: [], wrappers: [], constants: [], transports: [],receiverFields:[]});
  const result = empty();
  const text = (n: SyntaxNode | null | undefined) => n ? source.slice(n.from, n.to) : "";
  const args = (call: SyntaxNode) => call.getChild("ArgumentList")?.getChildren("Argument") ?? [];
  const params = (n: SyntaxNode) => n.getChild("FunctionParameters")?.getChildren("FunctionParameter") ?? [];
  const name = (n: SyntaxNode) => text(n.getChild("Definition"));
  const methods: {node: SyntaxNode; cls: string; name: string}[] = [];
  const fields = new Map<string, Map<string, string>>();
  const contractPorts = new Map<string, Set<string>>();
  const classMembers = new Map<string,Set<string>>();
  const imports = root.getChildren("ImportHeader").map(text);
  const found = descendants(root, node => {
    const object = node.parent?.name==="ClassBody" && node.parent.parent?.name==="ObjectDeclaration" ? node.parent.parent : null;
    if (node.name === "PropertyDeclaration" && (node.parent?.name === "SourceFile" || object?.parent?.name==="SourceFile") &&
        /\bconst\b/u.test(text(node.getChild("Modifiers")))) {
      result.constants.push({name:(object ? name(object)+"." : "")+name(node),address:literalRoute(text(node.getChild("PropertyInit")?.lastChild)) ?? null,
        private:/\bprivate\b/u.test(text(node.getChild("Modifiers")))});
    }
    if (["ClassDeclaration","ObjectDeclaration"].includes(node.name) && node.parent?.name === "SourceFile") {
      const map = new Map<string,string>();
      const ownProperties = node.getChild("ClassBody")?.getChildren("PropertyDeclaration") ?? [];
      classMembers.set(name(node),new Set(ownProperties.map(name)));
      for (const field of node.getChild("PrimaryConstructor")?.getChild("ClassParameters")?.getChildren("ClassParameter") ?? []) {
        if (field.getChild("val") && !field.getChild("var")) map.set(name(field), text(field.getChild("TypeName")));
        const nullable = field.getChild("NullableType");
        const signature = nullable?.getChild("ParenthesizedType")?.getChild("FunctionType");
        const firstParameter = signature?.getChild("FunctionTypeParameters")?.getChild("TypeName");
        if (field.getChild("val") && text(firstParameter) === "String" &&
            text(field.getChild("DefaultValue")?.lastChild) === "null") {
          const ports = contractPorts.get(name(node)) ?? new Set<string>();
          ports.add(name(field));
          contractPorts.set(name(node), ports);
        }
      }
      for (const prop of node.getChild("ClassBody")?.getChildren("PropertyDeclaration") ?? []) {
        if (!prop.getChild("val") || prop.getChild("Getter")) continue;
        const init = prop.getChild("PropertyInit")?.lastChild;
        const delegate = prop.getChild("PropertyDelegate")?.getChild("Call");
        const lambda = delegate?.getChild("TrailingLambda")?.getChild("Lambda");
        const expr = lambda?.getChildren("ExpressionStatement");
        const call = init ?? (text(delegate?.firstChild) === "lazy" && expr?.length === 1 ? expr[0]?.getChild("Call") : undefined);
        if (call?.name === "Call" && call.firstChild?.name === "TypeName")
          map.set(name(prop),text(call.firstChild));
      }
      fields.set(name(node), map);
      for (const [field,type] of map) result.receiverFields.push({owner:name(node),field,type});
    }
    if (node.name !== "FunctionDeclaration") return;
    const container = node.parent?.name==="ClassBody" ? node.parent.parent : null;
    let cls = container && ["ClassDeclaration","ObjectDeclaration"].includes(container.name) ? name(container) : "";
    if (container?.name==="ObjectDeclaration" && /\bcompanion\b/u.test(text(container.getChild("Modifiers"))) &&
        container.parent?.parent?.name==="ClassDeclaration") cls=name(container.parent.parent)+"."+(cls || "Companion");
    if (cls || node.parent?.name === "SourceFile") methods.push({node, cls, name:name(node)});
    return false;
  });
  if (!found) return empty();
  function reachable(node: SyntaxNode, owner: SyntaxNode) {
    for (let n=node; n.parent && n.from >= owner.from; n=n.parent) {
      const p = n.parent;
      if (p.name === "IfExpression") {
        const condition = text(p.getChild("Boolean"));
        const branch = p.getChild("else");
        if (condition === "false" && n.from > p.getChild("Boolean")!.to && (!branch || n.from < branch.from)) return false;
        if (condition === "true" && branch && n.from > branch.from) return false;
      }
      if (p.name === "Block" || p.name === "Lambda") {
        for (let earlier=n.prevSibling; earlier; earlier=earlier.prevSibling) {
          const jump = earlier.getChild("JumpExpression");
          if (jump && ["return","throw"].includes(jump.firstChild?.name ?? "")) return false;
        }
      }
      if (p.from === owner.from && p.to === owner.to) break;
    }
    return true;
  }
  const unique = (cls: string, method: string) => {
    const matches = methods.filter(m => m.cls === cls && m.name === method);
    return matches.length === 1 ? matches[0] : undefined;
  };
  // Preserve Kotlin scope boundaries and literal contents. Comments and other
  // strings never constitute calls, assignments or returns.
  function atoms(fn: SyntaxNode) {
    const props = new Map<string,string>(), returns: SyntaxNode[] = [], assignments: SyntaxNode[] = [];
    const block = fn.getChild("Block");
    const valid = descendants(fn, n => {
      if (n.from !== fn.from && ["FunctionDeclaration","ClassDeclaration","ObjectDeclaration"].includes(n.name)) return false;
      if (n.name === "PropertyDeclaration" && n.getChild("val") && n.parent?.from === block?.from)
        props.set(name(n), text(n.getChild("PropertyInit")?.lastChild).replace(/\s+/gu,""));
      if (n.name === "JumpExpression" && n.firstChild?.name === "return") returns.push(n);
      if (n.name === "AssignmentExpression") assignments.push(n);
    });
    return {props, returns, assignments, valid};
  }
  function originField(cls: string, expression: string): string | undefined {
    const config = (s: string) => new RegExp(`^BuildConfig\\.(${atom})(?:\\.trim\\(\\))?(?:\\.trimEnd\\('/'\\))?$`, "u").exec(s)?.[1];
    const direct = config(expression);
    if (direct) return direct;
    const provider = new RegExp(`^(${atom})\\(\\)$`, "u").exec(expression);
    const fn = provider && unique(cls, provider[1]!);
    if (!fn) return;
    const body = atoms(fn.node);
    if (!body.valid || body.returns.length !== 1) return;
    const value = text(body.returns[0]!.lastChild);
    const init = body.props.get(value);
    if (!init) return;
    // URI(raw), optionally inside runCatching with a throwing failure arm.
    const parse = /^(?:URI\((\w+)\)|runCatching\{URI\((\w+)\)\}\.getOrElse\{throw[^{}]+\})$/u.exec(init);
    return config(parse ? body.props.get((parse[1] ?? parse[2])!) ?? "" : init);
  }
  function setsMethod(fn: SyntaxNode, conn: string, method: string) {
    const writes: SyntaxNode[] = [], sends: SyntaxNode[] = [];
    const complete = descendants(fn,n => {
      if (n.name === "AssignmentExpression" && /(?:^|\.)requestMethod$/u.test(text(n.firstChild))) writes.push(n);
      if (n.name === "Call" && /(?:^|\.)setRequestMethod$/u.test(text(n.firstChild))) writes.push(n);
      if ((n.name === "Identifier" || n.name === "MemberAccess") &&
          ["responseCode","inputStream","outputStream"].some(prop => [prop,conn+"."+prop].includes(text(n)))) sends.push(n);
    });
    if (!complete || writes.length !== 1 || writes[0]!.name !== "AssignmentExpression") return false;
    const write = writes[0]!;
    if (text(write.lastChild) !== method || !reachable(write,fn)) return false;
    const block = write.parent?.parent;
    if (block?.name !== "Block" || write.parent?.name !== "ExpressionStatement") return false;
    let boundReceiver = false;
    for (let p = block.parent; p && p.from >= fn.from; p = p.parent) {
      if (p.name === "FunctionDeclaration") break;
      if (p.name === "Lambda") {
        if (text(p.parent?.parent?.firstChild) !== conn + ".run") return false;
        boundReceiver = true;
      } else if (["IfExpression","WhenExpression","LoopStatement","CatchBlock"].includes(p.name)) return false;
    }
    if (text(write.firstChild) !== conn+".requestMethod" && !(boundReceiver && text(write.firstChild) === "requestMethod")) return false;
    return sends.some(send => {
      if (!reachable(send,fn) || send.from <= write.to || (!text(send).startsWith(conn+".") && !boundReceiver)) return false;
      for (let p = send.parent; p; p=p.parent) {
        if (p.from === block.from && p.to === block.to) return true;
        if (p.name === "Block" || p.name === "Lambda" || p.name === "MemberAccess" || p.name === "FunctionDeclaration") return false;
      }
      return false;
    });
  }
  const delegates: {cls:string; member:string; target:string; actual:string[]; formal:string[]}[] = [];
  const methodCalls = new Map<string,Set<string>>();
  const defaultOwners = root.getChildren("ClassDeclaration").flatMap(cls =>
    (cls.getChild("PrimaryConstructor")?.getChild("ClassParameters")?.getChildren("ClassParameter") ?? [])
      .filter(p => p.getChild("DefaultValue")).map(node => ({node, cls:name(cls), name:""})));
  for (const fn of [...methods,...defaultOwners]) {
    const owner = [fn.cls,fn.name].filter(Boolean).join(".");
    const locals = new Map<string,SyntaxNode[]>();
    const localCalls = new Set<string>();
    if (fn.name) methodCalls.set(fn.cls+"."+fn.name,localCalls);
    // Record possible delegation even inside local functions. Only the
    // separately verified forwarding summaries below can create a route edge.
    descendants(fn.node,n=>{
      if (n.name==="Call" && n.firstChild?.name==="Identifier") localCalls.add(text(n.firstChild));
    });
    descendants(fn.node, n => {
      if (["PropertyDeclaration","FunctionParameter","LambdaParameter","FunctionDeclaration"].includes(n.name) &&
          n.from !== fn.node.from) {
        const key = name(n);
        locals.set(key,[...(locals.get(key) ?? []),n]);
        if (n.name === "FunctionDeclaration") return false;
      }
    });
    function binding(id:string, at:SyntaxNode) {
      const candidates = locals.get(id);
      if (candidates?.length !== 1) return;
      const prop = candidates[0]!;
      if (!prop.getChild("val") || prop.to > at.from || !["Block","Lambda"].includes(prop.parent?.name ?? "")) return;
      for (let scope=at.parent; scope; scope=scope.parent) {
        if (scope.from === prop.parent!.from && scope.to === prop.parent!.to)
          return prop.getChild("PropertyInit")?.lastChild;
        if (scope.from === fn.node.from && scope.to === fn.node.to) break;
      }
    }
    const calls: ClientCall[] = [];
    const scanned = descendants(fn.node,n => {
      if (n.from !== fn.node.from && ["FunctionDeclaration","ClassDeclaration","ObjectDeclaration"].includes(n.name)) return false;
      if (n.name !== "Call" || !n.firstChild) return;
      const head = n.firstChild;
      const bare = head.name === "Identifier";
      if (head.name !== "MemberAccess" && !bare) return;
      const member = bare ? text(head) : text(head.getChild("PropertyName"));
      const recv = bare ? null : head.firstChild, receiver = text(recv);
      const actual = args(n);
      if (!member || !actual.length) return;
      const init = recv?.name === "Call" ? recv : binding(receiver,n);
      const constructed = init?.name === "Call" && init.firstChild?.name === "TypeName" ? text(init.firstChild) : undefined;
      const param = params(fn.node).find(p => name(p) === receiver);
      const type = bare ? (unique(fn.cls,member) && !locals.has(member) ? fn.cls : undefined)
        : constructed ?? (param && locals.get(receiver)?.length === 1 ? text(param.getChild("TypeName")) :
          !locals.has(receiver) ? fields.get(fn.cls)?.get(receiver) : undefined);
      if (!type || !reachable(n,fn.node)) return;
      const fallback = n.parent?.name === "ElvisExpression" && n.parent.lastChild?.from === n.from
        ? n.parent.firstChild : null;
      const substituted = fallback?.firstChild;
      const port = text(substituted?.firstChild);
      const contractPort = fallback?.name === "Call" && substituted?.name === "MemberAccess" &&
        substituted.getChild("?.") && text(substituted.getChild("PropertyName")) === "invoke" &&
        contractPorts.get(fn.cls)?.has(port) && !locals.has(port) &&
        text(args(fallback)[0]?.firstChild) === text(actual[0]?.firstChild) &&
        !args(fallback)[0]?.getChild("ArgumentName") ? { className: fn.cls, name: port } : undefined;
      let named = false;
      const constants: (string|null)[] = [];
      const argumentStops: string[] = [];
      const alternatives: {path:string|null;constant:string|null}[][] = [];
      const paths = actual.map(a => {
        named ||= !!a.getChild("ArgumentName");
        const expr = named ? null : a.firstChild;
        const identifier = text(expr);
        const value = expr && (binding(identifier,n) ?? expr);
        const term = (v:SyntaxNode|null|undefined) => {
          const raw=text(v);
          let token: string | undefined;
          if (v?.name==="ConstantName" || (v?.name==="MemberAccess" && /^[A-Z][\w]*\.[A-Z][\w]*$/u.test(raw))) token=raw;
          if (v?.name==="String") token=/^"\$(?:\{([A-Z][\w.]*)\}|([A-Z][\w]*))[?#]/u.exec(raw)?.slice(1).find(Boolean);
          const first=token?.split(".")[0] ?? "";
          return {path:v?.name==="String" ? literalRoute(raw) ?? null : null,
            constant:token && !locals.has(first) && !classMembers.get(fn.cls)?.has(first) ? token : null};
        };
        const initial=term(value);
        const isConstant=initial.constant;
        constants.push(isConstant);
        // Each branch is a conditional candidate. Preserve unknown branches.
        const branches=value?.name==="WhenExpression" ? value.getChildren("WhenEntry") : [];
        const subject=text(value?.getChild("WhenSubject"));
        const subjectId=/^\(\s*([a-zA-Z_]\w*)\s*\)$/u.exec(subject)?.[1];
        const finite=subjectId && !binding(subjectId,n) && branches.length>0 && branches.length<=32 &&
          branches.every(b=>/^(?:else|(?:[A-Za-z_]\w*\.[A-Za-z_]\w*|\d+)(?:\s*,\s*(?:[A-Za-z_]\w*\.[A-Za-z_]\w*|\d+))*)\s*->/u.test(text(b)));
        alternatives.push(finite ? branches.map(branch=>term(branch.getChild("ExpressionStatement")?.firstChild)) : []);
        argumentStops.push(named ? "named_argument_binding_unresolved" : isConstant ? "constant_definition_unresolved" :
          value?.name==="String" && /^"[a-z]+:\/\//iu.test(text(value)) ? "absolute_origin_requires_service_identity" :
          "path_argument_not_statically_bound");
        return initial.path;
      });
      calls.push({owner,receiver:type,member,args:paths,constants,argumentStops,alternatives,
        argLines:actual.map(a=>location(a).startLine),argColumns:actual.map(a=>location(a).startColumn),
         location:location(n), ...(contractPort && !named ? { contractPort } : {})});
      if (bare && !named && fn.name) {
        let direct = true;
        for (let p=n.parent;p && p.from>=fn.node.from;p=p.parent) {
          if (p.from===fn.node.from && p.to===fn.node.to) break;
          if (p.name==="Lambda" || p.name==="FunctionDeclaration") { direct=false;break; }
        }
        if (direct) delegates.push({cls:fn.cls,member:fn.name,target:member,
          actual:actual.map(a=>text(a)),formal:params(fn.node).map(p=>locals.get(name(p))?.length===1 ? name(p) : "")});
      }
    });
    if (!scanned) continue;
    result.calls.push(...calls);
    if (!fn.cls || !fn.name || unique(fn.cls,fn.name) !== fn) continue;
    const call = fn.node.getChild("FunctionBody")?.lastChild;
    if (call?.name !== "Call" || call.firstChild?.name !== "Identifier" ||
        !imports.includes("import java.net.URL") || !imports.includes("import java.net.HttpURLConnection")) continue;
    const transport = unique(fn.cls, text(call.firstChild));
    if (!transport) continue;
    const actual = args(call).map(text);
    const methodIndex = actual.findIndex(s => /^"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)"$/u.test(s));
    if (methodIndex < 0 || args(call).some(a=>a.getChild("ArgumentName"))) continue;
    const formal = params(transport.node), method = formal[methodIndex];
    if (!method || text(method.getChild("TypeName")) !== "String") continue;
    const facts = atoms(transport.node);
    if (!facts.valid) continue;
    for (const [url, init] of facts.props) {
      const target = new RegExp(`^URL\\((${atom})(?:\\.toString\\(\\))?(?:\\.trimEnd\\('/'\\))?\\+(${atom})\\)$`, "u").exec(init);
      if (!target) continue;
      const pathArg = formal.findIndex(p => name(p) === target[2]);
      const pathIndex = params(fn.node).findIndex(p => name(p) === actual[pathArg] && text(p.getChild("TypeName")) === "String");
      if (pathIndex < 0) continue;
      const base = facts.props.get(target[1]!);
      if (!base) continue;
      // A nullable override is excluded only for wrappers that omit the
      // corresponding null-default parameter.
      const fallback = /^(\w+)\?\.\w+\?:(\w+\(\))$/u.exec(base);
      if (fallback && !formal.some((p,i)=>name(p)===fallback[1] && i>=actual.length && text(p.getChild("DefaultValue")).replace(/\s+/gu,"")==="=null")) continue;
      const field = originField(fn.cls,fallback?.[2] ?? base);
      if (!field) continue;
      for (const [connection, expr] of facts.props) {
        const open = url+".openConnection()asHttpURLConnection";
        if (expr !== open && !(fallback && expr.startsWith("if("+fallback[1]+"!=null&&") && expr.endsWith("else"+open))) continue;
        let applies = setsMethod(transport.node,connection,name(method));
        for (const ret of facts.returns) {
          if (!reachable(ret,transport.node)) continue;
          const send = ret.lastChild;
          if (send?.name !== "Call" || send.firstChild?.name !== "Identifier") continue;
          const helper = unique("",text(send.firstChild)) ?? unique(fn.cls,text(send.firstChild));
          if (!helper) continue;
          const av = args(send).map(text), fp = params(helper.node);
          const cp = fp[av.indexOf(connection)], mp = fp[av.indexOf(name(method))];
          if (cp && mp && text(cp.getChild("TypeName")) === "HttpURLConnection" && setsMethod(helper.node,name(cp),name(mp))) applies = true;
        }
        if (applies) result.transports.push({className:fn.cls,member:transport.name});
        if (applies) result.wrappers.push({className:fn.cls,member:fn.name,verb:actual[methodIndex]!.slice(1,-1),pathIndex,originField:field});
      }
    }
  }
  // Follow the unchanged path parameter through local retry/authentication wrappers.
  const keys = new Set(result.wrappers.map(w => JSON.stringify(w)));
  for (let depth=0; depth<12; depth++) {
    const known=result.wrappers.slice();
    for (const d of delegates) {
      if (!unique(d.cls,d.member)) continue;
      for (const target of known.filter(w => w.className===d.cls && w.member===d.target)) {
        const arg = d.actual[target.pathIndex], pathIndex = arg ? d.formal.indexOf(arg) : -1;
        if (pathIndex<0) continue;
        const next = {...target,member:d.member,pathIndex};
        const key=JSON.stringify(next);
        if (!keys.has(key)) { keys.add(key);result.wrappers.push(next); }
      }
    }
    if (known.length===result.wrappers.length) break;
  }
  const possible = new Set([...result.wrappers,...result.transports].map(t=>t.className+"."+t.member));
  for (let depth=0;depth<12;depth++) {
    const size=possible.size;
    for (const m of methods) {
      const key=m.cls+"."+m.name;
      if (!possible.has(key) && [...(methodCalls.get(key) ?? [])].some(to=>possible.has(m.cls+"."+to))) {
        possible.add(key);
        result.transports.push({className:m.cls,member:m.name});
      }
    }
    if (possible.size===size) break;
  }
  return result;
}
