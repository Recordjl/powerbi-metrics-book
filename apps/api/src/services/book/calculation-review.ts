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

type Filing = { metric_id: string; variant_id: string; measure_id: string };
type Reading = { dependencies: string[]; fingerprint: string | null };

const variantMeasure = eq(metricVariant.measure_id, powerbiMeasure.id);
const measureDataset = eq(powerbiMeasure.dataset_id, powerbiDataset.id);
const sameFiling = and(
  eq(calculation.variant_id, metricVariant.id),
  eq(calculation.metric_id, metricVariant.metric_id),
);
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

/** Keep the dataset's name index, never its DAX. Read at most eight parseable
 * expressions at once; long expressions are fingerprinted inside Postgres.
 * Shared dependencies reuse compact readings up to the cache budget. */
async function sourceTrees(db: Db, datasetId: string) {
  const columns = {
    id: powerbiMeasure.id,
    name: powerbiMeasure.name,
    table: powerbiTable.name,
  };
  const rows = await db
    .select(columns)
    .from(powerbiMeasure)
    .innerJoin(powerbiTable, eq(powerbiTable.id, powerbiMeasure.table_id))
    .where(
      and(
        eq(powerbiMeasure.dataset_id, datasetId),
        isNull(powerbiMeasure.removed_at),
      ),
    );
  const names = dax.measureMap(rows);
  const live = new Set(rows.map((row) => row.id));
  const cache = new Map<string, Reading>();
  let cachedSize = 0;

  async function read(ids: string[]) {
    const result = new Map<string, Reading>();
    const expr = powerbiMeasure.expression;
    // The parser's limit is in UTF-16 code units. The SQL cut bounds what
    // crosses the wire, and tooLongToRead covers supplementary characters.
    const short = sql`length(${expr}) <= ${dax.MAX_DAX_CHARS}`;
    const measures = await db
      .select({
        id: powerbiMeasure.id,
        expression: sql<string | null>`case when ${short} then ${expr} end`,
        oversized: sql<
          string | null
        >`case when not (${short}) then encode(sha256(convert_to(${expr}, 'UTF8')), 'hex') end`,
      })
      .from(powerbiMeasure)
      .where(inArray(powerbiMeasure.id, ids));
    for (const { id, expression, oversized } of measures) {
      let normalized = expression;
      let dependencies: string[] = [];
      if (expression !== null && !dax.tooLongToRead(expression)) {
        try {
          dependencies = dax
            .referencedMeasures(expression, names)
            .flatMap((name) => {
              const dep = names.get(name.toLowerCase());
              return dep ? [dep.id] : [];
            });
          normalized = dax.normalize(expression);
        } catch (error) {
          if (!(error instanceof dax.DaxSyntaxError)) throw error;
        }
      }
      // Two hashes keep formatting out of the drift flag while binding a review
      // cursor to precisely the DAX it displays. Neither hash needs to be
      // recomputed for every mapping of a shared dependency on each read.
      const hash = (text: string) =>
        createHash("sha256").update(text).digest("hex");
      const raw = oversized ?? (expression === null ? null : hash(expression));
      const semantic =
        normalized === expression || normalized === null
          ? raw
          : hash(normalized);
      const fingerprint =
        semantic === null || raw === null ? null : `${semantic}:${raw}`;
      const value = { fingerprint, dependencies };
      result.set(id, value);
      const size = 1 + dependencies.length;
      if (cachedSize + size > 50_000) {
        cache.clear();
        cachedSize = 0;
      }
      if (size <= 50_000) {
        cache.set(id, value);
        cachedSize += size;
      }
    }
    return result;
  }
  return async (root: string) => {
    const found = new Map<string, string | null>();
    const pending = new Set(live.has(root) ? [root] : []);
    while (pending.size) {
      const ids: string[] = [];
      for (const id of pending) {
        ids.push(id);
        pending.delete(id);
        if (ids.length === 8) break;
      }
      const missing = ids.filter((id) => !cache.has(id));
      const readings = new Map(ids.map((id) => [id, cache.get(id)]));
      if (missing.length)
        for (const [id, value] of await read(missing)) readings.set(id, value);
      for (const [id, value] of readings) {
        if (!value) continue;
        found.set(id, value.fingerprint);
        for (const dep of value.dependencies)
          if (!found.has(dep) && !readings.has(dep)) pending.add(dep);
      }
    }
    return found;
  };
}

/** Write copies from the mirror inside Postgres. Only IDs and normalized
 * fingerprints cross the process boundary, including when many mappings
 * share the same long dependency. */
