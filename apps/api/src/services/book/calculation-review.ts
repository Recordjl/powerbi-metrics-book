import { createHash } from "node:crypto";
import {
  and,
  asc,
  DrizzleQueryError,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { Db } from "../../context.js";
import * as dax from "../../dax/index.js";
import {
  metric,
  metricCalculation as calculation,
  metricVariant,
} from "../../db/schema/book.js";
import {
  powerbiDataset,
  powerbiMeasure,
  powerbiTable,
} from "../../db/schema/mirror.js";
import { ServiceError } from "../../errors.js";
import { unlessPii } from "../mirror/read.js";
import { piiMeasure, piiMeasureNamed } from "../pii/rules.js";

type Calculation = typeof calculation.$inferSelect;
type Filing = { metric_id: string; variant_id: string; measure_id: string };
type Source = {
  id: string;
  name: string;
  table: string;
  expression: string | null;
};

const variantMeasure = eq(metricVariant.measure_id, powerbiMeasure.id);
const measureDataset = eq(powerbiMeasure.dataset_id, powerbiDataset.id);
const sameFiling = and(
  eq(calculation.variant_id, metricVariant.id),
  eq(calculation.metric_id, metricVariant.metric_id),
);

/** Resolve only the dependency trees of reviewed variants, sharing parsed DAX
 * between them. Visiting a measure once per tree also bounds cycles and diamonds. */
async function sourcesIn(db: Db, datasetId: string) {
  const rows = await db
    .select({
      id: powerbiMeasure.id,
      name: powerbiMeasure.name,
      expression: powerbiMeasure.expression,
      table: powerbiTable.name,
    })
    .from(powerbiMeasure)
    .innerJoin(powerbiTable, eq(powerbiTable.id, powerbiMeasure.table_id))
    .where(
      and(
        eq(powerbiMeasure.dataset_id, datasetId),
        isNull(powerbiMeasure.removed_at),
      ),
    );
  const names = dax.measureMap(rows);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const refs = new Map<string, Source[]>();
  function dependencies(source: Source): Source[] {
    const known = refs.get(source.id);
    if (known) return known;
    let referenced: string[] = [];
    if (
      source.expression !== null &&
      dax.tooLongToRead(source.expression) === null
    ) {
      try {
        referenced = dax.referencedMeasures(source.expression, names);
      } catch (error) {
        if (!(error instanceof dax.DaxSyntaxError)) throw error;
      }
    }
    const result = referenced.flatMap((name) => {
      const id = names.get(name.toLowerCase())?.id;
      const row = id === undefined ? undefined : byId.get(id);
      return row === undefined ? [] : [row];
    });
    refs.set(source.id, result);
    return result;
  }
  return (root: string) => {
    const found = new Map<string, Source>();
    const first = byId.get(root);
    if (first) found.set(root, first);
    for (const source of found.values()) {
      for (const used of dependencies(source)) found.set(used.id, used);
    }
    return found;
  };
}

function canonical(expression: string | null) {
  if (expression === null || dax.tooLongToRead(expression) !== null)
    return expression;
  try {
    return dax.normalize(expression);
  } catch (error) {
    if (!(error instanceof dax.DaxSyntaxError)) throw error;
    return expression;
  }
}

function state(
  filing: Filing,
  sourceId: string,
  current: Source | undefined,
  reviewed?: Calculation,
): Calculation {
  const current_name = current?.name ?? null;
  const current_table = current?.table ?? null;
  const current_expression = current?.expression ?? null;
  const reviewed_name = reviewed?.reviewed_name ?? null;
  const reviewed_table = reviewed?.reviewed_table ?? null;
  const reviewed_expression = reviewed?.reviewed_expression ?? null;
  return {
    metric_id: filing.metric_id,
    variant_id: filing.variant_id,
    source_id: sourceId,
    reviewed_name,
    reviewed_table,
    reviewed_expression,
    current_name,
    current_table,
    current_expression,
    changed:
      (current_name === null) !== (reviewed_name === null) ||
      (current_expression !== reviewed_expression &&
        canonical(current_expression) !== canonical(reviewed_expression)),
  };
}

const baseline = (row: Calculation): Calculation => ({
  ...row,
  reviewed_name: row.current_name,
  reviewed_table: row.current_table,
  reviewed_expression: row.current_expression,
  changed: false,
});

async function writeRows(db: Db, rows: Calculation[]) {
  for (let at = 0; at < rows.length; at += 500) {
    await db
      .insert(calculation)
      .values(rows.slice(at, at + 500))
      .onConflictDoUpdate({
        target: [calculation.variant_id, calculation.source_id],
        set: {
          metric_id: sql`excluded.metric_id`,
          reviewed_name: sql`excluded.reviewed_name`,
          reviewed_table: sql`excluded.reviewed_table`,
          reviewed_expression: sql`excluded.reviewed_expression`,
          current_name: sql`excluded.current_name`,
          current_table: sql`excluded.current_table`,
          current_expression: sql`excluded.current_expression`,
          changed: sql`excluded.changed`,
        },
      });
  }
}

async function initialize(db: Db, datasetId: string, filings: Filing[]) {
  if (!filings.length) return;
  const tree = await sourcesIn(db, datasetId);
  for (const filing of filings) {
    // A mapping explicitly moved to a different metric starts a new review history.
    await db
      .delete(calculation)
      .where(
        and(
          eq(calculation.variant_id, filing.variant_id),
          ne(calculation.metric_id, filing.metric_id),
        ),
      );
    const rows = Array.from(tree(filing.measure_id).values(), (source) =>
      baseline(state(filing, source.id, source)),
    );
    await writeRows(db, rows);
  }
}

const filingColumns = {
  variant_id: metricVariant.id,
  measure_id: metricVariant.measure_id,
  metric_id: metricVariant.metric_id,
};
const hasBaseline = (db: Db) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(calculation)
      .where(sameFiling),
  );

