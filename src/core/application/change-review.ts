import ts from "typescript";
import type { AtlasIndex } from "./atlas-engine.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";

type Lead = {
  path: string;
  basis: "manifest_version" | "version_comparison" | "workflow_script";
  line?: number;
  via?: string;
};

// Recognize a narrow, auditable pattern. Parsing never invokes a package script.
// A comparison is a lead, not proof that both operands refer to this deployment.
const comparisons = new WeakMap<AtlasIndex,Map<string,number | undefined>>();
function versionComparison(path: string, text: string) {
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = new Set<string>();
  const stack: ts.Node[] = [tree];
  let comparison: number | undefined;
  while (stack.length) {
    const node = stack.pop()!;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isPropertyAccessExpression(node.initializer) && node.initializer.name.text === "version" &&
        /["'](?:\.\/)?package\.json["']/u.test(node.initializer.getText(tree))) names.add(node.name.text);
    if (ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(node.operatorToken.kind)) {
      for (const [a,b] of [[node.left,node.right],[node.right,node.left]] as const) {
        if (ts.isIdentifier(a) && names.has(a.text) && ts.isPropertyAccessExpression(b) && b.name.text === "version")
          comparison ??= tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
      }
    }
    const children: ts.Node[] = [];
    ts.forEachChild(node, child => { children.push(child); });
    for (let i=children.length-1; i>=0; i--) stack.push(children[i]!);
  }
  return comparison;
}

export function versionChecks(index: AtlasIndex, target: string, name: string) {
  if (!/(?:^version$|Version$|_VERSION$)/u.test(name) && !/(?:^|\/)version\.[cm]?[jt]s$/u.test(target)) return;
  if (index.scope.overlayFreshness !== "fresh") return {leads: [] as Lead[], incomplete: true};
  const inputs = new Map(index.workspace.inputs.filter(i => i.state === "present").map(i => [i.path, i]));
  const memo = comparisons.get(index) ?? new Map<string,number | undefined>();
  comparisons.set(index,memo);
  const leads: Lead[] = [];
  let budget = 2 * 1024 * 1024, remaining = 64, incomplete = false;
  function read(file: string) {
    const input = inputs.get(file);
    if (input && remaining-- > 0 && budget > 0) {
      const result = readBoundedTypeScriptSource(input, index.workspace.identity.root, Math.min(budget, 256 * 1024));
      if ("text" in result) {
        budget -= result.buffer.length;
        return result.text;
      }
    }
    incomplete = true;
    return undefined;
  }
  const add = (lead: Lead) => {
    if (leads.length < 16) leads.push(lead);
    else incomplete = true;
  };
  if (!inputs.has("package.json")) return;
  const json = (file: string) => {
    const source = read(file);
    if (source !== undefined) {
      try { return JSON.parse(source) as { version?: unknown; scripts?: unknown } | null; }
      catch { incomplete = true; }
    }
    return undefined;
  };
  const manifest = json("package.json");
  if (typeof manifest?.version !== "string") return incomplete ? {leads, incomplete} : undefined;
  add({path:"package.json", basis:"manifest_version"});
  for (const file of inputs.keys()) {
    if (/(?:^|\/)\.codex-plugin\/plugin\.json$/u.test(file) && typeof json(file)?.version === "string")
      add({path:file, basis:"manifest_version"});
  }
  const scripts = manifest.scripts;
  const verified = new Set<string>();
  const paths = new Map<string, number | undefined>();
  if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
    for (const [script, command] of Object.entries(scripts)) {
      if (typeof command !== "string" || !/^[\w.:-]{1,100}$/u.test(script)) continue;
      for (const cmd of command.split("&&")) {
        const path = /^node\s+(?:\.\/)?([\w./-]+\.[cm]?js)(?:\s|$)/u.exec(cmd.trim())?.[1];
        if (!path || !inputs.has(path)) continue;
        if (!paths.has(path)) {
          const content = read(path);
          let line: number | undefined;
          try {
            if (content?.includes("package.json") && content.includes(".version")) {
              // Revalidate the snapshot before reusing only the static line number.
              if (!memo.has(path)) memo.set(path,versionComparison(path, content));
              line = memo.get(path);
            }
          } catch (error) {
            if (!(error instanceof RangeError && error.message === "Maximum call stack size exceeded")) throw error;
            incomplete = true;
          }
          paths.set(path, line);
        }
        const line = paths.get(path);
        if (line !== undefined) {
          verified.add(script);
          add({path, line, basis:"version_comparison", via:script});
        }
      }
    }
  }
  for (const file of inputs.keys()) {
    if (!verified.size || !/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file)) continue;
    const lines = read(file)?.split(/\r?\n/u) ?? [];
    for (const [i,line] of lines.entries()) {
      const script = /^\s*(?:-\s+)?run:\s*npm\s+run\s+([\w.:-]+)(?:\s|$)/u.exec(line)?.[1];
      if (script && verified.has(script)) add({path:file, line:i+1, basis:"workflow_script", via:script});
    }
  }
  return {leads, incomplete};
}

export function reviewRisk(input: {
  truncated: boolean; incomplete: boolean; signature: boolean; multi: boolean; direct: number;
  indirect: boolean; failed: boolean; missingCheck: boolean; changed: boolean; stale: boolean;
}) {
  const high = [
    ...(input.stale ? ["stale_evidence"] : []),
    ...(input.failed ? ["failed_check"] : []),
    ...(input.truncated ? ["limited_analysis"] : []),
    ...(input.signature ? ["signature_change"] : []),
    ...(input.changed ? ["changed_evidence"] : [])
  ];
  const reasons = [...high,
    ...(input.incomplete ? ["coverage_gaps"] : []),
    ...(input.multi ? ["multiple_files"] : []),
    ...(input.indirect ? ["indirect_contract"] : []),
    ...(input.direct > 1 ? ["shared_symbol"] : []),
    ...(input.missingCheck ? ["no_identified_check"] : [])
  ];
  return {level: high.length ? "high" : reasons.length ? "review" : "focused", reasons};
}
