import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  LogicExprEditor,
  type LogicExprEditorLabels,
  type LogicExprEditorTestIds,
} from '@/components/ui/LogicExprEditor';
import {
  createDefaultBooleanSymbols,
  type LogicExprToken,
  type LogicParseErrorCode,
  type LogicParseResult,
  type LogicSymbolDef,
} from '@/components/ui/logicExpression';
import {
  logicTokensToTraitTokens,
  traitTokensToLogicTokens,
  type TraitExprToken,
  type TraitOperand,
  type TraitTokenParseResult,
} from './wikiTraitExpr';

export interface TraitExprBuilderProps {
  tokens: TraitExprToken[];
  cursor: number;
  parseResult: TraitTokenParseResult;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  onTokensChange: (nextTokens: TraitExprToken[], nextCursor: number) => void;
  onCursorChange: (nextCursor: number) => void;
  onOpenPicker: () => void;
  onClear: () => void;
}

const CHALDEA_SYMBOL_TEST_IDS: Record<string, string> = {
  and: 'keypad-op-and',
  or: 'keypad-op-or',
  not: 'keypad-op-not',
  lparen: 'keypad-lparen',
  rparen: 'keypad-rparen',
};

const CHALDEA_TEST_IDS: LogicExprEditorTestIds = {
  formulaBox: 'trait-formula-box',
  keypad: 'trait-calculator-keypad',
  addOperand: 'keypad-add-trait',
  dragGhost: 'trait-drag-ghost',
  getSymbolTestId: (sym: LogicSymbolDef) =>
    CHALDEA_SYMBOL_TEST_IDS[sym.key] ?? `keypad-symbol-${sym.key}`,
};

export function TraitExprBuilder({
  tokens,
  cursor,
  parseResult,
  expanded,
  onToggleExpanded,
  onTokensChange,
  onCursorChange,
  onOpenPicker,
  onClear,
}: TraitExprBuilderProps) {
  const { t } = useTranslation('fgaa');

  const andOp = t('wiki.traitExpr.andOp', '且');
  const orOp = t('wiki.traitExpr.orOp', '或');
  const notOp = t('wiki.traitExpr.notOp', '非');

  const symbols = useMemo(
    () =>
      createDefaultBooleanSymbols({
        and: andOp,
        or: orOp,
        not: notOp,
        lparen: '(',
        rparen: ')',
      }),
    [andOp, orOp, notOp],
  );

  const logicTokens = useMemo(() => traitTokensToLogicTokens(tokens), [tokens]);

  const logicParseResult = useMemo<LogicParseResult<TraitOperand>>(
    () => ({
      ok: parseResult.ok,
      ast: null,
      errorCode: parseResult.errorCode,
      errorIndex: parseResult.errorIndex,
    }),
    [parseResult.ok, parseResult.errorCode, parseResult.errorIndex],
  );

  const handleLogicTokensChange = useCallback(
    (nextLogicTokens: LogicExprToken<TraitOperand>[], nextCursor: number) => {
      onTokensChange(logicTokensToTraitTokens(nextLogicTokens), nextCursor);
    },
    [onTokensChange],
  );

  const labels = useMemo<LogicExprEditorLabels>(
    () => ({
      formulaAriaLabel: t('wiki.traitFilter.desktopHeader', '特性筛选（从者 / 敌人）'),
      placeholder: t(
        'wiki.traitFilter.formulaPlaceholder',
        '点击下方「+ 特性」开始组合筛选条件',
      ),
      addOperand: t('wiki.traitExpr.addTrait', '特性'),
      collapse: t('wiki.traitFilter.collapseKeypad', '收起编辑'),
      expand: t('wiki.traitFilter.expandKeypad', '展开编辑'),
      moveCursorLeft: t('wiki.traitFilter.moveCursorLeft', '光标左移'),
      moveCursorRight: t('wiki.traitFilter.moveCursorRight', '光标右移'),
      backspace: t('wiki.traitFilter.backspace', '退格'),
      clear: t('wiki.actions.clear', '清空'),
      removeToken: (label: string) =>
        t('wiki.traitFilter.removeToken', {
          defaultValue: '删除 {{label}}',
          label,
        }),
      toggleSymbolHint: () => t('wiki.traitFilter.toggleOpHint', '点击切换 且 / 或'),
      dragSymbolHint: t('wiki.traitFilter.dragSymbolHint', '点击或拖拽到公式框'),
      symbolSyntaxWarnHint: t(
        'wiki.traitFilter.symbolSyntaxWarnHint',
        '当前位置插入会导致语法错误（仍可点击或拖拽插入）',
      ),
      dragToDelete: t('wiki.traitFilter.dragToDelete', '松手删除'),
      showTokenDeleteLabel: t('wiki.traitFilter.showTokenDelete', '显示删除'),
      showTokenDeleteHint: t(
        'wiki.traitFilter.showTokenDeleteHint',
        '切换是否在每个块后显示删除按钮',
      ),
      formatError: (code: LogicParseErrorCode) => {
        const map: Record<LogicParseErrorCode, string> = {
          empty_parens: t('wiki.traitFilter.errEmptyParens', '括号内不能为空'),
          unclosed_paren: t('wiki.traitFilter.errUnclosedParen', '缺少右括号 )'),
          unexpected_rparen: t('wiki.traitFilter.errUnexpectedRparen', '多余的右括号 )'),
          missing_operand: t('wiki.traitFilter.errMissingOperand', '逻辑符号后缺少特性'),
          unexpected_token: t('wiki.traitFilter.errUnexpectedToken', '表达式格式不完整'),
          unknown_symbol: t('wiki.traitFilter.errUnexpectedToken', '表达式格式不完整'),
        };
        return map[code] ?? t('wiki.traitFilter.errUnexpectedToken', '表达式格式不完整');
      },
    }),
    [t],
  );

  return (
    <LogicExprEditor
      tokens={logicTokens}
      cursor={cursor}
      symbols={symbols}
      parseResult={logicParseResult}
      expanded={expanded}
      onToggleExpanded={onToggleExpanded}
      onTokensChange={handleLogicTokensChange}
      onCursorChange={onCursorChange}
      onAddOperand={onOpenPicker}
      onClear={onClear}
      labels={labels}
      testIds={CHALDEA_TEST_IDS}
    />
  );
}
