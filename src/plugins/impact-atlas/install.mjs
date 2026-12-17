#!/usr/bin/env node
import {setup} from "./agent-rules.mjs";
const [option, root, flag, ...rest] = process.argv.slice(2);
if (option !== "--project" || !root || rest.length || (flag && !["--check","--remove","--usage"].includes(flag))) {
  console.error("Usage: node install.mjs --project <absolute Git root> [--check | --remove | --usage]");
  process.exitCode = 2;
} else {
  try {
    if (flag==="--usage") {
      setup(root,"check");
      const {usage}=await import("./hooks/guide.mjs");
      console.log(JSON.stringify(usage(root,process.env.IMPACT_ATLAS_USAGE_HOME)));
    } else {
      const state = setup(root, flag?.slice(2) ?? "install");
      console.log(JSON.stringify({file:"AGENTS.md",state}));
      if (flag==="--check" && state!=="current") process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
