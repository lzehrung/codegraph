export type T = string; // @def outerT=T
export type U = number; // @def outerU=U

export interface Channel<
  in T, // @def channelT=T @coverage channelT complete
  out U, // @def channelU=U
> {
  send(value: T): U; // @goto channelT=T @ref channelT @not-ref outerT
}

export type Wrapped<
  out, // @def wrappedOut=out
> = out[]; // @goto wrappedOut=out @ref wrappedOut

export class Cell<
  in out V, // @def cellV=V
> {
  value?: V; // @goto cellV=V @ref cellV
}

export type Plain = T; // @goto outerT=T @ref outerT @not-ref channelT
