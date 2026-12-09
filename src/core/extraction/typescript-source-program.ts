import ts from "typescript";

export function typeScriptSourceProgram(source: ts.SourceFile, text: string): ts.Program {
  const options: ts.CompilerOptions = {
    allowJs: true,
    noLib: true,
    noResolve: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.Latest,
  };
  const host: ts.CompilerHost = {
    ...ts.createCompilerHost(options, true),
    fileExists: file => file === source.fileName,
    getCanonicalFileName: file => file,
    getCurrentDirectory: () => "",
    getDefaultLibFileName: () => "",
    getNewLine: () => "\n",
    getSourceFile: file => file === source.fileName ? source : undefined,
    readFile: file => file === source.fileName ? text : undefined,
    useCaseSensitiveFileNames: () => true,
    writeFile: () => undefined,
  };
  return ts.createProgram([source.fileName], options, host);
}
