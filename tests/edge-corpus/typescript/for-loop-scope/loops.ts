export const i = 100; // @def top=i @coverage top complete

export function sum(items: number[]): number {
  for (
    let i = 0; // @def first=i
    i < items.length; // @goto first=i @ref first
    i++
  ) {
    items.push(i); // @goto first=i @ref first
  }
  for (
    let i = 0; // @def second=i
    i < items.length; // @goto second=i @ref second @not-ref first
    i++
  ) {
    items.push(i); // @goto second=i @ref second @not-ref first
  }
  return i; // @goto top=i @ref top @not-ref second
}

for (let i = 0; i < 1; i++) {
  sum([i]); // @not-ref top
}

export const copy = i; // @goto top=i @ref top
