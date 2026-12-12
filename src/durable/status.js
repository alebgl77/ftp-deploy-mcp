import { sha256 } from "../state/codec.mjs";
import { createWorkflowPolicy, temporaryWarnings } from "../workflow/events.mjs";
import { decodePlan, unchanged } from "../workflow/model.mjs";
import { Counts, Guarantees, StatusInputSchema, StatusOutputSchema } from "./schemas.js";
import { summarizePlan } from "./plan.js";
import { DurableFailure, asDurableFailure, openDurableState } from "./state.js";

export const STATUS_STRUCTURED_BUDGET = 18 * 1024;
const READ_LIMITS = Object.freeze({ maxTransferBytes: 1099511627776, maxDeployBytes: 1099511627776, maxDeployFiles: 100000 });

function checkedInput(input, maxPlanFiles) {
  const parsed = StatusInputSchema.safeParse(input);
  if (!parsed.success || parsed.data.offset > maxPlanFiles) {
    throw new DurableFailure("INVALID_ARGUMENT", "The durable status input is invalid.", { nextAction: "fix_input" });
  }
  return parsed.data;
}

function attempts(values) { return Object.values(values ?? {}).filter((value) => value !== null).length; }

function uncertain(file) {
  if (file.state === "SATISFIED_UNOWNED") return true;
  for (const scope of [file.apply, file.recovery]) {
    for (const attempt of Object.values(scope ?? {})) {
      if (attempt && (["PROMOTING", "RESTORING", "REMOVING"].includes(attempt.phase) || attempt.cleanup === "CLEANING")) return true;
    }
  }
  return false;
}

function statusRows(plan, state, includeHashes) {
  return plan.files.map((file, index) => {
    const row = state?.files[index];
    return {
      index,
      local_path: file.localPath,
      remote_path: file.remotePath,
      bytes: file.bytes,
      before_kind: file.before.kind,
      ...(includeHashes ? { before_sha256: file.before.sha256 ?? null, planned_sha256: file.sha256 } : {}),
      state: state ? row.state.toLowerCase() : unchanged(file) ? "skipped" : "pending",
      backup: state ? row.backup.toLowerCase() : "none",
      apply_attempts: state ? attempts(row.apply) : 0,
      recovery_attempts: state ? attempts(row.recovery) : 0,
      uncertain: state ? uncertain(row) : false,
    };
  });
}

function counts(rows) {
  const result = { ...Counts, total: rows.length };
  for (const row of rows) {
    result[row.state]++;
    if (row.backup === "ready") result.backup_ready++;
  }
  return result;
}

function fittedOutput(base, rows, offset, limit) {
  const pageRows = [];
  const total = rows.length;
  const available = rows.slice(offset, Math.min(total, offset + limit));
  const page = (count) => {
    const nextOffset = offset + count < total ? offset + count : null;
    return { offset, requested_limit: limit, count, total, has_more: nextOffset !== null, next_offset: nextOffset };
  };
  // Only the page counters and one new row change at each step. Measure each
  // file once even when the caller requests a full page of long paths.
  const fixedBytes = Buffer.byteLength(JSON.stringify({ ...base, page: {}, files: [] })) - 2;
  let rowBytes = 0;
  for (const row of available) {
    rowBytes += Buffer.byteLength(JSON.stringify(row)) + (pageRows.length ? 1 : 0);
    if (fixedBytes + rowBytes + Buffer.byteLength(JSON.stringify(page(pageRows.length + 1))) > STATUS_STRUCTURED_BUDGET) break;
    pageRows.push(row);
  }
  const output = { ...base, page: page(pageRows.length), files: pageRows };
  if ((available.length && !pageRows.length) || Buffer.byteLength(JSON.stringify(output)) > STATUS_STRUCTURED_BUDGET) {
    throw new DurableFailure("DURABLE_STATE_LIMIT", "The status projection cannot fit its structured output budget.", { nextAction: "fix_config" });
  }
  return StatusOutputSchema.parse(output);
}

function completePhase(phase) {
  return ["COMPLETED", "COMPLETED_WITH_WARNINGS", "ROLLED_BACK", "ROLLBACK_WITH_WARNINGS"].includes(phase);
}

// The offline exporter and MCP pages must use the same validated snapshot.
// Only this projection leaves the state layer, never the source plan or journal.
export async function statusSnapshotFromStore({ store, durable, input, now = Date.now() } = {}) {
  const args = checkedInput(input, durable.stateLimits.maxPlanFiles);
  if (!Number.isSafeInteger(now) || now < 0) throw new DurableFailure("INVALID_ARGUMENT", "The status clock is invalid.", { nextAction: "fix_input" });
  try {
    const selector = args.plan_id ? { planId: args.plan_id } : { operationId: args.operation_id };
    const limits = { ...READ_LIMITS, stateLimits: durable.stateLimits };
    const snapshot = await store.readStatusSnapshot(selector,
      (raw) => createWorkflowPolicy(decodePlan(raw, limits), limits));
    const { claim, planId, planBytes: raw, journalMetadata } = snapshot;
    const plan = decodePlan(raw, limits);
    const journalSeq = claim ? journalMetadata.tip.seq : 0;
    if (args.if_journal_seq !== undefined && args.if_journal_seq !== journalSeq) {
      throw new DurableFailure("STATUS_CHANGED", "Durable status changed since the requested journal sequence.", { retryable: true, nextAction: "status" });
    }
    const state = claim ? journalMetadata.state : null;
    const planDigest = sha256(raw);
    if (claim && (state?.planDigest !== planDigest || state.files.length !== plan.files.length)) {
      throw new DurableFailure("DURABLE_STATE_CORRUPT", "The journal does not match the deployment plan.", { nextAction: "offline_recovery" });
    }
    const rows = statusRows(plan, state, args.include_hashes);
    const warnings = state ? temporaryWarnings(state) : 0;
    const { delta, risk } = summarizePlan(plan);
    const base = {
      schema_version: 1,
      lookup: args.plan_id ? "plan" : "operation",
      plan_id: planId,
      operation_id: claim ? claim.operationId : null,
      server: plan.serverAlias,
      phase: state ? state.phase.toLowerCase() : "planned",
      expired: now >= plan.expiresAt,
      journal_seq: journalSeq,
      journal_digest: claim ? journalMetadata.tip.hash : null,
      plan_digest: planDigest,
      delta,
      risk,
      complete: state ? completePhase(state.phase) : false,
      needs_reconciliation: warnings > 0 || rows.some((row) => row.uncertain),
      counts: counts(rows),
      apply_bytes_charged: state ? state.applyCharged : 0,
      recovery_bytes_charged: state ? state.recoveryCharged : 0,
      temporary_warnings: warnings,
      guarantees: Guarantees,
    };
    return { base, rows, args };
  } catch (error) {
    throw asDurableFailure(error);
  }
}

export async function statusFromStore(options) {
  const { base, rows, args } = await statusSnapshotFromStore(options);
  try { return fittedOutput(base, rows, args.offset, args.limit); }
  catch (error) { throw asDurableFailure(error); }
}

export async function readDeploymentStatus(options = {}) {
  const state = await openDurableState({ loaded: options.loaded, signal: options.signal ?? options.operation?.signal,
    create: false, readOnly: true, fault: options.fault });
  let result;
  let failure;
  try { result = await statusFromStore({ ...options, store: state.store, durable: state.durable }); }
  catch (error) { failure = error; }
  try { await state.close(); } catch (error) { failure ??= error; }
  if (failure) throw failure;
  return result;
}
