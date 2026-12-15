import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, statSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, sep } from 'node:path';
import { homedir, platform, tmpdir } from 'node:os';
import type { Server, Socket } from 'node:net';
import { createLarkChannel, type CardActionEvent, type LarkChannel, type LarkChannelOptions, type NormalizedMessage, type ReactionEvent } from '@larksuite/channel';
import { BindingStore, BindingsFileError, groupName, taskNameProblem, type Binding } from './bindings.js';
import { askCard, awayCard, checkerName, notifyCard, optionIdOf, receiptCard, statusCard } from './cards.js';
import { createBlockRelay, isRelayed, statusDetail, type BlockTiming } from './blocks.js';
import { agyDialogOpen } from './screen.js';
import { resolveCreds } from './creds.js';
import { agentList, findPaneForProject, herdrView, promptPane, readScreen, sendKeys, type AgentInfo, type AgentStatus, type HerdrView } from './herdr.js';
import { isDaemonListening, serve, type Candidate, type Request, type Response } from './ipc.js';
import { legacyGroupMarker } from './migrate.js';
import { ensureHomeDir, homeDir, ipcEndpoint, logPath, mediaDir, pidPath, sockPath, sockPathProblem, writeProjectState } from './paths.js';
import { fill, msg, t } from './texts.js';
import { validateAsk, validateNotify, ValidationError, type AskPayload, type Lang } from './validate.js';

const INJECT_PREFIX = '[lark-connector remote] ';
const POLL_MS = 5_000;
const CONNECT_RETRY_MS = 5_000;
const CONNECT_RETRY_MAX_MS = 60_000;
/** How long stop() lets open IPC connections drain before destroying them. */
const CLOSE_GRACE_MS = 2_000;
/** How long stop() waits for Feishu to accept a cancelled card before moving on. */
const CANCEL_CARD_MS = 3_000;
/** Inbound attachments are kept this many days unless LARK_CONNECTOR_MEDIA_TTL_DAYS says otherwise (0 keeps them all). */
const MEDIA_TTL_DAYS = 7;
/** Media and bindings are swept this often (the first media sweep runs at start, the first bindings sweep on the first handshake). */
const SWEEP_MS = 24 * 60 * 60 * 1000;
/** `im.v1.chat.list` pages of 100 followed before the list is declared untrustworthy. */
const CHAT_LIST_MAX_PAGES = 100;
/** What a group's description becomes when its dissolve was refused: anything but a project marker. */
const MARKER_CLEARED = 'released by lark-connector';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Retention for the media directory, in days; 0 keeps every file. A
 * value that is not a whole number falls back to the default with a warning,
 * rather than silently keeping or deleting everything.
 */
function mediaTtlDays(): { days: number; invalid?: string } {
  const raw = process.env.LARK_CONNECTOR_MEDIA_TTL_DAYS?.trim();
  if (raw === undefined || raw === '') return { days: MEDIA_TTL_DAYS };
  if (/^\d+$/.test(raw)) return { days: Number(raw) };
  return { days: MEDIA_TTL_DAYS, invalid: raw };
}

/** Files and bytes under a directory, following no symlinks. */
function measureDir(dir: string): { files: number; bytes: number } {
  const out = { files: 0, bytes: 0 };
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        out.files += 1;
        try {
          out.bytes += lstatSync(p).size;
        } catch {
          // gone in between
        }
      }
    }
  };
  walk(dir);
  return out;
}

/**
 * Delete files older than the cutoff under the media directory, then the
 * directories that ended up empty (never the root). A symlink is never
 * followed — nothing behind it is read or removed — and is itself dropped
 * by its own mtime like a file; a file that cannot be removed is logged and
 * skipped.
 */
function sweepDir(root: string, cutoffMs: number): { removed: number; keptFiles: number; keptBytes: number; failed: number } {
  const out = { removed: 0, keptFiles: 0, keptBytes: 0, failed: 0 };
  const walk = (d: string, isRoot: boolean): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      const link = e.isSymbolicLink();
      if (!link && e.isDirectory()) {
        walk(p, false);
        continue;
      }
      if (!link && !e.isFile()) continue;
      try {
        const st = lstatSync(p);
        if (st.mtimeMs < cutoffMs) {
          unlinkSync(p);
          out.removed += 1;
        } else if (!link) {
          out.keptFiles += 1;
          out.keptBytes += st.size;
        }
      } catch (err) {
        out.failed += 1;
        log('media.remove-failed', { path: p, err: String(err).slice(0, 200) });
      }
    }
    if (isRoot) return;
    try {
      if (readdirSync(d).length === 0) rmdirSync(d);
    } catch {
      // not empty after all, or already gone
    }
  };
  walk(root, true);
  return out;
}

/** The slice of the Feishu channel the daemon actually uses; a test double implements just this. */
export type ChannelLike = Pick<
  LarkChannel,
  | 'on'
  | 'connect'
  | 'disconnect'
  | 'updatePolicy'
  | 'getConnectionStatus'
  | 'send'
  | 'updateCard'
  | 'getChatInfo'
  | 'createChat'
  | 'addReaction'
  | 'downloadResourceToFile'
  | 'rawClient'
>;

/** The slice of the herdr adapter the daemon uses. */
export interface HerdrDeps {
  agentList: typeof agentList;
  promptPane: typeof promptPane;
  sendKeys: typeof sendKeys;
  readScreen: typeof readScreen;
  findPaneForProject: typeof findPaneForProject;
  view: typeof herdrView;
}

export interface DaemonDeps {
  createChannel?: (opts: LarkChannelOptions) => ChannelLike;
  herdr?: HerdrDeps;
  /** First retry interval after a failed Feishu connect; doubles up to a minute. */
  connectRetryMs?: number;
  /** How often the panes of away projects are polled for a stuck agent. */
  pollMs?: number;
  /** How often the media directory and the bindings are swept (the first media sweep runs at start, the first bindings sweep on the first handshake). */
  sweepMs?: number;
  /** The daemon's own idea of where Claude Code keeps session transcripts (`<dir>/projects/<project>/<session id>.jsonl`), searched after the dir the project's calls reported; default `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeConfigDir?: string;
  /** How long a queued phone message is watched for a sign that claude read it before it is forgotten. */
  queuedMaxAgeMs?: number;
  /** When a pane is looked at again after a key pressed from the phone, and how long Esc on a question is waited on. */
  blockTiming?: Partial<BlockTiming>;
}

export interface DaemonHandle {
  /** Cancel pending questions, drop Feishu, close IPC, remove pid / socket files. Never exits the process. */
  stop(): Promise<void>;
  /** Resolves once the daemon has fully stopped, whoever asked (stop(), an IPC stop request, a signal). */
  done: Promise<void>;
}

/** The daemon could not start; `code` is the exit code the CLI should use. */
export class DaemonStartError extends Error {
  constructor(
    readonly code: 3 | 4,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonStartError';
  }
}

