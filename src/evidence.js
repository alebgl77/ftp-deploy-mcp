import { loadConfig } from "./config.js";
import { openDurableState, asDurableFailure } from "./durable/state.js";
import { statusSnapshotFromStore } from "./durable/status.js";
import { PLAN_ID_RE, OPERATION_ID_RE, StatusBaseSchema, StatusFileSchema } from "./durable/schemas.js";

const EvidenceFileSchema = StatusFileSchema.required({ before_sha256: true, planned_sha256: true });

// Replay once, even when the report spans many MCP pages. The explicit projection
// excludes aliases and paths. These can carry arbitrary, sensitive user text.
async function readEvidence(loaded, selector) {
  const state = await openDurableState({ loaded, create: false, readOnly: true });
  try {
    const { base, rows } = await statusSnapshotFromStore({
      store: state.store, durable: state.durable, input: { ...selector, include_hashes: true },
    });
    const status = StatusBaseSchema.parse(base);
    const files = rows.map((row) => {
      const file = EvidenceFileSchema.parse(row);
      return {
        index: file.index, bytes: file.bytes, state: file.state, backup: file.backup,
        uncertain: file.uncertain, apply_attempts: file.apply_attempts, recovery_attempts: file.recovery_attempts,
        before_sha256: file.before_sha256, planned_sha256: file.planned_sha256,
      };
    });
    return {
      schema_version: 1, source: "local_durable_state", generated_at: new Date().toISOString(),
      plan_id: status.plan_id, plan_digest: status.plan_digest, plan_expired: status.expired,
      operation_id: status.operation_id, journal_seq: status.journal_seq, journal_digest: status.journal_digest,
      phase: status.phase, complete: status.complete, needs_reconciliation: status.needs_reconciliation,
      counts: status.counts, delta: status.delta, risk: status.risk,
      apply_bytes_charged: status.apply_bytes_charged, recovery_bytes_charged: status.recovery_bytes_charged,
      temporary_warnings: status.temporary_warnings, guarantees: status.guarantees, files,
    };
  } finally {
    await state.close();
  }
}

function escape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderHtml(report, { locale, t }) {
  const label = (key) => escape(t("evidence." + key));
  const number = new Intl.NumberFormat(locale);
  const metric = (key, value) => `<div><dt>${label(key)}</dt><dd>${escape(value ?? "—")}</dd></div>`;
  const risks = report.risk.reasons.map((reason) => label(reason)).join(" · ");
  const { counts, delta } = report;
  const rows = report.files.map((file) => `<tr>
    <th scope="row">${file.index}</th>
    <td>${label(file.state)}${file.uncertain ? " · " + label("uncertain") : ""}</td>
    <td>${number.format(file.bytes)}</td>
    <td>${label(file.backup)}</td>
    <td><code>${escape(file.before_sha256 ?? "—")}</code></td>
    <td><code>${escape(file.planned_sha256)}</code></td>
  </tr>`).join("\n");
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${label("title")} · ${escape(report.plan_id)}</title>
<style>
*{box-sizing:border-box}
body{margin:0 auto;max-width:76rem;padding:clamp(1rem,4vw,3rem);background:#faf9f5;color:#162328;font:1rem/1.5 system-ui,sans-serif}
header{border-top:4px solid #ba3923;padding-top:1rem}header>small{font:600 .9rem monospace}
h1{font-size:clamp(1.7rem,5vw,3rem);letter-spacing:-.04em;margin:.4rem 0}
p{max-width:76ch}strong{color:#982b1a}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:1rem;margin:2rem 0}
dl>div{border-top:1px solid #aeb8bb;padding:.55rem 0;break-inside:avoid}
dt{color:#44565c;font-size:.88rem}dd{margin:.25rem 0 0;font-weight:650;overflow-wrap:anywhere}
.ids{grid-template-columns:repeat(auto-fit,minmax(min(100%,23rem),1fr))}.ids dd,code{font: .85rem/1.4 monospace}
section{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}
caption{text-align:left;font-size:1.2rem;font-weight:650;margin-bottom:.6rem}
th,td{text-align:left;vertical-align:top;padding:.65rem .5rem;border-top:1px solid #c9d0d0}
td code{display:block;min-width:16ch;overflow-wrap:anywhere}tr{break-inside:avoid}
@media print{body{padding:0;background:white}section{overflow:visible}td code{font-size:8pt;min-width:10ch}}
</style>
</head>
<body><main>
<header><small>ftp-deploy-mcp / ${escape(report.generated_at)}</small>
<h1>${label("title")}</h1>
<p>${label("scope")}</p></header>
${report.phase === "planned" && report.plan_expired ? `<p><strong>${label("expired")}</strong></p>` : ""}
${report.needs_reconciliation ? `<p><strong>${label("review")}</strong></p>` : ""}
<dl>
${metric("phase", t("evidence." + report.phase))}
${metric("risk", t("evidence." + report.risk.level))}
${metric("total", number.format(counts.total))}
${metric("appliedFiles", number.format(counts.applied))}
${metric("changedBytes", number.format(delta.changed_bytes))}
${metric("skippedBytes", number.format(delta.skipped_bytes))}
${metric("warnings", number.format(report.temporary_warnings))}
${metric("sequence", number.format(report.journal_seq))}
</dl>
${risks ? `<p>${risks}</p>` : ""}
<dl class="ids">
${metric("plan", report.plan_id)}${metric("operation", report.operation_id)}
${metric("planHash", report.plan_digest)}${metric("journalHash", report.journal_digest)}
</dl>
<p>${label("limits")}</p>
<section tabindex="0" aria-labelledby="files">
<table><caption id="files">${label("files")}</caption>
<thead><tr>${["index", "state", "bytes", "backup", "before", "plannedHash"].map((key) => `<th scope="col">${label(key)}</th>`).join("")}</tr></thead>
<tbody>${rows}</tbody></table>
</section>
</main></body></html>`;
}

export async function runEvidence({ _: args, flags }, i18n) {
  const [, id, option, format = "json"] = args;
  const selector = PLAN_ID_RE.test(id) ? { plan_id: id } : OPERATION_ID_RE.test(id) ? { operation_id: id } : null;
  if (!selector || Object.keys(flags).some((key) => key !== "config") ||
      !(args.length === 2 || (args.length === 4 && option === "--format" && ["json", "html"].includes(format)))) {
    console.error(i18n.t("help.evidence"));
    return 1;
  }
  try {
    const loaded = loadConfig(flags.config);
    if (!loaded.config) {
      console.error(i18n.t("evidence.failure", { code: loaded.found ? "CONFIG_INVALID" : "CONFIG_REQUIRED" }));
      return 1;
    }
    const report = await readEvidence(loaded, selector);
    const output = format === "html" ? renderHtml(report, i18n) : JSON.stringify(report, null, 2);
    process.stdout.write(output + "\n");
    return 0;
  } catch (error) {
    // Surface a stable reason without echoing paths, selectors or raw state.
    console.error(i18n.t("evidence.failure", { code: asDurableFailure(error).code }));
    return 1;
  }
}
