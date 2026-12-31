import { useState, useEffect, useId, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Palette, AlertCircle, ChevronDown } from 'lucide-react';
import clsx from 'clsx';

import type { CustomAccent } from '@/themes';
import { textOnFill } from '@/themes/contrast';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { ColorPickerPopover } from '../ColorPickerPopover';
import { HexColorTextInput } from '../HexColorTextInput';

interface CustomAccentModalProps {
  isOpen: boolean;
  editingAccent: CustomAccent | null;
  onClose: () => void;
  onSave: (accent: CustomAccent) => void;
  defaultDerivedOpenForTest?: boolean;
}

export function CustomAccentModal({
  isOpen,
  editingAccent,
  onClose,
  onSave,
  defaultDerivedOpenForTest = false,
}: CustomAccentModalProps) {
  const { t, i18n } = useTranslation();
  const modalRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const nameInputId = useId();

  const [accentName, setAccentName] = useState('');
  const [isAutoAccentName, setIsAutoAccentName] = useState(false);
  const [accentMainColor, setAccentMainColor] = useState('#5D4E6D');
  const [accentHoverColor, setAccentHoverColor] = useState('#534361');
  const [accentLightColor, setAccentLightColor] = useState('#746B7D');
  const [accentLightDarkColor, setAccentLightDarkColor] = useState('#413647');
  const [nameError, setNameError] = useState<string | null>(null);
  const [derivedOpen, setDerivedOpen] = useState(defaultDerivedOpenForTest);

  const buildAutoAccentName = useCallback(
    (hex: string) => t('settings.autoAccentName', { hex: hex.toUpperCase() }),
    [t],
  );

  // 将十六进制颜色稍微变亮/变暗的辅助函数
  const adjustColor = useCallback((hex: string, factor: number): string => {
    const clean = hex.replace('#', '');
    if (clean.length !== 6) return hex;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    const adjust = (c: number) => Math.max(0, Math.min(255, Math.round(c * factor)));
    const nr = adjust(r);
    const ng = adjust(g);
    const nb = adjust(b);
    return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`;
  }, []);

  // 主色变更时自动生成其他颜色
  const handleMainColorChange = useCallback(
    (value: string) => {
      setAccentMainColor(value);
      setAccentHoverColor(adjustColor(value, 0.9));
      setAccentLightColor(adjustColor(value, 1.2));
      setAccentLightDarkColor(adjustColor(value, 0.7));

      if (!editingAccent && (isAutoAccentName || accentName.trim() === '')) {
        setAccentName(buildAutoAccentName(value));
        setIsAutoAccentName(true);
      }
    },
    [adjustColor, editingAccent, isAutoAccentName, accentName, buildAutoAccentName],
  );

  // 初始化表单
  useEffect(() => {
    if (!isOpen) return;

    if (editingAccent) {
      const langKey = i18n.language as keyof CustomAccent['label'];
      const resolvedName =
        editingAccent.label?.[langKey] || editingAccent.label['en-US'] || editingAccent.name;
      setAccentName(resolvedName);
      setIsAutoAccentName(false);
      setAccentMainColor(editingAccent.colors.default);
      setAccentHoverColor(editingAccent.colors.hover);
      setAccentLightColor(editingAccent.colors.light);
      setAccentLightDarkColor(editingAccent.colors.lightDark);
    } else {
      setAccentName(buildAutoAccentName('#5D4E6D'));
      setIsAutoAccentName(true);
      setAccentMainColor('#5D4E6D');
      setAccentHoverColor('#534361');
      setAccentLightColor('#746B7D');
      setAccentLightDarkColor('#413647');
    }
    setNameError(null);
    setDerivedOpen(defaultDerivedOpenForTest);
  }, [isOpen, editingAccent, buildAutoAccentName, i18n.language, defaultDerivedOpenForTest]);

  const handleEscape = useCallback(() => {
    // 取色器自己处理 Escape，先收起取色器，保留正在编辑的内容。
    const picker = modalRef.current?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="true"]',
    );
    if (picker) picker.focus();
    else onClose();
  }, [onClose]);

  const handleSave = useCallback(() => {
    const trimmedName = accentName.trim();
    if (!trimmedName) {
      setNameError(t('settings.customAccentNameRequired'));
      return;
    }

    const accentId = editingAccent?.id ?? crypto.randomUUID();
    const accentInternalName = editingAccent?.name ?? `custom-${accentId}`;
    const newAccent: CustomAccent = {
      id: accentId,
      name: accentInternalName,
      label: {
        'zh-CN': trimmedName,
        'zh-TW': trimmedName,
        'en-US': trimmedName,
        'ja-JP': trimmedName,
        'ko-KR': trimmedName,
      },
      colors: {
        default: accentMainColor,
        hover: accentHoverColor,
        light: accentLightColor,
        lightDark: accentLightDarkColor,
      },
    };

    onSave(newAccent);
    onClose();
  }, [
    accentName,
    accentMainColor,
    accentHoverColor,
    accentLightColor,
    accentLightDarkColor,
    editingAccent,
    onSave,
    onClose,
    t,
  ]);

  const modalTitle = editingAccent ? t('settings.editCustomAccent') : t('settings.addCustomAccent');

  return (
    <ModalDialog
      open={isOpen}
      onClose={onClose}
      onEscape={handleEscape}
      ariaLabel={modalTitle}
      mobileVariant="sheet"
      panelRef={modalRef}
      initialFocusRef={nameInputRef}
      panelClassName="max-w-lg"
    >
      <ModalHeader
        title={modalTitle}
        icon={<Palette className="h-4 w-4" />}
        onClose={onClose}
        closeLabel={t('common.close')}
      />

      <ModalBody className="space-y-6">
        {/* 名称输入 */}
        <div className="space-y-2">
          <label htmlFor={nameInputId} className="block text-sm font-medium text-text-primary">
            {t('settings.accentName')}
          </label>
          <input
            id={nameInputId}
            ref={nameInputRef}
            type="text"
            value={accentName}
            onChange={(e) => {
              setAccentName(e.target.value);
              setIsAutoAccentName(false);
              setNameError(null);
            }}
            placeholder={t('settings.accentNamePlaceholder')}
            className="w-full rounded-lg border border-border bg-bg-tertiary px-4 py-2.5 text-sm text-text-primary placeholder:text-text-muted transition-all focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/50"
          />
          {nameError && (
            <p role="alert" className="mt-1 flex items-center gap-1 text-xs text-error">
              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
              {nameError}
            </p>
          )}
        </div>

        {/* 主色选择器 */}
        <div className="space-y-4">
          <div className="space-y-2">
            <label className="block text-sm font-medium text-text-primary">
              {t('settings.accentMainColor')}
            </label>
            <div className="flex items-center gap-2">
              <ColorPickerPopover
                value={accentMainColor}
                onChange={(c) => handleMainColorChange(c)}
                label={t('settings.accentMainColor')}
              />
              <HexColorTextInput
                value={accentMainColor}
                onCommit={(normalized) => handleMainColorChange(normalized)}
                className="min-w-0 flex-1 rounded-lg border border-border bg-bg-tertiary px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted transition-all focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/50"
                placeholder="#4F46E5"
              />
            </div>
            <p className="text-xs text-text-muted">{t('settings.accentDerivedAutoHint')}</p>
          </div>

          {/* 颜色预览 */}
          <div className="border-t border-border pt-4">
            <label className="mb-3 block text-xs font-medium text-text-secondary">
              {t('settings.accentPreview')}
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="rounded-xl px-4 py-2 text-sm font-medium shadow-sm transition-all duration-200"
                style={{
                  backgroundColor: accentMainColor,
                  color: textOnFill(accentMainColor),
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = accentHoverColor;
                  e.currentTarget.style.color = textOnFill(accentHoverColor);
                  e.currentTarget.style.transform = 'scale(1.02)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = accentMainColor;
                  e.currentTarget.style.color = textOnFill(accentMainColor);
                  e.currentTarget.style.transform = 'scale(1)';
                }}
              >
                {t('settings.accentPreviewMainButton')}
              </button>
              <div
                className="rounded-xl border border-border/50 px-4 py-2 text-sm font-medium"
                style={{
                  backgroundColor: accentLightColor,
                  color: textOnFill(accentLightColor),
                }}
              >
                {t('settings.accentPreviewLightBg')}
              </div>
              <div
                className="rounded-xl border border-border/50 px-4 py-2 text-sm font-medium"
                style={{
                  backgroundColor: accentLightDarkColor,
                  color: textOnFill(accentLightDarkColor),
                }}
              >
                {t('settings.accentPreviewDarkBg')}
              </div>
            </div>
          </div>

          {/* 默认折叠的衍生色微调（保留 4 色完整独立微调能力） */}
          <div
            data-testid="custom-accent-derived-section"
            className="overflow-hidden rounded-xl border border-border bg-bg-primary/60"
          >
            <button
              type="button"
              data-testid="custom-accent-derived-toggle"
              aria-expanded={derivedOpen}
              onClick={() => setDerivedOpen((prev) => !prev)}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span>{t('settings.accentDerivedColors')}</span>
              <ChevronDown
                className={clsx(
                  'h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150',
                  derivedOpen && 'rotate-180',
                )}
                aria-hidden="true"
              />
            </button>

            {derivedOpen && (
              <div
                data-testid="custom-accent-derived-panel"
                className="grid grid-cols-1 gap-4 border-t border-border p-3.5 sm:grid-cols-2"
              >
                {/* 悬停色 */}
                <div className="space-y-2">
                  <label className="block text-xs font-medium text-text-secondary">
                    {t('settings.accentHoverColor')}
                  </label>
                  <div className="flex items-center gap-2">
                    <ColorPickerPopover
                      value={accentHoverColor}
                      onChange={(c) => setAccentHoverColor(c)}
                      label={t('settings.accentHoverColor')}
                    />
                    <HexColorTextInput
                      value={accentHoverColor}
                      onCommit={(normalized) => setAccentHoverColor(normalized)}
                      className="min-w-0 flex-1 rounded-lg border border-border bg-bg-tertiary px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted transition-all focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/50"
                      placeholder="#4F46E5"
                    />
                  </div>
                </div>

                {/* 浅色背景 */}
                <div className="space-y-2">
                  <label className="block text-xs font-medium text-text-secondary">
                    {t('settings.accentLightColor')}
                  </label>
                  <div className="flex items-center gap-2">
                    <ColorPickerPopover
                      value={accentLightColor}
                      onChange={(c) => setAccentLightColor(c)}
                      label={t('settings.accentLightColor')}
                    />
                    <HexColorTextInput
                      value={accentLightColor}
                      onCommit={(normalized) => setAccentLightColor(normalized)}
                      className="min-w-0 flex-1 rounded-lg border border-border bg-bg-tertiary px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted transition-all focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/50"
                      placeholder="#4F46E5"
                    />
                  </div>
                </div>

                {/* 深色背景 */}
                <div className="space-y-2 sm:col-span-2">
                  <label className="block text-xs font-medium text-text-secondary">
                    {t('settings.accentLightDarkColor')}
                  </label>
                  <div className="flex items-center gap-2">
                    <ColorPickerPopover
                      value={accentLightDarkColor}
                      onChange={(c) => setAccentLightDarkColor(c)}
                      label={t('settings.accentLightDarkColor')}
                    />
                    <HexColorTextInput
                      value={accentLightDarkColor}
                      onCommit={(normalized) => setAccentLightDarkColor(normalized)}
                      className="min-w-0 flex-1 rounded-lg border border-border bg-bg-tertiary px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted transition-all focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/50"
                      placeholder="#4F46E5"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </ModalBody>

      <ModalFooter>
        <button
          type="button"
          onClick={onClose}
          className="min-h-[38px] rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          onClick={handleSave}
          className="accent-action min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium shadow-sm transition-colors"
        >
          {t('common.save')}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
