import { useMemo, useState } from 'react';
import { compactTime, conversationStatus } from '@/core/inbox';
import type { ConversationView, ProjectView, SessionSummaryView } from '@/core/mappers';
import { isFreeChatProjectId, type RemoteApi } from '@/core/wire-client';
import { AtlasSheet } from '../AtlasSheet';
import { ErrorNote, Loading } from '../components';
import type { CreateMode } from '../CreateModal';
import {
  BookOpenIcon,
  FolderIcon,
  FolderPlusIcon,
  MessageSquareIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
  XIcon,
} from '../icons';
import { Button, EmptyState, IconButton, Row, Sheet, TopBar, useScrolled } from '../kit';
import type { Route } from '../router';

/** Bu sayıdan fazla proje varsa arama kutusu gösterilir. */
const SEARCH_THRESHOLD = 8;

/** Ev dizinini `~` ile kısaltır: /Users/demo/Developer/x → ~/Developer/x */
export function compactPath(fullPath: string): string {
  if (!fullPath) return '';
  return fullPath.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

type ProjectStat = { chats: number; working: number; lastAt: number };

const EMPTY_STAT: ProjectStat = { chats: 0, working: 0, lastAt: 0 };

export function ProjectsScreen(props: {
  api?: RemoteApi;
  projects: ProjectView[];
  loading: boolean;
  error: string | null;
  conversations: ConversationView[];
  sessions: Record<string, SessionSummaryView>;
  /** Eski kenar çubuğu menüsü; artık çizilmez (alt sekme çubuğu var). */
  onOpenMenu?: () => void;
  onOpenCreate: (mode: CreateMode, projectId?: string) => void;
  onQuickStartChat: (projectId: string) => void;
  push: (route: Route) => void;
}) {
  const [search, setSearch] = useState('');
  const [actionsFor, setActionsFor] = useState<ProjectView | null>(null);
  const [atlasOpen, setAtlasOpen] = useState(false);
  const { scrolled, onScroll } = useScrolled();
  const q = search.trim().toLocaleLowerCase('tr');

  const statsByProject = useMemo(() => {
    const map = new Map<string, ProjectStat>();
    for (const c of props.conversations) {
      const cur = map.get(c.projectId) ?? { ...EMPTY_STAT };
      if (c.chatCapable) cur.chats += 1;
      const status = conversationStatus(c, props.sessions[c.id]);
      if (status === 'working') cur.working += 1;
      const at = c.lastInteractedAt ? Date.parse(c.lastInteractedAt) : 0;
      if (Number.isFinite(at) && at > cur.lastAt) cur.lastAt = at;
      map.set(c.projectId, cur);
    }
    return map;
  }, [props.conversations, props.sessions]);

  const freeProject = props.projects.find((p) => isFreeChatProjectId(p.id)) ?? null;
  const freeStat = freeProject ? (statsByProject.get(freeProject.id) ?? EMPTY_STAT) : EMPTY_STAT;

  const visibleProjects = useMemo(
    () => props.projects.filter((p) => !isFreeChatProjectId(p.id)),
    [props.projects]
  );

  // Sıra: çalışan → son kullanılan → ada göre.
  const filtered = useMemo(() => {
    const base = !q
      ? visibleProjects
      : visibleProjects.filter(
          (p) =>
            p.name.toLocaleLowerCase('tr').includes(q) || p.path.toLocaleLowerCase('tr').includes(q)
        );
    return base.slice().sort((a, b) => {
      const sa = statsByProject.get(a.id) ?? EMPTY_STAT;
      const sb = statsByProject.get(b.id) ?? EMPTY_STAT;
      if (sa.working !== sb.working) return sb.working - sa.working;
      if (sa.lastAt !== sb.lastAt) return sb.lastAt - sa.lastAt;
      return a.name.localeCompare(b.name, 'tr');
    });
  }, [visibleProjects, statsByProject, q]);

  const openProject = (project: ProjectView) =>
    props.push({ name: 'tasks', projectId: project.id, projectName: project.name });

  const showSearch = visibleProjects.length > SEARCH_THRESHOLD;
  const emptyAll = !props.loading && visibleProjects.length === 0;

  return (
    <main className="sv-screen pj-screen">
      <TopBar
        large
        scrolled={scrolled}
        title="Projeler"
        subtitle={visibleProjects.length > 0 ? `${visibleProjects.length} proje` : undefined}
        trailing={
          <>
            {props.api ? (
              <IconButton label="Atlas Hafızası" onClick={() => setAtlasOpen(true)}>
                <BookOpenIcon size={20} />
              </IconButton>
            ) : null}
            <IconButton label="Yeni proje" onClick={() => props.onOpenCreate('project')}>
              <FolderPlusIcon size={21} />
            </IconButton>
          </>
        }
      />

      <div className="sv-scroll pj-scroll" onScroll={onScroll}>
        {showSearch ? (
          <div className="sv-search pj-search">
            <SearchIcon size={17} />
            <input
              type="search"
              value={search}
              placeholder="Proje ya da klasör ara"
              aria-label="Projelerde ara"
              onChange={(e) => setSearch(e.target.value)}
            />
            {search ? (
              <IconButton label="Aramayı temizle" onClick={() => setSearch('')}>
                <XIcon size={17} />
              </IconButton>
            ) : null}
          </div>
        ) : null}

        <ErrorNote message={props.error} />
        {props.loading && visibleProjects.length === 0 ? (
          <Loading label="Projeler yükleniyor…" />
        ) : null}

        {freeProject && !q && freeStat.chats > 0 ? (
          <div className="sv-list pj-list">
            <Row
              className="pj-row"
              onClick={() => openProject({ ...freeProject, name: 'Serbest sohbetler' })}
              leading={
                <span className="pj-tile is-free">
                  <SparklesIcon size={19} />
                </span>
              }
              title="Serbest sohbetler"
              subtitle={`Projeye bağlı olmayan · ${freeStat.chats} sohbet`}
              trailing={<ProjectTrailing stat={freeStat} />}
              chevron
            />
          </div>
        ) : null}

        {emptyAll ? (
          <EmptyState
            icon={<FolderIcon size={34} />}
            title="Henüz proje yok"
            action={
              <Button
                variant="primary"
                leading={<FolderPlusIcon size={17} />}
                onClick={() => props.onOpenCreate('project')}
              >
                Yeni proje
              </Button>
            }
          >
            Bilgisayarındaki bir klasörü proje yap; ajanlar orada çalışsın.
          </EmptyState>
        ) : null}

        {!props.loading && q && filtered.length === 0 ? (
          <EmptyState icon={<SearchIcon size={30} />} title="Eşleşen proje yok">
            “{search.trim()}” için sonuç bulunamadı.
          </EmptyState>
        ) : null}

        {filtered.length > 0 ? (
          <div className="sv-list pj-list">
            {filtered.map((project) => {
              const stat = statsByProject.get(project.id) ?? EMPTY_STAT;
              const path = compactPath(project.path);
              return (
                <Row
                  key={project.id}
                  className="pj-row"
                  ariaLabel={`${project.name}${stat.working ? ', çalışıyor' : ''}`}
                  onClick={() => openProject(project)}
                  onLongPress={() => setActionsFor(project)}
                  leading={
                    <span className={`pj-tile${project.remote ? ' is-remote' : ''}`}>
                      {project.remote ? <ServerIcon size={19} /> : <FolderIcon size={19} />}
                      {stat.working > 0 ? (
                        <span className="pj-tile-dot is-working" aria-hidden="true" />
                      ) : null}
                    </span>
                  }
                  title={project.name}
                  subtitle={
                    <>
                      <span className="pj-path">
                        {project.remote ? `SSH · ${path || 'uzak makine'}` : path}
                      </span>
                      {stat.chats > 0 ? (
                        <>
                          <span className="pj-sep">·</span>
                          <span className="pj-count">{stat.chats} sohbet</span>
                        </>
                      ) : null}
                    </>
                  }
                  trailing={<ProjectTrailing stat={stat} />}
                  chevron
                />
              );
            })}
          </div>
        ) : null}

        {filtered.length > 0 ? (
          <p className="pj-hint">Hızlı işlemler için projeye basılı tut.</p>
        ) : null}
      </div>

      <Sheet
        open={actionsFor !== null}
        onClose={() => setActionsFor(null)}
        title={actionsFor?.name}
        subtitle={actionsFor ? compactPath(actionsFor.path) : undefined}
      >
        <div className="sv-list pj-actions">
          <Row
            leading={<SparklesIcon size={20} />}
            title="Bu projede yeni sohbet"
            tone="accent"
            onClick={() => {
              const project = actionsFor;
              setActionsFor(null);
              if (project) props.onQuickStartChat(project.id);
            }}
          />
          <Row
            leading={<MessageSquareIcon size={20} />}
            title="Sohbetleri göster"
            onClick={() => {
              const project = actionsFor;
              setActionsFor(null);
              if (project) openProject(project);
            }}
          />
        </div>
      </Sheet>
      {props.api ? (
        <AtlasSheet open={atlasOpen} onClose={() => setAtlasOpen(false)} api={props.api} />
      ) : null}
    </main>
  );
}

function ProjectTrailing(props: { stat: ProjectStat }) {
  const { stat } = props;
  if (stat.working > 0) {
    return (
      <span className="pj-badge is-working">
        <span className="sv-status-dot is-working" />
        {stat.working}
      </span>
    );
  }
  return stat.lastAt ? <span className="pj-time">{compactTime(stat.lastAt)}</span> : null;
}
