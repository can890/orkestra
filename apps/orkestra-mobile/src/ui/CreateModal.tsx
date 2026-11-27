import { useEffect, useState } from 'react';
import type { ProjectView, ProviderUsageView } from '@/core/mappers';
import { describeCallError, unwrapResult, type RemoteApi } from '@/core/wire-client';
import { SwitchRow } from './AgentNotificationsSection';
import { ErrorNote, providerDisplayName } from './components';
import { FolderPlusIcon, GitBranchIcon, SparklesIcon } from './icons';
import { Button, Chip, Sheet } from './kit';
import {
  CORE_USAGE_PROVIDERS,
  ProviderAvatar,
  primaryRemainingPercent,
  quotaTone,
} from './ProviderBrand';
import type { Route } from './router';

/**
 * `task` artık kullanılmıyor (yeni sohbetler NewChatSheet ile açılır); tür, eski çağrılarla
 * uyumluluk için duruyor. Bu sayfa yalnızca yeni proje oluşturur.
 */
export type CreateMode = 'task' | 'project';

const LAST_AGENT_KEY = 'orkestra:mobile:last-agent';

function newUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readLastAgent(): string {
  try {
    return localStorage.getItem(LAST_AGENT_KEY) || 'antigravity';
  } catch {
    return 'antigravity';
  }
}

