import { CodePanel } from "./code-panel";
import type { Metric } from "./queries";

export function CalculationChanges({ metric }: { metric: Metric }) {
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
          <div className="grid gap-3 px-3 pb-3 xl:grid-cols-2">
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
