import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  CheckSquare,
  Clock,
  Search,
  User,
  X,
} from 'lucide-react';
import { ActionItem, MeetingSummary, TabType } from '../types/meeting';

interface ActionItemsTabProps {
  meetings: MeetingSummary[];
  onSelectMeeting: (id: string) => void;
  onSwitchTab: (tab: TabType) => void;
  onUpdateActionItem: (
    meetingId: string,
    itemIndex: number,
    item: ActionItem,
    updates: Partial<ActionItem>
  ) => Promise<void>;
  updatingActionKey: string | null;
}

type StatusFilter = 'ALL' | 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';

function getActionStatus(item: ActionItem): 'OPEN' | 'IN_PROGRESS' | 'COMPLETED' {
  if (item.status === 'COMPLETED' || item.completed) return 'COMPLETED';
  if (item.status === 'IN_PROGRESS') return 'IN_PROGRESS';
  return 'OPEN';
}

function getPriorityStyle(priority?: string): string {
  if (priority === 'HIGH') return 'bg-rose-50 text-rose-700 border-rose-200';
  if (priority === 'LOW') return 'bg-slate-100 text-slate-600 border-slate-200';
  return 'bg-amber-50 text-amber-800 border-amber-200';
}

export const ActionItemsTab: React.FC<ActionItemsTabProps> = ({
  meetings,
  onSelectMeeting,
  onSwitchTab,
  onUpdateActionItem,
  updatingActionKey,
}) => {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  const allActions = useMemo(() => {
    return meetings.flatMap((m) => {
      const items = m.structuredSummary?.actionItems || [];
      return items.map((item, index) => ({
        ...item,
        itemIndex: index,
        resolvedStatus: getActionStatus(item),
        uniqueKey: `${m.id}_${item.id || index}`,
        actionKey: `${m.id}:${item.id || index}`,
        meetingId: m.id,
        meetingTitle: m.meetingTitle,
        meetingDate: m.createdAt,
      }));
    });
  }, [meetings]);

  const counts = useMemo(() => {
    let open = 0;
    let inProgress = 0;
    let completed = 0;
    for (const a of allActions) {
      if (a.resolvedStatus === 'COMPLETED') completed++;
      else if (a.resolvedStatus === 'IN_PROGRESS') inProgress++;
      else open++;
    }
    return { total: allActions.length, open, inProgress, completed };
  }, [allActions]);

  const filteredActions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allActions.filter((a) => {
      if (statusFilter !== 'ALL' && a.resolvedStatus !== statusFilter) return false;
      if (!q) return true;
      return (
        a.task.toLowerCase().includes(q) ||
        (a.owner || '').toLowerCase().includes(q) ||
        a.meetingTitle.toLowerCase().includes(q)
      );
    });
  }, [allActions, statusFilter, searchQuery]);

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 sm:p-6 space-y-5">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-slate-900 flex items-center gap-2">
              <CheckSquare className="w-5 h-5 text-indigo-600" />
              <span>Consolidated Action Items Tracker</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Track follow-ups across all meetings and update completion status directly.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
            <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
              {counts.open} Open
            </span>
            <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
              {counts.inProgress} In Progress
            </span>
            <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
              {counts.completed} Completed
            </span>
          </div>
        </div>

        {/* Search + Status Filters */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tasks, owners, or meetings..."
              aria-label="Search action items"
              className="w-full pl-9 pr-8 py-2 rounded-xl border border-slate-300 text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'ALL', label: `All (${counts.total})` },
                { id: 'OPEN', label: `Open (${counts.open})` },
                { id: 'IN_PROGRESS', label: `In Progress (${counts.inProgress})` },
                { id: 'COMPLETED', label: `Completed (${counts.completed})` },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setStatusFilter(opt.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${
                  statusFilter === opt.id
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* List */}
        {filteredActions.length === 0 ? (
          <div className="py-16 text-center text-slate-400 text-sm">
            <CheckCircle2 className="w-12 h-12 text-slate-300 mx-auto mb-2" />
            <p className="font-semibold text-slate-600">
              {allActions.length === 0 ? 'No action items found' : 'No matching action items'}
            </p>
            <p className="text-xs text-slate-400 mt-1">
              {allActions.length === 0
                ? 'Meetings processed with valid speech transcripts will populate tasks here.'
                : 'Try adjusting your search or status filter.'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredActions.map((action) => {
              const isDone = action.resolvedStatus === 'COMPLETED';
              const busy = updatingActionKey === action.actionKey;

              return (
                <div
                  key={action.uniqueKey}
                  className="py-3.5 px-2 sm:px-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/70 rounded-xl transition-colors"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onUpdateActionItem(action.meetingId, action.itemIndex, action, {
                          status: isDone ? 'OPEN' : 'COMPLETED',
                          completed: !isDone,
                        })
                      }
                      aria-label={isDone ? 'Reopen task' : 'Complete task'}
                      className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center flex-shrink-0 transition-colors disabled:opacity-50 ${
                        isDone
                          ? 'bg-emerald-600 border-emerald-600 text-white'
                          : 'border-slate-300 bg-white hover:border-indigo-500'
                      }`}
                    >
                      {isDone && <Check className="w-3.5 h-3.5" />}
                    </button>

                    <div className="space-y-1.5 min-w-0">
                      <p
                        className={`text-sm font-semibold ${
                          isDone ? 'line-through text-slate-400' : 'text-slate-900'
                        }`}
                      >
                        {action.task}
                      </p>
                      <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-500">
                        <span className="inline-flex items-center gap-1 font-medium text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md">
                          <User className="w-3 h-3" />
                          {action.owner?.trim() ? action.owner : 'Unassigned'}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-slate-600">
                          <Clock className="w-3 h-3 text-slate-400" />
                          {action.deadline?.trim() ? action.deadline : '—'}
                        </span>
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border ${getPriorityStyle(
                            action.priority
                          )}`}
                        >
                          {action.priority || 'MEDIUM'}
                        </span>
                        <span className="text-slate-300">•</span>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectMeeting(action.meetingId);
                            onSwitchTab('intelligence');
                          }}
                          className="text-slate-600 hover:text-indigo-600 font-medium underline truncate max-w-[220px]"
                        >
                          {action.meetingTitle}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end sm:flex-shrink-0 pl-8 sm:pl-0">
                    <select
                      value={action.resolvedStatus}
                      disabled={busy}
                      onChange={(e) => {
                        const next = e.target.value as 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';
                        onUpdateActionItem(action.meetingId, action.itemIndex, action, {
                          status: next,
                          completed: next === 'COMPLETED',
                        });
                      }}
                      aria-label={`Status for ${action.task}`}
                      className={`text-xs font-semibold px-2.5 py-1.5 rounded-lg border cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 ${
                        action.resolvedStatus === 'COMPLETED'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                          : action.resolvedStatus === 'IN_PROGRESS'
                          ? 'bg-amber-50 border-amber-200 text-amber-800'
                          : 'bg-white border-slate-300 text-slate-700'
                      }`}
                    >
                      <option value="OPEN">Open</option>
                      <option value="IN_PROGRESS">In Progress</option>
                      <option value="COMPLETED">Completed</option>
                    </select>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
