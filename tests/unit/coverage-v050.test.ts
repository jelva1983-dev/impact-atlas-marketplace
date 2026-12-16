import {describe,expect,it} from "vitest";
import {auxiliaryReferences,archivedCopy,inputFamily} from "../../src/core/application/workspace-inputs.js";
import {inputCategory,localGaps,relationBreakdown,inputCoverage} from "../../src/core/application/input-coverage.js";
import type {AnalysisScope} from "../../src/core/domain/index.js";

describe("evidence inventory",()=>{
  const files=new Set(["tool.py","bin/check.ps1","ci.py","android/app/build.gradle","android/app/src/main/java/site/Service.kt","src/main.ts","x.sql"]);
  it.each([
    [".github/workflows/build.yml","run: python ci.py","ci.py"],
    ["tool.py","import ci","ci.py"],
    ["bin/start.ps1","& ./check.ps1","bin/check.ps1"],
    ["android/settings.gradle","include ':app'","android/app/build.gradle"],
    ["android/app/src/main/AndroidManifest.xml",'<service android:name="site.Service"/>',"android/app/src/main/java/site/Service.kt"],
    ["tsconfig.json",'{"files":["src/main.ts"]}',"src/main.ts"]
  ])("returns an inventory-bound candidate in %s",(name,text,match)=>{
    expect(auxiliaryReferences(name,"\n"+text,files).get(match)).toBe(2);
  });
  it("does not execute or follow external, ambiguous and parent references",()=>{
    const paths=new Set([...files,"bin/ci.py"]);
    expect(auxiliaryReferences("bin/reader.py","# import tool\nimport ci\nrun('../x.sql')\nrun('/x.sql')",paths).size).toBe(0);
    expect(inputFamily("tests/node_modules/a/tool.py")).toBeUndefined();
    expect(archivedCopy("docs/ux/evidence/demo/before/android/Foo.kt")).toBe(true);
    expect(archivedCopy("android/app/src/main/java/Foo.kt")).toBe(false);
  });
  it("retains the two parser receipts while counting the common syntax report once",()=>{
    const scope={unknownRelations:3,truncated:false,parseFailures:[
      {path:"test.js",extractorId:"typescript-ast",message:"expected",line:21},
      {path:"test.js",extractorId:"typescript-application-query-discovery",message:"expected"}
    ],skippedInputs:[{path:"a.sql",reason:"Migration partially scanned without surviving catalog evidence.",impact:"unknown_impact"}]} as unknown as AnalysisScope;
    expect(inputCoverage(scope)).toMatchObject({failedPaths:1,distinctReports:1,failures:2,stages:{migration_partial:1}});
    expect(localGaps(scope,"a.sql",[])).toMatchObject({matches:1,gaps:[{path:"a.sql"}],workspaceUnknown:3});
    expect(localGaps(scope,"src.ts",["test.js"])).toMatchObject({matches:2});
    expect(inputCategory("x.js","Excluded by the generic dependency-store boundary")).toBe("dependency");
    expect(relationBreakdown(scope)).toBeUndefined();
  });
});
