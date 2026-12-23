class WrittenRepo {
  func save() {} // @def written_save=save
  private func hidden() {} // @def written_private=hidden
  fileprivate func fileOnly() {} // @def written_fileprivate=fileOnly
}
class OtherRepo {
  func save() {} // @def other_save=save
  func extensionOnly() {} // @def other_extension=extensionOnly
  func hidden() {} // @def other_private=hidden
  func fileOnly() {} // @def other_fileprivate=fileOnly
  func concreteOnly() {} // @def other_concrete=concreteOnly
}
class OverrideRepo: WrittenRepo {
  override func save() {} // @def override_save=save
}
class WrittenBase {
  class NestedRepo {
    func save() {} // @def nested_save=save
  }
  var item: NestedRepo { NestedRepo() }
  class Region {
    class Repo { func locate() {} } // @def inherited_region=locate
  }
  var replaced: WrittenRepo { WrittenRepo() } // @def base_replaced=replaced
}
class NestedRepo {
  func save() {} // @def top_level_nested_decoy=save
}
class Region {
  class Repo { func locate() {} } // @def other_region=locate
}
class Wrapping {
  private class Hidden { func locate() {} } // @def private_nested=locate
  fileprivate class FileOnly { func locate() {} } // @def fileprivate_nested=locate
}
struct Middle {
  var repo: WrittenRepo // @def middle_repo=repo @coverage middle_repo partial @rename middle_repo unsafe
}
struct Box<T> {
  func save() {} // @def box_save=save @coverage box_save partial @rename box_save unsafe
}
protocol Saving {
  func save() // @def protocol_save=save
}
struct Concrete: Saving {
  func save() {} // @def concrete_save=save
  func concreteOnly() {} // @def concrete_only=concreteOnly @coverage concrete_only partial @rename concrete_only unsafe
}
typealias WrittenAlias = WrittenRepo
typealias SpecializedAlias = Box<WrittenRepo>
