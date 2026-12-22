namespace App;
public class Repo { public int Save() => 1; }
public interface IHolder {
    global::App.Repo
    Repo { get; } // @def interface_property_rename_decoy=Repo
}
