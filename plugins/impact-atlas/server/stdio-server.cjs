const { readFileSync } = require("node:fs");
const path = require("node:path");
let release;
try { release = JSON.parse(readFileSync(path.join(__dirname, "..", "release.json"), "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
if (release !== undefined && (typeof release !== "string" || !/^[a-f0-9]{64}$/.test(release))) {
  throw new Error("Invalid Impact Atlas release.");
}
import(release ? `../releases/${release}/server/stdio-server.mjs` : "./stdio-server-legacy.cjs");
