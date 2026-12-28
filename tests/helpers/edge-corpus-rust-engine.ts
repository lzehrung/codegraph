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
  "A Python variable is one thing. Its first write declares it, and the list has every other one.": [
    "python/attribute-defaults/models.py:2 @coverage normalized_default: expected partial, observed complete",
    "python/attribute-defaults/models.py:6 @coverage normalized_write: expected partial, observed complete",
    "python/attribute-defaults/models.py:7 @rename normalized_write: expected unsafe, observed wrong_target",
    "python/attribute-defaults/uses.py:4 @goto normalized_write: expected tests/edge-corpus/python/attribute-defaults/models.py:6, observed normalized_default",
    "python/attribute-defaults/uses.py:7 @goto count_write: expected tests/edge-corpus/python/attribute-defaults/models.py:14, observed count_default",
    "python/scopes/scope.py:17 @goto instanceCount: expected tests/edge-corpus/python/scopes/scope.py:12, observed classCount",
  ],
  "The class of the Python value is known: from an attribute of the class, or from what a property gives.": [
    "python/attribute-receivers/attr_users.py:50 @goto not_found=save: expected not_found, observed attrSave",
    "python/attribute-receivers/attr_users.py:50 @not-ref attrSave: expected no reference, observed 1",
    "python/receiver-guards/property-descriptor-beats-init/main.py:14 @goto not_found=save: expected not_found, observed property-descriptor-beats-init/guard39_repo.py:4:9",
  ],
  "Python follows what the corpus lists as a gap.": [
    "python/cross-file-receivers/main.py:18 @goto owner_save @known-gap missing_cross_chained_ctor: gap disappeared",
    "python/parameter-annotations/params.py:10 @goto model_repo @known-gap wrong_python_parameter_forward_annotation: gap disappeared",
    "python/scopes/closure_limits.py:14 @goto conditionalDef @known-gap method_compound_suite_def: gap disappeared",
    "python/scopes/closure_limits.py:25 @goto importedHelper @known-gap closure_local_import_rebinding: gap disappeared",
    "python/scopes/closure_limits.py:69 @coverage originalDeleted @known-gap closure_del_redefinition_coverage: gap disappeared",
    "python/scopes/closure_limits.py:69 @coverage originalDeleted @known-gap closure_del_redefinition_coverage: expected observed=complete, got partial",
  ],
  "Nothing else can give the name a meaning, so the module of the package is meant, whoever loads it.": [
    "python/imports/pkg/sub/unimported_child.py:4 @not-ref childValue: expected no reference, observed 1",
    "python/package-star-child/pkg/__init__.py:6 @goto not_found=x: expected not_found, observed packageHelper",
  ],
  "A Python value of another class counts more than the written type, and nobody says which one a reader meets.": [
    "python/receiver-guards/param-reassigned-to-other/main.py:4 @goto param_reassigned_to_other: expected tests/edge-corpus/python/receiver-guards/param-reassigned-to-other/guard36_repo.py:4, observed not_found",
  ],
  "A Python parameter with a written type keeps it, whatever a function without one gives back.": [
    "python/receiver-guards/param-reassigned-unknown/main.py:6 @goto not_found=save: expected not_found, observed param_reassigned_unknown_forbidden1",
  ],
  "Other code can give a Python attribute a value of another class, unless a written type says which one it has.": [
    "python/attribute-receivers/attr_users.py:42 @goto attrSave: expected tests/edge-corpus/python/attribute-receivers/attr_models.py:5, observed not_found",
    "python/attribute-receivers/attr_users.py:42 @ref attrSave: expected a reference, observed none",
    "python/attribute-receivers/attr_users.py:43 @goto attrSave: expected tests/edge-corpus/python/attribute-receivers/attr_models.py:5, observed not_found",
    "python/attribute-receivers/attr_users.py:43 @ref attrSave: expected a reference, observed none",
    "python/attribute-receivers/attr_users.py:87 @goto attrSave: expected tests/edge-corpus/python/attribute-receivers/attr_models.py:5, observed not_found",
    "python/attribute-receivers/attr_users.py:87 @ref attrSave: expected a reference, observed none",
    "python/cross-file-receivers/main.py:10 @goto owner_save: expected tests/edge-corpus/python/cross-file-receivers/repo.py:3, observed not_found",
    "python/cross-file-receivers/main.py:9 @goto owner_save: expected tests/edge-corpus/python/cross-file-receivers/repo.py:3, observed not_found",
    "python/receiver-guards/subclass-overrides-init-attr/main.py:9 @goto subclass_overrides_init_attr: expected tests/edge-corpus/python/receiver-guards/subclass-overrides-init-attr/guard40_repo.py:4, observed not_found",
  ],
};
