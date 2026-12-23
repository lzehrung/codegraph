import { Repo } from "./repo";
export class Box<Repo> {
  private r: Repo;
  constructor(r: Repo) { this.r = r; }
  // `Repo` is the generic type parameter `<Repo>`, not imported `Repo`, so `this.r.save()` has no concrete owner.
  run() { return this.r.save(); } // @goto not_found=save
}
