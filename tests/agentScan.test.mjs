import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentTaskReplacedError, scanWithAgent, inspectExistingAgentTask, stopExistingAgentTask } from '../src/utils/agentScan.ts';
import { pauseAgentScan, resumeAgentScan } from '../src/utils/localAgent.ts';
import { createRandomIpv4CandidatePool } from '../src/utils/scanner.ts';

function target(i) { return { host: `192.0.2.${i}`, ip: `192.0.2.${i}`, port: 443 }; }
function makeResult(t, ok, colo = 'HKG') { return { ...t, ok, colo, latency: ok ? 80 : -1 }; }

test('random candidate pool resumes at the exact next address after refresh', () => {
    const cidrs = ['192.0.2.0/24', '198.51.100.0/24'];
    const original = createRandomIpv4CandidatePool(cidrs);
    const consumed = Array.from({ length: 40 }, () => original.next());
    const restored = createRandomIpv4CandidatePool(cidrs, original.snapshot());
    const expected = Array.from({ length: 30 }, () => original.next());
    const resumed = Array.from({ length: 30 }, () => restored.next());
    assert.deepEqual(resumed, expected);
    assert.equal(new Set([...consumed, ...resumed]).size, 70);
});

test('grouped candidate pool respects /24 boundaries and resumes without gaps', () => {
    const cidrs = ['192.0.2.128/25', '192.0.3.0/24', '198.51.100.0/30'];
    const pool = createRandomIpv4CandidatePool(cidrs, undefined, true);
    assert.equal(pool.segmentRemaining(), 128);
    const first = Array.from({ length: 128 }, () => pool.next());
    assert.ok(first.every(ip => ip.startsWith('192.0.2.')));
    assert.equal(pool.segmentRemaining(), 256);
    const restored = createRandomIpv4CandidatePool(cidrs, pool.snapshot(), true);
    const remaining = Array.from({ length: 260 }, () => restored.next());
    assert.ok(remaining.slice(0, 256).every(ip => ip.startsWith('192.0.3.')));
    assert.ok(remaining.slice(256).every(ip => ip.startsWith('198.51.100.')));
    assert.equal(restored.next(), undefined);
    assert.equal(new Set([...first, ...remaining]).size, 388);
});

test('Agent sends each partial /24 as a separate batch', async t => {
    const batches = [];
    let task;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        if (new URL(url).pathname === '/scan') {
            const targets = JSON.parse(init.body).targets;
            batches.push(targets);
            task = { taskId: String(batches.length), results: targets.map(target => makeResult(target, true)) };
            return Response.json({ ok: true, taskId: task.taskId, total: targets.length });
        }
        return Response.json({ ok: true, ...task, running: false, done: task.results.length, total: task.results.length });
    });
    const pool = createRandomIpv4CandidatePool(['192.0.2.128/25', '192.0.3.0/30'], undefined, true);
    await scanWithAgent({
        baseUrl: 'http://127.0.0.1:23456',
        nextTarget: () => { const ip = pool.next(); return ip && { ip, host: ip, port: 443 }; },
        segmentRemaining: () => pool.segmentRemaining(), threads: 8, latencyLimit: 500, source: 'cf',
        shouldStop: () => false, onProgress: () => {},
    });
    assert.deepEqual(batches.map(batch => batch.length), [128, 4]);
    assert.ok(batches[0].every(target => target.ip.startsWith('192.0.2.')));
    assert.ok(batches[1].every(target => target.ip.startsWith('192.0.3.')));
});

