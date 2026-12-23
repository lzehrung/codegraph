import UIKit

class Unrelated {
  class WrittenRepo {
    func save() {} // @def unrelated_nested=save
  }
  class UIView {
    func frameworkOnly() {} // @def unrelated_framework=frameworkOnly
  }
}
class WrittenHost: WrittenBase {
  var itemFromBaseScope: NestedRepo { NestedRepo() }
  var middle: Middle { Middle(repo: WrittenRepo()) }
  var repo: WrittenRepo { WrittenRepo() }
  override var replaced: WrittenRepo { OverrideRepo() } // @def derived_replaced=replaced
  weak var weakRepo: WrittenRepo?
  var forcedRepo: WrittenRepo!
  lazy var lazyRepo: WrittenRepo = WrittenRepo()
  static let shared: WrittenRepo = WrittenRepo()
  class var sharedClass: WrittenRepo { WrittenRepo() }
  let inferred = makeRepo()
  var alias: WrittenAlias { WrittenRepo() }
  var specializedAlias: SpecializedAlias { Box<WrittenRepo>() }
  var boxed: Box<WrittenRepo> { Box<WrittenRepo>() }
  var erased: any Saving { Concrete() }
  var hiddenType: some Saving { Concrete() }
  var protocolRepo: Saving { Concrete() }
  var region: Region.Repo { .init() }
  var overridden: OverrideRepo { OverrideRepo() }
  func exercise(_ optional: WrittenRepo?, _ view: UIView, _ rows: [WrittenRepo]) {
    self.middle.repo.save() // @goto written_save @ref written_save @not-ref unrelated_nested
    repo.save() // @goto written_save @ref written_save
    self.item.save() // @goto nested_save @not-ref top_level_nested_decoy
    itemFromBaseScope.save() // @goto nested_save @not-ref top_level_nested_decoy
    _ = self.replaced // @goto derived_replaced @not-ref base_replaced
    region.locate() // @goto inherited_region @ref inherited_region @not-ref other_region
    self.overridden.save() // @goto override_save @ref override_save @not-ref written_save
    weakRepo?.save() // @goto written_save
    self.weakRepo?.save() // @goto written_save
    self.weakRepo!.save() // @goto written_save
    self.forcedRepo.save() // @goto written_save
    self.lazyRepo.save() // @goto written_save
    optional?.save() // @goto written_save
    self.repo.extensionOnly() // @goto written_extension @ref written_extension @not-ref other_extension
    self.repo.hidden() // @goto not_found=hidden @not-ref written_private
    self.repo.fileOnly() // @goto not_found=fileOnly @not-ref written_fileprivate
    Self.shared.save() // @goto written_save
    WrittenHost.sharedClass.save() // @goto written_save
    self.shared.save() // @goto not_found=save @not-ref written_save
    inferred.save() // @goto not_found=save @not-ref written_save
    alias.save() // @goto written_save
    specializedAlias.save() // @goto not_found=save @not-ref box_save
    boxed.save() // @goto box_save @not-ref written_save
    boxed.constrained() // @goto not_found=constrained @not-ref constrained_written @not-ref constrained_other
    self.erased.save() // @goto protocol_save @not-ref concrete_save
    hiddenType.save() // @goto protocol_save @not-ref concrete_save
    protocolRepo.save() // @goto protocol_save @not-ref concrete_save
    erased.concreteOnly() // @goto not_found=concreteOnly @not-ref concrete_only @not-ref other_concrete
    view.frameworkOnly() // @goto framework_extension @ref framework_extension @not-ref unrelated_framework
    for q: WrittenRepo in rows {
      q.save() // @goto written_save
    }
    for repo in rows {
      repo.save() // @goto not_found=save @not-ref written_save
    }
    let known = ExtensionRepo()
    known.save() // @goto extension_nested_save @ref extension_nested_save @not-ref written_save
    repo.save() // @goto written_save
    func hiddenOwner(_ p: Wrapping.Hidden, _ f: Wrapping.FileOnly) {
      p.locate() // @goto not_found=locate @not-ref private_nested @not-ref inherited_region
      f.locate() // @goto not_found=locate @not-ref fileprivate_nested @not-ref inherited_region
    }
  }
  func shadows(repo: OtherRepo, opt: OtherRepo?) {
    repo.save() // @goto other_save @not-ref written_save
    do {
      let repo = makeRepo()
      repo.save() // @goto not_found=save @not-ref written_save @not-ref other_save
    }
    do {
      let (repo, _) = (makeRepo(), 0)
      repo.save() // @goto not_found=save @not-ref written_save @not-ref other_save
    }
    _ = { (repo: OverrideRepo) in
      repo.save() // @goto override_save @not-ref written_save @not-ref other_save
    }
    _ = { [repo] in
      repo.save() // @goto other_save @not-ref written_save
    }
    if let repo = opt {
      repo.save() // @goto other_save @not-ref written_save
    }
    guard let repo = opt else { return }
    repo.save() // @goto other_save @not-ref written_save
  }
}
class FrameworkChild: UILabel {
  func inherit() {
    inheritedOnly() // @goto not_found=inheritedOnly
  }
}
func makeRepo() -> WrittenRepo { WrittenRepo() }
func containers<T>(_ value: T, _ tuple: (WrittenRepo, WrittenRepo), _ rows: [WrittenRepo], _ dict: [Int: WrittenRepo], _ make: () -> WrittenRepo) {
  value.save() // @goto not_found=save @not-ref written_save
  tuple.0.save() // @goto not_found=save @not-ref written_save
  rows[0].save() // @goto not_found=save @not-ref written_save
  dict[0]?.save() // @goto not_found=save @not-ref written_save
  make().save() // @goto not_found=save @not-ref written_save
}
func generic<WrittenRepo>(_ value: WrittenRepo) {
  let copy: WrittenRepo = value // @goto not_found=WrittenRepo
  copy.save() // @goto not_found=save @not-ref written_save
}