/** Yeni proje sayfası: ad → klasör (otomatik önerilir) → git → isteğe bağlı ilk ajan sohbeti. */
export function CreateModal(props: {
  open: boolean;
  initialMode: CreateMode;
  initialProjectId?: string;
  projects: ProjectView[];
  usage: Record<string, ProviderUsageView>;
  agentNames: Record<string, string>;
  api: RemoteApi;
  onClose: () => void;
  onCreated: (route: Route) => void;
}) {
  const [provider, setProvider] = useState<string>(readLastAgent);
  const [prompt, setPrompt] = useState('');
  const [projectName, setProjectName] = useState('');
  const [projectPath, setProjectPath] = useState('');
  const [pathTouched, setPathTouched] = useState(false);
  const [initGit, setInitGit] = useState(true);
  const [startWithAgent, setStartWithAgent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setError(null);
    setBusy(false);
  }, [props.open]);

  // Proje adı yazıldıkça bilgisayardaki varsayılan proje klasörünü otomatik çöz.
  useEffect(() => {
    if (!props.open || pathTouched) return;
    const clean = projectName.trim();
    if (!clean) {
      setProjectPath('');
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void props.api
        .call('projects.resolveRepositoryDestination', {
          host: { type: 'local' },
          name: clean,
        })
        .then((res) => {
          if (!active) return;
          const data = unwrapResult(res) as { targetPath?: string; path?: string } | string | null;
          if (typeof data === 'string') setProjectPath(data);
          else if (data && typeof data.targetPath === 'string') setProjectPath(data.targetPath);
          else if (data && typeof data.path === 'string') setProjectPath(data.path);
        })
        .catch(() => {
          // Eski masaüstü sürümüyse kullanıcı yolu elle yazabilir.
        });
    }, 260);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [props.open, projectName, pathTouched, props.api]);

  function resetForm(): void {
    setProjectName('');
    setProjectPath('');
    setPathTouched(false);
    setPrompt('');
  }

  async function submitProject(): Promise<void> {
    const cleanName = projectName.trim();
    const cleanPath = projectPath.trim();
    if (!cleanName) {
      setError('Proje adı gir.');
      return;
    }
    if (!cleanPath) {
      setError('Klasör yolu boş olamaz.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = unwrapResult(
        await props.api.call('projects.createProject', {
          type: 'local',
          name: cleanName,
          path: cleanPath,
          initGitRepository: initGit,
        })
      ) as { id?: string; name?: string; repositoryWorkspaceId?: string | null };

      const newProjectId = created?.id;
      const newProjectName = created?.name || cleanName;
      if (!newProjectId) {
        throw new Error('Proje kimliği alınamadı.');
      }

      if (startWithAgent) {
        const cleanPrompt = prompt.trim();
        const title = cleanPrompt ? cleanPrompt.slice(0, 48) : `${newProjectName} kurulumu`;
        const taskId = newUuid();
        const conversationId = newUuid();
        try {
          unwrapResult(
            await props.api.call('tasks.createTask', {
              id: taskId,
              projectId: newProjectId,
              taskConfig: {
                version: '1',
                name: title,
                initialConversation: {
                  id: conversationId,
                  provider,
                  title,
                  type: 'acp',
                  ...(cleanPrompt ? { initialPrompt: cleanPrompt } : {}),
                },
              },
              workspaceConfig: {
                version: '2',
                git: { kind: 'none' },
                workspace: created.repositoryWorkspaceId
                  ? { kind: 'repository-instance', workspaceId: created.repositoryWorkspaceId }
                  : { kind: 'new-worktree' },
              },
            })
          );
          try {
            localStorage.setItem(LAST_AGENT_KEY, provider);
          } catch {
            // yoksay
          }
          resetForm();
          props.onCreated({
            name: 'chat',
            conversationId,
            title,
            providerId: provider,
            projectId: newProjectId,
            projectName: newProjectName,
            taskId,
            taskName: title,
          });
          return;
        } catch {
          // Proje oluşturuldu ama görev açılamadıysa doğrudan proje sayfasına git.
        }
      }

      resetForm();
      props.onCreated({
        name: 'tasks',
        projectId: newProjectId,
        projectName: newProjectName,
      });
    } catch (cause) {
      setError(describeCallError(cause));
      setBusy(false);
    }
  }

  const canSubmit = !busy && projectName.trim() !== '' && projectPath.trim() !== '';

  return (
    <Sheet
      open={props.open}
      onClose={() => {
        if (!busy) props.onClose();
      }}
      title="Yeni proje"
      subtitle="Bilgisayarında yeni bir klasör açılır"
      className="cp-sheet"
      footer={
        <Button
          variant="primary"
          size="lg"
          block
          busy={busy}
          disabled={!canSubmit}
          leading={startWithAgent ? <SparklesIcon size={18} /> : <FolderPlusIcon size={18} />}
          onClick={() => void submitProject()}
        >
          {busy
            ? 'Oluşturuluyor…'
            : startWithAgent
              ? `Oluştur ve ${providerDisplayName(provider, props.agentNames)} ile başla`
              : 'Projeyi oluştur'}
        </Button>
      }
    >
      <div className="cp-form">
        <label htmlFor="new-proj-name" className="sv-label">
          Proje adı
        </label>
        <input
          id="new-proj-name"
          type="text"
          className="sv-field"
          value={projectName}
          placeholder="Örn. yeni-mobil-uygulama"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setProjectName(e.target.value)}
        />

        <label htmlFor="new-proj-path" className="sv-label cp-label">
          Klasör
        </label>
        <input
          id="new-proj-path"
          type="text"
          className="sv-field mono cp-path"
          value={projectPath}
          placeholder="Ada göre otomatik önerilir"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setPathTouched(true);
            setProjectPath(e.target.value);
          }}
        />

        <div className="sv-list cp-toggles">
          <SwitchRow
            checked={initGit}
            leading={<GitBranchIcon size={20} />}
            label="Git deposu başlat"
            description="Klasörde git init çalıştırılır"
            onChange={setInitGit}
          />
          <SwitchRow
            checked={startWithAgent}
            leading={<SparklesIcon size={20} />}
            label="Hemen bir ajanla başla"
            description="Proje açılınca ilk sohbet başlar"
            onChange={setStartWithAgent}
          />
        </div>

        {startWithAgent ? (
          <>
            <p className="sv-label cp-label">Ajan</p>
            <div className="sv-chip-bar cp-chips" role="radiogroup" aria-label="Ajan">
              {CORE_USAGE_PROVIDERS.map((id) => {
                const rem = primaryRemainingPercent(props.usage[id]);
                return (
                  <Chip
                    key={id}
                    selected={provider === id}
                    onClick={() => setProvider(id)}
                    leading={<ProviderAvatar providerId={id} size="sm" names={props.agentNames} />}
                    trailing={
                      rem !== null ? (
                        <span className={`cp-quota is-${quotaTone(rem)}`}>%{rem}</span>
                      ) : null
                    }
                  >
                    {providerDisplayName(id, props.agentNames)}
                  </Chip>
                );
              })}
            </div>
            <label htmlFor="new-proj-prompt" className="sv-label cp-label">
              İlk mesaj (isteğe bağlı)
            </label>
            <textarea
              id="new-proj-prompt"
              className="sv-field cp-prompt"
              rows={3}
              value={prompt}
              placeholder="Örn. Next.js + Tailwind ile temiz bir başlangıç kur"
              onChange={(e) => setPrompt(e.target.value)}
            />
          </>
        ) : null}

        <ErrorNote message={error} />
      </div>
    </Sheet>
  );
}
