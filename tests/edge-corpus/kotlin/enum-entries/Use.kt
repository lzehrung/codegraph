package okio

class Use {
  // @goto plain_entry=Plain @known-gap missing_enum_entry_goto observed=not_found
  fun plain(factory: Factory): Boolean { return factory == Factory.Plain }

  // @goto bodied_entry=Bodied @known-gap missing_enum_entry_goto observed=not_found
  fun bodied(factory: Factory): Boolean { return factory == Factory.Bodied }

  // @ref bodied_entry @known-gap missing_enum_entry_ref observed=none
  fun other(factory: Factory): Boolean { return factory != Factory.Bodied }
}
