#!/usr/bin/env node
// Optional manual entry; remote_setup uses the same integration implementation.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadWorkspaceConfig } from '../build/config/workspace.js';
import { migrateCodexProject } from '../build/services/codex-migration.js';
import { migrateZcodeProject, removeWorkspaceBinding, setupWorkspaceIntegration } from '../build/services/workspace-setup.js';

const { values } = parseArgs({ options: {
  workspace: { type: 'string' },
  apply: { type: 'boolean' },
  rollback: { type: 'boolean' },
  remove: { type: 'boolean' },
  'zcode-migration': { type: 'boolean' },
  'codex-migration': { type: 'boolean' },
  'binding-name': { type: 'string' },
  'local-root': { type: 'string' },
  revision: { type: 'string' },
  help: { type: 'boolean' },
} });

if (values.rollback && !values['codex-migration']) throw new Error('--rollback requires --codex-migration');
if (values['binding-name'] !== undefined && !values['codex-migration']) throw new Error('--binding-name requires --codex-migration');
if (values.help) {
  console.log('node scripts/setup-workspace.mjs --workspace <profile.json> [--apply]\n' +
    'Without --apply prints the proposed project integration; with --apply writes it atomically.\n' +
    'ZCode tools come from the plugin global MCP/hooks, so no project .zcode/config.json hook\n' +
    'or MCP entries are written; only binding/connection config and selected Codex/AGY files.\n\n' +
    'node scripts/setup-workspace.mjs --workspace <profile.json> --remove [--revision <token>]\n' +
    'Without --revision prints a removal preview including the current revision and pending work;\n' +
    'with --revision removes the binding locally (profile, generated connection file, old ZCode\n' +
    'MCP/hook entries, local state; never any SSH connection).\n\n' +
    'node scripts/setup-workspace.mjs --codex-migration --local-root <dir> [--binding-name <name>]\n' +
    'Default: read-only preview. Omit --binding-name for the unnamed binding.\n' +
    'After approval: --apply --revision <token> (run Codex plugin remote_bindings first).\n' +
    'Undo or recover: --rollback --revision <current preview token>.\n\n' +
    'node scripts/setup-workspace.mjs --zcode-migration --local-root <dir> [--apply --revision <token>]\n' +
    'Without --revision prints a migration preview for old project .zcode/config.json hook/MCP\n' +
    'entries (current revision, wouldRemove, conflicts/kept). With --revision (optionally with\n' +
    '--apply) removes only owned entries in one atomic write; empty containers, foreign entries,\n' +
    'profiles, task/state files, SSH config and Codex/AGY files stay untouched. Never uses SSH.');
} else if (values['codex-migration']) {
  if (!values['local-root'] || values['zcode-migration'] || values.remove || values.workspace !== undefined ||
      (values.apply && values.rollback)) {
    throw new Error('Use --codex-migration --local-root <dir> [--binding-name <name>] [--apply|--rollback --revision <token>]');
  }
  try {
    const migration = values.apply ? 'apply' : values.rollback ? 'rollback' : undefined;
    const outcome = await migrateCodexProject(values['local-root'], values['binding-name'], migration, values.revision);
    console.log(JSON.stringify(outcome, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ code: error?.code ?? 'SETUP_FAILED', message:
      ['CODEX_PLUGIN_REQUIRED', 'SETUP_CONFLICT', 'SETUP_REVISION_REQUIRED', 'SETUP_PENDING_OPERATIONS',
        'SETUP_ROLLBACK_INCOMPLETE'].includes(error?.code) ? error.message : 'Check the project path and Codex binding files.' }));
    process.exitCode = 1;
  }
} else if (values['zcode-migration']) {
  if (values.remove) throw new Error('--zcode-migration cannot be combined with --remove');
  if (values.workspace !== undefined) throw new Error('--zcode-migration uses --local-root, not --workspace');
  if (!values['local-root']) throw new Error('--local-root <dir> is required for --zcode-migration');
  if (values.revision === '') throw new Error('--revision must not be empty');
  if (values.apply && values.revision === undefined) throw new Error('--apply requires --revision from the migration preview');
  try {
    // Purely local: inspects/updates only the project .zcode/config.json.
    const result = await migrateZcodeProject(values['local-root'], values.revision);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ code: error?.code ?? 'SETUP_FAILED',
      message: error instanceof Error ? error.message : 'Migration failed; nothing else was touched.' }));
    process.exitCode = 1;
  }
} else if (values.remove) {
  if (!values.workspace) throw new Error('--workspace is required');
  if (values.apply) throw new Error('--remove cannot be combined with --apply');
  if (values.revision === '') throw new Error('--revision must not be empty');
  try {
    // Purely local: works with no MCP client, and never opens an SSH connection.
    const result = await removeWorkspaceBinding(resolve(values.workspace), values.revision);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ code: error?.code ?? 'SETUP_FAILED',
      message: error instanceof Error ? error.message : 'Removal failed; nothing else was touched.' }));
    process.exitCode = 1;
  }
} else {
  if (values.revision !== undefined) throw new Error('--revision only applies together with --remove or --zcode-migration');
  if (!values.workspace) throw new Error('--workspace is required');
  const profile = await loadWorkspaceConfig(resolve(values.workspace));
  console.log(JSON.stringify(await setupWorkspaceIntegration(profile, Boolean(values.apply)), null, 2));
}
