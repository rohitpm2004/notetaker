import React from 'react';
import {
  Radio,
  Users,
  PhoneOff,
  Volume2,
  Video,
  CheckCircle2,
  Cpu,
  Mail,
} from 'lucide-react';
import {
  getPlainEnglishStateMessage,
  getSafeDiagnosticCode,
  MeetingSummary,
  WorkerInfo,
} from '../types/meeting';

interface LiveMonitorTabProps {
  activeMeetings: MeetingSummary[];
  workers?: WorkerInfo[];
  loading: boolean;
  onEndCall: (meetingId: string) => void;
  onCancelMeeting: (meetingId: string) => void;
  onSwitchTab: (tab: any) => void;
}

export const LiveMonitorTab: React.FC<LiveMonitorTabProps> = ({
  activeMeetings,
  loading,
  onEndCall,
  onCancelMeeting,
  onSwitchTab,
}) => {
  if (!activeMeetings || activeMeetings.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center shadow-sm">
        <div className="w-16 h-16 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mx-auto mb-4">
          <Radio className="w-8 h-8 text-indigo-500 animate-pulse" />
        </div>
        <h3 className="text-lg font-bold text-slate-900">No Live Meeting Currently Active</h3>
        <p className="text-sm text-slate-500 max-w-md mx-auto mt-1 mb-6">
          There are no bots currently connected or waiting in meetings. Dispatch a new meeting bot from the Overview tab.
        </p>
        <button
          onClick={() => onSwitchTab('overview')}
          className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm transition-all shadow-md shadow-indigo-100"
        >
          Go to Dispatch
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold text-slate-700 uppercase tracking-wider">
          Active Live Calls ({activeMeetings.length})
        </h2>
      </div>

      {activeMeetings.map((activeMeeting) => {
        const state = activeMeeting.lifecycleState || activeMeeting.status;
        const diagnosticCode = getSafeDiagnosticCode(activeMeeting);
        const plainStatusMessage = getPlainEnglishStateMessage(state, diagnosticCode || undefined);
        const joinedBotEmail =
          activeMeeting.botEmail ||
          (activeMeeting.identityMode === 'GUEST_BEST_EFFORT' ? 'Guest Mode' : 'Auto-Selecting');

        return (
      <div key={activeMeeting.id} className="space-y-4">
      {/* Live Meeting Banner */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-5">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="flex h-2.5 w-2.5 relative">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500"></span>
              </span>
              <span className="text-xs font-bold uppercase tracking-wider text-emerald-600">Active Live Session</span>
              <span className="text-xs px-2 py-0.5 rounded font-mono bg-slate-100 text-slate-600">
                {activeMeeting.id}
              </span>
            </div>
            <h2 className="text-xl font-bold text-slate-900">{activeMeeting.meetingTitle}</h2>
            <p className="text-xs text-indigo-600 font-mono mt-0.5">{activeMeeting.meetingUrl}</p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onEndCall(activeMeeting.id)}
              disabled={loading}
              className="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-xs flex items-center gap-1.5 transition-all shadow-md shadow-rose-100"
            >
              <PhoneOff className="w-4 h-4" />
              End Call & Summarize
            </button>
            <button
              onClick={() => onCancelMeeting(activeMeeting.id)}
              disabled={loading}
              className="px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>

        {/* Telemetry Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 mt-5">
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[11px] font-semibold text-slate-500 uppercase">Current State</span>
            <p className="text-sm font-bold text-slate-900 mt-0.5 flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-500"></span>
              {state}
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[11px] font-semibold text-slate-500 uppercase">Bot Account Email</span>
            <p className="text-xs font-bold text-slate-900 mt-1 flex items-center gap-1.5 font-mono truncate" title={joinedBotEmail}>
              <Mail className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span className="truncate">{joinedBotEmail}</span>
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[11px] font-semibold text-slate-500 uppercase">Allocated Worker</span>
            <p className="text-sm font-bold text-slate-900 mt-0.5 flex items-center gap-1.5 font-mono truncate" title={activeMeeting.workerId || 'Auto-Allocating'}>
              <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span className="truncate">{activeMeeting.workerId || 'Auto-Allocating'}</span>
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[11px] font-semibold text-slate-500 uppercase">Participants Detected</span>
            <p className="text-sm font-bold text-slate-900 mt-0.5 flex items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-indigo-500" />
              {activeMeeting.participants ? activeMeeting.participants.length : 1}
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
            <span className="text-[11px] font-semibold text-slate-500 uppercase">Platform Target</span>
            <p className="text-sm font-bold text-slate-900 mt-0.5">{activeMeeting.platform}</p>
          </div>
        </div>

        {(plainStatusMessage || diagnosticCode || activeMeeting.errorMessage) && (
          <div
            className={`mt-4 p-3.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
              state === 'WAITING_FOR_ADMISSION'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-rose-50 border-rose-200 text-rose-900'
            }`}
          >
            <span className="font-medium">
              {plainStatusMessage || activeMeeting.errorMessage}
            </span>
            {diagnosticCode && (
              <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-white/80 border border-current/20">
                {diagnosticCode}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Audio & Media Pipeline Telemetry */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2 mb-3">
            <Volume2 className="w-4 h-4 text-indigo-600" />
            Audio Capture & Volume Metering
          </h3>
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-100 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">PulseAudio Null-Sink Stream:</span>
              <span className="font-bold text-emerald-600 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" /> Routed (auto_null.monitor)
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">WebRTC AudioContext Hook:</span>
              <span className="font-bold text-emerald-600 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" /> In-DOM Audio Mix Active
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">RMS Activity Guard:</span>
              <span className="font-semibold text-slate-700">Volume &gt; -65 dBFS required</span>
            </div>
          </div>
          <p className="text-[11px] text-slate-500 mt-3">
            The bot listens to remote participant voice elements in the browser tab and captures audio via PulseAudio monitor loopback.
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2 mb-3">
            <Video className="w-4 h-4 text-indigo-600" />
            Video & Frame Capture Engine
          </h3>
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-100 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">Chromium Display Media:</span>
              <span className="font-bold text-indigo-600">Active Tab Surface</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">Recording Container:</span>
              <span className="font-mono text-slate-700">video/webm;codecs=vp8,opus</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">Uploader Pipe:</span>
              <span className="font-semibold text-emerald-600">DiskUploader Chunk Streaming</span>
            </div>
          </div>
          <p className="text-[11px] text-slate-500 mt-3">
            Real Chrome renders in Xvfb display :99 at 1920x1080 30fps.
          </p>
        </div>
      </div>
      </div>
        );
      })}
    </div>
  );
};
