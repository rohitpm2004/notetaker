import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, Send, X } from 'lucide-react';

interface RemoteBotLoginPanelProps {
  botIdentityId: string;
  email: string;
  onAuthenticated: (message: string) => void;
  onCancel: () => void;
  onError: (message: string) => void;
}

export const RemoteBotLoginPanel: React.FC<RemoteBotLoginPanelProps> = ({
  botIdentityId,
  email,
  onAuthenticated,
  onCancel,
  onError,
}) => {
  const [loginId, setLoginId] = useState<string | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [viewport, setViewport] = useState({ width: 1024, height: 700 });
  const [statusText, setStatusText] = useState('Starting secure cloud sign-in browser...');
  const [quickInput, setQuickInput] = useState('');
  const loginIdRef = useRef<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const sendInput = async (payload: Record<string, unknown>) => {
    const id = loginIdRef.current;
    if (!id) return;
    await fetch(`/api/bot/remote-login/${encodeURIComponent(id)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload),
    }).catch(() => {});
  };

  const stopSession = async () => {
    const id = loginIdRef.current;
    if (!id) return;
    loginIdRef.current = null;
    await fetch(`/api/bot/remote-login/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      credentials: 'include',
    }).catch(() => {});
  };

  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | null = null;

    const start = async () => {
      try {
        const res = await fetch('/api/bot/remote-login/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ botIdentityId, email }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.loginId) {
          throw new Error(data?.error || `Failed to start sign-in session (HTTP ${res.status})`);
        }
        if (cancelled) {
          await fetch(`/api/bot/remote-login/${encodeURIComponent(data.loginId)}/stop`, {
            method: 'POST',
            credentials: 'include',
          }).catch(() => {});
          return;
        }
        loginIdRef.current = data.loginId;
        setLoginId(data.loginId);
        setViewport({ width: data.width || 1024, height: data.height || 700 });
        setStatusText('Click inside the screen below and complete Google sign-in.');

        const poll = async () => {
          if (cancelled || !loginIdRef.current) return;
          try {
            const stateRes = await fetch(
              `/api/bot/remote-login/${encodeURIComponent(loginIdRef.current)}/state`,
              { credentials: 'include' }
            );
            const stateData = await stateRes.json().catch(() => ({}));
            if (!stateRes.ok) {
              throw new Error(stateData?.error || 'Remote sign-in session ended unexpectedly.');
            }
            if (stateData.status === 'AUTHENTICATED') {
              loginIdRef.current = null;
              onAuthenticated(stateData.message || `Authenticated bot ${email}`);
              return;
            }
            if (stateData.screenshotBase64) {
              setFrame(`data:image/jpeg;base64,${stateData.screenshotBase64}`);
            }
          } catch (err: any) {
            if (!cancelled) onError(err?.message || 'Lost connection to sign-in browser.');
            return;
          }
          if (!cancelled && loginIdRef.current) {
            pollTimer = window.setTimeout(poll, 350);
          }
        };
        void poll();
      } catch (err: any) {
        if (!cancelled) onError(err?.message || 'Unable to launch remote Google sign-in.');
      }
    };

    void start();

    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      void stopSession();
    };
  }, [botIdentityId, email]);

  const handleImageClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * viewport.width);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * viewport.height);
    void sendInput({ type: 'click', x, y });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      void sendInput({ type: 'type', text: e.key });
      return;
    }
    const special = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
    if (special.includes(e.key)) {
      e.preventDefault();
      void sendInput({ type: 'key', key: e.key });
    }
  };

  const handleQuickSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickInput) return;
    const val = quickInput;
    setQuickInput('');
    await sendInput({ type: 'type', text: val });
    await sendInput({ type: 'key', key: 'Enter' });
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
        <span className="font-medium">{statusText}</span>
        <button
          type="button"
          onClick={() => {
            void stopSession().finally(onCancel);
          }}
          className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900 font-semibold"
        >
          <X className="w-3.5 h-3.5" /> Close
        </button>
      </div>

      <div
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="relative w-full rounded-xl overflow-hidden border border-slate-300 bg-slate-950 focus:outline-none focus:ring-2 focus:ring-indigo-500"
      >
        {frame ? (
          <img
            ref={imgRef}
            src={frame}
            alt="Google Sign-In Remote Browser"
            onClick={handleImageClick}
            className="w-full h-auto block cursor-pointer select-none"
            draggable={false}
          />
        ) : (
          <div className="flex flex-col items-center justify-center h-64 text-slate-300 text-xs gap-2">
            <RefreshCw className="w-5 h-5 animate-spin text-indigo-400" />
            <span>{loginId ? 'Loading Google Sign-In page...' : 'Connecting to cloud browser worker...'}</span>
          </div>
        )}
      </div>

      <form onSubmit={handleQuickSend} className="flex items-center gap-2">
        <input
          type="text"
          value={quickInput}
          onChange={(e) => setQuickInput(e.target.value)}
          placeholder="Type or paste password / 2FA code here & press Enter..."
          className="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
        />
        <button
          type="submit"
          className="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1"
        >
          <Send className="w-3 h-3" /> Send
        </button>
      </form>
    </div>
  );
};
