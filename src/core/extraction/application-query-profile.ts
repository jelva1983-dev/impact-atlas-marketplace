import type ts from "typescript";

import type { AnalysisProfile } from "../domain/index.js";
import {
  extractProfileConstraint
} from "./profile-condition.js";

export function applicationQueryAppliesToProfile(
  node: ts.Node,
  profile: AnalysisProfile | undefined
): boolean {
  if (profile === undefined) {
    return true;
  }
  const constraint = extractProfileConstraint(node);
  return (
    (constraint?.modes === undefined ||
      constraint.modes.includes(profile.mode)) &&
    (constraint?.targets === undefined ||
      constraint.targets.includes(profile.target))
  );
}
