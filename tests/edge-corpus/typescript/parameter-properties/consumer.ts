import { Service } from "./service";

export class Consumer extends Service {
  inherited() {
    return this.repository.save(4); // @ref repository @goto repository @ref save @goto save
  }
}
