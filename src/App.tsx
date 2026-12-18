import { useState, useEffect } from 'react';
import { CloudflareIps } from './api';
import { SavedIpList } from './components/SavedIpList';
import { Login } from './components/Login';
import { CloudflareIpList } from './components/CloudflareIpList';
import { ApiDocs } from './components/ApiDocs';
import { LogOut, Sun, Moon, Shirt, Gauge, ListChecks, Layers, KeyRound } from 'lucide-react';
import { ScanResult } from './utils/scanner'; import { ScannerResults } from './components/ScannerResults';import { ScannerConfig } from './components/ScannerConfig';

function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [publicApiToken, setPublicApiToken] = useState('');
  const [cfIps, setCfIps] = useState<CloudflareIps | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [measurementMode, setMeasurementMode] = useState<'browser' | 'local'>(() =>
    localStorage.getItem('MEASUREMENT_MODE') === 'local' ? 'local' : 'browser'
  );
  const [agentBaseUrl, setAgentBaseUrl] = useState<string | null>(null);
  const [measurementControlsHost, setMeasurementControlsHost] = useState<HTMLDivElement | null>(null);
  const [scanResults, setScanResults] = useState<ScanResult[]>(() => {
    try { const stored = JSON.parse(sessionStorage.getItem('kgcfip.scanResults') || '[]'); return Array.isArray(stored) ? stored : []; }
    catch { return []; }
  });
  const [scanInProgress, setScanInProgress] = useState(false);
  const [removedScanResultKeys, setRemovedScanResultKeys] = useState<Set<string>>(new Set());
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>('system');
  const [page, setPage] = useState<'scan' | 'saved' | 'sources' | 'api'>('scan');

  useEffect(() => {
    try { sessionStorage.setItem('kgcfip.scanResults', JSON.stringify(scanResults)); } catch { /* 恢复快照会单独报告存储失败 */ }
  }, [scanResults]);

  useEffect(() => {
    const savedAuth = localStorage.getItem('auth_token');
    if (savedAuth === 'true') {
      setIsLoggedIn(true);
      setPublicApiToken(localStorage.getItem('APITOKEN') || '');
    }
    const savedTheme = localStorage.getItem('theme') as 'light' | 'dark' | 'system';
    if (savedTheme) setTheme(savedTheme);
  }, []);

  useEffect(() => {
    localStorage.setItem('MEASUREMENT_MODE', measurementMode);
  }, [measurementMode]);

  // 监听 authedFetch 派发的全局 401 事件：JWT_SECRET 失效时自动退出登录并回到登录页
  useEffect(() => {
    const handleAuthExpired = () => {
      handleLogout();
    };
    window.addEventListener('auth:expired', handleAuthExpired);
    return () => window.removeEventListener('auth:expired', handleAuthExpired);
  }, []);

  useEffect(() => {
    const link = document.querySelector("link[rel*='icon']") || document.createElement('link');
    (link as HTMLLinkElement).type = 'image/svg+xml';
    (link as HTMLLinkElement).rel = 'icon';
    (link as HTMLLinkElement).href = '/img/logo.svg';
    document.head.appendChild(link);
  }, []);

  useEffect(() => {
    const root = window.document.documentElement;
    const applyTheme = () => {
      if (theme === 'system') {
        const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        root.classList.toggle('dark', systemDark);
      } else {
        root.classList.toggle('dark', theme === 'dark');
      }
    };
    applyTheme();

    if (theme === 'system') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const handler = () => applyTheme();
      mediaQuery.addEventListener('change', handler);
      return () => mediaQuery.removeEventListener('change', handler);
    }
  }, [theme]);

  const handleLogin = () => {
    setIsLoggedIn(true);
    localStorage.setItem('auth_token', 'true');
    setPublicApiToken(localStorage.getItem('APITOKEN') || '');
  };

  const handleLogout = () => {
    setIsLoggedIn(false);
    localStorage.removeItem('auth_token');
    localStorage.removeItem('JWT_SECRET');
    localStorage.removeItem('APITOKEN');
    setPublicApiToken('');
  };

  const toggleTheme = () => {
    const nextTheme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
    setTheme(nextTheme);
    localStorage.setItem('theme', nextTheme);
  };

  if (!isLoggedIn) {
    return <Login onLogin={handleLogin} />;
  }

  return (
    <div className="dashboard min-h-screen bg-[#f3f5f9] dark:bg-gray-900 py-5 px-4 sm:px-6 lg:px-8 transition-colors duration-200">
      <style>{`
        ::-webkit-scrollbar {
          width: 8px;
          height: 8px;
        }
        ::-webkit-scrollbar-track {
          background: transparent;
        }
        ::-webkit-scrollbar-thumb {
          background-color: #cbd5e1;
          border-radius: 4px;
        }
        ::-webkit-scrollbar-thumb:hover {
          background-color: #94a3b8;
        }
        .dark ::-webkit-scrollbar-thumb {
          background-color: #4b5563;
        }
        .dark ::-webkit-scrollbar-thumb:hover {
          background-color: #6b7280;
        }
        ::-webkit-scrollbar-corner {
          background: transparent;
        }
      `}</style>
      <div className="max-w-[1600px] mx-auto">
        <header className="flex flex-wrap items-center justify-between gap-4 mb-5 border-b border-slate-200/80 dark:border-slate-700 pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <img src="/img/logo.svg" alt="" className="w-9 h-9 sm:w-12 sm:h-12" />
            <div>
              <h1 className="text-lg sm:text-2xl font-bold text-gray-800 dark:text-white">私人优选IP管理</h1>
              <p className="text-xs sm:text-sm text-slate-400 dark:text-gray-400">IP 测速与管理工作台</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
          <button
            onClick={toggleTheme}
            className="p-2 rounded-lg text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700 dark:text-gray-400 dark:hover:text-gray-200 transition-all"
            title={`当前主题: ${theme === 'system' ? '跟随系统' : theme === 'dark' ? '深色' : '浅色'}`}
            aria-label={`切换主题，当前${theme === 'system' ? '跟随系统' : theme === 'dark' ? '深色' : '浅色'}`}
          >
            {theme === 'light' && <Sun className="w-5 h-5" />}
            {theme === 'dark' && <Moon className="w-5 h-5" />}
            {theme === 'system' && <Shirt className="w-5 h-5" />}
          </button>
          <button onClick={handleLogout} aria-label="退出登录" className="inline-flex items-center gap-2 rounded-lg border border-gray-300 px-2 sm:px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-200 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700 transition-colors">
            <LogOut className="w-4 h-4" /><span className="hidden sm:inline">退出登录</span>
          </button>
          </div>
        </header>

        <nav aria-label="主导航" className="workspace-nav mb-5">
          {([
            ['scan', '测速工作台', Gauge],
            ['saved', '已保存', ListChecks],
            ['sources', 'IP 段管理', Layers],
            ['api', 'API 接口', KeyRound],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" onClick={() => setPage(id)} aria-current={page === id ? 'page' : undefined} className={`workspace-nav-item ${page === id ? 'is-active' : ''}`}>
              <Icon className="h-4 w-4" />{label}
              {id === 'scan' && scanResults.length > 0 && <span className="workspace-count">{scanResults.length}</span>}
            </button>
          ))}
        </nav>

        <div ref={setMeasurementControlsHost} className="mb-5" />

        <main>
          <div hidden={page !== 'scan'}>
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(420px,42fr)_minmax(0,58fr)] items-start">
              <div className="min-w-0">
                <ScannerConfig
                  cfIps={cfIps} activeTab={measurementMode} setActiveTab={setMeasurementMode}
                  measurementControlsHost={measurementControlsHost}
                  onAgentBaseUrlChange={setAgentBaseUrl}
                  onScanStateChange={setScanInProgress}
                  onScanComplete={(results) => { setRemovedScanResultKeys(new Set()); setScanResults(results); }}
                  onScanProgress={(results) => setScanResults(results.filter(result => !removedScanResultKeys.has(`${result.ip}:${result.port}`)))}
                />
              </div>
              <div className="min-w-0">
                <ScannerResults scanResults={scanResults} isScanning={scanInProgress} measurementMode={measurementMode} agentBaseUrl={agentBaseUrl}
                  onDeleteResults={(endpointKeys) => {
                    setRemovedScanResultKeys(previous => new Set([...previous, ...endpointKeys]));
                    setScanResults(previous => previous.filter(result => !endpointKeys.has(`${result.ip}:${result.port}`)));
                  }}
                  onSaveSuccess={() => setRefreshKey(k => k + 1)} />
              </div>
            </div>
          </div>
          <div hidden={page !== 'saved'}>
            <SavedIpList key={refreshKey} measurementMode={measurementMode} agentBaseUrl={agentBaseUrl} />
          </div>
          <div hidden={page !== 'sources'}>
            <CloudflareIpList onDataLoaded={setCfIps} />
          </div>
          <div hidden={page !== 'api'}>
            <ApiDocs apiToken={publicApiToken} />
          </div>
        </main>
        
        <footer className="text-center mt-12 pb-8">
          <p className="text-sm text-gray-400 dark:text-gray-500">
            &copy; {new Date().getFullYear()} 本系统仅用于个人学习和研究目的，禁止用于任何商业用途。请勿将优选IP用于任何违反Cloudflare服务条款和违反法律法规的活动。
          </p>
        </footer>
      </div>
    </div>
  );
}

export default App;
