import type {
  DatabaseSchemaDiffOptions
} from "./database-schema-diff-types.js";

export interface ResolvedDatabaseSchemaDiffOptions {
  readonly maxObjects: number;
  readonly maxChanges: number;
  readonly maxFieldPaths: number;
  readonly maxValueDepth: number;
  readonly maxValueNodes: number;
  readonly maxEvidencePerChange: number;
  readonly maxMetadataItems: number;
  readonly maxOutputBytes: number;
}

function limit(
  value: number,
  label: string,
  maximum: number,
  minimum = 1
): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(
      `${label} must be an integer between ${minimum} and ${maximum}.`
    );
  }
  return value;
}

export function resolveDatabaseSchemaDiffOptions(
  options: DatabaseSchemaDiffOptions
): ResolvedDatabaseSchemaDiffOptions {
  return {
    maxObjects: limit(options.maxObjects ?? 100_000, "maxObjects", 1_000_000),
    maxChanges: limit(options.maxChanges ?? 10_000, "maxChanges", 100_000),
    maxFieldPaths: limit(
      options.maxFieldPaths ?? 100,
      "maxFieldPaths",
      1_000
    ),
    maxValueDepth: limit(
      options.maxValueDepth ?? 32,
      "maxValueDepth",
      128
    ),
    maxValueNodes: limit(
      options.maxValueNodes ?? 10_000,
      "maxValueNodes",
      100_000
    ),
    maxEvidencePerChange: limit(
      options.maxEvidencePerChange ?? 20,
      "maxEvidencePerChange",
      100
    ),
    maxMetadataItems: limit(
      options.maxMetadataItems ?? 1_000,
      "maxMetadataItems",
      10_000
    ),
    maxOutputBytes: limit(
      options.maxOutputBytes ?? 1_000_000,
      "maxOutputBytes",
      16_000_000,
      1_024
    )
  };
}
