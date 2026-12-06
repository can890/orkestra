import type { HostRef } from '@orkestra/core/primitives/host/api';
import type { CatalogSkill, SkillTelemetrySnapshot } from '@orkestra/core/primitives/skills/api';
import { remote, type RemoteModel } from '@orkestra/wire/state';
import { useMemo } from 'react';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { createEmptySkillTelemetrySnapshot, skillsContract } from '../api';
import { getSkillsClient } from './client';

let installedRemotePromise: Promise<RemoteModel<typeof skillsContract.installed>> | undefined;
let telemetryRemotePromise: Promise<RemoteModel<typeof skillsContract.telemetry>> | undefined;

export function useInstalledSkillsLiveModel(host: HostRef): {
  data: CatalogSkill[];
  isLoading: boolean;
} {
  const key = useMemo(() => ({ host }), [host]);
  const state = useRemoteModelState(skillsContract.installed, getInstalledRemote, key, 'list', {
    initialValue: [],
  });

  return { data: state.value ?? [], isLoading: state.isLoading };
}

export function useSkillTelemetryLiveModel(): {
  data: SkillTelemetrySnapshot;
  isLoading: boolean;
} {
  const initialValue = useMemo(() => createEmptySkillTelemetrySnapshot(), []);
  const state = useRemoteModelState(
    skillsContract.telemetry,
    getTelemetryRemote,
    undefined,
    'snapshot',
    { initialValue }
  );

  return { data: state.value ?? initialValue, isLoading: state.isLoading };
}

function getInstalledRemote(): Promise<RemoteModel<typeof skillsContract.installed>> {
  installedRemotePromise ??= getSkillsClient().then((client) =>
    remote(skillsContract.installed, client.installed, { lingerMs: 15_000 })
  );
  return installedRemotePromise;
}

function getTelemetryRemote(): Promise<RemoteModel<typeof skillsContract.telemetry>> {
  telemetryRemotePromise ??= getSkillsClient().then((client) =>
    remote(skillsContract.telemetry, client.telemetry, { lingerMs: 15_000 })
  );
  return telemetryRemotePromise;
}

export async function resetInstalledSkillsLiveModelForTests(): Promise<void> {
  const remoteModel = await installedRemotePromise;
  installedRemotePromise = undefined;
  await remoteModel?.dispose();
}

export async function resetSkillTelemetryLiveModelForTests(): Promise<void> {
  const remoteModel = await telemetryRemotePromise;
  telemetryRemotePromise = undefined;
  await remoteModel?.dispose();
}
