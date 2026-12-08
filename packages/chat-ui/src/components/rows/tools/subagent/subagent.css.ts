import { style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';
import { createVariableThemeContract } from '@styles/variable-theme-contract.css';

export type SubagentStyleVars = {
  height: number;
};

export const subagentVars = createVariableThemeContract<SubagentStyleVars>({
  height: null,
});

export const subagentRoot = style({
  height: subagentVars.height,
  overflow: 'hidden',
  color: vars.fgPassive,
  userSelect: 'none',
});

export const subagentHeader = style({
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center',
  gap: '2px',
  padding: '4px 8px',
  borderRadius: vars.radiusMd,
  minWidth: 0,
  overflow: 'hidden',
  transition: 'background-color 140ms ease',
  selectors: {
    '&:hover': {
      backgroundColor: vars.bg1,
    },
  },
});

export const subagentNameRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  height: vars.typeBodyLineHeight,
  minWidth: 0,
});

export const subagentIndicator = style({
  width: '16px',
  height: '16px',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: vars.fgPassive,
  fontSize: '12px',
  lineHeight: 1,
});

export const subagentSpinner = style({
  color: vars.fgPassive,
  fontSize: '12px',
  lineHeight: 1,
});

export const subagentCheckCompleted = style({
  color: `color-mix(in srgb, ${vars.diffAdded} 75%, ${vars.fgMuted})`,
  fontSize: '12px',
  fontWeight: 600,
  lineHeight: 1,
});

export const subagentDot = style({
  width: '7px',
  height: '7px',
  borderRadius: vars.radiusFull,
});

export const subagentDotFailed = style([
  subagentDot,
  {
    background: vars.fgError,
    opacity: 0.85,
  },
]);

/** Outcome unknown: a hollow muted ring, neither "done" nor "failed". */
export const subagentDotUnknown = style([
  subagentDot,
  {
    border: `1.5px solid ${vars.fgPassive}`,
    boxSizing: 'border-box',
  },
]);

export const subagentName = style({
  fontSize: vars.typeBodyFontSize,
  lineHeight: vars.typeBodyLineHeight,
  fontWeight: 500,
  color: vars.fgBody,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
});

export const subagentStatusRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  height: '18px',
  marginLeft: '22px',
  minWidth: 0,
  flexShrink: 0,
  overflow: 'hidden',
  color: vars.fgPassive,
  fontSize: `calc(${vars.typeBodyFontSize} * 0.86)`,
  lineHeight: '18px',
});

export const subagentStatusText = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
});

export const subagentStatusRowCollapsible = style({
  cursor: 'pointer',
  selectors: {
    '&:hover': { color: vars.fgMuted },
  },
});

export const subagentChevron = style({
  display: 'inline-block',
  flexShrink: 0,
  fontSize: '10px',
  transition: 'transform 150ms ease-out',
});

export const subagentChevronExpanded = style({
  transform: 'rotate(90deg)',
});

export const subagentChildrenOffset = style({
  marginLeft: '22px',
});

export const subagentOpenButton = style({
  marginLeft: 'auto',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  height: '18px',
  padding: '0 7px',
  borderRadius: vars.radiusFull,
  fontSize: `calc(${vars.typeBodyFontSize} * 0.86)`,
  lineHeight: 1,
  color: vars.fgPassive,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  transition: 'color 140ms ease, background-color 140ms ease',
  selectors: {
    '&:hover': {
      color: vars.fg,
      backgroundColor: vars.bg2,
    },
  },
});