async function recordTree(
  db: Db,
  f: Filing,
  tree: Map<string, string | null>,
  initial: boolean,
) {
  const ids = [...tree.keys()];
  const input = sql`unnest(${sql.param(ids)}::uuid[], ${sql.param([...tree.values()])}::text[]) as input(id, fingerprint)`;
  if (initial) {
    await db
      .delete(calculation)
      .where(
        and(
          eq(calculation.variant_id, f.variant_id),
          ne(calculation.metric_id, f.metric_id),
        ),
      );
  }
  await db.execute(sql`
    insert into metric_calculation as c
      (metric_id, variant_id, source_id, reviewed_name, reviewed_table, reviewed_expression, reviewed_fingerprint,
       current_name, current_table, current_expression, current_fingerprint, changed)
    select ${f.metric_id}::uuid, ${f.variant_id}::uuid, m.id,
      case when ${initial} then m.name end, case when ${initial} then t.name end,
      case when ${initial} then m.expression end, case when ${initial} then input.fingerprint end,
      m.name, t.name, m.expression, input.fingerprint, not ${initial}
    from ${input}
    join powerbi_measure m on m.id = input.id
    join powerbi_table t on t.id = m.table_id
    on conflict (variant_id,source_id) do update set
      current_name = excluded.current_name, current_table = excluded.current_table,
      current_expression = excluded.current_expression, current_fingerprint = excluded.current_fingerprint,
      changed = c.reviewed_name is null or split_part(c.reviewed_fingerprint, ':', 1)
        is distinct from split_part(excluded.current_fingerprint, ':', 1)
    where (c.current_name, c.current_table, c.current_expression)
      is distinct from (excluded.current_name, excluded.current_table, excluded.current_expression)
  `);
  if (initial) return;
  const absent = and(
    eq(calculation.variant_id, f.variant_id),
    sql`not (${calculation.source_id} = any(${sql.param(ids)}::uuid[]))`,
  );
  // A confirmed absent root keeps a row; it is the reviewed state against
  // which a later scan must compare its return.
  await db
    .delete(calculation)
    .where(
      and(
        absent,
        isNull(calculation.reviewed_name),
        ne(calculation.source_id, f.measure_id),
      ),
    );
  await db
    .update(calculation)
    .set({
      current_name: null,
      current_table: null,
      current_expression: null,
      current_fingerprint: null,
      changed: sql`${calculation.reviewed_name} is not null`,
    })
    .where(and(absent, isNotNull(calculation.current_name)));
}

async function initialize(db: Db, datasetId: string, filings: Filing[]) {
  if (!filings.length) return;
  const tree = await sourceTrees(db, datasetId);
  for (const filing of filings)
    await recordTree(db, filing, await tree(filing.measure_id), true);
}

/** Capture the last mirrored DAX before the scan changes it. */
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

export async function refreshCalculationReviews(db: Db, datasetId: string) {
  const filings = await db
    .select(filingColumns)
    .from(metricVariant)
    .innerJoin(powerbiMeasure, variantMeasure)
    .where(and(eq(powerbiMeasure.dataset_id, datasetId), hasBaseline(db)));
  if (!filings.length) return;
  const tree = await sourceTrees(db, datasetId);
  for (const filing of filings)
    await recordTree(db, filing, await tree(filing.measure_id), false);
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

const BATCH = 8;
const PART = 32768;
/** A group is the exact before/after pair for one source. A dependency reached
 * by a hundred filed variants has one comparison and one bounded DAX slice. */
const pair = sql`encode(sha256(convert_to(jsonb_build_array(c.reviewed_name,c.current_name,
  coalesce(split_part(c.reviewed_fingerprint, ':', 2), encode(sha256(convert_to(c.reviewed_expression,'UTF8')), 'hex')),
  coalesce(split_part(c.current_fingerprint, ':', 2), encode(sha256(convert_to(c.current_expression,'UTF8')), 'hex')))::text, 'UTF8')),'hex')`;

type Comparison = {
  source_id: string;
  version: string;
  membership: string;
  measure_name: string;
  dataset_name: string;
  dataset_id: string;
  parts: number;
  reviewed_expression: string | null;
  current_expression: string | null;
};

// An offset for a comparison group. A DAX part also carries the batch revision
// so a second scan cannot silently replace the first half of a formula.
function cursorPart(cursor?: string) {
  if (!cursor) return { start: 0, part: 0, revision: undefined };
  const match = /^(\d{1,9})\.(\d{1,5})(?:\.([a-f0-9]{64}))?$/.exec(cursor);
  if (!match || Number(match[2]) > 32767 || (Number(match[2]) > 0 && !match[3]))
    throw new ServiceError("invalid", "Invalid calculation review cursor.");
  return {
    start: Number(match[1]),
    part: Number(match[2]),
    revision: match[3],
  };
}

async function reviewBatch(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
  start: number,
  part: number,
  withText: boolean,
) {
  const visible = visibleChanges(db, metricId, allowed, hidesPii);
  const slice = (column: SQL) =>
    withText
      ? sql`substring(${column} from ${part * PART + 1}::integer for ${PART}::integer)`
      : sql`null::text`;
  const result = await db.execute<Comparison>(sql`
    with versions as (
      select c.variant_id,c.source_id,${pair} as version
      from (${visible}) visible join metric_calculation c using(variant_id,source_id)
    ), groups as (
      select source_id,version,min(variant_id::text)::uuid as representative,
        sum(hashtextextended(variant_id::text,0)::numeric)::text as membership
      from versions group by source_id,version order by source_id,version limit ${BATCH + 1} offset ${start}
    )
    select g.source_id, g.version, g.membership,
      coalesce(c.current_name,c.reviewed_name) as measure_name,
      d.name as dataset_name, d.id as dataset_id,
      greatest(1,ceil(greatest(length(c.reviewed_expression),length(c.current_expression))::numeric / ${PART})::integer) as parts,
      ${slice(sql`c.reviewed_expression`)} as reviewed_expression,
      ${slice(sql`c.current_expression`)} as current_expression
    from groups g join metric_calculation c on c.variant_id=g.representative and c.source_id=g.source_id
    join powerbi_measure m on m.id=g.source_id join powerbi_dataset d on d.id=m.dataset_id
    order by g.source_id,g.version`);
  const groups = result.rows.slice(0, BATCH);
  const maxParts = Math.max(1, ...groups.map((r) => r.parts));
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        metricId,
        groups.map((r) => [
          r.source_id,
          r.version,
          r.membership,
          r.dataset_name,
        ]),
      ]),
    )
    .digest("hex");
  const token =
    String(start) +
    "." +
    createHash("sha256")
      .update("confirm:" + revision)
      .digest("hex");
  return {
    groups,
    more: result.rows.length > BATCH,
    maxParts,
    revision,
    token,
  };
}

