import { useState } from 'react';
import type { ToolCallBlock } from '@shellgui/shared';
import { ChevronDown, ChevronRight, Wrench, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';

interface ToolCallCardProps {
  tool: ToolCallBlock;
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  const target = obj.file_path ?? obj.Path ?? obj.path ?? obj.command ?? obj.CommandLine ?? obj.query;
  if (typeof target === 'string') {
    return target.length > 48 ? target.slice(0, 45) + '...' : target;
  }
  return '';
}

export function ToolCallCard({ tool }: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeInput(tool.input);

  return (
    <div
      className={`${expanded ? 'rounded-[24px]' : 'rounded-full'} bg-[#21201e] border border-white/[0.06] overflow-hidden text-xs`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-3.5 py-2.5 text-left hover:bg-white/[0.03] transition-colors"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        )}
        <Wrench className="w-3.5 h-3.5 text-[#d97757] shrink-0" />
        <span className="font-medium text-zinc-200 shrink-0">{tool.name}</span>
        {summary && <span className="text-zinc-500 truncate flex-1 font-mono">{summary}</span>}
        <span className="ml-auto shrink-0">
          {tool.status === 'running' && <Loader2 className="w-3.5 h-3.5 text-[#d97757] animate-spin" />}
          {tool.status === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
          {tool.status === 'error' && <AlertCircle className="w-3.5 h-3.5 text-red-400" />}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-zinc-800/80 px-3 py-2.5 space-y-2 bg-[#141413]">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Input</div>
            <pre className="text-[11px] text-zinc-300 font-mono overflow-x-auto whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
              {JSON.stringify(tool.input, null, 2)}
            </pre>
          </div>
          {tool.output !== undefined && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Output</div>
              <pre className="text-[11px] text-zinc-300 font-mono overflow-x-auto whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                {tool.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
