import React from 'react';
import { CheckSquare, CheckCircle2, Clock, User } from 'lucide-react';
import { MeetingSummary } from '../types/meeting';

interface ActionItemsTabProps {
  meetings: MeetingSummary[];
  onSelectMeeting: (id: string) => void;
  onSwitchTab: (tab: any) => void;
}

export const ActionItemsTab: React.FC<ActionItemsTabProps> = ({
  meetings,
  onSelectMeeting,
  onSwitchTab,
}) => {
  // Aggregate all action items across meetings
  const allActions = meetings.flatMap((m) => {
    const items = m.structuredSummary?.actionItems || [];
    return items.map((item, index) => ({
      ...item,
      uniqueKey: `${m.id}_${index}`,
      meetingId: m.id,
      meetingTitle: m.meetingTitle,
      meetingDate: m.createdAt,
    }));
  });

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
        <div className="flex items-center justify-between border-b border-slate-100 pb-4 mb-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <CheckSquare className="w-5 h-5 text-indigo-600" />
              Consolidated Action Items Tracker
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Cross-meeting tasks extracted by DeepSeek Grounded Intelligence
            </p>
          </div>
          <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
            {allActions.length} Total Tasks
          </span>
        </div>

        {allActions.length === 0 ? (
          <div className="py-16 text-center text-slate-400 text-sm">
            <CheckCircle2 className="w-12 h-12 text-slate-300 mx-auto mb-2" />
            <p className="font-semibold text-slate-600">No action items found</p>
            <p className="text-xs text-slate-400 mt-1">
              Meetings processed with valid speech transcripts will populate tasks here.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {allActions.map((action) => (
              <div
                key={action.uniqueKey}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/60 p-2 rounded-xl transition-colors"
              >
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-slate-900">{action.task}</p>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                    <span className="inline-flex items-center gap-1 font-medium text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded">
                      <User className="w-3 h-3" /> {action.owner || 'Unassigned'}
                    </span>
                    {action.deadline && (
                      <span className="inline-flex items-center gap-1 font-mono text-slate-600">
                        <Clock className="w-3 h-3" /> {action.deadline}
                      </span>
                    )}
                    <span className="text-slate-400">•</span>
                    <button
                      onClick={() => {
                        onSelectMeeting(action.meetingId);
                        onSwitchTab('intelligence');
                      }}
                      className="text-slate-500 hover:text-indigo-600 font-medium underline"
                    >
                      {action.meetingTitle}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
