import React, { useState } from 'react';
import { Bot, Bell, LogOut } from 'lucide-react';
import { WorkerInfo } from '../types/meeting';
import { useAuth } from '../context/AuthContext';

interface HeaderProps {
  workers: WorkerInfo[];
  notifications: Array<{ id: string; text: string; time: string }>;
  onClearNotifications: () => void;
}

export const Header: React.FC<HeaderProps> = ({ workers, notifications, onClearNotifications }) => {
  const { user, logout, switchRole } = useAuth();
  const [showDrawer, setShowDrawer] = useState(false);
  const idleWorkers = workers.filter((w) => w.status === 'IDLE').length;

  return (
    <header className="bg-white border-b border-slate-200 sticky top-0 z-50 shadow-sm">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-indigo-600 via-indigo-700 to-purple-600 flex items-center justify-center shadow-md shadow-indigo-100">
            <Bot className="w-6 h-6 text-white" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-slate-900 tracking-tight flex items-center gap-2">
              Sampark Saathi Intelligence
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                Enterprise
              </span>
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              Multi-Platform Autonomous Meeting Assistant (Meet • Zoom • Teams)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-4">
          {/* Worker Pool Status */}
          <div className="hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-xs">
            <span className="flex h-2 w-2 relative">
              <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${idleWorkers > 0 ? 'bg-emerald-400' : 'bg-amber-400'} opacity-75`}></span>
              <span className={`relative inline-flex rounded-full h-2 w-2 ${idleWorkers > 0 ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
            </span>
            <span className="font-medium text-slate-700">Workers:</span>
            <span className="font-bold text-slate-900">{idleWorkers} / {workers.length} Idle</span>
          </div>

          {/* SSE Live Badge */}
          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-700">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            SSE Live
          </div>

          {/* Notifications Bell */}
          <div className="relative">
            <button
              onClick={() => setShowDrawer(!showDrawer)}
              className="p-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 relative transition-colors"
              title="Notifications"
            >
              <Bell className="w-5 h-5" />
              {notifications.length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-indigo-600 ring-2 ring-white"></span>
              )}
            </button>

            {showDrawer && (
              <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl shadow-xl border border-slate-200 py-3 z-50">
                <div className="px-4 py-2 border-b border-slate-100 flex items-center justify-between">
                  <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider">Live Activity</h3>
                  <button
                    onClick={() => {
                      onClearNotifications();
                      setShowDrawer(false);
                    }}
                    className="text-xs text-slate-400 hover:text-slate-600"
                  >
                    Clear
                  </button>
                </div>
                <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
                  {notifications.length === 0 ? (
                    <p className="px-4 py-6 text-center text-xs text-slate-400">No recent events</p>
                  ) : (
                    notifications.map((n) => (
                      <div key={n.id} className="px-4 py-2.5 text-xs text-slate-700 hover:bg-slate-50">
                        <p className="font-medium">{n.text}</p>
                        <p className="text-[10px] text-slate-400 mt-0.5">{n.time}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* User Profile & Sign Out */}
          {user && (
            <div className="flex items-center gap-3 pl-3 border-l border-slate-200">
              <div className="flex items-center gap-2">
                {user.avatarUrl ? (
                  <img
                    src={user.avatarUrl}
                    alt={user.displayName}
                    className="w-8 h-8 rounded-full border border-slate-200 object-cover"
                  />
                ) : (
                  <div className="w-8 h-8 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center font-bold text-xs border border-indigo-200">
                    {user.displayName.charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="hidden md:block text-left">
                  <div className="text-xs font-bold text-slate-800 leading-tight flex items-center gap-1.5">
                    <span>{user.displayName}</span>
                    <button
                      type="button"
                      onClick={() => switchRole(user.role === 'ADMIN' ? 'MEMBER' : 'ADMIN')}
                      title="Switch view role (Org Admin vs Employee)"
                      className={`text-[10px] px-1.5 py-0.5 rounded font-bold border cursor-pointer ${
                        user.role === 'ADMIN'
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {user.role === 'ADMIN' ? 'ADMIN' : 'EMPLOYEE'}
                    </button>
                  </div>
                  <div className="text-[10px] text-slate-400 leading-tight truncate max-w-[140px]">{user.email}</div>
                </div>
              </div>
              <button
                onClick={logout}
                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
