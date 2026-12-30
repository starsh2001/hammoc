/**
 * ISSUE-193: the G2 glasses accessory — the G2 bridge (`bridge/src/index.ts`) running inside the
 * Hammoc server, switched from Settings › Accessories › G2.
 *
 * Off: nothing runs — no relay connection, no loopback client, no timer. On: the module joins the
 * relay as its room's host (relayHost.ts) and serves every plugin connection the relay opens with
 * the bridge's message handling, unchanged (protocol.ts — the plugin build v0.2.0 connects as-is).
 * Hammoc data comes from this server over loopback (hammocClient.ts) with an in-process session.
 *
 * The bridge's direct-connection mode (a local WebSocket port + BRIDGE_TOKEN) is not carried over:
 * the relay is the one way in, so nothing listens on a new port.
 */
import { hostname } from 'node:os';
import type { G2Status } from '@hammoc/shared';
import { mintAuthenticatedSessionCookie } from '../../middleware/session.js';
import { createLogger } from '../../utils/logger.js';
import { serverLoopbackOrigin } from '../hammocMcpService.js';
import { ConversationThread } from './conversation.js';
import { toDecisionCard } from './decisions.js';
import { Directory } from './directory.js';
import { formatSummary } from './format.js';
import { DEFAULT_RELAY_URL, G2Store, isValidRelayUrl } from './g2Store.js';
import { HammocClient, HammocError, errorMessage } from './hammocClient.js';
import { MethodologyActions, isLoopId } from './methodology.js';
import { encodePairing } from './pairing.js';
import type { ClientMessage, ServerMessage } from './protocol.js';
import { RelayHost, type RelayPeer } from './relayHost.js';
import { createTempKey } from './stt.js';

const log = createLogger('g2');

const HAMMOC_RETRY_MS = 15_000;
/** Recent messages shown when browsing a conversation (20 lines on the glasses list). */
const HISTORY_ITEMS = 20;
/** Appended after a voice request unless the glasses setting turns it off. */
const VOICE_NOTE =
  '[G2 안경 음성 입력] 위 요청은 음성 인식으로 받아 적어서 오타가 있을 수 있다. ' +
  '네 답은 작은 안경 화면에 표시된다. 한국어로 핵심만 짧게(400자 이내) 답하고, 표·코드·긴 목록은 피하라.';

/** The parts that live only while the accessory is on. */
interface Active {
  hammoc: HammocClient;
  thread: ConversationThread;
  directory: Directory;
  methodology: MethodologyActions;
  relay: RelayHost;
  retryTimer: NodeJS.Timeout | null;
}

type Peer = RelayPeer;

export class G2Service {
  private readonly store = new G2Store();
  private active: Active | null = null;
  private readonly clients = new Set<Peer>();
  /** Serializes on/off/reconfigure so two settings saves cannot interleave a start and a stop. */
  private chain: Promise<unknown> = Promise.resolve();

  /** Boot: loads the settings and turns the module on if it was left on. Never throws. */
  async start(): Promise<void> {
    await this.serialize(async () => {
      await this.store.load();
      if (this.store.enabled) await this.activate();
    }).catch((err) => log.warn(`G2 accessory did not start: ${errorMessage(err)}`));
  }

  /** Shutdown: closes the relay connection and the loopback client. */
  stop(): void {
    this.deactivate();
  }

  /** What Settings › Accessories › G2 shows. Never carries a secret. */
  async status(): Promise<G2Status> {
    await this.store.load();
    const key = this.store.sonioxApiKey;
    const relay = this.active?.relay;
    return {
      enabled: this.store.enabled,
      relay: relay?.state ?? 'disconnected',
      ...(relay?.lastError ? { relayError: relay.lastError } : {}),
      relayUrl: this.store.relayUrl,
      defaultRelayUrl: DEFAULT_RELAY_URL,
      clients: this.clients.size,
      hasSonioxKey: !!key,
      ...(key ? { sonioxKeyHint: key.slice(-4) } : {}),
    };
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.serialize(async () => {
      await this.store.load();
      await this.store.setEnabled(enabled);
      if (enabled && !this.active) await this.activate();
      if (!enabled) this.deactivate();
    });
  }

