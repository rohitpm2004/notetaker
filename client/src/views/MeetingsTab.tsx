import React from 'react';
import {
  Search,
  Filter,
  FileText,
  RotateCw,
  XCircle,
} from 'lucide-react';
import {
  getPlainEnglishStateMessage,
  getSafeDiagnosticCode,
  MeetingSummary,
} from '../types/meeting';

interface MeetingsTabProps {
  meetings: MeetingSummary[];
  searchQuery: string;
  setSearchQuery: (val: string) => void;
  platformFilter: string;
  setPlatformFilter: (val: string) => void;
  statusFilter: string;
  setStatusFilter: (val: string) => void;
  onSelectMeeting: (id: string) => void;
  onSwitchTab: (tab: any) => void;
  onRetryMeeting: (id: string) => void;
  onCancelMeeting: (id: string) => void;
  loading: boolean;
}

export const MeetingsTab: React.FC<MeetingsTabProps> = ({
  meetings,
  searchQuery,
  setSearchQuery,
  platformFilter,
  setPlatformFilter,
  statusFilter,
  setStatusFilter,
  onSelectMeeting,
  onSwitchTab,
  onRetryMeeting,
  onCancelMeeting,
  loading,
}) => {
  const filtered = meetings.filter((m) => {
    const q = searchQuery.toLowerCase();
    const matchSearch =
      !searchQuery ||
      m.meetingTitle.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      m.meetingUrl.toLowerCase().includes(q) ||
      (m.companyName && m.companyName.toLowerCase().includes(q));

    const matchPlatform = platformFilter === 'ALL' || m.platform === platformFilter;
    const state = m.lifecycleState || m.status;
    const matchStatus = statusFilter === 'ALL' || state === statusFilter;

    return matchSearch && matchPlatform && matchStatus;
  });

  return (
    <div className="space-y-6">
      {/* Search and Filters Bar */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4">
        <div className="flex flex-col sm:flex-row items-center gap-3">
          <div className="relative flex-1 w-full">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
            <input
              type="text"
              placeholder="Search meetings by title, company, URL or meeting ID..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
            />
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto">
            <div className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-600">
              <Filter className="w-3.5 h-3.5 text-slate-400" />
              <select
                value={platformFilter}
                onChange={(e) => setPlatformFilter(e.target.value)}
                className="bg-transparent focus:outline-none font-semibold text-slate-700 cursor-pointer"
              >
                <option value="ALL">All Platforms</option>
                <option value="GOOGLE_MEET">Google Meet</option>
                <option value="ZOOM">Zoom</option>
                <option value="MS_TEAMS">Microsoft Teams</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-600">
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="bg-transparent focus:outline-none font-semibold text-slate-700 cursor-pointer"
              >
                <option value="ALL">All Statuses</option>
                <option value="COMPLETED">Completed</option>
                <option value="FAILED">Failed</option>
                <option value="IN_MEETING">In Meeting</option>
                <option value="WAITING_FOR_ADMISSION">Waiting for Admission</option>
                <option value="AUTHENTICATION_REQUIRED">Authentication Required</option>
                <option value="ADMISSION_TIMEOUT">Admission Timeout</option>
                <option value="ORGANIZATION_POLICY_BLOCKED">Policy Blocked</option>
                <option value="QUEUED">Queued</option>
                <option value="PROCESSING">Processing</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Meetings Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <th className="py-3 px-4">Meeting Details</th>
                <th className="py-3 px-4">Platform</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Worker</th>
                <th className="py-3 px-4">Date & Time</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400 text-sm">
                    No meetings found matching your filter criteria.
                  </td>
                </tr>
              ) : (
                filtered.map((m) => {
                  const state = m.lifecycleState || m.status;
                  const isCompleted = state === 'COMPLETED';
                  const isFailed =
                    state === 'FAILED' ||
                    state === 'JOIN_FAILED' ||
                    state === 'ACCESS_DENIED' ||
                    state === 'AUTHENTICATION_REQUIRED' ||
                    state === 'ORGANIZATION_POLICY_BLOCKED' ||
                    state === 'ADMISSION_TIMEOUT';
                  const diagnosticCode = getSafeDiagnosticCode(m);
                  const plainMessage = getPlainEnglishStateMessage(state, diagnosticCode || undefined);
                  const displayMessage = plainMessage || m.errorMessage;
                  return (
                    <tr key={m.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3.5 px-4">
                        <div className="font-bold text-slate-900">{m.meetingTitle}</div>
                        <div className="text-xs text-slate-400 font-mono mt-0.5">{m.id}</div>
                        {m.companyName && (
                          <div className="text-xs font-semibold text-indigo-600 mt-0.5">
                            {m.companyName}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="text-xs font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                          {m.platform}
                        </span>
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`text-xs font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 ${
                              isCompleted
                                ? 'bg-emerald-100 text-emerald-800'
                                : isFailed
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {state}
                          </span>
                          {diagnosticCode && (
                            <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                              {diagnosticCode}
                            </span>
                          )}
                        </div>
                        {displayMessage && (
                          <p
                            className={`text-[11px] mt-1 max-w-xs ${
                              state === 'WAITING_FOR_ADMISSION' ? 'text-amber-700' : 'text-rose-600'
                            }`}
                            title={displayMessage}
                          >
                            {displayMessage}
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-xs font-mono text-slate-600">
                        {m.workerId || '—'}
                      </td>
                      <td className="py-3.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                        {new Date(m.createdAt).toLocaleDateString([], {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}
                        <div className="text-[10px] text-slate-400">
                          {new Date(m.createdAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => {
                              onSelectMeeting(m.id);
                              onSwitchTab('intelligence');
                            }}
                            className="p-1.5 rounded-lg text-indigo-600 hover:bg-indigo-50 font-semibold text-xs flex items-center gap-1"
                            title="Inspect Intelligence"
                          >
                            <FileText className="w-4 h-4" />
                            <span className="hidden sm:inline">Inspect</span>
                          </button>

                          {isFailed && (
                            <button
                              onClick={() => onRetryMeeting(m.id)}
                              disabled={loading}
                              className="p-1.5 rounded-lg text-amber-600 hover:bg-amber-50 text-xs"
                              title="Retry meeting"
                            >
                              <RotateCw className="w-4 h-4" />
                            </button>
                          )}

                          {!isCompleted && !isFailed && (
                            <button
                              onClick={() => onCancelMeeting(m.id)}
                              disabled={loading}
                              className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 text-xs"
                              title="Cancel meeting"
                            >
                              <XCircle className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
