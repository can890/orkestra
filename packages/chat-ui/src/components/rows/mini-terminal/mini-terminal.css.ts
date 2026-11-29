import { keyframes, style } from '@vanilla-extract/css';
import { vars } from '@styles/theme.css';

const pulse = keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.35 },
});

export const card = style({
  boxSizing: 'border-box',
  border: `1px solid ${vars.border}`,
  borderRadius: vars.radiusLg,
  overflow: 'hidden',
  background: vars.bg1,
  color: vars.fgBody,
});

export const header = style({
  minHeight: '32px',
  boxSizing: 'border-box',
  padding: '4px 10px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  fontSize: '0.75rem',
  color: vars.fgMuted,
  background: vars.bg2,
  borderBottom: `1px solid ${vars.border}`,
});

export const headerLeft = style({
  display: 'flex',
  alignItems: 'center',
  gap: '7px',
  minWidth: 0,
  flex: 1,
});

export const title = style({
  fontWeight: 500,
  color: vars.fg,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const cwdBadge = style({
  fontSize: '0.6875rem',
  fontFamily: vars.typeCodeFontFamily,
  color: vars.fgPassive,
  background: vars.bg1,
  border: `1px solid ${vars.border}`,
  borderRadius: '4px',
  padding: '1px 5px',
  maxWidth: '180px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  flexShrink: 0,
});

export const statusPill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  fontSize: '0.6875rem',
  color: vars.fgPassive,
  flexShrink: 0,
});

export const statusDotRunning = style({
  width: '6px',
  height: '6px',
  borderRadius: '999px',
  background: '#34d399',
  animation: `${pulse} 1.3s ease-in-out infinite`,
});

export const statusDotError = style({
  width: '6px',
  height: '6px',
  borderRadius: '999px',
  background: '#f87171',
});

export const statusDotIdle = style({
  width: '6px',
  height: '6px',
  borderRadius: '999px',
  background: vars.fgPassive,
  opacity: 0.6,
});

export const actions = style({
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  flexShrink: 0,
});

export const actionBtn = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  height: '22px',
  padding: '0 7px',
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'transparent',
  color: vars.fgMuted,
  fontSize: '0.6875rem',
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  transition: 'background-color 120ms ease, color 120ms ease, border-color 120ms ease',
  selectors: {
    '&:hover:not(:disabled)': {
      background: vars.bg1,
      color: vars.fg,
    },
    '&:disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
});

export const actionBtnPrimary = style([
  actionBtn,
  {
    width: '22px',
    padding: 0,
    justifyContent: 'center',
  },
]);

export const actionBtnDanger = style([
  actionBtn,
  {
    width: '22px',
    padding: 0,
    justifyContent: 'center',
  },
]);

export const description = style({
  padding: '6px 10px 0',
  fontSize: '0.75rem',
  color: vars.fgMuted,
  lineHeight: 1.4,
});

export const commandRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '7px 10px',
  fontFamily: vars.typeCodeFontFamily,
  fontSize: vars.typeCodeFontSize,
});

export const promptPrefix = style({
  color: vars.fgMuted,
  fontWeight: 600,
  userSelect: 'none',
  flexShrink: 0,
});

export const commandInput = style({
  flex: 1,
  minWidth: 0,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: vars.fg,
  fontFamily: 'inherit',
  fontSize: 'inherit',
  lineHeight: 1.45,
  padding: 0,
  selectors: {
    '&::placeholder': {
      color: vars.fgPassive,
    },
  },
});

export const outputBox = style({
  borderTop: `1px solid ${vars.border}`,
  background: 'rgba(0, 0, 0, 0.28)',
  padding: '8px 10px',
  fontFamily: vars.typeCodeFontFamily,
  fontSize: '0.75rem',
  lineHeight: 1.45,
  color: vars.fgBody,
  overflowY: 'auto',
  overflowX: 'auto',
  whiteSpace: 'pre',
  scrollbarWidth: 'thin',
});

export const errorBanner = style({
  borderTop: `1px solid rgba(248, 113, 113, 0.3)`,
  background: 'rgba(248, 113, 113, 0.08)',
  color: '#fca5a5',
  padding: '6px 10px',
  fontSize: '0.75rem',
});

export const stdinRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  borderTop: `1px solid ${vars.border}`,
  padding: '5px 10px',
  background: vars.bg2,
  fontFamily: vars.typeCodeFontFamily,
  fontSize: '0.75rem',
});
