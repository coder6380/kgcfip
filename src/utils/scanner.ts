// e:\CODE\kgcfip\src\utils\scanner.ts
import { normalizeIpv4Cidr } from './ipRange.ts';

/**
 * 扫描结果的数据结构
 */
export interface ScanResult {
    ip: string;
    port: number;
    isAvailable: boolean;
    latency: number;
    colo?: string; // Cloudflare 数据中心代码
    domain?: boolean; // 是否为域名源（保存域名而非解析出的IP）

    // 以下为本地 Agent 测速的扩展字段，浏览器端测速不会产生这些值。
    // 全部可选，保证与原有「保存为场景 / 导出 / 筛选」等逻辑完全兼容。
    tcpMs?: number;        // TCP 三次握手耗时
    tlsMs?: number;        // 累计到 TLS 握手完成的耗时
    error?: string;        // 不可用时的原因
    downloadSpeedMBps?: number | null; // 浏览器下载速度 (MB/s)
    downloadSpeedError?: string | null; // 浏览器下载测速失败原因
}

/**
 * 判断一个 host 是否为域名（非 IPv4 / IPv6）
 */
export function isDomainName(host: string): boolean {
    // IPv6（含方括号或包含多个冒号）一律视为IP
    if (host.includes(':')) return false;
    // IPv4
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
    // 形如 example.com
    return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(host);
}

/**
 * 通过阿里云公共 DNS (DoH) 将域名解析为 IP（优先 A 记录，其次 AAAA）
 * 使用 dns.alidns.com，在大陆网络环境下可正常访问
 */
export async function resolveDomainToIp(host: string, signal?: AbortSignal): Promise<string | null> {
    const query = (type: 'A' | 'AAAA') =>
        fetch(`https://dns.alidns.com/resolve?name=${encodeURIComponent(host)}&type=${type}`, { signal });

    try {
        const resA = await query('A');
        if (resA.ok) {
            const json = await resA.json() as { Status?: number; Answer?: { type: number; data: string }[] };
            if (json.Status === 0) {
                const a = json.Answer?.find(r => r.type === 1);
                if (a) return a.data;
            }
        }
        const resAAAA = await query('AAAA');
        if (resAAAA.ok) {
            const json = await resAAAA.json() as { Status?: number; Answer?: { type: number; data: string }[] };
            if (json.Status === 0) {
                const aaaa = json.Answer?.find(r => r.type === 28);
                if (aaaa) return aaaa.data;
            }
        }
    } catch {
        // 解析失败
    }
    return null;
}

// =================================================================
// 1. 地区分组逻辑 (源于参考代码)
// =================================================================

export { coloMap, getColoName } from './colo.ts';

// =================================================================
// 2. IP 测速逻辑 (源于参考代码)
// =================================================================

/**
 * 将 IPv4 地址转换为十六进制，用于 nip.cmliussss.hidns.vip 技巧
 */
function ipToHex(ip: string): string | null {
    const ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
    if (!ipv4Regex.test(ip)) {
        return null;
    }
    return ip.split('.').map(part => parseInt(part, 10).toString(16).padStart(2, '0')).join('');
}

/**
 * 判断是否为 IPv6 地址
 */
function isIPv6(ip: string): boolean {
    return ip.includes(':');
}

/**
 * 在浏览器中通过 Cloudflare 下载端点测量单个 IPv4 的实际下载速度。
 * 只统计响应流收到的字节；达到取样时长后中止请求。
 */
