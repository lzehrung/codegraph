export namespace A {
  export namespace B {
    export function f(value: string): string {
      return value;
    }
  }
}
export namespace Z {
  export namespace B {
    // This `f` opens `A.B.f`.
    export function f(value: number): number {
      return value;
    }
  }
}
