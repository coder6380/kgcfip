import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BatchScanner, measureIpLatency } from '../src/utils/scanner.ts';

/**
 * 模拟可取消的请求，分别控制预热和正式测量耗时，避免依赖公网。
 *
 * @param {import('node:test').TestContext} t 在用例结束时自动恢复 fetch 的测试上下文。
 * @param {number} warmupMs OPTIONS 预热耗时（毫秒）。
 * @param {number} getMs GET 响应耗时（毫秒）。
 * @returns {string[]} 实际发出的请求方法，按调用顺序记录。
 */
function mockLatencyEndpoint(t, warmupMs, getMs) {
    const methods = [];
    t.mock.method(globalThis, 'fetch', async (_url, { method, signal }) => {
        methods.push(method);
        await delay(method === 'OPTIONS' ? warmupMs : getMs, undefined, { signal });
        return Response.json({ colo: 'HKG' });
    });
    return methods;
}

/**
 * 使用界面的默认延迟限制运行主扫描，只保留扫描器实际选中的结果。
 *
 * @returns {Promise<import('../src/utils/scanner.ts').ScanResult[]>} 合格候选列表。
 */
async function scanOneTarget() {
    let results = [];
    const scanner = new BatchScanner(['192.0.2.1'], 443, 1, 500, () => {}, found => { results = found; });
    await scanner.run();
    return results;
}

test('主扫描保留预热超过 500ms、正式延迟符合限制的目标', async t => {
    const methods = mockLatencyEndpoint(t, 650, 80);
    const results = await scanOneTarget();
    assert.deepEqual(methods, ['OPTIONS', 'GET']);
    assert.equal(results.length, 1);
    assert.ok(results[0].latency > 0 && results[0].latency <= 500);
});

test('主扫描仍排除正式请求超过 500ms 的目标', async t => {
    const methods = mockLatencyEndpoint(t, 10, 800);
    assert.deepEqual(await scanOneTarget(), []);
    assert.deepEqual(methods, ['OPTIONS', 'GET']);
});

test('列表复测仍在预热和正式请求合计超过 1 秒时超时', async t => {
    const methods = mockLatencyEndpoint(t, 650, 650);
    const result = await measureIpLatency('192.0.2.1', 443);
    assert.deepEqual(methods, ['OPTIONS', 'GET']);
    assert.equal(result.error, '连接超时');
    assert.equal(result.latency, -1);
});
