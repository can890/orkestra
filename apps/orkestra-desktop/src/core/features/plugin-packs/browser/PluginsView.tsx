import { LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { PageLayout } from '@orkestra/ui/react/patterns';
import {
  Badge,
  Button,
  Dialog,
  Input,
  SearchInput,
  Spinner,
  toast,
} from '@orkestra/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  FileText,
  Globe,
  Plus,
  RefreshCw,
  ScrollText,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAgentInstallationStatuses } from '@core/features/agents/api/browser/use-agent-installation-statuses';
import {
  FEATURED_MARKETPLACES,
  type Marketplace,
  type PluginPreview,
  type PluginSourceKind,
} from '@core/features/plugin-packs/api/schemas';
import { getPluginPacksClient } from './client';

const STATE_KEY = ['plugin-packs', 'state'] as const;

function unwrap<T>(
  result: { success: true; data: T } | { success: false; error: { message: string } }
): T {
  if (result.success) return result.data;
  throw new Error(result.error.message);
}

function sourceKindLabel(kind?: PluginSourceKind): string | null {
  switch (kind) {
    case 'local':
      return 'Yerel';
    case 'github':
      return 'GitHub';
    case 'url':
      return 'Git URL';
    case 'git-subdir':
      return 'Alt Dizin';
    default:
      return null;
  }
}

function formatEnvPlaceholder(placeholder: string): string {
  return placeholder.replace(/^\$\{|\}$/g, '');
}

function matchFeaturedMarketplace(
  marketplaces: readonly Marketplace[],
  featuredSource: string
): Marketplace | undefined {
  const normalized = featuredSource.trim().toLowerCase();
  const expectedGitHubUrl = `https://github.com/${normalized}.git`;
  return marketplaces.find((marketplace) => {
    const label = marketplace.label.trim().toLowerCase();
    const url = marketplace.url.trim().toLowerCase();
    return (
      label === normalized ||
      label === `github.com/${normalized}` ||
      url === expectedGitHubUrl ||
      url === `https://github.com/${normalized}`
    );
  });
}

