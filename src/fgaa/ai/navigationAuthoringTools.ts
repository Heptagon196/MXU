import {
  getNavigationPackBridgeAdapter,
  type NavigationPackBridgeAdapter,
} from '../navigation/navigationPackBridge';
import {
  NAV_PACK_ID_REGEX,
  normalizeNavRegion,
  type NavAuthoringCalibrateResult,
  type NavAuthoringExportResult,
  type NavAuthoringFrame,
  type NavAuthoringManualAnnotation,
  type NavAuthoringReplayResult,
  type NavAuthoringSanitizedFrameView,
  type NavAuthoringSeedResult,
} from '../navigation/types';
import { tai } from './aiLocaleText';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';

export interface NavigationAuthoringToolsDeps {
  getBridge?: () => NavigationPackBridgeAdapter;
}

const VALID_ANNOTATION_KINDS = new Set([
  'row_title',
  'row_ap',
  'spot_label',
  'landmark',
  'entry_anchor',
  'floor_switch',
  'privacy_mask',
]);

function normalizeAnnotations(raw: unknown): NavAuthoringManualAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const out: NavAuthoringManualAnnotation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === 'string' && VALID_ANNOTATION_KINDS.has(rec.kind)
      ? rec.kind
      : 'row_title';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const box = Array.isArray(rec.box) && rec.box.length === 4
      ? (rec.box.map((n) => Number(n) || 0) as [number, number, number, number])
      : null;
    if (!label || !box) continue;
    out.push({ kind, label, box });
  }
  return out;
}

/**
 * Registers the 6 Phase 4 P4-6c navigation pack authoring tools onto `HostToolRegistry`:
 * - `nav.seed` (`local_read`, chat + mcp)
 * - `nav.inspectProjectFrame` (`local_read`, chat + mcp — strictly sanitized projects only)
 * - `nav.captureSessionFrame` (`privileged_game_read`, chat only — permanently blocked on MCP)
 * - `nav.bind` (`draft_write`, chat + mcp — project draft only, never touches active catalog)
 * - `nav.replay` (`local_compute`, chat + mcp — pure offline simulation, zero device input)
 * - `nav.export` (`draft_write`, chat + mcp — dependency-closed `.fgaanav`, never auto-installs/uploads)
 */
