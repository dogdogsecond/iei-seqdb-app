/*!
 * IEI-SeqDB Review Center v1.0
 * Read-only module: queries SQLite through the injected queryAll and renders 8 lists that need manual adjudication.
 * It never writes to the database, never overrides a verdict by itself, and never issues a network request.
 *
 * Usage:
 *   var rc = ReviewCenter.mount(container, {
 *     queryAll: function (sql, params) { ... }, // required, returns an array of objects
 *     esc: function (v) { ... },                // optional, HTML escaping
 *     formatInt: function (n) { ... },          // optional
 *     getMasked: function () { return false; }  // optional
 *   });
 *   rc.refresh(); rc.getSummary(); rc.exportCurrentCsv(); rc.setMasked(true);
 */
(function () {
  "use strict";

  var DEFAULT_ESC = function (value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };

  // Definition of every review list; all SQL statements are fixed and read-only, never assembled from user input.
  var CATEGORIES = [
    {
      key: "duplicate_our",
      title: "Duplicate Our ID",
      note: "One Our ID appears on several records. It may be ID reuse, duplicate entry, or the same patient across batches. This needs a decision; records are never merged automatically.",
      columns: ["Our ID", "Rows", "Sample record ID", "Year", "Project", "Diagnosis", "Same BGI ID?", "Reason for review"],
      sql:
        "SELECT s.our_id AS group_key, COUNT(*) AS n, GROUP_CONCAT(s.id) AS ids, " +
        "GROUP_CONCAT(COALESCE(s.seq_year,'')) AS years, GROUP_CONCAT(COALESCE(s.project_id,'')) AS projects, " +
        "GROUP_CONCAT(COALESCE(s.diagnosis_raw,'')) AS dx, " +
        "CASE WHEN COUNT(DISTINCT COALESCE(s.bgi_id,'')) <= 1 THEN 'yes' ELSE 'no' END AS same_bgi " +
        "FROM samples s WHERE COALESCE(s.is_deleted,0)=0 AND TRIM(COALESCE(s.our_id,''))<>'' " +
        "GROUP BY s.our_id HAVING COUNT(*)>1 ORDER BY s.our_id",
      map: function (row) {
        return [row.group_key, row.n, row.ids, row.years, row.projects, row.dx, row.same_bgi,
          "ID reuse / duplicate entry / multiple samples per patient; all need review"];
      }
    },
    {
      key: "duplicate_bgi",
      title: "Duplicate BGI ID",
      note: "One BGI ID maps to several sample records. Often seen before/after transplant or treatment, or with duplicate library builds; decide from the original records.",
      columns: ["BGI ID", "Rows", "Sample record ID", "Our ID", "Year", "Diagnosis", "Name pattern", "Reason for review"],
      sql:
        "SELECT s.bgi_id AS group_key, COUNT(*) AS n, GROUP_CONCAT(s.id) AS ids, " +
        "GROUP_CONCAT(COALESCE(s.our_id,'')) AS our_ids, GROUP_CONCAT(COALESCE(s.seq_year,'')) AS years, " +
        "GROUP_CONCAT(COALESCE(s.diagnosis_raw,'')) AS dx, GROUP_CONCAT(COALESCE(s.name,'')) AS names " +
        "FROM samples s WHERE COALESCE(s.is_deleted,0)=0 AND TRIM(COALESCE(s.bgi_id,''))<>'' " +
        "GROUP BY s.bgi_id HAVING COUNT(*)>1 ORDER BY s.bgi_id",
      map: function (row) {
        return [row.group_key, row.n, row.ids, row.our_ids, row.years, row.dx, row.names,
          "Pre/post transplant or treatment, or suspected duplicate; needs review"];
      }
    },
    {
      key: "cohort",
      title: "Potential non-IEI / control cohort",
      note: "Groups such as healthy, infection, allergy or vaccine may not be IEI cases. This is a hint only: nothing is excluded automatically, diagnoses are not rewritten, and inclusion in the study denominator is a human decision.",
      columns: ["Sample record ID", "Our ID", "Project", "Diagnosis group", "Year", "Name", "Reason for review"],
      sql:
        "SELECT s.id, s.our_id, s.project_id, COALESCE(d.group_name,'') AS dx, COALESCE(s.seq_year,'') AS year, s.name " +
        "FROM samples s LEFT JOIN diagnoses d ON d.id=s.diagnosis_id " +
        "WHERE COALESCE(s.is_deleted,0)=0 AND d.group_name IN ('Healthy','COVID-19','MIS-C','aGal allergy','BT vaccine','Infection') " +
        "ORDER BY d.group_name, s.our_id",
      map: function (row) {
        return [row.id, row.our_id, row.project_id, row.dx, row.year, row.name,
          "Potential healthy/infection/allergy/vaccine cohort; study inclusion to be confirmed"];
      }
    },
    {
      key: "pmid",
      title: "PMID and publication status",
      note: "Has a PMID but no publication status. A PMID may come from the sample source, a cited paper or a cohort article; it does not mean this sample was published as a case. Check each one.",
      columns: ["Sample record ID", "Our ID", "Project", "PMID", "Publication status", "Year", "Reason for review"],
      sql:
        "SELECT id, our_id, project_id, pubmed, COALESCE(pub_status,'') AS status, COALESCE(seq_year,'') AS year " +
        "FROM samples WHERE COALESCE(is_deleted,0)=0 " +
        "AND TRIM(COALESCE(pubmed,''))<>'' AND TRIM(COALESCE(pub_status,''))='' ORDER BY our_id",
      map: function (row) {
        return [row.id, row.our_id, row.project_id, row.pubmed, row.status || "(empty)", row.year,
          "PMID may be the source, a citation or a case report; publication status needs checking"];
      }
    },
    {
      key: "variants",
      title: "Variant normalization gaps",
      note: "Only records missing HGVS, coordinates, transcript, genome build or zygosity are listed. Coordinates are never inferred, and prediction scores or curation status are not treated as ACMG classes.",
      columns: ["Variant record ID", "Gene", "HGVS c.", "HGVS p.", "Zygosity", "Sample ID", "Our ID", "Missing or pending fields"],
      sql:
        "SELECT v.variant_id, v.gene_symbol, COALESCE(v.hgvs_c,'') AS hgvs_c, COALESCE(v.hgvs_p,'') AS hgvs_p, " +
        "COALESCE(v.genome_build,'') AS genome_build, COALESCE(v.chrom,'') AS chrom, v.pos, " +
        "COALESCE(v.ref,'') AS ref, COALESCE(v.alt,'') AS alt, COALESCE(v.transcript,'') AS transcript, " +
        "sv.sample_id, COALESCE(sv.zygosity,'') AS zygosity, COALESCE(s.our_id,'') AS our_id " +
        "FROM variants v JOIN sample_variants sv ON sv.variant_id=v.variant_id " +
        "JOIN samples s ON s.id=sv.sample_id AND COALESCE(s.is_deleted,0)=0 " +
        "ORDER BY v.gene_symbol, v.variant_id",
      filter: function (row) {
        return missingVariantFields(row).length > 0;
      },
      map: function (row) {
        return [row.variant_id, row.gene_symbol, row.hgvs_c, row.hgvs_p, row.zygosity,
          row.sample_id, row.our_id, missingVariantFields(row).join("、")];
      }
    },
    {
      key: "file_links",
      title: "File link risks",
      note: "Covers low-confidence or shared links and raw path prefix mismatches. A confidence of 1.0 only means the strings matched, not that sample identity is verified; every link needs a human decision.",
      columns: ["Risk type", "Sample record ID", "Our ID", "File ID", "File name", "Link method", "Confidence", "File path", "Reason for review"],
      sql:
        "SELECT 'Low-confidence or shared link' AS risk_type, sf.sample_id, COALESCE(s.our_id,'') AS our_id, sf.file_id, " +
        "f.name, sf.relation, sf.matched_by, sf.confidence, f.path " +
        "FROM sample_files sf JOIN samples s ON s.id=sf.sample_id JOIN files f ON f.id=sf.file_id " +
        "WHERE COALESCE(s.is_deleted,0)=0 AND (sf.confidence < 0.9 OR sf.relation='shared') " +
        "UNION ALL " +
        "SELECT 'Raw path prefix mismatch' AS risk_type, sf.sample_id, COALESCE(s.our_id,'') AS our_id, sf.file_id, " +
        "f.name, sf.relation, sf.matched_by, sf.confidence, f.path " +
        "FROM sample_files sf JOIN samples s ON s.id=sf.sample_id JOIN files f ON f.id=sf.file_id " +
        "WHERE COALESCE(s.is_deleted,0)=0 AND TRIM(COALESCE(s.raw_path,''))<>'' " +
        "AND LOWER(REPLACE(SUBSTR(f.path,3),'\\','/')) NOT LIKE LOWER(REPLACE(SUBSTR(s.raw_path,12),'\\','/')) || '%' " +
        "ORDER BY risk_type, our_id, file_id",
      map: function (row) {
        return [row.risk_type, row.sample_id, row.our_id, row.file_id, row.name,
          row.relation + "/" + row.matched_by, row.confidence, row.path,
          row.risk_type === "Low-confidence or shared link" ? "Shared or low-confidence match; sample identity to be confirmed" : "Path-to-sample mapping needs review"];
      }
    },
    {
      key: "zero_files",
      title: "Zero-byte files",
      note: "Zero-byte index records are usually interrupted transfers or placeholders and cannot be used as raw data.",
      columns: ["File ID", "File name", "Type", "Size", "Path", "Reason for review"],
      sql: "SELECT id, name, file_type, size_bytes, path FROM files WHERE size_bytes=0 ORDER BY id",
      map: function (row) {
        return [row.id, row.name, row.file_type, "0 B", row.path, "Zero-byte file; likely an interrupted transfer or a placeholder"];
      }
    },
    {
      key: "unlinked",
      title: "Samples without files",
      note: "Unlinked does not mean missing. Failed sequencing may never have produced files; for successful samples, check naming rules, missed matching or true absence.",
      columns: ["Sample record ID", "Our ID", "Project", "Sequencing status", "Year", "Raw path", "Reason for review"],
      sql:
        "SELECT s.id, s.our_id, s.project_id, COALESCE(s.success,'') AS success, " +
        "COALESCE(s.seq_year,'') AS year, CASE WHEN TRIM(COALESCE(s.raw_path,''))='' THEN 'no' ELSE 'yes' END AS has_raw " +
        "FROM samples s WHERE COALESCE(s.is_deleted,0)=0 " +
        "AND NOT EXISTS (SELECT 1 FROM sample_files sf WHERE sf.sample_id=s.id) " +
        "ORDER BY s.success DESC, s.our_id",
      map: function (row) {
        var reason = row.success === "Yes"
          ? "Sequenced but unlinked; check naming, missed matching or absence"
          : (row.success === "No" ? "Sequencing failed; files may legitimately be absent" : "Status unknown and unlinked");
        return [row.id, row.our_id, row.project_id, row.success || "(empty)", row.year, row.has_raw, reason];
      }
    }
  ];

  /** Return the list of variant fields that are missing or need normalization. */
  function missingVariantFields(row) {
    var missing = [];
    if (!row.hgvs_c && !row.hgvs_p) missing.push("No HGVS");
    if (!row.genome_build) missing.push("Missing genome build");
    if (!row.chrom) missing.push("Missing chromosome");
    if (row.pos == null || row.pos === "") missing.push("Missing coordinates");
    if (!row.ref || !row.alt) missing.push("Missing REF/ALT");
    if (!row.transcript) missing.push("Missing transcript");
    if (/^(hem|comp het)$/i.test(row.zygosity || "")) missing.push("Zygosity needs normalization");
    return missing;
  }

  /** Escape a CSV cell and block Excel formula injection. */
  function csvCell(value) {
    var text = value == null ? "" : String(value);
    if (typeof value === "string" && /^[\s]*[=+\-@\t\r]/.test(text)) text = "'" + text;
    if (/[",\r\n]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  /** Create a review-center instance and mount it into the container. */
  function mount(container, options) {
    if (!container) throw new Error("ReviewCenter.mount: container is required");
    var opts = options || {};
    if (typeof opts.queryAll !== "function") throw new Error("ReviewCenter.mount: queryAll is required");
    var esc = typeof opts.esc === "function" ? opts.esc : DEFAULT_ESC;
    var formatInt = typeof opts.formatInt === "function" ? opts.formatInt : function (n) { return String(n); };
    var masked = typeof opts.getMasked === "function" ? !!opts.getMasked() : false;

    var activeKey = CATEGORIES[0].key;
    var queryText = "";
    var cache = {};
    var summary = {};

    container.innerHTML =
      '<div class="rc-shell">' +
        '<div class="rc-tabs" role="tablist" aria-label="Review categories"></div>' +
        '<div class="rc-panel">' +
          '<div class="rc-head"><h3 class="rc-title"></h3><p class="rc-note"></p></div>' +
          '<div class="rc-toolbar">' +
            '<input class="rc-search" type="search" placeholder="Search this list…" aria-label="Search the current review list">' +
            '<span class="rc-count"></span>' +
            '<button class="btn rc-export" type="button">Export this list as CSV</button>' +
          '</div>' +
          '<div class="rc-table-wrap"><table class="rc-table"><thead></thead><tbody></tbody></table></div>' +
          '<p class="rc-limit" hidden>Showing the first 300 rows only; the CSV export contains the full list.</p>' +
        '</div>' +
      '</div>';

    var tabsEl = container.querySelector(".rc-tabs");
    var titleEl = container.querySelector(".rc-title");
    var noteEl = container.querySelector(".rc-note");
    var searchEl = container.querySelector(".rc-search");
    var countEl = container.querySelector(".rc-count");
    var theadEl = container.querySelector(".rc-table thead");
    var tbodyEl = container.querySelector(".rc-table tbody");
    var limitEl = container.querySelector(".rc-limit");

    /** Read every row of one category; the SQL stays read-only. */
    function loadCategory(category) {
      var rows = opts.queryAll(category.sql);
      if (category.filter) rows = rows.filter(category.filter);
      cache[category.key] = rows;
      summary[category.key] = rows.length;
      return rows;
    }

    /** Render a cell's text according to the masking state. */
    function cellText(category, row, index, value) {
      if (!masked) return value;
      // Conservative masking: names, paths, file paths and PMID lists are never shown verbatim.
      var label = category.columns[index] || "";
      if (label === "Name" || label === "Name pattern" || label === "Path" || label === "File path" || label === "Raw path" || label === "BGI ID") return "Hidden (masked)";
      if (label === "File name") {
        var text = String(value == null ? "" : value);
        var dot = text.lastIndexOf(".");
        return dot > 0 ? "Masked" + text.slice(dot) : "Masked";
      }
      return value;
    }

    /** Render the category buttons and the current table. */
    function render() {
      var category = null;
      CATEGORIES.forEach(function (item) { if (item.key === activeKey) category = item; });
      if (!category) category = CATEGORIES[0];

      tabsEl.innerHTML = CATEGORIES.map(function (item) {
        var count = summary[item.key];
        return '<button class="rc-tab' + (item.key === activeKey ? " active" : "") +
          '" type="button" role="tab" aria-selected="' + (item.key === activeKey ? "true" : "false") +
          '" data-rc-tab="' + esc(item.key) + '">' + esc(item.title) +
          '<b>' + (count == null ? "—" : formatInt(count)) + "</b></button>";
      }).join("");

      titleEl.textContent = category.title;
      noteEl.textContent = category.note;
      theadEl.innerHTML = "<tr>" + category.columns.map(function (label) {
        return "<th>" + esc(label) + "</th>";
      }).join("") + "</tr>";

      var rows = cache[category.key] || [];
      var q = queryText.toLowerCase();
      var filtered = q
        ? rows.filter(function (row) {
          return category.map(row).some(function (value) {
            return String(value == null ? "" : value).toLowerCase().indexOf(q) > -1;
          });
        })
        : rows;

      countEl.textContent = "Total " + formatInt(filtered.length) + " rows" +
        (q ? "(list total " + formatInt(rows.length) + " rows)" : "");
      limitEl.hidden = filtered.length <= 300;

      var shown = filtered.slice(0, 300);
      tbodyEl.innerHTML = shown.length
        ? shown.map(function (row) {
          var cells = category.map(row);
          return "<tr>" + cells.map(function (value, index) {
            return "<td>" + esc(cellText(category, row, index, value)) + "</td>";
          }).join("") + "</tr>";
        }).join("")
        : '<tr><td colspan="' + category.columns.length + '" class="rc-empty">Nothing needs review right now</td></tr>';
    }

    /** Refresh all category counts together with the current table. */
    function refresh() {
      try {
        CATEGORIES.forEach(loadCategory);
        render();
      } catch (err) {
        if (window.console) console.warn("ReviewCenter refresh failed", err);
        tbodyEl.innerHTML = '<tr><td class="rc-empty">Failed to load the review list: ' + esc(err && err.message ? err.message : "Unknown error") + "</td></tr>";
      }
    }

    /** Export the current category (with the search filter applied) as CSV. */
    function exportCurrentCsv() {
      var category = null;
      CATEGORIES.forEach(function (item) { if (item.key === activeKey) category = item; });
      if (!category) return;
      var rows = cache[category.key] || [];
      var q = queryText.toLowerCase();
      if (q) {
        rows = rows.filter(function (row) {
          return category.map(row).some(function (value) {
            return String(value == null ? "" : value).toLowerCase().indexOf(q) > -1;
          });
        });
      }
      var lines = [category.columns.map(csvCell).join(",")];
      rows.forEach(function (row) {
        lines.push(category.map(row).map(function (value, index) {
          return csvCell(cellText(category, row, index, value));
        }).join(","));
      });
      var blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var link = document.createElement("a");
      var stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      link.href = url;
      link.download = "iei-review-" + category.key + "-" + stamp + ".csv";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    }

    tabsEl.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-rc-tab]");
      if (!btn) return;
      activeKey = btn.getAttribute("data-rc-tab");
      queryText = "";
      searchEl.value = "";
      render();
    });
    searchEl.addEventListener("input", function () {
      queryText = searchEl.value.trim();
      render();
    });
    container.querySelector(".rc-export").addEventListener("click", exportCurrentCsv);

    refresh();

    return {
      refresh: refresh,
      getSummary: function () {
        var copy = {};
        CATEGORIES.forEach(function (item) { copy[item.key] = summary[item.key] == null ? 0 : summary[item.key]; });
        return copy;
      },
      getCurrentRows: function () { return (cache[activeKey] || []).slice(); },
      getCurrentKey: function () { return activeKey; },
      exportCurrentCsv: exportCurrentCsv,
      setMasked: function (value) { masked = !!value; render(); }
    };
  }

  window.ReviewCenter = { mount: mount, categories: CATEGORIES.map(function (item) { return item.key; }) };
})();
