import {
  DEFAULT_SETTINGS,
  type AgentProfile,
  type CatalogModel,
  type ConversationMeta,
  type DoctorCheck,
  type Executor,
  type LandSettings,
  type McpStatus,
  type ModelCatalog,
  type ModelUsageEntry,
  type ProviderInfo,
  type ProviderQuotaSnapshot,
  type ServerMessage,
  type TeamRun,
  type WorkflowPreset,
} from '@land/protocol';

export type StoreEvent =
  | 'catalog'
  | 'agents'
  | 'settings'
  | 'mcp'
  | 'teams'
  | 'conversations'
  | 'doctor'
  | 'providers.scan'
  | 'quotas'
  | 'connection';

type AckResult = { ok: boolean; message?: string };
type TaskResultResponse = { ok: boolean; text?: string; error?: string };

const MAX_CACHED_RESULTS = 64;
const DISCONNECTED_MESSAGE = 'Связь прервалась';
const TIMEOUT_MESSAGE = 'Демон не ответил. Проверьте, что офис запущен.';
const SUPERSEDED_MESSAGE = 'Запрос заменён новым';

class AppStore {
  /** The daemon is the only source of models, presets, providers and MCP state: until it answers, lists are empty. */
  catalog: ModelCatalog = { models: [], scannedAt: 0, notes: {} };

  agents: AgentProfile[] = [];
  settings: LandSettings = structuredClone(DEFAULT_SETTINGS);
  providers: ProviderInfo[] = [];
  mcp: McpStatus[] = [];
  quotas: ProviderQuotaSnapshot[] = [];
  teamRuns: TeamRun[] = [];
  teamPresets: WorkflowPreset[] = [];
  online = false;
  connectionState: string = 'connecting';
  connectionDetail?: string;
  private acks = new Map<string, (result: AckResult) => void>();
  private fullResults = new Map<string, string>();
  private resultWaiters = new Map<string, (res: TaskResultResponse) => void>();