export function registerNavigationAuthoringTools(
  registry: HostToolRegistry,
  deps?: NavigationAuthoringToolsDeps,
): void {
  const resolveBridge = () => deps?.getBridge?.() ?? getNavigationPackBridgeAdapter();

  registry.register({
    name: 'nav.seed',
    label: tai('nav.aiTools.seedLabel', '生成关卡导航候选'),
    description:
      'Generate candidate navigation targets and same-AP/same-name conflict hints from local Chaldea quest metadata (optional read-only Atlas supplement when enabled). Strictly local read; zero device input.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        region: { type: 'string', description: 'Region code: cn, jp, na, tw, kr' },
        warId: { type: 'number', description: 'Optional Chaldea chapter/war ID for batch seeding' },
        eventId: { type: 'string', description: 'Optional event ID' },
        questKey: { type: 'string', description: 'Optional exact questKey (e.g. CN/93000002/3)' },
      },
      required: ['region'],
      additionalProperties: false,
    },
    validateParams: (params) => {
      const reg = normalizeNavRegion(String(params.region ?? ''));
      if (!reg) return 'region must be one of cn, jp, na, tw, kr';
      return null;
    },
    execute: async (params): Promise<StructuredToolOutput> => {
      const region = normalizeNavRegion(String(params.region))!;
      const result: NavAuthoringSeedResult = await resolveBridge().authoringSeed({
        region,
        warId: typeof params.warId === 'number' ? params.warId : null,
        eventId: typeof params.eventId === 'string' ? params.eventId : null,
        questKey: typeof params.questKey === 'string' ? params.questKey : null,
        allowAtlasOnline: false,
      });
      return {
        status: 'ok',
        summary: tai(
          'nav.aiTools.seedSummary',
          '已生成 {{count}} 条导航候选（来源：{{source}}）',
          { count: result.candidates.length, source: result.dataSource },
        ),
        data: result,
      };
    },
  });

  registry.register({
    name: 'nav.inspectProjectFrame',
    label: tai('nav.aiTools.inspectFrameLabel', '检视本地工程已脱敏帧'),
    description:
      'Inspect a sanitized frame inside a local navigation authoring project, returning structured page candidates, OCR text boxes, landmarks, list rows, and evidence IDs (never raw screen images or unsanitized PII). Safe for external MCP on sanitized projects.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Local authoring project ID' },
        frameId: { type: 'string', description: 'Frame ID inside the project' },
      },
      required: ['projectId', 'frameId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const projectId = String(params.projectId).trim();
      const frameId = String(params.frameId).trim();
      const bridge = resolveBridge();

      const view: NavAuthoringSanitizedFrameView = await bridge.authoringInspectProjectFrame(
        projectId,
        frameId,
      );
      if (!view || view.sanitized !== true) {
        return {
          status: 'denied',
          summary: tai(
            'nav.aiTools.inspectUnsanitizedDenied',
            '该工程帧尚未完成隐私脱敏，禁止向外部检视暴露',
          ),
          failureReason:
            ctx.sessionScope === 'mcp'
              ? 'PII_NOT_SANITIZED_FOR_MCP'
              : 'FRAME_NOT_SANITIZED',
        };
      }

      // Strictly whitelist structured sanitized fields only (never leak raw base64/fs paths)
      const sanitizedPayload = {
        projectId: view.projectId,
        frameId: view.frameId,
        width: view.width,
        height: view.height,
        sceneHint: view.sceneHint,
        sanitized: true as const,
        pageCandidates: view.pageCandidates ?? [],
        textBoxes: view.textBoxes ?? [],
        detectedLandmarks: view.detectedLandmarks ?? [],
        detectedRows: view.detectedRows ?? [],
        evidenceIds: view.evidenceIds ?? [],
      };
      return {
        status: 'ok',
        summary: tai(
          'nav.aiTools.inspectFrameSummary',
          '已检视工程 {{projectId}} 脱敏帧 {{frameId}}（OCR {{ocrCount}} 条，行 {{rowCount}} 条）',
          {
            projectId,
            frameId,
            ocrCount: sanitizedPayload.textBoxes.length,
            rowCount: sanitizedPayload.detectedRows.length,
          },
        ),
        data: sanitizedPayload,
        evidence: sanitizedPayload.evidenceIds,
      };
    },
  });

  registry.register({
    name: 'nav.captureSessionFrame',
    label: tai('nav.aiTools.captureFrameLabel', '只读截取游戏画面用于制作'),
    description:
      'Capture a single read-only game screenshot into a local navigation authoring project with zero game input. Requires explicit interactive session authorization; permanently blocked for external MCP clients.',
    effect: 'privileged_game_read',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Target local authoring project ID' },
        instanceId: { type: 'string', description: 'Optional connected game instance ID' },
        sceneHint: {
          type: 'string',
          description: 'Optional scene hint (terminal, chapter_select, map, quest_list, support)',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      if (ctx.sessionScope === 'mcp') {
        return {
          status: 'denied',
          summary: tai(
            'nav.aiTools.captureMcpBlocked',
            '禁止外部 MCP 客户端调用实机抓帧工具 nav.captureSessionFrame',
          ),
          failureReason: 'MCP_PRIVILEGED_TOOL_FORBIDDEN',
        };
      }
      const projectId = String(params.projectId).trim();
      const instanceId =
        typeof params.instanceId === 'string' && params.instanceId.trim()
          ? params.instanceId.trim()
          : ctx.scope.profileId;
      const sceneHint = typeof params.sceneHint === 'string' ? params.sceneHint.trim() : undefined;
      const res = await resolveBridge().authoringCaptureSessionFrame({
        projectId,
        instanceId,
        sceneHint,
        authorized: true,
      });
      return {
        status: 'ok',
        summary: tai(
          'nav.aiTools.captureFrameSummary',
          '已只读截取帧 {{frameId}} 到工程 {{projectId}}（零游戏输入）',
          { frameId: res.frame.frameId, projectId },
        ),
        data: {
          projectId,
          frameId: res.frame.frameId,
          width: res.frame.width,
          height: res.frame.height,
          sceneHint: res.frame.sceneHint,
          sanitized: res.frame.sanitized,
          ocrCount: res.frame.textBoxes?.length ?? 0,
          zeroGameInput: true,
        },
      };
    },
  });

  registry.register({
    name: 'nav.bind',
    label: tai('nav.aiTools.bindLabel', '将观测证据绑定到导航草稿'),
    description:
      'Bind observed OCR/landmark/row evidence and optional manual bbox fixes to a quest target draft inside a local authoring project, returning concrete missing-evidence gaps. Never modifies installed packs or the active runtime catalog.',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Local authoring project ID' },
        questKey: { type: 'string', description: 'Exact questKey (e.g. CN/93000002/3)' },
        evidenceIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Evidence IDs referencing observed frame cues',
        },
        annotations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              label: { type: 'string' },
              box: { type: 'array', items: { type: 'number' } },
            },
          },
          description: 'Optional manual bbox/label fixes',
        },
        fitMapGeometry: {
          type: 'boolean',
          description: 'Optional 2-point scale+translate fit (defaults to landmark_first)',
        },
      },
      required: ['projectId', 'questKey', 'evidenceIds'],
      additionalProperties: false,
    },
    execute: async (params): Promise<StructuredToolOutput> => {
      const projectId = String(params.projectId).trim();
      const questKey = String(params.questKey).trim().toUpperCase();
      const evidenceIds = Array.isArray(params.evidenceIds)
        ? params.evidenceIds.map((e) => String(e))
        : [];
      const annotations = normalizeAnnotations(params.annotations);
      const bridge = resolveBridge();

      let frames: NavAuthoringFrame[] | undefined;
      if (annotations.length > 0) {
        try {
          const project = await bridge.getAuthoringProject(projectId);
          frames = project.frames.map((f, idx) =>
            idx === project.frames.length - 1
              ? { ...f, manualAnnotations: [...(f.manualAnnotations ?? []), ...annotations] }
              : f,
          );
        } catch {
          // Let calibrate proceed using host project frames.
        }
      }

      const result: NavAuthoringCalibrateResult = await bridge.authoringCalibrate({
        projectId,
        target: { questKey },
        ...(frames ? { frames } : {}),
        ...(typeof params.fitMapGeometry === 'boolean'
          ? { fitMapGeometry: params.fitMapGeometry }
          : {}),
      });
      return {
        status: result.gaps.some((g) => g.severity === 'error') ? 'incomplete' : 'ok',
        summary: tai(
          'nav.aiTools.bindSummary',
          '已更新草稿 {{questKey}}（已验证起点 {{starts}}，缺证项 {{gaps}}）',
          {
            questKey,
            starts: result.verifiedStarts.length,
            gaps: result.gaps.length,
          },
        ),
        data: {
          projectId,
          questKey,
          evidenceIds,
          verifiedStarts: result.verifiedStarts,
          geometryFit: result.geometryFit,
          gaps: result.gaps,
          privacyIssues: result.privacyIssues,
          activeCatalogModified: false,
        },
        missingFields: result.gaps.map((g) => g.code),
        suggestedNext: result.gaps.map((g) => g.suggestedAction),
      };
    },
  });

  registry.register({
    name: 'nav.replay',
    label: tai('nav.aiTools.replayLabel', '离线模拟回放导航草稿'),
    description:
      'Run deterministic offline positive and negative case replay against an authoring project draft with zero device input. Returns per-case actions, stop reasons, verified starts, and zero-mistake status.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Local authoring project ID' },
        questKey: { type: 'string', description: 'Exact questKey to replay' },
        holdoutCases: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional extra holdout positive/negative cases',
        },
      },
      required: ['projectId', 'questKey'],
      additionalProperties: false,
    },
    execute: async (params): Promise<StructuredToolOutput> => {
      const projectId = String(params.projectId).trim();
      const questKey = String(params.questKey).trim().toUpperCase();
      const holdoutCases = Array.isArray(params.holdoutCases)
        ? (params.holdoutCases as Array<Record<string, unknown>>)
        : undefined;
      const result: NavAuthoringReplayResult = await resolveBridge().authoringReplay({
        projectId,
        questKey,
        ...(holdoutCases ? { holdoutCases } : {}),
      });
      const passedCount = result.caseResults.filter((c) => c.passed).length;
      return {
        status: result.passed && result.zeroMistakeVerified ? 'ok' : 'incomplete',
        summary: tai(
          'nav.aiTools.replaySummary',
          '离线回放 {{questKey}}：通过 {{passed}}/{{total}}，零误触={{zeroMistake}}（零设备输入）',
          {
            questKey,
            passed: passedCount,
            total: result.caseResults.length,
            zeroMistake: result.zeroMistakeVerified ? 'true' : 'false',
          },
        ),
        data: { ...result, zeroDeviceInput: true },
      };
    },
  });

  registry.register({
    name: 'nav.export',
    label: tai('nav.aiTools.exportLabel', '导出单文件 .fgaanav 导航包'),
    description:
      'Export a dependency-closed, privacy-checked single-file `.fgaanav` archive from a local authoring project. Never auto-installs into the active catalog, never uploads online, and never grants farming permission.',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Local authoring project ID' },
        selectedQuestKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Quest keys to include in the pack',
        },
        packId: { type: 'string', description: 'Pack ID matching ^[a-z0-9][a-z0-9._-]{1,63}$' },
        packVersion: { type: 'string', description: 'Semantic version string, e.g. 1.0.0' },
        displayName: { type: 'string', description: 'Human-readable pack title' },
        author: { type: 'string', description: 'Optional author name' },
        allowPartialStarts: {
          type: 'boolean',
          description: 'Allow exporting partial-start packs clearly tagged partial_start_only',
        },
        stripPrivacyRegions: {
          type: 'boolean',
          description: 'Automatically strip detected privacy regions (default true)',
        },
      },
      required: ['projectId', 'selectedQuestKeys', 'packId', 'packVersion'],
      additionalProperties: false,
    },
    validateParams: (params) => {
      const packId = String(params.packId ?? '').trim();
      if (!NAV_PACK_ID_REGEX.test(packId)) {
        return 'packId must match ^[a-z0-9][a-z0-9._-]{1,63}$';
      }
      if (!Array.isArray(params.selectedQuestKeys) || params.selectedQuestKeys.length === 0) {
        return 'selectedQuestKeys must be a non-empty array';
      }
      return null;
    },
    execute: async (params): Promise<StructuredToolOutput> => {
      const projectId = String(params.projectId).trim();
      const selectedQuestKeys = (params.selectedQuestKeys as unknown[]).map((k) =>
        String(k).trim().toUpperCase(),
      );
      const packId = String(params.packId).trim();
      const packVersion = String(params.packVersion).trim();
      const displayName =
        typeof params.displayName === 'string' && params.displayName.trim()
          ? params.displayName.trim()
          : `${packId} ${packVersion}`;
      const result: NavAuthoringExportResult = await resolveBridge().authoringExport({
        projectId,
        selectedQuestKeys,
        packId,
        packVersion,
        displayName,
        author: typeof params.author === 'string' ? params.author.trim() : null,
        allowPartialStarts: Boolean(params.allowPartialStarts),
        stripPrivacyRegions: params.stripPrivacyRegions !== false,
      });
      return {
        status: result.ok && result.privacyCheckPassed ? 'ok' : 'failed',
        summary: result.ok
          ? tai(
              'nav.aiTools.exportSummary',
              '已导出本地 .fgaanav（{{bytes}} 字节，含 {{count}} 关；未自动安装或上传）',
              { bytes: result.byteLength, count: result.questKeys.length },
            )
          : tai('nav.aiTools.exportFailed', '导航包导出未通过校验'),
        data: {
          ...result,
          autoInstalled: false,
          uploaded: false,
          farmingPermissionGranted: false,
        },
      };
    },
  });
}