  /** null = the default relay. Reconnects when on. */
  async setRelayUrl(url: string | null): Promise<void> {
    if (url !== null && !isValidRelayUrl(url)) throw new Error('relay address must be a wss:// URL');
    await this.serialize(async () => {
      await this.store.load();
      await this.store.setRelayUrl(url);
      await this.restartRelay();
    });
  }

  /** Tries one temporary-key issue with the key (the one given, else the saved one). */
  async verifySonioxKey(key?: string): Promise<{ ok: true } | { ok: false; error: string }> {
    await this.store.load();
    const candidate = key?.trim() || this.store.sonioxApiKey;
    if (!candidate) return { ok: false, error: 'no key' };
    try {
      await createTempKey(candidate, 'g2-hammoc-check');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /** null removes the saved key. */
  async setSonioxApiKey(key: string | null): Promise<void> {
    await this.store.load();
    await this.store.setSonioxApiKey(key?.trim() || null);
  }

  /** The pairing QR content (`{v:1,n,u,r,k}`) — it holds the E2E key, so only the settings screen asks. */
  async pairingText(): Promise<string> {
    await this.store.load();
    const id = await this.store.identity();
    return encodePairing({ name: hostname(), url: this.store.relayUrl, room: id.room, key: id.e2eKey });
  }

  /** New room + E2E key; phones paired before can no longer connect. Reconnects when on. */
  async resetIdentity(): Promise<void> {
    await this.serialize(async () => {
      await this.store.load();
      await this.store.resetIdentity();
      await this.restartRelay();
    });
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private async restartRelay(): Promise<void> {
    if (!this.active) return;
    this.active.relay.stop();
    this.active.relay = await this.createRelay();
    this.active.relay.start();
  }

  private async createRelay(): Promise<RelayHost> {
    const identity = await this.store.identity();
    return new RelayHost(this.store.relayUrl, identity, (peer) => this.handlePeer(peer));
  }

  private async activate(): Promise<void> {
    const hammoc = new HammocClient({ origin: serverLoopbackOrigin, mintCookie: mintAuthenticatedSessionCookie });
    const thread = new ConversationThread(hammoc, VOICE_NOTE, () => this.store.glasses());
    const directory = new Directory(hammoc);
    const methodology = new MethodologyActions(hammoc);
    const relay = await this.createRelay();
    const active: Active = { hammoc, thread, directory, methodology, relay, retryTimer: null };
    this.active = active;

    hammoc.on('state', () => this.broadcast(this.statusMessage()));
    hammoc.on('summary', (s) => this.broadcast({ type: 'summary', text: formatSummary(s) }));
    hammoc.on('decisions', () => this.broadcast({ type: 'decisions', items: this.decisionCards() }));
    hammoc.on('rateLimit', () => this.broadcast(this.claudeUsage()));
    thread.on('view', (view) => this.broadcast({ type: 'hami', view }));

    const startHammoc = async (): Promise<void> => {
      if (this.active !== active) return;
      try {
        await hammoc.start();
        log.info('G2: connected to Hammoc');
      } catch (error) {
        if (this.active !== active) return;
        log.warn(`G2: ${errorMessage(error)} — retrying in ${HAMMOC_RETRY_MS / 1000}s`);
        active.retryTimer = setTimeout(() => void startHammoc(), HAMMOC_RETRY_MS);
        active.retryTimer.unref?.();
      }
    };
    relay.start();
    void startHammoc();
    log.info('G2 accessory on');
  }

  private deactivate(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    if (active.retryTimer) clearTimeout(active.retryTimer);
    active.relay.stop();
    for (const peer of this.clients) peer.end();
    this.clients.clear();
    active.thread.removeAllListeners();
    active.hammoc.removeAllListeners();
    active.hammoc.stop();
    log.info('G2 accessory off');
  }

  private send(peer: Peer, msg: ServerMessage): void {
    if (peer.readyState === peer.OPEN) peer.send(JSON.stringify(msg));
  }

  private broadcast(msg: ServerMessage): void {
    for (const peer of this.clients) this.send(peer, msg);
  }

  private statusMessage(): ServerMessage {
    const hammoc = this.active?.hammoc;
    return {
      type: 'status',
      hammoc: hammoc?.state ?? 'connecting',
      ...(hammoc?.lastError ? { message: hammoc.lastError } : {}),
    };
  }

  private decisionCards() {
    const active = this.active;
    if (!active) return [];
    return active.hammoc.decisions.map((d) => toDecisionCard(d, active.directory.project(d.projectSlug)?.name));
  }

  /** Claude subscription usage as glasses percentages (utilization is 0–1). */
  private claudeUsage(): ServerMessage {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const r = this.active?.hammoc.rateLimit;
    const pct = (w: any) => (typeof w?.utilization === 'number' ? Math.round(w.utilization * 100) : undefined);
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return {
      type: 'claude-usage',
      ...(pct(r?.fiveHour) !== undefined ? { fiveHour: pct(r.fiveHour) } : {}),
      ...(pct(r?.sevenDay) !== undefined ? { sevenDay: pct(r.sevenDay) } : {}),
      ...(r?.fiveHour?.reset ? { fiveHourReset: String(r.fiveHour.reset) } : {}),
    };
  }

  /** Prepares a new conversation in a project; the next send opens it. */
  private async prepareNewIn(active: Active, peer: Peer, projectSlug: string, engine?: 'claude' | 'codex'): Promise<boolean> {
    const project = active.directory.project(projectSlug);
    if (!project) {
      this.send(peer, { type: 'error', message: '프로젝트 목록이 오래됐습니다. 홈에서 다시 골라 주세요' });
      return false;
    }
    const defaultEngine = (await active.hammoc.projectSettings(project.slug).catch(() => null))?.effectiveProvider;
    active.thread.prepareNew({
      projectSlug: project.slug,
      projectPath: project.path,
      name: project.name,
      isHami: project.isHami,
      ...(engine ? { engine } : {}),
      ...(defaultEngine ? { defaultEngine } : {}),
    });
    return true;
  }

  /** Builds a conversation target from "projectSlug/sessionId" (reopening one not in the list). */
  private conversationFromId(active: Active, id: string, title?: string) {
    const cut = id.lastIndexOf('/');
    if (cut <= 0) return undefined;
    const projectSlug = id.slice(0, cut);
    const sessionId = id.slice(cut + 1);
    const project = active.directory.project(projectSlug);
    return {
      sessionId,
      projectSlug,
      ...(project ? { projectPath: project.path } : {}),
      title: title ?? `${project?.name ?? projectSlug} · 대화`,
    };
  }

  /** One plugin connection through the relay: the first screen data, then its requests. */
  private handlePeer(peer: Peer): void {
    const active = this.active;
    if (!active) {
      peer.end();
      return;
    }
    this.clients.add(peer);
    log.info(`G2: glasses connected (${this.clients.size})`);
    this.send(peer, this.statusMessage());
    if (active.hammoc.summary) this.send(peer, { type: 'summary', text: formatSummary(active.hammoc.summary) });
    this.send(peer, { type: 'hami', view: active.thread.current() });
    this.send(peer, { type: 'settings', settings: this.store.glasses() });
    this.send(peer, { type: 'stt-usage', ...this.store.sttUsage() });
    this.send(peer, this.claudeUsage());
    this.send(peer, { type: 'decisions', items: this.decisionCards() });

    peer.on('message', (data) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data) as ClientMessage;
      } catch {
        return;
      }
      // A message that arrives after the accessory went off (or was switched on again) is dropped.
      if (this.active !== active) return;
      this.handleMessage(active, peer, msg).catch((err) => {
        log.warn(`G2: ${msg.type} failed: ${errorMessage(err)}`);
        this.send(peer, { type: 'error', message: errorMessage(err) });
      });
    });
    peer.on('close', () => {
      this.clients.delete(peer);
      log.info(`G2: glasses disconnected (${this.clients.size})`);
    });
  }

