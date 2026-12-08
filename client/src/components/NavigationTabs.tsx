import React from 'react';
import {
  LayoutDashboard,
  Radio,
  ListVideo,
  FileText,
  CheckSquare,
  Activity,
  Bot,
  Settings,
  Calendar,
} from 'lucide-react';
import { TabType } from '../types/meeting';

interface NavigationTabsProps {
  activeTab: TabType;
  onTabChange: (tab: TabType) => void;
  activeMeetingCount: number;
  isAdmin?: boolean;
}

export const NavigationTabs: React.FC<NavigationTabsProps> = ({
  activeTab,
  onTabChange,
  activeMeetingCount,
  isAdmin = false,
}) => {
  const tabs = [
    { id: 'overview' as TabType, label: 'Overview', icon: LayoutDashboard },
    {
      id: 'live' as TabType,
      label: 'Live Monitor',
      icon: Radio,
      badge: activeMeetingCount > 0 ? activeMeetingCount : undefined,
    },
    { id: 'meetings' as TabType, label: 'Meetings', icon: ListVideo },
    { id: 'calendar' as TabType, label: 'Calendar Sync', icon: Calendar },
    { id: 'intelligence' as TabType, label: 'Intelligence', icon: FileText },
    { id: 'actions' as TabType, label: 'Action Items', icon: CheckSquare },
    ...(isAdmin ? [{ id: 'operations' as TabType, label: 'Operations', icon: Activity }] : []),
    { id: 'my-bots' as TabType, label: 'My Bots', icon: Bot },
    { id: 'settings' as TabType, label: isAdmin ? 'Admin & Bots' : 'Settings', icon: Settings },
  ];

  return (
    <div className="bg-white border-b border-slate-200 sticky top-16 z-40">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <nav className="flex space-x-1 sm:space-x-4 overflow-x-auto py-2 scrollbar-none">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => onTabChange(tab.id)}
                className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1 ${
                  isActive
                    ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-200'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <Icon className={`w-4 h-4 ${isActive ? 'text-white' : 'text-slate-500'}`} />
                {tab.label}
                {tab.badge && (
                  <span
                    className={`ml-1 text-[11px] px-1.5 py-0.2 rounded-full font-bold ${
                      isActive ? 'bg-white text-indigo-700' : 'bg-red-500 text-white'
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
};
