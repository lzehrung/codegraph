package app // @rename data_class_copy_named_arg_rename unsafe
data class Line(val sku: String) // @def data_class_copy_named_arg_rename=sku @coverage data_class_copy_named_arg_rename partial

class Decoy(val sku: String) // @def data_class_copy_named_arg_rename_decoy=sku
