import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { displayTaskId } from '../taskId.js';
import type {
  TerminalFrame,
  WebSocketConnectionStatus,
  TerminalStageCompletePayload,
} from '../types/websocket.js';
import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit';
import { MAX_TERMINAL_FRAMES } from '../hooks/useTerminalSocket.js';

export interface TerminalConsoleProps {
  frames?: TerminalFrame[];
  onClear?: () => void;
  onCopy?: (copiedText: string) => void;
  status?: WebSocketConnectionStatus;
  reconnectAttempts?: number;
  activeProcessId?: string;
  activeTaskId?: string;
  title?: string;
  autoScroll?: boolean;
  onAutoScrollChange?: (enabled: boolean) => void;
  maxBufferLines?: number;
  initialContent?: string;
  className?: string;
}

export const BAYMAX_TERMINAL_THEME = {
  background: '#16223a',
  foreground: '#fafcfd',
  cursor: '#5885af',
  cursorAccent: '#16223a',
  selectionBackground: 'rgba(88, 133, 175, 0.4)',
  black: '#16223a',
  red: '#b8595c',
  green: '#4a8b6f',
  yellow: '#b88a3a',
  blue: '#41729f',
  magenta: '#7c5295',
  cyan: '#5885af',
  white: '#fafcfd',
  brightBlack: '#6b7d8c',
  brightRed: '#dc2626',
  brightGreen: '#16a34a',
  brightYellow: '#d97706',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#ffffff',
};

/**
 * Remove ANSI escape sequences from a string for plain text representation.
 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Format a TerminalFrame into a printable ANSI string for xterm.js consumption.
 */
export function formatTerminalFrame(frame: TerminalFrame): string {
  const content: string =
    typeof frame.chunk === 'string'
      ? frame.chunk
      : typeof frame.data === 'string'
        ? frame.data
        : '';

  switch (frame.type) {
    case 'stdout':
    case 'stderr':
      return content;
    case 'system':
      return `\r\n\x1b[36m[baymax]\x1b[0m ${content}\r\n`;
    case 'exit': {
      const payload = frame.data as TerminalStageCompletePayload | undefined;
      const code = payload?.exitCode ?? (frame as { exitCode?: number | null }).exitCode ?? 0;
      const color = code === 0 ? '\x1b[32m' : '\x1b[31m';
      return `\r\n${color}[process exited with code ${code}]\x1b[0m\r\n`;
    }
    case 'error': {
      const errMsg =
        typeof frame.data === 'string'
          ? frame.data
          : ((frame.data as { message?: string } | undefined)?.message ?? content);
      return `\r\n\x1b[31m[error] ${errMsg}\x1b[0m\r\n`;
    }
    case 'spawn':
      return `\r\n\x1b[34m[spawned process ${frame.processId || ''}]\x1b[0m\r\n`;
    case 'clear':
      return '\x1b[2J\x1b[3J\x1b[H';
    default:
      return content;
  }
}

/**
 * Check if the terminal viewport position is at or near the bottom of the buffer.
 */
export function isScrollAtBottom(viewportY: number, baseY: number, tolerance: number = 1): boolean {
  return viewportY >= baseY - tolerance;
}