test('resuming an existing batch consumes only unseen results before continuing', async t => {
    let scanRequests = 0;
    const seen = [];
    const checkpoints = [];
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/progress') {
            assert.equal(parsed.searchParams.get('since'), '1');
            return Response.json({ ok: true, taskId: 'old', running: false, done: 2, total: 2, count: 1, results: [makeResult(target(2), true)] });
        }
        if (parsed.pathname === '/scan') { scanRequests++; return Response.json({ ok: true, taskId: 'new', total: 1 }); }
        assert.fail(`unexpected request ${url}`);
    });
    let next = 0;
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', resumeBatch: { taskId: 'old', since: 1 },
        nextTarget: () => next++ ? undefined : target(3), threads: 1, latencyLimit: 300, source: 'cf',
        shouldStop: () => seen.length > 0, onProgress: r => seen.push(r.ip), onBatchResult: n => checkpoints.push(n), pollIntervalMs: 1 });
    assert.deepEqual(seen, ['192.0.2.2']);
    assert.deepEqual(checkpoints, [2]);
    assert.equal(scanRequests, 0);
});

test('restored scan finishes its saved batch and continues with the saved candidate position', async t => {
    const cidrs = ['192.0.2.0/29'];
    const initialPool = createRandomIpv4CandidatePool(cidrs);
    const previousBatch = [initialPool.next(), initialPool.next()];
    const savedPool = initialPool.snapshot();
    const pool = createRandomIpv4CandidatePool(cidrs, savedPool);
    const results = [previousBatch[0]];
    let current = 'old';
    let submitted = [];
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/scan') {
            submitted = JSON.parse(init.body).targets;
            current = 'new';
            return Response.json({ ok: true, taskId: current, total: submitted.length });
        }
        if (parsed.pathname === '/progress') {
            const values = current === 'old' ? [makeResult({ host: previousBatch[1], ip: previousBatch[1], port: 443 }, true)] : submitted.map(v => makeResult(v, true));
            return Response.json({ ok: true, taskId: current, running: false, done: 2, total: 2, count: values.length, results: values });
        }
        assert.fail(`unexpected request ${url}`);
    });
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', resumeBatch: { taskId: 'old', since: 1 }, batchSize: 2,
        nextTarget: () => { const ip = pool.next(); return ip ? { ip, host: ip, port: 443 } : undefined; },
        threads: 1, latencyLimit: 300, source: 'cf', shouldStop: () => results.length >= 4,
        onProgress: r => results.push(r.ip), pollIntervalMs: 1 });
    assert.equal(results.length, 4);
    assert.deepEqual(results.slice(0, 2), previousBatch);
    assert.equal(new Set(results).size, 4);
    assert.ok(submitted.every(t => !previousBatch.includes(t.ip)));
});

test('batch and result checkpoints are recorded in recovery order', async t => {
    const events = [];
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === '/scan') {
            events.push('request');
            return Response.json({ ok: true, taskId: 'task', total: 1 });
        }
        if (path === '/progress') return Response.json({ ok: true, taskId: 'task', running: false, done: 1, total: 1, count: 1, results: [makeResult(target(1), true)] });
        assert.fail(`unexpected request ${url}`);
    });
    let index = 0;
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', nextTarget: () => index++ ? undefined : target(1),
        threads: 1, latencyLimit: 300, source: 'cf', shouldStop: () => false,
        onBatchPrepared: () => events.push('prepared'), onBatchStarted: id => events.push(id),
        onProgress: () => events.push('result'), onBatchResult: since => events.push(`saved:${since}`),
        onBatchFinished: () => events.push('finished') });
    assert.deepEqual(events, ['prepared', 'request', 'task', 'result', 'saved:1', 'finished']);
});

test('refresh can inspect the running batch without starting a new scan', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        calls.push(String(url));
        return Response.json({ ok: true, taskId: 'current', running: true, done: 2, total: 10, count: 0, results: [] });
    });
    const progress = await inspectExistingAgentTask('http://127.0.0.1:23456', 'current');
    assert.equal(progress.done, 2);
    assert.deepEqual(calls, ['http://127.0.0.1:23456/progress?since=0']);
});