  private async handleMessage(active: Active, peer: Peer, msg: ClientMessage): Promise<void> {
    const { hammoc, thread, directory, methodology } = active;
    switch (msg.type) {
      case 'stt-key': {
        const key = this.store.sonioxApiKey;
        if (!key) {
          this.send(peer, { type: 'stt-key', error: 'Hammoc 설정 › 악세사리 › G2에서 Soniox API 키를 넣어 주세요' });
          break;
        }
        try {
          this.send(peer, { type: 'stt-key', key: await createTempKey(key) });
        } catch (err) {
          log.warn(`G2: Soniox temporary key failed: ${errorMessage(err)}`);
          this.send(peer, { type: 'stt-key', error: errorMessage(err) });
        }
        break;
      }
      case 'more-history':
        thread.showMore();
        break;
      case 'stt-used':
        if (msg.bytes > 0) {
          await this.store.addSttBytes(msg.bytes);
          this.broadcast({ type: 'stt-usage', ...this.store.sttUsage() });
        }
        break;
      case 'send': {
        const text = msg.text.trim();
        if (!text) return;
        if (msg.newIn) {
          // A new conversation: the chosen project, else Hami.
          if (msg.newIn.projectSlug) {
            if (!(await this.prepareNewIn(active, peer, msg.newIn.projectSlug))) return;
          } else {
            thread.end();
          }
        }
        await thread.send(text);
        break;
      }
      case 'leave-conversation':
        thread.end();
        break;
      case 'list-projects':
        try {
          // Every home visit refreshes the summary too.
          const summary = await hammoc.fetchSummary().catch(() => hammoc.summary);
          if (summary) this.send(peer, { type: 'summary', text: formatSummary(summary) });
          this.send(peer, { type: 'projects', items: await directory.listProjects(summary) });
        } catch (error) {
          this.send(peer, { type: 'projects', items: [], error: errorMessage(error) });
        }
        break;
      case 'project-dashboard':
        try {
          const summaryText = hammoc.summary ? formatSummary(hammoc.summary) : '';
          const dash = await directory.dashboard(msg.projectSlug, summaryText, methodology, (partial) =>
            this.send(peer, { type: 'dashboard', projectSlug: msg.projectSlug, ...partial, loading: true }),
          );
          this.send(peer, { type: 'dashboard', projectSlug: msg.projectSlug, ...dash });
        } catch (error) {
          this.send(peer, { type: 'dashboard', projectSlug: msg.projectSlug, name: '', lines: [], error: errorMessage(error) });
        }
        break;
      case 'list-sessions':
        try {
          this.send(peer, { type: 'sessions', projectSlug: msg.projectSlug, items: await directory.listSessions(msg.projectSlug) });
        } catch (error) {
          this.send(peer, { type: 'sessions', projectSlug: msg.projectSlug, items: [], error: errorMessage(error) });
        }
        break;
      case 'open-session': {
        const target = directory.conversation(msg.id) ?? this.conversationFromId(active, msg.id, msg.title);
        if (!target) {
          this.send(peer, { type: 'error', message: '대화를 찾지 못했습니다. 목록에서 다시 열어 주세요' });
          return;
        }
        thread.open(target);
        break;
      }
      case 'answer-decision': {
        const key = `${msg.sessionId}/${msg.requestId}`;
        try {
          const ack = await hammoc.respondDecision({
            sessionId: msg.sessionId,
            requestId: msg.requestId,
            interactionType: msg.interactionType,
            approved: msg.approved,
            ...(msg.response !== undefined ? { response: msg.response } : {}),
          });
          const message =
            ack.taken === false ? '이미 답했거나 사라진 카드입니다' : ack.open ? '카드가 다시 물어봅니다' : msg.approved ? '응답했습니다' : '거절했습니다';
          this.send(peer, { type: 'decision-result', key, ok: ack.taken !== false, message });
        } catch (error) {
          this.send(peer, { type: 'decision-result', key, ok: false, message: errorMessage(error) });
        }
        break;
      }
      case 'get-history':
        this.send(peer, { type: 'history', ...thread.getHistory(HISTORY_ITEMS) });
        break;
      case 'list-news':
        try {
          this.send(peer, { type: 'news', items: await directory.listNews() });
        } catch (error) {
          this.send(peer, { type: 'news', items: [], error: errorMessage(error) });
        }
        break;
      case 'open-news':
        try {
          const opened = await directory.openNews(msg.id);
          if (opened.conversation) thread.open(opened.conversation);
          this.send(peer, { type: 'news-detail', id: msg.id, conversation: !!opened.conversation, title: opened.title, text: opened.text });
        } catch (error) {
          this.send(peer, { type: 'news-detail', id: msg.id, conversation: false, title: '', text: '', error: errorMessage(error) });
        }
        break;
      case 'run-next-step': {
        const project = directory.project(msg.projectSlug);
        if (!project) {
          this.send(peer, { type: 'error', message: '프로젝트 목록이 오래됐습니다. 홈에서 다시 골라 주세요' });
          return;
        }
        try {
          const { messages, label } = await methodology.planNextStep(msg.projectSlug, msg.actionId, msg.args);
          const title = `${project.name} · ${label.replace(/^★ /, '')}`.slice(0, 40);
          const sessionId = thread.startWith({ projectSlug: project.slug, projectPath: project.path, title }, messages);
          log.info(`G2: next step started: ${msg.actionId} → ${sessionId}`);
          hammoc.recordOrigin(project.slug, sessionId, msg.actionId).catch((e) => log.warn(`G2: origin not recorded: ${errorMessage(e)}`));
        } catch (error) {
          this.send(peer, { type: 'error', message: errorMessage(error) });
        }
        break;
      }
      case 'start-loop':
        if (!isLoopId(msg.loopId)) {
          this.send(peer, { type: 'error', message: '알 수 없는 루프입니다' });
          break;
        }
        try {
          const instanceId = await methodology.startLoop(msg.projectSlug, msg.loopId, msg.runLevel);
          log.info(`G2: loop started: ${msg.loopId} → ${instanceId}`);
          this.send(peer, { type: 'notice', message: '루프를 시작했습니다' });
          // Refresh the dashboard's "running" mark right away.
          const dash = await directory.dashboard(msg.projectSlug, '', methodology);
          this.send(peer, { type: 'dashboard', projectSlug: msg.projectSlug, ...dash });
        } catch (error) {
          const message =
            error instanceof HammocError && error.code === 'RUNNER_RUN_LEVEL_REQUIRED'
              ? '실행 수준(Auto/Bypass)을 골라야 시작할 수 있습니다'
              : errorMessage(error);
          this.send(peer, { type: 'error', message });
        }
        break;
      case 'set-setting':
        if (await this.store.setGlassesSetting(msg.key, msg.value)) {
          this.broadcast({ type: 'settings', settings: this.store.glasses() });
        } else {
          this.send(peer, { type: 'error', message: '알 수 없는 설정입니다' });
        }
        break;
      case 'new-session':
        await this.prepareNewIn(active, peer, msg.projectSlug, msg.engine);
        break;
    }
  }
}

export const g2Service = new G2Service();