export function TerminalConsole({
  frames = [],
  onClear,
  onCopy,
  status = 'connected',
  reconnectAttempts = 0,
  activeProcessId,
  activeTaskId,
  title = 'Live Terminal Stream',
  autoScroll = true,
  onAutoScrollChange,
  maxBufferLines = 2000,
  initialContent = '',
  className = '',
}: TerminalConsoleProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XtermTerminal | null>(null);
  const fitAddonRef = useRef<XtermFitAddon | null>(null);

  const [isClient, setIsClient] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [userScrolledUp, setUserScrolledUp] = useState<boolean>(false);

  // Store raw text buffer for Copy All functionality and fallback rendering
  const bufferHistoryRef = useRef<string[]>(initialContent ? [initialContent] : []);
  // The last frame already written. Tracked by identity, not count, because the caller keeps a
  // bounded window: once it is full, the array length stops growing while new frames arrive.
  const lastWrittenFrameRef = useRef<TerminalFrame | null>(null);

  // Determine active auto-scroll policy: user scroll-up temporarily overrides prop
  const effectiveAutoScroll = autoScroll && !userScrolledUp;

  // Track client hydration
  useEffect(() => {
    setIsClient(true);
  }, []);

  // Initialize xterm.js instance on client mount
  useEffect(() => {
    if (typeof window === 'undefined' || !containerRef.current) {
      return;
    }

    let isDisposed = false;

    // Load xterm modules dynamically to preserve SSR and non-browser test safety
    Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
      .then(([{ Terminal }, { FitAddon }]) => {
        if (isDisposed || !containerRef.current) return;

        const term = new Terminal({
          theme: BAYMAX_TERMINAL_THEME,
          fontFamily: 'ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace',
          fontSize: 13,
          lineHeight: 1.4,
          scrollback: maxBufferLines,
          convertEol: true,
          cursorBlink: true,
          cursorStyle: 'bar',
          disableStdin: true, // Non-interactive display terminal per Baymax architecture
        });

        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);

        // The container holds nothing React renders, so xterm may own it: clearing React's own
        // nodes here made React's later removal of the fallback throw and unmount the app.
        term.open(containerRef.current);

        try {
          fitAddon.fit();
        } catch {
          // Ignore fit errors if container has zero size during initial layout pass
        }

        terminalRef.current = term;
        fitAddonRef.current = fitAddon;

        // Populate initial content if present
        if (bufferHistoryRef.current.length > 0) {
          bufferHistoryRef.current.forEach((chunk) => term.write(chunk));
        }

        // Detect user scrolling to control smart auto-scroll
        term.onScroll(() => {
          const buffer = term.buffer.active;
          const atBottom = isScrollAtBottom(buffer.viewportY, buffer.baseY);

          if (!atBottom) {
            setUserScrolledUp(true);
            onAutoScrollChange?.(false);
          } else {
            setUserScrolledUp(false);
            onAutoScrollChange?.(true);
          }
        });

        // Setup ResizeObserver for responsive terminal fitting
        const resizeObserver = new ResizeObserver(() => {
          if (!isDisposed && fitAddonRef.current) {
            try {
              fitAddonRef.current.fit();
            } catch {
              // Safe fallback for transient zero-dimension layout states
            }
          }
        });

        if (containerRef.current) {
          resizeObserver.observe(containerRef.current);
        }

        return () => {
          resizeObserver.disconnect();
        };
      })
      .catch((err) => {
        console.warn('Failed to initialize xterm.js terminal canvas:', err);
      });

    return () => {
      isDisposed = true;
      if (terminalRef.current) {
        terminalRef.current.dispose();
        terminalRef.current = null;
        fitAddonRef.current = null;
      }
    };
  }, [maxBufferLines]);

  // Stream new frames into the terminal instance
  useEffect(() => {
    if (frames.length === 0) {
      if (lastWrittenFrameRef.current) {
        // Frames were reset externally
        lastWrittenFrameRef.current = null;
        bufferHistoryRef.current = [];
        terminalRef.current?.clear();
      }
      return;
    }

    // Everything after the last written frame is new; if it has been trimmed away, all of it is.
    const startIndex = lastWrittenFrameRef.current
      ? frames.lastIndexOf(lastWrittenFrameRef.current) + 1
      : 0;
    if (startIndex >= frames.length) {
      return;
    }

    const term = terminalRef.current;
    for (let i = startIndex; i < frames.length; i++) {
      const frame = frames[i];
      if (!frame) continue;

      const formatted = formatTerminalFrame(frame);
      bufferHistoryRef.current.push(formatted);

      if (term) {
        term.write(formatted);
      }
    }

    lastWrittenFrameRef.current = frames[frames.length - 1];
    if (bufferHistoryRef.current.length > MAX_TERMINAL_FRAMES) {
      bufferHistoryRef.current.splice(0, bufferHistoryRef.current.length - MAX_TERMINAL_FRAMES);
    }

    // Apply auto-scroll if enabled and user has not scrolled up
    if (term && effectiveAutoScroll) {
      term.scrollToBottom();
    }
  }, [frames, effectiveAutoScroll]);

  // Jump to bottom action
  const handleScrollToBottom = useCallback(() => {
    setUserScrolledUp(false);
    onAutoScrollChange?.(true);
    terminalRef.current?.scrollToBottom();
  }, [onAutoScrollChange]);

  // Clear terminal action
  const handleClear = useCallback(() => {
    bufferHistoryRef.current = [];
    lastWrittenFrameRef.current = frames[frames.length - 1] ?? null;
    if (terminalRef.current) {
      terminalRef.current.clear();
      terminalRef.current.reset();
    }
    onClear?.();
  }, [frames.length, onClear]);

  // Copy to clipboard action
  const handleCopy = useCallback(() => {
    const fullText = stripAnsi(bufferHistoryRef.current.join(''));
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(fullText).catch(() => {
        // Ignore clipboard write rejection in restrictive environments
      });
    }
    onCopy?.(fullText);
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
    }, 2000);
  }, [onCopy]);

  // Fallback text preview for SSR and test environments
  const fallbackPreview = useMemo(() => {
    if (bufferHistoryRef.current.length > 0) {
      return stripAnsi(bufferHistoryRef.current.join(''));
    }
    if (frames.length > 0) {
      return stripAnsi(frames.map(formatTerminalFrame).join(''));
    }
    return 'Ready for live subprocess stdout/stderr streaming...';
  }, [frames]);

  return (
    <div
      className={`baymax-terminal-console ${className}`.trim()}
      data-testid="terminal-console"
      role="region"
      aria-label="Agent live terminal console"
    >
      {/* Terminal Toolbar */}
      <div className="terminal-toolbar" data-testid="terminal-toolbar">
        <div className="terminal-toolbar-left">
          <div className="terminal-title-group">
            <span className="terminal-indicator-dot" aria-hidden="true" />
            <h4 className="terminal-title">{title}</h4>
          </div>

          <div className="terminal-status-group">
            {status === 'connected' && (
              <span
                className="status-pill status-pill--running terminal-status-pill"
                data-testid="terminal-status-connected"
              >
                <span className="phase-pulse-dot" aria-hidden="true" />
                Streaming
              </span>
            )}
            {(status === 'connecting' || status === 'reconnecting') && (
              <span
                className="status-pill status-pill--paused terminal-status-pill"
                data-testid="terminal-status-reconnecting"
              >
                {reconnectAttempts > 0 ? `Reconnecting (${reconnectAttempts})` : 'Reconnecting'}
              </span>
            )}
            {status === 'disconnected' && (
              <span
                className="status-pill status-pill--idle terminal-status-pill"
                data-testid="terminal-status-disconnected"
              >
                Disconnected
              </span>
            )}

            {activeTaskId && (
              <span
                className="terminal-context-pill terminal-context-pill--task"
                data-testid="terminal-task-pill"
                title={`Active Task: ${displayTaskId(activeTaskId)}`}
              >
                Task: <strong>{displayTaskId(activeTaskId)}</strong>
              </span>
            )}

            {activeProcessId && (
              <span
                className="terminal-context-pill terminal-context-pill--pid"
                data-testid="terminal-pid-pill"
                title={`Subprocess PID: ${activeProcessId}`}
              >
                PID: <strong>{activeProcessId}</strong>
              </span>
            )}
          </div>
        </div>

        <div className="terminal-toolbar-right">
          {userScrolledUp && (
            <button
              type="button"
              className="baymax-btn baymax-btn--sm terminal-jump-btn"
              onClick={handleScrollToBottom}
              data-testid="terminal-jump-bottom-btn"
              title="Jump to latest terminal output and resume auto-scroll"
            >
              &darr; Jump to bottom
            </button>
          )}

          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            onClick={handleCopy}
            data-testid="terminal-copy-btn"
            title="Copy terminal text to clipboard"
          >
            {copied ? '✓ Copied' : 'Copy'}
          </button>

          <button
            type="button"
            className="baymax-btn baymax-btn--sm"
            onClick={handleClear}
            data-testid="terminal-clear-btn"
            title="Clear terminal buffer"
          >
            Clear
          </button>
        </div>
      </div>

      {/* Terminal Canvas Container */}
      <div className="terminal-screen" data-testid="terminal-screen">
        <div className="terminal-viewport" data-testid="terminal-viewport">
          {/* Fallback view rendered during SSR or before xterm canvas initializes */}
          {!isClient && (
            <pre className="terminal-fallback-buffer" data-testid="terminal-fallback-buffer">
              {fallbackPreview}
            </pre>
          )}
          {/* xterm's own element: React renders nothing inside it. */}
          <div ref={containerRef} className="terminal-canvas" data-testid="terminal-canvas" />
        </div>
      </div>
    </div>
  );
}

export default TerminalConsole;
