import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';
import { documentRepository } from '../../src/fgaa/documentRepository.ts';
import type { BattleLibrary } from '../../src/fgaa/battleLibrary.ts';

let server: ViteDevServer;
let battleStoreMod: typeof import('../../src/fgaa/battleStore.ts');

before(async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-battle-reload-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    appType: 'custom',
  });
  battleStoreMod = await server.ssrLoadModule('/src/fgaa/battleStore.ts');
});

after(async () => {
  await server?.close();
});

test('documentRepository tracks raw reads and adopts updated disk revisions cleanly (Issue #24)', async () => {
  let disk: string | null = '{"version":1,"entries":[{"id":"lb2","data":{"autoskill_cmd":"idf3"}}]}';
  const saved: Array<{ expected: string | null; value: string }> = [];
  const repo = documentRepository({
    read: async () => disk,
    save: async (expected, value) => {
      saved.push({ expected, value });
      disk = value;
    },
  });

  assert.equal(repo.isLoaded(), false);
  const loaded = await repo.load(
    () => null,
    (raw) => JSON.parse(raw!),
  );
  assert.equal(loaded.entries[0].data.autoskill_cmd, 'idf3');
  assert.equal(repo.isLoaded(), true);
  assert.equal(repo.currentRevision(), disk);

  // External process overwrites battle-library.json on disk.
  const externalDisk = '{"version":1,"entries":[{"id":"lb2","data":{"autoskill_cmd":"ide3f3"}}]}';
  disk = externalDisk;
  const raw = await repo.readRaw();
  assert.equal(raw, externalDisk);
  assert.notEqual(raw, repo.currentRevision());

  repo.adoptRevision(raw);
  assert.equal(repo.currentRevision(), externalDisk);

  // Subsequent save uses the adopted disk revision as optimistic concurrency expected value.
  const next = '{"version":1,"entries":[{"id":"lb2","data":{"autoskill_cmd":"ide3f3j6"}}]}';
  await repo.save(next);
  assert.equal(saved[0].expected, externalDisk);
  assert.equal(repo.currentRevision(), next);
});

test('reconcileDiskBattleLibrary reloads external overwrites without wiping unrelated unsaved UI edits (Issue #24)', () => {
  const baseline: BattleLibrary = {
    version: 1,
    entries: [
      { id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'idf3x21ac3df3j6' } },
      { id: 'lb6', data: { autoskill_name: 'LB6', autoskill_cmd: 'a1b1c1' } },
    ],
  };

  const externalDisk: BattleLibrary = {
    version: 1,
    entries: [
      { id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'ide3f3x21ac3df3j6' } },
      { id: 'lb6', data: { autoskill_name: 'LB6', autoskill_cmd: 'a1b1c1' } },
      { id: 'lb0', data: { autoskill_name: 'LB0', autoskill_cmd: 'ac3df3ik36' } },
    ],
  };

  // 1. Clean state (`dirty = false`): adopts disk directly.
  const cleanResult = battleStoreMod.reconcileDiskBattleLibrary(
    baseline,
    baseline,
    externalDisk,
    false,
  );
  assert.deepEqual(cleanResult, externalDisk);

  // 2. Dirty state (`dirty = true`): user edited 'lb6' and added 'draft-new' locally,
  //    while external tool overwrote 'lb2' and added 'lb0' on disk.
  const localDirty: BattleLibrary = {
    version: 1,
    entries: [
      { id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'idf3x21ac3df3j6' } },
      { id: 'lb6', data: { autoskill_name: 'LB6', autoskill_cmd: 'a1b1c1_local_unsaved' } },
      { id: 'draft-new', data: { autoskill_name: 'New Local', autoskill_cmd: 'g1' } },
    ],
  };

  const merged = battleStoreMod.reconcileDiskBattleLibrary(
    localDirty,
    baseline,
    externalDisk,
    true,
  );

  const byId = new Map(merged.entries.map((entry) => [entry.id, entry.data]));
  // External edit to unmodified 'lb2' is adopted!
  assert.equal(byId.get('lb2')?.autoskill_cmd, 'ide3f3x21ac3df3j6');
  // Unsaved local edit to 'lb6' is preserved!
  assert.equal(byId.get('lb6')?.autoskill_cmd, 'a1b1c1_local_unsaved');
  // External new entry 'lb0' is included!
  assert.equal(byId.get('lb0')?.autoskill_cmd, 'ac3df3ik36');
  // Unsaved new local entry 'draft-new' is preserved!
  assert.equal(byId.get('draft-new')?.autoskill_cmd, 'g1');
});

