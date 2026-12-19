import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CatalogEntry } from '../src/fgaa/chaldeaCatalog.ts';
import { validateCatalogResult } from '../src/fgaa/chaldeaCatalog.ts';
import { emptyFormation } from '../src/fgaa/formation.ts';
import { calculatePartyCost, type PartyCatalogLookup } from '../src/fgaa/partyCost.ts';

function makeEntry(overrides: Partial<CatalogEntry> & { id: number }): CatalogEntry {
  return {
    name: `Entity ${overrides.id}`,
    originalName: `Entity ${overrides.id}`,
    translated: true,
    aliases: [],
    icon: null,
    ...overrides,
  };
}

test('calculates own servant and CE COST from Chaldea data and excludes support slot completely', () => {
  const formation = emptyFormation();
  formation.supportSlot = 2;
  // Own slots: 0 (5* svt=16 + 5* CE=12 = 28), 1 (4* svt=12 + 4* CE=9 = 21), 3 (explicit cost=0 Mash + 3* CE=5 = 5)
  formation.slots[0].svtId = 504500;
  formation.slots[0].ceId = 9400340;
  formation.slots[1].svtId = 406000;
  formation.slots[1].ceId = 9400010;
  // Support slot 2: even with missing catalog entries, excluded completely!
  formation.slots[2].svtId = 999001;
  formation.slots[2].ceId = 999002;
  // Backline own slot 3: Mash with explicit cost: 0 from Chaldea.
  formation.slots[3].svtId = 800100;
  formation.slots[3].ceId = 9300010;

  const catalog: PartyCatalogLookup = {
    'servant:504500': makeEntry({ id: 504500, rarity: 5, classId: 5 }),
    'craftEssence:9400340': makeEntry({ id: 9400340, rarity: 5 }),
    'servant:406000': makeEntry({ id: 406000, rarity: 4, classId: 4 }),
    'craftEssence:9400010': makeEntry({ id: 9400010, rarity: 4 }),
    'servant:800100': makeEntry({ id: 800100, rarity: 4, classId: 8, cost: 0 }),
    'craftEssence:9300010': makeEntry({ id: 9300010, rarity: 3 }),
  };

  const summary = calculatePartyCost(formation, catalog, 113);
  assert.equal(summary.knownTotal, 54);
  assert.equal(summary.limit, 113);
  assert.equal(summary.remaining, 59);
  assert.equal(summary.overLimit, false);
  assert.equal(summary.overflowAmount, 0);
  assert.equal(summary.hasUnknown, false);
  assert.equal(summary.status, 'ok');
  assert.equal(summary.warning, null);
  assert.equal(summary.excludedSupportSlot, 2);
  assert.equal(summary.breakdown[2].excluded, true);
  assert.equal(summary.breakdown[2].subtotal, 0);
  assert.equal(summary.breakdown[3].servantCost, 0);
});

