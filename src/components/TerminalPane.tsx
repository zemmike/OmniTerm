import React, { useCallback, useEffect, useRef, useState } from 'react';
import PasteConfirmDialog from './PasteConfirmDialog';
import { decideHistoryKey, stepIndex } from '../historyNav';
import { WebglAddon } from '@xterm/addon-webgl';
import { assessCommand, type RiskAssessment } from '../risk';
import { Terminal, IDisposable, IMarker } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { OMNITERM_TOKEN, IS_DESKTOP } from '../token';
import { terminalTheme, XtermTheme } from '../themes';
import { TerminalSettings } from '../settings';
import { Search, X, ChevronUp, ChevronDown } from 'lucide-react';
import { terminalFileLinks } from '../fileLinks';
import { createPreOpenMessageQueue } from '../socketQueue';
import { applyTerminalSettingsWhenVisible } from '../terminalOptions';
import { focusedPaneText, terminalBufferToText } from '../terminalBufferText';
import { colorSchemeReport, schemeForBackground } from '../colorScheme';
import { decodeOsc52, readClipboardText, writeClipboardText } from '../clipboard';

export type { XtermTheme };

/** Open a URL through the desktop shell (validated there); fall back to a tab. */
function openExternal(url: string) {
  const bridge = (window as any).omniterm;
  if (IS_DESKTOP && typeof bridge?.openExternal === 'function') {
    bridge.openExternal(url);
    return;
  }
  if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
}

export interface PaneApi {
  copy(): void;
  paste(): Promise<void>;
  selectAll(): void;
  clear(): void;
  focus(): void;
  search(query: string, direction: 'next' | 'prev'): void;
  openSearch(): void;
  scrollToPrompt(direction: -1 | 1): void;
  /**
   * Everything the terminal currently holds, as plain text. Read-only by design:
   * the AI Reader observes the pane, it never writes to it.
   */
  readBuffer(): string;
  /** True while a full-screen program (herdr, vim, less) owns the pane. */
  isAlternateScreen(): boolean;
  /** True while the program owns the mouse and its own clipboard handling. */
  appOwnsClipboard(): boolean;
  send(text: string): void;
  /** Handles an app-level action coming from a shortcut. */
  runAction(actionId: string): boolean;
}

interface Props {
  sessionId: string;
  cwd?: string;
  active: boolean;
  visible: boolean;
  settings: TerminalSettings;
  onReady?: (info: {
    shell: string;
    pid: number | null;
    cwd: string;
    integration?: string;
  }) => void;
  onExit?: (code: number) => void;
  onCwdChange?: (cwd: string) => void;
  onFocusPane?: () => void;
  onAction?: (actionId: string, paneId: string) => void;
  registerApi?: (id: string, api: PaneApi | null) => void;
  home?: string;
  onOpenFilePath?: (path: string) => void;
}

/**
 * True when the foreground program is a full-screen app that owns the mouse and its
 * own clipboard behaviour: herdr, tmux with `mouse on`, htop, vim's visual mode.
 *
 * In that state OmniTerm must stay out of the way. Its own copy-on-select and
 * Ctrl+C/Ctrl+V clipboard handling replace the app's (herdr has its own selection and
 * paste), so they are skipped while the app is in charge. An explicit Copy/Paste from
 * the menu still works.
 */
function appOwnsClipboard(term: Terminal): boolean {
  const mouse = term.modes?.mouseTrackingMode ?? 'none';
  return mouse !== 'none' || term.buffer.active.type === 'alternate';
}

