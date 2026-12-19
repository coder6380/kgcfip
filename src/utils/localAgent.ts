import { isDomainName, resolveDomainToIp } from './scanner.ts';

/**
 * Agent 服务客户端。网页直接连接配置的本地或远程 Agent。
 */

/** Agent 默认端口；须与本地服务的监听端口一致 */
export const DEFAULT_AGENT_PORT = 23456;
export const DEFAULT_AGENT_URL = `http://127.0.0.1:${DEFAULT_AGENT_PORT}`;

export function normalizeAgentUrl(value: string): string | null {
    try {
        const url = new URL(value.trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
            url.pathname !== '/' || url.search || url.hash) return null;
        return url.origin;
    } catch {
        return null;
    }
}

export interface AgentStatus {
    ok: boolean;
    service?: string;
    version?: string;
    agentId?: string;
    running: boolean;
    paused?: boolean;
    task: { taskId: string; done: number; total: number; startedAt: number } | null;
}

export interface AgentResult {
    host: string;   // 展示用（域名源时为域名）
    ip: string;     // 实际连接的 IP
    port: number;
    tcpMs: number;
    tlsMs: number;
    latency: number;
    colo: string;
    loc: string;
    ok: boolean;
    error: string;
    status: number;
    ts: number;
}

export interface AgentProgress {
    ok: boolean;
    taskId: string | null;
    running: boolean;
    paused?: boolean;
    done: number;
    total: number;
    since: number;
    count: number;
    results: AgentResult[];
    startedAt: number;
    finishedAt: number;
}

/** 下发给本地 Agent 的测速参数（直接取自页面上的配置） */
export interface AgentScanPayload {
    targets: { host: string; ip: string; port: number }[];
    threads: number;
    timeoutMs: number;
    latencyLimit: number;
    sni?: string;
    httpHost?: string;
    source?: string;
}

export type AgentProbeResult =
    | { online: true; baseUrl: string; status: AgentStatus }
    | { online: false; reason: 'offline' | 'occupied' | 'invalid' };

