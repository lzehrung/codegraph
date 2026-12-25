// Each declaration is renamed alone and `extends` is missed.
export interface Line {
  id?: string;
}
export interface Line {
  label: string;
}
export interface Child extends Line {}
