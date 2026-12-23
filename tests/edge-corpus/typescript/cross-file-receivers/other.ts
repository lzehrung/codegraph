export class Other {
  count = 1; // @def decoy_count=count
  save(x: number) { return -x; } // @def decoy_save=save
  static make() { return -1; } // @def decoy_make=make
}
export interface OtherLine { sku: string } // @def decoy_sku=sku
