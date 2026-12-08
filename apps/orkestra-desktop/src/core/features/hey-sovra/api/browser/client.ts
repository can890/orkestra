import type { ContractClient } from '@orkestra/wire/rpc';
import { heySovraContract, heySovraDomain } from '@core/features/hey-sovra/api/contract';
import { domainClient } from '@core/primitives/wire/browser/connection';

export type HeySovraClient = ContractClient<typeof heySovraContract>;

export function getHeySovraClient(): Promise<HeySovraClient> {
  return domainClient<HeySovraClient>(heySovraDomain, heySovraContract);
}
