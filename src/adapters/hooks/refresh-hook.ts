#!/usr/bin/env node

import { AtlasMcpService } from "../mcp/atlas-mcp-service.js";
import { parseRelationDiagnosticMode } from
  "../../core/application/relation-diagnostic-mode.js";

interface SessionStartHookOutput {
  readonly hookSpecificOutput: {
    readonly hookEventName: "SessionStart";
    readonly additionalContext: string;
  };
}

async function main(): Promise<void> {
  const authorizedRoot =
    process.env.IMPACT_ATLAS_HOOK_AUTHORIZED_ROOT;
  if (authorizedRoot === undefined) {
    writeOutput(
      "Optional Impact Atlas refresh was skipped because this hook session did not provide an authorized workspace root. Use the hookless MCP tools when impact analysis is needed."
    );
    return;
  }
  const stateHome = process.env.IMPACT_ATLAS_STATE_HOME;
  const relationDiagnosticMode = parseRelationDiagnosticMode(
    process.env.IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE
  );
  const service = new AtlasMcpService({
    authorizedRoots: [authorizedRoot],
    relationDiagnosticMode,
    ...(stateHome === undefined
      ? {}
      : { stateLocation: { stateHome } })
  });
  let additionalContext: string;
  try {
    const result = await service.refresh({
      root: process.cwd(),
      mode: "incremental"
    });
    additionalContext =
      `Impact Atlas refreshed snapshot ${result.snapshotId}. ` +
      `Completeness is ${result.completeness.state}; ` +
      `${result.statistics.entities} entities and ${result.statistics.edges} edges are indexed.`;
  } catch (error) {
    additionalContext =
      "Optional Impact Atlas refresh was skipped by its authorization or safety boundary. " +
      "Use atlas_status and atlas_refresh through MCP when impact analysis is needed.";
  } finally {
    service.close();
  }
  writeOutput(additionalContext);
}

function writeOutput(additionalContext: string): void {
  const output: SessionStartHookOutput = {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext
    }
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch((error: unknown) => {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "Optional Impact Atlas refresh failed inside its bounded safety wrapper."
      }
    })}\n`
  );
});
