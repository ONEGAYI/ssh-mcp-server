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
        ...(timedOut === true && { nextAction: "Do not poll. Continue other work or report progress; resume later by jobId." }),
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
