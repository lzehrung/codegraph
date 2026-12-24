#define CALLING_CONVENTION // @def prefixed_ptr_field_macro=CALLING_CONVENTION @coverage prefixed_ptr_field_macro partial
struct Repo {
  int (*save)(int); // @def func_ptr_field_vs_free_fn=save
  int (CALLING_CONVENTION *prefixed)(int); // @def prefixed_ptr_field=prefixed @goto not_found=CALLING_CONVENTION @not-ref prefixed_ptr_field_macro
};
int save(int x); // @def func_ptr_field_vs_free_fn_forbidden1=save
int prefixed(int x); // @def prefixed_ptr_field_decoy=prefixed
typedef int (CALLING_CONVENTION *Callback)(int); // @def prefixed_typedef=Callback @goto not_found=CALLING_CONVENTION @not-ref prefixed_ptr_field_macro
