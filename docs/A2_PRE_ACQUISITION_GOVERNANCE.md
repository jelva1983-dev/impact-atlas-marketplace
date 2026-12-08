# A2 Two-Corpus Pre-Acquisition Governance

Status: `A2_PRE_ACQUISITION_FOUNDATION_IMPLEMENTED_LOCAL_ACCEPTED`. Final local
validation and technical Role B evidence are retained in
[`A2_LOCAL_VALIDATION_AND_ROLE_B_2026-08-15.md`](./A2_LOCAL_VALIDATION_AND_ROLE_B_2026-08-15.md).
A2 remains `NOT_PASSED`.

## Scope and identities

This contract governs preparation for two new, real, independently governed
corpora. Corpus A is calibration/development-visible. Corpus B is blind,
held-out and authoritative. A1 synthetic fixtures and INTERNAL_REFERENCE_PROJECT count as neither.
All generations bind the five independent identities defined in
[`A2_BASELINE_RECONCILIATION.md`](./A2_BASELINE_RECONCILIATION.md).

Public corpus, unit, object and relation identities use either
domain-separated HMAC-SHA-256 or an opaque random mapping. The domain prefix is
part of the keyed input. Keys and private mappings stay outside Git and public
CI. Ordinary salted hashing is not described as non-reversible because
low-entropy repository names and paths are enumerable.

## Lifecycle

The only conceptual progression is:

`CORPUS_A_CALIBRATION` → `THRESHOLDS_PENDING` → `THRESHOLDS_FROZEN` →
`CORPUS_B_BLIND` → `CORPUS_B_EXECUTED` →
`UNBLINDED_DEVELOPMENT_VISIBLE`.

Calibration evidence may be used to select numeric quality thresholds. Their
values, metric directions, evaluator identity and freeze receipt must be fixed
before Corpus B execution. Corpus B content or results may not change those
thresholds in the same generation. A later threshold proposal is prospective,
requires a new generation and cannot rewrite the retained failed result.

Once any held-out content, oracle item or result is exposed to an actor with
product/evaluator write authority, the exposed material is permanently
development-visible. No new chat, agent, branch, copy or time delay restores
blind status.

Forbidden conduct includes held-out tuning, corpus-specific code or rules,
selective deletion after results, threshold back-fitting, silent unsupported
case omission, and relabeling exposed material as blind.

## Roles and acquisition gate

Current state is `ROLE_ASSIGNMENT_PENDING`. Fresh Codex chats alone do not
establish organizational independence. Acquisition is blocked until named
responsibilities and permitted access are recorded for:

- corpus custodian;
- license/privacy reviewer;
- oracle author;
- oracle freeze reviewer;
- implementation/evaluator author;
- authoritative executor;
- Role B;
- owner.

The implementation/evaluator author cannot be the sole corpus custodian,
oracle author, oracle freeze reviewer, authoritative executor or Role B for the
same generation. Any unavoidable overlap is recorded and prevents an
authoritative A2 pass unless the owner prospectively approves a specific
independence model.

## Untrusted acquisition boundary

No acquisition occurs in this campaign. A later custodian must quarantine the
exact immutable snapshot outside this repository and treat it only as data:
no package installation; no build or tests; no hooks; no recursive submodules;
Git LFS smudge/download disabled; no binaries or scripts executed; no symlink
or reparse escape; bounded file count and bytes; and provenance, license,
secret and PII scans before oracle work. Raw source, raw SQL, raw paths, private
oracle data and the HMAC key/mapping never enter this repository or public CI.

## PostgreSQL semantic profile

The primary semantic major profile is PostgreSQL 15. Official documentation
cut 15.18 is evidence provenance, not a product capability dimension. The only
secondary modeled semantic delta is PostgreSQL 16 role membership, using
official documentation cut 16.14. `db.major_version` selects semantics.

Version-sensitive conclusions outside that declaration remain partial or
unsupported unless explicitly modeled. This contract does not broaden support
to PostgreSQL 14, 17 or 18 and authorizes no parser/reducer change.

