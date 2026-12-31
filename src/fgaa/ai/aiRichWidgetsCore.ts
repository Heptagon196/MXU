import type { SchedulePolicy } from '@/types/interface';
import { validateFga, type FgaConfig } from '../battleLibrary';
import type { ChaldeaRegion } from '../chaldeaConfig';
import { emptyFormation, emptyFormationSlot, validFormation } from '../formation';

export type AiRichWidgetKind = 'fgaa-party' | 'fgaa-materials' | 'fgaa-reminders';

export const AI_RICH_WIDGET_KINDS: readonly AiRichWidgetKind[] = [
  'fgaa-party',
  'fgaa-materials',
  'fgaa-reminders',
] as const;

export interface AiPartySlot {
  role: string;
  servantId?: number;
  servantName: string;
  ceId?: number;
  ceName?: string;
  ceMlb?: boolean;
  npLevel?: number;
  skills?: string;
  isSupport?: boolean;
}

export interface AiPartyWidgetData {
  kind: 'fgaa-party';
  title: string;
  questName?: string;
  questId?: number;
  mysticCode?: string;
  mysticCodeId?: number;
  notes?: string;
  slots: AiPartySlot[];
}

export interface AiMaterialItem {
  itemId?: number;
  name: string;
  owned?: number;
  required?: number;
  deficit?: number;
  progressPct?: number;
  sourceHint?: string;
}

export interface AiMaterialsWidgetData {
  kind: 'fgaa-materials';
  title?: string;
  hasQuantities?: boolean;
  items: AiMaterialItem[];
}

export interface AiReminderItem {
  id: string;
  name: string;
  date?: string;
  oneShotDate?: string;
  time: string;
  note?: string;
  eventName?: string;
  dedupKey: string;
}

export interface AiRemindersWidgetData {
  kind: 'fgaa-reminders';
  title?: string;
  reminders: AiReminderItem[];
}

export type AiRichWidgetData =
  | AiPartyWidgetData
  | AiMaterialsWidgetData
  | AiRemindersWidgetData;

export type AiRichWidgetParseResult =
  | { status: 'ok'; data: AiRichWidgetData }
  | { status: 'incomplete' }
  | { status: 'invalid' };

const MAX_WIDGET_JSON_LENGTH = 48 * 1024;
const MAX_PARTY_SLOTS = 6;
const MAX_MATERIAL_ITEMS = 30;
const MAX_REMINDER_ITEMS = 20;

const WIDGET_KIND_SET = new Set<string>(AI_RICH_WIDGET_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extracts a supported FGAA rich widget kind from a `<code class="...">` attribute
 * (e.g. `language-fgaa-party`, `lang-fgaa-materials`).
 */
export function extractWidgetKindFromCodeClass(
  className: string | null | undefined,
): AiRichWidgetKind | null {
  if (!className) return null;
  const tokens = className.trim().split(/\s+/);
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const match = /^(?:language-|lang-)(fgaa-(?:party|materials|reminders))$/.exec(lower);
    if (match && WIDGET_KIND_SET.has(match[1])) {
      return match[1] as AiRichWidgetKind;
    }
  }
  return null;
}

/**
 * Detects whether a Markdown string ends inside an unclosed rich widget fenced code block
 * (common during incremental LLM streaming before the closing ``` fence arrives).
 */
