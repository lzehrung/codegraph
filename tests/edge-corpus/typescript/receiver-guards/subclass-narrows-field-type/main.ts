import { Base } from "./base";
import { B } from "./b";
export class Main extends Base {
  declare repo: B;
  run() { return this.repo.save(); } // @goto subclass_narrows_field_type
}