export async function measureIpDownloadSpeed(
    ip: string,
    port: number,
    sampleDurationMs: number,
    signal?: AbortSignal,
): Promise<number> {
    let testIp = ip;
    if (isDomainName(testIp)) {
        const resolved = await resolveDomainToIp(testIp);
        if (!resolved) throw new Error('域名解析失败');
        testIp = resolved;
    }

    if (isIPv6(testIp)) throw new Error('IPv6 暂不支持下载测速');

    const hexIp = ipToHex(testIp);
    if (!hexIp) throw new Error('无效的 IPv4 地址');
    if (!Number.isFinite(sampleDurationMs) || sampleDurationMs <= 0) {
        throw new Error('测速时长无效');
    }
    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });

    let requestTimedOut = false;
    let sampleEndedAt: number | null = null;
    let sampleStartAt: number | null = null;
    let sampleTimer: ReturnType<typeof setTimeout> | undefined;
    const requestTimer = setTimeout(() => {
        requestTimedOut = true;
        controller.abort();
    }, 15000);

    let receivedBytes = 0;
    const url = `https://${hexIp}.ns.psb.kdns.fr:${port}/__down?bytes=100000000&_t=${Date.now()}`;

    try {
        const response = await fetch(url, {
            signal: controller.signal,
            cache: 'no-store',
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (contentType !== 'application/octet-stream') throw new Error('无效的下载响应类型');
        if (!response.body) throw new Error('浏览器无法读取下载数据');

        const reader = response.body.getReader();
        try {
            while (true) {
                let chunk: ReadableStreamReadResult<Uint8Array>;
                try {
                    chunk = await reader.read();
                } catch (error) {
                    if (sampleEndedAt !== null && !signal?.aborted) break;
                    throw error;
                }

                if (chunk.done) break;
                if (!chunk.value.byteLength) continue;

                if (sampleStartAt === null) {
                    sampleStartAt = performance.now();
                    sampleTimer = setTimeout(() => {
                        sampleEndedAt = performance.now();
                        controller.abort();
                    }, sampleDurationMs);
                }
                receivedBytes += chunk.value.byteLength;
            }
        } finally {
            reader.releaseLock();
        }
    } catch (error) {
        if (requestTimedOut) throw new Error('连接超时');
        throw error;
    } finally {
        clearTimeout(requestTimer);
        if (sampleTimer) clearTimeout(sampleTimer);
        signal?.removeEventListener('abort', abortFromCaller);
    }

    if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
    if (receivedBytes === 0 || sampleStartAt === null) throw new Error('未收到下载数据');

    const endedAt = sampleEndedAt ?? performance.now();
    const elapsedSeconds = (endedAt - sampleStartAt) / 1000;
    if (elapsedSeconds <= 0) throw new Error('测速时间过短');
    return receivedBytes / 1_000_000 / elapsedSeconds;
}

/** 主扫描允许设置的最大延迟限制（毫秒），不包含连接预热耗时。 */
export const MAX_SCAN_LATENCY_MS = 3000;

/** 结果列表手动复测每个阶段的时限（毫秒）。 */
export const BROWSER_RETEST_STAGE_TIMEOUT_MS = 1500;

interface LatencyMeasurementOptions {
    /** 域名解析阶段时限（毫秒）。 */
    resolveTimeoutMs?: number;
    /** OPTIONS 预热单次时限（毫秒）。 */
    optionsTimeoutMs?: number;
    /** GET 正式测量时限（毫秒）。 */
    getTimeoutMs?: number;
    /** OPTIONS 超时或连接失败时的最大尝试次数。 */
    optionsAttempts?: number;
    /** 可选的全流程总时限（毫秒）。 */
    overallTimeoutMs?: number;
}

export interface IpLatencyMeasurement {
    latency: number;
    colo: string;
    error?: string;
}

/**
 * 复测结果列表中的单个目标，给解析、预热和正式请求分别设置时限。
 *
 * @param ip 目标 IP 或域名。
 * @param port 目标 HTTPS 端口。
 * @param signal 停止本轮复测的可选信号。
 * @param options 各阶段独立超时配置。
 * @returns 正式请求的延迟及机房；失败或取消时返回错误原因。
 */
export function measureIpLatency(
    ip: string,
    port: number,
    signal?: AbortSignal,
    options: LatencyMeasurementOptions = {},
): Promise<IpLatencyMeasurement> {
    const stageTimeout = BROWSER_RETEST_STAGE_TIMEOUT_MS;
    return measureLatency(ip, port, stageTimeout, signal, {
        resolveTimeoutMs: options.resolveTimeoutMs ?? stageTimeout,
        optionsTimeoutMs: options.optionsTimeoutMs ?? stageTimeout,
        getTimeoutMs: options.getTimeoutMs ?? stageTimeout,
        optionsAttempts: options.optionsAttempts ?? 2,
        overallTimeoutMs: options.overallTimeoutMs,
    });
}

/**
 * 预热 HTTPS 连接后测量 GET 响应头延迟；主扫描的各阶段独立计时。
 *
 * @param ip 目标 IP 或域名。
 * @param port 目标 HTTPS 端口。
 * @param timeout 正式请求的时限（毫秒），每次预热最多使用其两倍。
 * @param signal 调用方用于停止测速的可选信号。
 * @param options 阶段时限和可选总时限配置。
 * @returns 正式请求的延迟及机房；失败或取消时返回错误原因。
 */
async function measureLatency(
    ip: string,
    port: number,
    timeout: number,
    signal?: AbortSignal,
    options: LatencyMeasurementOptions = {},
): Promise<IpLatencyMeasurement> {
    const controller = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    if (signal?.aborted) controller.abort();
    // 主扫描不能让预热消耗正式测量的时间；只有复测才限制整次操作时长。
    const overallTimeoutId = options.overallTimeoutMs === undefined ? undefined : setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.overallTimeoutMs);

    try {
        let testIp = ip;
        if (isDomainName(testIp)) {
            const resolveController = new AbortController();
            const abortResolve = () => resolveController.abort();
            controller.signal.addEventListener('abort', abortResolve, { once: true });
            if (controller.signal.aborted) resolveController.abort();
            const resolveTimeoutId = setTimeout(() => {
                timedOut = true;
                resolveController.abort();
            }, options.resolveTimeoutMs ?? timeout);
            let resolved: string | null;
            try {
                resolved = await resolveDomainToIp(testIp, resolveController.signal);
            } finally {
                clearTimeout(resolveTimeoutId);
                controller.signal.removeEventListener('abort', abortResolve);
            }
            if (controller.signal.aborted) {
                if (signal?.aborted) throw new DOMException('测速已停止', 'AbortError');
                throw new Error('连接超时');
            }
            if (timedOut) throw new Error('连接超时');
            if (!resolved) throw new Error('域名解析失败');
            testIp = resolved;
        }

        if (isIPv6(testIp)) throw new Error('浏览器模式暂不支持 IPv6');

        const hexIp = ipToHex(testIp);
        if (!hexIp) throw new Error('无效的 IPv4 地址');

        const testUrl = `https://${hexIp}.ns.psb.kdns.fr:${port}/ip.json?_t=${Date.now()}`;
        const fetchWithTimeout = async (method: 'OPTIONS' | 'GET', requestTimeout: number) => {
            const requestController = new AbortController();
            const abortRequest = () => requestController.abort();
            controller.signal.addEventListener('abort', abortRequest, { once: true });
            if (controller.signal.aborted) requestController.abort();
            let requestTimedOut = false;
            const requestTimeoutId = setTimeout(() => {
                requestTimedOut = true;
                timedOut = true;
                requestController.abort();
            }, requestTimeout);

            try {
                const response = await fetch(testUrl, {
                    method,
                    signal: requestController.signal,
                    cache: 'no-store',
                });
                const responseAt = performance.now();
                const body = await response.arrayBuffer();
                return { status: response.status, body, responseAt };
            } catch (error) {
                if (requestTimedOut) throw new Error('连接超时');
                throw error;
            } finally {
                clearTimeout(requestTimeoutId);
                controller.signal.removeEventListener('abort', abortRequest);
            }
        };

        if (controller.signal.aborted) throw new DOMException('测速已停止', 'AbortError');
        // OPTIONS 预热连接，再用 GET 记录延迟。
        let lastOptionsError: unknown;
        let optionsSucceeded = false;
        const optionsAttempts = options.optionsAttempts ?? 3;
        for (let attempt = 0; attempt < optionsAttempts; attempt++) {
            if (controller.signal.aborted) throw new DOMException('测速已停止', 'AbortError');
            try {
                const optionsResponse = await fetchWithTimeout('OPTIONS', options.optionsTimeoutMs ?? timeout * 2);
                if (optionsResponse.status >= 200 && optionsResponse.status < 300) {
                    optionsSucceeded = true;
                    break;
                }
                lastOptionsError = new Error(`OPTIONS HTTP ${optionsResponse.status}`);
                break;
            } catch (error) {
                if (signal?.aborted) throw error;
                lastOptionsError = error;
                if (!(error instanceof TypeError)
                    && !(error instanceof Error && error.message === '连接超时')) break;
            }
        }
        if (!optionsSucceeded) throw lastOptionsError || new Error('OPTIONS 不可用');

        if (controller.signal.aborted) throw new DOMException('测速已停止', 'AbortError');
        const requestStart = performance.now();
        const response = await fetchWithTimeout('GET', options.getTimeoutMs ?? timeout);
        const latency = Math.max(1, Math.round(response.responseAt - requestStart));

        if (response.status !== 200) {
            const error = `HTTP ${response.status}`;
            return { latency: -1, colo: error, error };
        }

        let data: { colo?: unknown };
        try {
            data = JSON.parse(new TextDecoder().decode(response.body)) as { colo?: unknown };
        } catch {
            throw new Error('无效的测速响应');
        }
        const colo = typeof data?.colo === 'string' ? data.colo.trim().toUpperCase() : '';
        if (!/^[A-Z]{3}$/.test(colo)) throw new Error('测速响应缺少有效机房信息');

        return { latency, colo };

    } catch (error: any) {
        if (signal?.aborted) return { latency: -1, colo: 'Stopped', error: '测速已停止' };
        const message = timedOut ? '连接超时' : error instanceof Error ? error.message : '测速失败';
        return { latency: -1, colo: message, error: message };
    } finally {
        clearTimeout(overallTimeoutId);
        signal?.removeEventListener('abort', abortFromCaller);
    }
}

