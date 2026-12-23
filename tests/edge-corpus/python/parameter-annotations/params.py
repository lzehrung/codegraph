from repo import Repo
import decoy as other

class T:
    class Repo:  # @def dotted_repo=Repo
        pass

def plain(r: Repo): # @goto model_repo @known-gap wrong_python_parameter_plain_annotation observed=site
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_plain_body observed=params.py:8:14
def forward(r: "Repo"): # @goto model_repo @known-gap wrong_python_parameter_forward_annotation observed=params.py:10:5
    return Repo() # @goto model_repo
def star(*args: Repo): # @goto model_repo @known-gap wrong_python_parameter_varargs_annotation observed=site
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_varargs_body observed=params.py:12:17
def kwargs(**kw: Repo): # @goto model_repo @known-gap wrong_python_parameter_kwargs_annotation observed=site
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_kwargs_body observed=params.py:14:18
def optional(r: Repo = None): # @goto model_repo
    return Repo() # @goto model_repo
def generic(r: list[Repo]): # @goto model_repo @known-gap wrong_python_parameter_generic_annotation observed=site
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_generic_body observed=params.py:18:21
def dotted(r: T.Repo): # @goto dotted_repo @known-gap missing_python_parameter_dotted_annotation observed=not_found
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_dotted_body observed=params.py:20:17
def module(r: other.Repo): # @goto other_repo @known-gap missing_python_parameter_module_annotation observed=not_found
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_module_body observed=params.py:22:21
def shadows(Repo):  # @def actual_parameter=Repo
    return Repo() # @goto actual_parameter
async def async_union(
    r: Repo | None, # @goto model_repo @known-gap wrong_python_parameter_union_annotation observed=params.py:29:8
    *,
    k: Repo, # @goto model_repo @known-gap wrong_python_parameter_keyword_only_annotation observed=site
):
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_async_body observed=params.py:29:8
def no_annotation(r):
    return Repo() # @goto model_repo
def positional(
    r: Repo, # @goto model_repo @known-gap wrong_python_parameter_positional_only_annotation observed=site
    /,
):
    return Repo() # @goto model_repo @known-gap wrong_python_parameter_positional_only_body observed=params.py:35:8
class K:
    def method(
        self,
        r: Repo, # @goto model_repo @known-gap wrong_python_parameter_method_annotation observed=site
    ) -> Repo: # @goto model_repo @known-gap wrong_python_parameter_return_annotation observed=params.py:42:12
        return Repo() # @goto model_repo @known-gap wrong_python_parameter_method_body observed=params.py:42:12
factory = lambda r: Repo() # @goto model_repo
def same_name(
    Repo:  # @def same_parameter=Repo
        Repo, # @goto model_repo @known-gap wrong_python_parameter_same_name_annotation observed=site
):
    return Repo # @goto same_parameter @known-gap wrong_python_parameter_same_name_body observed=params.py:48:9
def same_name_default(
    Repo:  # @def default_parameter=Repo
        Repo = None, # @goto model_repo @known-gap wrong_python_parameter_same_name_default_annotation observed=default_parameter
):
    return Repo # @goto default_parameter
class L:
    Repo = 1  # @def class_repo=Repo
    def method(self, r: Repo): # @goto class_repo @known-gap wrong_python_parameter_class_namespace_annotation observed=site
        return Repo() # @goto model_repo @known-gap wrong_python_parameter_class_namespace_body observed=params.py:58:25
