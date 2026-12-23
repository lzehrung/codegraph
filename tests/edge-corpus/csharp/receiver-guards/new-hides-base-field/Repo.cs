namespace Guard15.App;
public class A { public int Save() => 1; } // @def new_hides_base_field=Save
public class B { public int Save() => 2; } // @def new_hides_base_field_decoy=Save
