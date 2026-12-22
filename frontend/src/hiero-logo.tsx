// 空对话区的旋转标志：整体旋转，并作为一个整体淡入淡出。动画见 style.css 中 .hiero-logo 相关规则。
export function HieroLogo({ compact = false }: { compact?: boolean }) {
  const mark = (
      <svg className={compact ? 'hiero-logo-mark' : 'hiero-logo'} viewBox="120 74 584 584" width={compact ? 16 : 72} height={compact ? 16 : 72} fill="none" stroke={compact ? 'currentColor' : 'url(#hiero-logo-grad)'} strokeWidth={compact ? 45 : 10} strokeLinecap="round" aria-hidden="true">
        {!compact && <defs>
          <linearGradient id="hiero-logo-grad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#a06bff" />
            <stop offset="1" stopColor="#3b82f6" />
          </linearGradient>
        </defs>}
        <path d="M552.0 123.5 A280 280 0 0 1 392.5 645.3" />
        <path d="M334.8 635.2 A280 280 0 0 1 185.5 530.6" />
        <path d="M156.2 479.9 A280 280 0 0 1 498.5 99.7" />
        <path d="M398.9 178.5 A188 188 0 0 1 599.5 379.1" />
        <path d="M592.7 417.8 A188 188 0 0 1 259.9 476.5" />
        <path d="M240.3 442.5 A188 188 0 0 1 360.2 185.3" />
        <path d="M415.3 178.0 L416.9 86.0" />
        <path d="M547.2 235.4 L613.4 171.5" />
        <path d="M265.9 247.7 L194.4 189.8" />
        <path d="M224.0 366.0 L132.0 366.0" />
        <path d="M412.0 554.0 L412.0 646.0" />
        <path d="M318.0 528.8 L272.0 608.5" />
      </svg>
  );
  return compact ? mark : <span className="hiero-logo-fade" aria-hidden="true">{mark}</span>;
}
