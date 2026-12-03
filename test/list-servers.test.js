import { describe, it } from 'node:test';
import assert from 'node:assert';
import { formatServerList } from '../build/tools/list-servers.js';

describe('List Servers Tool', () => {
  it('没有配置时应返回友好提示', () => {
    assert.strictEqual(formatServerList([]), 'No SSH servers configured.');
  });

  it('应返回可读摘要和原始 JSON', () => {
    const output = formatServerList([
      {
        name: 'dev',
        host: '192.168.1.100',
        port: 22,
        username: 'root',
        connected: true,
        status: {
          reachable: true,
          hostname: 'dev-box',
          osName: 'Linux',
          lastUpdated: '2026-04-02T12:00:00.000Z'
        }
      }
    ]);

    assert.match(output, /Configured SSH servers:/);
    assert.match(output, /\[connected\] dev \| root@192.168.1.100:22/);
    assert.match(output, /hostname=dev-box/);
    assert.match(output, /Raw JSON:/);
    assert.match(output, /"name":"dev"/);
  });

  it('应展示服务器配置的 description', () => {
    const output = formatServerList([
      {
        name: 'build',
        host: '10.0.0.5',
        port: 22,
        username: 'ci',
        connected: false,
        description: '内网编译机'
      }
    ]);

    assert.match(output, /\[disconnected\] build \| ci@10\.0\.0\.5:22 \| description=内网编译机/);
    assert.match(output, /"description":"内网编译机"/);
  });

  it('未配置 description 时不应输出空的描述字段', () => {
    const output = formatServerList([
      {
        name: 'dev',
        host: '192.168.1.100',
        port: 22,
        username: 'root',
        connected: false
      }
    ]);

    assert.match(output, /\[disconnected\] dev \| root@192\.168\.1\.100:22$/m);
    assert.doesNotMatch(output, /description/);
  });

  it('原始 JSON 不缩进，且仍可解析回等价对象', () => {
    const servers = [
      {
        name: 'dev',
        host: '192.168.1.100',
        port: 22,
        username: 'root',
        connected: true,
        status: {
          reachable: true,
          hostname: 'dev-box',
          osName: 'Linux',
          drives: [
            {
              device: '/dev/sda1',
              mountPoint: '/',
              total: '512G',
              used: '380G',
              free: '106G',
              usagePercent: '78%',
            },
          ],
          lastUpdated: '2026-04-02T12:00:00.000Z',
        },
      },
    ];

    const rawJson = formatServerList(servers).split('\nRaw JSON:\n')[1];

    assert.deepStrictEqual(JSON.parse(rawJson), servers);
    // 缩进换行是这里的主要体积来源，压缩后应只剩一行
    assert.ok(!rawJson.includes('\n'));
    assert.ok(rawJson.length < JSON.stringify(servers, null, 2).length * 0.7);
  });
});
