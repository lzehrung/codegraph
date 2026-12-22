import { A } from "./a";
export class B extends A {
  save() { return 2; } // @def subclass_narrows_field_type=save
}
