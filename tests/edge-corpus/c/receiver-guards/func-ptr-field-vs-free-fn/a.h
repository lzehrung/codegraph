struct Repo {
  int (*save)(int); // @def func_ptr_field_vs_free_fn=save
};
int save(int x); // @def func_ptr_field_vs_free_fn_forbidden1=save
