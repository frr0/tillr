import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SetupScreen } from '../src/screens/SetupScreen';

describe('SetupScreen', () => {
  it('displays app version metadata in settings', () => {
    render(<SetupScreen initialConfig={null} onConnected={() => {}} />);

    const versionInfo = screen.getByTestId('version-info');
    expect(versionInfo).toHaveTextContent(/App v\d+\.\d+\.\d+/);
  });
});
