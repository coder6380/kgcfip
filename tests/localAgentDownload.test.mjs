import assert from 'node:assert/strict';
import test from 'node:test';
import { measureAgentDownloadSpeed, measureAgentLatency, probeLocalAgent } from '../src/utils/localAgent.ts';
import { measureSelectedDownload, measureSelectedLatency } from '../src/utils/measurement.ts';

test('local download sends the target to the Agent and returns its speed', async t => {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'http://127.0.0.1:15888/download');
        assert.deepEqual(JSON.parse(options.body), { ip: '192.0.2.1', port: 8443, durationMs: 3000 });
        assert.equal(options.signal, controller.signal);
        return Response.json({ ok: true, downloadSpeedMBps: 6.5 });
    });
    assert.equal(await measureAgentDownloadSpeed('http://127.0.0.1:15888', '192.0.2.1', 8443, 3000, controller.signal), 6.5);
});

test('local download fails rather than silently using browser measurement', async t => {
    let called = false;
    t.mock.method(globalThis, 'fetch', async () => { called = true; return Response.json({ ok: false }, { status: 404 }); });
    await assert.rejects(measureAgentDownloadSpeed(null, '192.0.2.1', 443, 3000));
    assert.equal(called, false);
    await assert.rejects(measureAgentDownloadSpeed('http://127.0.0.1:15888', '192.0.2.1', 443, 3000));
    assert.equal(called, true);
});

test('aborted local measurement does not send a request', async t => {
    t.mock.method(globalThis, 'fetch', async () => { assert.fail('unexpected fetch'); });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(measureAgentDownloadSpeed('http://127.0.0.1:15888', '192.0.2.1', 443, 3000, controller.signal), { name: 'AbortError' });
});


test('Agent detection queries only the configured port', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async url => {
        requests.push(url);
        return Response.json({ ok: true, service: 'kgcfip-agent', running: false, task: null });
    });
    const result = await probeLocalAgent(15900);
    assert.equal(result.online, true);
    assert.deepEqual(requests, ['http://127.0.0.1:15900/status']);
});

test('remote Agent address is used for detection and measurements', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
        requests.push(String(url));
        if (String(url).endsWith('/status')) return Response.json({ ok: true, service: 'kgcfip-agent', running: false, task: null });
        if (String(url).endsWith('/latency')) return Response.json({ ok: true, latency: 42, colo: 'HKG' });
        return Response.json({ ok: true, downloadSpeedMBps: 7 });
    });
    const result = await probeLocalAgent('https://agent.example.com:8443/');
    assert.equal(result.online, true);
    assert.equal(result.baseUrl, 'https://agent.example.com:8443');
    await measureSelectedLatency('local', result.baseUrl, '192.0.2.1', 443);
    await measureSelectedDownload('local', result.baseUrl, '192.0.2.1', 443, 3000);
    assert.deepEqual(requests, ['https://agent.example.com:8443/status', 'https://agent.example.com:8443/latency', 'https://agent.example.com:8443/download']);
});

test('Agent detection rejects malformed URLs without making a request', async t => {
    t.mock.method(globalThis, 'fetch', async () => { assert.fail('unexpected fetch'); });
    for (const address of ['agent.example.com:23456', 'http://example.com/path', 'https://user:pass@example.com', 'ftp://example.com']) {
        assert.deepEqual(await probeLocalAgent(address), { online: false, reason: 'invalid' });
    }
});

test('Agent latency uses the local endpoint and preserves returned results', async t => {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'http://127.0.0.1:15888/latency');
        assert.deepEqual(JSON.parse(options.body), { ip: '192.0.2.5', port: 443 });
        assert.equal(options.signal, controller.signal);
        return Response.json({ ok: true, latency: 81, colo: 'HKG' });
    });
    assert.deepEqual(await measureAgentLatency('http://127.0.0.1:15888', '192.0.2.5', 443, controller.signal), { latency: 81, colo: 'HKG' });
});

test('Agent latency reports failure without falling back to the browser', async t => {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ ok: false, error: 'HTTP 403' }); });
    assert.deepEqual(await measureAgentLatency('http://127.0.0.1:15888', '192.0.2.5', 443), { latency: -1, colo: '-', error: 'HTTP 403' });
    assert.equal(calls, 1);
    await assert.rejects(measureAgentLatency(null, '192.0.2.5', 443));
    assert.equal(calls, 1);
});


test('global mode routes latency and download to the selected backend', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        requests.push({ url: String(url), method: options.method || 'GET' });
        if (String(url).endsWith('/latency')) return Response.json({ ok: true, latency: 42, colo: 'HKG' });
        if (String(url).endsWith('/download')) return Response.json({ ok: true, downloadSpeedMBps: 7 });
        if (options.method === 'OPTIONS') return new Response(null, { status: 200 });
        if (String(url).includes('/ip.json')) return Response.json({ colo: 'HKG' });
        if (String(url).includes('/__down')) return new Response(new Uint8Array(1000), { headers: { 'Content-Type': 'application/octet-stream' } });
        assert.fail(`unexpected request ${url}`);
    });
    const base = 'http://127.0.0.1:15888';
    assert.equal((await measureSelectedLatency('local', base, '192.0.2.1', 443)).latency, 42);
    assert.equal(await measureSelectedDownload('local', base, '192.0.2.1', 443, 3000), 7);
    assert.deepEqual(requests.map(x => x.url), [`${base}/latency`, `${base}/download`]);
    requests.length = 0;
    assert.equal((await measureSelectedLatency('browser', base, '192.0.2.1', 443)).colo, 'HKG');
    assert.ok(await measureSelectedDownload('browser', base, '192.0.2.1', 443, 3000) > 0);
    assert.equal(requests.length, 3);
    assert.ok(requests.every(x => x.url.includes('.ns.psb.kdns.fr:443/')));
});


test('browser download rejects an HTTP 200 HTML response', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response('<html>ordinary website</html>', {
        headers: { 'Content-Type': 'text/html' },
    }));
    await assert.rejects(measureSelectedDownload('browser', null, '192.0.2.1', 443, 100), /无效的下载响应类型/);
});