/**
 * 浏览器端测速可用性自检：探测测速域名能否被解析。
 * 注意该域名是通配符解析，裸域 ns.psb.kdns.fr 本身可能无记录，
 * 因此按实际测速路径，用十六进制编码的样例 IP 子域名去探测
 * （与 measureIpLatency 拼接的 <hexIp>.ns.psb.kdns.fr 完全一致）。
 *
 * 为避免单次 DNS 偶发失败造成误判，默认随机取样例 IP 并行探测 10 次，
 * 只要有一次解析成功即认为当前环境可进行网页测速；
 * 全部失败才判定不可用，应切换到「本地 Agent 测速」兜底。
 *
 * @param sampleIps 页面同步到的 Cloudflare IP 段中随机生成的样例 IP 列表
 * @param attempts  探测次数，默认 10
 */
const PROBE_FALLBACK_IPS = ['104.16.0.1', '172.67.0.1', '162.159.0.1', '162.158.0.1', '188.114.96.1', '108.162.192.1'];

export async function probeBrowserAvailable(sampleIps?: string[], attempts = 10): Promise<boolean> {
    const tasks = Array.from({ length: attempts }, async (_, i) => {
        const ip = sampleIps?.[i] ?? PROBE_FALLBACK_IPS[Math.floor(Math.random() * PROBE_FALLBACK_IPS.length)];
        const probeHex = ipToHex(ip);
        if (!probeHex) return false;
        const resolved = await resolveDomainToIp(`${probeHex}.ns.psb.kdns.fr`);
        return !!resolved;
    });
    const results = await Promise.all(tasks);
    return results.some(Boolean);
}

