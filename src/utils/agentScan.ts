import { fetchAgentProgress, requestAgentStop, startAgentScan, stopAgentScan, type AgentResult } from './localAgent.ts';

export class AgentTaskReplacedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AgentTaskReplacedError';
    }
}

export async function inspectExistingAgentTask(baseUrl: string, taskId: string) {
    const progress = await fetchAgentProgress(baseUrl, 0);
    if (progress.taskId !== taskId) throw new AgentTaskReplacedError('Agent 任务已变更，请重新检测服务');
    return progress;
}

export async function stopExistingAgentTask(baseUrl: string, taskId: string) {
    const progress = await inspectExistingAgentTask(baseUrl, taskId);
    if (progress.running) await requestAgentStop(baseUrl);
}

export interface AgentTarget { host: string; ip: string; port: number }

interface AgentScanOptions {
    baseUrl: string;
    nextTarget: () => AgentTarget | undefined;
    segmentRemaining?: () => number;
    threads: number;
    latencyLimit: number;
    source: string;
    shouldStop: () => boolean;
    shouldPause?: () => boolean;
    waitIfPaused?: () => Promise<void>;
    onProgress: (result: AgentResult) => void;
    resumeBatch?: { taskId: string; since: number };
    onBatchPrepared?: (targets: AgentTarget[]) => void;
    onBatchStarted?: (taskId: string) => void;
    onBatchResult?: (since: number) => void;
    onBatchFinished?: () => void;
    batchSize?: number;
    pollIntervalMs?: number;
}

/** Scan a finite or lazy target source without materializing an entire CIDR. */
export async function scanWithAgent(options: AgentScanOptions): Promise<void> {
    const { baseUrl, nextTarget, threads, latencyLimit, source, shouldStop, shouldPause, waitIfPaused, onProgress } = options;
    const batchSize = options.batchSize ?? 256;
    const pollIntervalMs = options.pollIntervalMs ?? 400;
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('无效的扫描批次大小');

    let resumeBatch = options.resumeBatch;
    while (!shouldStop()) {
        if (!resumeBatch && shouldPause?.() && !shouldStop()) {
            await waitIfPaused?.();
            if (shouldStop()) return;
        }
        const targets: AgentTarget[] = [];
        const currentBatchSize = options.segmentRemaining ? Math.min(batchSize, options.segmentRemaining()) : batchSize;
        while (!resumeBatch && targets.length < currentBatchSize && !shouldStop()) {
            const target = nextTarget();
            if (!target) break;
            targets.push(target);
        }
        if ((!resumeBatch && targets.length === 0) || shouldStop()) return;

        if (!resumeBatch) options.onBatchPrepared?.(targets);
        const taskId = resumeBatch?.taskId ?? (await startAgentScan(baseUrl, {
            targets, threads, timeoutMs: 2500, latencyLimit, source,
        })).taskId;
        if (!resumeBatch) options.onBatchStarted?.(taskId);
        let since = resumeBatch?.since ?? 0;
        resumeBatch = undefined;
        let lastDone = -1;
        let lastProgressAt = Date.now();
        let stopSent = false;
        let ownsTask = true;
        let running = true;
        try {
            while (running) {
                if (shouldStop() && !stopSent) {
                    stopSent = true;
                    await stopAgentScan(baseUrl);
                }
                const progress = await fetchAgentProgress(baseUrl, since);
                if (progress.taskId !== taskId) {
                    ownsTask = false;
                    throw new AgentTaskReplacedError('Agent 任务已被其他操作替换');
                }
                for (const result of progress.results) {
                    if (shouldStop()) break;
                    onProgress(result);
                    since++;
                    options.onBatchResult?.(since);
                }
                running = progress.running;
                if (!running) { options.onBatchFinished?.(); break; }
                if (shouldPause?.() || progress.paused) {
                    lastProgressAt = Date.now();
                } else if (progress.done !== lastDone) {
                    lastDone = progress.done;
                    lastProgressAt = Date.now();
                } else if (Date.now() - lastProgressAt > 60000) {
                    throw new Error('Agent 扫描 60 秒无进展');
                }
                // Stop as soon as the result callback reaches the requested count.
                if (!shouldStop() || stopSent) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
            }
        } catch (error) {
            if (ownsTask && running && !stopSent) await stopAgentScan(baseUrl);
            throw error;
        }
    }
}
