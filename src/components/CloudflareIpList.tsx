import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CloudflareIps, deleteCustomIpProvider, getCloudflareIps, saveCustomIpProvider, syncCloudflareIps } from '../api';
import { Cloud, Plus, RotateCw, Save, Trash2 } from 'lucide-react';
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
    const [activeTab, setActiveTab] = useState('cf');
    const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
    const [newName, setNewName] = useState('');
    const { showToast } = useToast();
    const { confirm } = useConfirm();
    const providers = getCustomIpProviders(cfIps);
    const activeProvider = providers.find(provider => `provider:${provider.id}` === activeTab);
    const activeDraft = activeProvider ? drafts[activeProvider.id] ?? { name: activeProvider.name, text: activeProvider.text } : null;
    const busy = loading || isSavingCustom;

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
        setActiveTab(`provider:${provider.id}`);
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
        showToast(duplicateCount ? `已保存 ${cidrs.length} 段，跳过重复 ${duplicateCount} 项` : `已保存 ${cidrs.length} 段`, 'success');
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
            setActiveTab('cf');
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

    const tabItems = [
        { id: 'cf', label: 'CF 官方', count: cfIps?.ipv4_cidrs?.length || 0 },
        { id: 'cm', label: 'CM 整理', count: cfIps?.cm_cidrs?.length || 0 },
        ...providers.map(provider => ({ id: `provider:${provider.id}`, label: provider.name, count: provider.cidrs.length })),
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

            <form onSubmit={handleAddProvider} className="mt-5 flex flex-wrap gap-2">
                <label htmlFor="new-provider-name" className="sr-only">新服务商名称</label>
                <input id="new-provider-name" value={newName} onChange={event => setNewName(event.target.value)} maxLength={50} placeholder="输入自定义服务商名称" disabled={busy} className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-md border border-sky-600 px-3 py-2 text-sm font-medium text-sky-700 disabled:opacity-50 dark:border-sky-400 dark:text-sky-300"><Plus className="h-4 w-4" />添加服务商</button>
            </form>
            <div className="mt-5 border-b border-gray-200 dark:border-gray-700">
                <div className="flex gap-5 overflow-x-auto" role="tablist" aria-label="IP 段来源">
                    {tabItems.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id} disabled={busy} onClick={() => setActiveTab(tab.id)} className={`-mb-px flex-none border-b-2 px-1 pb-2.5 text-sm transition-colors disabled:opacity-50 ${activeTab === tab.id ? 'border-sky-600 font-semibold text-sky-700 dark:border-sky-400 dark:text-sky-300' : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100'}`}>{tab.label}<span className="ml-2 text-xs tabular-nums text-gray-400">{tab.count}</span>{tab.id.startsWith('provider:') && drafts[tab.id.slice(9)] && <span className="ml-1" aria-label="有未保存的修改">*</span>}</button>)}
                </div>
            </div>

            <div className="pt-4" role="tabpanel">
                {activeProvider && activeDraft ? (
                    <form onSubmit={handleSaveProvider} className="space-y-3">
                        <div className="flex flex-wrap items-end gap-2">
                            <div className="min-w-0 flex-1"><label htmlFor="provider-name" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">服务商名称</label><input id="provider-name" value={activeDraft.name} onChange={event => updateDraft({ name: event.target.value })} maxLength={50} disabled={busy} className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" /></div>
                            <button type="button" onClick={() => void handleDeleteProvider()} disabled={busy} className="inline-flex items-center gap-2 rounded-md border border-red-300 px-3 py-2 text-sm text-red-700 disabled:opacity-50 dark:border-red-800 dark:text-red-300"><Trash2 className="h-4 w-4" />删除服务商</button>
                        </div>
                        <label htmlFor="custom-ip-cidr" className="sr-only">编辑自定义 IPv4 网段</label>
                        <textarea id="custom-ip-cidr" value={activeDraft.text} onChange={event => updateDraft({ text: event.target.value })} onKeyDown={handleCustomCidrKeyDown} placeholder={'每行一个 IPv4 地址或 CIDR，例如：\n203.0.113.0/24\n198.51.100.0/24\n# 以 # 开头的行不会扫描'} disabled={busy} rows={12} className="block max-h-96 min-h-60 w-full resize-y rounded-md border border-gray-300 bg-white px-3 py-2.5 font-mono text-sm leading-6 text-gray-800 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
                        <div className="flex flex-wrap items-center justify-between gap-3"><p className="min-w-0 flex-1 text-xs leading-5 text-gray-500 dark:text-gray-400">已保存 {activeProvider.cidrs.length} 段。删除行后保存即可批量删除；# 注释行不会扫描。选中多行按 Ctrl + / 注释或恢复。切换标签会保留未保存的编辑。</p><button type="submit" disabled={busy} className="inline-flex h-10 flex-none items-center justify-center gap-2 rounded-md bg-sky-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-sky-600 dark:hover:bg-sky-500"><Save className="h-4 w-4" />{isSavingCustom ? '保存中' : '保存网段'}</button></div>
                    </form>
                ) : visibleCidrs.length > 0 ? (
                    <ul className="max-h-52 divide-y divide-gray-100 overflow-y-auto pr-1 dark:divide-gray-700">{visibleCidrs.map(cidr => <li key={cidr} className="flex min-h-10 items-center justify-between gap-3 py-1.5"><code className="min-w-0 break-all text-sm text-gray-700 dark:text-gray-200">{cidr}</code></li>)}</ul>
                ) : <p className="py-5 text-center text-sm text-gray-500 dark:text-gray-400">{loading ? '正在加载网段…' : '暂无网段数据'}</p>}
            </div>
        </section>
    );
}
