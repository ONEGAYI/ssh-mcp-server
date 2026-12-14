// Preload wrapper for the hosted-transfer integration tests. All protocol and
// state-fault behavior lives in the shared filesystem fake; the service host
// inherits process.execArgv (and thus this preload) from the CLI ensure call.
import { installTransferFixturePreload } from './fake-transfer-remote.mjs';

await installTransferFixturePreload(process.env.SSH_MCP_BACKGROUND_FIXTURE);
