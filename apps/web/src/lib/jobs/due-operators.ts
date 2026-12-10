import { describeErrorForLog } from "@fleetapp/core";
import type { AnyDatabase } from "@fleetapp/db/client";
import type { SQL } from "drizzle-orm";
import { z } from "zod";

/** What the database driver hands back from a narrow "which Operators have work" function. */
const dueOperatorsSchema = z.object({ rows: z.array(z.object({ operator_id: z.uuid() })) });

/**
 * The Operators a nightly job has work for, from one of the narrow database
 * functions that return Operator IDs only (rule 3). `query` must select
 * `operator_id`.
 */
export async function findDueOperators(database: AnyDatabase, query: SQL): Promise<string[]> {
  return dueOperatorsSchema.parse(await database.execute(query)).rows.map((row) => row.operator_id);
}

export interface OperatorRun {
  operators: number;
  /** What `work` reported doing, added up. */
  done: number;
  /** Operators skipped because something failed; the next run tries again. */
  failedOperators: number;
  /** Operators not reached, or not finished, before the run's time ran out; the next run carries on. */
  unreachedOperators: number;
  /** Which those were (IDs only, rule 3), so a later run can finish them. */
  unfinishedOperatorIds: string[];
}

/**
 * What one Operator's work came to: how much it did, and, for work that
 * watches the run's clock itself, whether it stopped before it was done.
 */
export type OperatorWork = number | { done: number; isCutShort: boolean };

/**
 * An Operator's work that failed in part and also stopped before it was
 * done: counted as failed and, when `isCutShort`, named as unfinished too,
 * so a later run still finishes what was never reached.
 */
export class OperatorWorkFailed extends Error {
  constructor(
    message: string,
    readonly isCutShort: boolean,
  ) {
    super(message);
    this.name = "OperatorWorkFailed";
  }
}

/**
 * Runs a nightly job one Operator at a time. One Operator's failure is
 * logged (never its details) and skipped, so it cannot stop the others.
 * When `isOutOfTime` says the run's budget is spent, it stops cleanly before
 * the next Operator (review G3-7); the next run carries on, since every job
 * is safe to re-run (rule 20). Operators it did not reach, and any whose
 * own work said it was cut short (even when part of it also failed), are
 * named in the result.
 */
export async function forEachOperator(
  operatorIds: readonly string[],
  description: string,
  work: (operatorId: string) => Promise<OperatorWork>,
  isOutOfTime: () => boolean = () => false,
): Promise<OperatorRun> {
  let done = 0;
  let failedOperators = 0;
  const unfinishedOperatorIds: string[] = [];
  for (const [index, operatorId] of operatorIds.entries()) {
    if (isOutOfTime()) {
      unfinishedOperatorIds.push(...operatorIds.slice(index));
      break;
    }
    try {
      const worked = await work(operatorId);
      done += typeof worked === "number" ? worked : worked.done;
      if (typeof worked !== "number" && worked.isCutShort) {
        unfinishedOperatorIds.push(operatorId);
      }
    } catch (error) {
      failedOperators += 1;
      if (error instanceof OperatorWorkFailed && error.isCutShort) {
        unfinishedOperatorIds.push(operatorId);
      }
      console.error(`${description} failed for an Operator`, {
        operatorId,
        ...describeErrorForLog(error),
      });
    }
  }
  if (unfinishedOperatorIds.length > 0) {
    console.error(`${description} ran out of time`, { unreached: unfinishedOperatorIds.length });
  }
  return {
    operators: operatorIds.length,
    done,
    failedOperators,
    unreachedOperators: unfinishedOperatorIds.length,
    unfinishedOperatorIds,
  };
}
