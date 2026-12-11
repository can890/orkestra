import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_REMOTE_CATALOG, type RemoteCatalogAgent } from '@/core/agent-team';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, providerDisplayName } from './components';
import { ShieldAlertIcon } from './icons';
import { Button, Chip, Sheet } from './kit';

export type RemoteAgentCatalogItem = RemoteCatalogAgent;

type MobileReviewScope = 'uncommitted' | 'branch';
type MobileReviewFocus = 'bugs' | 'security' | 'performance' | 'simplification' | 'tests';

const SCOPE_ITEMS: readonly { id: MobileReviewScope; label: string }[] = [
  { id: 'uncommitted', label: 'Commit edilmemiş değişiklikler' },
  { id: 'branch', label: 'Dal farkı' },
];

const FOCUS_ITEMS: readonly { id: MobileReviewFocus; label: string; promptLine: string }[] = [
  {
    id: 'bugs',
    label: 'Hatalar',
    promptLine:
      'Bugs & Correctness: logic errors, unhandled edge cases, broken contracts or invariants, race conditions, error handling, resource leaks, and regressions.',
  },
  {
    id: 'security',
    label: 'Güvenlik',
    promptLine:
      'Security: injection (shell, SQL, path traversal), unsafe input handling, secrets or credentials in code/logs, missing authorization, and data exposure.',
  },
  {
    id: 'performance',
    label: 'Performans',
    promptLine:
      'Performance: hot-path bottlenecks, unnecessary re-renders or redundant I/O, N+1 patterns, memory leaks, and unbounded loops/allocations.',
  },
  {
    id: 'simplification',
    label: 'Basitlik',
    promptLine:
      'Simplification: unnecessary complexity, duplicated logic, dead code, and places where an existing helper or simpler construct would do.',
  },
  {
    id: 'tests',
    label: 'Testler',
    promptLine:
      'Tests: missing unit/integration tests for changed behavior, fragile assertions, or untested critical error/boundary paths.',
  },
];

const MAX_REVIEW_INSTRUCTIONS_LENGTH = 4000;

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function newUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildMobileReviewTitle(scope: MobileReviewScope): string {
  return scope === 'branch'
    ? 'İnceleme: dal ↔ temel'
    : 'İnceleme: commit edilmemiş değişiklikler';
}

/**
 * Masaüstü `review-prompt.ts` ile uyumlu, kendi içinde yeterli salt-okunur inceleme istemi üretir.
 * Uzak erişim `sendPrompt` şemasında `hiddenContext` kapalı olduğu için tam protokol istem metninde taşınır.
 */
