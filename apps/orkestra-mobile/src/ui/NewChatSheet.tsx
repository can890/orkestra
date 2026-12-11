import { useEffect, useMemo, useRef, useState } from 'react';
import {
  loadAgentTeamPreferences,
  type RemoteCatalogAgent,
  type TeamBlueprint,
} from '@/core/agent-team';
import type { ConversationView, ProjectView, ProviderUsageView } from '@/core/mappers';
import { isFreeChatProjectId, type RemoteApi } from '@/core/wire-client';
import { AgentTeamConfigView, type AgentTeamDraftState } from './AgentTeamSheet';
import { providerDisplayName } from './components';
import {
  AgentTeamIcon,
  ArrowUpIcon,
  FolderIcon,
  ListChecksIcon,
  SparklesIcon,
  XIcon,
} from './icons';
import { IssuesSheet } from './IssuesSheet';
import { Chip, Sheet } from './kit';
import { ProviderAvatar, primaryRemainingPercent, quotaTone } from './ProviderBrand';

export type NewChatTeamConfig = {
  blueprint: TeamBlueprint;
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
};

export type NewChatRequest = {
  prompt: string;
  providerId: string;
  /** `null`: projesiz serbest sohbet. */
  projectId: string | null;
  /** Tanımlıysa sohbet Ajan Takımı (Blueprint) modunda kayıtlı başlar. */
  team?: NewChatTeamConfig;
};

const PLACE_KEY = 'sovra:new-chat:place';

function readPlace(): string | null {
  try {
    return localStorage.getItem(PLACE_KEY);
  } catch {
    return null;
  }
}

/**
 * Yeni sohbet: Tek Ajan veya Ajan Takımı (Blueprint) kipinde görev başlatır.
 * Gönderince görev ilk mesajla birlikte açılır; Ajan Takımı seçiliyse orkestra oturumu anında kaydedilir.
 */
