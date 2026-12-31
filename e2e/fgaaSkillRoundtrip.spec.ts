import { test, expect } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

test('UI skill actions survive export and parse as the same original FGA actions', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '技能顺序', exact: true });
  const click = (name: string) => editor.getByRole('button', { name, exact: true }).click();
  const actions: object[] = [];
  let command = '';

  // Use every servant skill entry, with and without a target.
  for (let n = 0; n < 9; n++) {
    const skill = 'abcdefghi'[n];
    const target = n % 2 ? String((n % 3) + 1) : null;
    await click(`从者 ${Math.floor(n / 3) + 1} 技能 ${(n % 3) + 1}`);
    await click(target ? `从者 ${target}` : '无目标');
    command += skill + (target ?? '');
    actions.push({ type: 'servantSkill', skill, targets: target ? [target] : [] });
  }
  // Repeated and special targets must keep their order, including bracket encoding.
  await click('从者 1 技能 1');
  await editor.getByRole('checkbox').check();
  await click('从者 2');
  await click('从者 2');
  await click('双选项');
  await click('两选项 B');
  await click('三选项');
  await click('三选项 C');
  await click('其他特殊技能');
  await click('形态转换');
  await click('添加');
  command += 'a(22[Ch2B][Ch3C]M)';
  actions.push({ type: 'servantSkill', skill: 'a', targets: ['2', '2', 'Ch2B', 'Ch3C', 'M'] });

  for (let n = 0; n < 3; n++) {
    await click('御主技能');
    await click(`御主技能 ${n + 1}`);
    await click(n === 1 ? '从者 3' : '无目标');
    const skill = 'jkl'[n];
    const target = n === 1 ? '3' : null;
    command += skill + (target ?? '');
    actions.push({ type: 'masterSkill', skill, target });
  }
  await click('令咒');
  await click('从者 1');
  command += 'o1';
  actions.push({ type: 'commandSpell', skill: 'o', target: '1' });
  for (const target of ['1', '2', '3']) {
    await click(`敌方 ${target}`);
    command += `t${target}`;
    actions.push({ type: 'enemyTarget', target });
  }
  await click('御主技能');
  await click('换人');
  await editor
    .getByRole('group', { name: '前排位置' })
    .getByRole('button', { name: '从者 3', exact: true })
    .click();
  await editor
    .getByRole('group', { name: '后排位置' })
    .getByRole('button', { name: '从者 5', exact: true })
    .click();
  await click('换人');
  command += 'x32';
  actions.push({ type: 'orderChange', starting: '3', sub: '2' });
  await click('攻击');
  await click('宝具 2');
  await click('宝具 1');
  await editor
    .getByRole('group', { name: '宝具前普通卡数' })
    .getByRole('button', { name: '1', exact: true })
    .click();
  await click('出牌 → 下一回合');
  command += '54n1,';
  actions.push({ type: 'attack', nps: ['5', '4'], cardsBeforeNP: 1 });
  await click('攻击');
  await click('出牌 → 下一波次');
  command += '0,#,';
  await click('从者 3 技能 3');
  await click('从者 2');
  command += 'i2';
  await expect(editor.getByLabel('技能指令预览')).toHaveText(command);
  await click('完成编辑');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText(command);
  await click('完成编辑');
  await page.getByTestId('battle-library-detail-more-btn').click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await downloading;
  const exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(exported.autoskill_cmd).toBe(command);

  // Feed the exported file's command to the actual JVM/upstream parser, not the UI parser.
  const java = process.env.JAVA_HOME
    ? resolve(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java';
  const result = spawnSync(
    java,
    ['-cp', resolve('../../engine/host/build/install/host/lib/*'), 'io.github.fgaa.host.MainKt'],
    {
      input:
        JSON.stringify({
          protocol: 1,
          id: 'ui-roundtrip',
          operation: 'parseSkill',
          command: exported.autoskill_cmd,
        }) + '\n',
      encoding: 'utf8',
      timeout: 15000,
    },
  );
  expect(
    result.error,
    'Build :host:installDist and configure JAVA_HOME before running this integration test',
  ).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout.trim());
  expect(parsed.ok).toBe(true);
  expect(parsed.result).toEqual([
    [actions, [{ type: 'attack', nps: [], cardsBeforeNP: 0 }]],
    [[{ type: 'servantSkill', skill: 'i', targets: ['2'] }]],
  ]);
  const evidence = info.outputPath('exported-command-and-original-parser.json');
  await writeFile(evidence, JSON.stringify({ exported, parsed }, null, 2));
  await info.attach('exported-command-and-original-parser', {
    path: evidence,
    contentType: 'application/json',
  });
});