export default function TerminalPane({
  sessionId,
  cwd,
  active,
  visible,
  settings,
  onReady,
  onExit,
  onCwdChange,
  onFocusPane,
  onAction,
  registerApi,
  home = '',
  onOpenFilePath,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // Fitting a hidden or not-yet-laid-out pane computes a grid from a zero-sized
  // container, and the PTY is then resized to those invalid dimensions - which is what
  // corrupted the layout after a settings change, even while another tab was showing.
  // Every refit goes through this guard. It reads refs so it stays correct inside the
  // mount effect, which must not re-run (it closes over sessionId and cwd).
  const canFit = useCallback(() => {
    if (!visibleRef.current) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    const host = hostRef.current;
    return Boolean(host && host.clientWidth > 40 && host.clientHeight > 20);
  }, []);
  const safeFit = useCallback(() => {
    if (!canFit()) return;
    try {
      fitRef.current?.fit();
    } catch {
      /* not laid out yet */
    }
  }, [canFit]);
  const safeRefresh = useCallback(() => {
    if (!canFit()) return;
    const term = termRef.current;
    if (term) term.refresh(0, term.rows - 1);
  }, [canFit]);
  const searchRef = useRef<SearchAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<'connecting' | 'live' | 'reconnecting' | 'exited' | 'error'>(
    'connecting',
  );
  const intentionalExit = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuReturnRef = useRef<HTMLElement | null>(null);

  // Live settings via refs so handlers always see the current values without
  // re-creating the terminal.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // The line currently being typed, so Up/Down can filter history by prefix.
  const lineRef = useRef('');
  const historyRef = useRef<string[] | null>(null);
  const historyIndexRef = useRef(-1);
  const pendingHistory = useRef<{
    requestId: string;
    prefix: string;
    direction: -1 | 1;
    queued: number;
  } | null>(null);
  // The text the user had typed when they started walking history, so stepping
  // past the newest entry puts it back instead of leaving an empty line.
  const historyPrefixRef = useRef('');
  const webglRef = useRef<WebglAddon | null>(null);
  // True while the shell reports a command running (OSC 133 ;C .. ;D), which is
  // what stops Up/Down being taken from an interactive prompt.
  const programRunningRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const markersRef = useRef<IMarker[]>([]);
  // Whether the program in this pane asked to be told about colour-scheme changes
  // (DECSET 2031), and the scheme it would be told about.
  const sendRef = useRef<((msg: unknown) => void) | null>(null);
  const schemeNotifyRef = useRef(false);
  const schemeRef = useRef(schemeForBackground(terminalTheme(settings).background));
  const decorations = useRef<IDisposable[]>([]);
  const apiRef = useRef<PaneApi | null>(null);
  const cwdRef = useRef(cwd || home);
  const homeRef = useRef(home);
  homeRef.current = home;

  // A paste that is multi-line or matches a risk pattern waits here for the user
  // to read it. Nothing reaches the shell until they confirm.
  const [pastePrompt, setPastePrompt] = useState<{
    text: string;
    assessment: RiskAssessment;
  } | null>(null);

  /**
   * Single decision point for every paste route (Ctrl+V inside xterm, middle
   * click, the context menu, Ctrl+Shift+V): low-risk single-line text goes
   * straight through, anything else is held for review.
   */
  // A paste the user has already reviewed and approved. It comes back through onData
  // wrapped in bracketed-paste markers, and must not be held for review a second time,
  // which reopened the dialog and never delivered the text.
  const approvedPasteRef = useRef<string | null>(null);

  const decidePaste = useCallback((text: string, term: Terminal) => {
    const assessment = assessCommand(text);
    if (assessment.multiline || assessment.level !== 'low') {
      setPastePrompt({ text, assessment });
      return;
    }
    term.paste(text);
  }, []);

  const requestPaste = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const text = await readClipboardText();
    if (text) decidePaste(text, term);
  }, [decidePaste]);

  /**
   * Paste straight into the running program, no review gate.
   *
   * A full-screen app (herdr, tmux, vim) cannot read the system clipboard on its own —
   * it expects the terminal to deliver the text, exactly like a desktop terminal does.
   * Holding that paste for review would draw the dialog over the app and the paste
   * would never arrive, which is why Ctrl+V in herdr flickered and did nothing.
   */
  const pasteIntoApp = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const text = await readClipboardText();
    if (!text) return;
    term.paste(text);
    term.focus();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const s = settingsRef.current;
    const term = new Terminal({
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      cursorStyle: s.cursorStyle,
      cursorBlink: s.cursorBlink,
      scrollback: s.scrollback,
      theme: terminalTheme(s),
      allowTransparency: false,
      macOptionIsMeta: true,
      // Programs with mouse tracking (herdr, vim, tmux) own plain drags; Shift+drag
      // (Option+drag on macOS) still selects text for copying.
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
      convertEol: false,
      windowsPty: undefined,
      // Markers and decorations (command status labels, prompt jumping) are
      // gated behind this flag in xterm.js.
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    // Links: only http(s) reaches the OS, and only on Ctrl/Cmd+click or an
    // explicit click on an underlined link.
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        openExternal(uri);
      }),
    );
    const fileLinkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line =
          term.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) || '';
        const links = terminalFileLinks(line, cwdRef.current, homeRef.current).map((link) => ({
          range: {
            start: { x: link.start, y: bufferLineNumber },
            end: { x: link.end, y: bufferLineNumber },
          },
          text: link.text,
          activate(event: MouseEvent) {
            event.preventDefault();
            onOpenFilePath?.(link.path);
          },
          decorations: { pointerCursor: true, underline: true },
        }));
        callback(links.length ? links : undefined);
      },
    });

    host.innerHTML = '';
    term.open(host);
    /**
     * Re-fit against the *rendered* font.
     *
     * The first fit can run before the terminal font has loaded. xterm measures the
     * cell width from whatever font is active, so a fallback font measures wider
     * than the real one, the column count comes out too low, and the pane is left
     * with dead space on the right that never corrects itself because nothing
     * resizes afterwards. Fitting again on the next frame, when the font is ready,
     * and shortly after, closes that gap.
     */
    const refit = () => {
      try {
        fit.fit();
      } catch {
        /* layout not ready yet */
      }
    };
    try {
      fit.fit();
    } catch {
      /* container not laid out yet — the ResizeObserver below will retry */
    }
    const refitFrame = requestAnimationFrame(refit);
    const refitTimer = window.setTimeout(refit, 400);
    if (typeof document.fonts?.ready?.then === 'function') {
      void document.fonts.ready.then(refit);
    }
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;
    if (settingsRef.current.webglRenderer) webglRef.current = enableWebgl(term);

    // Ready to type straight away. The `active` effect below covers tab switches,
    // but on first launch the window itself may not have focus yet, in which case
    // the pane is focused and still receives nothing.
    const refocus = () => {
      if (activeRef.current) term.focus();
    };
    refocus();
    window.addEventListener('focus', refocus);

    // ------------------------------------------------------------- transport
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:${location.port}/term?token=${encodeURIComponent(OMNITERM_TOKEN)}`;
    const ws = new WebSocket(url);
    wsRef.current = ws;
    const outbound = createPreOpenMessageQueue<unknown>((msg) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    });
    const send = (msg: unknown) => outbound.send(msg);
    sendRef.current = send;

    // ------------------------------------------------- colour scheme protocol
    //
    // Programs read the terminal's colours once at startup and then keep them, which is
    // why a theme change did not reach a session running inside a multiplexer. The
    // standards answer is the colour-scheme protocol: answer `CSI ? 996 n` with the
    // current scheme, and when a program has enabled DECSET 2031 tell it the scheme
    // changed so it can re-probe OSC 10/11 rather than cache a stale palette.
    const schemeQuery = term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
      if (params.length === 1 && params[0] === 996) {
        send({ type: 'input', data: colorSchemeReport(schemeRef.current) });
        return true;
      }
      return false;
    });
    const schemeOn = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (params.includes(2031)) {
        schemeNotifyRef.current = true;
        return true;
      }
      return false;
    });
    const schemeOff = term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (params.includes(2031)) {
        schemeNotifyRef.current = false;
        return true;
      }
      return false;
    });
    decorations.current.push(schemeQuery, schemeOn, schemeOff);

    ws.onopen = () => {
      // The backend requires `start` before every input/history frame. Anything
      // typed during startup is therefore queued and flushed only after start.
      outbound.open({ type: 'start', sessionId, cwd, cols: term.cols, rows: term.rows });
    };

    ws.onmessage = (event) => {
      let msg: any;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'command-start') {
        programRunningRef.current = true;
      } else if (msg.type === 'command-end') {
        programRunningRef.current = false;
      } else if (msg.type === 'data') {
        term.write(msg.data);
      } else if (msg.type === 'ready') {
        programRunningRef.current = false;
        cwdRef.current = msg.cwd || cwdRef.current;
        setStatus('live');
        onReady?.({
          shell: msg.shell,
          pid: msg.pid ?? null,
          cwd: msg.cwd,
          integration: msg.integration,
        });
      } else if (msg.type === 'exit') {
        intentionalExit.current = true;
        setStatus('exited');
        onExit?.(msg.exitCode);
      } else if (msg.type === 'cwd') {
        cwdRef.current = msg.cwd || cwdRef.current;
        onCwdChange?.(msg.cwd);
      } else if (msg.type === 'history-result') {
        const pending = pendingHistory.current;
        if (pending && pending.requestId === msg.requestId) {
          historyRef.current = Array.isArray(msg.items) ? msg.items : [];
          pendingHistory.current = null;
          // The first reveal always shows the newest match, whichever arrow asked
          // for it; only later presses move in the pressed direction.
          const first = historyIndexRef.current === -1;
          const direction: -1 | 1 = first ? -1 : pending.direction;
          for (let i = 0; i < Math.max(1, pending.queued); i += 1) {
            if (!applyHistory(direction)) break;
          }
        }
      } else if (msg.type === 'command') {
        cwdRef.current = msg.cwd || cwdRef.current;
        if (msg.cwd) onCwdChange?.(msg.cwd);
        decorateCommand(msg);
      } else if (msg.type === 'error') {
        setError(msg.message);
        setStatus('error');
      }
    };

    ws.onerror = () => {
      setStatus('error');
      setError(`cannot reach the terminal service on ${location.host}`);
    };

    ws.onclose = () => {
      if (!termRef.current) return;
      // The backend keeps a session alive after a socket closes (tab switches,
      // remounts), so treat it as a reconnect, not a dead shell.
      setStatus((prev) => (prev === 'live' ? 'reconnecting' : prev));
    };

    // ------------------------------------------------------------ decorations
    function decorateCommand(msg: {
      exitCode: number | null;
      durationMs?: number | null;
      command?: string;
    }) {
      try {
        decorateCommandInner(msg);
      } catch {
        /* decorations are a nicety: never let them break the terminal */
      }
    }

    function decorateCommandInner(msg: {
      exitCode: number | null;
      durationMs?: number | null;
      command?: string;
    }) {
      if (
        typeof term.registerMarker !== 'function' ||
        typeof term.registerDecoration !== 'function'
      )
        return;
      const marker = term.registerMarker(0);
      if (!marker) return;
      const ok = msg.exitCode === 0;
      const bits: string[] = [];
      if (msg.exitCode !== null && msg.exitCode !== undefined) bits.push(`exit ${msg.exitCode}`);
      if (msg.durationMs != null)
        bits.push(
          `${msg.durationMs >= 1000 ? `${(msg.durationMs / 1000).toFixed(1)}s` : `${msg.durationMs}ms`}`,
        );
      const label = bits.join(' · ');
      markersRef.current.push(marker);
      if (markersRef.current.length > 200) {
        const dropped = markersRef.current.shift();
        try {
          dropped?.dispose();
        } catch {
          /* already gone */
        }
      }

      if (!settingsRef.current.commandDecorations || !label) return;
      const width = Math.min(22, term.cols);
      const dec = term.registerDecoration({
        marker,
        width,
        x: Math.max(0, term.cols - width),
        layer: 'top',
        backgroundColor: ok ? 'rgba(34,197,94,0.14)' : 'rgba(248,113,113,0.16)',
        overviewRulerOptions: { color: ok ? '#22C55E' : '#F87171', position: 'right' },
      });
      dec?.onRender((el) => {
        el.textContent = ok && msg.exitCode === 0 ? label : `✗ ${label}`;
        // The renderer anchors the element at its column and ignores `x`, so the
        // position is forced here: full-row width, text against the right edge.
        el.style.cssText =
          `position:absolute;left:0;right:0;width:100%;text-align:right;padding-right:10px;` +
          `color:${ok ? '#22C55E' : '#F87171'};opacity:0.9;font-size:11px;pointer-events:none;`;
      });
      if (dec) decorations.current.push(dec);
      if (decorations.current.length > 100) decorations.current.shift()?.dispose();
    }

    // ------------------------------------------------------------- input side
    const dataSub = term.onData((data) => {
      // Bracketed paste (xterm wraps pastes in \x1b[200~ … \x1b[201~ when the
      // shell enables it, which bash and zsh do by default). This is the choke
      // point every paste passes through, so the review gate lives here: a
      // multi-line or risky paste is held, and not a byte of it reaches the shell.
      const pasted = bracketedPasteContent(data);
      const approved = pasted !== null && approvedPasteRef.current !== null;
      approvedPasteRef.current = null;
      if (pasted !== null && !approved) {
        const assessment = assessCommand(pasted);
        if (assessment.multiline || assessment.level !== 'low') {
          setPastePrompt({ text: pasted, assessment });
          return;
        }
      }

      // Track the line under the cursor so Up/Down can use it as a prefix.
      for (const ch of data) {
        if (ch === '\r' || ch === '\n') {
          lineRef.current = '';
          historyRef.current = null;
          historyIndexRef.current = -1;
        } else if (ch === '\u007f' || ch === '\b') {
          lineRef.current = lineRef.current.slice(0, -1);
        } else if (ch === '\u0003' || ch === '\u0015' || ch === '\u000c') {
          lineRef.current = '';
        } else if (ch >= ' ') {
          lineRef.current += ch;
        }
      }
      send({ type: 'input', data });
    });

    function applyHistory(direction: -1 | 1) {
      const items = historyRef.current;
      if (!items || items.length === 0) return false;
      const idx = stepIndex(historyIndexRef.current, direction, items.length);
      if (idx === null) {
        // Past the newest entry: put back what the user had typed, rather than
        // wiping the line.
        historyIndexRef.current = -1;
        const restore = historyPrefixRef.current;
        send({ type: 'input', data: `\u0015${restore}` });
        lineRef.current = restore;
        return true;
      }
      historyIndexRef.current = idx;
      const entry = items[idx];
      // Ctrl+U kills the current line, then the entry is typed in its place.
      send({ type: 'input', data: `\u0015${entry}` });
      lineRef.current = entry;
      return true;
    }

    function requestHistory(prefix: string, direction: -1 | 1) {
      const inFlight = pendingHistory.current;
      if (inFlight) {
        // Another press arrived before the answer: remember it so it still counts.
        inFlight.queued += 1;
        inFlight.direction = direction;
        return;
      }
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      pendingHistory.current = { requestId, prefix, direction, queued: 1 };
      historyPrefixRef.current = prefix;
      historyIndexRef.current = -1;
      send({ type: 'history', prefix, limit: 400, requestId });
    }

    // Prefix-filtered history: typing `git` then Up cycles only git commands.
    // Note: attachCustomKeyEventHandler returns void (it replaces the handler),
    // so there is nothing to dispose here.
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== 'keydown') return true;
      const s2 = settingsRef.current;

      // Ctrl+C with a selection copies instead of sending SIGINT (Windows Terminal
      // behaviour); without a selection it still interrupts.
      //
      // Ctrl+V / Ctrl+Shift+V always paste. At a shell prompt the text goes through the
      // review gate; inside a full-screen program it is delivered directly, because the
      // program cannot read the clipboard itself and a dialog would steal the paste.
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        const key = event.key.toLowerCase();
        const ownsClipboard = appOwnsClipboard(term);
        if (key === 'v' && (ownsClipboard || !event.shiftKey)) {
          event.preventDefault();
          if (ownsClipboard) void pasteIntoApp();
          else void requestPaste();
          return false;
        }
        if (key === 'c' && !event.shiftKey && !ownsClipboard && term.hasSelection()) {
          void writeClipboardText(term.getSelection());
          term.clearSelection();
          event.preventDefault();
          return false;
        }
      }

      // App-level shortcuts are handled by the parent (TerminalView).
      if (
        (event.ctrlKey && event.shiftKey) ||
        (event.ctrlKey && !event.shiftKey && ['PageUp', 'PageDown', 'Tab'].includes(event.key))
      ) {
        // let the parent's window listener deal with it
        return true;
      }

      if (s2.prefixHistory) {
        const action = decideHistoryKey({
          key: event.key,
          enabled: s2.prefixHistory,
          modifierHeld: event.ctrlKey || event.altKey || event.metaKey || event.shiftKey,
          interactiveProgram:
            programRunningRef.current ||
            term.buffer.active.type === 'alternate' ||
            Boolean(term.modes?.applicationCursorKeysMode) ||
            Boolean(term.modes?.applicationKeypadMode),
          prefix: lineRef.current.trim(),
          cachedCount: historyRef.current ? historyRef.current.length : 0,
        });
        if (action.kind === 'step') {
          applyHistory(action.direction);
          event.preventDefault();
          return false;
        }
        if (action.kind === 'request') {
          // This covers the empty line too: with nothing typed, walk the whole
          // history instead of handing the key to the shell, which is what made
          // Up appear dead.
          requestHistory(action.prefix, action.direction);
          event.preventDefault();
          return false;
        }
        if (historyRef.current) {
          historyRef.current = null;
          historyIndexRef.current = -1;
        }
      }
      return true;
    });

    // ---------------------------------------------------------- mouse & focus
    const onMouseDown = (event: MouseEvent) => {
      onFocusPane?.();
      setMenu(null);
      if (event.button === 0) {
        // Clicking the terminal should always give it the keyboard.
        term.focus();
      }
    };
    const onAuxClick = (event: MouseEvent) => {
      // Middle click pastes, like an X11 terminal — unless the program wants the mouse.
      if (event.button === 1 && settingsRef.current.middleClickPaste && !appOwnsClipboard(term)) {
        event.preventDefault();
        void requestPaste();
      }
    };
    const onContextMenu = (event: MouseEvent) => {
      // A full-screen program may bind right-click itself; its menu wins.
      if (!settingsRef.current.contextMenu || appOwnsClipboard(term)) return;
      event.preventDefault();
      const rect = host.getBoundingClientRect();
      setMenu({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    };
    host.addEventListener('mousedown', onMouseDown);
    host.addEventListener('auxclick', onAuxClick);
    host.addEventListener('contextmenu', onContextMenu);

    // Copy on select, if enabled — and only when OmniTerm owns the interaction. In a
    // full-screen app the selection belongs to the program (herdr keeps its own).
    const selSub = term.onSelectionChange(() => {
      const text = term.getSelection();
      if (
        settingsRef.current.copyOnSelect &&
        text &&
        document.hasFocus() &&
        !appOwnsClipboard(term)
      ) {
        void writeClipboardText(text);
      }
    });

    // OSC 52: a program (herdr, tmux, vim, ssh sessions) asking to set the clipboard.
    // Writes only; a read request is ignored so output can never exfiltrate the clipboard.
    const osc52Sub = term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52(data);
      if (text) void writeClipboardText(text);
      return true;
    });

    // Keep PTY and grid in step.
    const resizeSub = term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
    const observer = new ResizeObserver(() => {
      safeFit();
    });
    observer.observe(host);
    const onWindowResize = () => {
      safeFit();
    };
    window.addEventListener('resize', onWindowResize);
    requestAnimationFrame(() => {
      safeFit();
      safeRefresh();
    });
    if (typeof (document as any).fonts?.ready?.then === 'function') {
      (document as any).fonts.ready.then(() => {
        safeFit();
        safeRefresh();
      });
    }

    const api: PaneApi = {
      copy: () => {
        const text = term.getSelection();
        if (text) void writeClipboardText(text);
      },
      paste: async () => {
        await requestPaste();
      },
      selectAll: () => term.selectAll(),
      clear: () => term.clear(),
      // A full-screen program may be a multiplexer showing panes side by side
      // (tmux, zellij, screen, herdr); read only the pane holding the cursor.
      readBuffer: () =>
        term.buffer.active.type === 'alternate'
          ? focusedPaneText(term.buffer.active, term.cols, term.rows)
          : terminalBufferToText(term.buffer.active),
      isAlternateScreen: () => term.buffer.active.type === 'alternate',
      appOwnsClipboard: () => appOwnsClipboard(term),
      focus: () => term.focus(),
      search: (query, direction) => {
        if (!query) return;
        if (direction === 'next') search.findNext(query, { incremental: true });
        else search.findPrevious(query, { incremental: true });
      },
      openSearch: () => setSearchOpen(true),
      scrollToPrompt: (direction) => jumpToPrompt(direction),
      send: (text: string) => send({ type: 'input', data: text }),
      runAction: (actionId: string) => {
        switch (actionId) {
          case 'copy':
            api.copy();
            return true;
          case 'paste':
            void api.paste();
            return true;
          case 'selectAll':
            term.selectAll();
            return true;
          case 'clear':
            term.clear();
            return true;
          case 'search':
            setSearchOpen(true);
            return true;
          case 'prevPrompt':
            jumpToPrompt(-1);
            return true;
          case 'nextPrompt':
            jumpToPrompt(1);
            return true;
          default:
            return false;
        }
      },
    };
    apiRef.current = api;
    registerApi?.(sessionId, api);

    function jumpToPrompt(direction: -1 | 1) {
      markersRef.current = markersRef.current.filter((m) => !m.isDisposed);
      if (markersRef.current.length === 0) return;
      const top = term.buffer.active.viewportY;
      const lines = markersRef.current.map((m) => m.line).sort((a, b) => a - b);
      const target =
        direction === -1
          ? [...lines].reverse().find((l) => l < top - 1)
          : lines.find((l) => l > top + 1);
      if (target !== undefined) term.scrollToLine(Math.max(0, target - 1));
    }

    return () => {
      registerApi?.(sessionId, null);
      apiRef.current = null;
      observer.disconnect();
      window.removeEventListener('focus', refocus);
      cancelAnimationFrame(refitFrame);
      clearTimeout(refitTimer);
      window.removeEventListener('resize', onWindowResize);
      host.removeEventListener('mousedown', onMouseDown);
      host.removeEventListener('auxclick', onAuxClick);
      host.removeEventListener('contextmenu', onContextMenu);
      dataSub.dispose();
      selSub.dispose();
      osc52Sub.dispose();
      resizeSub.dispose();
      fileLinkProvider.dispose();
      decorations.current.forEach((d) => {
        try {
          d.dispose();
        } catch {
          /* ignore */
        }
      });
      markersRef.current.forEach((m) => {
        try {
          m.dispose();
        } catch {
          /* ignore */
        }
      });
      decorations.current = [];
      markersRef.current = [];
      try {
        outbound.clear();
        ws.close();
      } catch {
        /* ignore */
      }
      term.dispose();
      termRef.current = null;
    };
    // Reconnect only when the session or its cwd changes: live settings are read
    // through settingsRef, and re-running this effect would tear down and
    // respawn the running PTY, so the callbacks (onReady, onExit, onCwdChange,
    // onFocusPane, registerApi) it closes over are deliberately not dependencies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, cwd, requestPaste, pasteIntoApp]);

  // Live option updates: theme, font and cursor change without a reconnect.
  //
  // A theme-only change must not refit: the grid is unchanged, and refitting a hidden
  // pane is what resized the PTY against an empty container. Only a change that moves
  // the cell size refits, and only while this pane is the visible one.
  const fontKey = [
    settings.fontFamily,
    settings.fontSize,
    settings.lineHeight,
    (settings as { letterSpacing?: number }).letterSpacing,
  ].join('|');
  const previousFontKey = useRef(fontKey);
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const fontChanged = previousFontKey.current !== fontKey;
    const applied = applyTerminalSettingsWhenVisible(term.options, {
      settings,
      visible,
      fontChanged,
      refit: safeFit,
      refresh: safeRefresh,
    });
    if (!applied) return;
    previousFontKey.current = fontKey;

    // Tell the pane's program when the scheme it read at startup is no longer true.
    const scheme = schemeForBackground(terminalTheme(settings).background);
    if (scheme !== schemeRef.current) {
      schemeRef.current = scheme;
      if (schemeNotifyRef.current) {
        sendRef.current?.({ type: 'input', data: colorSchemeReport(scheme) });
      }
    }

    // The renderer switches live, so the difference is measurable without
    // reopening the app.
    if (settings.webglRenderer && !webglRef.current) {
      webglRef.current = enableWebgl(term);
    } else if (!settings.webglRenderer && webglRef.current) {
      webglRef.current.dispose();
      webglRef.current = null;
      console.debug('[renderer] dom (webgl disabled in settings)');
    }
    // No refit here: a colour change leaves the grid alone. It does need a repaint
    // though - the renderer keeps the old palette on screen otherwise, which shows up
    // as half the text going black after a theme switch.
  }, [settings, fontKey, visible, safeFit, safeRefresh]);

  useEffect(() => {
    if (!visible) return;
    // Back on screen: the grid may have been sized while this pane was hidden, so fit
    // once and repaint, then take focus.
    requestAnimationFrame(() => {
      safeFit();
      safeRefresh();
    });
    if (active) termRef.current?.focus();
  }, [active, visible, safeFit, safeRefresh]);

  useEffect(() => {
    if (!searchOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSearchOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchOpen]);

  // The context menu behaves like a real menu: focus moves to the first item
  // when it opens, Escape closes it, and focus goes back to the terminal after.
  useEffect(() => {
    if (!menu) return;
    menuReturnRef.current = (document.activeElement as HTMLElement | null) ?? null;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])');
    first?.focus();

    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenu(null);
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey, true);
      const returnTo = menuReturnRef.current;
      if (returnTo && returnTo.isConnected) returnTo.focus();
    };
  }, [menu]);

  const copy = useCallback(() => apiRef.current?.copy(), []);
  const paste = useCallback(() => apiRef.current?.paste(), []);
  const selectAll = useCallback(() => apiRef.current?.selectAll(), []);
  const clearScreen = useCallback(() => apiRef.current?.clear(), []);

  return (
    <div
      className="relative w-full h-full"
      style={{ background: terminalTheme(settings).background }}
    >
      <div
        ref={hostRef}
        role="log"
        aria-live="polite"
        aria-label="Terminal output"
        className="absolute inset-0 px-2 py-1"
        onMouseDown={() => onFocusPane?.()}
        style={{ cursor: 'text' }}
      />

      {status !== 'live' && (
        <div
          role="status"
          aria-live="polite"
          className="absolute left-2 bottom-1 text-[10px] px-1.5 py-0.5 rounded bg-black/60 text-[#EAB308] pointer-events-none"
        >
          {status === 'connecting' && 'starting shell…'}
          {status === 'reconnecting' && 'reconnecting…'}
          {status === 'error' && `error: ${error}`}
          {status === 'exited' && 'shell exited — close this pane or open a new tab'}
        </div>
      )}

      {searchOpen && (
        <div
          role="search"
          aria-label="Search terminal scrollback"
          className="absolute top-1 right-2 z-20 flex items-center gap-1 bg-[#161618] border border-[#2A2A2E] rounded px-2 py-1 shadow-lg"
        >
          <Search aria-hidden="true" className="w-3.5 h-3.5 text-[#88888E]" />
          <input
            autoFocus
            aria-label="Search scrollback"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              searchRef.current?.findNext(e.target.value, { incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (e.shiftKey) {
                  searchRef.current?.findPrevious(searchQuery);
                } else {
                  searchRef.current?.findNext(searchQuery);
                }
              }
            }}
            placeholder="search scrollback"
            className="bg-transparent outline-none text-[11px] text-[#E0E0E5] w-40 font-mono focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#00FF41]"
          />
          <button
            title="Previous"
            aria-label="Previous match"
            onClick={() => searchRef.current?.findPrevious(searchQuery)}
            className="text-[#88888E] hover:text-[#E0E0E5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00FF41]"
          >
            <ChevronUp aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
          <button
            title="Next"
            aria-label="Next match"
            onClick={() => searchRef.current?.findNext(searchQuery)}
            className="text-[#88888E] hover:text-[#E0E0E5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00FF41]"
          >
            <ChevronDown aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
          <button
            title="Close"
            aria-label="Close search"
            onClick={() => setSearchOpen(false)}
            className="text-[#88888E] hover:text-[#E0E0E5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00FF41]"
          >
            <X aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Terminal actions"
          className="absolute z-30 min-w-[170px] bg-[#161618] border border-[#2A2A2E] rounded shadow-2xl py-1 text-[11px] text-[#E0E0E5]"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {[
            { label: 'Copy', hint: 'Ctrl+Shift+C', run: copy, disabled: false },
            { label: 'Paste', hint: 'Ctrl+Shift+V', run: paste, disabled: false },
            { label: 'Select all', hint: 'Ctrl+Shift+A', run: selectAll, disabled: false },
            {
              label: 'Search…',
              hint: 'Ctrl+Shift+F',
              run: () => setSearchOpen(true),
              disabled: false,
            },
            { label: 'Clear screen', hint: 'Ctrl+Shift+K', run: clearScreen, disabled: false },
          ].map((item) => (
            <button
              key={item.label}
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                item.run();
                setMenu(null);
              }}
              className="w-full flex items-center justify-between gap-6 px-3 py-1.5 hover:bg-[#202024] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00FF41]"
            >
              <span>{item.label}</span>
              <span className="text-[10px] text-[#55555E]" aria-hidden="true">
                {item.hint}
              </span>
            </button>
          ))}
          <div className="h-px bg-[#2A2A2E] my-1" role="separator" />
          <button
            role="menuitem"
            onClick={() => {
              onAction?.('splitRight', sessionId);
              setMenu(null);
            }}
            className="w-full flex items-center justify-between gap-6 px-3 py-1.5 hover:bg-[#202024] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00FF41]"
          >
            <span>Split right</span>
            <span className="text-[10px] text-[#55555E]" aria-hidden="true">
              Ctrl+Shift+E
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              onAction?.('splitDown', sessionId);
              setMenu(null);
            }}
            className="w-full flex items-center justify-between gap-6 px-3 py-1.5 hover:bg-[#202024] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00FF41]"
          >
            <span>Split down</span>
            <span className="text-[10px] text-[#55555E]" aria-hidden="true">
              Ctrl+Shift+O
            </span>
          </button>
        </div>
      )}
      {pastePrompt && (
        <PasteConfirmDialog
          text={pastePrompt.text}
          assessment={pastePrompt.assessment}
          onCancel={() => setPastePrompt(null)}
          onConfirm={(edited) => {
            const text = edited.trim() ? edited : pastePrompt.text;
            // The dialog is editable, so the text that lands on the shell is the one
            // the user approved on screen, not the clipboard's original bytes.
            setPastePrompt(null);
            approvedPasteRef.current = text;
            termRef.current?.paste(text);
            approvedPasteRef.current = null;
            // Hand the keyboard back to the pane that received the paste, so the
            // cursor is live and the next keystroke edits what was just pasted.
            termRef.current?.focus();
            onFocusPane?.();
          }}
        />
      )}
    </div>
  );
}

/**
 * Turn on xterm's WebGL renderer, falling back to the DOM renderer.
 *
 * The DOM renderer is xterm's default and the app's biggest throughput ceiling,
 * but WebGL is not universally available: headless displays, virtual machines and
 * older drivers can refuse a context, and a live context can be lost when the GPU
 * resets. Both cases must degrade to a working terminal rather than a blank pane,
 * so every failure path disposes the addon and leaves the DOM renderer in place.
 */
function enableWebgl(term: Terminal): WebglAddon | null {
  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      console.debug('[renderer] webgl context lost - falling back to dom');
      addon.dispose();
    });
    term.loadAddon(addon);
    console.debug('[renderer] webgl');
    return addon;
  } catch (err) {
    console.debug('[renderer] dom (webgl unavailable:', (err as Error)?.message ?? err, ')');
    return null;
  }
}

/**
 * Returns the text of a bracketed paste, or null when the data is ordinary
 * keystrokes. The markers are what xterm.js emits when a shell has bracketed
 * paste enabled (bash and zsh do by default); without them we cannot tell a paste
 * from typing, which is why the explicit paste routes also go through the gate.
 */
function bracketedPasteContent(data: string): string | null {
  const START = '\x1b[200~';
  const END = '\x1b[201~';
  if (!data.startsWith(START)) return null;
  const body = data.endsWith(END)
    ? data.slice(START.length, -END.length)
    : data.slice(START.length);
  return body;
}
