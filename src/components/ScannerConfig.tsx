import { AgentTaskReplacedError, inspectExistingAgentTask, scanWithAgent, stopExistingAgentTask } from '../utils/agentScan';
import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { CloudflareIps, getThirdPartySourceList, getThirdPartySourceIps } from '../api';
import { ThirdPartySource } from './ThirdPartySource';
import { getCustomIpProviders } from '../utils/customIpProviders';

type SourceRowStatus = 'pending' | 'loading' | 'done' | 'error';
type ScanOutcomeKind = 'success' | 'incomplete' | 'stopped' | 'error';

interface ScanOutcome {
    kind: ScanOutcomeKind;
    message: string;
    candidates: number;
    tested: number;
    found: number;
    requested: number;
}

interface SourceRow {
    url: string;
    status: SourceRowStatus;
    ipCount?: number;
    domainCount?: number;
    error?: string;
    ips?: { ip: string; port: number }[];
}
import {
    generateRandomIps,
    createRandomIpv4CandidatePool,
    BatchScanner,
    MAX_SCAN_LATENCY_MS,
    ScanResult,
    type ScanCandidateSource,
    type Ipv4PoolSnapshot,
    CF_CIDR_LIST,
    isDomainName,
    resolveDomainToIp,
    probeBrowserAvailable,
} from '../utils/scanner';
import { coloCountryMap, coloMap, getColoText } from '../utils/colo';
import { isColoSelectable, isRegionCountrySelectable, isRegionQualifiedResult, matchesSelectedColo } from '../utils/regionFilter';
import { assignScanPort, parseThirdPartySource, type ScannerIpSource } from '../utils/scannerTarget';
import {
    probeLocalAgent,
    pauseAgentScan,
    resumeAgentScan,
    DEFAULT_AGENT_PORT,
    DEFAULT_AGENT_URL,
    normalizeAgentUrl,
    type AgentResult, type AgentProbeResult,
} from '../utils/localAgent';
import { useToast } from './Toast';
import { Gauge, Play, StopCircle, Loader2, Pause, Cpu, RefreshCw, AlertTriangle, CheckCircle2, ChevronDown, MapPin, Plus, Search } from 'lucide-react';
import { useConfirm } from './ConfirmDialog';

interface ScanRecovery {
    version: 1; baseUrl: string; cidrs?: string[]; pool?: Ipv4PoolSnapshot;
    targets?: string[]; resolvedMap?: Record<string, string | null>; targetIndex: number;
    pending: { taskId: string | null; since: number } | null;
    count: number; threads: number; latencyLimit: number; source: ScannerIpSource;
    selectedPort: number | 'random'; providerId?: string; colos: string[]; total: number; progress: number;
    mismatch: number; failures: number; results: ScanResult[]; startedAt: number;
}
const RECOVERY_KEY = 'kgcfip.agentScan.v1';
function readRecovery(): ScanRecovery | null {
    try {
        const raw = sessionStorage.getItem(RECOVERY_KEY);
        const value = raw ? JSON.parse(raw) as ScanRecovery : null;
        return value?.version === 1 && typeof value.baseUrl === 'string' && Array.isArray(value.results) ? value : null;
    } catch { return null; }
}
function removeRecoveryStorage(): void {
    try { sessionStorage.removeItem(RECOVERY_KEY); } catch { /* 忽略浏览器存储异常 */ }
}

interface IpScannerConfigAndControlProps {
    cfIps: CloudflareIps | null;
    activeTab: 'browser' | 'local';
    setActiveTab: (mode: 'browser' | 'local') => void;
    measurementControlsHost: HTMLElement | null;
    onAgentBaseUrlChange: (url: string | null) => void;
    onScanComplete: (results: ScanResult[]) => void;
    onScanProgress: (results: ScanResult[]) => void;
    onScanStateChange: (active: boolean) => void;
}

const CLOUDFLARE_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];
const countryDisplayNames = (() => {
    const intlWithDisplayNames = Intl as typeof Intl & {
        DisplayNames?: new (locales: string[], options: { type: 'region' }) => { of: (code: string) => string | undefined };
    };
    return intlWithDisplayNames.DisplayNames
        ? new intlWithDisplayNames.DisplayNames(['zh-CN'], { type: 'region' })
        : null;
})();

const getCountryLabel = (countryCode: string) => countryCode === 'other'
    ? '其他'
    : countryDisplayNames?.of(countryCode.toUpperCase()) ?? countryCode.toUpperCase();

const REGION_GROUPS = (() => {
    const groups = new Map<string, string[]>();
    Object.keys(coloMap).forEach(colo => {
        const countryCode = coloCountryMap[colo] ?? 'other';
        if (!isRegionCountrySelectable(countryCode)) return;
        const group = groups.get(countryCode) ?? [];
        group.push(colo);
        groups.set(countryCode, group);
    });

    return Array.from(groups, ([countryCode, colos]) => ({
        countryCode,
        name: getCountryLabel(countryCode),
        colos: colos.sort(),
    })).sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
})();

/** 页面初次加载时默认勾选的扫描国家/地区代码。 */
const DEFAULT_SCAN_COUNTRY_CODES = new Set(['cn', 'jp', 'sg', 'kr', 'de', 'nl', 'us']);

