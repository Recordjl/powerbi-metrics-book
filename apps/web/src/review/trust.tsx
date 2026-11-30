import { Check, TriangleAlert } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import type { Me } from "../api/me";
import { useDemo } from "../shell/demo";
import { Button } from "../admin/layout/ui";
import { CALCULATION_CHANGED } from "../catalog/trust";
import { formatTime } from "../shell/time";
import { CheckMessage } from "./check-message";
import { mayCurate, TRUST_WORDS } from "./format";
import { approve, checksQuery, type Metric, metricQuery } from "./queries";

/** The trust state in words and as the api names it, with who set it and when. */
export function TrustState({ metric }: { metric: Metric }) {
  const { trust_state, verified_by_name, verified_at, calculation_changed } =
    metric;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui text-ink-2">
      {calculation_changed ? (
        <span className="inline-flex items-center gap-1 font-medium text-ink">
          <TriangleAlert
            size={13}
            className="text-icon-amber"
            aria-hidden="true"
          />
          {CALCULATION_CHANGED}
        </span>
      ) : (
        <span
          className={`inline-flex items-center gap-1 font-medium ${trust_state === "human_verified" ? "text-accent" : trust_state === "draft" ? "text-ink-3" : "text-ink-2"}`}
        >
          {trust_state === "human_verified" && (
            <Check size={13} aria-hidden="true" />
          )}
          {TRUST_WORDS[trust_state]}
        </span>
      )}
      <span className="sr-only">{trust_state}</span>
      {verified_by_name !== null && verified_at !== null && (
        <span>
          {verified_by_name},{" "}
          <time dateTime={verified_at}>{formatTime(verified_at)}</time>
        </span>
      )}
    </p>
  );
}

/**
 * The one place `human_verified` is set, from a browser session. Off while a
 * check fails, with each failing check's sentence; absent for a person whose
 * role may not approve, and after an approval whose calculations are current.
 */
export function Approve({ metric, me }: { metric: Metric; me: Me }) {
  const queryClient = useQueryClient();
  const calculationChanged = metric.calculation_changed;
  const approving = useMutation({
    mutationFn: () =>
      approve(
        metric.name,
        calculationChanged ? metric.calculation_review_token : undefined,
      ),
    onSuccess: async (approved) => {
      queryClient.setQueryData(metricQuery(metric.name).queryKey, approved);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["metric", metric.name] }),
        queryClient.invalidateQueries({ queryKey: ["catalog", "metrics"] }),
        queryClient.invalidateQueries({ queryKey: ["catalog", "search"] }),
        queryClient.invalidateQueries({ queryKey: ["catalog", "term"] }),
      ]);
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409) {
        await queryClient.invalidateQueries({
          queryKey: metricQuery(metric.name).queryKey,
        });
      }
    },
  });
  const demo = useDemo();
  const shown =
    !demo &&
    mayCurate(me) &&
    (metric.trust_state !== "human_verified" || calculationChanged);
  const all = useQuery({ ...checksQuery(metric.name), enabled: shown });
  if (!shown) return null;
  const failing =
    all.data === undefined || all.isError
      ? metric.failing_checks
      : all.data.filter((check) => !check.passed);
  const action = calculationChanged ? "Confirm review" : "Approve";
  return (
    <section
      aria-labelledby="approve-heading"
      className="flex flex-col items-start gap-3 rounded border border-line bg-surface p-4"
    >
      <h2 id="approve-heading" className="text-heading font-semibold text-ink">
        {calculationChanged
          ? "Confirm the calculation review"
          : "Approve this metric"}
      </h2>
      <p className="text-ui text-ink-2">
        {calculationChanged
          ? "Confirm once the current calculations match this metric's definition."
          : "Agents will treat this metric as checked by a person."}
      </p>
      {failing.length > 0 && (
        <div className="text-ui text-ink-2">
          <p>Resolve these checks to continue.</p>
          <ul className="mt-1 flex list-disc flex-col gap-2 pl-5">
            {failing.map(({ check, rule, message, other_labels }) => (
              <li key={`${check}:${rule}`}>
                <CheckMessage
                  message={message}
                  rule={rule}
                  otherLabels={other_labels}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
      <Button
        primary
        disabled={
          failing.length > 0 ||
          approving.isPending ||
          (calculationChanged && !metric.calculation_review_token)
        }
        onClick={() => {
          approving.mutate();
        }}
      >
        {approving.isPending ? "Saving" : action}
      </Button>
      {approving.error !== null && (
        <p role="alert" className="text-ui text-ink">
          {approving.error.message}
        </p>
      )}
    </section>
  );
}
