import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFormation } from '../src/fgaa/formation.ts';
import {
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
} from '../src/fgaa/partyEditorConfig.ts';
import { buildWorkspaceCheckReport } from '../src/fgaa/partyWorkspace.ts';
import {
  checkSupportCandidateResources,
  filterSelectableSupportCes,
  type LocalTemplateInventory,
} from '../src/fgaa/supportResourceCheck.ts';

const inventory: LocalTemplateInventory = {
  resourceVersion: '2026.12.19',
  repairAction: 'repair_automation_resources',
  servants: {
    105600: { svtId: 105600, catalogPortrait: true, supportTemplate: true, formationTemplate: true },
    504500: { svtId: 504500, catalogPortrait: true, supportTemplate: false, formationTemplate: true },
  },
  craftEssences: {
    9400340: {
      ceId: 9400340,
      catalogPortrait: true,
      supportTemplate: true,
      supportMlbTemplate: true,
      formationTemplate: true,
    },
    9400010: {
      ceId: 9400010,
      catalogPortrait: true,
      supportTemplate: true,
      supportMlbTemplate: false, // Base support template exists, MLB template missing!
      formationTemplate: true,
    },
    9409999: {
      ceId: 9409999,
      catalogPortrait: true, // Portrait only: NOT sufficient for support recognition!
      supportTemplate: false,
      supportMlbTemplate: false,
      formationTemplate: true,
    },
  },
};

test('filterSelectableSupportCes separates catalogPortrait/formationTemplate from supportTemplate and enforces MLB coverage', () => {
  const items = [{ id: 9400340 }, { id: 9400010 }, { id: 9409999 }, { id: 9488888 }];

  // Default (requireMlb: false, includeUnavailable: false): excludes portrait-only 9409999 and missing 9488888.
  const anyMlb = filterSelectableSupportCes(items, inventory);
  assert.deepEqual(anyMlb.map((e) => e.item.id), [9400340, 9400010]);

  // requireMlb: true excludes 9400010 (missing supportMlbTemplate).
  const mlbOnly = filterSelectableSupportCes(items, inventory, { requireMlb: true });
  assert.deepEqual(mlbOnly.map((e) => e.item.id), [9400340]);

  // Opt-in includeUnavailable: true returns all with explicit missing status and repair entry!
  const all = filterSelectableSupportCes(items, inventory, {
    requireMlb: true,
    includeUnavailable: true,
  });
  assert.equal(all.length, 4);
  assert.equal(all[1].status, 'missing_mlb_template');
  assert.equal(all[2].status, 'missing_support_template');
  assert.equal(all[2].hasCatalogPortraitOnly, true);
  assert.equal(all[2].hasFormationTemplate, true);
  assert.equal(all[3].status, 'missing_all_templates');
  assert.equal(all[3].repairEntry, 'repair_automation_resources');
});

test('checkSupportCandidateResources blocks launch when ANY candidate lacks required templates and integrates cleanly into buildWorkspaceCheckReport', () => {
  // All candidates ready -> canLaunch = true.
  const readyCriteria = emptyExtendedSupportCriteria({
    servantId: 105600,
    grandSupport: true,
    normalCeCandidates: [
      { ceId: 9400340, requireMlb: true },
      { ceId: 9400010, requireMlb: false },
    ],
    extraCeCandidates: [{ ceId: 9400340, requireMlb: false }],
  });
  const okReport = checkSupportCandidateResources(readyCriteria, inventory);
  assert.equal(okReport.canLaunch, true);
  assert.equal(okReport.checkedCount, 4);
  assert.equal(okReport.readyCount, 4);
  assert.deepEqual(okReport.missingResources, []);

  // Even if candidate 1 is ready, candidate 2 missing MLB template MUST block launch (never silently run remaining!).
  const blockedCriteria = emptyExtendedSupportCriteria({
    servantId: 504500, // Missing supportTemplate (portrait+formation only)
    grandSupport: true,
    normalCeCandidates: [
      { ceId: 9400340, requireMlb: true }, // Ready
      { ceId: 9400010, requireMlb: true }, // Missing MLB template!
    ],
    extraCeCandidates: [{ ceId: 9409999, requireMlb: false }], // Portrait only!
  });
  const blocked = checkSupportCandidateResources(blockedCriteria, inventory);
  assert.equal(blocked.canLaunch, false);
  assert.equal(blocked.missingResources.length, 3);
  assert.deepEqual(
    blocked.missingResources.map((m) => `${m.slot}:${m.entityId}:${m.status}`),
    [
      'servant:504500:missing_servant_support_template',
      'normalCe:9400010:missing_mlb_template',
      'extraCe:9409999:missing_support_template',
    ],
  );

  // Integration into buildWorkspaceCheckReport (optional templateInventory preserves backward compatibility).
  const formation = emptyFormation();
  const editor = emptyPartyEditorConfig(2);
  editor.supportSource = 'formation';
  editor.formationSupportCriteria = blockedCriteria;

  const withoutInv = buildWorkspaceCheckReport({
    formation,
    partyEditor: editor,
    catalog: {},
  });
  assert.equal(withoutInv.resourceCheck, null);

  const withInv = buildWorkspaceCheckReport({
    formation,
    partyEditor: editor,
    catalog: {},
    templateInventory: inventory,
  });
  assert.equal(withInv.resourceCheck?.canLaunch, false);
  assert.equal(
    withInv.blocking.filter((i) => i.code === 'support_resource_missing').length,
    3,
  );
});