// =================================================================
// 3. 批量扫描器和 IP 生成器
// =================================================================

export interface ScanCandidateSource {
    readonly total: number;
    next(): string | undefined;
    segmentRemaining?(): number;
}

interface Ipv4Range {
    start: number;
    end: number;
    cumulativeStart: number;
    cumulativeEnd: number;
}

function ipv4ToNumber(ip: string): number {
    return ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function numberToIpv4(value: number): string {
    return [
        Math.floor(value / 16777216),
        Math.floor(value / 65536) % 256,
        Math.floor(value / 256) % 256,
        value % 256,
    ].join('.');
}

function greatestCommonDivisor(left: number, right: number): number {
    while (right !== 0) {
        [left, right] = [right, left % right];
    }
    return left;
}

/** Creates a randomized, duplicate-free traversal of every address in the CIDRs. */
export interface Ipv4PoolSnapshot { ordinal: number; step: number; emitted: number; total: number; grouped?: boolean }

export function createRandomIpv4CandidatePool(cidrs: string[], snapshot?: Ipv4PoolSnapshot, groupBySubnet = false): ScanCandidateSource & { snapshot(): Ipv4PoolSnapshot; segmentRemaining(): number } {
    const blocks = cidrs.flatMap(cidr => {
        const normalized = normalizeIpv4Cidr(cidr);
        if (!normalized) return [];

        const [network, prefixText] = normalized.split('/');
        const start = ipv4ToNumber(network);
        const size = 2 ** (32 - Number(prefixText));
        return [{ start, end: start + size - 1 }];
    }).sort((left, right) => left.start - right.start || left.end - right.end);

    const merged: { start: number; end: number }[] = [];
    for (const block of blocks) {
        const previous = merged[merged.length - 1];
        if (previous && block.start <= previous.end + 1) {
            previous.end = Math.max(previous.end, block.end);
        } else {
            merged.push({ ...block });
        }
    }

    let total = 0;
    const ranges: Ipv4Range[] = merged.map(({ start, end }) => {
        const cumulativeStart = total;
        total += end - start + 1;
        return { start, end, cumulativeStart, cumulativeEnd: total };
    });

    let ordinal = total > 0 ? Math.floor(Math.random() * total) : 0;
    let step = 1;
    if (total > 1) {
        step = 1 + Math.floor(Math.random() * (total - 1));
        while (greatestCommonDivisor(step, total) !== 1) step = (step % (total - 1)) + 1;
    }

    let emitted = 0;
    const grouped = snapshot ? snapshot.grouped === true : groupBySubnet;
    if (grouped && !snapshot) {
        ordinal = 0;
        step = 1;
    }
    if (snapshot) {
        if (snapshot.total !== total || !Number.isInteger(snapshot.ordinal) || !Number.isInteger(snapshot.step) || !Number.isInteger(snapshot.emitted) ||
            snapshot.emitted < 0 || snapshot.emitted > total || snapshot.ordinal < 0 || (total > 0 && snapshot.ordinal >= total) ||
            snapshot.step < 1 || (total > 1 && (snapshot.step >= total || greatestCommonDivisor(snapshot.step, total) !== 1))) {
            throw new Error('无法恢复 IP 候选队列');
        }
        ordinal = snapshot.ordinal;
        step = snapshot.step;
        emitted = snapshot.emitted;
    }
    const currentRange = () => {
        let low = 0;
        let high = ranges.length - 1;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (ordinal < ranges[middle].cumulativeEnd) high = middle;
            else low = middle + 1;
        }
        return ranges[low];
    };
    return {
        total,
        snapshot: () => ({ ordinal, step, emitted, total, ...(grouped ? { grouped: true } : {}) }),
        segmentRemaining() {
            if (emitted >= total) return 0;
            if (!grouped) return 1;
            const range = currentRange();
            const address = range.start + ordinal - range.cumulativeStart;
            return Math.min(range.cumulativeEnd - ordinal, 256 - address % 256, total - emitted);
        },
        next() {
            if (emitted >= total) return undefined;
            const range = currentRange();
            const address = range.start + ordinal - range.cumulativeStart;
            emitted++;
            ordinal = (ordinal + step) % total;
            return numberToIpv4(address);
        },
    };
}

