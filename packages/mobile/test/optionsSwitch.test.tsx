import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OptionsContent, type McpMode } from '../src/components/OptionsSheet';

describe('MCP servers switch', () => {
  it.each<[McpMode, string, 'default' | 'none']>([
    ['default', 'true', 'none'],
    ['custom', 'true', 'none'],
    ['none', 'false', 'default'],
  ])('in %s mode is checked=%s and selects %s', (mcpMode, checked, next) => {
    const onSelectMcpMode = vi.fn();
    render(
      <OptionsContent
        mode="active"
        agent="claude"
        preset="custom"
        onApplyPreset={() => {}}
        efforts={[]}
        onSelectEffort={() => {}}
        disableSkills={false}
        onToggleSkills={() => {}}
        safeMode={false}
        onToggleSafeMode={() => {}}
        mcpMode={mcpMode}
        selectedMcps={['context7']}
        onSelectMcpMode={onSelectMcpMode}
        onToggleMcp={() => {}}
        extensions={null}
      />,
    );
    const toggle = screen.getByRole('switch', { name: 'MCP servers' });
    expect(toggle).toHaveAttribute('aria-checked', checked);
    fireEvent.click(toggle);
    expect(onSelectMcpMode).toHaveBeenCalledWith(next);
  });
});

describe('Options sheet lists', () => {
  const props = {
    mode: 'active' as const,
    agent: 'claude' as const,
    preset: 'custom' as const,
    onApplyPreset: () => {},
    efforts: ['low' as const, 'high' as const],
    onSelectEffort: () => {},
    disableSkills: false,
    onToggleSkills: () => {},
    safeMode: false,
    onToggleSafeMode: () => {},
    selectedMcps: ['context7'],
    onSelectMcpMode: () => {},
    onToggleMcp: () => {},
    extensions: null,
  };

  it('resets a custom MCP selection to default in one action, only while custom', () => {
    const onSelectMcpMode = vi.fn();
    const { rerender } = render(<OptionsContent {...props} mcpMode="custom" onSelectMcpMode={onSelectMcpMode} />);
    expect(screen.getByText('1 selected · custom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset MCP servers' }));
    expect(onSelectMcpMode.mock.calls).toEqual([['default']]);
    for (const mcpMode of ['default', 'none'] as const) {
      rerender(<OptionsContent {...props} mcpMode={mcpMode} />);
      expect(screen.queryByRole('button', { name: 'Reset MCP servers' })).not.toBeInTheDocument();
    }
  });

  it('lists the effort levels and selects one, Auto included', () => {
    const onSelectEffort = vi.fn();
    render(<OptionsContent {...props} mcpMode="default" effort="low" onSelectEffort={onSelectEffort} />);
    const select = screen.getByRole('combobox', { name: 'Effort' });
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Auto', 'Low', 'High']);
    fireEvent.change(select, { target: { value: 'high' } });
    fireEvent.change(select, { target: { value: '' } });
    expect(onSelectEffort.mock.calls).toEqual([['high'], [undefined]]);
  });
});
