import { useState } from 'react';
import type { ToolCallBlock } from '@tillr/shared';
import { ChevronDown, ChevronRight, Wrench, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { Linkify } from './Linkify';

interface ToolCallCardProps {
  tool: ToolCallBlock;
  childTools?: ToolCallBlock[];
  trackedInPanel?: boolean;
}

export function isSubagentToolName(name: string): boolean {
  return name === 'Agent' || name === 'invoke_subagent' || name === 'Task';
}

function summarizeInput(input: unknown, toolName?: string): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  const target =
    toolName && isSubagentToolName(toolName)
      ? (obj.description ?? obj.Role ?? obj.subagent_type ?? obj.file_path ?? obj.Path ?? obj.path ?? obj.command ?? obj.CommandLine ?? obj.query)
      : (obj.file_path ?? obj.Path ?? obj.path ?? obj.command ?? obj.CommandLine ?? obj.query ?? obj.description);
  if (typeof target === 'string') {
    return target.length > 48 ? target.slice(0, 45) + '...' : target;
  }
  return '';
}

function ChildToolStatusDot({ status }: { status: ToolCallBlock['status'] }) {
  if (status === 'error') {
    return <span className="h-1.5 w-1.5 rounded-full bg-danger shrink-0" aria-label="error" />;
  }
  if (status === 'done') {
    return <span className="h-1.5 w-1.5 rounded-full bg-success shrink-0" aria-label="done" />;
  }
  return <span className="h-1.5 w-1.5 rounded-full bg-(--text-color-muted) shrink-0" aria-label="running" />;
}

export function ToolCallCard({ tool, childTools = [], trackedInPanel = false }: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeInput(tool.input, tool.name);
  const hasChildren = childTools.length > 0;
  const suppressSpinner = tool.status === 'running' && trackedInPanel;

  return (
    <div
      data-testid="tool-call-card"
      data-tool-name={tool.name}
      className={`${expanded ? 'rounded-card' : 'rounded-full'} bg-subtle border border-default overflow-hidden text-xs`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-3.5 py-2.5 text-left hover:bg-elevated transition-colors"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-dim shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-dim shrink-0" />
        )}
        <Wrench className="w-3.5 h-3.5 text-body shrink-0" />
        <span className="font-medium text-body shrink-0">{tool.name}</span>
        {summary && <span className="text-dim truncate flex-1 font-mono">{summary}</span>}
        {hasChildren && (
          <span className="shrink-0 rounded-full bg-elevated px-2 py-0.5 text-[10px] tabular-nums text-muted">
            {childTools.length} {childTools.length === 1 ? 'tool' : 'tools'}
          </span>
        )}
        <span className="ml-auto shrink-0">
          {tool.status === 'running' && (
            suppressSpinner ? (
              <span
                data-testid="tool-active-badge"
                className="inline-flex items-center gap-1 rounded-full bg-elevated px-2 py-0.5 text-[10px] text-muted"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-(--text-color-body)" aria-hidden="true" />
                active
              </span>
            ) : (
              <Loader2 className="w-3.5 h-3.5 text-body animate-spin" />
            )
          )}
          {tool.status === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-success" />}
          {tool.status === 'error' && <AlertCircle className="w-3.5 h-3.5 text-danger" />}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-default px-3 py-2.5 space-y-2 bg-code">
          {hasChildren && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-dim mb-1">
                Child tools ({childTools.length})
              </div>
              <ul className="space-y-1 max-h-48 overflow-y-auto">
                {childTools.map((child) => {
                  const childSummary = summarizeInput(child.input, child.name);
                  return (
                    <li
                      key={child.id}
                      data-testid="child-tool-row"
                      className="flex items-center gap-2 text-[11px] text-body"
                    >
                      <ChildToolStatusDot status={child.status} />
                      <span className="font-medium text-body shrink-0">{child.name}</span>
                      {childSummary && (
                        <span className="text-dim font-mono truncate">{childSummary}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <div>
            <div className="text-[10px] uppercase tracking-wider text-dim mb-1">Input</div>
            <pre className="text-[11px] text-body font-mono overflow-x-auto whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
              <Linkify text={JSON.stringify(tool.input, null, 2) ?? ''} />
            </pre>
          </div>
          {tool.output !== undefined && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-dim mb-1">Output</div>
              <pre className="text-[11px] text-body font-mono overflow-x-auto whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                <Linkify text={tool.output} />
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