export function detectUnclosedRichWidgetFence(markdown: string): AiRichWidgetKind | null {
  if (!markdown) return null;
  const lines = markdown.split(/\r?\n/);
  let openMarker: '`' | '~' | null = null;
  let openLen = 0;
  let openWidgetKind: AiRichWidgetKind | null = null;

  for (const line of lines) {
    if (openMarker === null) {
      const openMatch = /^\s{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (openMatch) {
        const fence = openMatch[1];
        const info = openMatch[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '';
        // CommonMark: backtick info strings cannot contain backticks
        if (fence[0] === '`' && openMatch[2].includes('`')) continue;
        openMarker = fence[0] as '`' | '~';
        openLen = fence.length;
        openWidgetKind = WIDGET_KIND_SET.has(info) ? (info as AiRichWidgetKind) : null;
      }
    } else {
      const closeRegex = openMarker === '`' ? /^\s{0,3}(`{3,})\s*$/ : /^\s{0,3}(~{3,})\s*$/;
      const closeMatch = closeRegex.exec(line);
      if (closeMatch && closeMatch[1].length >= openLen) {
        openMarker = null;
        openLen = 0;
        openWidgetKind = null;
      }
    }
  }

  return openMarker !== null ? openWidgetKind : null;
}

/**
 * Strips potentially dangerous HTML/script payloads and control characters from untrusted
 * JSON text fields before display or storage.
 */
export function sanitizeWidgetText(raw: unknown, maxLength = 240): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  let text = String(raw);
  // Remove embedded script/style blocks and HTML tags
  text = text
    .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\b(?:javascript|vbscript|data):/gi, '')
    // Strip ASCII control characters except standard spaces
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) {
    return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
  return text;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw)) {
    const num = Number(raw.trim());
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
  }
  return undefined;
}

function parseNonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;
  }
  if (typeof raw === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) {
    const num = Number(raw.trim());
    return Number.isFinite(num) && num >= 0 ? Math.round(num) : undefined;
  }
  return undefined;
}

function parseBooleanOpt(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1) return true;
  if (raw === 'false' || raw === 0) return false;
  return undefined;
}

function parseSkillsText(raw: unknown): string | undefined {
  if (Array.isArray(raw)) {
    const parts = raw
      .slice(0, 3)
      .map((v) => {
        const n = parsePositiveInt(v);
        if (n !== undefined && n <= 10) return String(n);
        const s = sanitizeWidgetText(v, 8);
        return s || '-';
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('/') : undefined;
  }
  const text = sanitizeWidgetText(raw, 24);
  return text || undefined;
}

function parseSkillLvsTuple(skills?: string): (number | null)[] {
  if (!skills) return [null, null, null];
  const parts = skills.split(/[/\-,\s]+/).filter(Boolean).slice(0, 3);
  const out: (number | null)[] = [null, null, null];
  for (let i = 0; i < parts.length; i += 1) {
    const n = Number(parts[i]);
    if (Number.isSafeInteger(n) && n >= 1 && n <= 10) {
      out[i] = n;
    }
  }
  return out;
}

/**
 * Normalizes YYYY-MM-DD or YYYY/M/D into strict YYYY-MM-DD if valid calendar-like date.
 */
export function normalizeOneShotDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[\sT])/.exec(trimmed);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Normalizes a time string into strict `HH:mm` (defaults to `20:00`).
 */
export function normalizeReminderTime(raw: unknown, fallback = '20:00'): string {
  if (typeof raw !== 'string') return fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return fallback;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallback;
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function stableHash36(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function normalizeReminderCompareText(raw: string): string {
  return sanitizeWidgetText(raw, 160)
    .toLowerCase()
    .replace(/[\s\-_:：·・･[\]()（）【】「」『』]/g, '');
}

/**
 * Heuristic check for whether a failed JSON string looks like truncated streaming output
 * (open object/array/string) rather than arbitrary non-JSON text.
 */
export function looksLikeIncompleteJson(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return inString || depth > 0;
}

function isSupportRoleLabel(role: string): boolean {
  const lower = role.toLowerCase();
  return (
    lower.includes('助战') ||
    lower.includes('助戰') ||
    lower.includes('好友') ||
    lower.includes('support') ||
    lower.includes('friend') ||
    lower.includes('フレンド') ||
    lower.includes('서포트')
  );
}

function parsePartyWidget(parsed: Record<string, unknown>): AiPartyWidgetData | null {
  const rawSlots = Array.isArray(parsed.slots)
    ? parsed.slots
    : Array.isArray(parsed.party)
      ? parsed.party
      : Array.isArray(parsed.members)
        ? parsed.members
        : null;
  if (!rawSlots || rawSlots.length === 0) return null;

  const slots: AiPartySlot[] = [];
  for (let i = 0; i < Math.min(rawSlots.length, MAX_PARTY_SLOTS); i += 1) {
    const entry = rawSlots[i];
    if (!isRecord(entry)) continue;
    const servantId = parsePositiveInt(entry.servantId ?? entry.svtId);
    const servantName = sanitizeWidgetText(
      entry.servantName ?? entry.servant ?? entry.name ?? (servantId ? `#${servantId}` : ''),
      80,
    );
    if (!servantName && !servantId) continue;

    const role = sanitizeWidgetText(entry.role, 40) || `#${slots.length + 1}`;
    const ceId = parsePositiveInt(entry.ceId ?? entry.equipId);
    const ceName = sanitizeWidgetText(entry.ceName ?? entry.ce ?? entry.craftEssence, 80) || undefined;
    const ceMlb = parseBooleanOpt(entry.ceMlb ?? entry.mlb);
    const rawNp = parsePositiveInt(entry.npLevel ?? entry.np ?? entry.tdLv);
    const npLevel = rawNp !== undefined ? Math.min(5, Math.max(1, rawNp)) : undefined;
    const skills = parseSkillsText(entry.skills ?? entry.skillLvs);
    const isSupport = parseBooleanOpt(entry.isSupport) ?? isSupportRoleLabel(role);

    slots.push({
      role,
      ...(servantId !== undefined ? { servantId } : {}),
      servantName: servantName || `#${servantId}`,
      ...(ceId !== undefined ? { ceId } : {}),
      ...(ceName ? { ceName } : {}),
      ...(ceMlb !== undefined ? { ceMlb } : {}),
      ...(npLevel !== undefined ? { npLevel } : {}),
      ...(skills ? { skills } : {}),
      ...(isSupport ? { isSupport: true } : {}),
    });
  }

  if (slots.length === 0) return null;

  const title = sanitizeWidgetText(parsed.title ?? parsed.name, 120) || 'FGO Party';
  const questName = sanitizeWidgetText(parsed.questName ?? parsed.quest, 120) || undefined;
  const questId = parsePositiveInt(parsed.questId);
  const mysticCode = sanitizeWidgetText(parsed.mysticCode ?? parsed.mc, 80) || undefined;
  const mysticCodeId = parsePositiveInt(parsed.mysticCodeId ?? parsed.mcId);
  const notes = sanitizeWidgetText(parsed.notes ?? parsed.note ?? parsed.summary, 400) || undefined;

  return {
    kind: 'fgaa-party',
    title,
    ...(questName ? { questName } : {}),
    ...(questId !== undefined ? { questId } : {}),
    ...(mysticCode ? { mysticCode } : {}),
    ...(mysticCodeId !== undefined ? { mysticCodeId } : {}),
    ...(notes ? { notes } : {}),
    slots,
  };
}

function parseMaterialsWidget(parsed: Record<string, unknown>): AiMaterialsWidgetData | null {
  const rawItems = Array.isArray(parsed.items)
    ? parsed.items
    : Array.isArray(parsed.materials)
      ? parsed.materials
      : null;
  if (!rawItems || rawItems.length === 0) return null;

  const items: AiMaterialItem[] = [];
  let hasQuantities = false;
  for (let i = 0; i < Math.min(rawItems.length, MAX_MATERIAL_ITEMS); i += 1) {
    const entry = rawItems[i];
    if (typeof entry === 'string') {
      const name = sanitizeWidgetText(entry, 80);
      if (name) items.push({ name });
      continue;
    }
    if (!isRecord(entry)) continue;
    const itemId = parsePositiveInt(entry.itemId ?? entry.id);
    const name = sanitizeWidgetText(entry.name ?? entry.itemName ?? (itemId ? `#${itemId}` : ''), 80);
    if (!name) continue;

    const rawOwned = parseNonNegativeInt(entry.owned ?? entry.have ?? entry.stock);
    const rawRequired = parseNonNegativeInt(entry.required ?? entry.need ?? entry.target);
    const rawDeficit = parseNonNegativeInt(entry.deficit ?? entry.missing ?? entry.shortage);
    const sourceHint = sanitizeWidgetText(entry.sourceHint ?? entry.source ?? entry.hint, 100) || undefined;

    if (rawRequired === undefined && rawDeficit === undefined) {
      items.push({
        ...(itemId !== undefined ? { itemId } : {}),
        name,
        ...(rawOwned !== undefined ? { owned: rawOwned } : {}),
        ...(sourceHint ? { sourceHint } : {}),
      });
      continue;
    }

    hasQuantities = true;
    const required = rawRequired ?? (rawOwned ?? 0) + (rawDeficit ?? 0);
    const owned =
      rawOwned !== undefined
        ? rawOwned
        : rawDeficit !== undefined
          ? Math.max(0, required - rawDeficit)
          : undefined;
    const deficit =
      rawDeficit !== undefined ? rawDeficit : Math.max(0, required - (owned ?? 0));
    const effectiveOwned = owned ?? Math.max(0, required - deficit);
    const progressPct =
      required <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((effectiveOwned / required) * 100)));

    items.push({
      ...(itemId !== undefined ? { itemId } : {}),
      name,
      ...(owned !== undefined ? { owned } : {}),
      required,
      deficit,
      progressPct,
      ...(sourceHint ? { sourceHint } : {}),
    });
  }

  if (items.length === 0) return null;
  const title = sanitizeWidgetText(parsed.title, 120) || undefined;

  return {
    kind: 'fgaa-materials',
    ...(title ? { title } : {}),
    hasQuantities,
    items,
  };
}

function parseRemindersWidget(parsed: Record<string, unknown>): AiRemindersWidgetData | null {
  const rawList = Array.isArray(parsed.reminders)
    ? parsed.reminders
    : Array.isArray(parsed.items)
      ? parsed.items
      : null;
  if (!rawList || rawList.length === 0) return null;

  const seenDedupKeys = new Set<string>();
  const reminders: AiReminderItem[] = [];
  for (let i = 0; i < Math.min(rawList.length, MAX_REMINDER_ITEMS); i += 1) {
    const entry = rawList[i];
    if (!isRecord(entry)) continue;
    const eventName = sanitizeWidgetText(entry.eventName ?? entry.event, 100) || undefined;
    const name = sanitizeWidgetText(entry.name ?? entry.title ?? eventName, 120);
    if (!name) continue;

    const dateText = sanitizeWidgetText(entry.date ?? entry.oneShotDate ?? entry.startDate, 48) || undefined;
    const oneShotDate = normalizeOneShotDate(entry.oneShotDate ?? entry.date ?? entry.startDate);
    const time = normalizeReminderTime(entry.time, '20:00');
    const note = sanitizeWidgetText(entry.note ?? entry.notes ?? entry.description, 240) || undefined;

    const dedupSource = `${normalizeReminderCompareText(name)}|${oneShotDate ?? normalizeReminderCompareText(dateText ?? '')}|${time}`;
    const dedupKey = stableHash36(dedupSource);
    if (seenDedupKeys.has(dedupKey)) continue;
    seenDedupKeys.add(dedupKey);

    const rawId = sanitizeWidgetText(entry.id, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    const id = rawId ? `ai_rem_${rawId}` : `ai_rem_${dedupKey}`;

    reminders.push({
      id,
      name,
      ...(dateText ? { date: dateText } : {}),
      ...(oneShotDate ? { oneShotDate } : {}),
      time,
      ...(note ? { note } : {}),
      ...(eventName ? { eventName } : {}),
      dedupKey,
    });
  }

  if (reminders.length === 0) return null;
  const title = sanitizeWidgetText(parsed.title, 120) || undefined;

  return {
    kind: 'fgaa-reminders',
    ...(title ? { title } : {}),
    reminders,
  };
}

/**
 * Strictly parses a fenced rich widget JSON payload, distinguishing between
 * valid data, streaming-incomplete JSON, and truly malformed payloads.
 * Never throws.
 */
export function parseAiRichWidget(
  kind: AiRichWidgetKind,
  rawCode: string,
): AiRichWidgetParseResult {
  if (typeof rawCode !== 'string') return { status: 'invalid' };
  const trimmed = rawCode.trim();
  if (!trimmed) return { status: 'incomplete' };
  if (trimmed.length > MAX_WIDGET_JSON_LENGTH) return { status: 'invalid' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return looksLikeIncompleteJson(trimmed) ? { status: 'incomplete' } : { status: 'invalid' };
  }

  if (!isRecord(parsed)) return { status: 'invalid' };

  let data: AiRichWidgetData | null = null;
  if (kind === 'fgaa-party') {
    data = parsePartyWidget(parsed);
  } else if (kind === 'fgaa-materials') {
    data = parseMaterialsWidget(parsed);
  } else if (kind === 'fgaa-reminders') {
    data = parseRemindersWidget(parsed);
  }

  return data ? { status: 'ok', data } : { status: 'invalid' };
}

/**
 * Convenience parser that returns the validated widget data or `null` on any incomplete/invalid input.
 */
export function parseAiRichWidgetData(
  kind: AiRichWidgetKind,
  rawCode: string,
): AiRichWidgetData | null {
  const result = parseAiRichWidget(kind, rawCode);
  return result.status === 'ok' ? result.data : null;
}

/**
 * Deterministic SchedulePolicy ID for a widget reminder item.
 */
export function buildReminderPolicyId(item: Pick<AiReminderItem, 'dedupKey'>): string {
  return `ai_widget_rem_${item.dedupKey}`;
}

/**
 * Checks whether an equivalent notification reminder policy already exists on the instance.
 */
export function isReminderAlreadyScheduled(
  item: Pick<AiReminderItem, 'name' | 'oneShotDate' | 'time' | 'dedupKey'>,
  policies: readonly SchedulePolicy[] | undefined,
): boolean {
  if (!Array.isArray(policies) || policies.length === 0) return false;
  const expectedId = buildReminderPolicyId(item);
  const targetNormName = normalizeReminderCompareText(item.name);

  return policies.some((policy) => {
    if (!policy) return false;
    if (policy.id === expectedId) return true;
    if (policy.actionType !== 'notify') return false;
    const policyDate = typeof policy.oneShotDate === 'string' ? policy.oneShotDate : '';
    const itemDate = item.oneShotDate ?? '';
    if (policyDate !== itemDate) return false;
    if (!Array.isArray(policy.times) || !policy.times.includes(item.time)) return false;

    const candidates = [policy.name, policy.notificationTitle ?? ''].map(normalizeReminderCompareText);
    return candidates.some((cand) => cand === targetNormName || (targetNormName && cand.endsWith(targetNormName)));
  });
}

/**
 * Builds a SchedulePolicy (`actionType: 'notify'`) from an AI reminder card item.
 */
export function buildReminderSchedulePolicy(
  item: AiReminderItem,
  copy: {
    policyName: string;
    notificationTitle: string;
    notificationBody: string;
  },
): SchedulePolicy {
  let weekdays = [0, 1, 2, 3, 4, 5, 6];
  if (item.oneShotDate) {
    const [y, m, d] = item.oneShotDate.split('-').map(Number);
    const localDate = new Date(y, m - 1, d);
    if (!Number.isNaN(localDate.getTime())) {
      weekdays = [localDate.getDay()];
    }
  }

  return {
    id: buildReminderPolicyId(item),
    name: sanitizeWidgetText(copy.policyName, 120) || item.name,
    enabled: true,
    weekdays,
    times: [item.time],
    actionType: 'notify',
    notificationTitle: sanitizeWidgetText(copy.notificationTitle, 120) || item.name,
    notificationBody: sanitizeWidgetText(copy.notificationBody, 280) || item.note || item.name,
    ...(item.oneShotDate ? { oneShotDate: item.oneShotDate } : {}),
  };
}

/**
 * Pure deduplicated append of a reminder SchedulePolicy.
 */
export function appendUniqueReminderPolicy(
  existing: readonly SchedulePolicy[] | undefined,
  policy: SchedulePolicy,
  item: Pick<AiReminderItem, 'name' | 'oneShotDate' | 'time' | 'dedupKey'>,
): { policies: SchedulePolicy[]; added: boolean } {
  const list = Array.isArray(existing) ? [...existing] : [];
  if (isReminderAlreadyScheduled(item, list)) {
    return { policies: list, added: false };
  }
  return { policies: [...list, policy], added: true };
}

/**
 * Builds an independent, validated `FgaConfig` battle draft from a six-servant party widget.
 * Never mutates or overwrites existing battle configurations.
 */
export function buildBattleDraftFromPartyWidget(
  party: AiPartyWidgetData,
  options?: {
    region?: ChaldeaRegion | null;
    resolvedSlots?: ReadonlyArray<{ servantId?: number | null; ceId?: number | null }>;
    resolvedMysticCodeId?: number | null;
    draftNamePrefix?: string;
  },
): FgaConfig {
  const prefix = sanitizeWidgetText(options?.draftNamePrefix ?? '[AI]', 24);
  const rawName = prefix ? `${prefix} ${party.title}` : party.title;
  const draftName = sanitizeWidgetText(rawName, 96) || 'AI Party Draft';

  const noteLines: string[] = [];
  if (party.questName) {
    noteLines.push(
      party.questId ? `${party.questName} (#${party.questId})` : party.questName,
    );
  }
  if (party.mysticCode) {
    noteLines.push(`MC: ${party.mysticCode}`);
  }
  party.slots.forEach((slot, idx) => {
    const parts = [`${idx + 1}. [${slot.role}] ${slot.servantName}`];
    if (slot.npLevel) parts.push(`NP${slot.npLevel}`);
    if (slot.skills) parts.push(slot.skills);
    if (slot.ceName) parts.push(`+ ${slot.ceName}${slot.ceMlb ? ' (MLB)' : ''}`);
    noteLines.push(parts.join(' '));
  });
  if (party.notes) {
    noteLines.push(party.notes);
  }

  const formation = emptyFormation();
  const supportIdx = party.slots.findIndex((s) => s.isSupport);
  formation.supportSlot = supportIdx >= 0 && supportIdx <= 5 ? supportIdx : 2;
  const mcId = options?.resolvedMysticCodeId ?? party.mysticCodeId ?? null;
  if (typeof mcId === 'number' && Number.isSafeInteger(mcId) && mcId > 0) {
    formation.mysticCode.id = mcId;
  }

  for (let i = 0; i < Math.min(party.slots.length, 6); i += 1) {
    const slot = party.slots[i];
    const resolved = options?.resolvedSlots?.[i];
    const fSlot = emptyFormationSlot();
    const svtId = resolved?.servantId ?? slot.servantId ?? null;
    const ceId = resolved?.ceId ?? slot.ceId ?? null;
    fSlot.svtId = typeof svtId === 'number' && Number.isSafeInteger(svtId) && svtId > 0 ? svtId : null;
    fSlot.ceId = typeof ceId === 'number' && Number.isSafeInteger(ceId) && ceId > 0 ? ceId : null;
    fSlot.tdLv = slot.npLevel ?? null;
    fSlot.ceLimitBreak = slot.ceMlb ?? null;
    fSlot.skillLvs = parseSkillLvsTuple(slot.skills);
    formation.slots[i] = fSlot;
  }

  const chaldeaConfig: Record<string, unknown> = {
    version: 1,
    region: options?.region ?? null,
    ...(validFormation(formation) ? { formation } : {}),
    ...(party.questId ? { quest: { id: party.questId, phase: null } } : {}),
  };

  return validateFga({
    autoskill_name: draftName,
    autoskill_cmd: '',
    autoskill_notes: noteLines.join('\n').slice(0, 1200),
    fgaa_chaldea: chaldeaConfig as FgaConfig[string],
  });
}

export const PARTY_WIDGET_CATALOG_TIMEOUT_MS = 1500;

export interface PartyWidgetQuestLookupEntry {
  id: number;
  name: string;
  originalName?: string;
  aliases?: string[];
  phases?: number[];
  phasesWithEnemies?: number[];
}

export interface PartyWidgetQuestLookupQuery {
  kind: 'quest';
  region: ChaldeaRegion;
  ids?: number[];
  search?: string;
  limit: number;
}

export interface PartyWidgetQuestLookupResult {
  entries: PartyWidgetQuestLookupEntry[];
}

export interface PartyWidgetResolvedQuestRef {
  questId: number;
  phase: number;
  enemyHash: null;
  questName?: string;
}

function normalizeQuestNameLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-_:：·・･[\]()（）【】「」『』]/g, '');
}

