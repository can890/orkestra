import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConversationView, ProjectView, ProviderUsageView } from '@/core/mappers';
import { isFreeChatProjectId } from '@/core/wire-client';
import { providerDisplayName } from './components';
import { ArrowUpIcon, FolderIcon, SparklesIcon } from './icons';
import { Chip, Sheet } from './kit';
import { ProviderAvatar, primaryRemainingPercent, quotaTone } from './ProviderBrand';

export type NewChatRequest = {
  prompt: string;
  providerId: string;
  /** `null`: projesiz serbest sohbet. */
  projectId: string | null;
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
 * Yeni sohbet: önce ne istendiği yazılır, sonra ajan ve yer (serbest ya da proje) seçilir.
 * Gönderince görev ilk mesajla birlikte açılır; metin boşsa boş sohbet açılır.
 */
export function NewChatSheet(props: {
  open: boolean;
  providers: readonly string[];
  selectedProviderId: string;
  projects: readonly ProjectView[];
  conversations: readonly ConversationView[];
  usage: Record<string, ProviderUsageView>;
  agentNames: Record<string, string>;
  /** Projeler ekranından açılınca önceden seçili proje. */
  initialProjectId?: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (request: NewChatRequest) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [providerId, setProviderId] = useState(props.selectedProviderId);
  const [place, setPlace] = useState<string | null>(null);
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
    setProviderId(props.selectedProviderId);
    const remembered = props.initialProjectId ?? readPlace();
    setPlace(remembered && projects.some((p) => p.id === remembered) ? remembered : null);
    const timer = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(timer);
  }, [props.open, props.selectedProviderId, props.initialProjectId, projects]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [prompt, props.open]);

  const selectedProject = projects.find((p) => p.id === place) ?? null;
  const trimmed = prompt.trim();

  function submit(): void {
    if (props.busy) return;
    try {
      if (place) localStorage.setItem(PLACE_KEY, place);
      else localStorage.removeItem(PLACE_KEY);
    } catch {
      // yoksay
    }
    props.onSubmit({ prompt: trimmed, providerId, projectId: place });
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Yeni sohbet"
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
          ) : (
            <ArrowUpIcon size={18} />
          )}
          <span>
            {props.busy
              ? 'Başlatılıyor…'
              : trimmed
                ? `${providerDisplayName(providerId, props.agentNames)} ile başlat`
                : 'Boş sohbet aç'}
          </span>
        </button>
      }
    >
      <textarea
        ref={inputRef}
        className="sv-field new-chat-input"
        rows={3}
        value={prompt}
        placeholder="Ne yaptırmak istersin?"
        aria-label="İlk mesaj"
        onChange={(event) => setPrompt(event.target.value)}
      />
      {props.error ? (
        <div className="error-note" role="alert">
          {props.error}
        </div>
      ) : null}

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
                  <span className={`new-chat-quota is-${quotaTone(remaining)}`}>%{remaining}</span>
                ) : null
              }
            >
              {providerDisplayName(id, props.agentNames)}
            </Chip>
          );
        })}
      </div>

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
    </Sheet>
  );
}
