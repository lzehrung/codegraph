import UIKit

extension WrittenRepo {
  func extensionOnly() {} // @def written_extension=extensionOnly
}
extension Box where T == WrittenRepo {
  func constrained() {} // @def constrained_written=constrained
}
extension Box where T == OtherRepo {
  func constrained() {} // @def constrained_other=constrained
}
extension UIView {
  func frameworkOnly() {} // @def framework_extension=frameworkOnly @coverage framework_extension complete @rename framework_extension safe
}
extension UILabel {
  func inheritedOnly() {} // @def framework_inherited=inheritedOnly @coverage framework_inherited partial @rename framework_inherited unsafe
  func unusedOnly() {} // @def framework_unused=unusedOnly @coverage framework_unused complete @rename framework_unused safe
}
extension WrittenHost {
  struct ExtensionRepo {
    func save() {} // @def extension_nested_save=save
  }
}
