import {
  DndContext,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { SortableContext, useSortable, rectSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

const CARD_PRIORITY_TOKENS = new Set(['WB', 'B', 'RB', 'WA', 'A', 'RA', 'WQ', 'Q', 'RQ']);

const colors: Record<string, string> = {
  WB: '#c81f1f',
  B: '#e64a19',
  RB: '#f57c00',
  WA: '#0e4fb3',
  A: '#0277bd',
  RA: '#3498db',
  WQ: '#006755',
  Q: '#2e7d32',
  RQ: '#7cb342',
  '1': '#0277bd',
  '2': '#2e7d32',
  '3': '#e64a19',
  '4': '#3498db',
  '5': '#7cb342',
  '6': '#f57c00',
};

export function formatPriorityTokenShortLabel(token: string, t: TFunction<'fgaa'>): string {
  if (CARD_PRIORITY_TOKENS.has(token)) {
    return t(`cards.shortTypes.${token}`, { defaultValue: token });
  }
  return token;
}

function Item({
  id,
  token,
  displayText,
  name,
  index,
  count,
  onMove,
}: {
  id: string;
  token: string;
  displayText: string;
  name: string;
  index: number;
  count: number;
  onMove(from: number, to: number): void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
  });
  return (
    <button
      type="button"
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className="fga-priority-token !min-h-[38px] !min-w-[44px] !rounded-lg !px-2.5 !py-2 !text-xs sm:!text-sm !font-semibold whitespace-nowrap"
      aria-label={name}
      title={name}
      data-priority-token={token}
      style={{
        background: colors[token],
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 2 : undefined,
      }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const next = index + (event.key === 'ArrowLeft' ? -1 : 1);
          if (next >= 0 && next < count) onMove(index, next);
        }
      }}
    >
      {displayText}
    </button>
  );
}
export function PrioritySort({
  values,
  name,
  displayLabel,
  onMove,
}: {
  values: string[];
  name(token: string): string;
  displayLabel?: (token: string) => string;
  onMove(from: number, to: number): void;
}) {
  const { t } = useTranslation('fgaa');
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
  );
  const ids = values.map(
    (token, i) => `${token}:${values.slice(0, i).filter((value) => value === token).length}`,
  );
  return (
    <div>
      <div className="fga-priority-range">
        <span>{t('cards.high')}</span>
        <span>{t('cards.low')}</span>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={({ active, over }) => {
          if (over && active.id !== over.id)
            onMove(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
        }}
      >
        <SortableContext items={ids} strategy={rectSortingStrategy}>
          <div className="fga-priority-tokens !gap-1.5 !justify-start sm:!justify-center">
            {values.map((token, i) => (
              <Item
                key={ids[i]}
                id={ids[i]}
                token={token}
                displayText={
                  displayLabel ? displayLabel(token) : formatPriorityTokenShortLabel(token, t)
                }
                name={name(token)}
                index={i}
                count={values.length}
                onMove={onMove}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
      <p className="fga-config-value">{t('cards.dragHint')}</p>
    </div>
  );
}
