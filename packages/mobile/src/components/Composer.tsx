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
    <div className="bg-[#171715]/95 backdrop-blur-md border-t border-white/[0.06] px-3 pt-2.5 pb-3 safe-bottom">
      <div className="flex items-end gap-2 rounded-3xl bg-[#242320] border border-white/[0.08] focus-within:border-[#d97757]/60 px-3.5 py-2 shadow-lg shadow-black/20 transition-colors">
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
          className="flex-1 bg-transparent resize-none text-[15px] leading-snug text-[#f4f3ee] placeholder:text-zinc-500 focus:outline-none max-h-40 py-2"
        />

        {running ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            className="shrink-0 w-10 h-10 rounded-full bg-red-500/90 hover:bg-red-500 active:scale-95 flex items-center justify-center text-white transition-all"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!text.trim() || disabled}
            aria-label="Send"
            className="shrink-0 w-10 h-10 rounded-full bg-[#d97757] hover:bg-[#e08364] active:scale-95 disabled:bg-zinc-800 disabled:text-zinc-600 flex items-center justify-center text-white transition-all"
          >
            <ArrowUp className="w-5 h-5 stroke-[2.25]" />
          </button>
        )}
      </div>
    </div>
  );
}
