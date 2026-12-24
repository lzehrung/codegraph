package okio

enum class Factory {
  Plain, // @def plain_entry=Plain @coverage plain_entry partial @rename plain_entry unsafe
  Bodied { // @def bodied_entry=Bodied @coverage bodied_entry partial @rename bodied_entry unsafe
    override fun make(): Int { return 2 }
  };

  open fun make(): Int { return 1 }
}
