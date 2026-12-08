import type { AnalysisProfile, Evidence, GraphEntity, SourceLocation } from "../domain/index.js";
import type { ProjectCallTarget } from "../extraction/typescript-project-call-resolver.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import { symbolKey } from "./graph-keys.js";

type WasmTarget = Extract<ProjectCallTarget, { kind: "wasm" }>;

export function createWasmGraphContributor(
  builder: InMemoryGraphBuilder,
  projectId: string,
  files: ReadonlyMap<string, GraphEntity>,
  evidenceFor: (profiles: readonly AnalysisProfile[], location: SourceLocation | undefined, evidence: {
    kind: "inferred" | "extracted"; confidence: "may" | "confirmed"; detail: string;
  }) => readonly Evidence[]
) {
  const populatedTables = new Set<string>();
  return (candidate: WasmTarget, caller: GraphEntity, profiles: readonly AnalysisProfile[],
    location: SourceLocation, condition: string): boolean => {
    const file = files.get(candidate.path);
    if (file === undefined) return false;
    const index = (candidate.wasmKind === "table" ? candidate.metadata.tables : candidate.metadata.functions)
      .get(candidate.exportName);
    if (index === undefined) return false;
    const source = candidate.path === location.path ? "embedded" : "workspace";
    const key = (part: string) => symbolKey(projectId, candidate.path, `wasm:${candidate.digest}:${part}`);
    const evidence = (detail: string, site?: SourceLocation, staticFact = false) =>
      evidenceFor(profiles, site, { kind: staticFact ? "extracted" : "inferred",
        confidence: staticFact ? "confirmed" : "may", detail });
    const module = builder.addEntity({
      key: key("module"),
      kind: "generated_artifact",
      name: `${candidate.path}#wasm[${candidate.digest.slice(0, 12)}]`,
      attributes: { path: candidate.path, language: "webassembly", contentHash: candidate.digest }
    });
    builder.addEdge({ source: file.id, target: module.id, relation: "contains",
      evidence: evidence(source === "embedded" ? "The JavaScript file contains these WebAssembly module bytes."
        : "This workspace file contains the parsed WebAssembly module bytes.", undefined, true) });
    const symbol = (kind: "func" | "table", slot: number) => {
      const entity = builder.addEntity({
        key: key(`${kind}:${slot}`),
        kind: "symbol",
        name: `${module.name}#${kind}[${slot}]`,
        attributes: { path: candidate.path, language: "webassembly", wasmKind: kind, wasmIndex: slot }
      });
      builder.addEdge({ source: module.id, target: entity.id, relation: "contains",
        evidence: evidence("The WebAssembly binary declares this index.", undefined, true) });
      return entity;
    };
    const connect = (target: GraphEntity, detail: string, relation: "may_call" | "reads" = "may_call") => {
      builder.addEdge({ source: caller.id, target: target.id, relation,
        evidence: evidence(detail, location), ...(condition === "" ? {} : { condition }) });
    };
    if (candidate.wasmKind === "export") {
      connect(symbol("func", index), `The ${source} module exports function ${index} as ${JSON.stringify(candidate.exportName)}.`);
      return true;
    }
    const table = symbol("table", index);
    const entries = candidate.metadata.initialSlots.get(index);
    connect(table, `The ${source} module exports table ${index} as ${JSON.stringify(candidate.exportName)}. Runtime writes can change its entries.`, "reads");
    if (entries === undefined) return true;
    const populationKey = JSON.stringify([table.id, profiles.map((profile) => profile.id)]);
    if (!populatedTables.has(populationKey)) {
      const initial = new Map<number, number[]>();
      for (const [slot, fn] of entries) {
        const slots = initial.get(fn) ?? [];
        slots.push(slot);
        initial.set(fn, slots);
      }
      for (const [fn, slots] of initial) {
        const firstSlots = slots.slice(0, 8).join(", ");
        const suffix = slots.length > 8 ? ` and ${slots.length - 8} more` : "";
        builder.addEdge({ source: table.id, target: symbol("func", fn).id, relation: "references",
          evidence: evidence(`The element section initializes table slots ${firstSlots}${suffix} with function ${fn}.`,
            undefined, true) });
      }
      populatedTables.add(populationKey);
    }
    // Initial element values alone cannot establish the current contents of a separate module's table.
    for (const slot of source === "embedded" ? candidate.slots ?? [] : []) {
      const fn = entries.get(slot);
      if (fn !== undefined) connect(symbol("func", fn),
        `The element section initializes the requested table slot ${slot} with function ${fn}.`);
    }
    return true;
  };
}
