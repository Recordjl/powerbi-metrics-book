import { Check, TriangleAlert } from "lucide-react";

export const CALCULATION_CHANGED = "Calculation changed since review";

export function Trust({
  state,
  calculationChanged,
}: {
  state: "draft" | "agent_verified" | "human_verified";
  calculationChanged?: boolean | null;
}) {
  if (calculationChanged)
    return (
      <span className="text-meta font-medium text-ink">
        <TriangleAlert
          size={13}
          className="mr-1 inline text-icon-amber"
          aria-hidden="true"
        />
        {CALCULATION_CHANGED}
      </span>
    );
  return (
    <span
      className={`text-meta ${state === "human_verified" ? "text-accent" : state === "draft" ? "text-ink-3" : "text-ink-2"}`}
    >
      {state === "human_verified" && (
        <Check size={13} className="mr-1 inline" aria-hidden="true" />
      )}
      {state === "human_verified"
        ? "Approved by a person"
        : state === "agent_verified"
          ? "Checked by an agent"
          : "Draft"}
    </span>
  );
}
