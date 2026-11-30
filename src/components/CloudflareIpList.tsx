import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CloudflareIps, deleteCustomIpProvider, getCloudflareIps, reorderCustomIpProviders, saveCustomIpProvider, syncCloudflareIps } from '../api';
import { ChevronDown, Cloud, GripVertical, Plus, RotateCw, Save, Search } from 'lucide-react';
import { getCustomIpProviders, type CustomIpProvider } from '../utils/customIpProviders';
import { parseIpv4CidrList } from '../utils/ipRange';
import { toggleLineComments } from '../utils/textEditor';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';

interface CloudflareIpListProps {
    onDataLoaded: (data: CloudflareIps) => void;
}

/** 服务商编辑草稿独立保存，切换条目时不会丢失未保存内容。 */
interface ProviderDraft {
    name: string;
    text: string;
}

/** 自定义服务商列表每页最多渲染数量，避免数百条时页面过长。 */
const PROVIDERS_PER_PAGE = 20;

/**
 * 以统一列表管理只读官方网段和可编辑的自定义服务商网段。
 *
 * @param props 网段变更后的父组件通知。
 * @returns IP 段管理界面。
 */
export function CloudflareIpList({ onDataLoaded }: CloudflareIpListProps) {
    const [cfIps, setCfIps] = useState<CloudflareIps | null>(null);
    const [loading, setLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [isReordering, setIsReordering] = useState(false);
    const [draggingProviderId, setDraggingProviderId] = useState<string | null>(null);
    const [dragOverProviderId, setDragOverProviderId] = useState<string | null>(null);
    const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
    const [selectedProviderId, setSelectedProviderId] = useState('');
    const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
    const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
    const [newName, setNewName] = useState('');
    const [showAddProvider, setShowAddProvider] = useState(false);
    const [providerSearch, setProviderSearch] = useState('');
    const [providerPage, setProviderPage] = useState(1);
    const [providerPageSize, setProviderPageSize] = useState(10);
    const { showToast } = useToast();
    const { confirm } = useConfirm();
    const providers = getCustomIpProviders(cfIps);
    const editingProvider = providers.find(provider => provider.id === editingProviderId);
    const editingDraft = editingProvider
        ? drafts[editingProvider.id] ?? { name: editingProvider.name, text: editingProvider.text }
        : null;
    const busy = loading || isSaving || isReordering;

    /** 加载已保存网段，失败时递增间隔重试。 */
    const loadData = async (retryCount = 3) => {
        setLoading(true);
        for (let attempt = 1; attempt <= retryCount; attempt++) {
            try {
                const data = await getCloudflareIps();
                setCfIps(data);
                if (data) onDataLoaded(data);
                setLoading(false);
                return;
            } catch (error) {
                console.error(`Failed to fetch Cloudflare IPs (attempt ${attempt}/${retryCount})`, error);
                if (attempt < retryCount) {
                    await new Promise(resolve => setTimeout(resolve, attempt * 1000));
                } else {
                    showToast('获取 IP 段失败，可点击同步按钮重试', 'error');
                }
            } finally {
                if (attempt === retryCount) setLoading(false);
            }
        }
    };

    /** 同步官方网段；自定义服务商由接口保留，不受同步影响。 */
    const handleSync = async () => {
        setLoading(true);
        try {
            const data = await syncCloudflareIps();
            setCfIps(data);
            onDataLoaded(data);
            showToast('IP 段同步完成', 'success');
        } catch {
            showToast('同步 IP 段失败', 'error');
        } finally {
            setLoading(false);
        }
    };

    /** 保存服务商并同步父组件数据。 */
    const persistProvider = async (provider: CustomIpProvider): Promise<boolean> => {
        setIsSaving(true);
        try {
            const data = await saveCustomIpProvider(provider);
            setCfIps(data);
            onDataLoaded(data);
            return true;
        } catch (error) {
            showToast(error instanceof Error ? error.message : '保存自定义服务商失败', 'error');
            return false;
        } finally {
            setIsSaving(false);
        }
    };

    /** 创建服务商后直接展开其编辑区。 */
    const handleAddProvider = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const name = newName.trim();
        if (!name) {
            showToast('请输入服务商名称', 'warning');
            return;
        }
        const provider: CustomIpProvider = { id: crypto.randomUUID(), name, text: '', cidrs: [] };
        if (!await persistProvider(provider)) return;
        setNewName('');
        setShowAddProvider(false);
        setProviderSearch('');
        setSelectedProviderId(provider.id);
        setEditingProviderId(provider.id);
        setProviderPage(Math.ceil((providers.length + 1) / providerPageSize));
        setExpandedItems(current => new Set(current).add(`provider:${provider.id}`));
        showToast('服务商已添加，请填写并保存网段', 'success');
    };

    /** 校验并保存当前服务商的名称与 CIDR。 */
    const handleSaveProvider = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!editingProvider || !editingDraft) return;
        const name = editingDraft.name.trim();
        if (!name) {
            showToast('请输入服务商名称', 'warning');
            return;
        }
        const { cidrs, invalidEntries, duplicateCount } = parseIpv4CidrList(editingDraft.text);
        if (invalidEntries.length > 0) {
            showToast(`有 ${invalidEntries.length} 项格式无效，请修正后再保存`, 'warning');
            return;
        }
        if (cidrs.length > 500 || editingDraft.text.length > 100_000) {
            showToast('每个服务商最多保存 500 段，文本最多 100000 个字符', 'warning');
            return;
        }
        if (!await persistProvider({ id: editingProvider.id, name, cidrs, text: editingDraft.text })) return;
        setDrafts(current => {
            const next = { ...current };
            delete next[editingProvider.id];
            return next;
        });
        setEditingProviderId(null);
        showToast(duplicateCount ? `已保存 ${cidrs.length} 段，跳过重复 ${duplicateCount} 项` : `已保存 ${cidrs.length} 段`, 'success');
    };

    /** 依据拖放位置更新并持久化服务商顺序。 */
    const handleDropProvider = async (sourceId: string, targetId: string) => {
        setDraggingProviderId(null);
        setDragOverProviderId(null);
        if (sourceId === targetId || isReordering) return;
        const reordered = [...providers];
        const sourceIndex = reordered.findIndex(provider => provider.id === sourceId);
        if (sourceIndex < 0 || !reordered.some(provider => provider.id === targetId)) return;
        const [moved] = reordered.splice(sourceIndex, 1);
        const targetIndex = reordered.findIndex(provider => provider.id === targetId);
        reordered.splice(targetIndex, 0, moved);
        setIsReordering(true);
        try {
            const data = await reorderCustomIpProviders(reordered.map(provider => provider.id));
            setCfIps(data);
            onDataLoaded(data);
            showToast('服务商顺序已更新', 'success');
        } catch (error) {
            showToast(error instanceof Error ? error.message : '调整服务商顺序失败', 'error');
        } finally {
            setIsReordering(false);
        }
    };

    /** 删除指定服务商前确认，避免误删其网段。 */
    const handleDeleteProvider = async (provider: CustomIpProvider) => {
        if (!await confirm(`确定删除服务商「${provider.name}」及其所有自定义网段吗？未保存的修改也会丢失。`)) return;
        setIsSaving(true);
        try {
            const data = await deleteCustomIpProvider(provider.id);
            setCfIps(data);
            onDataLoaded(data);
            setDrafts(current => {
                const next = { ...current };
                delete next[provider.id];
                return next;
            });
            if (editingProviderId === provider.id) setEditingProviderId(null);
            if (selectedProviderId === provider.id) setSelectedProviderId(data.custom_providers?.[0]?.id || '');
            setExpandedItems(current => {
                const next = new Set(current);
                next.delete(`provider:${provider.id}`);
                return next;
            });
            showToast('服务商已删除', 'success');
        } catch (error) {
            showToast(error instanceof Error ? error.message : '删除服务商失败', 'error');
        } finally {
            setIsSaving(false);
        }
    };

    /** 切换列表条目的展开状态。 */
    const toggleExpanded = (id: string) => {
        setExpandedItems(current => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    /** 更新指定服务商的草稿内容。 */
    const updateDraft = (providerId: string, changes: Partial<ProviderDraft>) => {
        const draft = drafts[providerId] ?? { name: '', text: '' };
        setDrafts(current => ({ ...current, [providerId]: { ...draft, ...changes } }));
    };

    /** 支持在 CIDR 文本框中用 Ctrl + / 批量切换注释。 */
    const handleCustomCidrKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, providerId: string) => {
        const isSlashKey = event.code === 'Slash' || event.key === '/' || event.key === '?';
        if (!event.ctrlKey || !isSlashKey || event.repeat) return;
        event.preventDefault();
        const textarea = event.currentTarget;
        const draft = drafts[providerId] ?? { name: '', text: '' };
        const result = toggleLineComments(draft.text, textarea.selectionStart, textarea.selectionEnd);
        if (!result) return;
        updateDraft(providerId, { text: result.text });
        requestAnimationFrame(() => {
            textarea.setSelectionRange(result.selectionStart, result.selectionEnd, textarea.selectionDirection || 'none');
        });
    };

    useEffect(() => {
        void loadData();
    }, []);

    const defaultSources = [
        { id: 'cf', name: 'CF 官方', cidrs: cfIps?.ipv4_cidrs || [] },
        { id: 'cm', name: 'CM 整理', cidrs: cfIps?.cm_cidrs || [] },
    ];
    const normalizedProviderSearch = providerSearch.trim().toLocaleLowerCase();
    const filteredProviders = normalizedProviderSearch
        ? providers.filter(provider => provider.name.toLocaleLowerCase().includes(normalizedProviderSearch))
        : providers;
    const providerPageCount = Math.max(1, Math.ceil(filteredProviders.length / providerPageSize));
    const visibleProviderPage = Math.min(providerPage, providerPageCount);
    const visibleProviders = filteredProviders.slice((visibleProviderPage - 1) * providerPageSize, visibleProviderPage * providerPageSize);

    return (
        <section className="mb-6 rounded-lg border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800 sm:p-6">
            <header className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-9 w-9 flex-none items-center justify-center rounded-md bg-sky-50 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"><Cloud className="h-5 w-5" /></span>
                    <div><h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">IP 段</h2><p className="text-xs text-gray-500 dark:text-gray-400">统一查看官方网段和自定义服务商网段</p></div>
                </div>
                <button type="button" onClick={() => void handleSync()} disabled={busy} className="inline-flex h-9 items-center gap-2 rounded-md border border-gray-300 px-3 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700" title="同步 CF 官方和 CM 整理网段">
                    <RotateCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />{loading ? '同步中' : '同步网段'}
                </button>
            </header>

            <div className="mt-5 overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
                <div className="border-b border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-700/40 dark:text-gray-400">官方网段固定置顶；自定义服务商可搜索并拖动排序。</div>
                {defaultSources.map(source => {
                    const isExpanded = expandedItems.has(source.id);
                    return <div key={source.id} className="border-b border-gray-200 last:border-b-0 dark:border-gray-700">
                        <button type="button" aria-expanded={isExpanded} onClick={() => toggleExpanded(source.id)} className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-gray-50 dark:hover:bg-gray-700/50">
                            <ChevronDown className={`h-4 w-4 flex-none text-gray-400 transition-transform ${isExpanded ? '' : '-rotate-90'}`} />
                            <span className="min-w-0 flex-1 text-sm font-semibold text-gray-800 dark:text-gray-100">{source.name}</span>
                            <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">{source.cidrs.length} 段</span>
                            <span className="rounded bg-gray-100 px-2 py-0.5 text-[11px] text-gray-500 dark:bg-gray-700 dark:text-gray-400">默认 · 只读</span>
                        </button>
                        {isExpanded && <div className="max-h-52 overflow-y-auto border-t border-gray-100 px-3 dark:border-gray-700">
                            {source.cidrs.length > 0 ? source.cidrs.map(cidr => <div key={cidr} className="border-b border-gray-100 py-2.5 last:border-b-0 dark:border-gray-700"><code className="break-all text-sm text-gray-700 dark:text-gray-200">{cidr}</code></div>) : <p className="py-5 text-center text-sm text-gray-500 dark:text-gray-400">{loading ? '正在加载网段…' : '暂无网段数据'}</p>}
                        </div>}
                    </div>;
                })}

                <div className="border-b border-gray-200 dark:border-gray-700">
                    <div className="flex items-center gap-3 bg-gray-50 px-3 py-2.5 dark:bg-gray-700/40">
                        <span className="min-w-0 flex-1 text-sm font-semibold text-gray-800 dark:text-gray-100">自定义服务商</span>
                        <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">共 {providers.length} 家{normalizedProviderSearch ? ` · 筛选出 ${filteredProviders.length} 家` : ''}</span>
                        <button type="button" onClick={() => setShowAddProvider(current => !current)} disabled={busy} className="inline-flex items-center gap-1.5 rounded-md border border-sky-600 px-2.5 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-50 disabled:opacity-50 dark:border-sky-400 dark:text-sky-300 dark:hover:bg-sky-900/30"><Plus className="h-3.5 w-3.5" />添加服务商</button>
                    </div>

                    {showAddProvider && <form onSubmit={handleAddProvider} className="flex flex-wrap gap-2 border-b border-gray-100 bg-sky-50/70 p-3 dark:border-gray-700 dark:bg-sky-900/10">
                        <label htmlFor="new-provider-name" className="sr-only">新服务商名称</label>
                        <input autoFocus id="new-provider-name" value={newName} onChange={event => setNewName(event.target.value)} maxLength={50} placeholder="输入服务商名称" disabled={busy} className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                        <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-sky-600"><Plus className="h-4 w-4" />创建</button>
                        <button type="button" onClick={() => { setShowAddProvider(false); setNewName(''); }} disabled={busy} className="rounded-md px-3 py-2 text-sm text-gray-600 hover:bg-white/70 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700">取消</button>
                    </form>}

                    {providers.length > 0 && <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 px-3 py-2 dark:border-gray-700">
                        <div className="relative min-w-48 flex-1">
                            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                            <input type="search" value={providerSearch} onChange={event => { setProviderSearch(event.target.value); setProviderPage(1); }} placeholder="搜索服务商名称…" aria-label="搜索自定义服务商" className="w-full rounded-md border border-gray-200 bg-white py-2 pl-9 pr-3 text-sm text-gray-800 outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100" />
                        </div>
                        {providers.length > PROVIDERS_PER_PAGE && <label className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">每页
                            <select value={providerPageSize} onChange={event => { setProviderPageSize(Number(event.target.value)); setProviderPage(1); }} className="rounded border border-gray-200 bg-white px-1.5 py-1 text-xs text-gray-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200">
                                <option value={10}>10</option><option value={20}>20</option><option value={50}>50</option><option value={100}>100</option>
                            </select>家
                        </label>}
                    </div>}
                    {providers.length === 0 && !showAddProvider ? <p className="px-3 py-6 text-center text-sm text-gray-500 dark:text-gray-400">还没有自定义服务商，可点击“添加服务商”创建。</p> : filteredProviders.length === 0 && providers.length > 0 ? <p className="px-3 py-6 text-center text-sm text-gray-500 dark:text-gray-400">没有匹配“{providerSearch}”的服务商。</p> : visibleProviders.map(provider => {
                        const itemId = `provider:${provider.id}`;
                        const isExpanded = expandedItems.has(itemId);
                        const isEditing = editingProviderId === provider.id;
                        return <div
                            key={provider.id}
                            onDragOver={event => { event.preventDefault(); setDragOverProviderId(provider.id); }}
                            onDragLeave={() => setDragOverProviderId(current => current === provider.id ? null : current)}
                            onDrop={event => {
                                event.preventDefault();
                                const sourceId = event.dataTransfer.getData('text/plain');
                                if (sourceId) void handleDropProvider(sourceId, provider.id);
                            }}
                            className={`border-t border-gray-100 dark:border-gray-700 ${dragOverProviderId === provider.id && draggingProviderId !== provider.id ? 'bg-sky-50 dark:bg-sky-900/20' : ''} ${draggingProviderId === provider.id ? 'opacity-50' : ''}`}
                        >
                            <div className="flex items-center gap-2 px-2 py-1.5">
                                <span draggable={!busy} onDragStart={event => {
                                    event.dataTransfer.effectAllowed = 'move';
                                    event.dataTransfer.setData('text/plain', provider.id);
                                    setDraggingProviderId(provider.id);
                                }} onDragEnd={() => { setDraggingProviderId(null); setDragOverProviderId(null); }} className="cursor-grab touch-none rounded p-1 text-gray-400 hover:bg-gray-100 active:cursor-grabbing dark:hover:bg-gray-700" title="拖动调整服务商顺序" aria-label={`拖动调整${provider.name}的顺序`}><GripVertical className="h-4 w-4" /></span>
                                <button type="button" aria-expanded={isExpanded} onClick={() => { setSelectedProviderId(provider.id); toggleExpanded(itemId); }} disabled={busy} className="flex min-w-0 flex-1 items-center gap-3 rounded px-1.5 py-2 text-left hover:bg-gray-50 disabled:opacity-50 dark:hover:bg-gray-700/50">
                                    <ChevronDown className={`h-4 w-4 flex-none text-gray-400 transition-transform ${isExpanded ? '' : '-rotate-90'}`} />
                                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-800 dark:text-gray-100">{provider.name}</span>
                                    <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400">{provider.cidrs.length} 段</span>
                                </button>
                                <button type="button" onClick={() => {
                                    setSelectedProviderId(provider.id);
                                    setExpandedItems(current => new Set(current).add(itemId));
                                    setDrafts(current => ({ ...current, [provider.id]: current[provider.id] ?? { name: provider.name, text: provider.text } }));
                                    setEditingProviderId(provider.id);
                                }} disabled={busy} className="rounded px-2 py-1.5 text-xs font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:text-sky-300 dark:hover:bg-sky-900/30">编辑</button>
                                <button type="button" onClick={() => void handleDeleteProvider(provider)} disabled={busy} className="rounded px-2 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-900/30">删除</button>
                            </div>
                            {isExpanded && <div className="border-t border-gray-100 px-3 py-3 dark:border-gray-700">
                                {isEditing && editingDraft ? <form onSubmit={handleSaveProvider} className="space-y-3">
                                    <div><label htmlFor={`provider-name-${provider.id}`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">服务商名称</label><input id={`provider-name-${provider.id}`} value={editingDraft.name} onChange={event => updateDraft(provider.id, { name: event.target.value })} maxLength={50} disabled={busy} className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" /></div>
                                    <label htmlFor={`provider-cidrs-${provider.id}`} className="sr-only">编辑自定义 IPv4 网段</label>
                                    <textarea id={`provider-cidrs-${provider.id}`} value={editingDraft.text} onChange={event => updateDraft(provider.id, { text: event.target.value })} onKeyDown={event => handleCustomCidrKeyDown(event, provider.id)} placeholder={'每行一个 IPv4 地址或 CIDR，例如：\n203.0.113.0/24\n198.51.100.0/24\n# 以 # 开头的行不会扫描'} disabled={busy} rows={10} className="block max-h-96 min-h-52 w-full resize-y rounded-md border border-gray-300 bg-white px-3 py-2.5 font-mono text-sm leading-6 text-gray-800 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                                    <div className="flex flex-wrap items-center justify-between gap-3"><p className="min-w-0 flex-1 text-xs leading-5 text-gray-500 dark:text-gray-400">已保存 {provider.cidrs.length} 段。# 注释行不会扫描；选中多行按 Ctrl + / 注释或恢复。</p><div className="flex gap-2"><button type="button" onClick={() => setEditingProviderId(null)} disabled={busy} className="rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700">取消</button><button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-md bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"><Save className="h-4 w-4" />{isSaving ? '保存中' : '保存网段'}</button></div></div>
                                </form> : provider.cidrs.length > 0 ? <div className="max-h-52 overflow-y-auto">{provider.cidrs.map(cidr => <div key={cidr} className="border-b border-gray-100 py-2.5 last:border-b-0 dark:border-gray-700"><code className="break-all text-sm text-gray-700 dark:text-gray-200">{cidr}</code></div>)}</div> : <p className="py-4 text-center text-sm text-gray-500 dark:text-gray-400">该服务商暂无网段。</p>}
                            </div>}
                        </div>;
                    })}
                    {filteredProviders.length > PROVIDERS_PER_PAGE && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 px-3 py-3 dark:border-gray-700">
                        <span className="text-xs text-gray-500 dark:text-gray-400">显示 {(visibleProviderPage - 1) * providerPageSize + 1}–{Math.min(visibleProviderPage * providerPageSize, filteredProviders.length)} / {filteredProviders.length} 家</span>
                        <div className="flex items-center gap-2">
                            <button type="button" onClick={() => setProviderPage(page => Math.max(1, page - 1))} disabled={providerPage <= 1 || busy} className="rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-200">上一页</button>
                            <span className="min-w-16 text-center text-xs text-gray-500 dark:text-gray-400">{visibleProviderPage} / {providerPageCount}</span>
                            <button type="button" onClick={() => setProviderPage(page => Math.min(providerPageCount, page + 1))} disabled={providerPage >= providerPageCount || busy} className="rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 disabled:cursor-not-allowed disabled:opacity-40 dark:border-gray-600 dark:text-gray-200">下一页</button>
                        </div>
                    </div>}
                </div>
            </div>
        </section>
    );
}
