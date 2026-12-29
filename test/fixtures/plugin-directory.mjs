import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Compare to frozen v4 wire schemas, not to the candidate's own validators.
const baseline = JSON.parse(await readFile(new URL('./registration-v4.json', import.meta.url), 'utf8'));
function constraints(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) => key === 'description' ? undefined : value));
}

export function assertPluginDirectory(tools, t, host) {
  assert.equal(tools.length, 21);
  assert.equal(new Set(tools.map(tool => tool.name)).size, 21);
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  t.diagnostic(`${host}: ${tools.length} tools, ${bytes} UTF-8 bytes`);
  assert.ok(bytes <= 20 * 1024);
  for (const previous of [...baseline.setup, ...baseline.plugin]) {
    const tool = tools.find(entry => entry.name === previous.name);
    const pluginReads = ['remote_read', 'remote_list', 'remote_find', 'remote_search', 'remote_pending', 'remote_output'];
    assert.deepEqual(tool.annotations, pluginReads.includes(previous.name)
      ? { readOnlyHint: true, destructiveHint: false }
      : previous.annotations, previous.name);
    const expected = constraints(previous.inputSchema);
    if (previous.name === 'remote_setup') {
      expected.properties.action.enum.push('migrate_codex', 'catalog', 'inspect_global', 'update_global', 'reset_global', 'reset');
      expected.properties.category = { type: 'string', enum: ['global', 'connections', 'workspace', 'search', 'storage', 'session', 'wake', 'maintenance'] };
      expected.properties.global = { type: 'object', properties: { inlineWaitMs: { type: 'integer', minimum: 0, maximum: 20000 } }, additionalProperties: false };
      expected.properties.setting = { type: 'string', minLength: 1 };
      expected.properties.migration = { type: 'string', enum: ['apply', 'rollback'] };
    }
    if (previous.name === 'remote_bash') {
      const { intent, command } = expected.properties;
      expected.if = { required: ['commands'] };
      expected.then = { properties: { command: false, intent: false } };
      expected.else = { required: ['intent', 'command'] };
      expected.properties.commands = { type: 'array', minItems: 1, maxItems: 4,
        items: { type: 'object', properties: { intent, command },
          required: ['intent', 'command'], additionalProperties: false } };
      delete expected.required;
      assert.match(tool.description, /on exit.*output.*remote_output.*hasMore.*then remote_ack/i);
      assert.match(tool.description, /^Default.*independent.*same-binding.*one commands batch.*1-4 parallel/i);
      assert.match(tool.description, /no \|.*chains.*waits.*serial calls/i);
      assert.match(tool.description, /single job.*data pipeline.*intent \+ command/i);
      assert.match(tool.description, /serialize dependencies.*conflicting writes/i);
      expected.properties.quick = { type: 'boolean' };
      expected.properties.background = { type: 'boolean' };
    }
    if (previous.name === 'remote_workspace') expected.properties.verbose = { type: 'boolean' };
    if (previous.name === 'remote_output') {
      expected.properties.format = { type: 'string', enum: ['auto', 'base64'] };
      delete expected.required;
      // The old default still applies to single pages; it must not be injected into a batch.
      delete expected.properties.maxBytes.default;
      expected.if = { required: ['jobIds'] };
      expected.then = { properties: { jobId: false, stdoutOffset: false, stderrOffset: false, tail: false, maxBytes: false } };
      expected.else = { required: ['jobId'] };
      expected.properties.jobIds = { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true,
        items: { ...expected.properties.jobId, pattern: '^[A-Za-z0-9_-]+$' } };
      assert.match(tool.description, /UTF-8/);
      assert.match(tool.description, /jobIds/);
    }
    if (previous.name === 'remote_wait') {
      delete expected.required;
      expected.if = { required: ['jobIds'] };
      expected.then = { properties: { jobId: false } };
      expected.else = { required: ['jobId'] };
      expected.properties.jobIds = { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true,
        items: { ...expected.properties.jobId, pattern: '^[A-Za-z0-9_-]+$' } };
      assert.match(tool.description, /jobIds/);
    }
    if (['remote_search', 'remote_find'].includes(previous.name)) {
      assert.match(tool.description, /respectGitignore=false/);
      assert.doesNotMatch(tool.description, /gitignore ignored/);
    }
    delete expected.properties.sessionId;
    expected.additionalProperties = false;
    assert.deepEqual(constraints(tool.inputSchema), expected, previous.name);
  }
  const setup = tools.find(tool => tool.name === 'remote_setup');
  assert.match(setup.inputSchema.properties.privateKey.description, /never key contents/);
  assert.match(setup.inputSchema.properties.directoryScope.description, /explicit consent/);
  assert.match(setup.inputSchema.properties.sessionStart.description, /0 removes the byte limit/);
  assert.match(setup.description, /remove.*explicit/);
}
