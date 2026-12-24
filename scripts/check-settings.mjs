#!/usr/bin/env node
// Offline build gate: compare the menu to independent schema/default sources.
// No SSH, configuration files, user home, credentials or generated snapshots.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { checkSettingsInput, pluginInputSchema } from '../build/core/setup-server.js';
import { globalDefaults, globalPatchSchema } from '../build/config/inline-wait.js';
import { policyPatchSchema, resolvePolicy } from '../build/config/policy.js';
import { profileSchema, sessionStartDefaults, sessionStartSchema } from '../build/config/workspace.js';
import { canReset, categoryIds, settingsCatalog } from '../build/config/settings-catalog.js';

const schema = field => z.toJSONSchema(field, { io: 'input' });
function leaves(field, prefix = '', result = new Map()) {
  if (field.type === 'object' && field.properties) {
    for (const [name, child] of Object.entries(field.properties)) {
      leaves(child, prefix ? prefix + '.' + name : name, result);
    }
  } else result.set(prefix, field);
  return result;
}
const valueAt = (obj, path) => path.split('.').reduce((node, key) => node?.[key], obj);
const selectors = new Set(['action', 'revision', 'category', 'migration', 'setting']);
// This finite set has no generic reset: IDs are immutable, membership is a
// complete list, and a local authorization cannot be written by the agent.
const special = new Set(['workspaceId', 'bindingName', 'localRoot', 'remoteRoot', 'localStateDir', 'remoteStateDir',
  'sshConfigFile', 'connectionName', 'host', 'port', 'username', 'privateKey', 'sshAgent', 'clients', 'codexIntegration']);

const storedOnly = new Set(['policy.limits.remoteWorkspaceBytes', 'policy.retention.readTokenMs', 'policy.search.pageSizeBytes']);

export function validateCatalog(host, rows) {
  const seen = new Map();
  for (const row of rows) {
    assert.ok(!seen.has(row.key), 'duplicate setting: ' + row.key);
    assert.ok(row.label?.trim() && row.scope, 'missing label/scope: ' + row.key);
    seen.set(row.key, row);
  }
  const fields = leaves(schema(profileSchema));
  const inputs = leaves(schema(z.object(pluginInputSchema)));
  for (const [key, spec] of inputs) {
    if (!selectors.has(key) && !key.startsWith('global.') && !fields.has(key)) fields.set(key, spec);
  }
  const defaults = { policy: resolvePolicy(undefined, 'plugin'), sessionStart: sessionStartDefaults,
    directoryScope: 'restricted', pythonPath: profileSchema.shape.pythonPath.parse(undefined) };
  const globals = leaves(schema(globalPatchSchema));
  assert.deepEqual([...globals.keys()].sort(), Object.keys(globalDefaults).sort(), 'global defaults');
  assert.deepEqual([...globals.keys()].sort(), Object.keys(schema(pluginInputSchema.global).properties).sort(), 'global input');
  const policies = leaves(schema(policyPatchSchema), 'policy');
  const sessions = leaves(schema(sessionStartSchema), 'sessionStart');
  function defaultKeys(values, prefix) {
    return Object.entries(values).flatMap(([key, value]) => {
      const path = prefix + '.' + key;
      return value && typeof value === 'object' && !Array.isArray(value) ? defaultKeys(value, path) : [path];
    });
  }
  // A new stored key, runtime default or write-only key must not slip
  // through just because it was missing from one of the other schemas.
  for (const [prefix, schemaLeaves, values] of [
    ['policy', policies, defaults.policy], ['sessionStart', sessions, defaults.sessionStart],
  ]) {
    const keys = [...schemaLeaves.keys()].sort();
    assert.deepEqual([...fields.keys()].filter(k => k.startsWith(prefix + '.')).sort(), keys, prefix + ' write schema');
    assert.deepEqual(defaultKeys(values, prefix).sort(), keys, prefix + ' effective defaults');
  }
  const check = (key, spec, scope, value) => {
    const row = seen.get(key);
    assert.ok(row, 'missing setting: ' + key);
    assert.equal(row.scope, scope, key);
    assert.ok(inputs.has(scope === 'global' ? 'global.' + key : key), 'missing update input: ' + key);
    assert.ok(canReset(key, scope), 'not resettable: ' + key);
    assert.notEqual(value, undefined, 'missing default: ' + key);
    assert.deepEqual(row.default, value, key);
    assert.equal(row.support, storedOnly.has(key) ? 'stored_only' : 'runtime', key);
    assert.ok(row.effect?.trim(), 'missing effect: ' + key);
    const suffix = scope === 'global' ? '_global' : '';
    for (const op of ['inspect', 'update', 'reset']) {
      assert.equal(row[op], op + suffix, key);
      assert.ok(pluginInputSchema.action.safeParse(row[op]).success, 'unknown action: ' + key);
    }
    const { $schema, description, ...bounds } = spec;
    assert.deepEqual(row.constraints, bounds, key);
    seen.delete(key);
  };
  for (const [key, field] of globals) check(key, field, 'global', globalDefaults[key]);
  for (const [key, field] of fields) {
    if (special.has(key)) continue;
    check(key, policies.get(key) ?? sessions.get(key) ?? field, 'binding', valueAt(defaults, key));
  }
  const manual = [...special, 'defaultLibrary', 'description', 'remove', host === 'codex' ? 'codexWake' : 'sessions.write'];
  for (const key of manual) {
    assert.ok(seen.get(key)?.access?.trim(), 'missing restricted/manual route: ' + key);
    assert.equal(seen.get(key).reset, undefined, 'unsafe reset: ' + key);
    seen.delete(key);
  }
  assert.deepEqual([...seen.keys()], [], 'settings not backed by a schema or an explicit manual route');
}

