import { useTranslation } from 'react-i18next';
import type { CatalogEntry } from './chaldeaCatalog';
import type { FormationSlot } from './formation';
import { FormationSliderControl } from './FormationTouchControls';

export function countCustomClassBoardStats(
  slot: FormationSlot,
  classId?: number,
): number {
  if (!classId) return 0;
  return [1, 2, 3, 4, 5].filter(
    (type) =>
      (slot.classStatistics?.find((s) => s.classId === classId && s.type === type)?.typeVal ?? 0) >
      0,
  ).length;
}

export function FormationClassBoards({
  slot,
  entry,
  onChange,
  defaultOpen = false,
}: {
  slot: FormationSlot;
  entry?: CatalogEntry;
  onChange(value: Partial<FormationSlot>): void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const boards = (['classBoardSquares', 'grandClassBoardSquares'] as const).map((key, index) => {
    const board = entry?.classBoards?.find((b) => b.grand === (index === 1));
    const selected = slot[key] ?? [];
    const known = board?.squares ?? [];
    const missing = selected.filter((id) => !known.some((s) => s.id === id));
    return {
      key,
      isGrand: index === 1,
      title: t(index ? 'formation.grandBoard' : 'formation.ordinaryBoard'),
      board,
      selected,
      known,
      missing,
    };
  });

  const customStatsCount = countCustomClassBoardStats(slot, entry?.classId);
  const ordinarySummary = `${boards[0].selected.length}/${boards[0].known.length}`;
  const grandSummary = `${boards[1].selected.length}/${boards[1].known.length}`;

  return (
    <div className="formation-section-card space-y-3" data-testid="formation-class-boards-card">
      <div className="formation-section-head">
        <h3 className="formation-section-title">{t('formation.classBoards')}</h3>
      </div>

      {/* Quick one-click All / Clear controls always accessible at the top */}
      <div className="space-y-2">
        {boards.map((item) => (
          <div
            key={`quick-${item.key}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary/70 px-3 py-2"
          >
            <span className="text-xs font-medium text-text-primary">
              {item.title} · <span className="font-mono">{item.selected.length}/{item.known.length}</span>
            </span>
            <div className="formation-tools">
              <button
                type="button"
                disabled={!item.board}
                onClick={() =>
                  onChange({
                    [item.key]: [...new Set([...item.selected, ...item.known.map((s) => s.id)])],
                  })
                }
              >
                {t('formation.boardAll')}
              </button>
              <button
                type="button"
                disabled={!item.selected.length}
                onClick={() => onChange({ [item.key]: [] })}
              >
                {t('formation.boardClear')}
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Individual node checkboxes & 5 class statistics collapsed by default */}
      <details
        className="formation-boards formation-class-boards"
        open={defaultOpen || undefined}
        data-testid="formation-class-boards-details"
      >
        <summary>
          <span>{t('formation.classBoardsDetails')}</span>
          <span className="ml-2 text-xs font-normal text-text-secondary">
            {t('formation.classBoardsSummary', {
              ordinary: ordinarySummary,
              grand: grandSummary,
              stats: customStatsCount,
            })}
          </span>
        </summary>
        {boards.map((item) => (
          <section key={item.key} aria-label={item.title}>
            <h4>
              {item.title} · {item.selected.length}/{item.known.length}
            </h4>
            {!item.board && <p>{t('formation.boardUnavailable')}</p>}
            <div className="formation-board-grid">
              {[
                ...item.known,
                ...item.missing.map((id) => ({
                  id,
                  name: t('formation.unresolvedBoardSquare'),
                  level: 0,
                })),
              ].map((square) => (
                <label key={square.id}>
                  <input
                    type="checkbox"
                    value={square.id}
                    checked={item.selected.includes(square.id)}
                    onChange={(e) =>
                      onChange({
                        [item.key]: e.target.checked
                          ? [...item.selected, square.id]
                          : item.selected.filter((id) => id !== square.id),
                      })
                    }
                  />
                  <span>
                    {square.name}
                    {square.level > 0 ? ` (+${square.level})` : ''}
                  </span>
                </label>
              ))}
            </div>
          </section>
        ))}
        <h4>{t('formation.boardStatistics')}</h4>
        <div className="formation-stats">
          {[1, 2, 3, 4, 5].map((type) => (
            <FormationSliderControl
              key={type}
              label={t(`formation.boardStat${type}`)}
              min={0}
              max={10000}
              step={1}
              fineStep={10}
              nullable={false}
              showStepper
              compact
              disabled={!entry?.classId}
              value={
                slot.classStatistics?.find((s) => s.classId === entry?.classId && s.type === type)
                  ?.typeVal ?? 0
              }
              onChange={(value) => {
                if (
                  entry?.classId &&
                  value !== null &&
                  Number.isSafeInteger(value) &&
                  value >= 0 &&
                  value <= 2147483647
                )
                  onChange({
                    classStatistics: [
                      ...(slot.classStatistics ?? []).filter(
                        (s) => s.classId !== entry.classId || s.type !== type,
                      ),
                      { classId: entry.classId, type, typeVal: value },
                    ],
                  });
              }}
            />
          ))}
        </div>
      </details>
    </div>
  );
}
