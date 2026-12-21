import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderInput,
  Globe,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  SettingsCollapsibleCard,
  SettingsSectionBlock,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  DEFAULT_ACCELERATOR_CONFIG,
  formatBytesMiB,
  formatSpeed,
  useAutomationComponentStore,
  validateCustomProxyUrl,
  type AcceleratorMode,
  type GitHubAcceleratorConfig,
  type ProxyProvider,
} from './automationComponent';

function statusBadgeMeta(state: string): { label: string; className: string } {
  switch (state) {
    case 'ready':
      return { label: '已就绪', className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' };
    case 'installed':
      return { label: '已安装 · 按需', className: 'bg-sky-500/15 text-sky-600 dark:text-sky-400' };
    case 'downloading':
      return { label: '下载中', className: 'bg-accent/15 text-accent' };
    case 'verifying':
    case 'loading':
      return { label: '校验/自检中', className: 'bg-accent/15 text-accent' };
    case 'needs_repair':
      return { label: '需要修复', className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' };
    case 'error':
      return { label: '异常', className: 'bg-error/15 text-error' };
    default:
      return { label: '未安装', className: 'bg-bg-tertiary text-text-secondary' };
  }
}

export function AutomationComponentPanel() {
  const {
    status,
    progress,
    busy,
    lastMessage,
    testReport,
    testingAccelerator,
    refreshStatus,
    startInstall,
    cancelInstall,
    importOffline,
    verifyComponent,
    rollbackComponent,
    saveAccelerator,
    testAccelerator,
  } = useAutomationComponentStore();

  const [accelDraft, setAccelDraft] = useState<GitHubAcceleratorConfig>(DEFAULT_ACCELERATOR_CONFIG);
  const [accelError, setAccelError] = useState<string | null>(null);
  const [accelSavedHint, setAccelSavedHint] = useState<string | null>(null);
  const [maaZipPath, setMaaZipPath] = useState('');
  const [ocrDirPath, setOcrDirPath] = useState('');

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (status?.accelerator) {
      setAccelDraft(status.accelerator);
    }
  }, [status?.accelerator]);

  const badge = statusBadgeMeta(status?.state ?? 'missing');
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : 0;

  const handleSaveAccelerator = async (next: GitHubAcceleratorConfig) => {
    setAccelError(null);
    setAccelSavedHint(null);
    if (next.mode === 'proxy' && next.proxyProvider === 'custom') {
      const check = validateCustomProxyUrl(next.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      next = { ...next, customUrl: check.normalized };
    } else if (next.customUrl.trim()) {
      const check = validateCustomProxyUrl(next.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      next = { ...next, customUrl: check.normalized };
    }
    try {
      const saved = await saveAccelerator(next);
      setAccelDraft(saved);
      setAccelSavedHint('已保存 GitHub 下载加速配置');
    } catch (error) {
      setAccelError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleModeChange = (mode: AcceleratorMode) => {
    const next: GitHubAcceleratorConfig = { ...accelDraft, mode };
    setAccelDraft(next);
    if (mode !== 'proxy' || next.proxyProvider === 'gh_proxy') {
      void handleSaveAccelerator(next);
    }
  };

  const handleProviderChange = (proxyProvider: ProxyProvider) => {
    const next: GitHubAcceleratorConfig = { ...accelDraft, mode: 'proxy', proxyProvider };
    setAccelDraft(next);
    if (proxyProvider === 'gh_proxy') {
      void handleSaveAccelerator(next);
    }
  };

  const handleTestAccelerator = async () => {
    setAccelError(null);
    let target = accelDraft;
    if (target.mode === 'proxy' && target.proxyProvider === 'custom') {
      const check = validateCustomProxyUrl(target.customUrl);
      if (!check.ok) {
        setAccelError(check.error);
        return;
      }
      target = { ...target, customUrl: check.normalized };
      setAccelDraft(target);
    }
    try {
      await testAccelerator(target);
    } catch (error) {
      setAccelError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleOfflineImport = async () => {
    if (!maaZipPath.trim() || !ocrDirPath.trim()) return;
    await importOffline(maaZipPath.trim(), ocrDirPath.trim());
  };

  return (
    <div className="space-y-4" data-testid="automation-component-panel">
      <SettingsSectionBlock title="自动化组件（MaaFramework + OCR）">
        <div className="space-y-3 p-4">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-primary">
                MaaFramework {status?.maaVersion ?? 'v6.1.0-rc.1'} + 中英文 PP-OCR v4
              </span>
              <span
                className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
              >
                {badge.label}
              </span>
            </div>
            <p className="mt-1.5 text-xs text-text-secondary leading-relaxed">
              极致精简版不包含内置运行库与 OCR 模型；首次启用自动化前只需一次确认，客户端直接从上游 GitHub 获取并按内置 SHA-256 校验组装。
            </p>
          </div>

          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg bg-bg-primary px-3 py-2">
              <dt className="text-text-secondary">平台架构</dt>
              <dd className="font-mono text-text-primary">
                {status ? `${status.platform}/${status.arch}` : '—'}
              </dd>
            </div>
            <div className="flex items-center justify-between rounded-lg bg-bg-primary px-3 py-2">
              <dt className="text-text-secondary">首次下载体积</dt>
              <dd className="font-mono text-text-primary">
                {status ? formatBytesMiB(status.downloadTotalBytes) : '—'}
              </dd>
            </div>
            <div className="flex items-center justify-between rounded-lg bg-bg-primary px-3 py-2">
              <dt className="text-text-secondary">本地占用</dt>
              <dd className="font-mono text-text-primary">
                {status?.installedDiskBytes ? formatBytesMiB(status.installedDiskBytes) : '未安装'}
              </dd>
            </div>
            <div className="flex items-center justify-between rounded-lg bg-bg-primary px-3 py-2">
              <dt className="text-text-secondary">当前/最近线路</dt>
              <dd className="truncate font-mono text-text-primary">
                {progress?.currentRoute ?? status?.activeRouteLabel ?? '按加速设置自动选择'}
              </dd>
            </div>
          </dl>

          {status?.requiresRestart && (
            <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
              组件版本已切换，由于旧版运行库已在当前进程加载，请重启应用以完成生效。
            </p>
          )}

          {busy && progress && (
            <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="truncate font-medium text-text-primary">
                  {progress.currentFileLabel ?? progress.message ?? '正在处理…'}
                </span>
                <span className="shrink-0 font-mono text-text-secondary">
                  {pct}% {formatSpeed(progress.speedBytesPerSec)}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-150"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted">
                <span>
                  {formatBytesMiB(progress.downloadedBytes)} / {formatBytesMiB(progress.totalBytes)}（
                  {progress.completedFiles}/{progress.totalFiles}）
                </span>
                {progress.currentRoute && (
                  <span>
                    线路：{progress.currentRoute}
                    {progress.currentRouteThirdParty ? '（第三方服务）' : ''}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {!busy ? (
              <button
                type="button"
                className={settingsPrimaryButtonClass}
                onClick={() => void startInstall()}
              >
                <Download className="mr-1.5 inline h-3.5 w-3.5" />
                {status?.state === 'ready' || status?.state === 'installed'
                  ? '重新安装 / 修复组件'
                  : status?.hasResumableCache
                    ? '继续下载安装'
                    : '下载安装自动化组件'}
              </button>
            ) : (
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                onClick={() => void cancelInstall()}
              >
                <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" />
                取消下载（保留已校验分块）
              </button>
            )}

            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={busy}
              onClick={() => void verifyComponent()}
            >
              <ShieldCheck className="mr-1.5 inline h-3.5 w-3.5" />
              完整性校验与自检
            </button>

            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={busy || !status?.canRollback}
              onClick={() => void rollbackComponent()}
            >
              <RotateCcw className="mr-1.5 inline h-3.5 w-3.5" />
              回退上一版本
            </button>

            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={busy}
              onClick={() => void refreshStatus()}
            >
              <RefreshCw className="mr-1.5 inline h-3.5 w-3.5" />
              刷新状态
            </button>
          </div>

          {lastMessage && (
            <p
              role="status"
              className="rounded-lg bg-bg-primary px-3 py-2 text-xs text-text-secondary"
            >
              {lastMessage}
            </p>
          )}

          {status && status.failures.length > 0 && (
            <div
              role="alert"
              className="space-y-1.5 rounded-xl border border-error/30 bg-error/5 p-3 text-xs"
            >
              <div className="flex items-center gap-1.5 font-medium text-error">
                <AlertTriangle className="h-4 w-4" />
                <span>以下文件下载失败，可重试、切换下方 GitHub 加速线路或使用离线导入：</span>
              </div>
              <ul className="space-y-1 pl-4 text-text-secondary list-disc">
                {status.failures.map((item) => (
                  <li key={item.fileId}>
                    <span className="font-medium text-text-primary">{item.label}</span>：{item.reason}
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {item.upstreamUrl}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <SettingsCollapsibleCard
            title="离线导入原始 ZIP 与 OCR 文件夹"
            subtitle="在无外网环境下，导入官方 MaaFramework ZIP 与 MaaCommonAssets OCR 目录并执行相同的 SHA-256 校验"
            defaultOpen={false}
          >
            <div className="space-y-2.5 p-3">
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  MaaFramework 官方 ZIP 路径
                </label>
                <input
                  type="text"
                  value={maaZipPath}
                  onChange={(e) => setMaaZipPath(e.target.value)}
                  placeholder="例如：MAA-win-x86_64-v6.1.0-rc.1.zip 或 MAA-android-aarch64-v6.1.0-rc.1.zip"
                  className={settingsInputClass}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  OCR 模型文件夹路径（含 det.onnx、rec.onnx、keys.txt 与 fgaa_en/）
                </label>
                <input
                  type="text"
                  value={ocrDirPath}
                  onChange={(e) => setOcrDirPath(e.target.value)}
                  placeholder="例如：.../resource/model/ocr"
                  className={settingsInputClass}
                />
              </div>
              <button
                type="button"
                className={settingsPrimaryButtonClass}
                disabled={busy || !maaZipPath.trim() || !ocrDirPath.trim()}
                onClick={() => void handleOfflineImport()}
              >
                <FolderInput className="mr-1.5 inline h-3.5 w-3.5" />
                校验并导入离线组件
              </button>
            </div>
          </SettingsCollapsibleCard>
        </div>
      </SettingsSectionBlock>

      <SettingsSectionBlock title="下载与更新 · GitHub 下载加速">
        <div className="space-y-3 p-4">
          <p className="text-xs text-text-secondary leading-relaxed">
            仅作用于公开的自动化组件下载（MaaFramework Release 与 OCR Raw 文件），不会转发 GitHub 令牌或 Cookie；Chaldea 数据源保持独立配置。
          </p>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="GitHub 下载加速模式">
            {(
              [
                { id: 'auto', title: '自动（默认）', desc: 'GitHub 直连失败后切换 gh-proxy.com' },
                { id: 'direct', title: '仅直连', desc: '不使用任何加速站，失败不回退' },
                { id: 'proxy', title: '指定代理', desc: '固定使用 gh-proxy.com 或自定义网址' },
              ] as const
            ).map((opt) => {
              const selected = accelDraft.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => handleModeChange(opt.id)}
                  className={`rounded-xl border p-3 text-left transition-colors ${
                    selected
                      ? 'border-accent bg-accent/10 text-text-primary'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  <div className="text-xs font-semibold text-text-primary">{opt.title}</div>
                  <div className="mt-0.5 text-[11px] text-text-secondary">{opt.desc}</div>
                </button>
              );
            })}
          </div>

          {accelDraft.mode === 'proxy' && (
            <div className="space-y-2.5 rounded-xl border border-border bg-bg-primary p-3">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handleProviderChange('gh_proxy')}
                  className={
                    accelDraft.proxyProvider === 'gh_proxy'
                      ? settingsPrimaryButtonClass
                      : settingsSecondaryButtonClass
                  }
                >
                  gh-proxy.com（第三方加速）
                </button>
                <button
                  type="button"
                  onClick={() => handleProviderChange('custom')}
                  className={
                    accelDraft.proxyProvider === 'custom'
                      ? settingsPrimaryButtonClass
                      : settingsSecondaryButtonClass
                  }
                >
                  自定义网址
                </button>
              </div>

              {accelDraft.proxyProvider === 'custom' && (
                <div className="space-y-2">
                  <label className="block text-xs text-text-secondary" htmlFor="github-custom-proxy-input">
                    自定义 HTTPS 加速前缀（拼接完整上游地址，保存时自动补齐末尾斜杠）
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      id="github-custom-proxy-input"
                      type="url"
                      value={accelDraft.customUrl}
                      onChange={(e) => {
                        setAccelDraft({ ...accelDraft, customUrl: e.target.value });
                        setAccelError(null);
                        setAccelSavedHint(null);
                      }}
                      placeholder="https://gh-proxy.com/"
                      className={`${settingsInputClass} flex-1`}
                    />
                    <button
                      type="button"
                      className={settingsPrimaryButtonClass}
                      onClick={() => void handleSaveAccelerator(accelDraft)}
                    >
                      保存
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={settingsSecondaryButtonClass}
              disabled={testingAccelerator}
              onClick={() => void handleTestAccelerator()}
            >
              {testingAccelerator ? (
                <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" />
              ) : (
                <Globe className="mr-1.5 inline h-3.5 w-3.5" />
              )}
              测试连接（Release 与 Raw）
            </button>
            {accelSavedHint && (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">{accelSavedHint}</span>
            )}
          </div>

          {accelError && (
            <p role="alert" className="rounded-lg bg-error/10 px-3 py-2 text-xs text-error">
              {accelError}
            </p>
          )}

          {testReport && (
            <div className="space-y-2 rounded-xl border border-border bg-bg-primary p-3 text-xs">
              <div className="font-medium text-text-primary">
                测试线路：{testReport.routeLabel}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {[
                  { title: 'Release（MaaFramework ZIP）', res: testReport.release },
                  { title: 'Raw（OCR 模型资产）', res: testReport.raw },
                ].map(({ title, res }) => (
                  <div
                    key={title}
                    className="flex items-start gap-2 rounded-lg border border-border/60 bg-bg-secondary p-2.5"
                  >
                    {res.ok ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-error" />
                    )}
                    <div className="min-w-0">
                      <div className="font-medium text-text-primary">{title}</div>
                      <div className="text-[11px] text-text-secondary">
                        {res.ok
                          ? `可用 · HTTP ${res.statusCode ?? 200} · ${res.latencyMs} ms`
                          : `不可用 · ${res.error ?? '请求失败'} (${res.latencyMs} ms)`}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </SettingsSectionBlock>
    </div>
  );
}
