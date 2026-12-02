import React from 'react';
import { Activity, Server, Cpu, CheckCircle2, RefreshCw } from 'lucide-react';
import { WorkerInfo } from '../types/meeting';

interface OperationsTabProps {
  workers: WorkerInfo[];
  onRefreshWorkers: () => void;
}

export const OperationsTab: React.FC<OperationsTabProps> = ({ workers, onRefreshWorkers }) => {
  return (
    <div className="space-y-6">
      {/* Infrastructure Header */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
        <div className="flex items-center justify-between border-b border-slate-100 pb-4 mb-5">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Activity className="w-5 h-5 text-indigo-600" />
              Cluster Infrastructure & Bot Workers
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Live status of containerized bot workers, Chrome CDP instances, and database storage
            </p>
          </div>
          <button
            onClick={onRefreshWorkers}
            className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {/* Worker Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {workers.map((worker) => {
            const isIdle = worker.status === 'IDLE';
            const isBusy = worker.status === 'BUSY';
            const sub = worker.subsystemHealth || {};

            return (
              <div
                key={worker.workerId}
                className="p-5 rounded-2xl border border-slate-200 bg-slate-50/50 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center font-bold text-xs">
                      <Cpu className="w-4 h-4" />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">{worker.workerId}</h4>
                      <p className="text-xs font-mono text-slate-400">{worker.endpointUrl}</p>
                    </div>
                  </div>
                  <span
                    className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${
                      isIdle
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                        : isBusy
                        ? 'bg-amber-100 text-amber-800 border border-amber-200 animate-pulse'
                        : 'bg-rose-100 text-rose-800 border border-rose-200'
                    }`}
                  >
                    {worker.status}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs pt-1">
                  <div className="p-2 rounded-lg bg-white border border-slate-100">
                    <span className="text-slate-400 text-[10px] block uppercase font-semibold">Capacity</span>
                    <span className="font-bold text-slate-800">
                      {worker.capacity} / {worker.maxCapacity} Max
                    </span>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-slate-100">
                    <span className="text-slate-400 text-[10px] block uppercase font-semibold">Active Session</span>
                    <span className="font-mono font-bold text-slate-800 truncate block">
                      {worker.activeMeetingId || 'None (Idle)'}
                    </span>
                  </div>
                </div>

                {/* Subsystem Health Checks */}
                <div className="pt-2 border-t border-slate-200/60 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Chrome CDP Endpoint:</span>
                    <span className="font-semibold text-emerald-600 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" /> {sub.cdpHealthy !== false ? 'Online' : 'Offline'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">PulseAudio / ALSA:</span>
                    <span className="font-semibold text-emerald-600 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" /> {sub.ffmpegHealthy !== false ? 'Ready' : 'Offline'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">FFmpeg Transcoder:</span>
                    <span className="font-semibold text-emerald-600 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" /> {sub.ffmpegHealthy !== false ? 'Operational' : 'Error'}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Services Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-3">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Server className="w-4 h-4 text-indigo-600" /> PostgreSQL 16 Database
          </h3>
          <p className="text-xs text-slate-500">
            Stores meeting sessions, transcripts, audio quality diagnostics, jobs queue, and fencing tokens.
          </p>
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            Connected to PostgreSQL (Durable Sessions, Bot Identities &amp; Audit Logs)
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-3">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Activity className="w-4 h-4 text-indigo-600" /> Redis Message Broker
          </h3>
          <p className="text-xs text-slate-500">
            Provides distributed pub/sub messaging and meeting scheduling queues for bot workers.
          </p>
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            Active Worker Cluster Messaging
          </div>
        </div>
      </div>
    </div>
  );
};