test('do not stop an Agent task that was replaced after refresh', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        calls.push(new URL(url).pathname);
        return Response.json({ ok: true, taskId: 'other', running: true, done: 1, total: 10, count: 0, results: [] });
    });
    await assert.rejects(stopExistingAgentTask('http://127.0.0.1:23456', 'current'), /任务已变更/);
    assert.deepEqual(calls, ['/progress']);
});

test('stopping an observed batch checks its identity and reports Agent errors', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === '/progress') return Response.json({ ok: true, taskId: 'current', running: true, done: 1, total: 10, count: 0, results: [] });
        return Response.json({ ok: false }, { status: 503 });
    });
    await assert.rejects(stopExistingAgentTask('http://127.0.0.1:23456', 'current'), /503/);
    assert.deepEqual(calls, ['/progress', '/stop']);
});

test('Agent continues across batches until enough targets pass latency and region filters', async t => {
    const sent = [];
    let task = null;
    let taskNumber = 0;
    let sequence = 0;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === '/scan') {
            const payload = JSON.parse(init.body);
            sent.push(...payload.targets);
            task = { taskId: `t${++taskNumber}`, results: payload.targets.map((v, index) => {
                const n = sequence++;
                return makeResult(v, n >= 80, index % 2 ? 'HKG' : 'SJC');
            }) };
            return Response.json({ ok: true, taskId: task.taskId, total: payload.targets.length });
        }
        if (path === '/progress') return Response.json({ ok: true, ...task, running: false, done: task.results.length, count: task.results.length });
        assert.fail(`unexpected request ${url}`);
    });
    const pool = createRandomIpv4CandidatePool(['192.0.2.0/24', '198.51.100.0/24']);
    let qualified = 0;
    const processed = [];
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', nextTarget: () => {
        const ip = pool.next();
        return ip === undefined ? undefined : { ip, host: ip, port: 443 };
    },
        threads: 8, latencyLimit: 500, source: 'cf', batchSize: 32, pollIntervalMs: 1,
        shouldStop: () => qualified >= 50,
        onProgress: r => { processed.push(r); if (r.ok && r.colo === 'HKG') qualified++; },
    });
    assert.equal(qualified, 50);
    assert.ok(processed.length > 50);
    assert.ok(taskNumber > 2);
    assert.equal(new Set(sent.map(x => x.ip)).size, sent.length);
    assert.ok(sent.length < pool.total);
});

test('Agent stops and waits for the current task to finish before returning', async t => {
    let progressCalls = 0;
    let stopCalls = 0;
    let stopRequested = false;
    t.mock.method(globalThis, 'fetch', async (url) => {
        const path = new URL(url).pathname;
        if (path === '/scan') return Response.json({ ok: true, taskId: 'task', total: 3 });
        if (path === '/stop') { stopCalls++; return Response.json({ ok: true, stopped: true }); }
        if (path === '/progress') {
            progressCalls++;
            const results = progressCalls === 1 ? [makeResult(target(1), true)] : [];
            return Response.json({ ok: true, taskId: 'task', running: progressCalls < 3, done: 1, count: results.length, results });
        }
        assert.fail(`unexpected request ${url}`);
    });
    let index = 0;
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', nextTarget: () => index < 3 ? target(index++) : undefined,
        threads: 1, latencyLimit: 500, source: 'cf', batchSize: 3, pollIntervalMs: 1,
        shouldStop: () => stopRequested, onProgress: () => { stopRequested = true; },
    });
    assert.equal(stopCalls, 1);
    assert.equal(progressCalls, 3);
});

