import { fireEvent, screen } from '@testing-library/react';

/** Types `/name` into the composer and presses Enter on the first suggestion. */
export function runSlash(name: string) {
  const input = screen.getByPlaceholderText(/message agent|queue message/i);
  fireEvent.change(input, { target: { value: `/${name}` } });
  fireEvent.keyDown(input, { key: 'Enter' });
}
