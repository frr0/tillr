import { snippet, type Attachment } from '../attachments/message';
import { plainText } from '../browser/text';

export function AttachmentChips({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: Attachment[];
  disabled: boolean;
  onRemove: (id: number) => void;
}) {
  return (
    <ul aria-label="Attachments" className="flex flex-wrap gap-2 px-2 pt-2 text-xs">
      {attachments.map((a) => (
        <li
          key={a.id}
          className={`flex max-w-full items-center gap-1 p-1 ${a.kind === 'quote' ? 'self-center rounded-full bg-elevated pl-2 text-muted' : 'rounded-box border border-default'}`}
        >
          {a.kind === 'quote' ? (
            <span className="truncate">❝ {snippet(a.text)}</span>
          ) : (
            <img
              className="h-10 max-w-24 rounded-box object-cover"
              src={`data:image/jpeg;base64,${a.dataBase64}`}
              alt={`Screenshot of ${plainText(a.title) || 'the page'}`}
            />
          )}
          <button
            type="button"
            className="cursor-pointer px-1 disabled:opacity-50"
            aria-label={a.kind === 'quote' ? 'Remove quote' : 'Remove screenshot'}
            disabled={disabled}
            onClick={() => onRemove(a.id)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}
