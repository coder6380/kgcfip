import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequestGet } from '../functions/api/getips.ts';

/**
 * 为 getips 接口构造仅支持场景读取和枚举的内存 KV。
 *
 * @param {Record<string, object[]>} scenes 按场景名索引的测试数据。
 * @returns {{ get: Function, list: Function }} 最小 KV 接口。
 */
function createKv(scenes) {
    return {
        async get(key) {
            return scenes[key.replace(/^scene:/, '')] ?? null;
        },
        async list({ prefix }) {
            return { keys: Object.keys(scenes).filter(name => `scene:${name}`.startsWith(prefix)).map(name => ({ name: `scene:${name}` })) };
        },
    };
}

/**
 * 用测试场景请求接口并返回状态码及纯文本内容。
 *
 * @param {Record<string, object[]>} scenes 场景数据。
 * @param {string} query URL 查询字符串。
 * @returns {Promise<{ status: number, body: string }>} 接口状态和正文。
 */
async function requestGetips(scenes, query) {
    const request = new Request(`https://example.test/api/getips?token=test-token${query}`);
    const response = await onRequestGet({ request, env: { APITOKEN: 'test-token', IP_KV: createKv(scenes) } });
    return { status: response.status, body: await response.text() };
}

const scenes = {
    '家庭电信': [
        { ip: '192.0.2.10', port: 443, latency: 120, colo: 'SJC' },
        { ip: '192.0.2.11', port: 443, latency: 240, colo: 'SJC' },
    ],
    '家庭联通': [
        { ip: '198.51.100.10', port: 8443, latency: 80, colo: 'SJC' },
        { ip: '198.51.100.11', port: 443, latency: 160, colo: 'LAX' },
    ],
    '澳门节点': [
        { ip: '203.0.113.10', port: 443, latency: 90, colo: 'MFM' },
    ],
};

test('重复 scene 合并多个指定场景并按延迟排序、统一截取', async () => {
    const result = await requestGetips(scenes, '&scene=%E5%AE%B6%E5%BA%AD%E7%94%B5%E4%BF%A1&scene=%E5%AE%B6%E5%BA%AD%E8%81%94%E9%80%9A&latency=200&region=SJC&count=2');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.split('\n'), [
        '198.51.100.10:8443#🇺🇸圣何塞|家庭联通|80ms',
        '192.0.2.10:443#🇺🇸圣何塞|家庭电信|120ms',
    ]);
});

test('单个 scene 参数继续兼容旧调用方式', async () => {
    const result = await requestGetips(scenes, '&scene=%E5%AE%B6%E5%BA%AD%E7%94%B5%E4%BF%A1');
    assert.equal(result.status, 200);
    assert.equal(result.body.split('\n').length, 2);
    assert.match(result.body, /家庭电信/);
    assert.doesNotMatch(result.body, /家庭联通/);
});

test('场景参数缺失时继续聚合全部场景', async () => {
    const result = await requestGetips(scenes, '');
    assert.equal(result.status, 200);
    assert.equal(result.body.split('\n').length, 5);
});

test('澳门机房使用 MFM 代码输出澳门地区名称和国旗', async () => {
    const result = await requestGetips(scenes, '&scene=%E6%BE%B3%E9%97%A8%E8%8A%82%E7%82%B9');
    assert.equal(result.status, 200);
    assert.equal(result.body, '203.0.113.10:443#🇲🇴澳门|澳门节点|90ms');
});

test('澳门机房与香港、台湾归属同一个中国扫描分组但保留澳门国旗', async () => {
    const { coloCountryMap, getFlagUrl, getColoName } = await import('../src/utils/colo.ts');
    assert.equal(coloCountryMap.MFM, 'cn');
    assert.equal(getFlagUrl('MFM'), '/flags/cn.png');
    assert.equal(getColoName('MFM'), '🇲🇴 澳门');
});
