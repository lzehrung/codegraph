export interface OrderLine {
  readonly itemKey?: string; // @def itemKey @coverage itemKey partial
}

export interface OrderLine {
  mergedLabel: string; // @def mergedLabel @coverage mergedLabel complete
}

export interface ChildLine extends OrderLine {}
export interface OtherLine { itemKey?: number }

export type AliasedLine = {
  aliasKey: string; // @def aliasKey @coverage aliasKey complete
};
