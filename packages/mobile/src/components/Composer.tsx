import { useRef, useState } from 'react';
import type { ImageAttachment } from '@shellgui/shared';
import { ArrowUp, ImagePlus, Square, X } from 'lucide-react';

interface ComposerProps {
  running: boolean;
  disabled?: boolean;
  onSend: (text: string, images?: ImageAttachment[]) => void;
  onStop: () => void;
}

async function fileToAttachment(file: File): Promise<ImageAttachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  // Resize large mobile photos client-side to keep Tailscale uploads snappy
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = dataUrl;
    });
    const maxDim = 1600;
    if (img.width > maxDim || img.height > maxDim) {
      const scale = maxDim / Math.max(img.width, img.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const compressed = canvas.toDataURL('image/jpeg', 0.85);
        const base64 = compressed.split(',')[1] ?? '';
        return { name: file.name || 'photo.jpg', mimeType: 'image/jpeg', dataBase64: base64 };
      }
    }
  } catch {
    // Fall back to original file bytes if canvas resize unavailable (e.g. jsdom).
  }

  const base64 = dataUrl.split(',')[1] ?? '';
  return {
    name: file.name || 'image.png',
    mimeType: file.type || 'image/jpeg',
    dataBase64: base64,
  };
}

export function Composer({ running, disabled, onSend, onStop }: ComposerProps) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canSend = (text.trim().length > 0 || images.length > 0) && !disabled;

  const submit = () => {
    if (!canSend) return;
    onSend(text.trim(), images.length > 0 ? images : undefined);
    setText('');
    setImages([]);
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

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const picked = await Promise.all(Array.from(fileList).slice(0, 4).map(fileToAttachment));
    setImages((prev) => [...prev, ...picked].slice(0, 4));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <div className="bg-[#171715]/95 backdrop-blur-md border-t border-white/[0.06] px-3 pt-2.5 pb-3 safe-bottom space-y-2">
      {images.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {images.map((img, idx) => (
            <div
              key={`${img.name}-${idx}`}
              className="relative w-16 h-16 rounded-xl overflow-hidden border border-white/10 shrink-0 bg-[#21201e]"
            >
              <img
                src={`data:${img.mimeType};base64,${img.dataBase64}`}
                alt={img.name}
                className="w-full h-full object-cover"
              />
              <button
                type="button"
                aria-label="Remove image"
                onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/75 text-white flex items-center justify-center"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex items-end gap-2 rounded-3xl bg-[#242320] border border-white/[0.08] focus-within:border-[#d97757]/60 px-2.5 py-2 shadow-lg shadow-black/20 transition-colors">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          onChange={(e) => handleFiles(e.target.files)}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={running || disabled}
          aria-label="Attach image"
          className="shrink-0 w-10 h-10 rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-40 flex items-center justify-center transition-colors"
        >
          <ImagePlus className="w-5 h-5" />
        </button>

        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(e) => handleInput(e.target.value)}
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
            disabled={!canSend}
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
