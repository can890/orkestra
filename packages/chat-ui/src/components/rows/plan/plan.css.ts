import { style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';
import { createVariableThemeContract } from '@styles/variable-theme-contract.css';

// ── Runtime geometry contract ─────────────────────────────────────────────────

export type PlanStyleVars = {
  cardH: number;
  padX: number;
  padY: number;
  iconBox: number;
  entryMinH: number;
  iconGap: number;
  entryGap: number;
  compactBarH: number;
};

export const planVars = createVariableThemeContract<PlanStyleVars>({
  cardH: null,
  padX: null,
  padY: null,
  iconBox: null,
  entryMinH: null,
  iconGap: null,
  entryGap: null,
  compactBarH: null,
});

// ── Sade akış içi görev kartı (Tam ekranda sabit, Pano'da açılır-kapanır) ────

export const planCard = style({
  border: `1px solid color-mix(in srgb, ${vars.border} 58%, transparent)`,
  borderRadius: '16px',
  background: `color-mix(in srgb, ${vars.bg1} 88%, ${vars.bg})`,
  boxShadow: `inset 0 1px 0 color-mix(in srgb, ${vars.fg} 4.5%, transparent)`,
  boxSizing: 'border-box',
  overflow: 'hidden',
  height: planVars.cardH,
  paddingLeft: planVars.padX,
  paddingRight: planVars.padX,
});

/** Pano kompakt kartı: eski planCard ile birebir aynı çerçeve/arka plan, yalnızca tıklanabilir. */
export const planCardCompact = style({
  position: 'relative',
  border: `1px solid color-mix(in srgb, ${vars.border} 58%, transparent)`,
  borderRadius: '16px',
  background: `color-mix(in srgb, ${vars.bg1} 88%, ${vars.bg})`,
  boxShadow: `inset 0 1px 0 color-mix(in srgb, ${vars.fg} 4.5%, transparent)`,
  boxSizing: 'border-box',
  overflow: 'hidden',
  height: planVars.cardH,
  paddingLeft: planVars.padX,
  paddingRight: planVars.padX,
  cursor: 'pointer',
  transition: 'border-color 140ms ease',
  ':hover': {
    borderColor: `color-mix(in srgb, ${vars.border} 76%, transparent)`,
  },
});

export const planCompactBar = style({
  display: 'flex',
  alignItems: 'center',
  gap: planVars.iconGap,
  height: planVars.compactBarH,
  userSelect: 'none',
});

export const planCompactText = style({
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: '13.5px',
  lineHeight: '20px',
});

export const planCompactChevron = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: '16px',
  height: '20px',
  fontSize: '14px',
  lineHeight: 1,
  color: vars.fgPassive,
  opacity: 0.72,
  transition: 'transform 160ms ease, opacity 140ms ease',
});

export const planCompactChevronExpanded = style({
  position: 'absolute',
  top: planVars.padY,
  right: planVars.padX,
  transform: 'rotate(90deg)',
  opacity: 0.82,
  pointerEvents: 'none',
});

export const planCompactExpandedBody = style({
  paddingRight: '22px',
});

export const planEntryActive = style({
  color: vars.fg,
  fontWeight: 500,
});

export const planEntryPending = style({
  color: vars.fgPassive,
  opacity: 0.86,
});

export const planEntryCompleted = style({
  color: vars.fgPassive,
  opacity: 0.68,
});
