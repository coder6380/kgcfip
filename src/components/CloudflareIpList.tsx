import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CloudflareIps, deleteCustomIpProvider, getCloudflareIps, reorderCustomIpProviders, saveCustomIpProvider, syncCloudflareIps } from '../api';
import { Cloud, GripVertical, Plus, RotateCw, Save, Trash2 } from 'lucide-react';
import { getCustomIpProviders, type CustomIpProvider } from '../utils/customIpProviders';
import { parseIpv4CidrList } from '../utils/ipRange';
import { toggleLineComments } from '../utils/textEditor';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';

interface CloudflareIpListProps {
    onDataLoaded: (data: CloudflareIps) => void;
}

/** 服务商编辑草稿独立保存，切换标签时不会丢失未保存内容。 */
interface ProviderDraft {
    name: string;
    text: string;
}

/**
 * 展示官方网段，并按独立标签管理各服务商的自定义网段。
 *
 * @param props 网段变更后的父组件通知。
 * @returns IP 段管理界面。
 */
export function CloudflareIpList({ onDataLoaded }: CloudflareIpListProps) {
    const [cfIps, setCfIps] = useState<CloudflareIps | null>(null);
    const [loading, setLoading] = useState(false);
    const [isSavingCustom, setIsSavingCustom] = useState(false);
    const [activeTab, setActiveTab] = useState<'cf' | 'cm' | 'custom'>('cf');
    const [selectedProviderId, setSelectedProviderId] = useState('');
    const [isEditingProvider, setIsEditingProvider] = useState(false);
    const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
    const [newName, setNewName] = useState('');
    const [showAddProvider, setShowAddProvider] = useState(false);
    const [isReorderingProviders, setIsReorderingProviders] = useState(false);
    const [draggingProviderId, setDraggingProviderId] = useState<string | null>(null);
    const { showToast } = useToast();
    const { confirm } = useConfirm();
    const providers = getCustomIpProviders(cfIps);
    const activeProvider = providers.find(provider => provider.id === selectedProviderId) || providers[0];
    const activeDraft = activeProvider ? drafts[activeProvider.id] ?? { name: activeProvider.name, text: activeProvider.text } : null;
    const busy = loading || isSavingCustom || isReorderingProviders;

    /** 加载已保存网段，失败时递增间隔重试。 */
    const loadData = async (retryCount = 3) => {
        setLoading(true);
        for (let attempt = 1; attempt <= retryCount; attempt++) {
            try {
                const cfData = await getCloudflareIps();
                setCfIps(cfData);
                if (cfData) onDataLoaded(cfData);
                setLoading(false);
                return;
            } catch (err) {
                console.error(`Failed to fetch Cloudflare IPs (attempt ${attempt}/${retryCount})`, err);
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

    /** 同步官方和 CM 网段，不重置当前服务商的编辑草稿。 */
    const handleSync = async () => {
        setLoading(true);
        try {
            const data = await syncCloudflareIps();
            setCfIps(data);
            onDataLoaded(data);
            showToast('IP 段同步完成', 'success');
        } catch (err) {
            showToast('同步 IP 段失败', 'error');
        } finally {
            setLoading(false);
        }
    };

    /**
     * 保存服务商并同步父组件，保留服务端返回的详细错误。
     *
     * @param provider 要保存的服务商。
     * @returns 保存是否成功。
     */
    const persistProvider = async (provider: CustomIpProvider): Promise<boolean> => {
        setIsSavingCustom(true);
        try {
            const data = await saveCustomIpProvider(provider);
            setCfIps(data);
            onDataLoaded(data);
            return true;
        } catch (error) {
            showToast(error instanceof Error ? error.message : '保存自定义服务商失败', 'error');
            return false;
        } finally {
            setIsSavingCustom(false);
        }
    };

    /** 创建空分组并切换到新标签，后续可批量填写网段。 */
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
        setActiveTab('custom');
        setSelectedProviderId(provider.id);
        setIsEditingProvider(true);
        showToast('服务商已添加，请填写并保存网段', 'success');
    };

    /** 校验并保存当前服务商的名称与网段。 */
    const handleSaveProvider = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!activeProvider || !activeDraft) return;
        const name = activeDraft.name.trim();
        if (!name) {
            showToast('请输入服务商名称', 'warning');
            return;
        }
        const { cidrs, invalidEntries, duplicateCount } = parseIpv4CidrList(activeDraft.text);
        if (invalidEntries.length > 0) {
            showToast(`有 ${invalidEntries.length} 项格式无效，请修正后再保存`, 'warning');
            return;
        }
        if (cidrs.length > 500 || activeDraft.text.length > 100_000) {
            showToast('每个服务商最多保存 500 段，文本最多 100000 个字符', 'warning');
            return;
        }
        if (!await persistProvider({ id: activeProvider.id, name, cidrs, text: activeDraft.text })) return;
        setDrafts(current => {
            const next = { ...current };
            delete next[activeProvider.id];
            return next;
        });
        setIsEditingProvider(false);
        showToast(duplicateCount ? `已保存 ${cidrs.length} 段，跳过重复 ${duplicateCount} 项` : `已保存 ${cidrs.length} 段`, 'success');
    };

    /**
     * 将拖动的服务商插入目标位置，并将新顺序持久化。
     *
     * @param sourceId 被拖动的服务商 ID。
     * @param targetId 放置目标服务商 ID。
     */
    const handleDropProvider = async (sourceId: string, targetId: string) => {
        setDraggingProviderId(null);
        if (sourceId === targetId || isReorderingProviders) return;
        const reordered = [...providers];
        const sourceIndex = reordered.findIndex(provider => provider.id === sourceId);
        const targetIndex = reordered.findIndex(provider => provider.id === targetId);
        if (sourceIndex < 0 || targetIndex < 0) return;
        const [movedProvider] = reordered.splice(sourceIndex, 1);
        reordered.splice(targetIndex, 0, movedProvider);
        setIsReorderingProviders(true);
        try {
            const data = await reorderCustomIpProviders(reordered.map(provider => provider.id));
            setCfIps(data);
            onDataLoaded(data);
            showToast('服务商顺序已更新', 'success');
        } catch (error) {
            showToast(error instanceof Error ? error.message : '调整服务商顺序失败', 'error');
        } finally {
            setIsReorderingProviders(false);
        }
    };

    /** 删除前提示用户，避免误删已保存网段及当前草稿。 */
    const handleDeleteProvider = async () => {
        if (!activeProvider || !await confirm(`确定删除服务商「${activeProvider.name}」及其所有自定义网段吗？未保存的修改也会丢失。`)) return;
        setIsSavingCustom(true);
        try {
            const data = await deleteCustomIpProvider(activeProvider.id);
            setCfIps(data);
            onDataLoaded(data);
            setDrafts(current => {
                const next = { ...current };
                delete next[activeProvider.id];
                return next;
            });
            setSelectedProviderId(providers.find(provider => provider.id !== activeProvider.id)?.id || '');
            setIsEditingProvider(false);
            setActiveTab('custom');
            showToast('服务商已删除', 'success');
        } catch (error) {
            showToast(error instanceof Error ? error.message : '删除服务商失败', 'error');
        } finally {
            setIsSavingCustom(false);
        }
    };

    /** 更新当前分组草稿，不影响其他标签页。 */
    const updateDraft = (changes: Partial<ProviderDraft>) => {
        if (!activeProvider || !activeDraft) return;
        setDrafts(current => ({ ...current, [activeProvider.id]: { ...activeDraft, ...changes } }));
    };

    /** 支持对选中行批量切换注释，同时恢复文本选区。 */
    const handleCustomCidrKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        const isSlashKey = event.code === 'Slash' || event.key === '/' || event.key === '?';
        if (!event.ctrlKey || !isSlashKey || event.repeat || !activeDraft) return;
        event.preventDefault();
        const textarea = event.currentTarget;
        const result = toggleLineComments(activeDraft.text, textarea.selectionStart, textarea.selectionEnd);
        if (!result) return;
        updateDraft({ text: result.text });
        requestAnimationFrame(() => {
            textarea.setSelectionRange(result.selectionStart, result.selectionEnd, textarea.selectionDirection || 'none');
        });
    };

    useEffect(() => {
        void loadData();
    }, []);

    useEffect(() => {
        if (providers.length > 0 && !providers.some(provider => provider.id === selectedProviderId)) {
            setSelectedProviderId(providers[0].id);
        }
    }, [providers, selectedProviderId]);

    const tabItems = [
        { id: 'cf' as const, label: 'CF 官方', count: cfIps?.ipv4_cidrs?.length || 0 },
        { id: 'cm' as const, label: 'CM 整理', count: cfIps?.cm_cidrs?.length || 0 },
        { id: 'custom' as const, label: '自定义', count: providers.reduce((total, provider) => total + provider.cidrs.length, 0) },
    ];
    const visibleCidrs = activeTab === 'cf' ? cfIps?.ipv4_cidrs || [] : cfIps?.cm_cidrs || [];

    return (
        <section className="mb-6 rounded-lg border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800 sm:p-6">
            <header className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-9 w-9 flex-none items-center justify-center rounded-md bg-sky-50 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"><Cloud className="h-5 w-5" /></span>
                    <div><h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">IP 段</h2><p className="text-xs text-gray-500 dark:text-gray-400">按服务商管理测速使用的 IPv4 网段</p></div>
                </div>
                <button type="button" onClick={() => void handleSync()} disabled={busy} className="inline-flex h-9 items-center gap-2 rounded-md border border-gray-300 px-3 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700" title="同步 CF 官方和 CM 整理网段">
                    <RotateCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />{loading ? '同步中' : '同步网段'}
                </button>
            </header>

            <div className="mt-5 border-b border-gray-200 dark:border-gray-700">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 py-2" role="tablist" aria-label="IP 段来源">
                    {tabItems.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id} disabled={busy} onClick={() => setActiveTab(tab.id)} className={`flex-none border-b-2 px-1 pb-2.5 pt-1 text-sm transition-colors disabled:opacity-50 ${activeTab === tab.id ? 'border-sky-600 font-semibold text-sky-700 dark:border-sky-400 dark:text-sky-300' : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100'}`}>{tab.label}<span className="ml-2 text-xs tabular-nums text-gray-400">{tab.count}</span>{tab.id === 'custom' && Object.keys(drafts).length > 0 && <span className="ml-1" aria-label="有未保存的修改">*</span>}</button>)}
                    <button type="button" onClick={() => setShowAddProvider(current => !current)} disabled={busy} className="inline-flex items-center gap-1.5 rounded-md border border-sky-600 px-2.5 py-1.5 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-50 disabled:opacity-50 dark:border-sky-400 dark:text-sky-300 dark:hover:bg-sky-900/30"><Plus className="h-3.5 w-3.5" />添加服务商</button>
                </div>
            </div>

            {showAddProvider && <form onSubmit={handleAddProvider} className="mt-3 flex flex-wrap gap-2 rounded-md bg-sky-50 p-3 dark:bg-sky-900/20">
                <label htmlFor="new-provider-name" className="sr-only">新服务商名称</label>
                <input autoFocus id="new-provider-name" value={newName} onChange={event => setNewName(event.target.value)} maxLength={50} placeholder="输入服务商名称" disabled={busy} className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-sky-600"><Plus className="h-4 w-4" />创建</button>
                <button type="button" onClick={() => { setShowAddProvider(false); setNewName(''); }} disabled={busy} className="rounded-md px-3 py-2 text-sm text-gray-600 hover:bg-white/70 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700">取消</button>
            </form>}

            <div className="pt-4" role="tabpanel">
                {activeTab === 'custom' && activeProvider && activeDraft && isEditingProvider ? (
                    <form onSubmit={handleSaveProvider} className="space-y-3">
                        <div className="flex flex-wrap items-end gap-2">
                            <div className="min-w-0 flex-1"><label htmlFor="provider-name" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">服务商名称</label><input id="provider-name" value={activeDraft.name} onChange={event => updateDraft({ name: event.target.value })} maxLength={50} disabled={busy} className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" /></div>
                            <button type="button" onClick={() => void handleDeleteProvider()} disabled={busy} className="inline-flex items-center gap-2 rounded-md border border-red-300 px-3 py-2 text-sm text-red-700 disabled:opacity-50 dark:border-red-800 dark:text-red-300"><Trash2 className="h-4 w-4" />删除服务商</button>
                        </div>
                        <label htmlFor="custom-ip-cidr" className="sr-only">编辑自定义 IPv4 网段</label>
                        <textarea id="custom-ip-cidr" value={activeDraft.text} onChange={event => updateDraft({ text: event.target.value })} onKeyDown={handleCustomCidrKeyDown} placeholder={'每行一个 IPv4 地址或 CIDR，例如：\n203.0.113.0/24\n198.51.100.0/24\n# 以 # 开头的行不会扫描'} disabled={busy} rows={12} className="block max-h-96 min-h-60 w-full resize-y rounded-md border border-gray-300 bg-white px-3 py-2.5 font-mono text-sm leading-6 text-gray-800 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                        <div className="flex flex-wrap items-center justify-between gap-3"><p className="min-w-0 flex-1 text-xs leading-5 text-gray-500 dark:text-gray-400">已保存 {activeProvider.cidrs.length} 段。删除行后保存即可批量删除；# 注释行不会扫描。选中多行按 Ctrl + / 注释或恢复。切换标签会保留未保存的编辑。</p><button type="submit" disabled={busy} className="inline-flex h-10 flex-none items-center justify-center gap-2 rounded-md bg-sky-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"><Save className="h-4 w-4" />{isSavingCustom ? '保存中' : '保存网段'}</button></div>
                    </form>
                ) : activeTab === 'custom' ? (
                    <div className="space-y-3">
                        {providers.length > 0 && <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-gray-200 p-1 dark:border-gray-600" aria-label="自定义服务商列表">
                            {providers.map(provider => <div
                                key={provider.id}
                                draggable={!busy}
                                onDragStart={event => {
                                    event.dataTransfer.effectAllowed = 'move';
                                    event.dataTransfer.setData('text/plain', provider.id);
                                    setDraggingProviderId(provider.id);
                                }}
                                onDragEnd={() => setDraggingProviderId(null)}
                                onDragOver={event => event.preventDefault()}
                                onDrop={event => {
                                    event.preventDefault();
                                    const sourceId = event.dataTransfer.getData('text/plain');
                                    if (sourceId) void handleDropProvider(sourceId, provider.id);
                                }}
                                className={`flex items-center gap-2 rounded-md border px-2 py-1.5 transition-colors ${selectedProviderId === provider.id ? 'border-sky-300 bg-sky-50 dark:border-sky-700 dark:bg-sky-900/30' : 'border-transparent hover:bg-gray-50 dark:hover:bg-gray-700'} ${draggingProviderId === provider.id ? 'opacity-40' : ''}`}
                            >
                                <span className="cursor-grab touch-none text-gray-400 active:cursor-grabbing" title="拖动调整顺序" aria-label={`拖动调整${provider.name}的顺序`}><GripVertical className="h-4 w-4" /></span>
                                <button type="button" onClick={() => { setSelectedProviderId(provider.id); setIsEditingProvider(false); }} disabled={busy} className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left text-sm disabled:opacity-50">
                                    <span className="truncate font-medium text-gray-700 dark:text-gray-200">{provider.name}</span>
                                    <span className="flex-none text-xs tabular-nums text-gray-400">{provider.cidrs.length} 段</span>
                                </button>
                            </div>)}
                        </div>}
                        <div className="flex flex-wrap items-center gap-2">
                            {activeProvider && <>
                                <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-700 dark:text-gray-300">当前：{activeProvider.name}</span>
                                <button type="button" onClick={() => { setDrafts(current => ({ ...current, [activeProvider.id]: current[activeProvider.id] ?? { name: activeProvider.name, text: activeProvider.text } })); setIsEditingProvider(true); }} disabled={busy} className="inline-flex items-center gap-1.5 rounded-md border border-sky-600 px-3 py-2 text-sm font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:border-sky-400 dark:text-sky-300 dark:hover:bg-sky-900/30"><Save className="h-4 w-4" />编辑网段</button>
                            </>}
                        </div>
                        {!activeProvider && <div className="rounded-md border border-dashed border-gray-300 py-8 text-center dark:border-gray-600"><p className="text-sm text-gray-500 dark:text-gray-400">还没有自定义服务商</p><button type="button" onClick={() => setShowAddProvider(true)} className="mt-3 text-sm font-medium text-sky-700 hover:underline dark:text-sky-300">添加第一个服务商</button></div>}
                        {activeProvider && activeProvider.cidrs.length > 0 && <ul className="max-h-52 divide-y divide-gray-100 overflow-y-auto pr-1 dark:divide-gray-700">{activeProvider.cidrs.map(cidr => <li key={cidr} className="flex min-h-10 items-center justify-between gap-3 py-1.5"><code className="min-w-0 break-all text-sm text-gray-700 dark:text-gray-200">{cidr}</code></li>)}</ul>}
                        {activeProvider && activeProvider.cidrs.length === 0 && <p className="py-5 text-center text-sm text-gray-500 dark:text-gray-400">该服务商暂无网段，请点击“编辑网段”添加。</p>}
                    </div>
                ) : visibleCidrs.length > 0 ? (
                    <ul className="max-h-52 divide-y divide-gray-100 overflow-y-auto pr-1 dark:divide-gray-700">{visibleCidrs.map(cidr => <li key={cidr} className="flex min-h-10 items-center justify-between gap-3 py-1.5"><code className="min-w-0 break-all text-sm text-gray-700 dark:text-gray-200">{cidr}</code></li>)}</ul>
                ) : <p className="py-5 text-center text-sm text-gray-500 dark:text-gray-400">{loading ? '正在加载网段…' : '暂无网段数据'}</p>}
            </div>
        </section>
    );
}
