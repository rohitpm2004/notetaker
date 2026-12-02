import React, { useState } from 'react';
import { Bot, Calendar, Sparkles, ShieldCheck, ArrowRight, Video } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export const GoogleLoginScreen: React.FC = () => {
  const { loginWithGoogle } = useAuth();
  const [isRedirecting, setIsRedirecting] = useState(false);

  const handleLoginClick = () => {
    setIsRedirecting(true);
    loginWithGoogle();
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 text-white flex flex-col justify-between selection:bg-indigo-500 selection:text-white">
      {/* Top Navbar */}
      <header className="px-6 py-6 max-w-7xl w-full mx-auto flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-600/30 border border-indigo-500/40 flex items-center justify-center shadow-lg shadow-indigo-500/10">
            <Bot className="w-5 h-5 text-indigo-400" />
          </div>
          <div>
            <div className="text-lg font-bold tracking-tight flex items-center gap-2">
              Sampark Saathi
              <span className="text-[10px] font-semibold tracking-wider uppercase px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                Enterprise
              </span>
            </div>
            <div className="text-xs text-slate-400">Autonomous AI Meeting Assistant</div>
          </div>
        </div>
      </header>

      {/* Hero & Login Box */}
      <main className="flex-1 flex items-center justify-center px-4 py-12">
        <div className="max-w-md w-full bg-slate-900/80 backdrop-blur-xl border border-slate-800 rounded-3xl p-8 sm:p-10 shadow-2xl shadow-black/50 text-center relative overflow-hidden">
          {/* Subtle Ambient Glow */}
          <div className="absolute -top-24 -left-24 w-48 h-48 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />
          <div className="absolute -bottom-24 -right-24 w-48 h-48 bg-purple-500/10 rounded-full blur-3xl pointer-events-none" />

          {/* Icon Badge */}
          <div className="w-16 h-16 rounded-2xl bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center mx-auto mb-6 shadow-inner">
            <Bot className="w-8 h-8 text-indigo-400" />
          </div>

          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mb-2">
            Welcome to Sampark Saathi
          </h1>
          <p className="text-sm text-slate-400 mb-8">
            Autonomous multi-meeting assistant. Sign in with your Google account to access your dashboard and sync scheduled meetings.
          </p>

          {/* Google Sign-in Button */}
          <button
            onClick={handleLoginClick}
            disabled={isRedirecting}
            className="w-full bg-white hover:bg-slate-50 text-slate-900 font-semibold text-sm py-3.5 px-4 rounded-xl shadow-md hover:shadow-lg transition-all duration-200 flex items-center justify-center gap-3 border border-slate-200 active:scale-[0.99] disabled:opacity-75 disabled:cursor-wait mb-6 cursor-pointer"
          >
            {/* Google "G" Logo SVG */}
            <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
              />
            </svg>
            <span>{isRedirecting ? 'Connecting to Google...' : 'Continue with Google'}</span>
            <ArrowRight className="w-4 h-4 text-slate-400 ml-auto" />
          </button>

          {/* Value Highlights */}
          <div className="pt-6 border-t border-slate-800/80 text-left space-y-3">
            <div className="flex items-start gap-3 text-xs text-slate-300">
              <Calendar className="w-4 h-4 text-indigo-400 mt-0.5 flex-shrink-0" />
              <span>
                <strong>Unified Calendar Sync:</strong> Automatically links your upcoming meetings for autonomous bot dispatch.
              </span>
            </div>
            <div className="flex items-start gap-3 text-xs text-slate-300">
              <Video className="w-4 h-4 text-emerald-400 mt-0.5 flex-shrink-0" />
              <span>
                <strong>Multi-Platform Support:</strong> Full recording on Google Meet, Zoom, and Microsoft Teams.
              </span>
            </div>
            <div className="flex items-start gap-3 text-xs text-slate-300">
              <Sparkles className="w-4 h-4 text-amber-400 mt-0.5 flex-shrink-0" />
              <span>
                <strong>DeepSeek Intelligence:</strong> Instant speaker diarization, executive summaries, and action items.
              </span>
            </div>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="px-6 py-6 max-w-7xl w-full mx-auto flex flex-col sm:flex-row items-center justify-between text-xs text-slate-500 gap-2 border-t border-slate-800/50">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo-400" />
          <span>Encrypted with AES-256-GCM. Authorized access only.</span>
        </div>
        <div>Sampark Saathi Autonomous Meeting Note-Taker &copy; {new Date().getFullYear()}</div>
      </footer>
    </div>
  );
};