/** The log records ids and state transitions only — never message bodies. */
function log(event: string, detail: Record<string, unknown> = {}): void {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`;
  try {
    appendFileSync(logPath(), line, { mode: 0o600 });
  } catch {
    // logging must never take the daemon down
  }
}


/** Feishu caps images at 10 MB and files at 30 MB; refuse before uploading. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 30 * 1024 * 1024;

function within(child: string, parent: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * A file may only be sent when it resolves (after realpath, so symlinks
 * cannot escape) inside the project that asked, the daemon's own media
 * directory, or a temp dir. Everything else is refused: `send-file` must not
 * become a way to read arbitrary paths out of the machine.
 */
function resolveSendable(
  path: string,
  root: string,
): { real: string; bytes: Buffer } | { error: string } {
  if (!existsSync(path)) return { error: fill(msg.fileMissing, { path }) };
  let real: string;
  try {
    real = realpathSync(path);
  } catch (err) {
    return { error: fill(msg.fileRealpath, { error: String(err) }) };
  }
  const allowed = [root, mediaDir(), tmpdir()]
    .map((d) => {
      try {
        return realpathSync(d);
      } catch {
        return d;
      }
    });
  if (!allowed.some((d) => within(real, d)))
    return { error: fill(msg.fileRefused, { real, root, media: mediaDir(), tmp: tmpdir() }) };
  const st = statSync(real);
  if (!st.isFile()) return { error: fill(msg.fileNotRegular, { real }) };
  const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(real);
  const cap = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (st.size > cap)
    return { error: fill(msg.fileTooBig, { size: (st.size / 1024 / 1024).toFixed(1), cap: cap / 1024 / 1024 }) };
  return { real, bytes: readFileSync(real) };
}

interface Pending {
  reqId: string;
  root: string;
  chatId: string;
  messageId: string;
  label: string;
  /** Carries `select` and the option order the reply of a form submit follows. */
  payload: AskPayload;
  urgent: boolean;
  /** Times the pending card was re-rendered after a refused submit (see the submit button's value). */
  attempt: number;
  settle: (r: Response) => void;
  timer: NodeJS.Timeout;
  done: boolean;
}

/** How many closed questions are remembered, so a late form submit can still be read as labels. */
const CLOSED_KEEP = 50;
/** How many sent cards are remembered, so a message quoting one can say which. */
const SENT_CARDS_KEEP = 200;
/** Queued messages watched at once; beyond this the oldest is forgotten (a reaction on it then does nothing). */
const QUEUED_KEEP = 20;
/** A queued message with no sign of being read (transcript, idle) for this long is forgotten: by then both signals are gone. */
const QUEUED_MAX_AGE_MS = 30 * 60_000;
/** The reaction that marks a phone message as waiting in a busy claude's queue. */
const QUEUE_EMOJI = 'StatusInFlight';
/**
 * The key that makes a CLI read a prompt that went into its queue, pressed
 * after every injection: Kimi reads its queue only between turns, and ctrl+s
 * pulls the text in without interrupting the turn; Antigravity CLI holds
 * queued text until the whole turn ends, and alt+m hands it over after the
 * step it is on (with nothing queued, idle or busy, alt+m changes nothing).
 */
const WAKE_KEYS = new Map<string, string>([
  ['kimi', 'ctrl+s'],
  ['agy', 'alt+m'],
]);
/** Transcript bytes read per poll and watched message; a chatty session's backlog is drained over a few polls. */
const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024;

/**
 * A checker inside a form reports its state in a shape the card docs do not
 * pin down; anything that plausibly means "ticked" counts, so a true value in
 * whatever spelling is not lost. The raw form is logged for the record.
 */
function isTicked(v: unknown): boolean {
  if (v === true || v === 1 || v === 'true' || v === '1' || v === 'checked') return true;
  if (Array.isArray(v)) return v.length > 0;
  return false;
}

export async function runDaemon(deps: DaemonDeps = {}): Promise<DaemonHandle> {
  // Checked before anything else: a state directory too deep for a Unix
  // socket cannot be listened on at all, whatever the credentials.
  const pathProblem = sockPathProblem();
  if (pathProblem) throw new DaemonStartError(4, pathProblem);
  const creds = resolveCreds();
  if (!creds) throw new DaemonStartError(4, msg.daemonNoCreds);
  ensureHomeDir();
  // A live daemon must not be duplicated; a dead socket file is not a daemon.
  if (await isDaemonListening(2000)) throw new DaemonStartError(3, msg.daemonAlready);
  const herdr: HerdrDeps = deps.herdr ?? { agentList, promptPane, sendKeys, readScreen, findPaneForProject, view: herdrView };
  const retryMs = deps.connectRetryMs ?? CONNECT_RETRY_MS;
  const ttl = mediaTtlDays();
  if (ttl.invalid !== undefined) {
    process.stderr.write(`${fill(msg.mediaTtlInvalid, { value: ttl.invalid, fallback: ttl.days })}\n`);
    log('media.ttl-invalid', { value: ttl.invalid, fallback: ttl.days });
  }

  let bindings: BindingStore;
  try {
    bindings = new BindingStore({
      onRepaired: (info) => log('bindings.repaired', info),
      onDropped: (info) => log('bindings.dropped', info),
    });
  } catch (err) {
    if (err instanceof BindingsFileError) throw new DaemonStartError(4, err.message);
    throw err;
  }
  const pendings = new Map<string, Pending>();
  /** Questions already closed, newest last; a late submit on one is still read as labels. */
  const closed = new Map<string, AskPayload>();
  /** Cards this daemon sent, newest last, so a phone message quoting one can name it to the agent. */
  const sentCards = new Map<string, { title: string; kind: 'ask' | 'notify' | 'status' | 'receipt' }>();
  const rememberCard = (messageId: string, kind: 'ask' | 'notify' | 'status' | 'receipt', title: string): void => {
    sentCards.set(messageId, { title, kind });
    while (sentCards.size > SENT_CARDS_KEEP) sentCards.delete(sentCards.keys().next().value!);
  };
  const remember = (p: Pending): void => {
    closed.set(p.reqId, p.payload);
    while (closed.size > CLOSED_KEEP) closed.delete(closed.keys().next().value!);
  };
  const lastStatus = new Map<string, AgentStatus>();
  const startedAt = new Date().toISOString();

  const channel: ChannelLike = (deps.createChannel ?? createLarkChannel)({
    appId: creds.appId,
    appSecret: creds.appSecret,
    policy: {
      // Only bound groups are listened to, and inside them no @ is needed —
      // the group IS the project, so every message in it is for this agent.
      groupAllowlist: bindings.activeChatIds(),
      requireMention: false,
      dmMode: creds.ownerOpenId ? 'allowlist' : 'disabled',
      dmAllowlist: creds.ownerOpenId ? [creds.ownerOpenId] : [],
    },
  });

  const refreshPolicy = (): void => {
    channel.updatePolicy({ groupAllowlist: bindings.activeChatIds() });
  };

  const pendingFor = (root: string): Pending | undefined => {
    for (const p of pendings.values()) if (p.root === root && !p.done) return p;
    return undefined;
  };

  /**
   * Close a question: rewrite the card, hand the reply back to the client.
   *
   * `viaCallback` means the tap's own callback response already carries the
   * answered card, so the buttons are gone the moment Feishu renders the
   * reply — no window in which a second tap is possible. The REST update is
   * still issued as a fallback: if the callback response were ever dropped,
   * a card with live buttons on an already-closed question would be worse
   * than a redundant update.
   */
  const answer = async (
    p: Pending,
    reply: string,
    via: 'button' | 'form' | 'text',
  ): Promise<void> => {
    if (p.done) return;
    p.done = true;
    clearTimeout(p.timer);
    pendings.delete(p.reqId);
    remember(p);
    p.settle({ ok: true, kind: 'ask', reply, via });
    log('ask.answered', { reqId: p.reqId, via, root: p.root });
    try {
      await channel.updateCard(
        p.messageId,
        askCard({ payload: p.payload, projectLabel: p.label, reqId: p.reqId, state: 'answered', reply, lang: langOf(bindings.active(p.root)) }),
      );
    } catch (err) {
      log('ask.update-failed', { reqId: p.reqId, err: String(err) });
    }
  };

  const closeWithout = async (p: Pending, state: 'timedout' | 'cancelled', res: Response): Promise<void> => {
    if (p.done) return;
    p.done = true;
    clearTimeout(p.timer);
    pendings.delete(p.reqId);
    remember(p);
    p.settle(res);
    log(`ask.${state}`, { reqId: p.reqId, root: p.root });
    try {
      await channel.updateCard(
        p.messageId,
        askCard({ payload: p.payload, projectLabel: p.label, reqId: p.reqId, state, lang: langOf(bindings.active(p.root)) }),
      );
    } catch (err) {
      log('ask.update-failed', { reqId: p.reqId, err: String(err) });
    }
  };

  /** The language of cards the daemon sends on its own: the project's recorded language (set by `away on`), else English. */
  const langOf = (b: Binding | undefined): Lang => b?.lang ?? 'en';

  /**
   * The on-card body for a group that just started carrying remote mode: no
   * recorded pane, a reachable herdr, or a daemon that cannot find herdr at
   * all. Shared by `setAway` and a `bind --chat` switch that carries remote
   * mode over to the new group.
   */
  const awayOnDetail = (paneId: string | null | undefined, view: HerdrView, lang: Lang): string => {
    const T = t(lang);
    return !paneId ? T.awayOnNoHerdr : view.bin !== null ? T.awayOnFull : T.awayOnDaemonNoHerdr;
  };

  /**
   * Send a remote-mode card of the daemon's own initiative (the on/off cards,
   * a farewell, the open card a group switch sends the new group) and report
   * whether it reached Feishu, logging `away.announce-failed` on any failure
   * — including not being connected at all, which is a failure to send, not
   * skipped. Never throws. `on` only labels the log line (the card itself is
   * `card`, already built for whichever direction this is).
   */
  const announce = async (root: string, chatId: string, card: object, on: boolean): Promise<boolean> => {
    if (!connected) {
      log('away.announce-failed', { root, on, err: 'not connected' });
      return false;
    }
    try {
      await channel.send(chatId, { card });
      return true;
    } catch (err) {
      log('away.announce-failed', { root, on, err: String(err).slice(0, 200) });
      return false;
    }
  };

  const receipt = async (b: Binding, why: string, uncertain = false): Promise<void> => {
    try {
      const sent = await channel.send(b.chatId, { card: receiptCard(b.label, why, langOf(b), uncertain) });
      rememberCard(sent.messageId, 'receipt', uncertain ? t(langOf(b)).maybeNotDelivered : t(langOf(b)).notDelivered);
    } catch (err) {
      log('receipt.failed', { root: b.root, err: String(err) });
    }
  };

  /** Card-shell wording for the human; the language follows the receipt card. */
  const explainPromptFailure = (code?: string, message?: string, lang: Lang = 'zh'): string => {
    const T = t(lang);
    switch (code) {
      case 'agent_blocked':
        return T.promptAgentBlocked;
      case 'agent_not_found':
      case 'pane_not_found':
        return T.promptPaneGone;
      case 'spawn_failed':
        return T.promptNoHerdr;
      case 'herdr_missing':
        return T.promptHerdrMissing;
      default:
        return fill(T.promptRefused, { code: code ?? '?', message: message ?? '' }).trim();
    }
  };

  /**
   * A phone message that reached a busy claude and is waiting in its queue,
   * marked on the phone with the queued reaction. Keyed by the phone message id.
   */
  interface Queued {
    b: Binding;
    paneId: string;
    /** The claude session whose transcript records when the queue entry is read; unknown when herdr did not report one. */
    sessionId?: string;
    /** The injected line, prefix included: what the transcript's queue records quote, and a prompt record holds once unwrapped. */
    text: string;
    /** When the message was queued (epoch ms), for the expiry. */
    since: number;
    /** The queued reaction's id, to take it off again. */
    reactionId: string;
    /** The session's transcript and how far it had been written before the prompt; absent when there is none to watch. */
    transcript?: { path: string; offset: number };
    /** Whether an absorbed_mid_turn record naming no pending entry has already been logged for this one, so a run of them logs once rather than every poll. */
    unmatchedLogged?: boolean;
  }
  const queued = new Map<string, Queued>();
  /**
   * Records that already settled an entry, as `<offset>:<path>`. A prompt or an
   * absorbed_mid_turn record stands for one entry, so of two queued messages
   * with the same text one record settles one of them and the other waits for
   * its own — across polls too, since each entry reads from its own offset.
   */
  const takenRecords = new Set<string>();
  /**
   * With no entry waiting, the next one reads only its own transcript from
   * where it stood before the prompt: every other key is dropped. Not cleared
   * outright — a record written between that offset and now may have just
   * settled a same-text entry.
   */
  const forgetTakenRecords = (from: Queued['transcript']): void => {
    for (const key of takenRecords) {
      const cut = key.indexOf(':');
      if (!from || key.slice(cut + 1) !== from.path || Number(key.slice(0, cut)) < from.offset) takenRecords.delete(key);
    }
  };
  const claudeDir = deps.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const queuedMaxAgeMs = deps.queuedMaxAgeMs ?? QUEUED_MAX_AGE_MS;
  const transcriptMissingLogged = new Set<string>();

  /**
   * Where a claude bound to `b` keeps its transcripts, most likely first: the
   * dir its own calls reported, then the daemon's, then the default. A session
   * id names one file wherever it is, so looking in a wrong dir finds nothing
   * rather than the wrong thing.
   */
  const claudeDirsFor = (b: Binding): string[] =>
    [...new Set([b.claudeConfigDir, claudeDir, join(homedir(), '.claude')])].filter((d): d is string => !!d);

  /**
   * The transcript Claude Code writes for a session: `<config>/projects/<encoded cwd>/<session id>.jsonl`.
   * Found by file name under every project directory of each of `dirs` in
   * turn, so the cwd encoding need not be known. Its `queue-operation` records,
   * and the user message a line taken as a prompt becomes, say when a queued
   * message was read — an internal format, not a contract:
   * when it is not there or changes shape, the queued reaction simply stays
   * until herdr reports the agent idle.
   */
  const transcriptFor = (sessionId: string, dirs: string[]): string | null => {
    if (!/^[A-Za-z0-9-]+$/.test(sessionId)) {
      // Not a file name we would build a path from; said once, without echoing the value.
      if (!transcriptMissingLogged.has(sessionId)) {
        transcriptMissingLogged.add(sessionId);
        log('transcript.invalid-session', { length: sessionId.length });
      }
      return null;
    }
    for (const config of dirs) {
      try {
        for (const dir of readdirSync(join(config, 'projects'))) {
          const path = join(config, 'projects', dir, `${sessionId}.jsonl`);
          if (existsSync(path)) return path;
        }
      } catch {
        // no projects directory at all: same as no transcript there
      }
    }
    if (!transcriptMissingLogged.has(sessionId)) {
      transcriptMissingLogged.add(sessionId);
      log('transcript.missing', { session: sessionId, dirs });
    }
    return null;
  };

  /** The transcript to watch for a busy claude, positioned at its current end so only records written after the prompt count. */
  const transcriptToWatch = (b: Binding, agent: AgentInfo | undefined): Queued['transcript'] | undefined => {
    const sessionId = agent?.agent === 'claude' && agent.agent_status === 'working' ? agent.agent_session?.value : undefined;
    if (!sessionId) return undefined;
    const path = transcriptFor(sessionId, claudeDirsFor(b));
    if (!path) return undefined;
    try {
      return { path, offset: statSync(path).size };
    } catch {
      return undefined;
    }
  };

  /**
   * Complete lines appended to `path` after `offset`, each with the offset it
   * starts at, and the offset just past the last of them. Byte offsets
   * throughout (a half-written line, or an offset inside a multi-byte
   * character, must not shift the next read); at most `TRANSCRIPT_READ_MAX`
   * bytes per call, the rest on the next poll.
   */
  const readAppended = (path: string, offset: number): { lines: { text: string; at: number }[]; end: number } => {
    const size = statSync(path).size;
    if (size <= offset) return { lines: [], end: offset };
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size - offset, TRANSCRIPT_READ_MAX));
      const n = readSync(fd, buf, 0, buf.length, offset);
      const cut = buf.subarray(0, n).lastIndexOf(0x0a);
      // A full read window with no line break is one giant line: a queue record cannot be inside it, so skip it rather than re-read it every poll.
      if (cut < 0) return { lines: [], end: n === TRANSCRIPT_READ_MAX ? offset + n : offset };
      const lines: { text: string; at: number }[] = [];
      for (let start = 0; start <= cut; ) {
        const stop = buf.indexOf(0x0a, start);
        lines.push({ text: buf.subarray(start, stop).toString('utf8'), at: offset + start });
        start = stop + 1;
      }
      return { lines, end: offset + cut + 1 };
    } finally {
      closeSync(fd);
    }
  };

  /**
   * Take the queued reaction off the phone message and put Get on it: the
   * terminal has the text now. The removal goes through the raw client so a
   * refusal (HTTP 200 with a non-zero code, which the SDK does not throw on)
   * is seen; either way Get is added, so a failed removal leaves both.
   */
  const swapForGet = async (msgKey: string, q: Queued): Promise<void> => {
    try {
      const res = await (channel.rawClient as unknown as {
        im: { v1: { messageReaction: { delete(req: unknown): Promise<unknown> } } };
      }).im.v1.messageReaction.delete({ path: { message_id: msgKey, reaction_id: q.reactionId } });
      const refused = feishuError(res);
      if (refused) log('queued.unmark-refused', { root: q.b.root, msgKey, code: refused.code });
    } catch (err) {
      log('queued.unmark-failed', { root: q.b.root, msgKey, err: String(err).slice(0, 200) });
    }
    try {
      await channel.addReaction(msgKey, 'Get');
    } catch (err) {
      log('reaction.failed', { messageId: msgKey, err: String(err).slice(0, 200) });
    }
  };

  /**
   * The entry was read the ordinary way ⇒ its reaction becomes Get. Waited too
   * long with no sign either way ⇒ the entry is forgotten and the reaction is
   * left as it is: the daemon does not know the outcome and does not pretend to.
   */
  const closeQueued = async (msgKey: string, q: Queued, why: 'absorbed' | 'dequeued' | 'submitted' | 'idle' | 'expired'): Promise<void> => {
    // The poll works on a snapshot; a reaction (or an overlapping poll) may have closed this one meanwhile.
    if (!queued.delete(msgKey)) return;
    if (why === 'expired') {
      log('queued.expired', { root: q.b.root, paneId: q.paneId, msgKey });
      return;
    }
    log('queued.read', { root: q.b.root, paneId: q.paneId, msgKey, why });
    await swapForGet(msgKey, q);
  };

  /**
   * Claude Code 2.1.278 started wrapping pasted terminal text in
   * `<pasted_content id="…">…</pasted_content id="…">` before it reaches the transcript
   * (a fresh id each time). Peeled off before the `absorbed_mid_turn` and prompt comparisons below,
   * in the same spirit as `transcriptFor`'s comment above: an internal format, not a
   * contract. Only the wrapper's own leading and trailing newline are stripped, the
   * inner text compared as written; content with no wrapper (≤ 2.1.276) passes through.
   */
  const PASTED_CONTENT_RE = /^<pasted_content id="[^"]*">\n([\s\S]*)\n<\/pasted_content id="[^"]*">$/;
  const unwrapPastedContent = (content: string): string => PASTED_CONTENT_RE.exec(content)?.[1] ?? content;

  /**
   * The text of a user message as typed: a line taken as a prompt is recorded
   * as itself, or — when it spans several lines — in the wrapper above with
   * blank lines around it (`\n\n<pasted_content …>…</pasted_content …>\n`).
   * Same caveat: an internal format, not a contract.
   */
  const promptText = (content: string): string => unwrapPastedContent(content.replace(/^\n+|\n+$/g, ''));

  /**
   * Settle the queue entries claude has read: by the transcript's
   * records (`remove` with reason `absorbed_mid_turn` quoting the line,
   * `dequeue`, which empties the whole queue as a turn, or the line itself
   * recorded as a prompt), else by herdr reporting the pane no longer
   * working, when the queue is necessarily empty.
   */
  const settleQueued = async (live: AgentInfo[]): Promise<void> => {
    // Frozen before any entry in this poll can close another: an entry closed
    // earlier in the same pass would otherwise vanish from `queued` and make a
    // record that was actually absorbed by it look unmatched to the next one.
    const pendingTexts = new Set([...queued.values()].map((p) => p.text));
    // Oldest first, so the older of two same-text entries reading one record in
    // the same poll takes it (an entry put back after a refused send-now key
    // sits at the end of the map).
    for (const [msgKey, q] of [...queued].sort(([, x], [, y]) => x.since - y.since)) {
      if (Date.now() - q.since >= queuedMaxAgeMs) {
        await closeQueued(msgKey, q, 'expired');
        continue;
      }
      const a = live.find((x) => x.pane_id === q.paneId);
      if (a && a.agent_status !== 'working' && a.agent_status !== 'blocked' && a.agent_status !== 'unknown') {
        await closeQueued(msgKey, q, 'idle');
        continue;
      }
      if (!q.transcript) continue;
      const path = q.transcript.path;
      let appended: ReturnType<typeof readAppended>;
      try {
        appended = readAppended(path, q.transcript.offset);
      } catch (err) {
        log('transcript.read-failed', { path, err: String(err).slice(0, 200) });
        continue;
      }
      q.transcript.offset = appended.end;
      for (const line of appended.lines) {
        let rec: { type?: string; operation?: string; reason?: string; content?: string; message?: { content?: unknown } };
        try {
          rec = JSON.parse(line.text) as typeof rec;
        } catch {
          continue;
        }
        const recKey = `${line.at}:${path}`;
        // herdr can report a claude as working while it takes input at once (its
        // turn is over, a background agent is still running): the line then
        // becomes a prompt with no queue records at all. A tool result quoting it
        // has array content and the queued-command attachment is not a user
        // record, so an entry still in the queue is not settled by either.
        if (rec.type === 'user') {
          const content = rec.message?.content;
          if (typeof content === 'string' && !takenRecords.has(recKey) && promptText(content) === q.text) {
            takenRecords.add(recKey);
            await closeQueued(msgKey, q, 'submitted');
            break;
          }
          continue;
        }
        if (rec.type !== 'queue-operation') continue;
        if (rec.operation === 'dequeue') {
          await closeQueued(msgKey, q, 'dequeued');
          break;
        }
        if (rec.operation === 'remove' && rec.reason === 'absorbed_mid_turn') {
          const content = unwrapPastedContent(rec.content ?? '');
          if (content === q.text && !takenRecords.has(recKey)) {
            takenRecords.add(recKey);
            await closeQueued(msgKey, q, 'absorbed');
            break;
          }
          // Quoting no pending entry at all is the interesting case — quoting a
          // sibling's line is normal and says nothing about this one.
          if (!q.unmatchedLogged && !pendingTexts.has(content)) {
            q.unmatchedLogged = true;
            log('queued.unmatched', { root: q.b.root, msgKey, len: content.length, prefixed: content.startsWith(INJECT_PREFIX) });
          }
        }
      }
    }
  };

  /**
   * herdr's list of agent panes, corrected where it misses an Antigravity CLI
   * dialog: an agy pane bound to a project in remote mode that herdr calls
   * idle or done is read, and taken as blocked while a dialog is up on it
   * (unknown when its screen cannot be read). The poll and the card flow look
   * through this, so such a dialog gets its card and its answer by number;
   * the injection makes its own check of the one pane it types into. No
   * other pane is read here.
   */
  const seenAgents = async (): Promise<AgentInfo[]> => {
    const live = await herdr.agentList();
    const watched = new Set(bindings.activeAll().flatMap((b) => (b.away && b.paneId ? [b.paneId] : [])));
    return Promise.all(
      live.map(async (a): Promise<AgentInfo> => {
        if (a.agent !== 'agy' || (a.agent_status !== 'idle' && a.agent_status !== 'done') || !watched.has(a.pane_id)) return a;
        const text = await herdr.readScreen(a.pane_id);
        // A screen that cannot be read says nothing: unknown, which every flow waits out.
        if (text === null) return { ...a, agent_status: 'unknown' };
        return agyDialogOpen(text) ? { ...a, agent_status: 'blocked' } : a;
      }),
    );
  };

  /**
   * Deliver a free-standing phone message into the project's pane. `reactTo`
   * is the human's message: once delivered it gets a "Get" reaction, the one
   * sign on the phone that the terminal has it.
   *
   * What happens after the prompt depends on the CLI in the pane. A kimi
   * only reads its queue between turns, so it is woken with ctrl+s; an agy
   * holds it until its turn ends, so it is given the text with alt+m. A claude
   * reads queued text as soon as its current tool call ends; while it is
   * working, the message is marked queued instead of Get, and a reaction the
   * human adds on it sends the text at once (ctrl+enter), which interrupts
   * that call — a choice left to the human, per message.
   */
  const inject = async (b: Binding, text: string, reactTo?: string): Promise<void> => {
    try {
      const live = await herdr.agentList();
      let paneId = b.paneId;
      if (!paneId) paneId = herdr.findPaneForProject(live, b.root);
      if (!paneId) {
        await receipt(b, t(langOf(b)).receiptNoPane);
        return;
      }
      const line = `${INJECT_PREFIX}${text}`;
      const agent = live.find((a) => a.pane_id === paneId);
      // herdr refuses a pane it knows to be blocked; an agy dialog it missed
      // would take the typed text as key presses (and its Enter as a yes). So
      // an agy pane herdr calls idle or done is read first, whether or not
      // remote mode is on, and nothing is typed while a dialog is up or while
      // the screen cannot be read.
      if (agent?.agent === 'agy' && (agent.agent_status === 'idle' || agent.agent_status === 'done')) {
        const screen = await herdr.readScreen(paneId);
        if (screen === null || agyDialogOpen(screen)) {
          const code = screen === null ? 'screen_unreadable' : 'agent_blocked';
          log('inject', { root: b.root, paneId, ok: false, code, by: 'screen' });
          await receipt(b, screen === null ? t(langOf(b)).injectScreenUnreadable : explainPromptFailure(code, undefined, langOf(b)));
          return;
        }
      }
      const transcript = transcriptToWatch(b, agent);
      const outcome = await herdr.promptPane(paneId, line);
      log('inject', { root: b.root, paneId, ok: outcome.ok, code: outcome.code });
      if (!outcome.ok) {
        await receipt(b, explainPromptFailure(outcome.code, outcome.message, langOf(b)));
        return;
      }
      const marked = await afterPrompt(b, paneId, agent, line, reactTo, transcript);
      if (!reactTo || marked) return;
      try {
        await channel.addReaction(reactTo, 'Get');
      } catch (err) {
        log('reaction.failed', { messageId: reactTo, err: String(err).slice(0, 200) });
      }
    } catch (err) {
      // The adapter promises not to throw; if it ever does, the daemon must not die of it.
      log('inject.failed', { root: b.root, err: String(err).slice(0, 200) });
    }
  };

  /**
   * The per-CLI step after a prompt was accepted: wake a kimi or an agy; mark
   * a busy claude's message as queued. Returns whether the message got its
   * reaction here (so the caller does not add Get on top).
   */
  const afterPrompt = async (
    b: Binding,
    paneId: string,
    agent: AgentInfo | undefined,
    line: string,
    reactTo?: string,
    transcript?: Queued['transcript'],
  ): Promise<boolean> => {
    const wakeKey = agent ? WAKE_KEYS.get(agent.agent) : undefined;
    if (wakeKey) {
      const woken = await herdr.sendKeys(paneId, wakeKey);
      log('inject.wake', { root: b.root, paneId, key: wakeKey, ok: woken.ok, code: woken.code });
      if (!woken.ok) await receipt(b, fill(t(langOf(b)).wakeFailed, { why: [woken.code, woken.message].filter(Boolean).join(' ') || '?' }), true);
      return false;
    }
    if (agent?.agent !== 'claude' || agent.agent_status !== 'working' || !reactTo) return false;
    try {
      const reactionId = await channel.addReaction(reactTo, QUEUE_EMOJI);
      if (!queued.size) forgetTakenRecords(transcript);
      queued.set(reactTo, { b, paneId, sessionId: agent.agent_session?.value, text: line, since: Date.now(), reactionId, transcript });
      while (queued.size > QUEUED_KEEP) {
        const oldest = queued.keys().next().value!;
        queued.delete(oldest);
        log('queued.evicted', { root: b.root, msgKey: oldest });
      }
      log('queued.marked', { root: b.root, paneId, msgKey: reactTo, transcript: !!transcript });
      return true;
    } catch (err) {
      // Could not mark it: the text is queued all the same; fall back to the plain Get.
      log('queued.mark-failed', { root: b.root, msgKey: reactTo, err: String(err).slice(0, 200) });
      return false;
    }
  };

  /**
   * The human put a reaction on a message that is waiting in a busy claude's
   * queue: send it now. ctrl+enter interrupts the agent's current turn and
   * delivers everything queued; the queued reaction becomes Get. A refused
   * key leaves the reactions alone, puts the entry back so the ordinary
   * signals still close it, and sends a receipt.
   */
  const sendNow = async (msgKey: string, q: Queued): Promise<void> => {
    const r = await herdr.sendKeys(q.paneId, 'ctrl+enter');
    log('queued.interrupt', { root: q.b.root, paneId: q.paneId, msgKey, ok: r.ok, code: r.code });
    if (r.ok) {
      await swapForGet(msgKey, q);
      return;
    }
    queued.set(msgKey, q);
    await receipt(q.b, fill(t(langOf(q.b)).interruptFailed, { why: [r.code, r.message].filter(Boolean).join(' ') || '?' }), true);
  };

  // A pane of an away project stuck on a prompt: its card, numbers pressed
  // from the phone, questions sent back to the agent to ask through `ask`.
  const relay = createBlockRelay({
    herdr: { agentList: seenAgents, readScreen: (paneId) => herdr.readScreen(paneId), sendKeys: (paneId, keys) => herdr.sendKeys(paneId, keys) },
    channel,
    binding: (root) => bindings.active(root),
    langOf,
    receipt: (b, why) => receipt(b, why),
    inject: (b, text) => inject(b, text),
    onCardSent: (messageId, title) => rememberCard(messageId, 'status', title),
    log,
    timing: deps.blockTiming,
  });

  /**
   * Transcribe one voice message. Feishu's file_recognize takes base64 opus
   * and caps at 60 s. It needs the `speech_to_text:speech` scope, and a
   * free-plan tenant cannot call it at all (Feishu answers 99991400 "request
   * trigger frequency limit" even with the scope granted). A failure comes
   * back as Feishu's code and msg so the note handed to the agent says which
   * — far better than an `<audio .../>` placeholder it cannot read and would
   * silently misinterpret as text. `null` is the third outcome: the call went
   * through but nothing was recognised, which is not a failure to explain.
   */
  type Unheard = { code: string; msg: string };
  const transcribe = async (audioPath: string): Promise<string | null | Unheard> => {
    try {
      const b64 = readFileSync(audioPath).toString('base64');
      const res = await (channel.rawClient as unknown as {
        speech_to_text: {
          speech: {
            fileRecognize(req: unknown): Promise<{ data?: { recognition_text?: string } }>;
          };
        };
      }).speech_to_text.speech.fileRecognize({
        data: {
          speech: { speech: b64 },
          config: { file_id: createHash('sha1').update(audioPath).digest('hex').slice(0, 16), format: 'opus', engine_type: '16k_auto' },
        },
      });
      const text = res.data?.recognition_text?.trim();
      return text || null;
    } catch (err) {
      // The Feishu code and message live in the response body, not in the error text.
      const res = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
      const refused = feishuError(res?.data) ?? feishuError(err);
      log('transcribe.failed', { status: res?.status, code: refused?.code, msg: refused?.msg, err: String(err).slice(0, 200) });
      return refused ? { code: String(refused.code), msg: refused.msg || 'unknown' } : { code: 'unknown', msg: 'unknown' };
    }
  };

  /** Save an inbound attachment next to the daemon's state, never in the repo. */
  const saveResources = async (
    incoming: NormalizedMessage,
  ): Promise<{ saved: string[]; spoken: string[]; unheard: Unheard[]; silent: number }> => {
    const out = { saved: [] as string[], spoken: [] as string[], unheard: [] as Unheard[], silent: 0 };
    if (!incoming.resources.length) return out;
    const dir = join(mediaDir(), createHash('sha1').update(incoming.chatId).digest('hex').slice(0, 12));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const res of incoming.resources) {
      // Only images have their own download type; everything else (files,
      // voice notes, video) comes down the `file` path.
      const kind = res.type === 'image' ? 'image' : 'file';
      const ext = res.type === 'image' ? 'png' : res.type === 'audio' ? 'opus' : 'bin';
      const name = res.fileName ?? `${res.type}-${Date.now()}.${ext}`;
      const dest = join(dir, `${Date.now()}-${name}`);
      try {
        await channel.downloadResourceToFile(incoming.messageId, res.fileKey, kind, dest);
      } catch (err) {
        log('download.failed', { messageId: incoming.messageId, type: res.type, err: String(err).slice(0, 200) });
        continue;
      }
      out.saved.push(dest);
      if (res.type === 'audio') {
        const heard = await transcribe(dest);
        if (typeof heard === 'string') out.spoken.push(heard);
        else if (heard === null) out.silent += 1;
        else out.unheard.push(heard);
      }
    }
    return out;
  };

  // Whatever the SDK does with a rejecting event handler, nothing in here may
  // become an unhandled rejection: each handler logs its own failure.
  const guarded = <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R | undefined> => {
      try {
        return await fn(...args);
      } catch (err) {
        log(`${name}.failed`, { err: String(err).slice(0, 200) });
        return undefined;
      }
    };

  channel.on('message', guarded('message', async (incoming: NormalizedMessage) => {
    if (incoming.senderIsBot) return;
    const b = bindings.activeByChat(incoming.chatId);
    if (!b) return;
    const got = await saveResources(incoming);
    // A voice message arrives as an `<audio .../>` placeholder in `content`.
    // Strip it: either the transcript replaces it, or the human is told
    // plainly that it could not be heard.
    let text = incoming.content.replace(/<audio\b[^>]*\/?>/gi, '').trim();
    if (got.spoken.length) {
      const said = got.spoken.join('\n');
      text = text ? `${text}\n${fill(msg.injectVoice, { text: said })}` : said;
    }
    if (got.unheard.length) {
      // One note for all of them; the first failure's reason stands in for the rest.
      const why = fill(msg.injectUnheard, { n: got.unheard.length, ...got.unheard[0]! });
      text = text ? `${text}\n${why}` : why;
    }
    if (got.silent) {
      const why = fill(msg.injectNothingHeard, { n: got.silent });
      text = text ? `${text}\n${why}` : why;
    }
    if (got.saved.length) {
      // One line per file with its absolute path, so the agent can open it as is.
      const list = got.saved.map((f) => fill(msg.injectSaved, { path: f })).join('\n');
      text = text ? `${text}\n${list}\n${msg.injectFilesWithText}` : `${list}\n${msg.injectFilesOnly}`;
    }
    if (!text) return;
    const p = pendingFor(b.root);
    if (p) {
      await answer(p, text, 'text');
      return;
    }
    // A number for the prompt the pane is stuck on, or a message that pane cannot take now.
    if (await relay.onMessage(b, text, incoming.messageId)) return;
    // A message written as a reply to one of our cards: say which, so the
    // agent knows what "yes, do that" refers to.
    const quoted = sentCards.get(incoming.replyToMessageId ?? incoming.rootId ?? '');
    if (quoted) text = `${fill(msg.replyTo, { title: quoted.title })}\n${text}`;
    await inject(b, text, incoming.messageId);
  }));

  // A reaction on a queued phone message is the human's "send it now". The
  // queued reaction itself (the daemon's own, should Feishu echo it back as an
  // event) and removals do not count; a reaction on any other message is
  // nothing to us. Any member of the group can do it, as any member's message
  // is injected.
  channel.on('reaction', guarded('reaction', async (evt: ReactionEvent) => {
    // Logged before any filter: "why did my reaction do nothing" is answered by this line.
    log('reaction.event', { messageId: evt.messageId, emoji: evt.emojiType, action: evt.action, operator: evt.operator.openId });
    if (evt.action !== 'added' || evt.emojiType === QUEUE_EMOJI) return;
    const q = queued.get(evt.messageId);
    if (!q) return;
    queued.delete(evt.messageId);
    log('reaction.received', { messageId: evt.messageId, emoji: evt.emojiType, operator: evt.operator.openId });
    await sendNow(evt.messageId, q);
  }));

  // Feishu waits three seconds for the callback response, so nothing in here
  // waits on a Feishu REST call or on herdr: the card rewrite rides back on
  // the response itself, and the REST fallback / the injection run behind it.
  channel.on('cardAction', guarded('card-action', async (evt: CardActionEvent) => {
    const value = (evt.action.value ?? {}) as { reqId?: string; optionId?: string };
    if (!value.reqId) return;
    const p = pendings.get(value.reqId);
    const form = evt.action.formValue;
    if (form) log('form.submitted', { reqId: value.reqId, formValue: form });
    if (!p || p.done) {
      // A second tap or submit after the question closed: the human is
      // correcting themselves, so it becomes an instruction rather than nothing.
      const b = bindings.activeByChat(evt.chatId);
      if (b) {
        let text: string;
        if (form) {
          const was = closed.get(value.reqId);
          const picked = was
            ? was.options.filter((o) => isTicked(form[checkerName(o.id)])).map((o) => o.label)
            : Object.keys(form)
                .filter((k) => isTicked(form[k]))
                .map((k) => optionIdOf(k) ?? k);
          text = fill(msg.latePick, { labels: picked.join('、') || '?' });
        } else {
          const late = value.optionId ?? '';
          const label = closed.get(value.reqId)?.options.find((o) => o.id === late)?.label ?? late;
          text = label ? fill(msg.latePick, { labels: label }) : msg.lateTapNoOption;
        }
        void inject(b, text).catch((err) => log('inject.failed', { err: String(err).slice(0, 200) }));
      }
      return { toast: { type: 'info', content: t(langOf(b)).toastClosed } };
    }
    const askBinding = bindings.active(p.root);
    const askLang = langOf(askBinding);
    const T = t(askLang);
    let reply: string;
    let via: 'button' | 'form';
    if (form) {
      const picked = p.payload.options.filter((o) => isTicked(form[checkerName(o.id)]));
      if (!picked.length) {
        // Refused, and the card is rewritten with the next attempt so the
        // human's corrected submit is not deduplicated away by the SDK.
        p.attempt += 1;
        const retry = askCard({ payload: p.payload, projectLabel: p.label, reqId: p.reqId, state: 'pending', urgent: p.urgent, attempt: p.attempt, lang: askLang });
        void channel.updateCard(p.messageId, retry).catch((err) => log('ask.update-failed', { reqId: p.reqId, err: String(err).slice(0, 200) }));
        return { toast: { type: 'error', content: T.pickAtLeastOne }, card: { type: 'raw', data: retry } };
      }
      reply = picked.map((o) => o.label).join('、');
      via = 'form';
    } else {
      const opt = p.payload.options.find((o) => o.id === value.optionId);
      if (!opt) return { toast: { type: 'error', content: T.toastBadOption } };
      reply = opt.label;
      via = 'button';
    }
    // Build the closed card before answering, so it can ride back on this very
    // callback: Feishu swaps the card in the same round trip and the buttons
    // are gone before a second tap is possible.
    const closedCard = askCard({
      payload: p.payload,
      projectLabel: p.label,
      reqId: p.reqId,
      state: 'answered',
      reply,
      lang: askLang,
    });
    void answer(p, reply, via).catch((err) => log('answer.failed', { reqId: p.reqId, err: String(err).slice(0, 200) }));
    return {
      toast: { type: 'success', content: T.toastAnswered },
      card: { type: 'raw', data: closedCard },
    };
  }));

  // ---- Feishu connection: IPC comes up first, the handshake runs behind it ----
  // A machine that is offline at boot, or a Feishu outage, must not turn the
  // daemon into a crash loop: commands keep answering (with code 3 for the
  // ones that need Feishu) while the connect is retried with backoff.
  let connected = false;
  let lastError: string | null = null;
  let stopping = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let wakeRetry: (() => void) | undefined;

  channel.on('error', (err) => log('channel.error', { code: err.code, message: err.message }));
  channel.on('reconnecting', () => {
    connected = false;
    lastError = msg.reconnecting;
    log('channel.reconnecting');
  });
  channel.on('reconnected', () => {
    connected = true;
    lastError = null;
    log('channel.reconnected');
  });

  const connectLoop = async (): Promise<void> => {
    let delay = retryMs;
    while (!stopping) {
      try {
        await channel.connect();
        if (stopping) return;
        connected = true;
        lastError = null;
        log('daemon.connected', { bindings: bindings.all().length, credSource: creds.source });
        void sweepBindings().catch((err) => log('bindings.sweep-failed', { err: String(err).slice(0, 200) }));
        return; // from here on the SDK's own reconnect takes over
      } catch (err) {
        if (stopping) return;
        lastError = err instanceof Error ? err.message : String(err);
        log('channel.connect-failed', { message: lastError, retryMs: delay });
        await new Promise<void>((resolve) => {
          wakeRetry = resolve;
          retryTimer = setTimeout(resolve, delay);
        });
        delay = Math.min(delay * 2, CONNECT_RETRY_MAX_MS);
      }
    }
  };

  /** Feishu answers a refused update with HTTP 200 and a non-zero `code`; the SDK throws only on transport / HTTP errors. */
  const feishuError = (res: unknown): { code: number; msg: string } | null => {
    if (!res || typeof res !== 'object') return null;
    const r = res as { code?: unknown; msg?: unknown };
    if (typeof r.code !== 'number' || r.code === 0) return null;
    return { code: r.code, msg: typeof r.msg === 'string' ? r.msg : '' };
  };

  /**
   * Update a group's name and / or description. The channel SDK has no
   * wrapper for `im.v1.chat.update`, so this goes through the raw client.
   * Only the bot's own groups can be changed freely; a group the human made
   * allows it only when its settings let every member edit group info.
   */
  const updateChat = async (
    chatId: string,
    data: { name?: string; description?: string },
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const explain = (e: { code: number; msg: string }): string => {
      const text = fill(msg.renameFailed, { code: e.code, msg: e.msg });
      return [232002, 232016, 232011].includes(e.code) ? `${text}\n${msg.renamePermissionHint}` : text;
    };
    try {
      const res = await (channel.rawClient as unknown as {
        im: { v1: { chat: { update(req: unknown): Promise<unknown> } } };
      }).im.v1.chat.update({ path: { chat_id: chatId }, data });
      const refused = feishuError(res);
      if (refused) {
        log('rename.refused', { chatId, code: refused.code });
        return { ok: false, error: explain(refused) };
      }
      return { ok: true };
    } catch (err) {
      const body = (err as { response?: { data?: unknown } } | null)?.response?.data;
      const refused = feishuError(body) ?? feishuError(err);
      log('rename.failed', { chatId, err: String(err).slice(0, 200) });
      if (refused) return { ok: false, error: explain(refused) };
      return { ok: false, error: fill(msg.renameThrew, { error: err instanceof Error ? err.message : String(err) }) };
    }
  };

  /**
   * Dissolve a group (`im.v1.chat.delete`, raw client — no wrapper in the
   * channel SDK). Feishu only lets the app dissolve a group it owns, or one it
   * created when it has the operate-as-owner scope; a refusal is reported,
   * not retried.
   */
  const deleteChat = async (chatId: string, name: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const res = await (channel.rawClient as unknown as {
        im: { v1: { chat: { delete(req: unknown): Promise<unknown> } } };
      }).im.v1.chat.delete({ path: { chat_id: chatId } });
      const refused = feishuError(res);
      if (refused) {
        log('dissolve.refused', { chatId, code: refused.code });
        return { ok: false, error: fill(msg.dissolveRefused, { name, code: refused.code, msg: refused.msg }) };
      }
      return { ok: true };
    } catch (err) {
      const body = (err as { response?: { data?: unknown } } | null)?.response?.data;
      const refused = feishuError(body) ?? feishuError(err);
      log('dissolve.failed', { chatId, err: String(err).slice(0, 200) });
      if (refused) return { ok: false, error: fill(msg.dissolveRefused, { name, code: refused.code, msg: refused.msg }) };
      return { ok: false, error: fill(msg.dissolveThrew, { name, error: err instanceof Error ? err.message : String(err) }) };
    }
  };

  /**
   * Replace a group's marker description after a dissolve Feishu refused, so
   * the group scan stops offering the group back while it still exists.
   * Best effort: the same permission that blocked the dissolve may block this.
   */
  const clearMarker = async (chatId: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const res = await (channel.rawClient as unknown as {
        im: { v1: { chat: { update(req: unknown): Promise<unknown> } } };
      }).im.v1.chat.update({ path: { chat_id: chatId }, data: { description: MARKER_CLEARED } });
      const refused = feishuError(res);
      if (refused) {
        log('dissolve.marker-failed', { chatId, code: refused.code });
        return { ok: false, error: `Feishu answered ${refused.code} ${refused.msg}` };
      }
      log('dissolve.marker-cleared', { chatId });
      return { ok: true };
    } catch (err) {
      const body = (err as { response?: { data?: unknown } } | null)?.response?.data;
      const refused = feishuError(body) ?? feishuError(err);
      log('dissolve.marker-failed', { chatId, err: String(err).slice(0, 200) });
      return { ok: false, error: refused ? `Feishu answered ${refused.code} ${refused.msg}` : err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * Every group the bot is in, by id — or why the list cannot be trusted.
   * Read straight from `im.v1.chat.list`: the channel's `listChats()`
   * swallows a page Feishu refused (HTTP 200, `code` ≠ 0) into an empty or
   * truncated list, which a sweep would read as "every group is gone".
   */
  const fetchChatIds = async (): Promise<{ ok: true; ids: Set<string> } | { ok: false; reason: string }> => {
    if (!connected) return { ok: false, reason: 'not connected' };
    const ids = new Set<string>();
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < CHAT_LIST_MAX_PAGES; page++) {
        const res = (await (channel.rawClient as unknown as {
          im: { v1: { chat: { list(req: unknown): Promise<unknown> } } };
        }).im.v1.chat.list({ params: { page_size: 100, page_token: pageToken } })) as
          | { code?: unknown; data?: { items?: Array<{ chat_id?: string }>; has_more?: boolean; page_token?: string } }
          | null
          | undefined;
        const refused = feishuError(res);
        if (refused) return { ok: false, reason: `Feishu answered ${refused.code} ${refused.msg}` };
        const d = res?.data;
        if (res?.code !== 0 || !d || typeof d !== 'object') return { ok: false, reason: 'no data in the reply' };
        for (const it of d.items ?? []) if (it.chat_id) ids.add(it.chat_id);
        if (!d.has_more) return { ok: true, ids };
        if (!d.page_token) return { ok: false, reason: 'has_more without a page_token' };
        pageToken = d.page_token;
      }
      return { ok: false, reason: `still more after ${CHAT_LIST_MAX_PAGES} pages` };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * Flag a card to the owner in-app. Only the bot's own messages can be
   * flagged, and the app needs the urgent scope; a refusal never touches the
   * question itself, it is only noted to the caller.
   */
  const flagUrgent = async (messageId: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const owner = creds.ownerOpenId;
    if (!owner) {
      log('urgent.failed', { messageId, reason: 'no-owner' });
      return { ok: false, error: msg.urgentNoOwner };
    }
    try {
      const res = await channel.rawClient.im.v1.message.urgentApp({
        path: { message_id: messageId },
        params: { user_id_type: 'open_id' },
        data: { user_id_list: [owner] },
      });
      const refused = feishuError(res);
      if (refused) {
        log('urgent.failed', { messageId, code: refused.code, msg: refused.msg });
        return { ok: false, error: fill(msg.urgentRefused, { code: refused.code, msg: refused.msg }) };
      }
      log('urgent.sent', { messageId });
      return { ok: true };
    } catch (err) {
      const body = (err as { response?: { data?: unknown } } | null)?.response?.data;
      const refused = feishuError(body) ?? feishuError(err);
      log('urgent.failed', { messageId, err: String(err).slice(0, 200) });
      return { ok: false, error: refused ? fill(msg.urgentRefused, { code: refused.code, msg: refused.msg }) : err instanceof Error ? err.message : String(err) };
    }
  };

  const notConnected = (): Response => ({ ok: false, code: 3, message: fill(msg.notConnected, { error: lastError ?? msg.connecting }) });
  const agents = seenAgents;

  // ---- agent state pushes -------------------------------------------------
  const poll = async (): Promise<void> => {
    const away = bindings.activeAll().filter((b) => b.away && b.paneId);
    if (!away.length && !queued.size) return;
    const live = await agents();
    if (queued.size) await settleQueued(live);
    for (const b of away) {
      if (pendingFor(b.root)) continue;
      const a = live.find((x) => x.pane_id === b.paneId);
      if (!a) continue;
      const prev = lastStatus.get(b.root);
      lastStatus.set(b.root, a.agent_status);
      // An agent whose screen can be read gets the prompt on its card and can be answered from the phone.
      if (isRelayed(a)) {
        await relay.onPoll(b, a);
        continue;
      }
      if (!prev || prev === a.agent_status) continue;
      // Only "stuck on a prompt a human must answer" is worth a push; the end
      // of a turn fires constantly and is noise while the human is at the keyboard.
      if (a.agent_status !== 'blocked') continue;
      const lang = langOf(b);
      const detail = statusDetail(a, lang);
      try {
        const sent = await channel.send(b.chatId, { card: statusCard(b.label, detail, lang) });
        rememberCard(sent.messageId, 'status', t(lang).statusBlocked);
        log('status.pushed', { root: b.root, kind: 'blocked' });
      } catch (err) {
        log('status.failed', { root: b.root, err: String(err) });
      }
    }
  };
  const pollTimer = setInterval(() => void poll().catch((err) => log('poll.failed', { err: String(err).slice(0, 200) })), deps.pollMs ?? POLL_MS);
  pollTimer.unref();

  // ---- media retention -------------------------------------------------------
  // What the directory holds is counted while sweeping and kept for `ping`;
  // the count is as of the last sweep, never a rescan on every status call.
  let mediaSeen: { files: number; bytes: number; at: string } = { files: 0, bytes: 0, at: '' };
  const sweepMedia = (): void => {
    if (ttl.days === 0) {
      mediaSeen = { ...measureDir(mediaDir()), at: new Date().toISOString() };
      return;
    }
    const r = sweepDir(mediaDir(), Date.now() - ttl.days * DAY_MS);
    mediaSeen = { files: r.keptFiles, bytes: r.keptBytes, at: new Date().toISOString() };
    log('media.swept', { removed: r.removed, keptFiles: r.keptFiles, keptBytes: r.keptBytes, failed: r.failed, ttlDays: ttl.days });
  };

  // ---- bindings retention ---------------------------------------------------
  // A record whose group is gone from Feishu (dissolved, or the bot removed
  // from it) is forgotten, live or released; otherwise `away on` keeps
  // offering a group that cannot be taken back. Only a list Feishu answered
  // in full is acted on: a doubtful list removes nothing.
  /** Forget the records among `among` whose group is not in `ids`; a root with a question pending keeps its record this round. */
  const pruneBindings = (ids: Set<string>, among: Binding[]): { removed: number; roots: string[] } => {
    const roots = new Set<string>();
    let removed = 0;
    for (const b of among) {
      if (ids.has(b.chatId)) continue;
      // A question in flight lives on the live group; a released record can go.
      if (b.releasedAt === null && pendingFor(b.root)) {
        log('bindings.sweep-pending', { root: b.root, chatId: b.chatId });
        continue;
      }
      // `among` was read before the list came back; a record that went
      // meanwhile (an unbind, a rebind) is not this round's to act on.
      const gone = bindings.remove(b.chatId);
      if (!gone) continue;
      removed += 1;
      roots.add(b.root);
      if (gone.releasedAt === null) {
        lastStatus.delete(b.root);
        // The switch stays as it was: the next ask is refused as "not bound"
        // rather than silently falling back to the terminal.
        try {
          writeProjectState(b.root, { chatId: null });
        } catch (err) {
          log('bindings.sweep-state-failed', { root: b.root, err: String(err).slice(0, 200) });
        }
      }
    }
    if (removed) refreshPolicy();
    return { removed, roots: [...roots] };
  };
  const sweepBindings = async (): Promise<void> => {
    const all = bindings.all();
    if (!all.length) return;
    const list = await fetchChatIds();
    if (!list.ok) {
      log('bindings.sweep-skipped', { reason: list.reason });
      return;
    }
    const r = pruneBindings(list.ids, all);
    log('bindings.swept', { removed: r.removed, kept: all.length - r.removed, roots: r.roots });
  };
  const sweep = (): void => {
    sweepMedia();
    void sweepBindings().catch((err) => log('bindings.sweep-failed', { err: String(err).slice(0, 200) }));
  };
  const sweepTimer = setInterval(sweep, deps.sweepMs ?? SWEEP_MS);
  sweepTimer.unref();

  // ---- IPC ----------------------------------------------------------------
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const onSignal: Record<(typeof signals)[number], () => void> = {
    SIGINT: () => void stopSafely('SIGINT'),
    SIGTERM: () => void stopSafely('SIGTERM'),
    SIGHUP: () => void stopSafely('SIGHUP'),
  };

  const closeServer = async (): Promise<void> => {
    if (!server) return;
    const srv = server;
    // close() waits for open connections; an `ask` connection ends when its
    // question is cancelled above, but nothing may hang the shutdown forever.
    await new Promise<void>((resolve) => {
      const grace = setTimeout(() => {
        for (const s of sockets) s.destroy();
        log('daemon.close-forced', { sockets: sockets.size });
      }, CLOSE_GRACE_MS);
      srv.close(() => {
        clearTimeout(grace);
        resolve();
      });
    });
  };

  const stop = async (why: string): Promise<void> => {
    if (stopping) return done;
    stopping = true;
    log('daemon.stopping', { why });
    for (const sig of signals) process.off(sig, onSignal[sig]);
    clearInterval(pollTimer);
    relay.stop();
    clearInterval(sweepTimer);
    if (retryTimer) clearTimeout(retryTimer);
    wakeRetry?.();
    // Release every waiting client first; the card rewrites go out after, each
    // bounded, so a stalled Feishu call cannot hold the shutdown (SIGTERM included).
    const cancelled = [...pendings.values()];
    for (const p of cancelled) {
      p.done = true;
      clearTimeout(p.timer);
      pendings.delete(p.reqId);
      p.settle({ ok: false, code: 3, message: msg.askCancelledStop });
      log('ask.cancelled', { reqId: p.reqId, root: p.root });
    }
    await Promise.all(
      cancelled.map(async (p) => {
        let bound: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          bound = setTimeout(() => resolve('timeout'), CANCEL_CARD_MS);
        });
        try {
          const outcome = await Promise.race([
            channel.updateCard(p.messageId, askCard({ payload: p.payload, projectLabel: p.label, reqId: p.reqId, state: 'cancelled', lang: langOf(bindings.active(p.root)) })),
            timeout,
          ]);
          if (outcome === 'timeout') log('ask.update-timeout', { reqId: p.reqId });
        } catch (err) {
          log('ask.update-failed', { reqId: p.reqId, err: String(err) });
        } finally {
          clearTimeout(bound);
        }
      }),
    );
    try {
      await channel.disconnect();
    } catch {
      // going down anyway
    }
    await closeServer();
    const leftovers = platform() === 'win32' ? [pidPath()] : [sockPath(), pidPath()];
    for (const f of leftovers) {
      try {
        unlinkSync(f);
      } catch {
        // already gone
      }
    }
    log('daemon.stopped', { why });
    resolveDone();
  };

  /** stop() never rejects by design; this keeps a future slip out of the unhandled-rejection path. */
  const stopSafely = (why: string): Promise<void> => stop(why).catch((err) => log('stop.failed', { why, err: String(err).slice(0, 200) }));

  server = await serve({
    handle: async (req: Request, ctx): Promise<Response> => {
      switch (req.type) {
        case 'ping':
          return {
            ok: true,
            kind: 'pong',
            status: {
              pid: process.pid,
              connection: channel.getConnectionStatus()?.state ?? 'connecting',
              connected,
              lastError,
              pendingAsks: pendings.size,
              bindings: bindings.activeAll().length,
              startedAt,
              media: { ttlDays: ttl.days, ...mediaSeen },
              herdr: await herdr.view(),
            },
          };

        case 'stop':
          // The ack goes out on this connection first; the wind-down starts a tick later.
          setTimeout(() => void stopSafely('stop requested'), 50);
          return { ok: true, kind: 'ack' };

        case 'list':
          return {
            ok: true,
            kind: 'list',
            bindings: bindings.all().map((b) => ({
              root: b.root,
              label: b.label,
              chatId: b.chatId,
              name: b.name,
              paneId: b.paneId,
              away: b.away,
              releasedAt: b.releasedAt,
            })),
          };

        case 'bind': {
          const live = bindings.active(req.root);
          const now = new Date().toISOString();

          // A group named outright: the escape hatch for a group the human made
          // themselves, or for pointing a project back at a group after a reinstall.
          if (req.name !== undefined) {
            const problem = taskNameProblem(req.name);
            if (problem) return { ok: false, code: 1, message: problem };
          }
          const marker = `lark-connector · ${req.root}`;

          if (req.chatId) {
            const switching = live !== undefined && live.chatId !== req.chatId;
            // Switching groups lets go of the live one, and a question waiting
            // there would never get its answer — same rule as unbind.
            if (switching && pendingFor(req.root)) return { ok: false, code: 4, message: msg.unbindPending };
            const holder = bindings.byChat(req.chatId);
            if (holder && holder.releasedAt === null && holder.root !== req.root)
              return { ok: false, code: 1, message: fill(msg.bindChatTaken, { chatId: req.chatId, root: holder.root }) };
            // Captured before bindings.release() below: release() mutates the
            // live binding it returns in place (including `away`), and
            // active() had already handed out that very object as `live`.
            const wasAway = live?.away ?? false;
            // The name is only for showing the group back later; not knowing
            // it is fine — fetched ahead of the release below so a farewell
            // to the old group, if any, can name where the project went.
            let name = holder?.name ?? null;
            if (connected) {
              try {
                name = (await channel.getChatInfo(req.chatId)).name ?? name;
              } catch {
                // keep whatever was on record
              }
            }
            // The name a task name given here rewrites the group to below —
            // computed ahead of that rewrite so the farewell can name the
            // group by the name it is about to carry, not the one it is
            // about to lose.
            const wanted = req.name !== undefined ? groupName(req.name, req.label) : undefined;
            // A switch while remote mode is on tells the old group where the
            // project went, before it is let go of — once released there may
            // be nothing left to send to. A pending `ask` cannot land in the
            // single await this send takes and then be refused afterwards:
            // the farewell already commits to closing this channel, so
            // re-checking and refusing here would leave a farewell sent and
            // the group still bound — worse than the rare case this window
            // allows (callers ask serially, one pending question per project
            // at a time).
            let farewellAnnounced: boolean | undefined;
            if (switching && live !== undefined && wasAway) {
              const switchName = wanted ?? name;
              const body = switchName ? fill(t(langOf(live)).switchFarewellBody, { name: switchName }) : t(langOf(live)).switchFarewellBodyNoName;
              farewellAnnounced = await announce(req.root, live.chatId, awayCard(live.label, false, body, langOf(live), t(langOf(live)).unbindFarewellTitle), false);
            }
            if (switching && live !== undefined) await relay.drop(live);
            if (switching) bindings.release(req.root);
            const b: Binding = {
              root: req.root,
              label: req.label,
              chatId: req.chatId,
              name,
              paneId: req.paneId ?? holder?.paneId ?? live?.paneId ?? null,
              claudeConfigDir: req.claudeConfigDir ?? holder?.claudeConfigDir ?? live?.claudeConfigDir ?? null,
              away: wasAway,
              lang: holder?.lang ?? live?.lang ?? null,
              boundAt: now,
              releasedAt: null,
            };
            bindings.set(b);
            refreshPolicy();
            log('bind', { root: req.root, chatId: req.chatId, how: 'chat' });
            // The group now belongs to this project: its description says so
            // (that is how it is found again without local records), and a
            // task name given here is applied in the same call.
            if (!connected) ctx.note(msg.bindUpdateSkipped);
            else {
              const r = await updateChat(req.chatId, { name: wanted, description: marker });
              if (r.ok && wanted !== undefined) bindings.touch(req.root, { name: wanted });
              else if (!r.ok) ctx.note(fill(msg.bindRenameFailed, { error: r.error }));
            }
            // The new group carries remote mode over from the old one: it gets
            // the same open card `setAway` would have sent it directly.
            let openAnnounced: boolean | undefined;
            if (switching && b.away) {
              const view = await herdr.view();
              openAnnounced = await announce(req.root, b.chatId, awayCard(b.label, true, awayOnDetail(req.paneId, view, langOf(b)), langOf(b)), true);
            }
            const current = bindings.active(req.root);
            const announced = farewellAnnounced === undefined && openAnnounced === undefined ? undefined : (farewellAnnounced ?? true) && (openAnnounced ?? true);
            return announced === undefined
              ? { ok: true, kind: 'bind', chatId: req.chatId, how: 'chat', name: current?.name ?? req.chatId }
              : { ok: true, kind: 'bind', chatId: req.chatId, how: 'chat', name: current?.name ?? req.chatId, announced };
          }

          // The live group stays; a task name given now is applied to it.
          if (live) {
            bindings.touch(req.root, { paneId: req.paneId, claudeConfigDir: req.claudeConfigDir, label: req.label });
            if (req.mode !== undefined) ctx.note(msg.bindModeIgnored);
            let name = live.name ?? live.chatId;
            if (req.name !== undefined) {
              const wanted = groupName(req.name, req.label);
              const r = await updateChat(live.chatId, { name: wanted });
              if (r.ok) {
                bindings.touch(req.root, { name: wanted });
                name = wanted;
              } else ctx.note(fill(msg.bindRenameFailed, { error: r.error }));
            }
            return { ok: true, kind: 'bind', chatId: live.chatId, how: 'existing', name };
          }

          // No live group. Taking one back or creating one both go through
          // Feishu, so nothing below is attempted while disconnected.
          if (!connected) return notConnected();
          const releasedHere = () => bindings.released(req.root).map((b): Candidate => ({ chatId: b.chatId, name: b.name, releasedAt: b.releasedAt }));
          let candidates = releasedHere();
          // The group may also exist with no local record at all (bindings.json
          // gone with a reinstall). Creating a second group for the same
          // project would split the conversation in two, so the ones the bot
          // made for exactly this project root are offered back too — unless
          // the caller already said which group, or asked for a new one.
          const known = req.mode === 'reuse' && candidates.some((c) => c.chatId === req.reuseChatId);
          if (req.mode !== 'new' && !known) {
            const list = await fetchChatIds();
            if (list.ok) {
              // The same list says which released groups are gone: forgotten
              // now rather than offered back until the daily sweep.
              const r = pruneBindings(list.ids, bindings.released(req.root));
              if (r.removed) {
                log('bindings.swept', { removed: r.removed, kept: bindings.all().length, roots: r.roots });
                candidates = releasedHere();
              }
              for (const id of list.ids) {
                if (bindings.byChat(id)) continue;
                let info;
                try {
                  info = await channel.getChatInfo(id);
                } catch {
                  continue;
                }
                // A group the earlier version made carries its marker; taking
                // it back rewrites the description to the current one.
                if (info.description !== marker && info.description !== legacyGroupMarker(req.root)) continue;
                candidates.push({ chatId: id, name: info.name || null, releasedAt: null });
              }
            } else {
              log('bind.scan-failed', { root: req.root, err: list.reason });
              ctx.note(fill(msg.bindScanFailed, { error: list.reason }));
            }
          }

          if (req.mode === 'reuse') {
            const pick = candidates.find((c) => c.chatId === req.reuseChatId);
            if (!pick) return { ok: false, code: 1, message: fill(msg.bindReuseUnknown, { chatId: req.reuseChatId ?? '?' }) };
            const earlier = bindings.byChat(pick.chatId);
            const b: Binding = {
              root: req.root,
              label: req.label,
              chatId: pick.chatId,
              name: pick.name,
              paneId: req.paneId ?? earlier?.paneId ?? null,
              claudeConfigDir: req.claudeConfigDir ?? earlier?.claudeConfigDir ?? null,
              away: false,
              lang: earlier?.lang ?? null,
              boundAt: now,
              releasedAt: null,
            };
            bindings.set(b);
            refreshPolicy();
            log('bind', { root: req.root, chatId: pick.chatId, how: 'reused' });
            // Renamed, and its description pointed at this project again (it
            // may have been adopted from another root in between).
            const wanted = groupName(req.name, req.label);
            const r = await updateChat(pick.chatId, { name: wanted, description: marker });
            if (r.ok) bindings.touch(req.root, { name: wanted });
            else ctx.note(fill(msg.bindRenameFailed, { error: r.error }));
            return { ok: true, kind: 'bind', chatId: pick.chatId, how: 'reused', name: r.ok ? wanted : (pick.name ?? pick.chatId) };
          }

          if (candidates.length && req.mode === undefined)
            return { ok: false, code: 4, message: fill(msg.bindCandidates, { n: candidates.length }), candidates };

          const owner = creds.ownerOpenId;
          if (!owner) return { ok: false, code: 4, message: msg.bindNoOwner };
          const name = groupName(req.name, req.label);
          try {
            const { chatId } = await channel.createChat({
              name,
              description: marker,
              inviteUserIds: [owner],
              userIdType: 'open_id',
            });
            const b: Binding = {
              root: req.root,
              label: req.label,
              chatId,
              name,
              paneId: req.paneId,
              claudeConfigDir: req.claudeConfigDir ?? null,
              away: false,
              lang: null,
              boundAt: now,
              releasedAt: null,
            };
            bindings.set(b);
            refreshPolicy();
            log('bind', { root: req.root, chatId, how: 'created' });
            return { ok: true, kind: 'bind', chatId, how: 'created', name };
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              code: /permission|99991672|scope/i.test(detail) ? 4 : 3,
              message: fill(msg.bindCreateFailed, { error: detail }),
            };
          }
        }

        case 'unbind': {
          const live = bindings.active(req.root);
          if (!live) return { ok: false, code: 1, message: msg.unbindNone };
          if (pendingFor(req.root)) return { ok: false, code: 4, message: msg.unbindPending };
          const name = live.name ?? live.chatId;
          if (req.dissolve) {
            // Nothing is touched until Feishu can be asked: a group that is
            // still there with no record of it is the one state to avoid.
            if (!connected) return notConnected();
            // The farewell goes out first, while the group is still live and
            // remote mode is still on for it — once deleteChat runs there may
            // be no group left to send it to.
            let announced: boolean | undefined;
            if (live.away) {
              const card = awayCard(live.label, false, t(langOf(live)).unbindDissolveFarewellBody, langOf(live), t(langOf(live)).unbindDissolveFarewellTitle);
              announced = await announce(req.root, live.chatId, card, false);
            }
            await relay.drop(live);
            const r = await deleteChat(live.chatId, name);
            // Refused or not, the record goes: the human said the group is
            // not wanted, and a stale record would only be offered back.
            bindings.remove(live.chatId);
            refreshPolicy();
            lastStatus.delete(req.root);
            log('unbind', { root: req.root, chatId: live.chatId, dissolved: r.ok });
            if (r.ok) return announced === undefined ? { ok: true, kind: 'unbind', chatId: live.chatId, name, dissolved: true } : { ok: true, kind: 'unbind', chatId: live.chatId, name, dissolved: true, announced };
            // The group stays; without its marker the scan will not offer it back.
            const cleared = await clearMarker(live.chatId);
            const problem = `${r.error} ${cleared.ok ? msg.dissolveMarkerCleared : fill(msg.dissolveMarkerKept, { error: cleared.error })}`;
            return announced === undefined
              ? { ok: true, kind: 'unbind', chatId: live.chatId, name, dissolved: false, problem }
              : { ok: true, kind: 'unbind', chatId: live.chatId, name, dissolved: false, problem, announced };
          }
          // Same reasoning as the dissolve branch above: the farewell goes
          // out while the group is still the project's live one. A pending
          // `ask` cannot land in the single await this send takes and then
          // be refused afterwards: the farewell already commits to closing
          // this channel, so re-checking and refusing here would leave a
          // farewell sent and the group still bound — worse than the rare
          // case this window allows (callers ask serially, one pending
          // question per project at a time).
          let announced: boolean | undefined;
          if (live.away) {
            const card = awayCard(live.label, false, t(langOf(live)).unbindFarewellBody, langOf(live), t(langOf(live)).unbindFarewellTitle);
            announced = await announce(req.root, live.chatId, card, false);
          }
          await relay.drop(live);
          bindings.release(req.root);
          refreshPolicy();
          lastStatus.delete(req.root);
          log('unbind', { root: req.root, chatId: live.chatId });
          return announced === undefined ? { ok: true, kind: 'unbind', chatId: live.chatId, name } : { ok: true, kind: 'unbind', chatId: live.chatId, name, announced };
        }

        case 'rename': {
          const live = bindings.active(req.root);
          if (!live) return { ok: false, code: 4, message: msg.renameNotBound };
          const problem = taskNameProblem(req.name);
          if (problem) return { ok: false, code: 1, message: problem };
          if (!connected) return notConnected();
          const wanted = groupName(req.name, live.label);
          const r = await updateChat(live.chatId, { name: wanted });
          if (!r.ok) return { ok: false, code: 3, message: r.error };
          bindings.touch(req.root, { paneId: req.paneId, claudeConfigDir: req.claudeConfigDir, name: wanted });
          log('rename', { root: req.root, chatId: live.chatId });
          return { ok: true, kind: 'rename', name: wanted };
        }

        case 'setAway': {
          if (!req.away) {
            // Switching off with nothing bound is nothing to do, not a mistake.
            const live = bindings.active(req.root);
            if (!live) return { ok: true, kind: 'ack' };
            // The off card goes out first, while remote mode is still on, so
            // the human on the phone is told before the channel actually
            // stops listening to them — flipping the switch first would leave
            // a window where messages they send are already ignored but no
            // card has told them so. Remote mode already off has nothing to
            // announce: no card, and `announced` is left unset.
            let announced: boolean | undefined;
            if (live.away) {
              const card = awayCard(live.label, false, t(langOf(live)).awayOffBody, langOf(live));
              announced = await announce(req.root, live.chatId, card, false);
            }
            await relay.drop(live);
            bindings.touch(req.root, { away: false, paneId: req.paneId, claudeConfigDir: req.claudeConfigDir });
            lastStatus.delete(req.root);
            log('away', { root: req.root, away: false });
            // `announced` is left off the reply entirely when there was
            // nothing to announce, rather than carried as an explicit
            // `undefined` — the field means "did the card reach Feishu", not
            // "was a card attempted at all".
            return announced === undefined ? { ok: true, kind: 'ack' } : { ok: true, kind: 'ack', announced };
          }

          const patch: Partial<Pick<Binding, 'paneId' | 'claudeConfigDir' | 'away' | 'lang'>> = { away: true, paneId: req.paneId, claudeConfigDir: req.claudeConfigDir };
          if (req.lang) patch.lang = req.lang;
          const b = bindings.touch(req.root, patch);
          if (!b) return { ok: false, code: 4, message: msg.notBound };
          lastStatus.delete(req.root);
          log('away', { root: req.root, away: true });
          // The daemon's own herdr view rides back on the ack, so the CLI can
          // warn when phone messages have nowhere to go.
          const view = await herdr.view();
          // The on card is built only once the language just recorded above
          // is on the binding, so it renders in the language the human just
          // asked for rather than whatever was there before this call.
          const card = awayCard(b.label, true, awayOnDetail(req.paneId, view, langOf(b)), langOf(b));
          const announced = await announce(req.root, b.chatId, card, true);
          return { ok: true, kind: 'ack', herdr: view, announced };
        }

        case 'notify': {
          const b = bindings.touch(req.root, { paneId: req.paneId, claudeConfigDir: req.claudeConfigDir, label: req.label });
          if (!b) return { ok: false, code: 4, message: msg.notBound };
          if (!connected) return notConnected();
          let payload;
          try {
            payload = validateNotify(req.payload);
          } catch (err) {
            if (err instanceof ValidationError) return { ok: false, code: 1, message: err.problems.join('\n') };
            throw err;
          }
          try {
            const sent = await channel.send(b.chatId, { card: notifyCard(payload, b.label) });
            rememberCard(sent.messageId, 'notify', payload.title);
            log('notify.sent', { root: b.root });
            return { ok: true, kind: 'ack' };
          } catch (err) {
            return { ok: false, code: 3, message: fill(msg.sendFailed, { error: err instanceof Error ? err.message : String(err) }) };
          }
        }

        case 'sendFile': {
          const b = bindings.touch(req.root, { paneId: req.paneId, claudeConfigDir: req.claudeConfigDir, label: req.label });
          if (!b) return { ok: false, code: 4, message: msg.notBound };
          if (!connected) return notConnected();
          const checked = resolveSendable(req.path, b.root);
          if ('error' in checked) return { ok: false, code: 1, message: checked.error };
          const { real, bytes } = checked;
          const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(real);
          const fileName = basename(real) || 'file';
          try {
            if (req.caption) await channel.send(b.chatId, { markdown: `**[${b.label}]** ${req.caption}` });
            // A Buffer bypasses the SDK's allowedFileDirs allowlist, which can
            // only be fixed at channel creation while bindings change at
            // runtime. The check above is stricter: the file must live inside
            // the calling project (or a temp dir), after realpath.
            await channel.send(
              b.chatId,
              isImage ? { image: { source: bytes } } : { file: { source: bytes, fileName } },
            );
            log('file.sent', { root: b.root, isImage, size: bytes.length });
            return { ok: true, kind: 'ack' };
          } catch (err) {
            return { ok: false, code: 3, message: fill(msg.sendFailed, { error: err instanceof Error ? err.message : String(err) }) };
          }
        }

        case 'ask': {
          const b = bindings.touch(req.root, { paneId: req.paneId, claudeConfigDir: req.claudeConfigDir, label: req.label });
          if (!b) return { ok: false, code: 4, message: msg.notBound };
          if (pendingFor(req.root)) return { ok: false, code: 4, message: msg.askPending };
          if (!connected) return notConnected();
          let payload: AskPayload;
          try {
            payload = validateAsk(req.payload);
          } catch (err) {
            if (err instanceof ValidationError) return { ok: false, code: 1, message: err.problems.join('\n') };
            throw err;
          }
          const reqId = randomUUID().replace(/-/g, '').slice(0, 16);
          const urgent = req.urgent === true;
          let messageId: string;
          try {
            const sent = await channel.send(b.chatId, {
              card: askCard({ payload, projectLabel: b.label, reqId, state: 'pending', urgent, lang: langOf(b) }),
            });
            messageId = sent.messageId;
          } catch (err) {
            return { ok: false, code: 3, message: fill(msg.sendFailed, { error: err instanceof Error ? err.message : String(err) }) };
          }
          rememberCard(messageId, 'ask', payload.title);
          log('ask.sent', { reqId, root: b.root, options: payload.options.length, select: payload.select, urgent });
          // Registered before anything else goes over the wire: the card is on
          // the phone from `send` on, and a tap that lands while the urgent flag
          // is still in flight must find its question.
          let settle!: (r: Response) => void;
          const result = new Promise<Response>((resolve) => {
            settle = resolve;
          });
          const closeLater = (state: 'timedout' | 'cancelled', res: Response): void => {
            void closeWithout(p, state, res).catch((err) => log('close.failed', { reqId, state, err: String(err).slice(0, 200) }));
          };
          const p: Pending = {
            reqId,
            root: b.root,
            chatId: b.chatId,
            messageId,
            label: b.label,
            payload,
            urgent,
            attempt: 0,
            settle,
            done: false,
            timer: setTimeout(() => {
              closeLater('timedout', {
                ok: false,
                code: 2,
                message: fill(msg.askTimedOut, { seconds: Math.round(req.timeoutMs / 1000) }),
              });
            }, req.timeoutMs),
          };
          pendings.set(reqId, p);
          // The client dying (a harness tool timeout) must not leave a dead
          // question on the phone.
          ctx.onClose(() => {
            if (!p.done) closeLater('cancelled', { ok: false, code: 3, message: msg.askClientGone });
          });
          if (urgent) {
            const r = await flagUrgent(messageId);
            if (!r.ok) ctx.note(fill(msg.urgentNotSent, { error: r.error }));
          }
          ctx.note(fill(msg.askNote, { seconds: Math.round(req.timeoutMs / 1000) }));
          return await result;
        }

        default:
          return { ok: false, code: 1, message: msg.ipcUnknownRequest };
      }
    },
  });

  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  writeFileSync(pidPath(), `${process.pid}\n`, { mode: 0o600 });
  log('daemon.started', { pid: process.pid, endpoint: ipcEndpoint() });
  setImmediate(sweepMedia);
  for (const sig of signals) process.on(sig, onSignal[sig]);
  void connectLoop().catch((err) => log('connect-loop.failed', { err: String(err).slice(0, 200) }));

  return { stop: () => stop('stop()'), done };
}
