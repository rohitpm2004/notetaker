import React, { useState } from 'react';
import {
  AlertTriangle,
  Briefcase,
  Check,
  CheckCircle2,
  Clock,
  GraduationCap,
  HelpCircle,
  ListChecks,
  MessageSquareText,
  Play,
  Plus,
  ShieldAlert,
  Sparkles,
  Target,
  User,
  X,
} from 'lucide-react';
import {
  ActionItem,
  formatTime,
  MeetingSummary,
  SpeakerMappingRecord,
} from '../../types/meeting';

export interface SpeakerColorStyle {
  avatarBg: string;
  avatarText: string;
  badgeBg: string;
  badgeText: string;
  border: string;
}

const SPEAKER_PALETTE: SpeakerColorStyle[] = [
  {
    avatarBg: 'bg-indigo-100',
    avatarText: 'text-indigo-700',
    badgeBg: 'bg-indigo-50',
    badgeText: 'text-indigo-700',
    border: 'border-indigo-200',
  },
  {
    avatarBg: 'bg-emerald-100',
    avatarText: 'text-emerald-700',
    badgeBg: 'bg-emerald-50',
    badgeText: 'text-emerald-700',
    border: 'border-emerald-200',
  },
  {
    avatarBg: 'bg-amber-100',
    avatarText: 'text-amber-800',
    badgeBg: 'bg-amber-50',
    badgeText: 'text-amber-800',
    border: 'border-amber-200',
  },
  {
    avatarBg: 'bg-sky-100',
    avatarText: 'text-sky-700',
    badgeBg: 'bg-sky-50',
    badgeText: 'text-sky-700',
    border: 'border-sky-200',
  },
  {
    avatarBg: 'bg-violet-100',
    avatarText: 'text-violet-700',
    badgeBg: 'bg-violet-50',
    badgeText: 'text-violet-700',
    border: 'border-violet-200',
  },
  {
    avatarBg: 'bg-rose-100',
    avatarText: 'text-rose-700',
    badgeBg: 'bg-rose-50',
    badgeText: 'text-rose-700',
    border: 'border-rose-200',
  },
];

export function getSpeakerColor(key: string): SpeakerColorStyle {
  const normalized = (key || 'speaker').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return SPEAKER_PALETTE[hash % SPEAKER_PALETTE.length];
}