export function NewChatSheet(props: {
  open: boolean;
  api?: RemoteApi;
  providers: readonly string[];
  selectedProviderId: string;
  projects: readonly ProjectView[];
  conversations: readonly ConversationView[];
  usage: Record<string, ProviderUsageView>;
  agentNames: Record<string, string>;
  catalogAgents: readonly RemoteCatalogAgent[];
  /** Projeler ekranından açılınca önceden seçili proje. */
  initialProjectId?: string | null;
  /** Ana sayfadaki Takım düğmesiyle açıldığında doğrudan Ajan Takımı sekmesinde başlar. */
  initialMode?: 'single' | 'team';
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (request: NewChatRequest) => void;
}) {
  const [mode, setMode] = useState<'single' | 'team'>(props.initialMode ?? 'single');
  const [prompt, setPrompt] = useState('');
  const [providerId, setProviderId] = useState(props.selectedProviderId);
  const [place, setPlace] = useState<string | null>(null);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [linkedIssue, setLinkedIssue] = useState<{
    title: string;
    key: string;
    provider: string;
    contextText: string;
  } | null>(null);
  const [teamDraft, setTeamDraft] = useState<AgentTeamDraftState>(() => {
    const prefs = loadAgentTeamPreferences(props.catalogAgents);
    return {
      blueprint: prefs.blueprint,
      maxParallel: prefs.maxParallel,
      isolateWorktrees: prefs.isolateWorktrees,
      autoApproveWorkers: prefs.autoApproveWorkers,
    };
  });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Projeleri son kullanılana göre sırala; serbest sohbet her zaman ilk seçenek.
  const projects = useMemo(() => {
    const lastUse = new Map<string, number>();
    for (const conv of props.conversations) {
      const at = conv.lastInteractedAt ? Date.parse(conv.lastInteractedAt) : 0;
      if (Number.isFinite(at) && at > (lastUse.get(conv.projectId) ?? 0)) {
        lastUse.set(conv.projectId, at);
      }
    }
    return props.projects
      .filter((p) => !isFreeChatProjectId(p.id))
      .sort(
        (a, b) =>
          (lastUse.get(b.id) ?? 0) - (lastUse.get(a.id) ?? 0) || a.name.localeCompare(b.name, 'tr')
      );
  }, [props.projects, props.conversations]);

  // Varsayılanları yalnızca sayfa açılırken yükle; açıkken yapılan seçimler kullanıcıya aittir.
  const wasOpen = useRef(false);
  useEffect(() => {
    const opening = props.open && !wasOpen.current;
    wasOpen.current = props.open;
    if (!opening) return;
    setMode(props.initialMode ?? 'single');
    setProviderId(props.selectedProviderId);
    setIssuesOpen(false);
    setLinkedIssue(null);
    const prefs = loadAgentTeamPreferences(props.catalogAgents);
    setTeamDraft({
      blueprint: prefs.blueprint,
      maxParallel: prefs.maxParallel,
      isolateWorktrees: prefs.isolateWorktrees,
      autoApproveWorkers: prefs.autoApproveWorkers,
    });
    const remembered = props.initialProjectId ?? readPlace();
    setPlace(remembered && projects.some((p) => p.id === remembered) ? remembered : null);
    const timer = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(timer);
  }, [
    props.open,
    props.initialMode,
    props.selectedProviderId,
    props.initialProjectId,
    props.catalogAgents,
    projects,
  ]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [prompt, props.open]);

  const selectedProject = projects.find((p) => p.id === place) ?? null;
  const trimmed = prompt.trim();
  const hasInitialContent = Boolean(trimmed || linkedIssue);
  const isTeam = mode === 'team';

  function submit(): void {
    if (props.busy) return;
    try {
      if (place) localStorage.setItem(PLACE_KEY, place);
      else localStorage.removeItem(PLACE_KEY);
    } catch {
      // yoksay
    }
    const issueBlock = linkedIssue
      ? `[Issue ${linkedIssue.key} (${linkedIssue.provider})]\n${linkedIssue.contextText}`
      : '';
    const finalPrompt = [issueBlock, trimmed].filter(Boolean).join('\n\n');
    if (isTeam) {
      props.onSubmit({
        prompt: finalPrompt,
        providerId: teamDraft.blueprint.lead.providerId,
        projectId: place,
        team: {
          blueprint: teamDraft.blueprint,
          maxParallel: teamDraft.maxParallel,
          isolateWorktrees: teamDraft.isolateWorktrees,
          autoApproveWorkers: teamDraft.autoApproveWorkers,
        },
      });
      return;
    }
    props.onSubmit({ prompt: finalPrompt, providerId, projectId: place });
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size={isTeam ? 'full' : 'auto'}
      title={isTeam ? 'Yeni Ajan Takımı' : 'Yeni sohbet'}
      className="new-chat-sheet"
      footer={
        <button
          type="button"
          className="sv-btn is-primary is-lg is-block"
          disabled={props.busy}
          onClick={submit}
        >
          {props.busy ? (
            <span className="spinner xs" aria-hidden="true" />
          ) : isTeam ? (
            <AgentTeamIcon size={18} />
          ) : (
            <ArrowUpIcon size={18} />
          )}
          <span>
            {props.busy
              ? 'Başlatılıyor…'
              : isTeam
                ? `${teamDraft.blueprint.presetName} ile başlat`
                : hasInitialContent
                  ? `${providerDisplayName(providerId, props.agentNames)} ile başlat`
                  : 'Boş sohbet aç'}
          </span>
        </button>
      }
    >
      <div className="pano-seg new-chat-mode-seg" role="tablist" aria-label="Sohbet kipi">
        <button
          type="button"
          role="tab"
          aria-selected={!isTeam}
          className={!isTeam ? 'is-active' : ''}
          onClick={() => setMode('single')}
        >
          Tek Ajan
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={isTeam}
          className={isTeam ? 'is-active' : ''}
          onClick={() => setMode('team')}
        >
          <AgentTeamIcon size={15} />
          <span>Ajan Takımı</span>
        </button>
      </div>

      <textarea
        ref={inputRef}
        className="sv-field new-chat-input"
        rows={3}
        value={prompt}
        placeholder={
          isTeam
            ? 'Takıma verilecek görevi yaz (Şef planlayıp paralel işçilere bölecek)…'
            : 'Ne yaptırmak istersin?'
        }
        aria-label="İlk mesaj"
        onChange={(event) => setPrompt(event.target.value)}
      />
      {props.api ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 8,
            flexWrap: 'wrap',
          }}
        >
          {linkedIssue ? (
            <>
              <Chip
                selected
                leading={<ListChecksIcon size={14} />}
                onClick={() => setIssuesOpen(true)}
              >
                {linkedIssue.key} · {linkedIssue.title}
              </Chip>
              <button
                type="button"
                className="sv-btn is-ghost is-sm"
                aria-label="Bağlı görevi kaldır"
                onClick={() => setLinkedIssue(null)}
                style={{ padding: '4px 8px' }}
              >
                <XIcon size={14} />
              </button>
            </>
          ) : (
            <Chip leading={<ListChecksIcon size={14} />} onClick={() => setIssuesOpen(true)}>
              Issue bağla
            </Chip>
          )}
        </div>
      ) : null}
      {props.error ? (
        <div className="error-note" role="alert">
          {props.error}
        </div>
      ) : null}

      <p className="sv-label new-chat-label">Nerede</p>
      <div className="sv-chip-bar new-chat-chips" role="radiogroup" aria-label="Yer">
        <Chip
          selected={place === null}
          onClick={() => setPlace(null)}
          leading={<SparklesIcon size={15} />}
        >
          Serbest sohbet
        </Chip>
        {projects.map((project) => (
          <Chip
            key={project.id}
            selected={place === project.id}
            onClick={() => setPlace(project.id)}
            leading={<FolderIcon size={15} />}
          >
            {project.name}
          </Chip>
        ))}
      </div>
      <p className="new-chat-hint">
        {selectedProject
          ? `${selectedProject.name} klasöründe çalışır; dosyaları okuyup düzenleyebilir.`
          : 'Projeye bağlı olmadan sohbet eder; kod klasörüne dokunmaz.'}
      </p>

      {isTeam ? (
        <AgentTeamConfigView
          value={teamDraft}
          catalogAgents={props.catalogAgents}
          agentNames={props.agentNames}
          onChange={setTeamDraft}
        />
      ) : (
        <>
          <p className="sv-label new-chat-label">Ajan</p>
          <div className="sv-chip-bar new-chat-chips" role="radiogroup" aria-label="Ajan">
            {props.providers.map((id) => {
              const remaining = primaryRemainingPercent(props.usage[id]);
              return (
                <Chip
                  key={id}
                  selected={providerId === id}
                  onClick={() => setProviderId(id)}
                  leading={<ProviderAvatar providerId={id} size="sm" names={props.agentNames} />}
                  trailing={
                    remaining !== null ? (
                      <span className={`new-chat-quota is-${quotaTone(remaining)}`}>
                        %{remaining}
                      </span>
                    ) : null
                  }
                >
                  {providerDisplayName(id, props.agentNames)}
                </Chip>
              );
            })}
          </div>
        </>
      )}
      {props.api ? (
        <IssuesSheet
          open={issuesOpen}
          onClose={() => setIssuesOpen(false)}
          api={props.api}
          projectId={place}
          onSelectIssue={(issue) => setLinkedIssue(issue)}
        />
      ) : null}
    </Sheet>
  );
}