// ==================================================================
// 基础请求封装
// ==================================================================
async function agentFetch(
    baseUrl: string,
    path: string,
    init: RequestInit = {},
    timeoutMs = 4000
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers: Record<string, string> = {
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers as Record<string, string> | undefined),
        };
        return await fetch(`${baseUrl}${path}`, { ...init, headers, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// ==================================================================
// 探测本地服务是否在线
// ==================================================================
export async function probeLocalAgent(address: string | number = DEFAULT_AGENT_URL): Promise<AgentProbeResult> {
    const input = typeof address === 'number' ? `http://127.0.0.1:${address}` : address;
    const baseUrl = normalizeAgentUrl(input);
    if (!baseUrl) return { online: false, reason: 'invalid' };
    try {
        const res = await agentFetch(baseUrl, '/status', { method: 'GET' }, 2500);
        if (!res.ok) return { online: false, reason: 'offline' };
        const status = (await res.json()) as AgentStatus;
        if (!status || status.service !== 'kgcfip-agent') return { online: false, reason: 'occupied' };
        return { online: true, baseUrl, status };
    } catch {
        return { online: false, reason: 'offline' };
    }
}

// ==================================================================
// 下发 / 轮询 / 停止
// ==================================================================
export async function startAgentScan(
    baseUrl: string,
    payload: AgentScanPayload
): Promise<{ taskId: string; total: number }> {
    const res = await agentFetch(baseUrl, '/scan', {
        method: 'POST',
        body: JSON.stringify(payload),
    }, 10000);

    const data = await res.json().catch(() => ({})) as {
        ok?: boolean; error?: string; taskId?: string; total?: number;
    };
    if (res.status === 409) throw new Error('Agent 正在执行其它任务，请等待完成或先停止');
    if (!res.ok || !data.ok) throw new Error(data.error || `下发任务失败（HTTP ${res.status}）`);
    if (!data.taskId) throw new Error('Agent 未返回任务 ID');
    return { taskId: data.taskId, total: data.total ?? payload.targets.length };
}

export async function fetchAgentProgress(
    baseUrl: string,
    since: number
): Promise<AgentProgress> {
    const res = await agentFetch(baseUrl, `/progress?since=${since}`, { method: 'GET' }, 6000);
    if (!res.ok) throw new Error(`读取进度失败（HTTP ${res.status}）`);
    return (await res.json()) as AgentProgress;
}

export type AgentControlResult = 'ok' | 'unsupported' | 'failed';

export async function pauseAgentScan(baseUrl: string): Promise<AgentControlResult> {
    try {
        const res = await agentFetch(baseUrl, '/pause', { method: 'POST' }, 3000);
        if (res.status === 404) return 'unsupported';
        if (!res.ok) return 'failed';
        const data = await res.json().catch(() => ({})) as { ok?: boolean };
        return data.ok ? 'ok' : 'failed';
    } catch {
        return 'failed';
    }
}

export async function resumeAgentScan(baseUrl: string): Promise<AgentControlResult> {
    try {
        const res = await agentFetch(baseUrl, '/resume', { method: 'POST' }, 3000);
        if (res.status === 404) return 'unsupported';
        if (!res.ok) return 'failed';
        const data = await res.json().catch(() => ({})) as { ok?: boolean };
        return data.ok ? 'ok' : 'failed';
    } catch {
        return 'failed';
    }
}

export async function stopAgentScan(baseUrl: string): Promise<void> {
    try {
        await agentFetch(baseUrl, '/stop', { method: 'POST' }, 3000);
    } catch {
        // 停止失败不影响前端收尾
    }
}

export async function requestAgentStop(baseUrl: string): Promise<void> {
    const res = await agentFetch(baseUrl, '/stop', { method: 'POST' }, 3000);
    if (!res.ok) throw new Error(`停止任务失败（HTTP ${res.status}）`);
    const data = await res.json() as { ok?: boolean };
    if (!data.ok) throw new Error('Agent 未确认停止任务');
}

/** Download a sample through the local Agent; cancellation aborts the remote stream. */
export async function measureAgentDownloadSpeed(
    baseUrl: string | null, ip: string, port: number, durationMs: number, signal?: AbortSignal,
): Promise<number> {
    if (!baseUrl) throw new Error('Agent 未连接');
    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
    const target = isDomainName(ip) ? await resolveDomainToIp(ip, signal) : ip.replace(/^\[|\]$/g, '');
    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
    if (!target) throw new Error('域名解析失败');
    const response = await fetch(`${baseUrl}/download`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: target, port, durationMs }), signal,
    });
    const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; downloadSpeedMBps?: number };
    if (response.status === 404) throw new Error('Agent 版本过旧，请更新并重启');
    if (!response.ok || !result.ok) throw new Error(result.error || `测速失败（HTTP ${response.status}）`);
    if (typeof result.downloadSpeedMBps !== 'number' || !Number.isFinite(result.downloadSpeedMBps)) throw new Error('Agent 返回的下载速度无效');
    return result.downloadSpeedMBps;
}

/** Retest one target without occupying the batch scan task. */
export async function measureAgentLatency(
    baseUrl: string | null, ip: string, port: number, signal?: AbortSignal,
): Promise<{ latency: number; colo: string; error?: string }> {
    if (!baseUrl) throw new Error('Agent 未连接');
    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
    const target = isDomainName(ip) ? await resolveDomainToIp(ip, signal) : ip.replace(/^\[|\]$/g, '');
    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
    if (!target) throw new Error('域名解析失败');
    const response = await fetch(`${baseUrl}/latency`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: target, port }), signal,
    });
    const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; latency?: number; colo?: string };
    if (response.status === 404) throw new Error('Agent 版本过旧，请更新并重启');
    if (!response.ok) throw new Error(result.error || `测速失败（HTTP ${response.status}）`);
    if (!result.ok || typeof result.latency !== 'number' || !Number.isFinite(result.latency) || result.latency <= 0) {
        return { latency: -1, colo: '-', error: result.error || '测速失败' };
    }
    return { latency: result.latency, colo: result.colo || '-' };
}
