import type { ContractClient } from '@orkestra/wire/rpc';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { mediaStudioContract, mediaStudioDomain } from '../contract';

export type MediaStudioClient = ContractClient<typeof mediaStudioContract>;

export function getMediaStudioClient(): Promise<MediaStudioClient> {
  return domainClient<MediaStudioClient>(mediaStudioDomain, mediaStudioContract);
}
