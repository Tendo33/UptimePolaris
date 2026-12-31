import { Bird, Mail, Megaphone, Webhook } from 'lucide-react';
import { useTheme } from 'next-themes';
import type { ReactNode } from 'react';
import { siDiscord, siTelegram, siWechat, type SimpleIcon } from 'simple-icons';
import type { GlyphSize } from '../../components/ui/GlyphTile';
import { GlyphTile, TILE } from '../../components/ui/GlyphTile';

/**
 * Real-world marks for the things the console lists.
 *
 * The colour on a console page should come from the world it describes - a
 * site's own favicon, a vendor's logo - rather than from tinted squares the
 * console invents. These components draw those marks on one shared white tile,
 * so a list of mixed sources still lines up as one column.
 *
 * The monitor mark itself (`SiteGlyph`) lives in `components/shared/glyphs`,
 * because the public page draws one per row: keeping it here put
 * `simple-icons` - every vendor logo in the package - plus this file's
 * `admin/api` and `admin/ui` imports into the public bundle. What remains below
 * is notification-channel branding, which only the console shows.
 *
 * 控制台的颜色来自站点 favicon 和供应商标志，而非自行指定的彩色方块；标志统一放在
 * 白色图标块中，使混合来源的列表对齐。监控标志因公开页每行都要显示而单独放置，
 * 避免公开包引入整个 simple-icons 供应商图标包及控制台模块；此处保留仅供控制台使用
 * 的通知渠道品牌。
 */

export type { GlyphType } from '../../components/monitor/MonitorGlyph';
export type { GlyphSize } from '../../components/ui/GlyphTile';

