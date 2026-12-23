export interface Init { state: number }

export function read(x: Init) {
  return x.state;
}