/**
 * Resolves a party widget's quest metadata with a strict short timeout (`AbortController` + race)
 * so offline/browser-preview sessions without a Chaldea catalog backend never freeze the
 * "Try in Laplace Simulator" button for 30s and always fall back cleanly.
 */
export async function resolvePartyWidgetQuestRefCore(
  data: Pick<AiPartyWidgetData, 'questId' | 'questName'>,
  region: ChaldeaRegion,
  catalogQuery: (
    query: PartyWidgetQuestLookupQuery,
    signal?: AbortSignal,
  ) => Promise<PartyWidgetQuestLookupResult>,
  timeoutMs: number = PARTY_WIDGET_CATALOG_TIMEOUT_MS,
): Promise<PartyWidgetResolvedQuestRef | null> {
  const queryWithTimeout = async (
    query: PartyWidgetQuestLookupQuery,
  ): Promise<PartyWidgetQuestLookupResult> => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new Error('catalog_lookup_timeout'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        catalogQuery(query, controller?.signal),
        timeoutPromise,
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  if (typeof data.questId === 'number' && Number.isSafeInteger(data.questId) && data.questId > 0) {
    try {
      const res = await queryWithTimeout({
        kind: 'quest',
        region,
        ids: [data.questId],
        limit: 1,
      });
      const entry = res.entries[0];
      if (entry) {
        const phases =
          entry.phasesWithEnemies && entry.phasesWithEnemies.length > 0
            ? entry.phasesWithEnemies
            : (entry.phases ?? [1]);
        const phase = phases[phases.length - 1] ?? 1;
        return {
          questId: entry.id,
          phase,
          enemyHash: null,
          questName: entry.name || data.questName,
        };
      }
    } catch {
      // Offline, timed out, or catalog unavailable: fall back to phase 1 with the explicit questId.
    }
    return {
      questId: data.questId,
      phase: 1,
      enemyHash: null,
      ...(data.questName ? { questName: data.questName } : {}),
    };
  }

  const questName = data.questName?.trim();
  if (questName) {
    const needle = normalizeQuestNameLookup(questName);
    if (needle) {
      try {
        const res = await queryWithTimeout({
          kind: 'quest',
          region,
          search: questName,
          limit: 5,
        });
        const exact = res.entries.find((entry) => {
          const candidates = [entry.name, entry.originalName, ...(entry.aliases ?? [])];
          return candidates.some(
            (c) => typeof c === 'string' && normalizeQuestNameLookup(c) === needle,
          );
        });
        if (exact) {
          const phases =
            exact.phasesWithEnemies && exact.phasesWithEnemies.length > 0
              ? exact.phasesWithEnemies
              : (exact.phases ?? [1]);
          const phase = phases[phases.length - 1] ?? 1;
          return {
            questId: exact.id,
            phase,
            enemyHash: null,
            questName: exact.name || questName,
          };
        }
      } catch {
        // Ignore lookup error and let the simulator guide quest picking.
      }
    }
  }

  return null;
}