/** Called before replacing a successful scan's mirror. This gives pre-upgrade
 * and newly curated mappings the last available DAX as a starting point. */
export async function initializeCalculationReviews(db: Db, datasetId: string) {
  const filings = await db
    .select(filingColumns)
    .from(metricVariant)
    .innerJoin(metric, eq(metric.id, metricVariant.metric_id))
    .innerJoin(powerbiMeasure, variantMeasure)
    .where(
      and(
        eq(powerbiMeasure.dataset_id, datasetId),
        isNull(powerbiMeasure.removed_at),
        or(
          isNotNull(metric.touched_at),
          ne(metric.trust_state, "draft"),
          eq(metricVariant.assigned_by, "curator"),
        ),
        not(hasBaseline(db)),
      ),
    );
  await initialize(db, datasetId, filings);
}

/** The scan owns the dataset lock. Recompute against the reviewed version,
 * so repeated scans preserve the original DAX and a full revert clears the flag. */
export async function refreshCalculationReviews(db: Db, datasetId: string) {
  const rows = await db
    .select({ filing: filingColumns, row: calculation })
    .from(calculation)
    .innerJoin(metricVariant, sameFiling)
    .innerJoin(powerbiMeasure, variantMeasure)
    .where(eq(powerbiMeasure.dataset_id, datasetId));
  if (!rows.length) return;
  const tree = await sourcesIn(db, datasetId);
  const byVariant = Map.groupBy(rows, (item) => item.filing.variant_id);
  for (const items of byVariant.values()) {
    const first = items[0];
    if (!first) continue;
    const { filing } = first;
    const current = tree(filing.measure_id);
    const before = new Map(items.map(({ row }) => [row.source_id, row]));
    const removed: string[] = [];
    const changed: Calculation[] = [];
    for (const id of new Set([...before.keys(), ...current.keys()])) {
      const was = before.get(id);
      const source = current.get(id);
      if (was?.reviewed_name === null && source === undefined) {
        removed.push(id);
        continue;
      }
      if (
        was &&
        was.current_expression === (source?.expression ?? null) &&
        was.current_name === (source?.name ?? null) &&
        was.current_table === (source?.table ?? null)
      )
        continue;
      changed.push(state(filing, id, source, was));
    }
    if (removed.length)
      await db
        .delete(calculation)
        .where(
          and(
            eq(calculation.variant_id, filing.variant_id),
            inArray(calculation.source_id, removed),
          ),
        );
    await writeRows(db, changed);
  }
}

function visibleChanges(
  db: Db,
  metricId: string | SQLWrapper,
  allowed: SQL,
  hidesPii: boolean,
) {
  const visible = and(
    eq(calculation.metric_id, metricId),
    eq(calculation.changed, true),
    allowed,
    eq(powerbiDataset.enabled, true),
    isNull(powerbiDataset.removed_at),
    unlessPii(hidesPii),
    hidesPii
      ? not(
          inArray(
            calculation.source_id,
            db
              .select({ id: powerbiMeasure.id })
              .from(powerbiMeasure)
              .where(piiMeasure(powerbiMeasure)),
          ),
        )
      : undefined,
    hidesPii
      ? not(
          piiMeasureNamed(
            calculation.reviewed_table,
            calculation.reviewed_name,
          ),
        )
      : undefined,
    hidesPii
      ? not(
          piiMeasureNamed(calculation.current_table, calculation.current_name),
        )
      : undefined,
  );
  return db
    .select({
      variant_id: calculation.variant_id,
      source_id: calculation.source_id,
      dataset_id: powerbiDataset.id,
      dataset_name: powerbiDataset.name,
      measure_name: sql<string>`coalesce(${calculation.current_name}, ${calculation.reviewed_name})`,
      reviewed_expression: calculation.reviewed_expression,
      current_expression: calculation.current_expression,
    })
    .from(calculation)
    .innerJoin(metricVariant, sameFiling)
    .innerJoin(powerbiMeasure, variantMeasure)
    .innerJoin(powerbiDataset, measureDataset)
    .where(visible);
}

