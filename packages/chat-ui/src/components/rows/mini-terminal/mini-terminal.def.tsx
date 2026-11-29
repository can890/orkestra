import { defineUnit } from '@core/units';
import { MiniTerminal } from './MiniTerminal';
import { miniTerminalHeight } from './mini-terminal-height-store';
import type { ChatMiniTerminal } from './mini-terminal-node';

export const miniTerminalUnitDef = defineUnit<ChatMiniTerminal, Record<string, never>>({
  kind: 'mini-terminal',
  margin: { top: 8, bottom: 8 },
  vars: {},
  estimate: (data) => miniTerminalHeight(data.id)(),
  measure: (data) => miniTerminalHeight(data.id)(),
  Render: (props) => <MiniTerminal data={props.data} />,
});
