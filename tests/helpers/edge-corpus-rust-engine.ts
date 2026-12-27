/** The markers of the edge corpus that the Rust engine answers otherwise, by the reason why that is right. */
export const RUST_ENGINE_MARKERS: Readonly<Record<string, readonly string[]>> = {
  "The lists of both builds hold every use, so they are whole. The renames stay unsafe.": [
    "go/build-tag-variables/store/full.go:7 @coverage fullMode: expected partial, observed complete",
    "go/build-tag-variables/store/full.go:11 @coverage fullLimit: expected partial, observed complete",
    "go/build-tag-variables/store/small.go:5 @coverage smallMode: expected partial, observed complete",
    "go/build-tag-variables/store/small.go:7 @coverage smallLimit: expected partial, observed complete",
  ],
  "An embedded field is a declaration of its own, which a selector and a key name. Its type has the other uses.": [
    "go/receiver-guards/embedded-selectors/main.go:16 @goto local_type: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/main.go:9, observed embedded-selectors/main.go:13:22",
    "go/receiver-guards/embedded-selectors/main.go:16 @ref local_type: expected a reference, observed none",
    "go/receiver-guards/embedded-selectors/main.go:21 @coverage alias: expected partial, observed complete",
    "go/receiver-guards/embedded-selectors/main.go:21 @rename alias: expected unsafe, observed safe",
    "go/receiver-guards/embedded-selectors/main.go:25 @goto alias: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/main.go:21, observed embedded-selectors/main.go:23:23",
    "go/receiver-guards/embedded-selectors/main.go:28 @goto alias: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/main.go:21, observed embedded-selectors/main.go:23:23",
    "go/receiver-guards/embedded-selectors/main.go:28 @ref alias: expected a reference, observed none",
    "go/receiver-guards/embedded-selectors/main.go:33 @goto repo_type: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/store/repo.go:3, observed embedded-selectors/main.go:31:31",
    "go/receiver-guards/embedded-selectors/main.go:36 @goto repo_type: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/store/repo.go:3, observed embedded-selectors/main.go:31:31",
    "go/receiver-guards/embedded-selectors/main.go:36 @ref repo_type: expected a reference, observed none",
    "go/receiver-guards/embedded-selectors/main.go:47 @goto not_found=Reader: expected not_found, observed embedded-selectors/main.go:44:27",
    "go/receiver-guards/embedded-selectors/main.go:79 @goto box_type: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/store/repo.go:7, observed embedded-selectors/main.go:75:24",
    "go/receiver-guards/embedded-selectors/main.go:79 @ref box_type: expected a reference, observed none",
    "go/receiver-guards/embedded-selectors/main.go:82 @goto box_type: expected tests/edge-corpus/go/receiver-guards/embedded-selectors/store/repo.go:7, observed embedded-selectors/main.go:75:24",
    "go/receiver-guards/embedded-selectors/main.go:82 @ref box_type: expected a reference, observed none",
  ],
  "The class behind `new (class extends Base {})()` is known, so every use is found and its override is renamed along.":
    [
      "typescript/receiver-guards/class-expression-override/base.ts:2 @coverage class_expression_override_base: expected partial, observed complete",
    ],
  "In a case with one type the variable has that type, and the scopes prove its uses.": [
    "go/receiver-guards/embedded-selectors/main.go:53 @coverage case_binding: expected partial, observed complete",
    "go/receiver-guards/embedded-selectors/main.go:53 @rename case_binding: expected unsafe, observed safe",
  ],
  "A type switch accounts for the declaration and the uses in its case bodies.": [
    "go/short-declarations/short.go:84 @coverage alias: expected partial, observed complete",
  ],
  "The engine follows what the corpus lists as a gap.": [
    "go/receiver-guards/embedded-selectors/main.go:86 @goto box_method @known-gap missing_generic_written_receiver: gap disappeared",
    "go/resolution/widget/promoted_literal.go:6 @coverage RemoteListenTimeout: expected partial, observed complete",
    "go/resolution/widget/promoted_literal.go:13 @goto RemoteListenTimeout @known-gap promoted_struct_literal_key: gap disappeared",
    "go/struct-field-indirect-consumer-refs/app/main.go:6 @ref struct_field_indirect_consumer_refs @known-gap missing_struct_field_indirect_consumer_refs_ref: expected observed=none, got struct_field_indirect_consumer_refs",
    "go/struct-field-indirect-consumer-refs/app/main.go:6 @ref struct_field_indirect_consumer_refs @known-gap missing_struct_field_indirect_consumer_refs_ref: gap disappeared",
    "go/struct-field-indirect-consumer-refs/store/repo.go:3 @rename struct_field_indirect_consumer_refs: expected unsafe, observed safe",
    "go/struct-field-indirect-consumer-refs/store/repo.go:4 @coverage struct_field_indirect_consumer_refs: expected partial, observed complete",
    "typescript/interface-property-mapped-template/line.ts:2 @rename mapped_template_sku @known-gap wrong_interface_property_mapped_template_rename: gap disappeared",
    "typescript/interface-property-structural-class/plain.ts:4 @rename plain_sku @known-gap wrong_class_assigned_to_interface_rename: gap disappeared",
    "typescript/modules/error-consumer.ts:3 @ref original @known-gap parse_error_reexport_reference: expected observed=none, got original",
    "typescript/modules/error-consumer.ts:3 @ref original @known-gap parse_error_reexport_reference: gap disappeared",
  ],
  "The engine accounts for every token with the name.": [
    "typescript/commonjs-namespace/util.js:2 @coverage helper: expected partial, observed complete",
    "typescript/modules/source.ts:2 @coverage original: expected partial, observed complete",
    "typescript/parameter-properties/service.ts:10 @coverage repository: expected partial, observed complete",
  ],
  "The name declares or means a member of a type without a name.": [
    "typescript/grammar-forms/declare.ts:41 @goto not_found=x: expected not_found, observed site",
    "typescript/grammar-forms/declare.ts:42 @goto not_found=y: expected not_found, observed site",
    "typescript/receiver-guards/class-expression-override/main.ts:4 @goto not_found=save: expected not_found, observed class-expression-override/main.ts:3:39",
  ],
  "The compiler lists a name taken out of an object as a use of the property.": [
    "typescript/interface-properties/read.tsx:12 @not-ref itemKey: expected no reference, observed 1",
    "typescript/parameter-properties/service.ts:19 @not-ref repository: expected no reference, observed 1",
  ],
  "The doubt is about the package that the file adds to, and every use in the project is known.": [
    "typescript/syntax/ambient.d.ts:2 @coverage pluginCall: expected unaccounted occurrence at consumer.ts:1:10, observed strategy_unavailable at undefined",
  ],
  "The tag of a component gives the prop its value, so another file uses the name in its markup.": [
    "svelte/stores/Row.svelte:3 @coverage amount: expected complete, observed partial",
  ],
};
