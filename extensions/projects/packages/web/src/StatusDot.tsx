import type { ThreadStatus } from "@t3-projects/contracts";

const TONE: Readonly<Record<ThreadStatus, string>> = {
  needs_you: "warning",
  ready: "info",
  working: "primary",
  done: "muted",
};

export const statusTone = (status: ThreadStatus) => TONE[status];

export function StatusDot({ status }: { readonly status: ThreadStatus }) {
  return <i className={`dot ${TONE[status]}${status === "working" ? " ring" : ""}`} />;
}
