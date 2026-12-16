import { domainClient } from '@core/primitives/wire/browser/connection';
import type { ContractClient } from '@orkestra/wire/rpc';
import { cineticContract, cineticDomain } from '../contract';

export type CineticClient = ContractClient<typeof cineticContract>;

export function getCineticClient(): Promise<CineticClient> {
  return domainClient<CineticClient>(cineticDomain, cineticContract);
}
