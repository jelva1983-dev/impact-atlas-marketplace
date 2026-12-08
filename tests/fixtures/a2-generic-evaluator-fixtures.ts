import { createHash } from "node:crypto";

import type {
  A2AtlasProjection,
  A2EvaluationProtocol,
  A2OracleProjection
} from "../evaluation/a2-generic-evaluator.js";

const digest = (character: string): string =>
  `sha256:${character.repeat(64)}`;

function canonicalizeFixture(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeFixture);
  if (value !== null && typeof value === "object") {
    const input = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(input).sort().map((key) =>
      [key, canonicalizeFixture(input[key])]));
  }
  return value;
}

function fixtureDigest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonicalizeFixture(value)))
    .digest("hex")}`;
}

function fixtureProjectionDigest(atlas: A2AtlasProjection): string {
  const compare = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0;
  const projection = {
    ...atlas,
    failedAdmissionUnitIdentities:
      [...atlas.failedAdmissionUnitIdentities].sort(compare),
    items: [...atlas.items].map((item) => ({
      ...item,
      objects: [...item.objects].sort((left, right) => compare(
        `${left.objectIdentity}|${left.kindCode}`,
        `${right.objectIdentity}|${right.kindCode}`
      )),
      relations: [...item.relations].sort((left, right) => compare(
        [left.relationIdentity, left.kindCode, left.sourceIdentity,
          left.targetIdentity].join("|"),
        [right.relationIdentity, right.kindCode, right.sourceIdentity,
          right.targetIdentity].join("|")
      ))
    })).sort((left, right) => compare(left.itemIdentity, right.itemIdentity))
  };
  return fixtureDigest({
    schemaVersion: "impact-atlas.a2-atlas-projection-digest.v1",
    projection
  });
}

function fixtureExecutionReceipt(
  processRunIdentity: string,
  atlas: A2AtlasProjection
): string {
  return fixtureDigest({
    schemaVersion: "impact-atlas.a2-determinism-execution-receipt.v1",
    processRunIdentity,
    atlasProjectionDigest: fixtureProjectionDigest(atlas),
    identities: atlas.identities
  });
}

export const opaqueIdentity = (value: string): string =>
  `a2id:v1:opaque:${value.padStart(22, "0")}`;

export interface A2SyntheticFixture {
  readonly oracle: A2OracleProjection;
  readonly atlas: A2AtlasProjection;
  readonly protocol: A2EvaluationProtocol;
}

export function createA2SyntheticFixture(seed = "1"): A2SyntheticFixture {
  const corpusIdentity = opaqueIdentity(`corpus${seed}`);
  const generationIdentity = opaqueIdentity(`generation${seed}`);
  const itemOne = opaqueIdentity(`item${seed}a`);
  const itemTwo = opaqueIdentity(`item${seed}b`);
  const unitOne = opaqueIdentity(`unit${seed}a`);
  const unitTwo = opaqueIdentity(`unit${seed}b`);
  const excludedUnit = opaqueIdentity(`excluded${seed}`);
  const objectOne = opaqueIdentity(`object${seed}a`);
  const relationOne = opaqueIdentity(`relation${seed}a`);
  const sourceOne = opaqueIdentity(`source${seed}a`);
  const targetOne = opaqueIdentity(`target${seed}a`);
  const identities = Object.freeze({
    canonicalDevelopmentIdentity:
      "git-sha1:1111111111111111111111111111111111111111",
    verifiedProductIdentity:
      "git-sha1:2222222222222222222222222222222222222222",
    evaluatorIdentity: digest("3"),
    oracleIdentity: digest("4"),
    corpusGenerationIdentity: generationIdentity
  });
  const oracle: A2OracleProjection = Object.freeze({
    schemaVersion: "impact-atlas.a2-oracle-public-projection.v1",
    oracleVersion: "ORACLE_V1",
    corpusIdentity,
    corpusGenerationIdentity: generationIdentity,
    identities,
    semanticProfile: Object.freeze({
      dbMajorVersion: 15,
      profileCode: "POSTGRESQL_15_PRIMARY"
    }),
    eligibleUnitCount: 3,
    items: Object.freeze([
      Object.freeze({
        itemIdentity: itemOne,
        unitIdentity: unitOne,
        semanticFamily: "OBJECT_RELATION",
        truthClass: "SOURCE_STATIC_TRUTH",
        designation: "POSITIVE",
        expectedDiscovery: "DISCOVERED",
        expectedObjects: Object.freeze([
          Object.freeze({
            objectIdentity: objectOne,
            kindCode: "OBJECT_KIND"
          })
        ]),
        expectedRelations: Object.freeze([
          Object.freeze({
            relationIdentity: relationOne,
            kindCode: "RELATION_KIND",
            sourceIdentity: sourceOne,
            targetIdentity: targetOne
          })
        ]),
        expectedSecurity: Object.freeze({
          conclusionCode: "SECURITY_EXPECTED",
          statusCode: "CONFIRMED"
        }),
        expectedUnsupported: Object.freeze({
          expected: false,
          boundaryCode: null
        }),
        expectedCertainty: "EXACT",
        expectedDiagnosticCode: "DIAGNOSTIC_EXPECTED",
        provenanceDigest: digest("5")
      }),
      Object.freeze({
        itemIdentity: itemTwo,
        unitIdentity: unitTwo,
        semanticFamily: "DEPLOYED_BOUNDARY",
        truthClass: "DEPLOYED_STATE_UNKNOWN",
        designation: "NEGATIVE",
        expectedDiscovery: "NOT_APPLICABLE",
        expectedObjects: Object.freeze([]),
        expectedRelations: Object.freeze([]),
        expectedSecurity: Object.freeze({
          conclusionCode: "DEPLOYED_UNOBSERVED",
          statusCode: "UNRESOLVED"
        }),
        expectedUnsupported: Object.freeze({
          expected: true,
          boundaryCode: "DEPLOYED_STATE_UNAVAILABLE"
        }),
        expectedCertainty: "UNKNOWN",
        expectedDiagnosticCode: "UNSUPPORTED_BOUNDARY",
        provenanceDigest: digest("6")
      })
    ]),
    exclusions: Object.freeze([
      Object.freeze({
        unitIdentity: excludedUnit,
        reasonCode: "GENERATED_VENDOR_EXCLUDED"
      })
    ]),
    provenance: Object.freeze({
      manifestDigest: digest("7"),
      licenseDigest: digest("8"),
      provenanceReceiptDigest: digest("9"),
      exclusionLedgerDigest: digest("a")
    })
  });
  const atlas: A2AtlasProjection = Object.freeze({
    schemaVersion: "impact-atlas.a2-atlas-result-public-projection.v1",
    corpusIdentity,
    corpusGenerationIdentity: generationIdentity,
    identities,
    admittedUnitCount: 2,
    failedAdmissionUnitCount: 0,
    failedAdmissionUnitIdentities: Object.freeze([]),
    items: Object.freeze([
      Object.freeze({
        itemIdentity: itemOne,
        unitIdentity: unitOne,
        designation: "POSITIVE",
        truthClass: "SOURCE_STATIC_TRUTH",
        discovery: "DISCOVERED",
        objects: oracle.items[0]?.expectedObjects ?? [],
        relations: oracle.items[0]?.expectedRelations ?? [],
        security: oracle.items[0]?.expectedSecurity ?? null,
        unsupported: Object.freeze({ emitted: false, boundaryCode: null }),
        certainty: "EXACT",
        diagnosticCode: "DIAGNOSTIC_EXPECTED",
        unknown: false,
        unattributed: false,
        deployedStateClaimed: false
      }),
      Object.freeze({
        itemIdentity: itemTwo,
        unitIdentity: unitTwo,
        designation: "NEGATIVE",
        truthClass: "DEPLOYED_STATE_UNKNOWN",
        discovery: "NOT_APPLICABLE",
        objects: Object.freeze([]),
        relations: Object.freeze([]),
        security: oracle.items[1]?.expectedSecurity ?? null,
        unsupported: Object.freeze({
          emitted: true,
          boundaryCode: "DEPLOYED_STATE_UNAVAILABLE"
        }),
        certainty: "UNKNOWN",
        diagnosticCode: "UNSUPPORTED_BOUNDARY",
        unknown: true,
        unattributed: true,
        deployedStateClaimed: false
      })
    ])
  });
  const protocol: A2EvaluationProtocol = Object.freeze({
    evidenceClass: "SYNTHETIC_DEV_ONLY",
    lifecycleEvents: Object.freeze([
      Object.freeze({
        state: "CORPUS_A_CALIBRATION",
        receiptIdentity: digest("b")
      }),
      Object.freeze({
        state: "THRESHOLDS_PENDING",
        receiptIdentity: digest("c")
      })
    ]),
    repeatResults: Object.freeze([
      Object.freeze({
        processRunIdentity: digest("d"),
        executionReceiptIdentity: fixtureExecutionReceipt(digest("d"), atlas),
        atlasProjection: atlas
      }),
      Object.freeze({
        processRunIdentity: digest("e"),
        executionReceiptIdentity: fixtureExecutionReceipt(digest("e"), atlas),
        atlasProjection: atlas
      })
    ])
  });
  return Object.freeze({ oracle, atlas, protocol });
}
