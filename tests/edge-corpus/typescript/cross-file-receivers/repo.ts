export class Repo {
  count = 0; // @def owner_count=count
  save(x: number) { return x; } // @def owner_save=save
  static make() { return 1; } // @def owner_make=make
}
export interface Line { sku: string } // @def owner_sku=sku
