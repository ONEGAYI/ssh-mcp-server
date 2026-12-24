import { loadWorkspaceConfig, WorkspaceConfig } from "../config/workspace.js";
import { SSHConnectionManager } from "./ssh-connection-manager.js";
import { RemoteAgentClient, type ExchangePhase } from "./remote-agent-client.js";
import { TaskRecord, TaskRequest, TaskService, TaskStartOptions } from "./task-service.js";

export interface WorkspaceRuntimeOptions {
  /** Use a non-singleton SSH manager (plugin-global MCP with multiple bindings). */
  isolated?: boolean;
}

export interface WorkspaceRuntime {
  config: WorkspaceConfig;
  ssh: SSHConnectionManager;
  remote: RemoteAgentClient;
  tasks: TaskService;
  start(request: TaskRequest, options?: TaskStartOptions): Promise<TaskRecord>;
  close(): void;
}

export async function createWorkspaceRuntime(profile: string | WorkspaceConfig, options: WorkspaceRuntimeOptions = {}): Promise<WorkspaceRuntime> {
  const config = typeof profile === "string" ? await loadWorkspaceConfig(profile) : profile;
  return createConfiguredWorkspaceRuntime(config, options);
}

/** No I/O between selecting the configuration generation and acquiring it. */
export function createConfiguredWorkspaceRuntime(config: WorkspaceConfig, options: WorkspaceRuntimeOptions): WorkspaceRuntime {
  const ssh = options.isolated ? SSHConnectionManager.createIsolated() : SSHConnectionManager.getInstance();
  ssh.setConfig(config.sshConfigs, config.connectionName);
  const remote = new RemoteAgentClient(ssh, config);
  const tasks = new TaskService({ call<T>(action: string, request: Record<string, unknown>, options?: { beforeSend?: () => void; onPhase?: (phase: ExchangePhase) => void; taskSession?: boolean }) {
    // Both entries carry a command: task_register (v2 creation) and the legacy
    // start replay (validation only; creation is refused remotely).
    if (action === "task_register" || action === "start") ssh.assertCommandAllowed(request.command as string, config.connectionName);
    return remote.call<T>(action, request, options);
  } }, config.localStateDir, config.identity);
  return { config, ssh, remote, tasks,
    start(request: TaskRequest, options?: TaskStartOptions) {
      ssh.assertCommandAllowed(request.command, config.connectionName);
      return tasks.start(request, options);
    },
    close() { ssh.disconnect(); },
  };
}
