import { sha256 } from "../../../core/infrastructure/hash.js";

export const MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES = 63;
export type PostgresIdentifierDomain = "relation" | "constraint" | "routine" | "column";

const secretLikeIdentifier =
  /(?:ATLAS_SECRET_CANARY|(?:^|_)(?:api_?key|credential|jwt_?secret|password|private_?key|secret_?key|token)(?:$|_))/iu;
const redactedRelation = /^\[redacted-relation:[0-9a-f]{64}\]$/u;

export function isSecretLikePostgresIdentifier(name: string): boolean {
  return secretLikeIdentifier.test(name);
}

export function isAdmittedPostgresIdentifier(name: string): boolean {
  if (name.length === 0 || name.length > MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES || name.includes("\0")) return false;
  const bytes = Buffer.from(name, "utf8");
  return bytes.length <= MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES && bytes.toString("utf8") === name;
}

export function redactedPostgresIdentifier(name: string, domain: PostgresIdentifierDomain): string | undefined {
  if (!isSecretLikePostgresIdentifier(name) || !isAdmittedPostgresIdentifier(name)) return undefined;
  return `[redacted-${domain}:${sha256(`postgres-source-redacted-${domain}\0${name}`)}]`;
}

export function isRedactedPostgresRelation(name: string): boolean {
  return redactedRelation.test(name);
}

export function matchesPostgresRelationName(catalogName: string, requestedName: string): boolean {
  if (catalogName.length <= MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES) return catalogName === requestedName;
  // The printable catalog representation is never a SQL or application identifier.
  return isRedactedPostgresRelation(catalogName)
    ? catalogName === redactedPostgresIdentifier(requestedName, "relation")
    : catalogName === requestedName;
}
