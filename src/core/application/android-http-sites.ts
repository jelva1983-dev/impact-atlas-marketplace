import type { SyntaxNode } from "@lezer/common";
import type { SourceLocation } from "../domain/index.js";

export interface AndroidHttpObservation {
  location: SourceLocation;
  owner: string;
  reason: string;
  address?: string;
  primitive?: string;
  possibleCall?:{member:string; receiver:string; constructed:boolean};
}

// A query value can vary while the path preceding '?' stays fixed. Encoded,
// interpolated and traversing path segments are left for a transport resolver.
export function literalRoute(expression: string): string | undefined {
  const match = /^"(\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*)(?:"$|[?#])/u.exec(expression);
  if (!match || match[1]!.split("/").some(part => part === "." || part === "..")) return;
  return match[1];
}

export function androidNetworkImports(source:string) {
  // Read import declarations only. Strings and comments mentioning an SDK
  // are insufficient to identify that SDK as the source of a request.
  const imports=source.split(/\r?\n/u).map(line=>/^\s*import\s+(?:static\s+)?([\w.*]+)/u.exec(line)?.[1]).filter((v):v is string=>!!v);
  return {
    javaUrl:imports.some(i=>/^java\.net\.(?:URL|HttpURLConnection|\*)$/u.test(i)),
    okhttp:imports.some(i=>i.startsWith("okhttp3.")),
    ktor:imports.some(i=>i.startsWith("io.ktor.client.")),
    cronet:imports.some(i=>i.startsWith("org.chromium.net.")),
    retrofit:new Set(imports.filter(i=>i.startsWith("retrofit2.http.")).map(i=>i.split(".").at(-1)!))
  };
}

export function androidHttpObservation(node: SyntaxNode, source: string, owner: string,
  location: (n: SyntaxNode) => SourceLocation, network:ReturnType<typeof androidNetworkImports>): AndroidHttpObservation | undefined {
  const read = (n: SyntaxNode) => source.slice(n.from, n.to);
  if (node.name === "String" || node.name === "StringLiteral") {
    const address = literalRoute(read(node));
    if (!address) return;
    let reason = "address_expression_untraced";
    for (let p = node.parent; p; p = p.parent) {
      if (["EqualityExpression","ComparisonExpression","InfixExpression"].includes(p.name)) { reason = "address_guard_only"; break; }
      if (["PropertyDeclaration","FieldDeclaration","VariableDeclarator"].includes(p.name)) { reason = "address_value_requires_consumer"; break; }
      if (["Argument","ArgumentList"].includes(p.name)) { reason = "argument_transport_not_proven"; break; }
      if (["Block","FunctionDeclaration","MethodDeclaration"].includes(p.name)) break;
    }
    return {owner, address, reason, location:location(node)};
  }
  // These are source observations. A matching method name alone never links
  // an application to a server or establishes network execution.
  if (node.name === "Annotation" || node.name === "MarkerAnnotation") {
    const match = /^@(?:retrofit2\.http\.)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|HTTP|Url)\b/u.exec(read(node));
    if (!match || (!read(node).startsWith("@retrofit2.http.") &&
        !network.retrofit.has(match[1]!) && !network.retrofit.has("*"))) return;
    const value = /\(\s*("(?:[^"\\]|\\.)*")/u.exec(read(node))?.[1];
    const address = value && literalRoute(value);
    return {owner,primitive:match[1]!,reason:"retrofit_service_origin_untraced",
      ...(address ? {address} : {}),location:location(node)};
  }
  if (node.name !== "Call" && node.name !== "MethodInvocation") return;
  const method = node.getChild("MethodName") ?? node.firstChild;
  if (!method) return;
  const last = read(method).split(".").at(-1);
  if (!last) return;
  const primitive = last === "openConnection" && (network.javaUrl || read(method).includes("java.net.URL(")) ||
    last === "newCall" && network.okhttp || last === "newUrlRequestBuilder" && network.cronet ||
    network.ktor && ["get","post","put","patch","delete","head","request","submitForm"].includes(last);
  if (primitive) return {owner, primitive:last, reason:"network_primitive_requires_caller_origin_and_method", location:location(node)};
  if (node.name!=="Call") return;
  const head=node.firstChild;
  if (!head || (head.name!=="MemberAccess" && head.name!=="Identifier")) return;
  const memberNode=head.getChild("PropertyName");
  const receiver=head.name==="MemberAccess" ? head.firstChild : null;
  const constructed=receiver?.name==="Call" && receiver.firstChild?.name==="TypeName";
  const receiverName=constructed ? read(receiver!.firstChild!) : receiver?.name==="Identifier" ? read(receiver) : "";
  if (receiver && !receiverName) return;
  return {owner,reason:"call_site_binding_unproven",location:location(node),
    possibleCall:{member:memberNode ? read(memberNode) : read(head),receiver:receiverName,constructed:!!constructed}};
}
