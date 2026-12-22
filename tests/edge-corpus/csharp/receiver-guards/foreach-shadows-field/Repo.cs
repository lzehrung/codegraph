namespace Guard12.App;
public class A { public int Save() => 1; } // @def foreach_shadows_field_decoy=Save
public class B { public int Save() => 2; } // @def foreach_shadows_field=Save
