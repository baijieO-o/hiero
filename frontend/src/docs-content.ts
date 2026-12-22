import type { DocEntry } from './docs-model';
import { ERROR_DOCS } from './error-code-docs';
import readme from '../../README.md?raw';
import architecture from '../../ARCHITECTURE.md?raw';
import features from '../../docs/FEATURES.md?raw';
import developing from '../../docs/DEVELOPING.md?raw';

// ARCHITECTURE.md sections 11 (open decisions) and 12 (external analysis under review) are internal working notes.
const ARCHITECTURE_PUBLIC_END = '\n## 11. 待决策';

/** README contains the maintainer's personal contact line, which is not shipped in the in-app copy. */
function stripPrivateLines(source: string): string {
  return source.split('\n').filter((line) => !/@163\.com|@qq\.com|@gmail\.com/i.test(line)).join('\n');
}

function architectureSource(): string {
  const cut = architecture.indexOf(ARCHITECTURE_PUBLIC_END);
  return cut >= 0 ? architecture.slice(0, cut).trimEnd() + '\n' : architecture;
}

function errorCodeSource(): string {
  const lines: string[] = ['# 错误码', '', '错误码与常见报错原因。级别：blocker 阻断任务；degradation 降级但可继续；warning 提示注意。', ''];
  for (const group of ERROR_DOCS) {
    lines.push(`## ${group.group}`, '');
    lines.push('| 错误码 | 级别 | 含义 | 常见原因 | 处理建议 |', '| --- | --- | --- | --- | --- |');
    for (const row of group.rows) {
      lines.push(`| \`${row.code}\` | ${row.level} | ${row.message} | ${row.causes} | ${row.suggestion} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export const DOC_ENTRIES: DocEntry[] = [
  { id: 'readme', title: '项目概览', category: 'guide', source: stripPrivateLines(readme) },
  { id: 'features', title: '功能说明', category: 'guide', source: features },
  { id: 'errors', title: '错误码', category: 'reference', source: errorCodeSource() },
  { id: 'developing', title: '二次开发指南', category: 'develop', source: developing },
  { id: 'architecture', title: '架构设计', category: 'architecture', source: architectureSource() },
];
