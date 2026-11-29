/**
 * code.css.ts — styles for Code.tsx (including in-place live mini-terminal output for shell blocks).
 */

import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { codeGroup } from '@components/primitives/copy-button.css';
import { vars } from '@styles/theme.css';

const pulse = keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.35 },
});

/** Outer bordered card matching the BlockFrame box (code area + optional inline terminal pane). */
export const codeCard = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  borderRadius: vars.radiusLg,
  border: `1px solid ${vars.border}`,
  overflow: 'hidden',
  background: 'transparent',
});

/** Scroll container for code lines only (top portion of codeCard). */
export const codeWrapper = style({
  position: 'relative',
  flexShrink: 0,
  width: '100%',
  overflowX: 'auto',
  overflowY: 'hidden',
  paddingLeft: '8px',
  background: 'transparent',
  scrollbarWidth: 'thin',
});

/** Shiki token color: light mode — spans inside the wrapper. */
globalStyle(`${codeWrapper} span`, {
  color: 'var(--shiki-light)',
});

/** Shiki token color: dark mode — when .emdark is an ancestor. */
globalStyle(`.emdark ${codeWrapper} span`, {
  color: 'var(--shiki-dark)',
});

/** Each code line div — font metrics come from --chat-type-code-* variables. */
export const codeLine = style({
  position: 'absolute',
  whiteSpace: 'pre',
  fontFamily: vars.typeCodeFontFamily,
  fontSize: vars.typeCodeFontSize,
  lineHeight: vars.typeCodeLineHeight,
  fontWeight: vars.typeCodeFontWeight,
  color: vars.fg,
});

/** Top-right action bar for shell code blocks (Run inline + Open in sidebar + Copy). */
export const codeOverlayActions = style({
  position: 'absolute',
  top: '5px',
  right: '6px',
  zIndex: 10,
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  opacity: 0.85,
  transition: 'opacity 150ms ease',
  selectors: {
    [`${codeGroup}:hover &`]: { opacity: 1 },
    [`${codeGroup}:focus-within &`]: { opacity: 1 },
  },
});

export const codeRunButton = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '22px',
  width: '22px',
  padding: 0,
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'rgba(18, 18, 20, 0.86)',
  color: vars.fgMuted,
  cursor: 'pointer',
  userSelect: 'none',
  transition: 'background-color 120ms ease, color 120ms ease',
  selectors: {
    '&:hover': {
      background: vars.bg2,
      color: vars.fg,
    },
  },
});

export const codeRunningPill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '5px',
  height: '22px',
  padding: '0 7px',
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'rgba(18, 18, 20, 0.88)',
  color: vars.fg,
  fontSize: '0.6875rem',
  fontWeight: 500,
  userSelect: 'none',
});

export const codeRunningDot = style({
  width: '6px',
  height: '6px',
  borderRadius: '999px',
  background: vars.fgMuted,
  animation: `${pulse} 1.15s ease-in-out infinite`,
});

export const codeStopButton = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '22px',
  width: '22px',
  padding: 0,
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'rgba(18, 18, 20, 0.86)',
  color: vars.fgMuted,
  cursor: 'pointer',
  userSelect: 'none',
  transition: 'background-color 120ms ease, color 120ms ease',
  selectors: {
    '&:hover': {
      background: vars.bg2,
      color: vars.fg,
    },
  },
});

export const codeSidebarRunButton = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '22px',
  width: '22px',
  padding: 0,
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'rgba(18, 18, 20, 0.86)',
  color: vars.fgMuted,
  fontSize: '0.6875rem',
  cursor: 'pointer',
  userSelect: 'none',
  transition: 'background-color 120ms ease, color 120ms ease',
  selectors: {
    '&:hover': {
      background: vars.bg2,
      color: vars.fg,
    },
  },
});

export const codeInlineCopy = style({
  position: 'static',
  opacity: 1,
  height: '22px',
  width: '22px',
  borderRadius: '5px',
  border: `1px solid ${vars.border}`,
  background: 'rgba(18, 18, 20, 0.86)',
});

/** In-place mini terminal output drawer attached directly to the bottom of the code block. */
export const codeTerminalPane = style({
  display: 'flex',
  flexDirection: 'column',
  borderTop: `1px solid ${vars.border}`,
  background: 'rgba(0, 0, 0, 0.34)',
});

export const codeTerminalHeader = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '8px',
  minHeight: '26px',
  padding: '3px 10px',
  borderBottom: `1px solid ${vars.border}`,
  background: vars.bg2,
  fontSize: '0.6875rem',
  color: vars.fgMuted,
});

export const codeTerminalStatus = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  minWidth: 0,
  fontWeight: 500,
});

export const codeTerminalOutput = style({
  padding: '7px 10px',
  fontFamily: vars.typeCodeFontFamily,
  fontSize: '0.75rem',
  lineHeight: 1.45,
  color: vars.fgBody,
  overflowY: 'auto',
  overflowX: 'auto',
  whiteSpace: 'pre',
  scrollbarWidth: 'thin',
});

export const codeTerminalStdin = style({
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  borderTop: `1px solid ${vars.border}`,
  padding: '4px 10px',
  background: vars.bg2,
  fontFamily: vars.typeCodeFontFamily,
  fontSize: '0.75rem',
});

export const codeTerminalInput = style({
  flex: 1,
  minWidth: 0,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: vars.fg,
  fontFamily: 'inherit',
  fontSize: 'inherit',
  padding: 0,
  selectors: {
    '&::placeholder': {
      color: vars.fgPassive,
    },
  },
});

export const codeTerminalMiniBtn = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '3px',
  height: '20px',
  padding: '0 6px',
  borderRadius: '4px',
  border: `1px solid ${vars.border}`,
  background: 'transparent',
  color: vars.fgMuted,
  fontSize: '0.6875rem',
  cursor: 'pointer',
  selectors: {
    '&:hover': {
      background: vars.bg1,
      color: vars.fg,
    },
  },
});
