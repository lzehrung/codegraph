package app
fun use(l: Line): String {
  val b = l.copy(sku = "x") // @ref data_class_copy_named_arg_rename @known-gap missing_data_class_copy_named_arg_rename_ref observed=none
  val c = Line(sku = "y")
  return l.sku + b.sku + c.sku
}
