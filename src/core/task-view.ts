import type { TaskOrigin } from "../services/task-origin.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function taskSummary(task: unknown) {
  if (!isRecord(task)) return task;
  const {
    schemaVersion, protocol, requestHash, workerPid, workerIdentity, pid, processIdentity,
    registeredAt, createdAt, startedAt, completedAt, eventId, ...outcome
  } = task;
  return outcome;
}

/** Observation, host wake eligibility and consumption are distinct facts. */
export function startReceipt(jobId: string, binding: string, host: TaskOrigin["host"] | undefined,
  observing: boolean, codexWakeEligible: boolean | undefined, registration: Record<string, unknown>) {
  const receipt = { jobId, state: "starting", binding, observing };
  if (observing) {
    const wake = host === "zcode" ? "if_granted_idle"
      : codexWakeEligible === true ? "opted_in" : codexWakeEligible === false ? "passive" : "unconfirmed";
    return { ...receipt, wake, nextAction: "work_or_yield" };
  }
  const { registrationId, path, ...summary } = registration;
  const status = isRecord(summary.service) ? summary.service.status : undefined;
  if (status === "existing-event") return {
    ...receipt, registration: summary, nextAction: "inspect_result",
    warning: "Result available. Check remote_status and remote_output, then remote_ack after handling.",
  };
  if (status === "acknowledged") return { ...receipt, registration: summary, nextAction: "already_handled" };

  const note = registration.status === "failed" ? "Task started; local observation registration failed."
    : host === "zcode" ? "Recorded. On turn end the Stop hook can retry handoff."
    : "Recorded. This thread's next prompt can retry handoff.";
  return { ...receipt, registration: summary, wake: "unconfirmed", nextAction: "work_or_yield",
    warning: note + " Do not poll or sleep. Recover later with remote_status by original jobId; do not restart." };
}

/** Only the v5 wire view. Keep the full record for ownership, observation and acknowledgement. */
export function taskView(name: string, value: unknown): unknown {
  if (!isRecord(value)) return value;
  switch (name) {
    case "remote_status":
    case "remote_cancel":
      return taskSummary(value);
    case "remote_wait": {
      // Snapshot offsets are log sizes, not cursors for bytes the caller has consumed.
      const { task, timedOut, stdoutOffset, stderrOffset, ...rest } = value;
      return {
        ...rest, task: taskSummary(task), timedOut,
        ...(timedOut === true && { nextAction: "Do not poll or sleep. Continue other work or yield; resume later by jobId." }),
      };
    }
    case "remote_pending": {
      const { tasks, nextOffset, registryIssueCount, ...rest } = value;
      if (!Array.isArray(tasks)) return value;
      return {
        ...rest,
        tasks: tasks.map(({ eventId, deliveryStatus, ...row }) => row),
        ...(nextOffset != null && { nextOffset }),
        ...(registryIssueCount !== 0 && { registryIssueCount }),
      };
    }
    default:
      return value;
  }
}
