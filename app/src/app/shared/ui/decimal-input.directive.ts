import { Directive, ElementRef, forwardRef, HostListener, inject } from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';

/**
 * Decimal number field that accepts both "0,4" and "0.4".
 *
 * `<input type="number">` rejects the decimal comma in Safari/iOS with a
 * Serbian locale (the value silently becomes empty), so decimal fields use
 * `<input type="text" inputmode="decimal" appDecimal>` instead. The model
 * value is a number (or null when empty); the field shows a comma.
 */
@Directive({
  selector: 'input[appDecimal]',
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => DecimalInputDirective), multi: true }],
})
export class DecimalInputDirective implements ControlValueAccessor {
  private readonly el = inject<ElementRef<HTMLInputElement>>(ElementRef);
  private onChange: (v: number | null) => void = () => undefined;
  private onTouched: () => void = () => undefined;

  writeValue(v: unknown): void {
    this.el.nativeElement.value = v == null || v === '' || Number.isNaN(Number(v)) ? '' : String(v).replace('.', ',');
  }

  registerOnChange(fn: (v: number | null) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(disabled: boolean): void {
    this.el.nativeElement.disabled = disabled;
  }

  @HostListener('input')
  onInput(): void {
    const input = this.el.nativeElement;
    // Keep only digits and a single decimal separator.
    let text = input.value.replace(/\./g, ',').replace(/[^\d,]/g, '');
    const i = text.indexOf(',');
    if (i !== -1) text = text.slice(0, i + 1) + text.slice(i + 1).replace(/,/g, '');
    if (text !== input.value) input.value = text;
    this.onChange(parseDecimal(text));
  }

  @HostListener('blur')
  onBlur(): void {
    this.onTouched();
  }
}

export function parseDecimal(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (!t || t === '.') return null;
  const n = Number(t.endsWith('.') ? t.slice(0, -1) : t);
  return Number.isFinite(n) ? n : null;
}
