from repo import Repo
import decoy as other

class T:
    class Repo:  # @def dotted_repo=Repo
        pass

def plain(r: Repo): # @goto model_repo
    return Repo() # @goto model_repo
def forward(r: "Repo"): # @goto model_repo @known-gap wrong_python_parameter_forward_annotation observed=params.py:10:5
    return Repo() # @goto model_repo
def star(*args: Repo): # @goto model_repo
    return Repo() # @goto model_repo
def kwargs(**kw: Repo): # @goto model_repo
    return Repo() # @goto model_repo
def optional(r: Repo = None): # @goto model_repo
    return Repo() # @goto model_repo
def generic(r: list[Repo]): # @goto model_repo
    return Repo() # @goto model_repo
def dotted(r: T.Repo): # @goto dotted_repo
    return Repo() # @goto model_repo
def module(r: other.Repo): # @goto other_repo
    return Repo() # @goto model_repo
def shadows(Repo):  # @def actual_parameter=Repo
    return Repo() # @goto actual_parameter
async def async_union(
    r: Repo | None, # @goto model_repo
    *,
    k: Repo, # @goto model_repo
):
    return Repo() # @goto model_repo
def no_annotation(r):
    return Repo() # @goto model_repo
def positional(
    r: Repo, # @goto model_repo
    /,
):
    return Repo() # @goto model_repo
class K:
    def method(
        self,
        r: Repo, # @goto model_repo
    ) -> Repo: # @goto model_repo
        return Repo() # @goto model_repo
factory = lambda r: Repo() # @goto model_repo
def same_name(
    Repo:  # @def same_parameter=Repo
        Repo, # @goto model_repo
):
    return Repo # @goto same_parameter
def same_name_default(
    Repo:  # @def default_parameter=Repo
        Repo = None, # @goto model_repo
):
    return Repo # @goto default_parameter
class L:
    Repo = 1  # @def class_repo=Repo
    def method(self, r: Repo): # @goto class_repo
        return Repo() # @goto model_repo
