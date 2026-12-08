import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { LocalAtlasDaemon } from "../../core/application/local-atlas-daemon.js";
import { withoutIndexPerformance } from "../../core/application/atlas-engine.js";
import { discoverGitWorkspace } from "../../core/workspace/git-workspace.js";
import { prepareBuiltInSourceIntent } from "../database/index.js";

interface DaemonRequest {
  readonly id: string;
  readonly command: "index" | "status" | "shutdown";
  readonly profiles?: readonly string[];
  readonly mode?: "full" | "incremental";
}

export interface JsonlDaemonOptions {
  readonly root: string;
  readonly databasePath: string;
  readonly daemon: LocalAtlasDaemon;
  readonly input: Readable;
  readonly output: Writable;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequest(line: string): DaemonRequest {
  if (Buffer.byteLength(line, "utf8") > 1024 * 1024) {
    throw new Error("Daemon request exceeds the 1 MiB limit.");
  }
  const value: unknown = JSON.parse(line);
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.id.length < 1 ||
    value.id.length > 128 ||
    !["index", "status", "shutdown"].includes(String(value.command)) ||
    (value.profiles !== undefined &&
      (!Array.isArray(value.profiles) ||
        !value.profiles.every((item) => typeof item === "string"))) ||
    (value.mode !== undefined &&
      value.mode !== "full" &&
      value.mode !== "incremental")
  ) {
    throw new Error("Daemon request is invalid.");
  }
  return value as unknown as DaemonRequest;
}

function write(output: Writable, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

export async function runJsonlDaemon(
  options: JsonlDaemonOptions
): Promise<void> {
  const lines = createInterface({
    input: options.input,
    crlfDelay: Infinity
  });
  write(options.output, {
    type: "ready",
    databasePath: options.databasePath
  });

  for await (const line of lines) {
    let requestId: string | undefined;
    try {
      const request = parseRequest(line);
      requestId = request.id;
      const profiles = request.profiles ?? ["node:development"];
      if (request.command === "shutdown") {
        write(options.output, { id: request.id, ok: true, shutdown: true });
        break;
      }
      if (request.command === "index") {
        const preparationStarted = performance.now();
        const prepared = prepareBuiltInSourceIntent(
          discoverGitWorkspace(options.root),
          profiles
        );
        const published = await options.daemon.indexAndPublish(
          options.root,
          profiles,
          request.mode ?? "incremental",
          prepared.analysisContextId,
          prepared.catalogs,
          undefined,
          undefined,
          prepared.graphExtensions,
          performance.now() - preparationStarted,
          prepared.performance
        );
        write(options.output, {
          id: request.id,
          ok: true,
          snapshotId: published.index.graph.snapshotId,
          completeness: published.index.completeness,
          statistics: withoutIndexPerformance(published.index.statistics)
        });
      } else {
        const current = options.daemon.readLatestCurrent(
          options.root,
          profiles
        );
        write(options.output, {
          id: request.id,
          ok: true,
          indexed: current !== undefined,
          ...(current === undefined
            ? {}
            : {
                snapshotId: current.graph.snapshotId,
                completeness: current.completeness,
                statistics: withoutIndexPerformance(current.statistics)
              })
        });
      }
    } catch (error) {
      write(options.output, {
        ...(requestId === undefined ? {} : { id: requestId }),
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
