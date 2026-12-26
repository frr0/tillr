import type { ChatMessage, ToolCallBlock } from '@tillr/shared';
import { Markdown } from './Markdown';

const MAX_OUTPUT = 4000;
const MARKS = { running: '…', done: '✓', error: '✕' } as const;

function ToolCall({ tool }: { tool: ToolCallBlock }) {
  const input = typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2);
  return (
    <details className="card text-xs" data-testid="tool-call">
      <summary className="cursor-pointer truncate">
        <span aria-label={tool.status} className={tool.status === 'error' ? 'text-red-500' : ''}>
          {MARKS[tool.status]}
        </span>{' '}
        {tool.name}
      </summary>
      {input && <pre className="code">{input.slice(0, MAX_OUTPUT)}</pre>}
      {tool.output && <pre className="code">{tool.output.slice(0, MAX_OUTPUT)}</pre>}
    </details>
  );
}

export function MessageView({ message }: { message: ChatMessage }) {
  if (message.role === 'user') {
    // Old history may list images without their data.
    const thumbnails = (message.images ?? []).filter((img) => img.dataBase64 && /^image\/(png|jpeg|gif|webp)$/.test(img.mimeType));
    return (
      <div className="ml-8 self-end whitespace-pre-wrap break-words rounded-xl bg-zinc-200 px-3 py-2 dark:bg-zinc-800">
        {message.text}
        {thumbnails.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {thumbnails.map((img, i) => (
              <img key={i} className="max-h-24 max-w-40 rounded" src={`data:${img.mimeType};base64,${img.dataBase64}`} alt={`Attached image ${i + 1}`} />
            ))}
          </div>
        )}
      </div>
    );
  }
  const tools = new Map((message.toolCalls ?? []).map((t) => [t.id, t]));
  const parts = message.parts ?? [
    ...(message.text ? [{ type: 'text' as const, text: message.text }] : []),
    ...(message.toolCalls ?? []).map((t) => ({ type: 'tool' as const, toolId: t.id })),
  ];
  return (
    <div className="flex flex-col gap-2">
      {message.thinking && (
        <details className="text-xs text-zinc-500">
          <summary className="cursor-pointer">Thinking</summary>
          <p className="whitespace-pre-wrap">{message.thinking}</p>
        </details>
      )}
      {parts.map((part, i) => {
        if (part.type === 'text') return <Markdown key={i} text={part.text} />;
        const tool = tools.get(part.toolId);
        return tool ? <ToolCall key={part.toolId} tool={tool} /> : null;
      })}
    </div>
  );
}
