import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";

const id = "[A-Za-z_][A-Za-z0-9_]*";
const appId = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u;

function androidBuild(text: string) {
  // Retain strings, remove comments. Never execute a build script.
  const code = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu,
    match => match.startsWith("/") ? " " : match);
  const ids = new Set<string>(), fields = new Set<string>();
  const variables = new Map<string,string>();
  for (const m of code.matchAll(/^\s*(?:def|val)\s+(\w+)\s*=\s*['"]([\w.]+)['"]\s*$/gmu))
    variables.set(m[1]!,m[2]!);
  for (const m of code.matchAll(/^\s*applicationId\s*(?:=\s*)?(?:['"]([\w.]+)['"]|(\w+))\s*$/gmu)) {
    const direct = m[1] ?? variables.get(m[2]!);
    if (direct && appId.test(direct)) ids.add(direct);
    if (!m[2]) continue;
    // A build variant may reject any applicationId except its declared one.
    const guard = new RegExp(`if\\s*\\(\\s*${m[2]}\\s*!=\\s*(${id})\\s*\\)\\s*\\{\\s*throw\\s+`, "gu");
    for (const candidate of code.matchAll(guard)) {
      const value = variables.get(candidate[1]!);
      if (value && appId.test(value)) ids.add(value);
    }
  }
  for (const m of code.matchAll(/^\s*buildConfigField\s*\(?\s*['"]String['"]\s*,\s*['"](\w+)['"]\s*,\s*(\w+)(?:\((\w+)\))?\s*\)?\s*$/gmu)) {
    const variable = m[3] ?? m[2]!;
    // Admit an externally configured build property with no hard-coded
    // destination. An absolute origin belonging to a different server must
    // never become a repository-relative call.
    const assignments = [...code.matchAll(new RegExp(`^\\s*(?:(?:def|val|var)\\s+)?${variable}\\s*=(?!=)`, "gmu"))];
    if (assignments.length !== 1) continue;
    const rhs = code.slice(assignments[0]!.index! + assignments[0]![0].length).trimStart().split(/\r?\n/u)[0]!.trim();
    const input = /^(?:String\.valueOf\(\s*)?([\w.]+)\(\s*['"]([\w.-]+)['"]\s*(,\s*['"]['"]\s*)?\)\)?(?:\.trim\(\))?(?:\.replaceAll\('\/\+\$',\s*''\))?$/u.exec(rhs);
    if (!input) continue;
    if (!["System.getenv","project.findProperty"].includes(input[1]!)) {
      // Resolve the restricted property/environment helper, including its
      // actual return expression. A same-shaped call to an arbitrary closure
      // can return an unrelated hard-coded service.
      const helper = new RegExp(`def\\s+${input[1]}\\s*=\\s*\\{\\s*String\\s+(\\w+)\\s*,\\s*String\\s+(\\w+)\\s*->\\s*if\\s*\\(project\\.hasProperty\\(\\1\\)\\)\\s*return\\s+project\\.property\\(\\1\\)\\s*def\\s+(\\w+)\\s*=\\s*System\\.getenv\\(\\1\\)\\s*\\3\\s*==\\s*null\\s*\\?\\s*\\2\\s*:\\s*\\3\\s*\\}`, "u");
      if (!input[3] || !/^\w+$/u.test(input[1]!) || !helper.test(code)) continue;
    }
    if (m[3]) {
      const quote = new RegExp(`def\\s+${m[2]}\\s*=\\s*\\{([^{}]+)\\}`, "u").exec(code)?.[1];
      if (!quote || !/^\s*(?:Object|String)\s+(\w+)\s*->\s*'"'\s*\+\s*String\.valueOf\(\1\s*\?:\s*''\)(?:\.replace\('[\\"]+',\s*'[\\"]+'\))*\s*\+\s*'"'\s*$/u.test(quote)) continue;
    }
    fields.add(m[1]!);
  }
  const namespace = /^\s*namespace\s*(?:=\s*)?['"]([\w.]+)['"]/mu.exec(code)?.[1];
  return {ids,fields,namespace};
}

export function androidServiceAssociations(workspace: GitWorkspaceSnapshot) {
  const apps = new Map<string,ReturnType<typeof androidBuild> | null>();
  const services = new Map<string,Set<string>>();
  for (const input of workspace.inputs) {
    if (input.state !== "present") continue;
    const build = /^(?:(.*)\/)?build\.gradle(?:\.kts)?$/u.exec(input.path);
    const asset = /^(?:(.*)\/)?public\/\.well-known\/assetlinks\.json$/u.exec(input.path);
    if (!build && !asset) continue;
    const read = readBoundedWorkspaceUtf8(input, workspace.identity.root, 256 * 1024);
    if (!("text" in read)) continue;
    if (build) {
      const module = build[1] ?? "";
      apps.set(module, apps.has(module) ? null : androidBuild(read.text));
      continue;
    }
    try {
      const rows: unknown = JSON.parse(read.text);
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const target = row?.target;
        if (!Array.isArray(row?.relation) || !row.relation.includes("delegate_permission/common.handle_all_urls") ||
            target?.namespace !== "android_app" || typeof target.package_name !== "string" || !appId.test(target.package_name) ||
            !Array.isArray(target.sha256_cert_fingerprints) || !target.sha256_cert_fingerprints.some((f: unknown) =>
              typeof f === "string" && /^(?:[\da-f]{2}:){31}[\da-f]{2}$/iu.test(f))) continue;
        const roots = services.get(target.package_name) ?? new Set<string>();
        roots.add(asset![1] ?? ""); services.set(target.package_name, roots);
      }
    } catch { /* An invalid association supplies no service evidence. */ }
  }
  return (app: string, field: string, configNamespace: string) => {
    const build = apps.get(app);
    if (!build?.fields.has(field) || build.namespace !== configNamespace) return undefined;
    const roots = new Set([...build.ids].flatMap(v => [...(services.get(v) ?? [])]));
    return roots.size === 1 ? [...roots][0] : undefined;
  };
}