test('createDiskBattleReloader deduplicates concurrent reads and never clobbers a concurrent save (Issue #24)', async () => {
  const initialDisk = JSON.stringify({
    version: 1,
    entries: [{ id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'old_cmd' } }],
  });
  const savedDisk = JSON.stringify({
    version: 1,
    entries: [{ id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'newly_saved_cmd' } }],
  });
  const externalDisk = JSON.stringify({
    version: 1,
    entries: [{ id: 'lb2', data: { autoskill_name: 'LB2', autoskill_cmd: 'external_disk_cmd' } }],
  });

  let diskContent: string | null = initialDisk;
  let resolveSlowRead: ((value: string | null) => void) | null = null;
  let readCalls = 0;

  const repo = documentRepository({
    read: async () => {
      readCalls += 1;
      if (readCalls === 1) {
        return await new Promise<string | null>((resolve) => {
          resolveSlowRead = resolve;
        });
      }
      return diskContent;
    },
    save: async (_expected, value) => {
      diskContent = value;
    },
  });

  // Prime repository with initial revision via load() -> adoptRevision equivalent.
  repo.adoptRevision(initialDisk);

  let mutationEpoch = 0;
  let storeState = {
    loading: false,
    saving: false,
    library: JSON.parse(initialDisk) as BattleLibrary,
    diskBaseline: JSON.parse(initialDisk) as BattleLibrary,
    selectedId: 'lb2' as string | null,
    dirty: false,
  };

  const reload = battleStoreMod.createDiskBattleReloader({
    isEnabled: () => true,
    readRaw: () => repo.readRaw(),
    isLoaded: () => repo.isLoaded(),
    currentRevision: () => repo.currentRevision(),
    adoptRevision: (raw) => repo.adoptRevision(raw),
    getMutationEpoch: () => mutationEpoch,
    getState: () => storeState,
    applyState: (next) => {
      storeState = {
        ...storeState,
        library: next.library,
        diskBaseline: next.diskBaseline,
        selectedId: next.selectedId,
      };
    },
  });

  // 1. Start two concurrent reloads -> single-flight calls readRaw() only once.
  const p1 = reload();
  const p2 = reload();
  assert.equal(readCalls, 1);

  // 2. While readRaw() is still in flight, a local save() bumps mutationEpoch, writes savedDisk,
  //    and updates storeState + repo revision.
  mutationEpoch += 1;
  await repo.save(savedDisk);
  storeState = {
    ...storeState,
    library: JSON.parse(savedDisk) as BattleLibrary,
    diskBaseline: JSON.parse(savedDisk) as BattleLibrary,
    dirty: false,
  };
  mutationEpoch += 1;

  // 3. Stale pre-save readRaw() resolves with initialDisk -> MUST abort without clobbering savedDisk!
  resolveSlowRead!(initialDisk);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(storeState.library.entries[0].data.autoskill_cmd, 'newly_saved_cmd');
  assert.equal(repo.currentRevision(), savedDisk);

  // 4. Subsequent external disk overwrite with no concurrent save reloads cleanly.
  diskContent = externalDisk;
  const r3 = await reload();
  assert.equal(r3, true);
  assert.equal(storeState.library.entries[0].data.autoskill_cmd, 'external_disk_cmd');
  assert.equal(repo.currentRevision(), externalDisk);
});