export class BatchScanner {
    private candidates: string[] | ScanCandidateSource;
    private candidateCount: number;
    private candidateIndex = 0;
    private port: number;
    private threads: number;
    private latencyLimit: number;
    private onProgress: (result: ScanResult) => void;
    private onComplete: (results: ScanResult[]) => void;
    private abortController: AbortController;
    private targetAvailableCount?: number;
    private targetMatcher?: (result: ScanResult) => boolean;
    // 解析出的测速IP映射：key 为 "host:port"，value 为实际用于测速的IP（域名解析后）
    private resolvedMap?: Record<string, string | null>;
    private paused = false;
    private resumeResolvers: Array<() => void> = [];

    constructor(
        candidates: string[] | ScanCandidateSource,
        port: number,
        threads: number,
        latencyLimit: number,
        onProgress: (result: ScanResult) => void,
        onComplete: (results: ScanResult[]) => void,
        resolvedMap?: Record<string, string | null>,
        targetAvailableCount?: number,
        targetMatcher?: (result: ScanResult) => boolean,
    ) {
        this.candidates = candidates;
        this.candidateCount = Array.isArray(candidates) ? candidates.length : candidates.total;
        this.port = port;
        this.threads = Math.min(this.candidateCount, threads);
        this.latencyLimit = latencyLimit;
        this.onProgress = onProgress;
        this.onComplete = onComplete;
        this.abortController = new AbortController();
        this.resolvedMap = resolvedMap;
        this.targetAvailableCount = targetAvailableCount;
        this.targetMatcher = targetMatcher;
    }

