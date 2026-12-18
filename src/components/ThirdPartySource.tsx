import { useState, useEffect, useRef, type KeyboardEvent } from 'react';
import { Globe, Save } from 'lucide-react';
import { useToast } from './Toast';
import { getThirdPartySources, saveThirdPartySources } from '../api';
import { toggleLineComments } from '../utils/textEditor';

const LINE_HEIGHT = 24;

interface ThirdPartySourceProps {
    /** 紧凑模式用于在测速来源旁直接展示编辑框。 */
    compact?: boolean;
    /** 隐藏时仍保持组件挂载，避免切换来源丢失未保存输入。 */
    hidden?: boolean;
}

/**
 * 编辑用于测速的第三方 IP、域名或订阅地址。
 *
 * @param props 编辑器布局和显示状态。
 * @returns 第三方源编辑区域。
 */
export function ThirdPartySource({ compact = false, hidden = false }: ThirdPartySourceProps) {
    const [urls, setUrls] = useState('');
    const [loading, setLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [scrollTop, setScrollTop] = useState(0);
    const taRef = useRef<HTMLTextAreaElement>(null);
    const { showToast } = useToast();

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        const isSlashKey = event.code === 'Slash' || event.key === '/' || event.key === '?';
        if (!event.ctrlKey || !isSlashKey || event.repeat) return;

        event.preventDefault();
        const textarea = event.currentTarget;
        const result = toggleLineComments(urls, textarea.selectionStart, textarea.selectionEnd);
        if (!result) return;

        setUrls(result.text);
        requestAnimationFrame(() => {
            textarea.setSelectionRange(result.selectionStart, result.selectionEnd, textarea.selectionDirection || 'none');
        });
    };

    useEffect(() => {
        const loadSources = async () => {
            setLoading(true);
            try {
                const data = await getThirdPartySources();
                if (Array.isArray(data)) {
                    setUrls(data.join('\n'));
                }
            } catch (error) {
                console.error('Failed to load third-party sources:', error);
            } finally {
                setLoading(false);
            }
        };
        loadSources();
    }, []);

    const handleSave = async () => {
        if (loading) return;
        setIsSaving(true);
        try {
            const urlList = urls.split('\n')
                .map(url => url.trim())
                .filter(url => url !== '');

            await saveThirdPartySources(urlList);
            showToast('第三方源保存成功', 'success');
        } catch (error) {
            console.error('Failed to save third-party sources:', error);
            showToast('保存失败', 'error');
        } finally {
            setIsSaving(false);
        }
    };

    // 行数 = 内容行数（至少 1 行，保证空内容也有一行阴影）
    const lineCount = Math.max(urls.split('\n').length, 1);

    return (
        <div className={`${hidden ? 'hidden' : ''} ${compact ? 'rounded-md border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900 dark:bg-indigo-900/10' : 'mb-8 rounded-lg bg-white p-6 shadow-md dark:bg-gray-800'}`}>
            <div className={`flex items-center justify-between gap-4 ${compact ? 'mb-2' : 'mb-4'}`}>
                <div className="flex items-center gap-2">
                    <Globe className={`${compact ? 'h-5 w-5' : 'h-7 w-7'} text-indigo-500`} />
                    <h2 className={`${compact ? 'text-sm font-semibold' : 'text-2xl font-semibold'} text-gray-700 dark:text-gray-200`}>第三方 IP/域名 源</h2>
                </div>
                <button
                    onClick={() => void handleSave()}
                    disabled={isSaving || loading}
                    className="flex items-center gap-1.5 rounded-full bg-indigo-100 px-3 py-1.5 text-xs font-medium text-indigo-600 transition-colors hover:bg-indigo-200 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-900/50 dark:text-indigo-300 dark:hover:bg-indigo-800/50"
                >
                    <Save className="h-3.5 w-3.5" />
                    {isSaving ? '保存中...' : '保存'}
                </button>
            </div>
            <div className="line-editor flex resize-y overflow-hidden rounded-md border font-mono text-sm dark:border-gray-600" style={{ height: compact ? 12 * LINE_HEIGHT + 8 : 16 * LINE_HEIGHT + 8, minHeight: 6 * LINE_HEIGHT + 8 }}>
                <div
                    className="gutter flex-none select-none text-right text-gray-400 dark:text-gray-500 bg-gray-50 dark:bg-gray-900/40 border-r dark:border-gray-600 pb-2 px-2 overflow-hidden"
                    aria-hidden
                >
                    <div style={{ transform: `translateY(${-scrollTop}px)` }}>
                        {Array.from({ length: lineCount }, (_, i) => (
                            <div key={i} style={{ height: LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px` }}>
                                {i + 1}
                            </div>
                        ))}
                    </div>
                </div>
                <div className="editor-area relative min-w-0 flex-1 overflow-hidden">
                    <div
                        className="line-shades absolute pointer-events-none"
                        aria-hidden
                        style={{ top: 0, left: 0, right: 0, bottom: 0, transform: `translateY(${-scrollTop}px)` }}
                    >
                        {Array.from({ length: lineCount }, (_, i) => (
                            <div
                                key={i}
                                className="shade-line"
                                style={{
                                    height: LINE_HEIGHT,
                                    background: i % 2 === 0 ? 'rgba(99,102,241,0.06)' : 'transparent',
                                }}
                            />
                        ))}
                    </div>
                    <textarea
                        ref={taRef}
                        value={urls}
                        onChange={(e) => setUrls(e.target.value)}
                        onKeyDown={handleKeyDown}
                        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                        wrap="off"
                        placeholder="请输入接口地址，例如：&#10;https://api.example.com/ips&#10;https://other.source/list"
                        className="relative w-full h-full pb-2 pl-3 pr-3 border-0 bg-transparent dark:text-white focus:ring-2 focus:ring-indigo-500 outline-none resize-none overflow-auto transition-colors"
                        style={{ lineHeight: `${LINE_HEIGHT}px` }}
                        disabled={loading || isSaving}
                    />
                </div>
            </div>
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                拖动输入框右下角调整高度，长地址可横向滚动。选中多行按 Ctrl + / 批量注释或恢复；以 # 开头的行会跳过读取。
            </p>
        </div>
    );
}
