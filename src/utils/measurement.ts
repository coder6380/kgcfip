import { measureAgentDownloadSpeed, measureAgentLatency } from './localAgent.ts';
import { measureIpDownloadSpeed, measureIpLatency } from './scanner.ts';

export type MeasurementMode = 'browser' | 'local';

export function measureSelectedLatency(mode: MeasurementMode, agentBaseUrl: string | null, ip: string, port: number, signal?: AbortSignal) {
    return mode === 'local'
        ? measureAgentLatency(agentBaseUrl, ip, port, signal)
        : measureIpLatency(ip, port, signal);
}

export function measureSelectedDownload(mode: MeasurementMode, agentBaseUrl: string | null, ip: string, port: number, durationMs: number, signal?: AbortSignal) {
    return mode === 'local'
        ? measureAgentDownloadSpeed(agentBaseUrl, ip, port, durationMs, signal)
        : measureIpDownloadSpeed(ip, port, durationMs, signal);
}