test('tracks missing catalog data, special forms, Shielder without explicit cost, and grand extra CEs as unknown sources without counting them as 0', () => {
  const formation = emptyFormation();
  formation.supportSlot = 5;
  // Slot 0: known 5* servant (16) + missing CE (unknown!)
  formation.slots[0].svtId = 504500;
  formation.slots[0].ceId = 999999;
  // Slot 1: Shielder without explicit cost -> special_servant_cost_unconfirmed
  formation.slots[1].svtId = 800100;
  // Slot 2: transformed form without confirmed transformed entry -> special_form_unconfirmed
  formation.slots[2].svtId = 505600;
  formation.slots[2].transformId = 505700;
  // Slot 3: Grand servant with bondEquip + rewardEquip -> grand_extra_ce_rule_unconfirmed
  formation.slots[3].svtId = 105600;
  formation.slots[3].grandSvt = true;
  formation.slots[3].bondEquip = { id: 9500001, level: 80, limitBreak: true };
  formation.slots[3].rewardEquip = { id: 9500002, level: 80, limitBreak: true };

  const catalog: PartyCatalogLookup = {
    'servant:504500': makeEntry({ id: 504500, rarity: 5, classId: 5 }),
    'servant:800100': makeEntry({ id: 800100, rarity: 4, classId: 8 }),
    'servant:505600': makeEntry({ id: 505600, rarity: 5, classId: 5 }),
    'servant:105600': makeEntry({ id: 105600, rarity: 5, classId: 1 }),
  };

  const summary = calculatePartyCost(formation, catalog, 100);
  // Known subtotal = slot 0 servant (16) + slot 3 servant (16) = 32; none of the unknown items are counted as 0.
  assert.equal(summary.knownTotal, 32);
  assert.equal(summary.hasUnknown, true);
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.warning?.code, 'incomplete');
  assert.equal(summary.warning?.canSaveDraft, true);
  assert.equal(summary.breakdown[0].ceCost, null);
  assert.equal(summary.breakdown[1].servantCost, null);
  assert.equal(summary.breakdown[2].servantCost, null);

  const reasons = summary.unknownSources.map((s) => `${s.slotIndex}:${s.kind}:${s.reason}`);
  assert.deepEqual(reasons, [
    '0:craftEssence:missing_catalog_entry',
    '1:servant:special_servant_cost_unconfirmed',
    '2:servant:special_form_unconfirmed',
    '3:bondEquip:grand_extra_ce_rule_unconfirmed',
    '3:rewardEquip:grand_extra_ce_rule_unconfirmed',
  ]);
});

test('over-limit drafts expose overflow amount and warning metadata while permitting saving', () => {
  const formation = emptyFormation();
  formation.supportSlot = 2;
  for (const idx of [0, 1, 3, 4]) {
    formation.slots[idx].svtId = 100000 + idx;
    formation.slots[idx].ceId = 200000 + idx;
  }
  const catalog: PartyCatalogLookup = {};
  for (const idx of [0, 1, 3, 4]) {
    catalog[`servant:${100000 + idx}`] = makeEntry({ id: 100000 + idx, rarity: 5, classId: 1 });
    catalog[`craftEssence:${200000 + idx}`] = makeEntry({ id: 200000 + idx, rarity: 5 });
  }
  // 4 * (16 + 12) = 112 COST
  const over = calculatePartyCost(formation, catalog, 107);
  assert.equal(over.knownTotal, 112);
  assert.equal(over.overLimit, true);
  assert.equal(over.overflowAmount, 5);
  assert.equal(over.remaining, -5);
  assert.equal(over.status, 'over_limit');
  assert.deepEqual(over.warning, {
    code: 'over_limit',
    overflowAmount: 5,
    unknownCount: 0,
    canSaveDraft: true,
  });

  // Combining over-limit + unknown sources produces incomplete_over_limit.
  formation.slots[5].svtId = 999999;
  const both = calculatePartyCost(formation, catalog, 107);
  assert.equal(both.status, 'incomplete_over_limit');
  assert.equal(both.overflowAmount, 5);
  assert.equal(both.warning?.unknownCount, 1);
  assert.equal(both.warning?.canSaveDraft, true);

  // Unset limit never triggers overflow.
  const noLimit = calculatePartyCost(formation, catalog, null);
  assert.equal(noLimit.overLimit, false);
  assert.equal(noLimit.limit, null);
  assert.equal(noLimit.remaining, null);
});

test('validateCatalogResult accepts optional non-negative cost field on Chaldea catalog entries', () => {
  const query = { kind: 'servant', region: 'cn' } as const;
  const response = {
    kind: 'servant',
    region: 'cn',
    dataVersion: 1793000000,
    entries: [
      {
        id: 800100,
        name: 'Mash',
        originalName: 'Mash',
        translated: true,
        aliases: [],
        icon: null,
        rarity: 4,
        cost: 0,
        classId: 8,
      },
    ],
    total: 1,
    offset: 0,
    nextOffset: null,
    facets: {},
    missingIds: [],
  };
  const validated = validateCatalogResult(response, query);
  assert.equal(validated.entries[0].cost, 0);
  assert.throws(() =>
    validateCatalogResult(
      { ...response, entries: [{ ...response.entries[0], cost: -1 }] },
      query,
    ),
  );
});
