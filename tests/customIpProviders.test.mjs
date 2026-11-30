import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet, onRequestPatch, onRequestPost } from '../functions/api/cf_ips.ts';
import { getCustomIpProviders, LEGACY_CUSTOM_PROVIDER_ID } from '../src/utils/customIpProviders.ts';

/**
 * 创建内存 KV，以验证接口的数据迁移和保存行为。
 *
 * @param {object | null} initial 初始网段数据。
 * @returns {{ get: Function, put: Function }} 最小 KV 接口。
 */
function createKv(initial = null) {
    let data = initial === null ? null : JSON.stringify(initial);
    return {
        async get() { return data === null ? null : JSON.parse(data); },
        async put(_key, value) { data = value; },
    };
}

/**
 * 调用网段接口并解析响应。
 *
 * @param {Function} handler 待调用的 Pages Function。
 * @param {object} kv 内存 KV。
 * @param {object | undefined} body 请求体。
 * @returns {Promise<{status: number, data: object}>} 状态码与响应数据。
 */
async function call(handler, kv, body) {
    const request = new Request('https://example.test/api/cf_ips', body === undefined ? undefined : {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await handler({ request, env: { IP_KV: kv } });
    return { status: response.status, data: await response.json() };
}

test('旧网段转换为默认服务商并保留原始注释', () => {
    const providers = getCustomIpProviders({ custom_ipv4_cidrs: ['203.0.113.0/24'], custom_ipv4_cidr_text: '# 说明\n203.0.113.1/24' });
    assert.deepEqual(providers, [{ id: LEGACY_CUSTOM_PROVIDER_ID, name: '自定义', cidrs: ['203.0.113.0/24'], text: '# 说明\n203.0.113.1/24' }]);
    assert.deepEqual(getCustomIpProviders({ custom_providers: [], custom_ipv4_cidrs: ['203.0.113.0/24'] }), []);
});

test('新增、重命名、删除服务商时保留其他分组和旧数据', async () => {
    const kv = createKv({ ipv4_cidrs: ['1.1.1.0/24'], cm_cidrs: [], etag: '', custom_ipv4_cidrs: ['203.0.113.0/24'] });
    let result = await call(onRequestGet, kv);
    assert.equal(result.data.custom_providers[0].id, LEGACY_CUSTOM_PROVIDER_ID);
    result = await call(onRequestPatch, kv, { custom_provider: { id: 'provider-1', name: '服务商一', text: '# 备注\n198.51.100.1/24\n198.51.100.0/24' } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.custom_providers[1].cidrs, ['198.51.100.0/24']);
    assert.equal(result.data.custom_providers[1].text, '# 备注\n198.51.100.1/24\n198.51.100.0/24');
    assert.deepEqual(result.data.custom_ipv4_cidrs, ['203.0.113.0/24']);
    result = await call(onRequestPatch, kv, { custom_provider: { id: 'provider-1', name: '新名称', text: '192.0.2.1' } });
    assert.equal(result.data.custom_providers[1].name, '新名称');
    assert.deepEqual(result.data.custom_providers[1].cidrs, ['192.0.2.1/32']);
    result = await call(onRequestPatch, kv, { delete_custom_provider_id: LEGACY_CUSTOM_PROVIDER_ID });
    assert.deepEqual(result.data.custom_ipv4_cidrs, []);
    assert.deepEqual(result.data.custom_providers.map(item => item.id), ['provider-1']);
    result = await call(onRequestPatch, kv, { delete_custom_provider_id: 'provider-1' });
    assert.deepEqual(result.data.custom_providers, []);
    assert.deepEqual((await call(onRequestGet, kv)).data.custom_providers, []);
});

test('按传入 ID 顺序重排并拒绝缺失或重复 ID', async () => {
    const providers = [
        { id: 'first', name: '第一家', text: '', cidrs: [] },
        { id: 'second', name: '第二家', text: '', cidrs: [] },
        { id: 'third', name: '第三家', text: '', cidrs: [] },
    ];
    const kv = createKv({ ipv4_cidrs: [], cm_cidrs: [], etag: '', custom_providers: providers });
    let result = await call(onRequestPatch, kv, { reorder_custom_provider_ids: ['third', 'first', 'second'] });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.custom_providers.map(item => item.id), ['third', 'first', 'second']);
    result = await call(onRequestPatch, kv, { reorder_custom_provider_ids: ['third', 'first'] });
    assert.equal(result.status, 400);
    result = await call(onRequestPatch, kv, { reorder_custom_provider_ids: ['third', 'third', 'second'] });
    assert.equal(result.status, 400);
    assert.deepEqual((await call(onRequestGet, kv)).data.custom_providers.map(item => item.id), ['third', 'first', 'second']);
});

test('拒绝重复名称、无效网段并兼容旧版保存请求', async () => {
    const kv = createKv();
    let result = await call(onRequestPatch, kv, { custom_ipv4_cidr_text: '# 原有\n203.0.113.1' });
    assert.equal(result.data.custom_providers[0].id, LEGACY_CUSTOM_PROVIDER_ID);
    result = await call(onRequestPatch, kv, { custom_provider: { id: 'other', name: '自定义', text: '' } });
    assert.equal(result.status, 400);
    result = await call(onRequestPatch, kv, { custom_provider: { id: 'other', name: '其他', text: '999.1.1.1' } });
    assert.equal(result.status, 400);
    assert.equal((await call(onRequestGet, kv)).data.custom_providers.length, 1);
});

test('同步官方网段时保留全部自定义服务商', async () => {
    const providers = [{ id: 'provider-1', name: '服务商', text: '192.0.2.1', cidrs: ['192.0.2.1/32'] }];
    const kv = createKv({ ipv4_cidrs: [], cm_cidrs: [], etag: '', custom_providers: providers });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async url => url.includes('api.cloudflare.com')
        ? Response.json({ success: true, result: { ipv4_cidrs: ['1.1.1.0/24'], etag: 'tag' } })
        : new Response('198.51.100.0/24\n');
    try {
        const result = await call(onRequestPost, kv);
        assert.equal(result.status, 200);
        assert.deepEqual(result.data.custom_providers, providers);
        assert.deepEqual((await call(onRequestGet, kv)).data.custom_providers, providers);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
