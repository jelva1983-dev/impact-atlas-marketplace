import { WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT } from "./windows-native-private-storage.js";

export interface WindowsNativeEmbeddedBuildIdentity {
  readonly staged: boolean;
  readonly artifactName: typeof WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT;
  readonly artifactSha256: string | null;
  readonly artifactSize: number | null;
  readonly platform: "win32";
  readonly architecture: "x64";
  readonly nodeVersion: "24.18.0";
  readonly nodeApiVersion: 10;
}

// The explicit native staging step replaces this sentinel only inside its
// isolated runtime stage. Source builds and ordinary package installs never
// discover, build, download, or authorize a native artifact at runtime.
export const windowsNativeEmbeddedBuildIdentity: WindowsNativeEmbeddedBuildIdentity =
  Object.freeze({
    staged: false,
    artifactName: WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT,
    artifactSha256: null,
    artifactSize: null,
    platform: "win32",
    architecture: "x64",
    nodeVersion: "24.18.0",
    nodeApiVersion: 10
  });
