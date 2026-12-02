import type { ContractClient } from '@orkestra/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { desktopAppsContract, desktopAppsDomain } from '../contract';

export type DesktopAppsClient = ContractClient<typeof desktopAppsContract>;

export function getDesktopAppsClient(): Promise<DesktopAppsClient> {
  return domainClient<DesktopAppsClient>(desktopAppsDomain, desktopAppsContract);
}
