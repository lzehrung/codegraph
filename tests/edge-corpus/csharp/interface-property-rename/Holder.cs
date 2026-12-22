namespace App;
public class Holder : IHolder { // @rename interface_property_rename unsafe
  public global::App.Repo
  Repo { get; } = new(); // @def interface_property_rename=Repo
}