export function getSpeakerInitials(name: string): string {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'S';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function resolveCanonicalSpeaker(
  speakerId: string | undefined,
  speakerName: string | undefined,
  mappings: SpeakerMappingRecord[]
): string {
  if (speakerId) {
    const found = mappings.find(
      (m) => m.speakerId === speakerId || m.speakerId.toLowerCase() === speakerId.toLowerCase()
    );
    if (found?.canonicalName) return found.canonicalName;
  }
  return speakerName || speakerId || 'Speaker';
}

interface MeetingOverviewViewProps {
  selectedMeeting: MeetingSummary;
  speakerMappings: SpeakerMappingRecord[];
  onSeekToTimestamp: (seconds: number) => void;
  onJumpToSpeaker: (speakerNameOrId: string) => void;
  onUpdateActionItem: (
    meetingId: string,
    itemIndex: number,
    item: ActionItem,
    updates: Partial<ActionItem>
  ) => Promise<void>;
  onAddActionItem: (
    meetingId: string,
    newItem: { task: string; owner: string; deadline?: string; priority?: 'LOW' | 'MEDIUM' | 'HIGH' }
  ) => Promise<boolean>;
  updatingActionKey: string | null;
}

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

export const MeetingOverviewView: React.FC<MeetingOverviewViewProps> = ({
  selectedMeeting,
  speakerMappings,
  onSeekToTimestamp,
  onJumpToSpeaker,
  onUpdateActionItem,
  onAddActionItem,
  updatingActionKey,
}) => {
  const summary = selectedMeeting.structuredSummary;

  const [showAddAction, setShowAddAction] = useState(false);
  const [newTask, setNewTask] = useState('');
  const [newOwner, setNewOwner] = useState('');
  const [newDeadline, setNewDeadline] = useState('');
  const [newPriority, setNewPriority] = useState<'LOW' | 'MEDIUM' | 'HIGH'>('MEDIUM');
  const [addingAction, setAddingAction] = useState(false);

  const handleCreateAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTask.trim()) return;
    setAddingAction(true);
    const ok = await onAddActionItem(selectedMeeting.id, {
      task: newTask.trim(),
      owner: newOwner.trim() || 'Unassigned',
      deadline: newDeadline.trim() || undefined,
      priority: newPriority,
    });
    setAddingAction(false);
    if (ok) {
      setNewTask('');
      setNewOwner('');
      setNewDeadline('');
      setNewPriority('MEDIUM');
      setShowAddAction(false);
    }
  };

  if (!summary) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-10 text-center space-y-2">
        <Sparkles className="w-9 h-9 text-slate-300 mx-auto" />
        <h3 className="text-sm font-bold text-slate-800">No Structured Summary Yet</h3>
        <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
          Executive intelligence will appear here once this meeting finishes processing with a valid speech transcript.
        </p>
      </div>
    );
  }

  const topics = summary.discussionTopics || [];
  const decisions = summary.keyDecisions || [];
  const actionItems = summary.actionItems || [];
  const speakers = summary.speakerDiscussions || [];
  const risks = summary.risksAndChallenges || [];
  const questions = summary.importantQuestions || [];
  const unresolved = summary.unresolvedIssues || [];
  const commitments = summary.commitments || [];
  const roles = summary.rolesOffered || [];
  const eligibility = summary.eligibilityCriteria;

  const hasRisksOrQuestions = risks.length > 0 || questions.length > 0 || unresolved.length > 0;
  const hasCommitments = commitments.length > 0;

  return (
    <div className="space-y-6">
      {/* A. Executive Summary — Lead Editorial Section */}
      <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-indigo-600" />
            <h3 className="text-xs font-bold text-indigo-700 uppercase tracking-wider">
              Executive Summary
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {summary.companyName && summary.companyName !== 'Unknown' && (
              <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-semibold">
                {summary.companyName}
              </span>
            )}
            {selectedMeeting.summaryTemplate && (
              <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 font-medium border border-indigo-100">
                {selectedMeeting.summaryTemplate.replace(/_/g, ' ')}
              </span>
            )}
          </div>
        </div>
        <p className="text-[15px] text-slate-800 leading-relaxed whitespace-pre-line border-l-2 border-indigo-500 pl-4">
          {summary.executiveSummary || 'No summary generated yet.'}
        </p>
      </section>

      {/* B. Key Discussion Topics */}
      {topics.length > 0 && (
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <MessageSquareText className="w-4 h-4 text-indigo-600" />
              <span>Key Discussion Topics</span>
              <span className="text-xs font-semibold text-slate-400">({topics.length})</span>
            </h3>
          </div>
          <div className="divide-y divide-slate-100">
            {topics.map((item, idx) => {
              const title = typeof item === 'string' ? item : item.topic;
              const details = typeof item === 'string' ? [] : item.details || [];
              const context = typeof item === 'string' ? undefined : item.context;
              const ts = typeof item === 'string' ? undefined : item.timestampSec;
              return (
                <div key={idx} className="py-4 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <h4 className="text-sm font-bold text-slate-900">
                      <span className="text-indigo-600 mr-1.5">{idx + 1}.</span>
                      {title}
                    </h4>
                    {typeof ts === 'number' && ts >= 0 && (
                      <button
                        type="button"
                        onClick={() => onSeekToTimestamp(ts)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 hover:bg-indigo-50 text-slate-600 hover:text-indigo-700 font-mono text-[11px] font-medium transition-colors"
                        title={`Jump to ${formatTime(ts)}`}
                      >
                        <Play className="w-2.5 h-2.5" />
                        {formatTime(ts)}
                      </button>
                    )}
                  </div>
                  {context && <p className="text-xs text-slate-500 mt-1 italic">{context}</p>}
                  {details.length > 0 && (
                    <ul className="mt-2 space-y-1.5 pl-5 list-disc text-xs sm:text-[13px] text-slate-700 leading-relaxed">
                      {details.map((d, dIdx) => (
                        <li key={dIdx}>{d}</li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* C. Key Decisions */}
      {decisions.length > 0 && (
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2 mb-4">
            <Target className="w-4 h-4 text-emerald-600" />
            <span>Key Decisions</span>
            <span className="text-xs font-semibold text-slate-400">({decisions.length})</span>
          </h3>
          <div className="space-y-2.5">
            {decisions.map((dec, idx) => {
              const text = typeof dec === 'string' ? dec : dec.decision;
              const context = typeof dec === 'string' ? undefined : dec.context;
              const ts = typeof dec === 'string' ? undefined : dec.evidenceTimestamp;
              return (
                <div
                  key={idx}
                  className="p-3.5 rounded-xl bg-emerald-50/50 border border-emerald-200/70 flex items-start justify-between gap-3"
                >
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 mt-0.5 flex-shrink-0" />
                    <div>
                      <p className="text-sm font-semibold text-slate-900">{text}</p>
                      {context && <p className="text-xs text-slate-600 mt-0.5">{context}</p>}
                    </div>
                  </div>
                  {typeof ts === 'number' && ts >= 0 && (
                    <button
                      type="button"
                      onClick={() => onSeekToTimestamp(ts)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-emerald-200 text-emerald-700 hover:bg-emerald-100 font-mono text-[11px] flex-shrink-0 transition-colors"
                    >
                      <Play className="w-2.5 h-2.5" />
                      {formatTime(ts)}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* D. Action Items */}
      <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <ListChecks className="w-4 h-4 text-indigo-600" />
            <span>Action Items</span>
            <span className="text-xs font-semibold text-slate-400">({actionItems.length})</span>
          </h3>
          <button
            type="button"
            onClick={() => setShowAddAction((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700 transition-colors"
          >
            {showAddAction ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            <span>{showAddAction ? 'Cancel' : 'Add Action Item'}</span>
          </button>
        </div>

        {showAddAction && (
          <form
            onSubmit={handleCreateAction}
            className="mb-4 p-4 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-1 sm:grid-cols-12 gap-3 items-end"
          >
            <div className="sm:col-span-5">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Task *</label>
              <input
                type="text"
                required
                value={newTask}
                onChange={(e) => setNewTask(e.target.value)}
                placeholder="Describe the follow-up task..."
                className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-indigo-600"
              />
            </div>
            <div className="sm:col-span-3">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Owner</label>
              <input
                type="text"
                value={newOwner}
                onChange={(e) => setNewOwner(e.target.value)}
                placeholder="Unassigned"
                className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-indigo-600"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">Due Date</label>
              <input
                type="text"
                value={newDeadline}
                onChange={(e) => setNewDeadline(e.target.value)}
                placeholder="e.g. Friday"
                className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-indigo-600"
              />
            </div>
            <div className="sm:col-span-2 flex items-center gap-2">
              <select
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value as 'LOW' | 'MEDIUM' | 'HIGH')}
                aria-label="Priority"
                className="flex-1 px-2 py-1.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-none focus:border-indigo-600"
              >
                <option value="LOW">Low</option>
                <option value="MEDIUM">Med</option>
                <option value="HIGH">High</option>
              </select>
              <button
                type="submit"
                disabled={addingAction || !newTask.trim()}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50"
              >
                {addingAction ? 'Adding...' : 'Add'}
              </button>
            </div>
          </form>
        )}

        {actionItems.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">
            No action items were identified in this meeting.
          </p>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                    <th className="py-2.5 px-3 w-10">Done</th>
                    <th className="py-2.5 px-3">Task</th>
                    <th className="py-2.5 px-3">Owner</th>
                    <th className="py-2.5 px-3">Due Date</th>
                    <th className="py-2.5 px-3">Priority</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Moment</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {actionItems.map((item, idx) => {
                    const status = getActionStatus(item);
                    const isDone = status === 'COMPLETED';
                    const key = `${selectedMeeting.id}:${item.id || idx}`;
                    const busy = updatingActionKey === key;

                    return (
                      <tr key={item.id || idx} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-3">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              onUpdateActionItem(selectedMeeting.id, idx, item, {
                                status: isDone ? 'OPEN' : 'COMPLETED',
                                completed: !isDone,
                              })
                            }
                            aria-label={isDone ? 'Mark action item open' : 'Mark action item completed'}
                            className={`w-5 h-5 rounded-md border flex items-center justify-center transition-colors disabled:opacity-50 ${
                              isDone
                                ? 'bg-emerald-600 border-emerald-600 text-white'
                                : 'border-slate-300 bg-white hover:border-indigo-500'
                            }`}
                          >
                            {isDone && <Check className="w-3.5 h-3.5" />}
                          </button>
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`font-medium ${
                              isDone ? 'line-through text-slate-400' : 'text-slate-900'
                            }`}
                          >
                            {item.task}
                          </span>
                        </td>
                        <td className="py-3 px-3">
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                            <User className="w-3 h-3 text-slate-400" />
                            {item.owner?.trim() ? item.owner : 'Unassigned'}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-xs font-mono text-slate-500">
                          {item.deadline?.trim() ? item.deadline : '—'}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`inline-block text-[11px] font-semibold px-2 py-0.5 rounded-md border ${getPriorityStyle(
                              item.priority
                            )}`}
                          >
                            {item.priority || 'MEDIUM'}
                          </span>
                        </td>
                        <td className="py-3 px-3">
                          <select
                            value={status}
                            disabled={busy}
                            onChange={(e) => {
                              const next = e.target.value as 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';
                              onUpdateActionItem(selectedMeeting.id, idx, item, {
                                status: next,
                                completed: next === 'COMPLETED',
                              });
                            }}
                            aria-label={`Status for ${item.task}`}
                            className={`text-xs font-semibold px-2 py-1 rounded-lg border cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 ${
                              status === 'COMPLETED'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                : status === 'IN_PROGRESS'
                                ? 'bg-amber-50 border-amber-200 text-amber-800'
                                : 'bg-white border-slate-300 text-slate-700'
                            }`}
                          >
                            <option value="OPEN">Open</option>
                            <option value="IN_PROGRESS">In Progress</option>
                            <option value="COMPLETED">Completed</option>
                          </select>
                        </td>
                        <td className="py-3 px-3 text-right">
                          {typeof item.evidenceTimestamp === 'number' && item.evidenceTimestamp >= 0 ? (
                            <button
                              type="button"
                              onClick={() => onSeekToTimestamp(item.evidenceTimestamp!)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 hover:bg-indigo-50 text-slate-600 hover:text-indigo-700 font-mono text-[11px]"
                            >
                              <Play className="w-2.5 h-2.5" />
                              {formatTime(item.evidenceTimestamp)}
                            </button>
                          ) : (
                            <span className="text-xs text-slate-300">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="md:hidden space-y-3">
              {actionItems.map((item, idx) => {
                const status = getActionStatus(item);
                const isDone = status === 'COMPLETED';
                const key = `${selectedMeeting.id}:${item.id || idx}`;
                const busy = updatingActionKey === key;

                return (
                  <div key={item.id || idx} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2.5">
                    <div className="flex items-start gap-2.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onUpdateActionItem(selectedMeeting.id, idx, item, {
                            status: isDone ? 'OPEN' : 'COMPLETED',
                            completed: !isDone,
                          })
                        }
                        className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center flex-shrink-0 ${
                          isDone ? 'bg-emerald-600 border-emerald-600 text-white' : 'border-slate-300 bg-white'
                        }`}
                      >
                        {isDone && <Check className="w-3.5 h-3.5" />}
                      </button>
                      <p className={`text-sm font-medium ${isDone ? 'line-through text-slate-400' : 'text-slate-900'}`}>
                        {item.task}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-medium">
                          {item.owner?.trim() ? item.owner : 'Unassigned'}
                        </span>
                        <span className="font-mono text-slate-500">
                          <Clock className="w-3 h-3 inline mr-1" />
                          {item.deadline?.trim() ? item.deadline : '—'}
                        </span>
                        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${getPriorityStyle(item.priority)}`}>
                          {item.priority || 'MEDIUM'}
                        </span>
                      </div>
                      <select
                        value={status}
                        disabled={busy}
                        onChange={(e) => {
                          const next = e.target.value as 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';
                          onUpdateActionItem(selectedMeeting.id, idx, item, {
                            status: next,
                            completed: next === 'COMPLETED',
                          });
                        }}
                        className="text-xs font-semibold px-2 py-1 rounded-lg border border-slate-300 bg-white"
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
          </>
        )}
      </section>

      {/* E. Speaker Contributions */}
      {speakers.length > 0 && (
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <div className="flex items-center justify-between gap-2 mb-4">
            <h3 className="text-sm font-bold text-slate-900">
              Speaker Contributions ({speakers.length})
            </h3>
            <span className="text-[11px] text-slate-400">Click a speaker to filter transcript</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {speakers.map((sd, idx) => {
              const displayName = resolveCanonicalSpeaker(sd.speakerId, sd.speakerName, speakerMappings);
              const color = getSpeakerColor(sd.speakerId || displayName);
              const hasRange =
                typeof sd.startTimestamp === 'number' &&
                typeof sd.endTimestamp === 'number' &&
                sd.endTimestamp > sd.startTimestamp;

              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onJumpToSpeaker(sd.speakerId || displayName)}
                  className="text-left p-4 rounded-xl bg-slate-50/70 hover:bg-indigo-50/40 border border-slate-200 hover:border-indigo-200 transition-colors space-y-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-7 h-7 rounded-full ${color.avatarBg} ${color.avatarText} text-xs font-bold flex items-center justify-center flex-shrink-0`}
                      >
                        {getSpeakerInitials(displayName)}
                      </span>
                      <span className="text-xs font-bold text-slate-900 truncate">{displayName}</span>
                    </div>
                    {hasRange && (
                      <span className="text-[11px] font-mono text-slate-500 flex-shrink-0">
                        {formatTime(sd.startTimestamp!)} – {formatTime(sd.endTimestamp!)}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">{sd.discussion}</p>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Optional Campus Placement / Structured Fields */}
      {(roles.length > 0 || (eligibility && (eligibility.targetBranches?.length > 0 || eligibility.minimumCGPA))) && (
        <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {roles.length > 0 && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Briefcase className="w-4 h-4 text-indigo-600" />
                <span>Roles Offered ({roles.length})</span>
              </h3>
              <div className="space-y-2.5">
                {roles.map((r, i) => (
                  <div key={i} className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
                    <div className="font-bold text-slate-900">{r.roleTitle}</div>
                    <div className="text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                      {r.stipendOrCTC && <span>Compensation: {r.stipendOrCTC}</span>}
                      {r.location && <span>Location: {r.location}</span>}
                      {r.serviceBond && <span>Bond: {r.serviceBond}</span>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {eligibility && (eligibility.targetBranches?.length > 0 || eligibility.minimumCGPA) && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <GraduationCap className="w-4 h-4 text-indigo-600" />
                <span>Eligibility Criteria</span>
              </h3>
              <dl className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <dt className="text-slate-400">Branches</dt>
                  <dd className="font-semibold text-slate-800 mt-0.5">
                    {eligibility.targetBranches?.length ? eligibility.targetBranches.join(', ') : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Minimum CGPA</dt>
                  <dd className="font-semibold text-slate-800 mt-0.5">{eligibility.minimumCGPA || '—'}</dd>
                </div>
                <div>
                  <dt className="text-slate-400">Backlog Policy</dt>
                  <dd className="font-semibold text-slate-800 mt-0.5">{eligibility.backlogPolicy || '—'}</dd>
                </div>
                <div>
                  <dt className="text-slate-400">Graduation Year</dt>
                  <dd className="font-semibold text-slate-800 mt-0.5">{eligibility.graduationYear || '—'}</dd>
                </div>
              </dl>
            </div>
          )}
        </section>
      )}

      {/* F. Risks & Open Questions + G. Next Steps / Commitments */}
      {(hasRisksOrQuestions || hasCommitments) ? (
        <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {hasRisksOrQuestions && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-600" />
                <span>Risks & Open Questions</span>
              </h3>

              {risks.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Risks & Challenges</p>
                  <ul className="space-y-1.5 text-xs text-slate-700">
                    {risks.map((r, i) => (
                      <li key={i} className="flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 mt-0.5 flex-shrink-0" />
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {questions.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Important Questions</p>
                  <ul className="space-y-1.5 text-xs text-slate-700">
                    {questions.map((q, i) => (
                      <li key={i} className="flex items-start gap-2">
                        <HelpCircle className="w-3.5 h-3.5 text-indigo-500 mt-0.5 flex-shrink-0" />
                        <span>{q}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {unresolved.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Unresolved Issues</p>
                  <ul className="space-y-1.5 text-xs text-slate-700 list-disc pl-4">
                    {unresolved.map((u, i) => (
                      <li key={i}>{u}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {hasCommitments && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-indigo-600" />
                <span>Next Steps & Commitments ({commitments.length})</span>
              </h3>
              <ul className="space-y-2.5 text-xs text-slate-700">
                {commitments.map((c, idx) => {
                  const text =
                    typeof c === 'string'
                      ? c
                      : `${c.description}${c.value ? ` — ${c.value}` : ''}${c.source ? ` (${c.source})` : ''}`;
                  const ts = typeof c === 'object' ? c.evidenceTimestamp : undefined;
                  return (
                    <li key={idx} className="flex items-start justify-between gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                      <span>{text}</span>
                      {typeof ts === 'number' && ts >= 0 && (
                        <button
                          type="button"
                          onClick={() => onSeekToTimestamp(ts)}
                          className="font-mono text-[11px] text-indigo-600 hover:underline flex-shrink-0"
                        >
                          {formatTime(ts)}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      ) : (
        <section className="bg-slate-50/80 rounded-2xl border border-dashed border-slate-200 px-6 py-4 text-xs text-slate-500">
          No open risks, unresolved questions, or separate commitments were flagged in this meeting.
        </section>
      )}
    </div>
  );
};