/** A correlated indexed probe, suitable for every row in a list or search. */
export function calculationChanged(
  db: Db,
  metricId: string | SQLWrapper,
  allowed: SQL,
  hidesPii: boolean,
): SQL<boolean> {
  return sql<boolean>`${exists(visibleChanges(db, metricId, allowed, hidesPii))}`;
}

async function reviewRows(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
) {
  const rows = await visibleChanges(db, metricId, allowed, hidesPii).orderBy(
    asc(calculation.variant_id),
    asc(calculation.source_id),
  );
  const token = createHash("sha256")
    .update(JSON.stringify([metricId, rows]))
    .digest("hex");
  return { rows, token };
}

export async function calculationReview(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
) {
  const { rows, token } = await reviewRows(db, metricId, allowed, hidesPii);
  const distinct = new Map(
    rows.map(
      ({
        source_id,
        dataset_id,
        dataset_name,
        measure_name,
        reviewed_expression,
        current_expression,
      }) => {
        const row = {
          dataset_id,
          dataset_name,
          measure_name,
          reviewed_expression,
          current_expression,
        };
        return [JSON.stringify([source_id, row]), row];
      },
    ),
  );
  return {
    calculation_changes: [...distinct.values()],
    calculation_review_token: token,
  };
}

/** Serialize the first snapshot and subsequent acknowledgments with the scan
 * that owns the dataset's mirror. An unrelated edit never clears a change. */
export async function startCalculationReview(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
) {
  const visible = and(
    eq(metricVariant.metric_id, metricId),
    allowed,
    eq(powerbiDataset.enabled, true),
    isNull(powerbiDataset.removed_at),
    unlessPii(hidesPii),
  );
  const filings = await db
    .select({ ...filingColumns, dataset_id: powerbiDataset.id })
    .from(metricVariant)
    .innerJoin(powerbiMeasure, variantMeasure)
    .innerJoin(powerbiDataset, measureDataset)
    .where(visible)
    .orderBy(asc(powerbiDataset.id))
    .for("share", { of: powerbiDataset, noWait: true })
    .catch((error: unknown) => {
      // A scanner can hold more than one dataset in a workspace transaction.
      // Waiting in the opposite order would deadlock that scan and this review.
      if (
        error instanceof DrizzleQueryError &&
        error.cause &&
        "code" in error.cause &&
        error.cause.code === "55P03"
      ) {
        throw new ServiceError(
          "conflict",
          "A dataset is being updated. Read the metric again before confirming its calculations.",
        );
      }
      throw error;
    });
  const missing = await db
    .select(filingColumns)
    .from(metricVariant)
    .where(
      and(
        inArray(
          metricVariant.id,
          filings.map((f) => f.variant_id),
        ),
        not(hasBaseline(db)),
      ),
    );
  const datasetOf = new Map(filings.map((f) => [f.variant_id, f.dataset_id]));
  for (const [datasetId, group] of Map.groupBy(missing, (f) =>
    datasetOf.get(f.variant_id),
  )) {
    if (datasetId !== undefined) await initialize(db, datasetId, group);
  }
}

/** Compare the exact visible changes the curator saw and acknowledge only those rows. */
export async function confirmCalculations(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
  expected?: string,
) {
  await startCalculationReview(db, metricId, allowed, hidesPii);
  const { rows, token } = await reviewRows(db, metricId, allowed, hidesPii);
  if ((rows.length > 0 || expected !== undefined) && token !== expected) {
    throw new ServiceError(
      "conflict",
      "The calculation review has changed. Read the metric again before confirming its calculations.",
    );
  }
  for (const [variantId, changes] of Map.groupBy(
    rows,
    (row) => row.variant_id,
  )) {
    const matches = and(
      eq(calculation.variant_id, variantId),
      inArray(
        calculation.source_id,
        changes.map((row) => row.source_id),
      ),
    );
    await db
      .delete(calculation)
      .where(and(matches, isNull(calculation.current_name)));
    await db
      .update(calculation)
      .set({
        reviewed_name: sql`${calculation.current_name}`,
        reviewed_table: sql`${calculation.current_table}`,
        reviewed_expression: sql`${calculation.current_expression}`,
        changed: false,
      })
      .where(matches);
  }
  return rows.length > 0;
}
