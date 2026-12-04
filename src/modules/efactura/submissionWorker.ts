/**
 * @file Lease-bounded ANAF submission processing without blind fiscal retries.
 * @remarks The job handler MUST use the write-ahead fiscal submission ledger.
 * Reclaiming a timed-out worker lease is not permission to repeat an external
 * POST that may already have reached ANAF.
 */
import { randomUUID } from "node:crypto";

/** Original immutable identity of one authorized, prepared fiscal operation. */
export interface FiscalSubmissionJob {
  readonly jobId: string;
  readonly issuerCui: string;
  readonly submissionId: string;
  readonly state: "prepared";
}

/**
 * Atomic cross-process durable job acquisition. Never claim CALL_STARTED,
 * UNCERTAIN, ACCEPTED or retry-authorized attempts here.
 */
export interface FiscalSubmissionJobStore {
  claimPrepared(input: { readonly claimId: string; readonly now: Date;
    readonly leaseUntil: Date; readonly maxCount: number }): Promise<readonly FiscalSubmissionJob[]>;
  /**
   * Confirm the job still belongs to this lease and remains PREPARED.
   * This MUST be consistent with the underlying submission state store.
   */
  authorizedToDispatch(jobId: string, claimId: string): Promise<boolean>;
  /** Conditionally mark a malformed or failed job for independent review. */
  requireReview(jobId: string, claimId: string, reason: string): Promise<void>;
}

/** External process operation must call the SDK's durable submission flow. */
export interface FiscalSubmissionWorkerHandler {
  process(job: FiscalSubmissionJob, claimId: string): Promise<
    "accepted" | "already_recorded" | "manual_review" | "verified_rejection"
  >;
}

/** Operational kill switch must default to disabled. */
export interface FiscalSubmissionWorkerOptions {
  readonly enabled: boolean;
  readonly store: FiscalSubmissionJobStore;
  readonly handler: FiscalSubmissionWorkerHandler;
  readonly now: Date;
  readonly workerId: string;
  readonly batchSize?: number;
  readonly leaseMs?: number;
}

/** Batch result without provider payloads or personal data. */
export interface FiscalSubmissionWorkerReport {
  readonly claimed: number;
  readonly processed: number;
  readonly reviewRequired: number;
}

/**
 * Runs one bounded lease batch, with no automatic POST retry or false success.
 *
 * @param options - Enablement, atomic job store and write-ahead handler.
 * @returns Counts of successfully handled or escalated jobs.
 */
export async function runFiscalSubmissionBatch(
  options: FiscalSubmissionWorkerOptions,
): Promise<FiscalSubmissionWorkerReport> {
  if (options.enabled !== true) {
    return { claimed: 0, processed: 0, reviewRequired: 0 };
  }
  const maxCount = options.batchSize ?? 20;
  const leaseMs = options.leaseMs ?? 60_000;
  if (!Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > 100 ||
      !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3_600_000 ||
      typeof options.workerId !== "string" || !/^[A-Za-z0-9._:@-]{1,128}$/.test(options.workerId) ||
      !(options.now instanceof Date) || !Number.isFinite(options.now.getTime())) throw new Error("Invalid ANAF worker options");
  const claimId = options.workerId + ":" + randomUUID();
  const jobs = await options.store.claimPrepared({
    claimId, now: options.now, maxCount,
    leaseUntil: new Date(options.now.getTime() + leaseMs),
  });
  if (!Array.isArray(jobs) || jobs.length > maxCount) throw new Error("Fiscal worker returned invalid claims");
  let processed = 0;
  let reviewRequired = 0;
  const seen = new Set<string>();
  const submissions = new Set<string>();
  const snapshot: FiscalSubmissionJob[]=[];
  for (const job of jobs) {
    if (!job || typeof job.jobId !== "string" || typeof job.submissionId !== "string" || typeof job.issuerCui !== "string" || !/^[A-Za-z0-9._:@-]{1,128}$/.test(job.jobId) ||
        !/^[A-Za-z0-9._:@-]{1,128}$/.test(job.submissionId) ||
        !/^[0-9]{2,12}$/.test(job.issuerCui) ||
        job.state !== "prepared" || seen.has(job.jobId) || submissions.has(job.submissionId)) {
      throw new Error("Invalid or duplicate claimed fiscal job");
    }
    seen.add(job.jobId);submissions.add(job.submissionId);
    snapshot.push(Object.freeze({jobId:job.jobId,submissionId:job.submissionId,issuerCui:job.issuerCui,state:job.state}));
  }
  for (const job of snapshot) {
    try {
      if (await options.store.authorizedToDispatch(job.jobId,claimId) !== true) {
        reviewRequired++;
        await options.store.requireReview(job.jobId,claimId,"lease_or_submission_state_changed");
        continue;
      }
      const result = await options.handler.process(job,claimId);
      if (result === "accepted" || result === "already_recorded" || result === "verified_rejection") {
        processed++;
      } else {
        reviewRequired++;
        await options.store.requireReview(job.jobId,claimId,"provider_submission_outcome_unverified");
      }
    } catch {
      reviewRequired++;
      try { await options.store.requireReview(job.jobId,claimId,"worker_execution_outcome_unknown"); }
      catch { /* Durable CALL_STARTED blocks a blind retry; operator escalation required. */ }
    }
  }
  return { claimed: jobs.length, processed, reviewRequired };
}
