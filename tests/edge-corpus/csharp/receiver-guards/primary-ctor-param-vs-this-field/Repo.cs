namespace Guard13.App;
public class A { public int Save() => 1; } // @def primary_ctor_param_vs_this_field_decoy=Save
public class B { public int Save() => 2; } // @def primary_ctor_param_vs_this_field=Save
public class Base { protected B repo; }
