import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { TaskService } from '../../build/services/task-service.js';
import { fakeRemote } from './wait-service-observation.mjs';

/** Observation fixture extended with the remote output exchange needed by TaskService.wait. */
export function taskRemote() {
  const remote = fakeRemote();
  const streams = new Map();
  remote.setOutput = (jobId, output = {}) => {
    streams.set(jobId, {
      stdout: Buffer.from(output.stdout ?? ''),
      stderr: Buffer.from(output.stderr ?? ''),
    });
  };
  remote.streams = streams;
  const baseCall = remote.call.bind(remote);
  remote.call = async (action, request) => {
    if (action === 'output') {
      remote.calls.push({ action, request: JSON.parse(JSON.stringify(request)) });
      const task = remote.tasks.get(request.jobId);
      if (!task) {
        throw Object.assign(new Error('No local or remote registration'), { code: 'JOB_NOT_FOUND' });
      }
      if (task.error) throw task.error;
      if (!streams.has(request.jobId)) {
        streams.set(request.jobId, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      }
      const buffers = streams.get(request.jobId);
      const chunk = (buffer, offset) => {
        if (request.tail) {
          const data = buffer.length > 0 ? buffer.subarray(buffer.length - 1) : Buffer.alloc(0);
          return { data: data.toString('base64'), nextOffset: buffer.length, hasMore: false };
        }
        const max = request.maxBytes ?? 32768;
        const slice = buffer.subarray(offset, Math.min(buffer.length, offset + max));
        return {
          data: slice.toString('base64'),
          nextOffset: offset + slice.length,
          hasMore: offset + slice.length < buffer.length,
        };
      };
      const terminal = ['exited', 'cancelled', 'interrupted'].includes(task.state);
      return {
        jobId: request.jobId,
        state: task.state,
        terminal,
        stdout: chunk(buffers.stdout, request.stdoutOffset ?? 0),
        stderr: chunk(buffers.stderr, request.stderrOffset ?? 0),
      };
    }
    if (action === 'task_register') {
      const result = await baseCall(action, request);
      remote.setOutput(result.jobId);
      return result;
    }
    return baseCall(action, request);
  };
  return remote;
}

export async function taskRuntimeFactory(remote) {
  const tracker = { created: [], closed: 0 };
  const createRuntime = async profilePath => {
    tracker.created.push(profilePath);
    const config = await loadWorkspaceConfig(profilePath);
    const tasks = new TaskService({ call: (action, request) => remote.call(action, request) },
      config.localStateDir, config.identity);
    return {
      config,
      tasks,
      start(request) { return tasks.start(request); },
      close() { tracker.closed++; },
    };
  };
  return { createRuntime, tracker };
}

export function observationSettings(overrides = {}) {
  return {
    pollIntervalMs: 10,
    inboxScanIntervalMs: 15,
    retryBaseMs: 15,
    retryMaxMs: 60,
    deliveryWindowMs: 60000,
    ...overrides,
  };
}
