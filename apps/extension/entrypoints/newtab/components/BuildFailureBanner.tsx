import type { BuildFailure } from "@/lib/storage";
import { btn } from "./ui";

export function BuildFailureBanner({
  failure,
  onRetry,
  onDismiss,
}: {
  failure: BuildFailure;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const when = new Date(failure.at);
  const whenLabel = Number.isNaN(when.getTime()) ? "" : when.toLocaleString();
  const count = failure.retryNumber ? " (" + failure.retryNumber + "/" + (failure.layout ? 1 : 3) + ")" : "";
  const headline = failure.configuration
    ? "Check your API settings. Automatic retries are paused."
    : failure.retryAt
      ? "Next attempt after " + new Date(failure.retryAt).toLocaleTimeString() + count + "."
      : "";
  return (
    <div className={"failure-banner" + (failure.needsAttention ? " needs-attention" : "")} role="alert">
      <div className="failure-banner-text">
        <strong>
          {failure.layout
            ? "Simple edition available."
            : failure.needsAttention
              ? "Homepage build failed."
              : "Build paused."}
        </strong>
        {headline ? " " + headline : null}
        <span className="failure-banner-detail">{failure.message}</span>
        {whenLabel ? <span className="failure-banner-time">{whenLabel}</span> : null}
      </div>
      <div className="failure-banner-actions">
        <button style={btn} onClick={onRetry}>
          {failure.configuration ? "Settings" : "Retry now"}
        </button>
        <button className="failure-banner-dismiss" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