    public stop() {
        this.abortController.abort();
    }

    public pause() {
        this.paused = true;
    }

    public resume() {
        this.paused = false;
        const resolvers = this.resumeResolvers;
        this.resumeResolvers = [];
        resolvers.forEach((r) => r());
    }

    /**
     * 解析 "host:port" / "[IPv6]:port" / "host" 字符串
     */
    private parseTarget(rawTarget: string): { host: string; port: number } {
        let host = rawTarget;
        let port = this.port;

        const lastColonIndex = rawTarget.lastIndexOf(':');
        const closeBracketIndex = rawTarget.lastIndexOf(']');

        if (lastColonIndex > -1 && lastColonIndex > closeBracketIndex) {
            const portPart = rawTarget.substring(lastColonIndex + 1);
            const parsedPort = parseInt(portPart, 10);
            if (!isNaN(parsedPort)) {
                port = parsedPort;
                host = rawTarget.substring(0, lastColonIndex);
                if (host.startsWith('[') && host.endsWith(']')) {
                    host = host.substring(1, host.length - 1);
                }
            }
        }

        if (port === 0) port = 443;
        return { host, port };
    }

    public async run() {
        const finalResults: ScanResult[] = [];
        let availableCount = 0;
        const requestTimeout = Math.max(1, Math.min(this.latencyLimit, MAX_SCAN_LATENCY_MS));

        let remainingInSegment = 0;
        const worker = async () => {
            while (true) {
                if (this.abortController.signal.aborted) break;
                if (this.paused) {
                    await new Promise<void>((resolve) => { this.resumeResolvers.push(resolve); });
                    if (this.abortController.signal.aborted) break;
                    continue;
                }

                if (!Array.isArray(this.candidates) && this.candidates.segmentRemaining && remainingInSegment-- <= 0) break;
                const rawTarget = Array.isArray(this.candidates)
                    ? this.candidates[this.candidateIndex++]
                    : this.candidates.next();
                if (rawTarget === undefined) break;

                const { host, port } = this.parseTarget(rawTarget);

                // 域名源：先用阿里云 DoH 解析出 IP 再用 IP 测速，保存时仍保存域名
                let testHost = host;
                let isDomain = false;
                if (isDomainName(host)) {
                    isDomain = true;
                    const resolved = this.resolvedMap
                        ? (this.resolvedMap[rawTarget] ?? null)
                        : await resolveDomainToIp(host, this.abortController.signal);
                    if (this.abortController.signal.aborted) break;
                    if (!resolved) {
                        const fail: ScanResult = {
                            ip: host,
                            port,
                            isAvailable: false,
                            latency: -1,
                            colo: 'ResolveFail',
                            domain: true,
                        };
                        this.onProgress(fail);
                        continue;
                    }
                    testHost = resolved;
                }

                const { latency, colo, error } = await measureLatency(
                    testHost,
                    port,
                    requestTimeout,
                    this.abortController.signal,
                );
                if (this.abortController.signal.aborted) break;

                const result: ScanResult = {
                    ip: isDomain ? host : testHost, // 域名源保存域名，IP源保存IP
                    port,
                    isAvailable: latency > 0 && latency <= this.latencyLimit,
                    latency,
                    colo,
                    error,
                    domain: isDomain || undefined,
                };

                const matchesTarget = result.isAvailable && (!this.targetMatcher || this.targetMatcher(result));
                if (matchesTarget) finalResults.push(result);
                this.onProgress(result);
                if (matchesTarget) {
                    availableCount++;
                    if (this.targetAvailableCount !== undefined && availableCount >= this.targetAvailableCount) {
                        this.abortController.abort();
                    }
                }
            }
        };

        do {
            remainingInSegment = !Array.isArray(this.candidates) && this.candidates.segmentRemaining
                ? this.candidates.segmentRemaining() : 0;
            if (!Array.isArray(this.candidates) && this.candidates.segmentRemaining && remainingInSegment === 0) break;
            await Promise.all(Array(this.threads).fill(null).map(() => worker()));
        } while (!this.abortController.signal.aborted && !Array.isArray(this.candidates) && !!this.candidates.segmentRemaining);

        // 按延迟对成功的结果进行排序
        const sortedResults = finalResults
            .filter(r => r.isAvailable)
            .sort((a, b) => a.latency - b.latency);

        this.onComplete(sortedResults);
    }
}