test('Agent ends when a finite target list is exhausted without enough matches', async t => {
    let current = null;
    let batches = 0;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === '/scan') {
            const payload = JSON.parse(init.body);
            current = { taskId: `t${++batches}`, results: payload.targets.map(v => makeResult(v, false)) };
            return Response.json({ ok: true, taskId: current.taskId, total: payload.targets.length });
        }
        if (path === '/progress') return Response.json({ ok: true, ...current, running: false, done: current.results.length, count: current.results.length });
        assert.fail(`unexpected request ${url}`);
    });
    let index = 0;
    let processed = 0;
    await scanWithAgent({ baseUrl: 'http://127.0.0.1:23456', nextTarget: () => index < 7 ? target(index++) : undefined,
        threads: 2, latencyLimit: 500, source: 'third', batchSize: 3, pollIntervalMs: 1,
        shouldStop: () => false, onProgress: () => { processed++; },
    });
    assert.equal(batches, 3);
    assert.equal(processed, 7);
});

test('Agent scan pauses before dispatching the next batch and resumes cleanly', async t => {
    let scanCalls = 0;
    let paused = false;
    let resumeWaiter;
    let current = null;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === '/scan') {
            scanCalls++;
            const payload = JSON.parse(init.body);
            current = { taskId: `t${scanCalls}`, results: payload.targets.map(v => makeResult(v, true)) };
            return Response.json({ ok: true, taskId: current.taskId, total: payload.targets.length });
        }
        if (path === '/progress') {
            return Response.json({ ok: true, ...current, running: false, paused, done: current.results.length, count: current.results.length });
        }
        assert.fail(`unexpected request ${url}`);
    });
    let index = 0;
    const processed = [];
    const promise = scanWithAgent({
        baseUrl: 'http://127.0.0.1:23456',
        nextTarget: () => index < 2 ? target(index++) : undefined,
        threads: 1, latencyLimit: 500, source: 'cf', batchSize: 1, pollIntervalMs: 1,
        shouldStop: () => false,
        shouldPause: () => paused,
        waitIfPaused: () => new Promise(resolve => { resumeWaiter = resolve; }),
        onProgress: r => {
            processed.push(r.ip);
            if (processed.length === 1) paused = true;
        },
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(scanCalls, 1);
    assert.deepEqual(processed, ['192.0.2.0']);
    assert.ok(resumeWaiter);
    paused = false;
    resumeWaiter();
    await promise;
    assert.equal(scanCalls, 2);
    assert.deepEqual(processed, ['192.0.2.0', '192.0.2.1']);
});

test('Agent scan throws AgentTaskReplacedError when Agent loses the task', async t => {
    t.mock.method(globalThis, 'fetch', async url => {
        const path = new URL(url).pathname;
        if (path === '/progress') {
            return Response.json({ ok: true, taskId: null, running: false, done: 0, total: 0, count: 0, results: [] });
        }
        assert.fail(`unexpected request ${url}`);
    });
    await assert.rejects(
        scanWithAgent({
            baseUrl: 'http://127.0.0.1:23456',
            resumeBatch: { taskId: 'lost-task', since: 0 },
            nextTarget: () => undefined,
            threads: 1, latencyLimit: 500, source: 'cf',
            shouldStop: () => false, onProgress: () => {}, pollIntervalMs: 1,
        }),
        error => error instanceof AgentTaskReplacedError,
    );
});

test('pause and resume helpers distinguish ok, unsupported 404, and network failures', async t => {
    let mode = 'ok';
    t.mock.method(globalThis, 'fetch', async () => {
        if (mode === '404') return new Response('', { status: 404 });
        if (mode === 'throw') throw new TypeError('offline');
        return Response.json({ ok: true, paused: true, resumed: true });
    });
    assert.equal(await pauseAgentScan('http://127.0.0.1:23456'), 'ok');
    assert.equal(await resumeAgentScan('http://127.0.0.1:23456'), 'ok');
    mode = '404';
    assert.equal(await pauseAgentScan('http://127.0.0.1:23456'), 'unsupported');
    assert.equal(await resumeAgentScan('http://127.0.0.1:23456'), 'unsupported');
    mode = 'throw';
    assert.equal(await pauseAgentScan('http://127.0.0.1:23456'), 'failed');
    assert.equal(await resumeAgentScan('http://127.0.0.1:23456'), 'failed');
});