export function PluginsView() {
  const queryClient = useQueryClient();
  const [source, setSource] = useState('');
  const [selectedMarketplaceId, setSelectedMarketplaceId] = useState<string | null>(null);
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const { data: agentStatuses } = useAgentInstallationStatuses(LOCAL_HOST_REF);
  const providers = useMemo(
    () => (agentStatuses ?? []).filter((s) => s.status === 'available').map((s) => s.id),
    [agentStatuses]
  );

  const state = useQuery({
    queryKey: STATE_KEY,
    queryFn: async () => unwrap(await (await getPluginPacksClient()).state(undefined)),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['plugin-packs'] });
  const onError = (error: Error) => toast.error('İşlem başarısız', { description: error.message });

  const addMarketplace = useMutation({
    mutationFn: async (targetSource: string) =>
      unwrap(await (await getPluginPacksClient()).addMarketplace({ source: targetSource })),
    onSuccess: (added, targetSource) => {
      if (targetSource === source) setSource('');
      setSelectedMarketplaceId(added.id);
      toast.success(`${added.name} eklendi`);
      void refresh();
    },
    onError,
  });
  const removeMarketplace = useMutation({
    mutationFn: async (id: string) =>
      unwrap(await (await getPluginPacksClient()).removeMarketplace({ id })),
    onSuccess: (_, removedId) => {
      if (selectedMarketplaceId === removedId) setSelectedMarketplaceId(null);
      toast.success('Marketplace kaldırıldı');
      void refresh();
    },
    onError,
  });
  const refreshMarketplace = useMutation({
    mutationFn: async (marketplaceId: string) =>
      unwrap(await (await getPluginPacksClient()).refreshMarketplace({ marketplaceId })),
    onSuccess: (detail) => {
      toast.success(`${detail.marketplace.name} yenilendi`, {
        description: `${detail.plugins.length} eklenti güncellendi`,
      });
      void refresh();
    },
    onError,
  });
  const previewPlugin = useMutation({
    mutationFn: async (input: { marketplaceId: string; plugin: string }) =>
      unwrap(
        await (await getPluginPacksClient()).previewPlugin({ host: LOCAL_HOST_REF, ...input })
      ),
    onSuccess: setPreview,
    onError,
  });
  const installPlugin = useMutation({
    mutationFn: async (input: {
      preview: PluginPreview;
      conflictStrategy?: 'abort' | 'skip' | 'overwrite';
    }) =>
      unwrap(
        await (
          await getPluginPacksClient()
        ).installPlugin({
          host: LOCAL_HOST_REF,
          marketplaceId: input.preview.marketplaceId,
          plugin: input.preview.plugin,
          digest: input.preview.digest,
          providers,
          conflictStrategy: input.conflictStrategy,
        })
      ),
    onSuccess: (_, input) => {
      toast.success(`${input.preview.displayName ?? input.preview.plugin} kuruldu`);
      setPreview(null);
      void refresh();
    },
    onError,
  });
  const uninstallPlugin = useMutation({
    mutationFn: async (input: { marketplaceId: string; plugin: string }) =>
      unwrap(
        await (await getPluginPacksClient()).uninstallPlugin({ host: LOCAL_HOST_REF, ...input })
      ),
    onSuccess: (result) => {
      toast.success('Eklenti kaldırıldı', {
        description: result.kept.length
          ? `Korunanlar: ${result.kept.join(', ')}`
          : `${result.removed.length} öğe silindi`,
      });
      void refresh();
    },
    onError,
  });

  const marketplaces = useMemo(() => state.data?.marketplaces ?? [], [state.data?.marketplaces]);
  const activeMarketplace = useMemo(
    () => marketplaces.find((m) => m.id === selectedMarketplaceId) ?? marketplaces[0] ?? null,
    [marketplaces, selectedMarketplaceId]
  );

  return (
    <div className="flex flex-col text-foreground">
      <PageLayout.Header
        sticky
        title="Eklentiler"
        description="Resmi ve topluluk eklenti paketlerini (Beceriler, MCP sunucuları ve Kurallar) marketplace'ten kurun"
      />
      <div className="flex flex-col gap-6 p-4">
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center gap-1.5">
            <Sparkles className="text-muted-foreground h-3.5 w-3.5" />
            <h3 className="text-muted-foreground text-xs font-medium uppercase">
              Önerilen Resmi Mağazalar
            </h3>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {FEATURED_MARKETPLACES.map((item) => {
              const matched = matchFeaturedMarketplace(marketplaces, item.source);
              const isSelected = Boolean(matched && activeMarketplace?.id === matched.id);
              const isAddingThis =
                addMarketplace.isPending && addMarketplace.variables === item.source;
              return (
                <div
                  key={item.source}
                  className={`flex items-start justify-between gap-3 rounded-lg border p-3 transition-colors ${
                    isSelected
                      ? 'bg-muted/60 border-border'
                      : 'bg-muted/20 hover:bg-muted/40 border-border'
                  }`}
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{item.name}</span>
                      <Badge variant="outline" tone="neutral">
                        {item.source}
                      </Badge>
                    </div>
                    <p className="text-muted-foreground text-xs leading-relaxed">
                      {item.description}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {matched ? (
                      <>
                        <Badge variant="soft" tone="success">
                          <Check className="mr-1 h-3 w-3" />
                          Eklendi
                        </Badge>
                        <Button
                          size="sm"
                          variant={isSelected ? 'secondary' : 'ghost'}
                          disabled={isSelected}
                          onClick={() => setSelectedMarketplaceId(matched.id)}
                        >
                          {isSelected ? 'Seçili' : 'Seç'}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={addMarketplace.isPending}
                        onClick={() => addMarketplace.mutate(item.source)}
                      >
                        {isAddingThis ? <Spinner size="sm" /> : <Plus className="h-3.5 w-3.5" />}
                        Ekle
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (source.trim()) addMarketplace.mutate(source.trim());
            }}
          >
            <Input
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder="owner/repo ya da https://… git adresi"
              aria-label="Marketplace kaynağı"
            />
            <Button
              variant="primary"
              type="submit"
              disabled={addMarketplace.isPending || !source.trim()}
            >
              {addMarketplace.isPending && addMarketplace.variables === source.trim() ? (
                <Spinner size="sm" />
              ) : null}
              Marketplace ekle
            </Button>
          </form>
          <p className="text-muted-foreground text-xs">
            Yalnızca https git adresleri kabul edilir. Depolar sığ klonlanır; eklentideki hiçbir
            script ya da hook çalıştırılmaz. Kurmadan önce eklenecekler önizlemede gösterilir.
          </p>
        </section>

        {state.isLoading ? <Spinner size="sm" /> : null}

        {marketplaces.length > 0 ? (
          <div className="flex flex-col gap-4">
            {marketplaces.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-border pb-3">
                {marketplaces.map((marketplace) => {
                  const selected = activeMarketplace?.id === marketplace.id;
                  return (
                    <button
                      key={marketplace.id}
                      type="button"
                      onClick={() => setSelectedMarketplaceId(marketplace.id)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                        selected
                          ? 'bg-muted/70 border-border text-foreground'
                          : 'bg-muted/20 text-muted-foreground hover:bg-muted/40 border-transparent hover:text-foreground'
                      }`}
                    >
                      <span>{marketplace.name}</span>
                      <span className="text-[11px] opacity-75">{marketplace.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {activeMarketplace ? (
              <MarketplaceSection
                key={activeMarketplace.id}
                marketplace={activeMarketplace}
                installs={state.data?.installs ?? []}
                refreshing={
                  refreshMarketplace.isPending &&
                  refreshMarketplace.variables === activeMarketplace.id
                }
                previewingPlugin={
                  previewPlugin.isPending &&
                  previewPlugin.variables?.marketplaceId === activeMarketplace.id
                    ? previewPlugin.variables.plugin
                    : null
                }
                uninstallingPlugin={
                  uninstallPlugin.isPending &&
                  uninstallPlugin.variables?.marketplaceId === activeMarketplace.id
                    ? uninstallPlugin.variables.plugin
                    : null
                }
                onRefresh={() => refreshMarketplace.mutate(activeMarketplace.id)}
                onRemove={() => removeMarketplace.mutate(activeMarketplace.id)}
                onPreview={(plugin) =>
                  previewPlugin.mutate({ marketplaceId: activeMarketplace.id, plugin })
                }
                onUninstall={(plugin) =>
                  uninstallPlugin.mutate({ marketplaceId: activeMarketplace.id, plugin })
                }
              />
            ) : null}
          </div>
        ) : !state.isLoading ? (
          <div className="bg-muted/20 rounded-lg border border-border p-6 text-center">
            <p className="text-muted-foreground text-sm">
              Henüz marketplace eklenmedi. Yukarıdaki önerilen resmi mağazalardan birini tek tıkla
              ekleyebilir ya da kendi git kaynağınızı girebilirsiniz.
            </p>
          </div>
        ) : null}

        <PreviewModal
          preview={preview}
          providers={providers}
          installing={installPlugin.isPending}
          onClose={() => {
            if (!installPlugin.isPending) setPreview(null);
          }}
          onInstall={(conflictStrategy) => {
            if (preview) installPlugin.mutate({ preview, conflictStrategy });
          }}
        />
      </div>
    </div>
  );
}

type Installs = { marketplaceId: string; plugin: string }[];

function MarketplaceSection(props: {
  marketplace: Marketplace;
  installs: Installs;
  refreshing: boolean;
  previewingPlugin: string | null;
  uninstallingPlugin: string | null;
  onRefresh: () => void;
  onRemove: () => void;
  onPreview: (plugin: string) => void;
  onUninstall: (plugin: string) => void;
}) {
  const { marketplace, installs } = props;
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);

  const pluginsQuery = useQuery({
    queryKey: ['plugin-packs', 'plugins', marketplace.id, installs.length],
    queryFn: async () =>
      unwrap(await (await getPluginPacksClient()).listPlugins({ marketplaceId: marketplace.id })),
  });

  const allPlugins = useMemo(() => pluginsQuery.data?.plugins ?? [], [pluginsQuery.data?.plugins]);

  const categories = useMemo(() => {
    const unique = new Set<string>();
    for (const plugin of allPlugins) {
      if (plugin.category) unique.add(plugin.category);
    }
    return [...unique].sort((a, b) => a.localeCompare(b, 'tr'));
  }, [allPlugins]);

  const filteredPlugins = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return allPlugins.filter((plugin) => {
      if (selectedCategory && plugin.category !== selectedCategory) return false;
      if (!needle) return true;
      const haystack = [
        plugin.name,
        plugin.displayName,
        plugin.description,
        plugin.category,
        plugin.externalRef,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [allPlugins, searchQuery, selectedCategory]);

  const hasActiveFilter = Boolean(searchQuery.trim() || selectedCategory);

  return (
    <section className="flex flex-col gap-3">
      <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3.5 py-2.5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{marketplace.name}</h3>
            {!pluginsQuery.isLoading ? (
              <Badge variant="outline" tone="neutral">
                {allPlugins.length} eklenti
              </Badge>
            ) : null}
          </div>
          <span className="text-muted-foreground truncate text-xs">{marketplace.label}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={props.refreshing}
            onClick={props.onRefresh}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${props.refreshing ? 'animate-spin' : ''}`} />
            Yenile
          </Button>
          <Button variant="ghost" size="sm" onClick={props.onRemove}>
            <Trash2 className="h-3.5 w-3.5" />
            Marketplace'i kaldır
          </Button>
        </div>
      </div>

      {allPlugins.length > 0 ? (
        <div className="flex flex-col gap-2">
          <SearchInput
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onClear={() => setSearchQuery('')}
            placeholder="Eklenti adı, açıklama veya kategori ara…"
            aria-label="Eklentilerde ara"
          />
          {categories.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedCategory(null)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                  selectedCategory === null
                    ? 'bg-muted border-border text-foreground'
                    : 'bg-muted/25 text-muted-foreground hover:bg-muted/50 border-transparent hover:text-foreground'
                }`}
              >
                Tümü ({allPlugins.length})
              </button>
              {categories.map((category) => {
                const active = selectedCategory === category;
                return (
                  <button
                    key={category}
                    type="button"
                    onClick={() => setSelectedCategory(active ? null : category)}
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-muted border-border text-foreground'
                        : 'bg-muted/25 text-muted-foreground hover:bg-muted/50 border-transparent hover:text-foreground'
                    }`}
                  >
                    {category}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {pluginsQuery.isLoading ? <Spinner size="sm" /> : null}
      {pluginsQuery.error ? (
        <p className="text-destructive text-xs">{(pluginsQuery.error as Error).message}</p>
      ) : null}

      {!pluginsQuery.isLoading && allPlugins.length > 0 && filteredPlugins.length === 0 ? (
        <div className="bg-muted/20 flex flex-col items-center gap-2 rounded-lg border border-border p-5 text-center">
          <p className="text-muted-foreground text-xs">Filtreyle eşleşen eklenti bulunamadı.</p>
          {hasActiveFilter ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setSearchQuery('');
                setSelectedCategory(null);
              }}
            >
              Filtreleri temizle
            </Button>
          ) : null}
        </div>
      ) : null}

      <ul className="flex flex-col gap-1.5">
        {filteredPlugins.map((plugin) => {
          const kindBadge = sourceKindLabel(plugin.sourceKind);
          const isPreviewing = props.previewingPlugin === plugin.name;
          const isUninstalling = props.uninstallingPlugin === plugin.name;
          return (
            <li
              key={plugin.name}
              className="bg-muted/15 hover:bg-muted/35 flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2.5 transition-colors"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-foreground">
                    {plugin.displayName ?? plugin.name}
                    {plugin.displayName && plugin.displayName !== plugin.name
                      ? ` (${plugin.name})`
                      : ''}
                    {plugin.version ? ` · ${plugin.version}` : ''}
                  </span>
                  {plugin.installed ? (
                    <Badge variant="soft" tone="success">
                      Kurulu
                    </Badge>
                  ) : null}
                  {plugin.category ? (
                    <Badge variant="soft" tone="info">
                      {plugin.category}
                    </Badge>
                  ) : null}
                  {kindBadge ? (
                    <Badge variant="outline" tone="neutral">
                      {kindBadge}
                    </Badge>
                  ) : null}
                </div>
                <span className="text-muted-foreground line-clamp-1 text-xs">
                  {plugin.unavailableReason ?? plugin.description ?? ''}
                </span>
              </div>
              {plugin.installed ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isUninstalling}
                  onClick={() => props.onUninstall(plugin.name)}
                >
                  {isUninstalling ? <Spinner size="sm" /> : null}
                  Kaldır
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={Boolean(plugin.unavailableReason) || isPreviewing}
                  onClick={() => props.onPreview(plugin.name)}
                >
                  {isPreviewing ? <Spinner size="sm" /> : null}
                  İncele ve kur
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PreviewModal(props: {
  preview: PluginPreview | null;
  providers: string[];
  installing: boolean;
  onClose: () => void;
  onInstall: (conflictStrategy?: 'abort' | 'skip' | 'overwrite') => void;
}) {
  const { preview } = props;
  const alreadyInstalled = Boolean(preview?.conflicts.includes('Eklenti zaten kurulu'));
  const itemConflicts = (preview?.conflicts ?? []).filter((c) => c !== 'Eklenti zaten kurulu');
  const hasItemConflicts = !alreadyInstalled && itemConflicts.length > 0;
  const needsProvider = (preview?.mcpServers.length ?? 0) > 0 && props.providers.length === 0;

  return (
    <Dialog.Root
      open={Boolean(preview)}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <Dialog.Content size="lg">
        {preview ? (
          <>
            <Dialog.Header>
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="font-sans text-base tracking-normal text-foreground normal-case">
                  {preview.displayName ?? preview.plugin}
                  {preview.version ? ` · ${preview.version}` : ''} kurulumu
                </Dialog.Title>
                {preview.category ? (
                  <Badge variant="soft" tone="info">
                    {preview.category}
                  </Badge>
                ) : null}
              </div>
              {preview.description ? (
                <Dialog.Description className="text-muted-foreground text-xs">
                  {preview.description}
                </Dialog.Description>
              ) : null}
            </Dialog.Header>

            <Dialog.Body maxHeight="68vh" className="flex flex-col gap-4">
              <Group title={`Beceriler (${preview.skills.length})`}>
                {preview.skills.map((skill) => (
                  <li
                    key={skill.installId}
                    className="bg-muted/25 flex flex-col gap-1 rounded-md border border-border p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <FileText className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
                      <span className="font-medium text-foreground">{skill.installId}</span>
                      {skill.companionFileCount && skill.companionFileCount > 0 ? (
                        <Badge variant="outline" tone="neutral">
                          +{skill.companionFileCount} yan dosya
                        </Badge>
                      ) : null}
                    </div>
                    <span className="text-muted-foreground text-xs">
                      {skill.description || 'Açıklama yok'}
                    </span>
                    {skill.companionFiles && skill.companionFiles.length > 0 ? (
                      <span className="text-muted-foreground text-[11px]">
                        Yan dosyalar: {skill.companionFiles.join(', ')}
                      </span>
                    ) : null}
                  </li>
                ))}
                {preview.skills.length > 0 ? (
                  <li className="text-muted-foreground text-xs">
                    SKILL.md ile birlikte references/, scripts/ ve assets/ altındaki metin yan
                    dosyaları da kaydedilir.
                  </li>
                ) : (
                  <li className="text-muted-foreground text-xs">Bu pakette beceri bulunmuyor.</li>
                )}
              </Group>

              {preview.rules.length > 0 ? (
                <Group title={`Kurallar (${preview.rules.length})`}>
                  {preview.rules.map((rule) => (
                    <li
                      key={rule.relativePath}
                      className="bg-muted/25 flex flex-col gap-1 rounded-md border border-border p-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <ScrollText className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
                        <span className="font-medium text-foreground">{rule.name}</span>
                        <Badge variant="outline" tone="neutral">
                          {rule.relativePath}
                        </Badge>
                      </div>
                      <span className="text-muted-foreground line-clamp-2 text-xs">
                        {rule.content}
                      </span>
                    </li>
                  ))}
                </Group>
              ) : null}

              {preview.commands.length > 0 ? (
                <Group title={`Prompt komutları (${preview.commands.length})`}>
                  {preview.commands.map((command) => (
                    <li
                      key={command.promptId}
                      className="bg-muted/25 rounded-md border border-border px-2.5 py-1.5 text-xs text-foreground"
                    >
                      {command.name}
                    </li>
                  ))}
                </Group>
              ) : null}

              <Group title={`MCP Sunucuları (${preview.mcpServers.length})`}>
                {preview.mcpServers.map((server) => {
                  const isHttp = server.transport === 'http';
                  const endpoint = isHttp ? (server.url ?? server.commandLine) : server.commandLine;
                  const envNames = (server.envPlaceholders ?? []).map(formatEnvPlaceholder);
                  return (
                    <li
                      key={server.name}
                      className="bg-muted/25 flex flex-col gap-1.5 rounded-md border border-border p-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isHttp ? (
                          <Globe className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <Terminal className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
                        )}
                        <span className="font-medium text-foreground">{server.name}</span>
                        <Badge variant="outline" tone={isHttp ? 'info' : 'neutral'}>
                          {isHttp ? 'streamable-http' : 'stdio'}
                        </Badge>
                      </div>
                      <code className="bg-muted/50 rounded border border-border px-2 py-1 text-xs break-all text-foreground">
                        {endpoint}
                      </code>
                      {server.env ? (
                        <code className="text-muted-foreground text-xs break-all">
                          env:{' '}
                          {Object.entries(server.env)
                            .map(([k, v]) => `${k}=${v}`)
                            .join(' ')}
                        </code>
                      ) : null}
                      {server.headers ? (
                        <code className="text-muted-foreground text-xs break-all">
                          başlıklar: {Object.keys(server.headers).join(', ')}
                        </code>
                      ) : null}
                      {envNames.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <Badge variant="soft" tone="warning">
                            <AlertTriangle className="mr-1 h-3 w-3 shrink-0" />
                            Ortam değişkeni gerekir: {envNames.join(', ')}
                          </Badge>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
                {preview.mcpServers.length > 0 ? (
                  <li className="text-warning text-xs">
                    Bu komutlar ve uzak bağlantılar onayınızla ajanlarınızın oturumlarında
                    kullanılacaktır. Yalnızca güvendiğiniz eklentileri kurun.
                  </li>
                ) : (
                  <li className="text-muted-foreground text-xs">
                    Bu pakette MCP sunucusu bulunmuyor.
                  </li>
                )}
              </Group>

              {preview.suggestedPrompts && preview.suggestedPrompts.length > 0 ? (
                <Group title={`Önerilen Başlangıç İstemleri (${preview.suggestedPrompts.length})`}>
                  {preview.suggestedPrompts.map((promptText, index) => (
                    <li
                      key={`${promptText}-${index}`}
                      className="bg-muted/25 flex items-start gap-2 rounded-md border border-border px-2.5 py-2 text-xs text-foreground"
                    >
                      <Sparkles className="text-muted-foreground mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{promptText}</span>
                    </li>
                  ))}
                </Group>
              ) : null}

              {preview.unsupported.length > 0 ? (
                <Group title={`Desteklenmeyenler (${preview.unsupported.length})`}>
                  {preview.unsupported.map((u, index) => (
                    <li
                      key={`${u.kind}-${u.label}-${index}`}
                      className="text-muted-foreground text-xs"
                    >
                      {u.kind === 'hook'
                        ? 'Hook'
                        : u.kind === 'agent'
                          ? 'Alt ajan'
                          : u.kind === 'rule'
                            ? 'Kural'
                            : u.kind}
                      : {u.label}
                      {u.detail ? ` — ${u.detail}` : ''}
                    </li>
                  ))}
                </Group>
              ) : null}

              {alreadyInstalled ? (
                <p className="bg-muted/30 text-destructive rounded-md border border-border p-2.5 text-xs">
                  Bu eklenti zaten kurulu. Yeniden kurmak için önce mevcut kurulumu kaldırın.
                </p>
              ) : null}
              {hasItemConflicts ? (
                <div className="bg-muted/30 flex flex-col gap-1 rounded-md border border-border p-2.5 text-xs">
                  <p className="font-medium text-foreground">
                    Bu paketteki {itemConflicts.length} öğe zaten sisteminizde kurulu:
                  </p>
                  <p className="text-muted-foreground">{itemConflicts.join(', ')}</p>
                  <p className="text-muted-foreground">
                    Mevcut yeteneklerinizi koruyarak yalnızca yeni bileşenleri (MCP sunucuları,
                    ek beceriler ve kurallar) kurabilir ya da üzerine yazabilirsiniz.
                  </p>
                </div>
              ) : null}
              {needsProvider ? (
                <p className="bg-muted/30 text-destructive rounded-md border border-border p-2.5 text-xs">
                  MCP sunucuları için kurulu bir ajan bulunamadı.
                </p>
              ) : null}
            </Dialog.Body>

            <Dialog.Footer className="flex-wrap gap-2">
              <Button variant="secondary" disabled={props.installing} onClick={props.onClose}>
                Vazgeç
              </Button>
              {hasItemConflicts ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={needsProvider || props.installing}
                    onClick={() => props.onInstall('overwrite')}
                  >
                    {props.installing ? <Spinner size="sm" /> : null}
                    Üzerine yazarak kur
                  </Button>
                  <Button
                    variant="primary"
                    disabled={needsProvider || props.installing}
                    onClick={() => props.onInstall('skip')}
                  >
                    {props.installing ? <Spinner size="sm" /> : null}
                    Mevcutları koruyarak kur
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  disabled={alreadyInstalled || needsProvider || props.installing}
                  onClick={() => props.onInstall('abort')}
                >
                  {props.installing ? <Spinner size="sm" /> : null}
                  Onayla ve kur
                </Button>
              )}
            </Dialog.Footer>
          </>
        ) : null}
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Group(props: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-muted-foreground text-xs font-medium uppercase">{props.title}</h4>
      <ul className="flex flex-col gap-1.5 text-sm">{props.children}</ul>
    </div>
  );
}