export function ScannerConfig({ cfIps, onScanComplete, onScanProgress, activeTab, setActiveTab, measurementControlsHost, onAgentBaseUrlChange, onScanStateChange }: IpScannerConfigAndControlProps) {
    const [count, setCount] = useState<string>('50');
    const [threads, setThreads] = useState<string>('16');
    const [latencyLimit, setLatencyLimit] = useState<string>('300');
    const [countError, setCountError] = useState<string>('');
    const [threadsError, setThreadsError] = useState<string>('');
    const [latencyLimitError, setLatencyLimitError] = useState<string>('');
    const [selectedPort, setSelectedPort] = useState<number | 'random'>('random');
    const [ipSource, setIpSource] = useState<ScannerIpSource>('cf');
    const [selectedProviderId, setSelectedProviderId] = useState('');
    const customProviders = getCustomIpProviders(cfIps);
    const selectedProvider = customProviders.find(provider => provider.id === selectedProviderId);
    const [selectedColos, setSelectedColos] = useState<Set<string>>(() => new Set(
        REGION_GROUPS
            .filter(group => DEFAULT_SCAN_COUNTRY_CODES.has(group.countryCode))
            .flatMap(group => group.colos),
    ));
    const [activeScanColos, setActiveScanColos] = useState<Set<string>>(new Set());
    const [isRegionPickerOpen, setIsRegionPickerOpen] = useState(false);
    const [regionSearch, setRegionSearch] = useState('');
    const [customColo, setCustomColo] = useState('');
    const [isScanning, setIsScanning] = useState(false);
    const [scanOutcome, setScanOutcome] = useState<ScanOutcome | null>(null);
    const [progress, setProgress] = useState(0);
    const [total, setTotal] = useState(0);
    const [successCount, setSuccessCount] = useState(0);
    const [regionMismatchCount, setRegionMismatchCount] = useState(0);
    const [failCount, setFailCount] = useState(0);
    const [isStopping, setIsStopping] = useState(false);
    const [uniqueIpCount, setUniqueIpCount] = useState(0);
    const [grossIpCount, setGrossIpCount] = useState(0);
    const [ipCount, setIpCount] = useState(0);
    const [domainCount, setDomainCount] = useState(0);
    const [isPreparing, setIsPreparing] = useState(false);
    const [prepareDone, setPrepareDone] = useState(0);
    const [prepareTotal, setPrepareTotal] = useState(0);
    const [sourceRows, setSourceRows] = useState<SourceRow[]>([]);
    const [startTime, setStartTime] = useState<number | null>(null);
    const [now, setNow] = useState(Date.now());
    const [isPaused, setIsPaused] = useState(false);
    const [pausedAt, setPausedAt] = useState<number | null>(null);
    const regionPickerRef = useRef<HTMLDivElement>(null);

    const scannerRef = useRef<BatchScanner | null>(null);
    const cancelPreparingRef = useRef(false);
    const scanStopRequestedRef = useRef(false);
    const { showToast } = useToast();
    const { confirm } = useConfirm();

    // ---------- 测速方式切换 ----------


    // ---------- 本地 Agent ----------
    const [agentProbe, setAgentProbe] = useState<AgentProbeResult | null>(null);
    const [existingTask, setExistingTask] = useState<{ taskId: string; done: number; total: number; running: boolean; error?: string } | null>(null);
    const [stoppingExisting, setStoppingExisting] = useState(false);
    const recoveryRef = useRef<ScanRecovery | null>(readRecovery());
    const recoveryAttemptedRef = useRef(false);
    const [recoveryAvailable, setRecoveryAvailable] = useState(() => !!readRecovery());
    useEffect(() => {
        if (recoveryRef.current) onScanComplete([...recoveryRef.current.results]);
    }, []);
    const [agentChecking, setAgentChecking] = useState(false);
    const probeRequestRef = useRef(0);
    const [agentUrl, setAgentUrl] = useState<string>(
        () => localStorage.getItem('AGENT_URL') || (localStorage.getItem('LOCAL_AGENT_PORT')
            ? `http://127.0.0.1:${localStorage.getItem('LOCAL_AGENT_PORT')}` : DEFAULT_AGENT_URL)
    );
    const agentStopRef = useRef(false);
    const agentPausedRef = useRef(false);
    const agentPauseResolversRef = useRef<Array<() => void>>([]);
    const activeAgentUrlRef = useRef<string | null>(null);
    const agentModeRef = useRef(false);
    const wakeAgentWaiters = useCallback(() => {
        const resolvers = agentPauseResolversRef.current;
        agentPauseResolversRef.current = [];
        resolvers.forEach(resolve => resolve());
    }, []);
    const clearRecovery = useCallback(() => {
        removeRecoveryStorage();
        recoveryRef.current = null;
        setRecoveryAvailable(false);
    }, []);
    useEffect(() => { onScanStateChange(isScanning || isPreparing || !!existingTask?.running); }, [isScanning, isPreparing, existingTask?.running, onScanStateChange]);

    /** 探测本机 127.0.0.1 上的 Agent 服务 */
    const checkAgent = useCallback(async (address: string, silent = false) => {
        const requestId = ++probeRequestRef.current;
        setAgentChecking(true);
        try {
            const r = await probeLocalAgent(address);
            if (requestId !== probeRequestRef.current) return;
            setAgentProbe(r);
            if (!r.online || !r.status.running) setExistingTask(null);
            if (r.online && !silent) showToast('已连接到 Agent 服务', 'success');
        } catch {
            if (requestId === probeRequestRef.current) {
                setAgentProbe({ online: false, reason: 'offline' });
                setExistingTask(null);
            }
        } finally {
            if (requestId === probeRequestRef.current) setAgentChecking(false);
        }
    }, [showToast]);

    // 启动 & 端口变更：探测本地服务
    useEffect(() => {
        setAgentProbe(null);
        setExistingTask(null);
        setAgentChecking(false);
        if (activeTab !== 'local') {
            return;
        }
        if (!normalizeAgentUrl(agentUrl)) {
            setAgentProbe({ online: false, reason: 'invalid' });
            return;
        }
        const timer = window.setTimeout(() => void checkAgent(agentUrl, true), 600);
        return () => { window.clearTimeout(timer); probeRequestRef.current++; };
    }, [checkAgent, agentUrl, activeTab]);

    // A refreshed page no longer owns the browser's candidate queue. Observe only
    // the batch still held by the Agent and never start or stop it automatically.
    useEffect(() => {
        if (recoveryRef.current || activeTab !== 'local' || isScanning || isPreparing || !agentProbe?.online || !agentProbe.status.running || !agentProbe.status.task) return;
        const { baseUrl, status } = agentProbe;
        const taskId = status.task!.taskId;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            try {
                const progress = await inspectExistingAgentTask(baseUrl, taskId);
                if (cancelled) return;
                setExistingTask({ taskId, done: progress.done, total: progress.total, running: progress.running });
                if (progress.running) timer = setTimeout(poll, 1000);
                else setAgentProbe(previous => previous?.online && previous.baseUrl === baseUrl
                    ? { ...previous, status: { ...previous.status, running: false, task: null } } : previous);
            } catch (error) {
                if (cancelled) return;
                // Agent 离线或任务已变更时解除锁死，避免 existingTask.running 永远停在 true
                setExistingTask(null);
                if (error instanceof AgentTaskReplacedError) {
                    void checkAgent(baseUrl, true);
                } else {
                    setAgentProbe({ online: false, reason: 'offline' });
                }
            }
        };
        void poll();
        return () => { cancelled = true; if (timer) clearTimeout(timer); };
    }, [activeTab, agentProbe, isScanning, isPreparing, checkAgent]);

    const stopExistingTask = async () => {
        if (!existingTask?.running || !agentProbe?.online) return;
        setStoppingExisting(true);
        try {
            await stopExistingAgentTask(agentProbe.baseUrl, existingTask.taskId);
            showToast('已请求停止当前批次', 'success');
            await checkAgent(agentProbe.baseUrl, true);
        } catch (error) {
            showToast(error instanceof Error ? error.message : '停止任务失败，请重新检测服务', 'error');
            await checkAgent(agentProbe.baseUrl, true);
        } finally {
            setStoppingExisting(false);
        }
    };

    // ---------- 浏览器端测速可用性自检 ----------
    // 浏览器无法为任意 IP 设置 TLS SNI，只能依赖会失效的第三方泛解析域名；
    // 此处用一次真实浏览器测速来验证当前环境是否可用，失败则提示切换到本地测速。
    useEffect(() => {
        onAgentBaseUrlChange(agentProbe?.online ? agentProbe.baseUrl : null);
    }, [agentProbe, onAgentBaseUrlChange]);

    const [browserHealthy, setBrowserHealthy] = useState<boolean | null>(null);
    const [browserChecking, setBrowserChecking] = useState(false);

    const checkBrowser = useCallback(async () => {
        setBrowserChecking(true);
        setBrowserHealthy(null);
        try {
            // 从同步到的 Cloudflare IP 段中随机取样例 IP（10 个）用于自检，避免依赖写死地址
            const cidrs = ipSource === 'custom'
                ? selectedProvider?.cidrs || []
                : ipSource === 'cm'
                    ? cfIps?.cm_cidrs || []
                    : cfIps?.ipv4_cidrs || [];
            const sampleIps = cidrs.length > 0 ? generateRandomIps(cidrs, 10) : undefined;
            const ok = await probeBrowserAvailable(sampleIps);
            setBrowserHealthy(ok);
        } catch {
            setBrowserHealthy(false);
        } finally {
            setBrowserChecking(false);
        }
    }, [cfIps, ipSource, selectedProviderId]);

    // 进入「浏览器测速」Tab 时做一次自检
    useEffect(() => {
        if (activeTab === 'browser') void checkBrowser();
    }, [activeTab, checkBrowser]);

    useEffect(() => {
        if (!isRegionPickerOpen) return;
        const handlePointerDown = (event: MouseEvent) => {
            if (regionPickerRef.current && !regionPickerRef.current.contains(event.target as Node)) {
                setIsRegionPickerOpen(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setIsRegionPickerOpen(false);
        };
        document.addEventListener('mousedown', handlePointerDown);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handlePointerDown);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [isRegionPickerOpen]);

    const normalizedRegionSearch = regionSearch.trim().toLocaleLowerCase();
    const visibleRegionGroups = REGION_GROUPS.map(group => {
        const groupMatches = `${group.name} ${group.countryCode}`.toLocaleLowerCase().includes(normalizedRegionSearch);
        const visibleColos = group.colos.filter(colo => groupMatches
            || `${colo} ${getColoText(colo)}`.toLocaleLowerCase().includes(normalizedRegionSearch));
        return { ...group, visibleColos };
    }).filter(group => group.visibleColos.length > 0);

    const selectedColoList = Array.from(selectedColos).sort();
    const selectedRegionLabel = selectedColos.size === 0
        ? '不限地区'
        : selectedColoList.length <= 3
            ? selectedColoList.map(colo => {
                const name = getColoText(colo);
                return name === colo ? colo : `${colo} ${name}`;
            }).join('、')
            : `${selectedColos.size} 个机房`;

    const toggleCountry = (colos: string[]) => {
        setSelectedColos(previous => {
            const next = new Set(previous);
            const shouldSelect = !colos.every(colo => next.has(colo));
            colos.forEach(colo => shouldSelect ? next.add(colo) : next.delete(colo));
            return next;
        });
    };

    const toggleColo = (colo: string) => {
        setSelectedColos(previous => {
            const next = new Set(previous);
            if (next.has(colo)) next.delete(colo);
            else next.add(colo);
            return next;
        });
    };

    const addCustomColo = () => {
        const colo = customColo.trim().toUpperCase();
        if (!/^[A-Z0-9]{3}$/.test(colo) || !isColoSelectable(colo)) return;
        setSelectedColos(previous => new Set([...previous, colo]));
        setCustomColo('');
    };

    const showLocationWarning = async () => {
        const result = await confirm('检测到您目前网络处于代理或VPN环境，请处于直连状态下再开始测试，否则结果没有意义！', {
            confirmText: '坚持测试',
            confirmButtonColor: 'bg-orange-500 hover:bg-orange-600 focus:ring-orange-500',
            cancelText: '取消测试',
            cancelButtonColor: 'bg-green-500 hover:bg-green-600 focus:ring-green-500',
        });
        return result;
    };

    const validateInputs = (): { countNum: number; threadsNum: number; latencyLimitNum: number } | null => {
        const countTrim = count.trim();
        const threadsTrim = threads.trim();
        const latencyLimitTrim = latencyLimit.trim();
        let hasError = false;
        if (!/^\d+$/.test(countTrim) || parseInt(countTrim, 10) < 1) {
            setCountError('请输入有效的正整数');
            hasError = true;
        } else {
            setCountError('');
        }
        if (!/^\d+$/.test(threadsTrim) || parseInt(threadsTrim, 10) < 1) {
            setThreadsError('请输入大于等于1的整数');
            hasError = true;
        } else {
            setThreadsError('');
        }
        if (!/^\d+$/.test(latencyLimitTrim) || parseInt(latencyLimitTrim, 10) < 1 || parseInt(latencyLimitTrim, 10) > MAX_SCAN_LATENCY_MS) {
            setLatencyLimitError(`请输入 1 到 ${MAX_SCAN_LATENCY_MS} 之间的整数`);
            hasError = true;
        } else {
            setLatencyLimitError('');
        }
        if (hasError) return null;

        return {
            countNum: parseInt(countTrim, 10),
            threadsNum: parseInt(threadsTrim, 10),
            latencyLimitNum: parseInt(latencyLimitTrim, 10),
        };
    };

    const checkGeoLocation = async (): Promise<boolean> => {
        let isCN = true;
        try {
            const response = await fetch('https://api.ip.sb/geoip');
            const data = await response.json() as { country_code: string };
            isCN = data.country_code === 'CN';
        } catch (error) {
            console.error('Failed to determine location:', error);
            isCN = false;
        }
        if (!isCN) {
            return showLocationWarning();
        }
        return true;
    };

    const prepareTargets = async (): Promise<{ targets: string[]; candidateSource?: ScanCandidateSource & { snapshot(): Ipv4PoolSnapshot; segmentRemaining(): number }; cidrs?: string[]; resolvedMap?: Record<string, string | null> } | null> => {
        setSourceRows([]);
        setUniqueIpCount(0);
        setGrossIpCount(0);
        setIpCount(0);
        setDomainCount(0);

        if (cancelPreparingRef.current) return null;

        if (ipSource === 'third') {
            setPrepareDone(0);
            setPrepareTotal(0);

            // 先取出完整源列表，立即以"等待中"渲染全部条目
            const configuredSources = await getThirdPartySourceList();
            if (cancelPreparingRef.current) return null;
            if (!Array.isArray(configuredSources) || configuredSources.length === 0) {
                showToast('未配置第三方源，请先到"第三方IP/域名源"中添加', 'warning');
                return null;
            }

            const sources = configuredSources
                .map(source => source.replace(/^﻿/, '').trim())
                .filter(source => source !== '' && !source.startsWith('#'));
            if (sources.length === 0) return null;

            const parsedSources = sources.map(source => ({ source, parsed: parseThirdPartySource(source) }));
            const urlSources = parsedSources.flatMap(({ parsed }, sourceIndex) => parsed.kind === 'url'
                ? [{ sourceIndex, url: parsed.url }]
                : []);
            const directTargets = parsedSources.flatMap(({ parsed }) => parsed.kind === 'target'
                ? [{ ip: parsed.ip, port: parsed.port }]
                : []);
            const rows: SourceRow[] = parsedSources.map(({ source, parsed }) => {
                if (parsed.kind === 'url') {
                    return { url: parsed.url, status: 'pending' };
                }
                if (parsed.kind === 'target') {
                    return { url: source, status: 'done', ipCount: 1, domainCount: 0, ips: [{ ip: parsed.ip, port: parsed.port }] };
                }
                return { url: source, status: 'error', error: '格式无效' };
            });
            setSourceRows(rows);
            setPrepareTotal(urlSources.length);

            // 直接目标绕过源抓取 API；只有 URL 源需要后端拉取 IP 集合。
            const allIps = new Map<string, { ip: string; port: number }>();
            directTargets.forEach(item => allIps.set(`${item.ip}:${item.port}`, item));
            let grossCount = 0;
            let doneCount = 0;

            for (let i = 0; i < urlSources.length; i++) {
                if (cancelPreparingRef.current) return null;
                // 标记当前行为"解析中"
                const { sourceIndex, url } = urlSources[i];
                setSourceRows((prev) => prev.map((r, idx) => idx === sourceIndex ? { ...r, status: 'loading' } : r));
                setPrepareDone(i);

                let stat;
                try {
                    stat = await getThirdPartySourceIps(url);
                } catch (e) {
                    stat = { url, status: 'error', count: 0, ipCount: 0, domainCount: 0, ips: [], error: (e as Error).message };
                }

                // 更新当前行结果
                setSourceRows((prev) => prev.map((r, idx) => idx === sourceIndex ? {
                    url: stat.url,
                    status: stat.status === 'error' ? 'error' : 'done',
                    ipCount: stat.ipCount,
                    domainCount: stat.domainCount,
                    error: stat.error,
                    ips: stat.ips
                } : r));
                doneCount++;
                setPrepareDone(doneCount);

                if (stat.status !== 'error') {
                    for (const item of stat.ips) {
                        allIps.set(`${item.ip}:${item.port}`, item);
                    }
                }
                grossCount += stat.count;
            }

            if (cancelPreparingRef.current) return null;

            const finalIps = Array.from(allIps.values());
            let dedupIp = 0;
            let dedupDomain = 0;
            for (const item of finalIps) {
                if (isDomainName(item.ip)) dedupDomain++;
                else dedupIp++;
            }

            setUniqueIpCount(finalIps.length);
            setGrossIpCount(grossCount + directTargets.length);
            setIpCount(dedupIp);
            setDomainCount(dedupDomain);

            if (finalIps.length === 0) {
                showToast('未能获取到第三方源IP，请检查配置或后台日志', 'warning');
                return null;
            }

            const targets: string[] = [];
            const domainItems: { key: string; host: string }[] = [];
            for (const item of finalIps) {
                const key = `${item.ip}:${item.port}`;
                targets.push(key);
                // 收集域名源，前端用阿里云 DoH 解析出测速 IP
                if (isDomainName(item.ip)) domainItems.push({ key, host: item.ip });
            }

            const resolvedMap: Record<string, string | null> = {};
            if (domainItems.length > 0) {
                const entries = await Promise.all(
                    domainItems.map(async ({ key, host }) => [key, await resolveDomainToIp(host)] as const)
                );
                for (const [key, ip] of entries) resolvedMap[key] = ip;
            }

            return { targets, resolvedMap };
        }

        const cidrsToUse = ipSource === 'cf'
            ? (cfIps?.ipv4_cidrs?.length ? cfIps.ipv4_cidrs : (CF_CIDR_LIST || []))
            : ipSource === 'cm'
                ? (cfIps?.cm_cidrs?.length ? cfIps.cm_cidrs : (CF_CIDR_LIST || []))
                : (selectedProvider?.cidrs || []);

        if (!cidrsToUse || cidrsToUse.length === 0) {
            showToast(ipSource === 'custom'
                ? '请选择已添加网段的自定义服务商；若服务商已删除，请重新选择。'
                : '未找到Cloudflare IP段数据，请先点击上方的"同步IP段"按钮进行同步。', 'error');
            return null;
        }
        const candidateSource = createRandomIpv4CandidatePool(cidrsToUse, undefined, true);
        return { targets: [], candidateSource, cidrs: cidrsToUse };
    };

    // ---------- 本地 Agent 测速 ----------

    /** Agent 结果 -> 页面统一的 ScanResult，从而复用原有的结果列表与保存逻辑 */
    const toScanResult = (r: AgentResult): ScanResult => ({
        ip: r.host,
        port: r.port,
        isAvailable: r.ok,
        latency: r.ok ? r.latency : -1,
        colo: r.colo || undefined,
        domain: isDomainName(r.host) || undefined,
        tcpMs: r.tcpMs >= 0 ? r.tcpMs : undefined,
        tlsMs: r.tlsMs >= 0 ? r.tlsMs : undefined,
        error: r.error || undefined,
    });

    /**
     * 把页面已有的靶标字符串解析成 Agent 需要的 {host, ip, port}。
     * 域名源用 DoH 已解析出的 IP 去连接，但 host 保留域名，与浏览器端行为一致。
     */
    const buildAgentTarget = (
        raw: string,
        resolvedMap?: Record<string, string | null>,
        defaultPort = 443
    ) => {
        let host = raw;
        let port = defaultPort;
        const lastColon = raw.lastIndexOf(':');
        const closeBracket = raw.lastIndexOf(']');
        if (lastColon > -1 && lastColon > closeBracket) {
            const p = parseInt(raw.substring(lastColon + 1), 10);
            if (!isNaN(p)) {
                port = p;
                host = raw.substring(0, lastColon);
                if (host.startsWith('[') && host.endsWith(']')) host = host.substring(1, host.length - 1);
            }
        }
        if (port === 0) port = 443;
        const ip = (resolvedMap && resolvedMap[raw]) || host;
        return { host, ip, port };
    };

    const handleScan = async (recovery?: ScanRecovery) => {
        if (!recovery && activeTab === 'local' && ((agentProbe?.online && agentProbe.status.running) || existingTask?.running || recoveryAvailable)) return;
        cancelPreparingRef.current = false;
        scanStopRequestedRef.current = false;
        agentStopRef.current = false;
        agentPausedRef.current = false;
        wakeAgentWaiters();
        setIsPaused(false);
        setPausedAt(null);

        const resultsFound: ScanResult[] = recovery ? [...recovery.results] : [];
        let scanStarted = false;
        const val = recovery ? { countNum: recovery.count, threadsNum: recovery.threads, latencyLimitNum: recovery.latencyLimit } : validateInputs();
        if (!val) return;
        if (recovery && recovery.results.length >= val.countNum) agentStopRef.current = true;

        setScanOutcome(null);
        let candidatePoolCount = 0;
        let scanAttemptCount = recovery?.progress ?? 0;
        let mismatchCount = recovery?.mismatch ?? 0;
        let failureCount = recovery?.failures ?? 0;
        setIsPreparing(true);
        try {
            if (activeTab === 'local' && !agentProbe?.online) throw new Error('Agent 未连接');
            const shouldContinue = recovery ? true : await checkGeoLocation();
            if (!shouldContinue || cancelPreparingRef.current) {
                setIsPreparing(false);
                return;
            }

            const prepared = recovery ? {
                targets: recovery.targets ?? [], cidrs: recovery.cidrs, resolvedMap: recovery.resolvedMap,
                candidateSource: recovery.cidrs ? createRandomIpv4CandidatePool(recovery.cidrs, recovery.pool, true) : undefined,
            } : await prepareTargets();
            if (!prepared || cancelPreparingRef.current) {
                setIsPreparing(false);
                if (!cancelPreparingRef.current) {
                    setScanOutcome({
                        kind: 'error',
                        message: '未能加载扫描候选 IP',
                        candidates: 0,
                        tested: 0,
                        found: 0,
                        requested: val.countNum,
                    });
                }
                return;
            }
            const candidateCount = prepared.candidateSource?.total ?? prepared.targets.length;
            if (candidateCount === 0) {
                setIsPreparing(false);
                const message = '没有可扫描的候选 IP';
                setScanOutcome({
                    kind: 'error',
                    message,
                    candidates: 0,
                    tested: 0,
                    found: 0,
                    requested: val.countNum,
                });
                showToast(message, 'warning');
                return;
            }

            const effectivePort = recovery?.selectedPort ?? selectedPort;
            const effectiveSource = recovery?.source ?? ipSource;
            const scanPort = effectivePort === 'random' ? 0 : effectivePort;
            const targetAvailableCount = val.countNum;
            const candidates = prepared.targets;
            candidatePoolCount = candidateCount;
            const scanColos = new Set(recovery?.colos ?? selectedColos);
            setActiveScanColos(scanColos);

            if (recovery) {
                setCount(String(recovery.count)); setThreads(String(recovery.threads)); setLatencyLimit(String(recovery.latencyLimit));
                setSelectedPort(recovery.selectedPort); setIpSource(recovery.source); setSelectedColos(new Set(recovery.colos));
                setSelectedProviderId(recovery.providerId ?? '');
            }
            onScanComplete([...resultsFound]);
            setProgress(scanAttemptCount);
            setSuccessCount(resultsFound.length);
            setRegionMismatchCount(mismatchCount);
            setFailCount(failureCount);
            setTotal(candidatePoolCount);
            setIsPreparing(false);
            setIsScanning(true);
            setStartTime(recovery?.startedAt ?? Date.now());
            setNow(Date.now());
            scanStarted = true;

            const agentReady = activeTab === 'local';
            agentModeRef.current = agentReady;
            activeAgentUrlRef.current = agentReady && agentProbe?.online ? agentProbe.baseUrl : null;

            const onProgress = (result: ScanResult) => {
                scanAttemptCount++;
                setProgress(scanAttemptCount);
                if (isRegionQualifiedResult(result, scanColos)) {
                    setSuccessCount(success => success + 1);
                    resultsFound.push(result);
                    resultsFound.sort((a, b) => a.latency - b.latency);
                    onScanProgress([...resultsFound]);
                    if (agentReady && resultsFound.length >= targetAvailableCount && !agentStopRef.current) {
                        agentStopRef.current = true;
                        agentPausedRef.current = false;
                        wakeAgentWaiters();
                    }
                } else if (result.isAvailable) {
                    setRegionMismatchCount(++mismatchCount);
                } else {
                    setFailCount(++failureCount);
                }
            };

            const assignPort = (target: string) => {
                const randomPort = CLOUDFLARE_HTTPS_PORTS[Math.floor(Math.random() * CLOUDFLARE_HTTPS_PORTS.length)];
                return assignScanPort(target, effectiveSource, effectivePort, randomPort);
            };
            const scanTargets = prepared.candidateSource
                ? undefined
                : recovery ? candidates : candidates.map(assignPort);
            const scanCandidateSource: ScanCandidateSource | undefined = prepared.candidateSource
                ? {
                    total: prepared.candidateSource.total,
                    segmentRemaining: () => prepared.candidateSource!.segmentRemaining(),
                    next: () => {
                        const target = prepared.candidateSource?.next();
                        return target === undefined ? undefined : assignPort(target);
                    },
                }
                : undefined;
            const originalResolvedMap = prepared.resolvedMap;
            const scanResolvedMap = originalResolvedMap ? { ...originalResolvedMap } : undefined;
            if (scanTargets && scanResolvedMap && originalResolvedMap) {
                candidates.forEach((target, index) => {
                    if (Object.prototype.hasOwnProperty.call(originalResolvedMap, target)) {
                        scanResolvedMap[scanTargets[index]] = originalResolvedMap[target];
                    }
                });
            }
            await new Promise(resolve => setTimeout(resolve, 0));

            if (agentReady) {
                if (!agentProbe?.online) throw new Error('Agent 未连接');
                let targetIndex = recovery?.targetIndex ?? 0;
                const checkpoint: ScanRecovery = recovery ?? {
                    version: 1, baseUrl: agentProbe.baseUrl, cidrs: prepared.cidrs,
                    pool: prepared.candidateSource?.snapshot(), targets: scanTargets,
                    resolvedMap: scanResolvedMap, targetIndex: 0, pending: null,
                    count: val.countNum, threads: val.threadsNum, latencyLimit: val.latencyLimitNum,
                    source: effectiveSource, selectedPort: effectivePort, providerId: selectedProviderId, colos: [...scanColos],
                    total: candidatePoolCount, progress: 0, mismatch: 0, failures: 0,
                    results: [], startedAt: Date.now(),
                };
                let recoveryStorageDisabled = false;
                const saveCheckpoint = (value: ScanRecovery) => {
                    if (recoveryStorageDisabled) return;
                    try {
                        sessionStorage.setItem(RECOVERY_KEY, JSON.stringify(value));
                        recoveryRef.current = value;
                        setRecoveryAvailable(true);
                    } catch {
                        // 存储写满时清理不完整快照并降级继续扫描，避免异常锁死界面
                        recoveryStorageDisabled = true;
                        clearRecovery();
                        showToast('浏览器存储空间不足，已关闭本次自动续扫记录（不影响当前扫描）', 'warning');
                    }
                };
                saveCheckpoint(checkpoint);
                await scanWithAgent({
                    baseUrl: agentProbe.baseUrl,
                    nextTarget: () => {
                        const raw = scanCandidateSource ? scanCandidateSource.next() : scanTargets?.[targetIndex++];
                        return raw === undefined ? undefined : buildAgentTarget(raw, scanResolvedMap, scanPort);
                    },
                    segmentRemaining: scanCandidateSource?.segmentRemaining,
                    threads: val.threadsNum,
                    latencyLimit: val.latencyLimitNum,
                    source: effectiveSource,
                    shouldStop: () => agentStopRef.current,
                    shouldPause: () => agentPausedRef.current,
                    waitIfPaused: () => new Promise<void>(resolve => {
                        if (!agentPausedRef.current || agentStopRef.current) {
                            resolve();
                            return;
                        }
                        agentPauseResolversRef.current.push(resolve);
                    }),
                    onProgress: result => onProgress(toScanResult(result)),
                    resumeBatch: checkpoint.pending?.taskId ? { taskId: checkpoint.pending.taskId, since: checkpoint.pending.since } : undefined,
                    onBatchPrepared: () => {
                        checkpoint.pool = prepared.candidateSource?.snapshot();
                        checkpoint.targetIndex = targetIndex;
                        checkpoint.pending = { taskId: null, since: 0 };
                        saveCheckpoint(checkpoint);
                    },
                    onBatchStarted: taskId => { checkpoint.pending = { taskId, since: 0 }; saveCheckpoint(checkpoint); },
                    onBatchResult: since => {
                        checkpoint.pending = { taskId: checkpoint.pending?.taskId ?? null, since };
                        checkpoint.progress = scanAttemptCount; checkpoint.mismatch = mismatchCount;
                        checkpoint.failures = failureCount; checkpoint.results = [...resultsFound];
                        saveCheckpoint(checkpoint);
                    },
                    onBatchFinished: () => { checkpoint.pending = null; saveCheckpoint(checkpoint); },
                });
            } else {
                const scanner = new BatchScanner(
                    scanCandidateSource ?? scanTargets ?? [],
                    scanPort,
                    val.threadsNum,
                    val.latencyLimitNum,
                    onProgress,
                    () => {},
                    scanResolvedMap,
                    targetAvailableCount,
                    result => matchesSelectedColo(result.colo, scanColos),
                );
                scannerRef.current = scanner;
                await scanner.run();
            }

            const sortedResults = resultsFound.sort((a, b) => a.latency - b.latency);
            setProgress(scanAttemptCount);
            setIsStopping(false);
            setIsPaused(false);
            setPausedAt(null);
            agentPausedRef.current = false;
            wakeAgentWaiters();
            agentModeRef.current = false;
            activeAgentUrlRef.current = null;
            scannerRef.current?.stop();
            setNow(Date.now());
            onScanComplete(sortedResults);
            if (agentReady) {
                try { sessionStorage.setItem('kgcfip.scanResults', JSON.stringify(sortedResults)); }
                catch { showToast('浏览器存储空间不足，结果已显示在页面但未能写入刷新缓存', 'warning'); }
                clearRecovery();
                if (agentProbe?.online) await checkAgent(agentProbe.baseUrl, true);
            }
            setIsScanning(false);

            const reachedTarget = resultsFound.length >= targetAvailableCount;
            const outcomeKind: ScanOutcomeKind = reachedTarget
                ? 'success'
                : scanStopRequestedRef.current ? 'stopped' : 'incomplete';
            const message = reachedTarget
                ? `已达到目标，找到 ${targetAvailableCount} 个符合条件的 IP`
                : scanStopRequestedRef.current
                    ? `已手动停止，当前找到 ${resultsFound.length}/${targetAvailableCount} 个符合条件的 IP`
                    : ` ${candidatePoolCount} 个候选已测完，找到 ${resultsFound.length}/${targetAvailableCount} 个符合条件的 IP`;
            setScanOutcome({
                kind: outcomeKind,
                message,
                candidates: candidatePoolCount,
                tested: scanAttemptCount,
                found: resultsFound.length,
                requested: targetAvailableCount,
            });
        } catch (error) {
            console.error('Scan failed:', error);
            setIsScanning(false);
            setIsPreparing(false);
            setIsPaused(false);
            setPausedAt(null);
            setIsStopping(false);
            agentPausedRef.current = false;
            wakeAgentWaiters();
            agentModeRef.current = false;
            activeAgentUrlRef.current = null;
            scannerRef.current?.stop();
            setNow(Date.now());
            if (scanStarted) onScanComplete(resultsFound.sort((a, b) => a.latency - b.latency));
            const errorMessage = error instanceof Error ? error.message : '未知错误';
            // 若任务已丢失/被替换，或提交前就失败（无 taskId），清理失效快照防止锁死界面
            const currentRecovery = recoveryRef.current;
            if (
                error instanceof AgentTaskReplacedError ||
                (activeTab === 'local' && currentRecovery?.pending && !currentRecovery.pending.taskId) ||
                errorMessage.includes('无法保存扫描')
            ) {
                clearRecovery();
            }
            const message = `${scanStarted ? '扫描异常中断' : '候选加载失败'}：${errorMessage}`;
            setScanOutcome({
                kind: 'error',
                message,
                candidates: candidatePoolCount,
                tested: scanAttemptCount,
                found: resultsFound.length,
                requested: val.countNum,
            });
            showToast(message, 'error');
            if (activeTab === 'local' && agentProbe?.online) void checkAgent(agentProbe.baseUrl, true);
        }
    };

    useEffect(() => {
        const recovery = recoveryRef.current;
        if (!recovery || recoveryAttemptedRef.current || activeTab !== 'local' || !agentProbe?.online || agentProbe.baseUrl !== recovery.baseUrl) return;
        recoveryAttemptedRef.current = true;
        onScanComplete([...recovery.results]);
        if (recovery.pending && !recovery.pending.taskId) {
            showToast('刷新时任务正在提交，无法确认 Agent 任务归属；可点击「放弃续扫」恢复操作', 'error');
            return;
        }
        void handleScan(recovery);
    }, [activeTab, agentProbe]);

    const discardRecovery = () => {
        clearRecovery();
        if (agentProbe?.online) void checkAgent(agentProbe.baseUrl, true);
    };

    const resumeRecovery = () => {
        const recovery = recoveryRef.current;
        if (!recovery || !agentProbe?.online || agentProbe.baseUrl !== recovery.baseUrl) return;
        if (recovery.pending && !recovery.pending.taskId) {
            showToast('该记录提交状态不明确，请点击「放弃续扫」后重新开始', 'warning');
            return;
        }
        void handleScan(recovery);
    };

    const handleStopScan = () => {
        scanStopRequestedRef.current = true;
        setIsStopping(true);
        setIsPaused(false);
        setPausedAt(null);
        if (agentModeRef.current) {
            agentStopRef.current = true;
            agentPausedRef.current = false;
            wakeAgentWaiters();
        }
        if (scannerRef.current) {
            scannerRef.current.stop();
        }
    };

    const handlePause = () => {
        if (agentModeRef.current) {
            agentPausedRef.current = true;
            setPausedAt(Date.now());
            setIsPaused(true);
            const url = activeAgentUrlRef.current;
            if (url) {
                void pauseAgentScan(url).then(status => {
                    if (!agentPausedRef.current) return;
                    if (status === 'unsupported') {
                        showToast('当前 Agent 版本不支持批次内暂停，将在本批完成后暂停', 'warning');
                    } else if (status === 'failed') {
                        showToast('暂停请求未能送达 Agent，将在本批完成后暂停', 'warning');
                    }
                });
            }
            return;
        }
        if (scannerRef.current) {
            scannerRef.current.pause();
        }
        setPausedAt(Date.now());
        setIsPaused(true);
    };

    const handleResume = () => {
        if (pausedAt !== null) {
            // 将暂停时长补偿到 startTime，使已用时连续、预计剩余准确
            setStartTime((prev) => (prev !== null ? prev + (Date.now() - pausedAt) : prev));
        }
        setPausedAt(null);
        setIsPaused(false);
        if (agentModeRef.current) {
            agentPausedRef.current = false;
            wakeAgentWaiters();
            const url = activeAgentUrlRef.current;
            if (url) {
                void resumeAgentScan(url);
            }
            return;
        }
        if (scannerRef.current) {
            scannerRef.current.resume();
        }
    };

    // 扫描进行中且未暂停时，每 1 秒刷新 now 以更新已用时间
    useEffect(() => {
        if (!isScanning || isPaused) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [isScanning, isPaused]);

    return (
        <div className="scan-config dashboard-card bg-white dark:bg-gray-800 rounded-2xl p-5 sm:p-8 mb-5">
            <div className="flex items-center gap-3 mb-6">
                <span className="dashboard-icon"><Gauge className="w-5 h-5" /></span>
                <div><h2 className="text-lg font-semibold text-slate-800 dark:text-gray-100">IP 优选测速</h2><p className="text-xs text-slate-400 mt-1">配置扫描条件，寻找更快的节点</p></div>
            </div>
            
            <div className="grid grid-cols-2 gap-x-5 gap-y-5 mb-5">
                <div>
                    <label htmlFor="ip-source" className="block text-gray-700 dark:text-gray-300 text-sm font-bold mb-1">IP来源:</label>
                    <select
                        id="ip-source"
                        value={ipSource === 'custom' ? `provider:${selectedProviderId}` : ipSource}
                        onChange={(e) => {
                            const value = e.target.value;
                            if (value.startsWith('provider:')) {
                                setSelectedProviderId(value.slice(9));
                                setIpSource('custom');
                            } else {
                                setIpSource(value as ScannerIpSource);
                            }
                        }}
                        className="shadow appearance-none border rounded w-full py-2 px-3 text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50"
                        disabled={isScanning || isPreparing}
                    >
                        <option value="cf">CF官方IP</option>
                        <option value="cm">CM整理IP</option>
                        <option value="third">第三方 IP/域名源</option>
                        {ipSource === 'custom' && !selectedProvider && <option value={`provider:${selectedProviderId}`} disabled>服务商已删除，请重新选择</option>}
                        {customProviders.map(provider => <option key={provider.id} value={`provider:${provider.id}`}>{provider.name}</option>)}
                    </select>
                </div>
                <div>
                    <label htmlFor="ip-count" className="block text-gray-700 dark:text-gray-300 text-sm font-bold mb-1">目标可用IP数量:</label>
                    <input
                        id="ip-count"
                        type="text"
                        value={count}
                        onChange={(e) => { setCount(e.target.value); if (countError) setCountError(''); }}
                        className="shadow appearance-none border rounded w-full py-2 px-3 text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50"
                        disabled={isScanning || isPreparing}
                    />
                    {countError && <p className="text-red-500 text-xs mt-1">{countError}</p>}
                </div>
                <div>
                    <label htmlFor="port-select" className="block text-gray-700 dark:text-gray-300 text-sm font-bold mb-1">端口:</label>
                    {ipSource === 'third' ? (
                        <div className="flex h-10 items-center rounded border border-gray-200 bg-gray-50 px-3 text-sm text-gray-600 dark:border-gray-600 dark:bg-gray-700/60 dark:text-gray-300">
                            使用源内端口，缺省 443
                        </div>
                    ) : (
                        <select id="port-select" value={selectedPort} onChange={(e) => setSelectedPort(e.target.value === 'random' ? 'random' : Number(e.target.value))} className="shadow appearance-none border rounded w-full py-2 px-3 text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50" disabled={isScanning || isPreparing}>
                            <option value="random">随机</option>
                            {CLOUDFLARE_HTTPS_PORTS.map(port => (
                                <option key={port} value={port}>{port}</option>
                            ))}
                        </select>
                    )}
                </div>
                <div>
                    <label htmlFor="threads-count" className="block text-gray-700 dark:text-gray-300 text-sm font-bold mb-1">线程数:</label>
                    <input
                        id="threads-count"
                        type="text"
                        value={threads}
                        onChange={(e) => { setThreads(e.target.value); if (threadsError) setThreadsError(''); }}
                        className="shadow appearance-none border rounded w-full py-2 px-3 text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50"
                        disabled={isScanning || isPreparing}
                    />
                    {threadsError && <p className="text-red-500 text-xs mt-1">{threadsError}</p>}
                </div>
                <div>
                    <label htmlFor="latency-limit" className="block text-gray-700 dark:text-gray-300 text-sm font-bold mb-1">延迟限制(ms):</label>
                    <input
                        id="latency-limit"
                        type="text"
                        inputMode="numeric"
                        maxLength={4}
                        value={latencyLimit}
                        onChange={(e) => {
                            const value = e.target.value;
                            setLatencyLimit(
                                /^\d+$/.test(value) && Number(value) > MAX_SCAN_LATENCY_MS
                                    ? String(MAX_SCAN_LATENCY_MS)
                                    : value
                            );
                            if (latencyLimitError) setLatencyLimitError('');
                        }}
                        className="shadow appearance-none border rounded w-full py-2 px-3 text-gray-700 dark:text-white dark:bg-gray-700 dark:border-gray-600 leading-tight focus:outline-none focus:shadow-outline disabled:opacity-50"
                        disabled={isScanning || isPreparing}
                    />
                    {latencyLimitError && <p className="text-red-500 text-xs mt-1">{latencyLimitError}</p>}
                </div>
            </div>

            <div className={ipSource === 'third' ? 'mb-4' : 'hidden'}>
                <ThirdPartySource compact hidden={ipSource !== 'third'} />
            </div>

            <div className="mb-4 grid gap-4">
                <div>
                <label id="scan-region-label" className="mb-1 block text-sm font-semibold text-gray-700 dark:text-gray-300">扫描地区:</label>
                <div className="relative" ref={regionPickerRef}>
                    <button
                        type="button"
                        aria-labelledby="scan-region-label"
                        aria-expanded={isRegionPickerOpen}
                        aria-controls="scan-region-picker"
                        onClick={() => setIsRegionPickerOpen(open => !open)}
                        disabled={isScanning || isPreparing}
                        className="flex h-10 w-full items-center gap-2 rounded-md border border-gray-300 bg-white px-3 text-left text-sm text-gray-700 transition-colors hover:border-gray-400 focus:outline-none focus:ring-2 focus:ring-sky-500/30 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100"
                    >
                        <MapPin className="h-4 w-4 flex-none text-purple-600 dark:text-purple-300" />
                        <span className="min-w-0 flex-1 truncate">{selectedRegionLabel}</span>
                        <ChevronDown className={`h-4 w-4 flex-none text-gray-400 transition-transform ${isRegionPickerOpen ? 'rotate-180' : ''}`} />
                    </button>

                    {isRegionPickerOpen && (
                        <div
                            id="scan-region-picker"
                            aria-label="地区筛选选项"
                            className="mt-2 w-full overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-600 dark:bg-gray-800"
                        >
                            <div className="space-y-3 border-b border-gray-200 p-3 dark:border-gray-700">
                                <div className="relative">
                                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                                    <input
                                        type="search"
                                        aria-label="搜索国家、机房名称或代码"
                                        value={regionSearch}
                                        onChange={event => setRegionSearch(event.target.value)}
                                        placeholder="搜索国家、机房名称或代码"
                                        className="w-full rounded border border-gray-300 bg-white py-2 pl-9 pr-3 text-sm text-gray-800 outline-none focus:border-purple-500 focus:ring-2 focus:ring-purple-500/30 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100"
                                    />
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                                    <div className="flex flex-wrap items-center gap-1">
                                        <button type="button" onClick={() => setSelectedColos(previous => new Set([...previous, ...REGION_GROUPS.flatMap(group => group.colos)]))}
                                            className="rounded px-2.5 py-1.5 font-medium text-purple-700 hover:bg-purple-50 dark:text-purple-300 dark:hover:bg-purple-900/30">
                                            全选全部机房
                                        </button>
                                        <button type="button" onClick={() => setSelectedColos(new Set())} disabled={selectedColos.size === 0}
                                            className="rounded px-2.5 py-1.5 font-medium text-gray-600 hover:bg-gray-100 disabled:cursor-not-allowed disabled:text-gray-400 dark:text-gray-300 dark:hover:bg-gray-700 dark:disabled:text-gray-500">
                                            清空
                                        </button>
                                    </div>
                                    <span className="text-xs text-gray-500 dark:text-gray-400">{selectedColos.size === 0 ? '不限地区' : `已选 ${selectedColos.size} 个机房`}</span>
                                </div>
                            </div>

                            <div className="max-h-64 overflow-y-auto p-3">
                                {visibleRegionGroups.length > 0 ? (
                                    <div className="space-y-3">
                                        {visibleRegionGroups.map(group => {
                                            const allSelected = group.colos.every(colo => selectedColos.has(colo));
                                            const someSelected = group.colos.some(colo => selectedColos.has(colo));
                                            return (
                                                <section key={group.countryCode} className="border-b border-gray-100 pb-3 last:border-0 last:pb-0 dark:border-gray-700">
                                                    <label className="mb-2 flex cursor-pointer items-center gap-2 text-sm font-semibold text-gray-800 dark:text-gray-100">
                                                        <input
                                                            type="checkbox"
                                                            checked={allSelected}
                                                            ref={element => { if (element) element.indeterminate = someSelected && !allSelected; }}
                                                            onChange={() => toggleCountry(group.colos)}
                                                            className="h-4 w-4 rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                                                        />
                                                        <span>{group.name}</span>
                                                        <span className="font-normal text-gray-400">{group.colos.length}</span>
                                                    </label>
                                                    <div className="grid grid-cols-1 gap-x-4 gap-y-1 pl-6 sm:grid-cols-2">
                                                        {group.visibleColos.map(colo => (
                                                            <label key={colo} className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm text-gray-600 hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-700/70">
                                                                <input
                                                                    type="checkbox"
                                                                    checked={selectedColos.has(colo)}
                                                                    onChange={() => toggleColo(colo)}
                                                                    className="h-4 w-4 flex-none rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                                                                />
                                                                <span className="min-w-0 truncate">{getColoText(colo)}</span>
                                                                <code className="ml-auto flex-none text-xs text-gray-400">{colo}</code>
                                                            </label>
                                                        ))}
                                                    </div>
                                                </section>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <p className="py-6 text-center text-sm text-gray-500 dark:text-gray-400">没有匹配的地区</p>
                                )}
                            </div>

                            <div className="flex flex-wrap items-end gap-2 border-t border-gray-200 bg-gray-50 p-3 dark:border-gray-700 dark:bg-gray-900/30">
                                <label className="min-w-36 flex-1 text-xs font-medium text-gray-600 dark:text-gray-300">
                                    添加机房代码
                                    <input
                                        type="text"
                                        value={customColo}
                                        onChange={event => setCustomColo(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3))}
                                        onKeyDown={event => { if (event.key === 'Enter') addCustomColo(); }}
                                        placeholder="例如 NRT"
                                        className="mt-1 block w-full rounded border border-gray-300 bg-white px-2.5 py-2 font-mono text-sm text-gray-800 outline-none focus:border-purple-500 focus:ring-2 focus:ring-purple-500/30 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100"
                                    />
                                </label>
                                <button
                                    type="button"
                                    onClick={addCustomColo}
                                    disabled={!/^[A-Z0-9]{3}$/.test(customColo) || !isColoSelectable(customColo)}
                                    className="inline-flex h-9 items-center gap-1 rounded border border-gray-300 bg-white px-3 text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
                                >
                                    <Plus className="h-4 w-4" />
                                    添加
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setIsRegionPickerOpen(false)}
                                    className="h-9 rounded bg-purple-600 px-4 text-sm font-medium text-white hover:bg-purple-700"
                                >
                                    完成
                                </button>
                            </div>
                        </div>
                    )}
                </div>
                </div>
            </div>
            {measurementControlsHost && createPortal(
                <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800">
                <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm font-medium text-gray-700 dark:text-gray-200">全局测速方式</span>
                <div className="flex w-full max-w-sm items-center rounded-lg bg-slate-100 p-1 dark:bg-gray-700" role="group" aria-label="全局测速方式">
                    <button
                        type="button"
                        onClick={() => setActiveTab('browser')}
                        disabled={isScanning || isPreparing}
                        className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed ${activeTab === 'browser'
                            ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-white'
                            : 'text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
                            }`}
                    >
                        浏览器测速
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('local')}
                        disabled={isScanning || isPreparing}
                        className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed ${activeTab === 'local'
                            ? 'bg-white text-gray-900 shadow-sm dark:bg-gray-900 dark:text-white'
                            : 'text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
                            }`}
                    >
                        Agent 测速
                    </button>
                </div>
                {activeTab === 'local' && <span className={`text-xs ${agentProbe?.online ? 'text-green-700 dark:text-green-400' : 'text-gray-500 dark:text-gray-400'}`}>{agentProbe?.online ? `已连接 ${agentProbe.baseUrl}` : 'Agent 未连接'}</span>}
                </div>

            {/* ============ 测速方式：浏览器测速 / 本地测速 ============ */}
                {activeTab === 'local' && (
                    <details className="mt-3">
                    <summary className="cursor-pointer text-sm font-medium text-teal-700 dark:text-teal-400">Agent 连接设置</summary>
                    <div className="mt-2">
                    {/** Agent settings and task status are shared by every page. */}
                    <div className={'rounded-lg border overflow-hidden ' + (agentProbe?.online ? 'border-green-500 dark:border-green-500' : 'border-red-500 dark:border-red-500')}>
                        <div className="flex items-center justify-between gap-3 px-4 py-3 bg-gray-50 dark:bg-gray-900/40">
                            <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                <Cpu className="w-5 h-5 text-teal-500 flex-none" />
                                <span className="font-medium text-gray-700 dark:text-gray-200">Agent 服务</span>
                                {agentProbe === null && (
                                    <span className="px-2 py-0.5 text-xs rounded-full bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300">未检测</span>
                                )}
                                {agentProbe && !agentProbe.online && agentProbe.reason === 'offline' && (
                                    <span className="px-2 py-0.5 text-xs rounded-full bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">连接失败</span>
                                )}
                                {agentProbe && !agentProbe.online && agentProbe.reason === 'occupied' && (
                                    <span className="px-2 py-0.5 text-xs rounded-full bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">地址不是 Agent 服务</span>
                                )}
                                {agentProbe && !agentProbe.online && agentProbe.reason === 'invalid' && (
                                    <span className="px-2 py-0.5 text-xs rounded-full bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300">地址格式无效</span>
                                )}
                                {agentProbe?.online && (
                                    <span className="px-2 py-0.5 text-xs rounded-full bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300">
                                        已连接 {agentProbe.baseUrl}
                                        {agentProbe.status.running && agentProbe.status.task
                                            ? ` · 忙（${agentProbe.status.task.done}/${agentProbe.status.task.total}）`
                                            : ''}
                                    </span>
                                )}
                            </div>

                            <button
                                onClick={() => void checkAgent(agentUrl)}
                                disabled={agentChecking || isScanning || isPreparing}
                                className="flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md bg-teal-600 text-white hover:bg-teal-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex-none"
                            >
                                <RefreshCw className={`w-3 h-3 ${agentChecking ? 'animate-spin' : ''}`} />
                                {agentChecking ? '检测中' : '检测服务'}
                            </button>
                        </div>

                        <div className="px-4 py-3">
                            <div className="mb-3">
                                <label htmlFor="agent-url" className="mb-1.5 block text-sm text-gray-600 dark:text-gray-400">Agent 服务地址</label>
                                <input
                                    id="agent-url"
                                    type="url"
                                    value={agentUrl}
                                    onChange={(e) => {
                                        const value = e.target.value;
                                        probeRequestRef.current++;
                                        setAgentProbe(null);
                                        onAgentBaseUrlChange(null);
                                        setAgentUrl(value);
                                        localStorage.setItem('AGENT_URL', value);
                                    }}
                                    placeholder={DEFAULT_AGENT_URL}
                                    className="w-full px-3 py-2 text-sm font-mono rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:ring-2 focus:ring-teal-500 focus:border-transparent outline-none disabled:opacity-50"
                                    disabled={isScanning || isPreparing}
                                />
                                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">本机：{DEFAULT_AGENT_URL}；远程：填写完整的 HTTP 或 HTTPS 地址和端口。</p>
                            </div>

                            {!agentProbe?.online && (
                                <>
                                    <p className="text-sm text-gray-600 dark:text-gray-300 mb-2">
                                        请启动 Go 版 Agent，然后连接服务：
                                    </p>
                                    <ol className="list-decimal list-inside space-y-1.5 text-sm text-gray-600 dark:text-gray-400 mb-3">
                                        <li>运行已编译的 Go 版 Agent（Windows 为 <code className="px-1 rounded bg-gray-100 dark:bg-gray-700 text-xs">kgcfip-agent.exe</code>）。</li>
                                        <li>确认地址和端口与 Agent 一致，本机默认端口 {DEFAULT_AGENT_PORT}。</li>
                                        <li>远程访问时，Agent 需监听可访问的地址；HTTPS 网页连接远程 Agent 需要 HTTPS。</li>
                                        <li>Agent 没有身份验证，远程使用时请通过受保护的代理或私有网络访问。</li>
                                        <li>点击「检测服务」，连接成功后即可开始测速。</li>
                                    </ol>
                                </>
                            )}
                        </div>
                    </div>
                    </div>
                    </details>
                )}
                </div>, measurementControlsHost
            )}
            {activeTab === 'browser' && (
                <div className="mb-4">
                    <div className="space-y-3">
                        {browserChecking && (
                            <p className="text-sm text-gray-500 dark:text-gray-400">正在检测浏览器测速是否可用…</p>
                        )}
                        {!browserChecking && browserHealthy === true && (
                            <div className="flex items-start gap-2.5 rounded-lg border border-green-200 dark:border-green-700/50 bg-green-50 dark:bg-green-900/20 px-4 py-3">
                                <CheckCircle2 className="w-4 h-4 text-green-500 flex-none mt-0.5" />
                                <div className="text-sm text-green-800 dark:text-green-300">
                                    <p>浏览器测速已就绪</p>
                                </div>
                            </div>
                        )}
                        {!browserChecking && browserHealthy === false && (
                            <div className="flex items-start gap-2.5 rounded-lg border border-orange-200 dark:border-orange-700/50 bg-orange-50 dark:bg-orange-900/20 px-4 py-3">
                                <AlertTriangle className="w-4 h-4 text-orange-500 flex-none mt-0.5" />
                                <div className="text-sm text-orange-800 dark:text-orange-300">
                                    <p>当前环境的浏览器测速不可用（测速地址无法解析或连接失败）。</p>
                                    <p className="mt-1">
                                        建议使用「Agent 测速」：连接本地或远程 Agent 后执行测试。
                                        <button
                                            onClick={() => setActiveTab('local')}
                                            className="ml-1 inline-flex items-center gap-1 text-orange-700 dark:text-orange-200 font-medium underline underline-offset-2 hover:opacity-80"
                                        >
                                            切换到 Agent 测速 →
                                        </button>
                                    </p>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {activeTab === 'local' && existingTask && !isScanning && !isPreparing && (
                <div role="status" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
                    <p className="font-medium">{existingTask.running ? `Agent 当前批次：${existingTask.done} / ${existingTask.total}` : `Agent 当前批次已结束：${existingTask.done} / ${existingTask.total}`}</p>
                    <p className="mt-1">页面刷新后无法恢复之前的完整扫描和结果。当前批次结束后可重新开始；此任务也可能来自其他页面。</p>
                    {existingTask.error && <p className="mt-1">{existingTask.error}，请重新检测服务。</p>}
                    {existingTask.running && (
                        <button type="button" onClick={() => void stopExistingTask()} disabled={stoppingExisting} className="mt-2 rounded-md border border-amber-400 px-3 py-1.5 font-medium hover:bg-amber-100 disabled:opacity-50 dark:hover:bg-amber-900/40">
                            {stoppingExisting ? '正在停止…' : '停止当前批次'}
                        </button>
                    )}
                </div>
            )}
            {activeTab === 'local' && recoveryAvailable && !isScanning && !isPreparing && (() => {
                const recovery = recoveryRef.current;
                const sameAgent = !!agentProbe?.online && !!recovery && agentProbe.baseUrl === recovery.baseUrl;
                const ambiguousPending = !!recovery?.pending && !recovery.pending.taskId;
                const canResume = sameAgent && !ambiguousPending && !(agentProbe?.online && agentProbe.status.running);
                return (
                    <div role="status" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
                        <p className="font-medium">存在未完成的扫描记录（已找到 {recovery?.results.length ?? 0} 个结果）</p>
                        <p className="mt-1">
                            {ambiguousPending
                                ? '上次中断时任务正在提交，无法确认 Agent 任务归属；请先放弃续扫后再开始新测试。'
                                : recovery && !sameAgent
                                    ? `该记录来自 ${recovery.baseUrl}，与当前连接地址不一致；可切回原地址恢复或直接放弃续扫。`
                                    : '连接原 Agent 后可继续恢复；若任务已失效或想重新开始，请点击「放弃续扫」（已显示结果会保留）。'}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                            {canResume && (
                                <button type="button" onClick={resumeRecovery} className="rounded-md bg-amber-600 px-3 py-1.5 font-medium text-white hover:bg-amber-700">
                                    继续恢复
                                </button>
                            )}
                            <button type="button" onClick={discardRecovery} className="rounded-md border border-amber-400 px-3 py-1.5 font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40">
                                放弃续扫
                            </button>
                        </div>
                    </div>
                );
            })()}

            <div className="mb-2 flex justify-center" >
                <button onClick={() => void handleScan()} disabled={isScanning || isPreparing || (activeTab === 'local' && (!agentProbe?.online || agentProbe.status.running || !!existingTask?.running || recoveryAvailable))} className="flex flex-1 justify-center items-center bg-indigo-600 text-white font-semibold py-3 px-4 rounded-lg hover:bg-indigo-700 transition-colors disabled:bg-gray-400 disabled:cursor-not-allowed">
                    {isPreparing ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Play className="w-4 h-4 mr-2" />}
                    {isPreparing
                        ? (ipSource === 'third' && prepareTotal > 0
                            ? `解析源 ${prepareDone}/${prepareTotal}`
                            : '准备中...')
                            : isScanning
                                ? (isPaused ? `已暂停 (${progress}/${total})` : `测试中... (${progress}/${total})`)
                                : (activeTab === 'local'
                                    ? (!agentProbe?.online
                                        ? 'Agent 未连接'
                                        : agentProbe.status.running || existingTask?.running
                                            ? 'Agent 正在执行任务'
                                            : recoveryAvailable
                                                ? '请先处理未完成记录'
                                                : '开始测试（Agent）')
                                    : '开始测试（浏览器）')}
                </button>
                {isPreparing && (
                    <button onClick={() => { cancelPreparingRef.current = true; setIsPreparing(false); }} style={{ marginLeft: "8px" }}
                            className="flex items-center bg-red-600 text-white font-bold py-2 px-4 rounded-md hover:bg-red-700 transition-colors">
                        <StopCircle className="w-4 h-4 mr-2" />
                        取消准备
                    </button>
                )}
                {isScanning && (
                    <button onClick={handleStopScan} style={{ marginLeft: "8px" }} disabled={isStopping}
                            className="flex items-center bg-red-600 text-white font-bold py-2 px-4 rounded-md hover:bg-red-700 transition-colors disabled:bg-gray-400 disabled:cursor-not-allowed">
                        <StopCircle className="w-4 h-4 mr-2" />
                        {isStopping ? '停止中...' : '停止测试'}
                    </button>
                )}
            </div >

            {(isScanning || (scanOutcome !== null && scanOutcome.candidates > 0)) && (() => {
                const endRef = isPaused && pausedAt !== null ? pausedAt : now;
                const elapsedSec = startTime ? Math.floor((endRef - startTime) / 1000) : 0;
                const requestedCount = Math.max(1, parseInt(count, 10) || 1);
                const isFinished = !isScanning && scanOutcome !== null;
                const percent = Math.min(100, Math.round((successCount / requestedCount) * 100));
                const fmt = (s: number) => {
                    const m = Math.floor(s / 60);
                    const sec = s % 60;
                    return `${m}:${sec.toString().padStart(2, '0')}`;
                };
                return (
                    <div className="mb-4 w-full border-y border-gray-200 py-4 dark:border-gray-700">
                        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                            <div className="flex min-w-0 items-center gap-3">
                                <span className="text-xl font-semibold tabular-nums text-purple-700 dark:text-purple-300">{percent}%</span>
                                <div className="text-sm">
                                    <div className="font-semibold text-gray-800 dark:text-gray-100">{isFinished ? scanOutcome.message : '测速进度'}</div>
                                    <div className="text-gray-500 dark:text-gray-400">已测 {progress.toLocaleString('zh-CN')} / {total.toLocaleString('zh-CN')} 个候选，合格 {successCount} / {requestedCount}</div>
                                </div>
                            </div>
                            {isScanning && <div className="flex items-center gap-2">
                                {isPaused ? (
                                    <button
                                        type="button"
                                        onClick={handleResume}
                                        aria-label="继续测试"
                                        title="继续测试"
                                        className="flex h-9 w-9 items-center justify-center rounded-md bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/50 dark:text-green-300 dark:hover:bg-green-800/50"
                                    >
                                        <Play className="w-4 h-4" />
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={handlePause}
                                        aria-label="暂停测试"
                                        title="暂停测试"
                                        className="flex h-9 w-9 items-center justify-center rounded-md bg-yellow-100 text-yellow-700 hover:bg-yellow-200 dark:bg-yellow-900/50 dark:text-yellow-300 dark:hover:bg-yellow-800/50"
                                    >
                                        <Pause className="w-4 h-4" />
                                    </button>
                                )}
                            </div>}
                        </div>
                        <div
                            className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700"
                            role="progressbar"
                            aria-label="测速进度"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={percent}
                        >
                            <div className="h-full rounded-full bg-green-500 transition-all duration-300" style={{ width: `${percent}%` }} />
                        </div>
                        <div className={`mt-2 grid gap-2 text-xs sm:text-sm ${activeScanColos.size > 0 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'}`}>
                            <span className="text-green-700 dark:text-green-400">成功 {successCount}</span>
                            {activeScanColos.size > 0 && (
                                <span className="text-center text-amber-700 dark:text-amber-400">地区不符 {regionMismatchCount}</span>
                            )}
                            <span className="text-center text-gray-600 dark:text-gray-400">已用 {fmt(elapsedSec)}</span>
                            <span className="text-right text-red-700 dark:text-red-400">失败 {failCount}</span>
                        </div>
                    </div>
                );
            })()}

            {scanOutcome && scanOutcome.candidates === 0 && !isScanning && !isPreparing && (
                <div
                    role="status"
                    aria-live="polite"
                    className={`mb-4 flex items-start gap-3 rounded-md border px-4 py-3 ${scanOutcome.kind === 'success'
                        ? 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300'
                        : scanOutcome.kind === 'error'
                            ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300'
                            : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300'
                        }`}
                >
                    {scanOutcome.kind === 'success'
                        ? <CheckCircle2 className="mt-0.5 h-5 w-5 flex-none" />
                        : <AlertTriangle className="mt-0.5 h-5 w-5 flex-none" />}
                    <div className="min-w-0">
                        <p className="font-medium">{scanOutcome.message}</p>
                        <p className="mt-1 text-sm opacity-80">
                            已测试 {scanOutcome.tested.toLocaleString('zh-CN')} 个 · 合格 {scanOutcome.found}/{scanOutcome.requested}
                        </p>
                    </div>
                </div>
            )}

            {/* 第三方源逐条解析展示区 */}
            {ipSource === 'third' && sourceRows.length > 0 && (
                <div className="mb-4 bg-gray-50 dark:bg-gray-700/50 rounded-lg p-3 border border-gray-100 dark:border-gray-700">
                    <h3 className="text-xs font-bold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
                        第三方IP/域名获取详情 {isPreparing && `(${prepareDone}/${prepareTotal})`}
                    </h3>

                    {/* 解析完成后的总览信息 */}
                    {!isPreparing && (
                        <div className="mb-3 text-sm text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-800/50 p-2 rounded-md text-center">
                            共发现 <strong className="text-blue-500 font-semibold">{grossIpCount}</strong> 个记录，
                            去重后剩余 <strong className="text-purple-500 font-semibold">{uniqueIpCount}</strong> 个，
                            其中 IP <strong className="text-green-500 font-semibold">{ipCount}</strong> 个、
                            域名 <strong className="text-orange-500 font-semibold">{domainCount}</strong> 个。
                        </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {sourceRows.map((row, idx) => (
                            <div key={idx} className="flex items-center justify-between bg-white dark:bg-gray-800 p-2 rounded border border-gray-100 dark:border-gray-600 shadow-sm text-xs transition-colors hover:border-purple-200 dark:hover:border-purple-800">
                                <div className="truncate flex-1 mr-2 text-gray-600 dark:text-gray-300 font-mono" title={row.url}>
                                    {row.url.replace(/^https?:\/\//, '')}
                                </div>
                                <span className="flex items-center gap-1 shrink-0">
                                    {row.status === 'pending' && (
                                        <span className="px-2 py-0.5 rounded-full font-bold shadow-sm bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                                            等待中
                                        </span>
                                    )}
                                    {row.status === 'loading' && (
                                        <span className="flex items-center gap-1 px-2 py-0.5 rounded-full font-bold shadow-sm bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                                            <Loader2 className="w-3 h-3 animate-spin" />
                                            解析中
                                        </span>
                                    )}
                                    {row.status === 'done' && (
                                        <>
                                            {row.ipCount! > 0 && (
                                                <span className="px-2 py-0.5 rounded-full font-bold shadow-sm bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" title="IP 个数">
                                                    IP {row.ipCount}
                                                </span>
                                            )}
                                            {row.domainCount! > 0 && (
                                                <span className="px-2 py-0.5 rounded-full font-bold shadow-sm bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400" title="域名个数">
                                                    域名 {row.domainCount}
                                                </span>
                                            )}
                                            {row.ipCount === 0 && row.domainCount === 0 && (
                                                <span className="px-2 py-0.5 rounded-full font-bold shadow-sm bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400" title="该源未返回有效条目">
                                                    未解析出
                                                </span>
                                            )}
                                        </>
                                    )}
                                    {row.status === 'error' && (
                                        <span className="px-2 py-0.5 rounded-full font-bold shadow-sm bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" title={row.error || '请求失败'}>
                                            失败
                                        </span>
                                    )}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}

        </div >
    );
}