  /** Wait for the daemon's answer to a request; a silent daemon counts as a failure. */
  expectAck(requestId: string, timeoutMs = 15_000): Promise<AckResult> {
    return new Promise((resolve) => {
      const existing = this.acks.get(requestId);
      if (existing) {
        this.acks.delete(requestId);
        existing({ ok: false, message: SUPERSEDED_MESSAGE });
      }
      const timer = setTimeout(() => {
        this.acks.delete(requestId);
        resolve({ ok: false, message: TIMEOUT_MESSAGE });
      }, timeoutMs);
      this.acks.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /** Returns true when someone was waiting for this answer. */
  resolveAck(requestId: string, ok: boolean, message?: string): boolean {
    const waiter = this.acks.get(requestId);
    if (!waiter) return false;
    this.acks.delete(requestId);
    waiter({ ok, message });
    return true;
  }

  /** Return a previously fetched full task result when cached. */
  cachedResult(taskId: string): string | undefined {
    return this.fullResults.get(taskId);
  }

  /** Wait for the daemon to return the full text of a task result. */
  expectTaskResult(requestId: string, timeoutMs = 15_000): Promise<TaskResultResponse> {
    return new Promise((resolve) => {
      const existing = this.resultWaiters.get(requestId);
      if (existing) {
        this.resultWaiters.delete(requestId);
        existing({ ok: false, error: SUPERSEDED_MESSAGE });
      }
      const timer = setTimeout(() => {
        this.resultWaiters.delete(requestId);
        resolve({ ok: false, error: TIMEOUT_MESSAGE });
      }, timeoutMs);
      this.resultWaiters.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  /** Cache a successful full result and resolve a pending waiter when present. */
  resolveTaskResult(requestId: string, taskId: string, text?: string, error?: string): boolean {
    if (taskId && text !== undefined && !error) {
      this.cacheFullResult(taskId, text);
    }
    const waiter = this.resultWaiters.get(requestId);
    if (!waiter) return false;
    this.resultWaiters.delete(requestId);
    waiter(error ? { ok: false, error } : { ok: true, text });
    return true;
  }

  private cacheFullResult(taskId: string, text: string): void {
    if (this.fullResults.has(taskId)) {
      this.fullResults.delete(taskId);
    } else if (this.fullResults.size >= MAX_CACHED_RESULTS) {
      const oldestKey = this.fullResults.keys().next().value;
      if (oldestKey !== undefined) this.fullResults.delete(oldestKey);
    }
    this.fullResults.set(taskId, text);
  }

  /** Fail pending daemon requests immediately and clear transient scan state on disconnect. */
  disconnected(): void {
    const pendingAcks = [...this.acks.values()];
    this.acks.clear();
    for (const waiter of pendingAcks) {
      waiter({ ok: false, message: DISCONNECTED_MESSAGE });
    }
    const pendingResults = [...this.resultWaiters.values()];
    this.resultWaiters.clear();
    for (const waiter of pendingResults) {
      waiter({ ok: false, error: DISCONNECTED_MESSAGE });
    }
    if (this.scanning) {
      this.scanning = false;
      this.emit('providers.scan');
    }
  }

  setConnection(online: boolean, state?: string, detail?: string): void {
    this.online = online;
    this.connectionState = state ?? (online ? 'open' : 'closed');
    this.connectionDetail = detail;
    if (!online) {
      this.disconnected();
    }
    this.emit('connection');
  }
  conversationsMeta: ConversationMeta[] = [];
  doctorChecks: DoctorCheck[] = [];
  providerScan?: Omit<Extract<ServerMessage, { type: 'providers.scan' }>, 'type'>;
  scanning = false;

  private listeners: Map<StoreEvent, Set<() => void>> = new Map();

  on(event: StoreEvent, listener: () => void): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(listener);
    return () => this.listeners.get(event)?.delete(listener);
  }

  emit(event: StoreEvent): void {
    const set = this.listeners.get(event);
    if (set) {
      for (const listener of set) {
        try {
          listener();
        } catch (e) {
          console.error(`Error in store listener for ${event}:`, e);
        }
      }
    }
  }

  setCatalog(catalog: ModelCatalog): void {
    this.catalog = catalog;
    this.emit('catalog');
  }

  setAgents(agents: AgentProfile[]): void {
    this.agents = [...agents];
    this.emit('agents');
  }

  setSettings(settings: LandSettings, providers?: ProviderInfo[], mcp?: McpStatus[]): void {
    this.settings = structuredClone(settings);
    if (providers) this.providers = [...providers];
    if (mcp) this.mcp = [...mcp];
    this.emit('settings');
    if (mcp) this.emit('mcp');
  }

  setMcp(mcp: McpStatus[]): void {
    this.mcp = [...mcp];
    this.emit('mcp');
  }

  setQuotas(quotas: ProviderQuotaSnapshot[]): void {
    this.quotas = [...quotas];
    this.emit('quotas');
  }

  getProviderQuota(executor: Executor): ProviderQuotaSnapshot | undefined {
    return this.quotas.find((q) => q.executor === executor);
  }

  getModelUsage(executor: Executor, model: string): ModelUsageEntry | undefined {
    const snap = this.getProviderQuota(executor);
    if (!snap) return undefined;
    return snap.models.find((m) => m.model === model);
  }

  setTeams(runs: TeamRun[], presets: WorkflowPreset[]): void {
    this.teamRuns = [...runs];
    this.teamPresets = [...presets];
    this.emit('teams');
  }

  updateTeamRun(run: TeamRun): void {
    const exists = this.teamRuns.some((r) => r.id === run.id);
    this.teamRuns = exists
      ? this.teamRuns.map((r) => (r.id === run.id ? run : r))
      : [run, ...this.teamRuns];
    this.emit('teams');
  }

  setConversationsMeta(meta: ConversationMeta[]): void {
    this.conversationsMeta = [...meta];
    this.emit('conversations');
  }

  setDoctorChecks(checks: DoctorCheck[]): void {
    this.doctorChecks = [...checks];
    this.emit('doctor');
  }

  setProviderScan({ candidates, applied, at }: Extract<ServerMessage, { type: 'providers.scan' }>): void {
    this.providerScan = { candidates: [...candidates], applied: [...applied], at };
    this.scanning = false;
    this.emit('providers.scan');
  }

  /** Helper to get models for an executor */
  getModels(executor?: Executor): CatalogModel[] {
    if (!executor) return this.catalog.models;
    return this.catalog.models.filter((m) => m.executor === executor);
  }

  /** Find specific model in catalog */
  findModel(id: string, executor?: Executor): CatalogModel | undefined {
    return this.catalog.models.find((m) => m.id === id && (!executor || m.executor === executor));
  }
}

export const store = new AppStore();
