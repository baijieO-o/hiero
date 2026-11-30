/** Titles are short labels for the sidebar. The model is asked for 8-16 characters; this enforces the limit on whatever comes back. */
export const TITLE_MAX_CHARS = 16;

/** Prompt for the cheap side model. It gets the first exchange only, which is enough to name the topic. */
export const TITLE_INSTRUCTION = [
  '根据下面的第一轮对话，为这段对话起一个简短标题。',
  '要求：概括主题而不是复述原话；使用与对话相同的语言；中文约 8-16 字，英文不超过 6 个词；',
  '不要引号、标点、书名号和 Markdown；只输出标题本身，不要解释。',
].join('');

/** Strips reasoning blocks, quotes, punctuation and extra lines, then caps the length. Returns '' when nothing usable is left. */
export function normalizeTitle(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const firstLine = withoutThink.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^(标题|Title)\s*[:：]\s*/i, '')
    .replace(/[“”"'‘’「」『』《》【】\[\]()（）*`#.,，。!！?？:：;；、~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, TITLE_MAX_CHARS).join('').trim();
}

/** Builds the transcript sent to the title model: the first user message and the first reply, each capped. */
export function titleTranscript(userText: string, assistantText: string): string {
  const cap = (text: string, max: number) => Array.from(text.trim()).slice(0, max).join('');
  return `用户：${cap(userText, 800)}\n\n助手：${cap(assistantText, 800)}`;
}
