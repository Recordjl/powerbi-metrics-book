import { CodePanel } from "./code-panel";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../admin/layout/ui";
import { metricQuery, readMetricPart, type Metric } from "./queries";

export function CalculationChanges({ metric }: { metric: Metric }) {
  const client = useQueryClient();
  const next = useMutation({
    mutationFn: (cursor: string) => readMetricPart(metric.name, cursor),
    onSuccess: (updated) =>
      client.setQueryData(metricQuery(metric.name).queryKey, updated),
    onError: () =>
      client.invalidateQueries({ queryKey: metricQuery(metric.name).queryKey }),
  });
  if (!metric.calculation_changed) return null;
  return (
    <section
      aria-labelledby="calculation-changes-heading"
      className="flex min-w-0 flex-col gap-3"
    >
      <h2
        id="calculation-changes-heading"
        className="text-heading font-semibold"
      >
        Calculation changes
      </h2>
      {metric.calculation_part !== undefined && (
        <p className="text-ui text-ink-2">
          DAX part {metric.calculation_part} of {metric.calculation_parts}
        </p>
      )}
      {metric.calculation_more_changes && (
        <p className="text-ui text-ink-2">This metric has more comparisons.</p>
      )}
      {metric.calculation_changes.length === 0 && (
        <p className="text-ui text-ink-2">
          The DAX comparison is unavailable with your model access.
        </p>
      )}
      {metric.calculation_changes.map((change, index) => (
        <details
          key={`${change.dataset_id}:${change.measure_name}:${String(index)}`}
          open={metric.calculation_changes.length === 1}
          className="min-w-0 rounded border border-line"
        >
          <summary className="cursor-pointer p-3 text-ui break-words text-ink">
            <span className="font-medium">{change.measure_name}</span>
            <span className="ml-2 text-ink-2">{change.dataset_name}</span>
          </summary>
          <div className="grid gap-3 px-3 pb-3 xl:grid-cols-2 [&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere">
            <Expression
              heading="At last review"
              label={`reviewed DAX for ${change.measure_name}`}
              value={change.reviewed_expression}
            />
            <Expression
              heading="Current"
              label={`current DAX for ${change.measure_name}`}
              value={change.current_expression}
            />
          </div>
        </details>
      ))}
      {metric.calculation_next_cursor && (
        <Button
          disabled={next.isPending}
          onClick={() => {
            if (metric.calculation_next_cursor)
              next.mutate(metric.calculation_next_cursor);
          }}
        >
          {metric.calculation_review_token
            ? "See next comparisons"
            : "Read next DAX part"}
        </Button>
      )}
      {next.error && (
        <p role="alert" className="text-ui text-ink">
          {next.error.message}
        </p>
      )}
    </section>
  );
}

function Expression({
  heading,
  label,
  value,
}: {
  heading: string;
  label: string;
  value: string | null;
}) {
  return (
    <div className="min-w-0">
      {value === null ? (
        <p className="rounded border border-line bg-raised p-3 text-ui text-ink-2">
          {heading}: DAX unavailable
        </p>
      ) : (
        <CodePanel heading={heading} label={label} code={value} />
      )}
    </div>
  );
}
