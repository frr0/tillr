import { useRef, useState } from 'react';
import { ArrowUp, Square } from 'lucide-react';

interface ComposerProps {
  running: boolean;
  disabled?: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
}

export function Composer({ running, disabled, onSend, onStop }: ComposerProps) {
  const [text, setText] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setText('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleInput = (value: string) => {
    setText(value);
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    }
  };

  return (
    <div className="border-t border-zinc-800/80 bg-[#141413] px-3 py-2.5 safe-bottom">
      <div className="flex items-end gap-2 rounded-2xl bg-[#1e1e1c] border border-zinc-800 px-3 py-2">
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(e) => handleInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Message agent..."
          className="flex-1 bg-transparent resize-none text-[15px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none max-h-40 py-1.5"
        />

        {running ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            className="shrink-0 w-10 h-10 rounded-xl bg-red-600/90 hover:bg-red-500 flex items-center justify-center text-white transition-colors"
          >
            <Square className="w-4 h-4 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!text.trim() || disabled}
            aria-label="Send"
            className="shrink-0 w-10 h-10 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:bg-zinc-800 disabled:text-zinc-600 flex items-center justify-center text-white transition-colors"
          >
            <ArrowUp className="w-5 h-5" />
          </button>
        )}
      </div>
    </div>
  );
}
