import React from 'react';
import { CheckCircle2, AlertCircle, XCircle } from 'lucide-react';

interface AlertBannerProps {
  statusMsg: { type: 'success' | 'error'; text: string } | null;
  onDismiss: () => void;
}

export const AlertBanner: React.FC<AlertBannerProps> = ({ statusMsg, onDismiss }) => {
  if (!statusMsg) return null;

  const isSuccess = statusMsg.type === 'success';

  return (
    <div
      className={`max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-4 transition-all duration-300`}
    >
      <div
        className={`p-3.5 rounded-xl border flex items-center justify-between shadow-sm ${
          isSuccess
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-rose-50 border-rose-200 text-rose-800'
        }`}
      >
        <div className="flex items-center gap-2.5 text-sm font-medium">
          {isSuccess ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 text-rose-600 flex-shrink-0" />
          )}
          <span>{statusMsg.text}</span>
        </div>
        <button
          onClick={onDismiss}
          className={`p-1 rounded-md transition-colors ${
            isSuccess ? 'hover:bg-emerald-100 text-emerald-700' : 'hover:bg-rose-100 text-rose-700'
          }`}
        >
          <XCircle className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