export async function validateSkill(base, text, host) {
  const header = /^---\r?\n([\s\S]+?)\r?\n---/.exec(text);
  assert.ok(header, 'missing setup frontmatter');
  const { name, description } = parse(header[1]);
  assert.equal(name, 'setup');
  assert.match(description, /哪些可以配置/);
  assert.match(description, /不用于/);
  assert.ok(text.split('\n').length < 500, 'keep the setup map below 500 lines');
  assert.match(text, /remote_setup.*catalog/);
  assert.match(text, /\]\(references\/settings\.md\)/);
  const refs = new Set(['settings', 'connections', 'workspace', 'session-context', 'migration', 'advanced']);
  if (host) refs.add(host === 'codex' ? 'codex-wake' : 'troubleshooting');
  for (const [, path] of text.matchAll(/\]\(([^)]+)\)/g)) {
    assert.match(path, /^references\/[a-z-]+\.md$/, 'unexpected skill link: ' + path);
    const body = await readFile(new URL(path, base), 'utf8');
    refs.delete(path.slice('references/'.length, -3));
    for (const [, script] of body.matchAll(/scripts\/([a-z-]+\.mjs)/g)) {
      if (script === 'setup-workspace.mjs') continue; // Offline package, not the skill.
      await readFile(new URL('scripts/' + script, base));
    }
  }
  assert.deepEqual([...refs], [], 'missing setup routes');
  validateExamples(await readFile(new URL('references/settings.md', base), 'utf8'));
}

export function validateExamples(guide) {
  const actions = new Set();
  for (const [, json] of guide.matchAll(/`{3}json\s+([\s\S]*?)`{3}/g)) {
    const request = z.strictObject(pluginInputSchema).parse(JSON.parse(json));
    checkSettingsInput(request, 'codex');
    if (['update', 'reset', 'update_global', 'reset_global'].includes(request.action)) {
      assert.ok(request.revision?.trim(), request.action + ' example needs a revision');
    }
    if (request.action === 'update_global') assert.ok(Object.keys(request.global ?? {}).length, 'empty global patch');
    if (request.action === 'update') {
      const { action, bindingName, revision, ...patch } = request;
      const fields = z.strictObject({
        policy: policyPatchSchema.optional(), sessionStart: sessionStartSchema.optional(),
        clients: pluginInputSchema.clients, directoryScope: pluginInputSchema.directoryScope, pythonPath: pluginInputSchema.pythonPath,
      }).parse(patch);
      const hasLeaf = obj => Object.values(obj).some(v => typeof v !== 'object' || Array.isArray(v) || hasLeaf(v));
      assert.ok(hasLeaf(fields), 'empty binding patch');
    }
    if (request.action === 'reset' || request.action === 'reset_global') {
      const scope = request.action === 'reset' ? 'binding' : 'global';
      assert.ok(canReset(request.setting, scope), 'invalid ' + scope + ' reset example: ' + request.setting);
    }
    actions.add(request.action);
  }
  for (const key of ['catalog', 'inspect_global', 'update_global', 'reset_global', 'inspect', 'update', 'reset']) {
    assert.ok(actions.has(key), 'missing setup example: ' + key);
  }
}

export async function checkSettings() {
  const root = new URL('../plugin-skills/setup/', import.meta.url);
  for (const host of ['zcode', 'codex']) {
    const menu = settingsCatalog(host).categories;
    assert.deepEqual(menu.map(c => c.id), categoryIds);
    const rows = menu.flatMap(({ id, title, summary }) => {
      const { items } = settingsCatalog(host, id);
      assert.ok(title && summary && items.length, 'empty setting group: ' + id);
      return items;
    });
    validateCatalog(host, rows);
    const file = host === 'codex' ? 'codex.md' : 'SKILL.md';
    await validateSkill(root, await readFile(new URL(file, root), 'utf8'), host);
    console.log(host + ': ' + menu.length + ' groups, ' + rows.length + ' settings and routes verified');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await checkSettings();