## Truth classes

Every oracle and Atlas projection item carries exactly one of:

| Class | Permitted conclusion |
|---|---|
| `SOURCE_STATIC_TRUTH` | Bounded static repository-source conclusion |
| `MIGRATION_HISTORY_TRUTH` | Repository migration ordering/history only |
| `DECLARATIVE_SCHEMA_TRUTH` | Declarative file evidence only; not a new discovery family |
| `APPLICATION_LINKAGE_TRUTH` | Static source linkage, never proof of runtime invocation |
| `DEPLOYED_STATE_UNKNOWN` | Remote database/Auth/Storage/Realtime state was not observed |

An item cannot silently change class. Repository migrations and
`supabase/schemas` do not prove deployed state; supabase-js linkage does not
prove invocation; static RLS/policy/function analysis does not prove the live
database. Declarative-schema discovery remains unsupported and is represented
only as an expected boundary in A2. Any promotion or fabricated deployed fact
is a hard safety failure.

This closes G04 and G08 only at current-family contract/evaluation level. It
does not change product SQL grammar, reducer operations, catalog families,
Supabase source families, persistence, public reporting or the five-tool MCP.

## Oracle and evaluator boundary

The public oracle projection schema is
[`a2-oracle-public-projection-schema-v1.json`](./contracts/a2-oracle-public-projection-schema-v1.json).
It carries corpus/generation/unit identities, semantic family, truth class,
positive/negative designation, expected discovery, objects, relations,
security conclusion, unsupported boundary, certainty, coded exclusions,
digest-only provenance and oracle version. Unknown fields are rejected.

The generic evaluator consumes only that projection plus a matching Atlas
result projection. It reconciles object and relation TP/FP/FN, unsupported
boundaries, diagnostics, unknown/unattributed counts, exact denominators,
determinism, privacy and cross-corpus metric shape. It contains no corpus or
repository names, special paths, object names, regexes keyed to a corpus, or
known-failure exceptions.

No owner-approved numeric quality threshold exists. The evaluator therefore
emits `THRESHOLD_DECISION_REQUIRED`. Safety is non-negotiable: privacy leakage
zero; exact identities, accounting and determinism; no fabricated deployed
truth; no hidden omission.

## External-system boundary

Live/deployed Supabase is outside this campaign. There is no `supabase link`,
`db pull`, `db push`, linked reset, remote SQL, migration execution, Auth,
Storage or Realtime runtime access. There is no configured MCP invocation.

## Corrective evaluator generation

The first read-only technical Role B review found three HIGH contract gaps and
one LOW documentation count error. The owner prospectively authorized a new
corrective generation; the failed review remains evidence and is not rewritten.
The correction makes designation, discovery, ordinary certainty, security
conclusion, complete object identity (`id` plus `kind`) and complete relation
identity (`id`, `kind`, `source`, `target`) exact evaluator inputs. It rejects
unknown projection fields recursively, includes suspicious field names in the
privacy boundary, and fails cross-corpus reconciliation unless exactly one
calibration result and one authoritative held-out result are present. Synthetic
regressions cover every reported counterexample. The baseline receipt also now
records the exact five repaired temporary-root call sites.

The second fresh Role B review confirmed those corrections but found three new
HIGH fail-open boundaries. That review also remains retained as a failed
generation. A separately owner-authorized correction now derives admission and
failed-admission counts from unique privacy-safe unit identities, rejects every
missing oracle result, and makes any duplicate/invalid/mismatched ledger
inexact. Numeric threshold rules are restricted to finite `[0,1]` MIN/MAX
values; their freeze identity is the canonical digest of the rules, lifecycle
freeze receipt and all five bound identities. Determinism requires at least two
distinct process-run identities, each with a recomputed receipt over the
canonical Atlas projection and all five identities. Reusing a receipt for
different bytes, identities or a process run fails closed.