/**
 * 从 CIDR 地址池随机、不重复地生成指定数量的 IP
 */
export function generateRandomIps(
    cidrs: string[],
    count: number,
    excludedIps: ReadonlySet<string> = new Set(),
): string[] {
    if (!cidrs || cidrs.length === 0 || count <= 0) {
        return [];
    }
    const pool = createRandomIpv4CandidatePool(cidrs);
    const randomIps: string[] = [];
    while (randomIps.length < count) {
        const randomIp = pool.next();
        if (randomIp === undefined) break;
        if (!excludedIps.has(randomIp)) randomIps.push(randomIp);
    }
    return randomIps;
}

// =================================================================
// 4. 其他工具函数
// =================================================================

/**
 * 根据延迟值获取颜色样式
 */
export const getLatencyColor = (latency: number): string => {
    if (latency < 0) return 'text-gray-400 dark:text-gray-500';
    if (latency < 200) return 'text-green-500 dark:text-green-400';
    if (latency < 500) return 'text-yellow-500 dark:text-yellow-400';
    return 'text-red-500 dark:text-red-400';
};


/**
 * 备用的 Cloudflare CIDR 列表。
 * 此列表已废弃，CIDR数据现在应完全从API/KV中获取。
 * 保留为空数组以确保类型兼容和旧逻辑的平稳过渡。
 */
export const CF_CIDR_LIST: string[] = [];