/** Relative luminance of a hex colour, to keep near-black marks visible in dark mode. / 计算十六进制颜色的相对亮度，使近黑标志在深色模式下可见。 */
function luminanceOf(hex: string): number {
  const n = Number.parseInt(hex, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function isDark(hex: string): boolean {
  return luminanceOf(hex) < 60;
}

/**
 * Lifts a mid-dark brand colour in HSL while preserving its saturation.
 *
 * Mixing linearly toward white washes hues like Debian's `#A81D33` (luminance
 * 60.1) into a dusty pink on dark tiles; raising HSL lightness to ~58% keeps
 * the brand chroma crisp in dark mode while light mode stays untouched.
 *
 * 在 HSL 空间保持饱和度提亮中等偏暗的品牌色。直接向白色线性混合会把 Debian 的
 * `#A81D33`（亮度 60.1）洗成发灰的淡粉色；抬升 HSL 亮度到约 58% 可在深色块中
 * 保持品牌色鲜明通透，浅色模式保持原色。
 */
function liftForDark(hex: string): string {
  const n = Number.parseInt(hex, 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  const nextL = Math.max(l, 0.58);
  const nextS = Math.min(1, s * 1.08);
  const q = nextL < 0.5 ? nextL * (1 + nextS) : nextL + nextS - nextL * nextS;
  const p2 = 2 * nextL - q;
  const hue = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (u < 1 / 6) return p2 + (q - p2) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p2 + (q - p2) * (2 / 3 - u) * 6;
    return p2;
  };
  const rr = Math.round(hue(h + 1 / 3) * 255);
  const gg = Math.round(hue(h) * 255);
  const bb = Math.round(hue(h - 1 / 3) * 255);
  return `#${((rr << 16) | (gg << 8) | bb).toString(16).padStart(6, '0')}`;
}

const LIFT_THRESHOLD = 90;

/** A simple-icons mark in its own colour (or in ink, when its colour is near black). / simple-icons 标志使用自身颜色；接近黑色时使用文字色。 */
export function SimpleMark({ icon, px, mono = false }: { icon: SimpleIcon; px: number; mono?: boolean }) {
  const { resolvedTheme } = useTheme();
  const ink = mono || isDark(icon.hex);
  const lift = !ink && resolvedTheme === 'dark' && luminanceOf(icon.hex) < LIFT_THRESHOLD;
  return (
    <svg
      viewBox="0 0 24 24"
      width={px}
      height={px}
      role="img"
      aria-label={icon.title}
      className={ink ? 'text-[var(--polaris-ink)]' : undefined}
      fill={ink ? 'currentColor' : lift ? liftForDark(icon.hex) : `#${icon.hex}`}
    >
      <path d={icon.path} />
    </svg>
  );
}

// -------------------------------------------------------------- providers / 服务商

/** Slack's mark is not in simple-icons; this is a four-colour pinwheel in its palette. / simple-icons 不含 Slack 标志；此处使用其配色绘制四色风车。 */
function SlackMark({ px }: { px: number }) {
  return (
    <svg viewBox="0 0 24 24" width={px} height={px} role="img" aria-label="Slack">
      <rect x="6.3" y="1.6" width="3.8" height="10.2" rx="1.9" fill="#36C5F0" />
      <rect x="12.2" y="6.3" width="10.2" height="3.8" rx="1.9" fill="#2EB67D" />
      <rect x="13.9" y="12.2" width="3.8" height="10.2" rx="1.9" fill="#ECB22E" />
      <rect x="1.6" y="13.9" width="10.2" height="3.8" rx="1.9" fill="#E01E5A" />
    </svg>
  );
}

/** QQ Official Bot penguin silhouette in Tencent QQ blue. / QQ 官方机器人标志。 */
function QQMark({ px }: { px: number }) {
  return (
    <svg viewBox="0 0 24 24" width={px} height={px} role="img" aria-label="QQ Bot">
      <path
        fill="#12B7F5"
        d="M12 2C7.9 2 5.4 5 5.4 9.2c0 0.6 0.1 1.2 0.2 1.8c-0.9 1.2 -1.6 2.8 -1.6 4.1c0 0.9 0.4 1.3 1 0.9c0.5 -0.3 1 -0.9 1.4 -1.6c0.5 1.3 1.4 2.4 2.5 3.1c-0.7 0.4 -1.2 0.9 -1.2 1.4c0 0.7 1.2 1.1 2.7 1.1c1 0 1.8 -0.3 2.1 -0.7c0.2 0 0.5 0 0.7 0c0.3 0.4 1.1 0.7 2.1 0.7c1.5 0 2.7 -0.4 2.7 -1.1c0 -0.5 -0.5 -1 -1.2 -1.4c1.1 -0.7 2 -1.8 2.5 -3.1c0.4 0.7 0.9 1.3 1.4 1.6c0.6 0.4 1 0 1 -0.9c0 -1.3 -0.7 -2.9 -1.6 -4.1c0.1 -0.6 0.2 -1.2 0.2 -1.8C18.6 5 16.1 2 12 2Z"
      />
      <ellipse cx="9.8" cy="8.7" rx="1.1" ry="1.5" fill="#FFFFFF" />
      <ellipse cx="14.2" cy="8.7" rx="1.1" ry="1.5" fill="#FFFFFF" />
      <path fill="#FFB800" d="M9.6 11.4c0 -0.6 1.1 -1 2.4 -1s2.4 0.4 2.4 1c0 0.7 -1.1 1.4 -2.4 1.4s-2.4 -0.7 -2.4 -1.4Z" />
      <path fill="#FFFFFF" d="M8.5 13.7c0.9 0.7 2.1 1.1 3.5 1.1s2.6 -0.4 3.5 -1.1c0.2 1.9 -0.9 3.6 -3.5 3.6s-3.7 -1.7 -3.5 -3.6Z" />
    </svg>
  );
}

/**
 * A notification channel's vendor, as its mark on the shared tile.
 *
 * Keyed by the channel type string so an unknown future type still renders -
 * as the generic webhook glyph - rather than as nothing.
 *
 * 按通知渠道类型显示供应商标志；未知类型回退为通用 webhook 图标。
 */
export function ProviderLogo({ type, size = 'md', className }: { type: string; size?: GlyphSize; className?: string }) {
  const px = TILE[size].px;
  let mark: ReactNode;
  switch (type) {
    case 'telegram':
      mark = <SimpleMark icon={siTelegram} px={px} />;
      break;
    case 'discord':
      mark = <SimpleMark icon={siDiscord} px={px} />;
      break;
    case 'slack':
      mark = <SlackMark px={px} />;
      break;
    case 'feishu':
      mark = <Bird size={px} className="text-[#3370FF]" strokeWidth={2} />;;
      break;
    case 'serverchan':
      mark = <SimpleMark icon={siWechat} px={px} />;
      break;
    case 'smtp':
      mark = <Mail size={px} />;
      break;
    case 'qqbot':
      mark = <QQMark px={px} />;
      break;
    case 'apprise':
      mark = <Megaphone size={px} className="text-[#4F46E5]" strokeWidth={2} />;
      break;
    default:
      mark = <Webhook size={px} className="text-[var(--polaris-ink-2)]" />;
  }
  return (
    <GlyphTile size={size} className={className}>
      {mark}
    </GlyphTile>
  );
}
