import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  createMediaToolHandler,
  httpsDownloader,
  nodeCliRunner,
} from '../cli-media/cli-media-tools';
import { startMediaStdioServer } from '../cli-media/stdio-server';
import { HIGGSFIELD_SPEC } from './higgsfield-tools';

export { HIGGSFIELD_SPEC, createMediaToolHandler, httpsDownloader, nodeCliRunner };

function isDirectStdioEntry(): boolean {
  if (process.env.ORKESTRA_MEDIA_BRIDGE_TEST === '1') return false;
  if ('electron' in process.versions && process.env.ELECTRON_RUN_AS_NODE !== '1') return false;
  const entry = process.argv[1];
  if (!entry || !/(?:higgsfield-mcp|mcp-bridge)\.[cm]?[jt]s$/i.test(entry)) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

// Orkestra'nın konuşmalara eklediği stdio MCP sunucusu; `higgsfield` CLI'ını sarar.
if (isDirectStdioEntry()) startMediaStdioServer(HIGGSFIELD_SPEC, 'higgsfield');
