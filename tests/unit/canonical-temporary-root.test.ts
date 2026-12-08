import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

function remove(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

describe("createCanonicalTemporaryRoot", () => {
  it("creates a removable root with its native filesystem identity", () => {
    const root = createCanonicalTemporaryRoot("atlas-canonical-temp-");
    try {
      expect(existsSync(root)).toBe(true);
      expect(root).toBe(realpathSync.native(root));
    } finally {
      remove(root);
    }
    expect(existsSync(root)).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "canonicalizes a trusted root created through a TEMP/TMP junction without leaking environment changes",
    () => {
      const container = createCanonicalTemporaryRoot("atlas-temp-alias-");
      const target = path.join(container, "target");
      const alias = path.join(container, "alias");
      const previousTemp = process.env.TEMP;
      const previousTmp = process.env.TMP;
      let root: string | undefined;
      mkdirSync(target);
      symlinkSync(target, alias, "junction");

      try {
        process.env.TEMP = alias;
        process.env.TMP = alias;
        root = createCanonicalTemporaryRoot("atlas-through-alias-");

        expect(root).toBe(realpathSync.native(root));
        expect(root.startsWith(`${alias}${path.sep}`)).toBe(false);
        expect(root.startsWith(`${realpathSync.native(target)}${path.sep}`))
          .toBe(true);
      } finally {
        if (previousTemp === undefined) {
          delete process.env.TEMP;
        } else {
          process.env.TEMP = previousTemp;
        }
        if (previousTmp === undefined) {
          delete process.env.TMP;
        } else {
          process.env.TMP = previousTmp;
        }
        remove(container);
      }

      expect(process.env.TEMP).toBe(previousTemp);
      expect(process.env.TMP).toBe(previousTmp);
      expect(root).toBeDefined();
    }
  );

  it("does not accept or canonicalize caller-supplied child paths", () => {
    const root = createCanonicalTemporaryRoot("atlas-canonical-boundary-");
    const target = path.join(root, "target");
    const adversarialChild = path.join(root, "alias");
    let nextRoot: string | undefined;
    try {
      mkdirSync(target);
      symlinkSync(
        target,
        adversarialChild,
        process.platform === "win32" ? "junction" : "dir"
      );

      expect(realpathSync.native(adversarialChild)).not.toBe(adversarialChild);
      nextRoot = createCanonicalTemporaryRoot("atlas-canonical-next-");
      expect(nextRoot).not.toBe(adversarialChild);
      expect(realpathSync.native(adversarialChild)).not.toBe(adversarialChild);
    } finally {
      if (nextRoot !== undefined) {
        remove(nextRoot);
      }
      remove(root);
    }
  });
});