function buildMobileReviewPromptText(params: {
  scope: MobileReviewScope;
  focus: readonly MobileReviewFocus[];
  instructions: string;
}): string {
  const activeFocus =
    params.focus.length > 0
      ? FOCUS_ITEMS.filter((item) => params.focus.includes(item.id))
      : FOCUS_ITEMS;

  const commands =
    params.scope === 'uncommitted'
      ? ['git status --short', 'git diff HEAD', 'git ls-files --others --exclude-standard']
      : [
          'git symbolic-ref --short refs/remotes/origin/HEAD',
          'git log --oneline <base>..HEAD',
          'git diff --stat <base>...HEAD',
          'git diff <base>...HEAD',
        ];

  const scopeDesc =
    params.scope === 'uncommitted'
      ? 'All uncommitted changes in the working tree: staged and unstaged modifications to tracked files, plus new untracked files.'
      : 'All commits on the current branch that are not on the repository default branch (the diff from their merge base to HEAD). Uncommitted changes are out of scope.';

  const trimmedInstructions = params.instructions.trim().slice(0, MAX_REVIEW_INSTRUCTIONS_LENGTH);

  const sections: string[] = [
    [
      'You are acting as an independent code reviewer for changes in this Git worktree (your current working directory).',
      'This is a read-only review: do NOT edit, create, or delete files, and do NOT stage, commit, stash, reset, checkout, or run any command that changes the repository or its working tree.',
    ].join('\n'),
    [
      '## What to review',
      `Scope: ${scopeDesc}`,
      '',
      'Obtain the changes with:',
      ...commands.map((cmd) => `    ${cmd}`),
      ...(params.scope === 'uncommitted'
        ? [
            '',
            'Read the full contents of any new untracked files listed above. If the repository has no commits yet, use `git diff --cached` and `git diff` instead of `git diff HEAD`.',
          ]
        : [
            '',
            'Replace <base> with the default branch reported by the first command (for example `origin/main`); if it fails, use `origin/main`, `origin/master`, `main`, or `master`, whichever exists.',
          ]),
      '',
      'Read the surrounding code as needed (callers, callees, tests, types) to judge the changes. Review only the changes in scope; mention a pre-existing problem only if the change introduces, exposes, or worsens it.',
    ].join('\n'),
    ['## Focus', ...activeFocus.map((item) => `- ${item.promptLine}`)].join('\n'),
  ];

  if (trimmedInstructions) {
    sections.push(['## Additional instructions from the user', trimmedInstructions].join('\n'));
  }

  sections.push(
    [
      '## Output format (strict)',
      'When your investigation is complete, end your reply with exactly the structure below so it can be parsed automatically. Write one block per finding, ordered from most to least severe:',
      '',
      'FINDING 1',
      'Severity: critical | high | medium | low',
      'Location: relative/path/to/file.ext:LINE',
      'Summary: <one sentence describing the problem>',
      'Failure scenario: <concrete inputs or conditions and what goes wrong>',
      'Suggested fix: <the specific change to make>',
      '',
      'If there are no findings, write this single line instead of the blocks:',
      'NO FINDINGS',
      '',
      'Then finish with:',
      'VERDICT: approve | comment | request-changes',
      'Rationale: <one or two sentences>',
    ].join('\n')
  );

  return sections.join('\n\n');
}

