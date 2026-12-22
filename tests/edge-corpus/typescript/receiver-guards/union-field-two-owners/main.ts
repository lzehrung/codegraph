import { A } from "./a";
import { B } from "./b";
export class Main {
  private repo: A | B;
  constructor(r: A | B) { this.repo = r; }
  // `A | B` is a union of two classes that both declare `save`; receiver owner is unproven.
  run() { return this.repo.save(); } // @goto not_found=save
}
