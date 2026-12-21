import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { CheckboxInput, formButtonClass, formInputClass, primaryButtonClass } from '@/components/FormControls';
import { ConfigSubpage } from '../ConfigSubpage';
import { useBattleCollectionsStore } from './battleCollectionsStore';
import { ugcFetchGitHubCollection, ugcInspectGitHubRepo } from './ugcBridge';
import type {
  CollectionConflictResolution,
  CollectionRemovedResolution,
  CollectionUpdateCheckResult,
  GitHubRepoInspectResult,
} from './types';

export interface CollectionRepoSubscribeModalProps {
  mode: 'subscribe' | 'update';
  initialUrl?: string;
  discussionUrl?: string | null;
  collectionId?: string;
  updatePreview?: CollectionUpdateCheckResult | null;
  onClose(): void;
  onCompleted?(collectionId: string): void;
}

export function CollectionRepoSubscribeModal({
  mode,
  initialUrl = '',
  discussionUrl = null,
  collectionId,
  updatePreview,
  onClose,
  onCompleted,
}: CollectionRepoSubscribeModalProps) {
  const { t } = useTranslation('fgaa');
  const subscribeGitHubCollection = useBattleCollectionsStore((s) => s.subscribeGitHubCollection);
  const applyCollectionUpdate = useBattleCollectionsStore((s) => s.applyCollectionUpdate);

  // Subscribe state
  const [repoUrl, setRepoUrl] = useState(initialUrl);
  const [inspecting, setInspecting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [inspectResult, setInspectResult] = useState<GitHubRepoInspectResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isNotGitHubRepo, setIsNotGitHubRepo] = useState(false);

  // Update diff state
  const [selectedAdded, setSelectedAdded] = useState<string[]>([]);
  const [selectedClean, setSelectedClean] = useState<string[]>([]);
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, CollectionConflictResolution>
  >({});
  const [removedChoices, setRemovedChoices] = useState<Record<string, CollectionRemovedResolution>>(
    {},
  );
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (mode !== 'update' || !updatePreview) return;
    setSelectedAdded(updatePreview.added.map((item) => item.remotePath));
    setSelectedClean(updatePreview.updatedClean.map((item) => item.remotePath));
    const initConflicts: Record<string, CollectionConflictResolution> = {};
    for (const c of updatePreview.updatedConflict) {
      initConflicts[c.remotePath] = 'keep_local_detach';
    }
    setConflictChoices(initConflicts);
    const initRemoved: Record<string, CollectionRemovedResolution> = {};
    for (const r of updatePreview.removedRemote) {
      initRemoved[r.remotePath] = 'remove_from_collection_keep_local';
    }
    setRemovedChoices(initRemoved);
  }, [mode, updatePreview]);

  const handleInspect = async () => {
    const trimmed = repoUrl.trim();
    if (!trimmed || inspecting) return;
    setInspecting(true);
    setError(null);
    setIsNotGitHubRepo(false);
    setInspectResult(null);
    try {
      const res = await ugcInspectGitHubRepo({
        url: trimmed,
        expectedKind: 'party_collection',
      });
      setInspectResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('NOT_A_GITHUB_REPO')) {
        setIsNotGitHubRepo(true);
      }
      setError(msg);
    } finally {
      setInspecting(false);
    }
  };

  useEffect(() => {
    if (mode === 'subscribe' && initialUrl.trim()) {
      void handleInspect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, initialUrl]);

  const handleConfirmSubscribe = async () => {
    if (!inspectResult || subscribing) return;
    setSubscribing(true);
    setError(null);
    try {
      const fetched = await ugcFetchGitHubCollection({ repoRef: inspectResult.repoRef });
      const created = await subscribeGitHubCollection(fetched, discussionUrl);
      onCompleted?.(created.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubscribing(false);
    }
  };

  const handleApplyUpdates = async () => {
    if (!collectionId || !updatePreview || applying) return;
    setApplying(true);
    setError(null);
    try {
      await applyCollectionUpdate(collectionId, {
        applyAddedPaths: selectedAdded,
        applyUpdatedCleanPaths: selectedClean,
        conflictResolutions: conflictChoices,
        removedResolutions: removedChoices,
      });
      onCompleted?.(collectionId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  if (mode === 'update' && updatePreview) {
    const totalChanges =
      updatePreview.added.length +
      updatePreview.updatedClean.length +
      updatePreview.updatedConflict.length +
      updatePreview.removedRemote.length;

    return (
      <ConfigSubpage
        title={t('ugc.collections.checkUpdate')}
        onClose={onClose}
        footer={
          <>
            <button type="button" className={formButtonClass} onClick={onClose}>
              {t('skill.cancel')}
            </button>
            {totalChanges > 0 && (
              <button
                type="button"
                disabled={applying}
                onClick={() => void handleApplyUpdates()}
                className={primaryButtonClass}
              >
                {applying && <Loader2 size={14} className="animate-spin" />}
                <span>{t('ugc.collections.applySync')}</span>
              </button>
            )}
          </>
        }
      >
        <div className="p-4 space-y-4 max-w-2xl mx-auto text-sm">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-error/30 bg-error/10 p-3 text-xs text-error"
            >
              {error}
            </div>
          )}

          <div className="rounded-xl border border-border bg-bg-secondary p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="space-y-0.5">
              <div className="font-medium text-text-primary">
                {t('ugc.collections.updateSummary', {
                  added: updatePreview.added.length,
                  clean: updatePreview.updatedClean.length,
                  conflict: updatePreview.updatedConflict.length,
                  removed: updatePreview.removedRemote.length,
                })}
              </div>
              <div className="text-text-muted font-mono">
                {t('ugc.collections.commitLabel', { sha: updatePreview.commitSha.slice(0, 10) })}
              </div>
            </div>
            {!updatePreview.hasUpdates && (
              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 size={14} />
                <span>{t('ugc.collections.noUpdatesFound')}</span>
              </span>
            )}
          </div>

          {updatePreview.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
              <ul className="list-disc pl-4 space-y-1">
                {updatePreview.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Added items */}
          {updatePreview.added.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                {t('ugc.collections.addedSection', { count: updatePreview.added.length })}
              </h3>
              {updatePreview.added.map((item) => (
                <label
                  key={item.remotePath}
                  className="flex items-start gap-2 rounded-lg border border-border bg-bg-secondary p-2.5 text-xs"
                >
                  <CheckboxInput
                    checked={selectedAdded.includes(item.remotePath)}
                    onChange={(e) =>
                      setSelectedAdded((prev) =>
                        e.target.checked
                          ? [...prev, item.remotePath]
                          : prev.filter((p) => p !== item.remotePath),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                </label>
              ))}
            </section>
          )}

          {/* Clean updates */}
          {updatePreview.updatedClean.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-xs font-semibold text-accent">
                {t('ugc.collections.cleanUpdateSection', {
                  count: updatePreview.updatedClean.length,
                })}
              </h3>
              {updatePreview.updatedClean.map((item) => (
                <label
                  key={item.remotePath}
                  className="flex items-start gap-2 rounded-lg border border-border bg-bg-secondary p-2.5 text-xs"
                >
                  <CheckboxInput
                    checked={selectedClean.includes(item.remotePath)}
                    onChange={(e) =>
                      setSelectedClean((prev) =>
                        e.target.checked
                          ? [...prev, item.remotePath]
                          : prev.filter((p) => p !== item.remotePath),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                </label>
              ))}
            </section>
          )}

          {/* Conflict items (mandatory user choice) */}
          {updatePreview.updatedConflict.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-amber-600 dark:text-amber-300 inline-flex items-center gap-1">
                <AlertTriangle size={13} />
                <span>
                  {t('ugc.collections.conflictSection', {
                    count: updatePreview.updatedConflict.length,
                  })}
                </span>
              </h3>
              {updatePreview.updatedConflict.map((item) => (
                <div
                  key={item.remotePath}
                  className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 space-y-2 text-xs"
                >
                  <div>
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-text-muted font-mono">{item.remotePath}</div>
                  </div>
                  <div className="space-y-1">
                    {(
                      [
                        ['keep_local_detach', t('ugc.collections.conflictKeepLocal')],
                        ['overwrite_with_remote', t('ugc.collections.conflictOverwrite')],
                        ['save_remote_as_copy', t('ugc.collections.conflictSaveCopy')],
                      ] as const
                    ).map(([value, label]) => (
                      <label key={value} className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`conflict-${item.remotePath}`}
                          checked={(conflictChoices[item.remotePath] ?? 'keep_local_detach') === value}
                          onChange={() =>
                            setConflictChoices((prev) => ({ ...prev, [item.remotePath]: value }))
                          }
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Removed remote items */}
          {updatePreview.removedRemote.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-text-secondary">
                {t('ugc.collections.removedSection', { count: updatePreview.removedRemote.length })}
              </h3>
              {updatePreview.removedRemote.map((item) => (
                <div
                  key={item.remotePath}
                  className="rounded-lg border border-border bg-bg-secondary p-3 space-y-1.5 text-xs"
                >
                  <div className="font-mono text-text-primary">{item.remotePath}</div>
                  <div className="space-y-1">
                    <label className="flex items-center gap-2">
                      <input
                        type="radio"
                        name={`removed-${item.remotePath}`}
                        checked={
                          (removedChoices[item.remotePath] ?? 'remove_from_collection_keep_local') ===
                          'remove_from_collection_keep_local'
                        }
                        onChange={() =>
                          setRemovedChoices((prev) => ({
                            ...prev,
                            [item.remotePath]: 'remove_from_collection_keep_local',
                          }))
                        }
                      />
                      <span>{t('ugc.collections.removedKeepLocal')}</span>
                    </label>
                    {!item.locallyModified && (
                      <label className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`removed-${item.remotePath}`}
                          checked={
                            removedChoices[item.remotePath] === 'delete_local_if_unmodified'
                          }
                          onChange={() =>
                            setRemovedChoices((prev) => ({
                              ...prev,
                              [item.remotePath]: 'delete_local_if_unmodified',
                            }))
                          }
                        />
                        <span>{t('ugc.collections.removedDeleteLocal')}</span>
                      </label>
                    )}
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>
      </ConfigSubpage>
    );
  }

  return (
    <ConfigSubpage
      title={t('ugc.collections.subscribeRepo')}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={formButtonClass} onClick={onClose}>
            {t('skill.cancel')}
          </button>
          <button
            type="button"
            disabled={!inspectResult || subscribing}
            onClick={() => void handleConfirmSubscribe()}
            className={primaryButtonClass}
          >
            {subscribing && <Loader2 size={14} className="animate-spin" />}
            <span>{t('ugc.collections.confirmSubscribe')}</span>
          </button>
        </>
      }
    >
      <div className="p-4 space-y-4 max-w-2xl mx-auto text-sm">
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-text-secondary">
            {t('ugc.collections.repoUrlLabel')}
          </label>
          <div className="flex min-w-0 flex-wrap gap-2">
            <input
              type="url"
              aria-label={t('ugc.collections.repoUrlLabel')}
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder={t('ugc.collections.repoUrlPlaceholder')}
              className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary py-2 text-xs`}
            />
            <button
              type="button"
              disabled={!repoUrl.trim() || inspecting}
              onClick={() => void handleInspect()}
              className={formButtonClass}
            >
              {inspecting ? <Loader2 size={14} className="animate-spin text-accent" /> : <RefreshCw size={14} />}
              <span>{t('ugc.collections.inspectRepo')}</span>
            </button>
          </div>
          <p className="text-[11px] text-text-muted">
            {t('ugc.collections.repoSubscribeHint')}
          </p>
        </div>

        {inspecting && !inspectResult && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-xl border border-border bg-bg-secondary p-6 text-xs text-text-secondary"
          >
            <Loader2 size={16} className="animate-spin text-accent" />
            <span>{t('ugc.collections.inspectRepo')}</span>
          </div>
        )}

        {isNotGitHubRepo && (
          <div
            role="alert"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300"
          >
            {t('ugc.collections.notAGitHubRepoHint')}
          </div>
        )}

        {error && !isNotGitHubRepo && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error"
          >
            {error}
          </div>
        )}

        {inspectResult?.collectionSummary && (
          <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 font-semibold text-text-primary">
                <GitBranch size={15} className="text-accent" />
                <span>{inspectResult.collectionSummary.name}</span>
              </div>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                {inspectResult.collectionSummary.discoveryMode === 'explicit_manifest'
                  ? t('ugc.collections.discoveryExplicit')
                  : t('ugc.collections.discoveryAutoScan')}
                {' · '}
                {t('ugc.collections.partyCount', {
                  count: inspectResult.collectionSummary.itemCount,
                })}
              </span>
            </div>
            {inspectResult.collectionSummary.description && (
              <p className="text-xs text-text-secondary">
                {inspectResult.collectionSummary.description}
              </p>
            )}
            <div className="text-[11px] text-text-muted font-mono break-all">
              {inspectResult.repoRef.owner}/{inspectResult.repoRef.repo}@{inspectResult.resolvedRef}
              {inspectResult.repoRef.subpath ? `/${inspectResult.repoRef.subpath}` : ''} (
              {inspectResult.commitSha.slice(0, 8)})
            </div>

            {inspectResult.collectionSummary.previewItems.length > 0 && (
              <div className="max-h-56 overflow-y-auto divide-y divide-border rounded-lg border border-border bg-bg-primary">
                {inspectResult.collectionSummary.previewItems.map((item) => (
                  <div key={item.path} className="px-3 py-2 text-xs">
                    <div className="font-medium text-text-primary">{item.title}</div>
                    <div className="text-[11px] text-text-muted font-mono">{item.path}</div>
                  </div>
                ))}
              </div>
            )}

            {(inspectResult.warnings.length > 0 ||
              inspectResult.collectionSummary.warnings.length > 0) && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300">
                <ul className="list-disc pl-4 space-y-0.5">
                  {[...inspectResult.warnings, ...inspectResult.collectionSummary.warnings].map(
                    (w, idx) => (
                      <li key={idx}>{w}</li>
                    ),
                  )}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </ConfigSubpage>
  );
}