export function CodeReviewSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  projectId: string;
  taskId: string;
  currentProviderId?: string | null;
  catalog: RemoteAgentCatalogItem[];
  agentNames: Record<string, string>;
  onStarted: (conversationId: string, providerId: string, title: string) => void;
}) {
  const candidates = useMemo<RemoteAgentCatalogItem[]>(() => {
    const installedAcp = props.catalog.filter((agent) => agent.installed && agent.supportsAcp);
    if (installedAcp.length > 0) return installedAcp;
    const anyAcp = props.catalog.filter((agent) => agent.supportsAcp);
    if (anyAcp.length > 0) return anyAcp;
    return [...DEFAULT_REMOTE_CATALOG];
  }, [props.catalog]);

  const preferredReviewerId = useMemo(() => {
    const current = props.currentProviderId?.trim() || null;
    const different = candidates.find((agent) => agent.id !== current);
    return different?.id ?? candidates[0]?.id ?? '';
  }, [candidates, props.currentProviderId]);

  const [providerId, setProviderId] = useState(preferredReviewerId);
  const [modelId, setModelId] = useState<string>('');
  const [scope, setScope] = useState<MobileReviewScope>('uncommitted');
  const [focus, setFocus] = useState<MobileReviewFocus[]>(['bugs', 'security', 'simplification']);
  const [instructions, setInstructions] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setProviderId(preferredReviewerId);
    setModelId('');
    setError(null);
    setSubmitting(false);
  }, [props.open, preferredReviewerId]);

  const selectedAgent = useMemo(
    () => candidates.find((agent) => agent.id === providerId) ?? candidates[0] ?? null,
    [candidates, providerId]
  );

  const sameAsMain =
    Boolean(props.currentProviderId) &&
    Boolean(selectedAgent?.id) &&
    selectedAgent?.id === props.currentProviderId;

  function toggleFocus(id: MobileReviewFocus): void {
    setFocus((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((item) => item !== id) : prev;
      }
      return [...prev, id];
    });
  }

  async function handleStart(): Promise<void> {
    if (!selectedAgent || submitting) return;
    triggerHaptic('medium');
    setSubmitting(true);
    setError(null);

    const conversationId = newUuid();
    const title = buildMobileReviewTitle(scope);
    const promptText = buildMobileReviewPromptText({ scope, focus, instructions });

    try {
      unwrapResult(
        await callRemote(props.api, 'conversations.createConversation', {
          id: conversationId,
          projectId: props.projectId,
          taskId: props.taskId,
          provider: selectedAgent.id,
          title,
          type: 'acp',
        })
      );

      if (modelId) {
        try {
          unwrapResult(
            await callRemote(props.api, 'conversations.acp.setOption', {
              conversationId,
              key: 'model',
              value: modelId,
            })
          );
        } catch {
          // Oturum henüz bağlanmadıysa attach sonrası tekrar dene.
        }
      }

      unwrapResult(
        await callRemote(props.api, 'conversations.acp.attach', {
          conversationId,
        })
      );

      if (modelId) {
        try {
          unwrapResult(
            await callRemote(props.api, 'conversations.acp.setOption', {
              conversationId,
              key: 'model',
              value: modelId,
            })
          );
        } catch {
          // Model değiştirme desteklenmiyorsa varsayılan modelle devam et.
        }
      }

      unwrapResult(
        await callRemote(props.api, 'conversations.acp.sendPrompt', {
          conversationId,
          promptId: newUuid(),
          prompt: { text: promptText },
        })
      );

      props.onStarted(conversationId, selectedAgent.id, title);
      props.onClose();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title="Bağımsız Kod İncelemesi"
      subtitle="Farklı bir ajanla salt-okunur hata ve güvenlik denetimi başlat"
      footer={
        <Button
          variant="primary"
          size="lg"
          block
          busy={submitting}
          disabled={!selectedAgent}
          leading={<ShieldAlertIcon size={18} />}
          onClick={() => void handleStart()}
        >
          {submitting
            ? 'İnceleme başlatılıyor…'
            : `${providerDisplayName(selectedAgent?.id ?? '', props.agentNames)} ile İncelemeyi Başlat`}
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingBottom: 8 }}>
        <ErrorNote message={error} />

        <div>
          <span className="sv-label">İnceleyici ajan</span>
          <div className="sv-chip-bar" role="radiogroup" aria-label="İnceleyici ajan">
            {candidates.map((agent) => (
              <Chip
                key={agent.id}
                selected={selectedAgent?.id === agent.id}
                onClick={() => {
                  setProviderId(agent.id);
                  setModelId('');
                }}
              >
                {providerDisplayName(agent.id, props.agentNames) || agent.name}
              </Chip>
            ))}
          </div>
          {sameAsMain ? (
            <p
              role="note"
              style={{
                margin: '6px 4px 0',
                fontSize: '12.5px',
                color: 'var(--sv-warn)',
                lineHeight: 1.4,
              }}
            >
              Ana sohbetle aynı ajan seçili; bağımsız bir göz için farklı bir ajan seçebilirsin.
            </p>
          ) : null}
        </div>

        {selectedAgent && selectedAgent.models.length > 0 ? (
          <div>
            <span className="sv-label">Model</span>
            <select
              className="sv-field"
              aria-label="İnceleyici model"
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
            >
              <option value="">Varsayılan model</option>
              {selectedAgent.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div>
          <span className="sv-label">İnceleme kapsamı</span>
          <div className="sv-chip-bar" role="radiogroup" aria-label="İnceleme kapsamı">
            {SCOPE_ITEMS.map((item) => (
              <Chip key={item.id} selected={scope === item.id} onClick={() => setScope(item.id)}>
                {item.label}
              </Chip>
            ))}
          </div>
        </div>

        <div>
          <span className="sv-label">Odak alanları</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {FOCUS_ITEMS.map((item) => (
              <Chip
                key={item.id}
                selected={focus.includes(item.id)}
                onClick={() => toggleFocus(item.id)}
              >
                {item.label}
              </Chip>
            ))}
          </div>
        </div>

        <div>
          <span className="sv-label">Ek talimat (isteğe bağlı)</span>
          <textarea
            className="sv-field"
            rows={3}
            maxLength={MAX_REVIEW_INSTRUCTIONS_LENGTH}
            value={instructions}
            placeholder="Örn: Yetki kontrollerine, hata yollarına veya mobil performans etkisine özellikle bak…"
            onChange={(event) => setInstructions(event.target.value)}
          />
        </div>
      </div>
    </Sheet>
  );
}
