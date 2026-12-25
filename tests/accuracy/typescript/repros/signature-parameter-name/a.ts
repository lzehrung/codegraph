// The function type's `stream` opens the outer parameter.
export function run(stream: string, done: (stream: number) => void) {
  done(stream.length);
}
