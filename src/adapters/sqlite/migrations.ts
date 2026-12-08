export interface SqliteMigration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
}

export const sqliteMigrations: readonly SqliteMigration[] = [
  {
    version: 1,
    description: "immutable graph generations, leases, and extractor cache",
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        description TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE generations (
        snapshot_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        overlay_id TEXT NOT NULL,
        profiles_key TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        semantic_hash TEXT NOT NULL,
        entity_count INTEGER NOT NULL CHECK (entity_count >= 0),
        edge_count INTEGER NOT NULL CHECK (edge_count >= 0),
        published_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX generations_lookup_idx
        ON generations(project_id, worktree_id, profiles_key, published_at);

      CREATE TABLE generation_entities (
        snapshot_id TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        entity_id TEXT NOT NULL,
        entity_json TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, entity_id),
        UNIQUE (snapshot_id, ordinal)
      ) STRICT;

      CREATE TABLE generation_edges (
        snapshot_id TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        edge_id TEXT NOT NULL,
        edge_json TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, edge_id),
        UNIQUE (snapshot_id, ordinal)
      ) STRICT;

      CREATE TABLE current_generations (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profiles_key TEXT NOT NULL,
        snapshot_id TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        PRIMARY KEY (project_id, worktree_id, profiles_key)
      ) STRICT;

      CREATE TABLE project_locks (
        project_id TEXT PRIMARY KEY,
        owner_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE extractor_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      ) STRICT;

      CREATE TRIGGER generations_immutable_update
      BEFORE UPDATE ON generations
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation');
      END;

      CREATE TRIGGER generations_immutable_delete
      BEFORE DELETE ON generations
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation');
      END;

      CREATE TRIGGER entities_immutable_update
      BEFORE UPDATE ON generation_entities
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation entity');
      END;

      CREATE TRIGGER entities_immutable_delete
      BEFORE DELETE ON generation_entities
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation entity');
      END;

      CREATE TRIGGER edges_immutable_update
      BEFORE UPDATE ON generation_edges
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation edge');
      END;

      CREATE TRIGGER edges_immutable_delete
      BEFORE DELETE ON generation_edges
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation edge');
      END;
    `
  },
  {
    version: 2,
    description: "separate current generations by analysis context",
    sql: `
      ALTER TABLE generations
        ADD COLUMN analysis_context_id TEXT NOT NULL
        DEFAULT 'source-only-v1';

      DROP INDEX generations_lookup_idx;
      CREATE INDEX generations_lookup_idx
        ON generations(
          project_id,
          worktree_id,
          profiles_key,
          analysis_context_id,
          published_at
        );

      ALTER TABLE current_generations
        RENAME TO current_generations_v1;

      CREATE TABLE current_generations (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profiles_key TEXT NOT NULL,
        analysis_context_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        PRIMARY KEY (
          project_id,
          worktree_id,
          profiles_key,
          analysis_context_id
        )
      ) STRICT;

      INSERT INTO current_generations(
        project_id,
        worktree_id,
        profiles_key,
        analysis_context_id,
        snapshot_id
      )
      SELECT
        project_id,
        worktree_id,
        profiles_key,
        'source-only-v1',
        snapshot_id
      FROM current_generations_v1;

      DROP TABLE current_generations_v1;

      CREATE TRIGGER current_generation_identity_insert
      BEFORE INSERT ON current_generations
      WHEN NOT EXISTS (
        SELECT 1
        FROM generations
        WHERE snapshot_id = NEW.snapshot_id
          AND project_id = NEW.project_id
          AND worktree_id = NEW.worktree_id
          AND profiles_key = NEW.profiles_key
          AND analysis_context_id = NEW.analysis_context_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'generation identity mismatch');
      END;

      CREATE TRIGGER current_generation_identity_update
      BEFORE UPDATE ON current_generations
      WHEN NOT EXISTS (
        SELECT 1
        FROM generations
        WHERE snapshot_id = NEW.snapshot_id
          AND project_id = NEW.project_id
          AND worktree_id = NEW.worktree_id
          AND profiles_key = NEW.profiles_key
          AND analysis_context_id = NEW.analysis_context_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'generation identity mismatch');
      END;
    `
  },
  {
    version: 3,
    description: "bind persistence identities to canonical worktree roots",
    sql: `
      CREATE TABLE workspace_identity_bindings (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        canonical_root TEXT NOT NULL,
        PRIMARY KEY (project_id, worktree_id)
      ) STRICT;

      INSERT INTO workspace_identity_bindings(
        project_id,
        worktree_id,
        canonical_root
      )
      SELECT
        project_id,
        worktree_id,
        json_extract(metadata_json, '$.workspace.identity.root')
      FROM generations
      GROUP BY
        project_id,
        worktree_id,
        json_extract(metadata_json, '$.workspace.identity.root');

      CREATE TRIGGER workspace_identity_bindings_immutable_update
      BEFORE UPDATE ON workspace_identity_bindings
      BEGIN
        SELECT RAISE(ABORT, 'immutable workspace identity binding');
      END;

      CREATE TRIGGER workspace_identity_bindings_immutable_delete
      BEFORE DELETE ON workspace_identity_bindings
      BEGIN
        SELECT RAISE(ABORT, 'immutable workspace identity binding');
      END;
    `
  },
  {
    version: 4,
    description: "persist immutable generation report source projections",
    sql: `
      CREATE TABLE generation_report_projections (
        snapshot_id TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE CASCADE,
        projection_version TEXT NOT NULL,
        projection_hash TEXT NOT NULL,
        projection_json TEXT NOT NULL,
        byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, projection_version)
      ) STRICT;

      CREATE TRIGGER generation_report_projections_immutable_update
      BEFORE UPDATE ON generation_report_projections
      BEGIN
        SELECT RAISE(ABORT, 'immutable generation report projection');
      END;
    `
  },
  {
    version: 5,
    description: "persist versioned workspace calibration and immutable validation receipts",
    sql: `
      CREATE TABLE workspace_calibrations (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        calibration_schema_version TEXT NOT NULL,
        record_json TEXT NOT NULL,
        record_hash TEXT NOT NULL,
        byte_count INTEGER NOT NULL
          CHECK (byte_count >= 0 AND byte_count <= 4194304),
        validation_sequence INTEGER NOT NULL
          CHECK (validation_sequence >= 1),
        current_generation TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        current_revision TEXT NOT NULL,
        current_overlay_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (
          project_id,
          worktree_id,
          profile_id,
          calibration_schema_version
        )
      ) STRICT;

      CREATE TABLE calibration_validation_receipts (
        receipt_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        calibration_schema_version TEXT NOT NULL,
        validation_sequence INTEGER NOT NULL
          CHECK (validation_sequence >= 1),
        generation TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        receipt_json TEXT NOT NULL,
        receipt_hash TEXT NOT NULL,
        byte_count INTEGER NOT NULL
          CHECK (byte_count >= 0 AND byte_count <= 262144),
        validated_at TEXT NOT NULL,
        UNIQUE (
          project_id,
          worktree_id,
          profile_id,
          calibration_schema_version,
          validation_sequence
        )
      ) STRICT;

      CREATE TRIGGER calibration_receipts_immutable_update
      BEFORE UPDATE ON calibration_validation_receipts
      BEGIN
        SELECT RAISE(ABORT, 'immutable calibration validation receipt');
      END;

      CREATE TRIGGER calibration_receipts_immutable_delete
      BEFORE DELETE ON calibration_validation_receipts
      BEGIN
        SELECT RAISE(ABORT, 'immutable calibration validation receipt');
      END;
    `
  },
  {
    version: 6,
    description: "retain normalized per-entity module eligibility decisions",
    sql: `
      CREATE TABLE calibration_entity_eligibility (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        calibration_schema_version TEXT NOT NULL,
        eligibility_policy_version TEXT NOT NULL,
        generation TEXT NOT NULL
          REFERENCES generations(snapshot_id) ON DELETE RESTRICT,
        entity_id TEXT NOT NULL,
        eligibility_class TEXT NOT NULL,
        module_eligible INTEGER NOT NULL CHECK (module_eligible IN (0, 1)),
        reason TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        decision_hash TEXT NOT NULL,
        PRIMARY KEY (
          project_id, worktree_id, profile_id,
          calibration_schema_version, eligibility_policy_version,
          generation, entity_id
        )
      ) STRICT;

      CREATE INDEX calibration_entity_eligibility_generation
      ON calibration_entity_eligibility(
        generation, profile_id, eligibility_policy_version, eligibility_class
      );

      CREATE TRIGGER calibration_entity_eligibility_immutable_update
      BEFORE UPDATE ON calibration_entity_eligibility
      BEGIN
        SELECT RAISE(ABORT, 'immutable calibration entity eligibility');
      END;

      CREATE TRIGGER calibration_entity_eligibility_immutable_delete
      BEFORE DELETE ON calibration_entity_eligibility
      BEGIN
        SELECT RAISE(ABORT, 'immutable calibration entity eligibility');
      END;
    `
  },
  {
    version: 7,
    description: "retain independently verified workspace source links",
    sql: `
      CREATE TABLE verified_source_links (
        project_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        profiles_key TEXT NOT NULL,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        test_hash TEXT NOT NULL,
        target_hash TEXT NOT NULL,
        target_path TEXT NOT NULL,
        read_line INTEGER NOT NULL CHECK (read_line > 0),
        verified_snapshot_id TEXT NOT NULL,
        PRIMARY KEY (project_id, worktree_id, profiles_key, source_id, target_id)
      ) STRICT;
    `
  },
  {
    version: 8,
    description: "generation-bound optional client test observations",
    sql: `
      CREATE TABLE test_traces (
        snapshot_id TEXT NOT NULL REFERENCES generations(snapshot_id),
        profile TEXT NOT NULL, test_path TEXT NOT NULL, run_id TEXT NOT NULL,
        pairs INTEGER NOT NULL CHECK (pairs BETWEEN 1 AND 256),
        trace_json TEXT NOT NULL,
        PRIMARY KEY (snapshot_id,profile,test_path,run_id)
      ) STRICT;
    `
  }
];
