// Control, zero-width and bidirectional formatting characters; newline and tab are kept.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/** Makes untrusted text safe to show on a consent card: nothing invisible, nothing reordering. */
export const plainText = (value: string): string =>
  value.replace(HIDDEN, (c) => `\\u{${c.charCodeAt(0).toString(16).padStart(4, '0')}}`);
