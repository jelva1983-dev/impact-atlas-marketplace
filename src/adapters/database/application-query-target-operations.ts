import type {
  DatabaseApplicationQueryTargetOperation,
  DatabaseQueryIdentifierResolution
} from "../../core/database/database-adapter.js";
import {
  extractSqlQueryTargets
} from "../../core/database/sql-query-targets.js";
import type {
  SqlIdentifierPart,
  SqlQueryDiagnostic,
  SqlQueryTargetAnalysis,
  SqlQueryTargetInput,
  SqlQueryUncertainty
} from "../../core/database/sql-query-target-types.js";

interface SqlSubsetOperationOptions {
  readonly operationId: string;
  readonly operationVersion: string;
  readonly identifierMode:
    | "postgresql"
    | "sqlite";
  readonly supportsExecute: boolean;
}

function asciiFold(value: string): string {
  return value.replace(/[A-Z]/gu, (character) =>
    character.toLowerCase()
  );
}

function identifierResolution(
  identifier: SqlIdentifierPart,
  mode: SqlSubsetOperationOptions["identifierMode"]
): DatabaseQueryIdentifierResolution {
  if (mode === "postgresql") {
    return {
      canonicalValue: identifier.quoted
        ? identifier.value
        : asciiFold(identifier.value),
      comparison: "exact",
      quoted: identifier.quoted
    };
  }
  return {
    canonicalValue: asciiFold(identifier.value),
    comparison: "ascii_case_insensitive",
    quoted: identifier.quoted
  };
}

function withoutUnsupportedExecute(
  analysis: SqlQueryTargetAnalysis
): SqlQueryTargetAnalysis {
  const retained = analysis.targets.filter((target) =>
    target.operation !== "executes"
  );
  if (retained.length === analysis.targets.length) {
    return analysis;
  }
  const diagnostic: SqlQueryDiagnostic = {
    code: "unsupported_statement",
    uncertainty: "unsupported",
    message:
      "The selected adapter does not support static CALL target extraction."
  };
  const uncertainty = [
    ...new Set<SqlQueryUncertainty>([
      ...analysis.uncertainty,
      "unsupported"
    ])
  ].sort();
  return {
    ...analysis,
    status: retained.length === 0 ? "unsupported" : "partial",
    uncertainty,
    targets: retained,
    diagnostics: [...analysis.diagnostics, diagnostic]
  };
}

export function createSqlSubsetQueryTargetOperation(
  options: SqlSubsetOperationOptions
): DatabaseApplicationQueryTargetOperation {
  return Object.freeze({
    operationId: options.operationId,
    operationVersion: options.operationVersion,
    extractTargets(input: SqlQueryTargetInput): SqlQueryTargetAnalysis {
      const analysis = extractSqlQueryTargets(input);
      return options.supportsExecute
        ? analysis
        : withoutUnsupportedExecute(analysis);
    },
    resolveIdentifier(
      identifier: SqlIdentifierPart
    ): DatabaseQueryIdentifierResolution {
      return identifierResolution(identifier, options.identifierMode);
    }
  });
}
