/* IEI SeqDB · in-browser SQLite sample database */
(function () {
  "use strict";
  var READ_ONLY_DEMO = true; // public demo: bundled data only, no browser persistence, no edits
  var EMPTY_SHELL = false;      // true when no mounted database is present (schema-only empty.sqlite)
  var DB_STATE = "bundled";     // "loaded" (mounted volume) | "empty" | "static"

  var SQL = null;
  var db = null;
  var BUNDLED_BYTES = null;
  var DATASET_VERSION = "—";
  var APP_VERSION = "v4.6";
  var SNAPSHOT_KEY = "snapshots";
  var LEGACY_SNAPSHOT_KEY = "snapshot:last";
  var SNAPSHOT_LIMIT = 5;

  var SAMPLES = [];
  var SAMPLE_BY_ID = {};
  var GENES = [];
  var GENE_BY_NAME = new Map();
  var CLINICIANS = [];
  var DIAGNOSES = [];
  var PATIENTS = [];
  var VARIANTS = [];
  var PROJECTS = [];
  var DX_COUNTS = new Map();
  var YEAR_COUNTS = new Map();
  var FILES = null;
  var FILE_TOTAL = { count: 0, bytes: 0, types: {} };
  var SAMPLE_FILE_COUNTS = new Map();

  var persistence = {
    available: typeof indexedDB !== "undefined" && !READ_ONLY_DEMO,
    source: "bundled",
    savedAt: null,
    failed: false,
    lastError: ""
  };
  var DB_INSTANCE_SEQ = 0;
  var activeDbToken = 0;
  var snapshotCache = [];
  var snapshotLoaded = false;
  var writeQueue = Promise.resolve();

  var PROJECT_ORDER = { "WES-IEI": 0, "WES-aGal": 1, "WES-Lymphoma": 2, "WGS": 3 };
  var PROJECT_CLS = { "WES-IEI": "iei", "WES-aGal": "agal", "WES-Lymphoma": "lym", "WGS": "wgs" };

  var STOPWORDS = new Set([
    "unsolved", "pool", "yes", "no", "na", "none", "unknown", "not", "and", "or",
    "the", "in", "of", "for", "neg", "negative", "positive", "vus", "likely",
    "pathogenic", "het", "hom", "hemi", "maybe", "possible", "candidate",
    "del", "deletion", "intronic", "wildtype", "wt", "pep", "mutation", "variant",
    "missense", "nonsense", "truncating", "splice", "splicing", "frameshift"
  ]);
  var ALIASES = {
    PI3KCD: "PIK3CD", PI3KR1: "PIK3R1", PRCKD: "PRKCD",
    PTSPIP1: "PSTPIP1", NEHJ1: "NHEJ1", SMEA3E: "SEMA3E", TRMP7: "TRPM7"
  };

  var state = {
    gene: "",
    text: "",
    project: "all",
    method: "all",
    specimen: "all",
    dx: "all",
    year: "all",
    status: "all",
    gap: "all",
    sort: "year-desc",
    page: 1,
    pageSize: 15,
    geneViewQuery: "",
    geneSort: "count-desc",
    genePage: 1,
    genePageSize: 24,
    fileQuery: "",
    fileType: "all",
    filePage: 1,
    filePageSize: 30,
    summaryTab: "clinicians",
    summaryQuery: ""
  };

  var lastTrigger = null;
  var toastTimer = null;
  var filesLoading = false;
  var filesFailed = false;
  var DELETED = [];
  var DELETED_BY_ID = {};
  var DUPLICATE_IDS = new Set();
  var QUALITY = {};
  var AUDIT_RECENT = [];
  var AUDIT_ALL = [];
  var masked = false;
  var editingSampleId = null;
  var batchMode = false;
  var batchSelected = new Set();
  var CURRENT_PAGE_IDS = [];
  var SCHEMA_VERSION = "3";
  var pendingNotice = "";

  var CURATION_LABELS = {
    published: "Published",
    submitted: "Submitted",
    confirmed: "Validated",
    candidate: "Pending validation",
    pending: "Pending curation"
  };

  var $ = function (id) { return document.getElementById(id); };

  /** Escape HTML special characters to prevent injection. */
  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /** Show empty values as an em dash. */
  function dash(value) { return value ? value : "—"; }

  /** Format an integer with thousands separators. */
  function formatInt(n) {
    return Number(n || 0).toLocaleString("en-US");
  }

  /** Format a byte count as KB/MB/GB/TB. */
  function formatBytes(n) {
    if (!n || n <= 0) return "0 B";
    var units = ["B", "KB", "MB", "GB", "TB", "PB"];
    var value = n;
    var i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
    var rounded = value >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
    return rounded + " " + units[i];
  }

  /** Truncate text to a length and append an ellipsis. */
  function truncate(text, max) {
    if (!text) return "";
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  /** Format an ISO timestamp as local readable time. */
  function formatDateTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  /* ---------------- SQLite helpers ---------------- */

  /** Run a query and return an array of row objects. */
  function queryAll(sql, params) {
    var stmt = db.prepare(sql);
    try {
      if (params) stmt.bind(params);
      var rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  /** Run a query and return the first row's first column. */
  function scalar(sql, params) {
    var rows = queryAll(sql, params);
    if (!rows.length) return null;
    var key = Object.keys(rows[0])[0];
    return rows[0][key];
  }

  /** Run a write statement with bound parameters. */
  function runSql(sql, params) {
    db.run(sql, params || []);
  }

  /** Check that a database has the columns v_samples needs. */
  function dbIsUsable(candidate) {
    try {
      candidate.exec("SELECT sample_type, clinician, dx_group FROM v_samples LIMIT 1");
      candidate.exec("SELECT COUNT(*) FROM sample_genes");
      candidate.exec("SELECT COUNT(*) FROM files");
      return true;
    } catch (err) {
      return false;
    }
  }

  /** Read meta.schema_version. */
  function getSchemaVersion() {
    return readSchemaVersion(db);
  }

  /** Read the schema version from a database; treat unreadable ones as the old version 2. */
  function readSchemaVersion(database) {
    try {
      var result = database.exec("SELECT value FROM meta WHERE key = 'schema_version'");
      if (result.length && result[0].values.length && result[0].values[0][0] != null) {
        return String(result[0].values[0][0]);
      }
    } catch (err) { /* Handled by the structure check / migration flow */ }
    return "2";
  }

  /** v4 structural integrity check, so a database that merely answers sample queries is not treated as safe to migrate or import. */
  function dbHasV4Structures(database) {
    var requiredTables = [
      "patients", "families", "sequencing_runs", "sample_files", "variants",
      "sample_variants", "variant_evidence", "sample_hpo", "audit_log"
    ];
    try {
      requiredTables.forEach(function (table) {
        database.exec("SELECT COUNT(*) FROM " + table);
      });
      database.exec("SELECT patient_id, family_id, sex, birth_year FROM v_samples LIMIT 1");
      database.exec("SELECT COUNT(*) FROM v_patient_summary");
      database.exec("SELECT COUNT(*) FROM v_variant_summary");
      return true;
    } catch (err) {
      return false;
    }
  }

  /** Add a column to the samples table safely. */
  function addColumnIfMissing(definition) {
    try {
      db.run("ALTER TABLE samples ADD COLUMN " + definition);
    } catch (err) {
      /* column already exists */
    }
  }

  /** Migrate a v2 database to v3 (soft delete / audit / QC). */
  function migrateToV3() {
    db.run("BEGIN");
    try {
      addColumnIfMissing("is_deleted INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing("deleted_at TEXT");
      addColumnIfMissing("deleted_by TEXT");
      addColumnIfMissing("updated_at TEXT");
      addColumnIfMissing("updated_by TEXT");
      addColumnIfMissing("curation_status TEXT");
      addColumnIfMissing("sample_type TEXT");

      db.run("CREATE TABLE IF NOT EXISTS audit_log (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, entity TEXT NOT NULL, " +
        "entity_id TEXT, before_json TEXT, after_json TEXT, actor TEXT, created_at TEXT NOT NULL)");
      db.run("CREATE TABLE IF NOT EXISTS diagnosis_aliases (" +
        "raw_text TEXT PRIMARY KEY, diagnosis_id INTEGER NOT NULL REFERENCES diagnoses(id))");
      db.run("CREATE TABLE IF NOT EXISTS gene_aliases (" +
        "alias TEXT PRIMARY KEY, canonical TEXT NOT NULL, note TEXT)");
      db.run("CREATE INDEX IF NOT EXISTS idx_samples_deleted ON samples(is_deleted)");
      db.run("CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id)");

      Object.keys(ALIASES).forEach(function (alias) {
        db.run("INSERT OR IGNORE INTO gene_aliases (alias, canonical, note) VALUES (?,?,?)",
          [alias, ALIASES[alias], "symbol normalization"]);
      });

      var geneRows = queryAll("SELECT sample_id, gene, role FROM sample_genes");
      geneRows.forEach(function (row) {
        var canonical = ALIASES[row.gene] || row.gene;
        if (canonical === row.gene) return;
        var existingRole = scalar("SELECT role FROM sample_genes WHERE sample_id = ? AND gene = ?",
          [row.sample_id, canonical]);
        db.run("DELETE FROM sample_genes WHERE sample_id = ? AND gene = ?", [row.sample_id, row.gene]);
        if (existingRole) {
          if (row.role === "primary" && existingRole !== "primary") {
            db.run("UPDATE sample_genes SET role = 'primary' WHERE sample_id = ? AND gene = ?",
              [row.sample_id, canonical]);
          }
        } else {
          db.run("INSERT INTO sample_genes (sample_id, gene, role) VALUES (?,?,?)",
            [row.sample_id, canonical, row.role]);
        }
      });

      db.run("DELETE FROM diagnosis_aliases");
      db.run("INSERT OR REPLACE INTO diagnosis_aliases (raw_text, diagnosis_id) " +
        "SELECT diagnosis_raw, diagnosis_id FROM samples " +
        "WHERE diagnosis_raw IS NOT NULL AND diagnosis_raw <> '' AND diagnosis_id IS NOT NULL " +
        "GROUP BY diagnosis_raw");

      db.run("UPDATE samples SET curation_status = CASE " +
        "WHEN LOWER(COALESCE(published, '')) LIKE 'yes%' THEN 'published' " +
        "WHEN LOWER(COALESCE(published, '')) LIKE '%submit%' OR LOWER(COALESCE(published, '')) LIKE '%revision%' THEN 'submitted' " +
        "WHEN sanger = 'Yes' OR functional = 'Yes' THEN 'confirmed' " +
        "WHEN top_gene IS NOT NULL AND top_gene <> '' AND LOWER(top_gene) <> 'unsolved' THEN 'candidate' " +
        "ELSE 'pending' END WHERE curation_status IS NULL");

      db.exec("DROP VIEW IF EXISTS v_samples; " +
        "DROP VIEW IF EXISTS v_gene_summary; " +
        "DROP VIEW IF EXISTS v_clinician_summary; " +
        "DROP VIEW IF EXISTS v_diagnosis_summary; " +
        "DROP VIEW IF EXISTS v_duplicate_our_ids;");
      db.exec(
        "CREATE VIEW v_samples AS " +
        "SELECT s.id, s.our_id, s.name, s.project_id, p.name AS project_name, s.batch, " +
        "s.bgi_id, s.sample_type, s.method, s.seq_year, s.success, s.diagnosis_raw, " +
        "d.group_name AS dx_group, s.pedigree, s.analysis_year, s.top_gene, s.mutation, " +
        "s.sanger, s.functional, s.other_candidates, c.name AS clinician, s.published, " +
        "s.pub_status, s.pubmed, s.raw_path, s.store_path, s.comments, s.curation_status, " +
        "s.is_new, s.is_deleted, s.deleted_at, s.deleted_by, s.created_at, s.updated_at, s.updated_by " +
        "FROM samples s LEFT JOIN projects p ON p.id = s.project_id " +
        "LEFT JOIN diagnoses d ON d.id = s.diagnosis_id LEFT JOIN clinicians c ON c.id = s.clinician_id; " +
        "CREATE VIEW v_gene_summary AS " +
        "SELECT sg.gene, COUNT(*) AS total, " +
        "SUM(CASE WHEN sg.role = 'primary' THEN 1 ELSE 0 END) AS primary_count, " +
        "COUNT(DISTINCT s.diagnosis_id) AS diagnosis_count, " +
        "COUNT(DISTINCT s.project_id) AS project_count " +
        "FROM sample_genes sg JOIN samples s ON s.id = sg.sample_id " +
        "WHERE s.is_deleted = 0 GROUP BY sg.gene; " +
        "CREATE VIEW v_clinician_summary AS " +
        "SELECT c.id, c.name, COUNT(s.id) AS sample_count, " +
        "SUM(CASE WHEN s.pub_status = 'Published' THEN 1 ELSE 0 END) AS published_count, " +
        "COUNT(DISTINCT s.diagnosis_id) AS diagnosis_count, " +
        "COUNT(DISTINCT s.project_id) AS project_count " +
        "FROM clinicians c JOIN samples s ON s.clinician_id = c.id " +
        "WHERE s.is_deleted = 0 GROUP BY c.id, c.name; " +
        "CREATE VIEW v_diagnosis_summary AS " +
        "SELECT d.id, d.group_name, COUNT(s.id) AS sample_count, " +
        "COUNT(DISTINCT s.project_id) AS project_count, " +
        "SUM(CASE WHEN s.pub_status = 'Published' THEN 1 ELSE 0 END) AS published_count " +
        "FROM diagnoses d JOIN samples s ON s.diagnosis_id = d.id " +
        "WHERE s.is_deleted = 0 GROUP BY d.id, d.group_name; " +
        "CREATE VIEW v_duplicate_our_ids AS " +
        "SELECT our_id, COUNT(*) AS sample_count, GROUP_CONCAT(id) AS sample_ids " +
        "FROM samples WHERE is_deleted = 0 GROUP BY our_id HAVING COUNT(*) > 1;"
      );

      db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')");
      db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('dataset_version', '2026-12-01-v3-migrated')");
      db.run("COMMIT");
    } catch (err) {
      try { db.run("ROLLBACK"); } catch (e) {}
      throw err;
    }
  }

  /** Migrate a v3 database to v4 (patients / runs / variants / HPO). */
  function migrateToV4() {
    db.run("BEGIN");
    try {
      // 1) Compatibility columns: the real sample type and the patient foreign key.
      addColumnIfMissing("patient_id TEXT");
      addColumnIfMissing("specimen_type TEXT");
      runSql("UPDATE samples SET specimen_type = 'Unknown' WHERE specimen_type IS NULL OR specimen_type = ''");
      // 2) New v4 tables and indexes: patient/family, runs, file links, variants/evidence, HPO.
      runSql("CREATE TABLE IF NOT EXISTS families (family_id TEXT PRIMARY KEY, name TEXT, inheritance TEXT, notes TEXT, created_at TEXT, updated_at TEXT)");
      runSql("CREATE TABLE IF NOT EXISTS patients (patient_id TEXT PRIMARY KEY, family_id TEXT REFERENCES families(family_id), sex TEXT, birth_year INTEGER, ancestry TEXT, notes TEXT, created_at TEXT, updated_at TEXT)");
      runSql("CREATE TABLE IF NOT EXISTS sequencing_runs (run_id TEXT PRIMARY KEY, sample_id TEXT NOT NULL REFERENCES samples(id), platform TEXT, library TEXT, read_length INTEGER, run_date TEXT, status TEXT, external_accession TEXT, notes TEXT)");
      runSql("CREATE TABLE IF NOT EXISTS sample_files (sample_id TEXT NOT NULL REFERENCES samples(id), file_id INTEGER NOT NULL REFERENCES files(id), relation TEXT, matched_by TEXT, confidence REAL, PRIMARY KEY (sample_id, file_id))");
      runSql("CREATE TABLE IF NOT EXISTS variants (variant_id TEXT PRIMARY KEY, gene_symbol TEXT NOT NULL, hgvs_c TEXT, hgvs_p TEXT, genome_build TEXT, chrom TEXT, pos INTEGER, ref TEXT, alt TEXT, transcript TEXT, variant_type TEXT, clinvar_id TEXT, rsid TEXT, created_at TEXT, updated_at TEXT)");
      runSql("CREATE TABLE IF NOT EXISTS sample_variants (sample_id TEXT NOT NULL REFERENCES samples(id), variant_id TEXT NOT NULL REFERENCES variants(variant_id), zygosity TEXT, origin TEXT, sanger TEXT, functional TEXT, classification TEXT, reviewed_by TEXT, reviewed_at TEXT, PRIMARY KEY (sample_id, variant_id))");
      runSql("CREATE TABLE IF NOT EXISTS variant_evidence (evidence_id INTEGER PRIMARY KEY AUTOINCREMENT, variant_id TEXT NOT NULL REFERENCES variants(variant_id), source TEXT NOT NULL, source_version TEXT, evidence_type TEXT, evidence_level TEXT, conclusion TEXT, reference TEXT, retrieved_at TEXT)");
      runSql("CREATE TABLE IF NOT EXISTS sample_hpo (sample_id TEXT NOT NULL REFERENCES samples(id), hpo_id TEXT NOT NULL, label TEXT, onset_age TEXT, severity TEXT, source TEXT, PRIMARY KEY (sample_id, hpo_id))");
      runSql("CREATE INDEX IF NOT EXISTS idx_samples_patient ON samples(patient_id)");
      runSql("CREATE INDEX IF NOT EXISTS idx_runs_sample ON sequencing_runs(sample_id)");
      runSql("CREATE INDEX IF NOT EXISTS idx_variants_gene ON variants(gene_symbol)");
      runSql("CREATE INDEX IF NOT EXISTS idx_sample_variants_sample ON sample_variants(sample_id)");
      runSql("CREATE INDEX IF NOT EXISTS idx_sample_hpo_sample ON sample_hpo(sample_id)");

      var now = new Date().toISOString();
      // 3) Backfill: one patient and one run per sample; samples with a primary gene get one variant.
      var rows = queryAll(
        "SELECT id, our_id, name, project_id, method, seq_year, success, batch, bgi_id, mutation, " +
        "sanger, functional, pub_status, curation_status FROM samples " +
        "WHERE patient_id IS NULL OR patient_id = ''"
      );
      rows.forEach(function (row) {
        var patientId = "PT-" + row.id;
        runSql("INSERT OR IGNORE INTO patients (patient_id, family_id, sex, birth_year, ancestry, notes, created_at, updated_at) " +
          "VALUES (?,?,?,?,?,?,?,?)", [patientId, null, "Unknown", null, "", "", now, now]);
        runSql("UPDATE samples SET patient_id = ? WHERE id = ?", [patientId, row.id]);
        runSql("INSERT OR IGNORE INTO sequencing_runs (run_id, sample_id, platform, library, read_length, run_date, status, external_accession, notes) " +
          "VALUES (?,?,?,?,?,?,?,?,?)", ["RUN-" + row.id, row.id, "", "", null, row.seq_year || "", row.success || "", row.bgi_id || "", row.batch || ""]);

        var primaries = queryAll("SELECT gene FROM sample_genes WHERE sample_id = ? AND role = 'primary' ORDER BY gene", [row.id]);
        primaries.forEach(function (geneRow, index) {
          var mutation = row.mutation || "";
          var hgvsP = "";
          var hgvsC = "";
          var matchP = mutation.match(/\b(p\.[A-Za-z0-9_*?+>-]+)/i);
          if (matchP) hgvsP = matchP[1];
          var matchC = mutation.match(/\b(c\.[A-Za-z0-9_+*>-]+)/i);
          if (matchC) hgvsC = matchC[1];
          var zyg = "";
          if (/\bhom\b/i.test(mutation)) zyg = "Hom";
          else if (/\bhet\b/i.test(mutation)) zyg = "Het";
          else if (/\bhemi\b/i.test(mutation)) zyg = "Hemi";
          var classification = "";
          if (row.pub_status === "Published") classification = "Published";
          else if (row.sanger === "Yes" || row.functional === "Yes") classification = "Confirmed";
          else if (row.curation_status === "candidate") classification = "Candidate";
          var variantId = "VR-" + row.id + "-" + (index + 1);
          runSql("INSERT OR IGNORE INTO variants (variant_id, gene_symbol, hgvs_c, hgvs_p, genome_build, chrom, pos, ref, alt, transcript, variant_type, clinvar_id, rsid, created_at, updated_at) " +
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [variantId, geneRow.gene, hgvsC, hgvsP, "", "", null, "", "", "", "", "", "", now, now]);
          runSql("INSERT OR IGNORE INTO sample_variants (sample_id, variant_id, zygosity, origin, sanger, functional, classification, reviewed_by, reviewed_at) " +
            "VALUES (?,?,?,?,?,?,?,?,?)", [row.id, variantId, zyg, "", row.sanger || "", row.functional || "", classification, "", ""]);
        });
      });

      db.exec("DROP VIEW IF EXISTS v_samples; DROP VIEW IF EXISTS v_patient_summary; DROP VIEW IF EXISTS v_variant_summary;");
      // 4) Rebuild the views: v_samples gains patient fields, plus new patient and variant summaries.
      db.exec(
        "CREATE VIEW v_samples AS " +
        "SELECT s.id, s.our_id, s.name, s.project_id, p.name AS project_name, s.batch, s.bgi_id, s.sample_type, s.specimen_type, s.method, s.seq_year, s.success, s.diagnosis_raw, d.group_name AS dx_group, s.pedigree, s.analysis_year, s.top_gene, s.mutation, s.sanger, s.functional, s.other_candidates, c.name AS clinician, s.published, s.pub_status, s.pubmed, s.raw_path, s.store_path, s.comments, s.curation_status, s.is_new, s.is_deleted, s.deleted_at, s.deleted_by, s.created_at, s.updated_at, s.updated_by, s.patient_id, pt.family_id, pt.sex, pt.birth_year, pt.ancestry " +
        "FROM samples s LEFT JOIN projects p ON p.id = s.project_id LEFT JOIN diagnoses d ON d.id = s.diagnosis_id LEFT JOIN clinicians c ON c.id = s.clinician_id LEFT JOIN patients pt ON pt.patient_id = s.patient_id; " +
        "CREATE VIEW v_patient_summary AS " +
        "SELECT pt.patient_id, pt.family_id, pt.sex, pt.birth_year, COUNT(s.id) AS sample_count, COUNT(DISTINCT s.diagnosis_id) AS diagnosis_count, COUNT(DISTINCT s.project_id) AS project_count, MAX(s.seq_year) AS last_year " +
        "FROM patients pt JOIN samples s ON s.patient_id = pt.patient_id WHERE s.is_deleted = 0 GROUP BY pt.patient_id, pt.family_id, pt.sex, pt.birth_year; " +
        "CREATE VIEW v_variant_summary AS " +
        "SELECT v.variant_id, v.gene_symbol, v.hgvs_c, v.hgvs_p, COUNT(s.id) AS sample_count, SUM(CASE WHEN s.id IS NOT NULL AND (sv.sanger = 'Yes' OR sv.functional = 'Yes') THEN 1 ELSE 0 END) AS confirmed_count, GROUP_CONCAT(DISTINCT CASE WHEN s.id IS NOT NULL THEN sv.classification END) AS classifications " +
        "FROM variants v LEFT JOIN sample_variants sv ON sv.variant_id = v.variant_id LEFT JOIN samples s ON s.id = sv.sample_id AND s.is_deleted = 0 GROUP BY v.variant_id, v.gene_symbol, v.hgvs_c, v.hgvs_p;"
      );

      // 5) Bump the schema/dataset version and commit the transaction.
      runSql("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '4')");
      runSql("INSERT OR REPLACE INTO meta (key, value) VALUES ('dataset_version', '2026-12-01-v4')");
      runSql("COMMIT");
    } catch (err) {
      try { db.run("ROLLBACK"); } catch (e) {}
      throw err;
    }
  }

  /** Backfill sample-to-file links for older databases (runs once, only when sample_files is empty). */
  async function ensureSampleFileLinks() {
    try {
      var existing = Number(scalar("SELECT COUNT(*) FROM sample_files")) || 0;
      if (existing > 0) return;

      var idMap = {};
      queryAll("SELECT id, our_id, bgi_id FROM samples").forEach(function (row) {
        if (row.our_id) idMap[String(row.our_id).toLowerCase()] = { id: row.id, matchedBy: "our_id" };
        if (row.bgi_id) idMap[String(row.bgi_id).toLowerCase()] = { id: row.id, matchedBy: "bgi_id" };
      });
      var files = queryAll("SELECT id, name, path, file_type FROM files");
      if (!files.length) return;

      var relations = { FASTQ: "raw", BAM: "alignment", BAI: "index", VCF: "variant" };
      var tokenize = function (text) {
        var out = [];
        String(text || "").toLowerCase().split(/[\\/_\s.]+/).forEach(function (token) {
          if (!token) return;
          out.push([token, 1]);
          if (token.indexOf("-") > -1) {
            token.split("-").forEach(function (part) { if (part) out.push([part, 0.9]); });
          }
        });
        return out;
      };

      var stmt = db.prepare("INSERT OR IGNORE INTO sample_files (sample_id, file_id, relation, matched_by, confidence) VALUES (?,?,?,?,?)");
      var inserted = 0;
      db.run("BEGIN");
      try {
        files.forEach(function (file) {
          var hits = {};
          tokenize(file.name + " " + file.path).forEach(function (pair) {
            var hit = idMap[pair[0]];
            if (!hit) return;
            if (!hits[hit.id] || hits[hit.id].confidence < pair[1]) {
              hits[hit.id] = { confidence: pair[1], matchedBy: hit.matchedBy };
            }
          });
          var sampleIds = Object.keys(hits);
          if (!sampleIds.length) return;
          var relation = relations[file.file_type] || "file";
          sampleIds.forEach(function (sampleId) {
            var hit = hits[sampleId];
            stmt.run([sampleId, file.id, sampleIds.length > 1 ? "shared" : relation,
              hit.matchedBy, sampleIds.length > 1 ? 0.6 : hit.confidence]);
            stmt.reset();
            inserted += 1;
          });
        });
        db.run("COMMIT");
        stmt.free();
        if (inserted) {
          runSql("INSERT OR REPLACE INTO meta (key, value) VALUES ('sample_file_count', ?)", [String(inserted)]);
          pendingNotice = (pendingNotice ? pendingNotice + "；" : "") + "Created " + formatInt(inserted) + " sample–file links";
          loadSampleFileCounts();
          if (persistence.available) {
            var linkedSaved = await persistDb();
            if (!linkedSaved) {
              pendingNotice = (pendingNotice ? pendingNotice + "；" : "") + "Sample–file links could not be written to browser storage";
            }
          }
        }
      } catch (err) {
        try { db.run("ROLLBACK"); } catch (e) {}
        try { stmt.free(); } catch (e) {}
        throw err;
      }
    } catch (err) {
      console.warn("sample_files backfill skipped", err);
    }
  }

  /* ---------------- IndexedDB ---------------- */
  /** Open the iei-seqdb IndexedDB database. */
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === "undefined") { reject(new Error("IndexedDB unavailable")); return; }
      var req = indexedDB.open("iei-seqdb", 1);
      req.onupgradeneeded = function () {
        var idb = req.result;
        if (!idb.objectStoreNames.contains("kv")) idb.createObjectStore("kv");
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  /** Read a key from IndexedDB. */
  function idbGet(key) {
    return idbOpen().then(function (idb) {
      return new Promise(function (resolve, reject) {
        var tx = idb.transaction("kv", "readonly");
        var req = tx.objectStore("kv").get(key);
        req.onsuccess = function () { resolve(req.result); idb.close(); };
        req.onerror = function () { reject(req.error); idb.close(); };
      });
    });
  }

  /** Write a key into IndexedDB. */
  function idbSet(key, value) {
    return idbOpen().then(function (idb) {
      return new Promise(function (resolve, reject) {
        var tx = idb.transaction("kv", "readwrite");
        tx.objectStore("kv").put(value, key);
        tx.oncomplete = function () { resolve(true); idb.close(); };
        tx.onerror = function () { reject(tx.error); idb.close(); };
      });
    });
  }

  /** Read every restore point, staying compatible with the older single snapshot:last entry. */
  async function loadSnapshots() {
    var list = [];
    try {
      var stored = await idbGet(SNAPSHOT_KEY);
      if (Array.isArray(stored)) list = stored;
      else if (stored && stored.bytes) list = [stored];
    } catch (err) {
      console.warn("read snapshots failed", err);
    }
    if (!list.length) {
      try {
        var legacy = await idbGet(LEGACY_SNAPSHOT_KEY);
        if (legacy && legacy.bytes) list = [legacy];
      } catch (err) { /* Ignore when the old snapshot does not exist */ }
    }
    list.sort(function (a, b) {
      return String(b.savedAt || "").localeCompare(String(a.savedAt || ""));
    });
    // Older snapshot:last entries have no id; add a stable identifier for the restore button.
    list.forEach(function (item, index) {
      if (!item.id) item.id = "SNAP-LEGACY-" + index + "-" + String(item.savedAt || "");
    });
    snapshotCache = list;
    snapshotLoaded = true;
    updateSnapshotCount();
    return list;
  }

  /** Save a timestamped, reasoned snapshot before destructive work, keeping the most recent SNAPSHOT_LIMIT entries. */
  async function saveSnapshot(reason) {
    if (READ_ONLY_DEMO) return true;
    if (!persistence.available) return false;
    try {
      var list = snapshotLoaded ? snapshotCache.slice() : await loadSnapshots();
      list.unshift({
        id: "SNAP-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
        bytes: new Uint8Array(db.export()),
        savedAt: new Date().toISOString(),
        reason: reason || "Auto snapshot"
      });
      list = list.slice(0, SNAPSHOT_LIMIT);
      await idbSet(SNAPSHOT_KEY, list);
      snapshotCache = list;
      snapshotLoaded = true;
      updateSnapshotCount();
      return true;
    } catch (err) {
      console.warn("snapshot failed", err);
      return false;
    }
  }

  /** Render the restore-point modal list. */
  async function renderSnapshotList() {
    var box = $("snapshotList");
    if (!box) return;
    box.innerHTML = '<p class="empty-note">Loading restore points…</p>';
    var list = await loadSnapshots();
    if (!list.length) {
      box.innerHTML = '<p class="empty-note">No restore points available</p>';
      return;
    }
    box.innerHTML = list.map(function (snap) {
      var size = snap.bytes ? formatBytes(snap.bytes.byteLength) : "—";
      return '<div class="recycle-item"><div class="recycle-main">' +
        '<span class="sym">' + esc(formatDateTime(snap.savedAt)) + "</span>" +
        '<span class="recycle-meta">' + esc(snap.reason || "Auto snapshot") + " · " + size + "</span></div>" +
        '<div class="recycle-side"><button class="btn" type="button" data-snapshot-restore="' + esc(snap.id) + '">Restore</button></div></div>';
    }).join("");
  }

  /** Open the restore-point modal. */
  async function openSnapshotModal() {
    var overlay = $("snapshotModalOverlay");
    if (!overlay) return;
    overlay.hidden = false;
    document.body.style.overflow = "hidden";
    await renderSnapshotList();
  }

  /** Close the restore-point modal. */
  function closeSnapshotModal() {
    var overlay = $("snapshotModalOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.style.overflow = $("drawer").classList.contains("open") ? "hidden" : "";
  }

  /** Restore the restore point with the given id. */
  async function restoreSnapshotById(id) {
    if (READ_ONLY_DEMO) return;
    if (!persistence.available) { toast("Browser storage unavailable"); return; }
    var list = snapshotLoaded ? snapshotCache : await loadSnapshots();
    var snap = null;
    list.forEach(function (item) { if (item.id === id) snap = item; });
    if (!snap || !snap.bytes) { toast("Restore point does not exist or has expired"); return; }
    if (!confirm("Restore " + formatDateTime(snap.savedAt) + " restore point (" + (snap.reason || "Unknown action") + ")?\\nUnsaved changes will be lost.")) return;
    await applySnapshot(snap);
  }

  /** Restore the most recent snapshot. */
  async function restoreSnapshot() {
    if (READ_ONLY_DEMO) return;
    if (!persistence.available) { toast("Browser storage unavailable"); return; }
    var list = await loadSnapshots();
    var snap = list[0];
    if (!snap || !snap.bytes) { toast("No snapshots available"); return; }
    if (!confirm("Restore " + formatDateTime(snap.savedAt) + " restore point (" + (snap.reason || "Unknown action") + ")?\\nUnsaved changes will be lost.")) return;
    await applySnapshot(snap);
  }

  /** Write a snapshot into the current database, persist it and refresh the UI. */
  async function applySnapshot(snap) {
    try {
      // Snapshot the current state before restoring; if that fails, abort so the restore stays reversible.
      var beforeOk = await saveSnapshot("Restoring restore point");
      if (!beforeOk) {
        toast("Could not create a restore point for the current state, so the restore was aborted. Download the .sqlite backup first.");
        return;
      }
      var candidate = new SQL.Database(new Uint8Array(snap.bytes));
      if (!dbIsUsable(candidate)) { candidate.close(); toast("Snapshot structure is incompatible; cannot restore"); return; }
      candidate.close();
      if (db) db.close();
      db = new SQL.Database(new Uint8Array(snap.bytes));
      SCHEMA_VERSION = getSchemaVersion();
      DATASET_VERSION = scalar("SELECT value FROM meta WHERE key = 'dataset_version'") || "Snapshot";
      logAudit("restore", "database", null, null, { snapshot: snap.savedAt, reason: snap.reason || "" });
      var persisted = await persistDb();
      batchSelected.clear();
      batchMode = false;
      await hydrate();
      refreshOptions();
      resetFileView();
      renderAll();
      updateStats();
      updateDbStatus();
      closeSnapshotModal();
      toast(persisted ? "Selected snapshot restored" : "Snapshot loaded into memory but not written to browser storage; download the .sqlite backup now");
    } catch (err) {
      console.error(err);
      toast("Failed to restore the snapshot; try again");
    }
  }

  /** Delete a key from IndexedDB. */
  function idbDelete(key) {
    return idbOpen().then(function (idb) {
      return new Promise(function (resolve, reject) {
        var tx = idb.transaction("kv", "readwrite");
        tx.objectStore("kv").delete(key);
        tx.oncomplete = function () { resolve(true); idb.close(); };
        tx.onerror = function () { reject(tx.error); idb.close(); };
      });
    });
  }

  /** Export the SQLite bytes into IndexedDB; returns whether persistence really succeeded. */
  function persistDb() {
    if (READ_ONLY_DEMO) return Promise.resolve(false);
    if (!persistence.available) {
      persistence.failed = true;
      persistence.lastError = "IndexedDB unavailable";
      updateDbStatus();
      toast("Browser storage unavailable: changes are in memory only. Download the .sqlite backup now");
      return Promise.resolve(false);
    }
    try {
      var bytes = new Uint8Array(db.export());
      var savedAt = new Date().toISOString();
      return idbSet("db", { bytes: bytes, savedAt: savedAt }).then(function () {
        persistence.source = "local";
        persistence.savedAt = savedAt;
        persistence.failed = false;
        persistence.lastError = "";
        updateDbStatus();
        return true;
      }).catch(function (err) {
        console.warn(err);
        persistence.failed = true;
        persistence.lastError = err && err.message ? err.message : "Write failed";
        updateDbStatus();
        toast("Local save failed: changes are not persisted. Do not refresh, and download the .sqlite backup now");
        return false;
      });
    } catch (err) {
      console.warn(err);
      persistence.failed = true;
      persistence.lastError = err && err.message ? err.message : "Export failed";
      updateDbStatus();
      toast("Local save failed: changes are not persisted. Do not refresh, and download the .sqlite backup now");
      return Promise.resolve(false);
    }
  }

  /** Quarantine the raw bytes of an unusable local database; they are never deleted outright. */
  async function quarantineLocalDb(bytes, reason) {
    if (!bytes || !bytes.byteLength) return false;
    var key = "quarantine:" + new Date().toISOString().replace(/[:.]/g, "-");
    try {
      await idbSet(key, {
        bytes: new Uint8Array(bytes),
        savedAt: new Date().toISOString(),
        reason: reason || "Local database unavailable"
      });
      console.warn("local db quarantined as " + key);
      // After a successful quarantine, drop the unusable db key so startup does not quarantine it again; the original bytes stay in quarantine.
      try { await idbDelete("db"); } catch (deleteError) { console.warn("remove unusable db key failed", deleteError); }
      pendingNotice = (pendingNotice ? pendingNotice + "；" : "") +
        "An unusable local database was detected and quarantined (" + key + "), loading the initial database";
      toast("An unusable local database was detected and quarantined. No original data was deleted.");
      return true;
    } catch (err) {
      console.warn("quarantine failed", err);
      toast("Local database unavailable and quarantine failed. Do not clear browser data; contact the maintainer.");
      return false;
    }
  }

  /* ---------------- Boot ---------------- */

  async function boot() {
    var retry = $("bootRetry");
    if (retry) retry.addEventListener("click", function () { location.reload(); });

    try {
      SQL = await initSqlJs({
        locateFile: function (file) { return file; }
      });

      var dbResp = await fetch("/iei.sqlite", { cache: "no-store" });
      var dbState = (dbResp.headers.get("X-IEI-DB") || "").toLowerCase();
      if (!dbResp.ok) {
        var fallbackResp = await fetch("/empty.sqlite", { cache: "no-store" });
        if (!fallbackResp.ok) {
          throw new Error("Could not load database (HTTP " + dbResp.status + "). Mount iei.sqlite at /data or check the server.");
        }
        dbResp = fallbackResp;
        dbState = "empty";
      }
      var dbBytes = new Uint8Array(await dbResp.arrayBuffer());
      if (!dbBytes.length) throw new Error("Database file is empty (0 bytes). Check iei.sqlite in the mounted volume.");
      if (dbBytes.length < 16 || String.fromCharCode.apply(null, dbBytes.subarray(0, 15)) !== "SQLite format 3") {
        throw new Error("The database file is not a valid SQLite database. Check iei.sqlite in the mounted volume.");
      }
      BUNDLED_BYTES = dbBytes;
      EMPTY_SHELL = (dbState === "empty");
      DB_STATE = EMPTY_SHELL ? "empty" : (dbState === "loaded" ? "loaded" : "static");

      var bytes = BUNDLED_BYTES;
      var local = null;
      if (persistence.available && !READ_ONLY_DEMO) {
        try { local = await idbGet("db"); } catch (err) { persistence.available = false; }
      }
      if (local && local.bytes && local.bytes.byteLength) {
        var candidate = null;
        try {
          candidate = new SQL.Database(new Uint8Array(local.bytes));
          if (dbIsUsable(candidate)) {
            bytes = new Uint8Array(local.bytes);
            persistence.source = "local";
            persistence.savedAt = local.savedAt || null;
            candidate.close();
          } else {
            candidate.close();
            candidate = null;
            // Never delete the raw bytes: quarantine them first, then fall back to the bundled database.
            await quarantineLocalDb(local.bytes, "Local database schema check failed");
          }
        } catch (err) {
          if (candidate) { try { candidate.close(); } catch (e) {} }
          await quarantineLocalDb(local.bytes, "Local database unreadable");
        }
      }

      db = new SQL.Database(bytes);
      if (!dbIsUsable(db)) throw new Error("Database schema is not compatible with this page (schema v4 required).");

      SCHEMA_VERSION = getSchemaVersion();
      // Newer than this app supports: do not migrate or overwrite; keep the raw bytes and fall back.
      if (Number(SCHEMA_VERSION) > 4) {
        if (persistence.source === "local") {
          await quarantineLocalDb(bytes, "schema v" + SCHEMA_VERSION + " is newer than this app supports");
          try { db.close(); } catch (e) {}
          db = new SQL.Database(new Uint8Array(BUNDLED_BYTES));
          persistence.source = "bundled";
          persistence.savedAt = null;
          SCHEMA_VERSION = getSchemaVersion();
        } else {
          throw new Error("Database schema v" + SCHEMA_VERSION + " is newer than this app supports; use the newer page");
        }
      }
      if (Number(SCHEMA_VERSION) < 4) {
        if (persistence.source === "local") {
          var originalSchema = SCHEMA_VERSION;
          try {
            await idbSet("db_backup_v" + SCHEMA_VERSION, {
              bytes: new Uint8Array(bytes),
              savedAt: new Date().toISOString()
            });
            if (Number(SCHEMA_VERSION) < 3) migrateToV3();
            migrateToV4();
            SCHEMA_VERSION = "4";
            var migratedAt = new Date().toISOString();
            await idbSet("db", { bytes: new Uint8Array(db.export()), savedAt: migratedAt });
            persistence.savedAt = migratedAt;
            pendingNotice = "Local database upgraded to v4 (patient/family, variants, HPO); the previous version was backed up automatically";
          } catch (migrationError) {
            console.error("migration failed", migrationError);
            try { db.close(); } catch (e) {}
            // If migration fails, quarantine the old database so it is not retried on every start.
            await quarantineLocalDb(bytes, "schema v" + originalSchema + " migration failed");
            db = new SQL.Database(new Uint8Array(BUNDLED_BYTES));
            persistence.source = "bundled";
            persistence.savedAt = null;
            SCHEMA_VERSION = getSchemaVersion();
            pendingNotice = "Local database upgrade failed; the original was quarantined. Loading the initial database.";
          }
        } else {
          if (Number(SCHEMA_VERSION) < 3) {
            throw new Error("Database version is outdated; refresh the page");
          }
          migrateToV4();
          SCHEMA_VERSION = "4";
        }
      }

      try {
        masked = localStorage.getItem("iei-mask") === "1";
      } catch (storageError) {
        masked = false;
      }

      DATASET_VERSION = scalar("SELECT value FROM meta WHERE key = 'dataset_version'") || "—";
      if (!EMPTY_SHELL && DATASET_VERSION === "empty") {
        EMPTY_SHELL = true;
        DB_STATE = "empty";
      }

      await hydrate();
      await ensureSampleFileLinks();
      applyUrlState();
      refreshOptions();
      bindEvents();
      initNav();
      initFileLazyLoad();
      renderAll();
      updateStats();
      updateDbStatus();
      updateEmptyShellBanner();
      initReviewCenter();
      if (persistence.available) {
        loadSnapshots().catch(function (err) { console.warn("load snapshots failed", err); });
      }
      hideBoot();
      if (pendingNotice) {
        var notice = pendingNotice;
        pendingNotice = "";
        setTimeout(function () { toast(notice); }, 700);
      }
    } catch (err) {
      console.error(err);
      showBootError(err && err.message ? err.message : "Database failed to load; refresh and try again.");
    }
  }

  /** Hide the boot overlay. */
  function hideBoot() {
    var bootEl = $("bootState");
    if (!bootEl) return;
    bootEl.hidden = true;
  }

  /** Show the boot error and a retry entry point. */
  function showBootError(message) {
    var bootEl = $("bootState");
    if (!bootEl) return;
    var spinner = bootEl.querySelector(".spinner");
    if (spinner) spinner.style.display = "none";
    $("bootError").hidden = false;
    $("bootErrorText").textContent = message;
    bootEl.classList.add("error");
  }

  /* ---------------- Hydrate ---------------- */

  /** Map a v_samples row to the front-end sample object. */
  function mapSample(row) {
    var sample = {
      id: row.id,
      ourId: row.our_id,
      name: row.name || "",
      projectId: row.project_id,
      project: row.project_name || row.project_id,
      batch: row.batch || "",
      bgi: row.bgi_id || "",
      sampleType: row.sample_type || "",
      method: row.method || "",
      seqYear: row.seq_year || "",
      success: row.success || "",
      diagnosis: row.diagnosis_raw || "",
      dxGroup: row.dx_group || "",
      pedigree: row.pedigree || "",
      analysisYear: row.analysis_year || "",
      gene: row.top_gene || "",
      mutation: row.mutation || "",
      sanger: row.sanger || "",
      functional: row.functional || "",
      otherCandidates: row.other_candidates || "",
      clinician: row.clinician || "",
      published: row.published || "",
      pubStatus: row.pub_status || "",
      pubmed: row.pubmed ? String(row.pubmed).split(",").filter(Boolean) : [],
      rawPath: row.raw_path || "",
      storePath: row.store_path || "",
      comments: row.comments || "",
      patientId: row.patient_id || "",
      familyId: row.family_id || "",
      sex: row.sex || "Unknown",
      birthYear: row.birth_year || "",
      ancestry: row.ancestry || "",
      specimenType: row.specimen_type || "Unknown",
      variants: [],
      hpo: [],
      curation: row.curation_status || "pending",
      isNew: !!row.is_new,
      isDeleted: !!row.is_deleted,
      deletedAt: row.deleted_at || "",
      deletedBy: row.deleted_by || "",
      createdAt: row.created_at || "",
      updatedAt: row.updated_at || "",
      updatedBy: row.updated_by || ""
    };
    return sample;
  }

  /** Return the 21 source-table values in original column order. */
  function sourceValues(s) {
    var pubmed = (s.pubmed || []).join(", ");
    return [
      s.batch,
      s.ourId,
      masked ? maskedName(s) : s.name,
      masked ? maskedBgi(s.bgi) : s.bgi,
      s.method,
      s.seqYear,
      s.success,
      s.diagnosis,
      s.pedigree,
      masked ? "" : s.rawPath,
      s.analysisYear,
      masked ? "" : s.storePath,
      s.gene,
      s.mutation,
      s.sanger,
      s.functional,
      s.otherCandidates,
      s.clinician,
      s.published,
      pubmed,
      masked ? "" : s.comments
    ];
  }

  /** Read the linked-file count per sample, used by the "no linked file" filter. */
  function loadSampleFileCounts() {
    SAMPLE_FILE_COUNTS = new Map();
    try {
      queryAll("SELECT sample_id, COUNT(*) AS c FROM sample_files GROUP BY sample_id").forEach(function (row) {
        SAMPLE_FILE_COUNTS.set(row.sample_id, Number(row.c) || 0);
      });
    } catch (err) {
      /* Older databases without sample_files stay empty */
    }
  }

  /** Count the six data gaps across the current sample set. */
  function gapCounts() {
    var counts = { noDx: 0, noClinician: 0, noRawPath: 0, noStorePath: 0, noPrimary: 0, noFiles: 0 };
    SAMPLES.forEach(function (s) {
      if (!s.dxGroup) counts.noDx += 1;
      if (!s.clinician) counts.noClinician += 1;
      if (!s.rawPath) counts.noRawPath += 1;
      if (!s.storePath) counts.noStorePath += 1;
      if (!s.primaryGenes.length) counts.noPrimary += 1;
      if (!SAMPLE_FILE_COUNTS.get(s.id)) counts.noFiles += 1;
    });
    return counts;
  }

  /** Refresh the dropdown options with live gap counts. */
  function updateGapOptions() {
    var select = $("gapFilter");
    if (!select) return;
    var counts = gapCounts();
    var labels = [
      ["noDx", "No diagnosis"],
      ["noClinician", "No clinician"],
      ["noRawPath", "No raw path"],
      ["noStorePath", "No store path"],
      ["noPrimary", "No primary candidate gene"],
      ["noFiles", "No linked file"]
    ];
    select.innerHTML = '<option value="all">All samples</option>' + labels.map(function (pair) {
      return '<option value="' + pair[0] + '">' + pair[1] + "（" + formatInt(counts[pair[0]]) + "）</option>";
    }).join("");
    select.value = state.gap;
  }

  async function hydrate() {
    var rawSamples = queryAll("SELECT * FROM v_samples");
    var geneRows = queryAll("SELECT sample_id, gene, role FROM sample_genes");
    var geneMap = new Map();
    geneRows.forEach(function (row) {
      var list = geneMap.get(row.sample_id);
      if (!list) { list = { primary: [], other: [] }; geneMap.set(row.sample_id, list); }
      if (row.role === "primary") list.primary.push(row.gene);
      else list.other.push(row.gene);
    });

    var allSamples = rawSamples.map(function (row) {
      var sample = mapSample(row);
      var genes = geneMap.get(sample.id) || { primary: [], other: [] };
      sample.primaryGenes = genes.primary;
      sample.genes = genes.primary.concat(genes.other);
      return sample;
    });

    SAMPLES = allSamples.filter(function (s) { return !s.isDeleted; });
    DELETED = allSamples.filter(function (s) { return s.isDeleted; });

    SAMPLE_BY_ID = {};
    SAMPLES.forEach(function (s) { SAMPLE_BY_ID[s.id] = s; });
    DELETED_BY_ID = {};
    DELETED.forEach(function (s) { DELETED_BY_ID[s.id] = s; });

    var variantRows = queryAll(
      "SELECT sv.sample_id, v.variant_id, v.gene_symbol, v.hgvs_c, v.hgvs_p, v.genome_build, " +
      "v.chrom, v.pos, v.ref, v.alt, v.transcript, v.variant_type, v.clinvar_id, v.rsid, " +
      "sv.zygosity, sv.origin, sv.sanger AS sv_sanger, sv.functional AS sv_functional, sv.classification " +
      "FROM sample_variants sv JOIN variants v ON v.variant_id = sv.variant_id " +
      "ORDER BY sv.sample_id, v.variant_id"
    );
    var variantMap = new Map();
    variantRows.forEach(function (row) {
      var list = variantMap.get(row.sample_id);
      if (!list) { list = []; variantMap.set(row.sample_id, list); }
      list.push(row);
    });
    var hpoRows = queryAll("SELECT sample_id, hpo_id, label, onset_age, severity, source FROM sample_hpo");
    var hpoMap = new Map();
    hpoRows.forEach(function (row) {
      var list = hpoMap.get(row.sample_id);
      if (!list) { list = []; hpoMap.set(row.sample_id, list); }
      list.push(row);
    });
    allSamples.forEach(function (s) {
      s.variants = variantMap.get(s.id) || [];
      s.hpo = hpoMap.get(s.id) || [];
    });

    DUPLICATE_IDS = new Set();
    queryAll("SELECT our_id FROM v_duplicate_our_ids").forEach(function (row) {
      DUPLICATE_IDS.add(row.our_id);
    });

    DX_COUNTS = new Map();
    YEAR_COUNTS = new Map();
    SAMPLES.forEach(function (s) {
      if (s.dxGroup) DX_COUNTS.set(s.dxGroup, (DX_COUNTS.get(s.dxGroup) || 0) + 1);
      if (s.seqYear) YEAR_COUNTS.set(s.seqYear, (YEAR_COUNTS.get(s.seqYear) || 0) + 1);
    });

    var geneSummary = queryAll("SELECT * FROM v_gene_summary");
    var geneSamples = new Map();
    SAMPLES.forEach(function (s) {
      s.genes.forEach(function (g) {
        var list = geneSamples.get(g);
        if (!list) { list = []; geneSamples.set(g, list); }
        list.push(s);
      });
    });
    GENES = geneSummary.map(function (row) {
      return {
        gene: row.gene,
        total: row.total,
        primary: row.primary_count,
        diagnoses: row.diagnosis_count,
        samples: geneSamples.get(row.gene) || []
      };
    }).sort(function (a, b) {
      return b.total - a.total || a.gene.localeCompare(b.gene);
    });
    GENE_BY_NAME = new Map();
    GENES.forEach(function (entry) { GENE_BY_NAME.set(entry.gene, entry); });

    CLINICIANS = queryAll("SELECT * FROM v_clinician_summary ORDER BY sample_count DESC, name COLLATE NOCASE");
    DIAGNOSES = queryAll("SELECT * FROM v_diagnosis_summary ORDER BY sample_count DESC, group_name COLLATE NOCASE");
    PATIENTS = queryAll("SELECT * FROM v_patient_summary ORDER BY sample_count DESC, patient_id");

    // Variant summary: attach linked samples for the summary tabs and the drawer.
    VARIANTS = queryAll("SELECT * FROM v_variant_summary ORDER BY sample_count DESC, gene_symbol");
    var variantSamples = new Map();
    SAMPLES.forEach(function (s) {
      (s.variants || []).forEach(function (v) {
        var list = variantSamples.get(v.variant_id);
        if (!list) { list = []; variantSamples.set(v.variant_id, list); }
        list.push(s);
      });
    });
    VARIANTS.forEach(function (v) { v.samples = variantSamples.get(v.variant_id) || []; });

    PROJECTS = queryAll(
      "SELECT p.id, p.name, p.description, COUNT(s.id) AS sample_count " +
      "FROM projects p LEFT JOIN samples s ON s.project_id = p.id AND s.is_deleted = 0 " +
      "GROUP BY p.id"
    ).sort(function (a, b) {
      var ao = PROJECT_ORDER[a.id];
      var bo = PROJECT_ORDER[b.id];
      return (ao == null ? 99 : ao) - (bo == null ? 99 : bo);
    });

    FILE_TOTAL = { count: 0, bytes: 0, types: {} };
    queryAll("SELECT file_type, COUNT(*) AS c, SUM(size_bytes) AS s FROM files GROUP BY file_type").forEach(function (row) {
      FILE_TOTAL.types[row.file_type] = { count: row.c, bytes: row.s || 0 };
    });
    FILE_TOTAL.count = scalar("SELECT COUNT(*) FROM files") || 0;
    FILE_TOTAL.bytes = scalar("SELECT SUM(size_bytes) FROM files") || 0;
    loadSampleFileCounts();

    var noDx = scalar("SELECT COUNT(*) FROM samples WHERE is_deleted = 0 AND diagnosis_id IS NULL") || 0;
    var noPrimary = scalar(
      "SELECT COUNT(*) FROM samples s WHERE s.is_deleted = 0 AND NOT EXISTS (" +
      "SELECT 1 FROM sample_genes sg WHERE sg.sample_id = s.id AND sg.role = 'primary')"
    ) || 0;
    var singletonDx = scalar(
      "SELECT COUNT(*) FROM (SELECT diagnosis_id FROM samples WHERE is_deleted = 0 AND diagnosis_id IS NOT NULL " +
      "GROUP BY diagnosis_id HAVING COUNT(*) = 1)"
    ) || 0;
    var dupGroups = scalar("SELECT COUNT(*) FROM v_duplicate_our_ids") || 0;
    var failed = scalar("SELECT COUNT(*) FROM samples WHERE is_deleted = 0 AND success = 'No'") || 0;
    var published = scalar("SELECT COUNT(*) FROM samples WHERE is_deleted = 0 AND pub_status = 'Published'") || 0;
    var confirmed = scalar("SELECT COUNT(*) FROM samples WHERE is_deleted = 0 AND (sanger = 'Yes' OR functional = 'Yes')") || 0;
    QUALITY = {
      total: SAMPLES.length,
      deleted: DELETED.length,
      noDx: noDx,
      noPrimary: noPrimary,
      singletonDx: singletonDx,
      dupGroups: dupGroups,
      failed: failed,
      published: published,
      confirmed: confirmed,
      patients: PATIENTS.length,
      variantSamples: scalar(
        "SELECT COUNT(DISTINCT sv.sample_id) FROM sample_variants sv JOIN samples s ON s.id = sv.sample_id WHERE s.is_deleted = 0"
      ) || 0,
      hpoSamples: scalar(
        "SELECT COUNT(DISTINCT h.sample_id) FROM sample_hpo h JOIN samples s ON s.id = h.sample_id WHERE s.is_deleted = 0"
      ) || 0
    };

    AUDIT_RECENT = queryAll("SELECT * FROM audit_log ORDER BY id DESC LIMIT 6");

    sanitizeState();
  }

  /** Repair stale filter values so the result is never unexpectedly empty. */
  function sanitizeState() {
    if (state.project !== "all" && !PROJECTS.some(function (p) { return p.id === state.project; })) state.project = "all";
    if (state.method !== "all" && !SAMPLES.some(function (s) { return s.method === state.method; })) state.method = "all";
    if (state.specimen !== "all" && !SAMPLES.some(function (s) { return (s.specimenType || "Unknown") === state.specimen; })) state.specimen = "all";
    if (state.dx !== "all" && state.dx !== "__blank__" && !DX_COUNTS.has(state.dx)) state.dx = "all";
    if (state.year !== "all" && !YEAR_COUNTS.has(state.year)) state.year = "all";
    if (["all", "noDx", "noClinician", "noRawPath", "noStorePath", "noPrimary", "noFiles"].indexOf(state.gap) === -1) {
      state.gap = "all";
    }
  }

  /* ---------------- Static options ---------------- */

  /** Rebuild the project / method / sample type / diagnosis / year dropdowns. */
  function refreshOptions() {
    var projectSelect = $("projectFilter");
    projectSelect.innerHTML = '<option value="all">All projects</option>' + PROJECTS.map(function (p) {
      return '<option value="' + esc(p.id) + '">' + esc(p.name) + "（" + p.sample_count + "）</option>";
    }).join("");
    projectSelect.value = state.project;

    var methods = {};
    SAMPLES.forEach(function (s) { if (s.method) methods[s.method] = (methods[s.method] || 0) + 1; });
    var methodSelect = $("methodFilter");
    methodSelect.innerHTML = '<option value="all">All methods</option>' + Object.keys(methods).sort().map(function (m) {
      return '<option value="' + esc(m) + '">' + esc(m) + "（" + methods[m] + "）</option>";
    }).join("");
    methodSelect.value = state.method;

    var specimens = {};
    SAMPLES.forEach(function (s) {
      var type = s.specimenType || "Unknown";
      specimens[type] = (specimens[type] || 0) + 1;
    });
    var specimenSelect = $("specimenFilter");
    specimenSelect.innerHTML = '<option value="all">All types</option>' + Object.keys(specimens).sort().map(function (t) {
      return '<option value="' + esc(t) + '">' + esc(t) + "（" + specimens[t] + "）</option>";
    }).join("");
    specimenSelect.value = state.specimen;

    var dxSelect = $("dxFilter");
    dxSelect.innerHTML = '<option value="all">All diagnoses</option>' + DIAGNOSES.map(function (d) {
      return '<option value="' + esc(d.group_name) + '">' + esc(d.group_name) + "（" + d.sample_count + "）</option>";
    }).join("") + '<option value="__blank__">Diagnosis not recorded</option>';
    dxSelect.value = state.dx;

    var years = Array.from(YEAR_COUNTS.keys()).sort(function (a, b) { return Number(b) - Number(a); });
    var yearSelect = $("yearFilter");
    yearSelect.innerHTML = '<option value="all">All years</option>' + years.map(function (y) {
      return '<option value="' + esc(y) + '">' + esc(y) + "（" + YEAR_COUNTS.get(y) + "）</option>";
    }).join("");
    yearSelect.value = state.year;

    $("statusFilter").value = state.status;

    var fProject = $("fProject");
    fProject.innerHTML = PROJECTS.map(function (p) {
      return '<option value="' + esc(p.id) + '">' + esc(p.name) + "</option>";
    }).join("");

    $("geneOptions").innerHTML = GENES.map(function (g) {
      return '<option value="' + esc(g.gene) + '"></option>';
    }).join("");
    $("dxOptions").innerHTML = DIAGNOSES.map(function (d) {
      return '<option value="' + esc(d.group_name) + '"></option>';
    }).join("");
    $("clinicianOptions").innerHTML = CLINICIANS.map(function (c) {
      return '<option value="' + esc(c.name) + '"></option>';
    }).join("");

    loadSampleFileCounts();
    updateGapOptions();
  }

  /* ---------------- Event binding ---------------- */

  /** Bind search, filters, table, form, import and export events. */
  function bindEvents() {
    var geneInput = $("geneSearch");
    var sampleInput = $("sampleSearch");
    var geneTimer = null;
    var sampleTimer = null;

    geneInput.addEventListener("input", function () {
      clearTimeout(geneTimer);
      geneTimer = setTimeout(function () {
        state.gene = geneInput.value.trim();
        state.page = 1;
        renderTable();
      }, 140);
    });
    geneInput.addEventListener("keydown", function (e) {
      if (e.key !== "Enter") return;
      e.preventDefault();
      state.gene = geneInput.value.trim();
      state.page = 1;
      renderTable();
      scrollToSamples();
    });
    sampleInput.addEventListener("input", function () {
      clearTimeout(sampleTimer);
      sampleTimer = setTimeout(function () {
        state.text = sampleInput.value.trim();
        state.page = 1;
        renderTable();
      }, 140);
    });
    sampleInput.addEventListener("keydown", function (e) {
      if (e.key !== "Enter") return;
      e.preventDefault();
      state.text = sampleInput.value.trim();
      state.page = 1;
      renderTable();
      scrollToSamples();
    });
    $("geneSearchBtn").addEventListener("click", function () {
      state.gene = geneInput.value.trim();
      state.page = 1;
      renderTable();
      scrollToSamples();
    });
    $("sampleSearchBtn").addEventListener("click", function () {
      state.text = sampleInput.value.trim();
      state.page = 1;
      renderTable();
      scrollToSamples();
    });

    document.querySelectorAll(".chip[data-gene]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var gene = chip.getAttribute("data-gene");
        geneInput.value = gene;
        state.gene = gene;
        state.page = 1;
        renderTable();
        scrollToSamples();
      });
    });
    document.querySelectorAll(".chip[data-dx]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        state.dx = chip.getAttribute("data-dx");
        $("dxFilter").value = state.dx;
        state.page = 1;
        renderTable();
        scrollToSamples();
      });
    });
    document.querySelectorAll(".chip[data-status]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        state.status = chip.getAttribute("data-status");
        $("statusFilter").value = state.status;
        state.page = 1;
        renderTable();
        scrollToSamples();
      });
    });
    document.querySelectorAll(".chip[data-year]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        state.year = chip.getAttribute("data-year");
        $("yearFilter").value = state.year;
        state.page = 1;
        renderTable();
        scrollToSamples();
      });
    });

    $("projectFilter").addEventListener("change", function (e) { state.project = e.target.value; state.page = 1; renderTable(); });
    $("methodFilter").addEventListener("change", function (e) { state.method = e.target.value; state.page = 1; renderTable(); });
    $("specimenFilter").addEventListener("change", function (e) { state.specimen = e.target.value; state.page = 1; renderTable(); });
    $("dxFilter").addEventListener("change", function (e) { state.dx = e.target.value; state.page = 1; renderTable(); });
    $("yearFilter").addEventListener("change", function (e) { state.year = e.target.value; state.page = 1; renderTable(); });
    $("statusFilter").addEventListener("change", function (e) { state.status = e.target.value; state.page = 1; renderTable(); });
    $("gapFilter").addEventListener("change", function (e) { state.gap = e.target.value; state.page = 1; renderTable(); });
    $("sortSelect").addEventListener("change", function (e) { state.sort = e.target.value; state.page = 1; renderTable(); });
    $("resetFilters").addEventListener("click", resetFilters);
    $("copyFilterLink").addEventListener("click", function () {
      syncUrlState();
      copyText(location.href, $("copyFilterLink"), "Copy filter link");
      toast("Filter link copied");
    });
    $("batchToggle").addEventListener("click", toggleBatchMode);
    $("batchSelectPage").addEventListener("click", function () {
      CURRENT_PAGE_IDS.forEach(function (id) { batchSelected.add(id); });
      renderTable();
    });
    $("batchSelectAll").addEventListener("click", function () {
      getFilteredSamples().forEach(function (sample) { batchSelected.add(sample.id); });
      renderTable();
    });
    $("batchClear").addEventListener("click", function () {
      batchSelected.clear();
      renderTable();
    });
    $("batchEditBtn").addEventListener("click", openBatchModal);
    $("batchAll").addEventListener("change", function (e) {
      CURRENT_PAGE_IDS.forEach(function (id) {
        if (e.target.checked) batchSelected.add(id);
        else batchSelected.delete(id);
      });
      renderTable();
    });
    $("batchModalClose").addEventListener("click", closeBatchModal);
    $("batchCancel").addEventListener("click", closeBatchModal);
    $("batchModalOverlay").addEventListener("click", function (e) {
      if (e.target === $("batchModalOverlay")) closeBatchModal();
    });
    $("batchForm").addEventListener("submit", applyBatchEdit);
    $("auditLogBtn").addEventListener("click", openAuditModal);
    $("auditModalClose").addEventListener("click", closeAuditModal);
    $("auditModalOverlay").addEventListener("click", function (e) {
      if (e.target === $("auditModalOverlay")) closeAuditModal();
    });
    $("auditActionFilter").addEventListener("change", renderAuditModal);
    $("exportAuditBtn").addEventListener("click", exportAuditCsv);
    $("restoreSnapshotBtn").addEventListener("click", restoreSnapshot);
    if ($("snapshotBtn")) $("snapshotBtn").addEventListener("click", openSnapshotModal);
    if ($("snapshotModalClose")) $("snapshotModalClose").addEventListener("click", closeSnapshotModal);
    if ($("snapshotModalOverlay")) {
      $("snapshotModalOverlay").addEventListener("click", function (e) {
        if (e.target === $("snapshotModalOverlay")) closeSnapshotModal();
      });
    }
    if ($("snapshotList")) {
      $("snapshotList").addEventListener("click", function (e) {
        var btn = e.target.closest("button[data-snapshot-restore]");
        if (btn) restoreSnapshotById(btn.getAttribute("data-snapshot-restore"));
      });
    }
    window.addEventListener("popstate", function () {
      applyUrlState();
      renderTable();
    });

    $("activeFilters").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-clear]");
      if (!btn) return;
      var type = btn.getAttribute("data-clear");
      if (type === "gene") { state.gene = ""; geneInput.value = ""; }
      if (type === "text") { state.text = ""; sampleInput.value = ""; }
      if (type === "project") { state.project = "all"; $("projectFilter").value = "all"; }
      if (type === "method") { state.method = "all"; $("methodFilter").value = "all"; }
      if (type === "specimen") { state.specimen = "all"; $("specimenFilter").value = "all"; }
      if (type === "dx") { state.dx = "all"; $("dxFilter").value = "all"; }
      if (type === "year") { state.year = "all"; $("yearFilter").value = "all"; }
      if (type === "status") { state.status = "all"; $("statusFilter").value = "all"; }
      if (type === "gap") { state.gap = "all"; $("gapFilter").value = "all"; }
      state.page = 1;
      renderTable();
    });

    $("tableBody").addEventListener("change", function (e) {
      var box = e.target.closest("input[data-batch-id]");
      if (!box) return;
      var id = box.getAttribute("data-batch-id");
      if (box.checked) batchSelected.add(id);
      else batchSelected.delete(id);
      updateBatchUI();
    });
    $("tableBody").addEventListener("click", function (e) {
      if (e.target.closest(".batch-col")) return;
      var row = e.target.closest("tr[data-id]");
      if (row) openSample(SAMPLE_BY_ID[row.getAttribute("data-id")], row);
    });
    $("tableBody").addEventListener("keydown", function (e) {
      if (e.target.closest(".batch-col")) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      var row = e.target.closest("tr[data-id]");
      if (!row) return;
      e.preventDefault();
      openSample(SAMPLE_BY_ID[row.getAttribute("data-id")], row);
    });
    $("pagination").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-page]");
      if (!btn || btn.disabled) return;
      state.page = Number(btn.getAttribute("data-page"));
      renderTable();
      scrollToSamples();
    });

    $("geneViewSearch").addEventListener("input", function (e) {
      state.geneViewQuery = e.target.value.trim();
      state.genePage = 1;
      renderGeneGrid();
    });
    $("geneSort").addEventListener("change", function (e) {
      state.geneSort = e.target.value;
      state.genePage = 1;
      renderGeneGrid();
    });
    $("genePagination").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-page]");
      if (!btn || btn.disabled) return;
      state.genePage = Number(btn.getAttribute("data-page"));
      renderGeneGrid();
      document.getElementById("genes").scrollIntoView({ block: "start" });
    });
    $("geneGrid").addEventListener("click", function (e) {
      var card = e.target.closest("[data-gene]");
      if (!card) return;
      var entry = GENE_BY_NAME.get(card.getAttribute("data-gene"));
      if (entry) openGene(entry, card);
    });

    $("summarySearch").addEventListener("input", function (e) {
      state.summaryQuery = e.target.value.trim();
      renderSummary();
    });
    document.querySelectorAll(".tab[data-tab]").forEach(function (tab) {
      tab.addEventListener("click", function () {
        state.summaryTab = tab.getAttribute("data-tab");
        document.querySelectorAll(".tab[data-tab]").forEach(function (item) {
          var active = item === tab;
          item.classList.toggle("active", active);
          item.setAttribute("aria-selected", active ? "true" : "false");
        });
        renderSummary();
      });
    });
    $("summaryPanel").addEventListener("click", function (e) {
      var clinicianRow = e.target.closest("tr[data-clinician]");
      if (clinicianRow) { openClinician(clinicianRow.getAttribute("data-clinician"), clinicianRow); return; }
      var dxRow = e.target.closest("tr[data-diagnosis]");
      if (dxRow) { openDiagnosis(dxRow.getAttribute("data-diagnosis"), dxRow); return; }
      var patientRow = e.target.closest("tr[data-patient]");
      if (patientRow) { openPatient(patientRow.getAttribute("data-patient"), patientRow); return; }
      var familyRow = e.target.closest("tr[data-family]");
      if (familyRow) { openFamily(familyRow.getAttribute("data-family"), familyRow); return; }
      var variantRow = e.target.closest("tr[data-variant]");
      if (variantRow) openVariant(variantRow.getAttribute("data-variant"), variantRow);
    });

    $("fileSearch").addEventListener("input", function (e) {
      state.fileQuery = e.target.value.trim();
      state.filePage = 1;
      renderFiles();
    });
    $("fileTypeFilter").addEventListener("change", function (e) {
      state.fileType = e.target.value;
      state.filePage = 1;
      renderFiles();
    });
    $("filePagination").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-page]");
      if (!btn || btn.disabled) return;
      state.filePage = Number(btn.getAttribute("data-page"));
      renderFiles();
      $("files").scrollIntoView({ block: "start" });
    });
    $("fileBody").addEventListener("click", function (e) {
      var copy = e.target.closest("button[data-copy]");
      if (copy) { copyText(copy.getAttribute("data-copy"), copy, "Copy path"); return; }
      var row = e.target.closest("tr[data-file-id]");
      if (row) openFile(row.getAttribute("data-file-id"));
    });

    $("addSampleBtn").addEventListener("click", function () { openSampleModal(); });
    $("addSampleBtnTop").addEventListener("click", function () { openSampleModal(); });
    $("sampleModalClose").addEventListener("click", closeSampleModal);
    $("sampleCancel").addEventListener("click", closeSampleModal);
    $("sampleModalOverlay").addEventListener("click", function (e) {
      if (e.target === $("sampleModalOverlay")) closeSampleModal();
    });
    $("sampleForm").addEventListener("submit", submitSample);

    $("downloadDbBtn").addEventListener("click", downloadDb);
    $("importDbBtn").addEventListener("click", function () { $("importDbInput").click(); });
    $("importDbInput").addEventListener("change", importDb);
    $("resetDbBtn").addEventListener("click", resetDb);
    $("exportCsvBtn").addEventListener("click", exportCsv);
    $("exportCsvBtnDb").addEventListener("click", exportCsv);
    $("recycleBtn").addEventListener("click", openRecycle);
    $("recycleClose").addEventListener("click", closeRecycle);
    $("recycleModalOverlay").addEventListener("click", function (e) {
      if (e.target === $("recycleModalOverlay")) closeRecycle();
    });
    $("recycleList").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-restore]");
      if (btn) restoreSample(btn.getAttribute("data-restore"));
    });
    $("maskToggle").addEventListener("click", toggleMask);

    $("drawerOverlay").addEventListener("click", closeDrawer);
    document.addEventListener("keydown", function (e) {
      var drawerOpen = $("drawer").classList.contains("open");
      var modalOpen = !$("sampleModalOverlay").hidden;
      var recycleOpen = !$("recycleModalOverlay").hidden;
      var batchOpen = $("batchModalOverlay") && !$("batchModalOverlay").hidden;
      var auditOpen = $("auditModalOverlay") && !$("auditModalOverlay").hidden;
      var snapshotOpen = $("snapshotModalOverlay") && !$("snapshotModalOverlay").hidden;
      if (e.key === "Escape") {
        if (recycleOpen) { closeRecycle(); return; }
        if (batchOpen) { closeBatchModal(); return; }
        if (auditOpen) { closeAuditModal(); return; }
        if (snapshotOpen) { closeSnapshotModal(); return; }
        if (modalOpen) { closeSampleModal(); return; }
        if (drawerOpen) closeDrawer();
        return;
      }
      if (e.key === "/" && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) {
        e.preventDefault();
        geneInput.focus();
        geneInput.select();
      }
    });
  }

  /** Scroll smoothly to the samples section. */
  function scrollToSamples() {
    document.getElementById("samples").scrollIntoView({ block: "start" });
  }

  /** Reset every filter and the sort order. */
  function resetFilters() {
    state.gene = "";
    state.text = "";
    state.project = "all";
    state.method = "all";
    state.specimen = "all";
    state.dx = "all";
    state.year = "all";
    state.status = "all";
    state.gap = "all";
    state.page = 1;
    $("geneSearch").value = "";
    $("sampleSearch").value = "";
    $("projectFilter").value = "all";
    $("methodFilter").value = "all";
    $("specimenFilter").value = "all";
    $("dxFilter").value = "all";
    $("yearFilter").value = "all";
    $("statusFilter").value = "all";
    $("gapFilter").value = "all";
    $("sortSelect").value = "year-desc";
    state.sort = "year-desc";
    renderTable();
  }

  /** Update the batch selection count, buttons and header checkbox state. */
  function updateBatchUI() {
    // Drop selections that are no longer in the current database, so a cross-database or deleted row is never updated.
    batchSelected.forEach(function (id) {
      if (!SAMPLE_BY_ID[id]) batchSelected.delete(id);
    });
    var bar = $("batchBar");
    var button = $("batchEditBtn");
    var count = $("batchCount");
    var all = $("batchAll");
    if ($("batchToggle")) $("batchToggle").textContent = batchMode ? "Exit batch" : "Batch edit";
    if (bar) bar.hidden = !batchMode;
    if (count) {
      var visibleSelected = getFilteredSamples().filter(function (s) { return batchSelected.has(s.id); }).length;
      var hidden = batchSelected.size - visibleSelected;
      count.textContent = formatInt(batchSelected.size) +
        (hidden > 0 ? "(of which " + formatInt(hidden) + " outside current filters)" : "");
    }
    if (button) button.disabled = batchSelected.size === 0;
    var table = document.querySelector(".browser .data-table");
    if (table) table.classList.toggle("batch-mode", batchMode);
    if (all) {
      var selected = CURRENT_PAGE_IDS.filter(function (id) { return batchSelected.has(id); }).length;
      all.checked = CURRENT_PAGE_IDS.length > 0 && selected === CURRENT_PAGE_IDS.length;
      all.indeterminate = selected > 0 && selected < CURRENT_PAGE_IDS.length;
      all.disabled = !batchMode;
    }
    if ($("batchSelectAll")) {
      $("batchSelectAll").textContent = "Select all results (" + formatInt(getFilteredSamples().length) + "）";
    }
  }

  /** Toggle batch edit mode. */
  function toggleBatchMode() {
    batchMode = !batchMode;
    if (!batchMode) batchSelected.clear();
    renderTable();
  }

  /** Open the batch edit modal. */
  function openBatchModal() {
    if (!batchSelected.size) return;
    $("batchModalCount").textContent = formatInt(batchSelected.size);
    ["bDx", "bClinician", "bFamily", "bRawPath", "bStorePath"].forEach(function (id) {
      var el = $(id);
      if (el) el.value = "";
    });
    $("batchError").hidden = true;
    $("batchModalOverlay").hidden = false;
    document.body.style.overflow = "hidden";
    $("bDx").focus();
  }

  /** Close the batch edit modal. */
  function closeBatchModal() {
    var overlay = $("batchModalOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.style.overflow = $("drawer").classList.contains("open") ? "hidden" : "";
  }

  /** Show a batch edit error. */
  function showBatchError(message) {
    var el = $("batchError");
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  /** Write the filled fields to the selected samples in bulk, recording an audit entry. */
  async function applyBatchEdit(e) {
    if (READ_ONLY_DEMO) { if (e && e.preventDefault) e.preventDefault(); toast("Read-only public demo: editing is disabled"); return; }
    e.preventDefault();
    var dx = formVal("bDx");
    var clinician = formVal("bClinician");
    var family = formVal("bFamily");
    var rawPath = formVal("bRawPath");
    var storePath = formVal("bStorePath");
    if (!dx && !clinician && !family && !rawPath && !storePath) {
      showBatchError("Please fill in at least one field to update.");
      return;
    }
    var requestedIds = Array.from(batchSelected);
    var ids = requestedIds.filter(function (id) { return !!SAMPLE_BY_ID[id]; });
    var skipped = requestedIds.length - ids.length;
    if (!ids.length) { showBatchError("Selected samples are no longer in the database; select again."); return; }
    if (!confirm("Will update " + ids.length + " samples. Continue?")) return;
    var snapshotOk = await saveSnapshot("Batch edit");
    if (!snapshotOk) {
      showBatchError("Could not create a restore point, so the batch change was aborted. Download the .sqlite backup first, or check browser storage.");
      return;
    }

    var now = new Date().toISOString();
    var updated = 0;
    try {
      runSql("BEGIN");
      var dxId = null;
      var clinicianId = null;
      if (dx) {
        runSql("INSERT OR IGNORE INTO diagnoses (group_name) VALUES (?)", [dx]);
        dxId = scalar("SELECT id FROM diagnoses WHERE group_name = ?", [dx]);
        if (dxId) runSql("INSERT OR REPLACE INTO diagnosis_aliases (raw_text, diagnosis_id) VALUES (?,?)", [dx, dxId]);
      }
      if (clinician) {
        runSql("INSERT OR IGNORE INTO clinicians (name) VALUES (?)", [clinician]);
        clinicianId = scalar("SELECT id FROM clinicians WHERE name = ?", [clinician]);
      }
      if (family) {
        runSql("INSERT OR IGNORE INTO families (family_id, name, inheritance, notes, created_at, updated_at) VALUES (?,?,?,?,?,?)",
          [family, family, "", "", now, now]);
      }

      ids.forEach(function (id) {
        var before = rawSampleById(id);
        if (!before) { skipped += 1; return; }
        var sets = [];
        var params = [];
        if (dxId) {
          sets.push("diagnosis_id=?");
          params.push(dxId);
          sets.push("diagnosis_raw=CASE WHEN diagnosis_raw IS NULL OR diagnosis_raw='' THEN ? ELSE diagnosis_raw END");
          params.push(dx);
        }
        if (clinicianId) { sets.push("clinician_id=?"); params.push(clinicianId); }
        if (rawPath) { sets.push("raw_path=?"); params.push(rawPath); }
        if (storePath) { sets.push("store_path=?"); params.push(storePath); }
        sets.push("updated_at=?");
        params.push(now);
        sets.push("updated_by=?");
        params.push("batch");
        params.push(id);
        runSql("UPDATE samples SET " + sets.join(", ") + " WHERE id = ?", params);
        if (family && before.patient_id) {
          runSql("UPDATE patients SET family_id=?, updated_at=? WHERE patient_id=?", [family, now, before.patient_id]);
        }
        logAudit("update", "sample", id, before, {
          batch: true,
          diagnosis: dx || undefined,
          clinician: clinician || undefined,
          family: family || undefined,
          raw_path: rawPath || undefined,
          store_path: storePath || undefined
        });
        updated += 1;
      });
      runSql("COMMIT");
      var persisted = await persistDb();
      if (!persisted) {
        showBatchError("Batch changes were applied in memory but could not be written to browser storage. Do not refresh; download the .sqlite backup now and retry.");
        return;
      }
      batchMode = false;
      batchSelected.clear();
      await hydrate();
      refreshOptions();
      renderAll();
      updateStats();
      closeBatchModal();
      toast("Batch updated " + formatInt(updated) + " samples" +
        (skipped ? ", skipped " + formatInt(skipped) + " invalid selections" : ""));
    } catch (err) {
      try { db.run("ROLLBACK"); } catch (rollbackError) {}
      showBatchError(err && err.message ? err.message : "Batch update failed; try again.");
    }
  }

  /** Copy text to the clipboard and show a toast. */
  function copyText(text, button, original) {
    var done = function () {
      if (!button) return;
      button.textContent = "Copied";
      setTimeout(function () { button.textContent = original; }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {});
    } else {
      var ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); done(); } catch (err) {}
      document.body.removeChild(ta);
    }
  }

  /* ---------------- Render entry points ---------------- */

  /** Redraw stats, table, genes, summary and charts in order. */
  function renderAll() {
    renderTable();
    renderGeneGrid();
    renderSummary();
    renderFileStats();
    renderQuality();
    renderAuditRecent();
    renderCharts();
    if (window.__ieiReviewCenter) window.__ieiReviewCenter.refresh();
    updateDbStats();
    updateDbStatus();
    updateMaskButton();
    updateRecycleCount();
    updateGapOptions();
  }

  /* ---------------- Stats ---------------- */

  /** Update the top-level stats numbers (direct assignment, no animation). */
  function updateStats() {
    var publishedCount = SAMPLES.filter(function (s) { return s.pubStatus === "Published"; }).length;
    var targets = [
      ["statSamples", SAMPLES.length],
      ["statGenes", GENES.length],
      ["statDx", DX_COUNTS.size],
      ["statPublished", publishedCount],
      ["statFiles", FILE_TOTAL.count]
    ];
    $("statBytes").textContent = formatBytes(FILE_TOTAL.bytes);
    targets.forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.textContent = formatInt(pair[1]);
    });
  }

  /** Update the database-area stat cards. */
  function updateDbStats() {
    var stats = [
      ["Sample", SAMPLES.length],
      ["Gene", GENES.length],
      ["Clinician", CLINICIANS.length],
      ["Diagnosis", DIAGNOSES.length],
      ["Sequencing files", FILE_TOTAL.count]
    ];
    var container = $("dbStats");
    if (container) {
      container.innerHTML = stats.map(function (pair) {
        return "<div><b>" + formatInt(pair[1]) + "</b> <span>" + pair[0] + "</span></div>";
      }).join("");
    }
  }

  /** Show the empty-shell banner when no mounted database is available. */
  function updateEmptyShellBanner() {
    var el = $("emptyBanner");
    if (el) el.hidden = !EMPTY_SHELL;
  }

  /** Update the database version / origin / last-saved status. */
  function updateDbStatus() {
    var chip = $("dbChipText");
    if (chip) {
      chip.textContent = EMPTY_SHELL
        ? "SQLite v" + SCHEMA_VERSION + " · 0 samples · no database mounted"
        : "SQLite v" + SCHEMA_VERSION + " · " + formatInt(SAMPLES.length) + " samples" +
          (persistence.source === "local" ? " · local DB" : " · initial DB");
    }

    var appVersionEl = $("appVersion");
    if (appVersionEl) appVersionEl.textContent = APP_VERSION;
    updateSnapshotCount();

    var status = $("dbStatus");
    if (!status) return;
    if (EMPTY_SHELL) {
      status.innerHTML = "<b>Empty shell</b> · no database loaded · upload iei.sqlite to project-vol and reload.";
      return;
    }
    if (!persistence.available) {
      status.innerHTML = "<b>SQLite loaded</b> · browser storage unavailable: new data lasts only for this session. Download the .sqlite file soon.";
      return;
    }
    if (persistence.failed) {
      status.innerHTML = "<b>Local save failed</b> · changes are in memory only; do not refresh, and download the .sqlite backup now.";
      return;
    }
    var sourceText = persistence.source === "local"
      ? "Local database loaded · last saved " + esc(formatDateTime(persistence.savedAt))
      : "Initial database loaded · iei.sqlite";
    status.innerHTML = "<b>" + sourceText + "</b> · schema v" + esc(SCHEMA_VERSION) +
      " · dataset " + esc(DATASET_VERSION) +
      (masked ? " · Masking" : "");
  }

  /** Update the restore-point badge count. */
  function updateSnapshotCount() {
    var el = $("snapshotCount");
    if (el) el.textContent = snapshotLoaded ? String(snapshotCache.length) : "—";
  }

  /** Mount the read-only data review center; skip silently if the module is missing. */
  function initReviewCenter() {
    if (!window.ReviewCenter || !$("reviewCenter") || window.__ieiReviewCenter) return;
    try {
      window.__ieiReviewCenter = window.ReviewCenter.mount($("reviewCenter"), {
        queryAll: function (sql, params) { return queryAll(sql, params); },
        esc: esc,
        formatInt: formatInt,
        formatBytes: formatBytes,
        getMasked: function () { return masked; }
      });
    } catch (err) {
      console.warn("review center mount failed", err);
    }
  }

  /** Render the data quality panel. */
  function renderQuality() {
    var panel = $("qualityPanel");
    if (!panel) return;
    var total = QUALITY.total || 1;
    var gaps = gapCounts();
    var pct = function (value) { return Math.round((value / total) * 1000) / 10; };
    var rows = [
      { label: "Missing diagnosis", value: gaps.noDx, suffix: "cases · " + pct(gaps.noDx) + "%", bar: pct(gaps.noDx), cls: "warn", gap: "noDx" },
      { label: "No primary candidate gene", value: gaps.noPrimary, suffix: "cases · " + pct(gaps.noPrimary) + "%", bar: pct(gaps.noPrimary), cls: "warn", gap: "noPrimary" },
      { label: "No clinician", value: gaps.noClinician, suffix: "", bar: 0, cls: "warn", gap: "noClinician" },
      { label: "No raw path", value: gaps.noRawPath, suffix: "", bar: 0, cls: "warn", gap: "noRawPath" },
      { label: "No store path", value: gaps.noStorePath, suffix: "", bar: 0, cls: "warn", gap: "noStorePath" },
      { label: "No linked file", value: gaps.noFiles, suffix: "cases · " + pct(gaps.noFiles) + "%", bar: pct(gaps.noFiles), cls: "warn", gap: "noFiles" },
      { label: "Duplicate Our ID", value: QUALITY.dupGroups, suffix: " group (kept, flagged)", bar: 0, cls: "warn" },
      { label: "Single-case diagnosis", value: QUALITY.singletonDx, suffix: "", bar: 0, cls: "ok" },
      { label: "Sequencing failed", value: QUALITY.failed, suffix: "cases · " + pct(QUALITY.failed) + "%", bar: pct(QUALITY.failed), cls: "warn" },
      { label: "Patient records", value: QUALITY.patients, suffix: " rows · distinct patients", bar: 0, cls: "ok" },
      { label: "Sample–variant records", value: QUALITY.variantSamples, suffix: "cases · " + pct(QUALITY.variantSamples) + "%", bar: pct(QUALITY.variantSamples), cls: "ok" },
      { label: "HPO phenotypes", value: QUALITY.hpoSamples, suffix: "cases · " + pct(QUALITY.hpoSamples) + "%", bar: pct(QUALITY.hpoSamples), cls: "warn" },
      { label: "Sanger/functional positive · Published", value: QUALITY.confirmed + " / " + QUALITY.published, suffix: "", bar: 0, cls: "ok" },
      { label: "Recycle bin (soft delete)", value: QUALITY.deleted, suffix: "", bar: 0, cls: "muted" }
    ];
    panel.innerHTML = rows.map(function (row) {
      return '<div class="quality-row ' + row.cls + (row.gap ? " actionable" : "") + '"' +
        (row.gap ? ' data-gap="' + row.gap + '" title="Show samples with gaps"' : "") + ">" +
        '<span class="quality-label">' + esc(row.label) + "</span>" +
        '<span class="quality-bar"><i style="width:' + Math.min(100, row.bar) + '%"></i></span>' +
        '<b class="quality-value">' + row.value + '<em>' + esc(row.suffix) + "</em></b></div>";
    }).join("");
    panel.querySelectorAll(".quality-row[data-gap]").forEach(function (row) {
      row.addEventListener("click", function () {
        state.gap = row.getAttribute("data-gap");
        $("gapFilter").value = state.gap;
        state.page = 1;
        renderTable();
        scrollToSamples();
      });
    });
  }

  /** Render the audit log modal contents. */
  function renderAuditModal() {
    var body = $("auditBody");
    if (!body) return;
    var action = $("auditActionFilter").value;
    var rows = AUDIT_ALL.filter(function (item) {
      return action === "all" || item.action === action;
    });
    $("auditCount").textContent = formatInt(rows.length) + (rows.length === 1 ? " row" : " rows");
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:32px;color:var(--muted-2)">No audit records</td></tr>';
      return;
    }
    body.innerHTML = rows.map(function (item) {
      return "<tr><td>" + esc(formatDateTime(item.created_at)) + "</td>" +
        "<td>" + esc(auditLabel(item.action)) + "</td>" +
        "<td>" + esc(item.entity === "database" ? "Database" : item.entity) + "</td>" +
        '<td class="gene-cell">' + esc(item.entity_id || "—") + "</td>" +
        "<td>" + esc(item.actor || "local") + "</td></tr>";
    }).join("");
  }

  /** Open the audit log modal. */
  function openAuditModal() {
    try {
      AUDIT_ALL = queryAll("SELECT * FROM audit_log ORDER BY id DESC LIMIT 1000");
    } catch (err) {
      AUDIT_ALL = [];
    }
    $("auditActionFilter").value = "all";
    renderAuditModal();
    $("auditModalOverlay").hidden = false;
    document.body.style.overflow = "hidden";
  }

  /** Close the audit log modal. */
  function closeAuditModal() {
    var overlay = $("auditModalOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.style.overflow = $("drawer").classList.contains("open") ? "hidden" : "";
  }

  /** Export the whole audit log as CSV. */
  function exportAuditCsv() {
    var rows = [];
    try { rows = queryAll("SELECT * FROM audit_log ORDER BY id"); } catch (err) { rows = []; }
    if (!rows.length) { toast("No audit records"); return; }
    var lines = ["time,action,target,target_id,actor,before,after"];
    rows.forEach(function (item) {
      lines.push([
        item.created_at, auditLabel(item.action), item.entity, item.entity_id || "",
        item.actor || "local",
        masked ? "" : (item.before_json || ""),
        masked ? "" : (item.after_json || "")
      ].map(csvCell).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    link.href = url;
    link.download = "iei-audit-" + stamp + ".csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    toast("Exported " + formatInt(rows.length) + " audit records");
  }

  /** Translate an audit action into a readable label. */
  function auditLabel(action) {
    return {
      create: "New",
      update: "Edit",
      delete: "Delete",
      restore: "Restore",
      import: "Import",
      reset: "Reset",
      export: "Export"
    }[action] || action;
  }

  /** Render the most recent audit entries. */
  function renderAuditRecent() {
    var box = $("auditRecent");
    if (!box) return;
    if (!AUDIT_RECENT.length) {
      box.innerHTML = '<p class="empty-note">No operations yet</p>';
      return;
    }
    box.innerHTML = AUDIT_RECENT.map(function (item) {
      var target = item.entity === "database" ? "Database" : (item.entity_id || "—");
      return '<div class="audit-item"><span class="audit-action ' + esc(item.action) + '">' +
        esc(auditLabel(item.action)) + "</span><span class=\"audit-target\">" + esc(target) +
        "</span><time>" + esc(formatDateTime(item.created_at)) + "</time></div>";
    }).join("");
  }

  /** Sync the masking button label with its state. */
  function updateMaskButton() {
    var btn = $("maskToggle");
    if (!btn) return;
    btn.classList.toggle("active", masked);
    btn.textContent = masked ? "Masking: on" : "Masking: off";
    btn.setAttribute("aria-pressed", masked ? "true" : "false");
  }

  /** Update the recycle-bin badge count. */
  function updateRecycleCount() {
    var el = $("recycleCount");
    if (el) el.textContent = DELETED.length;
  }

  /** Return a masked sample name. */
  function maskedName(sample) {
    return masked ? "Masked" : dash(sample.name);
  }

  /** Return a masked BGI ID. */
  function maskedBgi(value) {
    return masked && value ? "Masked" : dash(value);
  }

  /** Return a masked file path. */
  function maskedPath(value) {
    return masked && value ? "Path hidden (masking on)" : value;
  }

  /** Return a masked file name (extension kept so the type is still recognisable). */
  function maskedFileName(value) {
    if (!masked || !value) return value || "";
    var name = String(value);
    var dot = name.lastIndexOf(".");
    return dot > 0 ? "Masked" + name.slice(dot) : "Masked";
  }

  /** Toggle field-level masking. */
  function toggleMask() {
    masked = !masked;
    try { localStorage.setItem("iei-mask", masked ? "1" : "0"); } catch (err) {}
    updateMaskButton();
    renderTable();
    if (FILES) renderFiles();
    if ($("auditModalOverlay") && !$("auditModalOverlay").hidden) renderAuditModal();
    if (window.__ieiReviewCenter && window.__ieiReviewCenter.setMasked) {
      window.__ieiReviewCenter.setMasked(masked);
    }
    if ($("drawer").classList.contains("open")) closeDrawer();
    updateDbStatus();
    toast(masked ? "Masking turned on: sample names, BGI IDs, file names, paths and audit changes are hidden" : "Masking turned off");
  }

  /** Append an audit entry. */
  function logAudit(action, entity, entityId, before, after) {
    try {
      runSql(
        "INSERT INTO audit_log (action, entity, entity_id, before_json, after_json, actor, created_at) VALUES (?,?,?,?,?,?,?)",
        [
          action, entity, entityId || null,
          before ? JSON.stringify(before) : null,
          after ? JSON.stringify(after) : null,
          "local",
          new Date().toISOString()
        ]
      );
    } catch (err) {
      console.warn("audit failed", err);
    }
  }

  /** Render the file type and capacity stats. */
  function renderFileStats() {
    var labels = { FASTQ: "fq.gz", BAM: "Alignment", BAI: "Index", VCF: "vcf.gz" };
    var order = ["FASTQ", "BAM", "BAI", "VCF"];
    var html = order.map(function (type) {
      var info = FILE_TOTAL.types[type] || { count: 0, bytes: 0 };
      return '<div class="file-stat"><span class="file-type ' + type.toLowerCase() + '">' + type + "</span>" +
        "<b>" + formatInt(info.count) + "</b> <span>" + (labels[type] || formatBytes(info.bytes)) + "</span></div>";
    }).join("");
    html += '<div class="file-stat total"><span class="file-type total">Total</span><b>' + formatInt(FILE_TOTAL.count) +
      "</b> <span>" + formatBytes(FILE_TOTAL.bytes) + "</span></div>";
    $("fileStats").innerHTML = html;
  }

  /* ---------------- Sample filters and table ---------------- */

  /** Restore filters from the URL so refreshes and shared links work. */
  function applyUrlState() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (err) { return; }
    ["gene", "text", "project", "method", "specimen", "dx", "year", "status", "gap", "sort"].forEach(function (key) {
      if (!params.has(key)) return;
      var value = params.get(key);
      if (key === "sort" && ["year-desc", "year-asc", "id-asc", "id-desc", "gene-asc"].indexOf(value) === -1) return;
      state[key] = value;
    });
    if (params.has("page")) {
      var page = Number(params.get("page"));
      state.page = (isFinite(page) && page >= 1) ? Math.floor(page) : 1;
    } else {
      state.page = 1;
    }
    var geneInput = $("geneSearch");
    var sampleInput = $("sampleSearch");
    if (geneInput) geneInput.value = state.gene;
    if (sampleInput) sampleInput.value = state.text;
    sanitizeState();
    [
      ["projectFilter", "project"], ["methodFilter", "method"], ["specimenFilter", "specimen"],
      ["dxFilter", "dx"], ["yearFilter", "year"], ["statusFilter", "status"],
      ["gapFilter", "gap"], ["sortSelect", "sort"]
    ].forEach(function (pair) {
      var el = $(pair[0]);
      if (el) el.value = state[pair[1]];
    });
  }

  /** Write current filters into the URL (without adding a history entry). */
  function syncUrlState() {
    if (!window.history || !history.replaceState) return;
    var params = new URLSearchParams();
    if (state.gene) params.set("gene", state.gene);
    if (state.text) params.set("text", state.text);
    if (state.project !== "all") params.set("project", state.project);
    if (state.method !== "all") params.set("method", state.method);
    if (state.specimen !== "all") params.set("specimen", state.specimen);
    if (state.dx !== "all") params.set("dx", state.dx);
    if (state.year !== "all") params.set("year", state.year);
    if (state.status !== "all") params.set("status", state.status);
    if (state.gap !== "all") params.set("gap", state.gap);
    if (state.sort !== "year-desc") params.set("sort", state.sort);
    if (state.page > 1) params.set("page", String(state.page));
    var query = params.toString();
    history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);
  }

  /** Return samples matching the query text, the six filters and the sort order. */
  function getFilteredSamples() {
    var gq = state.gene.toLowerCase();
    var tq = state.text.toLowerCase();
    var filtered = SAMPLES.filter(function (s) {
      // Six hard filters: project / method / sample type / diagnosis / year.
      if (state.project !== "all" && s.projectId !== state.project) return false;
      if (state.method !== "all" && s.method !== state.method) return false;
      if (state.specimen !== "all" && (s.specimenType || "Unknown") !== state.specimen) return false;
      if (state.dx !== "all") {
        if (state.dx === "__blank__") {
          if (s.dxGroup) return false;
        } else if (s.dxGroup !== state.dx) return false;
      }
      if (state.year !== "all" && s.seqYear !== state.year) return false;
      // Status filter: solved / unsolved / validated / published.
      if (state.status === "solved" && s.primaryGenes.length === 0) return false;
      if (state.status === "unsolved" && s.primaryGenes.length > 0) return false;
      if (state.status === "confirmed" && s.sanger !== "Yes" && s.functional !== "Yes") return false;
      if (state.status === "published" && s.pubStatus !== "Published") return false;
      // Data gaps: no diagnosis / no clinician / missing path / no primary gene / no linked file.
      if (state.gap === "noDx" && s.dxGroup) return false;
      if (state.gap === "noClinician" && s.clinician) return false;
      if (state.gap === "noRawPath" && s.rawPath) return false;
      if (state.gap === "noStorePath" && s.storePath) return false;
      if (state.gap === "noPrimary" && s.primaryGenes.length) return false;
      if (state.gap === "noFiles" && SAMPLE_FILE_COUNTS.get(s.id)) return false;
      // Gene search: substring match on primary and other gene symbols.
      if (gq && !s.genes.some(function (g) { return g.toLowerCase().indexOf(gq) > -1; })) return false;
      // Text haystack: ID / name / BGI / diagnosis / patient / HPO / variant.
      if (tq) {
        var hay = (s.ourId + " " + s.name + " " + s.bgi + " " + s.diagnosis + " " + s.dxGroup + " " +
          s.patientId + " " + s.familyId + " " + s.specimenType + " " +
          (s.hpo || []).map(function (h) { return h.hpo_id + " " + (h.label || ""); }).join(" ") + " " +
          (s.variants || []).map(function (v) { return v.gene_symbol + " " + (v.hgvs_p || "") + " " + (v.hgvs_c || ""); }).join(" ")
        ).toLowerCase();
        if (hay.indexOf(tq) === -1) return false;
      }
      return true;
    });

    // Sorting: year / ID / primary gene, with a stable fallback to Our ID.
    filtered.sort(function (a, b) {
      var diff = 0;
      if (state.sort === "year-desc" || state.sort === "year-asc") {
        var ay = a.seqYear ? Number(a.seqYear) : -1;
        var by = b.seqYear ? Number(b.seqYear) : -1;
        diff = ay - by;
        if (state.sort === "year-desc") diff = -diff;
        if (diff === 0) diff = a.ourId.localeCompare(b.ourId, undefined, { numeric: true });
      } else if (state.sort === "id-asc" || state.sort === "id-desc") {
        diff = a.ourId.localeCompare(b.ourId, undefined, { numeric: true });
        if (state.sort === "id-desc") diff = -diff;
      } else {
        var ag = a.gene || "~";
        var bg = b.gene || "~";
        diff = ag.localeCompare(bg);
        if (diff === 0) diff = a.ourId.localeCompare(b.ourId, undefined, { numeric: true });
      }
      return diff;
    });
    return filtered;
  }

  /** Render the current page of samples plus duplicate markers. */
  function renderTable() {
    var filtered = getFilteredSamples();
    var totalPages = Math.max(1, Math.ceil(filtered.length / state.pageSize));
    if (state.page > totalPages) state.page = totalPages;
    var start = (state.page - 1) * state.pageSize;
    var pageItems = filtered.slice(start, start + state.pageSize);

    var rows = pageItems.map(function (s) {
      return '<tr tabindex="0" data-id="' + esc(s.id) + '">' +
        '<td class="batch-col"><input type="checkbox" class="batch-check" data-batch-id="' + esc(s.id) + '"' +
          (batchSelected.has(s.id) ? " checked" : "") + " aria-label=\"Select " + esc(s.ourId) + "\"></td>" +
        sourceValues(s).map(function (v, i) { return '<td' + (i === 2 ? ' class="name-cell"' : '') + '>' + esc(v == null ? "" : v) + "</td>"; }).join("") +
        "</tr>";
    });

    $("tableBody").innerHTML = rows.join("");
    $("emptyState").hidden = filtered.length !== 0;
    $("resultCount").textContent = formatInt(filtered.length);
    CURRENT_PAGE_IDS = pageItems.map(function (s) { return s.id; });
    renderActiveFilters();
    renderSamplePagination(state.page, totalPages, filtered.length);
    syncUrlState();
    renderCharts();
    updateBatchUI();
  }

  /** Return the HTML for a project colour tag. */
  function projectTag(projectId) {
    var cls = PROJECT_CLS[projectId] || "iei";
    var project = null;
    for (var i = 0; i < PROJECTS.length; i += 1) {
      if (PROJECTS[i].id === projectId) { project = PROJECTS[i]; break; }
    }
    return '<span class="tag ' + cls + '">' + esc(project ? project.name : projectId) + "</span>";
  }

  /** Render the chips for currently active filters. */
  function renderActiveFilters() {
    var box = $("activeFilters");
    var chips = [];
    if (state.gene) chips.push(["gene", "Gene: " + state.gene]);
    if (state.text) chips.push(["text", "Search: " + state.text]);
    if (state.project !== "all") {
      var p = PROJECTS.find(function (item) { return item.id === state.project; });
      chips.push(["project", "Project: " + (p ? p.name : state.project)]);
    }
    if (state.method !== "all") chips.push(["method", "Method: " + state.method]);
    if (state.specimen !== "all") chips.push(["specimen", "Sample type: " + state.specimen]);
    if (state.dx !== "all") chips.push(["dx", "Diagnosis: " + (state.dx === "__blank__" ? "Not recorded" : state.dx)]);
    if (state.year !== "all") chips.push(["year", "Year: " + state.year]);
    if (state.status !== "all") {
      var labels = { solved: "Candidate genes found", unsolved: "Unsolved", confirmed: "Validation positive", published: "Published" };
      chips.push(["status", "Status: " + (labels[state.status] || state.status)]);
    }
    if (state.gap !== "all") {
      var gapLabels = {
        noDx: "No diagnosis", noClinician: "No clinician", noRawPath: "No raw path",
        noStorePath: "No store path", noPrimary: "No primary candidate gene", noFiles: "No linked file"
      };
      chips.push(["gap", "Gap: " + (gapLabels[state.gap] || state.gap)]);
    }
    if (!chips.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = chips.map(function (pair) {
      return '<span class="filter-chip">' + esc(pair[1]) +
        '<button type="button" data-clear="' + pair[0] + '" aria-label="Remove filter">×</button></span>';
    }).join("");
  }

  /** Render the sample pagination control. */
  function renderSamplePagination(page, totalPages, total) {
    var info = total
      ? "Page " + page + " / " + totalPages + " · " + formatInt(total) + " rows · " + state.pageSize + " per page"
      : "0 rows";
    var btns = ['<button class="page-btn" data-page="' + (page - 1) + '"' + (page === 1 ? " disabled" : "") + ' aria-label="Previous page">‹</button>'];
    pagesFor(page, totalPages).forEach(function (p, index, arr) {
      if (index > 0 && p - arr[index - 1] > 1) btns.push('<span class="page-ellipsis">…</span>');
      btns.push('<button class="page-btn' + (p === page ? " active" : "") + '" data-page="' + p + '" aria-label="Page ' + p + '"' + (p === page ? ' aria-current="page"' : "") + ">" + p + "</button>");
    });
    btns.push('<button class="page-btn" data-page="' + (page + 1) + '"' + (page === totalPages ? " disabled" : "") + ' aria-label="Next page">›</button>');
    $("pagination").innerHTML = '<span class="page-info">' + info + '</span><div class="page-btns">' + btns.join("") + "</div>";
  }

  /** Build the page-number array (with ellipses). */
  function pagesFor(current, total) {
    var set = { 1: true, 2: true };
    set[total] = true;
    if (total > 1) set[total - 1] = true;
    for (var i = current - 2; i <= current + 2; i += 1) {
      if (i >= 1 && i <= total) set[i] = true;
    }
    return Object.keys(set).map(Number).filter(function (p) { return p >= 1 && p <= total; })
      .sort(function (a, b) { return a - b; });
  }

  /* ---------------- Gene view ---------------- */

  /** Return gene aggregates for the query text and sort order. */
  function getFilteredGenes() {
    var q = state.geneViewQuery.toLowerCase();
    var arr = GENES.filter(function (entry) {
      if (!q) return true;
      if (entry.gene.toLowerCase().indexOf(q) > -1) return true;
      var hit = false;
      entry.samples.forEach(function (s) {
        if (s.dxGroup && s.dxGroup.toLowerCase().indexOf(q) > -1) hit = true;
      });
      return hit;
    });
    arr.sort(function (a, b) {
      if (state.geneSort === "gene-asc") return a.gene.localeCompare(b.gene);
      if (state.geneSort === "primary-desc") {
        return b.primary - a.primary || b.total - a.total || a.gene.localeCompare(b.gene);
      }
      return b.total - a.total || b.primary - a.primary || a.gene.localeCompare(b.gene);
    });
    return arr;
  }

  /** Render the gene cards and their paging. */
  function renderGeneGrid() {
    var arr = getFilteredGenes();
    var totalPages = Math.max(1, Math.ceil(arr.length / state.genePageSize));
    if (state.genePage > totalPages) state.genePage = totalPages;
    var start = (state.genePage - 1) * state.genePageSize;
    var pageItems = arr.slice(start, start + state.genePageSize);

    $("geneGrid").innerHTML = pageItems.map(function (entry) {
      var dxList = [];
      var dxCount = new Map();
      entry.samples.forEach(function (s) {
        if (!s.dxGroup) return;
        dxCount.set(s.dxGroup, (dxCount.get(s.dxGroup) || 0) + 1);
      });
      dxList = Array.from(dxCount.entries()).sort(function (a, b) { return b[1] - a[1]; })
        .slice(0, 2).map(function (pair) { return pair[0]; });
      return '<button class="gene-card" type="button" data-gene="' + esc(entry.gene) + '">' +
        '<div class="gene-card-head"><span class="gene-symbol">' + esc(entry.gene) + "</span>" +
        '<span class="gene-total">' + entry.total + " cases</span></div>" +
        "</button>";
    }).join("");

    var info = "Page " + state.genePage + " / " + totalPages + " · " + formatInt(arr.length) + " genes";
    var btns = ['<button class="page-btn" data-page="' + (state.genePage - 1) + '"' + (state.genePage === 1 ? " disabled" : "") + ' aria-label="Previous page">‹</button>'];
    pagesFor(state.genePage, totalPages).forEach(function (p, index, list) {
      if (index > 0 && p - list[index - 1] > 1) btns.push('<span class="page-ellipsis">…</span>');
      btns.push('<button class="page-btn' + (p === state.genePage ? " active" : "") + '" data-page="' + p + '">' + p + "</button>");
    });
    btns.push('<button class="page-btn" data-page="' + (state.genePage + 1) + '"' + (state.genePage === totalPages ? " disabled" : "") + ' aria-label="Next page">›</button>');
    $("genePagination").innerHTML = '<span class="page-info">' + info + '</span><div class="page-btns">' + btns.join("") + "</div>";
  }

  /* ---------------- Summary: clinicians / diagnoses / patients / families / variants ---------------- */

  /** Group patients and samples by family_id; blanks fall into "no family set". */
  function getFamilyGroups() {
    var map = new Map();
    PATIENTS.forEach(function (p) {
      var key = p.family_id || "__none__";
      if (!map.has(key)) {
        map.set(key, { key: key, familyId: p.family_id || "", patients: new Set(), samples: [], dx: new Set(), projects: new Set(), lastYear: "" });
      }
      map.get(key).patients.add(p.patient_id);
    });
    SAMPLES.forEach(function (s) {
      var key = s.familyId || "__none__";
      if (!map.has(key)) {
        map.set(key, { key: key, familyId: s.familyId || "", patients: new Set(), samples: [], dx: new Set(), projects: new Set(), lastYear: "" });
      }
      var group = map.get(key);
      group.samples.push(s);
      if (s.dxGroup) group.dx.add(s.dxGroup);
      if (s.projectId) group.projects.add(s.projectId);
      if (s.seqYear && String(s.seqYear) > String(group.lastYear)) group.lastYear = s.seqYear;
    });
    return Array.from(map.values()).sort(function (a, b) {
      return b.samples.length - a.samples.length || a.key.localeCompare(b.key);
    });
  }

  /** Render the clinician / diagnosis / patient / family / variant summary tabs. */
  function renderSummary() {
    var q = state.summaryQuery.toLowerCase();
    var panel = $("summaryPanel");
    // Three tabs: clinicians / diagnoses / patient-family.
    if (state.summaryTab === "clinicians") {
      var clinicians = CLINICIANS.filter(function (c) {
        return !q || c.name.toLowerCase().indexOf(q) > -1;
      });
      var rows = clinicians.map(function (c) {
        return '<tr data-clinician="' + esc(c.name) + '" tabindex="0">' +
          "<td><span class=\"sym\" style=\"font-family:var(--sans);font-size:13px\">" + esc(c.name) + "</span></td>" +
          '<td class="year-cell">' + formatInt(c.sample_count) + "</td>" +
          '<td class="year-cell">' + formatInt(c.diagnosis_count) + "</td>" +
          '<td class="year-cell">' + formatInt(c.project_count) + "</td>" +
          '<td class="year-cell">' + formatInt(c.published_count) + "</td>" +
          '<td><span class="row-link">View sample →</span></td></tr>';
      }).join("");
      panel.innerHTML = '<p class="summary-meta">Total ' + formatInt(clinicians.length) + ' clinicians' +
        (q ? "(filtered from " + CLINICIANS.length + " in total)" : "") + "</p>" +
        '<div class="summary-table-wrap"><table class="data-table summary-table"><thead><tr>' +
        "<th>Clinician</th><th class=\"num\">Samples</th><th class=\"num\">Diagnoses</th><th class=\"num\">Projects</th><th class=\"num\">Published</th><th></th>" +
        "</tr></thead><tbody>" + (rows || '<tr><td colspan="6" style="text-align:center;padding:40px;color:var(--muted-2)">No matching clinicians</td></tr>') + "</tbody></table></div>";
    } else if (state.summaryTab === "diagnoses") {
      var diagnoses = DIAGNOSES.filter(function (d) {
        return !q || d.group_name.toLowerCase().indexOf(q) > -1;
      });
      var dxRows = diagnoses.map(function (d) {
        return '<tr data-diagnosis="' + esc(d.group_name) + '" tabindex="0">' +
          "<td><span class=\"sym\" style=\"font-family:var(--sans);font-size:13px\">" + esc(d.group_name) + "</span></td>" +
          '<td class="year-cell">' + formatInt(d.sample_count) + "</td>" +
          '<td class="year-cell">' + formatInt(d.project_count) + "</td>" +
          '<td class="year-cell">' + formatInt(d.published_count) + "</td>" +
          '<td><span class="row-link">View sample →</span></td></tr>';
      }).join("");
      panel.innerHTML = '<p class="summary-meta">Total ' + formatInt(diagnoses.length) + ' diagnosis categories' +
        (q ? "(filtered from " + DIAGNOSES.length + " in total)" : "") + "</p>" +
        '<div class="summary-table-wrap"><table class="data-table summary-table"><thead><tr>' +
        "<th>Diagnosis</th><th class=\"num\">Samples</th><th class=\"num\">Projects</th><th class=\"num\">Published</th><th></th>" +
        "</tr></thead><tbody>" + (dxRows || '<tr><td colspan="5" style="text-align:center;padding:40px;color:var(--muted-2)">No matching diagnoses</td></tr>') + "</tbody></table></div>";
    } else if (state.summaryTab === "patients") {
      var patients = PATIENTS.filter(function (p) {
        return !q || (p.patient_id + " " + (p.family_id || "")).toLowerCase().indexOf(q) > -1;
      });
      var patientRows = patients.map(function (p) {
        return '<tr data-patient="' + esc(p.patient_id) + '" tabindex="0">' +
          '<td><span class="sym">' + esc(p.patient_id) + "</span></td>" +
          '<td class="pedigree-cell">' + esc(dash(p.family_id)) + "</td>" +
          '<td class="pedigree-cell">' + esc(dash(p.sex)) + "</td>" +
          '<td class="year-cell">' + esc(dash(p.birth_year)) + "</td>" +
          '<td class="year-cell">' + formatInt(p.sample_count) + "</td>" +
          '<td class="year-cell">' + formatInt(p.diagnosis_count) + "</td>" +
          '<td class="year-cell">' + esc(dash(p.last_year)) + "</td>" +
          '<td><span class="row-link">View sample →</span></td></tr>';
      }).join("");
      panel.innerHTML = '<p class="summary-meta">Total ' + formatInt(patients.length) + ' patient records (not distinct patients)' +
        (q ? "(filtered from " + PATIENTS.length + " rows)" : "") + "</p>" +
        '<div class="summary-table-wrap"><table class="data-table summary-table"><thead><tr>' +
        "<th>Patient ID</th><th>Family</th><th>Sex</th><th class=\"num\">Birth year</th><th class=\"num\">Samples</th><th class=\"num\">Diagnoses</th><th class=\"num\">Latest year</th><th></th>" +
        "</tr></thead><tbody>" + (patientRows || '<tr><td colspan="8" style="text-align:center;padding:40px;color:var(--muted-2)">No matching patient records</td></tr>') + "</tbody></table></div>";
    } else if (state.summaryTab === "families") {
      var families = getFamilyGroups().filter(function (f) {
        return !q || String(f.familyId || "No family set").toLowerCase().indexOf(q) > -1;
      });
      var familyRows = families.map(function (f) {
        return '<tr data-family="' + esc(f.key) + '" tabindex="0">' +
          '<td><span class="sym" style="font-family:var(--sans);font-size:13px">' + esc(f.familyId || "No family set") + "</span></td>" +
          '<td class="year-cell">' + formatInt(f.patients.size) + "</td>" +
          '<td class="year-cell">' + formatInt(f.samples.length) + "</td>" +
          '<td class="year-cell">' + formatInt(f.dx.size) + "</td>" +
          '<td class="year-cell">' + formatInt(f.projects.size) + "</td>" +
          '<td class="year-cell">' + esc(dash(f.lastYear)) + "</td>" +
          '<td><span class="row-link">View sample →</span></td></tr>';
      }).join("");
      panel.innerHTML = '<p class="summary-meta">Total ' + formatInt(families.length) + ' family groups' +
        (q ? "(filtered from " + getFamilyGroups().length + " in total)" : "") + "</p>" +
        '<div class="summary-table-wrap"><table class="data-table summary-table"><thead><tr>' +
        "<th>Family</th><th class=\"num\">Patients</th><th class=\"num\">Samples</th><th class=\"num\">Diagnoses</th><th class=\"num\">Projects</th><th class=\"num\">Latest year</th><th></th>" +
        "</tr></thead><tbody>" + (familyRows || '<tr><td colspan="7" style="text-align:center;padding:40px;color:var(--muted-2)">No matching families</td></tr>') + "</tbody></table></div>";
    } else {
      var variants = VARIANTS.filter(function (v) {
        if (!q) return true;
        return (v.gene_symbol + " " + (v.hgvs_c || "") + " " + (v.hgvs_p || "") + " " + (v.classifications || ""))
          .toLowerCase().indexOf(q) > -1;
      });
      var variantRows = variants.map(function (v) {
        var hgvs = [v.hgvs_c, v.hgvs_p].filter(Boolean).join(" · ") || "—";
        return '<tr data-variant="' + esc(v.variant_id) + '" tabindex="0">' +
          '<td><span class="sym">' + esc(v.gene_symbol) + "</span></td>" +
          '<td class="gene-cell">' + esc(hgvs) + "</td>" +
          '<td class="year-cell">' + formatInt(v.sample_count) + "</td>" +
          '<td class="year-cell">' + formatInt(v.confirmed_count || 0) + "</td>" +
          '<td>' + esc(v.classifications || "—") + "</td>" +
          '<td><span class="row-link">View sample →</span></td></tr>';
      }).join("");
      panel.innerHTML = '<p class="summary-meta">Total ' + formatInt(variants.length) + ' sample–variant records (not distinct alleles)' +
        (q ? "(filtered from " + VARIANTS.length + " rows)" : "") + "</p>" +
        '<div class="summary-table-wrap"><table class="data-table summary-table"><thead><tr>' +
        "<th>Gene</th><th>HGVS</th><th class=\"num\">Samples</th><th class=\"num\">Sanger/functional positive</th><th>Curation</th><th></th>" +
        "</tr></thead><tbody>" + (variantRows || '<tr><td colspan="6" style="text-align:center;padding:40px;color:var(--muted-2)">No matching variants</td></tr>') + "</tbody></table></div>";
    }
    panel.querySelectorAll("tr[data-clinician], tr[data-diagnosis], tr[data-patient], tr[data-family], tr[data-variant]").forEach(function (row) {
      row.addEventListener("keydown", function (e) {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        row.click();
      });
    });
  }

  /* ---------------- File index ---------------- */

  /** Initialise lazy file loading with IntersectionObserver. */
  function initFileLazyLoad() {
    var section = $("files");
    var trigger = function () { ensureFiles(); };
    document.querySelectorAll('.nav a[href="#files"]').forEach(function (link) {
      link.addEventListener("click", trigger);
    });
    section.addEventListener("click", trigger);
    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) { if (entry.isIntersecting) ensureFiles(); });
      }, { rootMargin: "500px 0px" });
      io.observe(section);
    } else {
      ensureFiles();
    }
  }

  /** Open a file drawer from the file index. */
  function openFile(id) {
    var file = FILES.filter(function (x) { return String(x.id) === String(id); })[0];
    if (!file) return;
    var linked = [];
    try {
      linked = queryAll(
        "SELECT s.id, s.our_id, s.name, sf.relation FROM sample_files sf " +
        "JOIN files f ON f.id = sf.file_id JOIN samples s ON s.id = sf.sample_id " +
        "WHERE f.id = ? AND s.is_deleted = 0 ORDER BY s.our_id LIMIT 60", [file.id]
      );
    } catch (err) { linked = []; }
    var pathHtml = masked
      ? '<p class="empty-note">Path hidden (masking on)</p>'
      : '<div class="path-box">' + esc(file.path) + '<button class="copy-btn" type="button" data-copy="' + esc(file.path) + '">Copy</button></div>';
    var linkedHtml = linked.length
      ? '<div class="related-list">' + linked.map(function (s) {
          return '<button class="tag" type="button" data-sample="' + esc(s.id) + '">' + esc(s.our_id) + (s.name ? " · " + esc(s.name) : "") + '</button>';
        }).join("") + "</div>"
      : '<p class="empty-note">No linked samples</p>';
    showDrawer(
      '<div class="drawer-head"><button class="icon-btn" id="drawerClose" type="button" aria-label="Close details">×</button><div><h2>' + esc(file.name) + '</h2><p class="drawer-name">' + esc(file.type) + "</p></div></div>" +
      '<section class="drawer-section"><h3>File</h3><dl class="meta-grid">' +
      '<div><dt>Type</dt><dd>' + esc(file.type) + '</dd></div>' +
      '<div><dt>Size</dt><dd>' + formatBytes(file.size) + '</dd></div>' +
      '<div style="grid-column:1/-1"><dt>Path</dt><dd>' + pathHtml + '</dd></div>' +
      '</dl></section>' +
      '<section class="drawer-section"><h3>Linked samples (' + linked.length + ')</h3>' + linkedHtml + '</section>',
      "File details"
    );
  }

  /** Query and cache the files table on demand. */
  function ensureFiles() {
    if (FILES || filesLoading || filesFailed) return;
    filesLoading = true;
    $("fileLoading").hidden = false;
    $("fileTable").hidden = true;
    $("filePagination").hidden = true;
    setTimeout(function () {
      try {
        FILES = queryAll(
          "SELECT id, name, path, size_bytes AS fileSize, file_type AS fileType FROM files ORDER BY path COLLATE NOCASE"
        ).map(function (row) {
          return { id: row.id, name: row.name, path: row.path, size: row.fileSize, type: row.fileType };
        });
        $("fileLoading").hidden = true;
        $("fileTable").hidden = false;
        $("filePagination").hidden = false;
        $("fileSearch").disabled = false;
        $("fileTypeFilter").disabled = false;
        renderFiles();
      } catch (err) {
        console.error(err);
        filesFailed = true;
        $("fileLoading").innerHTML = "<p>Failed to load the file index: " + esc(err.message) + "</p>";
      }
      filesLoading = false;
    }, 40);
  }

  /** Filter files by name, path or type. */
  function getFilteredFiles() {
    var q = state.fileQuery.toLowerCase();
    return FILES.filter(function (file) {
      if (state.fileType !== "all" && file.type !== state.fileType) return false;
      if (q && file.name.toLowerCase().indexOf(q) === -1 && file.path.toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  /** Render the files table and its paging. */
  function renderFiles() {
    if (!FILES) return;
    var arr = getFilteredFiles();
    var totalPages = Math.max(1, Math.ceil(arr.length / state.filePageSize));
    if (state.filePage > totalPages) state.filePage = totalPages;
    var start = (state.filePage - 1) * state.filePageSize;
    var pageItems = arr.slice(start, start + state.filePageSize);

    $("fileBody").innerHTML = pageItems.length ? pageItems.map(function (file) {
      var shownName = maskedFileName(file.name);
      var shownPath = masked ? "Path hidden (masking on)" : file.path;
      var copyValue = masked ? "" : file.path;
      return '<tr tabindex="0" data-file-id="' + esc(file.id) + '">' +
        '<td><span class="file-name" title="' + (masked ? "" : esc(file.name)) + '">' + esc(shownName) + "</span></td>" +
        '<td><span class="type-badge ' + esc(file.type) + '">' + esc(file.type) + "</span></td>" +
        '<td class="file-size" style="text-align:right">' + formatBytes(file.size) + "</td>" +
        '<td><span class="file-path" title="' + (masked ? "" : esc(file.path)) + '">' + esc(shownPath) + "</span></td>" +
        '<td>' + (masked ? '<span class="empty-note">—</span>'
          : '<button class="copy-path" type="button" data-copy="' + esc(copyValue) + '">Copy path</button>') + "</td>" +
        "</tr>";
    }).join("") : '<tr><td colspan="5" style="text-align:center;padding:48px 12px;color:var(--muted-2)">No matching files</td></tr>';

    $("fileCount").textContent = "Total " + formatInt(arr.length) + " files · " +
      formatBytes(arr.reduce(function (sum, f) { return sum + f.size; }, 0));

    var btns = ['<button class="page-btn" data-page="' + (state.filePage - 1) + '"' + (state.filePage === 1 ? " disabled" : "") + ' aria-label="Previous page">‹</button>'];
    pagesFor(state.filePage, totalPages).forEach(function (p, index, list) {
      if (index > 0 && p - list[index - 1] > 1) btns.push('<span class="page-ellipsis">…</span>');
      btns.push('<button class="page-btn' + (p === state.filePage ? " active" : "") + '" data-page="' + p + '">' + p + "</button>");
    });
    btns.push('<button class="page-btn" data-page="' + (state.filePage + 1) + '"' + (state.filePage === totalPages ? " disabled" : "") + ' aria-label="Next page">›</button>');
    $("filePagination").innerHTML = '<span class="page-info">Page ' + state.filePage + " / " + totalPages +
      ' · ' + state.filePageSize + ' rows</span><div class="page-btns">' + btns.join("") + "</div>";
  }

  /** Reset file search, type filter and paging. */
  function resetFileView() {
    FILES = null;
    filesLoading = false;
    filesFailed = false;
    state.fileQuery = "";
    state.fileType = "all";
    state.filePage = 1;
    if (!$("fileSearch")) return;
    $("fileSearch").value = "";
    $("fileTypeFilter").value = "all";
    $("fileSearch").disabled = true;
    $("fileTypeFilter").disabled = true;
    $("fileTable").hidden = true;
    $("filePagination").hidden = true;
    $("fileLoading").hidden = false;
    $("fileLoading").innerHTML = '<span class="spinner" aria-hidden="true"></span><p>Reading the file index from SQLite…</p>';
    $("fileCount").textContent = "File index not loaded yet";
  }

  /* ---------------- Charts ---------------- */

  /** Redraw the four charts. */
  function renderCharts() {
    drawProjectChart();
    drawYearChart();
    drawGeneChart();
    drawDxChart();
  }

  /** Draw the project composition chart. */
  function drawProjectChart() {
    var palette = { "WES-IEI": "#1a56db", "WES-aGal": "#5b82d6", "WES-Lymphoma": "#9db4e0", "WGS": "#c9d6ea" };
    var filtered = getFilteredSamples();
    var counts = {};
    filtered.forEach(function (s) { counts[s.projectId] = (counts[s.projectId] || 0) + 1; });
    var data = PROJECTS.map(function (p) {
      return { label: p.name, value: counts[p.id] || 0, color: palette[p.id] || "#999999" };
    });
    var sum = data.reduce(function (acc, d) { return acc + d.value; }, 0);
    var total = sum || 1;
    var cx = 102, cy = 122, r = 62, sw = 20;
    var C = 2 * Math.PI * r;
    var offset = 0;

    var segs = data.map(function (d) {
      var len = (d.value / total) * C;
      var seg = '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + d.color + '" stroke-width="' + sw + '" stroke-dasharray="' + len + " " + (C - len) + '" stroke-dashoffset="' + (-offset) + '" transform="rotate(-90 ' + cx + " " + cy + ')"><title>' + esc(d.label) + ": " + d.value + "</title></circle>";
      offset += len;
      return seg;
    }).join("");

    var legend = data.map(function (d, i) {
      var y = 78 + i * 34;
      return '<circle cx="204" cy="' + (y - 4) + '" r="4.5" fill="' + d.color + '"/>' +
        '<text x="216" y="' + y + '" fill="#666666" font-size="11.5" font-family="-apple-system, \'Segoe UI\', \'Microsoft YaHei\', sans-serif">' + esc(d.label) + "</text>" +
        '<text x="316" y="' + y + '" text-anchor="end" fill="#1a1a1a" font-size="11.5" font-family="ui-monospace, Consolas, monospace">' + formatInt(d.value) + "</text>" +
        '<text x="216" y="' + (y + 13) + '" fill="#8a8a8a" font-size="9.5" font-family="ui-monospace, Consolas, monospace">' + Math.round((d.value / total) * 100) + "%</text>";
    }).join("");

    $("projectChart").innerHTML =
      '<svg viewBox="0 0 324 244" role="img" aria-label="Projects">' + segs +
      '<text x="' + cx + '" y="' + (cy - 2) + '" text-anchor="middle" fill="#1a1a1a" font-size="25" font-weight="600" font-family="ui-monospace, Consolas, monospace">' + formatInt(sum) + "</text>" +
      '<text x="' + cx + '" y="' + (cy + 16) + '" text-anchor="middle" fill="#666666" font-size="10">samples</text>' + legend + "</svg>";
  }

  /** Draw the year distribution chart. */
  function drawYearChart() {
    var filtered = getFilteredSamples();
    var counts = {};
    filtered.forEach(function (s) { if (s.seqYear) counts[String(s.seqYear)] = (counts[String(s.seqYear)] || 0) + 1; });
    var years = Object.keys(counts).map(Number).sort(function (a, b) { return a - b; });
    var values = years.map(function (year) { return counts[String(year)] || 0; });
    var max = Math.max.apply(null, values.concat([1]));
    var W = 640, H = 230, left = 30, right = 14, baseY = 176, plotH = 128;
    var step = (W - left - right) / Math.max(years.length, 1);
    var barW = Math.min(26, step * 0.55);

    var grid = "";
    for (var g = 0; g <= 4; g += 1) {
      var y = baseY - (plotH * g) / 4;
      grid += '<line x1="' + left + '" y1="' + y + '" x2="' + (W - right) + '" y2="' + y + '" stroke="#e3e3e3"/>';
      if (g > 0) {
        grid += '<text x="' + (left - 7) + '" y="' + (y + 3.5) + '" text-anchor="end" fill="#8a8a8a" font-size="9" font-family="ui-monospace, Consolas, monospace">' + Math.round((max * g) / 4) + "</text>";
      }
    }

    var bars = years.map(function (year, i) {
      var value = values[i];
      var h = Math.max(value > 0 ? 3 : 0, (value / max) * plotH);
      var x = left + step * i + (step - barW) / 2;
      var y = baseY - h;
      return '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + h + '" fill="#1a56db"><title>' + year + "：" + value + " cases</title></rect>" +
        '<text x="' + (x + barW / 2) + '" y="' + (baseY + 16) + '" text-anchor="middle" fill="#8a8a8a" font-size="9" font-family="ui-monospace, Consolas, monospace">' + String(year).slice(2) + "</text>";
    }).join("");

    $("yearChart").innerHTML =
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Sequencing year distribution">' +
      grid + bars +
      '<text x="' + (left + (W - left - right) / 2) + '" y="' + (H - 10) + '" text-anchor="middle" fill="#8a8a8a" font-size="9.5">Sequencing year (20xx)</text></svg>';
  }

  /** Draw the top-genes chart. */
  function drawGeneChart() {
    var filtered = getFilteredSamples();
    var gcounts = {};
    filtered.forEach(function (s) {
      (s.genes || []).forEach(function (g) { gcounts[g] = (gcounts[g] || 0) + 1; });
    });
    var top = Object.keys(gcounts).sort(function (a, b) { return gcounts[b] - gcounts[a]; }).slice(0, 10).map(function (g) {
      return { gene: g, total: gcounts[g] };
    });
    var W = 560, rowH = 27, topPad = 6, labelW = 80, rightPad = 46;
    var H = topPad + top.length * rowH + 8;
    var max = top.reduce(function (m, item) { return Math.max(m, item.total); }, 1);
    var barMax = W - labelW - rightPad;

    var bars = top.map(function (item, i) {
      var y = topPad + i * rowH;
      var w = Math.max(8, (item.total / max) * barMax);
      return '<text x="' + (labelW - 12) + '" y="' + (y + 16) + '" text-anchor="end" fill="#666666" font-size="10.5" font-family="ui-monospace, Consolas, monospace">' + esc(item.gene) + "</text>" +
        '<rect x="' + labelW + '" y="' + (y + 7) + '" width="' + w + '" height="11" fill="#1a56db"><title>' + esc(item.gene) + '：' + item.total + ' linked samples</title></rect>' +
        '<text x="' + (labelW + w + 8) + '" y="' + (y + 16) + '" fill="#666666" font-size="10" font-family="ui-monospace, Consolas, monospace">' + item.total + "</text>";
    }).join("");

    $("geneChart").innerHTML =
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Candidate gene distribution">' +
      bars + "</svg>";
  }

  /** Draw the top-diagnoses chart. */
  function drawDxChart() {
    var filtered = getFilteredSamples();
    var dcounts = {};
    filtered.forEach(function (s) {
      var label = s.dxGroup || s.diagnosis || "Unknown";
      dcounts[label] = (dcounts[label] || 0) + 1;
    });
    var top = Object.keys(dcounts).sort(function (a, b) { return dcounts[b] - dcounts[a]; }).slice(0, 10).map(function (g) {
      return [g, dcounts[g]];
    });
    var W = 560, rowH = 27, topPad = 6, labelW = 132, rightPad = 46;
    var H = topPad + top.length * rowH + 8;
    var max = top.reduce(function (m, item) { return Math.max(m, item[1]); }, 1);
    var barMax = W - labelW - rightPad;

    var bars = top.map(function (item, i) {
      var y = topPad + i * rowH;
      var w = Math.max(8, (item[1] / max) * barMax);
      return '<text x="' + (labelW - 12) + '" y="' + (y + 16) + '" text-anchor="end" fill="#666666" font-size="10" font-family="-apple-system, \'Segoe UI\', \'Microsoft YaHei\', sans-serif">' + esc(item[0]) + "</text>" +
        '<rect x="' + labelW + '" y="' + (y + 7) + '" width="' + w + '" height="11" fill="#1a56db"><title>' + esc(item[0]) + '：' + item[1] + ' samples</title></rect>' +
        '<text x="' + (labelW + w + 8) + '" y="' + (y + 16) + '" fill="#666666" font-size="10" font-family="ui-monospace, Consolas, monospace">' + item[1] + "</text>";
    }).join("");

    $("dxChart").innerHTML =
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Diagnosis distribution">' +
      bars + "</svg>";
  }

  /* ---------------- Add sample ---------------- */

  /** Split free text into standard gene symbols. */
  function geneTokens(text) {
    if (!text) return [];
    var out = [];
    String(text).replace(/[?？]/g, " ").split(/[,;/&+\s]+/).forEach(function (part) {
      var token = part.replace(/^[.,;:_\-\[\]{}()'"]+/, "").replace(/[.,;:_\-\[\]{}()'"]+$/, "");
      if (!token) return;
      if (STOPWORDS.has(token.toLowerCase())) return;
      if (/^CHR\d+$/i.test(token)) return;
      if (/^P\./i.test(token)) return;
      if (/^[A-Za-z][A-Za-z0-9.\-]{1,15}$/.test(token)) {
        var up = token.toUpperCase();
        up = ALIASES[up] || up;
        if (out.indexOf(up) === -1) out.push(up);
      }
    });
    return out;
  }

  /** Open the add/edit sample form with its values filled in. */
  function openSampleModal(sample) {
    if (READ_ONLY_DEMO) { toast("Read-only public demo: editing is disabled"); return; }
    $("sampleForm").reset();
    $("formError").hidden = true;
    $("formError").textContent = "";
    editingSampleId = sample ? sample.id : null;
    if (PROJECTS.length) $("fProject").value = PROJECTS[0].id;
    $("sampleModalTitle").textContent = sample ? "Edit sample" : "Add sample";
    $("sampleSubmitBtn").textContent = sample ? "Save changes" : "Save sample";

    if (sample) {
      $("fProject").value = sample.projectId || (PROJECTS[0] ? PROJECTS[0].id : "");
      $("fOurId").value = sample.ourId || "";
      $("fPatientId").value = sample.patientId || "";
      $("fFamilyId").value = sample.familyId || "";
      setSelectValue("fSex", sample.sex || "Unknown");
      $("fBirthYear").value = sample.birthYear || "";
      $("fName").value = sample.name || "";
      $("fBgi").value = sample.bgi || "";
      setSelectValue("fMethod", sample.method || "WES");
      setSelectValue("fSpecimen", sample.specimenType || "Unknown");
      $("fYear").value = sample.seqYear || "";
      setSelectValue("fSuccess", sample.success || "Yes");
      $("fPedigree").value = sample.pedigree || "";
      $("fDxRaw").value = sample.diagnosis || "";
      $("fDxGroup").value = sample.dxGroup || "";
      $("fClinician").value = sample.clinician || "";
      $("fAnalysisYear").value = sample.analysisYear || "";
      $("fGene").value = sample.gene || "";
      $("fMutation").value = sample.mutation || "";
      var firstVariant = sample.variants && sample.variants.length ? sample.variants[0] : null;
      $("fHgvsC").value = firstVariant ? (firstVariant.hgvs_c || "") : "";
      $("fHgvsP").value = firstVariant ? (firstVariant.hgvs_p || "") : "";
      $("fTranscript").value = firstVariant ? (firstVariant.transcript || "") : "";
      setSelectValue("fGenomeBuild", firstVariant ? (firstVariant.genome_build || "") : "");
      $("fChrom").value = firstVariant ? (firstVariant.chrom || "") : "";
      $("fPos").value = firstVariant ? (firstVariant.pos || "") : "";
      $("fRef").value = firstVariant ? (firstVariant.ref || "") : "";
      $("fAlt").value = firstVariant ? (firstVariant.alt || "") : "";
      $("fClinvar").value = firstVariant ? (firstVariant.clinvar_id || "") : "";
      $("fRsid").value = firstVariant ? (firstVariant.rsid || "") : "";
      setSelectValue("fZygosity", firstVariant ? (firstVariant.zygosity || "") : "");
      setSelectValue("fVariantClass", firstVariant ? (firstVariant.classification || "") : "");
      $("fHpo").value = (sample.hpo || []).map(function (h) { return h.hpo_id + (h.label ? " " + h.label : ""); }).join(", ");
      setSelectValue("fSanger", sample.sanger || "");
      setSelectValue("fFunctional", sample.functional || "");
      var pubValue = sample.published || "";
      if (/^yes/i.test(pubValue)) pubValue = "Yes";
      else if (/submit|revision/i.test(pubValue)) pubValue = "Submitted";
      else if (/manuscript|prepar/i.test(pubValue)) pubValue = "Manuscript prepared";
      setSelectValue("fPublished", pubValue);
      $("fPubmed").value = (sample.pubmed || []).join(", ");
      $("fOther").value = sample.otherCandidates || "";
      $("fRawPath").value = sample.rawPath || "";
      $("fStorePath").value = sample.storePath || "";
      $("fComments").value = sample.comments || "";
    } else {
      setSelectValue("fMethod", "WES");
      setSelectValue("fSpecimen", "Unknown");
      setSelectValue("fSex", "Unknown");
      setSelectValue("fSuccess", "Yes");
      setSelectValue("fSanger", "");
      setSelectValue("fFunctional", "");
      setSelectValue("fPublished", "");
      setSelectValue("fGenomeBuild", "");
      setSelectValue("fZygosity", "");
      setSelectValue("fVariantClass", "");
    }

    var overlay = $("sampleModalOverlay");
    overlay.hidden = false;
    document.body.style.overflow = "hidden";
    $("fOurId").focus();
  }

  /** Close the sample form and clear its errors. */
  function closeSampleModal() {
    var overlay = $("sampleModalOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.style.overflow = $("drawer").classList.contains("open") ? "hidden" : "";
    editingSampleId = null;
  }

  /** Read a form control value and trim it. */
  function formVal(id) {
    var el = $(id);
    return el ? String(el.value).trim() : "";
  }

  /** Set a select value, adding a custom option when needed. */
  function setSelectValue(id, value) {
    var select = $(id);
    if (!select) return;
    Array.prototype.slice.call(select.querySelectorAll("option[data-custom]")).forEach(function (option) {
      option.remove();
    });
    var found = Array.prototype.some.call(select.options, function (option) {
      return option.value === value;
    });
    if (!found && value) {
      var option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      option.setAttribute("data-custom", "1");
      select.appendChild(option);
    }
    select.value = value || "";
  }

  /** Show a validation error at the top of the form. */
  function showFormError(message) {
    $("formError").textContent = message;
    $("formError").hidden = false;
  }

  /** Read raw rows from the samples table. */
  function rawSampleById(id) {
    var rows = queryAll("SELECT * FROM samples WHERE id = ?", [id]);
    return rows.length ? rows[0] : null;
  }

  /** Derive curation status from publication, Sanger, functional and primary-gene fields. */
  function computeCuration(published, sanger, functional, primary) {
    if (/^yes/i.test(published)) return "published";
    if (/submit|revision/i.test(published)) return "submitted";
    if (sanger === "Yes" || functional === "Yes") return "confirmed";
    if (primary.length) return "candidate";
    return "pending";
  }

  /** Derive gene status only from existing source fields. No new data. */
  function geneStatusOf(sample) {
    if (sample.sanger === "Yes" || sample.functional === "Yes") {
      return { key: "confirmed", label: "Confirmed", evidence: "Sanger/functional positive" };
    }
    var gene = String(sample.gene || "").trim();
    if (gene && gene.toLowerCase() !== "unsolved") {
      return { key: "candidate", label: "Candidate", evidence: "Top candidate gene" };
    }
    if (sample.otherCandidates || sample.mutation) {
      return { key: "uncertain", label: "Uncertain", evidence: "Other candidates / mutation only" };
    }
    return { key: "unsolved", label: "Unsolved", evidence: "No candidate gene" };
  }

  /** Insert or update a patient and family without overwriting existing non-empty fields. */
  function ensurePatient(patientId, familyId, sex, birthYear, now) {
    if (familyId) {
      runSql("INSERT OR IGNORE INTO families (family_id, name, inheritance, notes, created_at, updated_at) VALUES (?,?,?,?,?,?)",
        [familyId, familyId, "", "", now, now]);
    }
    runSql("INSERT OR IGNORE INTO patients (patient_id, family_id, sex, birth_year, ancestry, notes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
      [patientId, familyId || null, sex || "Unknown", birthYear || null, "", "", now, now]);
    runSql("UPDATE patients SET family_id=COALESCE(NULLIF(?, ''), family_id), " +
      "sex=CASE WHEN ? = '' OR ? = 'Unknown' THEN sex ELSE ? END, " +
      "birth_year=COALESCE(?, birth_year), updated_at=? WHERE patient_id=?",
      [familyId || "", sex || "", sex || "", sex || "", birthYear || null, now, patientId]);
  }

  /** Update only the single variant managed by the form; other variants, sample links and evidence are preserved. */
  function replaceVariant(sampleId, variant, now, managedId) {
    // When editing an existing sample, update its actual first variant to avoid creating duplicates.
    var variantId = managedId || ("VR-" + sampleId + "-1");
    var hasData = !!(variant.gene || variant.hgvsC || variant.hgvsP);
    var exists = Number(scalar("SELECT COUNT(*) FROM variants WHERE variant_id = ?", [variantId])) > 0;

    // Detach only the sample-variant links managed by this form; other variant records are untouched.
    runSql("DELETE FROM sample_variants WHERE sample_id = ? AND variant_id = ?", [sampleId, variantId]);

    if (!hasData) {
      // When the form clears variants, remove only unmanaged ones that have no references or evidence, so evidence is never lost.
      var evidenceCount = Number(scalar("SELECT COUNT(*) FROM variant_evidence WHERE variant_id = ?", [variantId])) || 0;
      var linkCount = Number(scalar("SELECT COUNT(*) FROM sample_variants WHERE variant_id = ?", [variantId])) || 0;
      if (exists && !evidenceCount && !linkCount) {
        runSql("DELETE FROM variants WHERE variant_id = ?", [variantId]);
      }
      return;
    }

    var ref = variant.ref || "";
    var alt = variant.alt || "";
    var variantType = (ref.length === 1 && alt.length === 1) ? "SNV" : ((ref && alt) ? "INDEL" : "");
    if (exists) {
      runSql("UPDATE variants SET gene_symbol=?, hgvs_c=?, hgvs_p=?, genome_build=?, chrom=?, pos=?, ref=?, alt=?, " +
        "transcript=?, variant_type=?, clinvar_id=?, rsid=?, updated_at=? WHERE variant_id=?",
        [variant.gene || "", variant.hgvsC || "", variant.hgvsP || "", variant.genomeBuild || "",
         variant.chrom || "", variant.pos || null, ref, alt, variant.transcript || "",
         variantType, variant.clinvar || "", variant.rsid || "", now, variantId]);
    } else {
      runSql("INSERT INTO variants (variant_id, gene_symbol, hgvs_c, hgvs_p, genome_build, chrom, pos, ref, alt, transcript, variant_type, clinvar_id, rsid, created_at, updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [variantId, variant.gene || "", variant.hgvsC || "", variant.hgvsP || "", variant.genomeBuild || "",
         variant.chrom || "", variant.pos || null, ref, alt, variant.transcript || "",
         variantType, variant.clinvar || "", variant.rsid || "", now, now]);
    }
    runSql("INSERT OR REPLACE INTO sample_variants (sample_id, variant_id, zygosity, origin, sanger, functional, classification, reviewed_by, reviewed_at) " +
      "VALUES (?,?,?,?,?,?,?,?,?)",
      [sampleId, variantId, variant.zygosity || "", "", variant.sanger || "", variant.functional || "",
       variant.classification || "", "", ""]);
  }

  /** Delete the old HPO rows and write the new phenotype tags. */
  function replaceHpo(sampleId, text) {
    runSql("DELETE FROM sample_hpo WHERE sample_id = ?", [sampleId]);
    if (!text) return;
    text.split(/[,;\n]+/).forEach(function (part) {
      var token = String(part).trim().replace(/^(?:CUSTOM:\s*)+/i, "");
      if (!token) return;
      var match = token.match(/HP:\d{7}/i);
      var hpoId = match ? match[0].toUpperCase() : "CUSTOM:" + token;
      var label = match ? token.replace(match[0], "").trim() : token;
      runSql("INSERT OR IGNORE INTO sample_hpo (sample_id, hpo_id, label, onset_age, severity, source) VALUES (?,?,?,?,?,?)",
        [sampleId, hpoId, label, "", "", "manual"]);
    });
  }

  /** Add or edit a sample together with its patient, run, variants and HPO in one transaction. */
  async function submitSample(e) {
    if (READ_ONLY_DEMO) { if (e && e.preventDefault) e.preventDefault(); toast("Read-only public demo: editing is disabled"); return; }
    e.preventDefault();
    var editingId = editingSampleId;
    var ourId = formVal("fOurId");
    var projectId = formVal("fProject");
    if (!ourId) { showFormError("Please enter the sample ID (Our ID)."); return; }
    if (!projectId) { showFormError("Please select a project."); return; }
    var year = formVal("fYear");
    if (year && !/^\d{4}$/.test(year)) { showFormError("Sequencing year must be 4 digits."); return; }
    var analysisYear = formVal("fAnalysisYear");
    if (analysisYear && !/^\d{4}$/.test(analysisYear)) { showFormError("Analysis year must be 4 digits."); return; }

    var method = formVal("fMethod") || "WES";
    var specimen = formVal("fSpecimen") || "Unknown";
    var sex = formVal("fSex") || "Unknown";
    var birthYear = formVal("fBirthYear");
    if (birthYear && !/^\d{4}$/.test(birthYear)) { showFormError("Birth year must be 4 digits."); return; }
    var patientInput = formVal("fPatientId");
    var familyId = formVal("fFamilyId");
    var success = formVal("fSuccess") || "Yes";
    var name = formVal("fName");
    var bgi = formVal("fBgi");
    var pedigree = formVal("fPedigree");
    var dxRaw = formVal("fDxRaw");
    var dxGroup = formVal("fDxGroup") || dxRaw;
    var clinician = formVal("fClinician");
    var primary = geneTokens(formVal("fGene"));
    var others = geneTokens(formVal("fOther")).filter(function (g) { return primary.indexOf(g) === -1; });
    var mutation = formVal("fMutation");
    var sanger = formVal("fSanger");
    var functional = formVal("fFunctional");
    var published = formVal("fPublished");
    var pubStatus = /^yes/i.test(published) ? "Published"
      : (/submit|revision/i.test(published) ? "Submitted"
        : (/manuscript|prepar/i.test(published) ? "In preparation" : ""));
    var pubmed = (formVal("fPubmed").match(/\d{5,9}/g) || []).join(",");
    var rawPath = formVal("fRawPath");
    var storePath = formVal("fStorePath");
    var comments = formVal("fComments");
    var curation = computeCuration(published, sanger, functional, primary);
    var now = new Date().toISOString();
    var sampleId = editingId || ("NEW-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase());
    var patientId = patientInput || (editingId && SAMPLE_BY_ID[editingId] ? SAMPLE_BY_ID[editingId].patientId : "") || ("PT-" + sampleId);
    var variantData = {
      gene: primary.length ? primary[0] : "",
      hgvsC: formVal("fHgvsC"),
      hgvsP: formVal("fHgvsP"),
      transcript: formVal("fTranscript"),
      genomeBuild: formVal("fGenomeBuild"),
      chrom: formVal("fChrom"),
      pos: formVal("fPos"),
      ref: formVal("fRef"),
      alt: formVal("fAlt"),
      clinvar: formVal("fClinvar"),
      rsid: formVal("fRsid"),
      zygosity: formVal("fZygosity"),
      classification: formVal("fVariantClass"),
      sanger: sanger,
      functional: functional
    };
    var hpoText = formVal("fHpo");

    // Duplicate Our IDs are flagged, never blocked: the same ID may come from different batches or years.
    var duplicates = queryAll(
      "SELECT id, our_id, project_id, seq_year, name FROM samples WHERE our_id = ? AND is_deleted = 0 AND id <> ?",
      [ourId, editingId || ""]
    );
    if (duplicates.length) {
      var detail = duplicates.slice(0, 5).map(function (row) {
        return "· " + row.project_id + " / " + (row.seq_year || "Year unknown") + " / " +
          (masked ? "Masked" : (row.name || "No name"));
      }).join("\n");
      if (!confirm("Our ID「" + ourId + "\" already exists " + duplicates.length + " records:\\n" + detail + "\\n\\nSave anyway?")) {
        return;
      }
    }

    // The whole save runs in one transaction: sample, patient, run, variant, HPO and audit succeed or fail together.
    try {
      runSql("BEGIN");
      // Upsert the clinician and diagnosis dictionaries first so foreign keys exist.
      var clinicianId = null;
      if (clinician) {
        runSql("INSERT OR IGNORE INTO clinicians (name) VALUES (?)", [clinician]);
        clinicianId = scalar("SELECT id FROM clinicians WHERE name = ?", [clinician]);
      }
      var dxId = null;
      if (dxGroup) {
        runSql("INSERT OR IGNORE INTO diagnoses (group_name) VALUES (?)", [dxGroup]);
        dxId = scalar("SELECT id FROM diagnoses WHERE group_name = ?", [dxGroup]);
        if (dxRaw && dxId) {
          runSql("INSERT OR REPLACE INTO diagnosis_aliases (raw_text, diagnosis_id) VALUES (?,?)", [dxRaw, dxId]);
        }
      }

      // Patient/family: if present, update only non-empty fields so existing data is not overwritten.
      ensurePatient(patientId, familyId, sex, birthYear, now);
      var auditBefore = editingId ? rawSampleById(editingId) : null;

      // Edits use UPDATE and new records use INSERT; both rebuild the gene links.
      if (editingId) {
        runSql(
          "UPDATE samples SET our_id=?, name=?, project_id=?, bgi_id=?, sample_type=?, specimen_type=?, method=?, " +
          "seq_year=?, success=?, diagnosis_raw=?, diagnosis_id=?, pedigree=?, analysis_year=?, " +
          "top_gene=?, mutation=?, sanger=?, functional=?, other_candidates=?, clinician_id=?, " +
          "published=?, pub_status=?, pubmed=?, raw_path=?, store_path=?, comments=?, curation_status=?, " +
          "patient_id=?, updated_at=?, updated_by=? WHERE id=?",
          [
            ourId, name, projectId, bgi, method, specimen, method,
            year, success, dxRaw, dxId, pedigree, analysisYear,
            formVal("fGene"), mutation, sanger, functional, formVal("fOther"), clinicianId,
            published, pubStatus, pubmed, rawPath, storePath, comments, curation,
            patientId, now, "local", editingId
          ]
        );
        runSql("DELETE FROM sample_genes WHERE sample_id = ?", [editingId]);
        primary.forEach(function (gene) {
          runSql("INSERT OR IGNORE INTO sample_genes (sample_id, gene, role) VALUES (?,?, 'primary')", [editingId, gene]);
        });
        others.forEach(function (gene) {
          runSql("INSERT OR IGNORE INTO sample_genes (sample_id, gene, role) VALUES (?,?, 'other')", [editingId, gene]);
        });
      } else {
        var columns = [
          "id", "our_id", "name", "project_id", "batch", "bgi_id", "sample_type", "specimen_type", "method",
          "seq_year", "success", "diagnosis_raw", "diagnosis_id", "pedigree", "analysis_year",
          "top_gene", "mutation", "sanger", "functional", "other_candidates", "clinician_id",
          "published", "pub_status", "pubmed", "raw_path", "store_path", "comments",
          "curation_status", "is_new", "is_deleted", "created_at", "updated_at", "updated_by", "patient_id"
        ];
        var values = [
          sampleId, ourId, name, projectId, "", bgi, method, specimen, method,
          year, success, dxRaw, dxId, pedigree, analysisYear,
          formVal("fGene"), mutation, sanger, functional, formVal("fOther"), clinicianId,
          published, pubStatus, pubmed, rawPath, storePath, comments,
          curation, 1, 0, now, now, "local", patientId
        ];
        runSql(
          "INSERT INTO samples (" + columns.join(",") + ") VALUES (" +
          columns.map(function () { return "?"; }).join(",") + ")",
          values
        );
        primary.forEach(function (gene) {
          runSql("INSERT OR IGNORE INTO sample_genes (sample_id, gene, role) VALUES (?,?, 'primary')", [sampleId, gene]);
        });
        others.forEach(function (gene) {
          runSql("INSERT OR IGNORE INTO sample_genes (sample_id, gene, role) VALUES (?,?, 'other')", [sampleId, gene]);
        });
      }
      // Variants: update only the first record managed by the form; other records and evidence are kept.
      var managedVariantId = null;
      if (editingId) {
        managedVariantId = scalar(
          "SELECT variant_id FROM sample_variants WHERE sample_id = ? ORDER BY variant_id LIMIT 1",
          [sampleId]
        );
      }
      replaceVariant(sampleId, variantData, now, managedVariantId);
      replaceHpo(sampleId, hpoText);
      // Sequencing run and audit are written after the sample succeeds, to avoid foreign-key ordering problems.
      runSql("INSERT OR IGNORE INTO sequencing_runs (run_id, sample_id, platform, library, read_length, run_date, status, external_accession, notes) VALUES (?,?,?,?,?,?,?,?,?)",
        ["RUN-" + sampleId, sampleId, "", "", null, year, success, bgi, method]);
      runSql("UPDATE sequencing_runs SET run_date=?, status=?, external_accession=?, notes=? WHERE run_id=?",
        [year, success, bgi, method, "RUN-" + sampleId]);
      logAudit(editingId ? "update" : "create", "sample", sampleId, auditBefore, {
        sample: rawSampleById(sampleId),
        variants: queryAll("SELECT * FROM sample_variants WHERE sample_id = ?", [sampleId]),
        hpo: queryAll("SELECT * FROM sample_hpo WHERE sample_id = ?", [sampleId])
      });
      runSql("COMMIT");
    } catch (err) {
      try { runSql("ROLLBACK"); } catch (e2) {}
      console.error(err);
      showFormError("Save failed: " + (err && err.message ? err.message : "Unknown error"));
      return;
    }

    var persisted = await persistDb();
    if (!persisted) {
      // Keep the form open with its values, so the user does not think it was saved.
      showFormError("The sample was added in memory but could not be saved to browser storage. Do not refresh; download the .sqlite backup now and retry.");
      return;
    }
    await hydrate();
    refreshOptions();
    renderAll();
    updateStats();
    closeSampleModal();
    var saved = SAMPLE_BY_ID[sampleId];
    if (saved) openSample(saved, null);
    toast(editingId ? "Sample changes saved and written to the audit log" : "Sample added and saved to local SQLite");
  }

  /* ---------------- Export / delete / recycle bin ---------------- */

  /** Escape a CSV cell and block Excel formula injection. */
  function csvCell(value) {
    var text = value == null ? "" : String(value);
    // Prefix only text cells; numeric negative values stay untouched.
    if (typeof value === "string" && /^[\s]*[=+\-@\t\r]/.test(text)) {
      text = "'" + text;
    }
    if (/[",\r\n]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  /** Export the 21 source-table columns for the current filter. */
  async function exportCsv() {
    var rows = getFilteredSamples();
    if (!rows.length) {
      toast("No samples to export under current filters");
      return;
    }
    var headers = [
      "Exome runs / Genome runs", "Our ID", "Sample ID/Name", "BGI ID", "WES or WGS",
      "Sequening time (year)", "Successful sequecning", "IEI diagnosis / diagnosis", "Pedigree",
      "Raw Files and original analysis location", "Last analysis year / Analysis time (year)",
      "Stored Files location / Analysis file name and location", "Top candidate gene",
      "Top candidate mutation (hom, het or hemi)", "If confirmed by sanger",
      "If confirmed by functional study", "Other candidates",
      "Clinician in charge / Researcher in charge", "If published", "Pubmed ID", "Other comments"
    ];
    var lines = [headers.map(csvCell).join(",")];
    rows.forEach(function (s) {
      lines.push(sourceValues(s).map(function (v) { return csvCell(v == null ? "" : v); }).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    link.href = url;
    link.download = "iei-samples-" + stamp + (masked ? "-masked" : "") + ".csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);

    logAudit("export", "database", null, null, { format: "csv", count: rows.length, masked: masked });
    var auditSaved = await persistDb();
    AUDIT_RECENT = queryAll("SELECT * FROM audit_log ORDER BY id DESC LIMIT 6");
    renderAuditRecent();
    toast("Exported " + formatInt(rows.length) + " samples" + (masked ? "(masked)" : "") +
      (auditSaved ? "" : "; audit records could not be persisted"));
  }

  /** Soft-delete a sample and write an audit entry. */
  async function deleteSample(id) {
    if (READ_ONLY_DEMO) return;
    var sample = SAMPLE_BY_ID[id];
    if (!sample) return;
    if (!confirm("Move sample \"" + sample.ourId + "\" to the recycle bin?\\nA soft-deleted sample drops out of statistics and search and can be restored anytime.")) return;
    var snapshotOk = await saveSnapshot("Delete sample");
    if (!snapshotOk) {
      toast("Could not create a restore point, so the delete was aborted. Download the .sqlite backup first, or check browser storage.");
      return;
    }
    var now = new Date().toISOString();
    var before = rawSampleById(id);
    try {
      runSql("BEGIN");
      runSql("UPDATE samples SET is_deleted = 1, deleted_at = ?, deleted_by = 'local', updated_at = ?, updated_by = 'local' WHERE id = ?",
        [now, now, id]);
      logAudit("delete", "sample", id, before, rawSampleById(id));
      runSql("COMMIT");
    } catch (err) {
      try { runSql("ROLLBACK"); } catch (e) {}
      console.error(err);
      toast("Delete failed; try again");
      return;
    }
    var persisted = await persistDb();
    await hydrate();
    renderAll();
    updateStats();
    closeDrawer();
    toast(persisted ? "Sample moved to recycle bin" : "Sample moved to the in-memory recycle bin but not persisted; download the .sqlite backup now");
  }

  /** Restore a sample from the recycle bin and write an audit entry. */
  async function restoreSample(id) {
    if (READ_ONLY_DEMO) return;
    var before = rawSampleById(id);
    if (!before) return;
    var snapshotOk = await saveSnapshot("Restore sample");
    if (!snapshotOk) {
      toast("Could not create a restore point, so the restore was aborted. Download the .sqlite backup first.");
      return;
    }
    var now = new Date().toISOString();
    try {
      runSql("BEGIN");
      runSql("UPDATE samples SET is_deleted = 0, deleted_at = NULL, deleted_by = NULL, updated_at = ?, updated_by = 'local' WHERE id = ?",
        [now, id]);
      logAudit("restore", "sample", id, before, rawSampleById(id));
      runSql("COMMIT");
    } catch (err) {
      try { runSql("ROLLBACK"); } catch (e) {}
      console.error(err);
      toast("Restore failed; try again");
      return;
    }
    var persisted = await persistDb();
    await hydrate();
    renderAll();
    updateStats();
    renderRecycleList();
    toast(persisted ? "Sample restored" : "Sample restored in memory but not persisted; download the .sqlite backup now");
  }

  /** Open the recycle bin modal. */
  function openRecycle() {
    renderRecycleList();
    var overlay = $("recycleModalOverlay");
    overlay.hidden = false;
    document.body.style.overflow = "hidden";
  }

  /** Close the recycle bin modal. */
  function closeRecycle() {
    var overlay = $("recycleModalOverlay");
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    document.body.style.overflow = $("drawer").classList.contains("open") ? "hidden" : "";
  }

  /** Render the recycle bin list. */
  function renderRecycleList() {
    var box = $("recycleList");
    if (!box) return;
    if (!DELETED.length) {
      box.innerHTML = '<p class="empty-note" style="padding:26px 0">Recycle bin is empty</p>';
      return;
    }
    box.innerHTML = DELETED.map(function (s) {
      return '<div class="recycle-item">' +
        '<div class="recycle-main"><span class="sym">' + esc(s.ourId) + "</span>" +
        '<span class="recycle-meta">' + esc(s.project) + " · " + esc(dash(s.seqYear)) + " · " +
        (masked ? "Masked" : esc(dash(s.name))) + "</span></div>" +
        '<div class="recycle-side"><time>' + esc(formatDateTime(s.deletedAt)) + "</time>" +
        '<button class="btn" type="button" data-restore="' + esc(s.id) + '">Restore</button></div>' +
        "</div>";
    }).join("");
  }

  /** Render the change history of a sample. */
  function auditHistoryHtml(id) {
    var rows = queryAll(
      "SELECT action, actor, created_at FROM audit_log WHERE entity = 'sample' AND entity_id = ? ORDER BY id DESC LIMIT 8",
      [id]
    );
    if (!rows.length) return '<p class="empty-note">No change history</p>';
    return '<div class="audit-list">' + rows.map(function (row) {
      return '<div class="audit-item"><span class="audit-action ' + esc(row.action) + '">' +
        esc(auditLabel(row.action)) + "</span><span class=\"audit-target\">" +
        esc(row.actor || "local") + "</span><time>" + esc(formatDateTime(row.created_at)) + "</time></div>";
    }).join("") + "</div>";
  }

  /* ---------------- Import / download / restore ---------------- */

  /** Export the current SQLite file (contains the raw sensitive data, so explicit confirmation is required). */
  function downloadDb() {
    if (!confirm("The full database contains names, BGI IDs, diagnoses, variants and raw paths, and Masking does not apply to a downloaded file.\\nSave it only to a controlled location. Continue?")) return;
    try {
      var bytes = db.export();
      var blob = new Blob([bytes], { type: "application/vnd.sqlite3" });
      var url = URL.createObjectURL(blob);
      var link = document.createElement("a");
      var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      link.href = url;
      link.download = "iei-database-" + stamp + ".sqlite";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      toast("Current SQLite database downloaded");
    } catch (err) {
      console.error(err);
      toast("Export failed; try again");
    }
  }

  /** Validate and import a v4 SQLite database. */
  function importDb(e) {
    if (READ_ONLY_DEMO) return;
    var input = e.target;
    var file = input.files && input.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = async function () {
      var bytes = new Uint8Array(reader.result);
      var candidate = null;
      try {
        candidate = new SQL.Database(bytes);
        // Pre-import checks: v4 structure + required tables/views + schema must be exactly 4.
        if (!dbIsUsable(candidate) || !dbHasV4Structures(candidate)) throw new Error("Schema mismatch");
        var candidateSchema = "2";
        try {
          var schemaRow = candidate.exec("SELECT value FROM meta WHERE key = 'schema_version'");
          candidateSchema = schemaRow.length ? String(schemaRow[0].values[0][0]) : "2";
        } catch (schemaError) {
          candidateSchema = "2";
        }
        if (Number(candidateSchema) < 4) {
          candidate.close();
          candidate = null;
          alert("This database uses the older schema v" + candidateSchema + ", export it from the older page first, or use the v4 database downloaded from this page.");
          input.value = "";
          return;
        }
        if (Number(candidateSchema) > 4) {
          candidate.close();
          candidate = null;
          alert("This database uses schema v" + candidateSchema + " is newer than this app supports (v4); import cancelled. Open it with the matching version.");
          input.value = "";
          return;
        }
        var count = candidate.exec("SELECT COUNT(*) FROM samples")[0].values[0][0];
        candidate.close();
        candidate = null;
        var snapshotOk = await saveSnapshot("Import database");
        if (!snapshotOk) {
          alert("Could not create a restore point, so the import was aborted. Download a backup of the current database first, or check browser storage.");
          input.value = "";
          return;
        }
        if (db) db.close();
        db = new SQL.Database(bytes);
        SCHEMA_VERSION = getSchemaVersion();
        DATASET_VERSION = scalar("SELECT value FROM meta WHERE key = 'dataset_version'") || "Imported DB";
        batchSelected.clear();
        batchMode = false;
        logAudit("import", "database", null, null, { samples: count, schema: SCHEMA_VERSION });
        var persisted = await persistDb();
        await hydrate();
        refreshOptions();
        resetFileView();
        resetFilters();
        renderAll();
        updateStats();
        toast(persisted
          ? "Database imported: " + formatInt(count) + " samples"
          : "Imported into memory but not persisted; do not refresh, download the .sqlite backup now");
      } catch (err) {
        if (candidate) { try { candidate.close(); } catch (e2) {} }
        console.warn(err);
        alert("Import failed: this file is not a compatible IEI database (.sqlite).");
      } finally {
        input.value = "";
      }
    };
    reader.readAsArrayBuffer(file);
  }

  /** Restore the bundled initial database. */
  async function resetDb() {
    if (READ_ONLY_DEMO) return;
    if (!confirm("This clears all additions, edits and deletions in this browser and restores the initial database. Continue?")) return;
    var snapshotOk = await saveSnapshot("Reset database");
    if (!snapshotOk) {
      toast("Could not create a restore point, so the reset was aborted. Download the .sqlite backup first.");
      return;
    }
    if (db) db.close();
    db = new SQL.Database(new Uint8Array(BUNDLED_BYTES));
    persistence.source = "bundled";
    persistence.savedAt = null;
    SCHEMA_VERSION = getSchemaVersion();
    DATASET_VERSION = scalar("SELECT value FROM meta WHERE key = 'dataset_version'") || "—";
    batchSelected.clear();
    batchMode = false;
    logAudit("reset", "database", null, null, { restored: true });
    await hydrate();
    refreshOptions();
    resetFileView();
    resetFilters();
    renderAll();
    updateStats();
    updateDbStatus();
    var persisted = await persistDb();
    toast(persisted ? "Initial database restored" : "Initial database restored in memory but not persisted; download the .sqlite backup now");
  }

  /* ---------------- Drawer ---------------- */

  /** Render the sample detail drawer. */
  function openSample(sample, trigger) {
    if (!sample) return;
    lastTrigger = trigger || null;

    var pubBadge = sample.pubStatus === "Published"
      ? '<span class="tag agal">Published</span>'
      : (sample.pubStatus === "Submitted" ? '<span class="tag wgs">Submitted</span>' : "");
    var failBadge = sample.success === "No" ? '<span class="tag fail">Sequencing failed</span>' : "";
    var newBadge = sample.isNew ? '<span class="tag new">New</span>' : "";
    var dupBadge = DUPLICATE_IDS.has(sample.ourId) ? '<span class="tag fail">Duplicate Our ID</span>' : "";

    var primaryTags = sample.gene
      ? '<span class="gene-tag primary">' + esc(sample.gene) + "</span>"
      : '<span class="empty-note">—</span>';
    var otherTags = String(sample.otherCandidates || "").split(/[,;]+/).map(function (g) { return g.trim(); }).filter(Boolean);
    var otherHtml = otherTags.length
      ? otherTags.map(function (g) { return '<span class="gene-tag other">' + esc(g) + "</span>"; }).join("")
      : '<span class="empty-note">—</span>';

    var metaRows = [
      ["Patient ID", sample.patientId],
      ["Family ID", sample.familyId],
      ["Project", sample.project],
      ["Batch", sample.batch],
      ["BGI ID", masked ? maskedBgi(sample.bgi) : sample.bgi],
      ["Method", sample.method],
      ["Year", sample.seqYear],
      ["Successful sequecning", sample.success],
      ["Diagnosis (raw)", sample.diagnosis],
      ["Role", sample.pedigree],
      ["Analysis year", sample.analysisYear],
      ["Sanger validation", sample.sanger],
      ["Functional", sample.functional],
      ["Clinician", sample.clinician],
      ["Publication", sample.published]
    ].map(function (pair) {
      return "<div><dt>" + esc(pair[0]) + "</dt><dd>" + esc(dash(pair[1])) + "</dd></div>";
    }).join("");

    var patientHtml = '<div class="detail-facts">' +
      '<span>Patient <b>' + esc(dash(sample.patientId)) + "</b></span>" +
      '<span>Family <b>' + esc(dash(sample.familyId)) + "</b></span>" +
      '<span>Sex <b>' + esc(dash(sample.sex)) + "</b></span>" +
      '<span>Birth year <b>' + esc(dash(sample.birthYear)) + "</b></span>" +
      '<span>Ancestry <b>' + esc(dash(sample.ancestry)) + "</b></span></div>";

    var variantHtml = sample.variants && sample.variants.length
      ? sample.variants.map(function (v) {
        var hgvs = [v.hgvs_c, v.hgvs_p].filter(Boolean).join(" · ") || "No HGVS";
        var extras = [];
        if (v.zygosity) extras.push(v.zygosity);
        if (v.classification) extras.push(v.classification);
        if (v.sv_sanger === "Yes" || v.sv_functional === "Yes") extras.push("Validated");
        var clinvar = v.clinvar_id
          ? ' <a class="pubmed-link" href="https://www.ncbi.nlm.nih.gov/clinvar/variation/' + encodeURIComponent(v.clinvar_id) + '/" target="_blank" rel="noopener noreferrer">ClinVar ' + esc(v.clinvar_id) + "</a>"
          : "";
        return '<div class="variant-card"><div class="variant-head"><span class="gene-pill">' + esc(v.gene_symbol || "—") +
          "</span><span class=\"variant-hgvs\">" + esc(hgvs) + "</span></div>" +
          '<div class="variant-meta">' + esc(extras.join(" · ") || "—") + clinvar + "</div></div>";
      }).join("")
      : '<p class="empty-note">No structured variants recorded</p>';

    var hpoHtml = sample.hpo && sample.hpo.length
      ? '<div class="tag-list">' + sample.hpo.map(function (h) {
        return '<span class="member-tag">' + esc(h.hpo_id) + (h.label ? " · " + esc(h.label) : "") + "</span>";
      }).join("") + "</div>"
      : '<p class="empty-note">No HPO phenotypes recorded</p>';

    var pathHtml = "";
    if (masked) {
      if (sample.rawPath || sample.storePath) {
        pathHtml = '<p class="empty-note">Path hidden (masking on)</p>';
      }
    } else {
      if (sample.rawPath) {
        pathHtml += '<div class="path-box">' + esc(sample.rawPath) +
          '<button class="copy-btn" type="button" data-copy="' + esc(sample.rawPath) + '">Copy</button></div>';
      }
      if (sample.storePath) {
        pathHtml += '<div class="path-box">' + esc(sample.storePath) +
          '<button class="copy-btn" type="button" data-copy="' + esc(sample.storePath) + '">Copy</button></div>';
      }
    }
    if (!pathHtml) pathHtml = '<p class="empty-note">No store path recorded</p>';

    // Linked files: queried through sample_files, at most 60 shown, the rest reported as a total.
    var sampleFiles = [];
    var sampleFileTotal = 0;
    try {
      sampleFileTotal = Number(scalar("SELECT COUNT(*) FROM sample_files WHERE sample_id = ?", [sample.id])) || 0;
      if (sampleFileTotal) {
        sampleFiles = queryAll(
          "SELECT f.name, f.file_type, f.size_bytes, f.path FROM sample_files sf " +
          "JOIN files f ON f.id = sf.file_id WHERE sf.sample_id = ? " +
          "ORDER BY CASE f.file_type WHEN 'FASTQ' THEN 0 WHEN 'BAM' THEN 1 WHEN 'BAI' THEN 2 WHEN 'VCF' THEN 3 ELSE 4 END, f.name LIMIT 60",
          [sample.id]
        );
      }
    } catch (err) {
      sampleFiles = [];
    }
    var sampleFilesHtml;
    if (!sampleFiles.length) {
      sampleFilesHtml = '<p class="empty-note">Not linked to any sequencing file</p>';
    } else {
      sampleFilesHtml = '<div class="file-list">' + sampleFiles.map(function (file) {
        var shownName = maskedFileName(file.name);
        return '<div class="file-row"><span class="file-type">' + esc(file.file_type) + "</span>" +
          '<span class="file-name" title="' + (masked ? "" : esc(file.path)) + '">' + esc(shownName) + "</span>" +
          '<span class="file-size">' + formatBytes(file.size_bytes) + "</span>" +
          (masked ? '<span class="empty-note">—</span>'
            : '<button class="copy-btn" type="button" data-copy="' + esc(file.path) + '">Path</button>') + "</div>";
      }).join("") + "</div>";
      if (sampleFileTotal > sampleFiles.length) {
        sampleFilesHtml += '<p class="empty-note">Total ' + formatInt(sampleFileTotal) + " files, showing first " + sampleFiles.length + " files</p>";
      }
    }

    var pubmed = (sample.pubmed || []).map(function (id) {
      return '<a class="pubmed-link" href="https://pubmed.ncbi.nlm.nih.gov/' + encodeURIComponent(id) + '/" target="_blank" rel="noopener noreferrer">PMID ' + esc(id) +
        ' ↗</a>';
    }).join("");

    var relatedGenes = [];
    sample.primaryGenes.slice(0, 1).forEach(function (gene) {
      var entry = GENE_BY_NAME.get(gene);
      if (!entry) return;
      relatedGenes = entry.samples.filter(function (s) { return s.id !== sample.id; }).slice(0, 8);
    });
    var relatedGeneHtml = relatedGenes.length
      ? relatedGenes.map(function (s) {
        return '<button class="related-chip" type="button" data-sample="' + esc(s.id) + '"><i class="' + (PROJECT_CLS[s.projectId] || "iei") + '"></i>' + esc(s.ourId) + " · " + esc(dash(s.seqYear)) + "</button>";
      }).join("")
      : '<span class="empty-note">None</span>';

    var sameDx = sample.dxGroup
      ? SAMPLES.filter(function (s) { return s.id !== sample.id && s.dxGroup === sample.dxGroup; }).slice(0, 8)
      : [];
    var sameDxHtml = sameDx.length
      ? sameDx.map(function (s) {
        return '<button class="related-chip" type="button" data-sample="' + esc(s.id) + '"><i class="' + (PROJECT_CLS[s.projectId] || "iei") + '"></i>' + esc(s.ourId) + " · " + esc(dash(s.seqYear)) + "</button>";
      }).join("")
      : '<span class="empty-note">None</span>';

    var html =
      '<div class="drawer-head">' +
        '<div class="badge-row">' + projectTag(sample.projectId) +
          '<span class="method-tag">' + esc(dash(sample.method)) + "</span>" + pubBadge + failBadge + newBadge + dupBadge +
        "</div>" +
        '<button class="icon-btn" id="drawerClose" type="button" aria-label="Close details">' +
          '×' +
        "</button>" +
        "<h2>" + esc(sample.ourId) + "</h2>" +
        '<p class="drawer-name">' + esc(masked ? maskedName(sample) : dash(sample.name)) + "</p>" +
      "</div>" +
      (DUPLICATE_IDS.has(sample.ourId)
        ? '<p class="dup-note">This Our ID appears more than once (different batches or years); distinguish records by project and batch.</p>' : "") +
      '<div class="drawer-actions">' +
        '<button class="btn" type="button" data-edit="' + esc(sample.id) + '">Edit sample</button>' +
        '<button class="btn danger" type="button" data-delete="' + esc(sample.id) + '">Move to recycle bin</button>' +
      "</div>" +
      '<section class="drawer-section"><h3>Patient and family</h3>' + patientHtml + "</section>" +
      '<dl class="meta-grid">' + metaRows + "</dl>" +
      '<section class="drawer-section"><h3>Structured variants</h3>' + variantHtml + "</section>" +
      '<section class="drawer-section"><h3>HPO phenotypes</h3>' + hpoHtml + "</section>" +
      '<section class="drawer-section"><h3>Primary candidate genes</h3><div class="tag-list">' + primaryTags + "</div>" +
        (sample.mutation ? '<div class="mutation-box">' + esc(sample.mutation) + "</div>" : "") +
      "</section>" +
      '<section class="drawer-section"><h3>Other candidate genes</h3><div class="tag-list">' + otherHtml + "</div></section>" +
      (sample.pubmed && sample.pubmed.length
        ? '<section class="drawer-section"><h3>Publication</h3>' + pubmed + "</section>" : "") +
      '<section class="drawer-section"><h3>Data and storage</h3>' + pathHtml + "</section>" +
      '<section class="drawer-section"><h3>Linked files (' + formatInt(sampleFileTotal) + ")</h3>" + sampleFilesHtml + "</section>" +
      (sample.comments
        ? '<section class="drawer-section"><h3>Notes</h3><p>' + esc(masked ? "Masked (masking on)" : sample.comments) + "</p></section>" : "") +
      '<section class="drawer-section"><h3>Change history</h3>' + auditHistoryHtml(sample.id) + "</section>" +
      '<section class="drawer-section"><h3>Other samples with this gene</h3><div class="related-list">' + relatedGeneHtml + "</div></section>" +
      '<section class="drawer-section"><h3>Samples with the same diagnosis</h3><div class="related-list">' + sameDxHtml + "</div></section>";

    showDrawer(html, "Sample details");
  }

  /** Render gene drawer: sample count + sample list only. */
  function openGene(entry, trigger) {
    if (!entry) return;
    lastTrigger = trigger || null;

    var list = entry.samples.slice().sort(function (a, b) {
      return (Number(b.seqYear) || 0) - (Number(a.seqYear) || 0);
    });
    var heads = [
      "Exome runs / Genome runs", "Our ID", "Sample ID/Name", "BGI ID", "WES or WGS",
      "Sequening time (year)", "Successful sequecning", "IEI diagnosis / diagnosis", "Pedigree",
      "Raw Files and original analysis location", "Last analysis year / Analysis time (year)",
      "Stored Files location / Analysis file name and location", "Top candidate gene",
      "Top candidate mutation (hom, het or hemi)", "If confirmed by sanger",
      "If confirmed by functional study", "Other candidates",
      "Clinician in charge / Researcher in charge", "If published", "Pubmed ID", "Other comments"
    ];
    var rows = list.map(function (sample) {
      return '<tr data-sample="' + esc(sample.id) + '" tabindex="0">' +
        sourceValues(sample).map(function (v) { return "<td>" + esc(v == null ? "" : v) + "</td>"; }).join("") +
        "</tr>";
    }).join("");

    var html =
      '<div class="drawer-head">' +
        '<button class="icon-btn" id="drawerClose" type="button" aria-label="Close details">×</button>' +
        "<h2>" + esc(entry.gene) + "</h2>" +
        '<p class="drawer-name">' + list.length + " samples</p>" +
      "</div>" +
      '<section class="drawer-section"><h3>Samples (' + list.length + ")</h3>" +
        '<div class="mini-table-wrap"><table class="mini-table" style="min-width:2600px"><thead><tr>' +
          heads.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") +
        "</tr></thead><tbody>" + rows + "</tbody></table></div>" +
      "</section>";

    showDrawer(html, "Gene details");
    bindMiniRows();
  }

  /** Render the clinician group drawer. */
  function openClinician(name, trigger) {
    var list = SAMPLES.filter(function (s) { return s.clinician === name; });
    if (!list.length) return;
    var dxSet = new Set();
    var projectSet = new Set();
    var published = 0;
    list.forEach(function (s) {
      if (s.dxGroup) dxSet.add(s.dxGroup);
      projectSet.add(s.projectId);
      if (s.pubStatus === "Published") published += 1;
    });
    openGroupDrawer("Clinician", name, list, [
      ["Sample", list.length],
      ["Diagnosis", dxSet.size],
      ["Project", projectSet.size],
      ["Published", published]
    ], trigger);
  }

  /** Render the patient group drawer. */
  function openPatient(patientId, trigger) {
    var list = SAMPLES.filter(function (s) { return s.patientId === patientId; });
    if (!list.length) return;
    var p = PATIENTS.find(function (row) { return row.patient_id === patientId; }) || {};
    var dxSet = new Set();
    var projectSet = new Set();
    var published = 0;
    list.forEach(function (s) {
      if (s.dxGroup) dxSet.add(s.dxGroup);
      projectSet.add(s.projectId);
      if (s.pubStatus === "Published") published += 1;
    });
    var facts = '<section class="drawer-section"><h3>Patient</h3><div class="detail-facts">' +
      '<span>Family <b>' + esc(dash(p.family_id)) + "</b></span>" +
      '<span>Sex <b>' + esc(dash(p.sex)) + "</b></span>" +
      '<span>Birth year <b>' + esc(dash(p.birth_year)) + "</b></span></div></section>";
    openGroupDrawer("Patient", patientId, list, [
      ["Sample", list.length],
      ["Diagnosis", dxSet.size],
      ["Project", projectSet.size],
      ["Published", published]
    ], trigger, facts);
  }

  /** Render the family group drawer. */
  function openFamily(key, trigger) {
    var group = getFamilyGroups().find(function (item) { return item.key === key; });
    if (!group || !group.samples.length) return;
    var published = group.samples.filter(function (s) { return s.pubStatus === "Published"; }).length;
    var patientTags = Array.from(group.patients).slice(0, 40).map(function (pid) {
      return '<span class="member-tag">' + esc(pid) + "</span>";
    }).join("");
    var facts = '<section class="drawer-section"><h3>Family</h3><div class="detail-facts">' +
      '<span>Family ID <b>' + esc(group.familyId || "Not set") + "</b></span>" +
      '<span>Patient <b>' + formatInt(group.patients.size) + "</b></span>" +
      '<span>Sample <b>' + formatInt(group.samples.length) + "</b></span></div>" +
      (patientTags ? '<div class="member-tags" style="margin-top:8px">' + patientTags + "</div>" : "") +
      "</section>";
    openGroupDrawer("Family", group.familyId || "No family set", group.samples, [
      ["Sample", group.samples.length],
      ["Diagnosis", group.dx.size],
      ["Project", group.projects.size],
      ["Published", published]
    ], trigger, facts);
  }

  /** Render the variant group drawer. */
  function openVariant(variantId, trigger) {
    var variant = VARIANTS.find(function (item) { return item.variant_id === variantId; });
    if (!variant || !variant.samples.length) return;
    var hgvs = [variant.hgvs_c, variant.hgvs_p].filter(Boolean).join(" · ") || "No HGVS";
    var dxSet = new Set();
    var projectSet = new Set();
    var published = 0;
    variant.samples.forEach(function (s) {
      if (s.dxGroup) dxSet.add(s.dxGroup);
      projectSet.add(s.projectId);
      if (s.pubStatus === "Published") published += 1;
    });
    var clinvarUrl = "https://www.ncbi.nlm.nih.gov/clinvar/?term=" +
      encodeURIComponent(variant.gene_symbol + (hgvs === "No HGVS" ? "" : " " + hgvs));
    var gnomadUrl = "https://gnomad.broadinstitute.org/gene/" + encodeURIComponent(variant.gene_symbol);
    var facts = '<section class="drawer-section"><h3>Variant</h3><div class="detail-facts">' +
      '<span>Gene <b>' + esc(variant.gene_symbol) + "</b></span>" +
      '<span>HGVS <b>' + esc(hgvs) + "</b></span>" +
      '<span>Category <b>' + esc(variant.classifications || "Not recorded") + "</b></span></div>" +
      '<p style="margin-top:8px"><a class="pubmed-link" href="' + clinvarUrl + '" target="_blank" rel="noopener noreferrer">ClinVar ↗</a>' +
      '<a class="pubmed-link" href="' + gnomadUrl + '" target="_blank" rel="noopener noreferrer">gnomAD ↗</a></p></section>';
    openGroupDrawer("Variant", variant.gene_symbol + " " + hgvs, variant.samples, [
      ["Sample", variant.samples.length],
      ["Diagnosis", dxSet.size],
      ["Project", projectSet.size],
      ["Published", published]
    ], trigger, facts);
  }

  /** Render the diagnosis group drawer. */
  function openDiagnosis(group, trigger) {
    var list = SAMPLES.filter(function (s) { return s.dxGroup === group; });
    if (!list.length) return;
    var projectSet = new Set();
    var published = 0;
    var geneSet = new Set();
    list.forEach(function (s) {
      projectSet.add(s.projectId);
      if (s.pubStatus === "Published") published += 1;
      s.primaryGenes.forEach(function (g) { geneSet.add(g); });
    });
    var variants = queryAll(
      "SELECT raw_text FROM diagnosis_aliases WHERE diagnosis_id = (SELECT id FROM diagnoses WHERE group_name = ?) ORDER BY raw_text",
      [group]
    );
    var variantsHtml = variants.length
      ? '<section class="drawer-section"><h3>Raw spelling merges (' + variants.length + '）</h3><div class="member-tags">' +
        variants.map(function (row) { return '<span class="member-tag">' + esc(row.raw_text) + "</span>"; }).join("") +
        "</div></section>"
      : "";
    openGroupDrawer("Diagnosis", group, list, [
      ["Sample", list.length],
      ["Project", projectSet.size],
      ["Candidate gene", geneSet.size],
      ["Published", published]
    ], trigger, variantsHtml);
  }

  /** Generic group drawer (stats plus a sample table). */
  function openGroupDrawer(kindLabel, title, list, stats, trigger, extraHtml) {
    lastTrigger = trigger || null;
    var rows = list.slice().sort(function (a, b) {
      return (Number(b.seqYear) || 0) - (Number(a.seqYear) || 0);
    }).map(function (s) {
      return '<tr data-sample="' + esc(s.id) + '" tabindex="0">' +
        '<td><span class="sym">' + esc(s.ourId) + "</span></td>" +
        "<td>" + esc(maskedName(s)) + "</td>" +
        "<td>" + projectTag(s.projectId) + "</td>" +
        '<td class="year-cell">' + esc(dash(s.seqYear)) + "</td>" +
        "<td>" + esc(dash(s.diagnosis || s.dxGroup)) + "</td>" +
        "<td>" + (s.primaryGenes.length ? s.primaryGenes.map(function (g) { return '<span class="gene-pill">' + esc(g) + "</span>"; }).join("") : '<span class="unsolved">Unsolved</span>') + "</td>" +
        '<td style="font-family:var(--mono);font-size:11px">' + esc(dash(s.mutation)) + "</td>" +
        "</tr>";
    }).join("");

    var html =
      '<div class="drawer-head">' +
        '<div class="badge-row"><span class="tag iei">' + esc(kindLabel) + "</span></div>" +
        '<button class="icon-btn" id="drawerClose" type="button" aria-label="Close details">' +
          '×' +
        "</button>" +
        "<h2>" + esc(title) + "</h2>" +
        '<p class="drawer-name">Related samples ' + list.length + " cases</p>" +
      "</div>" +
      '<div class="drawer-stats four">' + stats.map(function (pair) {
        return "<div><b>" + formatInt(pair[1]) + "</b> <span>" + esc(pair[0]) + "</span></div>";
      }).join("") + "</div>" +
      (extraHtml || "") +
      '<section class="drawer-section"><h3>Samples</h3>' +
        '<div class="mini-table-wrap"><table class="mini-table"><thead><tr>' +
          "<th>Sample</th><th>Name</th><th>Project</th><th>Year</th><th>Diagnosis</th><th>Candidate gene</th><th>Variant</th>" +
        "</tr></thead><tbody>" + rows + "</tbody></table></div>" +
      "</section>";

    showDrawer(html, kindLabel + "Details");
    bindMiniRows();
  }

  /** Bind row click and keyboard events for the small tables inside the drawer. */
  function bindMiniRows() {
    $("drawerContent").querySelectorAll("tr[data-sample]").forEach(function (row) {
      row.addEventListener("click", function () {
        openSample(SAMPLE_BY_ID[row.getAttribute("data-sample")], row);
      });
      row.addEventListener("keydown", function (e) {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        openSample(SAMPLE_BY_ID[row.getAttribute("data-sample")], row);
      });
    });
  }

  /** Open the drawer and manage focus. */
  function showDrawer(html, label) {
    $("drawerContent").innerHTML = html;
    $("drawer").setAttribute("aria-label", label);

    var closeBtn = $("drawerClose");
    if (closeBtn) closeBtn.addEventListener("click", closeDrawer);

    $("drawerContent").querySelectorAll("button[data-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        copyText(btn.getAttribute("data-copy"), btn, "Copy");
      });
    });
    $("drawerContent").querySelectorAll("button[data-sample]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openSample(SAMPLE_BY_ID[btn.getAttribute("data-sample")], btn);
      });
    });
    $("drawerContent").querySelectorAll("button[data-edit]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var sample = SAMPLE_BY_ID[btn.getAttribute("data-edit")];
        if (sample) openSampleModal(sample);
      });
    });
    $("drawerContent").querySelectorAll("button[data-delete]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        deleteSample(btn.getAttribute("data-delete"));
      });
    });

    var overlay = $("drawerOverlay");
    overlay.hidden = false;
    $("drawer").classList.add("open");
    $("drawer").setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    $("drawer").scrollTop = 0;
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  }

  /** Close the drawer and restore focus. */
  function closeDrawer() {
    if (!$("drawer").classList.contains("open")) return;
    $("drawer").classList.remove("open");
    $("drawerOverlay").hidden = true;
    $("drawer").setAttribute("aria-hidden", "true");
    var modalOpen = !$("sampleModalOverlay").hidden || !$("recycleModalOverlay").hidden;
    document.body.style.overflow = modalOpen ? "hidden" : "";
    if (lastTrigger && document.contains(lastTrigger)) {
      lastTrigger.focus({ preventScroll: true });
    }
  }

  /* ---------------- Utilities ---------------- */

  /** Show a lightweight toast. */
  function toast(message) {
    var el = $("toast");
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2800);
  }

  /** Initialise navigation highlighting and scrolling. */
  function initNav() {
    var links = Array.prototype.slice.call(document.querySelectorAll(".nav a"));
    var sections = links.map(function (link) {
      return document.querySelector(link.getAttribute("href"));
    }).filter(Boolean);
    if (!("IntersectionObserver" in window)) return;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (link) {
          link.classList.toggle("active", link.getAttribute("href") === "#" + entry.target.id);
        });
      });
    }, { rootMargin: "-45% 0px -50% 0px" });
    sections.forEach(function (section) { io.observe(section); });
  }

  boot();
})();