export async function calculationReview(
  db: Db,
  metricId: string,
  allowed: SQL,
  hidesPii: boolean,
  options: { summary?: boolean; cursor?: string } = {},
) {
  if (options.summary) {
    const [row] = await db
      .select({ changed: calculationChanged(db, metricId, allowed, hidesPii) })
      .from(metric)
      .where(eq(metric.id, metricId));
    return {
      calculation_changed: row?.changed ?? false,
      calculation_changes: [],
      calculation_review_token: "",
    };
  }
  const { start, part, revision } = cursorPart(options.cursor);
  const batch = await reviewBatch(
    db,
    metricId,
    allowed,
    hidesPii,
    start,
    part,
    true,
  );
  if (
    (start > 0 && batch.groups.length === 0) ||
    (revision && revision !== batch.revision) ||
    part >= batch.maxParts
  )
    throw staleReview();
  const next = part + 1 < batch.maxParts;
  return {
    calculation_changed: batch.groups.length > 0,
    calculation_changes: batch.groups.map(
      ({
        dataset_id,
        dataset_name,
        measure_name,
        reviewed_expression,
        current_expression,
      }) => ({
        dataset_id,
        dataset_name,
        measure_name,
        reviewed_expression,
        current_expression,
      }),
    ),
    calculation_review_token: next ? "" : batch.token,
    ...(next
      ? { calculation_next_cursor: [start, part + 1, batch.revision].join(".") }
      : batch.more
        ? { calculation_next_cursor: String(start + BATCH) + ".0" }
        : {}),
    ...(batch.maxParts > 1
      ? { calculation_part: part + 1, calculation_parts: batch.maxParts }
      : {}),
    ...(batch.more ? { calculation_more_changes: true } : {}),
  };
}

const staleReview = () =>
  new ServiceError(
    "conflict",
    "The calculation review has changed. Read the metric again before confirming its calculations.",
  );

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
        sql`${metricVariant.id} = any(${sql.param(filings.map((f) => f.variant_id))}::uuid[])`,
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
  const encoded =
    expected === undefined
      ? undefined
      : /^(\d{1,9})\.[a-f0-9]{64}$/.exec(expected);
  if (expected !== undefined && !encoded) throw staleReview();
  const start = Number(encoded?.[1] ?? 0);
  const batch = await reviewBatch(
    db,
    metricId,
    allowed,
    hidesPii,
    start,
    0,
    false,
  );
  if (
    (batch.groups.length || expected !== undefined) &&
    batch.token !== expected
  )
    throw staleReview();
  if (!batch.groups.length) {
    if (start > 0) throw staleReview();
    return "unchanged";
  }
  const visible = visibleChanges(db, metricId, allowed, hidesPii);
  const groups = batch.groups.map(({ source_id, version }) => ({
    source_id,
    version,
  }));
  const matches = sql`with matched as materialized (
    select c.variant_id,c.source_id,v.measure_id
    from (${visible}) a join metric_calculation c using(variant_id,source_id)
    join metric_variant v on v.id=c.variant_id
    join jsonb_to_recordset(${JSON.stringify(groups)}::jsonb) as g(source_id uuid,version text)
      on g.source_id=c.source_id and g.version=${pair}
  )`;
  // Retain confirmed absent roots. Other departed dependencies have finished
  // their review and no longer belong to the reviewed tree.
  await db.execute(sql`${matches}, cleared as (
    delete from metric_calculation c using matched m where c.variant_id=m.variant_id and c.source_id=m.source_id
      and c.current_name is null and c.source_id <> m.measure_id
    )
    update metric_calculation c set reviewed_name=c.current_name,reviewed_table=c.current_table,
      reviewed_expression=c.current_expression,reviewed_fingerprint=c.current_fingerprint,changed=false
    from matched m where c.variant_id=m.variant_id and c.source_id=m.source_id
      and (c.current_name is not null or c.source_id=m.measure_id)`);
  return batch.more || start > 0 ? "partial" : "complete";
}
