export function fileKey(projectId: string, filePath: string): string {
  return `${projectId}:file:${filePath}`;
}

export function moduleKey(projectId: string, filePath: string): string {
  return `${projectId}:module:${filePath}`;
}

export function symbolKey(
  projectId: string,
  filePath: string,
  symbolName: string
): string {
  return `${moduleKey(projectId, filePath)}#${symbolName}`;
}

export function externalKey(projectId: string, packageName: string): string {
  return `${projectId}:external:${packageName}`;
}

export function testKey(projectId: string, filePath: string): string {
  return `${projectId}:test:${filePath}`;
}
export function sourceInvocationKey(location: {
  readonly path: string; readonly startLine: number; readonly startColumn: number
}, profile: string): string {
  return JSON.stringify([location.path, location.startLine, location.startColumn, profile]);
}
