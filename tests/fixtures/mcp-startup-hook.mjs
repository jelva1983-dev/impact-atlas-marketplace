import childProcess from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const gate = process.env.ATLAS_TEST_GIT_GATE;
const { execFile, execFileSync } = childProcess;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith("/atlas-mcp-service.js") && !existsSync(gate)) {
      throw new Error("Atlas analysis runtime loaded before the client requested a tool.");
    }
    return next(specifier, context);
  }
});

childProcess.execFileSync = function (file, ...args) {
  if (file === "git" && !existsSync(gate)) {
    throw new Error("Startup Git blocked the MCP event loop.");
  }
  return execFileSync.call(this, file, ...args);
};

childProcess.execFile = function (file, args, options, callback) {
  if (file !== "git" || existsSync(gate)) return execFile.call(this, file, args, options, callback);
  writeFileSync(gate + ".started", "");
  return execFile.call(this, file, args, options, async (...result) => {
    while (!existsSync(gate)) await delay(10);
    callback(...result);
  });
};
syncBuiltinESMExports();
