export interface Shape {
  area(): number;
}

export class Circle implements Shape {
  constructor(private radius: number) {}
  area(): number {
    return this.radius * 3;
  }
}

// A decoy: the same member name on a class unrelated to Shape.
export class Field {
  area(): number {
    return 1;
  }
}

export function format(value: string): string;
export function format(value: number): string;
export function format(value: string | number): string {
  return String(value);
}
