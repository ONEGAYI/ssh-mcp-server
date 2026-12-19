// A separate stdio process per host. Substitute only trusted host identity
// and the SSH boundary (fake-transfer-remote preload).
import { registerPluginWorkspaceTools, runPluginWorkspaceServer } from '../../build/core/plugin-workspace-server.js';
import { discoverWorkspaceBindings } from '../../build/services/plugin-bindings.js';
import { loadWorkspaceConfig } from '../../build/config/workspace.js';
import { taskOriginFor } from '../../build/services/task-origin.js';

const [host, root, home, sessionId] = process.argv.slice(2);
await runPluginWorkspaceServer(server => registerPluginWorkspaceTools(server, {
  hostSession: true,
  resolveSessionId: () => sessionId,
  discoverBindings: () => discoverWorkspaceBindings(root, host),
  loadBindingConfig: binding => loadWorkspaceConfig(binding.profilePath, host, host === 'codex' ? 'plugin' : undefined),
  resolveOrigin: config => taskOriginFor(config, host, home),
}));
