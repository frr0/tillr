import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { QuotaText } from '../src/components/QuotaText';
import { quotaBarColor, quotaTextColor } from '../src/quota';

describe('quota color helpers', () => {
  it('maps remaining percentages to semantic text colors', () => {
    expect(quotaTextColor(null)).toBe('text-dim');
    expect(quotaTextColor(0)).toBe('text-danger');
    expect(quotaTextColor(15)).toBe('text-danger');
    expect(quotaTextColor(16)).toBe('text-warning');
    expect(quotaTextColor(40)).toBe('text-warning');
    expect(quotaTextColor(41)).toBe('text-success');
    expect(quotaTextColor(100)).toBe('text-success');
  });

  it('maps remaining percentages to semantic bar colors', () => {
    expect(quotaBarColor(null)).toBe('bg-accent-soft');
    expect(quotaBarColor(0)).toBe('bg-danger');
    expect(quotaBarColor(15)).toBe('bg-danger');
    expect(quotaBarColor(16)).toBe('bg-warning');
    expect(quotaBarColor(40)).toBe('bg-warning');
    expect(quotaBarColor(41)).toBe('bg-success');
    expect(quotaBarColor(100)).toBe('bg-success');
  });
});

describe('QuotaText', () => {
  it('colors percentages following 5h and week labels', () => {
    const { container } = render(<QuotaText text="5h 12% · week 80%" />);
    const spans = Array.from(container.querySelectorAll('span'));
    expect(spans).toHaveLength(2);
    expect(spans[0]).toHaveTextContent('12%');
    expect(spans[0].className).toBe('text-danger');
    expect(spans[1]).toHaveTextContent('80%');
    expect(spans[1].className).toBe('text-success');
    expect(container.textContent).toBe('5h 12% · week 80%');
  });

  it('colors percentages preceding 5h when not a floor setting', () => {
    const { container } = render(<QuotaText text="Selected claude (35% 5h left)" />);
    const spans = Array.from(container.querySelectorAll('span'));
    expect(spans).toHaveLength(1);
    expect(spans[0]).toHaveTextContent('35%');
    expect(spans[0].className).toBe('text-warning');
    expect(container.textContent).toBe('Selected claude (35% 5h left)');
  });

  it('leaves floor percentages and unrelated text uncolored', () => {
    const { container } = render(<QuotaText text="Interactive · 35% 5h floor · plain" />);
    expect(container.querySelectorAll('span')).toHaveLength(0);
    expect(container.textContent).toBe('Interactive · 35% 5h floor · plain');
  });

  it('does not partially color decimal percentages before 5h', () => {
    const { container } = render(<QuotaText text="12.5% 5h left" />);
    expect(container.querySelectorAll('span')).toHaveLength(0);
    expect(container.textContent).toBe('12.5% 5h left');
  });
});
