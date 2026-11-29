import { parseDecimal } from './decimal-input.directive';

describe('parseDecimal', () => {
  it('accepts comma and dot, empty is null', () => {
    expect(parseDecimal('0,4')).toBe(0.4);
    expect(parseDecimal('0.45')).toBe(0.45);
    expect(parseDecimal('101,5')).toBe(101.5);
    expect(parseDecimal('1,')).toBe(1);
    expect(parseDecimal('')).toBeNull();
    expect(parseDecimal(',')).toBeNull();
  });
});
