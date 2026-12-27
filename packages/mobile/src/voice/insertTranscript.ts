/** Replaces [start, end) of `value` with the transcript, adding spaces only where needed. */
export function insertTranscript(
  value: string,
  start: number,
  end: number,
  transcript: string,
): { text: string; caret: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before && !/[\s([{]$/.test(before) && !/^[\s.,;:!?)\]}]/.test(transcript) ? ' ' : '';
  const trail = after && !/^[\s.,;:!?)\]}]/.test(after) ? ' ' : '';
  return {
    text: `${before}${lead}${transcript}${trail}${after}`,
    caret: before.length + lead.length + transcript.length,
  };
}
